/**
 * Sealed policy configuration, timing-budget validation, and immutable route derivation
 * for Octopus Desktop Assistance.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-config
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Maximum revocation budget in milliseconds (3 s ceiling). */
export const ASSIST_MAX_REVOCATION_BUDGET_MS = 3000

/** Maximum combined revocation + shutdown grace budget (5 s outer ceiling minus 500 ms reserve). */
export const ASSIST_MAX_COMBINED_SHUTDOWN_MS = 4500

/** Admitted provider identifier for P0 and P1. */
export const ASSIST_APPROVED_PROVIDER_ID = 'deepseek-official'

/** Admitted model identifier for P0 and P1. */
export const ASSIST_APPROVED_MODEL_ID = 'deepseek-flash'

/** Admitted adapter identifier for P0 and P1. */
export const ASSIST_APPROVED_ADAPTER_ID = 'llm-deepseek'

/** Admitted credential reference identifier for P0 and P1. */
export const ASSIST_APPROVED_CREDENTIAL_REF = 'DEEPSEEK_API_KEY'

/** Canonical default remote endpoint URL for `deepseek-official`. */
export const ASSIST_DEFAULT_REMOTE_ENDPOINT_URL = 'https://api.deepseek.com/anthropic/v1/messages'

/** One allowlisted plain-text control eligible for background edits in Do it for me mode. */
export interface EditAllowlistEntry {
  /** Exact application bundle identifier. */
  readonly bundleId: string
  /** Expected signing team identifier (or `'adhoc'` for internal readiness test fixtures only). */
  readonly signingTeam: string
  /** Inclusive minimum application version string. */
  readonly minVersion: string
  /** Inclusive maximum application version string. */
  readonly maxVersion: string
  /** Allowed accessibility control role (e.g. `'AXTextField'`). */
  readonly controlRole: 'AXTextField' | 'AXTextArea'
  /** Optional exact accessibility identifier narrowing the control. */
  readonly controlIdentifier?: string
}

/** Approved provider catalog entry sealed inside `.app` or read-only admin policy. */
export interface ApprovedCatalogRoute {
  /** Provider identifier (must be `'deepseek-official'`). */
  readonly providerId: string
  /** Model identifier (must be `'deepseek-flash'`). */
  readonly modelId: string
  /** Effective canonical endpoint URL (`https://` remote or explicitly approved loopback `http://`). */
  readonly endpointUrl: string
  /** Adapter identifier (must be `'llm-deepseek'`). */
  readonly adapterId: string
  /** Approved non-secret credential reference identifier. */
  readonly credentialRef: string
  /** Explicit sealed admin opt-in required to allow plaintext `http://` on loopback only. */
  readonly allowLoopbackHttp?: boolean
}

/** Allowed Accessibility roles admitted by `perform_ui_action` (in-window controls plus top-level app menu bar commands). */
export type UiActionControlRole =
  | 'AXButton'
  | 'AXDisclosureTriangle'
  | 'AXMenuItem'
  | 'AXCheckBox'
  | 'AXRadioButton'
  | 'AXTabGroup'
  | 'AXRow'
  | 'AXOutlineRow'

/** Target-anchored observable postconditions admitted for `press` UI actions. */
export type UiActionExpectedEffect =
  | 'disclosure-expanded-flip'
  | 'in-scope-window-opened'
  | 'target-control-appeared'
  | 'target-control-disappeared'
  | 'in-window-item-created'

/** Positive per-control match criteria for one `uiActionAllowlist` rule. */
export interface UiActionMatchRule {
  /** Exact non-wildcard accessibility identifier (mandatory for rows and tabs). */
  readonly controlIdentifier?: string | undefined
  /** Exact non-empty static labels (forbidden on rows and tabs). */
  readonly exactStaticLabels?: readonly string[] | undefined
}

/** One positively qualified control eligible for guarded `perform_ui_action` execution. */
export interface UiActionAllowlistEntry {
  /** Exact application bundle identifier (wildcards rejected). */
  readonly bundleId: string
  /** Expected signing team identifier (wildcards rejected). */
  readonly signingTeam: string
  /** Inclusive minimum application version string (wildcards rejected). */
  readonly minVersion: string
  /** Inclusive maximum application version string (wildcards rejected). */
  readonly maxVersion: string
  /** Permitted UI action kind. */
  readonly action: 'press' | 'toggle' | 'select'
  /** Exact admitted in-window Accessibility control role. */
  readonly controlRole: UiActionControlRole
  /** Concrete target-anchored postcondition (required for `'press'`). */
  readonly expectedEffect?: UiActionExpectedEffect | undefined
  /** Required target control identifier for `target-control-appeared` / `target-control-disappeared`. */
  readonly expectedTargetIdentifier?: string | undefined
  /** Positive identity or static-label match rule. */
  readonly match: UiActionMatchRule
}

/** Validated sealed policy configuration for desktop assistance. */
export interface DesktopAssistPolicyConfig {
  /** Enables Guide me on qualified Macs (pilot default `false`). */
  readonly guideEnabled: boolean
  /** Enables background Do it for me sequences for allowlisted controls (pilot default `false`). */
  readonly editEnabled: boolean
  /** Enables automatic masked image attachments when qualified (pilot default `false`). */
  readonly imageAssistEnabled: boolean
  /** Enables local SenseVoice voice input in setup modal and floating bar (default `false`). */
  readonly voiceInputEnabled: boolean
  /** Permits optional user-selected Carbon global Push-to-Talk hotkeys (default `false`). */
  readonly globalPttHotkeyEnabled: boolean
  /** Enables offline macOS `AVSpeechSynthesizer` spoken feedback on the floating bar (default `false`). */
  readonly spokenFeedbackEnabled: boolean
  /** Keeps paired sessions open in `awaiting_followup` across follow-up turns (default `false`). */
  readonly multiTurnEnabled: boolean
  /** Enables guarded `perform_ui_action` in `edit` mode; requires `multiTurnEnabled` (default `false`). */
  readonly uiActionsEnabled: boolean
  /** Allowlist of controls eligible for reversible background edits. */
  readonly editAllowlist: readonly EditAllowlistEntry[]
  /** Positively qualified per-control rules admitted for `perform_ui_action`. */
  readonly uiActionAllowlist: readonly UiActionAllowlistEntry[]
  /** Postcondition verification polling window for `perform_ui_action` in milliseconds. */
  readonly uiActionVerifyTimeoutMs: number
  /** Maximum Push-to-Talk recording length in milliseconds. */
  readonly maxPttDurationMs: number
  /** Dedicated local SenseVoice transcription deadline for modal and floating-bar speech. */
  readonly barTranscribeTimeoutMs: number
  /** Cancelable preview pill window on the floating bar in milliseconds. */
  readonly transcriptPreviewMs: number
  /** Maximum idle duration in `awaiting_followup` before closing the paired session. */
  readonly idleFollowupTimeoutMs: number
  /** Timeout for native Start and post-termination Recovery checks. */
  readonly confirmationTimeoutMs: number
  /** One-use launch ticket lifetime. */
  readonly launchTicketTtlMs: number
  /** Maximum duration a paused task holds the desktop lease. */
  readonly pausedLeaseTimeoutMs: number
  /** Quiet period for target-app input before each background edit. */
  readonly inputQuietMs: number
  /** Bound on each accessibility call. */
  readonly axMessagingTimeoutMs: number
  /** Readback wait after a submitted mutation. */
  readonly readbackTimeoutMs: number
  /** SQLite busy timeout per action connection. */
  readonly actionBusyTimeoutMs: number
  /** Handshake setup timeout from worker spawn. */
  readonly helperHandshakeTimeoutMs: number
  /** Heartbeat interval between supervisor/helper/worker. */
  readonly helperHeartbeatMs: number
  /** Missed heartbeat count that constitutes ownership loss. */
  readonly helperHeartbeatMissLimit: number
  /** Maximum shutdown grace for a signalled target inside the shared deadline. */
  readonly helperShutdownGraceMs: number
  /** Bounded duration per replacement reconciliation attempt. */
  readonly replacementReconcileAttemptMs: number
  /** Maximum control nodes in one sanitized observation summary. */
  readonly maxObservationNodes: number
  /** Maximum byte size of one sanitized observation summary. */
  readonly maxObservationBytes: number
  /** Maximum total pixel count of one masked crop. */
  readonly maxCropPixels: number
  /** Maximum encoded byte size of one masked crop. */
  readonly maxCropBytes: number
  /** Sealed approved model route catalog. */
  readonly approvedRoutes: readonly ApprovedCatalogRoute[]
}

/** Untrusted selector forwarded from desktop UI or profile settings. */
export interface UntrustedAssistSelector {
  /** Candidate provider identifier. */
  readonly providerId?: string
  /** Candidate model identifier. */
  readonly modelId?: string
  /** User preference to force text-only even when image assistance is qualified. */
  readonly preferTextOnly?: boolean
  /** Forbidden override fields that must be rejected if supplied by untrusted callers. */
  readonly baseURL?: string
  readonly headers?: Record<string, string>
  readonly adapterId?: string
  readonly editAllowlist?: readonly EditAllowlistEntry[]
  readonly guideEnabled?: boolean
  readonly editEnabled?: boolean
  readonly imageAssistEnabled?: boolean
  readonly voiceInputEnabled?: boolean
  readonly globalPttHotkeyEnabled?: boolean
  readonly spokenFeedbackEnabled?: boolean
  readonly multiTurnEnabled?: boolean
  readonly uiActionsEnabled?: boolean
  readonly uiActionAllowlist?: readonly UiActionAllowlistEntry[]
}

/** Immutable verified model route and its canonical SHA-256 digest. */
export interface VerifiedAssistRoute {
  readonly providerId: 'deepseek-official'
  readonly modelId: 'deepseek-flash'
  readonly canonicalEndpointUrl: string
  readonly adapterId: 'llm-deepseek'
  readonly credentialRef: string
  readonly isLoopbackHttp: boolean
  readonly routeDigest: string
}

/** Pilot default policy (all capabilities disabled by default). */
export const DEFAULT_ASSIST_POLICY_CONFIG: DesktopAssistPolicyConfig = {
  guideEnabled: false,
  editEnabled: false,
  imageAssistEnabled: false,
  voiceInputEnabled: false,
  globalPttHotkeyEnabled: false,
  spokenFeedbackEnabled: false,
  multiTurnEnabled: false,
  uiActionsEnabled: false,
  editAllowlist: [],
  uiActionAllowlist: [],
  uiActionVerifyTimeoutMs: 1_500,
  maxPttDurationMs: 60_000,
  barTranscribeTimeoutMs: 15_000,
  transcriptPreviewMs: 1_200,
  idleFollowupTimeoutMs: 300_000,
  confirmationTimeoutMs: 60_000,
  launchTicketTtlMs: 10_000,
  pausedLeaseTimeoutMs: 120_000,
  inputQuietMs: 500,
  axMessagingTimeoutMs: 1_000,
  readbackTimeoutMs: 2_000,
  actionBusyTimeoutMs: 100,
  helperHandshakeTimeoutMs: 2_000,
  helperHeartbeatMs: 750,
  helperHeartbeatMissLimit: 3,
  helperShutdownGraceMs: 1_500,
  replacementReconcileAttemptMs: 5_000,
  maxObservationNodes: 400,
  maxObservationBytes: 163_840,
  maxCropPixels: 1_048_576,
  maxCropBytes: 524_288,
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
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`desktop-assist: ${name} must be a positive integer (got ${String(value)})`)
  }
}

/**
 * Canonicalize and validate an endpoint URL under P0 transport rules:
 * remote endpoints require `https://`; `http://` is admitted ONLY for loopback hosts
 * (`127.0.0.1`, `localhost`, `::1`) when explicitly opted in by sealed admin policy.
 * @param rawUrl - candidate endpoint URL from sealed policy.
 * @param allowLoopbackHttp - sealed admin opt-in for local loopback test endpoints.
 * @returns canonical endpoint URL and whether it uses plaintext loopback HTTP.
 */
export function canonicalizeAndValidateEndpoint(
  rawUrl: string,
  allowLoopbackHttp: boolean,
): { readonly canonicalUrl: string; readonly isLoopbackHttp: boolean } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`desktop-assist: invalid endpoint URL '${rawUrl}'`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('desktop-assist: endpoint URL must not embed credentials')
  }
  if (parsed.hash !== '') {
    throw new Error('desktop-assist: endpoint URL must not include a fragment')
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = LOOPBACK_HOSTS.has(host)

  if (parsed.protocol === 'https:') {
    return { canonicalUrl: parsed.href.replace(/\/+$/u, ''), isLoopbackHttp: false }
  }
  if (parsed.protocol === 'http:') {
    if (!isLoopback) {
      throw new Error(`desktop-assist: plaintext http:// is forbidden for non-loopback host '${host}'`)
    }
    if (!allowLoopbackHttp) {
      throw new Error('desktop-assist: loopback http:// requires explicit sealed admin allowLoopbackHttp opt-in')
    }
    return { canonicalUrl: parsed.href.replace(/\/+$/u, ''), isLoopbackHttp: true }
  }
  throw new Error(`desktop-assist: unsupported endpoint protocol '${parsed.protocol}'`)
}

/**
 * Compute the deterministic SHA-256 route digest binding provider, model, canonical endpoint URL,
 * adapter identity, and approved non-secret credential reference.
 * @param route - verified route components.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function computeCanonicalRouteDigest(route: {
  readonly providerId: string
  readonly modelId: string
  readonly canonicalEndpointUrl: string
  readonly adapterId: string
  readonly credentialRef: string
}): string {
  const payload = JSON.stringify([
    route.providerId,
    route.modelId,
    route.canonicalEndpointUrl,
    route.adapterId,
    route.credentialRef,
  ])
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/**
 * Validate resolved sealed policy configuration at load and fail loud on any invalid timer,
 * budget overrun, mode dependency violation, or unapproved catalog entry.
 * @param partial - sealed defaults merged with optional read-only admin policy.
 * @returns validated immutable {@link DesktopAssistPolicyConfig}.
 */
const UI_ACTION_PRESS_ROLES = new Set<string>(['AXButton', 'AXDisclosureTriangle', 'AXMenuItem'])
const UI_ACTION_SELECT_ROLES = new Set<string>(['AXRadioButton', 'AXTabGroup', 'AXRow', 'AXOutlineRow'])
const UI_ACTION_IDENTIFIER_ONLY_ROLES = new Set<string>(['AXRow', 'AXOutlineRow', 'AXTabGroup'])
const UI_ACTION_EXPECTED_EFFECTS = new Set<string>([
  'disclosure-expanded-flip',
  'in-scope-window-opened',
  'target-control-appeared',
  'target-control-disappeared',
  'in-window-item-created',
])

function assertBoundedInteger(name: string, value: number, min: number, max: number): void {
  assertPositiveInteger(name, value)
  if (value < min || value > max) {
    throw new Error(`desktop-assist: ${name} must be between ${String(min)} and ${String(max)} (got ${String(value)})`)
  }
}

function freezeAndValidateUiActionEntry(entry: UiActionAllowlistEntry): UiActionAllowlistEntry {
  const requiredFields: ReadonlyArray<readonly [string, string]> = [
    ['bundleId', entry.bundleId],
    ['signingTeam', entry.signingTeam],
    ['minVersion', entry.minVersion],
    ['maxVersion', entry.maxVersion],
  ]
  for (const [field, val] of requiredFields) {
    if (typeof val !== 'string' || val.trim() === '' || val.includes('*')) {
      throw new Error(`desktop-assist: uiActionAllowlist.${field} must be a non-empty concrete value without wildcards`)
    }
  }
  const action: string = entry.action
  const role: string = entry.controlRole
  if (action === 'press') {
    if (!UI_ACTION_PRESS_ROLES.has(role)) {
      throw new Error(`desktop-assist: uiActionAllowlist press action does not admit role '${role}'`)
    }
    if (entry.expectedEffect === undefined || !UI_ACTION_EXPECTED_EFFECTS.has(entry.expectedEffect)) {
      throw new Error('desktop-assist: uiActionAllowlist press entry requires a valid target-anchored expectedEffect')
    }
    if (
      (
        entry.expectedEffect === 'target-control-appeared'
        || entry.expectedEffect === 'target-control-disappeared'
        || entry.expectedEffect === 'in-window-item-created'
      )
      && (
        typeof entry.expectedTargetIdentifier !== 'string'
        || entry.expectedTargetIdentifier.trim() === ''
        || entry.expectedTargetIdentifier.includes('*')
      )
    ) {
      throw new Error(`desktop-assist: uiActionAllowlist ${entry.expectedEffect} requires a non-empty non-wildcard expectedTargetIdentifier`)
    }
  } else if (action === 'toggle') {
    if (role !== 'AXCheckBox') {
      throw new Error(`desktop-assist: uiActionAllowlist toggle action admits only AXCheckBox (got '${role}')`)
    }
  } else if (action === 'select') {
    if (!UI_ACTION_SELECT_ROLES.has(role)) {
      throw new Error(`desktop-assist: uiActionAllowlist select action does not admit role '${role}'`)
    }
  } else {
    throw new Error(`desktop-assist: unsupported uiActionAllowlist action '${action}'`)
  }

  const matchRule = Reflect.get(entry, 'match') as UiActionMatchRule | undefined
  const rawId = matchRule?.controlIdentifier
  const hasId = typeof rawId === 'string' && rawId.trim().length > 0
  if (rawId !== undefined && (!hasId || rawId.includes('*'))) {
    throw new Error('desktop-assist: uiActionAllowlist controlIdentifier must be non-empty and must not contain wildcards')
  }
  const rawLabels = matchRule?.exactStaticLabels
  const hasLabels = Array.isArray(rawLabels) && rawLabels.length > 0
  if (rawLabels !== undefined) {
    if (!Array.isArray(rawLabels) || rawLabels.length === 0 || rawLabels.some(l => typeof l !== 'string' || l.trim() === '')) {
      throw new Error('desktop-assist: uiActionAllowlist exactStaticLabels must contain non-empty strings')
    }
  }
  const frozenLabels: readonly string[] | undefined = rawLabels !== undefined && hasLabels
    ? Object.freeze(rawLabels.slice())
    : undefined
  if (UI_ACTION_IDENTIFIER_ONLY_ROLES.has(role)) {
    if (!hasId || rawLabels !== undefined) {
      throw new Error(`desktop-assist: uiActionAllowlist role '${role}' requires controlIdentifier and forbids exactStaticLabels`)
    }
  } else if (!hasId && !hasLabels) {
    throw new Error('desktop-assist: uiActionAllowlist entry requires non-empty controlIdentifier or exactStaticLabels')
  }

  return Object.freeze({
    bundleId: entry.bundleId,
    signingTeam: entry.signingTeam,
    minVersion: entry.minVersion,
    maxVersion: entry.maxVersion,
    action: entry.action,
    controlRole: entry.controlRole,
    ...(entry.expectedEffect === undefined ? {} : { expectedEffect: entry.expectedEffect }),
    ...(entry.expectedTargetIdentifier === undefined ? {} : { expectedTargetIdentifier: entry.expectedTargetIdentifier }),
    match: Object.freeze({
      ...(hasId ? { controlIdentifier: rawId } : {}),
      ...(frozenLabels === undefined ? {} : { exactStaticLabels: frozenLabels }),
    }),
  })
}

/**
 * Validate resolved sealed policy configuration at load and fail loud on any invalid timer,
 * budget overrun, mode dependency violation, or unapproved catalog entry.
 * @param partial - sealed defaults merged with optional read-only admin policy.
 * @returns validated immutable {@link DesktopAssistPolicyConfig}.
 */
export function resolveAssistPolicyConfig(
  partial: Partial<DesktopAssistPolicyConfig> = {},
): DesktopAssistPolicyConfig {
  const rawAllowlist = partial.editAllowlist ?? DEFAULT_ASSIST_POLICY_CONFIG.editAllowlist
  const rawUiAllowlist = partial.uiActionAllowlist ?? DEFAULT_ASSIST_POLICY_CONFIG.uiActionAllowlist
  const rawRoutes = partial.approvedRoutes ?? DEFAULT_ASSIST_POLICY_CONFIG.approvedRoutes

  const frozenAllowlist: readonly EditAllowlistEntry[] = Object.freeze(
    rawAllowlist.map(entry => Object.freeze({
      bundleId: entry.bundleId,
      signingTeam: entry.signingTeam,
      minVersion: entry.minVersion,
      maxVersion: entry.maxVersion,
      controlRole: entry.controlRole,
      ...(entry.controlIdentifier === undefined ? {} : { controlIdentifier: entry.controlIdentifier }),
    })),
  )

  const frozenUiAllowlist: readonly UiActionAllowlistEntry[] = Object.freeze(
    rawUiAllowlist.map(freezeAndValidateUiActionEntry),
  )

  const frozenRoutes: readonly ApprovedCatalogRoute[] = Object.freeze(
    rawRoutes.map((route) => {
      const { canonicalUrl } = canonicalizeAndValidateEndpoint(route.endpointUrl, route.allowLoopbackHttp === true)
      return Object.freeze({
        providerId: route.providerId,
        modelId: route.modelId,
        endpointUrl: canonicalUrl,
        adapterId: route.adapterId,
        credentialRef: route.credentialRef,
        allowLoopbackHttp: route.allowLoopbackHttp === true,
      })
    }),
  )

  const config: DesktopAssistPolicyConfig = Object.freeze({
    ...DEFAULT_ASSIST_POLICY_CONFIG,
    ...partial,
    editAllowlist: frozenAllowlist,
    uiActionAllowlist: frozenUiAllowlist,
    approvedRoutes: frozenRoutes,
  })

  if (typeof config.guideEnabled !== 'boolean'
    || typeof config.editEnabled !== 'boolean'
    || typeof config.imageAssistEnabled !== 'boolean'
    || typeof config.voiceInputEnabled !== 'boolean'
    || typeof config.globalPttHotkeyEnabled !== 'boolean'
    || typeof config.spokenFeedbackEnabled !== 'boolean'
    || typeof config.multiTurnEnabled !== 'boolean'
    || typeof config.uiActionsEnabled !== 'boolean') {
    throw new Error('desktop-assist: policy capability flags must be booleans')
  }

  assertBoundedInteger('uiActionVerifyTimeoutMs', config.uiActionVerifyTimeoutMs, 100, 15_000)
  assertBoundedInteger('maxPttDurationMs', config.maxPttDurationMs, 1_000, 120_000)
  assertBoundedInteger('barTranscribeTimeoutMs', config.barTranscribeTimeoutMs, 1_000, 60_000)
  assertBoundedInteger('transcriptPreviewMs', config.transcriptPreviewMs, 200, 10_000)
  assertBoundedInteger('idleFollowupTimeoutMs', config.idleFollowupTimeoutMs, 5_000, 1_800_000)

  const positiveFields: ReadonlyArray<readonly [string, number]> = [
    ['confirmationTimeoutMs', config.confirmationTimeoutMs],
    ['launchTicketTtlMs', config.launchTicketTtlMs],
    ['pausedLeaseTimeoutMs', config.pausedLeaseTimeoutMs],
    ['inputQuietMs', config.inputQuietMs],
    ['axMessagingTimeoutMs', config.axMessagingTimeoutMs],
    ['readbackTimeoutMs', config.readbackTimeoutMs],
    ['actionBusyTimeoutMs', config.actionBusyTimeoutMs],
    ['helperHandshakeTimeoutMs', config.helperHandshakeTimeoutMs],
    ['helperHeartbeatMs', config.helperHeartbeatMs],
    ['helperHeartbeatMissLimit', config.helperHeartbeatMissLimit],
    ['helperShutdownGraceMs', config.helperShutdownGraceMs],
    ['replacementReconcileAttemptMs', config.replacementReconcileAttemptMs],
    ['maxObservationNodes', config.maxObservationNodes],
    ['maxObservationBytes', config.maxObservationBytes],
    ['maxCropPixels', config.maxCropPixels],
    ['maxCropBytes', config.maxCropBytes],
  ]
  for (const [fieldName, value] of positiveFields) {
    assertPositiveInteger(fieldName, value)
  }

  const heartbeatBudgetMs = config.helperHeartbeatMs * config.helperHeartbeatMissLimit
  if (config.helperHandshakeTimeoutMs > ASSIST_MAX_REVOCATION_BUDGET_MS) {
    throw new Error(
      `desktop-assist: helperHandshakeTimeoutMs (${String(config.helperHandshakeTimeoutMs)}) exceeds ${String(ASSIST_MAX_REVOCATION_BUDGET_MS)} ms revocation ceiling`,
    )
  }
  if (heartbeatBudgetMs > ASSIST_MAX_REVOCATION_BUDGET_MS) {
    throw new Error(
      `desktop-assist: helperHeartbeatMs * helperHeartbeatMissLimit (${String(heartbeatBudgetMs)}) exceeds ${String(ASSIST_MAX_REVOCATION_BUDGET_MS)} ms revocation ceiling`,
    )
  }
  if (config.helperHandshakeTimeoutMs + config.helperShutdownGraceMs > ASSIST_MAX_COMBINED_SHUTDOWN_MS) {
    throw new Error(
      `desktop-assist: helperHandshakeTimeoutMs + helperShutdownGraceMs (${String(config.helperHandshakeTimeoutMs + config.helperShutdownGraceMs)}) exceeds ${String(ASSIST_MAX_COMBINED_SHUTDOWN_MS)} ms combined shutdown ceiling`,
    )
  }
  if (heartbeatBudgetMs + config.helperShutdownGraceMs > ASSIST_MAX_COMBINED_SHUTDOWN_MS) {
    throw new Error(
      `desktop-assist: heartbeat budget + helperShutdownGraceMs (${String(heartbeatBudgetMs + config.helperShutdownGraceMs)}) exceeds ${String(ASSIST_MAX_COMBINED_SHUTDOWN_MS)} ms combined shutdown ceiling`,
    )
  }

  if (config.editEnabled && !config.guideEnabled) {
    throw new Error('desktop-assist: editEnabled requires guideEnabled to be true')
  }
  if (config.editEnabled && config.editAllowlist.length === 0) {
    throw new Error('desktop-assist: editEnabled requires a non-empty editAllowlist')
  }
  if (config.imageAssistEnabled && !config.guideEnabled) {
    throw new Error('desktop-assist: imageAssistEnabled requires guideEnabled to be true')
  }
  if (config.uiActionsEnabled && !config.multiTurnEnabled) {
    throw new Error('desktop-assist: uiActionsEnabled requires multiTurnEnabled to be true')
  }
  if (config.uiActionsEnabled && !config.editEnabled) {
    throw new Error('desktop-assist: uiActionsEnabled requires editEnabled to be true')
  }
  if (config.uiActionsEnabled && config.uiActionAllowlist.length === 0) {
    throw new Error('desktop-assist: uiActionsEnabled requires a non-empty uiActionAllowlist')
  }

  for (const entry of config.editAllowlist) {
    if (entry.bundleId.trim() === '' || entry.signingTeam.trim() === ''
      || entry.minVersion.trim() === '' || entry.maxVersion.trim() === '') {
      throw new Error('desktop-assist: editAllowlist entries require non-empty bundleId, signingTeam, minVersion, and maxVersion')
    }
  }

  if (config.approvedRoutes.length === 0) {
    throw new Error('desktop-assist: approvedRoutes must contain at least one admitted route')
  }
  for (const route of config.approvedRoutes) {
    if (route.providerId !== ASSIST_APPROVED_PROVIDER_ID || route.modelId !== ASSIST_APPROVED_MODEL_ID) {
      throw new Error(
        `desktop-assist: P0/P1 admits only ${ASSIST_APPROVED_PROVIDER_ID}/${ASSIST_APPROVED_MODEL_ID} (got ${route.providerId}/${route.modelId})`,
      )
    }
    if (route.adapterId !== ASSIST_APPROVED_ADAPTER_ID) {
      throw new Error(`desktop-assist: P0/P1 admits only adapter '${ASSIST_APPROVED_ADAPTER_ID}' (got '${route.adapterId}')`)
    }
    if (route.credentialRef.trim() === '') {
      throw new Error('desktop-assist: approved route requires a non-empty credentialRef')
    }
    canonicalizeAndValidateEndpoint(route.endpointUrl, route.allowLoopbackHttp === true)
  }

  return config
}

/**
 * Derive the immutable verified route from sealed policy and an untrusted UI selector.
 * Rejects any attempt by the untrusted selector to inject `baseURL`, headers, adapter,
 * allowlist expansions, or capability-enabling flags.
 * @param policy - validated sealed policy configuration.
 * @param selector - candidate selector from desktop UI or profile settings.
 * @returns verified route with canonical digest and effective image preference.
 */
export function deriveVerifiedRoute(
  policy: DesktopAssistPolicyConfig,
  selector: UntrustedAssistSelector = {},
): { readonly route: VerifiedAssistRoute; readonly effectiveImageAssist: boolean } {
  if (selector.baseURL !== undefined || selector.headers !== undefined || selector.adapterId !== undefined) {
    throw new Error('desktop-assist: untrusted selector must not override baseURL, headers, or adapterId')
  }
  if (selector.editAllowlist !== undefined || selector.uiActionAllowlist !== undefined) {
    throw new Error('desktop-assist: untrusted selector must not supply or expand editAllowlist or uiActionAllowlist')
  }
  if (selector.guideEnabled === true && !policy.guideEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable guideEnabled')
  }
  if (selector.editEnabled === true && !policy.editEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable editEnabled')
  }
  if (selector.imageAssistEnabled === true && !policy.imageAssistEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable imageAssistEnabled')
  }
  if (selector.voiceInputEnabled === true && !policy.voiceInputEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable voiceInputEnabled')
  }
  if (selector.globalPttHotkeyEnabled === true && !policy.globalPttHotkeyEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable globalPttHotkeyEnabled')
  }
  if (selector.spokenFeedbackEnabled === true && !policy.spokenFeedbackEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable spokenFeedbackEnabled')
  }
  if (selector.multiTurnEnabled === true && !policy.multiTurnEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable multiTurnEnabled')
  }
  if (selector.uiActionsEnabled === true && !policy.uiActionsEnabled) {
    throw new Error('desktop-assist: untrusted selector cannot enable uiActionsEnabled')
  }

  const wantedProvider = selector.providerId ?? ASSIST_APPROVED_PROVIDER_ID
  const wantedModel = selector.modelId ?? ASSIST_APPROVED_MODEL_ID
  if (wantedProvider !== ASSIST_APPROVED_PROVIDER_ID || wantedModel !== ASSIST_APPROVED_MODEL_ID) {
    throw new Error(
      `desktop-assist: rejected unapproved route '${wantedProvider}/${wantedModel}'; only ${ASSIST_APPROVED_PROVIDER_ID}/${ASSIST_APPROVED_MODEL_ID} is admitted`,
    )
  }

  const catalogEntry = policy.approvedRoutes.find(
    entry => entry.providerId === wantedProvider && entry.modelId === wantedModel,
  )
  if (catalogEntry === undefined) {
    throw new Error(`desktop-assist: route '${wantedProvider}/${wantedModel}' is narrowed out by sealed catalog`)
  }

  const { canonicalUrl, isLoopbackHttp } = canonicalizeAndValidateEndpoint(
    catalogEntry.endpointUrl,
    catalogEntry.allowLoopbackHttp === true,
  )
  const routeDigest = computeCanonicalRouteDigest({
    providerId: ASSIST_APPROVED_PROVIDER_ID,
    modelId: ASSIST_APPROVED_MODEL_ID,
    canonicalEndpointUrl: canonicalUrl,
    adapterId: ASSIST_APPROVED_ADAPTER_ID,
    credentialRef: catalogEntry.credentialRef,
  })

  const effectiveImageAssist = policy.imageAssistEnabled
    && selector.imageAssistEnabled !== false
    && selector.preferTextOnly !== true

  return Object.freeze({
    route: Object.freeze({
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      canonicalEndpointUrl: canonicalUrl,
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: catalogEntry.credentialRef,
      isLoopbackHttp,
      routeDigest,
    }),
    effectiveImageAssist,
  })
}

/** Sealed manifest marker admitted solely for internal-readiness disposable-fixture diagnostics. */
export const ASSIST_READINESS_DIAGNOSTIC_PROFILE = 'p0-two-window-fixture-v1' as const

/**
 * Load the read-only sealed diagnostic profile marker from `<App>.app/Contents/Resources/resources/assist/manifest.json`.
 * Returns `undefined` for ordinary production builds, missing manifests, or any unrecognized value.
 * Never reads writable user profile files, `cordis.patch.yml`, or ambient environment variables.
 * @param manifestPath - optional absolute path to sealed `manifest.json`.
 * @returns sealed diagnostic profile identifier, or `undefined`.
 */
export function loadSealedDiagnosticProfile(
  manifestPath?: string,
): typeof ASSIST_READINESS_DIAGNOSTIC_PROFILE | undefined {
  if (manifestPath === undefined || manifestPath.trim() === '') {
    return undefined
  }
  try {
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined
    }
    const obj = parsed as Record<string, unknown>
    return obj.sealedDiagnosticProfile === ASSIST_READINESS_DIAGNOSTIC_PROFILE
      ? ASSIST_READINESS_DIAGNOSTIC_PROFILE
      : undefined
  } catch (_readErr: unknown) {
    /* Absent or malformed manifest fails closed with no diagnostic profile enabled. */
    return undefined
  }
}

/**
 * Load the read-only sealed policy ceiling from `<App>.app/Contents/Resources/resources/assist/manifest.json`
 * (or return strict default-off {@link DEFAULT_ASSIST_POLICY_CONFIG} when absent or unsealed).
 * Never reads writable user profile files, `cordis.patch.yml`, or ambient environment variables.
 * @param manifestPath - optional absolute path to sealed `manifest.json`.
 * @returns validated immutable sealed policy ceiling.
 */
export function loadSealedAssistPolicy(manifestPath?: string): DesktopAssistPolicyConfig {
  if (manifestPath === undefined || manifestPath.trim() === '') {
    return DEFAULT_ASSIST_POLICY_CONFIG
  }
  try {
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_ASSIST_POLICY_CONFIG
    }
    const obj = parsed as Record<string, unknown>
    if (typeof obj.sealedPolicy !== 'object' || obj.sealedPolicy === null || Array.isArray(obj.sealedPolicy)) {
      return DEFAULT_ASSIST_POLICY_CONFIG
    }
    return resolveAssistPolicyConfig(obj.sealedPolicy)
  } catch {
    return DEFAULT_ASSIST_POLICY_CONFIG
  }
}

function allowlistEntryKey(entry: EditAllowlistEntry): string {
  return JSON.stringify([
    entry.bundleId,
    entry.signingTeam,
    entry.minVersion,
    entry.maxVersion,
    entry.controlRole,
    entry.controlIdentifier ?? '',
  ])
}

function routeEntryKey(route: ApprovedCatalogRoute): string {
  const { canonicalUrl, isLoopbackHttp } = canonicalizeAndValidateEndpoint(
    route.endpointUrl,
    route.allowLoopbackHttp === true,
  )
  return JSON.stringify([
    route.providerId,
    route.modelId,
    canonicalUrl,
    route.adapterId,
    route.credentialRef,
    isLoopbackHttp,
  ])
}

/**
 * Intersect a caller-supplied policy preference (e.g. from writable profile config or Host IPC)
 * against the immutable sealed policy ceiling. Narrowing is permitted (turning enabled modes off,
 * selecting a subset of allowlist/routes, or tightening limits); widening is NEVER permitted.
 * @param sealedCeiling - immutable policy loaded from sealed `.app` or read-only admin policy.
 * @param requested - optional narrowing preferences from a lower-trust layer.
 * @returns validated immutable policy guaranteed to be `<= sealedCeiling`.
 */
function uiActionEntryKey(entry: UiActionAllowlistEntry): string {
  return JSON.stringify([
    entry.bundleId,
    entry.signingTeam,
    entry.minVersion,
    entry.maxVersion,
    entry.action,
    entry.controlRole,
    entry.expectedEffect ?? '',
    entry.expectedTargetIdentifier ?? '',
    entry.match.controlIdentifier ?? '',
    entry.match.exactStaticLabels ?? [],
  ])
}

/**
 * Intersect a caller-supplied policy preference (e.g. from writable profile config or Host IPC)
 * against the immutable sealed policy ceiling. Narrowing is permitted (turning enabled modes off,
 * selecting a subset of allowlist/routes, or tightening limits); widening is NEVER permitted.
 * @param sealedCeiling - immutable policy loaded from sealed `.app` or read-only admin policy.
 * @param requested - optional narrowing preferences from a lower-trust layer.
 * @returns validated immutable policy guaranteed to be `<= sealedCeiling`.
 */
export function intersectAssistPolicyWithSealedCeiling(
  sealedCeiling: DesktopAssistPolicyConfig,
  requested: Partial<DesktopAssistPolicyConfig> = {},
): DesktopAssistPolicyConfig {
  const guideEnabled = sealedCeiling.guideEnabled && requested.guideEnabled !== false
  const editEnabled = guideEnabled && sealedCeiling.editEnabled && requested.editEnabled !== false
  const imageAssistEnabled = guideEnabled && sealedCeiling.imageAssistEnabled && requested.imageAssistEnabled !== false
  const voiceInputEnabled = sealedCeiling.voiceInputEnabled && requested.voiceInputEnabled !== false
  const globalPttHotkeyEnabled = voiceInputEnabled
    && sealedCeiling.globalPttHotkeyEnabled
    && requested.globalPttHotkeyEnabled !== false
  const spokenFeedbackEnabled = sealedCeiling.spokenFeedbackEnabled && requested.spokenFeedbackEnabled !== false
  const multiTurnEnabled = sealedCeiling.multiTurnEnabled && requested.multiTurnEnabled !== false

  const sealedAllowKeys = new Set(sealedCeiling.editAllowlist.map(allowlistEntryKey))
  const narrowedAllowlist = requested.editAllowlist === undefined
    ? sealedCeiling.editAllowlist
    : requested.editAllowlist.filter(entry => sealedAllowKeys.has(allowlistEntryKey(entry)))

  const sealedUiAllowKeys = new Set(sealedCeiling.uiActionAllowlist.map(uiActionEntryKey))
  const narrowedUiAllowlist = requested.uiActionAllowlist === undefined
    ? sealedCeiling.uiActionAllowlist
    : requested.uiActionAllowlist.filter(entry => sealedUiAllowKeys.has(uiActionEntryKey(entry)))

  const sealedRouteKeys = new Set(sealedCeiling.approvedRoutes.map(routeEntryKey))
  const candidateRoutes = requested.approvedRoutes === undefined
    ? sealedCeiling.approvedRoutes
    : requested.approvedRoutes.filter((route) => {
      try {
        return sealedRouteKeys.has(routeEntryKey(route))
      } catch {
        return false
      }
    })
  const effectiveRoutes = candidateRoutes.length > 0 ? candidateRoutes : sealedCeiling.approvedRoutes

  const clampMin = (ceilingVal: number, reqVal: number | undefined, minAllowed = 1): number => {
    if (reqVal === undefined || !Number.isInteger(reqVal) || reqVal < minAllowed) return ceilingVal
    return Math.min(ceilingVal, reqVal)
  }

  const effectiveEditEnabled = editEnabled && narrowedAllowlist.length > 0
  const effectiveUiActionsEnabled = effectiveEditEnabled
    && multiTurnEnabled
    && sealedCeiling.uiActionsEnabled
    && requested.uiActionsEnabled !== false
    && narrowedUiAllowlist.length > 0

  return resolveAssistPolicyConfig({
    guideEnabled,
    editEnabled: effectiveEditEnabled,
    imageAssistEnabled,
    voiceInputEnabled,
    globalPttHotkeyEnabled,
    spokenFeedbackEnabled,
    multiTurnEnabled,
    uiActionsEnabled: effectiveUiActionsEnabled,
    editAllowlist: narrowedAllowlist,
    uiActionAllowlist: narrowedUiAllowlist,
    approvedRoutes: effectiveRoutes,
    uiActionVerifyTimeoutMs: clampMin(sealedCeiling.uiActionVerifyTimeoutMs, requested.uiActionVerifyTimeoutMs, 100),
    maxPttDurationMs: clampMin(sealedCeiling.maxPttDurationMs, requested.maxPttDurationMs, 1_000),
    barTranscribeTimeoutMs: clampMin(sealedCeiling.barTranscribeTimeoutMs, requested.barTranscribeTimeoutMs, 1_000),
    transcriptPreviewMs: clampMin(sealedCeiling.transcriptPreviewMs, requested.transcriptPreviewMs, 200),
    idleFollowupTimeoutMs: clampMin(sealedCeiling.idleFollowupTimeoutMs, requested.idleFollowupTimeoutMs, 5_000),
    confirmationTimeoutMs: clampMin(sealedCeiling.confirmationTimeoutMs, requested.confirmationTimeoutMs),
    launchTicketTtlMs: clampMin(sealedCeiling.launchTicketTtlMs, requested.launchTicketTtlMs),
    pausedLeaseTimeoutMs: clampMin(sealedCeiling.pausedLeaseTimeoutMs, requested.pausedLeaseTimeoutMs),
    inputQuietMs: Math.max(
      sealedCeiling.inputQuietMs,
      typeof requested.inputQuietMs === 'number' && Number.isInteger(requested.inputQuietMs)
        ? requested.inputQuietMs
        : sealedCeiling.inputQuietMs,
    ),
    axMessagingTimeoutMs: clampMin(sealedCeiling.axMessagingTimeoutMs, requested.axMessagingTimeoutMs),
    readbackTimeoutMs: clampMin(sealedCeiling.readbackTimeoutMs, requested.readbackTimeoutMs),
    actionBusyTimeoutMs: clampMin(sealedCeiling.actionBusyTimeoutMs, requested.actionBusyTimeoutMs),
    helperHandshakeTimeoutMs: clampMin(sealedCeiling.helperHandshakeTimeoutMs, requested.helperHandshakeTimeoutMs),
    helperHeartbeatMs: clampMin(sealedCeiling.helperHeartbeatMs, requested.helperHeartbeatMs),
    helperHeartbeatMissLimit: clampMin(sealedCeiling.helperHeartbeatMissLimit, requested.helperHeartbeatMissLimit),
    helperShutdownGraceMs: clampMin(sealedCeiling.helperShutdownGraceMs, requested.helperShutdownGraceMs),
    replacementReconcileAttemptMs: clampMin(sealedCeiling.replacementReconcileAttemptMs, requested.replacementReconcileAttemptMs),
    maxObservationNodes: clampMin(sealedCeiling.maxObservationNodes, requested.maxObservationNodes),
    maxObservationBytes: clampMin(sealedCeiling.maxObservationBytes, requested.maxObservationBytes),
    maxCropPixels: clampMin(sealedCeiling.maxCropPixels, requested.maxCropPixels),
    maxCropBytes: clampMin(sealedCeiling.maxCropBytes, requested.maxCropBytes),
  })
}

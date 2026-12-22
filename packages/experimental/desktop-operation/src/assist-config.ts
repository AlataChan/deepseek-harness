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

/** Validated sealed policy configuration for desktop assistance. */
export interface DesktopAssistPolicyConfig {
  /** Enables Guide me on qualified Macs (pilot default `false`). */
  readonly guideEnabled: boolean
  /** Enables background Do it for me sequences for allowlisted controls (pilot default `false`). */
  readonly editEnabled: boolean
  /** Enables automatic masked image attachments when qualified (pilot default `false`). */
  readonly imageAssistEnabled: boolean
  /** Allowlist of controls eligible for reversible background edits. */
  readonly editAllowlist: readonly EditAllowlistEntry[]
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
  editAllowlist: [],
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
  maxObservationBytes: 32_768,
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
export function resolveAssistPolicyConfig(
  partial: Partial<DesktopAssistPolicyConfig> = {},
): DesktopAssistPolicyConfig {
  const rawAllowlist = partial.editAllowlist ?? DEFAULT_ASSIST_POLICY_CONFIG.editAllowlist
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
    approvedRoutes: frozenRoutes,
  })

  if (typeof config.guideEnabled !== 'boolean'
    || typeof config.editEnabled !== 'boolean'
    || typeof config.imageAssistEnabled !== 'boolean') {
    throw new Error('desktop-assist: guideEnabled, editEnabled, and imageAssistEnabled must be booleans')
  }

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
  if (selector.editAllowlist !== undefined) {
    throw new Error('desktop-assist: untrusted selector must not supply or expand editAllowlist')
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
export function intersectAssistPolicyWithSealedCeiling(
  sealedCeiling: DesktopAssistPolicyConfig,
  requested: Partial<DesktopAssistPolicyConfig> = {},
): DesktopAssistPolicyConfig {
  const guideEnabled = sealedCeiling.guideEnabled && requested.guideEnabled !== false
  const editEnabled = guideEnabled && sealedCeiling.editEnabled && requested.editEnabled !== false
  const imageAssistEnabled = guideEnabled && sealedCeiling.imageAssistEnabled && requested.imageAssistEnabled !== false

  const sealedAllowKeys = new Set(sealedCeiling.editAllowlist.map(allowlistEntryKey))
  const narrowedAllowlist = requested.editAllowlist === undefined
    ? sealedCeiling.editAllowlist
    : requested.editAllowlist.filter(entry => sealedAllowKeys.has(allowlistEntryKey(entry)))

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

  const clampMin = (ceilingVal: number, reqVal: number | undefined): number => {
    if (reqVal === undefined || !Number.isInteger(reqVal) || reqVal < 1) return ceilingVal
    return Math.min(ceilingVal, reqVal)
  }

  const effectiveEditEnabled = editEnabled && narrowedAllowlist.length > 0
  return resolveAssistPolicyConfig({
    guideEnabled,
    editEnabled: effectiveEditEnabled,
    imageAssistEnabled,
    editAllowlist: narrowedAllowlist,
    approvedRoutes: effectiveRoutes,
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

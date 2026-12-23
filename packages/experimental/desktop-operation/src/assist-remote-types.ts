/**
 * Browser-safe DTOs and constants shared between the Host `desktopAssist`
 * Typert Remote (`DesktopAssistRemote`) and the Desktop Client UI.
 * Contains zero Node-only imports so both Host and Client faces compile cleanly.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-remote-types
 */

/** Fixed wire names of the three desktop assistance tools exposed in transcripts. */
export const DESKTOP_ASSIST_TOOL_WIRE_NAMES = [
  'observe_app',
  'point_to_control',
  'propose_edit',
] as const

/** Non-prompting macOS privacy permission statuses inspected by the signed helper. */
export interface DesktopAssistPermissionState {
  readonly accessibility: boolean
  readonly inputMonitoring: boolean
  readonly screenRecording: boolean
}

/** Allowed macOS System Settings Privacy & Security pane targets. */
export type DesktopAssistPrivacyPane =
  | 'accessibility'
  | 'input-monitoring'
  | 'screen-recording'

/** Window bounds in global screen coordinates (points). */
export interface DesktopAssistWindowBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** One visible user window belonging to a running local application. */
export interface DesktopAssistWindowCandidate {
  readonly windowId: number
  readonly title: string
  readonly order: number
  readonly bounds: DesktopAssistWindowBounds
  readonly document?: string | undefined
}

/** Running local desktop application candidate grouped by PID for the app picker. */
export interface DesktopAssistRunningAppCandidate {
  readonly pid: number
  readonly appName: string
  readonly bundleId: string
  readonly signingTeam: string
  readonly version: string
  readonly titlesSuppressed: boolean
  readonly ambiguousTitles: boolean
  readonly windows: readonly DesktopAssistWindowCandidate[]
}

/** Closed quick-prepare target applications that Host can launch or open a clean draft for on demand. */
export type DesktopAssistQuickAppTarget = 'textedit-new' | 'notes'

/** Result returned after preparing a quick target app or clean draft window on macOS. */
export interface DesktopAssistPrepareQuickAppResult {
  readonly ok: boolean
  readonly pid?: number | undefined
  readonly bundleId?: string | undefined
  readonly appName?: string | undefined
  readonly signingTeam?: string | undefined
  readonly version?: string | undefined
  readonly windowId?: number | undefined
  readonly document?: string | undefined
  readonly reason?: string | undefined
}

/** Terminal summary of the most recently completed desktop assistance run owned by this Host. */
export interface DesktopAssistCompletedRunView {
  readonly runId: string
  readonly sessionId?: string | undefined
  readonly appDisplayName: string
  readonly mode: 'guide' | 'edit'
  readonly outcome: string
  readonly verifiedEdits: number
  readonly summary: string
  readonly error?: string | undefined
}

/** Summary of an active supervised assistance run owned by this Host. */
export interface DesktopAssistActiveRunView {
  readonly runId: string
  readonly mode: 'guide' | 'edit'
  readonly appDisplayName: string
  readonly targetPid: number
  readonly status: 'awaiting-confirm' | 'running' | 'paused'
  readonly lastGuidance?: string | undefined
  readonly sessionId?: string | undefined
}

/** Responsible `.app` bundle and signing metadata shown in the permission guide. */
export interface DesktopAssistResponsibleBuildInfo {
  readonly sealedBundleDetected: boolean
  readonly appBundlePath?: string | undefined
  readonly signingMode: 'internal-adhoc' | 'public-developer-id' | 'unverified'
  readonly cdHash?: string | undefined
  readonly teamId?: string | undefined
}

/** Approved model route summary displayed in task preparation. */
export interface DesktopAssistApprovedRouteView {
  readonly providerId: string
  readonly modelId: string
  readonly endpointUrl: string
}

/** Read-only setup, permission, running-app, and active-run snapshot for the setup modal. */
export interface DesktopAssistSetupSnapshot {
  readonly platformSupported: boolean
  readonly platform: string
  readonly arch: string
  readonly guideEnabled: boolean
  readonly editEnabled: boolean
  readonly imageAssistEnabled: boolean
  readonly canLaunchGuide: boolean
  readonly canLaunchEdit: boolean
  readonly approvedRoutes: readonly DesktopAssistApprovedRouteView[]
  readonly permissions?: DesktopAssistPermissionState | undefined
  readonly responsibleBuild: DesktopAssistResponsibleBuildInfo
  readonly runningApps: readonly DesktopAssistRunningAppCandidate[]
  readonly activeRun?: DesktopAssistActiveRunView | undefined
  readonly lastCompletedRun?: DesktopAssistCompletedRunView | undefined
  readonly blockers: readonly string[]
}

/** Input passed from the setup modal to trigger native macOS confirmation and launch. */
export interface DesktopAssistStartTaskInput {
  readonly mode: 'guide' | 'edit'
  readonly taskText: string
  readonly targetPid: number
  readonly targetBundleId: string
  readonly targetSigningTeam: string
  readonly targetVersion: string
  readonly appDisplayName: string
  readonly startingWindowId?: number | undefined
  readonly allowedDocuments?: readonly string[] | undefined
  readonly preferTextOnly: boolean
  readonly locale: 'en' | 'zh'
}

/** Outcome returned after native Start confirmation and worker handshake (or refusal). */
export interface DesktopAssistStartTaskResult {
  readonly ok: boolean
  readonly runId?: string | undefined
  readonly sessionId?: string | undefined
  readonly code?: string | undefined
  readonly reason?: string | undefined
}

/** Generic success/failure result for setup helper actions (`highlightWindow`, `openPrivacySettings`, `stopActiveTask`). */
export interface DesktopAssistSimpleActionResult {
  readonly ok: boolean
  readonly detail?: string | undefined
}

/** Compact metadata shape read by transcript tool cards for `observe_app`, `point_to_control`, and `propose_edit`. */
export interface DesktopAssistToolPresentationMeta {
  readonly tool: 'observe_app' | 'point_to_control' | 'propose_edit'
  readonly ok: boolean
  readonly actionId?: string | undefined
  readonly fieldLabel?: string | undefined
  readonly fallbackToText?: boolean | undefined
  readonly outcome?: string | undefined
}

/** Client-localizable reconciled outcome classification returned by `session.readRecoveryActions`. */
export type AssistClientRecoveryOutcome =
  | 'verified'
  | 'verified-cancelled'
  | 'verified-unavailable'
  | 'not-submitted'
  | 'rejected'
  | 'unresolved'

/** Sanitized read-only recovery row returned by `session.readRecoveryActions`. */
export interface AssistClientRecoverySummary {
  readonly sessionId: string
  readonly actionId: string
  readonly fieldLabel: string
  readonly outcome: AssistClientRecoveryOutcome
  readonly recoveryEligible: boolean
}

/** Request payload accepted by `session.readRecoveryActions`. */
export type AssistClientRecoveryReadRequest =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'orphaned' }

/** Response value returned by `session.readRecoveryActions`. */
export type AssistClientRecoveryReadValue =
  | { readonly status: 'unavailable' }
  | { readonly status: 'ok'; readonly actions: readonly AssistClientRecoverySummary[] }

/** Request payload accepted by `session.runRecoveryCheck`. */
export interface AssistClientRecoveryCheckRequest {
  readonly sessionId: string
  readonly actionId: string
}

/** Response value returned by `session.runRecoveryCheck`. */
export type AssistClientRecoveryCheckValue =
  | { readonly status: 'checked'; readonly empty: boolean }
  | { readonly status: 'cancelled' | 'manual-inspection' | 'unavailable' }

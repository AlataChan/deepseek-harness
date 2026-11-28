/**
 * Pure client-safe contracts, stage unions, and constants shared across
 * the Host `desktopBrowser` Remote and Client UI.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/types
 */

/** Canonical preset identifier registered when host platform is macOS arm64. */
export const BROWSER_OPERATION_PRESET_ID = 'browser-operation'

/** Fixed six read-only browser-operation tool wire names exposed by B1. */
export const BROWSER_OPERATION_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_link_url',
  'browser_tabs',
  'browser_read',
  'browser_close',
] as const

/** Supported task template identifiers in the Web Operation panel. */
export type BrowserTaskTemplateId = 'public-collect' | 'local-draft'

/** Honest lifecycle stage for pinned `agent-browser 0.43.0` and browser readiness. */
export type BrowserPrepStage =
  | 'unsupported'
  | 'conflict'
  | 'not_ready'
  | 'checking'
  | 'preparing'
  | 'ready'
  | 'failed'
  | 'canceled'

/** Diagnostic status returned by `desktopBrowser.getStatus` and preparation actions. */
export interface DesktopBrowserStatus {
  /** Whether the host platform satisfies the macOS arm64 qualification gate. */
  readonly supportedPlatform: boolean
  /** Resolved host platform string. */
  readonly platform: string
  /** Resolved CPU architecture string. */
  readonly arch: string
  /** Whether the `browser-operation` preset is currently registered on this Host. */
  readonly presetAvailable: boolean
  /** Canonical preset identifier (`browser-operation`). */
  readonly presetId: string
  /** Current readiness / first-use preparation stage. */
  readonly stage: BrowserPrepStage
  /** Whether pinned `agent-browser 0.43.0` passes SHA-256 verification. */
  readonly dependencyReady: boolean
  /** Whether a qualified system Chromium/Chrome/Edge executable is present. */
  readonly browserReady: boolean
  /** Whether another `browserUse` provider owns the Host slot. */
  readonly providerConflict: boolean
  /** Count of active isolated browser runtime sessions on Host. */
  readonly activeSessions: number
  /** Downloaded bytes reported during active preparation (`0` when idle). */
  readonly downloadedBytes: number
  /** Total expected artifact bytes when known. */
  readonly totalBytes?: number | undefined
  /** Honest human-readable diagnostic summary. */
  readonly message: string
  /** Machine-readable readiness or error classification from Host. */
  readonly code?: 'NEED_SETUP' | 'CHECKSUM_MISMATCH' | 'PROVIDER_CONFLICT' | 'UNSUPPORTED_PLATFORM' | undefined
  /** Provider conflict explanation when `providerConflict` is true. */
  readonly conflictReason?: string | undefined
}

/** Mutation outcome returned by `desktopBrowser.prepare` and `desktopBrowser.cancelPrepare`. */
export interface DesktopBrowserActionResult {
  readonly ok: boolean
  readonly status: DesktopBrowserStatus
  readonly error?: string | undefined
}

/** Compact durable metadata stored on persisted `browser_*` tool result nodes. */
export interface BrowserPresentationMeta {
  readonly kind: 'navigate' | 'snapshot' | 'link_url' | 'tabs' | 'read' | 'screenshot' | 'close'
  readonly ok: boolean
  readonly code?: string | undefined
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly truncated?: boolean | undefined
  readonly attachmentId?: string | undefined
}

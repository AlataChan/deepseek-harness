/**
 * Pure types of the permission domain: the ONE home of the `permissions`
 * projection-key declaration plus its payload types, free of this package's
 * host-side value imports (cordis, schemastery). Two namespace projections
 * serve it — the package root re-export for host consumers, `./client` (the
 * browser half-entry's re-export) for client aggregates — with zero content
 * duplication.
 *
 * @module @deepseek-ai/dsh-permission-presets/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** Presentation for an available preset or the derived `custom` current value. */
export interface PresetOption {
  /** Stable option value: a configured preset key, live `auto`, or derived `custom`. */
  value: string
  /** The display label. */
  name: string
  /** One user-facing sentence on what the value means; omitted when not configured. */
  description?: string
}

/**
 * Process-level permission catalog. It changes with live contributions and is
 * deliberately separate from Session history.
 */
export interface PermissionCatalog {
  /** Every currently selectable preset, in contribution order. */
  options: PresetOption[]
  /** Configured presets eligible as defaults for future sessions. */
  defaultOptions: PresetOption[]
  /** Effective default when the Config field is omitted. */
  defaultPreset: string
}

/** Whole `permissions` Session projection: current durable selection only. */
export interface PermissionSelection {
  /** The effective current value: a configured preset key, `auto`, or `custom`. */
  currentValue: string
}

/** Request to issue a time-bounded confined task- or workspace-scoped permission grant. */
export interface GrantScopedPermissionRequest {
  /** Whether the grant applies to one task session or to a registered workspace. */
  readonly scope: 'task' | 'workspace'
  /** Confined sandbox mode active while the grant holds (`danger-full-access` is never permitted). */
  readonly mode: 'workspace-write'
  /** Capability surfaces covered by this grant. */
  readonly capabilities: readonly ('filesystem' | 'command')[]
  /** Registered `WorkspaceId` resolved via the live workspace registry. */
  readonly workspaceId: WorkspaceId
  /** Target session id (required when `scope` is `'task'`). */
  readonly sessionId?: SessionId
  /** Time-to-live in positive milliseconds (`expiresAt = now + ttlMs`). */
  readonly ttlMs: number
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The selectable process catalog changed. Payload-free by design:
     * consumers subscribe first, then re-read the complete catalog.
     * @mode emit
     */
    'permission-presets/catalog-changed'(): void
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The session's current permission, folded from the three whole-value
     * knob events (`permission/preset`, `sandbox/mode`, `approval/policy`)
     * over the composition defaults. Selectable options come from the
     * process-level catalog Remote. Key absence means no permission service
     * is composed — clients hide the control.
     */
    permissions: PermissionSelection
  }
}

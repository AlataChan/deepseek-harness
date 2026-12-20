/**
 * Reactive discovery store and shared draft/retry session cache for joined
 * Cloud Projects surfaced in the Desktop sidebar and `main` slot.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/cloud-discovery-store
 */

import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CloudJoinedProjectsResult,
  CloudProjectSummary,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import {
  buildCloudProjectScopeKey,
  createEmptyCloudProjectDraft,
  isCloudAuthOrDisconnectError,
  type CloudProjectDraftState,
  type CloudRetrySlot,
} from './CloudProjectPanel.tsx'
import type { CloudProjectWorkbenchOps } from './rpc-client.ts'

/** Prefix shared by every joined Cloud Project sidebar/main panel identifier. */
export const CLOUD_PROJECT_PANEL_PREFIX = 'project-workspace:cloud:'

/**
 * Build the `sidebar.panellist` and `main` slot identity for one joined Cloud Project.
 * @param projectCode - Cloud project code.
 * @returns Main panel identifier for that joined project.
 */
export function cloudProjectPanelId(projectCode: string): MainPanelId {
  return `${CLOUD_PROJECT_PANEL_PREFIX}${projectCode}` as MainPanelId
}

/**
 * Extract the cloud `projectCode` from a sidebar/main panel identifier when it
 * addresses a direct joined Cloud Project entry.
 * @param panelId - Active or target main panel identifier.
 * @returns Project code when matched, or null for non-cloud panels.
 */
export function parseCloudProjectPanelId(panelId: MainPanelId | null | undefined): string | null {
  if (typeof panelId !== 'string' || !panelId.startsWith(CLOUD_PROJECT_PANEL_PREFIX)) return null
  const code = panelId.slice(CLOUD_PROJECT_PANEL_PREFIX.length)
  return code.length > 0 ? code : null
}

/**
 * Format the sidebar row label for one joined Cloud Project.
 * @param project - Joined cloud project summary.
 * @returns Human-readable organization and project code label.
 */
export function formatCloudProjectSidebarLabel(project: CloudProjectSummary): string {
  return `${project.organizationName} / ${project.projectCode}`
}

/** Snapshot exposed by {@link CloudProjectDiscoveryStore}. */
export interface CloudProjectDiscoverySnapshot {
  readonly discovery: CloudJoinedProjectsResult | null
  readonly error: { readonly message: string; readonly isAuthOrDisconnect: boolean } | null
}

/** Reactive client-wide discovery store for joined Cloud Projects. */
export interface CloudProjectDiscoveryStore {
  readonly observable: HostObservable<CloudProjectDiscoverySnapshot>
  readonly refresh: (options?: {
    readonly silent?: boolean
    readonly fallbackError?: string
  }) => Promise<CloudJoinedProjectsResult | null>
  readonly reportAuthOrDisconnect: (message?: string) => void
  readonly dispose: () => void
}

/** Options for {@link createCloudProjectDiscoveryStore}. */
export interface CreateCloudProjectDiscoveryStoreOptions {
  readonly cloudOps: CloudProjectWorkbenchOps | undefined
  readonly onAllowedScopesChange?: (allowedScopes: ReadonlySet<string>) => void
}

const UNENROLLED_DISCOVERY: CloudJoinedProjectsResult = {
  enrolled: false,
  organizationName: null,
  memberId: null,
  projects: [],
}

/**
 * Create a client-lifetime reactive store for joined Cloud Project discovery.
 * Fences out-of-order responses with a monotonic sequence number and abort
 * signal, clears cached enrollment immediately on auth/disconnect errors, and
 * notifies callers with the active `(tenantId, memberId, projectCode)` scope set.
 * @param options - Cloud RPC face and optional scope-pruning callback.
 * @returns Discovery store handle.
 */
export function createCloudProjectDiscoveryStore(
  options: CreateCloudProjectDiscoveryStoreOptions,
): CloudProjectDiscoveryStore {
  let snapshot: CloudProjectDiscoverySnapshot = { discovery: null, error: null }
  const listeners = new Set<() => void>()
  let seq = 0
  let controller: AbortController | null = null
  const state = { disposed: false }

  const emit = (next: CloudProjectDiscoverySnapshot): void => {
    snapshot = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const isStale = (callSeq: number, signal: AbortSignal): boolean => (
    state.disposed || signal.aborted || seq !== callSeq
  )

  const refresh: CloudProjectDiscoveryStore['refresh'] = async (refreshOptions) => {
    const cloudOps = options.cloudOps
    if (state.disposed || cloudOps === undefined) return null

    const nextController = new AbortController()
    controller?.abort()
    controller = nextController
    const callSeq = ++seq

    try {
      const res = await cloudOps.listJoinedProjects(nextController.signal)
      if (isStale(callSeq, nextController.signal)) {
        return null
      }
      const allowedScopes = new Set<string>(
        res.enrolled
          ? res.projects.map(p => buildCloudProjectScopeKey(p.tenantId, res.memberId, p.projectCode))
          : [],
      )
      options.onAllowedScopesChange?.(allowedScopes)
      emit({
        discovery: res,
        error: !res.enrolled && refreshOptions?.fallbackError !== undefined
          ? { message: refreshOptions.fallbackError, isAuthOrDisconnect: true }
          : null,
      })
      return res
    } catch (error: unknown) {
      if (isStale(callSeq, nextController.signal)) {
        return null
      }
      const message = error instanceof Error ? error.message : String(error)
      if (isCloudAuthOrDisconnectError(error)) {
        const wasEnrolled = snapshot.discovery?.enrolled === true
        options.onAllowedScopesChange?.(new Set())
        emit({
          discovery: UNENROLLED_DISCOVERY,
          error: !refreshOptions?.silent && (wasEnrolled || refreshOptions?.fallbackError !== undefined)
            ? { message: refreshOptions?.fallbackError ?? message, isAuthOrDisconnect: true }
            : null,
        })
      } else if (!refreshOptions?.silent) {
        emit({
          discovery: snapshot.discovery,
          error: { message, isAuthOrDisconnect: false },
        })
      }
      return null
    } finally {
      if (controller === nextController) {
        controller = null
      }
    }
  }

  const reportAuthOrDisconnect = (message?: string): void => {
    if (state.disposed) return
    seq += 1
    controller?.abort()
    controller = null
    options.onAllowedScopesChange?.(new Set())
    emit({
      discovery: UNENROLLED_DISCOVERY,
      error: message !== undefined ? { message, isAuthOrDisconnect: true } : null,
    })
  }

  const dispose = (): void => {
    state.disposed = true
    seq += 1
    controller?.abort()
    controller = null
    listeners.clear()
  }

  return {
    observable: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        if (state.disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    refresh,
    reportAuthOrDisconnect,
    dispose,
  }
}

/** Shared client-lifetime draft and retry-slot store surviving sidebar panel switches. */
export interface SharedCloudSessionStore {
  readonly observable: HostObservable<Readonly<Record<string, CloudProjectDraftState>>>
  readonly setDraftForScope: (
    scopeKey: string,
    defaultProjectCode: string,
    updater: (prev: CloudProjectDraftState) => CloudProjectDraftState,
  ) => void
  readonly prune: (allowedScopes: ReadonlySet<string>) => void
  readonly retrySlotsRef: { readonly current: Record<string, CloudRetrySlot> }
  readonly dispose: () => void
}

/**
 * Create a client-lifetime cache for per-scope Cloud Project drafts, explicit
 * local folder choices, and retry-stable operation IDs.
 * @returns Shared session cache handle.
 */
export function createSharedCloudSessionStore(): SharedCloudSessionStore {
  let drafts: Readonly<Record<string, CloudProjectDraftState>> = {}
  let allowedScopes: ReadonlySet<string> | null = null
  const retrySlotsRef: { current: Record<string, CloudRetrySlot> } = { current: {} }
  const listeners = new Set<() => void>()
  let disposed = false

  const emit = (next: Readonly<Record<string, CloudProjectDraftState>>): void => {
    drafts = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  return {
    observable: {
      getSnapshot: () => drafts,
      subscribe(listener) {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    setDraftForScope(scopeKey, defaultProjectCode, updater) {
      if (disposed) return
      if (allowedScopes !== null && !allowedScopes.has(scopeKey)) return
      const existing = Object.prototype.hasOwnProperty.call(drafts, scopeKey) ? drafts[scopeKey] : undefined
      const prevDraft = existing ?? createEmptyCloudProjectDraft(defaultProjectCode)
      const nextDraft = updater(prevDraft)
      if (nextDraft === prevDraft) return
      emit({ ...drafts, [scopeKey]: nextDraft })
    },
    prune(nextAllowedScopes) {
      if (disposed) return
      allowedScopes = new Set(nextAllowedScopes)
      let changed = false
      const next: Record<string, CloudProjectDraftState> = {}
      for (const [key, value] of Object.entries(drafts)) {
        if (allowedScopes.has(key)) {
          next[key] = value
        } else {
          changed = true
        }
      }
      const slots = retrySlotsRef.current
      for (const [slotKey, entry] of Object.entries(slots)) {
        if (!allowedScopes.has(entry.scopeKey)) {
          Reflect.deleteProperty(slots, slotKey)
        }
      }
      if (changed) emit(next)
    },
    retrySlotsRef,
    dispose() {
      disposed = true
      drafts = {}
      allowedScopes = null
      retrySlotsRef.current = {}
      listeners.clear()
    },
  }
}

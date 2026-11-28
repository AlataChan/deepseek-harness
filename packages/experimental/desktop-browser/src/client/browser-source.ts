/**
 * Client-side shared observable state backed by the `desktopBrowser` Remote namespace.
 * Refreshes readiness on demand, polls only while preparation is active, and keeps
 * entered template form drafts intact across workspace checks and modal closes.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/browser-source
 */

import { useSyncExternalStore } from 'react'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { DesktopBrowserActionResult, DesktopBrowserStatus } from '../types.ts'
import { EMPTY_BROWSER_TASK_DRAFT, type BrowserTaskDraft } from './locales.ts'

/** Minimal Remote contract consumed by the browser UI. */
export interface DesktopBrowserRemote {
  getStatus(): Promise<RemoteResult<DesktopBrowserStatus>>
  prepare(): Promise<RemoteResult<DesktopBrowserActionResult>>
  cancelPrepare(): Promise<RemoteResult<DesktopBrowserActionResult>>
}

/** Combined UI snapshot consumed by the modal, entries, and tool cards. */
export interface DesktopBrowserUiState {
  status: DesktopBrowserStatus | null
  loading: boolean
  error: string | null
  modalOpen: boolean
  draft: BrowserTaskDraft
}

/** External store controller coordinating Remote polling, setup cancellation, and form draft state. */
export interface BrowserSource {
  readonly store: SnapshotStore<DesktopBrowserUiState>
  refresh(): Promise<DesktopBrowserStatus | null>
  prepare(): Promise<DesktopBrowserActionResult | null>
  cancelPrepare(): Promise<DesktopBrowserActionResult | null>
  openModal(): void
  closeModal(): void
  updateDraft(patch: Partial<BrowserTaskDraft>): void
  resetDraft(): void
  dispose(): void
}

const POLL_INTERVAL_MS = 250

/**
 * Create the shared {@link BrowserSource} for `registerUi`.
 * @param remote - Mounted `desktopBrowser` Remote namespace, or undefined when unavailable.
 * @returns Shared store controller and cleanup handle.
 */
export function createBrowserSource(remote: DesktopBrowserRemote | undefined): BrowserSource {
  const store = createSnapshotStore<DesktopBrowserUiState>({
    status: null,
    loading: false,
    error: null,
    modalOpen: false,
    draft: EMPTY_BROWSER_TASK_DRAFT,
  })

  let pollTimer: ReturnType<typeof setInterval> | undefined
  let disposed = false
  const isDisposed = (): boolean => disposed

  const stopPolling = (): void => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }

  const startPolling = (): void => {
    if (pollTimer !== undefined || isDisposed() || remote === undefined) return
    pollTimer = setInterval(() => {
      void refresh()
    }, POLL_INTERVAL_MS)
  }

  const refresh = async (): Promise<DesktopBrowserStatus | null> => {
    if (isDisposed() || remote === undefined) return null
    store.update((s) => { s.loading = true })
    try {
      const result = await remote.getStatus()
      if (isDisposed()) return null
      if (!result.ok) {
        store.update((s) => {
          s.loading = false
          s.error = result.error.message
        })
        return null
      }
      store.update((s) => {
        s.status = result.value
        s.loading = false
        s.error = null
      })
      if (result.value.stage === 'checking' || result.value.stage === 'preparing') {
        startPolling()
      } else {
        stopPolling()
      }
      return result.value
    } catch (error) {
      if (!isDisposed()) {
        store.update((s) => {
          s.loading = false
          s.error = error instanceof Error ? error.message : String(error)
        })
      }
      return null
    }
  }

  const prepare = async (): Promise<DesktopBrowserActionResult | null> => {
    if (isDisposed() || remote === undefined) return null
    startPolling()
    store.update((s) => {
      s.loading = true
      s.error = null
      if (s.status !== null) {
        s.status = { ...s.status, stage: 'checking' }
      }
    })
    try {
      const result = await remote.prepare()
      stopPolling()
      if (isDisposed()) return null
      if (!result.ok) {
        store.update((s) => {
          s.loading = false
          s.error = result.error.message
        })
        return null
      }
      store.update((s) => {
        s.status = result.value.status
        s.loading = false
        s.error = result.value.ok ? null : (result.value.error ?? null)
      })
      return result.value
    } catch (error) {
      stopPolling()
      if (!isDisposed()) {
        store.update((s) => {
          s.loading = false
          s.error = error instanceof Error ? error.message : String(error)
        })
      }
      return null
    }
  }

  const cancelPrepare = async (): Promise<DesktopBrowserActionResult | null> => {
    if (isDisposed() || remote === undefined) return null
    try {
      const result = await remote.cancelPrepare()
      stopPolling()
      if (isDisposed()) return null
      if (!result.ok) {
        store.update((s) => { s.error = result.error.message })
        return null
      }
      store.update((s) => {
        s.status = result.value.status
        s.loading = false
        s.error = result.value.error ?? null
      })
      return result.value
    } catch (error) {
      stopPolling()
      if (!isDisposed()) {
        store.update((s) => { s.error = error instanceof Error ? error.message : String(error) })
      }
      return null
    }
  }

  return {
    store,
    refresh,
    prepare,
    cancelPrepare,
    openModal: () => {
      store.update((s) => { s.modalOpen = true })
      void refresh()
    },
    closeModal: () => {
      stopPolling()
      store.update((s) => { s.modalOpen = false })
    },
    updateDraft: (patch) => {
      store.update((s) => { s.draft = { ...s.draft, ...patch } })
    },
    resetDraft: () => {
      store.update((s) => { s.draft = EMPTY_BROWSER_TASK_DRAFT })
    },
    dispose: () => {
      disposed = true
      stopPolling()
    },
  }
}

/**
 * Subscribe a React component to a slice of {@link DesktopBrowserUiState}.
 * @param source - Shared browser source.
 * @param selector - Slice selector returning a stable value.
 * @returns Selected slice updated on store notifications.
 */
export function useBrowserSource<T>(
  source: BrowserSource,
  selector: (state: DesktopBrowserUiState) => T,
): T {
  return useSyncExternalStore(
    listener => source.store.subscribe(listener),
    () => selector(source.store.getSnapshot()),
  )
}

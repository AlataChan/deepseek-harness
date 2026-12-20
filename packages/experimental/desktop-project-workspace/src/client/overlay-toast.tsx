/**
 * On-demand `shell.overlay` toast host for Desktop Project Space transient
 * notices. Registers zero `shell.overlay` entries at startup and mounts a
 * temporary entry only while a notice is actively displaying, so notices
 * outlive panel unmount (such as navigating directly into a newly submitted
 * Local Companion session) and clean up immediately after dismissal.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/overlay-toast
 */

import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { NS } from './locales.ts'

/** One active app-wide toast notice rendered in `shell.overlay`. */
export interface ProjectOverlayToastState {
  readonly seq: number
  readonly text: string
}

/** Injected face for {@link ProjectWorkspaceOverlayToast}. */
export interface ProjectOverlayToastInjected {
  readonly hooks: {
    readonly toast: HostObservable<ProjectOverlayToastState | null>
  }
  readonly dismiss: (expectedSeq: number) => void
}

/** Props for the transient `shell.overlay` toast entry. */
export type ProjectWorkspaceOverlayToastProps = PropsRuntime<'shell.overlay'>
  & PropsLocale<'desktop-project-workspace'>
  & InjectFace<ProjectOverlayToastInjected>

/**
 * Render the active Project Space overlay toast above all columns.
 * @param props - Overlay slot runtime, active toast hook, and dismiss callback.
 * @returns Floating toast banner or null when idle.
 */
export function ProjectWorkspaceOverlayToast({ useToast, dismiss }: ProjectWorkspaceOverlayToastProps): ReactNode {
  const active = useToast(current => current)
  if (active === null) return null
  return (
    <Toast
      key={`project-workspace-overlay-toast-${String(active.seq)}`}
      text={active.text}
      tone="success"
      onDone={() => { dismiss(active.seq) }}
    />
  )
}

/** Controller managing lazy `shell.overlay` registration for transient Project Space notices. */
export interface ProjectOverlayToastController {
  /**
   * Show one transient success notice in `shell.overlay` when the full layout
   * frame is mounted; returns false in isolated harnesses that do not render
   * `shell.overlay` so callers can fall back cleanly.
   * @param text - Localized notice copy.
   * @returns True when mounted in `shell.overlay`, false when unavailable.
   */
  readonly show: (text: string) => boolean
  /** Clear any active toast and dispose its `shell.overlay` registration. */
  readonly dispose: () => void
}

/**
 * Create a lazy `shell.overlay` toast controller bound to the plugin context.
 * @param ctx - Client plugin context.
 * @returns Controller with `show` and `dispose`.
 */
export function createProjectOverlayToastController(ctx: ClientContext): ProjectOverlayToastController {
  let state: ProjectOverlayToastState | null = null
  let seq = 0
  let disposed = false
  let disposeSlot: (() => void) | null = null
  const listeners = new Set<() => void>()

  const publish = (next: ProjectOverlayToastState | null): void => {
    state = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const unmountSlot = (): void => {
    const cleanup = disposeSlot
    disposeSlot = null
    cleanup?.()
  }

  const dismiss = (expectedSeq: number): void => {
    if (disposed || state === null || state.seq !== expectedSeq) return
    publish(null)
    unmountSlot()
  }

  const toastObservable: HostObservable<ProjectOverlayToastState | null> = {
    getSnapshot: () => state,
    subscribe(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  const show = (text: string): boolean => {
    if (disposed) return false
    // Only route to shell.overlay when the full layout frame (which renders
    // shell.overlay) is active; isolated test frames without ui-layout keep
    // panel-local rendering so their assertions still see every Toast.
    if (ctx.get('layout') === undefined || ctx.slots.spec('shell.overlay') === undefined) {
      return false
    }
    seq += 1
    publish({ seq, text })
    if (disposeSlot === null) {
      disposeSlot = ctx.slots.register({
        name: 'shell.overlay',
        id: 'desktop-project-workspace.toast',
        locale: NS,
        inject: (): ProjectOverlayToastInjected => ({
          hooks: { toast: toastObservable },
          dismiss,
        }),
      }, ProjectWorkspaceOverlayToast)
    }
    return true
  }

  const dispose = (): void => {
    disposed = true
    publish(null)
    unmountSlot()
    listeners.clear()
  }

  return { show, dispose }
}

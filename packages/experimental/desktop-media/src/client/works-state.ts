/**
 * Shared open flag for the Works button and overlay.
 * @module @deepseek-ai/dsh-experimental-desktop-media/client/works-state
 */

type Listener = () => void

let open = false
let destination: 'works' | 'project' = 'works'
const listeners = new Set<Listener>()

/**
 * Whether the Works overlay is open.
 * @returns current open flag.
 */
export function worksOpen(): boolean {
  return open
}

/** Whether the open action selected the project editor.
 * @returns the requested initial panel.
 */
export function worksProjectsRequested(): boolean {
  return destination === 'project'
}

/**
 * Open or close the Works overlay.
 * @param next - next open flag.
 * @param target - initial section when opening.
 */
export function setWorksOpen(next: boolean, target: 'works' | 'project' = 'works'): void {
  if (open === next && destination === target) return
  open = next
  destination = target
  for (const listener of listeners) listener()
}

/**
 * Subscribe to Works open-flag changes.
 * @param listener - called after the flag changes.
 * @returns disposer.
 */
export function subscribeWorks(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

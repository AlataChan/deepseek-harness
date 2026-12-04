/** IM settings use the directory interaction selected by the current desktop or web profile. */
import { useEffect, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { ImSettings, type ImSettingsInjected } from './ImSettings.tsx'

/** One active directory selection for the mounted settings section. */
export class ImDirectoryPicker {
  private pending: ReturnType<typeof Promise.withResolvers<string | null>> | undefined
  private readonly listeners = new Set<() => void>()

  /** @returns The current selection request, stable until the operator closes the chooser. */
  snapshot = () => this.pending
  /**
   * @param listener - Called when the dialog opens or closes.
   * @returns Unsubscribe function.
   */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** @returns The chosen absolute directory or null on dismissal. */
  pick = (): Promise<string | null> => {
    if (this.pending) return Promise.resolve(null)
    const request = Promise.withResolvers<string | null>()
    this.pending = request
    for (const listener of this.listeners) listener()
    return request.promise
  }

  /** @param path - Selected directory, or null when settings or the chooser closes. */
  finish = (path: string | null) => {
    this.settle((request) => { request.resolve(path) })
  }

  /** @param message - Error reported by the configured directory interaction. */
  fail = (message: string) => {
    this.settle((request) => { request.reject(new Error(message)) })
  }

  private settle(resolve: (request: NonNullable<ImDirectoryPicker['pending']>) => void): void {
    const request = this.pending
    if (!request) return
    this.pending = undefined
    resolve(request)
    for (const listener of this.listeners) listener()
  }
}

/**
 * @param props - Settings actions and the profile's browse or native picker.
 * @returns IM settings with its directory dialog.
 */
export function ImSettingsWithDirectoryPicker({ picker, renderSlot, actions, t }: ImSettingsInjected
  & PropsLocale<'desktop-im'> & PropsRenderSlots<'settings.workspace.directoryFlow'> & { picker: ImDirectoryPicker }) {
  const pending = useSyncExternalStore(picker.subscribe, picker.snapshot, picker.snapshot)
  useEffect(() => () => { picker.finish(null) }, [picker])
  return <>
    <ImSettings actions={actions} t={t} />
    {pending && renderSlot('settings.workspace.directoryFlow', {
      open: true, busy: false, onPicked: picker.finish, onCancel: () => { picker.finish(null) }, onError: picker.fail,
    })}
  </>
}

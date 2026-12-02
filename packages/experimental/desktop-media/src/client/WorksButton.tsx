/**
 * Sidebar footer Works trigger.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { IconPlayOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { NS } from './locales.ts'
import type { WorkbenchStore } from './workbench-store.ts'
import { setWorksOpen, subscribeWorks, worksOpen } from './works-state.ts'
import css from './WorksButton.module.css'

/** Optional workbench activity store injected into the Works sidebar button. */
export interface WorksButtonInjected {
  readonly store?: WorkbenchStore | undefined
}

/** Full props of the sidebar Works button. */
export type WorksButtonProps =
  PropsRuntime<'sidebar.footer.action'>
  & InjectFace<WorksButtonInjected>
  & PropsLocale<typeof NS>

/**
 * Render the Works footer action. Collapsed sidebars show only the icon.
 * @param props - column width, optional activity store, and locale.
 * @returns the footer button.
 */
export function WorksButton({ wide, store, t }: WorksButtonProps) {
  const button = useRef<HTMLButtonElement>(null)
  const [, setTick] = useState(0)
  useEffect(() => subscribeWorks(() => {
    setTick(n => n + 1)
    if (!worksOpen()) button.current?.focus()
  }), [])
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? (() => () => {}),
    () => store?.getSnapshot(),
    () => store?.getSnapshot(),
  )
  const attentionCount = (snapshot?.activity.activeJobs ?? 0) + (snapshot?.activity.pendingApprovals ?? 0)
  const label = t('works.button')
  return (
    <button
      ref={button}
      type="button"
      className={wide ? css.wide : css.rail}
      aria-label={label}
      aria-expanded={worksOpen()}
      onClick={() => { setWorksOpen(!worksOpen()) }}
    >
      <IconPlayOutlineRegular size={16} />
      {wide ? <span>{label}</span> : null}
      {attentionCount > 0 ? (
        <span aria-label={t('works.badgeLabel')}>({attentionCount})</span>
      ) : null}
    </button>
  )
}

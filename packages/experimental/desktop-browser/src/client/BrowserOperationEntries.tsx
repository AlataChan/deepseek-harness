/**
 * Discoverable Web Operation triggers on both the blank-session 专业能力 menu
 * (`conversation.hero.capabilities.item`) and active session composer (`conversation.input.left`).
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/BrowserOperationEntries
 */

import { useEffect } from 'react'
import { IconGlobeOutlineRegular, MenuItemButton, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-experimental-desktop-ask-data/client'
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useBrowserSource, type BrowserSource } from './browser-source.ts'
import { NS } from './locales.ts'
import css from './BrowserOperationEntries.module.css'

/** Injected controller shared by both entry buttons. */
export interface BrowserEntryInjected {
  readonly source: BrowserSource
  readonly bindInputActions: (actions: InputActions | undefined) => void
  readonly isActiveBrowserPreset: () => boolean
}

/** Props for {@link BrowserCapabilitiesRow}. */
export type BrowserCapabilitiesRowProps =
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<BrowserEntryInjected>
  & PropsLocale<typeof NS>

/** Props for {@link BrowserComposerButton}. */
export type BrowserComposerButtonProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<BrowserEntryInjected>
  & PropsLocale<typeof NS>

/**
 * Render the 网页操作 menu item inside the Hero 专业能力 dropdown.
 * @param props - Menu owner close handler, shared source, and locale translator.
 * @returns MenuItemButton triggering the Web Operation modal.
 */
export function BrowserCapabilitiesRow({
  close, source, inputActions, bindInputActions, t,
}: BrowserCapabilitiesRowProps) {
  useEffect(() => {
    bindInputActions(inputActions)
    return () => { bindInputActions(undefined) }
  }, [bindInputActions, inputActions])

  return (
    <MenuItemButton
      data-desktop-browser-hero-item=""
      onSelect={() => {
        close()
        source.openModal()
      }}
    >
      <span className={css.menuRow}>
        <IconGlobeOutlineRegular size={14} />
        <span>{t('entry.label')}</span>
      </span>
    </MenuItemButton>
  )
}

/**
 * Render the compact 网页操作 trigger in the active conversation composer bar.
 * Enables discovery and launch from existing active sessions without returning home.
 * @param props - Session input runtime, shared source, and locale translator.
 * @returns Compact toolbar button opening the Web Operation modal.
 */
export function BrowserComposerButton({
  source, inputActions, bindInputActions, isActiveBrowserPreset, t,
}: BrowserComposerButtonProps) {
  const status = useBrowserSource(source, snap => snap.status)

  useEffect(() => {
    bindInputActions(inputActions)
    return () => { bindInputActions(undefined) }
  }, [bindInputActions, inputActions])

  const active = isActiveBrowserPreset()
  const unsupported = status?.stage === 'unsupported'

  return (
    <Tooltip label={unsupported ? t('notice.unsupportedPlatform') : t('entry.tooltip')} side="top" delayMs={400}>
      <button
        type="button"
        className={css.composerButton}
        data-desktop-browser-composer-entry=""
        data-active={active ? 'true' : 'false'}
        aria-label={t('entry.label')}
        onClick={() => { source.openModal() }}
      >
        <IconGlobeOutlineRegular size={13} />
        <span>{t('entry.label')}</span>
      </button>
    </Tooltip>
  )
}

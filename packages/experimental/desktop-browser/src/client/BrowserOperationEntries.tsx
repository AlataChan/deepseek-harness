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
  /**
   * Register one mounted entry's composer `InputActions` handle and return a
   * release disposer so unmounting a temporary entry (such as the overflow menu
   * row) never clears another still-mounted owner.
   */
  readonly bindInputActions: (actions: InputActions | undefined) => (() => void) | void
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
  close, presentation = 'row', source, inputActions, bindInputActions, t,
}: BrowserCapabilitiesRowProps) {
  useEffect(() => {
    const release = bindInputActions(inputActions)
    return () => { release?.() }
  }, [bindInputActions, inputActions])

  const act = (): void => {
    close()
    source.openModal()
  }

  if (presentation === 'card') {
    return (
      <button
        type="button"
        data-desktop-browser-hero-item=""
        data-capability-card-button=""
        data-capability-id="desktop-browser-entry"
        onClick={act}
      >
        <span data-capability-card-head="">
          <IconGlobeOutlineRegular size={15} />
          <span data-capability-card-title="">{t('entry.label')}</span>
        </span>
        <span data-capability-card-hint="">{t('entry.hint')}</span>
      </button>
    )
  }

  return (
    <MenuItemButton
      data-desktop-browser-hero-item=""
      onSelect={act}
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
    const release = bindInputActions(inputActions)
    return () => { release?.() }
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

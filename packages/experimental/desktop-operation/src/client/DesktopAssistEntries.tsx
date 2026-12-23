/**
 * Discoverable Desktop Assistance triggers on both the blank-session 专业能力 menu
 * (`conversation.hero.capabilities.item`) and active session composer (`conversation.input.left`).
 * Runs zero probes and preserves the active conversation, composer draft, and model choice.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/DesktopAssistEntries
 */

import { useEffect, useRef } from 'react'
import { IconInspectOutlineRegular, MenuItemButton, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-experimental-desktop-ask-data/client'
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useAssistSource, type AssistSource } from './assist-source.ts'
import { NS } from './locales.ts'
import css from './DesktopAssistEntries.module.css'

/** Injected controller shared by both entry buttons. */
export interface DesktopAssistEntryInjected {
  readonly source: AssistSource
  readonly bindInputActions: (
    actions: InputActions | undefined,
    readDraft?: () => string,
  ) => (() => void) | void
  readonly isViewingAssistHistory: () => boolean
}

const fallbackUseInput = <T,>(selector: (state: { readonly draft: string } | undefined) => T): T =>
  selector(undefined)

/** Props for {@link DesktopAssistCapabilitiesRow}. */
export type DesktopAssistCapabilitiesRowProps =
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<DesktopAssistEntryInjected>
  & PropsLocale<typeof NS>

/** Props for {@link DesktopAssistComposerButton}. */
export type DesktopAssistComposerButtonProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<DesktopAssistEntryInjected>
  & PropsLocale<typeof NS>

/**
 * Render the 桌面协助 item inside the Hero 专业能力 surface (card or overflow menu row).
 * @param props - Menu owner close handler, shared source, and locale translator.
 * @returns Capability card button or overflow menu item.
 */
export function DesktopAssistCapabilitiesRow({
  close, presentation, source, inputActions, useInput, bindInputActions, t,
}: DesktopAssistCapabilitiesRowProps) {
  const selectInput = useInput ?? fallbackUseInput
  const currentDraft = selectInput(s => s?.draft ?? '') ?? ''
  const draftRef = useRef(currentDraft)
  draftRef.current = currentDraft

  useEffect(() => {
    const release = bindInputActions(inputActions, () => draftRef.current)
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
        data-desktop-assist-hero-item=""
        data-capability-card-button=""
        data-capability-id="desktop-assist-entry"
        onClick={act}
      >
        <span data-capability-card-head="">
          <IconInspectOutlineRegular size={15} />
          <span data-capability-card-title="">{t('entry.label')}</span>
        </span>
        <span data-capability-card-hint="">{t('entry.hint')}</span>
      </button>
    )
  }

  return (
    <MenuItemButton
      data-desktop-assist-hero-item=""
      onSelect={act}
    >
      <span className={css.menuRow}>
        <IconInspectOutlineRegular size={14} />
        <span>{t('entry.label')}</span>
      </span>
    </MenuItemButton>
  )
}

/**
 * Render the compact 桌面协助 trigger in the active conversation composer bar.
 * @param props - Session input runtime, shared source, and locale translator.
 * @returns Compact toolbar button opening the Desktop Assistance modal.
 */
export function DesktopAssistComposerButton({
  source, inputActions, useInput, bindInputActions, isViewingAssistHistory, t,
}: DesktopAssistComposerButtonProps) {
  const activeRun = useAssistSource(source, snap => snap.snapshot?.activeRun)
  const selectInput = useInput ?? fallbackUseInput
  const currentDraft = selectInput(s => s?.draft ?? '') ?? ''
  const draftRef = useRef(currentDraft)
  draftRef.current = currentDraft

  useEffect(() => {
    const release = bindInputActions(inputActions, () => draftRef.current)
    return () => { release?.() }
  }, [bindInputActions, inputActions])

  const active = activeRun !== undefined || isViewingAssistHistory()

  return (
    <Tooltip
      label={activeRun !== undefined ? t('entry.activeTooltip') : t('entry.tooltip')}
      side="top"
      delayMs={400}
    >
      <button
        type="button"
        className={css.composerButton}
        data-desktop-assist-composer-entry=""
        data-active={active ? 'true' : 'false'}
        aria-label={t('entry.label')}
        onClick={() => { source.openModal() }}
      >
        <IconInspectOutlineRegular size={13} />
        <span>{t('entry.label')}</span>
      </button>
    </Tooltip>
  )
}

/**
 * Hero capability entries for specialist assistants: 公益项目助手 (`commerce-mode.ngo`)
 * and 电商助手 (`commerce-mode.commerce`), contributed to
 * `conversation.hero.capabilities.item` as pinnable cards or overflow menu rows,
 * plus a lower-precedence `conversation.hero.belowComposer` fallback menu active
 * only when Ask Data's capability strip is absent.
 */

import { useState } from 'react'
import {
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconSparkleRegular,
  Menu,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-experimental-desktop-ask-data/client'
import css from './CommerceChip.module.css'
import type { CommerceKey } from './locales.ts'

/** Which specialist action a `conversation.hero.capabilities.item` entry represents. */
export type SpecialistCapabilityAction = 'ngo' | 'commerce'

/** Actions injected into a specialist capability entry. */
export interface SpecialistCapabilityInjected {
  /** Specialist mode represented by this entry. */
  readonly action: SpecialistCapabilityAction
  /** Open the commerce source gate or stage the public-service preset. */
  readonly open: () => void
}

/** Full props of one specialist capability item. */
export type SpecialistCapabilityItemProps =
  Pick<
    PropsRuntime<'conversation.hero.capabilities.item'>,
    'close' | 'presentation' | 'inert' | 'onRequestWorkspace'
  >
  & InjectFace<SpecialistCapabilityInjected>
  & { t: (key: CommerceKey) => string }

/**
 * Render either 公益项目助手 or 电商助手 as a pinned Hero card or an overflow menu row.
 * @param props - specialist action, opener, presentation mode, menu close seat, and locale.
 * @returns the capability card or menu row.
 */
export function SpecialistCapabilityItem({
  action, open, close, presentation, inert, onRequestWorkspace, t,
}: SpecialistCapabilityItemProps) {
  const isNgo = action === 'ngo'
  const label = t(isNgo ? 'chip.ngo' : 'chip')
  const hint = t(isNgo ? 'chip.ngoHint' : 'chip.commerceHint')
  const id = isNgo ? 'commerce-mode.ngo' : 'commerce-mode.commerce'
  const act = (): void => {
    close()
    open()
    if (isNgo && inert) onRequestWorkspace()
  }

  if (presentation === 'card') {
    return (
      <button
        type="button"
        data-capability-card-button=""
        data-capability-id={id}
        onClick={act}
      >
        <span data-capability-card-head="">
          {isNgo
            ? <IconAgentPresetOutlineRegular size={15} />
            : <IconSparkleRegular size={15} />}
          <span data-capability-card-title="">{label}</span>
        </span>
        <span data-capability-card-hint="">{hint}</span>
      </button>
    )
  }

  return (
    <MenuItemButton
      icon={isNgo
        ? <IconAgentPresetOutlineRegular size={14} />
        : <IconSparkleRegular size={14} />}
      onSelect={act}
    >
      {label}
    </MenuItemButton>
  )
}

/** Actions injected into the below-composer specialist fallback menu. */
export interface SpecialistFallbackInjected {
  /** Open the commerce source gate with the commerce preset staged. */
  readonly openCommerce: () => void
  /** Select the public-service assistant preset. */
  readonly openNgo: () => void
}

/** Full props of the below-composer specialist fallback menu. */
export type SpecialistFallbackMenuProps =
  Pick<
    PropsRuntime<'conversation.hero.belowComposer'>,
    'inert' | 'onRequestWorkspace'
  >
  & InjectFace<SpecialistFallbackInjected>
  & { t: (key: CommerceKey) => string }

/**
 * Render the single specialist menu below the Hero composer when Ask Data's
 * higher-precedence capability strip is not mounted. Reuses {@link SpecialistCapabilityItem}
 * so Commerce and NGO share one action and workspace-binding implementation.
 * @param props - owner inert/workspace state, specialist openers, and locale.
 * @returns the fallback specialist menu below the composer.
 */
export function SpecialistFallbackMenu({
  inert, onRequestWorkspace, openCommerce, openNgo, t,
}: SpecialistFallbackMenuProps) {
  const [open, setOpen] = useState(false)
  const close = (): void => { setOpen(false) }

  return (
    <div className={css.row} data-commerce-specialist-fallback="">
      <Menu
        open={open}
        onClose={close}
        align="start"
        portal
        anchor={(
          <button
            type="button"
            className={css.trigger}
            aria-haspopup="menu"
            aria-expanded={open}
            data-commerce-specialist-trigger=""
            onClick={() => { setOpen(value => !value) }}
          >
            <span>{t('chip.menu')}</span>
            <IconChevronDownOutlineRegular className={css.chevron} />
          </button>
        )}
      >
        <SpecialistCapabilityItem
          action="ngo"
          open={openNgo}
          close={close}
          presentation="row"
          inert={inert}
          onRequestWorkspace={onRequestWorkspace}
          t={t}
        />
        <SpecialistCapabilityItem
          action="commerce"
          open={openCommerce}
          close={close}
          presentation="row"
          inert={inert}
          onRequestWorkspace={onRequestWorkspace}
          t={t}
        />
      </Menu>
    </div>
  )
}

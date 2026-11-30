/**
 * Hero capability entries for specialist assistants: 公益项目助手 (`commerce-mode.ngo`)
 * and 电商助手 (`commerce-mode.commerce`), contributed to
 * `conversation.hero.capabilities.item` as pinnable cards or overflow menu rows.
 */

import {
  IconAgentPresetOutlineRegular,
  IconSparkleRegular,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-experimental-desktop-ask-data/client'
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
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<SpecialistCapabilityInjected>
  & { t: (key: CommerceKey) => string }

/**
 * Render either 公益项目助手 or 电商助手 as a pinned Hero card or an overflow menu row.
 * @param props - specialist action, opener, presentation mode, menu close seat, and locale.
 * @returns the capability card or menu row.
 */
export function SpecialistCapabilityItem({
  action, open, close, presentation = 'row', inert = false, onRequestWorkspace, t,
}: SpecialistCapabilityItemProps) {
  const isNgo = action === 'ngo'
  const label = t(isNgo ? 'chip.ngo' : 'chip')
  const hint = t(isNgo ? 'chip.ngoHint' : 'chip.commerceHint')
  const id = isNgo ? 'commerce-mode.ngo' : 'commerce-mode.commerce'
  const act = (): void => {
    close()
    open()
    if (isNgo && inert) onRequestWorkspace?.()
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

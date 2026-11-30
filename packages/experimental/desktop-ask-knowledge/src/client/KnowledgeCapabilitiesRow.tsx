/**
 * 问知识 entry inside the Hero capability strip (`conversation.hero.capabilities.item`):
 * renders as a pinned card below the composer or a row in the More capabilities popover.
 */

import { IconSearchOutlineRegular, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AskKnowledgeKey } from './locales.ts'

/** Actions the row needs from its registrant. */
export interface KnowledgeCapabilitiesRowInjected {
  /** Open the knowledge-library picker. */
  openPicker: () => void
}

/** Full props of the 问知识 capability item. */
export type KnowledgeCapabilitiesRowProps =
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<KnowledgeCapabilitiesRowInjected>
  & { t: (key: AskKnowledgeKey) => string }

/**
 * Render the 问知识 entry as a pinned card or overflow menu row.
 * @param props - injected picker opener, presentation mode, menu close seat, and locale.
 * @returns the capability card or menu row.
 */
export function KnowledgeCapabilitiesRow({
  openPicker, close, presentation = 'row', t,
}: KnowledgeCapabilitiesRowProps) {
  const act = (): void => {
    close()
    openPicker()
  }
  if (presentation === 'card') {
    return (
      <button
        type="button"
        data-capability-card-button=""
        data-capability-id="desktop-ask-knowledge"
        onClick={act}
      >
        <span data-capability-card-head="">
          <IconSearchOutlineRegular size={15} />
          <span data-capability-card-title="">{t('chip.unbound')}</span>
        </span>
        <span data-capability-card-hint="">{t('capabilities.hint')}</span>
      </button>
    )
  }
  return (
    <MenuItemButton icon={<IconSearchOutlineRegular size={14} />} onSelect={act}>
      {t('chip.unbound')}
    </MenuItemButton>
  )
}

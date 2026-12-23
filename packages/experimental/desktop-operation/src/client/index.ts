/**
 * Browser entrypoint binding the generated `desktopAssist` Typert Remote to
 * Desktop Assistance Home/Composer entries, zero-permission practice modal,
 * local app setup panel, and keyed transcript tool cards.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client
 */

import desktopAssistRemote from '@deepseek-ai/dsh-experimental-desktop-operation/remote'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { mountDesktopAssistUi } from './mount.ts'

export { createAssistInputActionsRegistry, inject, mountDesktopAssistUi, registerAssistUi } from './mount.ts'
export {
  AssistVoiceRecordError,
  createAssistVoiceRecorder,
  encodeMono16kWav,
  encodeWavToBase64,
  type AssistVoiceRecordErrorKind,
  type AssistVoiceRecorder,
} from './assist-voice-audio.ts'
export {
  createAssistSource,
  useAssistSource,
  type AssistSource,
  type DesktopAssistModalTab,
  type DesktopAssistRemoteClient,
  type DesktopAssistSessionRecoveryClient,
  type DesktopAssistUiState,
} from './assist-source.ts'
export {
  DesktopAssistCapabilitiesRow,
  DesktopAssistComposerButton,
  type DesktopAssistCapabilitiesRowProps,
  type DesktopAssistComposerButtonProps,
  type DesktopAssistEntryInjected,
} from './DesktopAssistEntries.tsx'
export {
  DesktopAssistModal,
  type DesktopAssistModalInjected,
  type DesktopAssistModalProps,
} from './DesktopAssistModal.tsx'
export {
  DesktopAssistToolCard,
  type DesktopAssistToolCardInjected,
  type DesktopAssistToolCardProps,
} from './DesktopAssistToolCard.tsx'
export {
  desktopOperationLocales,
  en,
  NS,
  zh,
  type DesktopAssistKey,
  type DesktopOperationCopy,
  type DesktopOperationLocale,
} from './locales.ts'
export { desktopOperationStatusText, type DesktopOperationNotice } from './status.ts'

/**
 * Mount the generated `desktopAssist` Remote contribution and Desktop Assistance client UI.
 * Runs zero probes or permission checks at startup.
 * @param ctx - Browser Cordis client context.
 * @returns Async cleanup disposer.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountDesktopAssistUi(ctx, desktopAssistRemote)
}

/**
 * Browser entrypoint binding generated `desktopBrowser` Remotes to the UI overlay.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client
 */

import desktopBrowserRemote from '@deepseek-ai/dsh-experimental-desktop-browser/remote'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { mountDesktopBrowserUi } from './mount.ts'

export { inject, mountDesktopBrowserUi, registerUi } from './mount.ts'
export { BrowserOperationCard, type BrowserOperationCardInjected, type BrowserOperationCardProps } from './BrowserOperationCard.tsx'
export {
  BrowserCapabilitiesRow,
  BrowserComposerButton,
  type BrowserCapabilitiesRowProps,
  type BrowserComposerButtonProps,
  type BrowserEntryInjected,
} from './BrowserOperationEntries.tsx'
export { BrowserOperationModal, type BrowserOperationModalInjected, type BrowserOperationModalProps } from './BrowserOperationModal.tsx'
export {
  createBrowserSource,
  useBrowserSource,
  type BrowserSource,
  type DesktopBrowserRemote,
  type DesktopBrowserUiState,
} from './browser-source.ts'
export {
  buildTemplatePrompt,
  EMPTY_BROWSER_TASK_DRAFT,
  en,
  formatTransferProgress,
  NS,
  zh,
  type BrowserTaskDraft,
  type DesktopBrowserKey,
} from './locales.ts'
export { launchBrowserTask, type LaunchBrowserTaskResult } from './session-launch.ts'

/**
 * Mount the generated `desktopBrowser` Remote contribution and Web Operation client UI.
 * @param ctx - Browser Cordis client context.
 * @returns Cleanup disposer.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountDesktopBrowserUi(ctx, desktopBrowserRemote)
}

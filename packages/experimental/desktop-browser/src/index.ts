/**
 * Host entrypoint for `@deepseek-ai/dsh-experimental-desktop-browser`:
 * platform-gated `browser-operation` orchestration and the `desktopBrowser` Remote namespace.
 * @module @deepseek-ai/dsh-experimental-desktop-browser
 */

export { default, type DesktopBrowserConfig } from './service.ts'
export { isBrowserOperationPlatform, resolveTargetPlatform, type PlatformIdentity } from './platform.ts'
export { loadBrowserOperationPreset } from './preset.ts'
export {
  BROWSER_OPERATION_PRESET_ID,
  BROWSER_OPERATION_TOOLS,
  type BrowserPresentationMeta,
  type BrowserPrepStage,
  type BrowserTaskTemplateId,
  type DesktopBrowserActionResult,
  type DesktopBrowserStatus,
} from './types.ts'

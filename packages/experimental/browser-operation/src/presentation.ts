/**
 * Pure model-facing renderers and durable presentation metadata builders for
 * browser-operation tool calls.
 * @module @deepseek-ai/dsh-experimental-browser-operation/presentation
 */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Canonical error codes returned by browser-operation tools. */
export type BrowserToolErrorCode =
  | 'NEED_SETUP'
  | 'CHECKSUM_MISMATCH'
  | 'PROVIDER_CONFLICT'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  | 'CANCELED'
  | 'TIMEOUT'
  | 'OWNERSHIP_ERROR'
  | 'EXECUTION_ERROR'

/** Serialized image attachment descriptor returned by `browser_read(mode='screenshot')`. */
export interface BrowserScreenshotRef {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
}

/** Unified structured tool outcome produced by {@link BrowserOperationService}. */
export interface BrowserToolResult {
  readonly ok: boolean
  readonly code?: string
  readonly message?: string
  readonly url?: string
  readonly title?: string
  readonly content?: string
  readonly truncated?: boolean
  readonly tabs?: string
  readonly hint?: string
  readonly image?: BrowserScreenshotRef
}

/** Compact durable metadata stored on tool results for UI cards without extra model tokens. */
export type BrowserPresentationMeta = {
  readonly kind: 'navigate' | 'snapshot' | 'link_url' | 'tabs' | 'read' | 'screenshot' | 'close'
  readonly ok: boolean
  readonly code?: string
  readonly url?: string
  readonly title?: string
  readonly truncated?: boolean
  readonly attachmentId?: string
}

function formatErrorText(prefix: string, result: BrowserToolResult): string {
  const code = result.code ?? 'EXECUTION_ERROR'
  const message = result.message ?? 'Browser operation failed'
  return result.hint ? `${prefix} [${code}]: ${message}\nHint: ${result.hint}` : `${prefix} [${code}]: ${message}`
}

/**
 * Render `browser_navigate` result blocks for the model.
 * @param result - Tool outcome.
 * @returns Content blocks for model history.
 */
export function renderNavigateResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Browser error', result) }]
  }
  const title = result.title ? ` (${result.title})` : ''
  return [{ type: 'text', text: `Opened ${result.url ?? ''}${title}` }]
}

/**
 * Render `browser_snapshot` result blocks for the model.
 * @param result - Tool outcome.
 * @returns Content blocks for model history.
 */
export function renderSnapshotResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Browser error', result) }]
  }
  const header = result.url ? `Snapshot (${result.url}):\n` : ''
  return [{ type: 'text', text: `${header}${result.content ?? ''}` }]
}

/**
 * Render `browser_link_url` result blocks for the model.
 * @param result - Tool outcome.
 * @returns Content blocks for model history.
 */
export function renderLinkUrlResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Browser error', result) }]
  }
  return [{ type: 'text', text: `Link URL: ${result.url ?? ''}` }]
}

/**
 * Render `browser_tabs` result blocks for the model.
 * @param result - Tool outcome.
 * @returns Content blocks for model history.
 */
export function renderTabsResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Browser error', result) }]
  }
  return [{ type: 'text', text: result.tabs ?? `Active tab URL: ${result.url ?? ''}` }]
}

/**
 * Render `browser_read` result blocks for text or screenshot modes.
 * @param result - Tool outcome.
 * @returns Content blocks including an image attachment block for screenshots.
 */
export function renderReadResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Browser error', result) }]
  }
  if (result.image !== undefined) {
    const attachment: ImageAttachmentRef = {
      attachmentId: result.image.attachmentId as ImageAttachmentRef['attachmentId'],
      mediaType: result.image.mediaType,
      bytes: result.image.bytes,
      width: result.image.width,
      height: result.image.height,
    }
    const urlLabel = result.url ? ` of ${result.url}` : ''
    return [
      {
        type: 'text',
        text: `Captured browser screenshot${urlLabel} (${result.image.mediaType}, ${result.image.width}x${result.image.height} px, ${result.image.bytes} bytes).`,
      },
      { type: 'image', attachment },
    ]
  }
  return [{ type: 'text', text: result.content ?? '' }]
}

/**
 * Render `browser_close` result blocks for the model.
 * @param result - Tool outcome.
 * @returns Content blocks for model history.
 */
export function renderCloseResult(result: BrowserToolResult): ContentBlock[] {
  if (!result.ok) {
    return [{ type: 'text', text: formatErrorText('Ownership/Close error', result) }]
  }
  return [{ type: 'text', text: result.message ?? 'Owned browser session closed cleanly' }]
}

/**
 * Extract compact durable presentation metadata for UI rendering without storing raw payloads.
 * @param kind - Browser tool kind.
 * @param result - Tool outcome.
 * @returns JSON-safe presentation metadata.
 */
export function browserPresentationMeta(
  kind: BrowserPresentationMeta['kind'],
  result: BrowserToolResult,
): JsonValue {
  const meta: BrowserPresentationMeta = {
    kind,
    ok: result.ok,
    ...(result.code !== undefined ? { code: result.code } : {}),
    ...(result.url !== undefined ? { url: result.url } : {}),
    ...(result.title !== undefined ? { title: result.title } : {}),
    ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
    ...(result.image !== undefined ? { attachmentId: result.image.attachmentId } : {}),
  }
  return meta
}

/**
 * Desktop Product Library bridge: named `productLibrary` Remote operations that the
 * native desktop WebView reaches over the authenticated desktop transport, answered
 * by the pinned `dsh-open-artifact` Host routes through Connection's in-process
 * shared `/api` Fetch handler.
 * @module @deepseek-ai/dsh-experimental-desktop-product-library
 */
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  openLocalViewerUrl,
  resolveProductLibraryRoute,
  toInProcessRequest,
  validateLocalViewerUrl,
  type LocalViewerOpener,
} from './operations.ts'
import type { ProductLibraryRequest, ProductLibraryResponse } from './types.ts'

export type * from './types.ts'
export type { LocalViewerOpener, ProductLibraryRoute, ViewerCommandRunner } from './operations.ts'
export { openLocalViewerUrl, resolveProductLibraryRoute, toInProcessRequest, validateLocalViewerUrl } from './operations.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Desktop Product Library bridge over the pinned Open Artifact Host routes. */
    desktopProductLibrary: DesktopProductLibrary
  }
}

/** Bounds applied to every Product Library call. */
export interface Config {
  /** Largest Open Artifact answer returned to the WebView, in bytes. */
  maxResponseBytes: number
  /** Largest thumbnail upload accepted from the WebView, in decoded bytes. */
  maxThumbnailBytes: number
  /** Deadline for one Open Artifact route answer, in milliseconds. */
  timeoutMs: number
}

/**
 * Read a response body without exceeding a byte bound.
 * @param response - Open Artifact route answer.
 * @param limit - largest accepted body size.
 * @param signal - cancellation that stops the read.
 * @returns the complete body bytes.
 */
async function readBounded(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new RemoteError('productLibrary/too-large', 'Product Library answer exceeds the configured byte limit', { limitBytes: limit })
      chunks.push(value)
    }
  } finally {
    /* v8 ignore next -- reader.cancel failure after a settled read does not override the read outcome. */
    await reader.cancel().catch(() => {})
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

/** `productLibrary` Remote namespace; active only in the desktop composition (`desktopStartup`). */
export default class DesktopProductLibrary extends TypertRemoteService {
  static inject = ['connection', 'typert', 'desktopStartup']
  static Config: z<Config> = z.object({
    maxResponseBytes: z.natural().min(1024).default(8 * 1024 * 1024),
    maxThumbnailBytes: z.natural().min(1024).default(2 * 1024 * 1024),
    timeoutMs: z.natural().min(1000).default(30_000),
  })

  private readonly openViewer: LocalViewerOpener

  /**
   * @param ctx - desktop Host context owning the Remote binding.
   * @param config - validated response, upload and time bounds.
   * @param openViewer - optional local viewer opener seam; Cordis callers omit this parameter.
   */
  constructor(ctx: Context, private readonly config: Config, openViewer: LocalViewerOpener = openLocalViewerUrl) {
    super(ctx, 'desktopProductLibrary', { namespace: 'productLibrary' })
    this.openViewer = openViewer
  }

  /**
   * Run one named Product Library operation against the pinned Open Artifact Host route.
   * @param request - operation and its operation-specific fields.
   * @param signal - Client cancellation or Remote contribution disposal.
   * @returns the route status, content type and bounded body.
   */
  @Remote
  async request(request: ProductLibraryRequest, signal: AbortSignal): Promise<ProductLibraryResponse> {
    signal.throwIfAborted()
    const route = resolveProductLibraryRoute(request, this.config.maxThumbnailBytes)
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.config.timeoutMs)])
    const handler = this.ctx.connection.createSharedFetchHandler('/api')
    const response = await handler.fetch(toInProcessRequest(route, bounded))
    const contentType = response.headers.get('content-type') ?? ''
    if (response.status === 404 && !contentType.startsWith('application/json')) {
      /* v8 ignore next -- unavailable 404 response body is discarded unread. */
      await response.body?.cancel().catch(() => {})
      throw new RemoteError('productLibrary/unavailable', 'Open Artifact is not enabled or has not registered its routes', { operation: route.operation })
    }
    const bytes = await readBounded(response, this.config.maxResponseBytes, bounded)
    signal.throwIfAborted()
    if (route.binary && response.ok) {
      return { status: response.status, contentType, encoding: 'base64', body: Buffer.from(bytes).toString('base64') }
    }
    const text = new TextDecoder().decode(bytes)
    if (route.operation === 'open' && route.viewer === 'browser' && response.ok) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new RemoteError('productLibrary/invalid-viewer-url', 'Open Artifact open response was not valid JSON', { reason: 'malformed JSON' })
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new RemoteError('productLibrary/invalid-viewer-url', 'Open Artifact open response must be a JSON object', { reason: 'non-object JSON' })
      }
      const target = validateLocalViewerUrl((parsed as { url?: unknown }).url, route.panel, route.thread)
      try {
        await this.openViewer(target, bounded)
      } catch (error) {
        signal.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        throw new RemoteError('productLibrary/viewer-failed', 'The local artifact viewer could not be opened', { reason })
      }
      return {
        status: 200,
        contentType: 'application/json',
        encoding: 'utf8',
        body: JSON.stringify({ ...(parsed as Record<string, unknown>), url: target.href, opened: true }),
      }
    }
    return { status: response.status, contentType, encoding: 'utf8', body: text }
  }
}

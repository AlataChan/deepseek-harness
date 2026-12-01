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
import { MAX_TIMER_DELAY_MS, deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  openLocalViewerUrl,
  resolveProductLibraryRoute,
  toInProcessRequest,
  validateLocalViewerUrl,
  type LocalViewerOpener,
} from './operations.ts'
import type { ProductLibraryOperation, ProductLibraryRequest, ProductLibraryResponse } from './types.ts'

export type * from './types.ts'
export type { LocalViewerOpener, ProductLibraryRoute, ViewerCommandRunner } from './operations.ts'
export { openLocalViewerUrl, resolveProductLibraryRoute, toInProcessRequest, validateLocalViewerUrl } from './operations.ts'

const PRODUCT_LIBRARY_TIMEOUT_CODE = 'PRODUCT_LIBRARY_TIMEOUT'
const NO_UPDATES_RESPONSE_BODY = '{"updates":[],"failed":[]}'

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
  /** Deadline for one Open Artifact call (headers, body read/disposal and viewer handoff), in milliseconds. */
  timeoutMs: number
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function abortFailure(
  caller: AbortSignal,
  bounded: AbortSignal,
  operation: ProductLibraryOperation,
  timeoutMs: number,
): Error {
  if (timeoutOf(bounded, PRODUCT_LIBRARY_TIMEOUT_CODE) !== undefined) {
    return new RemoteError(
      'productLibrary/timeout',
      `Product Library operation "${operation}" timed out after ${String(timeoutMs)}ms`,
      { operation, timeoutMs },
    )
  }
  return asError(caller.reason)
}

/**
 * Wait for an async step until it settles or `signal` aborts, even when the callee ignores `signal`.
 * Releases the abort listener on settlement, disposes any late resolution, and absorbs late rejections.
 */
function raceSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  toAbortError: () => Error,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    void pending.then(
      (value) => { onLateResolve?.(value) },
      /* v8 ignore next -- late rejection after an already-aborted call is absorbed. */
      () => {},
    )
    return Promise.reject(toAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      settled = true
      reject(toAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          onLateResolve?.(value)
          return
        }
        settled = true
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(asError(error))
      },
    )
  })
}

function discardResponse(response: Response): void {
  /* v8 ignore next -- late response body disposal failure cannot alter an already-settled call. */
  void response.body?.cancel().catch(() => {})
}

async function disposeBounded(
  cancel: () => Promise<unknown>,
  signal: AbortSignal,
  toAbortError: () => Error,
): Promise<void> {
  /* v8 ignore next -- body disposal failure never overrides the primary outcome. */
  const pending = cancel().catch(() => {})
  if (signal.aborted) return
  await raceSignal(pending, signal, toAbortError).catch(() => {
    // Stop waiting for stalled body disposal once the deadline or caller cancellation fires.
  })
}

/**
 * Read a response body without exceeding a byte bound or stalling past `signal`.
 * @param response - Open Artifact route answer.
 * @param limit - largest accepted body size.
 * @param signal - fused caller cancellation and deadline signal.
 * @param toAbortError - maps an aborted signal to the terminal rejection reason.
 * @returns the complete body bytes.
 */
async function readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
  toAbortError: () => Error,
): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let finished = false
  try {
    for (;;) {
      const { done, value } = await raceSignal(reader.read(), signal, toAbortError)
      if (done) {
        finished = true
        break
      }
      size += value.byteLength
      if (size > limit) throw new RemoteError('productLibrary/too-large', 'Product Library answer exceeds the configured byte limit', { limitBytes: limit })
      chunks.push(value)
    }
  } finally {
    if (finished) reader.releaseLock()
    else await disposeBounded(() => reader.cancel(), signal, toAbortError)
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
    timeoutMs: z.natural().min(1000).max(MAX_TIMER_DELAY_MS).default(30_000),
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
   * Enforces `timeoutMs` and caller cancellation across waiting for headers, reading/disposing
   * the body, and local viewer handoff even when the route ignores `Request.signal`. Late route
   * answers are discarded without delivering success or opening a viewer. Mutating operations
   * are never auto-retried, and a timeout or cancellation does not imply the daemon rolled back
   * a write it already accepted before cutoff.
   * @param request - operation and its operation-specific fields.
   * @param signal - Client cancellation or Remote contribution disposal.
   * @returns the route status, content type and bounded body.
   */
  @Remote
  async request(request: ProductLibraryRequest, signal: AbortSignal): Promise<ProductLibraryResponse> {
    signal.throwIfAborted()
    const route = resolveProductLibraryRoute(request, this.config.maxThumbnailBytes)
    if (route.operation === 'updates') {
      // Desktop ships a pinned Open Artifact adapter; answer with the client's expected empty
      // update check without dispatching to the Host route or probing upstream registries.
      return {
        status: 200,
        contentType: 'application/json',
        encoding: 'utf8',
        body: NO_UPDATES_RESPONSE_BODY,
      }
    }
    using budget = deadline(signal, this.config.timeoutMs, PRODUCT_LIBRARY_TIMEOUT_CODE)
    const failAborted = (): Error => abortFailure(signal, budget.signal, route.operation, this.config.timeoutMs)
    const handler = this.ctx.connection.createSharedFetchHandler('/api')
    const response = await raceSignal(
      handler.fetch(toInProcessRequest(route, budget.signal)),
      budget.signal,
      failAborted,
      discardResponse,
    )
    const contentType = response.headers.get('content-type') ?? ''
    if (response.status === 404 && !contentType.startsWith('application/json')) {
      await disposeBounded(() => response.body?.cancel() ?? Promise.resolve(), budget.signal, failAborted)
      if (isAborted(budget.signal)) throw failAborted()
      throw new RemoteError('productLibrary/unavailable', 'Open Artifact is not enabled or has not registered its routes', { operation: route.operation })
    }
    const bytes = await readBounded(response, this.config.maxResponseBytes, budget.signal, failAborted)
    if (isAborted(budget.signal)) throw failAborted()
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
        await raceSignal(this.openViewer(target, budget.signal), budget.signal, failAborted)
      } catch (error) {
        if (isAborted(budget.signal)) throw failAborted()
        const reason = asError(error).message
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

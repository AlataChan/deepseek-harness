/** Map one validated Product Library operation to its fixed `dsh-open-artifact` Host route. */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ProductLibraryOperation, ProductLibraryRequest, ProductLibraryViewerPanel } from './types.ts'

/** Route prefix the pinned `dsh-open-artifact@0.17.0` Host registers on the shared `/api` channel. */
export const OPEN_ARTIFACT_ROUTE_BASE = '/api/open-artifact.artifacts'

/** Origin used only to build in-process `Request` objects; never resolved or contacted. */
export const IN_PROCESS_ORIGIN = 'http://product-library.invalid'

/** One fixed Host route call derived from a validated operation. */
export interface ProductLibraryRoute {
  readonly operation: ProductLibraryOperation
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly body?: { readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string }
  readonly binary: boolean
  readonly viewer?: 'browser'
  readonly panel?: ProductLibraryViewerPanel
  readonly thread?: string
}

/** Executable invocation seam for opening a validated loopback artifact viewer URL. */
export type ViewerCommandRunner = (
  file: string,
  args: readonly string[],
  options: {
    readonly signal: AbortSignal
    readonly timeout: number
    readonly windowsHide?: boolean
    readonly env?: NodeJS.ProcessEnv
  },
) => Promise<unknown>

/** Callback that opens a validated local loopback artifact viewer URL. */
export type LocalViewerOpener = (url: URL, signal: AbortSignal) => Promise<void>

type Field = Exclude<keyof ProductLibraryRequest, 'operation'>

const ACCEPTED: Readonly<Record<ProductLibraryOperation, readonly Field[]>> = {
  list: [],
  updates: [],
  changelog: ['upcoming'],
  open: ['id', 'viewer', 'panel', 'thread'],
  preview: ['id'],
  update: ['id', 'title', 'pinned'],
  delete: ['id'],
  restore: ['trash'],
  thumbnail: ['id', 'version'],
  saveThumbnail: ['id', 'version', 'jpegBase64'],
}

const KEY_PATTERN = /^[A-Za-z0-9._:+-]{1,128}$/
const THREAD_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const VIEWER_PATH_PATTERN = /^\/a\/[A-Za-z0-9_-]{1,128}$/
const MAX_TITLE_LENGTH = 500
const ALL_FIELDS: readonly Field[] = ['id', 'viewer', 'panel', 'thread', 'version', 'trash', 'title', 'pinned', 'upcoming', 'jpegBase64']
const execFileAsync = promisify(execFile)

function invalid(reason: string): RemoteError<'productLibrary/invalid-request'> {
  return new RemoteError('productLibrary/invalid-request', `Product Library request rejected: ${reason}`, { reason })
}

function invalidViewerUrl(reason: string): RemoteError<'productLibrary/invalid-viewer-url'> {
  return new RemoteError('productLibrary/invalid-viewer-url', `Product Library viewer URL rejected: ${reason}`, { reason })
}

function key(request: Record<string, unknown>, field: 'id' | 'version' | 'trash'): string {
  const value = request[field]
  if (typeof value !== 'string' || !KEY_PATTERN.test(value)) throw invalid(`${field} must be 1-128 characters of [A-Za-z0-9._:+-]`)
  return value
}

/**
 * Decode canonical base64 JPEG bytes within a byte bound.
 * @param encoded - base64 text.
 * @param maxBytes - largest accepted decoded size.
 * @returns the decoded JPEG bytes.
 */
function jpeg(encoded: unknown, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== 'string' || encoded.length === 0) throw invalid('jpegBase64 is required')
  if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
    throw new RemoteError('productLibrary/too-large', 'Thumbnail exceeds the configured byte limit', { limitBytes: maxBytes })
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw invalid('jpegBase64 must be canonical base64')
  if (bytes.byteLength > maxBytes) {
    throw new RemoteError('productLibrary/too-large', 'Thumbnail exceeds the configured byte limit', { limitBytes: maxBytes })
  }
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw invalid('jpegBase64 is not a JPEG image')
  return Uint8Array.from(bytes)
}

/**
 * Validate one request and resolve it to its fixed Open Artifact Host route.
 * Direct calls reject unknown operations, unknown fields, cross-operation fields and malformed values.
 * Over the Typert wire codec, generated `z.object` decoding strips unrecognized object keys before this check runs;
 * unknown operations, cross-operation fields and malformed values are rejected before dispatch.
 * @param raw - decoded wire request.
 * @param maxThumbnailBytes - largest accepted thumbnail upload, in decoded bytes.
 * @returns the route to dispatch in-process.
 */
export function resolveProductLibraryRoute(raw: unknown, maxThumbnailBytes: number): ProductLibraryRoute {
  if (typeof raw !== 'object' || raw === null) throw invalid('request must be an object')
  const request = raw as Record<string, unknown>
  const operation = request.operation
  if (typeof operation !== 'string' || !Object.hasOwn(ACCEPTED, operation)) throw invalid('unknown operation')
  const op = operation as ProductLibraryOperation
  const accepted = ACCEPTED[op]
  for (const field of ALL_FIELDS) {
    if (request[field] !== undefined && !accepted.includes(field)) throw invalid(`${op} does not accept ${field}`)
  }
  for (const field of Object.keys(request)) {
    if (field !== 'operation' && !ALL_FIELDS.includes(field as Field)) throw invalid(`unknown field ${field}`)
  }
  const base = { operation: op, query: {}, binary: false } as const
  switch (op) {
    case 'list':
      return { ...base, method: 'GET', path: OPEN_ARTIFACT_ROUTE_BASE }
    case 'updates':
      return { ...base, method: 'GET', path: `${OPEN_ARTIFACT_ROUTE_BASE}.updates` }
    case 'changelog': {
      if (request.upcoming !== undefined && typeof request.upcoming !== 'boolean') throw invalid('upcoming must be a boolean')
      // Desktop pins Open Artifact and manages upgrades with the app bundle, so omit `upcoming=1`
      // to keep changelog reads local without triggering upstream registry or GitHub probes.
      return { ...base, method: 'GET', path: `${OPEN_ARTIFACT_ROUTE_BASE}.changelog` }
    }
    case 'open': {
      if (request.viewer !== undefined && request.viewer !== 'browser') throw invalid('viewer must be "browser"')
      if (request.panel !== undefined && request.panel !== 'share' && request.panel !== 'export') {
        throw invalid('panel must be "share" or "export"')
      }
      if (request.thread !== undefined && (typeof request.thread !== 'string' || !THREAD_PATTERN.test(request.thread))) {
        throw invalid('thread must be 1-128 characters of [A-Za-z0-9_-]')
      }
      if ((request.panel !== undefined || request.thread !== undefined) && request.viewer !== 'browser') {
        throw invalid('panel and thread require viewer "browser"')
      }
      return {
        ...base,
        method: 'POST',
        path: `${OPEN_ARTIFACT_ROUTE_BASE}.open`,
        query: { id: key(request, 'id') },
        ...request.viewer === undefined ? {} : { viewer: request.viewer },
        ...request.panel === undefined ? {} : { panel: request.panel },
        ...request.thread === undefined ? {} : { thread: request.thread },
      }
    }
    case 'preview':
    case 'delete':
      return { ...base, method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.${op}`, query: { id: key(request, 'id') } }
    case 'restore':
      return { ...base, method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.restore`, query: { trash: key(request, 'trash') } }
    case 'update': {
      const patch: { title?: string; pinned?: boolean } = {}
      if (request.title !== undefined) {
        if (typeof request.title !== 'string' || request.title.trim() === '' || request.title.length > MAX_TITLE_LENGTH) {
          throw invalid(`title must be non-empty and at most ${String(MAX_TITLE_LENGTH)} characters`)
        }
        patch.title = request.title
      }
      if (request.pinned !== undefined) {
        if (typeof request.pinned !== 'boolean') throw invalid('pinned must be a boolean')
        patch.pinned = request.pinned
      }
      if (patch.title === undefined && patch.pinned === undefined) throw invalid('update needs title or pinned')
      return {
        ...base, method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.update`, query: { id: key(request, 'id') },
        body: { bytes: new TextEncoder().encode(JSON.stringify(patch)), contentType: 'application/json' },
      }
    }
    case 'thumbnail':
      return {
        ...base, method: 'GET', path: `${OPEN_ARTIFACT_ROUTE_BASE}.thumbnail`, binary: true,
        query: { id: key(request, 'id'), v: key(request, 'version') },
      }
    case 'saveThumbnail':
      return {
        ...base, method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.thumbnail`,
        query: { id: key(request, 'id'), v: key(request, 'version') },
        body: { bytes: jpeg(request.jpegBase64, maxThumbnailBytes), contentType: 'image/jpeg' },
      }
    /* v8 ignore start -- runtime Object.hasOwn(ACCEPTED, operation) above excludes unknown operations. */
    default: {
      const unreachable: never = op
      throw invalid(`unknown operation ${String(unreachable)}`)
    }
    /* v8 ignore stop */
  }
}

/**
 * Validate a local Open Artifact viewer URL returned by the pinned plugin's own `open` route.
 * Only `http://127.0.0.1:<port>/a/<slug>` without credentials is accepted.
 * @param rawUrl - URL value returned by Open Artifact's `open` handler.
 * @param panel - optional validated viewer panel query parameter.
 * @param thread - optional validated comment thread query parameter.
 * @returns the normalized local loopback viewer URL.
 */
export function validateLocalViewerUrl(
  rawUrl: unknown,
  panel?: ProductLibraryViewerPanel,
  thread?: string,
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw invalidViewerUrl('Open Artifact did not return a viewer URL')
  }
  let target: URL
  try {
    target = new URL(rawUrl)
  } catch {
    throw invalidViewerUrl('viewer URL is malformed')
  }
  const port = Number(target.port)
  if (
    target.protocol !== 'http:'
    || target.hostname !== '127.0.0.1'
    || target.port === ''
    || !Number.isInteger(port)
    || port < 1
    || port > 65535
    || target.username !== ''
    || target.password !== ''
    || !VIEWER_PATH_PATTERN.test(target.pathname)
  ) {
    throw invalidViewerUrl('viewer URL must target http://127.0.0.1:<port>/a/<id>')
  }
  if (panel !== undefined) target.searchParams.set('panel', panel)
  if (thread !== undefined) target.searchParams.set('comment', thread)
  return target
}

/**
 * Open a validated local loopback artifact viewer URL in the system browser without a shell.
 * @param url - URL already validated by {@link validateLocalViewerUrl}.
 * @param signal - cancellation signal.
 * @param options - optional platform, env, timeout and command runner overrides for tests.
 */
export async function openLocalViewerUrl(
  url: URL,
  signal: AbortSignal,
  options: {
    readonly platform?: NodeJS.Platform
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly run?: ViewerCommandRunner
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const timeout = options.timeoutMs ?? 10_000
  const run: ViewerCommandRunner = options.run
    ?? ((file, args, opts) => execFileAsync(file, [...args], opts))
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot
    if (!systemRoot) throw new Error('Windows system directory unavailable')
    await run(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Process -FilePath $env:DSH_OPEN_ARTIFACT_URL -ErrorAction Stop',
    ], {
      signal,
      timeout,
      windowsHide: true,
      env: { ...env, DSH_OPEN_ARTIFACT_URL: url.href },
    })
    return
  }
  await run(platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url.href], { signal, timeout })
}

/**
 * Build the in-process `Request` for one resolved route.
 * @param route - resolved fixed route.
 * @param signal - caller cancellation forwarded to the Host route.
 * @returns a Request whose URL is the fixed route path on the never-contacted in-process origin.
 */
export function toInProcessRequest(route: ProductLibraryRoute, signal: AbortSignal): Request {
  const url = new URL(route.path, IN_PROCESS_ORIGIN)
  for (const [name, value] of Object.entries(route.query)) url.searchParams.set(name, value)
  const init: RequestInit = { method: route.method, signal }
  if (route.body !== undefined) {
    init.body = route.body.bytes
    init.headers = { 'content-type': route.body.contentType }
  }
  return new Request(url, init)
}

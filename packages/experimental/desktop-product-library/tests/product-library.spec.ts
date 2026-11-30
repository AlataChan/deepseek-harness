/** Product Library bridge maps named operations to fixed Open Artifact routes and bounds every answer. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopProductLibrary from '../src/index.ts'
import type { LocalViewerOpener } from '../src/index.ts'
import {
  OPEN_ARTIFACT_ROUTE_BASE,
  openLocalViewerUrl,
  resolveProductLibraryRoute,
  toInProcessRequest,
  validateLocalViewerUrl,
} from '../src/operations.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => root.fiber.dispose())) })

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64')

type Handler = (request: Request) => Promise<Response>

function fixture(
  routes: Record<string, Handler>,
  config = { maxResponseBytes: 4096, maxThumbnailBytes: 1024, timeoutMs: 1000 },
  openViewer?: LocalViewerOpener,
) {
  const ctx = new Context(); roots.push(ctx)
  const seen: Request[] = []
  ctx.provide('connection', {
    createSharedFetchHandler: (channel: string) => {
      expect(channel).toBe('/api')
      return {
        requestBodyMode: () => 'buffered',
        fetch: async (request: Request) => {
          seen.push(request)
          const handler = routes[`${request.method} ${new URL(request.url).pathname}`]
          return handler === undefined ? new Response('not found', { status: 404 }) : handler(request)
        },
      }
    },
  })
  return { api: new DesktopProductLibrary(ctx, config, openViewer), ctx, seen }
}

const signal = () => new AbortController().signal

describe('resolveProductLibraryRoute', () => {
  it('maps each named operation to its fixed Open Artifact route with only its own fields', () => {
    expect(resolveProductLibraryRoute({ operation: 'list' }, 1024)).toMatchObject({ method: 'GET', path: OPEN_ARTIFACT_ROUTE_BASE, query: {} })
    expect(resolveProductLibraryRoute({ operation: 'updates' }, 1024)).toMatchObject({ method: 'GET', path: `${OPEN_ARTIFACT_ROUTE_BASE}.updates`, query: {} })
    expect(resolveProductLibraryRoute({ operation: 'changelog' }, 1024)).toMatchObject({ path: `${OPEN_ARTIFACT_ROUTE_BASE}.changelog`, query: {} })
    expect(resolveProductLibraryRoute({ operation: 'changelog', upcoming: true }, 1024)).toMatchObject({ path: `${OPEN_ARTIFACT_ROUTE_BASE}.changelog`, query: { upcoming: '1' } })
    expect(resolveProductLibraryRoute({ operation: 'open', id: 'art_0mx3' }, 1024)).toMatchObject({ method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.open`, query: { id: 'art_0mx3' } })
    expect(resolveProductLibraryRoute({ operation: 'open', id: 'art_0mx3', viewer: 'browser', panel: 'share', thread: 'thr_1' }, 1024))
      .toMatchObject({ method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.open`, query: { id: 'art_0mx3' }, viewer: 'browser', panel: 'share', thread: 'thr_1' })
    expect(resolveProductLibraryRoute({ operation: 'preview', id: 'art_0mx3' }, 1024)).toMatchObject({ method: 'POST', path: `${OPEN_ARTIFACT_ROUTE_BASE}.preview`, query: { id: 'art_0mx3' } })
    expect(resolveProductLibraryRoute({ operation: 'restore', trash: 'trash-1' }, 1024)).toMatchObject({ path: `${OPEN_ARTIFACT_ROUTE_BASE}.restore`, query: { trash: 'trash-1' } })
    expect(resolveProductLibraryRoute({ operation: 'thumbnail', id: 'a', version: '2026-11-30T14:06:32.485Z' }, 1024))
      .toMatchObject({ method: 'GET', binary: true, query: { id: 'a', v: '2026-11-30T14:06:32.485Z' } })
    const update = resolveProductLibraryRoute({ operation: 'update', id: 'a', title: '产品库 brief', pinned: true }, 1024)
    expect(new TextDecoder().decode(update.body?.bytes)).toBe('{"title":"产品库 brief","pinned":true}')
    const save = resolveProductLibraryRoute({ operation: 'saveThumbnail', id: 'a', version: 'v1', jpegBase64: JPEG }, 1024)
    expect(save.body?.contentType).toBe('image/jpeg')
  })

  it('rejects unknown operations, foreign fields, malformed keys, bad viewer params and oversize or non-JPEG thumbnails', () => {
    const reject = (request: unknown, pattern: RegExp): void => {
      expect(() => resolveProductLibraryRoute(request, 1024)).toThrow(pattern)
    }
    reject(null, /must be an object/)
    reject({ operation: 'shellCommand' }, /unknown operation/)
    reject({ operation: 'fetch', url: 'http://example.com' }, /unknown operation/)
    reject({ operation: 'list', id: 'a' }, /list does not accept id/)
    reject({ operation: 'list', url: 'http://example.com/' }, /unknown field url/)
    reject({ operation: 'changelog', upcoming: '1' }, /upcoming must be a boolean/)
    reject({ operation: 'open', id: '../../session/list' }, /id must be/)
    reject({ operation: 'open', id: 'a?x=1' }, /id must be/)
    reject({ operation: 'open' }, /id must be/)
    reject({ operation: 'open', id: 'art_1', viewer: 'shell' }, /viewer must be/)
    reject({ operation: 'open', id: 'art_1', viewer: 'browser', panel: 'admin' }, /panel must be/)
    reject({ operation: 'open', id: 'art_1', viewer: 'browser', thread: '../bad' }, /thread must be/)
    reject({ operation: 'open', id: 'art_1', panel: 'share' }, /panel and thread require viewer/)
    reject({ operation: 'open', id: 'art_1', thread: 'thr_1' }, /panel and thread require viewer/)
    reject({ operation: 'update', id: 'a' }, /needs title or pinned/)
    reject({ operation: 'update', id: 'a', pinned: 'yes' }, /pinned must be/)
    reject({ operation: 'update', id: 'a', title: 'x'.repeat(501) }, /title must be/)
    reject({ operation: 'saveThumbnail', id: 'a', version: 'v', jpegBase64: '' }, /jpegBase64 is required/)
    reject({ operation: 'saveThumbnail', id: 'a', version: 'v', jpegBase64: Buffer.from('GIF89a').toString('base64') }, /not a JPEG/)
    reject({ operation: 'saveThumbnail', id: 'a', version: 'v', jpegBase64: `${JPEG}\n` }, /canonical base64/)
    reject({ operation: 'saveThumbnail', id: 'a', version: 'v', jpegBase64: Buffer.alloc(4096, 0xff).toString('base64') }, /byte limit/)
  })

  it('builds requests on the never-contacted in-process origin with encoded query values and optional body', async () => {
    const request = toInProcessRequest(resolveProductLibraryRoute({ operation: 'delete', id: 'a:b+c' }, 1024), signal())
    expect(request.url).toBe('http://product-library.invalid/api/open-artifact.artifacts.delete?id=a%3Ab%2Bc')
    expect(request.method).toBe('POST')
    const update = toInProcessRequest(resolveProductLibraryRoute({ operation: 'update', id: 'a', pinned: true }, 1024), signal())
    expect(update.headers.get('content-type')).toBe('application/json')
    expect(await update.text()).toBe('{"pinned":true}')
  })
})

describe('validateLocalViewerUrl and openLocalViewerUrl', () => {
  it('accepts only local loopback /a/<id> URLs and appends validated panel/comment params', () => {
    const plain = validateLocalViewerUrl('http://127.0.0.1:43210/a/art_01')
    expect(plain.href).toBe('http://127.0.0.1:43210/a/art_01')
    const full = validateLocalViewerUrl('http://127.0.0.1:43210/a/art_01', 'export', 'thr_9')
    expect(full.href).toBe('http://127.0.0.1:43210/a/art_01?panel=export&comment=thr_9')
  })

  it('rejects missing, malformed, non-loopback, wrong-scheme, credentialed and wrong-path viewer URLs', () => {
    for (const bad of [
      undefined,
      '',
      'not a url',
      'https://127.0.0.1:43210/a/art_01',
      'http://evil.example:43210/a/art_01',
      'http://127.0.0.1.evil.example:43210/a/art_01',
      'http://localhost:43210/a/art_01',
      'http://127.0.0.1/a/art_01',
      'http://user:pass@127.0.0.1:43210/a/art_01',
      'http://127.0.0.1:43210/etc/passwd',
      'http://127.0.0.1:43210/a/art_01/extra',
      'file:///etc/passwd',
    ]) {
      expect(() => validateLocalViewerUrl(bad)).toThrow(/viewer URL/i)
    }
  })

  it('launches platform-specific system browser without a shell on darwin, linux and win32', async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv | undefined }> = []
    const run = async (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ file, args, env: options.env })
    }
    const url = validateLocalViewerUrl('http://127.0.0.1:43210/a/art_01')
    await openLocalViewerUrl(url, signal(), { platform: 'darwin', run })
    await openLocalViewerUrl(url, signal(), { platform: 'linux', run })
    await openLocalViewerUrl(url, signal(), { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run })
    expect(calls[0]).toMatchObject({ file: '/usr/bin/open', args: ['http://127.0.0.1:43210/a/art_01'] })
    expect(calls[1]).toMatchObject({ file: 'xdg-open', args: ['http://127.0.0.1:43210/a/art_01'] })
    expect(calls[2]?.file).toContain('powershell.exe')
    expect(calls[2]?.env?.DSH_OPEN_ARTIFACT_URL).toBe('http://127.0.0.1:43210/a/art_01')
    await expect(openLocalViewerUrl(url, signal(), { platform: 'win32', env: {}, run }))
      .rejects.toThrow(/Windows system directory unavailable/)
    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted-opener'))
    await expect(openLocalViewerUrl(url, preAborted.signal)).rejects.toThrow()
  })
})

describe('DesktopProductLibrary.request', () => {
  it('answers the list and empty-body responses from the registered Open Artifact route through /api', async () => {
    const { api, seen } = fixture({
      [`GET ${OPEN_ARTIFACT_ROUTE_BASE}`]: async () => Response.json({ artifacts: [{ id: 'art_1', title: 'Fixture' }], types: [] }),
      [`POST ${OPEN_ARTIFACT_ROUTE_BASE}.delete`]: async () => new Response(null, { status: 204 }),
    })
    const answer = await api.request({ operation: 'list' }, signal())
    expect(answer).toMatchObject({ status: 200, encoding: 'utf8', contentType: 'application/json' })
    const parsed = JSON.parse(answer.body) as { artifacts: Array<{ id: string }> }
    expect(parsed.artifacts[0]?.id).toBe('art_1')
    const deleted = await api.request({ operation: 'delete', id: 'art_1' }, signal())
    expect(deleted).toEqual({ status: 204, contentType: '', encoding: 'utf8', body: '' })
    expect(seen).toHaveLength(2)
  })

  it('opens a validated local loopback viewer URL on open with viewer="browser" and rejects foreign domains', async () => {
    const openedUrls: string[] = []
    const { api } = fixture({
      [`POST ${OPEN_ARTIFACT_ROUTE_BASE}.open`]: async (request) => {
        const id = new URL(request.url).searchParams.get('id')
        if (id === 'art_good') return Response.json({ url: 'http://127.0.0.1:43210/a/art_good', sessionId: 's1', title: 'Good' })
        if (id === 'art_evil') return Response.json({ url: 'https://evil.example/a/art_evil' })
        if (id === 'art_bad_json') return new Response('not-json', { headers: { 'content-type': 'application/json' } })
        if (id === 'art_array') return Response.json(['not-an-object'])
        return Response.json({ error: 'missing' }, { status: 404 })
      },
    }, undefined, async (url) => { openedUrls.push(url.href) })

    const ok = await api.request({ operation: 'open', id: 'art_good', viewer: 'browser', panel: 'share', thread: 't1' }, signal())
    expect(JSON.parse(ok.body)).toMatchObject({ opened: true, url: 'http://127.0.0.1:43210/a/art_good?panel=share&comment=t1' })
    expect(openedUrls).toEqual(['http://127.0.0.1:43210/a/art_good?panel=share&comment=t1'])

    await expect(api.request({ operation: 'open', id: 'art_evil', viewer: 'browser' }, signal()))
      .rejects.toMatchObject({ code: 'productLibrary/invalid-viewer-url' })
    await expect(api.request({ operation: 'open', id: 'art_bad_json', viewer: 'browser' }, signal()))
      .rejects.toMatchObject({ code: 'productLibrary/invalid-viewer-url' })
    await expect(api.request({ operation: 'open', id: 'art_array', viewer: 'browser' }, signal()))
      .rejects.toMatchObject({ code: 'productLibrary/invalid-viewer-url' })
    expect(openedUrls).toHaveLength(1)

    const notFound = await api.request({ operation: 'open', id: 'art_404', viewer: 'browser' }, signal())
    expect(notFound.status).toBe(404)
  })

  it('maps opener errors to productLibrary/viewer-failed and preserves cancellation', async () => {
    const { api: failError } = fixture({
      [`POST ${OPEN_ARTIFACT_ROUTE_BASE}.open`]: async () => Response.json({ url: 'http://127.0.0.1:43210/a/art_1' }),
    }, undefined, async () => { throw new Error('spawn failed') })
    await expect(failError.request({ operation: 'open', id: 'art_1', viewer: 'browser' }, signal()))
      .rejects.toMatchObject({ code: 'productLibrary/viewer-failed', details: { reason: 'spawn failed' } })

    const { api: failString } = fixture({
      [`POST ${OPEN_ARTIFACT_ROUTE_BASE}.open`]: async () => Response.json({ url: 'http://127.0.0.1:43210/a/art_1' }),
    }, undefined, async () => { throw 'raw-failure' })
    await expect(failString.request({ operation: 'open', id: 'art_1', viewer: 'browser' }, signal()))
      .rejects.toMatchObject({ code: 'productLibrary/viewer-failed', details: { reason: 'raw-failure' } })

    const abort = new AbortController()
    const { api: cancelDuringOpen } = fixture({
      [`POST ${OPEN_ARTIFACT_ROUTE_BASE}.open`]: async () => Response.json({ url: 'http://127.0.0.1:43210/a/art_1' }),
    }, undefined, async () => {
      abort.abort(new Error('user-cancelled'))
      throw new Error('aborted')
    })
    await expect(cancelDuringOpen.request({ operation: 'open', id: 'art_1', viewer: 'browser' }, abort.signal))
      .rejects.toThrow('user-cancelled')
  })

  it('returns thumbnail bytes as base64 and keeps Open Artifact JSON errors as ordinary answers', async () => {
    const { api } = fixture({
      [`GET ${OPEN_ARTIFACT_ROUTE_BASE}.thumbnail`]: async request => new URL(request.url).searchParams.get('id') === 'art_1'
        ? new Response(Buffer.from(JPEG, 'base64'), { headers: { 'content-type': 'image/jpeg' } })
        : Response.json({ error: 'no thumbnail yet' }, { status: 404 }),
    })
    expect(await api.request({ operation: 'thumbnail', id: 'art_1', version: 'v1' }, signal())).toMatchObject({ encoding: 'base64', body: JPEG })
    expect(await api.request({ operation: 'thumbnail', id: 'art_2', version: 'v1' }, signal())).toMatchObject({ status: 404, encoding: 'utf8' })
  })

  it('reports an unconfigured Open Artifact plugin as productLibrary/unavailable', async () => {
    const { api } = fixture({})
    await expect(api.request({ operation: 'list' }, signal())).rejects.toMatchObject({ code: 'productLibrary/unavailable', details: { operation: 'list' } })
  })

  it('enforces the answer bound and honors cancellation before and during dispatch', async () => {
    const { api } = fixture({
      [`GET ${OPEN_ARTIFACT_ROUTE_BASE}`]: async () => new Response('x'.repeat(5000), { headers: { 'content-type': 'application/json' } }),
      [`GET ${OPEN_ARTIFACT_ROUTE_BASE}.updates`]: async request => new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => {
          reject(request.signal.reason instanceof Error ? request.signal.reason : new Error('aborted'))
        })
      }),
    })
    await expect(api.request({ operation: 'list' }, signal())).rejects.toMatchObject({ code: 'productLibrary/too-large', details: { limitBytes: 4096 } })
    const aborted = new AbortController(); aborted.abort()
    await expect(api.request({ operation: 'list' }, aborted.signal)).rejects.toThrow()
    const lifetime = new AbortController()
    const pending = api.request({ operation: 'updates' }, lifetime.signal)
    lifetime.abort()
    await expect(pending).rejects.toThrow()
  })

  it('times out a route that never answers', async () => {
    const { api } = fixture({
      [`GET ${OPEN_ARTIFACT_ROUTE_BASE}.updates`]: async request => new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => {
          reject(request.signal.reason instanceof Error ? request.signal.reason : new Error('aborted'))
        })
      }),
    }, { maxResponseBytes: 4096, maxThumbnailBytes: 1024, timeoutMs: 1000 })
    await expect(api.request({ operation: 'updates' }, signal())).rejects.toThrow(/timed out|abort/i)
  }, 5000)

  it('never dispatches a rejected request and disposes cleanly with its Cordis fiber', async () => {
    const { api, ctx, seen } = fixture({})
    await expect(api.request({ operation: 'open', id: '/api/session/list' }, signal())).rejects.toMatchObject({ code: 'productLibrary/invalid-request' })
    expect(seen).toHaveLength(0)
    await ctx.fiber.dispose()
    expect(ctx.get('desktopProductLibrary')).toBeUndefined()
  })
})

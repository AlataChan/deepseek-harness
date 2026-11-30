#!/usr/bin/env node
/**
 * Installed production-path regression gate for Product Library deadlines, manual cancellation,
 * stalled response bodies, late-viewer suppression and decoded thumbnail bounds.
 *
 * Loads the exact packaged Cordis, Connection, Typert Registry, Typert Gateway,
 * `@deepseek-ai/dsh-experimental-desktop-product-library` (Host bridge + generated Typert codec)
 * and pinned `dsh-open-artifact` route handler from an installed or mounted `octopus_DSH.app`,
 * then drives `productLibrary/request` through `/api/productLibrary/request` against a loopback
 * fixture daemon that genuinely ignores cancellation.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'

const target = validateInstalledTarget(process.argv[2])
const harnessModules = join(target.resources, 'harness', 'node_modules')
const bridgePackage = join(target.pluginRoot, '@deepseek-ai', 'dsh-experimental-desktop-product-library')
const openArtifactHostPath = join(target.pluginRoot, 'dsh-open-artifact', 'lib', 'index.js')

assert(existsSync(harnessModules), `missing packaged harness node_modules at ${harnessModules}`)
assert(existsSync(join(bridgePackage, 'lib', 'index.js')), `missing packaged bridge at ${bridgePackage}`)
assert(existsSync(openArtifactHostPath), `missing packaged Open Artifact Host at ${openArtifactHostPath}`)

/**
 * Create an isolated node_modules closure rooted strictly in the installed app's packaged
 * harness and desktop-product-library plugin so every peer import resolves against the
 * packaged artifacts rather than the source checkout.
 * @returns {string} temp directory containing `node_modules`.
 */
function stageInstalledResolutionRoot() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'product-library-deadline-gate-')))
  const nm = join(temp, 'node_modules')
  mkdirSync(nm, { recursive: true })
  for (const entry of readdirSync(harnessModules)) {
    if (entry === '@deepseek-ai') continue
    symlinkSync(join(harnessModules, entry), join(nm, entry))
  }
  const scopeDir = join(nm, '@deepseek-ai')
  mkdirSync(scopeDir, { recursive: true })
  const harnessScope = join(harnessModules, '@deepseek-ai')
  for (const entry of readdirSync(harnessScope)) {
    if (entry === 'dsh-experimental-desktop-product-library') continue
    symlinkSync(join(harnessScope, entry), join(scopeDir, entry))
  }
  cpSync(bridgePackage, join(scopeDir, 'dsh-experimental-desktop-product-library'), { recursive: true })
  return temp
}

const unhandled = []
const onUnhandled = (reason) => { unhandled.push(reason) }
process.on('unhandledRejection', onUnhandled)

const temp = stageInstalledResolutionRoot()
const heldResponses = new Set()
let server
let root

try {
  const pkgImport = (subpath) => import(pathToFileURL(join(temp, 'node_modules', subpath)).href)
  const { Context } = await pkgImport('@deepseek-ai/cordis/lib/index.js')
  const { HostConnectionService } = await pkgImport('@deepseek-ai/dsh-client-connection/lib/index.js')
  const { default: TypertRegistry } = await pkgImport('@deepseek-ai/dsh-typert-registry/lib/index.js')
  const { default: TypertGatewayService } = await pkgImport('@deepseek-ai/dsh-api-gateway/lib/index.js')
  const { default: DesktopProductLibrary } = await pkgImport('@deepseek-ai/dsh-experimental-desktop-product-library/lib/index.js')
  const { TYPERT } = await pkgImport('@deepseek-ai/dsh-experimental-desktop-product-library/lib/typert.host.js')

  const pinnedHost = readFileSync(openArtifactHostPath, 'utf8')
  const routeModule = Buffer.from(`${pinnedHost}\nexport { registerRoutes, libraryApi };\n`).toString('base64')
  const { registerRoutes, libraryApi } = await import(`data:text/javascript;base64,${routeModule}`)

  let mode = 'fast'
  const routesSeen = []
  const thumbnailWrites = []
  const storedThumbnails = new Map()

  server = createServer(async (req, res) => {
    routesSeen.push(req.url ?? '')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const respondJson = (body, status = 200) => {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify(body))
    }

    if (mode === 'stuck') {
      heldResponses.add(res)
      res.on('close', () => { heldResponses.delete(res) })
      return
    }

    if (mode === 'stalled-body') {
      heldResponses.add(res)
      res.on('close', () => { heldResponses.delete(res) })
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.write('{"artifacts":[')
      return
    }

    if (mode === 'slow-headers') {
      await delay(1500)
      if (url.pathname === '/api/open-artifact.types') {
        respondJson({ types: [] })
      } else if (url.pathname === '/api/open-artifact.artifacts') {
        respondJson({ artifacts: [] })
      } else {
        respondJson({ code: 'not_found', message: `unexpected slow-headers route ${url.pathname}` }, 404)
      }
      return
    }

    if (mode === 'slow-open') {
      await delay(1500)
      if (url.pathname === '/api/open-artifact.artifacts.open') {
        respondJson({ page_url: 'http://127.0.0.1:43210/a/art_late', url: 'http://127.0.0.1:43210/a/art_late' })
      } else if (url.pathname === '/api/open-artifact.artifact') {
        respondJson({ id: 'art_late', title: 'Late Artifact', type: 'docs' })
      } else {
        respondJson({ code: 'not_found', message: `unexpected slow-open route ${url.pathname}` }, 404)
      }
      return
    }

    if (url.pathname === '/api/open-artifact.artifacts.thumbnail' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const id = url.searchParams.get('id') ?? ''
      const version = url.searchParams.get('v') ?? ''
      thumbnailWrites.push({
        id,
        version,
        contentType: req.headers['content-type'] ?? '',
        bytes: bytes.byteLength,
      })
      storedThumbnails.set(`${id}:${version}`, bytes)
      respondJson({ thumbnail: `${version}-saved` })
      return
    }

    if (url.pathname === '/api/open-artifact.artifacts.thumbnail' && req.method === 'GET') {
      const key = `${url.searchParams.get('id') ?? ''}:${url.searchParams.get('v') ?? ''}`
      const saved = storedThumbnails.get(key)
      if (!saved) {
        respondJson({ code: 'not_found', message: 'missing thumbnail' }, 404)
        return
      }
      res.writeHead(200, { 'content-type': 'image/jpeg', connection: 'close' })
      res.end(saved)
      return
    }

    if (url.pathname === '/api/open-artifact.types' && req.method === 'GET') {
      respondJson({ types: [] })
      return
    }
    if (url.pathname === '/api/open-artifact.artifacts' && req.method === 'GET') {
      respondJson({ artifacts: [{ id: 'art_fast_1', title: 'Fast Fixture', type: 'docs' }] })
      return
    }
    respondJson({ code: 'not_found', message: `unexpected fixture route ${req.method} ${url.pathname}` }, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const fixtureUrl = `http://127.0.0.1:${server.address().port}`

  root = new Context()
  await root.plugin((owner) => {
    owner.provide('desktopStartup', {})
    new HostConnectionService(owner, [], {})
    new TypertRegistry(owner)
    new TypertGatewayService(owner, TypertGatewayService.Config({}))
  }).await()

  const typert = root.get('typert')
  const connection = root.get('connection')
  typert.remotes.register({ package: TYPERT.package, descriptors: TYPERT.invocations })

  const openedViewerUrls = []
  const config = { maxResponseBytes: 4096, maxThumbnailBytes: 1024, timeoutMs: 1000 }
  new DesktopProductLibrary(root, config, async (url) => {
    openedViewerUrls.push(url.href)
  })

  registerRoutes(connection.fetch, {
    library: libraryApi({
      daemon: async () => ({ url: fixtureUrl, token: 'isolated-deadline-gate' }),
    }),
  })

  let stalledStreamCancelled = false
  connection.fetch.register({
    path: '/api/open-artifact.artifacts.updates',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => new Response(new ReadableStream({
      pull() { return new Promise(() => {}) },
      cancel() { stalledStreamCancelled = true },
    }), { headers: { 'content-type': 'application/json' } }),
  })

  const shared = connection.createSharedFetchHandler('/api')
  const invokeViaGateway = async (request, signal) => {
    const response = await shared.fetch(new Request('http://product-library-gate.invalid/api/productLibrary/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'productLibrary/request',
        payload: { args: { request } },
      }),
      ...(signal ? { signal } : {}),
    }))
    return response.json()
  }

  // 1. Positive normal success through Connection + Typert Gateway + pinned dsh-open-artifact.
  mode = 'fast'
  const ok = await invokeViaGateway({ operation: 'list' })
  assert.equal(ok.result?.ok, true, `expected fast list to succeed: ${JSON.stringify(ok)}`)
  assert.equal(ok.result.value.status, 200)
  assert.equal(JSON.parse(ok.result.value.body).artifacts[0]?.id, 'art_fast_1')

  // 2. Non-cooperative slow daemon headers (1500ms vs 1000ms deadline) must settle at ~1000ms, not ~1528ms.
  routesSeen.length = 0
  mode = 'slow-headers'
  const tSlow = performance.now()
  const timedOut = await invokeViaGateway({ operation: 'list' })
  const slowElapsedMs = Math.round(performance.now() - tSlow)
  assert.equal(timedOut.result?.ok, false)
  assert(slowElapsedMs < 1350, `deadline leaked past cutoff (${slowElapsedMs}ms for ${config.timeoutMs}ms deadline)`)
  assert.equal(timedOut.result.error.code, 'productLibrary/timeout', `unexpected error: ${JSON.stringify(timedOut)}`)
  assert.equal(timedOut.result.error.details.operation, 'list')
  assert.equal(timedOut.result.error.details.timeoutMs, config.timeoutMs)
  await delay(650)
  assert.deepEqual([...routesSeen].sort(), ['/api/open-artifact.artifacts', '/api/open-artifact.types'])

  // 3. Non-cooperative slow open(viewer="browser") must time out and NEVER open a late viewer.
  mode = 'slow-open'
  const tOpen = performance.now()
  const timedOutOpen = await invokeViaGateway({ operation: 'open', id: 'art_late', viewer: 'browser' })
  const openElapsedMs = Math.round(performance.now() - tOpen)
  assert.equal(timedOutOpen.result?.ok, false)
  assert.equal(timedOutOpen.result.error.code, 'productLibrary/timeout')
  assert(openElapsedMs < 1350, `open deadline leaked (${openElapsedMs}ms)`)
  await delay(650)
  assert.deepEqual(openedViewerUrls, [], 'late viewer must never be opened after timeout')

  // 4. Manual caller cancellation against a stuck daemon settles promptly without waiting for deadline.
  mode = 'stuck'
  const cancelController = new AbortController()
  const tCancel = performance.now()
  setTimeout(() => cancelController.abort(new Error('gate-manual-cancel')), 100)
  const cancelled = await invokeViaGateway({ operation: 'list' }, cancelController.signal)
  const cancelElapsedMs = Math.round(performance.now() - tCancel)
  assert.equal(cancelled.result?.ok, false)
  assert.equal(cancelled.result.error.code, 'gateway/cancelled', `unexpected cancel response: ${JSON.stringify(cancelled)}`)
  assert(cancelElapsedMs < 600, `manual cancellation waited too long (${cancelElapsedMs}ms)`)

  // 5. Pending/stalled daemon response body behind pinned dsh-open-artifact settles at deadline.
  mode = 'stalled-body'
  const tStalledDaemon = performance.now()
  const stalledDaemon = await invokeViaGateway({ operation: 'list' })
  const stalledDaemonMs = Math.round(performance.now() - tStalledDaemon)
  assert.equal(stalledDaemon.result?.ok, false)
  assert.equal(stalledDaemon.result.error.code, 'productLibrary/timeout')
  assert(stalledDaemonMs < 1350, `stalled daemon body leaked (${stalledDaemonMs}ms)`)

  // 6. Direct stalled ReadableStream response body settles at deadline and cancels the stream.
  const tStalledStream = performance.now()
  const stalledStream = await invokeViaGateway({ operation: 'updates' })
  const stalledStreamMs = Math.round(performance.now() - tStalledStream)
  assert.equal(stalledStream.result?.ok, false)
  assert.equal(stalledStream.result.error.code, 'productLibrary/timeout')
  assert(stalledStreamMs < 1350, `stalled response stream leaked (${stalledStreamMs}ms)`)
  await delay(50)
  assert.equal(stalledStreamCancelled, true, 'stalled response body stream must be cancelled on timeout')

  // 7. Decoded thumbnail byte bound enforced over the real Typert wire codec (1024 accepted and stored, 1025 rejected before dispatch).
  mode = 'fast'
  const exactJpeg = Buffer.alloc(config.maxThumbnailBytes, 0x22)
  exactJpeg.set([0xff, 0xd8, 0xff])
  const exactRes = await invokeViaGateway({
    operation: 'saveThumbnail',
    id: 'art_thumb_1',
    version: 'v1',
    jpegBase64: exactJpeg.toString('base64'),
  })
  assert.equal(exactRes.result?.ok, true, `expected 1024-byte thumbnail to succeed: ${JSON.stringify(exactRes)}`)
  assert.equal(exactRes.result.value.status, 200)
  assert.equal(JSON.parse(exactRes.result.value.body).thumbnail, 'v1-saved')
  assert.deepEqual(thumbnailWrites, [{
    id: 'art_thumb_1',
    version: 'v1',
    contentType: 'image/jpeg',
    bytes: 1024,
  }])
  assert.deepEqual(storedThumbnails.get('art_thumb_1:v1'), exactJpeg)
  const readBack = await invokeViaGateway({
    operation: 'thumbnail',
    id: 'art_thumb_1',
    version: 'v1',
  })
  assert.equal(readBack.result?.ok, true, `expected stored thumbnail read-back to succeed: ${JSON.stringify(readBack)}`)
  assert.equal(readBack.result.value.status, 200)
  assert.equal(readBack.result.value.encoding, 'base64')
  assert.equal(readBack.result.value.body, exactJpeg.toString('base64'))

  const overByOneJpeg = Buffer.alloc(config.maxThumbnailBytes + 1, 0x22)
  overByOneJpeg.set([0xff, 0xd8, 0xff])
  const overRes = await invokeViaGateway({
    operation: 'saveThumbnail',
    id: 'art_thumb_1',
    version: 'v2',
    jpegBase64: overByOneJpeg.toString('base64'),
  })
  assert.equal(overRes.result?.ok, false)
  assert.equal(overRes.result.error.code, 'productLibrary/too-large')
  assert.equal(overRes.result.error.details.limitBytes, config.maxThumbnailBytes)
  assert.equal(thumbnailWrites.length, 1, 'oversize thumbnail must never be dispatched to daemon')
  assert.equal(storedThumbnails.has('art_thumb_1:v2'), false, 'oversize thumbnail must never be stored')

  assert.deepEqual(unhandled, [], `unexpected unhandled rejections: ${String(unhandled)}`)
  console.log(JSON.stringify({
    gate: 'product-library-deadline-and-bounds',
    deadlineMs: config.timeoutMs,
    slowHeadersElapsedMs: slowElapsedMs,
    slowOpenElapsedMs: openElapsedMs,
    manualCancelElapsedMs: cancelElapsedMs,
    stalledDaemonBodyElapsedMs: stalledDaemonMs,
    stalledStreamElapsedMs: stalledStreamMs,
    stalledStreamCancelled,
    openedViewerUrls,
    thumbnailAcceptedBytes: 1024,
    thumbnailRejectedBytes: 1025,
    unhandledRejections: unhandled.length,
  }))
} finally {
  process.off('unhandledRejection', onUnhandled)
  for (const res of heldResponses) res.destroy()
  heldResponses.clear()
  if (root) await root.fiber.dispose()
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
  rmSync(temp, { recursive: true, force: true })
}

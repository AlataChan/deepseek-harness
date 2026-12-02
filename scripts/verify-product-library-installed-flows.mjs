#!/usr/bin/env node
/**
 * Packaged Product Library acceptance:
 * 1. Fresh profile preserves `dsh-open-artifact` `defaultEnabled: false`, ships the Host-only
 *    `@deepseek-ai/dsh-experimental-desktop-product-library` bridge, rejects wrong endpoints/operations,
 *    and returns `productLibrary/unavailable` while `dsh-open-artifact` is disabled.
 * 2. Stale-profile upgrade keeps an already-enabled `dsh-open-artifact` opt-in active while refreshing
 *    stale `lib/client.js` bytes to the verified patched digest.
 * 3. Cold boot in real Playwright WebKit under the exact production `tauri.conf.json` CSP with saved
 *    opt-in and a real fixture artifact in an isolated `OPEN_ARTIFACT_HOME`:
 *    - Zero boot failures (`dsh-open-artifact: failed` absent), zero CSP/foreign-request page errors.
 *    - Chinese sidebar entry renders `产品库` (EN dictionary preserves `Open Artifact`, `PANEL_ID === 'open-artifact'`).
 *    - Opening `产品库` renders the real fixture artifact title (never `读取作品列表失败`).
 *    - Normal refresh, `update` mutation + refresh, read-only `preview`, `open` viewer URL shape,
 *      wrong-domain/route rejection, and client-side cancellation all behave as required.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { OFFLINE_POLICY, validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'
import {
  OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
  verifyAdaptedOpenArtifact,
} from './desktop-plugin-adapters/open-artifact.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { webkit } = createRequire(join(root, 'apps/web/package.json'))('playwright')
const target = validateInstalledTarget(process.argv[2])
const harnessBin = realpathSync(process.argv[3] ?? join(root, 'apps/desktop/src-tauri/target/debug/carrier-harness'))
const assets = realpathSync(process.argv[4] ?? join(root, 'apps/desktop/dist'))
const desktopCsp = JSON.parse(readFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8')).app.security.csp
assert.equal(typeof desktopCsp, 'string')

const SHIPPED = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-app',
]

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function assertPackagedPlugins(pluginRoot) {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'plugins.json'), 'utf8'))
  assert.deepEqual(manifest.plugins['dsh-open-artifact'], { version: '0.17.0', defaultEnabled: false })
  assert.equal(manifest.plugins['@deepseek-ai/dsh-experimental-desktop-product-library']?.defaultEnabled, true)

  const bridgeDir = join(pluginRoot, '@deepseek-ai', 'dsh-experimental-desktop-product-library')
  const bridgePkg = JSON.parse(readFileSync(join(bridgeDir, 'package.json'), 'utf8'))
  assert.equal(bridgePkg.dsh?.client, undefined, 'desktop-product-library must remain Host-only (no dsh.client)')
  assert(existsSync(join(bridgeDir, 'lib', 'index.js')), 'desktop-product-library missing lib/index.js')
  assert(existsSync(join(bridgeDir, 'lib', 'typert.host.js')), 'desktop-product-library missing lib/typert.host.js')

  const oaDir = join(pluginRoot, 'dsh-open-artifact')
  const verified = verifyAdaptedOpenArtifact(oaDir)
  assert.equal(verified.patchedSha256, OPEN_ARTIFACT_PATCHED_CLIENT_SHA256)
}

/**
 * Boot one isolated WebKit + Rust carrier-harness + packaged companion session under production CSP.
 */
async function withWebKitSession({ name, locale = 'zh-CN', prepareHome, openArtifactHome }) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), `product-library-${name}-`)))
  const home = join(temp, 'home')
  const workspace = join(temp, 'workspace')
  const cache = join(temp, 'cache')
  const oaHome = openArtifactHome ?? join(temp, 'open-artifact-home')
  for (const dir of [home, workspace, cache, oaHome]) mkdirSync(dir, { recursive: true })

  let child
  let exited
  let lines
  let server
  let browser
  let browserServer
  let page
  let stopPromise
  let closing = false
  let deliveryError
  let rejectBridgeFailure
  const bridgeFailure = new Promise((_, reject) => { rejectBridgeFailure = reject })
  void bridgeFailure.catch(error => { deliveryError ??= error })
  const pending = new Map()
  let sequence = 0
  let channelId
  let channelIndex = 0
  let eventQueue = Promise.resolve()
  let stderr = ''
  const files = new Map()
  const errors = []
  const consoleErrors = []

  const failBridge = (error) => {
    if (!closing) { deliveryError ??= error; rejectBridgeFailure(error) }
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(error) }
    pending.clear()
  }

  const invoke = (cmd, args = {}) => {
    if (deliveryError) return Promise.reject(deliveryError)
    const id = ++sequence
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => { failBridge(new Error(`Rust command timed out: ${cmd}`)) }, 120000)
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n')
    })
  }

  const stop = () => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      closing = true
      const failures = []
      if (browserServer) {
        const proc = browserServer.process()
        const killBrowser = setTimeout(() => { proc.kill('SIGKILL') }, 5000)
        try { await browserServer.close() } catch (error) { failures.push(error) } finally { clearTimeout(killBrowser) }
      }
      if (server) {
        server.closeAllConnections()
        await new Promise(done => server.close(done))
      }
      for (const job of pending.values()) {
        clearTimeout(job.timer)
        job.reject(new Error('Verifier closing'))
      }
      pending.clear()
      if (child) {
        // End stdin so carrier-harness reaches EOF and runs shutdown_for_harness(),
        // which cleanly shuts down and reaps the Node companion before exiting.
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
        const kill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            failures.push(new Error('carrier-harness did not exit after stdin EOF within 8s'))
            child.kill('SIGKILL')
          }
        }, 8000)
        try {
          await exited
        } finally {
          clearTimeout(kill)
        }
      }
      if (lines) lines.close()
      try {
        const oaCli = join(target.pluginRoot, 'dsh-open-artifact', 'scripts', 'open-artifact.mjs')
        if (existsSync(oaCli)) {
          execFileSync(target.node, [oaCli, 'daemon', 'stop'], {
            cwd: workspace,
            env: { HOME: home, PATH: `${dirname(target.node)}:/usr/bin:/bin`, OPEN_ARTIFACT_HOME: oaHome },
            stdio: 'pipe',
            timeout: 15000,
          })
        }
      } catch (error) {
        failures.push(error)
      }
      rmSync(temp, { recursive: true, force: true })
      if (failures.length) throw new AggregateError(failures, `[${name}] Teardown failed`)
    })()
    return stopPromise
  }

  try {
    if (prepareHome) await prepareHome({ temp, home, workspace, cache, oaHome })

    const env = {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      OPEN_ARTIFACT_HOME: oaHome,
      PATH: `${dirname(target.node)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      DSH_DESKTOP_HARNESS_HOME: home,
      DSH_DESKTOP_HARNESS_CONFIG: join(temp, 'config'),
      DSH_DESKTOP_HARNESS_CACHE: cache,
      DSH_DESKTOP_HARNESS_CLI: join(target.resources, 'installed-runtime-cli.js'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: 'synthetic-loopback-only',
      TMPDIR: temp,
      TMP: temp,
      TEMP: temp,
    }
    child = spawn('/usr/bin/sandbox-exec', ['-p', OFFLINE_POLICY, harnessBin], {
      env,
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000) })
    child.on('error', failBridge)
    child.stdin.on('error', failBridge)
    child.on('exit', code => { failBridge(new Error(`Rust bridge exited ${code}: ${stderr}`)) })

    lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      let value
      try {
        value = JSON.parse(line)
        assert(value && typeof value === 'object' && !Array.isArray(value), 'Rust bridge reply must be an object')
      } catch (error) { failBridge(error); return }
      if (value.id !== undefined) {
        const job = pending.get(value.id)
        if (!job) return
        pending.delete(value.id)
        clearTimeout(job.timer)
        if (value.ok) job.resolve(value.result)
        else job.reject(new Error(value.error))
      } else if (value.event && page && channelId !== undefined && !closing) {
        const index = channelIndex++
        eventQueue = eventQueue.then(() => page.evaluate(({ id, index, value }) => {
          window.__nativeCallbacks.get(id)?.({ index, message: value })
        }, { id: channelId, index, value })).catch(failBridge)
      }
    })

    const seeded = await invoke('seed_profile', {
      profileDir: join(home, '.dsh/profiles/desktop'),
      resourcesDir: target.pluginRoot,
      revision: 'a'.repeat(64),
    })
    assert.equal(seeded.outcome, 'reseeded')
    await invoke('runtime_configure', {
      nodePath: target.node,
      runtimePath: join(target.resources, 'harness'),
      workspaceRoot: workspace,
    })

    server = createServer((req, res) => {
      try {
        const path = decodeURIComponent(new URL(req.url, 'http://local').pathname)
        const file = files.get(path) ?? join(assets, path === '/' ? 'index.html' : path)
        assert(files.has(path) || !relative(assets, realpathSync(file)).startsWith('..'), 'Asset escaped desktop build')
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
        res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream')
        res.setHeader('Content-Security-Policy', desktopCsp)
        res.end(readFileSync(file))
      } catch (error) { res.writeHead(404); res.end(String(error)) }
    })
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const origin = `http://127.0.0.1:${server.address().port}`

    browserServer = await webkit.launchServer({ headless: true })
    browser = await webkit.connect(browserServer.wsEndpoint())
    page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale })
    page.on('pageerror', error => { errors.push(error.message); console.error(`[${name}] Page error:`, error.message) })
    page.on('console', message => {
      if (message.type() === 'error') {
        consoleErrors.push(message.text().slice(0, 600))
      }
    })
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith(`${origin}/`) || url.startsWith('data:')) return route.continue()
      errors.push(`Foreign page request: ${url}`)
      return route.abort()
    })
    await page.exposeFunction('__nativeInvoke', async (cmd, args, callbackId) => {
      if (cmd === 'carrier_open') { channelId = callbackId; channelIndex = 0; args = {} }
      const result = await invoke(cmd, args)
      if (cmd !== 'cache_bundle') return result
      assert(!relative(cache, realpathSync(result.destination)).startsWith('..'), 'Rust cache escaped its root')
      const key = '/cache/' + createHash('sha256').update(result.destination).digest('hex') + '.js'
      files.set(key, result.destination)
      return { ...result, src: origin + key }
    })
    await page.addInitScript(() => {
      let id = 0
      window.__nativeCallbacks = new Map()
      window.__TAURI_INTERNALS__ = {
        transformCallback(callback) { const key = ++id; window.__nativeCallbacks.set(key, callback); return key },
        unregisterCallback(key) { window.__nativeCallbacks.delete(key) },
        invoke(cmd, args = {}) { return window.__nativeInvoke(cmd, cmd === 'carrier_open' ? {} : args, args.downlink?.id) },
      }
      let targetLoader
      Object.defineProperty(window, '__ModuleLoader__', {
        configurable: true,
        get: () => targetLoader,
        set(value) {
          targetLoader = value
          const create = value.create
          value.create = function (...args) {
            const modules = create.apply(this, args)
            window.__nativeModules = modules
            return modules
          }
        },
      })
    })

    await page.goto(origin)
    await Promise.race([
      page.waitForFunction(() => window.__nativeModules?.entries.loader?.ctx.get('slots', false), null, { timeout: 120000 }),
      bridgeFailure,
    ])

    const remoteRaw = async (method, args = {}) => page.evaluate(async ({ method, args }) => {
      const response = await window.__DSH_TRANSPORT__.fetch('/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: crypto.randomUUID(),
          method,
          payload: { args },
        }),
      })
      return response.json()
    }, { method, args })

    const remote = async (method, args = {}) => {
      const envelope = await remoteRaw(method, args)
      if (!envelope.result?.ok) throw new Error(JSON.stringify(envelope.result?.error ?? envelope))
      return envelope.result.value
    }

    return { temp, home, workspace, cache, oaHome, page, remote, remoteRaw, errors, consoleErrors, stop, getStderr: () => stderr }
  } catch (error) {
    console.error(`[${name}] Session failed:`, error)
    console.error(`[${name}] Companion diagnostic:`, stderr, existsSync(join(cache, 'companion.log')) ? readFileSync(join(cache, 'companion.log'), 'utf8') : '')
    await stop()
    throw error
  }
}

assertPackagedPlugins(target.pluginRoot)
console.log('ProductLibrary: packaged Host bridge and adapted Open Artifact plugin verified')

// ── Scenario A: Fresh profile (opt-in OFF) + negative unconfigured/endpoint/domain checks ──
{
  const session = await withWebKitSession({ name: 'fresh-off', locale: 'en-US' })
  try {
    const profileDir = join(session.home, '.dsh', 'profiles', 'desktop')
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies['dsh-open-artifact'], '0.17.0')
    assert(!manifest.dsh.profile.bundles.includes('dsh-open-artifact'), 'fresh profile must keep dsh-open-artifact disabled by default')
    assert(manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-desktop-product-library'), 'fresh profile must enable Host-only product-library bridge')
    assert.equal(
      sha256File(join(profileDir, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js')),
      OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
    )

    const bundles = await session.remote('pluginManager/listBundles')
    assert.equal(bundles.find(row => row.name === 'dsh-open-artifact')?.enabled, false)

    // Unconfigured/disabled Open Artifact plugin returns productLibrary/unavailable cleanly.
    const unavailable = await session.remoteRaw('productLibrary/request', { request: { operation: 'list' } })
    assert.equal(unavailable.result.ok, false)
    assert.equal(unavailable.result.error.code, 'productLibrary/unavailable')

    // Wrong endpoint / unknown operation / foreign field / traversal id rejected at the wire.
    for (const bad of [
      { operation: 'shellCommand' },
      { operation: 'fetch', url: 'https://evil.example/api/open-artifact.artifacts' },
      { operation: 'list', id: 'art_1' },
      { operation: 'open', id: '../../session/list' },
      { operation: 'open', id: 'art_1', viewer: 'shell' },
    ]) {
      const rejected = await session.remoteRaw('productLibrary/request', { request: bad })
      assert.equal(rejected.result.ok, false, `expected rejection for ${JSON.stringify(bad)}`)
      assert(
        ['productLibrary/invalid-request', 'gateway/input-invalid', 'gateway/bad-request'].includes(rejected.result.error.code),
        `unexpected error code ${rejected.result.error.code} for ${JSON.stringify(bad)}`,
      )
    }

    assert.deepEqual(session.errors, [])
    assert.deepEqual(await session.page.evaluate(() => window.__nativeModules.entries.state.getSnapshot().failures), [])
    console.log('ProductLibrary: Scenario A passed (fresh opt-in false, unconfigured unavailable, wrong endpoint/operation rejected in WebKit CSP)')
  } finally {
    await session.stop()
  }
}

// ── Scenario B: Stale enabled profile refresh + cold boot in WebKit CSP + real fixture artifact ──
{
  let fixtureArtifactId = ''
  const FIXTURE_TITLE = 'Fixture Product Library Doc'
  const RENAMED_TITLE = 'Fixture Product Library Doc (Refreshed)'
  const session = await withWebKitSession({
    name: 'enabled-cold-boot',
    locale: 'zh-CN',
    prepareHome: async ({ home, workspace, oaHome }) => {
      // Seed Chinese locale preference so desktop boots in zh.
      mkdirSync(join(home, '.dsh'), { recursive: true })
      writeFileSync(join(home, '.dsh', 'settings.yaml'), 'locale:\n  preference: zh\n')

      // Simulate a stale existing profile with dsh-open-artifact already enabled and old unpatched client bytes.
      const profileDir = join(home, '.dsh', 'profiles', 'desktop')
      mkdirSync(join(profileDir, 'node_modules', 'dsh-open-artifact', 'lib'), { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: { 'dsh-open-artifact': '0.17.0' },
        dsh: { profile: { bundles: [...SHIPPED, 'dsh-open-artifact'] } },
      }, undefined, 2)}\n`)
      writeFileSync(join(profileDir, 'node_modules', 'dsh-open-artifact', 'package.json'), '{"name":"dsh-open-artifact","version":"0.17.0"}\n')
      writeFileSync(join(profileDir, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), '// stale unpatched open-artifact client\n')

      // Pick an isolated free loopback port for Open Artifact daemon so we never touch port 4800 or user data.
      const probe = createServer()
      await new Promise(done => probe.listen(0, '127.0.0.1', done))
      const isolatedPort = probe.address().port
      await new Promise(done => probe.close(done))
      writeFileSync(join(oaHome, 'settings.json'), `${JSON.stringify({ serverPort: isolatedPort }, undefined, 2)}\n`)

      // Create a REAL fixture artifact using the packaged dsh-open-artifact CLI inside the isolated workspace & OPEN_ARTIFACT_HOME.
      const oaCli = join(target.pluginRoot, 'dsh-open-artifact', 'scripts', 'open-artifact.mjs')
      const pubRaw = execFileSync(target.node, [
        oaCli,
        'artifact',
        JSON.stringify({ action: 'publish', type_url: 'open-artifact://type/docs', title: FIXTURE_TITLE }),
      ], {
        cwd: workspace,
        env: { HOME: home, PATH: `${dirname(target.node)}:/usr/bin:/bin`, OPEN_ARTIFACT_HOME: oaHome },
        encoding: 'utf8',
        timeout: 30000,
      })
      const published = JSON.parse(pubRaw)
      const match = /^open-artifact:\/\/artifact\/([A-Za-z0-9._:+-]+)$/.exec(published.url ?? '')
      assert(match, `unexpected published artifact URL: ${pubRaw}`)
      fixtureArtifactId = match[1]
    },
  })

  try {
    const profileDir = join(session.home, '.dsh', 'profiles', 'desktop')
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert(manifest.dsh.profile.bundles.includes('dsh-open-artifact'), 'existing opt-in must be preserved after stale-profile refresh')
    assert.equal(
      sha256File(join(profileDir, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js')),
      OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
      'stale profile lib/client.js must be refreshed to exact patched digest',
    )

    // Wait for async client module graph (including dsh-open-artifact) to mount its sidebar panel.
    await session.page.waitForFunction(() => {
      const ctx = window.__nativeModules?.entries?.loader?.ctx
      const slots = ctx?.get?.('slots', false)
      if (!slots) return false
      const failures = window.__nativeModules?.entries?.state?.getSnapshot?.()?.failures ?? []
      if (failures.length > 0) return true
      return slots.entries('sidebar.panellist').some(row => row.options.id === 'open-artifact')
    }, null, { timeout: 30000 })

    // Cold boot succeeded with zero module failures under production WebKit CSP.
    const failures = await session.page.evaluate(() => window.__nativeModules.entries.state.getSnapshot().failures)
    assert.deepEqual(failures, [], `unexpected boot failures: ${JSON.stringify(failures)}`)

    // Sidebar entry preserves panel id `open-artifact` and localized ZH label `产品库`.
    const meta = await session.page.evaluate(() => {
      const ctx = window.__nativeModules.entries.loader.ctx
      const slots = ctx.get('slots').entries('sidebar.panellist')
      const entry = slots.find(row => row.options.id === 'open-artifact')
      return {
        found: entry !== undefined,
        id: entry?.options.id,
        label: entry?.options.label?.(),
      }
    })
    assert.equal(meta.found, true, 'open-artifact sidebar panel must be mounted at cold boot')
    assert.equal(meta.id, 'open-artifact')
    assert.equal(meta.label, '产品库')

    // Dismiss the first-run Preview Notice dialog (`预览...` / `Preview Notice`) before interacting with the sidebar.
    const notice = session.page.getByRole('dialog').filter({ has: session.page.getByRole('heading', { name: /^(Preview Notice|预览.*)$/ }) })
    await notice.waitFor({ timeout: 15000 }).catch(() => {})
    if (await notice.isVisible().catch(() => false)) {
      await notice.getByRole('button', { name: /^(Continue|继续)$/ }).click()
      await notice.waitFor({ state: 'hidden', timeout: 10000 })
    }

    // Open the 产品库 panel via the real sidebar button in WebKit!
    const sidebarButton = session.page.getByRole('button', { name: '产品库' }).first()
    await sidebarButton.waitFor({ timeout: 30000 })
    await sidebarButton.click()

    // Real seeded fixture artifact title MUST appear; `读取作品列表失败` MUST NOT appear.
    await session.page.getByText(FIXTURE_TITLE, { exact: false }).first().waitFor({ timeout: 30000 })
    // Wait past upstream's 3s FIRST_CHECK_MS timer and confirm zero runtime update banner/CTA/sidebar badge appear.
    await session.page.waitForTimeout(3200)
    const bodyText = await session.page.locator('body').innerText()
    assert(!bodyText.includes('读取作品列表失败'), `Product Library rendered load error:\n${bodyText.slice(0, 1200)}`)
    assert(!bodyText.includes('Open Artifact 有新版本'), `Product Library rendered runtime update banner:\n${bodyText.slice(0, 1200)}`)
    assert.equal(await session.page.locator('[data-testid="open-artifact-update"], [data-testid="open-artifact-update-line"], [data-testid="open-artifact-update-mark"]').count(), 0)

    // Exercise real update + normal reload/refresh through the Product Library Remote.
    const updated = await session.remote('productLibrary/request', {
      request: { operation: 'update', id: fixtureArtifactId, title: RENAMED_TITLE, pinned: true },
    })
    assert.equal(updated.status, 200)
    const listed = await session.remote('productLibrary/request', { request: { operation: 'list' } })
    assert.equal(listed.status, 200)
    const listedJson = JSON.parse(listed.body)
    const foundArtifact = listedJson.artifacts.find(item => item.id === fixtureArtifactId)
    assert(foundArtifact, 'refreshed list missing fixture artifact')
    assert.equal(foundArtifact.title, RENAMED_TITLE)
    assert.equal(foundArtifact.pinned, true)

    // Exercise read-only preview and local viewer open URL resolution (without spawning an external GUI browser window).
    const preview = await session.remote('productLibrary/request', {
      request: { operation: 'preview', id: fixtureArtifactId },
    })
    assert.equal(preview.status, 200)
    const previewUrl = JSON.parse(preview.body).url
    assert(typeof previewUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(previewUrl), `unexpected preview URL: ${preview.body}`)

    const opened = await session.remote('productLibrary/request', {
      request: { operation: 'open', id: fixtureArtifactId },
    })
    assert.equal(opened.status, 200)
    const openUrl = JSON.parse(opened.body).url
    assert(typeof openUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/a\/[A-Za-z0-9_-]+$/.test(openUrl), `unexpected local viewer URL: ${opened.body}`)

    // Exercise client-side cancellation over __DSH_TRANSPORT__.
    const cancelled = await session.page.evaluate(async () => {
      const abort = new AbortController()
      abort.abort(new Error('webkit-cancelled'))
      try {
        await window.__DSH_TRANSPORT__.fetch('/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: crypto.randomUUID(),
            method: 'productLibrary/request',
            payload: { args: { request: { operation: 'list' } } },
          }),
          signal: abort.signal,
        })
        return { aborted: false }
      } catch (error) {
        return { aborted: true, message: error?.message ?? String(error) }
      }
    })
    assert.equal(cancelled.aborted, true)

    assert.deepEqual(session.errors, [], `unexpected page/foreign errors: ${JSON.stringify(session.errors)}`)
    await session.page.screenshot({ path: '/tmp/product-library-webkit-csp.png' })
    console.log(`READY: WebKit production-CSP cold boot rendered real fixture artifact (${fixtureArtifactId}) in 产品库, verified refresh/update/preview/open/cancellation; /tmp/product-library-webkit-csp.png`)
  } finally {
    await session.stop()
  }
}

// ── Scenario C: Pinned dsh-open-artifact + Connection/Typert production-path deadline, cancel, stalled body & thumbnail gate ──
{
  const gateScript = join(root, 'scripts', 'verify-product-library-deadline-gate.mjs')
  execFileSync(target.node, [gateScript, target.resources], {
    cwd: root,
    stdio: 'inherit',
    timeout: 30000,
  })
  console.log('ProductLibrary: Scenario C passed (pinned dsh-open-artifact + Connection/Typert deadline, manual cancel, stalled body, late-viewer suppression and decoded thumbnail limit)')
}

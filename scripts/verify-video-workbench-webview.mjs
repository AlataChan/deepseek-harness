#!/usr/bin/env node
/**
 * Packaged offline Video Workbench acceptance through the production desktop
 * carrier/cache, built desktop page, and user-owned FFmpeg runtime in an
 * isolated profile (zero live/paid providers, zero bundled FFmpeg).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { OFFLINE_POLICY, validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Resolve the exact CSP enforced by the target `.app`'s compiled binary when
 * present, falling back to `apps/desktop/src-tauri/tauri.conf.json` only when
 * verifying a raw resources directory without `Contents/MacOS/dsh-desktop`.
 */
export function resolveTargetDesktopCsp(targetArg, repoRoot = ROOT) {
  const configPath = join(repoRoot, 'apps/desktop/src-tauri/tauri.conf.json')
  const configCsp = JSON.parse(readFileSync(configPath, 'utf8')).app.security.csp
  assert.equal(typeof configCsp, 'string', 'tauri.conf.json must declare app.security.csp')

  if (targetArg) {
    const appBase = realpathSync(resolve(targetArg))
    const binaryPath = join(appBase, 'Contents', 'MacOS', 'dsh-desktop')
    if (existsSync(binaryPath)) {
      const buf = readFileSync(binaryPath)
      if (buf.includes(Buffer.from(configCsp))) {
        return { csp: configCsp, source: binaryPath }
      }
      const start = buf.indexOf(Buffer.from("default-src 'self'"))
      assert(start >= 0, `Compiled desktop binary does not contain a Tauri CSP: ${binaryPath}`)
      // Rust string literals sit back-to-back in __TEXT,__const without NUL terminators.
      const raw = buf.subarray(start, Math.min(buf.length, start + 1024)).toString('latin1')
      const stop = raw.search(/http:\/\/localhost:|[\x00-\x1f\x7f]/)
      const candidate = (stop >= 0 ? raw.slice(0, stop) : raw).trim()
      assert(
        /^default-src 'self'(?:; [a-z-]+ [^;]+)+$/.test(candidate),
        `Could not parse compiled Tauri CSP from ${binaryPath}: ${JSON.stringify(candidate)}`,
      )
      return { csp: candidate, source: binaryPath }
    }
  }
  return { csp: configCsp, source: configPath }
}

/**
 * Partition collected `securitypolicyviolation` records into `media-src`
 * violations and all other directives without suppressing non-media entries.
 */
export function partitionMediaCspViolations(violations) {
  const isMedia = row =>
    row?.effectiveDirective === 'media-src'
    || String(row?.violatedDirective ?? '').startsWith('media-src')
  return {
    mediaViolations: violations.filter(isMedia),
    otherViolations: violations.filter(row => !isMedia(row)),
  }
}

/**
 * Assert that the packaged HeroAtmosphere `<video>` (`data:video/mp4`) actually
 * loads and plays under the installed carrier CSP.
 */
export async function verifyHeroAtmospherePlayback(page, timeoutMs = 30000) {
  const handle = await page.waitForFunction(() => {
    const container = document.querySelector('[data-hero-atmosphere]')
    const video = container?.querySelector('video')
    if (!container) return false
    if (container.getAttribute('data-failed') === 'true') {
      return {
        ok: false,
        reason: 'hero-marked-failed',
        visible: container.getAttribute('data-visible'),
        reduced: container.getAttribute('data-reduced'),
        hasVideo: Boolean(video),
        srcPrefix: video ? (video.currentSrc || video.src).slice(0, 32) : '',
        readyState: video?.readyState ?? 0,
        videoWidth: video?.videoWidth ?? 0,
        error: video?.error ? { code: video.error.code, message: video.error.message } : null,
      }
    }
    if (!video) return false
    if (video.readyState >= 1 && video.videoWidth > 0 && video.error === null) {
      return {
        ok: true,
        visible: container.getAttribute('data-visible'),
        reduced: container.getAttribute('data-reduced'),
        srcPrefix: (video.currentSrc || video.src).slice(0, 32),
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        duration: video.duration,
        paused: video.paused,
        error: null,
      }
    }
    return false
  }, null, { timeout: timeoutMs })
  const state = await handle.jsonValue()
  assert.equal(state.ok, true, `HeroAtmosphere video failed under installed CSP: ${JSON.stringify(state)}`)
  assert(
    state.srcPrefix.startsWith('data:video/mp4;base64,'),
    `Expected HeroAtmosphere data:video/mp4 src, got ${JSON.stringify(state)}`,
  )
  const playCheck = await page.evaluate(async () => {
    const video = document.querySelector('[data-hero-atmosphere] video')
    if (!video) return { ok: false, reason: 'missing-video' }
    let playError = null
    try {
      await video.play()
    } catch (error) {
      playError = String(error)
    }
    return {
      ok: video.readyState >= 1 && video.videoWidth > 0 && video.error === null && playError === null,
      paused: video.paused,
      readyState: video.readyState,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      error: video.error ? { code: video.error.code, message: video.error.message } : null,
      playError,
    }
  })
  assert.equal(playCheck.ok, true, `HeroAtmosphere video.play() failed under installed CSP: ${JSON.stringify(playCheck)}`)
  return { ...state, ...playCheck }
}

/**
 * Verify a `blob:` MP4 `<video>` plays under the active page's installed CSP,
 * using real packaged Hero MP4 bytes decoded inside the WebView.
 */
export async function verifyBlobVideoPlaybackFromHero(page) {
  const result = await page.evaluate(async () => {
    const heroVideo = document.querySelector('[data-hero-atmosphere] video')
    const src = heroVideo?.getAttribute('src') ?? ''
    const comma = src.indexOf(',')
    if (!src.startsWith('data:video/mp4;base64,') || comma < 0) {
      return { ok: false, reason: 'missing-hero-data-uri' }
    }
    const binary = atob(src.slice(comma + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }))
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.src = blobUrl
    document.body.appendChild(video)
    try {
      await new Promise((resolveLoad, rejectLoad) => {
        const timer = setTimeout(() => rejectLoad(new Error('blob video load timed out')), 15000)
        const finish = () => { clearTimeout(timer); resolveLoad() }
        video.addEventListener('loadeddata', finish, { once: true })
        video.addEventListener('error', finish, { once: true })
      })
      let playError = null
      try {
        await video.play()
      } catch (error) {
        playError = String(error)
      }
      return {
        ok: video.readyState >= 1 && video.videoWidth > 0 && video.error === null && playError === null,
        srcPrefix: blobUrl.slice(0, 12),
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        duration: video.duration,
        error: video.error ? { code: video.error.code, message: video.error.message } : null,
        playError,
      }
    } finally {
      video.pause()
      video.remove()
      URL.revokeObjectURL(blobUrl)
    }
  })
  assert.equal(result.ok, true, `blob: video playback failed under installed CSP: ${JSON.stringify(result)}`)
  return result
}

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate an existing user-owned FFmpeg runtime prefix without mutating user state. */
export function resolveUserOwnedFfmpegRuntime(explicitHome = process.env.OCTOPUS_VERIFY_MEDIA_RUNTIME_HOME) {
  const candidates = []
  if (explicitHome && explicitHome.trim()) {
    candidates.push({ prefix: resolve(explicitHome.trim()), source: 'explicit' })
  }
  const hostHome = process.env.HOME
  if (hostHome) {
    const marker = join(hostHome, '.dsh', 'media', 'user-runtime-home')
    if (existsSync(marker)) {
      const recorded = readFileSync(marker, 'utf8').trim()
      if (recorded && isAbsolute(recorded)) {
        candidates.push({ prefix: resolve(recorded), source: marker })
      }
    }
  }
  for (const fallback of ['/opt/homebrew', '/usr/local']) {
    candidates.push({ prefix: fallback, source: 'standard-prefix' })
  }
  for (const candidate of candidates) {
    const ffmpeg = join(candidate.prefix, 'bin', 'ffmpeg')
    const ffprobe = join(candidate.prefix, 'bin', 'ffprobe')
    if (isExecutable(ffmpeg) && isExecutable(ffprobe)) {
      return {
        runtimeHome: realpathSync(candidate.prefix),
        ffmpeg: realpathSync(ffmpeg),
        ffprobe: realpathSync(ffprobe),
        source: candidate.source,
      }
    }
  }
  throw new Error(
    'User-owned FFmpeg runtime not found. Pass --runtime-home <prefix> or install Homebrew ffmpeg/ffprobe.',
  )
}

function parseCliArgs(argv) {
  const positional = []
  let runtimeHome
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--runtime-home') {
      runtimeHome = argv[++i]
      assert(runtimeHome, '--runtime-home requires a directory path')
    } else if (arg.startsWith('--runtime-home=')) {
      runtimeHome = arg.slice('--runtime-home='.length)
    } else {
      positional.push(arg)
    }
  }
  return {
    targetArg: positional[0],
    harnessArg: positional[1],
    assetsArg: positional[2],
    runtimeHome,
  }
}

function generateLocalMp4Fixture(ffmpeg, ffprobe, destPath) {
  const created = spawnSync(ffmpeg, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k',
    '-movflags', '+faststart',
    destPath,
  ], { encoding: 'utf8', timeout: 30000 })
  assert.equal(created.status, 0, `Failed to synthesize local MP4 fixture: ${created.stderr}`)
  const probe = probeMp4(ffprobe, destPath)
  assert(probe.videoStream, 'Synthesized fixture must include an H.264 video stream')
  return probe
}

function probeMp4(ffprobe, filePath) {
  const stat = statSync(filePath)
  assert(stat.size > 1024, `MP4 output is unexpectedly small (${stat.size} bytes): ${filePath}`)
  const header = readFileSync(filePath).subarray(0, 16)
  assert.equal(header.subarray(4, 8).toString('ascii'), 'ftyp', `File is missing MP4 ftyp header: ${filePath}`)
  const out = spawnSync(ffprobe, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height',
    '-show_entries', 'format=duration,size',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8', timeout: 15000 })
  assert.equal(out.status, 0, `ffprobe failed on ${filePath}: ${out.stderr}`)
  const parsed = JSON.parse(out.stdout)
  const videoStream = (parsed.streams ?? []).find(s => s.codec_type === 'video')
  const duration = Number(parsed.format?.duration ?? 0)
  return { bytes: stat.size, videoStream, duration, parsed }
}

function verifyMp4Decodes(ffmpeg, filePath) {
  const decode = spawnSync(ffmpeg, [
    '-v', 'error', '-xerror', '-i', filePath, '-f', 'null', '-',
  ], { encoding: 'utf8', timeout: 30000 })
  assert.equal(decode.status, 0, `ffmpeg decode verification failed on ${filePath}: ${decode.stderr}`)
  assert.equal((decode.stderr ?? '').trim(), '', `ffmpeg reported decode errors on ${filePath}: ${decode.stderr}`)
}

async function runWorkbenchSmoke() {
  const cli = parseCliArgs(process.argv.slice(2))
  const { chromium } = createRequire(join(ROOT, 'apps/web/package.json'))('playwright')
  const target = validateInstalledTarget(cli.targetArg)
  const harnessBin = realpathSync(cli.harnessArg ?? join(ROOT, 'apps/desktop/src-tauri/target/debug/carrier-harness'))
  const assets = realpathSync(cli.assetsArg ?? join(ROOT, 'apps/desktop/dist'))
  const runtime = resolveUserOwnedFfmpegRuntime(cli.runtimeHome)

  // Confirm FFmpeg is user-owned and never bundled inside the desktop app.
  assert(
    relative(target.resources, runtime.runtimeHome).startsWith('..'),
    `FFmpeg runtime must be user-owned outside app resources: ${runtime.runtimeHome}`,
  )
  const bundledFfmpeg = spawnSync('/usr/bin/find', [
    target.resources, '(', '-name', 'ffmpeg', '-o', '-name', 'ffprobe', ')', '-type', 'f',
  ], { encoding: 'utf8', timeout: 15000 })
  assert.equal(bundledFfmpeg.status, 0, `find failed inspecting ${target.resources}: ${bundledFfmpeg.stderr}`)
  assert.equal(bundledFfmpeg.stdout.trim(), '', `Bundle must not embed ffmpeg/ffprobe: ${bundledFfmpeg.stdout.trim()}`)

  const cspInfo = resolveTargetDesktopCsp(cli.targetArg, ROOT)
  const desktopCsp = cspInfo.csp
  console.log('Workbench WebView CSP source:', cspInfo.source)
  console.log('Workbench user-owned FFmpeg runtime:', runtime.runtimeHome, `(from ${runtime.source})`)

  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'video-workbench-webview-')))
  const home = join(temp, 'home')
  const workspace = join(temp, 'workspace')
  const cache = join(temp, 'cache')
  const fixtures = join(temp, 'fixtures')
  for (const dir of [home, workspace, cache, fixtures]) mkdirSync(dir, { recursive: true })
  if (existsSync(join(target.resources, 'kb-runtime'))) {
    symlinkSync(join(target.resources, 'kb-runtime'), join(cache, 'kb-runtime'), 'dir')
  }

  // Point the isolated profile's user-runtime-home marker to the existing user-owned FFmpeg prefix.
  const isolatedDshHome = join(home, '.dsh')
  mkdirSync(join(isolatedDshHome, 'media'), { recursive: true })
  writeFileSync(join(isolatedDshHome, 'media', 'user-runtime-home'), `${runtime.runtimeHome}\n`, 'utf8')

  const fixtureMp4 = join(fixtures, 'offline-smoke-input.mp4')
  const fixtureInfo = generateLocalMp4Fixture(runtime.ffmpeg, runtime.ffprobe, fixtureMp4)
  console.log(`Workbench: synthesized local MP4 fixture (${fixtureInfo.bytes} bytes, ${fixtureInfo.videoStream.width}x${fixtureInfo.videoStream.height}, ${fixtureInfo.duration.toFixed(2)}s)`)

  const pending = new Map()
  let sequence = 0
  let channelId
  let channelIndex = 0
  let page
  let browser
  let browserServer
  let cleanupPromise
  let server
  let origin
  let eventQueue = Promise.resolve()
  let stderr = ''
  let closing = false
  let deliveryError
  let rejectBridgeFailure
  const bridgeFailure = new Promise((_, reject) => { rejectBridgeFailure = reject })
  void bridgeFailure.catch(error => { deliveryError ??= error })
  const files = new Map()

  const env = {
    HOME: home,
    DSH_HOME: isolatedDshHome,
    // Omit Homebrew from PATH to verify resolution happens via isolated $DSH_HOME/media/user-runtime-home.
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
  const child = spawn('/usr/bin/sandbox-exec', ['-p', OFFLINE_POLICY, harnessBin], {
    env, cwd: temp, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000) })
  child.on('error', failBridge)
  child.stdin.on('error', failBridge)
  child.on('exit', code => { failBridge(new Error(`Rust bridge exited ${code}: ${stderr}`)) })
  const lines = createInterface({ input: child.stdout })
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

  function failBridge(error) {
    if (!closing) { deliveryError ??= error; rejectBridgeFailure(error) }
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(error) }
    pending.clear()
  }

  function invoke(cmd, args = {}) {
    if (deliveryError) return Promise.reject(deliveryError)
    const id = ++sequence
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => { failBridge(new Error(`Rust command timed out: ${cmd}`)) }, 120000)
      pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer })
      child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n')
    })
  }

  async function remote(method, args = {}) {
    return page.evaluate(async ({ method, args }) => {
      const response = await window.__DSH_TRANSPORT__.fetch('/api', {
        method: 'POST',
        body: JSON.stringify({
          type: 'client-request',
          rpcId: crypto.randomUUID(),
          method,
          payload: { args },
        }),
      })
      const envelope = await response.json()
      if (!envelope.result.ok) throw new Error(JSON.stringify(envelope.result.error))
      return envelope.result.value
    }, { method, args })
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = (async () => {
      closing = true
      const failures = []
      if (browserServer) {
        const proc = browserServer.process()
        const killBrowser = setTimeout(() => proc.kill('SIGKILL'), 5000)
        try { await browserServer.close() } catch (error) { failures.push(error) } finally { clearTimeout(killBrowser) }
      }
      if (server) {
        server.closeAllConnections()
        await new Promise(done => server.close(done))
      }
      for (const job of pending.values()) { clearTimeout(job.timer); job.reject(new Error('Verifier closing')) }
      pending.clear()
      child.stdin.end()
      const kill = setTimeout(() => child.kill('SIGKILL'), 6000)
      await exited
      clearTimeout(kill)
      lines.close()
      rmSync(temp, { recursive: true, force: true })
      if (failures.length) throw new AggregateError(failures, 'Workbench WebView cleanup failed')
    })()
    return cleanupPromise
  }

  process.once('SIGTERM', () => { void cleanup().finally(() => process.exit(1)) })

  try {
    const seeded = await invoke('seed_profile', {
      profileDir: join(isolatedDshHome, 'profiles', 'desktop'),
      resourcesDir: target.pluginRoot,
      revision: '2'.repeat(64),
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
    origin = `http://127.0.0.1:${server.address().port}`

    browserServer = await chromium.launchServer({ headless: true })
    browser = await chromium.connect(browserServer.wsEndpoint())
    page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })
    const errors = []
    page.on('pageerror', error => { errors.push(error.message); console.error('Page error:', error.message) })
    page.on('console', message => {
      if (message.type() === 'error') console.error('Page console:', message.text().slice(0, 600))
    })
    await page.route('**/*', route => {
      const reqUrl = route.request().url()
      if (reqUrl.startsWith(origin + '/') || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
        return route.continue()
      }
      errors.push(`Foreign page request: ${reqUrl}`)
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
      window.__cspViolations = []
      document.addEventListener('securitypolicyviolation', event => {
        window.__cspViolations.push({
          effectiveDirective: event.effectiveDirective,
          violatedDirective: event.violatedDirective,
          blockedURI: event.blockedURI,
        })
      })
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

    // Dismiss first-launch Preview Notice if shown.
    const notice = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /^(Preview Notice|预览.*)$/ }) })
    if (await notice.isVisible().catch(() => false) || await notice.waitFor({ timeout: 10000 }).then(() => true).catch(() => false)) {
      await notice.getByRole('button', { name: /^(Continue|继续)$/ }).click()
      await notice.waitFor({ state: 'hidden' })
    }

    // Verify isolated profile sees the existing user-owned FFmpeg runtime.
    const runtimeStatus = await remote('session/mediaRuntimeStatus', {})
    assert.equal(runtimeStatus.ready, true, `Isolated profile must see user-owned FFmpeg runtime: ${JSON.stringify(runtimeStatus)}`)
    assert.notEqual(runtimeStatus.workbenchEnabled, false, `Video workbench must be enabled: ${JSON.stringify(runtimeStatus)}`)
    console.log('Workbench: isolated profile confirmed user-owned FFmpeg runtime ready:', JSON.stringify(runtimeStatus))

    // 1. Start at the normal Home workbench action (pinned card or More capabilities menu).
    await page.locator('[data-capability-strip]').waitFor({ timeout: 30000 })
    const pinnedWorkbench = page.locator('[data-capability-id="desktop-media.workbench"]')
    let workbenchTrigger
    if (await pinnedWorkbench.count() > 0 && await pinnedWorkbench.first().isVisible()) {
      workbenchTrigger = pinnedWorkbench.first()
    } else {
      await page.locator('[data-capability-more]').click()
      const menuRow = page.locator('[data-capability-menu-row="desktop-media.workbench"]')
      const present = await menuRow.waitFor({ timeout: 5000 }).then(() => true).catch(() => false)
      if (!present) {
        const visibleRows = await page.locator('[data-capability-menu-row]').evaluateAll(
          els => els.map(el => el.getAttribute('data-capability-menu-row')),
        )
        const registeredSlots = await page.evaluate(() =>
          window.__nativeModules.entries.loader.ctx.get('slots')
            .entries('conversation.hero.capabilities.item')
            .map(row => row.options.id),
        )
        const { mediaViolations } = partitionMediaCspViolations(await page.evaluate(() => window.__cspViolations))
        throw new Error(
          `Missing normal Home workbench entry (desktop-media.workbench / "Video workbench" / "视频工作台"); `
          + `visible capability menu rows=${JSON.stringify(visibleRows)}, `
          + `registered slots=${JSON.stringify(registeredSlots)}, `
          + `media-src CSP violations=${JSON.stringify(mediaViolations)}`,
        )
      }
      workbenchTrigger = menuRow.locator('[role="menuitem"], button').filter({ hasText: /^(Video workbench|视频工作台)$/ }).first()
    }

    // Confirm HeroAtmosphere positive playback under the target binary's compiled CSP before leaving Home.
    const heroPlayback = await verifyHeroAtmospherePlayback(page)
    console.log(`Workbench: Home HeroAtmosphere data:video/mp4 played (${heroPlayback.videoWidth}x${heroPlayback.videoHeight}, readyState=${heroPlayback.readyState})`)

    await workbenchTrigger.click()
    await page.locator('[data-workbench-layout]').waitFor({ timeout: 30000 })
    console.log('Workbench: opened via normal Home workbench entry')

    // 2. Create/import a local fixture with real media.
    const importInput = page.getByLabel(/^(Choose media & create|选择素材并创建)$/)
    await importInput.setInputFiles(fixtureMp4)
    const titleInput = page.getByLabel(/^(Project name|工程名称)$/)
    await titleInput.waitFor({ timeout: 30000 })
    await page.getByText(/^(1 revisions|1 个正式版本)$/).waitFor({ timeout: 15000 })
    console.log('Workbench: created project and imported local MP4 fixture into timeline')

    // 3. Save an edit / formal revision.
    const savedTitle = 'Offline Workbench Smoke v2'
    await titleInput.fill(savedTitle)
    await page.getByRole('button', { name: /^(Save revision|保存正式版本)$/ }).click()
    await page.getByText(/^(2 revisions|2 个正式版本)$/).waitFor({ timeout: 30000 })
    await page.getByText(/^(Revision saved\.|已保存修订)$/).waitFor({ timeout: 15000 })
    console.log(`Workbench: saved formal revision v2 (${savedTitle})`)

    // 4. Render and play a blob: draft preview under the installed carrier CSP.
    const previewButton = page.getByRole('button', {
      name: /^(Preview draft video|Regenerate preview|低分辨率预览全片|重新生成预览)$/,
    })
    await previewButton.click()
    await page.locator('[data-preview-status="ready"]').waitFor({ timeout: 60000 })
    const previewState = await page.waitForFunction(() => {
      const video = document.querySelector('video[data-workbench-player="true"]')
      if (!video) return false
      const src = video.currentSrc || video.src || ''
      if (src.startsWith('blob:') && video.readyState >= 1 && video.videoWidth > 0 && video.error === null) {
        return {
          srcPrefix: src.slice(0, 12),
          readyState: video.readyState,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          duration: video.duration,
          error: null,
        }
      }
      return false
    }, null, { timeout: 30000 }).then(h => h.jsonValue())
    const previewPlay = await page.evaluate(async () => {
      const video = document.querySelector('video[data-workbench-player="true"]')
      if (!video) return { ok: false, reason: 'missing-player' }
      video.muted = true
      let playError = null
      try { await video.play() } catch (error) { playError = String(error) }
      return {
        ok: video.readyState >= 1 && video.videoWidth > 0 && video.error === null && playError === null,
        paused: video.paused,
        readyState: video.readyState,
        playError,
      }
    })
    assert.equal(previewPlay.ok, true, `Workbench blob: preview playback failed: ${JSON.stringify(previewPlay)}`)
    console.log(`Workbench: rendered and played blob: preview (${previewState.videoWidth}x${previewState.videoHeight}, ${previewState.duration.toFixed(2)}s, readyState=${previewState.readyState})`)

    // 5. Export MP4 and verify output file on disk.
    await page.getByRole('button', { name: /^(Export MP4|导出 MP4)$/ }).first().click()
    await page.getByText(/^(The export is in Works\.|成片已加入作品)$/).waitFor({ timeout: 60000 })
    const works = await remote('session/listMediaWorks', { request: {} })
    const exportedWork = works.find(row => row.kind === 'composed')
    assert(exportedWork, `Expected composed MP4 work after export; works=${JSON.stringify(works)}`)
    const { path: exportedPath } = await remote('session/copyMediaWorkPath', {
      request: { artifactId: exportedWork.artifactId },
    })
    assert(!relative(home, realpathSync(exportedPath)).startsWith('..'), `Export escaped isolated home: ${exportedPath}`)
    const exportProbe = probeMp4(runtime.ffprobe, exportedPath)
    assert.equal(exportProbe.videoStream?.codec_name, 'h264', `Exported MP4 must be h264: ${JSON.stringify(exportProbe)}`)
    assert(exportProbe.videoStream.width > 0 && exportProbe.videoStream.height > 0, `Invalid export dimensions: ${JSON.stringify(exportProbe)}`)
    assert(exportProbe.duration > 0, `Exported MP4 must have positive duration: ${JSON.stringify(exportProbe)}`)
    verifyMp4Decodes(runtime.ffmpeg, exportedPath)
    console.log(`Workbench: exported valid MP4 (${exportProbe.bytes} bytes, ${exportProbe.videoStream.codec_name} ${exportProbe.videoStream.width}x${exportProbe.videoStream.height}, ${exportProbe.duration.toFixed(2)}s)`)

    // 6. Leave Workbench, verify in normal Works panel (including inline blob: preview), and reopen via Continue editing.
    await page.getByRole('button', { name: /^(Back to chat|返回对话)$/ }).click()
    await page.locator('[data-workbench-layout]').waitFor({ state: 'hidden', timeout: 15000 })
    await page.getByRole('button', { name: /^(Works|作品)$/ }).first().click()
    const worksDialog = page.getByRole('dialog', { name: /^(Works|作品)$/ })
    await worksDialog.waitFor({ timeout: 15000 })
    await worksDialog.getByText(savedTitle, { exact: true }).waitFor({ timeout: 15000 })

    // Verify inline Works blob: Video preview plays under installed CSP as well.
    await worksDialog.getByRole('button', { name: /^(Video preview|视频预览)$/ }).first().click()
    const worksPreview = await page.waitForFunction(() => {
      const video = document.querySelector('video[aria-label="Video preview"], video[aria-label="视频预览"]')
      if (!video) return false
      const src = video.currentSrc || video.src || ''
      if (src.startsWith('blob:') && video.readyState >= 1 && video.videoWidth > 0 && video.error === null) {
        return { srcPrefix: src.slice(0, 12), readyState: video.readyState, videoWidth: video.videoWidth, videoHeight: video.videoHeight }
      }
      return false
    }, null, { timeout: 30000 }).then(h => h.jsonValue())
    await page.getByRole('button', { name: /^(Close preview|关闭预览)$/ }).click()
    console.log(`Workbench: Works inline blob: preview played (${worksPreview.videoWidth}x${worksPreview.videoHeight}, readyState=${worksPreview.readyState})`)

    await worksDialog.getByRole('button', { name: /^(Continue editing|继续编辑)$/ }).first().click()
    await page.locator('[data-workbench-layout]').waitFor({ timeout: 30000 })
    await titleInput.waitFor({ timeout: 15000 })
    assert.equal(await titleInput.inputValue(), savedTitle, 'Reopened project must retain saved revision title')
    await page.getByText(/^(2 revisions|2 个正式版本)$/).waitFor({ timeout: 15000 })
    console.log('Workbench: reopened persisted project through Works -> Continue editing with saved title and 2 revisions intact')

    // 7. CSP and page health assertions (log non-media CSP violations visibly; forbid media-src violations).
    const allCsp = await page.evaluate(() => window.__cspViolations)
    const { mediaViolations, otherViolations } = partitionMediaCspViolations(allCsp)
    if (otherViolations.length > 0) {
      console.warn('WebView non-media CSP violations (preserved, not suppressed):', JSON.stringify(otherViolations))
    }
    assert.deepEqual(
      mediaViolations,
      [],
      'Packaged Video Workbench must have zero media-src CSP violations (Hero data: and Workbench/Works blob:)',
    )
    assert.deepEqual(errors, [])
    assert.equal(deliveryError, undefined)
    assert.deepEqual(await page.evaluate(() => window.__nativeModules.entries.state.getSnapshot().failures), [])
    console.log(
      `READY: packaged offline Video Workbench smoke passed end-to-end (Home entry -> local MP4 import -> rev v2 save -> `
      + `blob: preview ${previewState.videoWidth}x${previewState.videoHeight} -> MP4 export ${exportProbe.bytes}B ${exportProbe.videoStream.codec_name} -> `
      + `Works preview & Continue editing persisted; media-src CSP violations=0, non-media CSP violations logged=${otherViolations.length})`,
    )
  } catch (error) {
    if (page) {
      try { console.error('Workbench page text:', (await page.locator('body').innerText()).slice(0, 3000)) } catch {}
      try {
        const cspNow = await page.evaluate(() => window.__cspViolations)
        console.error('Workbench CSP violations at failure:', JSON.stringify(cspNow))
      } catch {}
    }
    console.error('Companion diagnostic:', stderr, existsSync(join(cache, 'companion.log')) ? readFileSync(join(cache, 'companion.log'), 'utf8') : '')
    throw error
  } finally {
    await cleanup()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWorkbenchSmoke().catch(error => {
    console.error('\n✗ FAILED packaged Video Workbench WebView smoke:', error)
    process.exit(1)
  })
}

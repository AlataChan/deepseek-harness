import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import * as Include from '@deepseek-ai/cordis-plugin-include'
import * as yaml from 'js-yaml'
import * as HostPlugin from '../src/index.ts'
import { createTestHost, type TestHostFixture } from './harness.ts'

const execFileAsync = promisify(execFile)
const hosts: TestHostFixture[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(h => h.dispose()))
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const BUILT_DSH_BIN = resolve(REPO_ROOT, 'apps/cli/lib/bin.js')
const PERSONAL_CHROME_EXACT_COMMAND = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

function resolveQualificationBinaryPath(): string {
  const candidate = process.env.DSH_BROWSER_OP_BIN?.trim()
  if (!candidate) {
    throw new Error(
      'DSH_BROWSER_OP_BIN must point to an explicit pinned agent-browser 0.43.0 macOS arm64 binary for qualify:macos (no implicit /tmp fallback).',
    )
  }
  if (!existsSync(candidate)) {
    throw new Error(`Pinned agent-browser 0.43.0 binary not found at DSH_BROWSER_OP_BIN=${candidate}`)
  }
  return candidate
}

function assertBuiltCliAvailable(): string {
  if (!existsSync(BUILT_DSH_BIN)) {
    throw new Error(`Built dsh CLI entry ${BUILT_DSH_BIN} is missing; run "pnpm run build:lib:host" before running qualify:macos.`)
  }
  return BUILT_DSH_BIN
}

interface NonInterferenceSentinel {
  verifyAndCleanup: () => Promise<void>
  verifyOnly: () => Promise<void>
}

async function startNonInterferenceSentinel(tag: string): Promise<NonInterferenceSentinel> {
  const tableBefore = await HostPlugin.readProcessTable()
  // Track only true long-lived personal Chrome root processes (`ppid === 1`, exact bare executable).
  const personalBefore: Array<{ pid: number; lstart: string; command: string }> = []
  for (const row of tableBefore.values()) {
    if (row.ppid === 1 && row.command === PERSONAL_CHROME_EXACT_COMMAND) {
      personalBefore.push({ pid: row.pid, lstart: row.lstart, command: row.command })
    }
  }

  const sentinelDir = await mkdtemp(join(tmpdir(), `dsh-bo-sentinel-${tag}-`))
  tempDirs.push(sentinelDir)
  const sentinelProc = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 60000)', '--', `--user-data-dir=${join(sentinelDir, 'profile')}`],
    { stdio: 'ignore' },
  )
  let sentinelIdentity: { pid: number; lstart: string; command: string } | undefined
  await expect.poll(async () => {
    if (sentinelProc.exitCode !== null) {
      throw new Error(`Sentinel process exited early with code ${sentinelProc.exitCode}`)
    }
    const t = await HostPlugin.readProcessTable()
    const row = sentinelProc.pid !== undefined ? t.get(sentinelProc.pid) : undefined
    if (row !== undefined && row.command.includes('--user-data-dir=')) {
      sentinelIdentity = { pid: row.pid, lstart: row.lstart, command: row.command }
      return true
    }
    return false
  }, { interval: 25, timeout: 3000 }).toBe(true)

  const verifyOnly = async (): Promise<void> => {
    const table = await HostPlugin.readProcessTable()
    const liveSentinel = table.get(sentinelIdentity!.pid)
    expect(liveSentinel, `Unrelated sentinel PID ${sentinelIdentity!.pid} disappeared`).toBeDefined()
    expect(liveSentinel?.lstart).toBe(sentinelIdentity!.lstart)
    expect(liveSentinel?.command).toBe(sentinelIdentity!.command)
    for (const item of personalBefore) {
      const live = table.get(item.pid)
      expect(live, `Personal Chrome root PID ${item.pid} disappeared`).toBeDefined()
      expect(live?.lstart).toBe(item.lstart)
      expect(live?.command).toBe(item.command)
    }
  }

  return {
    verifyOnly,
    verifyAndCleanup: async () => {
      try {
        await verifyOnly()
      } finally {
        if (sentinelProc.pid !== undefined) {
          try {
            process.kill(sentinelProc.pid, 'SIGKILL')
          } catch (err) {
            void err
          }
        }
      }
    },
  }
}

function createBarrier(): { promise: Promise<void>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  return { promise, resolve: () => { resolve(undefined) } }
}

async function startFixtureWebServer(): Promise<{
  baseUrl: string
  postCount: () => number
  waitForSlowHit: () => Promise<void>
  resetSlowBarrier: () => void
  close: () => Promise<void>
}> {
  let posts = 0
  let slowBarrier = createBarrier()
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      posts += 1
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('POSTED')
      return
    }
    if (req.url === '/slow') {
      slowBarrier.resolve()
      return
    }
    if (req.url === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><title>Article Page</title></head><body><main><h1>Article Heading</h1><p>Read-only fixture content.</p></main></body></html>',
      )
      return
    }
    if (req.url === '/two') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Session Two</title></head><body><p>Isolated session two</p></body></html>')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>Fixture Home</title></head><body>
      <h1>Fixture Home</h1>
      <a href="/article">Read Article</a>
      <form method="POST" action="/submit"><button type="submit">Submit</button></form>
    </body></html>`)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    postCount: () => posts,
    waitForSlowHit: () => slowBarrier.promise,
    resetSlowBarrier: () => {
      slowBarrier = createBarrier()
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolveClose => server.close(() => { resolveClose() }))
    },
  }
}

async function countProfileChromeSurvivors(profileDir: string): Promise<number> {
  const table = await HostPlugin.readProcessTable()
  const flag = `--user-data-dir=${profileDir}`
  let count = 0
  for (const row of table.values()) {
    if (HostPlugin.hasExactArgToken(row.command, flag)) count += 1
  }
  return count
}

describe('browser-operation real macOS arm64 qualification & Host lifecycle', () => {
  it('stages pinned 0.43.0 binary, enforces read-only navigation/snapshot/linkUrl/tabs/read/screenshot/close, and preserves personal Chrome', async () => {
    const sentinel = await startNonInterferenceSentinel('t1')
    const host = await createTestHost({ withAttachments: true })
    hosts.push(host)
    const web = await startFixtureWebServer()
    const sourceBin = resolveQualificationBinaryPath()

    try {
      const runtimeRoot = join(host.tempDir, 'runtime')
      const stagedSource = join(host.tempDir, 'stage-source')
      await mkdir(stagedSource, { recursive: true })
      const localStageFile = join(stagedSource, 'agent-browser-darwin-arm64')
      await copyFile(sourceBin, localStageFile)

      // Serve local verified binary over loopback HTTP so install() exercises real streaming + SHA-256 verification.
      const binBytes = await readFile(localStageFile)
      const binServer = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(binBytes)
      })
      await new Promise<void>(r => binServer.listen(0, '127.0.0.1', r))
      const binPort = (binServer.address() as { port: number }).port

      try {
        const resolved = HostPlugin.resolveConfig({
          runtimeRoot,
          downloadUrl: `http://127.0.0.1:${binPort}/agent-browser-darwin-arm64`,
          actionTimeoutMs: 30_000,
        })
        const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved)!

        const owner = await host.createAgent('real-flow')

        // Same-session NEED_SETUP -> atomic install() -> recovery on the same active Agent
        const beforeInstall = await runner.navigate(owner.agent, new AbortController().signal, {
          url: `${web.baseUrl}/`,
        })
        expect(beforeInstall.ok).toBe(false)
        expect(beforeInstall.code).toBe('NEED_SETUP')

        await runner.install()

        const nav1 = await runner.navigate(owner.agent, new AbortController().signal, { url: `${web.baseUrl}/` })
        expect(nav1, JSON.stringify(nav1)).toMatchObject({ ok: true, title: 'Fixture Home' })

        const snap = await runner.snapshot(owner.agent, new AbortController().signal, { interactiveOnly: true })
        expect(snap.ok).toBe(true)
        expect(snap.content).toContain('Read Article')
        const linkRefMatch = /\[ref=(e\d+)\]/u.exec(snap.content ?? '')
        expect(linkRefMatch?.[1]).toBeDefined()

        const link = await runner.linkUrl(owner.agent, new AbortController().signal, { ref: linkRefMatch![1]! })
        expect(link).toEqual({ ok: true, url: `${web.baseUrl}/article` })

        const nav2 = await runner.navigate(owner.agent, new AbortController().signal, {
          url: link.url!,
          newTab: true,
        })
        expect(nav2).toMatchObject({ ok: true, title: 'Article Page' })

        // Validate tab IDs and URLs from tab listing, then verify selected page title/content directly.
        const tabList = await runner.tabs(owner.agent, new AbortController().signal, { action: 'list' })
        expect(tabList.ok).toBe(true)
        expect(tabList.tabs).toContain('[t1]')
        expect(tabList.tabs).toContain(`${web.baseUrl}/`)
        expect(tabList.tabs).toContain('[t2]')
        expect(tabList.tabs).toContain(`${web.baseUrl}/article`)

        const selectedT1 = await runner.tabs(owner.agent, new AbortController().signal, {
          action: 'select',
          tabId: 't1',
        })
        expect(selectedT1).toMatchObject({ ok: true, url: `${web.baseUrl}/` })

        const textReadT1 = await runner.read(owner.agent, new AbortController().signal, {
          mode: 'text',
          selector: 'h1',
        })
        expect(textReadT1).toMatchObject({ ok: true, content: 'Fixture Home' })

        const selectedT2 = await runner.tabs(owner.agent, new AbortController().signal, {
          action: 'select',
          tabId: 't2',
        })
        expect(selectedT2).toMatchObject({ ok: true, url: `${web.baseUrl}/article` })

        const textReadT2 = await runner.read(owner.agent, new AbortController().signal, {
          mode: 'text',
          selector: 'h1',
        })
        expect(textReadT2).toMatchObject({ ok: true, content: 'Article Heading' })

        const shot = await runner.read(owner.agent, new AbortController().signal, {
          mode: 'screenshot',
        })
        expect(shot.ok).toBe(true)
        expect(shot.image?.mediaType).toBe('image/png')
        expect(shot.image?.bytes).toBeGreaterThan(100)

        const inspection = runner.inspectOwnedProcesses(owner.agent)
        expect(inspection?.daemonIdentity?.pid).toBeGreaterThan(1)
        expect(inspection?.ownedIdentities.length).toBeGreaterThan(1)

        const closed = await runner.close(owner.agent, new AbortController().signal)
        expect(closed.ok).toBe(true)
        expect(await countProfileChromeSurvivors(inspection!.profileDir)).toBe(0)
        expect(web.postCount()).toBe(0)
      } finally {
        await new Promise<void>(r => binServer.close(() => { r() }))
      }
    } finally {
      await web.close()
      await sentinel.verifyAndCleanup()
    }
  }, 60_000)

  it('verifies real process disappearance on startup cancel, mid-action cancel with queued B, and timeout', async () => {
    const sentinel = await startNonInterferenceSentinel('t2a')
    const host = await createTestHost()
    hosts.push(host)
    const web = await startFixtureWebServer()
    const binaryPath = resolveQualificationBinaryPath()

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot: join(host.tempDir, 'runtime'),
        binaryPath,
        actionTimeoutMs: 15_000,
        shutdownGraceMs: 2500,
      })
      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved)!

      // 1) Cold startup cancel: 0 survivors BEFORE dispose()
      const coldOwner = await host.createAgent('cold-cancel')
      const coldAbort = new AbortController()
      const coldNav = runner.navigate(coldOwner.agent, coldAbort.signal, { url: `${web.baseUrl}/slow` })
      await web.waitForSlowHit()
      const coldInfo = runner.inspectOwnedProcesses(coldOwner.agent)!
      coldAbort.abort(new Error('cold cancel'))
      const coldRes = await coldNav
      expect(coldRes).toMatchObject({ ok: false, code: 'CANCELED' })
      expect(await countProfileChromeSurvivors(coldInfo.profileDir)).toBe(0)

      // 2) Mid-action cancel with queued operation B + same-session recovery
      web.resetSlowBarrier()
      const midOwner = await host.createAgent('mid-cancel')
      expect((await runner.navigate(midOwner.agent, new AbortController().signal, { url: `${web.baseUrl}/` })).ok).toBe(true)
      const midInfoBefore = runner.inspectOwnedProcesses(midOwner.agent)!
      expect(midInfoBefore.daemonIdentity?.pid).toBeGreaterThan(1)

      const midAbort = new AbortController()
      const opA = runner.navigate(midOwner.agent, midAbort.signal, { url: `${web.baseUrl}/slow` })
      await web.waitForSlowHit()
      // Queue B BEFORE A aborts
      const opB = runner.navigate(midOwner.agent, new AbortController().signal, { url: `${web.baseUrl}/article` })
      midAbort.abort(new Error('mid-action cancel'))

      const [resA, resB] = await Promise.all([opA, opB])
      expect(resA).toMatchObject({ ok: false, code: 'CANCELED' })
      expect(resB).toMatchObject({ ok: true, title: 'Article Page' })

      // Confirm previous daemon died and session recovered cleanly on the same Agent
      const midTable = await HostPlugin.readProcessTable()
      expect(HostPlugin.confirmLiveIdentityBeforeSignal(midInfoBefore.daemonIdentity!, midTable)).toBe(false)
      expect((await runner.close(midOwner.agent, new AbortController().signal)).ok).toBe(true)
      expect(await countProfileChromeSurvivors(midInfoBefore.profileDir)).toBe(0)

      // 3) Timeout cleanup (short timeout runner)
      web.resetSlowBarrier()
      const timeoutHost = await createTestHost()
      hosts.push(timeoutHost)
      const timeoutRunner = HostPlugin.mountBrowserOperationHost(
        timeoutHost.ctx,
        HostPlugin.resolveConfig({
          runtimeRoot: join(timeoutHost.tempDir, 'runtime'),
          binaryPath,
          actionTimeoutMs: 2500,
          shutdownGraceMs: 2500,
        }),
      )!
      const tOwner = await timeoutHost.createAgent('timeout-session')
      const tSlow = timeoutRunner.navigate(tOwner.agent, new AbortController().signal, { url: `${web.baseUrl}/slow` })
      const tQueued = timeoutRunner.navigate(tOwner.agent, new AbortController().signal, { url: `${web.baseUrl}/article` })
      const [tResA, tResB] = await Promise.all([tSlow, tQueued])
      expect(tResA).toMatchObject({ ok: false, code: 'TIMEOUT' })
      expect(tResB).toMatchObject({ ok: true, title: 'Article Page' })
      const tInfo = timeoutRunner.inspectOwnedProcesses(tOwner.agent)!
      expect((await timeoutRunner.close(tOwner.agent, new AbortController().signal)).ok).toBe(true)
      expect(await countProfileChromeSurvivors(tInfo.profileDir)).toBe(0)
    } finally {
      await web.close()
      await sentinel.verifyAndCleanup()
    }
  }, 60_000)

  it('verifies daemon SIGKILL crash reaper and parallel session isolation with zero personal interference', async () => {
    const sentinel = await startNonInterferenceSentinel('t2b')
    const host = await createTestHost()
    hosts.push(host)
    const web = await startFixtureWebServer()
    const binaryPath = resolveQualificationBinaryPath()

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot: join(host.tempDir, 'runtime'),
        binaryPath,
        actionTimeoutMs: 15_000,
        shutdownGraceMs: 2500,
      })
      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved)!

      // 4) Daemon SIGKILL crash recovery + Chrome reaper
      const crashOwner = await host.createAgent('crash-reap')
      expect((await runner.navigate(crashOwner.agent, new AbortController().signal, { url: `${web.baseUrl}/` })).ok).toBe(true)
      const crashInfo = runner.inspectOwnedProcesses(crashOwner.agent)!
      const daemonPid = crashInfo.daemonIdentity!.pid
      expect(await countProfileChromeSurvivors(crashInfo.profileDir)).toBeGreaterThan(0)
      process.kill(daemonPid, 'SIGKILL')
      await expect.poll(async () => {
        const t = await HostPlugin.readProcessTable()
        return t.has(daemonPid)
      }, { interval: 50, timeout: 3000 }).toBe(false)
      // Chrome children still hold profileDir until reaper closes them
      expect(await countProfileChromeSurvivors(crashInfo.profileDir)).toBeGreaterThan(0)
      const crashClose = await runner.close(crashOwner.agent, new AbortController().signal)
      expect(crashClose.ok, JSON.stringify(crashClose)).toBe(true)
      expect(await countProfileChromeSurvivors(crashInfo.profileDir)).toBe(0)

      // 5) Parallel session isolation
      const s1 = await host.createAgent('iso-1')
      const s2 = await host.createAgent('iso-2')
      await Promise.all([
        runner.navigate(s1.agent, new AbortController().signal, { url: `${web.baseUrl}/` }),
        runner.navigate(s2.agent, new AbortController().signal, { url: `${web.baseUrl}/two` }),
      ])
      const info1 = runner.inspectOwnedProcesses(s1.agent)!
      const info2 = runner.inspectOwnedProcesses(s2.agent)!
      expect(info1.sessionKey).not.toBe(info2.sessionKey)
      expect(info1.profileDir).not.toBe(info2.profileDir)
      expect(info1.socketDir).not.toBe(info2.socketDir)
      expect((await runner.close(s1.agent, new AbortController().signal)).ok).toBe(true)
      expect(await countProfileChromeSurvivors(info1.profileDir)).toBe(0)
      expect(await countProfileChromeSurvivors(info2.profileDir)).toBeGreaterThan(0)
      expect((await runner.read(s2.agent, new AbortController().signal, { mode: 'text' })).content).toContain('Isolated session two')
      expect((await runner.close(s2.agent, new AbortController().signal)).ok).toBe(true)
      expect(await countProfileChromeSurvivors(info2.profileDir)).toBe(0)
    } finally {
      await web.close()
      await sentinel.verifyAndCleanup()
    }
  }, 90_000)

  it('boots real built dsh --profile web Host with shipped web-app browserUse closure, verifies preset isolation, and reaps browser on SIGTERM', async () => {
    const sentinel = await startNonInterferenceSentinel('t3')
    const web = await startFixtureWebServer()
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-bo-real-host-'))
    tempDirs.push(tempDir)
    const binaryPath = resolveQualificationBinaryPath()
    const builtCli = assertBuiltCliAvailable()

    try {
      const dshHome = join(tempDir, 'dsh-home')
      const profileScopeDir = join(dshHome, 'profiles/web/node_modules/@deepseek-ai')
      await mkdir(profileScopeDir, { recursive: true })
      await symlink(
        resolve(REPO_ROOT, 'packages/experimental/browser-operation'),
        join(profileScopeDir, 'dsh-experimental-browser-operation'),
      )
      const workspace = join(tempDir, 'workspace')
      await mkdir(workspace, { recursive: true })
      const outPath = join(tempDir, 'driver-out.json')
      const ngoJsonPath = join(tempDir, 'ngo-preset.json')
      const driverPath = join(tempDir, 'driver.mjs')
      const overlayPath = join(tempDir, 'overlay.patch.yml')
      const presetPatchPath = resolve(REPO_ROOT, 'packages/experimental/browser-operation/preset.cordis.yml')
      const builtHostEntryUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/experimental/browser-operation/lib/index.js')).href
      const ngoPresetRaw = yaml.load(
        await readFile(resolve(REPO_ROOT, 'packages/experimental/desktop-ngo/preset/env-ngo-project-assistant/agent.cordis.yml'), 'utf8'),
        { schema: Include.entryListSchema },
      )
      await writeFile(ngoJsonPath, JSON.stringify(ngoPresetRaw), 'utf8')

      await writeFile(
        driverPath,
        `
import { readFile, writeFile } from 'node:fs/promises'

export const name = 'b1-real-host-driver'
export const inject = ['agentPresets', 'agents', 'tools', 'browserOperation']

export function apply(ctx) {
  const outPath = process.env.B1_DRIVER_OUT
  const targetUrl = process.env.B1_TARGET_URL
  const ngoPresetJsonPath = process.env.B1_NGO_PRESET_JSON
  void (async () => {
    try {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const ids = ctx.agentPresets.inspectCompositions().map(c => c.id)
        if (ids.includes('standard') && ids.includes('minimal') && ids.includes('ptc') && ids.includes('browser-operation')) break
        await new Promise(r => setTimeout(r, 50))
      }
      if (ngoPresetJsonPath) {
        const rawNgo = JSON.parse(await readFile(ngoPresetJsonPath, 'utf8'))
        await ctx.agentPresets.register({ id: 'env-ngo-project-assistant', name: '公益项目助手', order: 10, plugins: rawNgo })
      }
      const std = await ctx.agents.create({ sessionId: 'b1-std', setup: async (c) => { await ctx.agentPresets.mount(c, 'standard') } })
      const min = await ctx.agents.create({ sessionId: 'b1-min', setup: async (c) => { await ctx.agentPresets.mount(c, 'minimal') } })
      const ptc = await ctx.agents.create({ sessionId: 'b1-ptc', setup: async (c) => { await ctx.agentPresets.mount(c, 'ptc') } })
      const bo = await ctx.agents.create({ sessionId: 'b1-bo', setup: async (c) => { await ctx.agentPresets.mount(c, 'browser-operation') } })
      const ngo = ngoPresetJsonPath
        ? await ctx.agents.create({ sessionId: 'b1-ngo', setup: async (c) => { await ctx.agentPresets.mount(c, 'env-ngo-project-assistant') } })
        : undefined

      const stdTools = ctx.tools.schemas(std.agent).map(t => t.name)
      const minTools = ctx.tools.schemas(min.agent).map(t => t.name)
      const ptcTools = ctx.tools.schemas(ptc.agent).map(t => t.name)
      const ngoTools = ngo ? ctx.tools.schemas(ngo.agent).map(t => t.name) : []
      const boTools = ctx.tools.schemas(bo.agent).map(t => t.name)

      const navRes = await ctx.tools.execute({
        agent: bo.agent,
        name: 'browser_navigate',
        arguments: { url: targetUrl },
        callId: 'b1_nav',
        signal: new AbortController().signal,
      })

      await writeFile(outPath, JSON.stringify({
        ok: true,
        presets: ctx.agentPresets.inspectCompositions().map(c => c.id),
        stdHasWebFetch: stdTools.includes('web_fetch'),
        stdBrowserTools: stdTools.filter(n => n.startsWith('browser_')),
        minBrowserTools: minTools.filter(n => n.startsWith('browser_')),
        ptcBrowserTools: ptcTools.filter(n => n.startsWith('browser_')),
        ngoBrowserTools: ngoTools.filter(n => n.startsWith('browser_')),
        boHasWebFetch: boTools.includes('web_fetch'),
        boBrowserTools: boTools.filter(n => n.startsWith('browser_')).sort(),
        navIsError: navRes.isError,
        owned: ctx.browserOperation.inspectOwnedProcesses(bo.agent),
      }, null, 2))
      process.stdout.write('B1_HOST_READY\\n')
    } catch (error) {
      await writeFile(outPath, JSON.stringify({ ok: false, error: String(error) }))
      process.stdout.write('B1_HOST_FAILED\\n')
    }
  })()
}
`,
        'utf8',
      )

      const runtimeRoot = join(tempDir, 'bo-runtime')
      await writeFile(
        overlayPath,
        yaml.dump(
          [
            {
              insert: [
                {
                  id: 'browser-operation',
                  name: builtHostEntryUrl,
                  config: { runtimeRoot, binaryPath },
                },
              ],
            },
            {
              insert: [{ id: 'b1-real-host-driver', name: pathToFileURL(driverPath).href }],
            },
          ],
          { schema: Include.entryListSchema },
        ),
        'utf8',
      )

      // Exercise real built --dump-config first to verify shipped web-app browser-use + browser-operation composition.
      const { stdout: dumpedConfig } = await execFileAsync(
        process.execPath,
        [builtCli, '--profile', 'web', '--patch', presetPatchPath, '--patch', overlayPath, '--dump-config'],
        {
          cwd: workspace,
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_TELEMETRY_DISABLED: '1',
          },
          timeout: 15_000,
        },
      )
      expect(dumpedConfig).toContain('browser-use')
      expect(dumpedConfig).toContain('browser-operation')

      const child = spawn(
        process.execPath,
        [
          builtCli,
          '--profile',
          'web',
          '--patch',
          presetPatchPath,
          '--patch',
          overlayPath,
          '--port',
          '0',
          '--no-open',
        ],
        {
          cwd: workspace,
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_TELEMETRY_DISABLED: '1',
            DEEPSEEK_API_KEY: 'keyless-host-test',
            B1_DRIVER_OUT: outPath,
            B1_TARGET_URL: `${web.baseUrl}/`,
            B1_NGO_PRESET_JSON: ngoJsonPath,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )

      let logs = ''
      child.stdout.on('data', (c: Buffer) => { logs += c.toString('utf8') })
      child.stderr.on('data', (c: Buffer) => { logs += c.toString('utf8') })

      try {
        await expect.poll(() => logs.includes('B1_HOST_READY') || logs.includes('B1_HOST_FAILED') || child.exitCode !== null, {
          interval: 100,
          timeout: 45_000,
        }).toBe(true)

        const driverRaw = existsSync(outPath) ? await readFile(outPath, 'utf8') : '(no driver output)'
        expect(logs, `${logs}\n${driverRaw}`).toContain('B1_HOST_READY')
        const observed = JSON.parse(await readFile(outPath, 'utf8')) as {
          ok: boolean
          presets: string[]
          stdHasWebFetch: boolean
          stdBrowserTools: string[]
          minBrowserTools: string[]
          ptcBrowserTools: string[]
          ngoBrowserTools: string[]
          boHasWebFetch: boolean
          boBrowserTools: string[]
          navIsError: boolean
          owned: HostPlugin.OwnedProcessInspection
        }

        expect(observed.ok).toBe(true)
        expect(observed.stdHasWebFetch).toBe(true)
        expect(observed.stdBrowserTools).toEqual([])
        expect(observed.minBrowserTools).toEqual([])
        expect(observed.ptcBrowserTools).toEqual([])
        expect(observed.ngoBrowserTools).toEqual([])
        expect(observed.boHasWebFetch).toBe(true)
        expect(observed.boBrowserTools).toEqual([
          'browser_close',
          'browser_link_url',
          'browser_navigate',
          'browser_read',
          'browser_snapshot',
          'browser_tabs',
        ])
        expect(observed.navIsError).toBe(false)
        expect(observed.owned.daemonIdentity?.pid).toBeGreaterThan(1)
        expect(await countProfileChromeSurvivors(observed.owned.profileDir)).toBeGreaterThan(0)

        // Send SIGTERM to the real child dsh Host and verify clean exit and 0 survivors
        const exited = new Promise<number | null>(r => child.once('close', r))
        child.kill('SIGTERM')
        const code = await exited
        expect(code).toBe(0)
        const tableAfter = await HostPlugin.readProcessTable()
        expect(HostPlugin.confirmLiveIdentityBeforeSignal(observed.owned.daemonIdentity!, tableAfter)).toBe(false)
        expect(await countProfileChromeSurvivors(observed.owned.profileDir)).toBe(0)
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
      }
    } finally {
      await web.close()
      await sentinel.verifyAndCleanup()
    }
  }, 60_000)

  it('performs narrowly scoped read-only acceptance on https://www.lwpa.org.cn/', async () => {
    const sentinel = await startNonInterferenceSentinel('t4')
    const host = await createTestHost()
    hosts.push(host)
    const binaryPath = resolveQualificationBinaryPath()

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot: join(host.tempDir, 'runtime'),
        binaryPath,
        actionTimeoutMs: 30_000,
      })
      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved)!
      const owner = await host.createAgent('lwpa-read')

      const home = await runner.navigate(owner.agent, new AbortController().signal, {
        url: 'https://www.lwpa.org.cn/',
      })
      expect(home.ok).toBe(true)

      const snap = await runner.snapshot(owner.agent, new AbortController().signal, { interactiveOnly: true })
      expect(snap.ok).toBe(true)
      expect((snap.content ?? '').length).toBeGreaterThan(100)

      const refMatch = /- link [^\n]*\[ref=(e\d+)\]/u.exec(snap.content ?? '')
      expect(refMatch?.[1], snap.content ?? '').toBeDefined()
      const link = await runner.linkUrl(owner.agent, new AbortController().signal, { ref: refMatch![1]! })
      expect(link.ok, JSON.stringify(link)).toBe(true)
      expect(link.url).toMatch(/^https?:\/\//u)

      const articleTab = await runner.navigate(owner.agent, new AbortController().signal, {
        url: link.url!,
        newTab: true,
      })
      expect(articleTab.ok).toBe(true)

      const readRes = await runner.read(owner.agent, new AbortController().signal, { mode: 'text' })
      expect(readRes.ok).toBe(true)
      expect((readRes.content ?? '').length).toBeGreaterThan(20)

      const owned = runner.inspectOwnedProcesses(owner.agent)!
      const closed = await runner.close(owner.agent, new AbortController().signal)
      expect(closed.ok).toBe(true)
      expect(await countProfileChromeSurvivors(owned.profileDir)).toBe(0)
    } finally {
      await sentinel.verifyAndCleanup()
    }
  }, 60_000)
})

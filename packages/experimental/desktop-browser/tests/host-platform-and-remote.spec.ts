import { createHash } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/brand'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopBrowserService from '../src/index.ts'
import { BROWSER_OPERATION_PRESET_ID } from '../src/types.ts'

interface HostHarness {
  readonly ctx: Context
  readonly tempDir: string
  readonly fakeBrowser: string
  dispose(): Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()))
})

async function createHost(platformOverride: string, extra?: {
  downloadUrl?: string
  expectedBinarySha256?: string
  beforePlugin?: (ctx: Context) => void
}): Promise<HostHarness> {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-db-host-'))
  const fakeBrowser = join(tempDir, 'Google Chrome')
  await writeFile(fakeBrowser, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(fakeBrowser, 0o755)

  const ctx = new Context()
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(BrowserUseRegistry)
  await ctx.plugin(AgentPresets, { default: 'standard' })

  await ctx.agentPresets.register({
    id: 'standard',
    name: '标准助手',
    listed: true,
    plugins: [{ id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' }],
  })
  await ctx.agentPresets.register({
    id: 'minimal',
    name: '极简',
    listed: true,
    plugins: [{ id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' }],
  })

  extra?.beforePlugin?.(ctx)

  await ctx.plugin(DesktopBrowserService, {
    enabled: true,
    platformOverride,
    browserOperation: {
      runtimeRoot: join(tempDir, 'runtime'),
      executablePath: fakeBrowser,
      ...(extra?.downloadUrl === undefined ? {} : { downloadUrl: extra.downloadUrl }),
      ...(extra?.expectedBinarySha256 === undefined ? {} : { expectedBinarySha256: extra.expectedBinarySha256 }),
    },
  })

  const harness: HostHarness = {
    ctx,
    tempDir,
    fakeBrowser,
    async dispose() {
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    },
  }
  cleanups.push(() => harness.dispose())
  return harness
}

describe('desktop-browser host platform gating, remote lifecycle, and preset isolation', () => {
  it('activates only on darwin-arm64 without eager download, exposing browser-operation without modifying standard or minimal', async () => {
    const { ctx } = await createHost('darwin-arm64')

    const status = await ctx.desktopBrowser.getStatus()
    expect(status.supportedPlatform).toBe(true)
    expect(status.platform).toBe('darwin')
    expect(status.arch).toBe('arm64')
    expect(status.presetAvailable).toBe(true)
    expect(status.presetId).toBe(BROWSER_OPERATION_PRESET_ID)
    expect(status.stage).toBe('not_ready')
    expect(status.dependencyReady).toBe(false)
    expect(status.browserReady).toBe(true)
    expect(status.downloadedBytes).toBe(0)

    const compositions = await ctx.agentPresets.compositionInventory()
    expect(compositions.map(c => c.id)).toContain(BROWSER_OPERATION_PRESET_ID)
    const browserComp = compositions.find(c => c.id === BROWSER_OPERATION_PRESET_ID)!
    expect(browserComp.rows.some(r => r.moduleName.includes('browser-operation/tools'))).toBe(true)

    const standardComp = compositions.find(c => c.id === 'standard')!
    const minimalComp = compositions.find(c => c.id === 'minimal')!
    expect(standardComp.rows.some(r => r.moduleName.includes('browser-operation'))).toBe(false)
    expect(minimalComp.rows.some(r => r.moduleName.includes('browser-operation'))).toBe(false)
  })

  it.each(['linux-x64', 'win32-x64', 'darwin-x64'])(
    'gates unsupported platform %s cleanly without registering preset or attempting setup downloads',
    async (platformOverride) => {
      const { ctx } = await createHost(platformOverride)

      const status = await ctx.desktopBrowser.getStatus()
      expect(status.supportedPlatform).toBe(false)
      expect(status.presetAvailable).toBe(false)
      expect(status.stage).toBe('unsupported')
      expect(status.code).toBe('UNSUPPORTED_PLATFORM')
      expect(status.dependencyReady).toBe(false)

      const compositions = await ctx.agentPresets.compositionInventory()
      expect(compositions.some(c => c.id === BROWSER_OPERATION_PRESET_ID)).toBe(false)
      expect(ctx.get('browserOperation')).toBeUndefined()

      const prep = await ctx.desktopBrowser.prepare()
      expect(prep.ok).toBe(false)
      expect(prep.status.stage).toBe('unsupported')
    },
  )

  it('supports lazy first-use download with progress, cancellation, and retry via pinned agent-browser CLI', async () => {
    const cliBody = '#!/bin/sh\necho "0.43.0"\n'
    const sha = createHash('sha256').update(cliBody).digest('hex')

    let holdFirstChunk = true
    let releaseSecondChunk: (() => void) | undefined
    const firstChunkSent = Promise.withResolvers<undefined>()

    const server = createServer((_req, res) => {
      const buf = Buffer.from(cliBody, 'utf8')
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(buf.byteLength),
      })
      if (holdFirstChunk) {
        res.write(buf.subarray(0, 8), () => {
          firstChunkSent.resolve(undefined)
        })
        releaseSecondChunk = () => {
          if (!res.destroyed) {
            res.end(buf.subarray(8))
          }
        }
      } else {
        res.end(buf)
      }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('expected TCP port')
    const url = `http://127.0.0.1:${addr.port}/agent-browser-darwin-arm64`

    const { ctx } = await createHost('darwin-arm64', {
      downloadUrl: url,
      expectedBinarySha256: sha,
    })

    const initial = await ctx.desktopBrowser.getStatus()
    expect(initial.stage).toBe('not_ready')

    // Trigger prepare and cancel mid-stream.
    const preparePromise = ctx.desktopBrowser.prepare()
    await firstChunkSent.promise
    await expect.poll(async () => (await ctx.desktopBrowser.getStatus()).downloadedBytes, { timeout: 5000 }).toBeGreaterThan(0)
    const midStatus = await ctx.desktopBrowser.getStatus()
    expect(midStatus.stage).toBe('preparing')
    expect(midStatus.downloadedBytes).toBeGreaterThan(0)
    expect(midStatus.totalBytes).toBe(Buffer.byteLength(cliBody))

    const canceled = await ctx.desktopBrowser.cancelPrepare()
    releaseSecondChunk?.()
    const firstOutcome = await preparePromise
    expect(canceled.status.stage).toBe('canceled')
    expect(firstOutcome.ok).toBe(false)
    expect(firstOutcome.status.stage).toBe('canceled')
    expect(firstOutcome.status.dependencyReady).toBe(false)

    // Retry cleanly and verify full readiness.
    holdFirstChunk = false
    const retried = await ctx.desktopBrowser.prepare()
    expect(retried.ok).toBe(true)
    expect(retried.status.stage).toBe('ready')
    expect(retried.status.dependencyReady).toBe(true)
    expect(retried.status.browserReady).toBe(true)

    const steady = await ctx.desktopBrowser.getStatus()
    expect(steady.stage).toBe('ready')
  })

  it('propagates browserUse provider conflict honestly and blocks preparation without crashing Host', async () => {
    const { ctx } = await createHost('darwin-arm64', {
      beforePlugin: (c) => {
        c.effect(() => c.browserUse.register(BrowserUseProviderName('playwright-mcp')))
      },
    })

    const status = await ctx.desktopBrowser.getStatus()
    expect(status.stage).toBe('conflict')
    expect(status.providerConflict).toBe(true)
    expect(status.conflictReason).toContain('playwright-mcp')

    const prep = await ctx.desktopBrowser.prepare()
    expect(prep.ok).toBe(false)
    expect(prep.status.stage).toBe('conflict')
  })
})

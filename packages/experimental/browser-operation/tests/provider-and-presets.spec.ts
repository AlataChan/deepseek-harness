import { createHash } from 'node:crypto'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/brand'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import * as HostPlugin from '../src/index.ts'
import * as ServerPlugin from '../src/server.ts'
import * as ToolsPlugin from '../src/tools.ts'
import { createTestHost, type TestHostFixture } from './harness.ts'

const hosts: TestHostFixture[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(h => h.dispose()))
})

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
)

describe('browser-operation provider conflicts, Loader composition, presets, and screenshots', () => {
  it('handles browserUse provider conflict non-fatally while keeping existing provider and chat intact', async () => {
    const host = await createTestHost()
    hosts.push(host)

    // Pre-existing provider claims the exclusive browserUse slot.
    host.ctx.effect(() => host.ctx.browserUse.register(BrowserUseProviderName('playwright-mcp')))
    expect(() => host.ctx.browserUse.register(BrowserUseProviderName('other'))).toThrow('already registered')

    await host.ctx.plugin(HostPlugin, { runtimeRoot: join(host.tempDir, 'runtime') })
    await host.ctx.plugin(ToolsPlugin)

    const svc = host.ctx.browserOperation
    expect(svc.available).toBe(false)
    expect(svc.providerRegistered).toBe(false)
    expect(svc.conflictReason).toContain('playwright-mcp')
    expect(host.ctx.browserUse.providerName).toBe('playwright-mcp')

    const status = await svc.status()
    expect(status.available).toBe(false)
    expect(status.code).toBe('PROVIDER_CONFLICT')

    const owner = await host.createAgent('conflict-session')
    const res = await svc.navigate(owner.agent, new AbortController().signal, { url: 'https://example.com' })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('PROVIDER_CONFLICT')
    expect(res.message).toContain('playwright-mcp')
  })

  it('boots through Cordis Loader with six tools and enforces screenshot modality + attachment safety', async () => {
    const host = await createTestHost({ withAttachments: true })
    hosts.push(host)

    const cliPath = join(host.tempDir, 'shot-cli.mjs')
    const cliSource = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('screenshot')) {
  const outPath = args[args.length - 2]
  writeFileSync(outPath, Buffer.from('${TINY_PNG.toString('hex')}', 'hex'))
  process.stdout.write(JSON.stringify({ success: true, data: { path: outPath } }) + '\\n')
} else if (args.includes('get') && args.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://example.com/page' } }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://example.com/page', title: 'Page' } }) + '\\n')
}
`
    await writeFile(cliPath, cliSource, 'utf8')
    await chmod(cliPath, 0o755)
    const sha = createHash('sha256').update(cliSource).digest('hex')

    // Provide llm service with one text-only model and one vision model.
    host.ctx.provide('llm', {
      async resolveModelInfo(_provider: string, model: string) {
        return {
          provider: 'deepseek-official',
          id: model,
          name: model,
          inputModalities: model.includes('vision') ? ['text', 'image'] : ['text'],
        }
      },
    } as never)

    await host.ctx.plugin(Loader)
    host.ctx.loader.builtins.include = Include
    host.ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (specifier === '@deepseek-ai/dsh-experimental-browser-operation') return HostPlugin
        if (specifier === '@deepseek-ai/dsh-experimental-browser-operation/tools') return ToolsPlugin
        if (specifier === '@deepseek-ai/dsh-experimental-browser-operation/server') return ServerPlugin
        throw new Error(`Unexpected specifier: ${specifier}`)
      },
    } as never

    const configFile = join(host.tempDir, 'cordis.yml')
    await writeFile(
      configFile,
      JSON.stringify([
        {
          id: 'browser-operation',
          name: '@deepseek-ai/dsh-experimental-browser-operation',
          config: {
            runtimeRoot: join(host.tempDir, 'runtime'),
            binaryPath: cliPath,
            expectedBinarySha256: sha,
            executablePath: process.execPath,
          },
        },
        {
          id: 'browser-operation-tools',
          name: '@deepseek-ai/dsh-experimental-browser-operation/tools',
        },
      ]),
    )
    await host.ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configFile).href } })
    await host.ctx.loader.await()

    const schemas = host.ctx.tools.schemas().map(s => s.name).sort()
    expect(schemas).toEqual([
      'browser_close',
      'browser_link_url',
      'browser_navigate',
      'browser_read',
      'browser_snapshot',
      'browser_tabs',
    ])
    expect(schemas).not.toContain('browser_click')

    // Text-only model route refuses screenshot before spawning CLI.
    const textAgent = await host.createAgent('text-route', { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    const denied = await host.ctx.browserOperation.read(textAgent.agent, new AbortController().signal, {
      mode: 'screenshot',
    })
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe('UNSUPPORTED')

    // Vision model route captures PNG, stores attachment, and renders image block.
    const visionAgent = await host.createAgent('vision-route', {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash-vision-exp',
    })
    const shot = await host.ctx.browserOperation.read(visionAgent.agent, new AbortController().signal, {
      mode: 'screenshot',
      fullPage: true,
    })
    expect(shot.ok).toBe(true)
    expect(shot.image).toMatchObject({
      mediaType: 'image/png',
      width: 1,
      height: 1,
    })
    expect(shot.image?.attachmentId).toMatch(/^sha256:[a-f0-9]{64}$/u)
    const rendered = ToolsPlugin.registerBrowserOperationTools
    expect(typeof rendered).toBe('function')
    const blocks = HostPlugin.renderReadResult(shot)
    expect(blocks[0]?.type).toBe('text')
    expect(blocks[1]).toMatchObject({
      type: 'image',
      attachment: { attachmentId: shot.image?.attachmentId, mediaType: 'image/png' },
    })

    // Also verify server subpath mounts cleanly on a standalone context.
    const serverCtx = new Context()
    await serverCtx.plugin(SessionProjectionRegistry)
    await serverCtx.plugin(AgentRegistry)
    await serverCtx.plugin(BrowserUseRegistry)
    await serverCtx.plugin(SystemPrompt, { personaPrefix: '' })
    await serverCtx.plugin(Tools, { mode: 'native' })
    await serverCtx.plugin(ServerPlugin, {
      runtimeRoot: join(host.tempDir, 'server-runtime'),
      mountTools: true,
    })
    expect(serverCtx.browserUse.providerName).toBe('browser-operation')
    expect(serverCtx.tools.schemas().map(t => t.name)).toContain('browser_navigate')
    await serverCtx.fiber.dispose()
  })

  it('keeps preset.cordis.yml synchronized with standard.patch.yml (preserving tool-web) and excludes browser tools from restricted presets', async () => {
    const readRows = async (rel: string) => {
      const abs = new URL(rel, import.meta.url)
      const parsed = yaml.load(await readFile(abs, 'utf8'), { schema: Include.entryListSchema }) as Array<{
        insert?: Array<{
          id: string
          name: string
          config: { id: string; order: number; plugins: Array<{ id: string; name: string; config?: unknown }> }
        }>
      }>
      return parsed.flatMap(entry => entry.insert ?? [])
    }

    const standardRow = (await readRows('../../../bundle/web-app/presets/standard.patch.yml')).find(r => r.id === 'preset-standard')!
    const featureRow = (await readRows('../preset.cordis.yml')).find(r => r.id === 'preset-browser-operation')!
    const minimalRow = (await readRows('../../../bundle/web-app/presets/minimal.patch.yml')).find(r => r.id === 'preset-minimal')!
    const ptcRow = (await readRows('../../../bundle/web-app/presets/ptc.patch.yml')).find(r => r.id === 'preset-ptc')!
    const ngoPlugins = yaml.load(
      await readFile(new URL('../../desktop-ngo/preset/env-ngo-project-assistant/agent.cordis.yml', import.meta.url), 'utf8'),
      { schema: Include.entryListSchema },
    ) as Array<{ id: string; name: string }>

    expect(featureRow.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(featureRow.config.id).toBe('browser-operation')
    expect(standardRow.config.plugins.filter(p => p.id === 'browser-operation-tools')).toEqual([])
    expect(featureRow.config.plugins.filter(p => p.id !== 'browser-operation-tools')).toEqual(standardRow.config.plugins)
    expect(featureRow.config.plugins.find(p => p.id === 'tool-web')?.config).toEqual({ fetch: true, searchTimeoutMs: 60000 })
    expect(featureRow.config.plugins.find(p => p.id === 'browser-operation-tools')?.name).toBe(
      '@deepseek-ai/dsh-experimental-browser-operation/tools',
    )

    // Restricted presets must contain neither browser-operation nor browser-operation-tools.
    for (const plugins of [minimalRow.config.plugins, ptcRow.config.plugins, ngoPlugins]) {
      expect(plugins.some(p => p.name.includes('browser-operation'))).toBe(false)
    }

    // Verify web-app bundle wires browser-use without enabling browser-operation by default.
    const webAppPatch = yaml.load(
      await readFile(new URL('../../../bundle/web-app/cordis.patch.yml', import.meta.url), 'utf8'),
      { schema: Include.entryListSchema },
    ) as Array<{ insert?: Array<{ id?: string; name?: string }> }>
    const webAppRows = webAppPatch.flatMap(p => p.insert ?? [])
    expect(webAppRows.find(r => r.id === 'browser-use')?.name).toBe('@deepseek-ai/dsh-browser-use')
    expect(webAppRows.some(r => r.name?.includes('browser-operation'))).toBe(false)
  })
})

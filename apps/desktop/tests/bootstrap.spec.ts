/** @vitest-environment jsdom */

import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { apply as provideModules, createClientModuleSystem } from '@deepseek-ai/dsh-client-modules/client'
import type { ClientModuleLoaderTarget, ClientBundleRegistration, WebBootGraph } from '@deepseek-ai/dsh-client-modules/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VSCODE_CARRIER_PROTOCOL_VERSION } from '@deepseek-ai/dsh-client-connection-process/protocol'
import type { ClientTransportHooks } from '@deepseek-ai/dsh-client-connection/client'
import {
  bootDesktopClient,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  type DesktopAdminBrokerBridge,
  resetDesktopBootstrapForTests,
} from '../src/bootstrap.ts'
import type { DesktopDownlinkEvent, DesktopShellPort } from '../src/harness-port.ts'

const MODULES = '@deepseek-ai/dsh-client-modules'
const SIDEBAR = '@deepseek-ai/dsh-client-ui-sidebar'

afterEach(() => {
  resetDesktopBootstrapForTests()
  document.body.replaceChildren()
  document.head.replaceChildren()
})

function sha256(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function readyFrame(overrides: {
  protocolVersion?: number
  runtimeVersion?: string
  sha256?: string
  release?: { version: string; commit?: string }
} = {}) {
  const source = 'export {}\n'
  return {
    type: 'control/ready' as const,
    protocolVersion: overrides.protocolVersion ?? VSCODE_CARRIER_PROTOCOL_VERSION,
    runtimeVersion: overrides.runtimeVersion ?? '0.0.1-test',
    maxLogicalRpcBytes: 4096,
    graph: {
      ...overrides.release === undefined ? {} : { release: overrides.release },
      rev: 'graph-1',
      entries: [
        { id: MODULES, url: 'pending', rev: '1' },
        { id: SIDEBAR, url: 'pending', rev: '1' },
      ],
      batches: [
        { phase: 'bootstrap' as const, url: 'pending-modules', rev: '1', entries: [MODULES] },
        { phase: 'application' as const, url: 'pending-sidebar', rev: '1', entries: [SIDEBAR] },
      ],
    },
    bundles: [
      { id: MODULES, rev: '1', sourcePath: '/tmp/modules.js', sha256: overrides.sha256 ?? sha256(source) },
      { id: SIDEBAR, rev: '1', sourcePath: '/tmp/sidebar.js', sha256: sha256(source) },
    ],
  }
}

function createMockPort(options: {
  config?: { workspaceRoot?: string }
  resolveError?: string
  ready?: ReturnType<typeof readyFrame>
  cacheError?: string
}): {
  port: DesktopShellPort
  commands: Array<{ cmd: string; args?: Record<string, unknown> }>
  emit: (event: DesktopDownlinkEvent) => void
} {
  const commands: Array<{ cmd: string; args?: Record<string, unknown> }> = []
  let onEvent: ((event: DesktopDownlinkEvent) => void) | undefined
  const ready = options.ready ?? readyFrame()
  const port: DesktopShellPort = {
    async invoke(cmd, args) {
      commands.push(args === undefined ? { cmd } : { cmd, args })
      if (cmd === 'runtime_get_config') {
        return options.config === undefined
          ? { workspaceRoot: '/tmp/project' }
          : { ...options.config }
      }
      if (cmd === 'runtime_resolve') {
        if (options.resolveError !== undefined) throw new Error(options.resolveError)
        return {
          nodePath: '/usr/bin/node',
          packageRoot: '/tmp/pkg',
          companionEntry: '/tmp/companion.js',
          runtimeVersion: '0.0.1-test',
          discoveryPath: '/usr/bin/node',
        }
      }
      if (cmd === 'carrier_open') {
        queueMicrotask(() => {
          onEvent?.({
            event: 'record',
            data: { line: JSON.stringify({ type: 'wire/message', encoded: JSON.stringify(ready) }) },
          })
        })
        return { generationId: 'gen-1', runtimeVersion: '0.0.1-test', workspaceRoot: '/tmp/project' }
      }
      if (cmd === 'cache_bundle') {
        if (options.cacheError !== undefined) throw new Error(options.cacheError)
        const id = typeof args?.id === 'string' ? args.id : 'bundle'
        return {
          src: `asset://localhost/cache/${id}.js`,
          destination: `/cache/${id}.js`,
          generationDir: '/cache/gen',
          allowed: ['/cache/gen'],
        }
      }
      if (cmd === 'carrier_send') return undefined
      if (cmd.startsWith('admin_broker_')) return null
      throw new Error(`unexpected command ${cmd}`)
    },
    createChannel(listener) {
      onEvent = listener
      return { kind: 'mock-downlink' }
    },
  }
  return {
    port,
    commands,
    emit(event) { onEvent?.(event) },
  }
}

describe('bootDesktopClient', () => {
  it('caches and reconciles live carrier graphs without manually mounting the arriving plugin', async () => {
    const mock = createMockPort({})
    const mounted = vi.fn()
    const disposed = vi.fn()
    const ctx = new Context()
    const load = async (url: string): Promise<void> => {
      const target = (globalThis as { __ModuleLoader__?: ClientModuleLoaderTarget }).__ModuleLoader__
      if (!target) throw new Error('missing module loader')
      if (url.includes(MODULES)) target.load({ id: MODULES, factory: () => ({
        inject: ['loader'], apply: provideModules,
        createClientModuleSystem,
      }) })
      else if (url.includes('live-plugin')) target.load({ id: 'live-plugin', factory: () => ({
        apply(pluginCtx: Context) { mounted(); pluginCtx.effect(() => () => { disposed() }) },
      }) })
      else target.load({ id: SIDEBAR, factory: () => ({ apply() {} }) })
    }
    await bootDesktopClient({
      port: mock.port, root: document.createElement('div'), extensionVersion: 'test',
      loadBundle: load,
      createAppEntry: () => ({ run: async () => {
        const target = (globalThis as { __ModuleLoader__?: ClientModuleLoaderTarget }).__ModuleLoader__
        if (!target) throw new Error('missing module loader')
        const boot = (globalThis as { __DSH_BOOT__?: WebBootGraph }).__DSH_BOOT__
        const modules = target.create({ boot, staticModules: {}, loadBundle: load })
        await ctx.plugin(Loader)
        ctx.loader.internal = modules as never
        await modules.entries.start(ctx.loader, modules.manifest)
      } }),
    })
    try {
      const on = readyFrame()
      on.graph.rev = 'graph-2'
      on.graph.entries.push({ id: 'live-plugin', rev: '1', url: 'host-plugin' })
      on.bundles.push({ id: 'live-plugin', rev: '1', sourcePath: '/tmp/plugin.js', sha256: sha256('export {}\n') })
      mock.emit({ event: 'record', data: { line: JSON.stringify({ type: 'wire/message', encoded: JSON.stringify(on) }) } })
      await vi.waitFor(() => { expect(mounted).toHaveBeenCalledOnce() })
      expect(mock.commands.some(row => row.cmd === 'cache_bundle' && row.args?.id === 'live-plugin')).toBe(true)
      const off = readyFrame()
      off.graph.rev = 'graph-3'
      mock.emit({ event: 'record', data: { line: JSON.stringify({ type: 'wire/message', encoded: JSON.stringify(off) }) } })
      await vi.waitFor(() => { expect(disposed).toHaveBeenCalledOnce() })
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('retains the Host release when bundle URLs are rewritten into the local cache', async () => {
    const release = { version: '0.0.1-test', commit: 'a'.repeat(40) }
    const mock = createMockPort({ ready: readyFrame({ release }) })
    const outcome = await bootDesktopClient({
      port: mock.port, root: document.createElement('div'), extensionVersion: 'independent-shell', pageRelease: release,
      loadBundle: async () => {}, createAppEntry: () => ({ run: async () => {} }),
    })
    expect(outcome.status).toBe('ready')
    expect((globalThis as { __DSH_BOOT__?: { release?: object } }).__DSH_BOOT__?.release).toEqual(release)
  })

  it('refuses a graph from another runtime before caching or executing any factories', async () => {
    const mock = createMockPort({ ready: readyFrame({ release: { version: 'other-runtime', commit: 'b'.repeat(40) } }) })
    const loadBundle = vi.fn(async () => {})
    const createAppEntry = vi.fn(() => ({ run: async () => {} }))
    const outcome = await bootDesktopClient({
      port: mock.port, root: document.createElement('div'), extensionVersion: 'independent-shell', loadBundle, createAppEntry,
    })
    if (outcome.status !== 'home') throw new Error('expected the mismatched graph to stay on home')
    expect(outcome.reason).toContain('Host graph release version mismatch')
    expect(mock.commands.filter(row => row.cmd === 'cache_bundle')).toEqual([])
    expect(loadBundle).not.toHaveBeenCalled()
    expect(createAppEntry).not.toHaveBeenCalled()
  })

  it.each([undefined, { version: '0.0.1-test', commit: 'b'.repeat(40) }])(
    'refuses missing or changed companion identity before caching or running bundles: %j', async (release) => {
      const mock = createMockPort({ ready: readyFrame(release === undefined ? {} : { release }) })
      const loadBundle = vi.fn(async () => {})
      const createAppEntry = vi.fn(() => ({ run: async () => {} }))
      const outcome = await bootDesktopClient({
        port: mock.port, root: document.createElement('div'), extensionVersion: 'independent-shell',
        pageRelease: { version: '0.0.1-test', commit: 'a'.repeat(40) }, loadBundle, createAppEntry,
      })
      if (outcome.status !== 'home') throw new Error('expected a release mismatch to stay on home')
      expect(outcome.reason).toContain('WebView release differs')
      expect(mock.commands.filter(row => row.cmd === 'cache_bundle')).toEqual([])
      expect(loadBundle).not.toHaveBeenCalled()
      expect(createAppEntry).not.toHaveBeenCalled()
    },
  )

  it('keeps running plugins when the module update API receives another build of the same runtime', async () => {
    const release = { version: '0.0.1-test', commit: 'a'.repeat(40) }
    const mock = createMockPort({ ready: readyFrame({ release }) })
    await bootDesktopClient({
      port: mock.port, root: document.createElement('div'), extensionVersion: 'independent-shell',
      loadBundle: async () => {}, createAppEntry: () => ({ run: async () => {} }),
    })
    const graph = (globalThis as { __DSH_BOOT__?: WebBootGraph }).__DSH_BOOT__
    if (graph === undefined) throw new Error('desktop did not install its cached graph')
    const factory = vi.fn<ClientBundleRegistration['factory']>(() => ({ apply() {} }))
    const ctx = new Context()
    const target: ClientModuleLoaderTarget = {
      mode: 'queue', pendingQueue: [], load: () => {},
      create: options => createClientModuleSystem(target, { id: MODULES, exports: { inject: ['loader'], apply: provideModules } }, options),
    }
    const modules = target.create({
      boot: graph, staticModules: {},
      loadBundle: async () => { target.load({ id: SIDEBAR, factory }) },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await ctx.plugin(Loader)
      ctx.loader.internal = modules as never
      await modules.entries.start(ctx.loader, modules.manifest)
      expect(factory).toHaveBeenCalledTimes(1)
      const previous = modules.loadCache.get(SIDEBAR)
      const nextRelease = { ...release, commit: 'b'.repeat(40) }
      // A restarted Host may also change its graph format; compare identity before reading it.
      await modules.entries.sync({ release: nextRelease, entries: 'new-format' })
      await modules.entries.reload(SIDEBAR, 'other-build')
      expect(factory).toHaveBeenCalledTimes(1)
      expect(modules.loadCache.get(SIDEBAR)).toBe(previous)
      expect(modules.entries.releaseChange.getSnapshot()).toEqual({ page: release, previous: release, host: nextRelease })
      modules.entries.dismissRelease()
      expect(modules.entries.releaseChange.getSnapshot()).toBeUndefined()
      await modules.entries.sync({ release: nextRelease, entries: 'still-new-format' })
      expect(modules.entries.releaseChange.getSnapshot()).toBeUndefined()
      expect(factory).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
      await ctx.fiber.await()
      warn.mockRestore()
    }
  })

  it('passes a downlink Channel into carrier_open and sends control/hello as the first uplink', async () => {
    const { port, commands } = createMockPort({})
    const root = document.createElement('div')
    const loaded: string[] = []
    await bootDesktopClient({
      port,
      root,
      extensionVersion: '0.1.2-rc.3',
      loadBundle: async (url) => { loaded.push(url) },
      createAppEntry: () => ({ run: async () => {} }),
    })
    const open = commands.find(command => command.cmd === 'carrier_open')
    expect(open?.args?.downlink).toEqual({ kind: 'mock-downlink' })
    const firstSend = commands.find(command => command.cmd === 'carrier_send')
    expect(firstSend).toBeDefined()
    const physical = JSON.parse(String(firstSend?.args?.line)) as { type: string; encoded: string }
    expect(physical.type).toBe('wire/message')
    expect(JSON.parse(physical.encoded)).toMatchObject({
      type: 'control/hello',
      protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
      extensionVersion: '0.1.2-rc.3',
      workspaceRoot: '/tmp/project',
    })
    expect(loaded).toEqual([
      'asset://localhost/cache/@deepseek-ai/dsh-client-modules.js',
    ])
    expect(root.querySelector('[data-testid="desktop-home"]')).toBeNull()
    expect(root.querySelector('[data-testid="desktop-settings-open"]')).not.toBeNull()
  })

  it('does not construct the app entry before control/ready', async () => {
    const constructed: string[] = []
    const { port } = createMockPort({})
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => { constructed.push('preload') },
      createAppEntry: () => {
        constructed.push('app')
        return { run: async () => {} }
      },
    })
    expect(constructed.indexOf('preload')).toBeLessThan(constructed.indexOf('app'))
    expect(constructed[0]).toBe('preload')
  })

  it('calls cache_bundle once per announced location and refuses a hash mismatch', async () => {
    const ok = createMockPort({})
    const root = document.createElement('div')
    await bootDesktopClient({
      port: ok.port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    })
    expect(ok.commands.filter(command => command.cmd === 'cache_bundle')).toHaveLength(2)
    resetDesktopBootstrapForTests()
    const failing = createMockPort({ cacheError: 'bundle hash mismatch' })
    const failingRoot = document.createElement('div')
    const failed = await bootDesktopClient({
      port: failing.port,
      root: failingRoot,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    })
    expect(failed.status).toBe('home')
    if (failed.status !== 'home') throw new Error('expected a hash mismatch to stay on home')
    expect(failed.reason).toMatch(/hash mismatch/)
    expect(Object.keys(failed)).toEqual(['status', 'reason'])
    expect(failingRoot.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
  })

  it('installs __DSH_TRANSPORT__ before constructing the app entry', async () => {
    const { port } = createMockPort({})
    const root = document.createElement('div')
    let hooks: ClientTransportHooks | undefined
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({
        run() {
          hooks = (globalThis as { __DSH_TRANSPORT__?: ClientTransportHooks }).__DSH_TRANSPORT__
          return Promise.resolve()
        },
      }),
    })
    expect(hooks?.ownsHost).toBe(true)
    expect(typeof hooks?.fetch).toBe('function')
    expect(typeof hooks?.openStream).toBe('function')
  })

  it('routes Linux onboarding to the native window commands with their registered argument names', async () => {
    const { port, commands } = createMockPort({})
    await bootDesktopClient({
      port, root: document.createElement('div'), extensionVersion: 'test',
      loadBundle: async () => {}, createAppEntry: () => ({ run: async () => {} }),
    })
    const broker = (globalThis as { __DSH_ADMIN_BROKER__?: DesktopAdminBrokerBridge }).__DSH_ADMIN_BROKER__
    if (broker === undefined) throw new Error('native administration bridge missing after boot')
    const connection = { host: 'example.org', sshUser: 'ubuntu', port: 22, keyId: 'picked-file' }
    const session = { tenantId: 'demo', endpointUrl: 'https://127.0.0.1:8444', serverCertSha256: 'a'.repeat(64) }
    await broker.pickBootstrapIdentity()
    await broker.discoverLinux(connection)
    await broker.installLinux({ connectionId: 'inspected', organizationName: 'Example' })
    await broker.enrollLinux({ connectionId: 'inspected' })
    await broker.resumeSavedLinux(session)
    await broker.cloudModel({ connection: session, action: 'configure', model: 'deepseek-flash' })
    await broker.cloudWebSearch({ connection: session, action: 'configure' })
    await broker.cloudFeishu({ connection: session, action: 'configure', appId: 'cli_test_001' })
    const dingTalk = { connection: session, action: 'configure', clientId: 'ding-app', corpId: 'ding-corp', senderId: 'sender-1', conversationId: 'cid-test' }
    await broker.cloudDingTalk(dingTalk)
    await broker.savedLinuxStatus({ connection: session, reconnect: false })
    await broker.reconnectSavedLinux(session)
    await broker.updateSavedLinuxKey(session)
    await broker.installSavedLinux(session)
    await broker.disconnectSavedLinux(session)
    expect(commands.filter(({ cmd }) => cmd.startsWith('admin_broker_'))).toEqual([
      { cmd: 'admin_broker_pick_bootstrap_identity' },
      { cmd: 'admin_broker_discover_linux', args: { args: connection } },
      { cmd: 'admin_broker_install_linux', args: { connectionId: 'inspected', organizationName: 'Example' } },
      { cmd: 'admin_broker_enroll_linux', args: { connectionId: 'inspected' } },
      { cmd: 'admin_broker_resume_saved_linux', args: { args: session } },
      { cmd: 'admin_broker_cloud_model', args: { args: { connection: session, action: 'configure', model: 'deepseek-flash' } } },
      { cmd: 'admin_broker_cloud_web_search', args: { args: { connection: session, action: 'configure' } } },
      { cmd: 'admin_broker_cloud_feishu', args: { args: { connection: session, action: 'configure', appId: 'cli_test_001' } } },
      { cmd: 'admin_broker_cloud_dingtalk', args: { args: dingTalk } },
      { cmd: 'admin_broker_saved_linux_status', args: { args: { connection: session, reconnect: false } } },
      { cmd: 'admin_broker_reconnect_saved_linux', args: { args: session } },
      { cmd: 'admin_broker_update_saved_linux_key', args: { args: session } },
      { cmd: 'admin_broker_install_saved_linux', args: { args: session } },
      { cmd: 'admin_broker_disconnect_saved_linux', args: { args: session } },
    ])
  })

  it('executes the module-system and runtime rows before constructing the app entry', async () => {
    const { port } = createMockPort({})
    const order: string[] = []
    await bootDesktopClient({
      port,
      root: document.createElement('div'),
      extensionVersion: 'test',
      loadBundle: async (url) => { order.push(url) },
      createAppEntry: () => {
        order.push('app-entry')
        return { run: async () => {} }
      },
    })
    expect(order).toEqual([
      'asset://localhost/cache/@deepseek-ai/dsh-client-modules.js',
      'app-entry',
    ])
  })

  it('opens the home page when runtime_get_config fails', async () => {
    const port: DesktopShellPort = {
      async invoke(cmd) {
        if (cmd === 'runtime_get_config') throw new Error('runtime config is unreadable')
        throw new Error(`unexpected command ${cmd}`)
      },
      createChannel: () => ({}),
    }
    const root = document.createElement('div')
    const result = await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
    })
    expect(result).toEqual({ status: 'home', reason: 'runtime config is unreadable' })
    expect(root.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
  })

  it('opens the home page when runtime_resolve fails', async () => {
    const { port } = createMockPort({ resolveError: 'Node executable was not found' })
    const root = document.createElement('div')
    const result = await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
    })
    expect(result).toEqual({ status: 'home', reason: 'Node executable was not found' })
    expect(root.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="desktop-settings"]')).toBeNull()
    expect(root.querySelector('[data-testid="desktop-home-status"]')?.textContent)
      .toBe('没有找到 Node.js。')
    expect(root.textContent).toContain('请安装 Node.js 24.9.0 或更新版本，并保证系统能运行 node。')
  })

  it('keeps the home page when workspaceRoot is still empty', async () => {
    const { port } = createMockPort({ config: {} })
    const root = document.createElement('div')
    const result = await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
    })
    expect(result).toEqual({ status: 'home', reason: 'workspaceRoot is not configured' })
    expect(root.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="desktop-settings"]')).toBeNull()
  })

  it('opens the settings panel from home only after the user asks', async () => {
    const { port } = createMockPort({ resolveError: 'Node executable was not found' })
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
    })
    root.querySelector<HTMLButtonElement>('[data-testid="desktop-settings-open"]')?.click()
    expect(root.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="desktop-settings"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="desktop-settings-reason"]')?.textContent)
      .toBe('没有找到 Node.js。')
    expect(root.querySelector('.dsh-settings-reason')?.textContent)
      .toBe('请安装 Node.js 24.9.0 或更新版本，并保证系统能运行 node。')
    expect(root.querySelector('[data-testid="desktop-settings-advanced"]')).not.toBeNull()
    expect(root.querySelector('input[name="workspaceRoot"]')).not.toBeNull()
  })

  it('opens settings when New session still cannot resolve', async () => {
    const { port } = createMockPort({ resolveError: 'Node executable was not found' })
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
    })
    root.querySelector<HTMLButtonElement>('[data-testid="desktop-home-start"]')?.click()
    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="desktop-settings"]')).not.toBeNull()
    })
    expect(root.querySelector('[data-testid="desktop-home"]')).not.toBeNull()
  })

  it('returns home when the companion does not become ready in time', async () => {
    const port: DesktopShellPort = {
      async invoke(cmd) {
        if (cmd === 'runtime_get_config') return { workspaceRoot: '/tmp/project' }
        if (cmd === 'runtime_resolve') {
          return {
            nodePath: '/usr/bin/node',
            packageRoot: '/tmp/pkg',
            companionEntry: '/tmp/companion.js',
            runtimeVersion: '0.0.1-test',
            discoveryPath: '/usr/bin/node',
          }
        }
        if (cmd === 'carrier_open') {
          return { generationId: 'gen-1', runtimeVersion: '0.0.1-test', workspaceRoot: '/tmp/project' }
        }
        if (cmd === 'carrier_send') return undefined
        throw new Error(`unexpected command ${cmd}`)
      },
      createChannel: () => ({}),
    }
    const result = await bootDesktopClient({
      port,
      root: document.createElement('div'),
      extensionVersion: 'test',
      handshakeTimeoutMs: 20,
    })
    expect(result.status).toBe('home')
    if (result.status !== 'home') throw new Error('expected a handshake timeout to stay on home')
    expect(result.reason).toMatch(/timed out/)
    expect(Object.keys(result)).toEqual(['status', 'reason'])
  })

  it('cancels the handshake timeout after control/ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { port } = createMockPort({})
      const result = await bootDesktopClient({
        port,
        root: document.createElement('div'),
        extensionVersion: 'test',
        handshakeTimeoutMs: 15_000,
        loadBundle: async () => {},
        createAppEntry: () => ({ run: async () => {} }),
      })
      expect(result.status).toBe('ready')
      await vi.advanceTimersByTimeAsync(16_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not fire the default handshake deadline before 120 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBe(120_000)
      const port: DesktopShellPort = {
        async invoke(cmd) {
          if (cmd === 'runtime_get_config') return { workspaceRoot: '/tmp/project' }
          if (cmd === 'runtime_resolve') {
            return {
              nodePath: '/usr/bin/node',
              packageRoot: '/tmp/pkg',
              companionEntry: '/tmp/companion.js',
              runtimeVersion: '0.0.1-test',
              discoveryPath: '/usr/bin/node',
            }
          }
          if (cmd === 'carrier_open') {
            return { generationId: 'gen-1', runtimeVersion: '0.0.1-test', workspaceRoot: '/tmp/project' }
          }
          if (cmd === 'carrier_send') return undefined
          throw new Error(`unexpected command ${cmd}`)
        },
        createChannel: () => ({}),
      }
      let settled = false
      const booting = bootDesktopClient({
        port,
        root: document.createElement('div'),
        extensionVersion: 'test',
      }).then((result) => {
        settled = true
        return result
      })
      await vi.advanceTimersByTimeAsync(DEFAULT_HANDSHAKE_TIMEOUT_MS - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(2 * DEFAULT_HANDSHAKE_TIMEOUT_MS)
      const timedOut = await booting
      expect(timedOut.status).toBe('home')
      if (timedOut.status !== 'home') throw new Error('expected a handshake timeout to stay on home')
      expect(timedOut.reason).toMatch(/timed out/)
      expect(Object.keys(timedOut)).toEqual(['status', 'reason'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a second boot in the same document', async () => {
    const { port } = createMockPort({})
    const options = {
      port,
      root: document.createElement('div'),
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    }
    await bootDesktopClient(options)
    await expect(bootDesktopClient(options)).rejects.toThrow(/one-shot/)
  })

  it('installs confirmProjectPublication on __DSH_ADMIN_BROKER__ delegating to admin_broker_confirm_project_publication', async () => {
    const { port, commands } = createMockPort({})
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    })
    const broker = (globalThis as Record<string, unknown>).__DSH_ADMIN_BROKER__ as {
      confirmProjectPublication: (args: Record<string, unknown>) => Promise<unknown>
    }
    expect(typeof broker.confirmProjectPublication).toBe('function')
    const req = {
      endpointUrl: 'https://127.0.0.1:8444',
      deviceToken: 'dsh-dev.bob',
      path: '/v1/org/project-publications/decide',
      body: { publicationId: '33333333-3333-4333-8333-333333333333', decision: 'approve' },
      confirmation: {
        action: 'approve_project_publication',
        organizationName: 'Octopus NGO',
        projectCode: 'proj-b',
        publicationId: '33333333-3333-4333-8333-333333333333',
        taskId: 'task-1',
        revisionId: 'rev-1',
        destinationChatId: 'oc_group_1',
        payloadKind: 'text_summary',
        bindingDigest: 'a'.repeat(64),
        audienceSummary: 'Bound project group',
      },
    }
    await broker.confirmProjectPublication(req)
    const invoked = commands.find(c => c.cmd === 'admin_broker_confirm_project_publication')
    expect(invoked?.args).toEqual({ args: req })
  })

  it('installs confirmConnectorWrite on __DSH_ADMIN_BROKER__ delegating to admin_broker_confirm_connector_write', async () => {
    const { port, commands } = createMockPort({})
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    })
    const broker = (globalThis as Record<string, unknown>).__DSH_ADMIN_BROKER__ as DesktopAdminBrokerBridge
    expect(typeof broker.confirmConnectorWrite).toBe('function')
    const req = {
      endpointUrl: 'https://127.0.0.1:8444',
      actionProof: {
        deviceId: 'dev_approver_d',
        challengeId: '44444444-4444-4444-8444-444444444444',
        signatureBase64: 'c2lnbmF0dXJl',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
      path: '/v1/org/connectors/writes/decide',
      body: { writeId: '33333333-3333-4333-8333-333333333333', decision: 'approve' },
      confirmation: {
        action: 'approve_connector_write',
        organizationName: 'Octopus NGO',
        projectCode: 'proj-phase-d',
        writeId: '33333333-3333-4333-8333-333333333333',
        resourceId: 'feishu-base-test-01',
        recordId: 'rec_test_d001',
        fieldId: 'fld_marker_01',
        fieldName: '验收标记',
        proposedValueSha256: 'd'.repeat(64),
        bindingDigest: 'c'.repeat(64),
        audience: 'private',
        audienceSummary: 'proj-phase-d / 验收标记',
      },
    }
    await broker.confirmConnectorWrite(req)
    const invoked = commands.find(c => c.cmd === 'admin_broker_confirm_connector_write')
    expect(invoked?.args).toEqual({ args: req })
  })

  it('installs confirmProjectSchedule on __DSH_ADMIN_BROKER__ delegating to admin_broker_confirm_project_schedule', async () => {
    const { port, commands } = createMockPort({})
    const root = document.createElement('div')
    await bootDesktopClient({
      port,
      root,
      extensionVersion: 'test',
      loadBundle: async () => {},
      createAppEntry: () => ({ run: async () => {} }),
    })
    const broker = (globalThis as Record<string, unknown>).__DSH_ADMIN_BROKER__ as DesktopAdminBrokerBridge
    expect(typeof broker.confirmProjectSchedule).toBe('function')
    const req = {
      endpointUrl: 'https://127.0.0.1:8444',
      caCertPem: '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----',
      serverCertSha256: 'a'.repeat(64),
      actionProof: {
        deviceId: 'dev_mgr_p2',
        challengeId: '55555555-5555-4555-8555-555555555555',
        signatureBase64: 'c2lnbmF0dXJlLWJhc2U2NC12YWxpZA==',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
      path: '/v1/org/projects/schedules/create',
      body: { projectCode: 'proj-p2', dispatchId: 'p2-daily' },
      confirmation: {
        action: 'create_project_schedule',
        organizationName: 'Octopus NGO',
        projectCode: 'proj-p2',
        targetId: 'p2-daily',
        bindingDigest: 'b'.repeat(64),
        audienceSummary: 'Daily digest for proj-p2',
      },
    }
    await broker.confirmProjectSchedule(req)
    const invoked = commands.find(c => c.cmd === 'admin_broker_confirm_project_schedule')
    expect(invoked?.args).toEqual({ args: req })
  })
})

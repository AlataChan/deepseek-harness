import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { RpcId } from '@deepseek-ai/dsh-client-connection'
import type { WebBootGraph } from '@deepseek-ai/dsh-client-modules/client'
import { Context } from '@deepseek-ai/cordis'
import { ProcessTransport, type ProcessBridgePort } from '../src/client/api-client.ts'
import { sendVsCodeFrame, VsCodeWireDecoder } from '../src/codec.ts'
import {
  DEFAULT_MAX_LOGICAL_RPC_BYTES,
  VSCODE_CARRIER_PROTOCOL_VERSION,
  VsCodeStreamId,
  type VsCodeCarrierFrame,
} from '../src/protocol.ts'
import {
  VsCodeHostGateway,
  type HostGatewayOptions,
} from '../src/host-gateway.ts'
import {
  Config as pluginConfig,
  apply as applyPlugin,
  inject as pluginInject,
} from '../src/index.ts'
import { VsCodeIpcChannel, type NodeIpcPort } from '../src/ipc-channel.ts'
import { StdioLinePort } from '../src/stdio-line-port.ts'

const graph: WebBootGraph = {
  rev: 'graph-1',
  entries: [{ id: '@fixture/client', rev: 'bundle-1', url: '/plugins/fixture/client.js?rev=bundle-1' }],
  batches: [{
    phase: 'application',
    url: '/plugins/combo.js',
    rev: 'combo-1',
    entries: ['@fixture/client'],
  }],
}

function hello(overrides: Partial<Extract<VsCodeCarrierFrame, { type: 'control/hello' }>> = {}): VsCodeCarrierFrame {
  return {
    type: 'control/hello',
    protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
    extensionVersion: '0.1.0',
    workspaceRoot: '/workspace',
    locale: 'zh-cn',
    ...overrides,
  }
}

function createHarness(overrides: Partial<HostGatewayOptions> = {}) {
  const sent: VsCodeCarrierFrame[] = []
  const close = vi.fn()
  const openStream = overrides.openStream ?? vi.fn(async () => (async function * () {})())
  const gateway = new VsCodeHostGateway({
    apiFetchHandler: overrides.apiFetchHandler ?? {
      fetch: async () => new Response(JSON.stringify({
        type: 'server-response',
        rpcId: 'rpc-1',
        result: { ok: true, value: { items: [] } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    openStream,
    clientModules: {
      graph: () => graph,
      clientPath: () => '/artifacts/client.js',
      onGraphChanged: () => () => {},
    },
    expectedWorkspaceRoot: '/workspace',
    runtimeVersion: '0.1.2-rc.1',
    maxLogicalRpcBytes: 4096,
    send: async (frame) => { sent.push(frame) },
    close,
    readBundle: async () => new TextEncoder().encode('bundle'),
    sha256: async () => 'a'.repeat(64),
    ...overrides,
  })
  return { close, gateway, sent, openStream }
}

async function ready(harness: ReturnType<typeof createHarness>): Promise<void> {
  await harness.gateway.accept(hello())
  expect(harness.sent[0]?.type).toBe('control/ready')
}

it('announces changed Client graphs over the carrier and detaches on disposal', async () => {
  let changed: (() => void) | undefined
  let current = graph
  const detach = vi.fn(() => { changed = undefined })
  const harness = createHarness({ clientModules: {
    graph: () => current,
    clientPath: () => '/artifacts/client.js',
    onGraphChanged: (listener) => { changed = listener; return detach },
  } })
  await ready(harness)
  current = { ...graph, rev: 'graph-2', entries: [] , batches: [] }
  changed?.()
  await vi.waitFor(() => expect(harness.sent).toContainEqual(expect.objectContaining({
    type: 'control/ready', graph: current, bundles: [],
  })))
  await harness.gateway.dispose()
  expect(detach).toHaveBeenCalledOnce()
  expect(changed).toBeUndefined()
})

class AutoPort implements NodeIpcPort {
  connected = true
  readonly sent: unknown[] = []
  readonly messages = new Set<(value?: unknown) => void>()
  readonly disconnects = new Set<(value?: unknown) => void>()

  send(value: unknown, callback: (error: Error | null) => void): boolean {
    this.sent.push(value)
    queueMicrotask(() => { callback(null) })
    return true
  }

  on(event: 'message' | 'disconnect', listener: (value?: unknown) => void): void {
    if (event === 'message') this.messages.add(listener)
    else this.disconnects.add(listener)
  }

  off(event: 'message' | 'disconnect', listener: (value?: unknown) => void): void {
    if (event === 'message') this.messages.delete(listener)
    else this.disconnects.delete(listener)
  }

  disconnect(): void {
    if (!this.connected) return
    this.connected = false
    for (const listener of this.disconnects) listener()
  }
}

function pluginContext(): Context {
  const ctx = new Context()
  ctx.provide('connection', {
    createSharedFetchHandler: () => ({
      fetch: async () => new Response('not found', { status: 404 }),
    }),
  } as never)
  ctx.provide('clientModules', {
    graph: () => graph,
    clientPath: () => '/artifacts/client.js',
  } as never)
  ctx.provide('typertGateway', {
    wireStream: { open: async function * () {}, failure: () => ({ code: 'x', message: 'x', details: {} }) },
  } as never)
  return ctx
}

describe('desktop companion handshake and RPC', () => {
  it('declares Connection, modules, and the Typert gateway', () => {
    expect(pluginInject).toEqual(['connection', 'clientModules', 'typertGateway'])
    expect(pluginConfig({ workspaceRoot: '/workspace' })).toMatchObject({
      workspaceRoot: '/workspace',
    })
  })

  it('mounts the Cordis plugin on an injected port and drains it with the fiber', async () => {
    const ctx = pluginContext()
    const port = new AutoPort()
    applyPlugin(ctx, { workspaceRoot: '/workspace', maxLogicalRpcBytes: 4096 }, {
      port,
      runtimeVersion: '0.1.2-rc.1',
    })
    expect(port.disconnects.size).toBe(1)
    await ctx.fiber.dispose()
  })

  it('answers hello with the boot graph and bundle digest', async () => {
    const harness = createHarness()
    await harness.gateway.accept(hello())
    expect(harness.sent[0]).toMatchObject({
      type: 'control/ready',
      protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
      runtimeVersion: '0.1.2-rc.1',
      graph,
      bundles: [{
        id: '@fixture/client',
        rev: 'bundle-1',
        sourcePath: '/artifacts/client.js',
        sha256: 'a'.repeat(64),
      }],
    })
  })

  it('rejects a protocol mismatch and a workspace mismatch', async () => {
    const protocol = createHarness()
    await protocol.gateway.accept(hello({ protocolVersion: 1 }))
    expect(protocol.sent[0]).toMatchObject({ type: 'control/error', code: 'protocol-mismatch' })
    expect(protocol.close).toHaveBeenCalledOnce()

    const workspace = createHarness()
    await workspace.gateway.accept(hello({ workspaceRoot: '/other' }))
    expect(workspace.sent[0]).toMatchObject({ type: 'control/error', code: 'workspace-mismatch' })
  })

  it('forwards a unary client-request through the Connection fetch handler', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/api/session.list')
      const body = await request.json() as { rpcId: string }
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { items: [] } },
      }), { status: 200 })
    })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: {
        type: 'client-request',
        rpcId: RpcId('rpc-1'),
        method: 'session.list',
        payload: {},
      },
    })
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledOnce()
      expect(harness.sent[1]).toMatchObject({
        type: 'rpc/message',
        message: { type: 'server-response', rpcId: 'rpc-1', result: { ok: true } },
      })
    })
  })

  it('forwards $events/result with a literal dollar so Connection can match the endpoint', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/api/$events/result')
      const body = await request.json() as { rpcId: string }
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: {} },
      }), { status: 200 })
    })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: {
        type: 'client-request',
        rpcId: RpcId('rpc-events'),
        method: '$events/result',
        payload: {},
      },
    })
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledOnce()
      expect(harness.sent[1]).toMatchObject({
        type: 'rpc/message',
        message: { type: 'server-response', rpcId: 'rpc-events', result: { ok: true } },
      })
    })
    expect(harness.close).not.toHaveBeenCalled()
  })

  it('returns a failed server-response for HTTP 404 without closing the connection', async () => {
    const fetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname
      if (pathname === '/api/$events/result') {
        return new Response('not found', { status: 404 })
      }
      expect(pathname).toBe('/api/session/cancel')
      const body = await request.json() as { rpcId: string }
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: {} },
      }), { status: 200 })
    })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: {
        type: 'client-request',
        rpcId: RpcId('rpc-events'),
        method: '$events/result',
        payload: {},
      },
    })
    await vi.waitFor(() => {
      expect(harness.sent[1]).toMatchObject({
        type: 'rpc/message',
        message: {
          type: 'server-response',
          rpcId: 'rpc-events',
          result: {
            ok: false,
            error: {
              code: 'gateway/internal',
              message: 'Connection carrier returned HTTP 404 for $events/result',
            },
          },
        },
      })
    })
    expect(harness.close).not.toHaveBeenCalled()
    await harness.gateway.accept({
      type: 'rpc/message',
      message: {
        type: 'client-request',
        rpcId: RpcId('rpc-cancel'),
        method: 'session/cancel',
        payload: {},
      },
    })
    await vi.waitFor(() => {
      expect(harness.sent[2]).toMatchObject({
        type: 'rpc/message',
        message: { type: 'server-response', rpcId: 'rpc-cancel', result: { ok: true } },
      })
    })
    expect(harness.close).not.toHaveBeenCalled()
  })

  it('pumps a Typert stream and closes it', async () => {
    const openStream = vi.fn(async (_endpoint: string, _payload: unknown, signal: AbortSignal) => (
      async function * () {
        yield { type: 'baseline' }
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      }
    )())
    const harness = createHarness({ openStream })
    await ready(harness)
    const streamId = VsCodeStreamId('s1')
    await harness.gateway.accept({
      type: 'stream/open',
      streamId,
      endpoint: 'session.control',
      payload: {},
    })
    expect(harness.sent.map(frame => frame.type)).toEqual([
      'control/ready',
      'stream/opened',
      'stream/frame',
    ])
    expect(harness.sent[2]).toMatchObject({ type: 'stream/frame', streamId, value: { type: 'baseline' } })
    await harness.gateway.accept({ type: 'stream/close', streamId })
  })

  it('completes shutdown after hello', async () => {
    const harness = createHarness()
    await ready(harness)
    await harness.gateway.accept({ type: 'control/shutdown' })
    expect(harness.sent.at(-1)).toMatchObject({ type: 'control/shutdown-complete' })
    expect(harness.close).toHaveBeenCalledOnce()
  })

  it('dispatches concurrent unary RPCs without head-of-line blocking and aborts stalled calls on shutdown', async () => {
    const releaseSlow = Promise.withResolvers<undefined>()
    let slowAborted = false
    let rejectOnAbortTriggered = false
    const fetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname
      const body = await request.json() as { rpcId: string }
      if (pathname === '/api/slow/scan') {
        request.signal.addEventListener('abort', () => { slowAborted = true }, { once: true })
        await releaseSlow.promise
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { slow: true } },
        }), { status: 200 })
      }
      if (pathname === '/api/slow/abortable') {
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            rejectOnAbortTriggered = true
            reject(new Error('aborted during shutdown'))
          }, { once: true })
        })
      }
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: [{ channel: 'feishu' }] },
      }), { status: 200 })
    })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-slow'), method: 'slow/scan', payload: {} },
    })
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-abortable'), method: 'slow/abortable', payload: {} },
    })
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-im'), method: 'desktopIm/list', payload: {} },
    })
    await vi.waitFor(() => {
      expect(harness.sent).toContainEqual({
        type: 'rpc/message',
        message: { type: 'server-response', rpcId: 'rpc-im', result: { ok: true, value: [{ channel: 'feishu' }] } },
      })
    })
    // Shutdown aborts stalled handlers and completes without waiting for non-abortable resolutions or failing on abort rejections.
    await harness.gateway.accept({ type: 'control/shutdown' })
    expect(slowAborted).toBe(true)
    expect(rejectOnAbortTriggered).toBe(true)
    expect(harness.sent.at(-1)).toMatchObject({ type: 'control/shutdown-complete' })
    const sentAfterShutdown = harness.sent.length
    releaseSlow.resolve(undefined)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(harness.sent).toHaveLength(sentAfterShutdown)
  })

  it('fails the gateway when a concurrent unary RPC throws unexpectedly', async () => {
    const fetch = vi.fn(async () => { throw new Error('unexpected rpc transport fault') })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-boom'), method: 'desktopIm/list', payload: {} },
    })
    await vi.waitFor(() => {
      expect(harness.sent.at(-1)).toMatchObject({
        type: 'control/error',
        code: 'gateway-failure',
        message: 'unexpected rpc transport fault',
      })
    })
    expect(harness.close).toHaveBeenCalledOnce()
  })

  it('does not block subsequent unary RPCs when stream close teardown stalls', async () => {
    const releaseTeardown = Promise.withResolvers<undefined>()
    const openStream = vi.fn(async (_endpoint: string, _payload: unknown, signal: AbortSignal) => (
      async function * () {
        yield { kind: 'ready' }
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        await releaseTeardown.promise
      }
    )())
    const harness = createHarness({ openStream })
    await ready(harness)
    const streamId = VsCodeStreamId('stalled-stream')
    await harness.gateway.accept({ type: 'stream/open', streamId, endpoint: 'workspaceFiles/changes', payload: {} })
    await harness.gateway.accept({ type: 'stream/close', streamId })
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-1'), method: 'desktopIm/list', payload: {} },
    })
    await vi.waitFor(() => {
      expect(harness.sent).toContainEqual({
        type: 'rpc/message',
        message: { type: 'server-response', rpcId: 'rpc-1', result: { ok: true, value: { items: [] } } },
      })
    })
    releaseTeardown.resolve(undefined)
    await harness.gateway.dispose()
  })

  it('serves desktopIm/list over real stdio pipes while an earlier unary RPC is stalled', async () => {
    const uplink = new PassThrough()
    const downlink = new PassThrough()
    const hostPort = new StdioLinePort({ input: uplink, output: downlink })
    const clientPort = new StdioLinePort({ input: downlink, output: uplink })
    const releaseSlow = Promise.withResolvers<undefined>()
    let slowStarted!: () => void
    const slowEntered = new Promise<void>((resolve) => { slowStarted = resolve })
    const fetch = vi.fn(async (request: Request) => {
      const pathname = new URL(request.url).pathname
      const body = await request.json() as { rpcId: string }
      if (pathname === '/api/slow/scandir') {
        slowStarted()
        await releaseSlow.promise
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { stalled: true } },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: {
          ok: true,
          value: [
            { channel: 'feishu', enabled: false },
            { channel: 'dingtalk', enabled: false },
          ],
        },
      }), { status: 200 })
    })
    const channel: VsCodeIpcChannel = new VsCodeIpcChannel({
      port: hostPort,
      maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES,
      onFrame: frame => gateway.accept(frame),
    })
    const gateway: VsCodeHostGateway = new VsCodeHostGateway({
      apiFetchHandler: { fetch },
      openStream: async () => (async function * () {})(),
      clientModules: { graph: () => graph, clientPath: () => '/artifacts/client.js', onGraphChanged: () => () => {} },
      expectedWorkspaceRoot: '/workspace',
      runtimeVersion: '0.2.1-alpha.1',
      maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES,
      send: frame => channel.send(frame),
      close: () => { hostPort.disconnect() },
      readBundle: async () => new TextEncoder().encode('bundle'),
      sha256: async () => 'a'.repeat(64),
    })
    const bridgePort: ProcessBridgePort = {
      maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES,
      send: record => new Promise((resolve, reject) => {
        clientPort.send(record, (error) => { if (error !== null) reject(error); else resolve() })
      }),
      subscribe: (listener) => {
        clientPort.on('message', listener)
        return () => { clientPort.off('message', listener) }
      },
    }
    let transport: ProcessTransport | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const decoder = new VsCodeWireDecoder({ maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES, onViolation: reject })
        const receive = (value: unknown): void => {
          void decoder.accept(value).then((frame) => {
            if (frame?.type === 'control/ready') {
              clientPort.off('message', receive)
              decoder.dispose()
              resolve()
            }
          }, reject)
        }
        clientPort.on('message', receive)
        void sendVsCodeFrame(hello(), record => bridgePort.send(record)).catch(reject)
      })
      transport = new ProcessTransport(bridgePort, { responseTimeoutMs: 2_000 })
      const slowPending = transport.fetch('/api', {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-slow-1', method: 'slow/scandir', payload: {} }),
      })
      await slowEntered
      const imResponse = await transport.fetch('/api', {
        method: 'POST',
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-im-1', method: 'desktopIm/list', payload: {} }),
      })
      const imBody = await imResponse.json() as { rpcId: string; result: { ok: boolean; value: Array<{ channel: string }> } }
      expect(imBody).toEqual({
        type: 'server-response',
        rpcId: 'rpc-im-1',
        result: {
          ok: true,
          value: [
            { channel: 'feishu', enabled: false },
            { channel: 'dingtalk', enabled: false },
          ],
        },
      })
      releaseSlow.resolve(undefined)
      await slowPending
    } finally {
      transport?.dispose()
      await gateway.dispose()
      await channel.dispose()
      clientPort.disconnect()
      hostPort.disconnect()
      uplink.destroy()
      downlink.destroy()
    }
  })

  it.each([
    { label: 'successful body after control/shutdown', status: 200, terminal: 'shutdown' as const },
    { label: 'HTTP failure body after control/shutdown', status: 500, terminal: 'shutdown' as const },
    { label: 'successful body after dispose', status: 200, terminal: 'dispose' as const },
    { label: 'HTTP failure body after dispose', status: 404, terminal: 'dispose' as const },
  ])('drops a late RPC reply when its withheld response body finishes ($label)', async ({ status, terminal }) => {
    let bodyController!: ReadableStreamDefaultController<Uint8Array>
    let headersReturned!: () => void
    const responseDelivered = new Promise<void>((resolve) => { headersReturned = resolve })
    const fetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { bodyController = controller },
      })
      headersReturned()
      return new Response(stream, { status, headers: { 'content-type': 'application/json' } })
    })
    const harness = createHarness({ apiFetchHandler: { fetch } })
    await ready(harness)
    await harness.gateway.accept({
      type: 'rpc/message',
      message: { type: 'client-request', rpcId: RpcId('rpc-late'), method: 'desktopIm/list', payload: {} },
    })
    await responseDelivered
    // Allow acceptRpc() to advance past the initial isReady() check into awaiting response.json().
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    if (terminal === 'shutdown') {
      await harness.gateway.accept({ type: 'control/shutdown' })
      expect(harness.sent.at(-1)).toMatchObject({ type: 'control/shutdown-complete' })
    } else {
      await harness.gateway.dispose()
    }
    const sentCount = harness.sent.length

    const bodyText = status === 200
      ? JSON.stringify({ type: 'server-response', rpcId: 'rpc-late', result: { ok: true, value: [] } })
      : 'upstream error'
    bodyController.enqueue(new TextEncoder().encode(bodyText))
    bodyController.close()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(harness.sent.slice(sentCount)).toEqual([])
  })

  it('settles detached RPC send failures cleanly without unhandled rejections when carrier send fails repeatedly', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let failSends = false
      const send = vi.fn(async (frame: VsCodeCarrierFrame) => {
        if (failSends) throw new Error(`carrier closed before ${frame.type}`)
        harness.sent.push(frame)
      })
      const harness = createHarness({ send })
      await ready(harness)
      failSends = true

      await harness.gateway.accept({
        type: 'rpc/message',
        message: { type: 'client-request', rpcId: RpcId('rpc-1'), method: 'desktopIm/list', payload: {} },
      })
      await vi.waitFor(() => {
        expect(harness.close).toHaveBeenCalledOnce()
      })
      // Allow any detached promise rejections to surface on the microtask/timer queue.
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'rpc/message' }))
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'control/error', code: 'gateway-failure' }))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('settles detached RPC failure over a real VsCodeIpcChannel whose port rejects sends', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    const port = new AutoPort()
    const channel: VsCodeIpcChannel = new VsCodeIpcChannel({
      port,
      maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES,
      onFrame: frame => gateway.accept(frame),
    })
    const gateway: VsCodeHostGateway = new VsCodeHostGateway({
      apiFetchHandler: {
        fetch: async () => new Response(JSON.stringify({
          type: 'server-response',
          rpcId: 'rpc-broken',
          result: { ok: true, value: [] },
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      },
      openStream: async () => (async function * () {})(),
      clientModules: { graph: () => graph, clientPath: () => '/artifacts/client.js', onGraphChanged: () => () => {} },
      expectedWorkspaceRoot: '/workspace',
      runtimeVersion: '0.2.1-alpha.1',
      maxLogicalRpcBytes: DEFAULT_MAX_LOGICAL_RPC_BYTES,
      send: frame => channel.send(frame),
      close: () => { port.disconnect() },
      readBundle: async () => new TextEncoder().encode('bundle'),
      sha256: async () => 'a'.repeat(64),
    })
    try {
      await gateway.accept(hello())
      expect(port.connected).toBe(true)
      // Simulate the carrier IPC pipe breaking right as the RPC reply is written.
      port.send = (_value, callback) => {
        queueMicrotask(() => { callback(new Error('EPIPE broken pipe')) })
        return false
      }
      await gateway.accept({
        type: 'rpc/message',
        message: { type: 'client-request', rpcId: RpcId('rpc-broken'), method: 'desktopIm/list', payload: {} },
      })
      await vi.waitFor(() => {
        expect(port.connected).toBe(false)
      })
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await gateway.dispose()
      await channel.dispose()
    }
  })
})

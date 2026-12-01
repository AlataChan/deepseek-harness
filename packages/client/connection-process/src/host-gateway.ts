/** Companion-side handshake, RPC routing, Typert streams, and bundle announcement. */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { WebBootGraph } from '@deepseek-ai/dsh-client-modules'
import {
  VSCODE_CARRIER_PROTOCOL_VERSION,
  serverResponseSchema,
  type ClientBundleLocation,
  type RpcId,
  type ServerResponse,
  type VsCodeCarrierFrame,
  type VsCodeStreamId,
} from './protocol.ts'

const INTERNAL_BASE = 'http://dsh.internal'
/** Same alphabet Connection uses in `endpointFromPath`. Encoded `$` becomes `%24` and 404s. */
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

/**
 * Join an RPC method into a Connection `/api` path without encoding legal segments.
 * @param method - client-request method, slash-separated.
 * @returns path under `/api/`.
 */
function rpcEndpointPath(method: string): string {
  return method.split('/').map(segment => (
    ENDPOINT_SEGMENT_PATTERN.test(segment) ? segment : encodeURIComponent(segment)
  )).join('/')
}

/**
 * Turn a non-2xx Connection fetch into a unary failure the caller can handle.
 * A 404 must not tear down the companion channel; Stop still needs `session/cancel`.
 * @param rpcId - the request's correlation id.
 * @param response - the non-ok fetch result.
 * @param method - original client-request method for the fallback message.
 * @returns a server-response the extension can complete.
 */
async function rpcFailureResponse(
  rpcId: RpcId,
  response: Response,
  method: string,
): Promise<ServerResponse> {
  try {
    return serverResponseSchema.parse(await response.json())
  } catch {
    // Connection 404s are plain text (`not found`), not a server-response envelope.
  }
  return {
    type: 'server-response',
    rpcId,
    result: {
      ok: false,
      error: {
        code: 'gateway/internal',
        message: `Connection carrier returned HTTP ${String(response.status)} for ${method}`,
        details: {},
      },
    },
  }
}

interface ApiFetchHandler {
  fetch(request: Request): Promise<Response>
}

/** Client-module view required by the desktop companion gateway. */
export interface HostClientModules {
  /** Return the current composed boot graph. */
  graph(): WebBootGraph
  /**
   * Absolute path of an entry's client bundle.
   * @param id - entry id (package name).
   */
  clientPath(id: string): string | undefined
  /**
   * Subscribe to settled graph changes.
   * @param listener - notified after graph publication.
   * @returns the subscription disposer.
   */
  onGraphChanged(listener: () => void): () => void
}

/** Injected gateway dependencies and platform ports. */
export interface HostGatewayOptions {
  /** Shared `/api` Fetch handler from Connection. */
  apiFetchHandler: ApiFetchHandler
  /**
   * Open one Typert Remote stream.
   * @param endpoint - canonical Remote endpoint.
   * @param payload - decoded carrier payload.
   * @param signal - logical-stream cancellation.
   */
  openStream(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown>>
  /** Transport-neutral Client Plugin registry. */
  clientModules: HostClientModules
  /** Workspace root selected when the companion was launched. */
  expectedWorkspaceRoot: string
  /** Installed Harness runtime version. */
  runtimeVersion: string
  /** Resolved logical capacity for RPC and stream-data frames. */
  maxLogicalRpcBytes: number
  /** Read one discovered Client Plugin artifact. */
  readBundle?: (path: string) => Promise<Uint8Array>
  /** Compute a lowercase SHA-256 digest for one artifact. */
  sha256?: (bytes: Uint8Array) => Promise<string>
  /** Deliver one logical frame through the bounded IPC channel. */
  send(frame: VsCodeCarrierFrame): Promise<void>
  /** Request physical-channel closure after a terminal frame is delivered. */
  close(): void
}

interface ActiveStream {
  readonly abort: AbortController
  promise: Promise<void>
}

interface ActiveRpc {
  readonly abort: AbortController
}

type GatewayState = 'awaiting-hello' | 'ready' | 'closing' | 'closed'

async function defaultReadBundle(path: string): Promise<Uint8Array> {
  return readFile(path)
}

function defaultSha256(bytes: Uint8Array): Promise<string> {
  return Promise.resolve(createHash('sha256').update(bytes).digest('hex'))
}

/** Companion-side owner for one desktop connection and all event-stream pumps. */
export class VsCodeHostGateway {
  private readonly fetchHandler: ApiFetchHandler
  private readonly streams = new Map<VsCodeStreamId, ActiveStream>()
  private readonly activeRpcs = new Set<ActiveRpc>()
  private readonly readBundle: NonNullable<HostGatewayOptions['readBundle']>
  private readonly sha256: NonNullable<HostGatewayOptions['sha256']>
  private state: GatewayState = 'awaiting-hello'
  private disposal: Promise<void> | undefined
  private detachGraph: (() => void) | undefined
  private graphUpdates: Promise<void> = Promise.resolve()
  private announcedRevision: string | undefined

  /** @param options - Connection fetch, Typert streams, client graph, and ports. */
  constructor(private readonly options: HostGatewayOptions) {
    this.fetchHandler = options.apiFetchHandler
    this.readBundle = options.readBundle ?? defaultReadBundle
    this.sha256 = options.sha256 ?? defaultSha256
  }

  /**
   * Route one already-decoded logical frame in strict arrival order.
   * Handshake and shutdown serialize directly; ready-state unary RPCs dispatch
   * concurrently so one slow or blocked handler cannot head-of-line block
   * unrelated requests or stream cancellation.
   * @param frame - carrier frame delivered by the IPC channel.
   */
  async accept(frame: VsCodeCarrierFrame): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing') return
    try {
      if (this.state === 'awaiting-hello') {
        await this.acceptHandshake(frame)
        return
      }
      await this.acceptReadyFrame(frame)
    } catch (error) {
      await this.fail('gateway-failure', error)
    }
  }

  /**
   * Abort in-flight unary RPCs and await every stream pump without sending further frames.
   * @returns the shared idempotent disposal promise.
   */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.state = 'closed'
    this.detachGraph?.()
    this.detachGraph = undefined
    this.abortRpcs()
    this.disposal = Promise.all([this.stopStreams(), this.graphUpdates]).then(() => {})
    return this.disposal
  }

  private async acceptHandshake(frame: VsCodeCarrierFrame): Promise<void> {
    if (frame.type !== 'control/hello') {
      await this.fail('handshake-required', new Error('control/hello must be the first logical frame'))
      return
    }
    if (frame.protocolVersion !== VSCODE_CARRIER_PROTOCOL_VERSION) {
      await this.fail(
        'protocol-mismatch',
        new Error(`extension protocol ${String(frame.protocolVersion)} is incompatible with runtime protocol ${String(VSCODE_CARRIER_PROTOCOL_VERSION)}`),
      )
      return
    }
    if (resolve(frame.workspaceRoot) !== resolve(this.options.expectedWorkspaceRoot)) {
      await this.fail('workspace-mismatch', new Error('extension workspace does not match the launched companion workspace'))
      return
    }
    const graph = this.options.clientModules.graph()
    const bundles = await this.bundleLocations(graph)
    await this.options.send({
      type: 'control/ready',
      protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
      runtimeVersion: this.options.runtimeVersion,
      graph,
      bundles,
      maxLogicalRpcBytes: this.options.maxLogicalRpcBytes,
    })
    this.state = 'ready'
    this.announcedRevision = graph.rev
    this.detachGraph = this.options.clientModules.onGraphChanged(() => { this.queueGraph() })
    this.queueGraph()
  }

  private queueGraph(): void {
    this.graphUpdates = this.graphUpdates.then(async () => {
      if (!this.isReady()) return
      const graph = this.options.clientModules.graph()
      if (graph.rev === this.announcedRevision) return
      const bundles = await this.bundleLocations(graph)
      if (!this.isReady()) return
      await this.options.send({
        type: 'control/ready', protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
        runtimeVersion: this.options.runtimeVersion, graph, bundles,
        maxLogicalRpcBytes: this.options.maxLogicalRpcBytes,
      })
      this.announcedRevision = graph.rev
    }).catch((error: unknown) => {
      void this.fail('client-graph-failure', error).catch(() => { this.options.close() })
    })
  }

  private async bundleLocations(graph: WebBootGraph): Promise<ClientBundleLocation[]> {
    return Promise.all(graph.entries.map(async (entry) => {
      const sourcePath = this.options.clientModules.clientPath(entry.id)
      if (sourcePath === undefined) {
        throw new Error(`client graph entry ${entry.id}@${entry.rev} has no matching bundle artifact`)
      }
      const bytes = await this.readBundle(sourcePath)
      return {
        id: entry.id,
        rev: entry.rev,
        sourcePath,
        sha256: await this.sha256(bytes),
      }
    }))
  }

  private async acceptReadyFrame(frame: VsCodeCarrierFrame): Promise<void> {
    switch (frame.type) {
      case 'rpc/message':
        if (frame.message.type !== 'client-request') {
          await this.fail('unexpected-frame', new Error(`${frame.message.type} is downlink-only`))
          return
        }
        this.dispatchRpc(frame.message)
        return
      case 'stream/open':
        await this.openStream(frame)
        return
      case 'stream/close':
        await this.closeStream(frame.streamId)
        return
      case 'control/shutdown':
        await this.shutdown()
        return
      case 'control/hello':
      case 'control/ready':
      case 'control/error':
      case 'control/shutdown-complete':
      case 'stream/opened':
      case 'stream/frame':
      case 'stream/end':
      case 'stream/error':
        await this.fail('unexpected-frame', new Error(`${frame.type} is not accepted from the extension`))
    }
  }

  private dispatchRpc(
    message: Extract<Extract<VsCodeCarrierFrame, { type: 'rpc/message' }>['message'], { type: 'client-request' }>,
  ): void {
    const abort = new AbortController()
    const entry: ActiveRpc = { abort }
    this.activeRpcs.add(entry)
    const run = this.acceptRpc(message, abort.signal)
      .catch(async (error: unknown) => {
        if (!this.isReady()) return
        try {
          await this.fail('gateway-failure', error)
        } catch {
          // `fail()` already transitioned to closed and invoked `options.close()` in its `finally`;
          // a second send rejection on an already-failed carrier must not escape the detached task.
        }
      })
      .finally(() => {
        this.activeRpcs.delete(entry)
      })
    void run
  }

  private async acceptRpc(
    message: Extract<Extract<VsCodeCarrierFrame, { type: 'rpc/message' }>['message'], { type: 'client-request' }>,
    signal: AbortSignal,
  ): Promise<void> {
    const endpoint = rpcEndpointPath(message.method)
    const response = await this.fetchHandler.fetch(new Request(new URL(`/api/${endpoint}`, INTERNAL_BASE), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
      signal,
    }))
    if (!this.isReady()) {
      void response.body?.cancel().catch(() => {
        // Discarding an unread body after close cannot change gateway state.
      })
      return
    }
    const result = response.ok
      ? serverResponseSchema.parse(await response.json())
      : await rpcFailureResponse(message.rpcId, response, message.method)
    if (!this.isReady()) return
    await this.options.send({ type: 'rpc/message', message: result })
  }

  private async openStream(frame: Extract<VsCodeCarrierFrame, { type: 'stream/open' }>): Promise<void> {
    if (this.streams.has(frame.streamId)) {
      await this.options.send({ type: 'stream/error', streamId: frame.streamId, message: 'stream already open' })
      return
    }
    const abort = new AbortController()
    const active: ActiveStream = { abort, promise: Promise.resolve() }
    this.streams.set(frame.streamId, active)
    await this.options.send({ type: 'stream/opened', streamId: frame.streamId })
    const source = await this.options.openStream(frame.endpoint, frame.payload, abort.signal)
    active.promise = this.pumpStream(frame.streamId, active, source)
    void active.promise.catch(() => {})
  }

  private async pumpStream(
    streamId: VsCodeStreamId,
    active: ActiveStream,
    source: AsyncIterable<unknown>,
  ): Promise<void> {
    let failed = false
    try {
      for await (const value of source) {
        if (this.state !== 'ready') return
        await this.options.send({ type: 'stream/frame', streamId, value })
      }
    } catch (error) {
      if (this.state === 'ready' && !active.abort.signal.aborted) {
        failed = true
        await this.options.send({
          type: 'stream/error',
          streamId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      this.streams.delete(streamId)
    }
    if (!failed && this.state === 'ready') {
      await this.options.send({ type: 'stream/end', streamId })
    }
  }

  private async closeStream(streamId: VsCodeStreamId): Promise<void> {
    const active = this.streams.get(streamId)
    if (active === undefined) {
      await this.options.send({ type: 'stream/error', streamId, message: 'stream is not open' })
      return
    }
    active.abort.abort()
  }

  private async shutdown(): Promise<void> {
    this.state = 'closing'
    this.abortRpcs()
    await this.stopStreams()
    await this.graphUpdates
    await this.options.send({ type: 'control/shutdown-complete' })
    this.state = 'closed'
    this.options.close()
  }

  private async fail(code: string, error: unknown): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') return
    this.state = 'closing'
    this.abortRpcs()
    await this.stopStreams()
    await this.graphUpdates
    const message = error instanceof Error ? error.message : String(error)
    try {
      await this.options.send({ type: 'control/error', code, message })
    } finally {
      this.state = 'closed'
      this.options.close()
    }
  }

  private isReady(): boolean {
    return this.state === 'ready'
  }

  private abortRpcs(): void {
    for (const active of this.activeRpcs) active.abort.abort()
    this.activeRpcs.clear()
  }

  private async stopStreams(): Promise<void> {
    this.detachGraph?.()
    this.detachGraph = undefined
    const active = [...this.streams.values()]
    for (const stream of active) stream.abort.abort()
    await Promise.allSettled(active.map(stream => stream.promise))
    this.streams.clear()
  }
}

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { openSync, closeSync } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  ASSIST_MAX_FRAME_PAYLOAD_BYTES,
  ASSIST_READY_FRAME_SIZE,
  computeChannelAuthDigest,
  decodeReadyFrame,
  encodeMessageFrame,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import type { AssistHelperBridge, DesktopAssistRuntime } from '../src/assist-service.ts'

/**
 * Virtual full-duplex socketpair registry used strictly for deterministic in-process
 * unit tests of `createAsyncSocketHelperBridge` on synthetic FDs >= 90000; all real
 * OS FDs pass straight through to the real `node:net.Socket` constructor.
 */
interface VirtualPair {
  readonly workerEnd: Duplex
  readonly helperEnd: Duplex
}

const virtualSocketRegistry = new Map<number, Duplex>()
let nextVirtualFd = 90_000

function createVirtualSocketPair(): { readonly fd: number; readonly helperEnd: Duplex } {
  const fd = nextVirtualFd
  nextVirtualFd += 1

  const workerEnd = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!helperEnd.destroyed) {
        helperEnd.push(Buffer.from(chunk))
      }
      callback()
    },
    final(callback) {
      if (!helperEnd.destroyed) helperEnd.push(null)
      callback()
    },
  })
  const helperEnd = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!workerEnd.destroyed) {
        workerEnd.push(Buffer.from(chunk))
      }
      callback()
    },
    final(callback) {
      if (!workerEnd.destroyed) workerEnd.push(null)
      callback()
    },
  })

  virtualSocketRegistry.set(fd, workerEnd)
  const pair: VirtualPair = { workerEnd, helperEnd }
  return { fd, helperEnd: pair.helperEnd }
}

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  class InterceptableSocket extends actual.Socket {
    constructor(options?: ConstructorParameters<typeof actual.Socket>[0]) {
      if (options !== undefined && typeof options.fd === 'number' && virtualSocketRegistry.has(options.fd)) {
        const stream = virtualSocketRegistry.get(options.fd)!
        virtualSocketRegistry.delete(options.fd)
        return stream as never
      }
      super(options)
    }
  }
  return {
    ...actual,
    Socket: InterceptableSocket,
  }
})

import {
  buildAssistToolSchemas,
  callHelperJson,
  createAsyncSocketHelperBridge,
  createSocketHelperBridge,
  performWorkerChannelHandshake,
  runSealedAssistWorkerSession,
  sendHelperShutdown,
} from '../src/assist-worker.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-worker-replay-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const workerSourcePath = fileURLToPath(new URL('../src/assist-worker.ts', import.meta.url))

describe('assist-worker synchronous framing, handshake, socket bridge, and tool schemas', () => {
  it('builds exact mode-scoped tool schemas for guide and edit modes', () => {
    const guideSchemas = buildAssistToolSchemas('guide')
    expect(guideSchemas.map(s => s.name)).toEqual(['observe_app', 'point_to_control'])

    const editSchemas = buildAssistToolSchemas('edit')
    expect(editSchemas.map(s => s.name)).toEqual(['observe_app', 'point_to_control', 'propose_edit'])
  })

  it('performs READY-before-secret channel handshake and rejects short secret, wrong frame type, and digest mismatch', async () => {
    const dir = await makeTempDir()
    const secret = randomBytes(32)
    const digest = computeChannelAuthDigest(secret)

    /* 1. Happy path handshake. */
    const secretPath = join(dir, 'secret.bin')
    await writeFile(secretPath, secret)
    const ticketJson = Buffer.from(JSON.stringify({
      type: 'launch_ticket',
      ticketId: 't-hs-1',
      channelAuthDigest: digest,
    }), 'utf8')
    const helperSeq = new MonotonicChannelSequencer(1n, 2n)
    const ticketFrame = helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, ticketJson)
    const sockPath = join(dir, 'sock-ok.bin')
    await writeFile(sockPath, Buffer.concat([Buffer.alloc(ASSIST_READY_FRAME_SIZE), ticketFrame]))

    const sockHandle = await open(sockPath, 'r+')
    cleanups.push(() => sockHandle.close())
    const secretFd = openSync(secretPath, 'r')
    const hs = performWorkerChannelHandshake(sockHandle.fd, secretFd)
    expect(hs.ticketPayload.ticketId).toBe('t-hs-1')

    /* Verify worker actually wrote a valid 32-byte READY frame at offset 0. */
    const writtenReady = Buffer.alloc(ASSIST_READY_FRAME_SIZE)
    await sockHandle.read(writtenReady, 0, ASSIST_READY_FRAME_SIZE, 0)
    expect(decodeReadyFrame(writtenReady)).toEqual({ protocolVersion: 1, seq: 1n, flags: 0 })

    /* 2. Short secret pipe (< 32 bytes) -> rejected. */
    const shortSecret = join(dir, 'secret-short.bin')
    await writeFile(shortSecret, Buffer.alloc(10))
    const sockShort = join(dir, 'sock-short.bin')
    await writeFile(sockShort, Buffer.alloc(ASSIST_READY_FRAME_SIZE))
    const hShort = await open(sockShort, 'r+')
    cleanups.push(() => hShort.close())
    expect(() => performWorkerChannelHandshake(hShort.fd, openSync(shortSecret, 'r')))
      .toThrow(/secret pipe closed before 32 bytes/)

    /* 3. Non-JSON first frame (HEARTBEAT) -> rejected. */
    const sockHb = join(dir, 'sock-hb.bin')
    const hbFrame = new MonotonicChannelSequencer(1n, 2n).encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.alloc(0))
    await writeFile(sockHb, Buffer.concat([Buffer.alloc(ASSIST_READY_FRAME_SIZE), hbFrame]))
    const hHb = await open(sockHb, 'r+')
    cleanups.push(() => hHb.close())
    expect(() => performWorkerChannelHandshake(hHb.fd, openSync(secretPath, 'r')))
      .toThrow(/expected JSON launch ticket frame/)

    /* 4. channelAuthDigest mismatch -> rejected. */
    const sockBadDigest = join(dir, 'sock-bad-digest.bin')
    const badFrame = new MonotonicChannelSequencer(1n, 2n).encodeNext(
      ASSIST_FRAME_TYPE_JSON,
      Buffer.from(JSON.stringify({ type: 'launch_ticket', channelAuthDigest: 'wrong' }), 'utf8'),
    )
    await writeFile(sockBadDigest, Buffer.concat([Buffer.alloc(ASSIST_READY_FRAME_SIZE), badFrame]))
    const hBad = await open(sockBadDigest, 'r+')
    cleanups.push(() => hBad.close())
    expect(() => performWorkerChannelHandshake(hBad.fd, openSync(secretPath, 'r')))
      .toThrow(/channelAuthDigest mismatch/)

    /* 5. Unexpected EOF on socket -> rejected. */
    const sockEof = join(dir, 'sock-eof.bin')
    await writeFile(sockEof, Buffer.alloc(ASSIST_READY_FRAME_SIZE))
    const hEof = await open(sockEof, 'r+')
    cleanups.push(() => hEof.close())
    expect(() => performWorkerChannelHandshake(hEof.fd, openSync(secretPath, 'r')))
      .toThrow(/unexpected EOF/)
  })

  it('exercises callHelperJson, sendHelperShutdown, and createSocketHelperBridge across valid and malformed replies', async () => {
    const dir = await makeTempDir()

    /* Helper for one request/reply round trip over a seekable file descriptor. */
    const runSingleCall = async (
      req: Record<string, unknown>,
      replyPayload: Buffer,
      replyType = ASSIST_FRAME_TYPE_JSON,
    ): Promise<Record<string, unknown>> => {
      const workerSeq = new MonotonicChannelSequencer(2n, 1n)
      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      const reqLen = new MonotonicChannelSequencer(2n, 1n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(req), 'utf8')).length
      const replyFrame = helperSeq.encodeNext(replyType, replyPayload)
      const f = join(dir, `call-${String(Math.random()).slice(2)}.bin`)
      await writeFile(f, Buffer.concat([Buffer.alloc(reqLen), replyFrame]))
      const handle = await open(f, 'r+')
      try {
        return callHelperJson(handle.fd, workerSeq, req)
      } finally {
        await handle.close()
      }
    }

    expect(await runSingleCall({ op: 'ping' }, Buffer.from(JSON.stringify({ ok: true, pong: 1 }))))
      .toEqual({ ok: true, pong: 1 })
    await expect(runSingleCall({ op: 'ping' }, Buffer.from('[1,2,3]'))).rejects.toThrow(/must be a JSON object/)

    /* sendHelperShutdown encodes a valid SHUTDOWN frame. */
    const sdPath = join(dir, 'shutdown-out.bin')
    await writeFile(sdPath, Buffer.alloc(0))
    const sdFd = openSync(sdPath, 'r+')
    try {
      sendHelperShutdown(sdFd, new MonotonicChannelSequencer(2n, 1n))
    } finally {
      closeSync(sdFd)
    }

    /* createSocketHelperBridge: observeApp, pointToControl, and proposeEdit (valid + contradictory + invalid). */
    const makeBridgeForReply = async (
      expectedReq: Record<string, unknown>,
      replyObj: Record<string, unknown>,
    ) => {
      const reqLen = new MonotonicChannelSequencer(2n, 1n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(expectedReq), 'utf8')).length
      const replyFrame = new MonotonicChannelSequencer(1n, 2n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(replyObj), 'utf8'))
      const f = join(dir, `sync-bridge-${String(Math.random()).slice(2)}.bin`)
      await writeFile(f, Buffer.concat([Buffer.alloc(reqLen), replyFrame]))
      const handle = await open(f, 'r+')
      cleanups.push(() => handle.close())
      return createSocketHelperBridge(handle.fd, new MonotonicChannelSequencer(2n, 1n))
    }

    const obsBridge = await makeBridgeForReply({ op: 'observe_app' }, {
      ok: true,
      revocationSeq: 4,
      secureReadsAttempted: 0,
      windows: [],
      error: 'none',
    })
    expect(await obsBridge.observeApp(1)).toMatchObject({ ok: true, revocationSeq: 4, error: 'none' })

    const ptReq = { op: 'point_to_control', windowIndex: 0, controlIdentifier: 'id', controlTitle: 't', label: 'l' }
    const ptBridge = await makeBridgeForReply(ptReq, { ok: true, fallbackToText: false, detail: 'drawn' })
    expect(await ptBridge.pointToControl({ windowIndex: 0, controlIdentifier: 'id', controlTitle: 't', label: 'l' }))
      .toEqual({ ok: true, fallbackToText: false, detail: 'drawn' })

    const editInput = {
      targetPid: 1,
      windowIndex: 0,
      expectedWindowTitle: 'W',
      expectedDocument: 'D',
      controlIdentifier: 'id',
      controlTitle: 't',
      expectedPrevSha256: 'abc',
      newValue: 'v',
      expectedRevocationSeq: 1,
    }
    const wireEditReq = {
      op: 'propose_edit',
      controlIdentifier: editInput.controlIdentifier,
      controlTitle: editInput.controlTitle,
      windowIndex: editInput.windowIndex,
      expectedWindowTitle: editInput.expectedWindowTitle,
      expectedDocument: editInput.expectedDocument,
      expectedPrevSha256: editInput.expectedPrevSha256,
      newValue: editInput.newValue,
      expectedRevocationSeq: editInput.expectedRevocationSeq,
    }
    const okEditBridge = await makeBridgeForReply(wireEditReq, { ok: true, outcome: 5, detail: 'verified' })
    expect(await okEditBridge.proposeEdit(editInput)).toEqual({ outcome: 'verified', detail: 'verified' })

    const contraBridge = await makeBridgeForReply(wireEditReq, { ok: false, outcome: 5, detail: '' })
    expect(await contraBridge.proposeEdit(editInput)).toEqual({
      outcome: 'ax-error',
      detail: 'malformed or contradictory helper edit reply',
    })
  })
})

describe('assist-worker createAsyncSocketHelperBridge protocol, heartbeats, control events, and error paths', () => {
  it('handles observeApp, pointToControl, all 10 native edit outcomes, control_event, heartbeats, split chunks, and Stop ACK', async () => {
    const { fd, helperEnd } = createVirtualSocketPair()
    const workerSeq = new MonotonicChannelSequencer(2n, 1n)
    const helperSeq = new MonotonicChannelSequencer(1n, 2n)

    const controlEvents: Array<{ action: string; revSeq?: number }> = []
    let shutdownCalls = 0

    const bridge = createAsyncSocketHelperBridge(
      fd,
      workerSeq,
      () => { shutdownCalls += 1 },
      {
        mode: 'edit',
        heartbeatIntervalMs: 50,
        onControlEvent: (action, revSeq) => {
          controlEvents.push({ action, ...(revSeq === undefined ? {} : { revSeq }) })
        },
      },
    )
    cleanups.push(async () => { bridge.close(); helperEnd.destroy() })

    let helperRx: Buffer = Buffer.alloc(0)
    const receivedFrames: Array<{ frameType: number; payload: Buffer }> = []
    const frameWaiters: Array<(frame: { frameType: number; payload: Buffer }) => void> = []

    const drainHelperRx = (): void => {
      while (helperRx.length >= ASSIST_FRAME_HEADER_SIZE) {
        const len = helperRx.readUInt32BE(14)
        if (helperRx.length < ASSIST_FRAME_HEADER_SIZE + len) return
        const meta = helperSeq.acceptHeader(helperRx.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        const payload = helperRx.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len)
        helperRx = helperRx.subarray(ASSIST_FRAME_HEADER_SIZE + len)
        if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) continue
        const frame = { frameType: meta.frameType, payload }
        const waiter = frameWaiters.shift()
        if (waiter !== undefined) waiter(frame)
        else receivedFrames.push(frame)
      }
    }
    helperEnd.on('data', (chunk: Buffer) => {
      helperRx = Buffer.concat([helperRx, chunk])
      drainHelperRx()
    })

    const nextWorkerFrame = (): Promise<{ frameType: number; payload: Buffer }> => {
      const queued = receivedFrames.shift()
      if (queued !== undefined) return Promise.resolve(queued)
      return new Promise((resolveFrame) => {
        frameWaiters.push(resolveFrame)
      })
    }

    const sendFromHelper = (frameType: number, obj: unknown, split = false): void => {
      const payload = obj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(obj), 'utf8')
      const frame = helperSeq.encodeNext(frameType, payload)
      if (split) {
        helperEnd.write(frame.subarray(0, 7))
        helperEnd.write(frame.subarray(7, ASSIST_FRAME_HEADER_SIZE + 2))
        helperEnd.write(frame.subarray(ASSIST_FRAME_HEADER_SIZE + 2))
      } else {
        helperEnd.write(frame)
      }
    }

    /* 1. notifyWorkerReady + split frame reassembly. */
    const readyP = bridge.notifyWorkerReady('sess-async-1')
    const readyReq = await nextWorkerFrame()
    const readyParsed = JSON.parse(readyReq.payload.toString('utf8')) as Record<string, unknown>
    expect(readyParsed).toMatchObject({ op: 'worker_ready', sessionId: 'sess-async-1' })
    expect(typeof readyParsed.requestId).toBe('number')
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: true }, true)
    await readyP

    /* 2. Concurrent request refusal while one request is in flight. */
    const obsP = bridge.observeApp(123)
    await expect(bridge.observeApp(123)).rejects.toThrow(/concurrent helper JSON requests are forbidden/)
    await nextWorkerFrame()
    /* Deliver interleaved heartbeat_ack (pausedFlag) + control_events (valid + invalid seq) before JSON reply! */
    sendFromHelper(ASSIST_FRAME_TYPE_HEARTBEAT, { stopFlag: false, tapHealthy: true, pausedFlag: true, revocationSeq: 2 })
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { type: 'control_event', action: 'takeover' })
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { type: 'control_event', action: 'next' }) // ignored (no valid seq)
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { type: 'control_event', action: 'next', revocationSeq: 3 })
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { type: 'control_event', action: 'resume', revocationSeq: 4 })
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: true, revocationSeq: 4, secureReadsAttempted: 0, windows: [], error: 'none' })
    expect(await obsP).toMatchObject({ ok: true, revocationSeq: 4, error: 'none' })
    expect(controlEvents).toEqual([
      { action: 'takeover', revSeq: 2 },
      { action: 'takeover' },
      { action: 'next', revSeq: 3 },
      { action: 'resume', revSeq: 4 },
    ])

    /* 3. pointToControl. */
    const ptP = bridge.pointToControl({ windowIndex: 0, controlIdentifier: 'c1', controlTitle: 'T', label: 'L' })
    await nextWorkerFrame()
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: true, fallbackToText: false, detail: 'ok' })
    expect(await ptP).toEqual({ ok: true, fallbackToText: false, detail: 'ok' })

    /* 4. Every native edit outcome code 0..9 + contradictory outcome=5/ok=false. */
    const expectedOutcomes = [
      'refused-before-submission',
      'refused-focused',
      'refused-quiet-period',
      'refused-value-changed',
      'refused-revoked',
      'verified',
      'readback-mismatch',
      'readback-timeout',
      'revoked-after-submission',
      'ax-error',
    ] as const
    const editArgs = {
      targetPid: 1,
      windowIndex: 0,
      expectedWindowTitle: 'W',
      expectedDocument: 'D',
      controlIdentifier: 'c1',
      controlTitle: 'T',
      expectedPrevSha256: 'abc',
      newValue: 'val',
      expectedRevocationSeq: 4,
    }
    for (let code = 0; code <= 9; code += 1) {
      const p = bridge.proposeEdit(editArgs)
      await nextWorkerFrame()
      sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: code === 5, outcome: code, detail: `code-${String(code)}` })
      expect(await p).toEqual({ outcome: expectedOutcomes[code], detail: `code-${String(code)}` })
    }
    const contraP = bridge.proposeEdit(editArgs)
    await nextWorkerFrame()
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: false, outcome: 5, detail: 'contradiction' })
    expect(await contraP).toEqual({ outcome: 'ax-error', detail: 'contradiction' })

    /* 5. Non-object JSON reply and malformed JSON reply reject cleanly without closing bridge. */
    const arrP = bridge.observeApp(1)
    await nextWorkerFrame()
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, [1, 2])
    await expect(arrP).rejects.toThrow(/must be a JSON object/)

    const badJsonP = bridge.observeApp(1)
    await nextWorkerFrame()
    helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{bad-json', 'utf8')))
    await expect(badJsonP).rejects.toThrow()

    /* Allow at least one periodic heartbeat timer tick (50ms) to emit a HEARTBEAT frame. */
    await new Promise<void>((r) => { setTimeout(r, 70) })

    /* 6. Stale Stop ACK rejected, then valid Stop ACK accepted! */
    const staleStopP = bridge.sendStopAndAwaitAck(500, 5)
    await nextWorkerFrame()
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: true, revocationSeq: 5 })
    await expect(staleStopP).rejects.toThrow(/stale or invalid Stop ACK/)

    const okStopP = bridge.sendStopAndAwaitAck(500, 5)
    await nextWorkerFrame()
    sendFromHelper(ASSIST_FRAME_TYPE_JSON, { ok: true, revocationSeq: 6 })
    expect(await okStopP).toEqual({ ok: true, revocationSeq: 6 })

    /* 7. Stop ACK timeout. */
    const timeoutStopP = bridge.sendStopAndAwaitAck(50, 6)
    await nextWorkerFrame()
    await expect(timeoutStopP).rejects.toThrow(/timed out/)

    expect(shutdownCalls).toBe(0)
    bridge.close()
    await expect(bridge.observeApp(1)).rejects.toThrow(/helper channel is closed/)

    /* 8. Stop ACK rejects cleanly when helper closes the socket mid-wait. */
    const pairClose = createVirtualSocketPair()
    const closeBridge = createAsyncSocketHelperBridge(pairClose.fd, new MonotonicChannelSequencer(2n, 1n))
    const closeStopP = closeBridge.sendStopAndAwaitAck(500, 1)
    pairClose.helperEnd.end()
    await expect(closeStopP).rejects.toThrow(/socket closed/)
    closeBridge.close()
    pairClose.helperEnd.destroy()
  })

  it('fails closed on shutdown frame, stopFlag, tapHealthy=false, malformed heartbeat, oversized frame, bad sequence, and socket EOF', async () => {
    const cases: Array<{
      readonly name: string
      readonly trigger: (helperEnd: Duplex, helperSeq: MonotonicChannelSequencer) => void
    }> = [
      {
        name: 'shutdown frame',
        trigger: (h, s) => { h.write(s.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))) },
      },
      {
        name: 'heartbeat stopFlag',
        trigger: (h, s) => { h.write(s.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify({ stopFlag: true })))) },
      },
      {
        name: 'heartbeat tapHealthy=false in edit mode',
        trigger: (h, s) => { h.write(s.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify({ tapHealthy: false })))) },
      },
      {
        name: 'malformed heartbeat JSON',
        trigger: (h, s) => { h.write(s.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from('{bad'))) },
      },
      {
        name: 'oversized payload length',
        trigger: (h) => {
          const hdr = Buffer.alloc(ASSIST_FRAME_HEADER_SIZE)
          hdr.write('OCFR', 0, 'ascii')
          hdr.writeBigUInt64BE(1n, 4)
          hdr.writeUInt16BE(ASSIST_FRAME_TYPE_JSON, 12)
          hdr.writeUInt32BE(ASSIST_MAX_FRAME_PAYLOAD_BYTES + 1, 14)
          h.write(hdr)
        },
      },
      {
        name: 'bad sequence number',
        trigger: (h) => { h.write(encodeMessageFrame(99n, ASSIST_FRAME_TYPE_JSON, Buffer.from('{}'))) },
      },
      {
        name: 'socket EOF',
        trigger: (h) => { h.end() },
      },
    ]

    for (const tc of cases) {
      const { fd, helperEnd } = createVirtualSocketPair()
      let shutDown = false
      const bridge = createAsyncSocketHelperBridge(
        fd,
        new MonotonicChannelSequencer(2n, 1n),
        () => { shutDown = true },
        { mode: 'edit' },
      )
      const pending = bridge.observeApp(1)
      tc.trigger(helperEnd, new MonotonicChannelSequencer(1n, 2n))
      await expect(pending, tc.name).rejects.toThrow()
      expect(shutDown, tc.name).toBe(true)
      bridge.close()
      helperEnd.destroy()
    }
  })
})

describe('assist-worker pause expiry, cancellation, and real supervised subprocess lifecycle', () => {
  it('expires paused lease cleanly after pausedLeaseTimeoutMs and handles external termination while paused', async () => {
    const home = await makeTempDir()
    await writeFile(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: test-key\n`, { mode: 0o600 })
    await writeFile(join(home, '.anonymous-user-id'), `${VALID_ANON_ID}\n`)

    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
        res.setHeader('content-type', 'text/event-stream')
        const events = [
          { type: 'message_start', message: { id: 'msg_p1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_p1', name: 'point_to_control', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: ref, instruction: 'Look' }) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
          { type: 'message_stop' },
        ]
        res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      })
    })
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(() => new Promise<void>((r) => { httpServer.close(() => { r() }) }))
    const port = (httpServer.address() as { port: number }).port
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      pausedLeaseTimeoutMs: 60,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})

    /* 1. Pause expires at pausedLeaseTimeoutMs (60ms) -> terminates cleanly without auto-resume. */
    let rt1: DesktopAssistRuntime | undefined
    const helper1: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Win',
            document: 'doc',
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'f1',
              staticLabel: 'Dept',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: true,
            }],
          }],
        }
      },
      async pointToControl() {
        rt1?.revokeAndPause(2)
        return { ok: true, fallbackToText: true, detail: 'paused' }
      },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: 'guide' } },
    }
    const res1 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-pause-expire',
      policy,
      ticket: {
        ticketId: 't-pause-expire',
        issuedAtMs: Date.now(),
        taskText: 'Guide me',
        taskTextDigest: createHash('sha256').update('Guide me', 'utf8').digest('hex'),
        targetPid: 1,
        targetBundleId: 'dev.app',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'App',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'd',
      },
      helper: helper1,
      onRuntimeReady: (rt) => { rt1 = rt },
    })
    expect(res1.ok).toBe(false)
    expect(res1.outcome).toBe('aborted')

    /* 2. External termination arrives while paused -> exits wait loop immediately without waiting for timeout. */
    let rt2: DesktopAssistRuntime | undefined
    const helper2: AssistHelperBridge = {
      ...helper1,
      async pointToControl() {
        rt2?.revokeAndPause(2)
        setTimeout(() => { rt2?.revokeAndTerminate({ markTeardownConfirmed: false }) }, 20)
        return { ok: true, fallbackToText: true, detail: 'paused' }
      },
    }
    const res2 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-pause-stop',
      policy: { ...policy, pausedLeaseTimeoutMs: 5_000 },
      ticket: {
        ticketId: 't-pause-stop',
        issuedAtMs: Date.now(),
        taskText: 'Guide me',
        taskTextDigest: createHash('sha256').update('Guide me', 'utf8').digest('hex'),
        targetPid: 1,
        targetBundleId: 'dev.app',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'App',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'd',
      },
      helper: helper2,
      onRuntimeReady: (rt) => { rt2 = rt },
    })
    expect(res2.ok).toBe(false)
    expect(res2.outcome).toBe('aborted')

    /* 3. Missing credentials throws out of runSealedAssistWorkerSession and disposes cleanly. */
    const emptyHome = await makeTempDir()
    await expect(runSealedAssistWorkerSession({
      dshHome: emptyHome,
      sessionId: 'sess-missing-cred',
      policy,
      ticket: {
        ticketId: 't-missing-cred',
        issuedAtMs: Date.now(),
        taskText: 'Guide me',
        taskTextDigest: createHash('sha256').update('Guide me', 'utf8').digest('hex'),
        targetPid: 1,
        targetBundleId: 'dev.app',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'App',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'd',
      },
      helper: helper1,
    })).rejects.toThrow(/missing or unreadable|missing or empty/)
  })

  it('refuses direct launch without inherited FDs and completes a real OS socketpair+secret-pipe supervised child run', async () => {
    const home = await makeTempDir()
    await writeFile(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: child-key\n`, { mode: 0o600 })
    await writeFile(join(home, '.anonymous-user-id'), `${VALID_ANON_ID}\n`)

    const tsxHook = import.meta.resolve('tsx/esm')

    /* 1. Direct launch without inherited FDs exits 2 immediately. */
    const direct = spawn(process.execPath, ['--import', tsxHook, workerSourcePath], {
      env: { PATH: process.env.PATH, DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let directStderr = ''
    direct.stderr.on('data', (c: Buffer) => { directStderr += c.toString('utf8') })
    const [directCode] = await once(direct, 'exit') as [number | null]
    expect(directCode).toBe(2)
    expect(directStderr).toContain('requires inherited socket and secret FDs')

    /* 2. Real supervised child run over OS stdio[3] socketpair + stdio[4] one-time secret pipe. */
    const httpServer = createServer((_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      const events = [
        { type: 'message_start', message: { id: 'msg_sub_1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Supervised child completed.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]
      res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
    })
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(() => new Promise<void>((r) => { httpServer.close(() => { r() }) }))
    const port = (httpServer.address() as { port: number }).port
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const secret = randomBytes(32)
    const authDigest = computeChannelAuthDigest(secret)
    const taskText = 'Show me where the field is.'

    const child = spawn(process.execPath, ['--import', tsxHook, workerSourcePath], {
      env: {
        PATH: process.env.PATH,
        DSH_HOME: home,
        OCTOPUS_ASSIST_SOCKET_FD: '3',
        OCTOPUS_ASSIST_SECRET_FD: '4',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8') })
    child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8') })

    const sockPipe = child.stdio[3]
    const secretPipe = child.stdio[4]
    if (sockPipe === null || sockPipe === undefined || secretPipe === null || secretPipe === undefined
      || !('write' in sockPipe) || !('on' in sockPipe) || !('end' in secretPipe)) {
      throw new Error('missing inherited child pipes')
    }

    const helperSeq = new MonotonicChannelSequencer(1n, 2n)
    const seenChildOps: string[] = []
    let buf: Buffer = Buffer.alloc(0)
    let gotReady = false
    sockPipe.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (!gotReady) {
        if (buf.length < ASSIST_READY_FRAME_SIZE) return
        decodeReadyFrame(buf.subarray(0, ASSIST_READY_FRAME_SIZE))
        buf = buf.subarray(ASSIST_READY_FRAME_SIZE)
        gotReady = true
        /* Write one-time 32-byte secret and close writer, then send launch_ticket over socketpair. */
        secretPipe.end(secret)
        const ticketFrame = helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({
          type: 'launch_ticket',
          ticketId: 'sub-ticket-1',
          issuedAtMs: Date.now(),
          endpointUrl,
          providerId: route.providerId,
          modelId: route.modelId,
          adapterId: route.adapterId,
          credentialRef: route.credentialRef,
          routeDigest: route.routeDigest,
          taskText,
          taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
          channelAuthDigest: authDigest,
          targetPid: 4242,
          targetStartTimeMs: 1000,
          targetBundleId: 'dev.octopus.fixture',
          targetSigningTeam: 'adhoc',
          targetVersion: '1.0',
          appName: 'Child Fixture',
          mode: 'guide',
          imagePolicy: 'text-only',
          observerHealthy: true,
        }), 'utf8'))
        sockPipe.write(ticketFrame)
      }
      while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
        const payloadLen = buf.readUInt32BE(14)
        if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
        const meta = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
        buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
        if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
          const hbAck = Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }))
          sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, hbAck))
          continue
        }
        if (meta.frameType === ASSIST_FRAME_TYPE_JSON) {
          const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          if (typeof msg.op === 'string') seenChildOps.push(msg.op)
          if (msg.op === 'worker_ready' || msg.op === 'worker_result') {
            sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: true }))))
          } else if (msg.op === 'observe_app') {
            sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({
              ok: true,
              revocationSeq: 1,
              secureReadsAttempted: 0,
              windows: [],
            }))))
          } else if (msg.op === 'stop') {
            sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: true, revocationSeq: 2 }))))
          }
        }
      }
    })

    const [exitCode] = await once(child, 'exit') as [number | null]
    expect(exitCode, stderr).toBe(0)
    expect(seenChildOps).toEqual(['worker_ready', 'observe_app', 'worker_result', 'stop'])
    const parsedOut = JSON.parse(stdout.trim()) as { ok: boolean; text: string; sessionId: string }
    expect(parsedOut.ok).toBe(true)
    expect(parsedOut.text).toBe('Supervised child completed.')
    expect(parsedOut.sessionId).toBe('sess_sub-ticket-1')

    /* 3. Silent peer failing to acknowledge worker_result bounds wait and exits non-zero cleanly (never hangs 30s!). */
    const silentChild = spawn(process.execPath, ['--import', tsxHook, workerSourcePath], {
      env: {
        PATH: process.env.PATH,
        DSH_HOME: home,
        OCTOPUS_ASSIST_SOCKET_FD: '3',
        OCTOPUS_ASSIST_SECRET_FD: '4',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    let silentOut = ''
    silentChild.stdout?.on('data', (c: Buffer) => { silentOut += c.toString('utf8') })
    const sSock = silentChild.stdio[3]
    const sSec = silentChild.stdio[4]
    if (sSock && sSec && 'write' in sSock && 'on' in sSock && 'end' in sSec) {
      const sSeq = new MonotonicChannelSequencer(1n, 2n)
      let sBuf: Buffer = Buffer.alloc(0)
      let sReady = false
      const sSecret = randomBytes(32)
      sSock.on('data', (chunk: Buffer) => {
        sBuf = Buffer.concat([sBuf, chunk])
        if (!sReady) {
          if (sBuf.length < ASSIST_READY_FRAME_SIZE) return
          decodeReadyFrame(sBuf.subarray(0, ASSIST_READY_FRAME_SIZE))
          sBuf = sBuf.subarray(ASSIST_READY_FRAME_SIZE)
          sReady = true
          sSec.end(sSecret)
          sSock.write(sSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({
            type: 'launch_ticket',
            ticketId: 'sub-ticket-silent',
            issuedAtMs: Date.now(),
            endpointUrl,
            providerId: route.providerId,
            modelId: route.modelId,
            adapterId: route.adapterId,
            credentialRef: route.credentialRef,
            routeDigest: route.routeDigest,
            taskText,
            taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
            channelAuthDigest: computeChannelAuthDigest(sSecret),
            targetPid: 4242,
            targetStartTimeMs: 1000,
            targetBundleId: 'dev.octopus.fixture',
            targetSigningTeam: 'adhoc',
            targetVersion: '1.0',
            appName: 'Silent Peer Fixture',
            mode: 'guide',
            imagePolicy: 'text-only',
            observerHealthy: true,
            shutdownGraceMs: 150,
          }), 'utf8')))
        }
        while (sBuf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const pLen = sBuf.readUInt32BE(14)
          if (sBuf.length < ASSIST_FRAME_HEADER_SIZE + pLen) return
          const meta = sSeq.acceptHeader(sBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const payload = sBuf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + pLen)
          sBuf = sBuf.subarray(ASSIST_FRAME_HEADER_SIZE + pLen)
          if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
            sSock.write(sSeq.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }))))
            continue
          }
          if (meta.frameType === ASSIST_FRAME_TYPE_JSON) {
            const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
            if (msg.op === 'worker_ready') {
              sSock.write(sSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: true }))))
            } else if (msg.op === 'observe_app') {
              sSock.write(sSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({
                ok: true,
                revocationSeq: 1,
                secureReadsAttempted: 0,
                windows: [],
              }))))
            }
            /* Intentionally drop worker_result reply to test bounded timeout! */
          }
        }
      })
    }
    const tSilent = performance.now()
    const [silentCode] = await once(silentChild, 'exit') as [number | null]
    expect(performance.now() - tSilent).toBeLessThan(10_000)
    expect(silentCode).toBe(1)
    const parsedSilent = JSON.parse(silentOut.trim()) as { ok: boolean; outcome: string; error?: string }
    expect(parsedSilent.ok).toBe(false)
    expect(parsedSilent.outcome).toBe('error')
    expect(parsedSilent.error).toMatch(/timed out/i)
  }, 30_000)
})

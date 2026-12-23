/**
 * Focused deterministic in-process tests for protocol/bridge edge cases and
 * `runSealedAssistWorkerSession` revocation, pause/resume, flush-failure, and
 * unresolved-edit regressions in `src/assist-worker.ts`.
 * Guarded against unintended `process.exit`, `process.kill`, and `child_process` calls.
 */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { openSync } from 'node:fs'
import { chmod, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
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
  ASSIST_READY_FRAME_SIZE,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import type { AssistHelperBridge, AssistLaunchTicket, DesktopAssistRuntime } from '../src/assist-service.ts'

const fsGuard = vi.hoisted(() => ({
  forceShortWriteOnce: false,
  forceEmptyReaddirOnce: false,
  forceThrowReaddirStrOnce: false,
  forceZeroStatOnce: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      if (fsGuard.forceShortWriteOnce) {
        fsGuard.forceShortWriteOnce = false
        return 0
      }
      return actual.writeSync(...args)
    }) as typeof actual.writeSync,
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (fsGuard.forceThrowReaddirStrOnce && typeof args[0] === 'string' && args[0].includes('_no-cwd')) {
        fsGuard.forceThrowReaddirStrOnce = false
        throw 'non-error-readdir-failure'
      }
      if (fsGuard.forceEmptyReaddirOnce && typeof args[0] === 'string' && args[0].includes('_no-cwd')) {
        fsGuard.forceEmptyReaddirOnce = false
        return []
      }
      return actual.readdir(...args)
    }) as typeof actual.readdir,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      const result = await actual.stat(...args)
      if (fsGuard.forceZeroStatOnce && typeof args[0] === 'string' && args[0].includes('_no-cwd')) {
        fsGuard.forceZeroStatOnce = false
        return Object.assign(Object.create(Object.getPrototypeOf(result) as object) as typeof result, result, {
          isFile: () => true,
          size: 0,
        })
      }
      return result
    }) as typeof actual.stat,
  }
})

const virtualSocketRegistry = new Map<number, Duplex>()
let nextVirtualFd = 92_000

function createVirtualSocketPair(options?: {
  readonly writeThrows?: () => unknown
  readonly emitErrorBeforeWriteThrow?: boolean
}): { readonly fd: number; readonly helperEnd: Duplex; readonly workerEnd: Duplex } {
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
  if (options?.writeThrows !== undefined) {
    workerEnd.write = (() => {
      if (options.emitErrorBeforeWriteThrow) {
        workerEnd.emit('error', new Error('sync write EPIPE'))
      }
      throw options.writeThrows!()
    }) as typeof workerEnd.write
  }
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
  return { fd, helperEnd, workerEnd }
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

vi.mock('node:child_process', () => ({
  spawn: () => { throw new Error('assist-worker-events-session safety guard: child_process.spawn is forbidden') },
  spawnSync: () => { throw new Error('assist-worker-events-session safety guard: child_process.spawnSync is forbidden') },
  execFile: () => { throw new Error('assist-worker-events-session safety guard: child_process.execFile is forbidden') },
  execFileSync: () => { throw new Error('assist-worker-events-session safety guard: child_process.execFileSync is forbidden') },
}))

import {
  callHelperJson,
  createAsyncSocketHelperBridge,
  createSocketHelperBridge,
  performWorkerChannelHandshake,
  runSealedAssistWorkerSession,
  sendHelperShutdown,
} from '../src/assist-worker.ts'

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined
let processExitSpy: MockInstance | undefined

beforeEach(() => {
  fsGuard.forceShortWriteOnce = false
  fsGuard.forceEmptyReaddirOnce = false
  fsGuard.forceThrowReaddirStrOnce = false
  fsGuard.forceZeroStatOnce = false
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-worker-events-session safety guard: real process.kill is forbidden')
  })
  processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('assist-worker-events-session safety guard: process.exit must not terminate Vitest host')
  })
})

afterEach(async () => {
  fsGuard.forceShortWriteOnce = false
  fsGuard.forceEmptyReaddirOnce = false
  fsGuard.forceThrowReaddirStrOnce = false
  fsGuard.forceZeroStatOnce = false
  vi.unstubAllEnvs()
  virtualSocketRegistry.clear()
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
    expect(processExitSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processExitSpy?.mockRestore()
    processKillSpy = undefined
    processExitSpy = undefined
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-worker-sess-'))
  await chmod(dir, 0o700)
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeTempHome(): Promise<string> {
  const dir = await makeTempDir()
  const credPath = join(dir, '.credentials.yaml')
  await writeFile(
    credPath,
    `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: synthetic-session-key\n`,
    { mode: 0o600 },
  )
  await chmod(credPath, 0o600)
  const anonPath = join(dir, '.anonymous-user-id')
  await writeFile(anonPath, `${VALID_ANON_ID}\n`, { mode: 0o600 })
  await chmod(anonPath, 0o600)
  return dir
}

function textEvents(text: string): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: 'msg_s', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

function toolUseEvents(name: string, input: Record<string, unknown>, id = 'toolu_s1'): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: `msg_${id}`, model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

async function startMockServer(
  responder: (body: string, callIndex: number) => Promise<Record<string, unknown>[]> | Record<string, unknown>[],
): Promise<{ readonly endpointUrl: string; readonly port: number; readonly getCalls: () => number }> {
  let calls = 0
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => { chunks.push(c) })
    req.on('end', () => {
      calls += 1
      const idx = calls
      const body = Buffer.concat(chunks).toString('utf8')
      void Promise.resolve(responder(body, idx)).then((events) => {
        if (res.writableEnded || res.destroyed) return
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream')
        res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      })
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  cleanups.push(() => new Promise<void>((r) => { srv.close(() => { r() }) }))
  const addr = srv.address()
  if (addr === null || typeof addr === 'string') throw new Error('missing port')
  return {
    port: addr.port,
    endpointUrl: `http://127.0.0.1:${String(addr.port)}/anthropic/v1/messages`,
    getCalls: () => calls,
  }
}

class CustomHeaderSequencer extends MonotonicChannelSequencer {
  constructor(
    private readonly onAccept?: (header: Buffer) => { readonly seq: bigint; readonly frameType: number; readonly payloadLength: number },
    private readonly onEncode?: (frameType: number, payload: Buffer) => Buffer,
  ) {
    super(2n, 1n)
  }

  override acceptHeader(header: Buffer): { readonly seq: bigint; readonly frameType: number; readonly payloadLength: number } {
    if (this.onAccept !== undefined) return this.onAccept(header)
    return super.acceptHeader(header)
  }

  override encodeNext(frameType: number, payload: Buffer): Buffer {
    if (this.onEncode !== undefined) return this.onEncode(frameType, payload)
    return super.encodeNext(frameType, payload)
  }
}

describe('assist-worker synchronous and asynchronous bridge edge cases', () => {
  it('enforces short-write guard, rejects non-object handshake payloads, and exercises all callHelperJson and createSocketHelperBridge edge branches', async () => {
    const dir = await makeTempDir()

    /* 1. writeAllFd short-write guard (n <= 0) throws cleanly. */
    const sdPath = join(dir, 'short-write.bin')
    await writeFile(sdPath, Buffer.alloc(0))
    const sdHandle = await open(sdPath, 'r+')
    cleanups.push(() => sdHandle.close())
    fsGuard.forceShortWriteOnce = true
    expect(() => { sendHelperShutdown(sdHandle.fd, new MonotonicChannelSequencer(2n, 1n)) }).toThrow(/short write/)

    /* 2. performWorkerChannelHandshake rejects non-object JSON launch ticket (array / null). */
    const secret = randomBytes(32)
    const secretPath = join(dir, 'secret.bin')
    await writeFile(secretPath, secret)
    const sockArr = join(dir, 'sock-arr.bin')
    const arrFrame = new MonotonicChannelSequencer(1n, 2n).encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('[1,2]', 'utf8'))
    await writeFile(sockArr, Buffer.concat([Buffer.alloc(ASSIST_READY_FRAME_SIZE), arrFrame]))
    const hArr = await open(sockArr, 'r+')
    cleanups.push(() => hArr.close())
    expect(() => performWorkerChannelHandshake(hArr.fd, openSync(secretPath, 'r')))
      .toThrow(/launch ticket payload must be a JSON object/)

    /* 3. callHelperJson: SHUTDOWN with payload > 0 and == 0, HEARTBEAT with payload > 0 and == 0,
       empty JSON payload (0 bytes), and unexpected frame type via custom sequencer. */
    const runCall = async (
      replyType: number,
      replyPayload: Buffer,
      sequencerOverride?: MonotonicChannelSequencer,
    ): Promise<Record<string, unknown>> => {
      const req = { op: 'ping' }
      const reqLen = new MonotonicChannelSequencer(2n, 1n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(req), 'utf8')).length
      const replyFrame = replyType <= 3
        ? new MonotonicChannelSequencer(1n, 2n).encodeNext(replyType, replyPayload)
        : Buffer.alloc(ASSIST_FRAME_HEADER_SIZE)
      const f = join(dir, `call-edge-${String(Math.random()).slice(2)}.bin`)
      await writeFile(f, Buffer.concat([Buffer.alloc(reqLen), replyFrame]))
      const handle = await open(f, 'r+')
      try {
        return callHelperJson(handle.fd, sequencerOverride ?? new MonotonicChannelSequencer(2n, 1n), req)
      } finally {
        await handle.close()
      }
    }

    await expect(runCall(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.from('reason', 'utf8'))).rejects.toThrow(/received shutdown frame/)
    await expect(runCall(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))).rejects.toThrow(/received shutdown frame/)
    await expect(runCall(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from('{}', 'utf8'))).rejects.toThrow(/unexpected heartbeat frame/)
    await expect(runCall(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.alloc(0))).rejects.toThrow(/unexpected heartbeat frame/)
    await expect(runCall(ASSIST_FRAME_TYPE_JSON, Buffer.alloc(0))).rejects.toThrow()
    await expect(runCall(99, Buffer.alloc(0), new CustomHeaderSequencer(() => ({
      seq: 1n,
      frameType: 99,
      payloadLength: 0,
    })))).rejects.toThrow(/expected JSON reply frame \(got type 99\)/)

    /* 4. createSocketHelperBridge default field fallbacks, optional edit fields, and Error / non-Error rejections. */
    const makeSyncBridge = async (
      expectedReq: Record<string, unknown>,
      replyObj: Record<string, unknown>,
    ) => {
      const reqLen = new MonotonicChannelSequencer(2n, 1n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(expectedReq), 'utf8')).length
      const replyFrame = new MonotonicChannelSequencer(1n, 2n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(replyObj), 'utf8'))
      const f = join(dir, `sync-edge-${String(Math.random()).slice(2)}.bin`)
      await writeFile(f, Buffer.concat([Buffer.alloc(reqLen), replyFrame]))
      const handle = await open(f, 'r+')
      cleanups.push(() => handle.close())
      return createSocketHelperBridge(handle.fd, new MonotonicChannelSequencer(2n, 1n))
    }

    const emptyObsBridge = await makeSyncBridge({ op: 'observe_app' }, { ok: false })
    expect(await emptyObsBridge.observeApp(1)).toEqual({
      ok: false,
      revocationSeq: 0,
      secureReadsAttempted: Number.NaN,
      windows: [],
    })

    const ptReq = { op: 'point_to_control', windowIndex: 0, controlIdentifier: 'c', controlTitle: 't', label: 'l' }
    const fallbackPtBridge = await makeSyncBridge(ptReq, { ok: false })
    expect(await fallbackPtBridge.pointToControl({ windowIndex: 0, controlIdentifier: 'c', controlTitle: 't', label: 'l' }))
      .toEqual({ ok: false, fallbackToText: true, detail: 'text fallback' })

    const editFull = {
      targetPid: 1,
      windowIndex: 0,
      expectedWindowTitle: 'W',
      expectedDocument: 'D',
      controlIdentifier: 'c',
      controlTitle: 't',
      elementToken: 'tok-1',
      expectedEditRevision: 'rev-1',
      expectedPrevSha256: 'sha',
      newValue: 'nv',
      expectedRevocationSeq: 2,
    }
    const wireEditFull = {
      op: 'propose_edit',
      elementToken: 'tok-1',
      expectedEditRevision: 'rev-1',
      controlIdentifier: 'c',
      controlTitle: 't',
      windowIndex: 0,
      expectedWindowTitle: 'W',
      expectedDocument: 'D',
      expectedPrevSha256: 'sha',
      newValue: 'nv',
      expectedRevocationSeq: 2,
    }
    const noDetailValidBridge = await makeSyncBridge(wireEditFull, { ok: true, outcome: 5 })
    expect(await noDetailValidBridge.proposeEdit(editFull)).toEqual({ outcome: 'verified', detail: '' })

    const invalidWithDetailBridge = await makeSyncBridge(wireEditFull, { ok: false, outcome: 99, detail: 'custom-bad' })
    expect(await invalidWithDetailBridge.proposeEdit(editFull)).toEqual({ outcome: 'ax-error', detail: 'custom-bad' })

    /* Error and non-Error throws inside createSocketHelperBridge reject promises cleanly. */
    const errBridge = createSocketHelperBridge(
      sdHandle.fd,
      new CustomHeaderSequencer(undefined, () => { throw new Error('sync-err') }),
    )
    await expect(errBridge.observeApp(1)).rejects.toThrow('sync-err')
    await expect(errBridge.pointToControl({ windowIndex: 0, controlIdentifier: 'c', controlTitle: 't', label: 'l' }))
      .rejects.toThrow('sync-err')
    await expect(errBridge.proposeEdit(editFull)).rejects.toThrow('sync-err')

    const nonErrBridge = createSocketHelperBridge(
      sdHandle.fd,
      new CustomHeaderSequencer(undefined, () => { throw 'raw-sync-str' }),
    )
    await expect(nonErrBridge.observeApp(1)).rejects.toThrow('raw-sync-str')
  })

  it('exercises createAsyncSocketHelperBridge edge branches: socket error, heartbeat variants, unexpected frames, write errors, and notifications', async () => {
    /* 1. Healthy empty + non-empty heartbeat_ack, pausedFlag without seq, non-object heartbeat_ack,
       default field fallbacks, optional proposeEdit fields, notifyWorkerSetupError, notifyWorkerResult rejection, isClosed. */
    const pair1 = createVirtualSocketPair()
    const helperSeq1 = new MonotonicChannelSequencer(1n, 2n)
    const workerSeq1 = new MonotonicChannelSequencer(2n, 1n)
    const controls: Array<{ action: string; revSeq?: number }> = []
    let shutdownCount1 = 0
    const bridge1 = createAsyncSocketHelperBridge(
      pair1.fd,
      workerSeq1,
      () => { shutdownCount1 += 1 },
      {
        mode: 'edit',
        onControlEvent: (action, revSeq) => { controls.push({ action, ...(revSeq === undefined ? {} : { revSeq }) }) },
      },
    )
    cleanups.push(async () => { bridge1.close(); pair1.helperEnd.destroy() })
    expect(bridge1.isClosed()).toBe(false)

    const rxFrames: Array<Record<string, unknown>> = []
    const waiters: Array<(obj: Record<string, unknown>) => void> = []
    let rxBuf: Buffer = Buffer.alloc(0)
    pair1.helperEnd.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk])
      while (rxBuf.length >= ASSIST_FRAME_HEADER_SIZE) {
        const len = rxBuf.readUInt32BE(14)
        if (rxBuf.length < ASSIST_FRAME_HEADER_SIZE + len) return
        const meta = helperSeq1.acceptHeader(rxBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        const payload = rxBuf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len)
        rxBuf = rxBuf.subarray(ASSIST_FRAME_HEADER_SIZE + len)
        if (meta.frameType === ASSIST_FRAME_TYPE_JSON) {
          const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          const w = waiters.shift()
          if (w !== undefined) w(parsed)
          else rxFrames.push(parsed)
        }
      }
    })
    const nextReq = (): Promise<Record<string, unknown>> => {
      const q = rxFrames.shift()
      if (q !== undefined) return Promise.resolve(q)
      return new Promise((r) => { waiters.push(r) })
    }
    const reply = (frameType: number, payload: Buffer): void => {
      pair1.helperEnd.write(helperSeq1.encodeNext(frameType, payload))
    }

    /* Empty heartbeat_ack, healthy non-paused heartbeat_ack, pausedFlag without numeric revocationSeq. */
    reply(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.alloc(0))
    reply(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }), 'utf8'))
    reply(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify({ pausedFlag: true, revocationSeq: 'bad' }), 'utf8'))

    /* observeApp with missing fields -> defaults (never fabricating integer 0 for secureReadsAttempted). */
    const obsP = bridge1.observeApp(1)
    await nextReq()
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: false }), 'utf8'))
    expect(await obsP).toEqual({ ok: false, revocationSeq: 0, secureReadsAttempted: Number.NaN, windows: [] })
    expect(controls).toEqual([{ action: 'takeover' }])

    /* pointToControl with missing detail -> default 'text fallback'. */
    const ptP = bridge1.pointToControl({
      windowIndex: 0,
      controlIdentifier: 'c1',
      controlTitle: 'T',
      label: 'L',
      instruction: 'Instr',
      staticLabel: 'SL',
    })
    const ptReq = await nextReq()
    expect(ptReq.instruction).toBe('Instr')
    expect(ptReq.staticLabel).toBe('SL')
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: false }), 'utf8'))
    expect(await ptP).toEqual({ ok: false, fallbackToText: true, detail: 'text fallback' })

    /* proposeEdit with optional elementToken/expectedEditRevision/controlRole and missing detail on valid & invalid replies. */
    const editInput = {
      targetPid: 1,
      windowIndex: 0,
      expectedWindowTitle: 'W',
      expectedDocument: 'D',
      controlIdentifier: 'c1',
      controlTitle: 'T',
      controlRole: 'AXTextField',
      elementToken: 'et-1',
      expectedEditRevision: 'er-1',
      expectedPrevSha256: 'sha',
      newValue: 'nv',
      expectedRevocationSeq: 1,
    }
    const editOkP = bridge1.proposeEdit(editInput)
    const editReq = await nextReq()
    expect(editReq.elementToken).toBe('et-1')
    expect(editReq.expectedEditRevision).toBe('er-1')
    expect(editReq.controlRole).toBe('AXTextField')
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: true, outcome: 5 }), 'utf8'))
    expect(await editOkP).toEqual({ outcome: 'verified', detail: '' })

    const editBadP = bridge1.proposeEdit(editInput)
    await nextReq()
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: false, outcome: 99 }), 'utf8'))
    expect(await editBadP).toEqual({ outcome: 'ax-error', detail: 'malformed or contradictory helper edit reply' })

    /* notifyWorkerSetupError (default timeoutMs) + notifyWorkerResult (with error field, and rejected with/without error string). */
    const setupErrP = bridge1.notifyWorkerSetupError('missing-credential', 'no key')
    const setupErrReq = await nextReq()
    expect(setupErrReq).toMatchObject({ op: 'worker_setup_error', code: 'missing-credential', detail: 'no key' })
    expect(typeof setupErrReq.requestId).toBe('number')
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: true }), 'utf8'))
    await setupErrP

    const resWithErrP = bridge1.notifyWorkerResult({
      sessionId: 's1',
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'boom',
    })
    const resWithErrReq = await nextReq()
    expect(resWithErrReq.error).toBe('boom')
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: false, error: 'rejected-by-helper' }), 'utf8'))
    await expect(resWithErrP).rejects.toThrow(/helper rejected worker_result \(rejected-by-helper\)/)

    const resNoErrP = bridge1.notifyWorkerResult({
      sessionId: 's1',
      outcome: 'completed',
      verifiedEdits: 0,
      summary: 'ok',
    })
    await nextReq()
    reply(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ ok: false }), 'utf8'))
    await expect(resNoErrP).rejects.toThrow(/helper rejected worker_result \(unknown\)/)

    /* Non-object heartbeat_ack fails closed and invokes onShutdown! */
    reply(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from('[1,2]', 'utf8'))
    expect(shutdownCount1).toBe(1)
    expect(bridge1.isClosed()).toBe(true)

    /* 2. Socket 'error' event fails closed via handleClose. */
    const pairErr = createVirtualSocketPair()
    let errShutdown = false
    const bridgeErr = createAsyncSocketHelperBridge(
      pairErr.fd,
      new MonotonicChannelSequencer(2n, 1n),
      () => { errShutdown = true },
    )
    const pendingErr = bridgeErr.observeApp(1)
    pairErr.workerEnd.emit('error', new Error('ECONNRESET'))
    await expect(pendingErr).rejects.toThrow(/helper socket error: ECONNRESET/)
    expect(errShutdown).toBe(true)
    bridgeErr.close()
    pairErr.helperEnd.destroy()

    /* 3. Unexpected frameType and non-Error acceptHeader throw fail closed. */
    const pairBadType = createVirtualSocketPair()
    const bridgeBadType = createAsyncSocketHelperBridge(
      pairBadType.fd,
      new CustomHeaderSequencer(() => ({ seq: 1n, frameType: 99, payloadLength: 0 })),
    )
    const pBadType = bridgeBadType.observeApp(1)
    pairBadType.helperEnd.write(Buffer.alloc(ASSIST_FRAME_HEADER_SIZE))
    await expect(pBadType).rejects.toThrow(/unexpected helper frame type 99/)
    bridgeBadType.close()
    pairBadType.helperEnd.destroy()

    const pairNonErrAccept = createVirtualSocketPair()
    const bridgeNonErrAccept = createAsyncSocketHelperBridge(
      pairNonErrAccept.fd,
      new CustomHeaderSequencer(() => { throw 'non-error-accept' }),
    )
    const pNonErrAccept = bridgeNonErrAccept.observeApp(1)
    pairNonErrAccept.helperEnd.write(Buffer.alloc(ASSIST_FRAME_HEADER_SIZE))
    await expect(pNonErrAccept).rejects.toThrow(/non-error-accept/)
    bridgeNonErrAccept.close()
    pairNonErrAccept.helperEnd.destroy()

    /* 4. Non-Error throw inside JSON handler (onControlEvent) rejects pending cleanly. */
    const pairCtrlThrow = createVirtualSocketPair()
    const hSeqCtrl = new MonotonicChannelSequencer(1n, 2n)
    const bridgeCtrlThrow = createAsyncSocketHelperBridge(
      pairCtrlThrow.fd,
      new MonotonicChannelSequencer(2n, 1n),
      undefined,
      {
        onControlEvent: () => { throw 'control-callback-str' },
      },
    )
    const pCtrl = bridgeCtrlThrow.observeApp(1)
    pairCtrlThrow.helperEnd.write(hSeqCtrl.encodeNext(
      ASSIST_FRAME_TYPE_JSON,
      Buffer.from(JSON.stringify({ type: 'control_event', action: 'takeover', revocationSeq: 1 }), 'utf8'),
    ))
    await expect(pCtrl).rejects.toThrow(/control-callback-str/)
    bridgeCtrlThrow.close()
    pairCtrlThrow.helperEnd.destroy()

    /* 5. requestJson encode/write throws (Error, non-Error, and sync error+throw where pending is already cleared). */
    const pairWriteErr = createVirtualSocketPair({ writeThrows: () => new Error('write-boom') })
    const bridgeWriteErr = createAsyncSocketHelperBridge(pairWriteErr.fd, new MonotonicChannelSequencer(2n, 1n))
    await expect(bridgeWriteErr.observeApp(1)).rejects.toThrow('write-boom')
    bridgeWriteErr.close()
    pairWriteErr.helperEnd.destroy()

    const pairWriteStr = createVirtualSocketPair({ writeThrows: () => 'write-str-boom' })
    const bridgeWriteStr = createAsyncSocketHelperBridge(pairWriteStr.fd, new MonotonicChannelSequencer(2n, 1n))
    await expect(bridgeWriteStr.observeApp(1)).rejects.toThrow('write-str-boom')
    bridgeWriteStr.close()
    pairWriteStr.helperEnd.destroy()

    const pairSyncErrThrow = createVirtualSocketPair({
      writeThrows: () => new Error('after-emit'),
      emitErrorBeforeWriteThrow: true,
    })
    const bridgeSyncErrThrow = createAsyncSocketHelperBridge(pairSyncErrThrow.fd, new MonotonicChannelSequencer(2n, 1n))
    await expect(bridgeSyncErrThrow.observeApp(1)).rejects.toThrow(/sync write EPIPE/)
    bridgeSyncErrThrow.close()
    pairSyncErrThrow.helperEnd.destroy()

    /* 6. Heartbeat timer tick when sock.destroyed=true (returns early) AND when heartbeat write throws (ignored). */
    const pairHbDestroyed = createVirtualSocketPair()
    const bridgeHbDestroyed = createAsyncSocketHelperBridge(
      pairHbDestroyed.fd,
      new MonotonicChannelSequencer(2n, 1n),
      undefined,
      { heartbeatIntervalMs: 50 },
    )
    pairHbDestroyed.workerEnd.removeAllListeners('close')
    pairHbDestroyed.workerEnd.destroy()
    await new Promise<void>((r) => { setTimeout(r, 75) })
    bridgeHbDestroyed.close()
    pairHbDestroyed.helperEnd.destroy()

    const pairHbWriteErr = createVirtualSocketPair({ writeThrows: () => new Error('transient-hb') })
    const bridgeHbWriteErr = createAsyncSocketHelperBridge(
      pairHbWriteErr.fd,
      new MonotonicChannelSequencer(2n, 1n),
      undefined,
      { heartbeatIntervalMs: 50 },
    )
    await new Promise<void>((r) => { setTimeout(r, 75) })
    expect(bridgeHbWriteErr.isClosed()).toBe(false)
    bridgeHbWriteErr.close()
    pairHbWriteErr.helperEnd.destroy()

    /* 7. Local bridge.close() immediately settles an outstanding observeApp() request as rejected (never hangs). */
    const pairLocalClose = createVirtualSocketPair()
    const bridgeLocalClose = createAsyncSocketHelperBridge(pairLocalClose.fd, new MonotonicChannelSequencer(2n, 1n))
    const pendingObs = bridgeLocalClose.observeApp(1).then(() => 'resolved', () => 'rejected')
    bridgeLocalClose.close()
    const closeStatus = await Promise.race([
      pendingObs,
      new Promise<string>((r) => { setTimeout(() => { r('pending') }, 80) }),
    ])
    pairLocalClose.helperEnd.destroy()
    expect(closeStatus).toBe('rejected')
  })
})

describe('runSealedAssistWorkerSession pause/resume observation races, flush checkpoints, and terminal outcomes', () => {
  it('handles takeover during initial and resumed observe_app without forging empty observations, and aborts cleanly on shutdown during initial observe_app', async () => {
    const home = await makeTempHome()
    const server = await startMockServer(() => textEvents('Recovered after observation takeovers.'))
    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      pausedLeaseTimeoutMs: 2_000,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const makeTicket = (id: string): AssistLaunchTicket => ({
      ticketId: id,
      issuedAtMs: Date.now(),
      taskText: 'Guide me carefully',
      taskTextDigest: createHash('sha256').update('Guide me carefully', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.fixture',
      targetSigningTeam: 'TEAM123',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    })

    /* 1. Takeover during initial observe_app -> waits for Resume -> takeover AGAIN during resumed
       observe_app -> waits for second Resume -> back-to-back takeover+immediate-resume during third
       observe_app -> fourth observe_app succeeds -> runs ONE real model turn cleanly! */
    let rt1: DesktopAssistRuntime | undefined
    let obsCalls = 0
    const helper1: AssistHelperBridge = {
      async observeApp() {
        obsCalls += 1
        if (obsCalls === 1) {
          rt1?.revokeAndPause(2)
          setTimeout(() => { rt1?.resumeFromNative(3) }, 20)
        } else if (obsCalls === 2) {
          rt1?.revokeAndPause(4)
          setTimeout(() => { rt1?.resumeFromNative(5) }, 20)
        } else if (obsCalls === 3) {
          rt1?.revokeAndPause(6)
          rt1?.resumeFromNative(7)
        }
        return {
          ok: true,
          revocationSeq: Math.max(obsCalls, rt1?.getLastObservedRevocationSeq() ?? 1),
          secureReadsAttempted: 0,
          windows: [],
        }
      },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
    }
    const res1 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-obs-takeover-chain',
      policy,
      ticket: makeTicket('t-obs-takeover-chain'),
      helper: helper1,
      onRuntimeReady: (rt) => { rt1 = rt },
    })
    expect(res1.ok).toBe(true)
    expect(res1.outcome).toBe('completed')
    expect(res1.text).toBe('Recovered after observation takeovers.')
    expect(obsCalls).toBe(4)
    expect(server.getCalls()).toBe(1)

    /* 2. Shutdown during initial observe_app -> zero model turns, outcome='aborted'. */
    let rt2: DesktopAssistRuntime | undefined
    const helper2: AssistHelperBridge = {
      async observeApp() {
        rt2?.revokeAndTerminate({ markTeardownConfirmed: false })
        return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
      },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
    }
    const res2 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-obs-shutdown-initial',
      policy,
      ticket: makeTicket('t-obs-shutdown-initial'),
      helper: helper2,
      onRuntimeReady: (rt) => { rt2 = rt },
    })
    expect(res2.ok).toBe(false)
    expect(res2.outcome).toBe('aborted')
    expect(res2.turns).toBe(0)
    expect(server.getCalls()).toBe(1)

    /* 3. Takeover during initial observe_app -> Resume -> Shutdown arrives DURING resumed observe_app -> exits cleanly as aborted. */
    let rt3: DesktopAssistRuntime | undefined
    let obs3 = 0
    const helper3: AssistHelperBridge = {
      async observeApp() {
        obs3 += 1
        if (obs3 === 1) {
          rt3?.revokeAndPause(2)
          setTimeout(() => { rt3?.resumeFromNative(3) }, 15)
        } else {
          rt3?.revokeAndTerminate({ markTeardownConfirmed: false })
        }
        return { ok: true, revocationSeq: obs3, secureReadsAttempted: 0, windows: [] }
      },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
    }
    const res3 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-obs-shutdown-resumed',
      policy,
      ticket: makeTicket('t-obs-shutdown-resumed'),
      helper: helper3,
      onRuntimeReady: (rt) => { rt3 = rt },
    })
    expect(res3.ok).toBe(false)
    expect(res3.outcome).toBe('aborted')
    expect(obs3).toBe(2)

    /* 4. Stalled observeApp callback (both synchronous-on-entry and async-in-flight revocation):
       pause lease starts at takeover (60ms) and settles before 185ms; explicit termination settles
       immediately; late resolution AND late rejection are fenced cleanly. */
    const shortPausePolicy = resolveAssistPolicyConfig({
      ...policy,
      pausedLeaseTimeoutMs: 60,
    })
    for (const tc of [
      { termination: false, asyncRevoke: false },
      { termination: false, asyncRevoke: true },
      { termination: true, asyncRevoke: false },
      { termination: true, asyncRevoke: true },
    ]) {
      let rtStall: DesktopAssistRuntime | undefined
      const gate = Promise.withResolvers<undefined>()
      const received = Promise.withResolvers<undefined>()
      const stalledHelper: AssistHelperBridge = {
        async observeApp() {
          const trigger = (): void => {
            if (tc.termination) rtStall?.revokeAndTerminate({ markTeardownConfirmed: false })
            else rtStall?.revokeAndPause(2)
            received.resolve(undefined)
          }
          if (tc.asyncRevoke) {
            setTimeout(trigger, 5)
          } else {
            trigger()
          }
          await gate.promise
          if (tc.termination) throw new Error('late-stalled-rejection')
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      }
      let settled = false
      const callsBefore = server.getCalls()
      const idSuffix = `${String(tc.termination)}-${String(tc.asyncRevoke)}`
      const task = runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `sess-stalled-obs-${idSuffix}`,
        policy: shortPausePolicy,
        ticket: makeTicket(`t-stalled-obs-${idSuffix}`),
        helper: stalledHelper,
        onRuntimeReady: (rt) => { rtStall = rt },
      }).finally(() => { settled = true })
      await received.promise
      const raceOutcome = await Promise.race([
        task.then(() => 'settled'),
        new Promise<string>((r) => { setTimeout(() => { r('timed-out') }, 500) }),
      ])
      const stateBeforeRelease = rtStall?.getState()
      const alreadySettled = settled && raceOutcome === 'settled'
      gate.resolve(undefined)
      await new Promise<void>((r) => { setTimeout(r, 15) })
      const result = await task
      expect(alreadySettled, idSuffix).toBe(true)
      expect(result.ok, idSuffix).toBe(false)
      expect(result.outcome, idSuffix).toBe('aborted')
      expect(server.getCalls(), idSuffix).toBe(callsBefore)
      expect(stateBeforeRelease, idSuffix).toBe('terminated')
    }

    /* 5. Already-elapsed pausedLeaseTimeoutMs before waitWhilePaused starts terminates immediately (remainingMs === 0). */
    let rtElapsed: DesktopAssistRuntime | undefined
    const resElapsed = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-elapsed-pause-lease',
      policy: resolveAssistPolicyConfig({ ...policy, pausedLeaseTimeoutMs: 25 }),
      ticket: makeTicket('t-elapsed-pause-lease'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
      onRuntimeReady: (rt) => { rtElapsed = rt },
      onWorkerInitialized: async () => {
        rtElapsed?.revokeAndPause(2)
        await new Promise<void>((r) => { setTimeout(r, 40) })
      },
    })
    expect(resElapsed.ok).toBe(false)
    expect(resElapsed.outcome).toBe('aborted')

    /* 6. Non-revoked observeApp helper rejections (Error and non-Error) propagate fail-closed. */
    for (const thrown of [new Error('helper-transport-failed'), 'raw-helper-failure']) {
      await expect(runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `sess-obs-throw-${typeof thrown}`,
        policy,
        ticket: makeTicket(`t-obs-throw-${typeof thrown}`),
        helper: {
          async observeApp() { throw thrown },
          async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
          async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
        },
      })).rejects.toThrow(typeof thrown === 'string' ? thrown : thrown.message)
    }
  })

  it('enforces durable flush checkpoint before dispatch (missing JSONL) and synchronous assertDispatchSync revocation race', async () => {
    const home = await makeTempHome()
    let turns = 0
    const server = await startMockServer(async (body) => {
      turns += 1
      if (turns > 1) return textEvents('Should never be reached.')
      const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
      return toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Step 1' }, 'toolu_m_1')
    })

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const makeTicket = (id: string): AssistLaunchTicket => ({
      ticketId: id,
      issuedAtMs: Date.now(),
      taskText: 'Update department',
      taskTextDigest: createHash('sha256').update('Update department', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.fixture',
      targetSigningTeam: 'TEAM123',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    })
    const oneControlWindow = {
      windowIndex: 0,
      title: 'Draft',
      document: 'file:///tmp/draft.txt',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: 'dept',
        staticLabel: 'Department',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
        localValueSha256: createHash('sha256').update('').digest('hex'),
      }],
    }

    /* 1. Missing .jsonl artifact on disk right before turn 2 beforeDispatch -> aborts with 0 second HTTP call! */
    const callsBefore1 = server.getCalls()
    const resMissing = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-missing-jsonl',
      policy,
      ticket: makeTicket('t-missing-jsonl'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() {
          fsGuard.forceEmptyReaddirOnce = true
          return { ok: true, fallbackToText: false, detail: 'ok' }
        },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
    })
    expect(resMissing.ok).toBe(false)
    expect(server.getCalls() - callsBefore1).toBe(1)

    /* 2. Synchronous revocation between async beforeDispatch completion and fetch -> caught by assertDispatchSync! */
    const callsBefore2 = server.getCalls()
    const resSyncRevoke = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-sync-revoke-dispatch',
      policy,
      ticket: makeTicket('t-sync-revoke'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
      onRuntimeReady: (rt) => {
        const origCreate = rt.createPreDispatchGuard.bind(rt)
        rt.createPreDispatchGuard = (...args) => {
          const innerGuard = origCreate(...args)
          return (req) => {
            innerGuard(req)
            rt.revokeAndTerminate({ markTeardownConfirmed: false })
          }
        }
      },
    })
    expect(resSyncRevoke.ok).toBe(false)
    expect(server.getCalls()).toBe(callsBefore2)

    /* 3. Non-Error throw from readdir inside durable flush checkpoint formats via String(flushErr) and blocks dispatch. */
    const resNonErrFlush = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-non-err-flush',
      policy,
      ticket: makeTicket('t-non-err-flush'),
      helper: {
        async observeApp() {
          fsGuard.forceThrowReaddirStrOnce = true
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] }
        },
        async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
    })
    expect(resNonErrFlush.ok).toBe(false)
    expect(server.getCalls()).toBe(callsBefore2)
  })

  it('enforces durable flush checkpoint before propose_edit (empty 0-byte JSONL artifact)', async () => {
    const home = await makeTempHome()
    let editCalledOnEmpty = false
    let emptyTurns = 0
    const emptyServer = await startMockServer(async (body) => {
      emptyTurns += 1
      if (emptyTurns > 1) return textEvents('Done after blocked edit.')
      const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
      fsGuard.forceZeroStatOnce = true
      return toolUseEvents('propose_edit', { controlRef: ref, requestedValue: 'Blocked' }, 'toolu_ed_zero')
    })
    const emptyPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
        controlIdentifier: 'dept',
      }],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: emptyServer.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const emptyRoute = deriveVerifiedRoute(emptyPolicy, {}).route
    const oneControlWindow = {
      windowIndex: 0,
      title: 'Draft',
      document: 'file:///tmp/draft.txt',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: 'dept',
        staticLabel: 'Department',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
        localValueSha256: createHash('sha256').update('').digest('hex'),
      }],
    }
    const resEmpty = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-empty-jsonl',
      policy: emptyPolicy,
      ticket: {
        ticketId: 't-empty-jsonl',
        issuedAtMs: Date.now(),
        taskText: 'Update department',
        taskTextDigest: createHash('sha256').update('Update department', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'edit',
        imagePolicy: 'text-only',
        route: emptyRoute,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() {
          editCalledOnEmpty = true
          return { outcome: 'verified', detail: '' }
        },
      },
    })
    expect(resEmpty.ok).toBe(false)
    expect(editCalledOnEmpty).toBe(false)
  })

  it('reports unresolved edit, refused edit with onBeforeStop delivery failures, and non-/v1/messages route rejection', async () => {
    const home = await makeTempHome()
    let mode: 'unresolved-edit' | 'refused-edit-and-delivery-err' | 'delivery-non-error' = 'unresolved-edit'
    const server = await startMockServer(async (body, callIdx) => {
      const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
      if (mode === 'unresolved-edit' || mode === 'refused-edit-and-delivery-err') {
        if (body.includes('"tool_result"')) {
          return textEvents('Finalized after edit.')
        }
        return toolUseEvents('propose_edit', { controlRef: ref, requestedValue: 'NewVal' }, `toolu_e_${String(callIdx)}`)
      }
      return textEvents('Completed text.')
    })
    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
        controlIdentifier: 'dept',
      }],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const makeTicket = (id: string, m: 'guide' | 'edit'): AssistLaunchTicket => ({
      ticketId: id,
      issuedAtMs: Date.now(),
      taskText: 'Update department',
      taskTextDigest: createHash('sha256').update('Update department', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.fixture',
      targetSigningTeam: 'TEAM123',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: m,
      imagePolicy: 'text-only',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    })
    const oneControlWindow = {
      windowIndex: 0,
      title: 'Draft',
      document: 'file:///tmp/draft.txt',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: 'dept',
        staticLabel: 'Department',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
        localValueSha256: createHash('sha256').update('').digest('hex'),
      }],
    }

    /* 3. Unresolved edit (revoked-after-submission) sets outcome='unresolved' and preserves verifiedEdits=0. */
    mode = 'unresolved-edit'
    const resUnresolved = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-unresolved-1',
      policy,
      ticket: makeTicket('t-unresolved-1', 'edit'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'revoked-after-submission', detail: 'late takeover' } },
      },
    })
    expect(resUnresolved.ok).toBe(false)
    expect(resUnresolved.outcome).toBe('unresolved')
    expect(resUnresolved.verifiedEdits).toBe(0)

    /* 4. Refused edit (non-verified) + onBeforeStop throwing Error -> outcome='error' with error detail. */
    mode = 'refused-edit-and-delivery-err'
    const resDeliveryErr = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-delivery-err',
      policy,
      ticket: makeTicket('t-delivery-err', 'edit'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-before-submission', detail: 'policy refused' } },
      },
      onBeforeStop: async () => { throw new Error('worker_result delivery failed') },
    })
    expect(resDeliveryErr.ok).toBe(false)
    expect(resDeliveryErr.outcome).toBe('error')
    expect(resDeliveryErr.error).toBe('worker_result delivery failed')
    expect(resDeliveryErr.verifiedEdits).toBe(0)

    /* 5. onBeforeStop throwing non-Error string -> formatted via String(deliveryErr). */
    mode = 'delivery-non-error'
    const resDeliveryStr = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-delivery-str',
      policy,
      ticket: makeTicket('t-delivery-str', 'guide'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [oneControlWindow] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
      onBeforeStop: async () => { throw 'raw-delivery-failure' },
    })
    expect(resDeliveryStr.ok).toBe(false)
    expect(resDeliveryStr.outcome).toBe('error')
    expect(resDeliveryStr.error).toBe('raw-delivery-failure')

    /* 6. Endpoint URL not ending in /v1/messages fails pre-dispatch URL check cleanly (0 HTTP calls). */
    const nonV1Endpoint = `http://127.0.0.1:${String(server.port)}/anthropic`
    const nonV1Policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: nonV1Endpoint,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const nonV1Route = deriveVerifiedRoute(nonV1Policy, {}).route
    const callsBeforeNonV1 = server.getCalls()
    const resNonV1 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-non-v1-endpoint',
      policy: nonV1Policy,
      ticket: { ...makeTicket('t-non-v1', 'guide'), route: nonV1Route },
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
    })
    expect(resNonV1.ok).toBe(false)
    expect(server.getCalls()).toBe(callsBeforeNonV1)
  })

  it('enforces one monotonic pause lease across initialization, duplicate takeovers, and late native Resume', async () => {
    const home = await makeTempHome()
    const server = await startMockServer(async () => textEvents('Lease test completed.'))
    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      pausedLeaseTimeoutMs: 60,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const makeTicket = (id: string): AssistLaunchTicket => ({
      ticketId: id,
      issuedAtMs: Date.now(),
      taskText: 'Verify monotonic pause lease',
      taskTextDigest: createHash('sha256').update('Verify monotonic pause lease', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.fixture',
      targetSigningTeam: 'TEAM123',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    })

    for (const mode of ['on-time', 'late-resume', 'no-resume', 'late-stop', 'duplicate-takeover-no-extend'] as const) {
      let rt!: DesktopAssistRuntime
      let observations = 0
      let prior = ''
      let resumeThrew = false
      const callsBefore = server.getCalls()
      const result = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `lease-${mode}`,
        policy,
        ticket: makeTicket(`t-lease-${mode}`),
        helper: {
          async observeApp() {
            observations += 1
            return { ok: true, revocationSeq: 3, secureReadsAttempted: 0, windows: [] }
          },
          async pointToControl() { throw new Error('unexpected point') },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
        onRuntimeReady: (r) => { rt = r },
        onWorkerInitialized: async () => {
          rt.revokeAndPause(2)
          if (mode === 'duplicate-takeover-no-extend') {
            await new Promise<void>((r) => { setTimeout(r, 35) })
            rt.revokeAndPause(3)
            await new Promise<void>((r) => { setTimeout(r, 40) })
          } else {
            await new Promise<void>((r) => { setTimeout(r, mode === 'on-time' ? 10 : 155) })
          }
          prior = rt.getState()
          if (mode === 'late-stop') {
            rt.revokeAndTerminate({ markTeardownConfirmed: false })
            /* Late duplicate takeover after termination must remain a no-op (state stays terminated). */
            rt.revokeAndPause(9)
          } else if (mode === 'on-time') {
            rt.resumeFromNative(3)
          } else if (mode === 'late-resume' || mode === 'duplicate-takeover-no-extend') {
            try {
              rt.resumeFromNative(4)
            } catch {
              resumeThrew = true
            }
          }
        },
      })
      const expectOk = mode === 'on-time'
      expect(observations, mode).toBe(expectOk ? 1 : 0)
      expect(server.getCalls() - callsBefore, mode).toBe(expectOk ? 1 : 0)
      expect(result.ok, mode).toBe(expectOk)
      expect(result.outcome, mode).toBe(expectOk ? 'completed' : 'aborted')
      if (!expectOk) {
        expect(prior, mode).toBe('terminated')
      }
      if (mode === 'late-resume' || mode === 'duplicate-takeover-no-extend') {
        expect(resumeThrew, mode).toBe(true)
      }
    }

    /* Synchronous deadline check inside resumeFromNative even if event-loop timer callback has not run yet. */
    let syncRt!: DesktopAssistRuntime
    let syncResumeErr = ''
    const syncRes = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'lease-sync-expired-resume',
      policy: resolveAssistPolicyConfig({ ...policy, pausedLeaseTimeoutMs: 15 }),
      ticket: makeTicket('t-lease-sync-expired'),
      helper: {
        async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { syncRt = r },
      onWorkerInitialized: async () => {
        syncRt.revokeAndPause(2)
        const end = performance.now() + 25
        while (performance.now() < end) {
          /* Hold the single JS turn past the 15ms deadline before pauseLeaseTimer callback can fire. */
        }
        try {
          syncRt.resumeFromNative(3)
        } catch (err: unknown) {
          syncResumeErr = err instanceof Error ? err.message : String(err)
        }
      },
    })
    expect(syncResumeErr).toMatch(/paused lease expired before native Resume/)
    expect(syncRes.ok).toBe(false)
    expect(syncRes.outcome).toBe('aborted')
  }, 5_000)

  it('drains serialized pending observations before resuming, anchors correlated revocations to configured budgets, and fails closed on stale sequence or drain timeout', async () => {
    const home = await makeTempHome()
    let lastRequestBody = ''
    const server = await startMockServer(async (body) => {
      lastRequestBody = body
      return textEvents('Drained and completed.')
    })
    const makePolicy = (overrides?: {
      readonly pausedLeaseTimeoutMs?: number
      readonly axMessagingTimeoutMs?: number
      readonly helperHeartbeatMs?: number
      readonly helperHeartbeatMissLimit?: number
    }) => resolveAssistPolicyConfig({
      guideEnabled: true,
      ...overrides,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const makeTicket = (pol: ReturnType<typeof makePolicy>, id: string): AssistLaunchTicket => ({
      ticketId: id,
      issuedAtMs: Date.now(),
      taskText: 'Check fresh window state',
      taskTextDigest: createHash('sha256').update('Check fresh window state', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.fixture',
      targetSigningTeam: 'TEAM123',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      route: deriveVerifiedRoute(pol, {}).route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    })

    /* 1. Serialized pending observation drains before resumed observation starts, and stale reply is discarded. */
    const pol1 = makePolicy({ pausedLeaseTimeoutMs: 500, axMessagingTimeoutMs: 400, helperHeartbeatMs: 200, helperHeartbeatMissLimit: 2 })
    let rt1!: DesktopAssistRuntime
    let obsCount1 = 0
    let activeObs1 = 0
    let maxConcurrent1 = 0
    const firstGate = Promise.withResolvers<undefined>()
    const res1 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'drain-stale-reply',
      policy: pol1,
      ticket: makeTicket(pol1, 't-drain-stale'),
      helper: {
        async observeApp() {
          obsCount1 += 1
          activeObs1 += 1
          maxConcurrent1 = Math.max(maxConcurrent1, activeObs1)
          try {
            if (obsCount1 === 1) {
              rt1.revokeAndPause(2)
              setTimeout(() => { rt1.resumeFromNative(3) }, 20)
              setTimeout(() => { firstGate.resolve(undefined) }, 80)
              await firstGate.promise
              return {
                ok: true,
                revocationSeq: 1,
                secureReadsAttempted: 0,
                windows: [{
                  windowIndex: 0,
                  title: 'Draft',
                  document: 'file:///tmp/draft.txt',
                  controls: [{
                    windowIndex: 0,
                    role: 'AXTextField',
                    identifier: 'stale-field',
                    staticLabel: 'STALE_BEFORE_RESUME',
                    enabled: true,
                    focused: false,
                    editable: true,
                    isEmpty: true,
                  }],
                }],
              }
            }
            return {
              ok: true,
              revocationSeq: 3,
              secureReadsAttempted: 0,
              windows: [{
                windowIndex: 0,
                title: 'Draft',
                document: 'file:///tmp/draft.txt',
                controls: [{
                  windowIndex: 0,
                  role: 'AXTextField',
                  identifier: 'fresh-field',
                  staticLabel: 'FRESH_AFTER_RESUME',
                  enabled: true,
                  focused: false,
                  editable: true,
                  isEmpty: true,
                }],
              }],
            }
          } finally {
            activeObs1 -= 1
          }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rt1 = r },
    })
    expect(res1.ok).toBe(true)
    expect(obsCount1).toBe(2)
    expect(maxConcurrent1).toBe(1)
    expect(lastRequestBody).toContain('FRESH_AFTER_RESUME')
    expect(lastRequestBody).not.toContain('STALE_BEFORE_RESUME')

    /* 2. Shutdown arriving while draining previous pending observation aborts immediately without starting a second call. */
    let rt2!: DesktopAssistRuntime
    let obsCount2 = 0
    const gate2 = Promise.withResolvers<undefined>()
    const res2 = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'drain-aborted-by-stop',
      policy: pol1,
      ticket: makeTicket(pol1, 't-drain-abort'),
      helper: {
        async observeApp() {
          obsCount2 += 1
          rt2.revokeAndPause(2)
          setTimeout(() => { rt2.resumeFromNative(3) }, 15)
          setTimeout(() => { rt2.revokeAndTerminate({ markTeardownConfirmed: false }) }, 35)
          await gate2.promise
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rt2 = r },
    })
    gate2.resolve(undefined)
    expect(res2.ok).toBe(false)
    expect(res2.outcome).toBe('aborted')
    expect(obsCount2).toBe(1)

    /* 3. Drain budget timeout fails closed when previous pending observation never settles before resume. */
    const polTimeout = makePolicy({
      pausedLeaseTimeoutMs: 300,
      axMessagingTimeoutMs: 60,
      helperHeartbeatMs: 30,
      helperHeartbeatMissLimit: 2,
    })
    let rt3!: DesktopAssistRuntime
    let obsCount3 = 0
    const gate3 = Promise.withResolvers<undefined>()
    await expect(runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'drain-budget-timeout',
      policy: polTimeout,
      ticket: makeTicket(polTimeout, 't-drain-timeout'),
      helper: {
        async observeApp() {
          obsCount3 += 1
          rt3.revokeAndPause(2)
          setTimeout(() => { rt3.resumeFromNative(3) }, 15)
          await gate3.promise
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rt3 = r },
    })).rejects.toThrow(/previous helper observation did not settle within 60 ms before resume/)
    gate3.resolve(undefined)
    expect(obsCount3).toBe(1)

    /* 4. Correlated revoked_during_observation > 50ms uses configured budget, handles delayed shutdown, AND anchors pause deadline. */
    const polCorr = makePolicy({ pausedLeaseTimeoutMs: 180, helperHeartbeatMs: 120, helperHeartbeatMissLimit: 2 })
    for (const corrMode of ['resume-on-time', 'resume-past-anchored-lease', 'delayed-shutdown'] as const) {
      let rt4!: DesktopAssistRuntime
      let obsCount4 = 0
      const callsBefore4 = server.getCalls()
      const res4 = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `corr-anchor-${corrMode}`,
        policy: polCorr,
        ticket: makeTicket(polCorr, `t-corr-anchor-${corrMode}`),
        helper: {
          async observeApp() {
            obsCount4 += 1
            if (obsCount4 === 1) {
              if (corrMode === 'delayed-shutdown') {
                setTimeout(() => { rt4.revokeAndTerminate({ markTeardownConfirmed: false }) }, 25)
              } else {
                setTimeout(() => { rt4.revokeAndPause(2) }, 115)
                setTimeout(() => {
                  /* Duplicate takeover while waitWhilePaused is actively waiting must keep paused state without waking early. */
                  if (rt4.getState() === 'paused') rt4.revokeAndPause(2)
                }, 130)
                setTimeout(() => {
                  if (rt4.getState() === 'paused') {
                    try { rt4.resumeFromNative(3) } catch { /* expected when anchored deadline expired */ }
                  }
                }, corrMode === 'resume-past-anchored-lease' ? 210 : 145)
              }
              return { ok: false, error: 'revoked_during_observation', revocationSeq: 2, secureReadsAttempted: 0, windows: [] }
            }
            return { ok: true, revocationSeq: 3, secureReadsAttempted: 0, windows: [] }
          },
          async pointToControl() { throw new Error('unexpected point') },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
        onRuntimeReady: (r) => { rt4 = r },
      })
      const expectCompleted = corrMode === 'resume-on-time'
      expect(res4.ok, corrMode).toBe(expectCompleted)
      expect(res4.outcome, corrMode).toBe(expectCompleted ? 'completed' : 'aborted')
      expect(server.getCalls() - callsBefore4, corrMode).toBe(expectCompleted ? 1 : 0)
    }

    /* 5. Stale/non-advancing revocationSeq OR secureReadsAttempted > 0 fails closed immediately without waiting correlation budget. */
    const polLongBudget = makePolicy({ pausedLeaseTimeoutMs: 5_000, helperHeartbeatMs: 1_000, helperHeartbeatMissLimit: 3 })
    for (const tc of [
      { id: 'stale-seq', revocationSeq: 0, secureReadsAttempted: 0 },
      { id: 'secure-reads', revocationSeq: 2, secureReadsAttempted: 1 },
    ]) {
      const t0 = performance.now()
      await expect(runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `immediate-fail-${tc.id}`,
        policy: polLongBudget,
        ticket: makeTicket(polLongBudget, `t-immediate-fail-${tc.id}`),
        helper: {
          async observeApp() {
            return {
              ok: false,
              error: 'revoked_during_observation',
              revocationSeq: tc.revocationSeq,
              secureReadsAttempted: tc.secureReadsAttempted,
              windows: [],
            }
          },
          async pointToControl() { throw new Error('unexpected point') },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
      })).rejects.toThrow(
        /helper observation failed: revoked_during_observation|rejected stale observation with regressive revocationSeq|secure/,
      )
      expect(performance.now() - t0, tc.id).toBeLessThan(1_000)
    }

    /* 6. Repeated synchronous Resume+takeover bursts re-check paused after every wake before resuming cleanly. */
    const polBurst = makePolicy({ pausedLeaseTimeoutMs: 300, helperHeartbeatMs: 150, helperHeartbeatMissLimit: 2 })
    let rtBurst!: DesktopAssistRuntime
    let obsBurst = 0
    let burstCallsBefore = server.getCalls()
    const resBurst = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'repeated-resume-takeover-bursts',
      policy: polBurst,
      ticket: makeTicket(polBurst, 't-burst'),
      helper: {
        async observeApp() {
          obsBurst += 1
          if (obsBurst === 1) {
            rtBurst.revokeAndPause(2)
            /* Burst 1: Resume(3) followed synchronously by Takeover(4) in the same turn. */
            setTimeout(() => {
              rtBurst.resumeFromNative(3)
              rtBurst.revokeAndPause(4)
            }, 25)
            /* Burst 2: Shared-snapshot Resume(5) followed synchronously by Takeover(5) in the same turn. */
            setTimeout(() => {
              rtBurst.resumeFromNative(5)
              rtBurst.revokeAndPause(5)
            }, 55)
            /* Final Resume(6) leaves runtime active -> triggers fresh observeApp #2 and completes. */
            setTimeout(() => {
              rtBurst.resumeFromNative(6)
            }, 90)
            return { ok: false, error: 'revoked_during_observation', revocationSeq: 2, secureReadsAttempted: 0, windows: [] }
          }
          return { ok: true, revocationSeq: 6, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtBurst = r },
    })
    expect(resBurst.ok).toBe(true)
    expect(resBurst.outcome).toBe('completed')
    expect(obsBurst).toBe(2)
    expect(server.getCalls() - burstCallsBefore).toBe(1)

    /* 7. Synchronous Resume+takeover burst followed by no further Resume expires strictly on the renewed lease (outcome='aborted'). */
    const polBurstExp = makePolicy({ pausedLeaseTimeoutMs: 60, helperHeartbeatMs: 100, helperHeartbeatMissLimit: 2 })
    let rtBurstExp!: DesktopAssistRuntime
    let obsBurstExp = 0
    burstCallsBefore = server.getCalls()
    const resBurstExp = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'burst-then-expiry',
      policy: polBurstExp,
      ticket: makeTicket(polBurstExp, 't-burst-exp'),
      helper: {
        async observeApp() {
          obsBurstExp += 1
          rtBurstExp.revokeAndPause(2)
          setTimeout(() => {
            rtBurstExp.resumeFromNative(3)
            rtBurstExp.revokeAndPause(4)
          }, 20)
          return { ok: false, error: 'revoked_during_observation', revocationSeq: 2, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { throw new Error('unexpected point') },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtBurstExp = r },
    })
    expect(resBurstExp.ok).toBe(false)
    expect(resBurstExp.outcome).toBe('aborted')
    expect(obsBurstExp).toBe(1)
    expect(server.getCalls() - burstCallsBefore).toBe(0)

    /* 8. Reply-first revocation (both revoked_during_observation & revoked_or_paused, advancing & equal seq)
       immediately invalidates the old pre-dispatch guard before any callback arrives and never emits a 2nd HTTP call! */
    const polReplyFirst = makePolicy({ pausedLeaseTimeoutMs: 80, helperHeartbeatMs: 100, helperHeartbeatMissLimit: 2 })
    for (const tc of [
      { id: 'advancing-during-obs', error: 'revoked_during_observation', revSeq: 2 },
      { id: 'equal-or-paused', error: 'revoked_or_paused', revSeq: 1 },
    ] as const) {
      let rtRf!: DesktopAssistRuntime
      let capturedGuard: ReturnType<DesktopAssistRuntime['createPreDispatchGuard']> | undefined
      let capturedFirstReq: Parameters<ReturnType<DesktopAssistRuntime['createPreDispatchGuard']>>[0] | undefined
      let guardRejectedImmediately = false
      let stateImmediatelyPaused = false
      let signalImmediatelyAborted = false
      let obsRf = 0
      const rfServer = await startMockServer(async (_body, callIdx) => {
        if (callIdx === 1) {
          rtRf.grantNativeNext()
          return toolUseEvents('observe_app', {}, `toolu_rf_${tc.id}`)
        }
        return textEvents('Must never reach second HTTP call.')
      })
      const rfPolicy = resolveAssistPolicyConfig({
        guideEnabled: true,
        pausedLeaseTimeoutMs: 80,
        helperHeartbeatMs: 100,
        helperHeartbeatMissLimit: 2,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: rfServer.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const rfRes = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `reply-first-guard-${tc.id}`,
        policy: rfPolicy,
        ticket: {
          ...makeTicket(polReplyFirst, `t-rf-${tc.id}`),
          route: deriveVerifiedRoute(rfPolicy, {}).route,
        },
        helper: {
          async observeApp() {
            obsRf += 1
            if (obsRf === 1) {
              return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
            }
            /* Schedule an immediate microtask check right after the reply returns (before any callback/expiry). */
            setTimeout(() => {
              stateImmediatelyPaused = rtRf.getState() === 'paused'
              signalImmediatelyAborted = rtRf.getRevocationSignal().aborted
              if (capturedGuard !== undefined && capturedFirstReq !== undefined) {
                try {
                  capturedGuard(capturedFirstReq)
                } catch {
                  guardRejectedImmediately = true
                }
              }
            }, 5)
            return { ok: false, error: tc.error, revocationSeq: tc.revSeq, secureReadsAttempted: 0, windows: [] }
          },
          async pointToControl() { throw new Error('unexpected point') },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
        onRuntimeReady: (r) => {
          rtRf = r
          const origCreate = r.createPreDispatchGuard.bind(r)
          r.createPreDispatchGuard = (...args) => {
            const inner = origCreate(...args)
            capturedGuard = inner
            return (req) => {
              capturedFirstReq = req
              inner(req)
            }
          }
        },
      })
      expect(stateImmediatelyPaused, tc.id).toBe(true)
      expect(signalImmediatelyAborted, tc.id).toBe(true)
      expect(guardRejectedImmediately, tc.id).toBe(true)
      expect(rfServer.getCalls(), tc.id).toBe(1)
      expect(rfRes.ok, tc.id).toBe(false)
      expect(rfRes.outcome, tc.id).toBe('aborted')
    }

    /* Unresolved edit outcome propagates cleanly as outcome='unresolved', ok=false in runSealedAssistWorkerSession. */
    const unresolvedServer = await startMockServer((body, idx) => {
      if (idx === 1) {
        const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
        return [
          { type: 'message_start', message: { id: 'msg_unres_1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_unres_1', name: 'propose_edit', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: ref, requestedValue: 'Updated' }) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
          { type: 'message_stop' },
        ]
      }
      return textEvents('Reported unresolved edit outcome.')
    })
    const unresolvedPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
        controlIdentifier: 'field-unres',
      }],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: unresolvedServer.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const unresolvedRes = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-unresolved-outcome',
      policy: unresolvedPolicy,
      ticket: {
        ...makeTicket(unresolvedPolicy, 't-unresolved-outcome'),
        mode: 'edit',
        route: deriveVerifiedRoute(unresolvedPolicy, {}).route,
      },
      helper: {
        async observeApp() {
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 0,
              title: 'Form',
              document: 'file:///tmp/form.txt',
              controls: [{
                windowIndex: 0,
                role: 'AXTextField',
                identifier: 'field-unres',
                staticLabel: 'Department',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: true,
              }],
            }],
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() {
          return { outcome: 'readback-timeout', detail: 'helper lost target after AX write' }
        },
      },
    })
    expect(unresolvedRes.ok).toBe(false)
    expect(unresolvedRes.outcome).toBe('unresolved')

    /* Fail-closed outcome='error' when active session exits the loop without any completed turn. */
    let rtNoTurn: DesktopAssistRuntime | undefined
    const noTurnRes = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-no-turn-fail-closed',
      policy: polReplyFirst,
      ticket: makeTicket(polReplyFirst, 't-no-turn-fail-closed'),
      helper: {
        async observeApp() {
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      },
      onRuntimeReady: (r) => { rtNoTurn = r },
      onWorkerInitialized: async (sid) => {
        await rtNoTurn?.executeObserveApp(sid)
      },
    })
    expect(noTurnRes.ok).toBe(false)
    expect(noTurnRes.outcome).toBe('error')
  }, 10_000)
})

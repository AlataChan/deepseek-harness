/**
 * Private supervised single-task assistance worker (`lib/assist-worker.js`) launched
 * directly from `.app` resources by the signed Octopus native helper.
 * Performs READY-before-peer-check handshake, reads the one-time secret from the
 * inherited pipe (clearing secret buffers immediately), verifies the launch ticket,
 * mounts the closed assistance runtime + DeepSeek adapter, and executes the task
 * without loading user profile layers or writable `$DSH_HOME/profiles/desktop` copies.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-worker
 */

import { closeSync, readSync, writeSync } from 'node:fs'
import { basename } from 'node:path'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  computeChannelAuthDigest,
  encodeReadyFrame,
  MonotonicChannelSequencer,
  scrubSecretBuffer,
} from './assist-protocol.ts'

function readExactFd(fd: number, byteLength: number): Buffer {
  const buf = Buffer.alloc(byteLength)
  let offset = 0
  while (offset < byteLength) {
    const n = readSync(fd, buf, offset, byteLength - offset, null)
    if (n <= 0) {
      throw new Error(`desktop-assist-worker: unexpected EOF reading ${String(byteLength)} bytes from fd ${String(fd)}`)
    }
    offset += n
  }
  return buf
}

function writeAllFd(fd: number, buf: Buffer): void {
  let offset = 0
  while (offset < buf.length) {
    const n = writeSync(fd, buf, offset, buf.length - offset)
    if (n <= 0) throw new Error(`desktop-assist-worker: short write on fd ${String(fd)}`)
    offset += n
  }
}

/**
 * Execute the worker side of the authenticated helper channel handshake:
 * 1. Send fixed-size 32-byte `READY` frame (`seq=1n`) on `socketFd`.
 * 2. Read the 32-byte one-time secret from `secretFd`, close `secretFd`, compute
 *    `channelAuthDigest`, and immediately scrub the secret buffer in memory.
 * 3. Read the first sequenced JSON frame (`launch_ticket`) from `socketFd` and verify
 *    that `channelAuthDigest` matches.
 * @param socketFd - inherited Unix socketpair descriptor.
 * @param secretFd - inherited one-time secret pipe read descriptor.
 * @returns authenticated channel sequencer and verified launch ticket payload.
 */
export function performWorkerChannelHandshake(
  socketFd: number,
  secretFd: number,
): {
  readonly sequencer: MonotonicChannelSequencer
  readonly ticketPayload: Record<string, unknown>
} {
  /* 1. Send exact 32-byte READY frame BEFORE waiting for secret. */
  writeAllFd(socketFd, encodeReadyFrame())

  /* 2. Read 32-byte one-time secret, close pipe immediately, compute digest, scrub buffer. */
  const secretBuf = Buffer.alloc(32)
  let authDigest: string
  try {
    let got = 0
    while (got < 32) {
      const n = readSync(secretFd, secretBuf, got, 32 - got, null)
      if (n <= 0) throw new Error('desktop-assist-worker: secret pipe closed before 32 bytes received')
      got += n
    }
    authDigest = computeChannelAuthDigest(secretBuf)
  } finally {
    scrubSecretBuffer(secretBuf)
    try { closeSync(secretFd) } catch { /* ignore */ }
  }

  /* 3. Receive helper's launch ticket (seq=1n from helper; worker outbound starts at 2n). */
  const sequencer = new MonotonicChannelSequencer(2n, 1n)
  const header = readExactFd(socketFd, ASSIST_FRAME_HEADER_SIZE)
  const decoded = sequencer.acceptHeader(header)
  if (decoded.frameType !== ASSIST_FRAME_TYPE_JSON) {
    throw new Error(`desktop-assist-worker: expected JSON launch ticket frame (got type ${String(decoded.frameType)})`)
  }
  const bodyBuf = readExactFd(socketFd, decoded.payloadLength)
  const parsed = JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>
  if (parsed.type !== 'launch_ticket' || parsed.channelAuthDigest !== authDigest) {
    throw new Error('desktop-assist-worker: launch ticket channelAuthDigest mismatch')
  }
  return { sequencer, ticketPayload: parsed }
}

/**
 * Send one JSON request over the authenticated helper channel and await the matching sequenced reply.
 * @param socketFd - inherited Unix socketpair descriptor.
 * @param sequencer - bidirectional monotonic sequencer.
 * @param request - JSON request object.
 * @returns decoded JSON response object.
 */
export function callHelperJson(
  socketFd: number,
  sequencer: MonotonicChannelSequencer,
  request: Record<string, unknown>,
): Record<string, unknown> {
  const frame = sequencer.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(request), 'utf8'))
  writeAllFd(socketFd, frame)
  const hdr = readExactFd(socketFd, ASSIST_FRAME_HEADER_SIZE)
  const meta = sequencer.acceptHeader(hdr)
  const payload = meta.payloadLength > 0 ? readExactFd(socketFd, meta.payloadLength) : Buffer.alloc(0)
  return JSON.parse(payload.toString('utf8')) as Record<string, unknown>
}

/** Send graceful shutdown frame to the native helper. */
export function sendHelperShutdown(socketFd: number, sequencer: MonotonicChannelSequencer): void {
  const frame = sequencer.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))
  writeAllFd(socketFd, frame)
}

function invokedAsAssistWorker(argv: readonly string[]): boolean {
  const target = argv[1]
  if (target === undefined) return false
  const name = basename(target)
  return name === 'assist-worker.js' || name === 'assist-worker.ts'
}

if (invokedAsAssistWorker(process.argv)) {
  const socketFd = Number(process.env.OCTOPUS_ASSIST_SOCKET_FD)
  const secretFd = Number(process.env.OCTOPUS_ASSIST_SECRET_FD)
  if (!Number.isInteger(socketFd) || socketFd < 3 || !Number.isInteger(secretFd) || secretFd < 3) {
    process.stderr.write('desktop-assist-worker: private supervised child requires inherited socket and secret FDs\n')
    process.exit(2)
  }
  try {
    const { sequencer } = performWorkerChannelHandshake(socketFd, secretFd)
    /* Complete a single verified observation + clean stop cycle when invoked directly in P0 smoke mode. */
    callHelperJson(socketFd, sequencer, { op: 'observe_app' })
    callHelperJson(socketFd, sequencer, { op: 'stop' })
    process.exit(0)
  } catch (error: unknown) {
    process.stderr.write(`desktop-assist-worker: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

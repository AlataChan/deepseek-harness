/**
 * Binary READY-before-peer-check handshake and monotonic sequenced framing
 * shared between the signed native helper and sealed Node worker.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-protocol
 */

import { createHash } from 'node:crypto'

/** Exact byte length of the initial worker READY frame (`OCTA`). */
export const ASSIST_READY_FRAME_SIZE = 32

/** Exact byte length of a sequenced message frame header (`OCFR`). */
export const ASSIST_FRAME_HEADER_SIZE = 18

/** Negotiated protocol version for P0. */
export const ASSIST_PROTOCOL_VERSION = 1

/** Maximum payload size accepted on the helper-worker socketpair (16 MiB). */
export const ASSIST_MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024

/** JSON request/reply wire frame type matching `native-assist/swift/main.swift`. */
export const ASSIST_FRAME_TYPE_JSON = 1

/** Heartbeat wire frame type matching `native-assist/swift/main.swift`. */
export const ASSIST_FRAME_TYPE_HEARTBEAT = 2

/** Shutdown wire frame type matching `native-assist/swift/main.swift`. */
export const ASSIST_FRAME_TYPE_SHUTDOWN = 3

const VALID_ASSIST_FRAME_TYPES = new Set<number>([
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_SHUTDOWN,
])

const READY_MAGIC = Buffer.from('OCTA', 'ascii')
const FRAME_MAGIC = Buffer.from('OCFR', 'ascii')

/** Decoded fixed-size READY frame. */
export interface AssistReadyFrame {
  readonly protocolVersion: number
  readonly seq: bigint
  readonly flags: number
}

/** Decoded sequenced message frame. */
export interface AssistMessageFrame {
  readonly seq: bigint
  readonly frameType: number
  readonly payload: Buffer
}

/**
 * Encode the 32-byte worker READY frame sent BEFORE peer identity lookup.
 * Carries only protocol version, sequence (`1n`), and flags (`0`) — never secrets or authority.
 * @param protocolVersion - protocol version (defaults to {@link ASSIST_PROTOCOL_VERSION}).
 * @param seq - initial sequence number (must be `1n`).
 * @param flags - reserved flags (must be `0`).
 * @returns exact 32-byte buffer.
 */
export function encodeReadyFrame(
  protocolVersion: number = ASSIST_PROTOCOL_VERSION,
  seq: bigint = 1n,
  flags: number = 0,
): Buffer {
  const buf = Buffer.alloc(ASSIST_READY_FRAME_SIZE)
  READY_MAGIC.copy(buf, 0)
  buf.writeUInt32BE(protocolVersion, 4)
  buf.writeBigUInt64BE(seq, 8)
  buf.writeUInt32BE(flags, 16)
  return buf
}

/**
 * Decode and validate a 32-byte READY frame, rejecting short frames, bad magic,
 * incompatible protocol versions, non-initial sequences, or unexpected flags.
 * @param buf - received bytes.
 * @returns validated {@link AssistReadyFrame}.
 */
export function decodeReadyFrame(buf: Buffer): AssistReadyFrame {
  if (buf.length !== ASSIST_READY_FRAME_SIZE) {
    throw new Error(`desktop-assist: invalid READY frame length ${String(buf.length)} (expected ${String(ASSIST_READY_FRAME_SIZE)})`)
  }
  if (!buf.subarray(0, 4).equals(READY_MAGIC)) {
    throw new Error('desktop-assist: invalid READY frame magic')
  }
  const protocolVersion = buf.readUInt32BE(4)
  if (protocolVersion !== ASSIST_PROTOCOL_VERSION) {
    throw new Error(`desktop-assist: incompatible READY protocol version ${String(protocolVersion)}`)
  }
  const seq = buf.readBigUInt64BE(8)
  if (seq !== 1n) {
    throw new Error(`desktop-assist: unexpected READY sequence ${String(seq)}`)
  }
  const flags = buf.readUInt32BE(16)
  if (flags !== 0) {
    throw new Error(`desktop-assist: unexpected READY flags ${String(flags)}`)
  }
  return { protocolVersion, seq, flags }
}

/**
 * Encode a length-prefixed sequenced message frame (`OCFR`).
 * @param seq - monotonic positive sequence number.
 * @param frameType - wire frame type discriminant.
 * @param payload - raw payload bytes.
 * @returns encoded wire buffer.
 */
export function encodeMessageFrame(seq: bigint, frameType: number, payload: Buffer): Buffer {
  if (seq < 1n) {
    throw new Error(`desktop-assist: frame sequence must be >= 1 (got ${String(seq)})`)
  }
  if (!VALID_ASSIST_FRAME_TYPES.has(frameType)) {
    throw new Error(`desktop-assist: unsupported frame type ${String(frameType)}`)
  }
  if (payload.length > ASSIST_MAX_FRAME_PAYLOAD_BYTES) {
    throw new Error(`desktop-assist: frame payload exceeds limit (${String(payload.length)} bytes)`)
  }
  const out = Buffer.alloc(ASSIST_FRAME_HEADER_SIZE + payload.length)
  FRAME_MAGIC.copy(out, 0)
  out.writeBigUInt64BE(seq, 4)
  out.writeUInt16BE(frameType, 12)
  out.writeUInt32BE(payload.length, 14)
  payload.copy(out, ASSIST_FRAME_HEADER_SIZE)
  return out
}

/**
 * Decode a framed message header and enforce expected monotonic sequence.
 * @param header - exact 18-byte header buffer.
 * @param expectedSeq - exact next expected sequence number.
 * @returns validated header metadata.
 */
export function decodeMessageHeader(
  header: Buffer,
  expectedSeq: bigint,
): { readonly seq: bigint; readonly frameType: number; readonly payloadLength: number } {
  if (header.length !== ASSIST_FRAME_HEADER_SIZE) {
    throw new Error(`desktop-assist: short frame header (${String(header.length)} bytes)`)
  }
  if (!header.subarray(0, 4).equals(FRAME_MAGIC)) {
    throw new Error('desktop-assist: invalid frame magic')
  }
  const seq = header.readBigUInt64BE(4)
  if (seq !== expectedSeq) {
    throw new Error(`desktop-assist: sequence mismatch (expected ${String(expectedSeq)}, got ${String(seq)})`)
  }
  const frameType = header.readUInt16BE(12)
  if (!VALID_ASSIST_FRAME_TYPES.has(frameType)) {
    throw new Error(`desktop-assist: unsupported frame type ${String(frameType)}`)
  }
  const payloadLength = header.readUInt32BE(14)
  if (payloadLength > ASSIST_MAX_FRAME_PAYLOAD_BYTES) {
    throw new Error(`desktop-assist: frame payload length exceeds limit (${String(payloadLength)})`)
  }
  return { seq, frameType, payloadLength }
}

/**
 * Stateful monotonic sequence tracker for one bidirectional helper-worker channel.
 * Rejects duplicates, gaps, replays, and unexpected sequences.
 */
export class MonotonicChannelSequencer {
  private nextTxSeq: bigint
  private nextRxSeq: bigint

  /**
   * @param initialTxSeq - first outbound sequence number (worker starts at `2n` after READY=`1n`; helper starts at `1n`).
   * @param initialRxSeq - first expected inbound sequence number.
   */
  constructor(initialTxSeq: bigint, initialRxSeq: bigint) {
    this.nextTxSeq = initialTxSeq
    this.nextRxSeq = initialRxSeq
  }

  /**
   * Allocate the next outbound sequence number and encode a wire frame.
   * @param frameType - wire frame type identifier (`JSON`, `HEARTBEAT`, or `SHUTDOWN`).
   * @param payload - raw frame payload bytes.
   * @returns encoded binary wire frame buffer.
   */
  encodeNext(frameType: number, payload: Buffer): Buffer {
    const seq = this.nextTxSeq
    this.nextTxSeq += 1n
    return encodeMessageFrame(seq, frameType, payload)
  }

  /**
   * Validate an inbound header against the exact expected sequence and advance on match.
   * @param header - fixed-size inbound frame header bytes.
   * @returns decoded sequence number, frame type, and payload byte length.
   */
  acceptHeader(header: Buffer): { readonly seq: bigint; readonly frameType: number; readonly payloadLength: number } {
    const decoded = decodeMessageHeader(header, this.nextRxSeq)
    this.nextRxSeq += 1n
    return decoded
  }
}

/**
 * Derive the channel authentication digest from raw one-time secret bytes without persisting the secret.
 * @param secretBytes - raw 32-byte secret received over the inherited one-time pipe.
 * @returns SHA-256 hex digest matching the helper's `channelAuthDigest` field.
 */
export function computeChannelAuthDigest(secretBytes: Buffer): string {
  return createHash('sha256').update(secretBytes.toString('hex'), 'utf8').digest('hex')
}

/**
 * Overwrite a secret buffer in place with zeroes before releasing references.
 * @param buffer - sensitive buffer to clear.
 */
export function scrubSecretBuffer(buffer: Buffer): void {
  buffer.fill(0)
}

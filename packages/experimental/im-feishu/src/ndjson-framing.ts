/** Bounded framing shared by tenant and host administration IPC.
 * @module @deepseek-ai/dsh-experimental-im-feishu/ndjson-framing
 */
import { StringDecoder } from 'node:string_decoder'

/** Bounded frame ceiling (1 MiB) to guard memory against malformed or hostile wire lines. */
export const MAX_FRAME_BYTES = 1024 * 1024

/**
 * Line-delimited JSON decoder with bounded raw UTF-8 byte counting and split-sequence preservation.
 */
export class NdjsonLineBuffer {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private readonly maxFrameBytes: number

  /**
   * @param maxFrameBytes - Maximum allowed size in raw UTF-8 bytes for a single frame.
   * @throws TypeError if maxFrameBytes is not a positive safe integer.
   */
  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      throw new TypeError(`maxFrameBytes must be a positive integer: ${maxFrameBytes}`)
    }
    this.maxFrameBytes = maxFrameBytes
  }

  /**
   * Append raw buffer chunk or string and extract completed newline-delimited frames.
   * Counts raw UTF-8 bytes before trimming whitespace to prevent padding bypasses.
   *
   * @param chunk - Incoming Buffer or string chunk.
   * @returns Array of parsed JSON values.
   * @throws Error if any uncompleted line, raw frame, or residual buffer exceeds maxFrameBytes.
   */
  push(chunk: Buffer | string): unknown[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    this.buffer += text

    // Check uncompleted buffer before extracting lines
    if (!this.buffer.includes('\n') && Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
      this.buffer = ''
      throw new Error(`Frame size exceeded maximum limit of ${this.maxFrameBytes} bytes`)
    }

    const messages: unknown[] = []
    let newlineIndex: number
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const rawFrame = this.buffer.slice(0, newlineIndex)
      this.buffer = this.buffer.slice(newlineIndex + 1)

      // Count RAW UTF-8 bytes BEFORE trim to prevent whitespace-padded bypasses
      if (Buffer.byteLength(rawFrame, 'utf8') > this.maxFrameBytes) {
        this.buffer = ''
        throw new Error(`Frame size exceeded maximum limit of ${this.maxFrameBytes} bytes`)
      }

      const line = rawFrame.trim()
      if (line.length > 0) {
        messages.push(JSON.parse(line))
      }
    }

    // Residual buffer after processing all complete lines
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
      this.buffer = ''
      throw new Error(`Residual buffer size exceeded maximum limit of ${this.maxFrameBytes} bytes`)
    }

    return messages
  }
}

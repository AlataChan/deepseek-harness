/**
 * Private supervised single-task assistance worker (`lib/assist-worker.js`) launched
 * directly from `.app` resources by the signed Octopus native helper.
 * Performs READY-before-peer-check handshake, reads the one-time secret from the
 * inherited pipe (clearing secret buffers immediately), verifies the launch ticket,
 * mounts a closed Cordis composition (`LlmRuntime`, `SessionStore`, `SessionProjectionRegistry`,
 * `SystemPrompt`, `ToolRuntime`, `AgentRegistry`, `JsonlSessionPersistence`, `AgentLoop`)
 * with ONLY the strict `DeepSeekAdapter` (`inlineImagesOnly: true`, `beforeDispatch`,
 * `assertDispatchSync`), mode-scoped fixed tools (`observe_app`, `point_to_control`,
 * and `propose_edit` in edit mode), worker-exclusive `AssistActionsWriter`, file-only
 * managed credentials, and read-only `.anonymous-user-id` — without loading user profile
 * layers, extensions, ambient env, or writable `$DSH_HOME/profiles/desktop` copies.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-worker
 */

import { closeSync, readSync, writeSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { Socket } from 'node:net'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import LlmRuntime, { createUserMessage, LlmError, type ContentBlock, type ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
  DeepSeekAdapter,
  resolveAdapterOptions,
  type DeepSeekCatalogModel,
} from '@deepseek-ai/dsh-llm-deepseek'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  intersectAssistPolicyWithSealedCeiling,
  loadSealedAssistPolicy,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
  type UiActionAllowlistEntry,
} from './assist-config.ts'
import { AssistActionsWriter } from './assist-actions-store.ts'
export { AssistActionsWriter } from './assist-actions-store.ts'
import {
  createAssistSessionImageCoordinator,
  createLocalAssistAttachmentPort,
  parseHelperMaskedView,
  reconcileAssistOrphanAttachments,
  sanitizeObserveImageLimits,
  type AssistSessionImageCoordinator,
} from './assist-masked-attachments.ts'
export { readAssistOrphanReport, reconcileAssistOrphanAttachments } from './assist-masked-attachments.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  ASSIST_MAX_FRAME_PAYLOAD_BYTES,
  computeChannelAuthDigest,
  encodeReadyFrame,
  MonotonicChannelSequencer,
  scrubSecretBuffer,
} from './assist-protocol.ts'
import {
  DESKTOP_ASSIST_PRESET_ID,
  DESKTOP_ASSIST_TOOL_NAMES,
  DesktopAssistRuntime,
  loadAssistManagedCredential,
  readAssistAnonymousUserId,
  sanitizeAssistSpeakText,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperEditExecutionResult,
  type HelperUiActionExecutionResult,
  type HelperWindowRecord,
} from './assist-service.ts'

/** Hardware-attributed follow-up turn dispatched by the native helper under an active paired grant. */
export interface AssistFollowupTurnEvent {
  readonly turnSeq: number
  readonly supersedesTurnSeq?: number
  readonly text: string
  readonly inputModality: 'voice' | 'bar-text'
  readonly expectedRevocationSeq: number
  readonly resumeFromPaused: boolean
}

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
  writeAllFd(socketFd, encodeReadyFrame())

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

  const sequencer = new MonotonicChannelSequencer(2n, 1n)
  const header = readExactFd(socketFd, ASSIST_FRAME_HEADER_SIZE)
  const decoded = sequencer.acceptHeader(header)
  if (decoded.frameType !== ASSIST_FRAME_TYPE_JSON) {
    throw new Error(`desktop-assist-worker: expected JSON launch ticket frame (got type ${String(decoded.frameType)})`)
  }
  const bodyBuf = readExactFd(socketFd, decoded.payloadLength)
  const rawParsed: unknown = JSON.parse(bodyBuf.toString('utf8'))
  if (typeof rawParsed !== 'object' || rawParsed === null || Array.isArray(rawParsed)) {
    throw new Error('desktop-assist-worker: launch ticket payload must be a JSON object')
  }
  const parsed = rawParsed as Record<string, unknown>
  if (parsed.type !== 'launch_ticket' || parsed.channelAuthDigest !== authDigest) {
    throw new Error('desktop-assist-worker: launch ticket channelAuthDigest mismatch')
  }
  return { sequencer, ticketPayload: parsed }
}

/**
 * Send one JSON request over the authenticated helper channel and await the matching sequenced JSON reply.
 * Strictly separates control frames: shutdown frames invoke `onShutdown` and abort immediately;
 * heartbeat or unknown frame types are rejected without ever being parsed as operation responses.
 * @param socketFd - inherited Unix socketpair descriptor.
 * @param sequencer - bidirectional monotonic sequencer.
 * @param request - JSON request object.
 * @param onShutdown - optional callback invoked immediately when a shutdown frame arrives.
 * @returns decoded JSON response object.
 */
export function callHelperJson(
  socketFd: number,
  sequencer: MonotonicChannelSequencer,
  request: Record<string, unknown>,
  onShutdown?: () => void,
): Record<string, unknown> {
  const frame = sequencer.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(request), 'utf8'))
  writeAllFd(socketFd, frame)
  const hdr = readExactFd(socketFd, ASSIST_FRAME_HEADER_SIZE)
  const meta = sequencer.acceptHeader(hdr)
  if (meta.frameType === ASSIST_FRAME_TYPE_SHUTDOWN) {
    if (meta.payloadLength > 0) readExactFd(socketFd, meta.payloadLength)
    onShutdown?.()
    throw new Error('desktop-assist-worker: received shutdown frame from helper')
  }
  if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
    if (meta.payloadLength > 0) readExactFd(socketFd, meta.payloadLength)
    throw new Error('desktop-assist-worker: unexpected heartbeat frame while awaiting JSON reply')
  }
  if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) {
    throw new Error(`desktop-assist-worker: expected JSON reply frame (got type ${String(meta.frameType)})`)
  }
  const payload = meta.payloadLength > 0 ? readExactFd(socketFd, meta.payloadLength) : Buffer.alloc(0)
  const parsed: unknown = JSON.parse(payload.toString('utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('desktop-assist-worker: helper reply payload must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/**
 * Send graceful shutdown frame to the native helper.
 * @param socketFd - inherited Unix socketpair file descriptor.
 * @param sequencer - outbound/inbound monotonic frame sequencer.
 */
export function sendHelperShutdown(socketFd: number, sequencer: MonotonicChannelSequencer): void {
  const frame = sequencer.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))
  writeAllFd(socketFd, frame)
}

function mapNativeEditOutcome(code: number): HelperEditExecutionResult['outcome'] {
  switch (code) {
    case 1: return 'refused-focused'
    case 2: return 'refused-quiet-period'
    case 3: return 'refused-value-changed'
    case 4: return 'refused-revoked'
    case 5: return 'verified'
    case 6: return 'readback-mismatch'
    case 7: return 'readback-timeout'
    case 8: return 'revoked-after-submission'
    case 9: return 'ax-error'
    default: return 'refused-before-submission'
  }
}

function mapNativeUiActionOutcome(code: number): HelperUiActionExecutionResult['outcome'] {
  switch (code) {
    case 1: return 'refused-requires-user-click'
    case 2: return 'refused-quiet-period'
    case 3: return 'refused-precondition'
    case 4: return 'refused-revoked'
    case 5: return 'verified'
    case 6: return 'verify-timeout'
    case 7: return 'revoked-after-submission'
    case 8: return 'ax-error'
    default: return 'refused-before-submission'
  }
}

/**
 * Asynchronous helper bridge over the authenticated Unix socketpair (`net.Socket`) that
 * consumes helper-initiated `SHUTDOWN` frames independently of active HTTP requests or
 * tool waits, immediately revoking the active runtime with zero subsequent requests or edits.
 * @param socketFd - inherited authenticated Unix socketpair FD.
 * @param sequencer - monotonic wire frame sequencer.
 * @param onShutdown - optional callback fired immediately on helper shutdown/EOF.
 * @param options - mode, control-event callback, and heartbeat interval.
 * @returns asynchronous {@link AssistHelperBridge} with worker lifecycle and Stop ACK controls.
 */
export function createAsyncSocketHelperBridge(
  socketFd: number,
  sequencer: MonotonicChannelSequencer,
  onShutdown?: () => void,
  options?: {
    readonly mode?: 'guide' | 'edit'
    readonly onControlEvent?: (
      action: 'next' | 'resume' | 'takeover' | 'barge_in_drain' | 'barge_in_pause',
      revocationSeq?: number,
      paused?: boolean,
      turnSeq?: number,
    ) => void
    readonly onTurnEvent?: (event: AssistFollowupTurnEvent) => void
    readonly heartbeatIntervalMs?: number
  },
): AssistHelperBridge & {
  notifyWorkerReady(sessionId: string, timeoutMs?: number): Promise<void>
  notifyWorkerSetupError(code: string, detail: string, timeoutMs?: number): Promise<void>
  notifyWorkerResult(input: {
    readonly sessionId: string
    readonly outcome: string
    readonly verifiedEdits: number
    readonly summary: string
    readonly error?: string
  }, timeoutMs?: number): Promise<void>
  notifyTurnCompleted(input: {
    readonly sessionId: string
    readonly turnSeq: number
    readonly outcome: 'completed' | 'error'
    readonly verifiedEdits: number
    readonly verifiedActions: number
    readonly summary: string
    readonly speakText: string
  }, timeoutMs?: number): Promise<void>
  notifyTurnSettled(input: {
    readonly sessionId: string
    readonly turnSeq: number
    readonly settledState: 'paused' | 'unresolved'
    readonly settledReason: 'clean' | 'uncertain_ui_action' | 'unresolved'
  }, timeoutMs?: number): Promise<void>
  sendStopAndAwaitAck(timeoutMs?: number, minRevocationSeq?: number): Promise<Record<string, unknown>>
  isClosed(): boolean
  close(): void
} {
  const sock = new Socket({ fd: socketFd, readable: true, writable: true })
  let rxBuf: Buffer = Buffer.alloc(0)
  let closed = false
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let nextRequestId = 0
  let pending: {
    readonly requestId: number
    resolve: (obj: Record<string, unknown>) => void
    reject: (err: Error) => void
  } | undefined

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const failPending = (err: Error): void => {
    const cur = pending
    pending = undefined
    cur?.reject(err)
  }

  const handleClose = (reason: string): void => {
    if (closed) return
    closed = true
    stopHeartbeat()
    onShutdown?.()
    failPending(new Error(reason))
  }

  if (options?.heartbeatIntervalMs !== undefined && options.heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (closed || sock.destroyed) return
      try {
        const frame = sequencer.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.alloc(0))
        sock.write(frame)
      } catch {
        // Ignore transient write errors; socket error/close handlers revoke cleanly.
      }
    }, Math.max(50, Math.floor(options.heartbeatIntervalMs)))
    heartbeatTimer.unref()
  }

  sock.on('data', (chunk: Buffer) => {
    rxBuf = rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuf, chunk])
    while (rxBuf.length >= ASSIST_FRAME_HEADER_SIZE) {
      const peekPayloadLen = rxBuf.readUInt32BE(14)
      if (peekPayloadLen > ASSIST_MAX_FRAME_PAYLOAD_BYTES) {
        handleClose(`desktop-assist-worker: frame payload exceeds limit (${String(peekPayloadLen)} bytes)`)
        sock.destroy()
        return
      }
      const totalLen = ASSIST_FRAME_HEADER_SIZE + peekPayloadLen
      if (rxBuf.length < totalLen) {
        return
      }
      let meta
      try {
        meta = sequencer.acceptHeader(rxBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
      } catch (err: unknown) {
        handleClose(err instanceof Error ? err.message : String(err))
        sock.destroy()
        return
      }
      const payload = rxBuf.subarray(ASSIST_FRAME_HEADER_SIZE, totalLen)
      rxBuf = rxBuf.subarray(totalLen)

      if (meta.frameType === ASSIST_FRAME_TYPE_SHUTDOWN) {
        handleClose('desktop-assist-worker: received asynchronous shutdown frame from helper')
        sock.destroy()
        return
      }
      if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
        /* Consume helper heartbeat_ack without disturbing any in-flight JSON RPC, failing closed on stop/unhealthy/paused! */
        try {
          if (payload.length > 0) {
            const parsedAck: unknown = JSON.parse(payload.toString('utf8'))
            if (typeof parsedAck !== 'object' || parsedAck === null || Array.isArray(parsedAck)) {
              throw new Error('non-object heartbeat_ack')
            }
            const ack = parsedAck as Record<string, unknown>
            if (ack.stopFlag === true) {
              handleClose('desktop-assist-worker: helper heartbeat_ack signaled stopFlag')
              sock.destroy()
              return
            }
            if (options?.mode === 'edit' && ack.tapHealthy === false) {
              handleClose('desktop-assist-worker: helper heartbeat_ack signaled unhealthy input observer in edit mode')
              sock.destroy()
              return
            }
            if (ack.pausedFlag === true) {
              const revSeq = typeof ack.revocationSeq === 'number' ? ack.revocationSeq : undefined
              options?.onControlEvent?.('takeover', revSeq, true)
            }
          }
        } catch {
          handleClose('desktop-assist-worker: malformed helper heartbeat_ack payload')
          sock.destroy()
          return
        }
        continue
      }
      if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) {
        handleClose(`desktop-assist-worker: unexpected helper frame type ${String(meta.frameType)}`)
        sock.destroy()
        return
      }
      try {
        const parsed: unknown = JSON.parse(payload.toString('utf8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          failPending(new Error('desktop-assist-worker: helper reply payload must be a JSON object'))
          continue
        }
        const obj = parsed as Record<string, unknown>
        if (obj.type === 'control_event') {
          if (obj.action === 'barge_in_drain') {
            const turnSeq = typeof obj.turnSeq === 'number' && Number.isSafeInteger(obj.turnSeq) && obj.turnSeq >= 1
              ? obj.turnSeq
              : undefined
            if (turnSeq !== undefined) {
              options?.onControlEvent?.('barge_in_drain', undefined, undefined, turnSeq)
            }
            continue
          }
          if (
            obj.action === 'next'
            || obj.action === 'resume'
            || obj.action === 'takeover'
            || obj.action === 'barge_in_pause'
          ) {
            const paused = typeof obj.paused === 'boolean' ? obj.paused : undefined
            if (typeof obj.revocationSeq !== 'number' || !Number.isFinite(obj.revocationSeq) || obj.revocationSeq < 0) {
              /* Reject advancing control events that lack a valid numeric revocationSeq; fail closed when paused! */
              if (obj.action === 'takeover' || obj.action === 'barge_in_pause' || paused === true) {
                options?.onControlEvent?.(obj.action === 'barge_in_pause' ? 'barge_in_pause' : 'takeover', undefined, paused ?? true)
              }
              continue
            }
            options?.onControlEvent?.(obj.action, obj.revocationSeq, paused)
            continue
          }
          continue
        }
        if (obj.type === 'turn_event') {
          if (
            obj.op === 'submit_followup_turn'
            && typeof obj.turnSeq === 'number'
            && Number.isSafeInteger(obj.turnSeq)
            && obj.turnSeq >= 2
            && typeof obj.text === 'string'
            && (obj.inputModality === 'voice' || obj.inputModality === 'bar-text')
            && typeof obj.expectedRevocationSeq === 'number'
            && Number.isSafeInteger(obj.expectedRevocationSeq)
            && obj.expectedRevocationSeq >= 0
            && typeof obj.resumeFromPaused === 'boolean'
          ) {
            const supersedes = typeof obj.supersedesTurnSeq === 'number'
              && Number.isSafeInteger(obj.supersedesTurnSeq)
              && obj.supersedesTurnSeq >= 1
              ? obj.supersedesTurnSeq
              : undefined
            options?.onTurnEvent?.({
              turnSeq: obj.turnSeq,
              ...(supersedes === undefined ? {} : { supersedesTurnSeq: supersedes }),
              text: obj.text,
              inputModality: obj.inputModality,
              expectedRevocationSeq: obj.expectedRevocationSeq,
              resumeFromPaused: obj.resumeFromPaused,
            })
          }
          continue
        }
        const cur = pending
        if (cur === undefined) {
          continue
        }
        if (obj.requestId !== undefined && obj.requestId !== cur.requestId) {
          failPending(new Error(
            `desktop-assist-worker: mismatched rpc_reply requestId (${JSON.stringify(obj.requestId)} !== ${String(cur.requestId)})`,
          ))
          continue
        }
        pending = undefined
        cur.resolve(obj)
      } catch (err: unknown) {
        failPending(err instanceof Error ? err : new Error(String(err)))
      }
    }
  })

  sock.on('end', () => { handleClose('desktop-assist-worker: helper socket closed (EOF)') })
  sock.on('close', () => { handleClose('desktop-assist-worker: helper socket closed') })
  sock.on('error', (err) => { handleClose(`desktop-assist-worker: helper socket error: ${err.message}`) })

  const requestJson = (
    req: Record<string, unknown> & { readonly op: string },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> => {
    if (closed) {
      return Promise.reject(new Error('desktop-assist-worker: helper channel is closed'))
    }
    if (pending !== undefined) {
      return Promise.reject(new Error('desktop-assist-worker: concurrent helper JSON requests are forbidden'))
    }
    return new Promise((resolveReq, rejectReq) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const requestId = ++nextRequestId
      const finishResolve = (obj: Record<string, unknown>): void => {
        if (timer !== undefined) clearTimeout(timer)
        resolveReq(obj)
      }
      const finishReject = (err: Error): void => {
        if (timer !== undefined) clearTimeout(timer)
        rejectReq(err)
      }
      const entry = { requestId, resolve: finishResolve, reject: finishReject }
      pending = entry
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          pending = undefined
          closed = true
          stopHeartbeat()
          sock.destroy()
          finishReject(new Error(`desktop-assist-worker: helper op '${req.op}' timed out after ${String(timeoutMs)} ms`))
        }, Math.max(50, timeoutMs))
        timer.unref()
      }
      try {
        const frame = sequencer.encodeNext(
          ASSIST_FRAME_TYPE_JSON,
          Buffer.from(JSON.stringify({ ...req, requestId }), 'utf8'),
        )
        sock.write(frame)
      } catch (err: unknown) {
        if (pending === entry) pending = undefined
        finishReject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  return {
    async observeApp(_targetPid, observeOpts) {
      const imageLimits = sanitizeObserveImageLimits(observeOpts?.imageLimits)
      const resp = await requestJson({
        op: 'observe_app',
        ...(imageLimits === undefined ? {} : { imageLimits }),
      })
      const maskedView = resp.ok === true ? parseHelperMaskedView(resp.maskedView) : undefined
      return {
        ok: resp.ok === true,
        revocationSeq: typeof resp.revocationSeq === 'number' ? resp.revocationSeq : 0,
        secureReadsAttempted: typeof resp.secureReadsAttempted === 'number' ? resp.secureReadsAttempted : Number.NaN,
        windows: Array.isArray(resp.windows) ? resp.windows as readonly HelperWindowRecord[] : [],
        ...(maskedView === undefined ? {} : { maskedView }),
        ...(typeof resp.error === 'string' ? { error: resp.error } : {}),
      }
    },
    async pointToControl(input) {
      const resp = await requestJson({
        op: 'point_to_control',
        windowIndex: input.windowIndex,
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        label: input.label,
        instruction: input.instruction ?? input.label,
        staticLabel: input.staticLabel ?? input.controlTitle,
        ...(input.speakText === undefined ? {} : { speakText: input.speakText }),
      })
      return {
        ok: resp.ok === true,
        fallbackToText: resp.fallbackToText !== false,
        detail: typeof resp.detail === 'string' ? resp.detail : 'text fallback',
      }
    },
    async proposeEdit(input) {
      const resp = await requestJson({
        op: 'propose_edit',
        ...(input.elementToken === undefined ? {} : { elementToken: input.elementToken }),
        ...(input.expectedEditRevision === undefined ? {} : { expectedEditRevision: input.expectedEditRevision }),
        ...(input.controlRole === undefined ? {} : { controlRole: input.controlRole }),
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        windowIndex: input.windowIndex,
        expectedWindowTitle: input.expectedWindowTitle,
        expectedDocument: input.expectedDocument,
        expectedPrevSha256: input.expectedPrevSha256,
        newValue: input.newValue,
        expectedRevocationSeq: input.expectedRevocationSeq,
      })
      const rawOutcome = resp.outcome
      const validOutcome = typeof rawOutcome === 'number'
        && Number.isInteger(rawOutcome)
        && rawOutcome >= 0
        && rawOutcome <= 9
      const contradictoryVerified = rawOutcome === 5 && resp.ok !== true
      if (!validOutcome || contradictoryVerified) {
        return {
          outcome: 'ax-error',
          detail: typeof resp.detail === 'string' && resp.detail.length > 0
            ? resp.detail
            : 'malformed or contradictory helper edit reply',
        }
      }
      return {
        outcome: mapNativeEditOutcome(rawOutcome),
        detail: typeof resp.detail === 'string' ? resp.detail : '',
      }
    },
    async performUiAction(input) {
      const resp = await requestJson({
        op: 'perform_ui_action',
        ...(input.elementToken === undefined ? {} : { elementToken: input.elementToken }),
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        controlRole: input.controlRole,
        windowIndex: input.windowIndex,
        expectedWindowTitle: input.expectedWindowTitle,
        expectedDocument: input.expectedDocument,
        action: input.action,
        ...(input.desiredChecked === undefined ? {} : { desiredChecked: input.desiredChecked }),
        expectedRevocationSeq: input.expectedRevocationSeq,
      })
      const rawOutcome = resp.outcome
      const validOutcome = typeof rawOutcome === 'number'
        && Number.isInteger(rawOutcome)
        && rawOutcome >= 0
        && rawOutcome <= 8
      const contradictoryVerified = rawOutcome === 5 && resp.ok !== true
      if (!validOutcome || contradictoryVerified) {
        return {
          outcome: 'ax-error',
          detail: typeof resp.detail === 'string' && resp.detail.length > 0
            ? resp.detail
            : 'malformed or contradictory helper UI action reply',
        }
      }
      return {
        outcome: mapNativeUiActionOutcome(rawOutcome),
        detail: typeof resp.detail === 'string' ? resp.detail : '',
      }
    },
    async notifyWorkerReady(sessionId: string, timeoutMs: number = 1500) {
      const ack = await requestJson({ op: 'worker_ready', sessionId }, timeoutMs)
      const sessionMismatch = ack.sessionId !== undefined && ack.sessionId !== sessionId
      const opMismatch = ack.op !== undefined && ack.op !== 'worker_ready'
      if (ack.ok !== true || sessionMismatch || opMismatch) {
        const errText = typeof ack.error === 'string' && ack.error.length > 0
          ? ack.error
          : sessionMismatch
            ? 'sessionId mismatch'
            : opMismatch
              ? 'op mismatch'
              : 'rejected'
        throw new Error(`desktop-assist-worker: helper rejected worker_ready (${errText})`)
      }
    },
    async notifyWorkerSetupError(code: string, detail: string, timeoutMs: number = 1500) {
      await requestJson({ op: 'worker_setup_error', code, detail }, timeoutMs)
    },
    async notifyWorkerResult(input, timeoutMs: number = 1500) {
      const ack = await requestJson({
        op: 'worker_result',
        sessionId: input.sessionId,
        outcome: input.outcome,
        verifiedEdits: input.verifiedEdits,
        summary: input.summary,
        ...(input.error === undefined ? {} : { error: input.error }),
      }, timeoutMs)
      if (ack.ok !== true) {
        const errText = typeof ack.error === 'string' ? ack.error : 'unknown'
        throw new Error(`desktop-assist-worker: helper rejected worker_result (${errText})`)
      }
    },
    async notifyTurnCompleted(input, timeoutMs: number = 1500) {
      await requestJson({
        op: 'turn_completed',
        sessionId: input.sessionId,
        turnSeq: input.turnSeq,
        outcome: input.outcome,
        verifiedEdits: input.verifiedEdits,
        verifiedActions: input.verifiedActions,
        summary: input.summary,
        speakText: input.speakText,
      }, timeoutMs)
    },
    async notifyTurnSettled(input, timeoutMs: number = 1500) {
      await requestJson({
        op: 'turn_settled',
        sessionId: input.sessionId,
        turnSeq: input.turnSeq,
        settledState: input.settledState,
        settledReason: input.settledReason,
      }, timeoutMs)
    },
    async sendStopAndAwaitAck(timeoutMs: number = 1500, minRevocationSeq: number = 0) {
      const ack = await requestJson({ op: 'stop' }, timeoutMs)
      if (ack.ok !== true || typeof ack.revocationSeq !== 'number' || ack.revocationSeq <= minRevocationSeq) {
        throw new Error(
          `desktop-assist-worker: stale or invalid Stop ACK (revocationSeq=${String(ack.revocationSeq)}, expected > ${String(minRevocationSeq)})`,
        )
      }
      return ack
    },
    isClosed() {
      return closed
    },
    close() {
      closed = true
      stopHeartbeat()
      failPending(new Error('desktop-assist-worker: helper bridge closed'))
      sock.destroy()
    },
  }
}

/**
 * Create a live {@link AssistHelperBridge} backed by the authenticated helper socketpair.
 * @param socketFd - inherited authenticated Unix socketpair FD.
 * @param sequencer - monotonic wire frame sequencer.
 * @param onShutdown - optional callback fired when a shutdown frame arrives.
 * @returns synchronous-socket {@link AssistHelperBridge}.
 */
export function createSocketHelperBridge(
  socketFd: number,
  sequencer: MonotonicChannelSequencer,
  onShutdown?: () => void,
): AssistHelperBridge {
  const rejectSync = (error: unknown): Promise<never> => Promise.reject(
    error instanceof Error ? error : new Error(String(error)),
  )
  return {
    observeApp(_targetPid, observeOpts) {
      try {
        const imageLimits = sanitizeObserveImageLimits(observeOpts?.imageLimits)
        const resp = callHelperJson(socketFd, sequencer, {
          op: 'observe_app',
          ...(imageLimits === undefined ? {} : { imageLimits }),
        }, onShutdown)
        const maskedView = resp.ok === true ? parseHelperMaskedView(resp.maskedView) : undefined
        return Promise.resolve({
          ok: resp.ok === true,
          revocationSeq: typeof resp.revocationSeq === 'number' ? resp.revocationSeq : 0,
          secureReadsAttempted: typeof resp.secureReadsAttempted === 'number' ? resp.secureReadsAttempted : Number.NaN,
          windows: Array.isArray(resp.windows) ? resp.windows as readonly HelperWindowRecord[] : [],
          ...(maskedView === undefined ? {} : { maskedView }),
          ...(typeof resp.error === 'string' ? { error: resp.error } : {}),
        })
      } catch (error) {
        return rejectSync(error)
      }
    },
    pointToControl(input) {
      try {
        const resp = callHelperJson(socketFd, sequencer, {
          op: 'point_to_control',
          windowIndex: input.windowIndex,
          controlIdentifier: input.controlIdentifier,
          controlTitle: input.controlTitle,
          label: input.label,
        }, onShutdown)
        return Promise.resolve({
          ok: resp.ok === true,
          fallbackToText: resp.fallbackToText !== false,
          detail: typeof resp.detail === 'string' ? resp.detail : 'text fallback',
        })
      } catch (error) {
        return rejectSync(error)
      }
    },
    proposeEdit(input) {
      try {
        const resp = callHelperJson(socketFd, sequencer, {
          op: 'propose_edit',
          ...(input.elementToken === undefined ? {} : { elementToken: input.elementToken }),
          ...(input.expectedEditRevision === undefined ? {} : { expectedEditRevision: input.expectedEditRevision }),
          controlIdentifier: input.controlIdentifier,
          controlTitle: input.controlTitle,
          windowIndex: input.windowIndex,
          expectedWindowTitle: input.expectedWindowTitle,
          expectedDocument: input.expectedDocument,
          expectedPrevSha256: input.expectedPrevSha256,
          newValue: input.newValue,
          expectedRevocationSeq: input.expectedRevocationSeq,
        }, onShutdown)
        const rawOutcome = resp.outcome
        const validOutcome = typeof rawOutcome === 'number'
          && Number.isInteger(rawOutcome)
          && rawOutcome >= 0
          && rawOutcome <= 9
        const contradictoryVerified = rawOutcome === 5 && resp.ok !== true
        if (!validOutcome || contradictoryVerified) {
          return Promise.resolve({
            outcome: 'ax-error',
            detail: typeof resp.detail === 'string' && resp.detail.length > 0
              ? resp.detail
              : 'malformed or contradictory helper edit reply',
          })
        }
        return Promise.resolve({
          outcome: mapNativeEditOutcome(rawOutcome),
          detail: typeof resp.detail === 'string' ? resp.detail : '',
        })
      } catch (error) {
        return rejectSync(error)
      }
    },
  }
}

/**
 * Build the closed mode-scoped tool schemas for desktop assistance.
 * @param mode - assistance mode (`guide` or `edit`).
 * @param uiActionsEnabled - whether guarded `perform_ui_action` is admitted in `edit` mode.
 * @returns fixed array of admitted {@link ToolSchema} definitions.
 */
export function buildAssistToolSchemas(mode: 'guide' | 'edit', uiActionsEnabled: boolean = false): ToolSchema[] {
  const base: ToolSchema[] = [
    {
      name: DESKTOP_ASSIST_TOOL_NAMES.observe,
      description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: DESKTOP_ASSIST_TOOL_NAMES.point,
      description: 'Point to a control by opaque controlRef to guide the user.',
      parameters: {
        type: 'object',
        properties: {
          controlRef: { type: 'string' },
          instruction: { type: 'string' },
        },
        required: ['controlRef', 'instruction'],
        additionalProperties: false,
      },
    },
  ]
  if (mode === 'edit') {
    base.push({
      name: DESKTOP_ASSIST_TOOL_NAMES.edit,
      description: 'Submit one serialized background edit to an allowlisted non-focused text field by opaque controlRef.',
      parameters: {
        type: 'object',
        properties: {
          controlRef: { type: 'string' },
          requestedValue: { type: 'string' },
        },
        required: ['controlRef', 'requestedValue'],
        additionalProperties: false,
      },
    })
    if (uiActionsEnabled) {
      base.push({
        name: DESKTOP_ASSIST_TOOL_NAMES.uiAction,
        description: 'Execute one positively qualified in-window UI control action (press, toggle, or select) by opaque controlRef.',
        parameters: {
          type: 'object',
          properties: {
            controlRef: { type: 'string' },
            action: { type: 'string', enum: ['press', 'toggle', 'select'] },
            desiredChecked: { type: 'boolean' },
          },
          required: ['controlRef', 'action'],
          additionalProperties: false,
        },
      })
    }
  }
  return base
}

function waitForAgentIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function invokeRuntimeRevokeAndPause(
  runtime: DesktopAssistRuntime,
  revocationSeq?: number,
  observedPaused?: boolean,
): void {
  const pause: (seq?: number, paused?: boolean) => void = runtime.revokeAndPause.bind(runtime)
  pause(revocationSeq, observedPaused)
}

/**
 * Execute one sealed assistance worker session wired end-to-end through a real closed
 * Cordis composition (`LlmRuntime`, `SessionStore`, `SessionProjectionRegistry`,
 * `SystemPrompt`, `ToolRuntime`, `AgentRegistry`, `JsonlSessionPersistence`, `AgentLoop`)
 * plus {@link AssistActionsWriter}, {@link loadAssistManagedCredential},
 * {@link readAssistAnonymousUserId}, {@link DesktopAssistRuntime}, and strict
 * {@link DeepSeekAdapter}.
 * @param options - worker home, session/agent IDs, narrowed policy, authenticated launch ticket, helper bridge, and lifecycle callbacks.
 * @returns terminal task outcome, assistant text, observed window count, verified edit count, and model turn count.
 */
export async function runSealedAssistWorkerSession(options: {
  readonly dshHome: string
  readonly sessionId: string
  readonly agentId?: string
  readonly policy: DesktopAssistPolicyConfig
  readonly ticket: AssistLaunchTicket
  readonly helper: AssistHelperBridge
  /** When true (supervised Host mode), leave teardownConfirmed=false for the true Host owner to set after physical teardown. */
  readonly deferTeardownConfirmationToOwner?: boolean
  readonly onRuntimeReady?: (runtime: DesktopAssistRuntime) => void
  readonly onTaskControlReady?: (controls: {
    readonly triggerBargeInDrain: (turnSeq: number) => void
    readonly submitFollowupTurn: (event: AssistFollowupTurnEvent) => void
  }) => void
  readonly onWorkerInitialized?: (sessionId: string) => Promise<void> | void
  readonly onBeforeStop?: (result: {
    readonly sessionId: string
    readonly outcome: 'completed' | 'aborted' | 'error' | 'paused' | 'unresolved'
    readonly verifiedEdits: number
    readonly summary: string
    readonly error?: string
  }) => Promise<void> | void
  readonly onBeforeConfirmTeardown?: (result: {
    readonly ok: boolean
    readonly outcome: 'completed' | 'aborted' | 'error' | 'paused' | 'unresolved'
  }) => Promise<void> | void
}): Promise<{
  readonly ok: boolean
  readonly outcome: 'completed' | 'aborted' | 'error' | 'paused' | 'unresolved'
  readonly error?: string
  readonly text: string
  readonly observedWindows: number
  readonly verifiedEdits: number
  readonly turns: number
}> {
  const dbPath = join(options.dshHome, 'desktop-assist-actions.sqlite')
  const writer = await AssistActionsWriter.open(dbPath, options.policy.actionBusyTimeoutMs)
  const ctx = new Context()
  let runtime: DesktopAssistRuntime | undefined
  let imageCoordinator: AssistSessionImageCoordinator | undefined
  let verifiedEdits = 0
  let turns = 0

  try {
    const cred = await loadAssistManagedCredential(options.dshHome, options.ticket.route.credentialRef)
    const anonId = readAssistAnonymousUserId(options.dshHome)
    const approvedModel: DeepSeekCatalogModel = {
      id: ASSIST_APPROVED_MODEL_ID,
      inputModalities: ['text', 'image'],
      maxTokens: 8192,
    }
    const allowMaskedImages = options.ticket.imagePolicy === 'masked' && options.policy.imageAssistEnabled
    const localAttachmentStore = new LocalAttachmentStore(ctx, { dshHome: options.dshHome })
    const attachmentPort = createLocalAssistAttachmentPort(localAttachmentStore, approvedModel, {
      maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
      maxInlineRequestImageBytes: DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
    }, options.dshHome)
    const isCorrelatedObservationRevocation = (
      errorText: string | undefined,
    ): errorText is 'revoked_during_observation' | 'revoked_or_paused' =>
      errorText === 'revoked_during_observation' || errorText === 'revoked_or_paused'
    type RawObserveResult = Awaited<ReturnType<AssistHelperBridge['observeApp']>>
    let inFlightRawObserve: Promise<void> | undefined
    let pausedDeadlineMs: number | undefined
    let pauseLeaseTimer: ReturnType<typeof setTimeout> | undefined
    const stateListeners = new Set<() => void>()
    const notifyRuntimeStateChanged = (): void => {
      for (const listener of [...stateListeners]) {
        listener()
      }
    }
    const clearPauseLease = (): void => {
      if (pauseLeaseTimer !== undefined) {
        clearTimeout(pauseLeaseTimer)
        pauseLeaseTimer = undefined
      }
      pausedDeadlineMs = undefined
    }
    const drainInFlightObservation = (pendingObs: Promise<void>, sig: AbortSignal): Promise<'drained' | 'aborted'> => {
      const drainBudgetMs = Math.max(
        options.policy.axMessagingTimeoutMs,
        options.policy.helperHeartbeatMs * options.policy.helperHeartbeatMissLimit,
      )
      return new Promise<'drained' | 'aborted'>((resolveDrain, rejectDrain) => {
        let done = false
        const cleanup = (): void => {
          clearTimeout(drainTimer)
          sig.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          done = true
          cleanup()
          resolveDrain('aborted')
        }
        const drainTimer = setTimeout(() => {
          done = true
          cleanup()
          rejectDrain(new Error(
            `desktop-assist-worker: previous helper observation did not settle within ${String(drainBudgetMs)} ms before resume`,
          ))
        }, drainBudgetMs)
        sig.addEventListener('abort', onAbort, { once: true })
        void pendingObs.then(() => {
          if (done) return
          done = true
          cleanup()
          resolveDrain('drained')
        })
      })
    }
    const activeRuntime: DesktopAssistRuntime = new DesktopAssistRuntime(options.policy, {
      observeApp(targetPid) {
        const sig = activeRuntime.getRevocationSignal()
        const isRevoked = (): boolean => sig.aborted
        const revokedResult = (): RawObserveResult => ({
          ok: true,
          revocationSeq: activeRuntime.getLastObservedRevocationSeq(),
          secureReadsAttempted: 0,
          windows: [],
        })
        const runObserved = (): Promise<RawObserveResult> => {
          const observeOpts = allowMaskedImages
            ? {
              imageLimits: {
                maxCropBytes: options.policy.maxCropBytes,
                maxCropPixels: options.policy.maxCropPixels,
              },
            }
            : undefined
          const rawPromise = options.helper.observeApp(targetPid, observeOpts)
          const tracked: Promise<void> = rawPromise.then(
            () => { inFlightRawObserve = undefined },
            () => { inFlightRawObserve = undefined },
          )
          inFlightRawObserve = tracked
          if (isRevoked()) {
            return Promise.resolve(revokedResult())
          }
          return new Promise<RawObserveResult>((resolveObs, rejectObs) => {
            let settled = false
            const resolveRevoked = (): void => {
              settled = true
              resolveObs(revokedResult())
            }
            sig.addEventListener('abort', resolveRevoked, { once: true })
            rawPromise.then(
              (raw) => {
                if (settled) return
                sig.removeEventListener('abort', resolveRevoked)
                if (
                  !raw.ok
                  && !(raw.secureReadsAttempted > 0)
                  && isCorrelatedObservationRevocation(raw.error)
                  && Number.isInteger(raw.revocationSeq)
                  && raw.revocationSeq >= activeRuntime.getLastObservedRevocationSeq()
                ) {
                  invokeRuntimeRevokeAndPause(activeRuntime, raw.revocationSeq, true)
                  settled = true
                  resolveObs(revokedResult())
                  return
                }
                settled = true
                if (!allowMaskedImages && raw.maskedView !== undefined) {
                  const { maskedView: _stripped, ...textOnlyRaw } = raw
                  resolveObs(textOnlyRaw)
                  return
                }
                resolveObs(raw)
              },
              (err: unknown) => {
                sig.removeEventListener('abort', resolveRevoked)
                if (settled) return
                settled = true
                rejectObs(err instanceof Error ? err : new Error(String(err)))
              },
            )
          })
        }
        if (inFlightRawObserve !== undefined) {
          return drainInFlightObservation(inFlightRawObserve, sig).then(drained => (
            drained === 'aborted' ? revokedResult() : runObserved()
          ))
        }
        return runObserved()
      },
      pointToControl: input => options.helper.pointToControl(input),
      proposeEdit: input => options.helper.proposeEdit(input),
      ...(options.helper.performUiAction === undefined
        ? {}
        : {
          performUiAction: input => (
            options.helper.performUiAction?.(input)
            ?? Promise.resolve({ outcome: 'refused-before-submission' as const, detail: 'unavailable' })
          ),
        }),
    }, writer, attachmentPort)
    const origRevokeAndPause = activeRuntime.revokeAndPause.bind(activeRuntime)
    const origResumeFromNative = activeRuntime.resumeFromNative.bind(activeRuntime)
    const origRevokeAndTerminate = activeRuntime.revokeAndTerminate.bind(activeRuntime)
    const armPauseLease = (): void => {
      if (activeRuntime.getState() !== 'paused') return
      if (pausedDeadlineMs !== undefined) return
      pausedDeadlineMs = performance.now() + options.policy.pausedLeaseTimeoutMs
      pauseLeaseTimer = setTimeout(() => {
        pauseLeaseTimer = undefined
        activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
      }, options.policy.pausedLeaseTimeoutMs)
    }
    activeRuntime.revokeAndPause = (...args: Parameters<DesktopAssistRuntime['revokeAndPause']>): void => {
      Reflect.apply(origRevokeAndPause, activeRuntime, args)
      armPauseLease()
      notifyRuntimeStateChanged()
    }
    activeRuntime.resumeFromNative = (revocationSeq?: number): void => {
      if (pausedDeadlineMs !== undefined && performance.now() >= pausedDeadlineMs) {
        activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
        throw new Error('desktop-assist: paused lease expired before native Resume')
      }
      origResumeFromNative(revocationSeq)
      clearPauseLease()
      notifyRuntimeStateChanged()
    }
    activeRuntime.revokeAndTerminate = (termOptions?: { readonly markTeardownConfirmed?: boolean }): void => {
      clearPauseLease()
      origRevokeAndTerminate(termOptions)
      notifyRuntimeStateChanged()
    }
    runtime = activeRuntime
    options.onRuntimeReady?.(activeRuntime)

    /* Closed Cordis composition: NO user profiles, NO extensions, NO ambient env! */
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root: join(options.dshHome, 'sessions') })
    await ctx.plugin(AgentLoop, { agents: [] })

    const endpoint = options.ticket.route.canonicalEndpointUrl
    const baseURL = endpoint.endsWith('/v1/messages') ? endpoint.slice(0, -'/v1/messages'.length) : endpoint
    const systemPrompt = [
      'You are the sealed Octopus Desktop Assistance worker operating on the user-authorized macOS application.',
      '',
      'Rules:',
      '',
      '1. Each user message already includes a fresh Observation snapshot of the available windows and opaque controlRef identifiers; act directly on that Observation first, and call observe_app only after a verified perform_ui_action or propose_edit grants a new observation permit (never repeat observe_app if it returns status: "waiting").',
      '2. In Guide me mode (only observe_app and point_to_control available), guide the user step by step using point_to_control with an observed controlRef and concise instruction.',
      '3. In Do it for me mode (propose_edit available), choose the most relevant editable control (prefer AXTextArea for document or note bodies and AXTextField for single-line form fields) and call propose_edit for at most one control per turn.',
      options.policy.uiActionsEnabled
        ? '4. For routine controls and menu items marked uiActionQualified: true (such as File > New Note), call perform_ui_action at most once per observation using an observed controlRef (toggle checkboxes with desiredChecked, select rows or radio/tab controls, or press controls with uiActionQualified: true). High-impact, pop-up menu button, or unqualified controls (uiActionQualified: false) return requires-user-click and are highlighted for the user; never retry a requires-user-click or uncertain action. When asked to create a new note or document and write text, press the uiActionQualified: true creation control first, call observe_app to inspect the empty editable field, and then call propose_edit.'
        : '4. Never click buttons, send messages, or submit destructive forms. If no editable control matches the task, explain clearly what is visible and stop.',
      '5. After completing the requested edit or guidance, reply concisely in the same language as the user request.',
    ].join('\n')
    const sessionFolder = join(options.dshHome, 'sessions', '_no-cwd', encodeURIComponent(options.sessionId))
    let pendingToolRenderRef: ImageAttachmentRef | undefined
    const errorDetail = (err: unknown): string => (err instanceof Error ? err.message : String(err))
    const flushDurableSessionLog = async (stage: 'dispatch' | 'observe_app' | 'edit'): Promise<void> => {
      try {
        await flushSession()
        activeImageCoordinator?.markFlushedLoggedOccurrences()
      } catch (flushErr: unknown) {
        activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
        const detail = errorDetail(flushErr)
        if (stage === 'dispatch') {
          throw new LlmError(`desktop-assist: durable session persistence flush failed before dispatch: ${detail}`, 'ABORTED')
        }
        throw new Error(`desktop-assist: durable session persistence flush failed before ${stage}: ${detail}`)
      }
    }

    if (allowMaskedImages) {
      imageCoordinator = createAssistSessionImageCoordinator(
        localAttachmentStore,
        activeRuntime,
        () => flushDurableSessionLog('dispatch'),
      )
    }
    const activeImageCoordinator = imageCoordinator

    const sessionId = SessionId(options.sessionId)
    const owningAgentId = String(sessionId)

    const handle = await ctx.agents.create({
      sessionId,
      meta: { agentPreset: DESKTOP_ASSIST_PRESET_ID },
      agentOptions: {
        provider: options.ticket.route.providerId,
        model: options.ticket.route.modelId,
      },
      setup: (agentCtx) => {
        agentCtx.systemPrompt.section({
          name: 'desktop-assist-system',
          order: 0,
          complete: true,
          interpolate: false,
          text: systemPrompt,
        })

        agentCtx.tools.register(defineTool({
          name: DESKTOP_ASSIST_TOOL_NAMES.observe,
          description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
          parameters: {},
          output: {
            schema: { type: 'json' },
            render: (_args, value) => {
              const textBlock: ContentBlock = { type: 'text', text: JSON.stringify(value) }
              const imgRef = pendingToolRenderRef
              pendingToolRenderRef = undefined
              if (imgRef !== undefined) {
                return [textBlock, { type: 'image', attachment: imgRef }]
              }
              return [textBlock]
            },
          },
          async execute(_args, exec): Promise<JsonValue> {
            /* Flush durable session log BEFORE allowing another observation (blocks post-failure reads!). */
            await flushDurableSessionLog('observe_app')
            const toolObsGen = activeRuntime.getGrantGeneration()
            const res = await activeRuntime.executeObserveApp(exec.agent?.id)
            if (
              res.status === 'observed'
              && activeRuntime.getState() === 'active'
              && activeRuntime.getGrantGeneration() === toolObsGen
              && !activeRuntime.getRevocationSignal().aborted
            ) {
              if (res.pendingMaskedView !== undefined) {
                activeImageCoordinator?.stagePending(res.pendingMaskedView)
                pendingToolRenderRef = res.pendingMaskedView.ref
              }
              return JSON.parse(JSON.stringify({ status: res.status, windows: res.windows })) as JsonValue
            }
            return JSON.parse(JSON.stringify({ status: 'waiting' })) as JsonValue
          },
        }))

        agentCtx.tools.register(defineTool({
          name: DESKTOP_ASSIST_TOOL_NAMES.point,
          description: 'Point to a control by opaque controlRef to guide the user.',
          parameters: {
            controlRef: { type: 'string', required: true },
            instruction: { type: 'string', required: true },
          },
          output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          async execute(args, exec): Promise<JsonValue> {
            const res = await activeRuntime.executePointToControl(exec.agent?.id, {
              controlRef: args.controlRef,
              instruction: args.instruction,
            })
            return JSON.parse(JSON.stringify(res)) as JsonValue
          },
        }))

        if (options.ticket.mode === 'edit') {
          agentCtx.tools.register(defineTool({
            name: DESKTOP_ASSIST_TOOL_NAMES.edit,
            description: 'Submit one serialized background edit to an allowlisted non-focused text field by opaque controlRef.',
            parameters: {
              controlRef: { type: 'string', required: true },
              requestedValue: { type: 'string', required: true },
            },
            output: {
              schema: { type: 'json' },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
              presentationMeta: (_args, value) =>
                (value as { readonly presentationMeta: Record<string, JsonValue> }).presentationMeta,
            },
            async execute(args, exec): Promise<JsonValue> {
              /* Flush prior finalized events BEFORE authorizing another edit (covers multi-call turns!). */
              await flushDurableSessionLog('edit')
              const editRes = await activeRuntime.executeProposeEdit(exec.agent?.id, {
                toolCallId: String(exec.callId),
                controlRef: args.controlRef,
                requestedValue: args.requestedValue,
                signal: exec.signal,
              })
              if (editRes.status === 'verified') {
                verifiedEdits += 1
              }
              return JSON.parse(JSON.stringify(editRes)) as JsonValue
            },
          }))

          if (options.policy.uiActionsEnabled) {
            agentCtx.tools.register(defineTool({
              name: DESKTOP_ASSIST_TOOL_NAMES.uiAction,
              description: 'Execute one positively qualified in-window UI control action (press, toggle, or select) by opaque controlRef.',
              parameters: {
                controlRef: { type: 'string', required: true },
                action: { type: 'string', enum: ['press', 'toggle', 'select'], required: true },
                desiredChecked: { type: 'boolean' },
              },
              output: {
                schema: { type: 'json' },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
                presentationMeta: (_args, value) =>
                  (value as { readonly presentationMeta: Record<string, JsonValue> }).presentationMeta,
              },
              async execute(args, exec): Promise<JsonValue> {
                await flushDurableSessionLog('edit')
                const uiRes = await activeRuntime.executePerformUiAction(exec.agent?.id, {
                  toolCallId: String(exec.callId),
                  controlRef: args.controlRef,
                  action: args.action,
                  ...(args.desiredChecked === undefined ? {} : { desiredChecked: args.desiredChecked }),
                  signal: exec.signal,
                })
                return JSON.parse(JSON.stringify(uiRes)) as JsonValue
              },
            }))
          }
        }

        return activeRuntime.consumeTicketForAgentSetup(options.ticket, owningAgentId, options.sessionId)
      },
    })

    let currentPreDispatchGuard = activeRuntime.createPreDispatchGuard(anonId, {
      expectedApiKey: cred.apiKey,
      expectedSystemPrompt: systemPrompt,
      expectedTaskText: options.ticket.taskText,
    })

    const emptyExtensions = Object.freeze({
      fields: Object.freeze({}) as Readonly<Record<string, never>>,
      accept: Promise.resolve.bind(Promise, undefined) as () => Promise<void>,
    })
    const noExtensions = Promise.resolve.bind(Promise, emptyExtensions) as () => Promise<typeof emptyExtensions>
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL,
        models: [approvedModel],
      }),
      resolveAuth: () => Promise.resolve({ headers: { 'x-api-key': cred.apiKey } }),
      resolveUserId: () => anonId,
      prepareExtensions: noExtensions,
      ...(activeImageCoordinator === undefined ? {} : { resolveAttachments: () => activeImageCoordinator.store }),
      inlineImagesOnly: true,
      beforeDispatch: async (req) => {
        /* Durable flush checkpoint BEFORE every model HTTP attempt (blocks second edit when history cannot persist!). */
        await flushDurableSessionLog('dispatch')
        currentPreDispatchGuard(req)
      },
      assertDispatchSync: () => {
        if (activeRuntime.getRevocationSignal().aborted) {
          throw new LlmError('desktop-assist: revoked synchronously before dispatch', 'ABORTED')
        }
      },
    })
    ctx.llm.registerAdapter([ASSIST_APPROVED_PROVIDER_ID], llm)

    async function flushSession(): Promise<void> {
      await ctx.sessions.flush(handle.agent.session)
      const entries = await readdir(sessionFolder)
      const logFile = entries.find(e => e.endsWith('.jsonl') || e.endsWith('.jsonl.zstd'))
      if (logFile === undefined) {
        throw new Error('session JSONL artifact is missing on disk after flush')
      }
      const info = await stat(join(sessionFolder, logFile))
      if (!info.isFile() || info.size === 0) {
        throw new Error('session JSONL artifact is empty on disk after flush')
      }
    }

    const onRevoke = (): void => {
      handle.agent.cancel({ kind: 'user' })
    }
    let boundAbortSignal: AbortSignal = activeRuntime.getRevocationSignal()
    const syncAbortSignal = (): void => {
      const currentSignal = activeRuntime.getRevocationSignal()
      if (currentSignal !== boundAbortSignal) {
        boundAbortSignal.removeEventListener('abort', onRevoke)
        boundAbortSignal = currentSignal
        boundAbortSignal.addEventListener('abort', onRevoke, { once: true })
      }
    }
    boundAbortSignal.addEventListener('abort', onRevoke, { once: true })

    let activeTurnDrainedSeq: number | undefined
    const pendingFollowups: AssistFollowupTurnEvent[] = []
    let idleFollowupTimer: ReturnType<typeof setTimeout> | undefined
    const clearIdleFollowupTimer = (): void => {
      if (idleFollowupTimer !== undefined) {
        clearTimeout(idleFollowupTimer)
        idleFollowupTimer = undefined
      }
    }
    const triggerBargeInDrain = (turnSeq: number): void => {
      const drain = activeRuntime.beginBargeInDrain(turnSeq)
      if (activeRuntime.isTurnDraining()) {
        activeTurnDrainedSeq = turnSeq
      }
      if (drain.immediateCancel) {
        handle.agent.cancel({ kind: 'user' })
      } else if (drain.waitForMutationDrain !== undefined) {
        void drain.waitForMutationDrain.then(() => {
          handle.agent.cancel({ kind: 'user' })
        })
      }
      notifyRuntimeStateChanged()
    }
    const submitFollowupTurn = (event: AssistFollowupTurnEvent): void => {
      if (!options.policy.multiTurnEnabled) return
      pendingFollowups.push(event)
      clearIdleFollowupTimer()
      notifyRuntimeStateChanged()
    }
    options.onTaskControlReady?.({ triggerBargeInDrain, submitFollowupTurn })

    /* Signal helper ONLY AFTER credentials, anonymous ID, and closed Cordis runtime initialized cleanly! */
    await options.onWorkerInitialized?.(options.sessionId)

    let finalText = ''
    let observedWindows = 0
    let turnEndKind: 'completed' | 'aborted' | 'error' | undefined
    let turnEndError: string | undefined
    let lastTurnEndKind: 'completed' | 'aborted' | 'error' | undefined
    let lastTurnEndError: string | undefined
    const disposeEventObserver = ctx.on('session/event', (_subject, ev) => {
      if (ev.type === 'user/message') {
        for (const blk of ev.data.content) {
          if (blk.type === 'image') activeImageCoordinator?.markLoggedAttachment(String(blk.attachment.attachmentId))
        }
      }
      if (ev.type === 'tool/result') {
        for (const blk of ev.data.message.content) {
          if (blk.type === 'image') activeImageCoordinator?.markLoggedAttachment(String(blk.attachment.attachmentId))
        }
      }
      if (ev.type === 'step/start') turns += 1
      if (ev.type === 'assistant/message') {
        const textParts: string[] = []
        for (const blk of ev.data.message.content) {
          if (blk.type === 'text') textParts.push(blk.text)
        }
        if (textParts.length > 0) finalText = textParts.join('')
      }
      if (ev.type === 'turn/end') {
        const reason = ev.data.reason
        if (reason.kind === 'completed') {
          lastTurnEndKind = 'completed'
          lastTurnEndError = undefined
        } else if (reason.kind === 'aborted' || reason.kind === 'interrupted') {
          lastTurnEndKind = 'aborted'
          lastTurnEndError = undefined
        } else {
          lastTurnEndKind = 'error'
          lastTurnEndError = JSON.stringify(reason)
        }
      }
    }, { global: true })
    const waitForControlSignal = (shouldWake: () => boolean): Promise<void> => {
      if (shouldWake()) return Promise.resolve()
      return new Promise<void>((resolveWait) => {
        const onChange = (): void => {
          if (!shouldWake()) return
          stateListeners.delete(onChange)
          resolveWait()
        }
        stateListeners.add(onChange)
      })
    }

    try {
      const authorizedUserTexts = new Set<string>()
      let nextUserMessageText: string | undefined
      let nextUserMessageImageRef: ImageAttachmentRef | undefined
      let lastTurnGrantGeneration = activeRuntime.getGrantGeneration()

      if (activeRuntime.getState() === 'active') {
        syncAbortSignal()
        const initialObsGen = activeRuntime.getGrantGeneration()
        lastTurnGrantGeneration = initialObsGen
        const obs = await activeRuntime.executeObserveApp(owningAgentId)
        if (
          obs.status === 'observed'
          && activeRuntime.getState() === 'active'
          && activeRuntime.getGrantGeneration() === initialObsGen
          && !activeRuntime.getRevocationSignal().aborted
        ) {
          observedWindows = obs.windows.length
          const initialUserMessageText = `${activeRuntime.getActiveInstructionText()}\n\nObservation:\n${JSON.stringify(obs.windows)}`
          authorizedUserTexts.add(initialUserMessageText)
          nextUserMessageText = initialUserMessageText
          if (obs.pendingMaskedView !== undefined) {
            activeImageCoordinator?.stagePending(obs.pendingMaskedView)
            nextUserMessageImageRef = obs.pendingMaskedView.ref
          }
        }
      }

      /* Run active turns; support native Take over / Resume, non-revoking barge-in drain settlement,
         and multi-turn voice/text follow-ups without ever reverting to Turn 1's ticket.taskText. */
      while (true) {
        if (nextUserMessageText !== undefined) {
          clearIdleFollowupTimer()
          lastTurnGrantGeneration = activeRuntime.getGrantGeneration()
          currentPreDispatchGuard = activeRuntime.createPreDispatchGuard(anonId, {
            expectedApiKey: cred.apiKey,
            expectedSystemPrompt: systemPrompt,
            expectedTaskText: activeRuntime.getActiveInstructionText(),
            authorizedUserTexts,
          })
          syncAbortSignal()
          const idlePromise = waitForAgentIdle(ctx, handle.agent)
          const userContent: ContentBlock[] = [
            { type: 'text', text: nextUserMessageText },
            ...(nextUserMessageImageRef === undefined ? [] : [{ type: 'image' as const, attachment: nextUserMessageImageRef }]),
          ]
          handle.agent.followup(createUserMessage({
            source: { kind: 'user' },
            content: userContent,
          }))
          nextUserMessageText = undefined
          nextUserMessageImageRef = undefined
          await idlePromise
        }

        /* 1. If a non-revoking barge-in drain just settled this turn, flush JSONL and emit turn_settled. */
        if (activeTurnDrainedSeq !== undefined) {
          const drainedSeq = activeTurnDrainedSeq
          activeTurnDrainedSeq = undefined
          try {
            await flushSession()
            activeImageCoordinator?.markFlushedLoggedOccurrences()
          } catch (flushErr: unknown) {
            turnEndKind = 'error'
            turnEndError = `durable session flush failed: ${errorDetail(flushErr)}`
            activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
          }
          activeRuntime.finishBargeInDrain(drainedSeq)
          const settledState = activeRuntime.getState() === 'unresolved' ? 'unresolved' : 'paused'
          const settledReason = activeRuntime.getUncertainUiActionLatch() !== undefined
            ? 'uncertain_ui_action'
            : (settledState === 'unresolved' ? 'unresolved' : 'clean')
          await options.helper.notifyTurnSettled?.({
            sessionId: options.sessionId,
            turnSeq: drainedSeq,
            settledState,
            settledReason,
          })
          if (settledState === 'unresolved' || activeRuntime.getState() === 'terminated') {
            break
          }
          await waitForControlSignal(() => (
            activeRuntime.getState() === 'paused'
            || activeRuntime.getState() === 'terminated'
            || activeRuntime.getState() === 'unresolved'
            || pendingFollowups.length > 0
            || activeRuntime.getGrantGeneration() !== lastTurnGrantGeneration
          ))
        } else if (activeRuntime.getUncertainUiActionLatch() !== undefined && activeRuntime.getState() === 'paused') {
          try {
            await flushSession()
            activeImageCoordinator?.markFlushedLoggedOccurrences()
          } catch {
            /* Best-effort flush before reporting uncertain UI action pause. */
          }
          await options.helper.notifyTurnSettled?.({
            sessionId: options.sessionId,
            turnSeq: activeRuntime.getActiveTurnSeq(),
            settledState: 'paused',
            settledReason: 'uncertain_ui_action',
          })
        }

        /* 2. Wait while paused until resumed, terminated, or a follow-up with resumeFromPaused arrives. */
        while (activeRuntime.getState() === 'paused' && pendingFollowups.length === 0) {
          await waitForControlSignal(() => (
            activeRuntime.getState() !== 'paused' || pendingFollowups.length > 0
          ))
        }

        if (activeRuntime.getState() === 'terminated' || activeRuntime.getState() === 'unresolved') {
          break
        }

        /* 3. Process queued follow-up turn (voice or bar-text) under the existing paired grant. */
        if (pendingFollowups.length > 0) {
          const nextEvent = pendingFollowups.shift()
          if (nextEvent === undefined) continue
          const accepted = activeRuntime.acceptFollowupTurn(nextEvent)
          if (!accepted.ok) {
            continue
          }
          finalText = ''
          lastTurnEndKind = undefined
          lastTurnEndError = undefined
          syncAbortSignal()
          await flushDurableSessionLog('observe_app')
          if (activeRuntime.getState() !== 'active') continue
          const followupObsGen = activeRuntime.getGrantGeneration()
          lastTurnGrantGeneration = followupObsGen
          const followupObs = await activeRuntime.executeObserveApp(owningAgentId)
          if (
            followupObs.status === 'observed'
            && activeRuntime.getState() === 'active'
            && activeRuntime.getGrantGeneration() === followupObsGen
            && !activeRuntime.getRevocationSignal().aborted
          ) {
            observedWindows = followupObs.windows.length
            const followupText = `${activeRuntime.getActiveInstructionText()}\n\nObservation:\n${JSON.stringify(followupObs.windows)}`
            authorizedUserTexts.add(followupText)
            nextUserMessageText = followupText
            if (followupObs.pendingMaskedView !== undefined) {
              activeImageCoordinator?.stagePending(followupObs.pendingMaskedView)
              nextUserMessageImageRef = followupObs.pendingMaskedView.ref
            }
            continue
          }
          continue
        }

        /* 4. Handle BOTH delayed Resume (after waiting in 'paused') AND immediate Resume that
           already advanced grantGeneration back to 'active' before idlePromise settled! */
        if (activeRuntime.getState() === 'active' && activeRuntime.getGrantGeneration() !== lastTurnGrantGeneration) {
          syncAbortSignal()
          await flushDurableSessionLog('observe_app')
          if (activeRuntime.getState() !== 'active') continue
          const resumedObsGen = activeRuntime.getGrantGeneration()
          lastTurnGrantGeneration = resumedObsGen
          const resumedObs = await activeRuntime.executeObserveApp(owningAgentId)
          if (
            resumedObs.status === 'observed'
            && activeRuntime.getState() === 'active'
            && activeRuntime.getGrantGeneration() === resumedObsGen
            && !activeRuntime.getRevocationSignal().aborted
          ) {
            observedWindows = resumedObs.windows.length
            const resumedText = `${activeRuntime.getActiveInstructionText()}\n\nObservation:\n${JSON.stringify(resumedObs.windows)}`
            authorizedUserTexts.add(resumedText)
            nextUserMessageText = resumedText
            if (resumedObs.pendingMaskedView !== undefined) {
              activeImageCoordinator?.stagePending(resumedObs.pendingMaskedView)
              nextUserMessageImageRef = resumedObs.pendingMaskedView.ref
            }
            continue
          }
          if (
            activeRuntime.getState() === 'paused'
            || (activeRuntime.getState() === 'active' && activeRuntime.getGrantGeneration() !== lastTurnGrantGeneration)
          ) {
            continue
          }
        }

        /* 5. Multi-turn awaiting_followup: notify helper and stay open until follow-up, pause, or stop. */
        if (
          options.policy.multiTurnEnabled
          && activeRuntime.getState() === 'active'
          && !activeRuntime.getRevocationSignal().aborted
          && lastTurnEndKind !== undefined
          && lastTurnEndKind !== 'aborted'
        ) {
          try {
            await flushSession()
            activeImageCoordinator?.markFlushedLoggedOccurrences()
          } catch (flushErr: unknown) {
            turnEndKind = 'error'
            turnEndError = `durable session flush failed: ${errorDetail(flushErr)}`
            activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
            break
          }
          const completedTurnSeq = activeRuntime.getActiveTurnSeq()
          const completedSummary = finalText
          const completedOutcome = lastTurnEndKind === 'error' ? 'error' : 'completed'
          activeRuntime.markAwaitingFollowup()
          await options.helper.notifyTurnCompleted?.({
            sessionId: options.sessionId,
            turnSeq: completedTurnSeq,
            outcome: completedOutcome,
            verifiedEdits,
            verifiedActions: activeRuntime.getVerifiedUiActionCount(),
            summary: completedSummary,
            speakText: sanitizeAssistSpeakText(completedSummary),
          })
          const workerIdleCeilingMs = options.policy.idleFollowupTimeoutMs
            + options.policy.maxPttDurationMs
            + options.policy.barTranscribeTimeoutMs
            + options.policy.transcriptPreviewMs
          clearIdleFollowupTimer()
          idleFollowupTimer = setTimeout(() => {
            idleFollowupTimer = undefined
            activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
          }, workerIdleCeilingMs)
          idleFollowupTimer.unref()
          await waitForControlSignal(() => (
            pendingFollowups.length > 0
            || activeRuntime.getState() !== 'active'
            || activeRuntime.getGrantGeneration() !== lastTurnGrantGeneration
          ))
          clearIdleFollowupTimer()
          continue
        }
        break
      }
      try {
        await flushSession()
        activeImageCoordinator?.markFlushedLoggedOccurrences()
      } catch (flushErr: unknown) {
        turnEndKind = 'error'
        turnEndError = `durable session flush failed: ${errorDetail(flushErr)}`
      }

      if (turnEndKind === undefined && lastTurnEndKind !== undefined) {
        turnEndKind = lastTurnEndKind
        turnEndError = lastTurnEndError
      }
    } finally {
      clearIdleFollowupTimer()
      activeImageCoordinator?.recordRemainingOrphans()
      pendingToolRenderRef = undefined
      clearPauseLease()
      stateListeners.clear()
      disposeEventObserver()
      boundAbortSignal.removeEventListener('abort', onRevoke)
      try { await handle.dispose() } catch { /* ignore persistence errors on teardown */ }
      try { await activeImageCoordinator?.dispose() } catch { /* ignore secondary disposal error */ }
      try { await ctx.fiber.dispose() } catch { /* ignore persistence errors on teardown */ }
      /* Real lifecycle consumer: reconcile the private publication journal against genuine durable
         session logs on disk into `$DSH_HOME/desktop-assist-orphans.json` without deleting shared objects. */
      try {
        const reconciled = await reconcileAssistOrphanAttachments(options.dshHome)
        for (const rec of reconciled) {
          if (rec.sessionId === options.sessionId) {
            activeRuntime.recordOrphanMaskedView(rec.attachmentId)
          }
        }
      } catch { /* ignore secondary reconciliation error on teardown */ }
    }

    const runtimeState = activeRuntime.getState()
    const alreadyRevokedBeforeFinish = runtimeState === 'terminated'
    let outcome: 'completed' | 'aborted' | 'error' | 'paused' | 'unresolved' = runtimeState === 'unresolved'
      ? 'unresolved'
      : alreadyRevokedBeforeFinish
        ? (turnEndKind === 'error' ? 'error' : 'aborted')
        : turnEndKind ?? 'error'
    let resultError = turnEndError

    /* Revoke live task grant BEFORE delivering terminal result & requesting Stop ACK.
       Deliver sanitized worker_result WHILE helper peer is still listening (BEFORE Stop!),
       unless helper already initiated revocation/shutdown. Keep physical teardown separate! */
    activeRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
    if (!alreadyRevokedBeforeFinish && options.onBeforeStop !== undefined) {
      try {
        await options.onBeforeStop({
          sessionId: options.sessionId,
          outcome,
          verifiedEdits,
          summary: finalText,
          ...(resultError === undefined ? {} : { error: resultError }),
        })
      } catch (deliveryErr: unknown) {
        outcome = 'error'
        resultError = deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr)
      }
    }
    const ok = outcome === 'completed'
    await options.onBeforeConfirmTeardown?.({ ok, outcome })
    if (ok && options.deferTeardownConfirmationToOwner !== true) {
      activeRuntime.confirmTeardown()
    }
    return {
      ok,
      outcome,
      ...(resultError === undefined ? {} : { error: resultError }),
      text: finalText,
      observedWindows,
      verifiedEdits,
      turns,
    }
  } catch (error: unknown) {
    try { await ctx.fiber.dispose() } catch { /* ignore secondary disposal error */ }
    runtime?.revokeAndTerminate({ markTeardownConfirmed: false })
    try { await reconcileAssistOrphanAttachments(options.dshHome) } catch { /* ignore secondary reconciliation error */ }
    throw error
  } finally {
    writer.close()
  }
}

function requireNonEmptyField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key]
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`desktop-assist-worker: launch ticket missing required string field '${key}'`)
  }
  return val
}

function invokedAsAssistWorker(argv: readonly string[]): boolean {
  const target = argv[1]
  if (target === undefined) return false
  const name = basename(target)
  return name === 'assist-worker.js' || name === 'assist-worker.ts'
}

/** Injectable process-edge dependencies for {@link executeAssistWorkerCli}. */
export interface AssistWorkerCliRuntimeOps {
  /** Process environment map carrying inherited FD numbers and `DSH_HOME`. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Executable path used to locate the sealed `.app` policy manifest. */
  readonly execPath: string
  /** Write terminal JSON output to stdout. */
  writeStdout(chunk: string): void
  /** Write diagnostic failure output to stderr. */
  writeStderr(chunk: string): void
  /** Execute the READY-before-secret channel handshake on inherited descriptors. */
  performHandshake: typeof performWorkerChannelHandshake
  /** Construct the asynchronous helper socket bridge. */
  createBridge: typeof createAsyncSocketHelperBridge
  /** Run the sealed Cordis worker session. */
  runSession: typeof runSealedAssistWorkerSession
  /** Load the sealed `.app` policy ceiling from `manifest.json`. */
  loadSealedPolicy: typeof loadSealedAssistPolicy
}

function defaultAssistWorkerCliOps(): AssistWorkerCliRuntimeOps {
  return {
    env: process.env,
    execPath: process.execPath,
    writeStdout(chunk: string): void {
      process.stdout.write(chunk)
    },
    writeStderr(chunk: string): void {
      process.stderr.write(chunk)
    },
    performHandshake: performWorkerChannelHandshake,
    createBridge: createAsyncSocketHelperBridge,
    runSession: runSealedAssistWorkerSession,
    loadSealedPolicy: loadSealedAssistPolicy,
  }
}

/**
 * Execute the private supervised assistance worker lifecycle: validate inherited socket
 * and secret descriptors, perform the authenticated channel handshake, parse and narrow
 * the launch ticket against the sealed `.app` ceiling when applicable, wire asynchronous
 * helper control/revocation events, run the sealed session, deliver terminal results and
 * Stop ACK, and return the process exit code (`0`, `1`, or `2`).
 * @param overrides - optional process-edge overrides for deterministic in-process verification.
 * @returns process exit code (`0` on completed task, `2` on missing inherited FDs, `1` on failure).
 */
export async function executeAssistWorkerCli(
  overrides?: Partial<AssistWorkerCliRuntimeOps>,
): Promise<number> {
  const ops: AssistWorkerCliRuntimeOps = {
    ...defaultAssistWorkerCliOps(),
    ...overrides,
  }
  const socketFd = Number(ops.env.OCTOPUS_ASSIST_SOCKET_FD)
  const secretFd = Number(ops.env.OCTOPUS_ASSIST_SECRET_FD)
  if (!Number.isInteger(socketFd) || socketFd < 3 || !Number.isInteger(secretFd) || secretFd < 3) {
    ops.writeStderr('desktop-assist-worker: private supervised child requires inherited socket and secret FDs\n')
    return 2
  }
  try {
    const { sequencer, ticketPayload } = ops.performHandshake(socketFd, secretFd)
    const dshHome = ops.env.DSH_HOME
    if (!dshHome || dshHome.trim().length === 0) {
      throw new Error('desktop-assist-worker: DSH_HOME is required (refusing fallback observation without sealed home)')
    }
    const ticketId = requireNonEmptyField(ticketPayload, 'ticketId')
    const endpointUrl = requireNonEmptyField(ticketPayload, 'endpointUrl')
    const providerId = requireNonEmptyField(ticketPayload, 'providerId')
    const modelId = requireNonEmptyField(ticketPayload, 'modelId')
    const adapterId = requireNonEmptyField(ticketPayload, 'adapterId')
    const credentialRef = requireNonEmptyField(ticketPayload, 'credentialRef')
    const routeDigest = requireNonEmptyField(ticketPayload, 'routeDigest')
    const taskText = requireNonEmptyField(ticketPayload, 'taskText')
    const taskTextDigest = requireNonEmptyField(ticketPayload, 'taskTextDigest')
    const channelAuthDigest = requireNonEmptyField(ticketPayload, 'channelAuthDigest')
    const issuedAtMs = ticketPayload.issuedAtMs
    if (typeof issuedAtMs !== 'number' || !Number.isFinite(issuedAtMs) || issuedAtMs <= 0) {
      throw new Error('desktop-assist-worker: launch ticket missing valid numeric issuedAtMs')
    }
    const targetStartTimeMs = typeof ticketPayload.targetStartTimeMs === 'number'
      && Number.isFinite(ticketPayload.targetStartTimeMs)
      && ticketPayload.targetStartTimeMs > 0
      ? ticketPayload.targetStartTimeMs
      : undefined
    const targetBundleId = typeof ticketPayload.targetBundleId === 'string' ? ticketPayload.targetBundleId : ''
    const targetSigningTeam = typeof ticketPayload.targetSigningTeam === 'string' ? ticketPayload.targetSigningTeam : ''
    const targetVersion = typeof ticketPayload.targetVersion === 'string' ? ticketPayload.targetVersion : ''
    const mode = ticketPayload.mode === 'edit' ? 'edit' : 'guide'
    const imagePolicy = ticketPayload.imagePolicy === 'masked' ? 'masked' : 'text-only'

    if (providerId !== ASSIST_APPROVED_PROVIDER_ID) {
      throw new Error(`desktop-assist-worker: unapproved ticket providerId '${providerId}'`)
    }
    if (modelId !== ASSIST_APPROVED_MODEL_ID) {
      throw new Error(`desktop-assist-worker: unapproved ticket modelId '${modelId}'`)
    }
    if (adapterId !== ASSIST_APPROVED_ADAPTER_ID) {
      throw new Error(`desktop-assist-worker: unapproved ticket adapterId '${adapterId}'`)
    }
    if (credentialRef !== ASSIST_APPROVED_CREDENTIAL_REF) {
      throw new Error(`desktop-assist-worker: unapproved ticket credentialRef '${credentialRef}'`)
    }
    if (mode === 'edit' && (
      targetBundleId.length === 0
      || targetSigningTeam.length === 0
      || targetVersion.length === 0
      || targetStartTimeMs === undefined
    )) {
      throw new Error('desktop-assist-worker: edit launch ticket missing verified targetBundleId/targetSigningTeam/targetVersion/targetStartTimeMs')
    }

    const ticketHeartbeatMs = typeof ticketPayload.heartbeatMs === 'number' && Number.isInteger(ticketPayload.heartbeatMs) && ticketPayload.heartbeatMs > 0
      ? ticketPayload.heartbeatMs
      : undefined
    const ticketHeartbeatMissLimit = typeof ticketPayload.heartbeatMissLimit === 'number' && Number.isInteger(ticketPayload.heartbeatMissLimit) && ticketPayload.heartbeatMissLimit > 0
      ? ticketPayload.heartbeatMissLimit
      : undefined
    const ticketShutdownGraceMs = typeof ticketPayload.shutdownGraceMs === 'number' && Number.isInteger(ticketPayload.shutdownGraceMs) && ticketPayload.shutdownGraceMs > 0
      ? ticketPayload.shutdownGraceMs
      : undefined
    const hasTicketMaxCropBytes = 'maxCropBytes' in ticketPayload && ticketPayload.maxCropBytes !== undefined
    const hasTicketMaxCropPixels = 'maxCropPixels' in ticketPayload && ticketPayload.maxCropPixels !== undefined
    const ticketMaxCropBytes = typeof ticketPayload.maxCropBytes === 'number'
      && Number.isSafeInteger(ticketPayload.maxCropBytes)
      && ticketPayload.maxCropBytes > 0
      ? ticketPayload.maxCropBytes
      : undefined
    const ticketMaxCropPixels = typeof ticketPayload.maxCropPixels === 'number'
      && Number.isSafeInteger(ticketPayload.maxCropPixels)
      && ticketPayload.maxCropPixels > 0
      ? ticketPayload.maxCropPixels
      : undefined
    const invalidTicketCropCap = (hasTicketMaxCropBytes && ticketMaxCropBytes === undefined)
      || (hasTicketMaxCropPixels && ticketMaxCropPixels === undefined)
    const effectiveImagePolicy: 'masked' | 'text-only' = imagePolicy === 'masked' && !invalidTicketCropCap
      ? 'masked'
      : 'text-only'

    const ticketPausedLeaseTimeoutMs = typeof ticketPayload.pausedLeaseTimeoutMs === 'number'
      && Number.isSafeInteger(ticketPayload.pausedLeaseTimeoutMs)
      && ticketPayload.pausedLeaseTimeoutMs >= 1000
      ? ticketPayload.pausedLeaseTimeoutMs
      : undefined
    const ticketIdleFollowupTimeoutMs = typeof ticketPayload.idleFollowupTimeoutMs === 'number'
      && Number.isSafeInteger(ticketPayload.idleFollowupTimeoutMs)
      && ticketPayload.idleFollowupTimeoutMs >= 1000
      ? ticketPayload.idleFollowupTimeoutMs
      : undefined
    const ticketUiActionVerifyTimeoutMs = typeof ticketPayload.uiActionVerifyTimeoutMs === 'number'
      && Number.isSafeInteger(ticketPayload.uiActionVerifyTimeoutMs)
      && ticketPayload.uiActionVerifyTimeoutMs >= 100
      ? ticketPayload.uiActionVerifyTimeoutMs
      : undefined
    const parseTicketUiActionAllowlist = (raw: unknown): UiActionAllowlistEntry[] | undefined => {
      if (!Array.isArray(raw)) return undefined
      const out: UiActionAllowlistEntry[] = []
      for (const item of raw) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
        const r = item as Record<string, unknown>
        if (typeof r.bundleId !== 'string' || typeof r.signingTeam !== 'string'
          || typeof r.minVersion !== 'string' || typeof r.maxVersion !== 'string'
          || typeof r.action !== 'string' || typeof r.controlRole !== 'string'
          || typeof r.match !== 'object' || r.match === null || Array.isArray(r.match)) {
          continue
        }
        const m = r.match as Record<string, unknown>
        const controlIdentifier = typeof m.controlIdentifier === 'string' && m.controlIdentifier.trim().length > 0
          ? m.controlIdentifier.trim()
          : undefined
        const exactStaticLabels = Array.isArray(m.exactStaticLabels)
          ? m.exactStaticLabels.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : undefined
        out.push({
          bundleId: r.bundleId,
          signingTeam: r.signingTeam,
          minVersion: r.minVersion,
          maxVersion: r.maxVersion,
          action: r.action as UiActionAllowlistEntry['action'],
          controlRole: r.controlRole as UiActionAllowlistEntry['controlRole'],
          ...(typeof r.expectedEffect === 'string'
            ? { expectedEffect: r.expectedEffect as NonNullable<UiActionAllowlistEntry['expectedEffect']> }
            : {}),
          ...(typeof r.expectedTargetIdentifier === 'string' && r.expectedTargetIdentifier.trim().length > 0
            ? { expectedTargetIdentifier: r.expectedTargetIdentifier.trim() }
            : {}),
          match: {
            ...(controlIdentifier === undefined ? {} : { controlIdentifier }),
            ...(exactStaticLabels !== undefined && exactStaticLabels.length > 0 ? { exactStaticLabels } : {}),
          },
        })
      }
      return out
    }
    const ticketUiAllowlist = parseTicketUiActionAllowlist(ticketPayload.uiActionAllowlist)
    const ticketUiActionsRequested = mode === 'edit'
      && ticketPayload.multiTurnEnabled === true
      && ticketPayload.uiActionsEnabled === true
      && ticketUiAllowlist !== undefined
      && ticketUiAllowlist.length > 0
    const requestedPolicy: Partial<DesktopAssistPolicyConfig> = {
      guideEnabled: true,
      editEnabled: mode === 'edit',
      imageAssistEnabled: effectiveImagePolicy === 'masked',
      voiceInputEnabled: ticketPayload.voiceInputEnabled === true,
      spokenFeedbackEnabled: ticketPayload.spokenFeedbackEnabled === true,
      multiTurnEnabled: ticketPayload.multiTurnEnabled === true,
      uiActionsEnabled: ticketUiActionsRequested,
      ...(ticketUiActionsRequested ? { uiActionAllowlist: ticketUiAllowlist } : {}),
      ...(ticketUiActionVerifyTimeoutMs === undefined ? {} : { uiActionVerifyTimeoutMs: ticketUiActionVerifyTimeoutMs }),
      ...(ticketPausedLeaseTimeoutMs === undefined ? {} : { pausedLeaseTimeoutMs: ticketPausedLeaseTimeoutMs }),
      ...(ticketIdleFollowupTimeoutMs === undefined ? {} : { idleFollowupTimeoutMs: ticketIdleFollowupTimeoutMs }),
      ...(ticketHeartbeatMs === undefined ? {} : { helperHeartbeatMs: ticketHeartbeatMs }),
      ...(ticketHeartbeatMissLimit === undefined ? {} : { helperHeartbeatMissLimit: ticketHeartbeatMissLimit }),
      ...(ticketShutdownGraceMs === undefined ? {} : { helperShutdownGraceMs: ticketShutdownGraceMs }),
      ...(ticketMaxCropBytes === undefined ? {} : { maxCropBytes: ticketMaxCropBytes }),
      ...(ticketMaxCropPixels === undefined ? {} : { maxCropPixels: ticketMaxCropPixels }),
      ...(mode === 'edit' ? {
        editAllowlist: [
          {
            bundleId: targetBundleId,
            signingTeam: targetSigningTeam,
            minVersion: targetVersion,
            maxVersion: targetVersion,
            controlRole: 'AXTextField',
          },
          {
            bundleId: targetBundleId,
            signingTeam: targetSigningTeam,
            minVersion: targetVersion,
            maxVersion: targetVersion,
            controlRole: 'AXTextArea',
          },
        ],
      } : {}),
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: endpointUrl.startsWith('http://127.0.0.1:'),
      }],
    }
    /* Parse narrowed editAllowlist from authenticated launch_ticket and strictly intersect
       with the worker's sealed manifest ceiling (NEVER widen excluded identifiers or versions!). */
    const compareDotted = (a: string, b: string): number => {
      const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0)
      const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0)
      const len = Math.max(pa.length, pb.length)
      for (let i = 0; i < len; i += 1) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0)
        if (d !== 0) return d
      }
      return 0
    }
    interface ParsedAllowlistRule {
      readonly bundleId: string
      readonly signingTeam: string
      readonly minVersion: string
      readonly maxVersion: string
      readonly controlRole: 'AXTextField' | 'AXTextArea'
      readonly controlIdentifier?: string
    }
    const parseTicketAllowlist = (raw: unknown): ParsedAllowlistRule[] | undefined => {
      if (!Array.isArray(raw)) return undefined
      const out: ParsedAllowlistRule[] = []
      for (const item of raw) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
        const r = item as Record<string, unknown>
        const role = r.controlRole === 'AXTextArea' ? 'AXTextArea' : (r.controlRole === 'AXTextField' ? 'AXTextField' : undefined)
        if (typeof r.bundleId !== 'string' || typeof r.signingTeam !== 'string'
          || typeof r.minVersion !== 'string' || typeof r.maxVersion !== 'string' || role === undefined) {
          continue
        }
        out.push({
          bundleId: r.bundleId,
          signingTeam: r.signingTeam,
          minVersion: r.minVersion,
          maxVersion: r.maxVersion,
          controlRole: role,
          ...(typeof r.controlIdentifier === 'string' && r.controlIdentifier.length > 0
            ? { controlIdentifier: r.controlIdentifier }
            : {}),
        })
      }
      return out
    }
    const ticketAllowlist = parseTicketAllowlist(ticketPayload.editAllowlist)
    const execNorm = ops.execPath
    const sealedSuffix = '/Contents/Resources/resources/node'
    let policy: DesktopAssistPolicyConfig
    if (execNorm.endsWith(sealedSuffix)) {
      const sealedCeiling = ops.loadSealedPolicy(
        join(execNorm.slice(0, -sealedSuffix.length), 'Contents/Resources/resources/assist/manifest.json'),
      )
      const candidateRules: readonly ParsedAllowlistRule[] = ticketAllowlist !== undefined
        ? ticketAllowlist
        : sealedCeiling.editAllowlist
      /* Intersect candidate rules against sealed ceiling (every rule MUST be covered by a sealed entry!)
         AND filter to the verified target bundle/team/version! */
      const narrowedAllowlist = mode === 'edit'
        ? candidateRules.filter((rule) => {
          if ((rule.bundleId !== '*' && rule.bundleId !== targetBundleId)
            || (rule.signingTeam !== '*' && rule.signingTeam !== targetSigningTeam)
            || compareDotted(targetVersion, rule.minVersion) < 0
            || compareDotted(targetVersion, rule.maxVersion) > 0) {
            return false
          }
          return sealedCeiling.editAllowlist.some(sealed =>
            (sealed.bundleId === '*' || sealed.bundleId === rule.bundleId)
            && (sealed.signingTeam === '*' || sealed.signingTeam === rule.signingTeam)
            && sealed.controlRole === rule.controlRole
            && compareDotted(rule.minVersion, sealed.minVersion) >= 0
            && compareDotted(rule.maxVersion, sealed.maxVersion) <= 0
            && (sealed.controlIdentifier === undefined || sealed.controlIdentifier === rule.controlIdentifier),
          )
        })
        : []
      policy = intersectAssistPolicyWithSealedCeiling(sealedCeiling, {
        ...requestedPolicy,
        ...(mode === 'edit' ? { editAllowlist: narrowedAllowlist } : {}),
      })
    } else {
      policy = resolveAssistPolicyConfig({
        ...requestedPolicy,
        ...(mode === 'edit' && ticketAllowlist !== undefined ? { editAllowlist: ticketAllowlist } : {}),
      })
    }

    let liveRuntime: DesktopAssistRuntime | undefined
    let taskControls: {
      readonly triggerBargeInDrain: (turnSeq: number) => void
      readonly submitFollowupTurn: (event: AssistFollowupTurnEvent) => void
    } | undefined
    let runtimeCommitted = false
    let pendingPaused = false
    let pendingRevocationSeq: number | undefined
    let preCommitPausedDeadlineMs: number | undefined
    let preCommitLeaseExpired = false
    let cliPauseLeaseTimer: ReturnType<typeof setTimeout> | undefined
    const clearCliPauseLease = (): void => {
      if (cliPauseLeaseTimer !== undefined) {
        clearTimeout(cliPauseLeaseTimer)
        cliPauseLeaseTimer = undefined
      }
      preCommitPausedDeadlineMs = undefined
    }
    const hasPreCommitLeaseExpired = (): boolean => (
      preCommitLeaseExpired
      || (preCommitPausedDeadlineMs !== undefined && performance.now() >= preCommitPausedDeadlineMs)
    )
    const armPreCommitPauseLease = (): void => {
      if (preCommitLeaseExpired || preCommitPausedDeadlineMs !== undefined) return
      preCommitPausedDeadlineMs = performance.now() + policy.pausedLeaseTimeoutMs
      cliPauseLeaseTimer = setTimeout(() => {
        cliPauseLeaseTimer = undefined
        preCommitLeaseExpired = true
        liveRuntime?.revokeAndTerminate({ markTeardownConfirmed: false })
      }, policy.pausedLeaseTimeoutMs)
    }
    const bridge = ops.createBridge(
      socketFd,
      sequencer,
      () => {
        clearCliPauseLease()
        liveRuntime?.revokeAndTerminate({ markTeardownConfirmed: false })
      },
      {
        mode,
        heartbeatIntervalMs: Math.max(20, Math.floor(policy.helperHeartbeatMs / 2)),
        onControlEvent: (action, revSeq, paused, turnSeq) => {
          if (action === 'barge_in_drain') {
            if (runtimeCommitted && turnSeq !== undefined) {
              taskControls?.triggerBargeInDrain(turnSeq)
            }
            return
          }
          if (!runtimeCommitted || liveRuntime === undefined) {
            if (hasPreCommitLeaseExpired()) {
              preCommitLeaseExpired = true
              clearCliPauseLease()
              liveRuntime?.revokeAndTerminate({ markTeardownConfirmed: false })
              return
            }
            if (action === 'takeover' || action === 'barge_in_pause' || paused === true) {
              pendingPaused = true
              if (revSeq !== undefined && (pendingRevocationSeq === undefined || revSeq > pendingRevocationSeq)) {
                pendingRevocationSeq = revSeq
              }
              armPreCommitPauseLease()
              return
            }
            if (
              action === 'resume'
              && pendingPaused
              && revSeq !== undefined
              && (pendingRevocationSeq === undefined || revSeq >= pendingRevocationSeq)
            ) {
              pendingPaused = false
              pendingRevocationSeq = revSeq
              clearCliPauseLease()
            }
            return
          }
          try {
            const minSeq = liveRuntime.getLastObservedRevocationSeq()
            const state = liveRuntime.getState()
            if (action === 'takeover' || action === 'barge_in_pause') {
              if (revSeq !== undefined && revSeq < minSeq) return
              if (paused === false && state === 'active' && revSeq !== undefined && revSeq <= minSeq) {
                return
              }
              invokeRuntimeRevokeAndPause(liveRuntime, revSeq, paused ?? true)
              return
            }
            if (paused === true) {
              if (
                (state === 'active' && (revSeq === undefined || revSeq >= minSeq))
                || (state === 'paused' && revSeq !== undefined && revSeq > minSeq)
              ) {
                invokeRuntimeRevokeAndPause(liveRuntime, revSeq, true)
              }
              return
            }
            if (action === 'resume' && hasPreCommitLeaseExpired()) {
              preCommitLeaseExpired = true
              clearCliPauseLease()
              liveRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
              return
            }
            if (revSeq === undefined || revSeq < minSeq) return
            if (action === 'next') {
              liveRuntime.grantNativeNext()
            } else {
              liveRuntime.resumeFromNative(revSeq)
              clearCliPauseLease()
            }
          } catch {
            /* Ignore out-of-state control event if runtime already transitioned to stopping/terminated. */
          }
        },
        onTurnEvent: (event) => {
          if (runtimeCommitted) {
            clearCliPauseLease()
            taskControls?.submitFollowupTurn(event)
          }
        },
      },
    )
    const sessionId = `sess_${ticketId}`
    const classifySetupError = (err: unknown): string => {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('.credentials.yaml') || msg.includes('credential')) return 'missing-credential'
      if (msg.includes('.anonymous-user-id') || msg.includes('UUID')) return 'missing-anonymous-id'
      if (msg.includes('route') || msg.includes('endpoint')) return 'route-unapproved'
      if (msg.includes('disabled by sealed policy')) return 'policy-disabled'
      if (msg.includes('version')) return 'version-excluded'
      return 'worker-init-failed'
    }
    const initState = { ready: false, readyAccepted: false }
    try {
      const result = await ops.runSession({
        dshHome,
        sessionId,
        agentId: `agent_${ticketId}`,
        policy,
        deferTeardownConfirmationToOwner: true,
        ticket: {
          ticketId,
          issuedAtMs,
          taskText,
          taskTextDigest,
          targetPid: Number(ticketPayload.targetPid ?? 0),
          ...(targetStartTimeMs !== undefined ? { targetStartTimeMs } : {}),
          ...(Array.isArray(ticketPayload.allowedDocuments)
            ? {
              allowedDocuments: ticketPayload.allowedDocuments.filter(
                (d): d is string => typeof d === 'string' && d.trim().length > 0,
              ),
            }
            : {}),
          targetBundleId,
          targetSigningTeam,
          targetVersion,
          appDisplayName: typeof ticketPayload.appName === 'string' ? ticketPayload.appName : '',
          mode,
          imagePolicy: policy.imageAssistEnabled && effectiveImagePolicy === 'masked' ? 'masked' : 'text-only',
          route: {
            providerId,
            modelId,
            canonicalEndpointUrl: endpointUrl,
            adapterId,
            credentialRef,
            isLoopbackHttp: endpointUrl.startsWith('http://127.0.0.1:'),
            routeDigest,
          },
          observerHealthy: ticketPayload.observerHealthy === true,
          channelAuthDigest,
        },
        helper: bridge,
        onRuntimeReady: (rt) => {
          liveRuntime = rt
          if (bridge.isClosed() || hasPreCommitLeaseExpired()) {
            if (hasPreCommitLeaseExpired()) preCommitLeaseExpired = true
            clearCliPauseLease()
            rt.revokeAndTerminate({ markTeardownConfirmed: false })
          }
        },
        onTaskControlReady: (controls) => {
          taskControls = controls
        },
        onWorkerInitialized: async (sid) => {
          runtimeCommitted = true
          if (liveRuntime !== undefined) {
            if (bridge.isClosed() || hasPreCommitLeaseExpired()) {
              if (hasPreCommitLeaseExpired()) preCommitLeaseExpired = true
              clearCliPauseLease()
              liveRuntime.revokeAndTerminate({ markTeardownConfirmed: false })
            } else if (pendingPaused) {
              invokeRuntimeRevokeAndPause(liveRuntime, pendingRevocationSeq, true)
            } else if (pendingRevocationSeq !== undefined) {
              clearCliPauseLease()
              liveRuntime.revokeAndPause(pendingRevocationSeq)
              liveRuntime.resumeFromNative(pendingRevocationSeq)
            }
          }
          initState.ready = true
          await bridge.notifyWorkerReady(sid, Math.min(policy.helperHandshakeTimeoutMs, 1_500))
          initState.readyAccepted = true
        },
        onBeforeStop: async (termRes) => {
          if (bridge.isClosed()) return
          await bridge.notifyWorkerResult(termRes, Math.min(policy.helperShutdownGraceMs, 1_500))
        },
        onBeforeConfirmTeardown: async (termRes) => {
          if (bridge.isClosed()) {
            if (termRes.outcome === 'completed') {
              throw new Error('desktop-assist-worker: helper channel closed before Stop ACK confirmation')
            }
            return
          }
          const minSeq = liveRuntime?.getLastObservedRevocationSeq() ?? 0
          await bridge.sendStopAndAwaitAck(policy.helperShutdownGraceMs, minSeq)
        },
      })
      ops.writeStdout(`${JSON.stringify({ sessionId, ...result })}\n`)
      bridge.close()
      return result.ok ? 0 : 1
    } catch (sessionErr: unknown) {
      const detail = sessionErr instanceof Error ? sessionErr.message : String(sessionErr)
      if (!initState.ready) {
        try {
          await bridge.notifyWorkerSetupError(classifySetupError(sessionErr), detail)
        } catch { /* helper socket closed */ }
      } else if (initState.readyAccepted && !bridge.isClosed()) {
        try {
          await bridge.notifyWorkerResult({
            sessionId,
            outcome: 'error',
            verifiedEdits: 0,
            summary: '',
            error: detail.slice(0, 300),
          }, Math.min(policy.helperShutdownGraceMs, 1_500))
        } catch { /* helper socket closed */ }
        try {
          const minSeq = liveRuntime?.getLastObservedRevocationSeq() ?? 0
          await bridge.sendStopAndAwaitAck(policy.helperShutdownGraceMs, minSeq)
        } catch { /* helper socket closed */ }
      }
      throw sessionErr
    } finally {
      clearCliPauseLease()
      bridge.close()
    }
  } catch (error: unknown) {
    ops.writeStderr(`desktop-assist-worker: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

/**
 * Execute the private worker CLI entrypoint when invoked directly as `assist-worker.js` or
 * `assist-worker.ts`, setting a fail-closed exit code before async execution begins.
 * @param argv - process argument vector.
 * @param runCli - CLI execution entrypoint returning the terminal exit code.
 * @param onExit - process termination callback receiving the resolved exit code.
 * @returns settled completion promise when invoked directly, or `undefined` when imported as a module.
 */
export function runAssistWorkerMainIfInvoked(
  argv: readonly string[],
  runCli: () => Promise<number>,
  onExit: (code: number) => void,
): Promise<void> | undefined {
  if (!invokedAsAssistWorker(argv)) return undefined
  process.exitCode = 1
  return runCli().then((code) => {
    onExit(code)
  })
}

void runAssistWorkerMainIfInvoked(process.argv, executeAssistWorkerCli, process.exit.bind(process))

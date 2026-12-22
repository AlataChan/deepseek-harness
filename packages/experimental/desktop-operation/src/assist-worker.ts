/**
 * Private supervised single-task assistance worker (`lib/assist-worker.js`) launched
 * directly from `.app` resources by the signed Octopus native helper.
 * Performs READY-before-peer-check handshake, reads the one-time secret from the
 * inherited pipe (clearing secret buffers immediately), verifies the launch ticket,
 * mounts the closed assistance runtime (`DesktopAssistRuntime`), worker-exclusive
 * `AssistActionsWriter`, file-only managed credentials, read-only `.anonymous-user-id`,
 * and `DeepSeekAdapter` (`inlineImagesOnly: true` + `beforeDispatch` + revocation-linked
 * `AbortSignal`) with a real multi-turn fixed-tool execution loop and durable read-only
 * session transcript persistence, without loading user profile layers or writable
 * `$DSH_HOME/profiles/desktop` copies.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-worker
 */

import { appendFileSync, closeSync, mkdirSync, readSync, writeFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type Message,
  type ToolCallBlock,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import { AssistActionsWriter } from './assist-actions-store.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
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
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperEditExecutionResult,
  type HelperWindowRecord,
} from './assist-service.ts'

const MAX_ASSIST_WORKER_TURNS = 12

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
  const parsed = JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>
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

/** Send graceful shutdown frame to the native helper. */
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

/**
 * Create a live {@link AssistHelperBridge} backed by the authenticated helper socketpair.
 */
export function createSocketHelperBridge(
  socketFd: number,
  sequencer: MonotonicChannelSequencer,
  onShutdown?: () => void,
): AssistHelperBridge {
  return {
    async observeApp() {
      const resp = callHelperJson(socketFd, sequencer, { op: 'observe_app' }, onShutdown)
      return {
        ok: resp.ok === true,
        revocationSeq: typeof resp.revocationSeq === 'number' ? resp.revocationSeq : 0,
        secureReadsAttempted: typeof resp.secureReadsAttempted === 'number' ? resp.secureReadsAttempted : 0,
        windows: Array.isArray(resp.windows) ? resp.windows as readonly HelperWindowRecord[] : [],
        ...(typeof resp.error === 'string' ? { error: resp.error } : {}),
      }
    },
    async pointToControl(input) {
      const resp = callHelperJson(socketFd, sequencer, {
        op: 'point_to_control',
        windowIndex: input.windowIndex,
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        label: input.label,
      }, onShutdown)
      return {
        ok: resp.ok === true,
        fallbackToText: resp.fallbackToText !== false,
        detail: typeof resp.detail === 'string' ? resp.detail : 'text fallback',
      }
    },
    async proposeEdit(input) {
      const resp = callHelperJson(socketFd, sequencer, {
        op: 'propose_edit',
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        windowIndex: input.windowIndex,
        expectedWindowTitle: input.expectedWindowTitle,
        expectedDocument: input.expectedDocument,
        expectedPrevSha256: input.expectedPrevSha256,
        newValue: input.newValue,
        expectedRevocationSeq: input.expectedRevocationSeq,
      }, onShutdown)
      const code = typeof resp.outcome === 'number' ? resp.outcome : 0
      return {
        outcome: mapNativeEditOutcome(code),
        detail: typeof resp.detail === 'string' ? resp.detail : '',
      }
    },
  }
}

/** Build the closed mode-scoped tool declarations for desktop assistance. */
export function buildAssistToolSchemas(mode: 'guide' | 'edit'): ToolSchema[] {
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
  }
  return base
}

/** Append one validated event line to the durable cold read-only session log. */
class AssistSessionLogWriter {
  private readonly logPath: string
  private nextSeq = 0

  constructor(dshHome: string, sessionId: string) {
    const dir = join(dshHome, 'sessions', sessionId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.logPath = join(dir, `session.v${String(SESSION_FORMAT_VERSION)}.jsonl`)
    const header = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: Date.now(),
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
      delegationDepth: 0,
    }
    writeFileSync(this.logPath, `${JSON.stringify(header)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  appendMessage(message: Message): void {
    const seq = this.nextSeq
    this.nextSeq += 1
    const event = {
      seq,
      timestamp: Date.now(),
      type: 'message',
      message,
    }
    appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, 'utf8')
  }
}

function parseJsonObjectArg(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('tool arguments must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/**
 * Execute one sealed assistance worker session wired end-to-end through:
 * - {@link AssistActionsWriter} (`desktop_assist_actions` SQLite)
 * - {@link loadAssistManagedCredential} (strictly `$DSH_HOME/.credentials.yaml` version 1 refs)
 * - {@link readAssistAnonymousUserId} (strictly read-only `$DSH_HOME/.anonymous-user-id`)
 * - {@link DesktopAssistRuntime} (launch-ticket consumption, observation, serialized verified edits, revocation-linked `AbortSignal`)
 * - {@link DeepSeekAdapter} (`inlineImagesOnly: true`, `beforeDispatch`, fixed mode-scoped tool schemas, multi-turn tool loop)
 * - Durable cold read-only session transcript (`agentPreset: 'desktop-assist'`)
 */
export async function runSealedAssistWorkerSession(options: {
  readonly dshHome: string
  readonly sessionId: string
  readonly agentId: string
  readonly policy: DesktopAssistPolicyConfig
  readonly ticket: AssistLaunchTicket
  readonly helper: AssistHelperBridge
  readonly onBeforeConfirmTeardown?: () => Promise<void> | void
}): Promise<{
  readonly text: string
  readonly observedWindows: number
  readonly verifiedEdits: number
  readonly turns: number
}> {
  const dbPath = join(options.dshHome, 'desktop-assist-actions.sqlite')
  const writer = await AssistActionsWriter.open(dbPath, options.policy.actionBusyTimeoutMs)
  let runtime: DesktopAssistRuntime | undefined
  try {
    const cred = await loadAssistManagedCredential(options.dshHome, options.ticket.route.credentialRef)
    const anonId = readAssistAnonymousUserId(options.dshHome)
    runtime = new DesktopAssistRuntime(options.policy, options.helper, writer)
    const commitHandle = runtime.consumeTicketForAgentSetup(options.ticket, options.agentId, options.sessionId)
    commitHandle.commit()

    const sessionLog = new AssistSessionLogWriter(options.dshHome, options.sessionId)
    const obs = await runtime.executeObserveApp(options.agentId)
    const observedWindows = obs.windows?.length ?? 0

    const endpoint = options.ticket.route.canonicalEndpointUrl
    const baseURL = endpoint.endsWith('/v1/messages') ? endpoint.slice(0, -'/v1/messages'.length) : endpoint
    const systemPrompt = 'Sealed Octopus Desktop Assistance worker. Use only admitted desktop-assist tools.'
    const guard = runtime.createPreDispatchGuard(anonId, {
      expectedApiKey: cred.apiKey,
      expectedSystemPrompt: systemPrompt,
      expectedTaskText: options.ticket.taskText,
    })
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL,
        models: [{ id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': cred.apiKey } }),
      resolveUserId: () => anonId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: guard,
      assertDispatchSync: () => {
        if (runtime?.getRevocationSignal().aborted) {
          throw new Error('desktop-assist: revoked synchronously before dispatch')
        }
      },
    })

    const tools = buildAssistToolSchemas(options.ticket.mode)
    const initialUserMsg = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `${options.ticket.taskText}\n\nObservation:\n${JSON.stringify(obs.windows ?? [])}` }],
    })
    const messages: Message[] = [initialUserMsg]
    sessionLog.appendMessage(initialUserMsg)

    let finalText = ''
    let verifiedEdits = 0
    let turns = 0

    while (turns < MAX_ASSIST_WORKER_TURNS && !runtime.getRevocationSignal().aborted) {
      turns += 1
      const assistantBlocks: ContentBlock[] = []
      const textParts: string[] = []
      const toolCalls: ToolCallBlock[] = []

      for await (const chunk of llm.stream({
        provider: options.ticket.route.providerId,
        model: options.ticket.route.modelId,
        sessionId: SessionId(options.sessionId),
        signal: runtime.getRevocationSignal(),
        system: systemPrompt,
        tools,
        messages,
      })) {
        if (chunk.type === 'text-delta') {
          textParts.push(chunk.text)
        } else if (chunk.type === 'block-end') {
          assistantBlocks.push(chunk.block)
          if (chunk.block.type === 'tool-call') {
            toolCalls.push(chunk.block)
          }
        }
      }

      if (assistantBlocks.length === 0 && textParts.length > 0) {
        assistantBlocks.push({ type: 'text', text: textParts.join('') })
      }
      if (textParts.length > 0) {
        finalText = textParts.join('')
      }
      const assistantMsg = createAssistantMessage({
        content: assistantBlocks,
        source: {
          provider: options.ticket.route.providerId,
          model: options.ticket.route.modelId,
        },
      })
      messages.push(assistantMsg)
      sessionLog.appendMessage(assistantMsg)

      if (toolCalls.length === 0) {
        break
      }

      for (const call of toolCalls) {
        if (runtime.getRevocationSignal().aborted) break
        let resultPayload: unknown
        let isError = false
        try {
          const args = call.arguments.trim().length > 0 ? parseJsonObjectArg(call.arguments) : {}
          if (call.name === DESKTOP_ASSIST_TOOL_NAMES.observe) {
            resultPayload = await runtime.executeObserveApp(options.agentId)
          } else if (call.name === DESKTOP_ASSIST_TOOL_NAMES.point) {
            resultPayload = await runtime.executePointToControl(options.agentId, {
              controlRef: String(args.controlRef ?? ''),
              instruction: String(args.instruction ?? ''),
            })
          } else if (call.name === DESKTOP_ASSIST_TOOL_NAMES.edit) {
            const editRes = await runtime.executeProposeEdit(options.agentId, {
              toolCallId: String(call.id),
              controlRef: String(args.controlRef ?? ''),
              requestedValue: String(args.requestedValue ?? ''),
              signal: runtime.getRevocationSignal(),
            })
            if (editRes.status === 'verified') {
              verifiedEdits += 1
            }
            resultPayload = editRes
          } else {
            isError = true
            resultPayload = { error: `tool "${call.name}" is not admitted in desktop-assist mode` }
          }
        } catch (toolError: unknown) {
          isError = true
          resultPayload = { error: toolError instanceof Error ? toolError.message : String(toolError) }
        }
        const toolMsg = createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: JSON.stringify(resultPayload) }],
          isError,
        })
        messages.push(toolMsg)
        sessionLog.appendMessage(toolMsg)
      }
    }

    /* Revoke grant BEFORE requesting Stop ACK, but defer teardownConfirmed until AFTER Stop ACK! */
    runtime.revokeAndTerminate({ markTeardownConfirmed: false })
    await options.onBeforeConfirmTeardown?.()
    runtime.confirmTeardown()
    return { text: finalText, observedWindows, verifiedEdits, turns }
  } catch (error: unknown) {
    runtime?.revokeAndTerminate({ markTeardownConfirmed: false })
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

if (invokedAsAssistWorker(process.argv)) {
  const socketFd = Number(process.env.OCTOPUS_ASSIST_SOCKET_FD)
  const secretFd = Number(process.env.OCTOPUS_ASSIST_SECRET_FD)
  if (!Number.isInteger(socketFd) || socketFd < 3 || !Number.isInteger(secretFd) || secretFd < 3) {
    process.stderr.write('desktop-assist-worker: private supervised child requires inherited socket and secret FDs\n')
    process.exit(2)
  }
  void (async () => {
    try {
      const { sequencer, ticketPayload } = performWorkerChannelHandshake(socketFd, secretFd)
      const dshHome = process.env.DSH_HOME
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
      const issuedAtMs = typeof ticketPayload.issuedAtMs === 'number' && Number.isFinite(ticketPayload.issuedAtMs)
        ? ticketPayload.issuedAtMs
        : Date.now()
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
      if (mode === 'edit' && (targetBundleId.length === 0 || targetSigningTeam.length === 0 || targetVersion.length === 0)) {
        throw new Error('desktop-assist-worker: edit launch ticket missing verified targetBundleId/targetSigningTeam/targetVersion')
      }

      const policy = resolveAssistPolicyConfig({
        guideEnabled: true,
        editEnabled: mode === 'edit',
        imageAssistEnabled: imagePolicy === 'masked',
        ...(mode === 'edit' ? {
          editAllowlist: [{
            bundleId: targetBundleId,
            signingTeam: targetSigningTeam,
            minVersion: targetVersion,
            maxVersion: targetVersion,
            controlRole: 'AXTextField',
          }],
        } : {}),
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: endpointUrl.startsWith('http://127.0.0.1:'),
        }],
      })

      const bridge = createSocketHelperBridge(socketFd, sequencer)
      const sessionId = `sess_${ticketId}`
      const result = await runSealedAssistWorkerSession({
        dshHome,
        sessionId,
        agentId: `agent_${ticketId}`,
        policy,
        ticket: {
          ticketId,
          issuedAtMs,
          taskText,
          taskTextDigest,
          targetPid: Number(ticketPayload.targetPid ?? 0),
          ...(targetStartTimeMs !== undefined ? { targetStartTimeMs } : {}),
          targetBundleId,
          targetSigningTeam,
          targetVersion,
          appDisplayName: String(ticketPayload.appName ?? ''),
          mode,
          imagePolicy,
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
        onBeforeConfirmTeardown: () => {
          callHelperJson(socketFd, sequencer, { op: 'stop' })
        },
      })
      process.stdout.write(`${JSON.stringify({ ok: true, sessionId, ...result })}\n`)
      process.exit(0)
    } catch (error: unknown) {
      process.stderr.write(`desktop-assist-worker: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    }
  })()
}

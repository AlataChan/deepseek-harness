/**
 * Private supervised single-task assistance worker (`lib/assist-worker.js`) launched
 * directly from `.app` resources by the signed Octopus native helper.
 * Performs READY-before-peer-check handshake, reads the one-time secret from the
 * inherited pipe (clearing secret buffers immediately), verifies the launch ticket,
 * mounts the closed assistance runtime (`DesktopAssistRuntime`), worker-exclusive
 * `AssistActionsWriter`, file-only managed credentials, read-only `.anonymous-user-id`,
 * and `DeepSeekAdapter` (`inlineImagesOnly: true` + `beforeDispatch` + revocation-linked
 * `AbortSignal`) without loading user profile layers or writable `$DSH_HOME/profiles/desktop` copies.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-worker
 */

import { closeSync, readSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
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
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  computeChannelAuthDigest,
  encodeReadyFrame,
  MonotonicChannelSequencer,
  scrubSecretBuffer,
} from './assist-protocol.ts'
import {
  DesktopAssistRuntime,
  loadAssistManagedCredential,
  readAssistAnonymousUserId,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperEditExecutionResult,
  type HelperWindowRecord,
} from './assist-service.ts'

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
  if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) {
    throw new Error(`desktop-assist-worker: expected JSON reply frame (got type ${String(meta.frameType)})`)
  }
  const payload = meta.payloadLength > 0 ? readExactFd(socketFd, meta.payloadLength) : Buffer.alloc(0)
  return JSON.parse(payload.toString('utf8')) as Record<string, unknown>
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
): AssistHelperBridge {
  return {
    async observeApp() {
      const resp = callHelperJson(socketFd, sequencer, { op: 'observe_app' })
      return {
        ok: resp.ok === true,
        revocationSeq: typeof resp.revocationSeq === 'number' ? resp.revocationSeq : 0,
        secureReadsAttempted: typeof resp.secureReadsAttempted === 'number' ? resp.secureReadsAttempted : 0,
        windows: Array.isArray(resp.windows) ? resp.windows as readonly HelperWindowRecord[] : [],
        ...(typeof resp.error === 'string' ? { error: resp.error } : {}),
      }
    },
    async pointToControl() {
      return { ok: true, fallbackToText: true, detail: 'text fallback' }
    },
    async proposeEdit(input) {
      const resp = callHelperJson(socketFd, sequencer, {
        op: 'propose_edit',
        controlIdentifier: input.controlIdentifier,
        controlTitle: input.controlTitle,
        windowIndex: input.windowIndex,
        expectedPrevSha256: input.expectedPrevSha256,
        newValue: input.newValue,
        expectedRevocationSeq: input.expectedRevocationSeq,
      })
      const code = typeof resp.outcome === 'number' ? resp.outcome : 0
      return {
        outcome: mapNativeEditOutcome(code),
        detail: typeof resp.detail === 'string' ? resp.detail : '',
      }
    },
  }
}

/**
 * Execute one sealed assistance worker session wired end-to-end through:
 * - {@link AssistActionsWriter} (`desktop_assist_actions` SQLite)
 * - {@link loadAssistManagedCredential} (strictly `$DSH_HOME/.credentials.yaml`)
 * - {@link readAssistAnonymousUserId} (strictly read-only `$DSH_HOME/.anonymous-user-id`)
 * - {@link DesktopAssistRuntime} (launch-ticket consumption, observation, revocation-linked `AbortSignal`)
 * - {@link DeepSeekAdapter} (`inlineImagesOnly: true`, `beforeDispatch`, zero `prepareExtensions`)
 */
export async function runSealedAssistWorkerSession(options: {
  readonly dshHome: string
  readonly sessionId: string
  readonly agentId: string
  readonly policy: DesktopAssistPolicyConfig
  readonly ticket: AssistLaunchTicket
  readonly helper: AssistHelperBridge
}): Promise<{ readonly text: string; readonly observedWindows: number }> {
  const dbPath = join(options.dshHome, 'desktop-assist-actions.sqlite')
  const writer = await AssistActionsWriter.open(dbPath, options.policy.actionBusyTimeoutMs)
  try {
    const cred = await loadAssistManagedCredential(options.dshHome, options.ticket.route.credentialRef)
    const anonId = readAssistAnonymousUserId(options.dshHome)
    const runtime = new DesktopAssistRuntime(options.policy, options.helper, writer)
    const commitHandle = runtime.consumeTicketForAgentSetup(options.ticket, options.agentId, options.sessionId)
    commitHandle.commit()

    const obs = await runtime.executeObserveApp(options.agentId)
    const observedWindows = obs.windows?.length ?? 0

    const endpoint = options.ticket.route.canonicalEndpointUrl
    const baseURL = endpoint.endsWith('/v1/messages') ? endpoint.slice(0, -'/v1/messages'.length) : endpoint
    const guard = runtime.createPreDispatchGuard(anonId)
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
        if (runtime.getRevocationSignal().aborted) {
          throw new Error('desktop-assist: revoked synchronously before dispatch')
        }
      },
    })

    const summary = JSON.stringify(obs.windows ?? [])
    const chunks: string[] = []
    for await (const chunk of llm.stream({
      provider: ASSIST_APPROVED_PROVIDER_ID,
      model: ASSIST_APPROVED_MODEL_ID,
      sessionId: SessionId(options.sessionId),
      signal: runtime.getRevocationSignal(),
      system: 'Sealed Octopus Desktop Assistance worker.',
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `${options.ticket.taskText}\n\nObservation:\n${summary}` }],
        }),
      ],
    })) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }

    runtime.revokeAndTerminate()
    return { text: chunks.join(''), observedWindows }
  } finally {
    writer.close()
  }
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
      if (dshHome && typeof ticketPayload.endpointUrl === 'string') {
        const policy = resolveAssistPolicyConfig({
          guideEnabled: true,
          editEnabled: ticketPayload.mode === 'edit',
          ...(ticketPayload.mode === 'edit' ? {
            editAllowlist: [{
              bundleId: 'dev.octopus.two-window',
              signingTeam: 'adhoc',
              minVersion: '1.0',
              maxVersion: '2.0',
              controlRole: 'AXTextField',
            }],
          } : {}),
          approvedRoutes: [{
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            endpointUrl: ticketPayload.endpointUrl,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            allowLoopbackHttp: ticketPayload.endpointUrl.startsWith('http://127.0.0.1:'),
          }],
        })
        const bridge = createSocketHelperBridge(socketFd, sequencer)
        await runSealedAssistWorkerSession({
          dshHome,
          sessionId: `sess_${String(ticketPayload.ticketId ?? 'run')}`,
          agentId: `agent_${String(ticketPayload.ticketId ?? 'run')}`,
          policy,
          ticket: {
            ticketId: String(ticketPayload.ticketId),
            issuedAtMs: Date.now(),
            taskText: String(ticketPayload.taskText ?? ''),
            taskTextDigest: String(ticketPayload.taskTextDigest ?? ''),
            targetPid: Number(ticketPayload.targetPid ?? 0),
            targetBundleId: 'dev.octopus.two-window',
            targetSigningTeam: 'adhoc',
            targetVersion: '1.0',
            appDisplayName: String(ticketPayload.appName ?? ''),
            mode: ticketPayload.mode === 'edit' ? 'edit' : 'guide',
            imagePolicy: ticketPayload.imagePolicy === 'masked' ? 'masked' : 'text-only',
            route: {
              providerId: ASSIST_APPROVED_PROVIDER_ID,
              modelId: ASSIST_APPROVED_MODEL_ID,
              canonicalEndpointUrl: ticketPayload.endpointUrl,
              adapterId: ASSIST_APPROVED_ADAPTER_ID,
              credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
              isLoopbackHttp: ticketPayload.endpointUrl.startsWith('http://127.0.0.1:'),
              routeDigest: String(ticketPayload.routeDigest ?? ''),
            },
            observerHealthy: ticketPayload.observerHealthy === true,
            channelAuthDigest: String(ticketPayload.channelAuthDigest ?? ''),
          },
          helper: bridge,
        })
      } else {
        callHelperJson(socketFd, sequencer, { op: 'observe_app' })
      }
      callHelperJson(socketFd, sequencer, { op: 'stop' })
      process.exit(0)
    } catch (error: unknown) {
      process.stderr.write(`desktop-assist-worker: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    }
  })()
}

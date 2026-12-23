/**
 * Keyless recorded-session replay harness for Octopus Desktop Assistance.
 * Boots the real restricted Cordis composition (`runSealedAssistWorkerSession`),
 * replays recorded model turns from committed `session.v4.jsonl` fixtures over a
 * local loopback HTTP SSE endpoint, harvests compressed Zstandard JSONL logs, and
 * verifies read-only cold history reopen against `desktop_assist_actions` SQLite.
 * @module snapshots/desktop-assist/replay-harness
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from '../../packages/experimental/desktop-operation/src/assist-config.ts'
import {
  readAssistActionsSnapshotSync,
  type CompanionAssistSnapshot,
} from '../../packages/experimental/desktop-operation/src/assist-actions-store.ts'
import {
  createAssistReadOnlyHistoryPolicy,
  type AssistHelperBridge,
  type DesktopAssistRuntime,
} from '../../packages/experimental/desktop-operation/src/assist-service.ts'
import { runSealedAssistWorkerSession } from '../../packages/experimental/desktop-operation/src/assist-worker.ts'

/** Deterministic dummy test anonymous user ID (never reads real user homes). */
export const REPLAY_ANONYMOUS_USER_ID = '12345678-1234-4123-8123-123456789abc'

/** Deterministic dummy managed credential value (never uses real API keys). */
export const REPLAY_MANAGED_API_KEY = 'replay-dummy-managed-key'

/** One recorded or scripted model turn delivered over loopback HTTP SSE. */
export type RecordedModelTurn =
  | {
    readonly kind: 'sse'
    readonly events: readonly Record<string, unknown>[]
  }
  | {
    readonly kind: 'http-error'
    readonly status: number
    readonly body: Record<string, unknown>
  }

/** Captured loopback HTTP request inspected by replay assertions. */
export interface CapturedLoopbackRequest {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: string
}

/** Reopened read-only history verification evidence from disk. */
export interface ReadOnlyReopenEvidence {
  readonly header: SessionHeader
  readonly eventCount: number
  readonly policyResult: {
    readonly visible: boolean
    readonly readOnly: boolean
    readonly displayTitle?: string
  }
  readonly sqliteSnapshot: CompanionAssistSnapshot
}

/** Complete output from one deterministic keyless desktop-assist replay run. */
export interface DesktopAssistReplayRun {
  readonly result: Awaited<ReturnType<typeof runSealedAssistWorkerSession>>
  readonly rawSessionLog: string
  readonly stabilizedSessionLog: string
  readonly capturedRequests: readonly CapturedLoopbackRequest[]
  readonly reopenBeforeConfirm?: ReadOnlyReopenEvidence
  readonly reopenAfterConfirm: ReadOnlyReopenEvidence
}

/**
 * Decompress a `JsonlSessionPersistence` Zstandard or plaintext session artifact into raw JSONL lines.
 * @param filePath - path to `session.v4.jsonl.zstd` or `session.v4.jsonl`.
 * @returns raw UTF-8 JSONL text.
 */
export async function readDecompressedSessionLog(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  if (!filePath.endsWith('.zstd')) {
    return bytes.toString('utf8')
  }
  const scan = scanZstdFrames(bytes)
  if (scan.tornStart !== undefined) {
    throw new Error(`desktop-assist replay: torn zstd frame at byte ${String(scan.tornStart)}`)
  }
  const parts = scan.frames.map(frame => zstdDecompressSync(bytes.subarray(frame.start, frame.end)))
  return Buffer.concat(parts).toString('utf8')
}

/**
 * Stabilize run-local volatile opaque tokens (`obs_*`, `ctrl_*`, observation `digest`) in
 * first-seen order while preserving exact relationship equality across `user/message`,
 * `assistant/message` tool calls, and `tool/result` records.
 * Deliberately preserves intentionally invalid/stale non-12-hex refs (e.g. `ctrl_stale_ref`).
 * @param log - raw persisted JSONL session text.
 * @returns deterministic JSONL ready for standard snapshot normalization and identity redaction.
 */
export function stabilizeDesktopAssistLog(log: string): string {
  const obsMap = new Map<string, string>()
  const ctrlMap = new Map<string, string>()
  const digestMap = new Map<string, string>()

  const claim = (map: Map<string, string>, prefix: string, value: string): string => {
    const existing = map.get(value)
    if (existing !== undefined) return existing
    const token = `${prefix}_${String(map.size + 1)}`
    map.set(value, token)
    return token
  }

  return log
    .replace(/\bobs_[0-9a-f]{8}\b/g, match => claim(obsMap, 'obs_stable', match))
    .replace(/\bctrl_[0-9a-f]{12}\b/g, match => claim(ctrlMap, 'ctrl_stable', match))
    .replace(/(\\"digest\\":\\"|\"digest\":\"?)([0-9a-f]{64})(\\"|\")/g, (_all, pre: string, hex: string, post: string) =>
      `${pre}${claim(digestMap, 'digest_stable', hex)}${post}`)
}

/**
 * Extract the original user task text from a committed `session.v4.jsonl` fixture
 * (stripping the appended `\n\nObservation:\n[...]` suffix added by the worker).
 * @param fixture - committed session JSONL text.
 * @returns original reviewed task text.
 */
export function extractRecordedTaskText(fixture: string): string {
  const events = parseSessionLog(fixture)
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const text = event.data.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('')
    const marker = '\n\nObservation:\n'
    const idx = text.indexOf(marker)
    return idx >= 0 ? text.slice(0, idx) : text
  }
  throw new Error('desktop-assist replay: committed fixture missing user/message task text')
}

/**
 * Extract all live `controlRef` values present in an incoming Anthropic Messages HTTP JSON body
 * in exact observation order so recorded `ctrl_stable_N` tokens bind to the live run's minted refs.
 * @param requestBody - serialized HTTP request JSON string.
 * @returns ordered unique list of live `ctrl_<12hex>` references seen in the request.
 */
export function extractLiveControlRefs(requestBody: string): string[] {
  const refs: string[] = []
  const seen = new Set<string>()
  for (const match of requestBody.matchAll(/\bctrl_[0-9a-f]{12}\b/g)) {
    const ref = match[0]
    if (!seen.has(ref)) {
      seen.add(ref)
      refs.push(ref)
    }
  }
  return refs
}

/**
 * Derive deterministic loopback SSE or HTTP error responses directly from a committed
 * `session.v4.jsonl` fixture's `assistant/message` and `assistant/attempt` events.
 * @param fixture - committed session JSONL text.
 * @returns function producing the next HTTP turn from the live request body.
 */
export function createTurnsFromCommittedSession(
  fixture: string,
): (turnIndex: number, liveRequestBody: string) => RecordedModelTurn {
  const events = parseSessionLog(fixture)
  type ParsedTurn =
    | {
      readonly kind: 'message'
      readonly blocks: readonly (
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }
      )[]
      readonly inputTokens: number
      readonly outputTokens: number
    }
    | {
      readonly kind: 'context-limit-error'
      readonly message: string
    }

  const turns: ParsedTurn[] = []
  for (const event of events) {
    if (event.type === 'assistant/message') {
      const blocks: Array<
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }
      > = []
      for (const block of event.data.message.content) {
        if (block.type === 'text') {
          blocks.push({ type: 'text', text: block.text })
        } else if (block.type === 'tool-call') {
          blocks.push({
            type: 'tool-call',
            id: block.id,
            name: block.name,
            arguments: block.arguments,
          })
        }
      }
      turns.push({
        kind: 'message',
        blocks,
        inputTokens: event.data.usage?.inputTokens ?? 100,
        outputTokens: event.data.usage?.outputTokens ?? 20,
      })
    } else if (event.type === 'assistant/attempt') {
      for (const item of event.data.stream) {
        if (item.type !== 'chunk' || item.chunk.type !== 'finish') continue
        const reason = item.chunk.reason
        if (reason.kind === 'error' && reason.failure.code === 'CONTEXT_WINDOW_EXCEEDED') {
          turns.push({
            kind: 'context-limit-error',
            message: reason.failure.message,
          })
        }
      }
    }
  }

  return (turnIndex: number, liveRequestBody: string): RecordedModelTurn => {
    const turn = turns[turnIndex]
    if (turn === undefined) {
      throw new Error(`desktop-assist replay: unexpected model turn ${String(turnIndex + 1)} (recorded ${String(turns.length)})`)
    }
    if (turn.kind === 'context-limit-error') {
      return {
        kind: 'http-error',
        status: 400,
        body: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'prompt is too long: maximum context length exceeded',
          },
        },
      }
    }
    const liveRefs = extractLiveControlRefs(liveRequestBody)
    const sseEvents: Array<Record<string, unknown>> = [
      {
        type: 'message_start',
        message: {
          id: `msg_replay_${String(turnIndex + 1)}`,
          model: ASSIST_APPROVED_MODEL_ID,
          usage: { input_tokens: turn.inputTokens, output_tokens: 1 },
        },
      },
    ]
    let hasToolUse = false
    turn.blocks.forEach((block, index) => {
      if (block.type === 'text') {
        sseEvents.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
        sseEvents.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
        sseEvents.push({ type: 'content_block_stop', index })
      } else {
        hasToolUse = true
        let parsedArgs: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(block.arguments)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            parsedArgs = { ...(parsed as Record<string, unknown>) }
          }
        } catch {
          parsedArgs = {}
        }
        if (typeof parsedArgs.controlRef === 'string') {
          const stableMatch = /^ctrl_stable_(\d+)$/.exec(parsedArgs.controlRef)
          if (stableMatch !== null) {
            const ordinal = Number(stableMatch[1]) - 1
            const live = liveRefs[ordinal]
            if (live === undefined) {
              throw new Error(`desktop-assist replay: live request missing controlRef slot ${String(ordinal + 1)}`)
            }
            parsedArgs.controlRef = live
          }
        }
        sseEvents.push({
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: {},
          },
        })
        sseEvents.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(parsedArgs) },
        })
        sseEvents.push({ type: 'content_block_stop', index })
      }
    })
    sseEvents.push({
      type: 'message_delta',
      delta: { stop_reason: hasToolUse ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: turn.outputTokens },
    })
    sseEvents.push({ type: 'message_stop' })
    return { kind: 'sse', events: sseEvents }
  }
}

/**
 * Reopen a persisted desktop-assist session read-only through `JsonlSessionPersistence`
 * and evaluate it with `createAssistReadOnlyHistoryPolicy` + `readAssistActionsSnapshotSync`.
 * @param dshHome - disposable temporary `$DSH_HOME`.
 * @param sessionId - persisted session identifier.
 * @returns read-only reopen evidence including header, event count, policy evaluation, and SQLite snapshot.
 */
export async function verifyReadOnlyReopen(
  dshHome: string,
  sessionId: string,
): Promise<ReadOnlyReopenEvidence> {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  const sqliteSnapshot = readAssistActionsSnapshotSync(dbPath, {
    hasAssistSessionTraces: true,
    existingSessionLogIds: new Set([sessionId]),
  })
  const taskMap = new Map(
    sqliteSnapshot.status === 'ok'
      ? sqliteSnapshot.tasks.map(task => [task.sessionId, task] as const)
      : [],
  )
  const policy = createAssistReadOnlyHistoryPolicy(id => taskMap.get(id))

  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  try {
    const handle = await ctx.sessionPersistence.open(SessionId(sessionId), 'read')
    try {
      const loaded = await handle.read()
      const policyResult = policy.evaluateHeader(handle.header)
      return {
        header: handle.header,
        eventCount: loaded.events.length,
        policyResult,
        sqliteSnapshot,
      }
    } finally {
      await handle.close()
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Execute one complete deterministic desktop-assist replay through the real restricted
 * `runSealedAssistWorkerSession` Cordis composition and loopback HTTP SSE model transport.
 */
export async function runDesktopAssistReplayScenario(options: {
  readonly sessionId: string
  readonly taskText: string
  readonly appDisplayName: string
  readonly mode: 'guide' | 'edit'
  readonly imagePolicy: 'masked' | 'text-only'
  readonly policyOverrides?: Partial<DesktopAssistPolicyConfig>
  readonly helper: AssistHelperBridge
  readonly turnProvider: (turnIndex: number, liveRequestBody: string) => RecordedModelTurn
  readonly onRuntimeReady?: (runtime: DesktopAssistRuntime) => void
  readonly onTaskControlReady?: Parameters<typeof runSealedAssistWorkerSession>[0]['onTaskControlReady']
  readonly onBeforeConfirmTeardown?: (dshHome: string, sessionId: string) => Promise<void> | void
  readonly onBeforeCleanup?: (dshHome: string, rawSessionLog: string) => Promise<void> | void
  readonly checkReadOnlyBeforeConfirm?: boolean
}): Promise<DesktopAssistReplayRun> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-assist-snapshot-'))
  const capturedRequests: CapturedLoopbackRequest[] = []
  let turnIndex = 0

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      capturedRequests.push({
        url: req.url ?? '',
        method: req.method ?? '',
        headers: { ...req.headers },
        body,
      })
      try {
        const turn = options.turnProvider(turnIndex, body)
        turnIndex += 1
        if (turn.kind === 'http-error') {
          res.statusCode = turn.status
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(turn.body))
          return
        }
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream')
        res.end(turn.events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      } catch (error: unknown) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) },
        }))
      }
    })
  })
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')

  try {
    const address = httpServer.address()
    if (address === null || typeof address === 'string') {
      throw new Error('desktop-assist replay: loopback server failed to bind OS port')
    }
    const endpointUrl = `http://127.0.0.1:${String(address.port)}/anthropic/v1/messages`

    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: ${REPLAY_MANAGED_API_KEY}\n`,
      { mode: 0o600 },
    )
    await writeFile(join(home, '.anonymous-user-id'), `${REPLAY_ANONYMOUS_USER_ID}\n`, { mode: 0o600 })

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: options.mode === 'edit',
      imageAssistEnabled: options.imagePolicy === 'masked',
      ...(options.mode === 'edit' ? {
        editAllowlist: [{
          bundleId: 'dev.octopus.two-window',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          controlRole: 'AXTextField',
        }],
      } : {}),
      ...options.policyOverrides,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {
      preferTextOnly: options.imagePolicy === 'text-only',
    })

    let reopenBeforeConfirm: ReadOnlyReopenEvidence | undefined
    const result = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: options.sessionId,
      policy,
      ticket: {
        ticketId: `ticket_${options.sessionId}`,
        issuedAtMs: Date.now(),
        taskText: options.taskText,
        taskTextDigest: createHash('sha256').update(options.taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1_700_000_000_000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: options.appDisplayName,
        mode: options.mode,
        imagePolicy: options.imagePolicy,
        route,
        observerHealthy: true,
        channelAuthDigest: createHash('sha256').update('replay-channel-auth', 'utf8').digest('hex'),
      },
      helper: options.helper,
      ...(options.onRuntimeReady === undefined ? {} : { onRuntimeReady: options.onRuntimeReady }),
      ...(options.onTaskControlReady === undefined ? {} : { onTaskControlReady: options.onTaskControlReady }),
      onBeforeConfirmTeardown: async () => {
        if (options.checkReadOnlyBeforeConfirm) {
          reopenBeforeConfirm = await verifyReadOnlyReopen(home, options.sessionId)
        }
        await options.onBeforeConfirmTeardown?.(home, options.sessionId)
      },
    })

    const sessionFolder = join(home, 'sessions', '_no-cwd', encodeURIComponent(options.sessionId))
    const files = await readdir(sessionFolder)
    const logFile = files.find(entry => entry.endsWith('.jsonl.zstd') || entry.endsWith('.jsonl'))
    if (logFile === undefined) {
      throw new Error(`desktop-assist replay: no persisted session log found in ${sessionFolder}`)
    }
    const rawSessionLog = await readDecompressedSessionLog(join(sessionFolder, logFile))
    const stabilizedSessionLog = stabilizeDesktopAssistLog(rawSessionLog)
    const reopenAfterConfirm = await verifyReadOnlyReopen(home, options.sessionId)
    await options.onBeforeCleanup?.(home, rawSessionLog)

    return {
      result,
      rawSessionLog,
      stabilizedSessionLog,
      capturedRequests,
      ...(reopenBeforeConfirm === undefined ? {} : { reopenBeforeConfirm }),
      reopenAfterConfirm,
    }
  } finally {
    await new Promise<void>(resolveClose => { httpServer.close(() => resolveClose()) })
    await rm(home, { recursive: true, force: true })
  }
}

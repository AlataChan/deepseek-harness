/**
 * Deterministic in-process verification of `executeAssistWorkerCli` in `src/assist-worker.ts`:
 * - Inherited FD validation (exit 2) and missing `DSH_HOME` / required ticket fields / unapproved
 *   route identifiers / edit metadata guards (exit 1)
 * - Sealed `.app` `manifest.json` ceiling loading and `editAllowlist` dotted-version / bundle /
 *   team / role / controlIdentifier narrowing without widening
 * - Real in-process virtual socketpair + `createAsyncSocketHelperBridge` + `runSealedAssistWorkerSession`
 *   exercising parser/dispatch/receipt, `takeover` / `next` / `resume` control events (including
 *   stale `revocationSeq` rejection and out-of-state containment), heartbeats, lost socket before
 *   and after `onRuntimeReady`, consent/pause expiry, dispatch failure, setup-error classification,
 *   final `worker_result` delivery, Stop ACK ordering, and cleanup
 * - Guarded against unintended `process.exit`, `process.kill`, and `child_process` calls
 */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  type DesktopAssistPolicyConfig,
} from '../src/assist-config.ts'
import { readAssistActionsSnapshot } from '../src/assist-actions-store.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  computeChannelAuthDigest,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import type { DesktopAssistRuntime } from '../src/assist-service.ts'

const virtualSocketRegistry = new Map<number, Duplex>()
let nextVirtualFd = 91_000

function createVirtualSocketPair(): { readonly fd: number; readonly helperEnd: Duplex; readonly workerEnd: Duplex } {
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
  spawn: () => { throw new Error('assist-worker-events safety guard: child_process.spawn is forbidden') },
  spawnSync: () => { throw new Error('assist-worker-events safety guard: child_process.spawnSync is forbidden') },
  execFile: () => { throw new Error('assist-worker-events safety guard: child_process.execFile is forbidden') },
  execFileSync: () => { throw new Error('assist-worker-events safety guard: child_process.execFileSync is forbidden') },
}))

import { executeAssistWorkerCli } from '../src/assist-worker.ts'

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined
let processExitSpy: MockInstance | undefined

beforeEach(() => {
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-worker-events safety guard: real process.kill is forbidden')
  })
  processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('assist-worker-events safety guard: process.exit must not terminate Vitest host')
  })
})

afterEach(async () => {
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

async function makeTempHome(options?: {
  readonly withCredentials?: boolean
  readonly withAnonymousId?: boolean
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-worker-events-'))
  await chmod(dir, 0o700)
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  if (options?.withCredentials !== false) {
    const credPath = join(dir, '.credentials.yaml')
    await writeFile(
      credPath,
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: synthetic-worker-key\n`,
      { mode: 0o600 },
    )
    await chmod(credPath, 0o600)
  }
  if (options?.withAnonymousId !== false) {
    const anonPath = join(dir, '.anonymous-user-id')
    await writeFile(anonPath, `${VALID_ANON_ID}\n`, { mode: 0o600 })
    await chmod(anonPath, 0o600)
  }
  return dir
}

async function startMockDeepSeekServer(
  handler: (reqBody: string, callIndex: number) => {
    readonly status?: number
    readonly events?: readonly Record<string, unknown>[]
    readonly rawBody?: string
    readonly delayMs?: number
    readonly onReceived?: () => void
  },
): Promise<{ readonly endpointUrl: string; readonly getCallCount: () => number }> {
  let calls = 0
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => { chunks.push(c) })
    req.on('end', () => {
      calls += 1
      const idx = calls
      const body = Buffer.concat(chunks).toString('utf8')
      const reply = handler(body, idx)
      reply.onReceived?.()
      const finish = (): void => {
        if (res.writableEnded || res.destroyed) return
        const status = reply.status ?? 200
        if (reply.rawBody !== undefined) {
          res.statusCode = status
          res.setHeader('content-type', 'application/json')
          res.end(reply.rawBody)
          return
        }
        res.statusCode = status
        res.setHeader('content-type', 'text/event-stream')
        const events = reply.events ?? textEvents(`Turn ${String(idx)} done.`)
        res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      }
      if (reply.delayMs !== undefined && reply.delayMs > 0) {
        const timer = setTimeout(finish, reply.delayMs)
        timer.unref()
        req.on('close', () => { clearTimeout(timer) })
      } else {
        finish()
      }
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  cleanups.push(() => new Promise<void>((resolve) => { srv.close(() => { resolve() }) }))
  const addr = srv.address()
  if (addr === null || typeof addr === 'string') throw new Error('missing ephemeral loopback port')
  return {
    endpointUrl: `http://127.0.0.1:${String(addr.port)}/anthropic/v1/messages`,
    getCallCount: () => calls,
  }
}

function textEvents(text: string): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: 'msg_ev', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

function toolUseEvents(name: string, input: Record<string, unknown>, id = 'toolu_1'): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: `msg_${id}`, model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

function buildValidTicketPayload(
  endpointUrl: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const mode = overrides.mode === 'edit' ? 'edit' : 'guide'
  const imagePolicy = overrides.imagePolicy === 'masked' ? 'masked' : 'text-only'
  const taskText = typeof overrides.taskText === 'string' ? overrides.taskText : 'Help with the draft form.'
  const policy = resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: mode === 'edit',
    imageAssistEnabled: imagePolicy === 'masked',
    ...(mode === 'edit' ? {
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0',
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
  const { route } = deriveVerifiedRoute(policy, {})
  const secret = randomBytes(32)
  return {
    type: 'launch_ticket',
    ticketId: 'evt-ticket-1',
    issuedAtMs: Date.now(),
    endpointUrl,
    providerId: route.providerId,
    modelId: route.modelId,
    adapterId: route.adapterId,
    credentialRef: route.credentialRef,
    routeDigest: route.routeDigest,
    taskText,
    taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
    channelAuthDigest: computeChannelAuthDigest(secret),
    targetPid: 4242,
    targetStartTimeMs: 123_456,
    targetBundleId: 'dev.octopus.fixture',
    targetSigningTeam: 'TEAM123',
    targetVersion: '1.5',
    appName: 'Synthetic Fixture App',
    mode,
    imagePolicy,
    observerHealthy: true,
    ...overrides,
  }
}

interface HelperPeerHandle {
  readonly fd: number
  readonly workerSeq: MonotonicChannelSequencer
  readonly helperEnd: Duplex
  readonly seenOps: Array<Record<string, unknown>>
  sendJson(obj: Record<string, unknown>): void
  sendHeartbeat(obj: Record<string, unknown>): void
  sendShutdown(): void
}

function attachHelperPeer(
  onJson: (
    msg: Record<string, unknown>,
    peer: HelperPeerHandle,
  ) => void,
): HelperPeerHandle {
  const { fd, helperEnd } = createVirtualSocketPair()
  const workerSeq = new MonotonicChannelSequencer(2n, 1n)
  const helperSeq = new MonotonicChannelSequencer(1n, 2n)
  const seenOps: Array<Record<string, unknown>> = []
  let rx: Buffer = Buffer.alloc(0)

  const handle: HelperPeerHandle = {
    fd,
    workerSeq,
    helperEnd,
    seenOps,
    sendJson(obj) {
      if (!helperEnd.destroyed) {
        helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8')))
      }
    },
    sendHeartbeat(obj) {
      if (!helperEnd.destroyed) {
        helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from(JSON.stringify(obj), 'utf8')))
      }
    },
    sendShutdown() {
      if (!helperEnd.destroyed) {
        helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0)))
      }
    },
  }

  helperEnd.on('data', (chunk: Buffer) => {
    rx = Buffer.concat([rx, chunk])
    while (rx.length >= ASSIST_FRAME_HEADER_SIZE) {
      const len = rx.readUInt32BE(14)
      if (rx.length < ASSIST_FRAME_HEADER_SIZE + len) return
      const meta = helperSeq.acceptHeader(rx.subarray(0, ASSIST_FRAME_HEADER_SIZE))
      const payload = rx.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len)
      rx = rx.subarray(ASSIST_FRAME_HEADER_SIZE + len)
      if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
        handle.sendHeartbeat({ stopFlag: false, tapHealthy: true })
        continue
      }
      if (meta.frameType === ASSIST_FRAME_TYPE_JSON) {
        const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
        seenOps.push(parsed)
        onJson(parsed, handle)
      }
    }
  })

  cleanups.push(async () => { helperEnd.destroy() })
  return handle
}

describe('executeAssistWorkerCli validation, default edges, and ticket guards', () => {
  it('exits 2 on missing/invalid inherited FDs using both default stderr and injected stderr', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const defaultCode = await executeAssistWorkerCli()
      expect(defaultCode).toBe(2)
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('requires inherited socket and secret FDs'))
    } finally {
      stderrSpy.mockRestore()
    }

    const badEnvs: Array<Record<string, string | undefined>> = [
      { OCTOPUS_ASSIST_SOCKET_FD: '2', OCTOPUS_ASSIST_SECRET_FD: '4' },
      { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '2' },
      { OCTOPUS_ASSIST_SOCKET_FD: '3.5', OCTOPUS_ASSIST_SECRET_FD: '4' },
      { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: 'NaN' },
    ]
    for (const env of badEnvs) {
      let stderr = ''
      const code = await executeAssistWorkerCli({
        env,
        writeStderr: (s) => { stderr += s },
      })
      expect(code).toBe(2)
      expect(stderr).toContain('requires inherited socket and secret FDs')
    }
  })

  it('rejects missing DSH_HOME, missing/invalid launch ticket fields, unapproved route IDs, and incomplete edit metadata', async () => {
    const baseEndpoint = 'http://127.0.0.1:41234/anthropic/v1/messages'
    const baseTicket = buildValidTicketPayload(baseEndpoint)

    const cases: Array<{
      readonly name: string
      readonly env: Record<string, string | undefined>
      readonly ticket: Record<string, unknown>
      readonly expected: RegExp
    }> = [
      {
        name: 'missing DSH_HOME',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '   ' },
        ticket: baseTicket,
        expected: /DSH_HOME is required/,
      },
      {
        name: 'missing ticketId string',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, ticketId: '   ' },
        expected: /missing required string field 'ticketId'/,
      },
      {
        name: 'non-string required field',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, taskText: 123 },
        expected: /missing required string field 'taskText'/,
      },
      {
        name: 'invalid issuedAtMs (zero / NaN / non-number)',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, issuedAtMs: 0 },
        expected: /missing valid numeric issuedAtMs/,
      },
      {
        name: 'unapproved providerId',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, providerId: 'custom-provider' },
        expected: /unapproved ticket providerId/,
      },
      {
        name: 'unapproved modelId',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, modelId: 'deepseek-other' },
        expected: /unapproved ticket modelId/,
      },
      {
        name: 'unapproved adapterId',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, adapterId: 'llm-pi-ai' },
        expected: /unapproved ticket adapterId/,
      },
      {
        name: 'unapproved credentialRef',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, credentialRef: 'OTHER_KEY' },
        expected: /unapproved ticket credentialRef/,
      },
      {
        name: 'edit mode missing targetBundleId',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, mode: 'edit', targetBundleId: '' },
        expected: /missing verified targetBundleId/,
      },
      {
        name: 'edit mode missing targetSigningTeam',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, mode: 'edit', targetSigningTeam: '' },
        expected: /missing verified targetBundleId/,
      },
      {
        name: 'edit mode missing targetVersion',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, mode: 'edit', targetVersion: '' },
        expected: /missing verified targetBundleId/,
      },
      {
        name: 'edit mode missing targetStartTimeMs',
        env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
        ticket: { ...baseTicket, mode: 'edit', targetStartTimeMs: -1 },
        expected: /missing verified targetBundleId/,
      },
    ]

    for (const tc of cases) {
      let stderr = ''
      const code = await executeAssistWorkerCli({
        env: tc.env,
        writeStderr: (s) => { stderr += s },
        performHandshake: () => ({
          sequencer: new MonotonicChannelSequencer(2n, 1n),
          ticketPayload: tc.ticket,
        }),
      })
      expect(code, tc.name).toBe(1)
      expect(stderr, tc.name).toMatch(tc.expected)
    }

    /* Non-Error throw from handshake formats via String(error) and exits 1 cleanly. */
    let nonErrStderr = ''
    const nonErrCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: '3', OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: '/tmp/unused' },
      writeStderr: (s) => { nonErrStderr += s },
      performHandshake: () => { throw 'raw-handshake-failure' },
    })
    expect(nonErrCode).toBe(1)
    expect(nonErrStderr).toContain('raw-handshake-failure')
  })
})

describe('executeAssistWorkerCli sealed .app manifest ceiling, editAllowlist narrowing, and setup error classification', () => {
  it('loads real sealed manifest.json from synthetic .app bundle, narrows editAllowlist by dotted version/bundle/team/role/id, and refuses widening', async () => {
    const home = await makeTempHome()
    const appDir = join(home, 'Octopus.app')
    const manifestDir = join(appDir, 'Contents', 'Resources', 'resources', 'assist')
    await mkdir(manifestDir, { recursive: true })
    const sealedExecPath = join(appDir, 'Contents', 'Resources', 'resources', 'node')
    const server = await startMockDeepSeekServer(() => ({ events: textEvents('Sealed edit ready.') }))

    const writeSealedManifest = async (sealedPolicy: Partial<DesktopAssistPolicyConfig>): Promise<void> => {
      await writeFile(
        join(manifestDir, 'manifest.json'),
        JSON.stringify({
          sealedPolicy: {
            guideEnabled: true,
            editEnabled: true,
            imageAssistEnabled: true,
            editAllowlist: [
              {
                bundleId: 'dev.octopus.fixture',
                signingTeam: 'TEAM123',
                minVersion: '1.0',
                maxVersion: '2.0.5',
                controlRole: 'AXTextField',
                controlIdentifier: 'dept-field',
              },
              {
                bundleId: 'dev.octopus.fixture',
                signingTeam: 'TEAM123',
                minVersion: '1.0',
                maxVersion: '2.0.5',
                controlRole: 'AXTextArea',
              },
            ],
            approvedRoutes: [{
              providerId: ASSIST_APPROVED_PROVIDER_ID,
              modelId: ASSIST_APPROVED_MODEL_ID,
              endpointUrl: server.endpointUrl,
              adapterId: ASSIST_APPROVED_ADAPTER_ID,
              credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
              allowLoopbackHttp: true,
            }],
            ...sealedPolicy,
          },
        }),
        'utf8',
      )
    }
    await writeSealedManifest({})

    /* 1. Sealed edit mode with mixed valid, malformed, non-matching, and widening ticket allowlist entries:
       only entries covered by sealed manifest AND matching target bundle/team/version survive! */
    let capturedPolicy: DesktopAssistPolicyConfig | undefined
    let capturedTicketAllowedDocs: readonly string[] | undefined
    let capturedStdout = ''
    const peer1 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 2 })
    })
    const ticketWithMixedRules = buildValidTicketPayload(server.endpointUrl, {
      mode: 'edit',
      imagePolicy: 'masked',
      targetVersion: '1.10.2',
      heartbeatMs: 120,
      heartbeatMissLimit: 2,
      shutdownGraceMs: 200,
      allowedDocuments: ['/tmp/doc-a.txt', '', 42, '   '],
      editAllowlist: [
        'not-an-object',
        null,
        ['array-entry'],
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0', controlRole: 'AXButton' },
        { bundleId: 123, signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0', controlRole: 'AXTextField' },
        /* Wrong bundleId -> filtered */
        { bundleId: 'other.app', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0.5', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Wrong signingTeam -> filtered */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'EVIL', minVersion: '1.0', maxVersion: '2.0.5', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Target version 1.10.2 < minVersion 2.0 -> filtered */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '2.0', maxVersion: '2.0.5', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Target version 1.10.2 > maxVersion 1.2 -> filtered */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '1.2', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Equal dotted prefix with different segment counts ('1.10.2' vs '1.10.2.1' and '1.10.2' vs '1.10') */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.10.2.1', maxVersion: '2.0', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.10', maxVersion: '1.10', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Widens sealed controlIdentifier (omits dept-field) -> rejected by sealed ceiling check */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0.5', controlRole: 'AXTextField' },
        /* Widens maxVersion beyond sealed 2.0.5 (also exercises non-numeric dotted segment parse fallback) -> rejected */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '0.x', maxVersion: '3.0', controlRole: 'AXTextArea' },
        /* Exact match to sealed AXTextField entry -> preserved */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0.5', controlRole: 'AXTextField', controlIdentifier: 'dept-field' },
        /* Exact match to sealed AXTextArea entry -> preserved */
        { bundleId: 'dev.octopus.fixture', signingTeam: 'TEAM123', minVersion: '1.0', maxVersion: '2.0.5', controlRole: 'AXTextArea' },
      ],
    })

    const code1 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer1.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: sealedExecPath,
      writeStdout: (s) => { capturedStdout += s },
      writeStderr: () => {},
      performHandshake: () => ({ sequencer: peer1.workerSeq, ticketPayload: ticketWithMixedRules }),
      runSession: async (opts) => {
        capturedPolicy = opts.policy
        capturedTicketAllowedDocs = opts.ticket.allowedDocuments
        await opts.onWorkerInitialized?.(opts.sessionId)
        await opts.onBeforeStop?.({ sessionId: opts.sessionId, outcome: 'completed', verifiedEdits: 0, summary: 'ok' })
        await opts.onBeforeConfirmTeardown?.()
        return { ok: true, outcome: 'completed', text: 'ok', observedWindows: 1, verifiedEdits: 0, turns: 1 }
      },
    })
    expect(code1).toBe(0)
    expect(capturedPolicy?.editEnabled).toBe(true)
    expect(capturedPolicy?.editAllowlist).toEqual([
      {
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0.5',
        controlRole: 'AXTextField',
        controlIdentifier: 'dept-field',
      },
      {
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'TEAM123',
        minVersion: '1.0',
        maxVersion: '2.0.5',
        controlRole: 'AXTextArea',
      },
    ])
    expect(capturedTicketAllowedDocs).toEqual(['/tmp/doc-a.txt'])
    expect(JSON.parse(capturedStdout.trim())).toMatchObject({ ok: true, sessionId: 'sess_evt-ticket-1' })

    /* 2. Sealed edit mode WITHOUT ticketPayload.editAllowlist falls back to sealedCeiling.editAllowlist,
       and sealed guide mode sets narrowedAllowlist=[] while keeping guideEnabled=true. */
    let policyFromCeiling: DesktopAssistPolicyConfig | undefined
    const peer2 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 2 })
    })
    const code2 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer2.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: sealedExecPath,
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer2.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { mode: 'edit', targetVersion: '1.5' }),
      }),
      runSession: async (opts) => {
        policyFromCeiling = opts.policy
        return { ok: true, outcome: 'completed', text: 'ok', observedWindows: 0, verifiedEdits: 0, turns: 1 }
      },
    })
    expect(code2).toBe(0)
    expect(policyFromCeiling?.editAllowlist.length).toBe(2)

    let sealedGuidePolicy: DesktopAssistPolicyConfig | undefined
    const peer3 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 2 })
    })
    const code3 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer3.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: sealedExecPath,
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer3.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, {
          mode: 'guide',
          targetBundleId: 42,
          targetSigningTeam: null,
          targetVersion: undefined,
          targetStartTimeMs: undefined,
          targetPid: undefined,
          appName: 99,
        }),
      }),
      runSession: async (opts) => {
        sealedGuidePolicy = opts.policy
        expect(opts.ticket.targetPid).toBe(0)
        expect(opts.ticket.appDisplayName).toBe('')
        return { ok: true, outcome: 'completed', text: 'ok', observedWindows: 0, verifiedEdits: 0, turns: 1 }
      },
    })
    expect(code3).toBe(0)
    expect(sealedGuidePolicy?.guideEnabled).toBe(true)
    expect(sealedGuidePolicy?.editEnabled).toBe(false)

    /* 3. Non-sealed edit mode with ticketAllowlist uses ticketAllowlist directly; default stdout writer works cleanly. */
    let unsealedEditPolicy: DesktopAssistPolicyConfig | undefined
    const peer4 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 2 })
    })
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      const code4 = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer4.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        execPath: '/usr/local/bin/node',
        writeStderr: () => {},
        performHandshake: () => ({
          sequencer: peer4.workerSeq,
          ticketPayload: buildValidTicketPayload(server.endpointUrl, {
            mode: 'edit',
            editAllowlist: [{
              bundleId: 'dev.octopus.fixture',
              signingTeam: 'TEAM123',
              minVersion: '1.0',
              maxVersion: '2.0',
              controlRole: 'AXTextField',
              controlIdentifier: 'dept-field',
            }],
          }),
        }),
        runSession: async (opts) => {
          unsealedEditPolicy = opts.policy
          return { ok: true, outcome: 'completed', text: 'default-stdout', observedWindows: 0, verifiedEdits: 0, turns: 1 }
        },
      })
      expect(code4).toBe(0)
      expect(unsealedEditPolicy?.editAllowlist[0]?.controlIdentifier).toBe('dept-field')
      expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('default-stdout'))
    } finally {
      stdoutSpy.mockRestore()
    }
  })

  it('classifies every setup failure code via worker_setup_error and ignores socket-closed setup error notification', async () => {
    const home = await makeTempHome()
    const baseEndpoint = 'http://127.0.0.1:41235/anthropic/v1/messages'

    const errorCases: Array<{ readonly thrown: unknown; readonly expectedCode: string; readonly closeBeforeFail?: boolean }> = [
      { thrown: new Error('missing .credentials.yaml'), expectedCode: 'missing-credential' },
      { thrown: new Error('credential ref empty'), expectedCode: 'missing-credential' },
      { thrown: new Error('missing .anonymous-user-id'), expectedCode: 'missing-anonymous-id' },
      { thrown: new Error('invalid UUID format'), expectedCode: 'missing-anonymous-id' },
      { thrown: new Error('unapproved route digest'), expectedCode: 'route-unapproved' },
      { thrown: new Error('invalid endpoint URL'), expectedCode: 'route-unapproved' },
      { thrown: new Error('edit mode is disabled by sealed policy'), expectedCode: 'policy-disabled' },
      { thrown: new Error('target version excluded'), expectedCode: 'version-excluded' },
      { thrown: 'unexpected-non-error-init', expectedCode: 'worker-init-failed' },
      { thrown: new Error('already-closed-socket-init'), expectedCode: 'worker-init-failed', closeBeforeFail: true },
    ]

    for (const tc of errorCases) {
      const setupErrors: Array<{ code: unknown; detail: unknown }> = []
      const peer = attachHelperPeer((msg, p) => {
        if (msg.op === 'worker_setup_error') {
          setupErrors.push({ code: msg.code, detail: msg.detail })
          p.sendJson({ ok: true })
        }
      })
      let stderr = ''
      const exitCode = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        writeStdout: () => {},
        writeStderr: (s) => { stderr += s },
        performHandshake: () => ({
          sequencer: peer.workerSeq,
          ticketPayload: buildValidTicketPayload(baseEndpoint),
        }),
        runSession: async () => {
          if (tc.closeBeforeFail) {
            peer.sendShutdown()
            await new Promise<void>((r) => { setTimeout(r, 15) })
          }
          throw tc.thrown
        },
      })
      expect(exitCode).toBe(1)
      expect(stderr).toContain('desktop-assist-worker:')
      if (tc.closeBeforeFail) {
        expect(setupErrors).toEqual([])
      } else {
        expect(setupErrors).toHaveLength(1)
        expect(setupErrors[0]?.code).toBe(tc.expectedCode)
      }
    }

    /* Failure AFTER onWorkerInitialized does NOT emit worker_setup_error. */
    const postReadyErrors: Array<Record<string, unknown>> = []
    const peerPost = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
      else if (msg.op === 'worker_setup_error') {
        postReadyErrors.push(msg)
        p.sendJson({ ok: true })
      }
    })
    const postCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peerPost.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peerPost.workerSeq,
        ticketPayload: buildValidTicketPayload(baseEndpoint),
      }),
      runSession: async (opts) => {
        await opts.onWorkerInitialized?.(opts.sessionId)
        throw new Error('post-ready failure')
      },
    })
    expect(postCode).toBe(1)
    expect(postReadyErrors).toEqual([])
  })
})

describe('executeAssistWorkerCli real in-process event dispatch, control events, lost socket, and teardown ordering', () => {
  it('routes real control events (takeover, stale seq ignored, valid resume, valid next, out-of-state ignored) and completes worker_result before stop', async () => {
    const home = await makeTempHome()
    let observeCount = 0
    let resumeSent = false
    const peerRef: { current?: HelperPeerHandle } = {}

    const server = await startMockDeepSeekServer((body, callIndex) => {
      if (callIndex === 1) {
        /* Delay turn 1 HTTP slightly so helper takeover arrives mid-flight, then emit valid resume. */
        return {
          delayMs: 120,
          events: textEvents('Should be cancelled by takeover.'),
          onReceived: () => {
            setTimeout(() => {
              peerRef.current?.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 5 })
              /* Stale resume (seq=4 < 5) MUST be ignored! */
              peerRef.current?.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4 })
              /* Stale next (seq=4 < 5) MUST be ignored! */
              peerRef.current?.sendJson({ type: 'control_event', action: 'next', revocationSeq: 4 })
              setTimeout(() => {
                if (!resumeSent) {
                  resumeSent = true
                  peerRef.current?.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 6 })
                }
              }, 25)
            }, 10)
          },
        }
      }
      if (callIndex === 2) {
        /* After resume, model calls point_to_control with the FRESH controlRef, helper grants native Next, then model calls observe_app. */
        const matches = [...body.matchAll(/\bctrl_[0-9a-f]{12}\b/g)]
        const ref = matches.at(-1)?.[0] ?? 'ctrl_missing'
        return { events: toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Review department field' }, 'toolu_pt1') }
      }
      if (callIndex === 3) {
        return { events: toolUseEvents('observe_app', {}, 'toolu_obs2') }
      }
      return { events: textEvents('Guided after takeover, resume, and native next.') }
    })

    const peer = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') {
        p.sendJson({ ok: true })
      } else if (msg.op === 'observe_app') {
        observeCount += 1
        p.sendJson({
          ok: true,
          revocationSeq: observeCount === 1 ? 1 : 6,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Draft Form',
            document: 'file:///tmp/draft.txt',
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'dept',
              staticLabel: 'Department',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: observeCount < 3,
            }],
          }],
        })
      } else if (msg.op === 'point_to_control') {
        /* Emit native Next with valid monotonic seq=6 AND an out-of-state resume (already active -> caught/ignored). */
        p.sendJson({ type: 'control_event', action: 'next', revocationSeq: 6 })
        p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 7 })
        p.sendJson({ ok: true, fallbackToText: false, detail: 'pointed' })
      } else if (msg.op === 'worker_result') {
        p.sendJson({ ok: true })
      } else if (msg.op === 'stop') {
        p.sendJson({ ok: true, revocationSeq: 8 })
      }
    })
    peerRef.current = peer

    let stdout = ''
    let stderr = ''
    const exitCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: '/usr/local/bin/node',
      writeStdout: (s) => { stdout += s },
      writeStderr: (s) => { stderr += s },
      performHandshake: () => ({
        sequencer: peer.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { mode: 'guide' }),
      }),
    })

    expect(exitCode, stderr).toBe(0)
    expect(observeCount).toBe(3)
    const opNames = peer.seenOps.map(o => o.op)
    expect(opNames).toEqual([
      'worker_ready',
      'observe_app',
      'observe_app',
      'point_to_control',
      'observe_app',
      'worker_result',
      'stop',
    ])
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; outcome: string; text: string }
    expect(parsed.ok).toBe(true)
    expect(parsed.outcome).toBe('completed')
    expect(parsed.text).toBe('Guided after takeover, resume, and native next.')
  })

  it('refuses Agent publication and writes zero SQLite task rows when helper closes socket BEFORE onRuntimeReady (pre-init shutdown race)', async () => {
    const home = await makeTempHome()
    const server = await startMockDeepSeekServer(() => ({ events: textEvents('Must never run.') }))

    const peer = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
    })
    /* Close the socket IMMEDIATELY (before runSealedAssistWorkerSession opens SQLite / calls onRuntimeReady),
       and send a control event while liveRuntime is still undefined to verify safe no-op handling. */
    peer.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 1 })
    peer.sendShutdown()

    let stderr = ''
    const exitCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: '/usr/local/bin/node',
      writeStdout: () => {},
      writeStderr: (s) => { stderr += s },
      performHandshake: () => ({
        sequencer: peer.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: 'pre-init-lost-sock' }),
      }),
    })

    expect(exitCode).toBe(1)
    expect(stderr).toMatch(/launch cancelled before Agent publication/)
    expect(server.getCallCount()).toBe(0)

    const snap = await readAssistActionsSnapshot(join(home, 'desktop-assist-actions.sqlite'), { hasAssistSessionTraces: false })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks.find(t => t.sessionId === 'sess_pre-init-lost-sock')).toBeUndefined()
    }
  })

  it('aborts cleanly and skips worker_result and stop when helper socket is lost mid-flight', async () => {
    const home = await makeTempHome()
    const peerRef: { current?: HelperPeerHandle } = {}
    const server = await startMockDeepSeekServer(() => ({
      delayMs: 200,
      events: textEvents('Should be aborted by lost socket.'),
      onReceived: () => {
        setTimeout(() => {
          peerRef.current?.helperEnd.end()
        }, 15)
      },
    }))

    const peer = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
      else if (msg.op === 'observe_app') {
        p.sendJson({ ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] })
      }
    })
    peerRef.current = peer

    let stdout = ''
    const exitCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: '/usr/local/bin/node',
      writeStdout: (s) => { stdout += s },
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: 'mid-flight-eof' }),
      }),
    })

    expect(exitCode).toBe(1)
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; outcome: string }
    expect(parsed.ok).toBe(false)
    expect(parsed.outcome).toBe('aborted')
    /* Lost socket closed bridge -> neither worker_result nor stop is sent on closed channel. */
    expect(peer.seenOps.map(o => o.op)).toEqual(['worker_ready', 'observe_app'])
  })

  it('delivers error outcome on HTTP dispatch failure (400 context limit) and fails closed on stale Stop ACK or closed bridge during hooks', async () => {
    const home = await makeTempHome()
    const server = await startMockDeepSeekServer(() => ({
      status: 400,
      rawBody: JSON.stringify({ error: { type: 'invalid_request_error', message: 'context length exceeded' } }),
    }))

    /* 1. Dispatch failure delivers worker_result(outcome=error) BEFORE stop, receives valid Stop ACK, exits 1. */
    const peer1 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'observe_app') p.sendJson({ ok: true, revocationSeq: 2, secureReadsAttempted: 0, windows: [] })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 3 })
    })
    let out1 = ''
    const code1 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer1.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      writeStdout: (s) => { out1 += s },
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer1.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: 'dispatch-err-1' }),
      }),
    })
    expect(code1).toBe(1)
    expect(peer1.seenOps.map(o => o.op)).toEqual(['worker_ready', 'observe_app', 'worker_result', 'stop'])
    expect(JSON.parse(out1.trim())).toMatchObject({ ok: false, outcome: 'error' })

    /* 2. Stale Stop ACK (revocationSeq <= lastObserved) fails closed (exit 1, zero stdout JSON emitted). */
    const okServer = await startMockDeepSeekServer(() => ({ events: textEvents('Done') }))
    const peer2 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready' || msg.op === 'worker_result') p.sendJson({ ok: true })
      else if (msg.op === 'observe_app') p.sendJson({ ok: true, revocationSeq: 4, secureReadsAttempted: 0, windows: [] })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 4 }) // stale: must be > 4
    })
    let out2 = ''
    let err2 = ''
    const code2 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer2.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      writeStdout: (s) => { out2 += s },
      writeStderr: (s) => { err2 += s },
      performHandshake: () => ({
        sequencer: peer2.workerSeq,
        ticketPayload: buildValidTicketPayload(okServer.endpointUrl, { ticketId: 'stale-stop-ack' }),
      }),
    })
    expect(code2).toBe(1)
    expect(out2).toBe('')
    expect(err2).toMatch(/stale or invalid Stop ACK/)

    /* 3. Closed bridge inside onBeforeStop / onBeforeConfirmTeardown returns immediately without throwing. */
    const peer3 = attachHelperPeer(() => {})
    let capturedRuntime: DesktopAssistRuntime | undefined
    const code3 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer3.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer3.workerSeq,
        ticketPayload: buildValidTicketPayload(okServer.endpointUrl, { ticketId: 'closed-hooks' }),
      }),
      runSession: async (opts) => {
        /* Invoke onBeforeStop and onBeforeConfirmTeardown AFTER socket has closed (and with undefined runtime). */
        peer3.sendShutdown()
        await new Promise<void>((r) => { setTimeout(r, 15) })
        await opts.onBeforeStop?.({ sessionId: opts.sessionId, outcome: 'completed', verifiedEdits: 0, summary: '' })
        await opts.onBeforeConfirmTeardown?.()
        expect(capturedRuntime).toBeUndefined()
        return { ok: true, outcome: 'completed', text: 'closed', observedWindows: 0, verifiedEdits: 0, turns: 0 }
      },
    })
    expect(code3).toBe(0)
  })
})

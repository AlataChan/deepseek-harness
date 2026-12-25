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
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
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
import { AssistActionsWriter, readAssistActionsSnapshot } from '../src/assist-actions-store.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  ASSIST_READY_FRAME_SIZE,
  computeChannelAuthDigest,
  decodeReadyFrame,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import { DesktopAssistRuntime } from '../src/assist-service.ts'

const childGuard = vi.hoisted(() => ({
  tempRoots: [] as string[],
  spawnedChildren: [] as ChildProcess[],
}))
const workerSourcePath = fileURLToPath(new URL('../src/assist-worker.ts', import.meta.url))
const tsxEsmHook = import.meta.resolve('tsx/esm')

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

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: ((command: string, args?: readonly string[], options?: Parameters<typeof actual.spawn>[2]) => {
      const argList = args ?? []
      const envObj = (options !== undefined && typeof options === 'object' && 'env' in options && options.env !== undefined)
        ? options.env
        : {}
      const dshHome = typeof envObj.DSH_HOME === 'string' ? envObj.DSH_HOME : ''
      const realHome = dshHome.length > 0 ? realpathSync(resolve(dshHome)) : ''
      const inApprovedTemp = childGuard.tempRoots.some(root => realHome === root || realHome.startsWith(root + sep))
      const allowedEnvKeys = new Set(['PATH', 'DSH_HOME', 'OCTOPUS_ASSIST_SOCKET_FD', 'OCTOPUS_ASSIST_SECRET_FD'])
      const hasOnlyAllowedEnv = Object.keys(envObj).every(k => allowedEnvKeys.has(k))
      const detached = options !== undefined && typeof options === 'object' && 'detached' in options && options.detached === true
      if (
        command !== process.execPath
        || detached
        || argList.length !== 3
        || argList[0] !== '--import'
        || argList[1] !== tsxEsmHook
        || argList[2] !== workerSourcePath
        || !inApprovedTemp
        || !hasOnlyAllowedEnv
      ) {
        throw new Error(`assist-worker-events safety guard: disallowed child_process.spawn(${command} ${argList.join(' ')})`)
      }
      const child = actual.spawn(command, argList, options ?? {})
      childGuard.spawnedChildren.push(child)
      return child
    }) as typeof actual.spawn,
    spawnSync: () => { throw new Error('assist-worker-events safety guard: child_process.spawnSync is forbidden') },
    exec: () => { throw new Error('assist-worker-events safety guard: child_process.exec is forbidden') },
    execSync: () => { throw new Error('assist-worker-events safety guard: child_process.execSync is forbidden') },
    execFile: () => { throw new Error('assist-worker-events safety guard: child_process.execFile is forbidden') },
    execFileSync: () => { throw new Error('assist-worker-events safety guard: child_process.execFileSync is forbidden') },
    fork: () => { throw new Error('assist-worker-events safety guard: child_process.fork is forbidden') },
  }
})

import { executeAssistWorkerCli, runAssistWorkerMainIfInvoked } from '../src/assist-worker.ts'

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined
let processExitSpy: MockInstance | undefined

beforeEach(() => {
  childGuard.tempRoots.length = 0
  childGuard.spawnedChildren.length = 0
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
    for (const child of childGuard.spawnedChildren) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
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
  childGuard.tempRoots.push(realpathSync(resolve(dir)))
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
        await opts.onBeforeConfirmTeardown?.({ ok: true, outcome: 'completed' })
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

    /* Failure AFTER onWorkerInitialized does NOT emit worker_setup_error, and reports error via worker_result. */
    const postReadyErrors: Array<Record<string, unknown>> = []
    const postReadyResults: Array<Record<string, unknown>> = []
    const peerPost = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
      else if (msg.op === 'worker_setup_error') {
        postReadyErrors.push(msg)
        p.sendJson({ ok: true })
      } else if (msg.op === 'worker_result') {
        postReadyResults.push(msg)
        p.sendJson({ ok: true })
      } else if (msg.op === 'stop') {
        p.sendJson({ ok: true, revocationSeq: 1 })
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
    expect(postReadyResults).toHaveLength(1)
    expect(postReadyResults[0]).toMatchObject({
      outcome: 'error',
      verifiedEdits: 0,
      error: 'post-ready failure',
    })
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

    /* 3. Closed bridge inside onBeforeStop / onBeforeConfirmTeardown: non-completed outcomes return cleanly,
       while completed outcome MUST throw because Stop ACK was never confirmed! */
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
        /* Verify onWorkerInitialized revokes liveRuntime if socket closes between onRuntimeReady and ready send. */
        const writer3 = await AssistActionsWriter.open(join(home, 'closed-hooks.sqlite'), 100)
        try {
          const rt3 = new DesktopAssistRuntime(opts.policy, opts.helper, writer3)
          opts.onRuntimeReady?.(rt3)
          peer3.sendShutdown()
          await new Promise<void>((r) => { setTimeout(r, 15) })
          await expect(opts.onWorkerInitialized?.(opts.sessionId)).rejects.toThrow(/helper channel is closed/)
          expect(rt3.getState()).toBe('terminated')
        } finally {
          writer3.close()
        }
        await opts.onBeforeStop?.({ sessionId: opts.sessionId, outcome: 'aborted', verifiedEdits: 0, summary: '' })
        await opts.onBeforeConfirmTeardown?.({ ok: false, outcome: 'aborted' })
        await expect(opts.onBeforeConfirmTeardown?.({ ok: true, outcome: 'completed' }))
          .rejects.toThrow(/helper channel closed before Stop ACK confirmation/)
        expect(capturedRuntime).toBeUndefined()
        return { ok: false, outcome: 'aborted', text: 'closed', observedWindows: 0, verifiedEdits: 0, turns: 0 }
      },
    })
    expect(code3).toBe(1)
  })

  it('latches early/ready takeovers without premature reads, validates positive matching worker_ready ACKs, reconciles revoked_during_observation in both event orders, and refuses unconfirmed shutdown after worker_result', async () => {
    type Scenario =
      | 'early-takeover'
      | 'early-takeover-and-resume'
      | 'ready-takeover'
      | 'ready-rejected'
      | 'ready-rejected-no-error'
      | 'ready-session-mismatch'
      | 'ready-op-mismatch'
      | 'revoked-during-observe-control-first'
      | 'revoked-during-observe-reply-first-same-chunk'
      | 'revoked-during-observe-reply-first-delayed'
      | 'revoked-during-observe-uncorrelated'
      | 'unrelated-observe-failure'
      | 'shutdown-during-observe'
      | 'shutdown-after-result'
      | 'paused-observe-positive'

    const scenarios: readonly Scenario[] = [
      'early-takeover',
      'early-takeover-and-resume',
      'ready-takeover',
      'ready-rejected',
      'ready-rejected-no-error',
      'ready-session-mismatch',
      'ready-op-mismatch',
      'revoked-during-observe-control-first',
      'revoked-during-observe-reply-first-same-chunk',
      'revoked-during-observe-reply-first-delayed',
      'revoked-during-observe-uncorrelated',
      'unrelated-observe-failure',
      'shutdown-during-observe',
      'shutdown-after-result',
      'paused-observe-positive',
    ]

    for (const scenario of scenarios) {
      const home = await makeTempHome()
      const server = await startMockDeepSeekServer(() => ({ events: textEvents(`Done ${scenario}.`) }))
      let observes = 0
      let premature = 0
      let resumed = false
      let stdout = ''
      let stderr = ''
      const pause = (p: HelperPeerHandle, seq = 2): void => {
        p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: seq })
      }
      const resume = (p: HelperPeerHandle, seq = 3): void => {
        resumed = true
        p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: seq })
      }

      const peer = attachHelperPeer((msg, p) => {
        if (msg.op === 'worker_ready') {
          if (scenario === 'ready-takeover') pause(p)
          if (scenario === 'ready-rejected') {
            p.sendJson({ ok: false, error: 'denied-by-helper' })
          } else if (scenario === 'ready-rejected-no-error') {
            p.sendJson({ ok: false })
          } else if (scenario === 'ready-session-mismatch') {
            p.sendJson({ ok: true, sessionId: 'sess_wrong' })
          } else if (scenario === 'ready-op-mismatch') {
            p.sendJson({ ok: true, op: 'other_op' })
          } else {
            p.sendJson({ ok: true, sessionId: msg.sessionId, op: 'worker_ready' })
          }
          if (scenario === 'early-takeover' || scenario === 'ready-takeover') {
            setTimeout(() => { resume(p) }, 25)
          }
        } else if (msg.op === 'observe_app') {
          observes += 1
          if ((scenario === 'early-takeover' || scenario === 'ready-takeover') && !resumed) {
            premature += 1
            p.sendJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 2, windows: [] })
          } else if (observes === 1 && scenario === 'revoked-during-observe-control-first') {
            pause(p)
            p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
            setTimeout(() => { resume(p) }, 25)
          } else if (observes === 1 && scenario === 'revoked-during-observe-reply-first-same-chunk') {
            p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
            pause(p)
            setTimeout(() => { resume(p) }, 25)
          } else if (observes === 1 && scenario === 'revoked-during-observe-reply-first-delayed') {
            p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
            setTimeout(() => { pause(p) }, 10)
            setTimeout(() => { resume(p) }, 35)
          } else if (observes === 1 && scenario === 'revoked-during-observe-uncorrelated') {
            p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
          } else if (observes === 1 && scenario === 'unrelated-observe-failure') {
            p.sendJson({ ok: false, error: 'ax_permission_denied', revocationSeq: 1, windows: [] })
          } else if (observes === 1 && scenario === 'shutdown-during-observe') {
            p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
            p.sendShutdown()
          } else if (observes === 1 && scenario === 'paused-observe-positive') {
            pause(p)
            p.sendJson({ ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] })
            setTimeout(() => { resume(p) }, 25)
          } else {
            p.sendJson({ ok: true, revocationSeq: resumed ? 3 : 1, secureReadsAttempted: 0, windows: [] })
          }
        } else if (msg.op === 'worker_result') {
          p.sendJson({ ok: true })
          if (scenario === 'shutdown-after-result') p.sendShutdown()
        } else if (msg.op === 'stop') {
          p.sendJson({ ok: true, revocationSeq: 5 })
        }
      })

      if (scenario === 'early-takeover') {
        /* Multiple pre-commit takeovers (higher then lower seq) latch the monotonic maximum. */
        pause(peer, 1)
        pause(peer, 2)
        pause(peer, 1)
      } else if (scenario === 'early-takeover-and-resume') {
        pause(peer, 2)
        /* Stale early resume (seq=1 < 2) MUST be ignored, then valid early resume (seq=3) clears latched pause. */
        peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 1 })
        resume(peer, 3)
      }

      const useShortCorrelationBudget = scenario === 'revoked-during-observe-uncorrelated'
      const code = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        execPath: useShortCorrelationBudget
          ? `${home}/Fixture.app/Contents/Resources/resources/node`
          : '/usr/local/bin/node',
        writeStdout: (s) => { stdout += s },
        writeStderr: (s) => { stderr += s },
        performHandshake: () => ({
          sequencer: peer.workerSeq,
          ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: `sc-${scenario}` }),
        }),
        ...(useShortCorrelationBudget
          ? {
            loadSealedPolicy: () => resolveAssistPolicyConfig({
              guideEnabled: true,
              pausedLeaseTimeoutMs: 60,
              helperHeartbeatMs: 50,
              helperHeartbeatMissLimit: 2,
              approvedRoutes: [{
                providerId: ASSIST_APPROVED_PROVIDER_ID,
                modelId: ASSIST_APPROVED_MODEL_ID,
                adapterId: ASSIST_APPROVED_ADAPTER_ID,
                credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
                endpointUrl: server.endpointUrl,
                allowLoopbackHttp: true,
              }],
            }),
          }
          : {}),
      })

      if (
        scenario === 'ready-rejected'
        || scenario === 'ready-rejected-no-error'
        || scenario === 'ready-session-mismatch'
        || scenario === 'ready-op-mismatch'
      ) {
        expect(code, scenario).toBe(1)
        expect(observes, scenario).toBe(0)
        expect(server.getCallCount(), scenario).toBe(0)
        expect(stdout, scenario).toBe('')
        expect(stderr, scenario).toMatch(/helper rejected worker_ready/)
      } else if (scenario === 'shutdown-after-result') {
        expect(code, scenario).toBe(1)
        expect(server.getCallCount(), scenario).toBe(1)
        expect(stdout, scenario).toBe('')
        expect(stderr, scenario).toMatch(/helper channel closed before Stop ACK confirmation/)
      } else if (scenario === 'unrelated-observe-failure') {
        expect(code, scenario).toBe(1)
        expect(server.getCallCount(), scenario).toBe(0)
        expect(stdout, scenario).toBe('')
        expect(stderr, scenario).toMatch(/helper observation failed/)
      } else if (scenario === 'revoked-during-observe-uncorrelated' || scenario === 'shutdown-during-observe') {
        expect(code, scenario).toBe(1)
        expect(server.getCallCount(), scenario).toBe(0)
        expect(JSON.parse(stdout.trim()), scenario).toMatchObject({ ok: false, outcome: 'aborted' })
      } else {
        expect(code, `${scenario}: ${stderr}`).toBe(0)
        expect(premature, scenario).toBe(0)
        expect(server.getCallCount(), scenario).toBe(1)
        expect(JSON.parse(stdout.trim()), scenario).toMatchObject({ ok: true, outcome: 'completed' })
      }
    }
  })
})

describe('guarded real owned-child CLI operator control and receipt scenarios', () => {
  const childScenarios = [
    'negative-ready',
    'shutdown-after-result',
    'pause-before-init',
    'ready-takeover',
    'revoked-during-observation',
    'observation-before-control',
  ] as const

  for (const sc of childScenarios) {
    it(`verifies owned child process behavior for ${sc}`, async () => {
      const home = await makeTempHome()
      const server = await startMockDeepSeekServer(() => ({ events: textEvents(`Child ${sc} completed.`) }))
      const secret = randomBytes(32)
      const ticketPayload = buildValidTicketPayload(server.endpointUrl, {
        ticketId: `child-${sc}`,
        channelAuthDigest: computeChannelAuthDigest(secret),
      })

      const child = spawn(process.execPath, ['--import', tsxEsmHook, workerSourcePath], {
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
      if (
        sockPipe === null || sockPipe === undefined
        || secretPipe === null || secretPipe === undefined
        || !('write' in sockPipe) || !('on' in sockPipe) || !('end' in secretPipe) || !('destroy' in sockPipe)
      ) {
        throw new Error('missing inherited child pipes')
      }
      sockPipe.on('error', () => { /* ignore EPIPE after child exit */ })

      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      const encodeJson = (obj: Record<string, unknown>): Buffer =>
        helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8'))
      const encodePause = (): Buffer => encodeJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
      let resumed = false
      let observations = 0
      let early = 0
      const sendResume = (): void => {
        if (!sockPipe.destroyed) {
          resumed = true
          sockPipe.write(encodeJson({ type: 'control_event', action: 'resume', revocationSeq: 3 }))
        }
      }
      const safetyTimer = setTimeout(() => {
        sockPipe.destroy()
        secretPipe.destroy()
      }, 8_000)
      safetyTimer.unref()

      let buf: Buffer = Buffer.alloc(0)
      let gotReady = false
      const seenOps: string[] = []
      sockPipe.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (!gotReady) {
          if (buf.length < ASSIST_READY_FRAME_SIZE) return
          decodeReadyFrame(buf.subarray(0, ASSIST_READY_FRAME_SIZE))
          buf = buf.subarray(ASSIST_READY_FRAME_SIZE)
          gotReady = true
          secretPipe.end(secret)
          const ticketFrame = encodeJson(ticketPayload)
          sockPipe.write(sc === 'pause-before-init' ? Buffer.concat([ticketFrame, encodePause()]) : ticketFrame)
        }
        while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const payloadLen = buf.readUInt32BE(14)
          if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
          const meta = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
          buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
          if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
            sockPipe.write(helperSeq.encodeNext(
              ASSIST_FRAME_TYPE_HEARTBEAT,
              Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }), 'utf8'),
            ))
            continue
          }
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          if (typeof msg.op === 'string') seenOps.push(msg.op)
          if (msg.op === 'worker_ready') {
            const ack = (): Buffer => encodeJson({ ok: sc !== 'negative-ready' })
            sockPipe.write(sc === 'ready-takeover' ? Buffer.concat([encodePause(), ack()]) : ack())
            if (sc === 'pause-before-init' || sc === 'ready-takeover') {
              setTimeout(sendResume, 60)
            }
          } else if (msg.op === 'observe_app') {
            observations += 1
            if (!resumed && (sc === 'pause-before-init' || sc === 'ready-takeover')) {
              early += 1
              sockPipe.write(encodeJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 2, windows: [] }))
            } else if (sc === 'revoked-during-observation' && observations === 1) {
              sockPipe.write(Buffer.concat([
                encodePause(),
                encodeJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }),
              ]))
              setTimeout(sendResume, 60)
            } else if (sc === 'observation-before-control' && observations === 1) {
              sockPipe.write(Buffer.concat([
                encodeJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }),
                encodePause(),
              ]))
              setTimeout(sendResume, 60)
            } else {
              sockPipe.write(encodeJson({
                ok: true,
                revocationSeq: resumed ? 3 : 1,
                secureReadsAttempted: 0,
                windows: [],
              }))
            }
          } else if (msg.op === 'worker_result') {
            const ack = encodeJson({ ok: true })
            sockPipe.write(
              sc === 'shutdown-after-result'
                ? Buffer.concat([ack, helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))])
                : ack,
            )
          } else if (msg.op === 'stop') {
            sockPipe.write(encodeJson({ ok: true, revocationSeq: 4 }))
          }
        }
      })

      const [exitCode] = await once(child, 'exit') as [number | null]
      clearTimeout(safetyTimer)
      sockPipe.destroy()
      secretPipe.destroy()

      if (sc === 'negative-ready') {
        expect(exitCode, stderr).toBe(1)
        expect(server.getCallCount()).toBe(0)
        expect(observations).toBe(0)
        expect(stdout).toBe('')
        expect(seenOps).toEqual(['worker_ready'])
      } else if (sc === 'shutdown-after-result') {
        expect(exitCode, stderr).toBe(1)
        expect(stdout).toBe('')
        expect(stderr).toMatch(/helper channel closed before Stop ACK confirmation/)
        expect(seenOps).toEqual(['worker_ready', 'observe_app', 'worker_result'])
      } else {
        expect(exitCode, stderr).toBe(0)
        expect(early).toBe(0)
        expect(server.getCallCount()).toBe(1)
        expect(JSON.parse(stdout.trim())).toMatchObject({ ok: true, outcome: 'completed' })
        expect(seenOps.at(-2)).toBe('worker_result')
        expect(seenOps.at(-1)).toBe('stop')
      }
    }, 12_000)
  }
})

describe('monotonic pause lease across startup, pre-commit takeover, and worker_ready ACK', () => {
  const ackLeaseModes = [
    'early-resume',
    'past-lease',
    'no-resume',
    'ready-first',
    'shutdown',
    'past-lease-before-ack',
  ] as const

  for (const mode of ackLeaseModes) {
    it(`enforces monotonic pause lease during worker_ready ACK (${mode})`, async () => {
      const home = await makeTempHome()
      const server = await startMockDeepSeekServer(() => ({ events: textEvents(`Ack lease ${mode}.`) }))
      const ticket = buildValidTicketPayload(server.endpointUrl, { ticketId: `ack-lease-${mode}` })
      let stdout = ''
      let stderr = ''
      const peer = attachHelperPeer((msg, p) => {
        if (msg.op === 'worker_ready') {
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
          const sendResume = (): void => {
            p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 })
          }
          if (mode === 'ready-first') {
            p.sendJson({ ok: true })
            setTimeout(sendResume, 15)
          } else if (mode === 'shutdown') {
            p.sendShutdown()
          } else {
            setTimeout(() => {
              if (mode === 'past-lease-before-ack') sendResume()
              p.sendJson({ ok: true })
              if (mode === 'early-resume' || mode === 'past-lease') sendResume()
            }, mode === 'early-resume' ? 15 : 155)
          }
        } else if (msg.op === 'observe_app') {
          p.sendJson({ ok: true, revocationSeq: 3, secureReadsAttempted: 0, windows: [] })
        } else if (msg.op === 'worker_result') {
          p.sendJson({ ok: true })
        } else if (msg.op === 'stop') {
          p.sendJson({ ok: true, revocationSeq: 4 })
        }
      })

      const code = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
        writeStdout: (s) => { stdout += s },
        writeStderr: (s) => { stderr += s },
        performHandshake: () => ({ sequencer: peer.workerSeq, ticketPayload: ticket }),
        loadSealedPolicy: () => resolveAssistPolicyConfig({
          guideEnabled: true,
          pausedLeaseTimeoutMs: 60,
          approvedRoutes: [{
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            endpointUrl: server.endpointUrl,
            allowLoopbackHttp: true,
          }],
        }),
      })

      const ops = peer.seenOps.map(m => m.op)
      const expectSuccess = mode === 'early-resume' || mode === 'ready-first'
      expect(ops.includes('observe_app'), `${mode}: ${stderr}`).toBe(expectSuccess)
      expect(server.getCallCount(), mode).toBe(expectSuccess ? 1 : 0)
      expect(code, `${mode}: ${stderr}`).toBe(expectSuccess ? 0 : 1)
      if (!expectSuccess) {
        expect(stdout, mode).not.toContain('completed')
      }
    }, 5_000)
  }

  it('expires pre-commit takeover before initialization without accepting late pre-commit Resume or restarting the clock on commit', async () => {
    const home = await makeTempHome()
    const server = await startMockDeepSeekServer(() => ({ events: textEvents('Must not complete after expired pre-commit lease.') }))
    const ticket = buildValidTicketPayload(server.endpointUrl, { ticketId: 'pre-commit-lease-1' })

    /* 1. Pre-commit takeover expires BEFORE onRuntimeReady -> late pre-commit Resume is rejected and runtime terminates on ready. */
    const peer1 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
    })
    peer1.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
    let rt1State = ''
    const code1 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer1.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({ sequencer: peer1.workerSeq, ticketPayload: ticket }),
      loadSealedPolicy: () => resolveAssistPolicyConfig({
        guideEnabled: true,
        pausedLeaseTimeoutMs: 40,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          endpointUrl: server.endpointUrl,
          allowLoopbackHttp: true,
        }],
      }),
      runSession: async (opts) => {
        /* Delay beyond 40ms lease so pre-commit timer expires before runtime creation; send late pre-commit Resume too. */
        await new Promise<void>((r) => { setTimeout(r, 70) })
        peer1.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 })
        await new Promise<void>((r) => { setTimeout(r, 15) })
        const writer = await AssistActionsWriter.open(join(home, 'pre-commit-1.sqlite'), 100)
        try {
          const rt = new DesktopAssistRuntime(opts.policy, opts.helper, writer)
          opts.onRuntimeReady?.(rt)
          rt1State = rt.getState()
          await opts.onWorkerInitialized?.(opts.sessionId)
        } finally {
          writer.close()
        }
        return { ok: false, outcome: 'aborted', text: '', observedWindows: 0, verifiedEdits: 0, turns: 0 }
      },
    })
    expect(code1).toBe(1)
    expect(rt1State).toBe('terminated')
    expect(server.getCallCount()).toBe(0)

    /* 2. Pre-commit takeover hands off remaining deadline across commit (does NOT restart the 60ms clock at onWorkerInitialized). */
    const peer2 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') p.sendJson({ ok: true })
      else if (msg.op === 'stop') p.sendJson({ ok: true, revocationSeq: 4 })
    })
    peer2.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
    let rt2StateAfterLateResume = ''
    const code2 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer2.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({ sequencer: peer2.workerSeq, ticketPayload: ticket }),
      loadSealedPolicy: () => resolveAssistPolicyConfig({
        guideEnabled: true,
        pausedLeaseTimeoutMs: 70,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          endpointUrl: server.endpointUrl,
          allowLoopbackHttp: true,
        }],
      }),
      runSession: async (opts) => {
        const writer = await AssistActionsWriter.open(join(home, 'pre-commit-2.sqlite'), 100)
        try {
          const rt = new DesktopAssistRuntime(opts.policy, opts.helper, writer)
          opts.onRuntimeReady?.(rt)
          /* Commit at ~35ms (still within 70ms), then wait until ~95ms total (past 70ms from first takeover, < 70ms from commit). */
          await new Promise<void>((r) => { setTimeout(r, 35) })
          await opts.onWorkerInitialized?.(opts.sessionId)
          await new Promise<void>((r) => { setTimeout(r, 60) })
          peer2.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 })
          await new Promise<void>((r) => { setTimeout(r, 15) })
          rt2StateAfterLateResume = rt.getState()
        } finally {
          writer.close()
        }
        return { ok: false, outcome: 'aborted', text: '', observedWindows: 0, verifiedEdits: 0, turns: 0 }
      },
    })
    expect(code2).toBe(1)
    expect(rt2StateAfterLateResume).toBe('terminated')
    expect(server.getCallCount()).toBe(0)
  }, 5_000)
})

describe('guarded real owned-child CLI correlation, serialized drain, and paused-shutdown scenarios', () => {
  async function runGuardedChildScenario(
    ticketId: string,
    onFrame: (ctx: {
      readonly msg: Record<string, unknown>
      readonly sockPipe: NodeJS.WritableStream & { readonly destroyed: boolean }
      readonly helperSeq: MonotonicChannelSequencer
      readonly encodeJson: (obj: Record<string, unknown>) => Buffer
      readonly encodePause: () => Buffer
      readonly sendResume: () => void
      readonly after: (ms: number, fn: () => void) => void
      readonly incrementObservations: () => number
      readonly getObservations: () => number
      readonly isResumed: () => boolean
      readonly markEarly: () => void
    }) => void,
    options?: { readonly onHeartbeat?: () => void },
  ): Promise<{
    readonly exitCode: number | null
    readonly exitSignal: NodeJS.Signals | null
    readonly stdout: string
    readonly stderr: string
    readonly seenOps: readonly string[]
    readonly calls: number
    readonly observations: number
    readonly early: number
    readonly resumed: boolean
  }> {
    const home = await makeTempHome()
    const server = await startMockDeepSeekServer(() => ({ events: textEvents('Supervised child completed.') }))
    const secret = randomBytes(32)
    const ticketPayload = buildValidTicketPayload(server.endpointUrl, {
      ticketId,
      channelAuthDigest: computeChannelAuthDigest(secret),
    })

    const child = spawn(process.execPath, ['--import', tsxEsmHook, workerSourcePath], {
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
    if (
      sockPipe === null || sockPipe === undefined
      || secretPipe === null || secretPipe === undefined
      || !('write' in sockPipe) || !('on' in sockPipe) || !('end' in secretPipe) || !('destroy' in sockPipe)
    ) {
      throw new Error('missing inherited child pipes')
    }
    sockPipe.on('error', () => { /* ignore EPIPE after child exit */ })

    const helperSeq = new MonotonicChannelSequencer(1n, 2n)
    const encodeJson = (obj: Record<string, unknown>): Buffer =>
      helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8'))
    const encodePause = (): Buffer => encodeJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
    let resumed = false
    let observations = 0
    let early = 0
    const pendingTimers: Array<ReturnType<typeof setTimeout>> = []
    const after = (ms: number, fn: () => void): void => {
      const t = setTimeout(() => {
        if (!sockPipe.destroyed) fn()
      }, ms)
      t.unref()
      pendingTimers.push(t)
    }
    const sendResume = (revocationSeq: number = 3): void => {
      if (sockPipe.destroyed) return
      resumed = true
      sockPipe.write(encodeJson({ type: 'control_event', action: 'resume', revocationSeq }))
    }
    const safetyTimer = setTimeout(() => {
      sockPipe.destroy()
      secretPipe.destroy()
    }, 8_000)
    safetyTimer.unref()

    let buf: Buffer = Buffer.alloc(0)
    let gotReady = false
    const seenOps: string[] = []
    sockPipe.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (!gotReady) {
        if (buf.length < ASSIST_READY_FRAME_SIZE) return
        decodeReadyFrame(buf.subarray(0, ASSIST_READY_FRAME_SIZE))
        buf = buf.subarray(ASSIST_READY_FRAME_SIZE)
        gotReady = true
        secretPipe.end(secret)
        sockPipe.write(encodeJson(ticketPayload))
      }
      while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
        const payloadLen = buf.readUInt32BE(14)
        if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
        const meta = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
        buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
        if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
          options?.onHeartbeat?.()
          sockPipe.write(helperSeq.encodeNext(
            ASSIST_FRAME_TYPE_HEARTBEAT,
            Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }), 'utf8'),
          ))
          continue
        }
        if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
        const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
        if (typeof msg.op === 'string') seenOps.push(msg.op)
        onFrame({
          msg,
          sockPipe,
          helperSeq,
          encodeJson,
          encodePause,
          sendResume,
          after,
          incrementObservations: () => {
            observations += 1
            return observations
          },
          getObservations: () => observations,
          isResumed: () => resumed,
          markEarly: () => { early += 1 },
        })
      }
    })

    const [exitCode, exitSignal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
    clearTimeout(safetyTimer)
    for (const t of pendingTimers) clearTimeout(t)
    sockPipe.destroy()
    secretPipe.destroy()

    return {
      exitCode,
      exitSignal,
      stdout,
      stderr,
      seenOps,
      calls: server.getCallCount(),
      observations,
      early,
      resumed,
    }
  }

  const timingScenarios = [
    'heartbeat-hold',
    'mismatch-op',
    'mismatch-session',
    'missing-ready-ok',
    'fresh-resume',
    'late-negative-15',
    'late-negative-115',
    'pending-then-resume',
    'pending-then-stop',
    'stale-resume',
    'negative-stop',
    'stale-stop',
  ] as const

  for (const sc of timingScenarios) {
    it(`handles owned child timing & control scenario: ${sc}`, async () => {
      let beats = 0
      const res = await runGuardedChildScenario(
        `child-more-${sc}`,
        ({ msg, sockPipe, helperSeq, encodeJson, encodePause, sendResume, after, incrementObservations, isResumed, markEarly }) => {
          if (msg.op === 'worker_ready') {
            if (sc === 'heartbeat-hold') after(550, () => { sockPipe.write(encodeJson({ ok: true })) })
            else if (sc === 'mismatch-op') sockPipe.write(encodeJson({ ok: true, op: 'worker_result' }))
            else if (sc === 'mismatch-session') sockPipe.write(encodeJson({ ok: true, sessionId: 'sess_unrelated' }))
            else if (sc === 'missing-ready-ok') sockPipe.write(encodeJson({ sessionId: msg.sessionId }))
            else if (sc === 'stale-resume') {
              sockPipe.write(Buffer.concat([
                encodePause(),
                encodeJson({ type: 'control_event', action: 'resume', revocationSeq: 1 }),
                encodeJson({ ok: true }),
              ]))
              after(120, sendResume)
            } else {
              sockPipe.write(encodeJson({ ok: true, sessionId: msg.sessionId, op: 'worker_ready' }))
            }
          } else if (msg.op === 'worker_result') {
            sockPipe.write(encodeJson({ ok: true }))
          } else if (msg.op === 'observe_app') {
            const count = incrementObservations()
            if (!isResumed() && sc === 'stale-resume') markEarly()
            if (count === 1 && sc.startsWith('late-negative-')) {
              sockPipe.write(encodeJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }))
              after(sc.endsWith('-15') ? 15 : 115, () => { sockPipe.write(encodePause()) })
              after(170, sendResume)
            } else if (count === 1 && sc.startsWith('pending-')) {
              sockPipe.write(encodePause())
              if (sc === 'pending-then-resume') {
                after(25, sendResume)
              } else {
                after(25, () => { sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))) })
              }
              after(140, () => {
                sockPipe.write(encodeJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }))
              })
            } else if (count === 1 && sc === 'fresh-resume') {
              sockPipe.write(encodePause())
              after(20, () => { sockPipe.write(encodeJson({ ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] })) })
              after(95, sendResume)
            } else {
              sockPipe.write(encodeJson({
                ok: true,
                revocationSeq: isResumed() ? 3 : 1,
                secureReadsAttempted: 0,
                windows: [],
              }))
            }
          } else if (msg.op === 'stop') {
            sockPipe.write(encodeJson({ ok: sc !== 'negative-stop', revocationSeq: sc === 'stale-stop' ? 1 : 4 }))
          }
        },
        { onHeartbeat: () => { beats += 1 } },
      )

      expect(res.exitSignal, sc).toBeNull()
      if (sc === 'heartbeat-hold') expect(beats).toBeGreaterThan(0)
      expect(res.early, sc).toBe(0)
      const noStart = sc === 'mismatch-op' || sc === 'mismatch-session' || sc === 'missing-ready-ok' || sc === 'pending-then-stop'
      const noEnd = sc === 'negative-stop' || sc === 'stale-stop'
      if (noStart || noEnd) {
        expect(res.calls, sc).toBe(noStart ? 0 : 1)
        expect(res.exitCode, `${sc}: ${res.stderr}`).toBe(1)
        expect(res.stdout, sc).not.toContain('completed')
      } else {
        expect(res.calls, sc).toBe(1)
        expect(res.exitCode, `${sc}: ${res.stderr}`).toBe(0)
        expect(res.stdout, sc).toContain('completed')
      }
    }, 12_000)
  }

  const pausedStopScenarios = [
    'stop-no-pause',
    'paused-then-stop',
    'paused-then-eof',
    'paused-before-ready-stop',
    'paused-reply-then-stop',
    'paused-then-stop-long',
    'paused-then-resume',
  ] as const

  for (const sc of pausedStopScenarios) {
    it(`never exits silently with 0 on paused shutdown/EOF (${sc})`, async () => {
      const res = await runGuardedChildScenario(
        `child-stop-${sc}`,
        ({ msg, sockPipe, helperSeq, encodeJson, encodePause, sendResume, after, incrementObservations }) => {
          if (msg.op === 'worker_ready') {
            if (sc === 'paused-before-ready-stop') {
              sockPipe.write(Buffer.concat([encodePause(), encodeJson({ ok: true })]))
              after(65, () => { sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))) })
            } else {
              sockPipe.write(encodeJson({ ok: true }))
            }
          } else if (msg.op === 'worker_result') {
            sockPipe.write(encodeJson({ ok: true }))
          } else if (msg.op === 'observe_app') {
            const count = incrementObservations()
            if (count > 1) {
              sockPipe.write(encodeJson({ ok: true, revocationSeq: 3, windows: [] }))
              return
            }
            if (sc !== 'stop-no-pause') sockPipe.write(encodePause())
            if (sc === 'paused-reply-then-stop' || sc === 'paused-then-resume') {
              sockPipe.write(encodeJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }))
            }
            after(sc === 'paused-then-stop-long' ? 225 : 65, () => {
              if (sc === 'paused-then-resume') {
                sendResume()
              } else if (sc === 'paused-then-eof') {
                sockPipe.end()
              } else {
                sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0)))
              }
            })
          } else if (msg.op === 'stop') {
            sockPipe.write(encodeJson({ ok: true, revocationSeq: 4 }))
          }
        },
      )

      expect(res.exitSignal, sc).toBeNull()
      expect(res.calls, sc).toBe(sc === 'paused-then-resume' ? 1 : 0)
      expect(res.exitCode, `${sc}: ${res.stderr}`).toBe(sc === 'paused-then-resume' ? 0 : 1)
      if (sc !== 'paused-then-resume') {
        expect(res.stdout, sc).not.toContain('completed')
      }
    }, 12_000)
  }

  const batchedResumeTakeoverScenarios = [
    'single',
    'batch-distinct-seq',
    'batch-shared-snapshot',
    'batch-pending-late-reply',
    'batch-then-stop',
    'separated',
  ] as const

  for (const sc of batchedResumeTakeoverScenarios) {
    it(`preserves resumable paused state across adjacent Resume+takeover frames (${sc})`, async () => {
      let finalResumed = false
      const res = await runGuardedChildScenario(
        `child-batch-${sc}`,
        ({ msg, sockPipe, helperSeq, encodeJson, encodePause, after, incrementObservations, markEarly }) => {
          const sendFrame = (obj: Record<string, unknown>): Buffer => encodeJson(obj)
          if (msg.op === 'worker_ready') {
            sockPipe.write(sendFrame({ ok: true, sessionId: msg.sessionId, op: 'worker_ready' }))
          } else if (msg.op === 'worker_result') {
            if (!finalResumed && sc !== 'batch-then-stop') markEarly()
            sockPipe.write(sendFrame({ ok: true }))
          } else if (msg.op === 'observe_app') {
            const count = incrementObservations()
            if (count === 1) {
              if (sc === 'batch-pending-late-reply') {
                sockPipe.write(encodePause())
                after(60, () => {
                  sockPipe.write(Buffer.concat([
                    sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 3 }),
                    sendFrame({ type: 'control_event', action: 'takeover', revocationSeq: 4 }),
                  ]))
                })
                after(130, () => {
                  sockPipe.write(sendFrame({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }))
                })
                after(210, () => {
                  finalResumed = true
                  sockPipe.write(sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 5 }))
                })
              } else {
                sockPipe.write(sendFrame({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] }))
                after(20, () => { sockPipe.write(encodePause()) })
                if (sc === 'single') {
                  after(100, () => {
                    finalResumed = true
                    sockPipe.write(sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 3 }))
                  })
                } else if (sc === 'separated') {
                  after(90, () => {
                    sockPipe.write(sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 3 }))
                  })
                } else {
                  const resumeSeq = sc === 'batch-shared-snapshot' ? 4 : 3
                  after(100, () => {
                    sockPipe.write(Buffer.concat([
                      sendFrame({ type: 'control_event', action: 'resume', revocationSeq: resumeSeq }),
                      sendFrame({ type: 'control_event', action: 'takeover', revocationSeq: 4 }),
                    ]))
                  })
                  if (sc === 'batch-then-stop') {
                    after(200, () => {
                      sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0)))
                    })
                  } else {
                    after(260, () => {
                      finalResumed = true
                      sockPipe.write(sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 5 }))
                    })
                  }
                }
              }
            } else if (count === 2 && sc === 'separated') {
              sockPipe.write(Buffer.concat([
                sendFrame({ type: 'control_event', action: 'takeover', revocationSeq: 4 }),
                sendFrame({ ok: false, error: 'revoked_during_observation', revocationSeq: 4, windows: [] }),
              ]))
              after(120, () => {
                finalResumed = true
                sockPipe.write(sendFrame({ type: 'control_event', action: 'resume', revocationSeq: 5 }))
              })
            } else {
              if (!finalResumed) markEarly()
              sockPipe.write(sendFrame({ ok: true, revocationSeq: sc === 'single' ? 3 : 5, secureReadsAttempted: 0, windows: [] }))
            }
          } else if (msg.op === 'stop') {
            sockPipe.write(sendFrame({ ok: true, revocationSeq: 6 }))
          }
        },
      )

      expect(res.exitSignal, sc).toBeNull()
      expect(res.early, sc).toBe(0)
      if (sc === 'batch-then-stop') {
        expect(res.calls, sc).toBe(0)
        expect(res.exitCode, `${sc}: ${res.stderr}`).toBe(1)
        expect(res.observations, sc).toBe(1)
        expect(res.seenOps, sc).not.toContain('worker_result')
        expect(res.stdout, sc).not.toContain('completed')
      } else {
        expect(res.calls, sc).toBe(1)
        expect(res.exitCode, `${sc}: ${res.stderr}`).toBe(0)
        expect(res.observations, sc).toBe(sc === 'separated' ? 3 : 2)
        expect(res.stdout, sc).toContain('completed')
        expect(res.seenOps.at(-2), sc).toBe('worker_result')
        expect(res.seenOps.at(-1), sc).toBe('stop')
      }
    }, 12_000)
  }

  it('enforces expiry after batched Resume+takeover and bounds interrupted readiness/drain joins', async () => {
    const home = await makeTempHome()
    const server = await startMockDeepSeekServer(() => ({ events: textEvents('Should not dispatch.') }))

    /* 1. Batched Resume+takeover stays paused (no premature outcome='paused' result) and expires strictly on the renewed lease. */
    let batchResultSentAtMs: number | undefined
    let batchSentAtMs = 0
    let batchStdout = ''
    const batchPeer = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') {
        p.sendJson({ ok: true })
      } else if (msg.op === 'observe_app') {
        p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 2, windows: [] })
        setTimeout(() => { p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 }) }, 10)
        setTimeout(() => {
          batchSentAtMs = performance.now()
          p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 })
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 4 })
        }, 30)
      } else if (msg.op === 'worker_result') {
        batchResultSentAtMs = performance.now()
        p.sendJson({ ok: true })
      } else if (msg.op === 'stop') {
        p.sendJson({ ok: true, revocationSeq: 5 })
      }
    })
    const batchCode = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(batchPeer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
      writeStdout: (s) => { batchStdout += s },
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: batchPeer.workerSeq,
        ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: 'batch-expiry-1' }),
      }),
      loadSealedPolicy: () => resolveAssistPolicyConfig({
        guideEnabled: true,
        pausedLeaseTimeoutMs: 80,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          endpointUrl: server.endpointUrl,
          allowLoopbackHttp: true,
        }],
      }),
    })
    expect(batchCode).toBe(1)
    expect(batchResultSentAtMs).toBeUndefined()
    expect(performance.now() - batchSentAtMs).toBeGreaterThanOrEqual(70)
    expect(server.getCallCount()).toBe(0)
    expect(JSON.parse(batchStdout.trim())).toMatchObject({ ok: false, outcome: 'aborted' })

    /* 2. Interrupted readiness ACK and resumed-drain Stop join controls fail closed with zero model requests. */
    for (const joinMode of ['missing-ready', 'shutdown-ready', 'early-resume-lost-ready', 'resume-pending-stop'] as const) {
      let joinStdout = ''
      let joinStderr = ''
      const peer = attachHelperPeer((msg, p) => {
        if (msg.op === 'worker_ready') {
          if (joinMode === 'shutdown-ready') {
            p.sendShutdown()
          } else if (joinMode === 'early-resume-lost-ready') {
            p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
            setTimeout(() => { p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 }) }, 15)
          } else if (joinMode === 'resume-pending-stop') {
            p.sendJson({ ok: true })
          }
        } else if (msg.op === 'observe_app' && joinMode === 'resume-pending-stop') {
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2 })
          setTimeout(() => { p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3 }) }, 20)
          setTimeout(() => { p.sendShutdown() }, 50)
        }
      })
      const code = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
        writeStdout: (s) => { joinStdout += s },
        writeStderr: (s) => { joinStderr += s },
        performHandshake: () => ({
          sequencer: peer.workerSeq,
          ticketPayload: buildValidTicketPayload(server.endpointUrl, { ticketId: `join-${joinMode}` }),
        }),
        loadSealedPolicy: () => resolveAssistPolicyConfig({
          guideEnabled: true,
          helperHandshakeTimeoutMs: 100,
          approvedRoutes: [{
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            endpointUrl: server.endpointUrl,
            allowLoopbackHttp: true,
          }],
        }),
      })
      expect(code, `${joinMode}: ${joinStderr}`).toBe(1)
      expect(server.getCallCount(), joinMode).toBe(0)
      expect(joinStdout, joinMode).not.toContain('completed')
      if (joinMode === 'missing-ready' || joinMode === 'early-resume-lost-ready') {
        expect(joinStderr, joinMode).toMatch(/timed out/)
      }
    }
  }, 10_000)

  const secondToolRevocationScenarios = [
    'normal-resume',
    'late-callback',
    'missing',
    'missing-alt',
  ] as const

  for (const sc of secondToolRevocationScenarios) {
    it(`immediately revokes on second-turn observe_app tool revocation reply (${sc}) without extra HTTP before Resume`, async () => {
      const home = await makeTempHome()
      let resumed = false
      let earlyHttp = 0
      let observations = 0
      const pendingTimers: Array<ReturnType<typeof setTimeout>> = []
      const pipeState: {
        sockPipe?: NodeJS.WritableStream & { readonly destroyed: boolean }
        helperSeq?: MonotonicChannelSequencer
      } = {}

      const server = await startMockDeepSeekServer((_body, callIndex) => {
        if (callIndex === 1) {
          if (pipeState.sockPipe !== undefined && !pipeState.sockPipe.destroyed && pipeState.helperSeq !== undefined) {
            pipeState.sockPipe.write(pipeState.helperSeq.encodeNext(
              ASSIST_FRAME_TYPE_JSON,
              Buffer.from(JSON.stringify({
                type: 'control_event',
                action: 'next',
                revocationSeq: 1,
                paused: false,
              }), 'utf8'),
            ))
          }
          return { events: toolUseEvents('observe_app', {}, 'toolu_obs_second') }
        }
        if (!resumed) earlyHttp += 1
        return { events: textEvents(`Second-turn ${sc} completed.`) }
      })

      const secret = randomBytes(32)
      const ticketPayload = buildValidTicketPayload(server.endpointUrl, {
        ticketId: `child-tool-revoke-${sc}`,
        channelAuthDigest: computeChannelAuthDigest(secret),
      })

      const child = spawn(process.execPath, ['--import', tsxEsmHook, workerSourcePath], {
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
      if (
        sockPipe === null || sockPipe === undefined
        || secretPipe === null || secretPipe === undefined
        || !('write' in sockPipe) || !('on' in sockPipe) || !('end' in secretPipe) || !('destroy' in sockPipe)
      ) {
        throw new Error('missing inherited child pipes')
      }
      sockPipe.on('error', () => { /* ignore EPIPE after child exit */ })

      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      pipeState.sockPipe = sockPipe
      pipeState.helperSeq = helperSeq
      const encodeJson = (obj: Record<string, unknown>): Buffer =>
        helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8'))
      const schedule = (ms: number, fn: () => void): void => {
        const timer = setTimeout(() => {
          if (sockPipe.destroyed) return
          fn()
        }, ms)
        timer.unref()
        pendingTimers.push(timer)
      }
      const safetyTimer = setTimeout(() => {
        sockPipe.destroy()
        secretPipe.destroy()
      }, 8_000)
      safetyTimer.unref()

      let buf: Buffer = Buffer.alloc(0)
      let gotReady = false
      sockPipe.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (!gotReady) {
          if (buf.length < ASSIST_READY_FRAME_SIZE) return
          decodeReadyFrame(buf.subarray(0, ASSIST_READY_FRAME_SIZE))
          buf = buf.subarray(ASSIST_READY_FRAME_SIZE)
          gotReady = true
          secretPipe.end(secret)
          sockPipe.write(encodeJson(ticketPayload))
        }
        while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const payloadLen = buf.readUInt32BE(14)
          if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
          const meta = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
          buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
          if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
            sockPipe.write(helperSeq.encodeNext(
              ASSIST_FRAME_TYPE_HEARTBEAT,
              Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }), 'utf8'),
            ))
            continue
          }
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          if (msg.op === 'worker_ready') {
            sockPipe.write(encodeJson({ ok: true, sessionId: msg.sessionId, op: 'worker_ready' }))
          } else if (msg.op === 'observe_app') {
            observations += 1
            if (observations === 2) {
              sockPipe.write(encodeJson({
                ok: false,
                error: sc === 'missing-alt' ? 'revoked_or_paused' : 'revoked_during_observation',
                revocationSeq: 2,
                secureReadsAttempted: 0,
                windows: [],
              }))
              if (sc === 'normal-resume' || sc === 'late-callback') {
                schedule(sc === 'normal-resume' ? 115 : 2_500, () => {
                  sockPipe.write(encodeJson({ type: 'control_event', action: 'takeover', revocationSeq: 2, paused: true }))
                })
                schedule(sc === 'normal-resume' ? 200 : 2_650, () => {
                  resumed = true
                  sockPipe.write(encodeJson({ type: 'control_event', action: 'resume', revocationSeq: 3, paused: false }))
                })
              } else {
                /* Wait well past the old 2250ms heartbeat correlation window to prove zero early HTTP, then Stop. */
                schedule(2_500, () => {
                  sockPipe.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0)))
                })
              }
            } else {
              sockPipe.write(encodeJson({
                ok: true,
                revocationSeq: resumed ? 3 : 1,
                secureReadsAttempted: 0,
                windows: [],
              }))
            }
          } else if (msg.op === 'worker_result') {
            sockPipe.write(encodeJson({ ok: true }))
          } else if (msg.op === 'stop') {
            sockPipe.write(encodeJson({ ok: true, revocationSeq: 4 }))
          }
        }
      })

      const [exitCode, exitSignal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
      clearTimeout(safetyTimer)
      for (const t of pendingTimers) clearTimeout(t)
      sockPipe.destroy()
      secretPipe.destroy()

      expect(exitSignal, sc).toBeNull()
      expect(earlyHttp, sc).toBe(0)
      if (sc.startsWith('missing')) {
        expect(server.getCallCount(), sc).toBe(1)
        expect(observations, sc).toBe(2)
        expect(exitCode, `${sc}: ${stderr}`).toBe(1)
        expect(stdout, sc).not.toContain('completed')
      } else {
        expect(server.getCallCount(), sc).toBe(2)
        expect(observations, sc).toBe(3)
        expect(exitCode, `${sc}: ${stderr}`).toBe(0)
        expect(stdout, sc).toContain('completed')
      }
    }, 12_000)
  }

  it('threads native paused boolean snapshot across bridge to deny still-paused Resume/Next and honor genuine same-sequence takeover', async () => {
    const home = await makeTempHome()

    /* 1. Queued edit-mode frames before ready ACK and after pending observation: [takeover(4,true), resume(4,true), takeover(4,true)]. */
    for (const phase of ['ready', 'wakes'] as const) {
      for (const variant of ['distinct', 'shared', 'queued'] as const) {
        if (phase === 'ready' && variant === 'shared') continue
        for (const end of ['stop', 'expiry', 'resume'] as const) {
          const server = await startMockDeepSeekServer(() => ({ events: textEvents('Snapshot control completed.') }))
          let observations = 0
          let early = 0
          let resumed = false
          const timers: Array<ReturnType<typeof setTimeout>> = []
          const after = (ms: number, fn: () => void): void => {
            timers.push(setTimeout(fn, ms))
          }
          const peer = attachHelperPeer((msg, p) => {
            const sendCtrl = (action: 'next' | 'resume' | 'takeover', revocationSeq: number, paused: boolean): void => {
              p.sendJson({ type: 'control_event', action, revocationSeq, paused })
            }
            if (msg.op === 'worker_ready') {
              if (phase === 'ready') {
                sendCtrl('takeover', variant === 'queued' ? 4 : 2, true)
                sendCtrl('resume', variant === 'queued' ? 4 : 3, variant === 'queued')
                sendCtrl('takeover', 4, true)
                p.sendJson({ ok: true })
                if (end === 'stop') after(55, () => { p.sendShutdown() })
                if (end === 'resume') after(55, () => { resumed = true; sendCtrl('resume', 5, false) })
              } else {
                p.sendJson({ ok: true })
              }
            } else if (msg.op === 'observe_app') {
              observations += 1
              if (phase === 'wakes' && observations === 1) {
                if (variant !== 'queued') sendCtrl('takeover', 2, true)
                p.sendJson({
                  ok: false,
                  error: 'revoked_during_observation',
                  revocationSeq: 2,
                  secureReadsAttempted: 0,
                  windows: [],
                })
                after(20, () => {
                  if (variant === 'queued') sendCtrl('takeover', 4, true)
                  sendCtrl('resume', variant === 'distinct' ? 3 : 4, variant !== 'distinct')
                  sendCtrl('takeover', 4, true)
                })
                if (end === 'stop') after(55, () => { p.sendShutdown() })
                if (end === 'resume') after(55, () => { resumed = true; sendCtrl('resume', 5, false) })
              } else if (!resumed) {
                early += 1
                p.sendJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 4, secureReadsAttempted: 0, windows: [] })
              } else {
                p.sendJson({ ok: true, revocationSeq: 5, secureReadsAttempted: 0, windows: [] })
              }
            } else if (msg.op === 'worker_result') {
              p.sendJson({ ok: true })
            } else if (msg.op === 'stop') {
              p.sendJson({ ok: true, revocationSeq: 6 })
            }
          })

          const code = await executeAssistWorkerCli({
            env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
            execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
            writeStdout: () => {},
            writeStderr: () => {},
            performHandshake: () => ({
              sequencer: peer.workerSeq,
              ticketPayload: buildValidTicketPayload(server.endpointUrl, {
                ticketId: `snap-${phase}-${variant}-${end}`,
                mode: phase === 'ready' ? 'edit' : 'guide',
              }),
            }),
            loadSealedPolicy: () => resolveAssistPolicyConfig({
              guideEnabled: true,
              editEnabled: phase === 'ready',
              ...(phase === 'ready'
                ? {
                  editAllowlist: [{
                    bundleId: 'dev.octopus.fixture',
                    signingTeam: 'TEAM123',
                    minVersion: '1.0',
                    maxVersion: '2.0',
                    controlRole: 'AXTextField',
                  }],
                }
                : {}),
              pausedLeaseTimeoutMs: 120,
              approvedRoutes: [{
                providerId: ASSIST_APPROVED_PROVIDER_ID,
                modelId: ASSIST_APPROVED_MODEL_ID,
                adapterId: ASSIST_APPROVED_ADAPTER_ID,
                credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
                endpointUrl: server.endpointUrl,
                allowLoopbackHttp: true,
              }],
            }),
          })
          for (const t of timers) clearTimeout(t)
          const label = `${phase}-${variant}-${end}`
          expect(early, label).toBe(0)
          expect(observations, label).toBe(phase === 'ready' ? (end === 'resume' ? 1 : 0) : (end === 'resume' ? 2 : 1))
          expect(server.getCallCount(), label).toBe(end === 'resume' ? 1 : 0)
          expect(code, label).toBe(end === 'resume' ? 0 : 1)
        }
      }
    }

    /* 2. Pre-commit still-paused Resume is denied; post-commit stale takeover(seq < minSeq) and paused=false same-seq takeover
       are ignored; genuine paused=true same-seq takeover and paused=true Next pause cleanly without granting. */
    const server2 = await startMockDeepSeekServer(() => ({ events: textEvents('Genuine takeover recovered.') }))
    let obs2 = 0
    let finalResumed2 = false
    const peer2 = attachHelperPeer((msg, p) => {
      if (msg.op === 'worker_ready') {
        p.sendJson({ ok: true })
        /* Resume with seq=4, paused=false clears pre-commit pause; then send stale takeover(2,false), same-seq takeover(4,false),
           and then a genuine same-seq takeover(4,true) + next(4,true) before final resume(5,false)! */
        setTimeout(() => {
          p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4, paused: false })
        }, 15)
      } else if (msg.op === 'observe_app') {
        obs2 += 1
        if (obs2 === 1) {
          /* Stale takeover(2) and same-seq paused=false takeover(4) must be ignored; genuine paused=true takeover(4) must pause! */
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2, paused: false })
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 4, paused: false })
          p.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 4, paused: true })
          p.sendJson({ ok: false, error: 'revoked_during_observation', revocationSeq: 4, secureReadsAttempted: 0, windows: [] })
          setTimeout(() => {
            /* Next with paused=true must NOT grant! */
            p.sendJson({ type: 'control_event', action: 'next', revocationSeq: 4, paused: true })
            finalResumed2 = true
            p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 5, paused: false })
          }, 25)
        } else if (obs2 === 2) {
          /* Active-state Next with paused=true must pause cleanly instead of granting Next! */
          p.sendJson({ type: 'control_event', action: 'next', revocationSeq: 5, paused: true })
          p.sendJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 5, secureReadsAttempted: 0, windows: [] })
          setTimeout(() => {
            p.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 6, paused: false })
          }, 25)
        } else {
          p.sendJson({ ok: true, revocationSeq: 6, secureReadsAttempted: 0, windows: [] })
        }
      } else if (msg.op === 'worker_result') {
        p.sendJson({ ok: true })
      } else if (msg.op === 'stop') {
        p.sendJson({ ok: true, revocationSeq: 7 })
      }
    })
    /* Pre-commit [takeover(4,true), resume(4,true)] must stay paused until post-ready resume(4,false)! */
    peer2.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 4, paused: true })
    peer2.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4, paused: true })
    const code2 = await executeAssistWorkerCli({
      env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer2.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
      execPath: '/usr/local/bin/node',
      writeStdout: () => {},
      writeStderr: () => {},
      performHandshake: () => ({
        sequencer: peer2.workerSeq,
        ticketPayload: buildValidTicketPayload(server2.endpointUrl, { ticketId: 'snap-edge-2' }),
      }),
    })
    expect(code2).toBe(0)
    expect(finalResumed2).toBe(true)
    expect(obs2).toBe(3)
    expect(server2.getCallCount()).toBe(1)
  }, 15_000)

  it('advances known pause evidence on paused Resume/Next across guide and edit modes without refreshing pause deadline or accepting stale Resume (Audit49 P1)', async () => {
    const home = await makeTempHome()

    for (const mode of ['guide', 'edit'] as const) {
      for (const phase of ['early', 'ready', 'active'] as const) {
        for (const variant of ['stale-resume', 'stale-next', 'lower-and-equal'] as const) {
          for (const end of ['stop', 'expiry', 'resume'] as const) {
            const timers: ReturnType<typeof setTimeout>[] = []
            let observations = 0
            let early = 0
            let earlyHttp = 0
            let resumed = false
            let activated = false
            let pausedAtMs = 0

            const sendSequence = (peer: ReturnType<typeof attachHelperPeer>): void => {
              activated = true
              pausedAtMs = performance.now()
              peer.sendJson({ type: 'control_event', action: 'takeover', revocationSeq: 2, paused: true })
              if (variant === 'stale-resume') {
                peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4, paused: true })
              } else if (variant === 'stale-next') {
                peer.sendJson({ type: 'control_event', action: 'next', revocationSeq: 4, paused: true })
              } else {
                /* Lower/equal paused frames must not regress seq 4, refresh timeout, or revive authority. */
                peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4, paused: true })
                peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 1, paused: true })
                peer.sendJson({ type: 'control_event', action: 'next', revocationSeq: 2, paused: true })
                peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 4, paused: true })
                peer.sendJson({ type: 'control_event', action: 'next', revocationSeq: 4, paused: true })
                peer.sendJson({ type: 'control_event', action: 'next', revocationSeq: 3, paused: false })
              }
              timers.push(setTimeout(() => {
                peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 3, paused: false })
              }, 12))
              if (end === 'resume') {
                timers.push(setTimeout(() => {
                  resumed = true
                  peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 5, paused: false })
                }, 45))
              } else if (end === 'stop') {
                timers.push(setTimeout(() => {
                  peer.sendShutdown()
                }, 45))
              } else {
                /* Send a later paused Resume(6,true) well before expiry to prove the original 140ms lease is NOT refreshed! */
                timers.push(setTimeout(() => {
                  peer.sendJson({ type: 'control_event', action: 'resume', revocationSeq: 6, paused: true })
                }, 70))
              }
            }

            const server = await startMockDeepSeekServer((_body, callIndex) => {
              if (phase === 'active' && callIndex === 1) {
                sendSequence(peer)
                return { delayMs: 80, events: textEvents('initial') }
              }
              if (!resumed) earlyHttp += 1
              return { events: textEvents('completed') }
            })
            const peer = attachHelperPeer((msg, p) => {
              if (msg.op === 'worker_ready') {
                if (phase === 'ready') sendSequence(p)
                p.sendJson({ ok: true })
              } else if (msg.op === 'observe_app') {
                observations += 1
                if (activated && !resumed) {
                  early += 1
                  p.sendJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 4, secureReadsAttempted: 0, windows: [] })
                } else {
                  p.sendJson({ ok: true, revocationSeq: activated ? 5 : 1, secureReadsAttempted: 0, windows: [] })
                }
              } else if (msg.op === 'worker_result') {
                p.sendJson({ ok: true })
              } else if (msg.op === 'stop') {
                p.sendJson({ ok: true, revocationSeq: 7 })
              }
            })
            if (phase === 'early') sendSequence(peer)

            const sealedPol = resolveAssistPolicyConfig({
              guideEnabled: true,
              editEnabled: mode === 'edit',
              ...(mode === 'edit' ? {
                editAllowlist: [{
                  bundleId: 'dev.octopus.fixture',
                  signingTeam: 'TEAM123',
                  minVersion: '1.0',
                  maxVersion: '2.0',
                  controlRole: 'AXTextField',
                  controlIdentifier: 'field-a49',
                }],
              } : {}),
              pausedLeaseTimeoutMs: 140,
              helperHeartbeatMs: 600,
              helperHeartbeatMissLimit: 3,
              approvedRoutes: [{
                providerId: ASSIST_APPROVED_PROVIDER_ID,
                modelId: ASSIST_APPROVED_MODEL_ID,
                endpointUrl: server.endpointUrl,
                adapterId: ASSIST_APPROVED_ADAPTER_ID,
                credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
                allowLoopbackHttp: true,
              }],
            })
            const code = await executeAssistWorkerCli({
              env: { OCTOPUS_ASSIST_SOCKET_FD: String(peer.fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
              execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
              writeStdout: () => {},
              writeStderr: () => {},
              performHandshake: () => ({
                sequencer: peer.workerSeq,
                ticketPayload: buildValidTicketPayload(server.endpointUrl, {
                  ticketId: `a49-${mode}-${phase}-${variant}-${end}`,
                  mode,
                }),
              }),
              loadSealedPolicy: () => sealedPol,
            })
            const elapsedSincePause = performance.now() - pausedAtMs
            for (const t of timers) clearTimeout(t)
            const label = `${mode}-${phase}-${variant}-${end}`
            expect(early, label).toBe(0)
            expect(earlyHttp, label).toBe(0)
            const expectedCount = (phase === 'active' ? 1 : 0) + (end === 'resume' ? 1 : 0)
            expect(observations, label).toBe(expectedCount)
            expect(server.getCallCount(), label).toBe(expectedCount)
            expect(code, label).toBe(end === 'resume' ? 0 : 1)
            if (end === 'expiry') {
              /* Must expire on the original 140ms lease, NOT refreshed at +70ms to 210ms+. */
              expect(elapsedSincePause, label).toBeLessThan(205)
            }
          }
        }
      }
    }
  }, 30_000)

  it('replays guarded owned-child CLI stale Resume/Next wire flows cleanly and covers runAssistWorkerMainIfInvoked + invalid-seq paused control fail-closed', async () => {
    const home = await makeTempHome()

    /* 1. Owned real-child CLI regression matching Audit49 wire.log for stale Resume and stale Next in guide & edit modes. */
    for (const tc of [
      { id: 'stale-guide', mode: 'guide' as const, action: 'resume' as const },
      { id: 'stale-next-guide', mode: 'guide' as const, action: 'next' as const },
      { id: 'stale-next-edit', mode: 'edit' as const, action: 'next' as const },
    ]) {
      let observations = 0
      let early = 0
      let earlyHttp = 0
      let resumed = false
      const pendingTimers: ReturnType<typeof setTimeout>[] = []
      const pipeState: {
        sockPipe?: NodeJS.WritableStream & { readonly destroyed: boolean }
        helperSeq?: MonotonicChannelSequencer
      } = {}

      const server = await startMockDeepSeekServer((body, idx) => {
        if (idx === 1) {
          if (tc.mode === 'guide') {
            if (pipeState.sockPipe !== undefined && !pipeState.sockPipe.destroyed && pipeState.helperSeq !== undefined) {
              pipeState.sockPipe.write(pipeState.helperSeq.encodeNext(
                ASSIST_FRAME_TYPE_JSON,
                Buffer.from(JSON.stringify({
                  type: 'control_event',
                  action: 'next',
                  revocationSeq: 1,
                  paused: false,
                }), 'utf8'),
              ))
            }
            return { events: toolUseEvents('observe_app', {}, `toolu_a49_${tc.id}`) }
          }
          const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
          return {
            events: toolUseEvents('propose_edit', { controlRef: ref, requestedValue: 'Edit1' }, `toolu_a49_edit_${tc.id}`),
          }
        }
        if (tc.mode === 'edit' && idx === 2) {
          return { events: toolUseEvents('observe_app', {}, `toolu_a49_obs_${tc.id}`) }
        }
        if (!resumed) earlyHttp += 1
        return { events: textEvents(`Audit49 CLI ${tc.id} completed.`) }
      })

      const secret = randomBytes(32)
      const ticketPayload = buildValidTicketPayload(server.endpointUrl, {
        ticketId: `child-a49-${tc.id}`,
        mode: tc.mode,
        ...(tc.mode === 'edit' ? {
          editAllowlist: [{
            bundleId: 'dev.octopus.fixture',
            signingTeam: 'TEAM123',
            minVersion: '1.0',
            maxVersion: '2.0',
            controlRole: 'AXTextField',
            controlIdentifier: 'field-a49',
          }],
        } : {}),
        channelAuthDigest: computeChannelAuthDigest(secret),
      })

      const child = spawn(process.execPath, ['--import', tsxEsmHook, workerSourcePath], {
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
      if (
        sockPipe === null || sockPipe === undefined
        || secretPipe === null || secretPipe === undefined
        || !('write' in sockPipe) || !('on' in sockPipe) || !('end' in secretPipe) || !('destroy' in sockPipe)
      ) {
        throw new Error('missing inherited child pipes')
      }
      sockPipe.on('error', () => { /* ignore EPIPE after child exit */ })

      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      pipeState.sockPipe = sockPipe
      pipeState.helperSeq = helperSeq
      const encodeJson = (obj: Record<string, unknown>): Buffer =>
        helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8'))
      const queueFrame = (delayMs: number, frames: readonly Record<string, unknown>[], onBeforeSend?: () => void): void => {
        const timer = setTimeout(() => {
          if (sockPipe.destroyed) return
          onBeforeSend?.()
          for (const frame of frames) sockPipe.write(encodeJson(frame))
        }, delayMs)
        timer.unref()
        pendingTimers.push(timer)
      }
      const safetyTimer = setTimeout(() => {
        sockPipe.destroy()
        secretPipe.destroy()
      }, 8_000)
      safetyTimer.unref()

      let buf: Buffer = Buffer.alloc(0)
      let gotReady = false
      sockPipe.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (!gotReady) {
          if (buf.length < ASSIST_READY_FRAME_SIZE) return
          decodeReadyFrame(buf.subarray(0, ASSIST_READY_FRAME_SIZE))
          buf = buf.subarray(ASSIST_READY_FRAME_SIZE)
          gotReady = true
          secretPipe.end(secret)
          sockPipe.write(encodeJson(ticketPayload))
        }
        while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const payloadLen = buf.readUInt32BE(14)
          if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
          const meta = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
          buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
          if (meta.frameType === ASSIST_FRAME_TYPE_HEARTBEAT) {
            sockPipe.write(helperSeq.encodeNext(
              ASSIST_FRAME_TYPE_HEARTBEAT,
              Buffer.from(JSON.stringify({ stopFlag: false, tapHealthy: true }), 'utf8'),
            ))
            continue
          }
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          if (msg.op === 'worker_ready') {
            sockPipe.write(encodeJson({ ok: true, sessionId: msg.sessionId, op: 'worker_ready' }))
          } else if (msg.op === 'propose_edit') {
            sockPipe.write(encodeJson({ ok: true, outcome: 5, detail: 'verified' }))
          } else if (msg.op === 'observe_app') {
            observations += 1
            if (observations === 2) {
              sockPipe.write(encodeJson({
                ok: false,
                error: 'revoked_during_observation',
                revocationSeq: 2,
                secureReadsAttempted: 0,
                windows: [],
              }))
              queueFrame(35, [
                { type: 'control_event', action: 'takeover', revocationSeq: 2, paused: true },
                { type: 'control_event', action: tc.action, revocationSeq: 4, paused: true },
                /* Also verify non-numeric revSeq with paused=true fails closed without advancing or breaking pause. */
                { type: 'control_event', action: 'resume', revocationSeq: 'invalid', paused: true },
              ])
              queueFrame(65, [{ type: 'control_event', action: 'resume', revocationSeq: 3, paused: false }])
              queueFrame(175, [{ type: 'control_event', action: 'resume', revocationSeq: 5, paused: false }], () => {
                resumed = true
              })
            } else if (observations > 2 && !resumed) {
              early += 1
              sockPipe.write(encodeJson({ ok: false, error: 'revoked_or_paused', revocationSeq: 4, windows: [] }))
            } else {
              sockPipe.write(encodeJson({
                ok: true,
                revocationSeq: resumed ? 5 : 1,
                secureReadsAttempted: 0,
                windows: tc.mode === 'edit' && !resumed ? [{
                  windowIndex: 0,
                  title: 'Form',
                  document: 'file:///tmp/a49.txt',
                  controls: [{
                    windowIndex: 0,
                    role: 'AXTextField',
                    identifier: 'field-a49',
                    staticLabel: 'Dept',
                    enabled: true,
                    focused: false,
                    editable: true,
                    isEmpty: true,
                    localValueSha256: createHash('sha256').update('', 'utf8').digest('hex'),
                  }],
                }] : [],
              }))
            }
          } else if (msg.op === 'worker_result') {
            sockPipe.write(encodeJson({ ok: true }))
          } else if (msg.op === 'stop') {
            sockPipe.write(encodeJson({ ok: true, revocationSeq: 6 }))
          }
        }
      })

      const [exitCode, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
      clearTimeout(safetyTimer)
      for (const t of pendingTimers) clearTimeout(t)

      expect(signal, `${tc.id} stderr=${stderr}`).toBeNull()
      expect(exitCode, `${tc.id} stdout=${stdout} stderr=${stderr}`).toBe(0)
      expect(early, tc.id).toBe(0)
      expect(earlyHttp, tc.id).toBe(0)
      expect(observations, tc.id).toBe(3)
      expect(server.getCallCount(), tc.id).toBe(tc.mode === 'edit' ? 3 : 2)
    }

    /* 2. Direct invocation entrypoint helper: ignores missing/foreign argv[1] and sets fail-closed exitCode=1 on direct launch. */
    expect(runAssistWorkerMainIfInvoked(['node'], () => Promise.resolve(0), () => {})).toBeUndefined()
    expect(runAssistWorkerMainIfInvoked(['node', '/tmp/other.js'], () => Promise.resolve(0), () => {})).toBeUndefined()
    const prevExitCode = process.exitCode
    try {
      let exitCodeWhileRunning: number | string | null | undefined
      let resolvedExitCode: number | undefined
      await runAssistWorkerMainIfInvoked(
        ['node', '/tmp/assist-worker.js'],
        async () => {
          exitCodeWhileRunning = process.exitCode
          return 0
        },
        (code) => {
          resolvedExitCode = code
        },
      )
      expect(exitCodeWhileRunning).toBe(1)
      expect(resolvedExitCode).toBe(0)
    } finally {
      process.exitCode = prevExitCode
    }
  }, 20_000)
})

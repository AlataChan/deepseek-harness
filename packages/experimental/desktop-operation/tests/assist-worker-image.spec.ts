/**
 * Focused deterministic tests for dormant restricted masked-view attachments:
 * - Single Start -> two automatic eligible crops (`user/message` + `observe_app` `tool/result`)
 * - Real `LocalAttachmentStore` normalization + atomic publication + byte-equal readback
 * - Real `DeepSeekAdapter` (`inlineImagesOnly: true`, `resolveAttachments`) loopback HTTP equality
 * - Real read-only cold reopen + `streamSessionLogZip` ZIP media byte equality
 * - Strict text-only fallback, narrowing `imageLimits`, negative validation/budget refusals
 *   (zero files/cache/image requests), and late revocation/flush orphan recording & retention
 * - Guarded against unintended `process.exit`, `process.kill`, and `child_process` calls
 */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { inflateRawSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
  DeepSeekAdapter,
  resolveAdapterOptions,
  type DeepSeekCatalogModel,
} from '@deepseek-ai/dsh-llm-deepseek'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { streamSessionLogZip } from '@deepseek-ai/dsh-session-log-export'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import { AssistActionsWriter, readAssistActionsSnapshotSync } from '../src/assist-actions-store.ts'
import {
  ASSIST_ATTACHMENT_JOURNAL_FILENAME,
  ASSIST_ORPHAN_REPORT_FILENAME,
  appendAssistAttachmentJournalSync,
  createAssistSessionImageCoordinator,
  createLocalAssistAttachmentPort,
  createScopedAssistAttachmentStore,
  parseHelperMaskedView,
  parseStrictPngBase64,
  readAssistOrphanReport,
  reconcileAssistOrphanAttachments,
  sanitizeObserveImageLimits,
} from '../src/assist-masked-attachments.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_JSON,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import {
  createAssistReadOnlyHistoryPolicy,
  DesktopAssistRuntime,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperObserveImageLimits,
} from '../src/assist-service.ts'

const fsFault = vi.hoisted(() => ({
  failFlushReaddir: false,
  onFlushReaddir: undefined as (() => void) | undefined,
  failChmodOnObjectsOnce: false,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    chmod: async (...args: Parameters<typeof actual.chmod>) => {
      if (
        fsFault.failChmodOnObjectsOnce
        && typeof args[0] === 'string'
        && /attachments\/v1\/objects\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(args[0])
      ) {
        fsFault.failChmodOnObjectsOnce = false
        throw new Error('simulated post-link chmod EACCES')
      }
      return actual.chmod(...args)
    },
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (typeof args[0] === 'string' && args[0].includes('_no-cwd')) {
        fsFault.onFlushReaddir?.()
        if (fsFault.failFlushReaddir) {
          throw new Error('simulated flush persistence verification error')
        }
      }
      return actual.readdir(...args)
    }) as typeof actual.readdir,
  }
})

const virtualSocketRegistry = new Map<number, Duplex>()
let nextVirtualFd = 95_000

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  class VirtualBridgeSocket extends actual.Socket {
    constructor(options?: ConstructorParameters<typeof actual.Socket>[0]) {
      const fd = typeof options === 'object' && options !== null && 'fd' in options ? options.fd : undefined
      if (typeof fd === 'number') {
        const mapped = virtualSocketRegistry.get(fd)
        if (mapped !== undefined) {
          virtualSocketRegistry.delete(fd)
          return mapped as never
        }
      }
      super(options)
    }
  }
  return { ...actual, Socket: VirtualBridgeSocket }
})

vi.mock('node:child_process', () => ({
  spawn: () => { throw new Error('guard: child_process.spawn is forbidden in in-process image tests') },
  spawnSync: () => { throw new Error('guard: child_process.spawnSync is forbidden in in-process image tests') },
  execFile: () => { throw new Error('guard: child_process.execFile is forbidden in in-process image tests') },
  execFileSync: () => { throw new Error('guard: child_process.execFileSync is forbidden in in-process image tests') },
  exec: () => { throw new Error('guard: child_process.exec is forbidden in in-process image tests') },
  execSync: () => { throw new Error('guard: child_process.execSync is forbidden in in-process image tests') },
  fork: () => { throw new Error('guard: child_process.fork is forbidden in in-process image tests') },
}))

import {
  createAsyncSocketHelperBridge,
  createSocketHelperBridge,
  executeAssistWorkerCli,
  runSealedAssistWorkerSession,
} from '../src/assist-worker.ts'

/* Deterministic tiny synthetic valid PNG fixtures (zero real captures). */
const SYNTHETIC_PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const SYNTHETIC_PNG_2X2_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAH3RFWHRDb21tZW50AEhFTFBFUi1NRVRBLVNUUklQLUNIRUNLraTTnAAAABFJREFUeJxjUOqO+w/CDDAGAESmCCkgNaG9AAAAAElFTkSuQmCC'
const SYNTHETIC_PNG_2X2_CLEAN_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGNQ6o77D8IMMAYARKYIKSA1ob0AAAAASUVORK5CYII='
const SYNTHETIC_PNG_32X32_1BIT_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAQAAAABbAUdZAAAAFklEQVR4nGMIXRW6imFV6KpQhkHJAgDtvT/BAy3D0gAAAABJRU5ErkJggg=='
const ANON_UUID = '22222222-2222-4222-8222-222222222222'
const API_KEY = 'synthetic-masked-image-key'

const cleanupPaths: string[] = []
const closeServers: Array<() => Promise<void>> = []
const activeSockets: Duplex[] = []
let exitSpy: MockInstance | undefined
let killSpy: MockInstance | undefined

beforeEach(() => {
  fsFault.failFlushReaddir = false
  fsFault.onFlushReaddir = undefined
  fsFault.failChmodOnObjectsOnce = false
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`guard: unexpected process.exit(${String(code)})`)
  })
  killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    throw new Error(`guard: unexpected process.kill(${String(pid)}, ${String(sig)})`)
  })
})

afterEach(async () => {
  exitSpy?.mockRestore()
  killSpy?.mockRestore()
  virtualSocketRegistry.clear()
  for (const sock of activeSockets.splice(0)) {
    sock.destroy()
  }
  while (closeServers.length > 0) {
    const fn = closeServers.pop()
    await fn?.()
  }
  while (cleanupPaths.length > 0) {
    const dir = cleanupPaths.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-assist-worker-image-'))
  cleanupPaths.push(home)
  await chmod(home, 0o700)
  await writeFile(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: ${API_KEY}\n`, { mode: 0o600 })
  await writeFile(join(home, '.anonymous-user-id'), `${ANON_UUID}\n`, { mode: 0o600 })
  return home
}

function textEvents(text: string, id = 'msg_img_1'): readonly Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id, model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 15, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
}

function toolUseEvents(name: string, input: Record<string, unknown>, id: string): readonly Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: `msg_${id}`, model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
}

async function startMockServer(
  handler: (body: string, callIndex: number) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[],
): Promise<{ readonly endpointUrl: string; readonly capturedBodies: string[] }> {
  const capturedBodies: string[] = []
  let calls = 0
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      capturedBodies.push(body)
      calls += 1
      void Promise.resolve(handler(body, calls)).then((events) => {
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream')
        res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      })
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const addr = srv.address()
  if (addr === null || typeof addr === 'string') throw new Error('failed to bind loopback server')
  closeServers.push(() => new Promise<void>(r => srv.close(() => { r() })))
  return { endpointUrl: `http://127.0.0.1:${String(addr.port)}/anthropic/v1/messages`, capturedBodies }
}

/** Parse standard ZIP local file headers into a `name -> uncompressed Buffer` map. */
function extractZipEntries(zipBytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(zipBytes)
  const entries = new Map<string, Buffer>()
  /* Locate End of Central Directory (PK\x05\x06) to read exact central-directory entry offsets and sizes. */
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('invalid ZIP: missing EOCD')
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  let pos = cdOffset
  while (pos < cdOffset + cdSize) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('invalid ZIP: bad central directory signature')
    const compression = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize)
    const content = compression === 0 ? Buffer.from(rawSlice) : inflateRawSync(rawSlice)
    entries.set(name, content)
  }
  return entries
}

function extractInlineImages(requestBody: string): Array<{ readonly media_type: string; readonly data: string }> {
  const out: Array<{ readonly media_type: string; readonly data: string }> = []
  JSON.parse(requestBody, (_k, val: unknown) => {
    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>
      if (rec.type === 'image' && typeof rec.source === 'object' && rec.source !== null) {
        const src = rec.source as Record<string, unknown>
        if (src.type === 'base64' && typeof src.media_type === 'string' && typeof src.data === 'string') {
          out.push({ media_type: src.media_type, data: src.data })
        }
      }
    }
    return val
  })
  return out
}

function createVirtualSocketPair(): { readonly fd: number; readonly helperEnd: Duplex; readonly workerEnd: Duplex } {
  const fd = nextVirtualFd
  nextVirtualFd += 1
  const workerEnd = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      helperEnd.push(Buffer.from(chunk as Buffer))
      cb()
    },
    final(cb) { helperEnd.push(null); cb() },
  })
  const helperEnd = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      workerEnd.push(Buffer.from(chunk as Buffer))
      cb()
    },
    final(cb) { workerEnd.push(null); cb() },
  })
  activeSockets.push(workerEnd, helperEnd)
  virtualSocketRegistry.set(fd, workerEnd)
  return { fd, helperEnd, workerEnd }
}

describe('dormant restricted masked-view attachments end-to-end', () => {
  it('completes single Start -> two automatic eligible crops (user/message + tool/result) with exact LocalAttachmentStore, ZIP, read-only reopen, and loopback HTTP byte equality', async () => {
    const home = await makeTempHome()
    let runtime: DesktopAssistRuntime | undefined
    const seenLimits: Array<HelperObserveImageLimits | undefined> = []
    let obsCount = 0

    const server = await startMockServer((body, callIdx) => {
      if (callIdx === 1) {
        const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
        return toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Inspect visual cue 1' }, 'toolu_pt_1')
      }
      if (callIdx === 2) {
        return toolUseEvents('observe_app', {}, 'toolu_obs_2')
      }
      return textEvents('Verified both masked views without additional prompts.')
    })

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      maxCropBytes: 65_536,
      maxCropPixels: 16_384,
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
    const taskText = 'Guide me through the two visual cues.'
    const ticket: AssistLaunchTicket = {
      ticketId: 'ticket-two-crops',
      issuedAtMs: Date.now(),
      taskText,
      taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1_700_000_000_000,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Fixture Masked App',
      mode: 'guide',
      imagePolicy: 'masked',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest-two-crops',
    }

    const helper: AssistHelperBridge = {
      async observeApp(_pid, observeOpts) {
        obsCount += 1
        seenLimits.push(observeOpts?.imageLimits)
        const isFirst = obsCount === 1
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Fixture Window',
            document: 'file:///tmp/fixture-doc.txt',
            controls: [{
              windowIndex: 0,
              role: 'AXButton',
              identifier: isFirst ? 'cue-1' : 'cue-2',
              staticLabel: isFirst ? 'Cue 1' : 'Cue 2',
              enabled: true,
              focused: false,
              editable: false,
              isEmpty: false,
            }],
          }],
          maskedView: {
            windowIndex: 0,
            revocationSeq: 1,
            width: isFirst ? 1 : 2,
            height: isFirst ? 1 : 2,
            pngBase64: isFirst ? SYNTHETIC_PNG_1X1_B64 : SYNTHETIC_PNG_2X2_B64,
          },
        }
      },
      async pointToControl() {
        runtime?.grantNativeNext()
        return { ok: true, fallbackToText: false, detail: 'pointed' }
      },
      async proposeEdit() {
        throw new Error('proposeEdit forbidden in guide mode')
      },
    }

    const sessionId = 'sess-masked-two-crops'
    const result = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId,
      policy,
      ticket,
      helper,
      onRuntimeReady: (r) => { runtime = r },
    })

    expect(result.ok).toBe(true)
    expect(result.outcome).toBe('completed')
    expect(result.text).toBe('Verified both masked views without additional prompts.')
    expect(obsCount).toBe(2)
    expect(seenLimits).toEqual([
      { maxCropBytes: 65_536, maxCropPixels: 16_384 },
      { maxCropBytes: 65_536, maxCropPixels: 16_384 },
    ])
    expect(runtime?.getOrphanAttachmentIds()).toEqual([])

    /* Verify NO unchecked request-images variant cache was created and no raw PNG leaked in requests. */
    const allHomeFiles = await readdir(home, { recursive: true })
    expect(allHomeFiles.filter(f => f.includes('request-images'))).toEqual([])
    const storedObjectFiles = allHomeFiles.filter(f => f.includes('attachments/v1/objects/') && !f.endsWith('.tmp'))
    expect(storedObjectFiles.length).toBeGreaterThanOrEqual(2)

    /* Verify loopback HTTP requests carried exact normalized WebP inline images with zero file_id/path/sha256 leaks. */
    expect(server.capturedBodies).toHaveLength(3)
    for (const body of server.capturedBodies) {
      expect(body).not.toContain('"file_id"')
      expect(body).not.toContain('sha256:')
      expect(body).not.toContain(home)
      expect(body).not.toContain(SYNTHETIC_PNG_1X1_B64)
      expect(body).not.toContain(SYNTHETIC_PNG_2X2_B64)
    }
    const req1Images = extractInlineImages(server.capturedBodies[0] ?? '')
    const req3Images = extractInlineImages(server.capturedBodies[2] ?? '')
    expect(req1Images).toHaveLength(1)
    expect(req3Images).toHaveLength(2)
    expect(req1Images[0]?.media_type).toMatch(/^image\/(webp|png)$/)
    expect(req3Images[0]?.data).toBe(req1Images[0]?.data)
    expect(req3Images[1]?.media_type).toMatch(/^image\/(webp|png)$/)
    expect(req3Images[1]?.data).not.toBe(req3Images[0]?.data)
    expect(Buffer.from(req3Images[1]?.data ?? '', 'base64').toString('latin1')).not.toContain('HELPER-META-STRIP-CHECK')

    /* Verify read-only cold reopen AND real streamSessionLogZip byte-for-byte equality with HTTP & store! */
    const verifyCtx = new Context()
    await verifyCtx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
    await verifyCtx.plugin(LocalAttachmentStore, { dshHome: home })
    try {
      const snap = readAssistActionsSnapshotSync(join(home, 'desktop-assist-actions.sqlite'), {
        hasAssistSessionTraces: true,
        existingSessionLogIds: new Set([sessionId]),
      })
      expect(snap.status).toBe('ok')
      const taskRow = snap.status === 'ok' ? snap.tasks.find(t => t.sessionId === sessionId) : undefined
      const historyPolicy = createAssistReadOnlyHistoryPolicy(id => (id === sessionId ? taskRow : undefined))
      const handle = await verifyCtx.sessionPersistence.open(SessionId(sessionId), 'read')
      try {
        const loaded = await handle.read()
        expect(historyPolicy.evaluateHeader(handle.header)).toEqual({
          visible: true,
          readOnly: true,
          displayTitle: 'Fixture Masked App',
        })
        const loggedRefs: ImageAttachmentRef[] = []
        for (const ev of loaded.events) {
          if (ev.type === 'user/message') {
            for (const blk of ev.data.content) {
              if (blk.type === 'image') loggedRefs.push(blk.attachment)
            }
          } else if (ev.type === 'tool/result') {
            for (const blk of ev.data.message.content) {
              if (blk.type === 'image') loggedRefs.push(blk.attachment)
            }
          }
        }
        expect(loggedRefs).toHaveLength(2)

        const rawJsonlLines = [JSON.stringify(handle.header), ...loaded.events.map(e => JSON.stringify(e))].join('\n') + '\n'
        const zipStream = streamSessionLogZip(
          {
            sessionQuery: { traceSession: async () => { throw new Error('no descendants') } } as never,
            sessionPersistence: verifyCtx.sessionPersistence,
            attachments: verifyCtx.attachments,
            sessions: undefined,
          },
          rawJsonlLines,
          SessionId(sessionId),
          false,
          6,
          new AbortController().signal,
        )
        const zipBytes = new Uint8Array(await new Response(zipStream).arrayBuffer())
        const zipEntries = extractZipEntries(zipBytes)
        const mediaEntries = [...zipEntries.entries()].filter(([name]) => name.startsWith('media/'))
        expect(mediaEntries).toHaveLength(2)

        /* Prove exact byte equality across LocalAttachmentStore, ZIP archive, and transmitted HTTP base64! */
        for (let i = 0; i < 2; i += 1) {
          const ref = loggedRefs[i]
          const httpImage = req3Images[i]
          expect(ref).toBeDefined()
          expect(httpImage).toBeDefined()
          if (ref === undefined || httpImage === undefined) throw new Error('missing image ref or HTTP image')
          const stored = await verifyCtx.attachments.readImage(ref)
          const httpBytes = Buffer.from(httpImage.data, 'base64')
          expect(httpImage.media_type).toBe(ref.mediaType)
          expect(Buffer.from(stored.data).equals(httpBytes)).toBe(true)
          expect(Buffer.from(stored.data).toString('latin1')).not.toContain('HELPER-META-STRIP-CHECK')
          const matchingZip = mediaEntries.find(([, data]) => data.equals(httpBytes))
          expect(matchingZip, `ZIP entry matching image ${String(i)}`).toBeDefined()
        }
      } finally {
        await handle.close()
      }
    } finally {
      await verifyCtx.fiber.dispose()
    }
  })

  it('keeps text-only tasks strictly image-free even if helper sends maskedView, and narrows/rejects ticket crop caps over socket bridges', async () => {
    const home = await makeTempHome()
    const server = await startMockServer(() => textEvents('Text-only completed.'))
    const seenLimits: Array<HelperObserveImageLimits | undefined> = []

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: server.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, { preferTextOnly: true })
    const taskText = 'Explain this dialog in text only.'
    const res = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-text-only-rogue-view',
      policy,
      ticket: {
        ticketId: 't-text-only-rogue',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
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
      },
      helper: {
        async observeApp(_pid, opts) {
          seenLimits.push(opts?.imageLimits)
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/a.txt', controls: [] }],
            maskedView: {
              windowIndex: 0,
              revocationSeq: 1,
              width: 1,
              height: 1,
              pngBase64: SYNTHETIC_PNG_1X1_B64,
            },
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
    })
    expect(res.ok).toBe(true)
    expect(seenLimits).toEqual([undefined])
    expect(extractInlineImages(server.capturedBodies[0] ?? '')).toEqual([])
    const files = await readdir(home, { recursive: true })
    expect(files.filter(f => f.includes('attachments'))).toEqual([])

    /* Verify executeAssistWorkerCli narrows valid ticket maxCropBytes/maxCropPixels and downgrades invalid caps to text-only. */
    for (const tc of [
      { id: 'narrowed', maxCropBytes: 8_192, maxCropPixels: 2_048, expectLimits: { maxCropBytes: 8_192, maxCropPixels: 2_048 } },
      { id: 'widened-clamped', maxCropBytes: 999_999, maxCropPixels: 999_999, expectLimits: { maxCropBytes: 16_384, maxCropPixels: 4_096 } },
      { id: 'invalid-cap-text-only', maxCropBytes: 0, maxCropPixels: 2_048, expectLimits: undefined },
    ]) {
      const { fd, helperEnd } = createVirtualSocketPair()
      const workerSeq = new MonotonicChannelSequencer(2n, 1n)
      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      let rxBuf: Buffer = Buffer.alloc(0)
      let observedReq: Record<string, unknown> | undefined
      helperEnd.on('data', (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk])
        while (rxBuf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const len = rxBuf.readUInt32BE(14)
          if (rxBuf.length < ASSIST_FRAME_HEADER_SIZE + len) return
          const meta = helperSeq.acceptHeader(rxBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const body = rxBuf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len)
          rxBuf = rxBuf.subarray(ASSIST_FRAME_HEADER_SIZE + len)
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const msg = JSON.parse(body.toString('utf8')) as Record<string, unknown>
          const reply = (obj: Record<string, unknown>): void => {
            helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8')))
          }
          if (msg.op === 'worker_ready' || msg.op === 'worker_result') reply({ ok: true })
          else if (msg.op === 'observe_app') {
            observedReq = msg
            reply({
              ok: true,
              revocationSeq: 1,
              secureReadsAttempted: 0,
              windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/a.txt', controls: [] }],
              maskedView: {
                windowIndex: 0,
                revocationSeq: 1,
                width: 1,
                height: 1,
                pngBase64: SYNTHETIC_PNG_1X1_B64,
              },
            })
          } else if (msg.op === 'stop') reply({ ok: true, revocationSeq: 2 })
        }
      })

      const sealedPol = resolveAssistPolicyConfig({
        guideEnabled: true,
        imageAssistEnabled: true,
        maxCropBytes: 16_384,
        maxCropPixels: 4_096,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: server.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const derived = deriveVerifiedRoute(sealedPol, {})
      const code = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home },
        execPath: `${home}/Fixture.app/Contents/Resources/resources/node`,
        writeStdout: () => {},
        writeStderr: () => {},
        performHandshake: () => ({
          sequencer: workerSeq,
          ticketPayload: {
            type: 'launch_ticket',
            ticketId: `t-cap-${tc.id}`,
            sessionId: `sess-cap-${tc.id}`,
            issuedAtMs: Date.now(),
            mode: 'guide',
            imagePolicy: 'masked',
            taskText: 'Check cap narrowing',
            taskTextDigest: createHash('sha256').update('Check cap narrowing', 'utf8').digest('hex'),
            targetPid: 4242,
            targetStartTimeMs: 1_700_000_000_000,
            targetBundleId: 'dev.octopus.fixture',
            targetSigningTeam: 'TEAM123',
            targetVersion: '1.0',
            appName: 'Fixture',
            observerHealthy: true,
            endpointUrl: server.endpointUrl,
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            routeDigest: derived.route.routeDigest,
            channelAuthDigest: 'cap-digest',
            maxCropBytes: tc.maxCropBytes,
            maxCropPixels: tc.maxCropPixels,
          },
        }),
        loadSealedPolicy: () => sealedPol,
      })
      expect(code, tc.id).toBe(0)
      expect(observedReq?.imageLimits, tc.id).toEqual(tc.expectLimits)
    }

    /* Verify createSocketHelperBridge forwards valid imageLimits and parses maskedView only on ok=true. */
    const runSyncBridgeCase = async (
      expectedReq: Record<string, unknown>,
      replyObj: Record<string, unknown>,
      imageLimits?: HelperObserveImageLimits,
    ) => {
      const reqLen = new MonotonicChannelSequencer(2n, 1n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(expectedReq), 'utf8')).length
      const replyFrame = new MonotonicChannelSequencer(1n, 2n)
        .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(replyObj), 'utf8'))
      const reqFile = join(home, `sync-req-${String(Math.random()).slice(2)}.bin`)
      await writeFile(reqFile, Buffer.concat([Buffer.alloc(reqLen), replyFrame]))
      const handle = await open(reqFile, 'r+')
      try {
        const syncBridge = createSocketHelperBridge(handle.fd, new MonotonicChannelSequencer(2n, 1n))
        return await syncBridge.observeApp(1, imageLimits === undefined ? undefined : { imageLimits })
      } finally {
        await handle.close()
      }
    }
    const syncOk = await runSyncBridgeCase(
      { op: 'observe_app', imageLimits: { maxCropBytes: 1024, maxCropPixels: 1024 } },
      {
        ok: true,
        revocationSeq: 1,
        secureReadsAttempted: 0,
        windows: [],
        maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 },
      },
      { maxCropBytes: 1024, maxCropPixels: 1024 },
    )
    expect(syncOk.ok).toBe(true)
    expect(syncOk.maskedView?.pngBase64).toBe(SYNTHETIC_PNG_1X1_B64)
    const syncDenied = await runSyncBridgeCase(
      { op: 'observe_app' },
      {
        ok: false,
        error: 'denied',
        revocationSeq: 1,
        windows: [],
        maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 },
      },
    )
    expect(syncDenied.ok).toBe(false)
    expect(syncDenied.maskedView).toBeUndefined()

    const { fd: asyncFd, helperEnd: asyncPeer } = createVirtualSocketPair()
    const asyncBridge = createAsyncSocketHelperBridge(asyncFd, new MonotonicChannelSequencer(2n, 1n))
    const pSeq = new MonotonicChannelSequencer(1n, 2n)
    let pBuf: Buffer = Buffer.alloc(0)
    const seenSyncReqs: Array<Record<string, unknown>> = []
    asyncPeer.on('data', (c: Buffer) => {
      pBuf = Buffer.concat([pBuf, c])
      if (pBuf.length < ASSIST_FRAME_HEADER_SIZE) return
      const l = pBuf.readUInt32BE(14)
      if (pBuf.length < ASSIST_FRAME_HEADER_SIZE + l) return
      pSeq.acceptHeader(pBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
      const msg = JSON.parse(pBuf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + l).toString('utf8')) as Record<string, unknown>
      pBuf = pBuf.subarray(ASSIST_FRAME_HEADER_SIZE + l)
      seenSyncReqs.push(msg)
      asyncPeer.write(pSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({
        ok: false,
        error: 'denied',
        revocationSeq: 1,
        windows: [],
        maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 },
      }), 'utf8')))
    })
    const errObs = await asyncBridge.observeApp(1, { imageLimits: { maxCropBytes: 1024, maxCropPixels: 1024 } })
    expect(errObs.ok).toBe(false)
    expect(errObs.maskedView).toBeUndefined()
    expect(seenSyncReqs[0]?.imageLimits).toEqual({ maxCropBytes: 1024, maxCropPixels: 1024 })
    asyncBridge.close()
  })

  it('rejects malformed candidates, scope/sequence drift, budget overflows, unauthorized store access, and tampered HTTP image variants with zero files written on refusal', async () => {
    /* 1. Direct unit guards on parseHelperMaskedView, parseStrictPngBase64, sanitizeObserveImageLimits. */
    expect(sanitizeObserveImageLimits(undefined)).toBeUndefined()
    expect(sanitizeObserveImageLimits({ maxCropBytes: 0, maxCropPixels: 10 })).toBeUndefined()
    expect(sanitizeObserveImageLimits({ maxCropBytes: 10, maxCropPixels: 1.5 })).toBeUndefined()
    expect(sanitizeObserveImageLimits({ maxCropBytes: 100, maxCropPixels: 200 })).toEqual({ maxCropBytes: 100, maxCropPixels: 200 })

    expect(parseHelperMaskedView(null)).toBeUndefined()
    expect(parseHelperMaskedView([])).toBeUndefined()
    expect(parseHelperMaskedView({
      windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64, extraKey: true,
    })).toBeUndefined()
    expect(parseHelperMaskedView({
      windowIndex: -1, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64,
    })).toBeUndefined()
    expect(parseHelperMaskedView({
      windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64,
    })).toBeDefined()

    expect(parseStrictPngBase64('', 1, 1, 1024)).toBeUndefined()
    expect(parseStrictPngBase64(Buffer.from('short').toString('base64'), 1, 1, 1024)).toBeUndefined()
    expect(parseStrictPngBase64('not!valid!base64', 1, 1, 1024)).toBeUndefined()
    expect(parseStrictPngBase64(SYNTHETIC_PNG_1X1_B64, 1, 1, 10)).toBeUndefined() // exceeds maxBytes
    expect(parseStrictPngBase64(SYNTHETIC_PNG_1X1_B64, 2, 1, 1024)).toBeUndefined() // IHDR width mismatch
    expect(parseStrictPngBase64(Buffer.from('not-a-png-header-at-all-00000000').toString('base64'), 1, 1, 1024)).toBeUndefined()
    const badChunk = Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64')
    badChunk.write('XXXX', 12, 'ascii')
    expect(parseStrictPngBase64(badChunk.toString('base64'), 1, 1, 1024)).toBeUndefined()
    expect(parseStrictPngBase64(SYNTHETIC_PNG_1X1_B64, 1, 1, 1024)).toBeInstanceOf(Buffer)

    /* 2. Negative candidate refusals write ZERO files to attachments/ and continue cleanly in text-only! */
    const corruptedPng = Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64')
    corruptedPng.fill(0xff, 33) // valid PNG+IHDR header, corrupted IDAT body -> sharp decode fails
    const negativeCases = [
      { id: 'seq-mismatch', maskedView: { windowIndex: 0, revocationSeq: 99, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 } },
      { id: 'missing-window', maskedView: { windowIndex: 7, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 } },
      { id: 'forged-dims', maskedView: { windowIndex: 0, revocationSeq: 1, width: 99, height: 99, pngBase64: SYNTHETIC_PNG_1X1_B64 } },
      { id: 'corrupt-body', maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: corruptedPng.toString('base64') } },
      { id: 'oversized-pixels', maskedView: { windowIndex: 0, revocationSeq: 1, width: 2, height: 2, pngBase64: SYNTHETIC_PNG_2X2_B64 }, maxCropPixels: 2 },
    ] as const

    const server = await startMockServer(() => textEvents('Text fallback succeeded.'))
    for (const nc of negativeCases) {
      const home = await makeTempHome()
      const policy = resolveAssistPolicyConfig({
        guideEnabled: true,
        imageAssistEnabled: true,
        ...('maxCropPixels' in nc ? { maxCropPixels: nc.maxCropPixels } : {}),
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: server.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const taskText = `Negative case ${nc.id}`
      const res = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `sess-neg-${nc.id}`,
        policy,
        ticket: {
          ticketId: `t-neg-${nc.id}`,
          issuedAtMs: Date.now(),
          taskText,
          taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
          targetPid: 4242,
          targetStartTimeMs: 1000,
          targetBundleId: 'dev.octopus.fixture',
          targetSigningTeam: 'TEAM123',
          targetVersion: '1.0',
          appDisplayName: 'Fixture',
          mode: 'guide',
          imagePolicy: 'masked',
          route: deriveVerifiedRoute(policy, {}).route,
          observerHealthy: true,
          channelAuthDigest: 'digest',
        },
        helper: {
          async observeApp() {
            return {
              ok: true,
              revocationSeq: 1,
              secureReadsAttempted: 0,
              windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/a.txt', controls: [] }],
              maskedView: nc.maskedView,
            }
          },
          async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
      })
      expect(res.ok, nc.id).toBe(true)
      const body = server.capturedBodies.at(-1) ?? ''
      expect(extractInlineImages(body), nc.id).toEqual([])
      const homeFiles = await readdir(home, { recursive: true })
      expect(homeFiles.filter(f => f.includes('attachments')), nc.id).toEqual([])
    }

    /* 3. ScopedAssistAttachmentStore refuses direct writes, unlogged refs, byte tampering, and unchecked re-encoding;
       createLocalAssistAttachmentPort refuses inline budget exhaustion before touching disk;
       createPreDispatchGuard rejects tampered media_type or unlogged bytes. */
    const home3 = await makeTempHome()
    const ctx = new Context()
    await ctx.plugin(LocalAttachmentStore, { dshHome: home3 })
    try {
      if (!(ctx.attachments instanceof LocalAttachmentStore)) {
        throw new Error('expected LocalAttachmentStore')
      }
      const store = ctx.attachments
      const model: DeepSeekCatalogModel = { id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'], maxTokens: 4096 }
      const tightPort = createLocalAssistAttachmentPort(store, model, {
        maxImagesPerRequest: 1,
        maxInlineRequestImageBytes: 10,
      }, home3)
      if (tightPort.publishVerifiedMaskedPng === undefined) {
        throw new Error('expected publishVerifiedMaskedPng')
      }
      const budgetRejected = await tightPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 1,
        height: 1,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(budgetRejected.status).toBe('rejected')
      expect((await readdir(home3, { recursive: true })).filter(f => f.includes('attachments'))).toEqual([])

      const okPort = createLocalAssistAttachmentPort(store, model, {
        maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
        maxInlineRequestImageBytes: DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
      }, home3)
      if (okPort.publishVerifiedMaskedPng === undefined) {
        throw new Error('expected publishVerifiedMaskedPng')
      }
      const committed = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 1,
        height: 1,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(committed.status).toBe('committed')
      if (committed.status !== 'committed') throw new Error('expected committed')

      /* Direct defensive branches on createLocalAssistAttachmentPort & ScopedAssistAttachmentStore:
         revoked before prep, decoded dim mismatch, normalized byte growth exceeding maxCropBytes,
         route target overflow, revoked before commit, readback mismatch, and PNG/JPEG readImageRequest. */
      const revokedPre = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 1,
        height: 1,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => false,
      })
      expect(revokedPre).toEqual({ status: 'rejected', reason: 'grant revoked before image preparation' })

      const dimMismatch = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 2,
        height: 2,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(dimMismatch).toEqual({ status: 'rejected', reason: 'decoded PNG dimensions do not match candidate metadata' })

      const normalizedTooLarge = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_32X32_1BIT_B64, 'base64'),
        width: 32,
        height: 32,
        maxCropPixels: 4_096,
        maxCropBytes: 120,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(normalizedTooLarge).toEqual({ status: 'rejected', reason: 'normalized masked image exceeds crop caps' })

      const tinyTargetPort = createLocalAssistAttachmentPort(
        store,
        {
          id: ASSIST_APPROVED_MODEL_ID,
          inputModalities: ['text', 'image'] as const,
          maxTokens: 4096,
          imagePixelBudget: 1,
        },
        {
          maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
          maxInlineRequestImageBytes: DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
        },
        home3,
      )
      if (tinyTargetPort.publishVerifiedMaskedPng === undefined) {
        throw new Error('expected publishVerifiedMaskedPng')
      }
      const routeTargetOverflow = await tinyTargetPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_2X2_CLEAN_B64, 'base64'),
        width: 2,
        height: 2,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(routeTargetOverflow).toEqual({
        status: 'rejected',
        reason: 'normalized masked image does not fit route target unchanged',
      })

      let activeChecks = 0
      const revokedMid = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_2X2_CLEAN_B64, 'base64'),
        width: 2,
        height: 2,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => {
          activeChecks += 1
          return activeChecks === 1
        },
      })
      expect(revokedMid).toEqual({ status: 'rejected', reason: 'grant revoked before attachment commit' })

      const readSpy = vi.spyOn(store, 'readImage').mockResolvedValueOnce({
        ref: committed.ref,
        data: Buffer.from('tampered-readback'),
      })
      const readbackMismatch = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_1',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 1,
        height: 1,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      readSpy.mockRestore()
      expect(readbackMismatch).toEqual({
        status: 'rejected',
        reason: 'committed attachment readback verification mismatch',
      })

      const committedPng = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_2',
        windowRef: 'win_0_r2',
        targetRevision: 2,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_2X2_CLEAN_B64, 'base64'),
        width: 2,
        height: 2,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(committedPng.status).toBe('committed')
      const committedJpeg = await okPort.publishVerifiedMaskedPng({
        sessionId: 's',
        observationId: 'obs_3',
        windowRef: 'win_0_r3',
        targetRevision: 3,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_32X32_1BIT_B64, 'base64'),
        width: 32,
        height: 32,
        maxCropPixels: 4_096,
        maxCropBytes: 2_048,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
      })
      expect(committedJpeg.status).toBe('committed')

      let authRecord: { readonly ref: ImageAttachmentRef; readonly base64: string } | undefined
      const scoped = createScopedAssistAttachmentStore(store, async () => authRecord)
      try {
        await expect(scoped.store.validateImage({ data: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'), mediaType: 'image/png' }))
          .rejects.toThrow(/disabled/)
        await expect(scoped.store.saveImage({ data: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'), mediaType: 'image/png' }))
          .rejects.toThrow(/disabled/)
        await expect(scoped.store.readImage(committed.ref)).rejects.toThrow(/unauthorized or unlogged/i)

        authRecord = { ref: committed.ref, base64: 'AAAA' } // mismatched authorized base64
        await expect(scoped.store.readImage(committed.ref)).rejects.toThrow(/do not match/)

        authRecord = { ref: committed.ref, base64: committed.normalizedBase64 }
        await expect(scoped.store.readImageRequest(committed.ref, { width: 1, height: 1, maxBytes: 1 }))
          .rejects.toThrow(/unchecked re-encoding/)
        if (committedPng.status === 'committed') {
          authRecord = { ref: committedPng.ref, base64: committedPng.normalizedBase64 }
          const pngReq = await scoped.store.readImageRequest(committedPng.ref, { width: 16, height: 16, maxBytes: 4096 })
          expect(pngReq.hasAlpha).toBe(true)
        }
        if (committedJpeg.status === 'committed') {
          authRecord = { ref: committedJpeg.ref, base64: committedJpeg.normalizedBase64 }
          const jpegReq = await scoped.store.readImageRequest(committedJpeg.ref, { width: 64, height: 64, maxBytes: 4096 })
          expect(jpegReq.hasAlpha).toBe(false)
        }
      } finally {
        await scoped.dispose()
      }

      /* Verify createPreDispatchGuard rejects tampered media_type even when base64 bytes match! */
      const writer = await AssistActionsWriter.open(join(home3, 'guard-media.sqlite'), 100)
      try {
        const pol = resolveAssistPolicyConfig({
          guideEnabled: true,
          imageAssistEnabled: true,
          approvedRoutes: [{
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            endpointUrl: server.endpointUrl,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            allowLoopbackHttp: true,
          }],
        })
        const rt = new DesktopAssistRuntime(pol, {
          async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
          async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
          async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
        }, writer, okPort)
        const taskText = 'Verify variant guard'
        rt.consumeTicketForAgentSetup({
          ticketId: 't-variant-guard',
          issuedAtMs: Date.now(),
          taskText,
          taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
          targetPid: 4242,
          targetStartTimeMs: 1000,
          targetBundleId: 'dev.octopus.fixture',
          targetSigningTeam: 'TEAM123',
          targetVersion: '1.0',
          appDisplayName: 'Fixture',
          mode: 'guide',
          imagePolicy: 'masked',
          route: deriveVerifiedRoute(pol, {}).route,
          observerHealthy: true,
          channelAuthDigest: 'digest',
        }, 'agent-vg', 'sess-vg').commit()
        expect(rt.confirmLoggedMaskedView({
          ref: committed.ref,
          normalizedBase64: committed.normalizedBase64,
          windowRef: 'win_0_r1',
          targetRevision: 1,
          revocationSeq: 1,
          generation: rt.getGrantGeneration(),
        })).toBe(true)

        const guard = rt.createPreDispatchGuard(ANON_UUID, { expectedApiKey: API_KEY, expectedTaskText: taskText })
        const makePayload = (mediaType: string, data: string): string => JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          stream: true,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: taskText },
              { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
            ],
          }],
          tools: [
            {
              name: 'observe_app',
              description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
              input_schema: { type: 'object', properties: {} },
            },
            {
              name: 'point_to_control',
              description: 'Point to a control by opaque controlRef to guide the user.',
              input_schema: {
                type: 'object',
                properties: { controlRef: { type: 'string' }, instruction: { type: 'string' } },
                required: ['controlRef', 'instruction'],
              },
            },
          ],
        })
        const headers = {
          'content-type': 'application/json',
          'accept': 'text/event-stream',
          'anthropic-version': '2023-06-01',
          'x-api-key': API_KEY,
          'x-deepseek-harness-user-id': ANON_UUID,
          'x-deepseek-harness-session-id': 'sess-vg',
          'user-agent': 'test',
        }
        expect(() => {
          guard({
            url: server.endpointUrl, method: 'POST', headers,
            provider: ASSIST_APPROVED_PROVIDER_ID, model: ASSIST_APPROVED_MODEL_ID, sessionId: 'sess-vg', attempt: 1,
            payload: makePayload(committed.ref.mediaType, committed.normalizedBase64),
          })
        }).not.toThrow()
        expect(() => {
          guard({
            url: server.endpointUrl, method: 'POST', headers,
            provider: ASSIST_APPROVED_PROVIDER_ID, model: ASSIST_APPROVED_MODEL_ID, sessionId: 'sess-vg', attempt: 1,
            payload: makePayload('image/png', committed.normalizedBase64), // wrong media_type!
          })
        }).toThrow(LlmError)
        /* Foreign attachmentId and mismatched metadata lookups must fail cleanly. */
        expect(rt.getAuthorizedImage({
          attachmentId: AttachmentId('sha256:' + '0'.repeat(64)),
          mediaType: 'image/webp',
          width: 1,
          height: 1,
          bytes: 44,
        })).toBeUndefined()
        expect(rt.getAuthorizedImage({
          ...committed.ref,
          width: committed.ref.width + 1,
        })).toBeUndefined()
        /* Direct coordinator refusal & occurrence-accounting paths: unlogged ref, flushed dedup, and orphan recording. */
        let allowAuthorize = false
        let durableCount = 0
        const recordedOrphans: string[] = []
        const coord = createAssistSessionImageCoordinator(
          store,
          {
            recordDurableLoggedMaskedView: () => { durableCount += 1 },
            authorizeLoggedImageForActiveDispatch: ref => (
              allowAuthorize && ref.attachmentId === committed.ref.attachmentId
                ? {
                  ref: committed.ref,
                  base64: committed.normalizedBase64,
                  windowRef: 'win_0_r1',
                  targetRevision: 1,
                  revocationSeq: 1,
                }
                : undefined
            ),
            recordOrphanMaskedView: (id) => { recordedOrphans.push(id) },
          },
          async () => {},
        )
        try {
          /* Unstaged / unauthorized ref rejected. */
          await expect(coord.store.readImage(committed.ref)).rejects.toThrow(/unauthorized or unlogged/i)
          /* Unstaged markLoggedAttachment is a safe no-op. */
          coord.markLoggedAttachment(String(committed.ref.attachmentId))
          /* Two duplicate staged occurrences -> both flushed -> durableCount === 2 and zero false orphans. */
          const pendingOcc = {
            ref: committed.ref,
            normalizedBase64: committed.normalizedBase64,
            windowRef: 'win_0_r1',
            targetRevision: 1,
            revocationSeq: 1,
            generation: 1,
          }
          coord.stagePending(pendingOcc)
          coord.stagePending(pendingOcc)
          coord.markLoggedAttachment(String(committed.ref.attachmentId))
          coord.markLoggedAttachment(String(committed.ref.attachmentId))
          coord.markFlushedLoggedOccurrences()
          expect(durableCount).toBe(2)
          /* A 3rd staged duplicate of an already-flushed ID is NOT falsely reported as an orphan. */
          coord.stagePending(pendingOcc)
          coord.recordRemainingOrphans()
          expect(recordedOrphans).toEqual([])
          /* A distinct unlogged staged ID IS reported as an orphan on teardown. */
          if (committedPng.status === 'committed') {
            coord.stagePending({
              ref: committedPng.ref,
              normalizedBase64: committedPng.normalizedBase64,
              windowRef: 'win_0_r2',
              targetRevision: 2,
              revocationSeq: 1,
              generation: 1,
            })
            coord.recordRemainingOrphans()
            expect(recordedOrphans).toEqual([String(committedPng.ref.attachmentId)])
          }
          /* Authorized lookup serves bytes cleanly. */
          allowAuthorize = true
          const authorizedRead = await coord.store.readImage(committed.ref)
          expect(Buffer.from(authorizedRead.data).toString('base64')).toBe(committed.normalizedBase64)
        } finally {
          await coord.dispose()
        }

        /* attachMaskedView rejection, mid-publish revocation, and revoked confirmLoggedMaskedView paths. */
        const badAttach = await rt.attachMaskedView({
          observationId: 'obs_bad',
          pngBytes: Buffer.from('not-a-valid-png'),
          width: 1,
          height: 1,
          maskedVerified: true,
          expectedGeneration: rt.getGrantGeneration(),
          logReference: async () => {},
        })
        expect(badAttach.stored).toBe(false)
        const revokeDuringLog = await rt.attachMaskedView({
          observationId: 'obs_rev_log',
          pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
          width: 1,
          height: 1,
          maskedVerified: true,
          expectedGeneration: rt.getGrantGeneration(),
          logReference: async () => {
            rt.revokeAndPause(2, true)
          },
        })
        expect(revokeDuringLog.stored).toBe(false)
        expect(revokeDuringLog.reason).toMatch(/revoked during session reference logging/)
        expect(rt.confirmLoggedMaskedView({
          ref: committed.ref,
          normalizedBase64: committed.normalizedBase64,
          windowRef: 'win_0_r1',
          targetRevision: 1,
          revocationSeq: 1,
          generation: rt.getGrantGeneration(),
        })).toBe(false)
      } finally {
        writer.close()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('records orphans without deleting shared objects on flush failure before dispatch and retains logged images when cancelled mid-session', async () => {
    const home = await makeTempHome()
    const server = await startMockServer(() => textEvents('Must not dispatch when flush fails.'))
    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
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
    const taskText = 'Verify flush failure and cancellation retention.'

    /* 1. Flush failure BEFORE image authorization: 0 HTTP calls, object preserved on disk, orphan ID recorded privately! */
    let rtFlushFail: DesktopAssistRuntime | undefined
    const resFlushFail = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-img-flush-fail',
      policy,
      ticket: {
        ticketId: 't-img-flush-fail',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'masked',
        route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() {
          fsFault.failFlushReaddir = true
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/a.txt', controls: [] }],
            maskedView: {
              windowIndex: 0,
              revocationSeq: 1,
              width: 1,
              height: 1,
              pngBase64: SYNTHETIC_PNG_1X1_B64,
            },
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtFlushFail = r },
    })
    fsFault.failFlushReaddir = false
    expect(resFlushFail.ok).toBe(false)
    expect(server.capturedBodies).toHaveLength(0)
    const orphanIds = rtFlushFail?.getOrphanAttachmentIds() ?? []
    expect(orphanIds).toHaveLength(1)
    const orphanId = orphanIds[0]
    if (orphanId === undefined) throw new Error('expected orphan attachment id')
    const sha = orphanId.slice('sha256:'.length)
    /* Content-addressed shared object was NOT deleted! */
    const orphanDiskBytes = await readFile(join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha))
    expect(orphanDiskBytes.length).toBeGreaterThan(0)

    /* 2. Cancellation AFTER image #1 was durably logged & dispatched: logged object is retained and zero extra HTTP requests! */
    let rtCancel: DesktopAssistRuntime | undefined
    const cancelServer = await startMockServer((body, idx) => {
      if (idx === 1) {
        const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
        return toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Cancel here' }, 'toolu_cancel_1')
      }
      return textEvents('Must never send turn 2 after cancel.')
    })
    const cancelPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: cancelServer.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const resCancel = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-img-cancel-retain',
      policy: cancelPolicy,
      ticket: {
        ticketId: 't-img-cancel-retain',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'masked',
        route: deriveVerifiedRoute(cancelPolicy, {}).route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() {
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 0,
              title: 'W',
              document: 'file:///tmp/a.txt',
              controls: [{
                windowIndex: 0,
                role: 'AXButton',
                identifier: 'btn-1',
                staticLabel: 'Btn',
                enabled: true,
                focused: false,
                editable: false,
                isEmpty: false,
              }],
            }],
            maskedView: {
              windowIndex: 0,
              revocationSeq: 1,
              width: 2,
              height: 2,
              pngBase64: SYNTHETIC_PNG_2X2_B64,
            },
          }
        },
        async pointToControl() {
          rtCancel?.revokeAndTerminate({ markTeardownConfirmed: false })
          return { ok: false, fallbackToText: true, detail: 'cancelled' }
        },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtCancel = r },
    })
    expect(resCancel.ok).toBe(false)
    expect(resCancel.outcome).toBe('aborted')
    expect(cancelServer.capturedBodies).toHaveLength(1)
    expect(extractInlineImages(cancelServer.capturedBodies[0] ?? '')).toHaveLength(1)
    expect(rtCancel?.getOrphanAttachmentIds()).toEqual([])

    /* Verify logged image object is still intact in LocalAttachmentStore after cancellation. */
    const checkCtx = new Context()
    await checkCtx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
    await checkCtx.plugin(LocalAttachmentStore, { dshHome: home })
    try {
      const h = await checkCtx.sessionPersistence.open(SessionId('sess-img-cancel-retain'), 'read')
      try {
        const loaded = await h.read()
        const imgBlock = loaded.events
          .filter(e => e.type === 'user/message')
          .flatMap(e => e.data.content)
          .find(b => b.type === 'image')
        expect(imgBlock?.type).toBe('image')
        if (imgBlock?.type === 'image') {
          const saved = await checkCtx.attachments.readImage(imgBlock.attachment)
          expect(saved.data.byteLength).toBeGreaterThan(0)
        }
      } finally {
        await h.close()
      }
    } finally {
      await checkCtx.fiber.dispose()
    }

    /* Direct DeepSeekAdapter without resolveAttachments refuses inline image before HTTP (regression check). */
    const adapterNoStore = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `http://127.0.0.1:${new URL(cancelServer.endpointUrl).port}/anthropic`,
        models: [{ id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': API_KEY } }),
      resolveUserId: () => ANON_UUID as AnonymousUserId,
      prepareExtensions: () => Promise.resolve({ fields: {}, accept: () => Promise.resolve() }),
      inlineImagesOnly: true,
      beforeDispatch: () => {},
    })
    await expect(async () => {
      for await (const _chunk of adapterNoStore.stream({
        provider: ASSIST_APPROVED_PROVIDER_ID,
        model: ASSIST_APPROVED_MODEL_ID,
        sessionId: SessionId('sess-no-store'),
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{
            type: 'image',
            attachment: {
              attachmentId: AttachmentId(orphanId),
              mediaType: 'image/webp',
              width: 1,
              height: 1,
              bytes: orphanDiskBytes.length,
            },
          }],
        })],
      })) { /* consume */ }
    }).rejects.toThrow(/attachment service/)

    /* 3. Take over -> Resume produces a fresh masked-view crop on the resumed turn (resumedObs.pendingMaskedView)! */
    let rtResumeImg: DesktopAssistRuntime | undefined
    let resumeObsCalls = 0
    const resumeServer = await startMockServer((_body, idx) => {
      if (idx === 1) {
        rtResumeImg?.revokeAndPause(2, true)
        setTimeout(() => { rtResumeImg?.resumeFromNative(3) }, 25)
        return new Promise((resolveTurn) => {
          setTimeout(() => { resolveTurn(textEvents('Aborted before resume')) }, 80)
        })
      }
      return textEvents('Resumed turn verified masked crop 2.')
    })
    const resumePolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: resumeServer.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const resResumeImg = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-img-resume-crop',
      policy: resumePolicy,
      ticket: {
        ticketId: 't-img-resume-crop',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'masked',
        route: deriveVerifiedRoute(resumePolicy, {}).route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() {
          resumeObsCalls += 1
          const isFirst = resumeObsCalls === 1
          return {
            ok: true,
            revocationSeq: isFirst ? 1 : 3,
            secureReadsAttempted: 0,
            windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/a.txt', controls: [] }],
            maskedView: {
              windowIndex: 0,
              revocationSeq: isFirst ? 1 : 3,
              width: isFirst ? 1 : 2,
              height: isFirst ? 1 : 2,
              pngBase64: isFirst ? SYNTHETIC_PNG_1X1_B64 : SYNTHETIC_PNG_2X2_B64,
            },
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtResumeImg = r },
    })
    expect(resResumeImg.ok).toBe(true)
    expect(resResumeImg.outcome).toBe('completed')
    expect(resumeObsCalls).toBe(2)
    expect(resumeServer.capturedBodies).toHaveLength(2)
    expect(extractInlineImages(resumeServer.capturedBodies[1] ?? '')).toHaveLength(2)
    expect(rtResumeImg?.getOrphanAttachmentIds()).toEqual([])
  })

  it('prevents stale text logging after takeover/resume during async normalization, reauthorizes logged images across pause-after-log/tool-pause/cancel-after-log, counts duplicate occurrences, and requires explicit integer 0 secureReadsAttempted (Audit50 items 1, 3, 4, 5)', async () => {
    const home = await makeTempHome()

    /* --- Audit50 Item 1: Takeover + coalesced/delayed Resume or Stop during async image normalization
           MUST discard STALE observation text & controls and require FRESH observation before logging/HTTP! --- */
    for (const timing of ['coalesced', 'delayed', 'stop'] as const) {
      let rtItem1: DesktopAssistRuntime | undefined
      let obsCalls = 0
      const srv1 = await startMockServer(() => textEvents(`Fresh ${timing} completed.`))
      const pol1 = resolveAssistPolicyConfig({
        guideEnabled: true,
        imageAssistEnabled: true,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: srv1.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const taskText1 = `Audit50 item1 ${timing}`
      const res1 = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `sess-a50-item1-${timing}`,
        policy: pol1,
        ticket: {
          ticketId: `t-a50-item1-${timing}`,
          issuedAtMs: Date.now(),
          taskText: taskText1,
          taskTextDigest: createHash('sha256').update(taskText1, 'utf8').digest('hex'),
          targetPid: 4242,
          targetStartTimeMs: 1000,
          targetBundleId: 'dev.octopus.fixture',
          targetSigningTeam: 'TEAM123',
          targetVersion: '1.0',
          appDisplayName: 'Fixture',
          mode: 'guide',
          imagePolicy: 'masked',
          route: deriveVerifiedRoute(pol1, {}).route,
          observerHealthy: true,
          channelAuthDigest: 'digest',
        },
        helper: {
          async observeApp() {
            obsCalls += 1
            if (obsCalls === 1) {
              /* Trigger revocation during async sharp/normalization of this observation! */
              setTimeout(() => {
                if (timing === 'stop') {
                  rtItem1?.revokeAndTerminate({ markTeardownConfirmed: false })
                } else {
                  rtItem1?.revokeAndPause(2, true)
                  if (timing === 'coalesced') {
                    rtItem1?.resumeFromNative(3)
                  } else {
                    setTimeout(() => { rtItem1?.resumeFromNative(3) }, 35)
                  }
                }
              }, 0)
              return {
                ok: true,
                revocationSeq: 1,
                secureReadsAttempted: 0,
                windows: [{
                  windowIndex: 0,
                  title: 'STALE_WINDOW',
                  document: 'file:///tmp/stale.txt',
                  controls: [{
                    windowIndex: 0,
                    role: 'AXButton',
                    identifier: 'stale-btn',
                    staticLabel: 'STALE_LABEL_MUST_NOT_LEAK',
                    enabled: true,
                    focused: false,
                    editable: false,
                    isEmpty: false,
                  }],
                }],
                maskedView: {
                  windowIndex: 0,
                  revocationSeq: 1,
                  width: 32,
                  height: 32,
                  pngBase64: SYNTHETIC_PNG_32X32_1BIT_B64,
                },
              }
            }
            return {
              ok: true,
              revocationSeq: 3,
              secureReadsAttempted: 0,
              windows: [{
                windowIndex: 0,
                title: 'FRESH_WINDOW',
                document: 'file:///tmp/fresh.txt',
                controls: [{
                  windowIndex: 0,
                  role: 'AXButton',
                  identifier: 'fresh-btn',
                  staticLabel: 'FRESH_LABEL_ONLY',
                  enabled: true,
                  focused: false,
                  editable: false,
                  isEmpty: false,
                }],
              }],
              maskedView: {
                windowIndex: 0,
                revocationSeq: 3,
                width: 1,
                height: 1,
                pngBase64: SYNTHETIC_PNG_1X1_B64,
              },
            }
          },
          async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
        onRuntimeReady: (r) => { rtItem1 = r },
      })
      if (timing === 'stop') {
        expect(res1.ok, timing).toBe(false)
        expect(srv1.capturedBodies, timing).toHaveLength(0)
      } else {
        expect(res1.ok, timing).toBe(true)
        expect(obsCalls, timing).toBe(2)
        expect(srv1.capturedBodies, timing).toHaveLength(1)
        expect(srv1.capturedBodies[0], timing).toContain('FRESH_LABEL_ONLY')
        expect(srv1.capturedBodies[0], timing).not.toContain('STALE_LABEL_MUST_NOT_LEAK')
        expect(extractInlineImages(srv1.capturedBodies[0] ?? ''), timing).toHaveLength(1)
      }
      /* Verify STALE text was NEVER even appended to the durable session log! */
      const checkCtx1 = new Context()
      await checkCtx1.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
      try {
        const h1 = await checkCtx1.sessionPersistence.open(SessionId(`sess-a50-item1-${timing}`), 'read')
        try {
          const loaded1 = await h1.read()
          expect(JSON.stringify(loaded1.events), timing).not.toContain('STALE_LABEL_MUST_NOT_LEAK')
        } finally {
          await h1.close()
        }
      } finally {
        await checkCtx1.fiber.dispose()
      }
    }

    /* --- Audit50 Item 3: Pause right after durable image log (initial user/message AND tool/result)
           reauthorizes compatible logged history cleanly on Resume + fresh observation with zero false orphans;
           cancel-after-log retains image with zero false orphans. --- */
    for (const pauseMode of ['pause-after-log', 'tool-pause', 'cancel-after-log'] as const) {
      let rtItem3: DesktopAssistRuntime | undefined
      let obs3 = 0
      let triggeredPause3 = false
      const srv3 = await startMockServer((body, idx) => {
        if (pauseMode === 'tool-pause' && idx === 1) {
          const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
          return toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Step 1' }, 'toolu_a50_p1')
        }
        if (pauseMode === 'tool-pause' && idx === 2) {
          return toolUseEvents('observe_app', {}, 'toolu_a50_obs2')
        }
        return textEvents(`Completed ${pauseMode}`)
      })
      const pol3 = resolveAssistPolicyConfig({
        guideEnabled: true,
        imageAssistEnabled: true,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: srv3.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const taskText3 = `Audit50 item3 ${pauseMode}`
      const res3 = await runSealedAssistWorkerSession({
        dshHome: home,
        sessionId: `sess-a50-item3-${pauseMode}`,
        policy: pol3,
        ticket: {
          ticketId: `t-a50-item3-${pauseMode}`,
          issuedAtMs: Date.now(),
          taskText: taskText3,
          taskTextDigest: createHash('sha256').update(taskText3, 'utf8').digest('hex'),
          targetPid: 4242,
          targetStartTimeMs: 1000,
          targetBundleId: 'dev.octopus.fixture',
          targetSigningTeam: 'TEAM123',
          targetVersion: '1.0',
          appDisplayName: 'Fixture',
          mode: 'guide',
          imagePolicy: 'masked',
          route: deriveVerifiedRoute(pol3, {}).route,
          observerHealthy: true,
          channelAuthDigest: 'digest',
        },
        helper: {
          async observeApp() {
            obs3 += 1
            const revSeq = obs3 === 1 ? 1 : (obs3 === 2 && pauseMode === 'tool-pause' ? 1 : 3)
            return {
              ok: true,
              revocationSeq: revSeq,
              secureReadsAttempted: 0,
              windows: [{
                windowIndex: 0,
                title: `Win ${String(obs3)}`,
                document: 'file:///tmp/item3.txt',
                controls: [{
                  windowIndex: 0,
                  role: 'AXButton',
                  identifier: `btn-${String(obs3)}`,
                  staticLabel: `Btn ${String(obs3)}`,
                  enabled: true,
                  focused: false,
                  editable: false,
                  isEmpty: false,
                }],
              }],
              maskedView: {
                windowIndex: 0,
                revocationSeq: revSeq,
                width: obs3 % 2 === 1 ? 1 : 2,
                height: obs3 % 2 === 1 ? 1 : 2,
                pngBase64: obs3 % 2 === 1 ? SYNTHETIC_PNG_1X1_B64 : SYNTHETIC_PNG_2X2_B64,
              },
            }
          },
          async pointToControl() {
            rtItem3?.grantNativeNext()
            return { ok: true, fallbackToText: false, detail: 'pointed' }
          },
          async proposeEdit() { throw new Error('unexpected edit') },
        },
        onRuntimeReady: (r) => {
          rtItem3 = r
          const origAuth = r.authorizeLoggedImageForActiveDispatch.bind(r)
          r.authorizeLoggedImageForActiveDispatch = (ref) => {
            if (!triggeredPause3 && (pauseMode !== 'tool-pause' || obs3 === 2)) {
              triggeredPause3 = true
              if (pauseMode === 'cancel-after-log') {
                r.revokeAndTerminate({ markTeardownConfirmed: false })
              } else {
                r.revokeAndPause(2, true)
                setTimeout(() => { r.resumeFromNative(3) }, 20)
              }
            }
            return origAuth(ref)
          }
        },
      })
      if (pauseMode === 'cancel-after-log') {
        expect(res3.ok, pauseMode).toBe(false)
        expect(srv3.capturedBodies, pauseMode).toHaveLength(0)
        expect(rtItem3?.getOrphanAttachmentIds(), pauseMode).toEqual([])
      } else {
        expect(res3.ok, pauseMode).toBe(true)
        expect(res3.outcome, pauseMode).toBe('completed')
        expect(rtItem3?.getOrphanAttachmentIds(), pauseMode).toEqual([])
        const lastBody = srv3.capturedBodies.at(-1) ?? ''
        expect(extractInlineImages(lastBody).length, pauseMode).toBe(pauseMode === 'tool-pause' ? 3 : 2)
      }
    }

    /* --- Audit50 Item 4: Duplicate identical crops charge EVERY occurrence against inline budgets
           and produce ZERO false orphans! --- */
    let rtDup: DesktopAssistRuntime | undefined
    let obsDup = 0
    const srvDup = await startMockServer((body, idx) => {
      if (idx === 1) {
        const ref = /\bctrl_[0-9a-f]{12}\b/.exec(body)?.[0] ?? 'ctrl_missing'
        return toolUseEvents('point_to_control', { controlRef: ref, instruction: 'Dup step 1' }, 'toolu_dup_p1')
      }
      if (idx === 2) return toolUseEvents('observe_app', {}, 'toolu_dup_obs2')
      return textEvents('Duplicate crops completed.')
    })
    const polDup = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: srvDup.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const taskDup = 'Audit50 item4 duplicate identical crops'
    const resDup = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-a50-item4-dup',
      policy: polDup,
      ticket: {
        ticketId: 't-a50-item4-dup',
        issuedAtMs: Date.now(),
        taskText: taskDup,
        taskTextDigest: createHash('sha256').update(taskDup, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'masked',
        route: deriveVerifiedRoute(polDup, {}).route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() {
          obsDup += 1
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 0,
              title: 'Same Window',
              document: 'file:///tmp/dup.txt',
              controls: [{
                windowIndex: 0,
                role: 'AXButton',
                identifier: 'same-btn',
                staticLabel: 'Same',
                enabled: true,
                focused: false,
                editable: false,
                isEmpty: false,
              }],
            }],
            maskedView: {
              windowIndex: 0,
              revocationSeq: 1,
              width: 1,
              height: 1,
              pngBase64: SYNTHETIC_PNG_1X1_B64,
            },
          }
        },
        async pointToControl() {
          rtDup?.grantNativeNext()
          return { ok: true, fallbackToText: false, detail: 'pointed' }
        },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtDup = r },
    })
    expect(resDup.ok).toBe(true)
    expect(obsDup).toBe(2)
    expect(rtDup?.getOrphanAttachmentIds()).toEqual([])
    expect(extractInlineImages(srvDup.capturedBodies[2] ?? '')).toHaveLength(2)

    /* Verify port budget refusal after two identical occurrences exhaust tight count/byte ceilings! */
    const homeDupPort = await makeTempHome()
    const dupCtx = new Context()
    await dupCtx.plugin(LocalAttachmentStore, { dshHome: homeDupPort })
    const dupWriter = await AssistActionsWriter.open(join(homeDupPort, 'dup-budget.sqlite'), 100)
    try {
      if (!(dupCtx.attachments instanceof LocalAttachmentStore)) throw new Error('expected LocalAttachmentStore')
      const dupPort = createLocalAssistAttachmentPort(
        dupCtx.attachments,
        { id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'] as const, maxTokens: 4096 },
        { maxImagesPerRequest: 2, maxInlineRequestImageBytes: 140 }, // 1x1 webp b64 is 60 chars -> 2*60=120 fits, 3rd=180 overflows!
        homeDupPort,
      )
      const dupRt = new DesktopAssistRuntime(polDup, {
        async observeApp() {
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/d.txt', controls: [] }],
            maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 },
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { return { outcome: 'refused-revoked', detail: '' } },
      }, dupWriter, dupPort)
      dupRt.consumeTicketForAgentSetup({
        ticketId: 't-dup-budget',
        issuedAtMs: Date.now(),
        taskText: taskDup,
        taskTextDigest: createHash('sha256').update(taskDup, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'masked',
        route: deriveVerifiedRoute(polDup, {}).route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      }, 'agent-dup', 'sess-dup').commit()
      const o1 = await dupRt.executeObserveApp('agent-dup')
      expect(o1.status === 'observed' && o1.pendingMaskedView !== undefined).toBe(true)
      if (o1.status === 'observed' && o1.pendingMaskedView !== undefined) {
        dupRt.recordDurableLoggedMaskedView(o1.pendingMaskedView)
      }
      dupRt.grantNativeNext()
      const o2 = await dupRt.executeObserveApp('agent-dup')
      expect(o2.status === 'observed' && o2.pendingMaskedView !== undefined).toBe(true)
      if (o2.status === 'observed' && o2.pendingMaskedView !== undefined) {
        dupRt.recordDurableLoggedMaskedView(o2.pendingMaskedView)
      }
      /* 3rd occurrence MUST be refused by occurrence-level budget -> falls back cleanly to text-only! */
      dupRt.grantNativeNext()
      const o3 = await dupRt.executeObserveApp('agent-dup')
      expect(o3.status).toBe('observed')
      if (o3.status === 'observed') {
        expect(o3.pendingMaskedView).toBeUndefined()
      }
      /* Unobserved Resume MUST refuse reauthorization until a fresh observation completes under the new grant! */
      if (o1.status === 'observed' && o1.pendingMaskedView !== undefined) {
        dupRt.revokeAndPause(2, true)
        dupRt.resumeFromNative(3)
        expect(dupRt.authorizeLoggedImageForActiveDispatch(o1.pendingMaskedView.ref)).toBeUndefined()
      }
    } finally {
      dupWriter.close()
      await dupCtx.fiber.dispose()
    }

    /* --- Audit50 Item 5: Missing, string, negative, or fractional secureReadsAttempted MUST refuse
           image publication (zero files/images), while revoked ok=false replies without the field still pause! --- */
    const srv5 = await startMockServer(() => textEvents('Text-only after unverified secureReadsAttempted.'))
    for (const badSecure of [undefined, '1', -1, -0.5] as const) {
      const home5 = await makeTempHome()
      const { fd, helperEnd } = createVirtualSocketPair()
      const workerSeq = new MonotonicChannelSequencer(2n, 1n)
      const helperSeq = new MonotonicChannelSequencer(1n, 2n)
      let rx: Buffer = Buffer.alloc(0)
      helperEnd.on('data', (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk])
        while (rx.length >= ASSIST_FRAME_HEADER_SIZE) {
          const len = rx.readUInt32BE(14)
          if (rx.length < ASSIST_FRAME_HEADER_SIZE + len) return
          const meta = helperSeq.acceptHeader(rx.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const body = rx.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len)
          rx = rx.subarray(ASSIST_FRAME_HEADER_SIZE + len)
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const msg = JSON.parse(body.toString('utf8')) as Record<string, unknown>
          const reply = (obj: Record<string, unknown>): void => {
            helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8')))
          }
          if (msg.op === 'worker_ready' || msg.op === 'worker_result') reply({ ok: true })
          else if (msg.op === 'observe_app') {
            reply({
              ok: true,
              revocationSeq: 1,
              ...(badSecure === undefined ? {} : { secureReadsAttempted: badSecure }),
              windows: [{ windowIndex: 0, title: 'W', document: 'file:///tmp/sec.txt', controls: [] }],
              maskedView: { windowIndex: 0, revocationSeq: 1, width: 1, height: 1, pngBase64: SYNTHETIC_PNG_1X1_B64 },
            })
          } else if (msg.op === 'stop') reply({ ok: true, revocationSeq: 2 })
        }
      })
      const sealedPol5 = resolveAssistPolicyConfig({
        guideEnabled: true,
        imageAssistEnabled: true,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: srv5.endpointUrl,
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const code5 = await executeAssistWorkerCli({
        env: { OCTOPUS_ASSIST_SOCKET_FD: String(fd), OCTOPUS_ASSIST_SECRET_FD: '4', DSH_HOME: home5 },
        execPath: `${home5}/Fixture.app/Contents/Resources/resources/node`,
        writeStdout: () => {},
        writeStderr: () => {},
        performHandshake: () => ({
          sequencer: workerSeq,
          ticketPayload: {
            type: 'launch_ticket',
            ticketId: `t-sec-${String(badSecure)}`,
            sessionId: `sess-sec-${String(badSecure)}`,
            issuedAtMs: Date.now(),
            mode: 'guide',
            imagePolicy: 'masked',
            taskText: 'Check secureReadsAttempted gate',
            taskTextDigest: createHash('sha256').update('Check secureReadsAttempted gate', 'utf8').digest('hex'),
            targetPid: 4242,
            targetStartTimeMs: 1_700_000_000_000,
            targetBundleId: 'dev.octopus.fixture',
            targetSigningTeam: 'TEAM123',
            targetVersion: '1.0',
            appName: 'Fixture',
            observerHealthy: true,
            endpointUrl: srv5.endpointUrl,
            providerId: ASSIST_APPROVED_PROVIDER_ID,
            modelId: ASSIST_APPROVED_MODEL_ID,
            adapterId: ASSIST_APPROVED_ADAPTER_ID,
            credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
            routeDigest: deriveVerifiedRoute(sealedPol5, {}).route.routeDigest,
            channelAuthDigest: 'sec-digest',
          },
        }),
        loadSealedPolicy: () => sealedPol5,
      })
      expect(code5, String(badSecure)).toBe(0)
      expect(extractInlineImages(srv5.capturedBodies.at(-1) ?? ''), String(badSecure)).toEqual([])
      const files5 = await readdir(home5, { recursive: true })
      expect(files5.filter(f => f.includes('attachments')), String(badSecure)).toEqual([])
    }

    /* Deterministic regression: Stop arriving during the pre-resume durable flush aborts cleanly without invoking observeApp! */
    let rtStopFlush: DesktopAssistRuntime | undefined
    let stopFlushObs = 0
    let resumeFlushes = 0
    const srvStopFlush = await startMockServer(() => {
      rtStopFlush?.revokeAndPause(2, true)
      setTimeout(() => {
        fsFault.onFlushReaddir = () => {
          resumeFlushes += 1
          if (resumeFlushes === 1) {
            fsFault.onFlushReaddir = undefined
            rtStopFlush?.revokeAndTerminate({ markTeardownConfirmed: false })
          }
        }
        rtStopFlush?.resumeFromNative(3)
      }, 15)
      return new Promise((resolveTurn) => {
        setTimeout(() => { resolveTurn(textEvents('Aborted during pre-resume flush')) }, 60)
      })
    })
    const polStopFlush = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: srvStopFlush.endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const resStopFlush = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-stop-during-resume-flush',
      policy: polStopFlush,
      ticket: {
        ticketId: 't-stop-resume-flush',
        issuedAtMs: Date.now(),
        taskText: 'Check stop during pre-resume flush',
        taskTextDigest: createHash('sha256').update('Check stop during pre-resume flush', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.fixture',
        targetSigningTeam: 'TEAM123',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'text-only',
        route: deriveVerifiedRoute(polStopFlush, { preferTextOnly: true }).route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper: {
        async observeApp() {
          stopFlushObs += 1
          return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] }
        },
        async pointToControl() { return { ok: true, fallbackToText: true, detail: '' } },
        async proposeEdit() { throw new Error('unexpected edit') },
      },
      onRuntimeReady: (r) => { rtStopFlush = r },
    })
    fsFault.onFlushReaddir = undefined
    expect(resStopFlush.ok).toBe(false)
    expect(resStopFlush.outcome).toBe('aborted')
    expect(stopFlushObs).toBe(1)
  }, 20_000)

  it('reconciles durable publication journal against real session logs, handles pre-link cancellation, readback throws/mismatches, shared dedup throws, and abrupt exit recovery without deleting shared objects (Audit50 item 2)', async () => {
    const home = await makeTempHome()

    /* 1. Empty / malformed / abrupt-crash journal and report recovery edges. */
    expect(await readAssistOrphanReport(home)).toEqual([])
    expect(await reconcileAssistOrphanAttachments(home)).toEqual([])
    await writeFile(join(home, ASSIST_ORPHAN_REPORT_FILENAME), 'not-json', { mode: 0o600 })
    expect(await readAssistOrphanReport(home)).toEqual([])
    await writeFile(join(home, ASSIST_ORPHAN_REPORT_FILENAME), '{}', { mode: 0o600 })
    expect(await readAssistOrphanReport(home)).toEqual([])
    await writeFile(join(home, ASSIST_ORPHAN_REPORT_FILENAME), JSON.stringify({ orphans: [null, { sessionId: '', attachmentId: 'bad', createdAtMs: 1 }] }), { mode: 0o600 })
    expect(await readAssistOrphanReport(home)).toEqual([])
    await writeFile(join(home, ASSIST_ATTACHMENT_JOURNAL_FILENAME), '\n{truncated-crash-line\n', { mode: 0o600 })
    expect(await reconcileAssistOrphanAttachments(home)).toEqual([])

    /* Empty sessions/_no-cwd directory reconciles cleanly to keep unreferenced journal entries. */
    const emptySessHome = await makeTempHome()
    await mkdir(join(emptySessHome, 'sessions', '_no-cwd'), { recursive: true })
    appendAssistAttachmentJournalSync(emptySessHome, 'sess-empty-dir', `sha256:${'b'.repeat(64)}`)
    expect((await reconcileAssistOrphanAttachments(emptySessHome)).map(r => r.attachmentId)).toEqual([`sha256:${'b'.repeat(64)}`])

    /* 2. Abrupt exit simulation: journal entry with no durable session reference
       reconciles into desktop-assist-orphans.json (0600)! */
    const orphanSha = `sha256:${'a'.repeat(64)}`
    appendAssistAttachmentJournalSync(home, 'sess-abrupt-crash', orphanSha)
    appendAssistAttachmentJournalSync(home, 'sess-abrupt-crash', orphanSha) // duplicate journal line deduped
    await mkdir(join(home, 'sessions', '_no-cwd', '%E0%A4%A'), { recursive: true }) // malformed percent-encoding ignored cleanly
    await mkdir(join(home, 'sessions', '_no-cwd', 'sess-unreadable'), { recursive: true })
    await writeFile(join(home, 'sessions', '_no-cwd', 'sess-unreadable', 'session.v4.jsonl'), 'not-a-valid-header\n')
    const reconciledAbrupt = await reconcileAssistOrphanAttachments(home)
    expect(reconciledAbrupt).toHaveLength(1)
    expect(reconciledAbrupt[0]?.sessionId).toBe('sess-abrupt-crash')
    expect(reconciledAbrupt[0]?.attachmentId).toBe(orphanSha)
    const persistedReport = await readAssistOrphanReport(home)
    expect(persistedReport).toHaveLength(1)
    expect(persistedReport[0]?.attachmentId).toBe(orphanSha)
    /* Re-running reconciliation preserves the unreferenced report until a durable log references it. */
    expect((await reconcileAssistOrphanAttachments(home)).map(r => r.attachmentId)).toEqual([orphanSha])

    /* 3. Genuine publication port + readback throw / mismatch / pre-link cancellation / shared dedup checks. */
    const homePort = await makeTempHome()
    const ctx = new Context()
    await ctx.plugin(LocalAttachmentStore, { dshHome: homePort })
    try {
      if (!(ctx.attachments instanceof LocalAttachmentStore)) throw new Error('expected LocalAttachmentStore')
      const store = ctx.attachments
      const port = createLocalAssistAttachmentPort(
        store,
        { id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'] as const, maxTokens: 4096 },
        { maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST, maxInlineRequestImageBytes: DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES },
        homePort,
      )
      if (port.publishVerifiedMaskedPng === undefined) throw new Error('expected publishVerifiedMaskedPng')

      /* Pre-link cancellation (3rd check inside canPublish after staging/dir prep) denies link with zero new objects! */
      let preLinkChecks = 0
      const publishedNewPreLink: string[] = []
      const preLinkRes = await port.publishVerifiedMaskedPng({
        sessionId: 'sess-prelink',
        observationId: 'obs_prelink',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_1X1_B64, 'base64'),
        width: 1,
        height: 1,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => {
          preLinkChecks += 1
          return preLinkChecks <= 2 // true before prep and before commit; false inside canPublish right before link!
        },
        onPublishedNew: (id) => { publishedNewPreLink.push(id) },
      })
      /* When attachment-local supports 3-arg canPublish (combined archive with e9083adfb1), pre-link denies with 0 objects! */
      if (preLinkChecks >= 3) {
        expect(preLinkRes).toEqual({ status: 'rejected', reason: 'grant revoked before attachment publication' })
        expect(publishedNewPreLink).toEqual([])
        const objsPreLink = (await readdir(homePort, { recursive: true, withFileTypes: true }))
          .filter(entry => entry.isFile() && entry.parentPath.includes('attachments/v1/objects'))
        expect(objsPreLink).toEqual([])
        expect(await reconcileAssistOrphanAttachments(homePort)).toEqual([])
      }

      /* Readback throw on a NEW object: onPublished(true) ALREADY durably journaled the orphan ID! */
      const readThrowSpy = vi.spyOn(store, 'readImage').mockRejectedValueOnce(new Error('simulated EIO on readback'))
      const publishedNewReadThrow: string[] = []
      await expect(port.publishVerifiedMaskedPng({
        sessionId: 'sess-read-throw',
        observationId: 'obs_rt',
        windowRef: 'win_0_r1',
        targetRevision: 1,
        revocationSeq: 1,
        pngBytes: Buffer.from(SYNTHETIC_PNG_2X2_B64, 'base64'),
        width: 2,
        height: 2,
        maxCropPixels: 100,
        maxCropBytes: 1024,
        existingInlineImageCount: 0,
        existingInlineBase64Bytes: 0,
        isStillActive: () => true,
        onPublishedNew: (id) => { publishedNewReadThrow.push(id) },
      })).rejects.toThrow(/simulated EIO/)
      readThrowSpy.mockRestore()
      if (preLinkChecks >= 3) {
        expect(publishedNewReadThrow).toHaveLength(1)
        const orphansAfterReadThrow = await reconcileAssistOrphanAttachments(homePort)
        expect(orphansAfterReadThrow.map(r => r.attachmentId)).toEqual(publishedNewReadThrow)

        /* Shared dedup throw (same 2x2 object ALREADY exists on disk): onPublished(false) MUST NOT journal or delete shared object! */
        const sharedPublishedNew: string[] = []
        const readThrowSharedSpy = vi.spyOn(store, 'readImage').mockRejectedValueOnce(new Error('simulated shared EIO'))
        await expect(port.publishVerifiedMaskedPng({
          sessionId: 'sess-shared-throw',
          observationId: 'obs_st',
          windowRef: 'win_0_r2',
          targetRevision: 2,
          revocationSeq: 1,
          pngBytes: Buffer.from(SYNTHETIC_PNG_2X2_B64, 'base64'),
          width: 2,
          height: 2,
          maxCropPixels: 100,
          maxCropBytes: 1024,
          existingInlineImageCount: 0,
          existingInlineBase64Bytes: 0,
          isStillActive: () => true,
          onPublishedNew: (id) => { sharedPublishedNew.push(id) },
        })).rejects.toThrow(/simulated shared EIO/)
        readThrowSharedSpy.mockRestore()
        expect(sharedPublishedNew).toEqual([])
        const orphansAfterShared = await reconcileAssistOrphanAttachments(homePort)
        expect(orphansAfterShared.filter(r => r.sessionId === 'sess-shared-throw')).toEqual([])

        /* Post-link commit throw (chmod fails AFTER link + onPublished(true)): rethrows AND orphan ID is durably recovered! */
        fsFault.failChmodOnObjectsOnce = true
        const postLinkIds: string[] = []
        await expect(port.publishVerifiedMaskedPng({
          sessionId: 'sess-after-link-fail',
          observationId: 'obs_alf',
          windowRef: 'win_0_r3',
          targetRevision: 3,
          revocationSeq: 1,
          pngBytes: Buffer.from(SYNTHETIC_PNG_32X32_1BIT_B64, 'base64'),
          width: 32,
          height: 32,
          maxCropPixels: 4_096,
          maxCropBytes: 2_048,
          existingInlineImageCount: 0,
          existingInlineBase64Bytes: 0,
          isStillActive: () => true,
          onPublishedNew: (id) => { postLinkIds.push(id) },
        })).rejects.toThrow()
        fsFault.failChmodOnObjectsOnce = false
        expect(postLinkIds).toHaveLength(1)
        const orphansAfterLinkFail = await reconcileAssistOrphanAttachments(homePort)
        expect(orphansAfterLinkFail.filter(r => r.sessionId === 'sess-after-link-fail').map(r => r.attachmentId)).toEqual(postLinkIds)
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }, 20_000)
})

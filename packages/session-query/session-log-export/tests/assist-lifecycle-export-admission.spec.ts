/**
 * Supplemental export admission and Markdown/ZIP route coverage for session-log-export:
 * - Real `createAssistReadOnlyHistoryPolicy` admission on positive omitted-`cwd` Assist roots
 *   (with confirmed task row and real image attachment), plus fail-closed denial without policy
 * - Real ZIP route descendant admission across denied `parentSession`, `origin`, `isSeeded`,
 *   `cwd`, and unconfirmed-task variants using mismatched query/persistence reads and actual
 *   image attachments (zero hidden image reads for denied descendants, 1 read for positive control),
 *   matching direct 404 refusal
 * - Malformed JSON, non-object (`null`, primitive, array), and missing-`id` stored headers on both
 *   descendants (`sessionLogZipEntries`) and root logs (ZIP route) with zero hidden image reads
 * - Complete Markdown route coverage (400, 500, 404, HEAD, admitted/denied headers)
 */
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { BrowserAuth } from '@deepseek-ai/dsh-client-connection/src/browser-auth.ts'
import type { AssistTaskRecord } from '@deepseek-ai/dsh-experimental-desktop-operation/assist-actions-store.ts'
import { createAssistReadOnlyHistoryPolicy } from '@deepseek-ai/dsh-experimental-desktop-operation/assist-service.ts'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError, type SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { SessionLineageNode } from '@deepseek-ai/dsh-session-query'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as SessionLogExport from '../src/index.ts'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

const sid = (id: string): SessionId => id as SessionId

function makeOrdinaryHeader(
  id: string,
  extra: Partial<SessionHeader> = {},
): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 1000,
    isSeeded: false,
    agentPreset: 'standard',
    cwd: '/tmp/example',
    ...extra,
  }
}

/**
 * Build a genuine `desktop-assist` header with `cwd` omitted unless explicitly supplied by a negative case.
 * Never defaults `cwd` to a placeholder path.
 */
function makeAssistHeader(
  id: string,
  extra: Partial<SessionHeader> = {},
): SessionHeader {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 1000,
    isSeeded: false,
    agentPreset: 'desktop-assist',
    ...extra,
  }
  return header
}

function makeConfirmedTask(sessionId: string, teardownConfirmed = true): AssistTaskRecord {
  return {
    sessionId,
    createdAtMs: 1000,
    appDisplayName: 'Disposable Notes',
    mode: 'guide',
    teardownConfirmed,
    schemaRevision: 3,
  }
}

function makeImageRef(hexChar: string): ImageAttachmentRef {
  return {
    attachmentId: hexChar.repeat(64) as AttachmentId,
    mediaType: 'image/png',
    bytes: 4,
    width: 1,
    height: 1,
  }
}

const titleEvent: SessionEvent = {
  type: 'session/title',
  seq: SessionSeq(0),
  time: 1000,
  data: { title: 'Assist Export Title' },
} as SessionEvent

function makeUserImageEvent(ref: ImageAttachmentRef, seq = 1): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: 1000 + seq,
    data: {
      content: [
        { type: 'text', text: 'Inspect screenshot' },
        { type: 'image', attachment: ref },
      ],
    },
  } as never
}

function makeToolResultImageEvent(ref: ImageAttachmentRef, seq = 1): SessionEvent {
  return {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time: 1000 + seq,
    data: {
      message: {
        content: [{ type: 'image', attachment: ref }],
      },
    },
  } as never
}

function makeHandle(
  id: SessionId,
  header: SessionHeader,
  events: readonly SessionEvent[] = [titleEvent],
): SessionHandle {
  return {
    id,
    header,
    access: 'read',
    inheritedEventCount: 0,
    read: async () => ({ eventState: 'detached', events: structuredClone(events) }),
    close: async () => {},
  } as never
}

interface PresetHistoryPolicy {
  evaluateHeader: (header: SessionHeader) => { readonly visible: boolean; readonly readOnly: true; readonly displayTitle?: string }
  prepareOperation?: (signal?: AbortSignal) => Promise<{
    evaluateHeader: (header: SessionHeader) => { readonly visible: boolean; readonly readOnly: true; readonly displayTitle?: string }
  }>
}

interface HarnessOptions {
  readonly logs: Record<string, { readonly header: SessionHeader; readonly events?: readonly SessionEvent[] }>
  readonly descendants?: readonly SessionLineageNode[]
  readonly policies?: Readonly<Record<string, PresetHistoryPolicy>>
  readonly provideSessionQuery?: boolean
  readonly readSessionThrow?: Error
  readonly openOverride?: (id: SessionId) => Promise<SessionHandle>
  readonly attachmentsReadImage?: (ref: ImageAttachmentRef) => Promise<{ ref: ImageAttachmentRef; data: Uint8Array }>
  readonly attachmentsReadFile?: (ref: FileAttachmentRef) => AsyncIterable<Uint8Array>
}

async function createExportHarness(options: HarnessOptions) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  ctx.provide('commands', { register: () => () => {} } as never)

  if (options.policies !== undefined) {
    const map = options.policies
    ctx.provide('agentPresets', {
      readOnlyHistoryPolicyFor: (preset: string | undefined) => (preset === undefined ? undefined : map[preset]),
    } as never)
  }

  if (options.provideSessionQuery !== false) {
    ctx.provide('sessionQuery', {
      traceSession: async (id: SessionId) => ({
        target: { header: options.logs[id]?.header ?? makeOrdinaryHeader(id), live: false, persisted: true },
        ancestors: [],
        complete: true,
        root: { header: options.logs[id]?.header ?? makeOrdinaryHeader(id), live: false, persisted: true },
        descendants: options.descendants ?? [],
      }),
      readSession: async (id: SessionId) => {
        if (options.readSessionThrow !== undefined) throw options.readSessionThrow
        const found = options.logs[id]
        if (found === undefined) {
          const err = Object.assign(new Error(`missing ${id}`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
          throw err
        }
        return {
          session: found.header,
          events: found.events ?? [titleEvent],
        }
      },
    } as never)
  }

  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => {
      const found = options.logs[id]
      return found === undefined ? undefined : { header: found.header }
    },
    open: options.openOverride ?? (async (id: SessionId) => {
      const found = options.logs[id]
      if (found === undefined) throw new SessionPersistenceNotFoundError(id)
      return makeHandle(id, found.header, found.events)
    }),
  } as never)

  ctx.provide('attachments', {
    imageLimits: {} as never,
    validateImage: async () => {},
    saveImage: async () => { throw new Error('never saves') },
    readImage: options.attachmentsReadImage ?? (async (ref: ImageAttachmentRef) => ({ ref, data: new Uint8Array([1, 2, 3, 4]) })),
    readFileStream: options.attachmentsReadFile ?? (async function* () { yield new Uint8Array([9]) }),
  } as never)

  const connection = new HostConnectionService(ctx, [], {} as BrowserAuth)
  const fiber = ctx.plugin(SessionLogExport, {})
  await fiber.await()
  return {
    ctx,
    fetch: connection.createSharedFetchHandler('/api'),
  }
}

describe('real ZIP route descendant admission with real Assist policy and image read isolation', () => {
  it('excludes denied parent, origin, seeded, cwd, and unconfirmed Assist descendants with zero hidden image reads while exporting the image-bearing positive control', async () => {
    const rootHeader = makeOrdinaryHeader('root-session')
    const controlHeader = makeOrdinaryHeader('child-control', {
      parentSession: sid('root-session'),
      origin: 'subagent',
      delegationDepth: 1,
    })
    const controlImage = makeImageRef('a')
    const deniedImage = makeImageRef('b')
    const toolDeniedImage = makeImageRef('c')

    const variants: ReadonlyArray<{
      readonly name: string
      readonly teardownConfirmed: boolean
      readonly storedHeader: SessionHeader
      readonly events: readonly SessionEvent[]
      readonly expectedDirectStatus: 200 | 404
    }> = [
      {
        name: 'parent',
        teardownConfirmed: true,
        storedHeader: makeAssistHeader('child-suspect', { parentSession: sid('root-session') }),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 404,
      },
      {
        name: 'origin',
        teardownConfirmed: true,
        storedHeader: makeAssistHeader('child-suspect', { origin: 'subagent' }),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 404,
      },
      {
        name: 'seeded',
        teardownConfirmed: true,
        storedHeader: makeAssistHeader('child-suspect', { isSeeded: true }),
        events: [titleEvent, makeToolResultImageEvent(toolDeniedImage)],
        expectedDirectStatus: 404,
      },
      {
        name: 'cwd',
        teardownConfirmed: true,
        storedHeader: makeAssistHeader('child-suspect', { cwd: '/tmp/example' }),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 404,
      },
      {
        name: 'unconfirmed',
        teardownConfirmed: false,
        storedHeader: makeAssistHeader('child-suspect'),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 404,
      },
      {
        name: 'stale-top',
        teardownConfirmed: true,
        storedHeader: makeAssistHeader('child-suspect'),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 200,
      },
      {
        name: 'wrong-parent',
        teardownConfirmed: true,
        storedHeader: makeOrdinaryHeader('child-suspect', {
          parentSession: sid('other-root'),
          origin: 'subagent',
          delegationDepth: 1,
        }),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 200,
      },
      {
        name: 'orphan-parent',
        teardownConfirmed: true,
        storedHeader: makeOrdinaryHeader('child-suspect'),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 200,
      },
      {
        name: 'mismatched-id',
        teardownConfirmed: true,
        storedHeader: makeOrdinaryHeader('different-session-id', {
          parentSession: sid('root-session'),
          origin: 'subagent',
          delegationDepth: 1,
        }),
        events: [titleEvent, makeUserImageEvent(deniedImage)],
        expectedDirectStatus: 404,
      },
    ]

    for (const variant of variants) {
      if (variant.storedHeader.agentPreset === 'desktop-assist' && variant.name !== 'cwd') {
        expect('cwd' in variant.storedHeader).toBe(false)
      }
      const taskRow = makeConfirmedTask('child-suspect', variant.teardownConfirmed)
      const realAssistPolicy = createAssistReadOnlyHistoryPolicy(
        id => (id === taskRow.sessionId ? taskRow : undefined),
      )

      // SessionQuery initially lists `child-suspect` as an ordinary subagent so the second stored-header check
      // in archive.ts MUST evaluate the full persisted header (including reserved preset, parentSession, origin, isSeeded).
      const ordinaryLineageHeader = makeOrdinaryHeader('child-suspect', {
        parentSession: sid('root-session'),
        origin: 'subagent',
        delegationDepth: 1,
      })

      const imageReadCounts = new Map<string, number>()
      const harness = await createExportHarness({
        logs: {
          'root-session': { header: rootHeader, events: [titleEvent] },
          'child-control': { header: controlHeader, events: [titleEvent, makeUserImageEvent(controlImage)] },
          'child-suspect': { header: variant.storedHeader, events: variant.events },
        },
        descendants: [
          { session: { header: controlHeader, live: false, persisted: true }, descendants: [] },
          { session: { header: ordinaryLineageHeader, live: false, persisted: true }, descendants: [] },
        ],
        policies: {
          'desktop-assist': {
            evaluateHeader: header => realAssistPolicy.evaluateHeader(header),
            prepareOperation: async () => realAssistPolicy,
          },
        },
        attachmentsReadImage: async (ref) => {
          const key = String(ref.attachmentId)
          imageReadCounts.set(key, (imageReadCounts.get(key) ?? 0) + 1)
          return { ref, data: new Uint8Array([1, 2, 3, 4]) }
        },
      })

      const parentRes = await harness.fetch.fetch(
        new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=root-session&includeDescendants=true`),
      )
      expect(parentRes.status, `${variant.name}: parent export status`).toBe(200)
      const archive = unzipSync(new Uint8Array(await parentRes.arrayBuffer()))
      const paths = Object.keys(archive).sort()

      // Positive control descendant and its image MUST be exported and read once.
      expect(paths, `${variant.name}: control descendant present`).toContain(
        `subagents/child-control/${SessionLogExport.SESSION_LOG_FILENAME}`,
      )
      expect(paths, `${variant.name}: control image present`).toContain(`media/${String(controlImage.attachmentId)}.png`)
      expect(imageReadCounts.get(String(controlImage.attachmentId)), `${variant.name}: control image read count`).toBe(1)

      // Denied Assist or ancestry-mismatched variant and its image MUST be excluded from parent ZIP with ZERO hidden reads.
      expect(paths, `${variant.name}: denied descendant excluded`).not.toContain(
        `subagents/child-suspect/${SessionLogExport.SESSION_LOG_FILENAME}`,
      )
      expect(paths, `${variant.name}: denied image excluded`).not.toContain(
        `media/${String(deniedImage.attachmentId)}.png`,
      )
      expect(paths, `${variant.name}: tool denied image excluded`).not.toContain(
        `media/${String(toolDeniedImage.attachmentId)}.png`,
      )
      expect(imageReadCounts.get(String(deniedImage.attachmentId)) ?? 0, `${variant.name}: zero denied reads`).toBe(0)
      expect(imageReadCounts.get(String(toolDeniedImage.attachmentId)) ?? 0, `${variant.name}: zero tool denied reads`).toBe(0)

      // Direct ZIP export must match standalone eligibility:
      // 404 for invalid/unconfirmed/mismatched-id; 200 for valid standalone top-level records.
      const directRes = await harness.fetch.fetch(
        new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=child-suspect&includeDescendants=false`),
      )
      expect(directRes.status, `${variant.name}: direct export status`).toBe(variant.expectedDirectStatus)
      if (variant.expectedDirectStatus === 404) {
        expect(imageReadCounts.get(String(deniedImage.attachmentId)) ?? 0).toBe(0)
        expect(imageReadCounts.get(String(toolDeniedImage.attachmentId)) ?? 0).toBe(0)
      } else {
        const directArchive = unzipSync(new Uint8Array(await directRes.arrayBuffer()))
        expect(Object.keys(directArchive)).toContain(`media/${String(deniedImage.attachmentId)}.png`)
        expect(imageReadCounts.get(String(deniedImage.attachmentId))).toBe(1)
      }
    }
  })
})

describe('sessionLogZipEntries and ZIP route malformed, non-object, and missing-id header handling', () => {
  it('excludes lineage-denied, malformed JSON, non-object (null/primitive/array), and missing-id descendants with zero hidden image reads while reading positive control image', async () => {
    const rootHeader = makeOrdinaryHeader('root-session')
    const admittedChildHeader = makeOrdinaryHeader('child-ok', { parentSession: sid('root-session') })
    const deniedLineageHeader = makeAssistHeader('child-denied-lineage', { parentSession: sid('root-session') })
    const missingIdLineage = makeOrdinaryHeader('child-no-id', { parentSession: sid('root-session') })
    const junkJsonLineage = makeOrdinaryHeader('child-junk-json', { parentSession: sid('root-session') })
    const nullHeaderLineage = makeOrdinaryHeader('child-null-header', { parentSession: sid('root-session') })
    const primitiveHeaderLineage = makeOrdinaryHeader('child-prim-header', { parentSession: sid('root-session') })
    const arrayHeaderLineage = makeOrdinaryHeader('child-array-header', { parentSession: sid('root-session') })

    const controlImage = makeImageRef('1')
    const hiddenImage = makeImageRef('2')

    const diskRecords: Record<string, SessionHandle> = {
      'child-ok': makeHandle(sid('child-ok'), admittedChildHeader, [titleEvent, makeUserImageEvent(controlImage)]),
      'child-no-id': makeHandle(sid('child-no-id'), {
        version: SESSION_FORMAT_VERSION,
        createdAt: 1000,
        isSeeded: false,
      } as never, [titleEvent, makeUserImageEvent(hiddenImage)]),
      'child-junk-json': makeHandle(
        sid('child-junk-json'),
        makeOrdinaryHeader('__JUNK_JSON__'),
        [titleEvent, makeUserImageEvent(hiddenImage)],
      ),
      'child-null-header': makeHandle(
        sid('child-null-header'),
        makeOrdinaryHeader('__NON_OBJECT_NULL__'),
        [titleEvent, makeUserImageEvent(hiddenImage)],
      ),
      'child-prim-header': makeHandle(
        sid('child-prim-header'),
        makeOrdinaryHeader('__NON_OBJECT_PRIM__'),
        [titleEvent, makeUserImageEvent(hiddenImage)],
      ),
      'child-array-header': makeHandle(
        sid('child-array-header'),
        makeOrdinaryHeader('__NON_OBJECT_ARRAY__'),
        [titleEvent, makeUserImageEvent(hiddenImage)],
      ),
    }

    const originalStringify = JSON.stringify.bind(JSON)
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown, ...rest: unknown[]) => {
      if (typeof value === 'object' && value !== null && 'id' in value) {
        const sentinelId = (value as { readonly id?: unknown }).id
        if (sentinelId === '__JUNK_JSON__') return '{not-valid-json'
        if (sentinelId === '__NON_OBJECT_NULL__') return 'null'
        if (sentinelId === '__NON_OBJECT_PRIM__') return '"not-an-object"'
        if (sentinelId === '__NON_OBJECT_ARRAY__') return '[1,2,3]'
      }
      return (originalStringify as (...args: unknown[]) => string)(value, ...rest)
    })

    try {
      const imageReadCounts = new Map<string, number>()
      const deps: SessionLogExport.SessionLogExportReady = {
        sessionQuery: {
          traceSession: async () => ({
            target: { header: rootHeader, live: false, persisted: true },
            ancestors: [],
            complete: true,
            root: { header: rootHeader, live: false, persisted: true },
            descendants: [
              { session: { header: deniedLineageHeader, live: false, persisted: true }, descendants: [] },
              { session: { header: admittedChildHeader, live: false, persisted: true }, descendants: [] },
              { session: { header: missingIdLineage, live: false, persisted: true }, descendants: [] },
              { session: { header: junkJsonLineage, live: false, persisted: true }, descendants: [] },
              { session: { header: nullHeaderLineage, live: false, persisted: true }, descendants: [] },
              { session: { header: primitiveHeaderLineage, live: false, persisted: true }, descendants: [] },
              { session: { header: arrayHeaderLineage, live: false, persisted: true }, descendants: [] },
            ],
          }),
        } as never,
        sessionPersistence: {
          stat: async (id: SessionId) => {
            const h = diskRecords[id]
            return h === undefined ? undefined : { header: h.header }
          },
          open: async (id: SessionId) => {
            const h = diskRecords[id]
            if (h === undefined) throw new SessionPersistenceNotFoundError(id)
            return h
          },
        } as never,
        attachments: {
          imageLimits: {} as never,
          validateImage: async () => {},
          saveImage: async () => { throw new Error('unused') },
          readImage: async (ref: ImageAttachmentRef) => {
            const key = String(ref.attachmentId)
            imageReadCounts.set(key, (imageReadCounts.get(key) ?? 0) + 1)
            return { ref, data: new Uint8Array([1, 2, 3, 4]) }
          },
          readFileStream: async function* () {},
        } as never,
        sessions: undefined,
      }

      const realAssistPolicy = createAssistReadOnlyHistoryPolicy(() => undefined)
      const rootContent = SessionLogExport.serializeSessionLog(rootHeader, [titleEvent])
      const entries: SessionLogExport.SessionLogZipEntry[] = []
      for await (const entry of SessionLogExport.sessionLogZipEntries(
        deps,
        rootContent,
        sid('root-session'),
        true,
        undefined,
        header => (header.agentPreset === 'desktop-assist'
          ? realAssistPolicy.evaluateHeader(header).visible
          : true),
      )) {
        entries.push(entry)
      }

      expect(entries.map(e => e.path)).toEqual([
        SessionLogExport.SESSION_LOG_FILENAME,
        `subagents/child-ok/${SessionLogExport.SESSION_LOG_FILENAME}`,
        `media/${String(controlImage.attachmentId)}.png`,
      ])
      expect(imageReadCounts.get(String(controlImage.attachmentId))).toBe(1)
      expect(imageReadCounts.get(String(hiddenImage.attachmentId)) ?? 0).toBe(0)

      // Root ZIP route also rejects malformed JSON and non-object root headers with 404 and zero image reads.
      const malformedRoots = await createExportHarness({
        logs: {
          'root-junk': { header: makeOrdinaryHeader('__JUNK_JSON__'), events: [titleEvent, makeUserImageEvent(hiddenImage)] },
          'root-null': { header: makeOrdinaryHeader('__NON_OBJECT_NULL__'), events: [titleEvent, makeUserImageEvent(hiddenImage)] },
          'root-prim': { header: makeOrdinaryHeader('__NON_OBJECT_PRIM__'), events: [titleEvent, makeUserImageEvent(hiddenImage)] },
          'root-array': { header: makeOrdinaryHeader('__NON_OBJECT_ARRAY__'), events: [titleEvent, makeUserImageEvent(hiddenImage)] },
        },
        attachmentsReadImage: async (ref) => {
          const key = String(ref.attachmentId)
          imageReadCounts.set(key, (imageReadCounts.get(key) ?? 0) + 1)
          return { ref, data: new Uint8Array([1, 2, 3, 4]) }
        },
      })
      for (const badId of ['root-junk', 'root-null', 'root-prim', 'root-array']) {
        const res = await malformedRoots.fetch.fetch(
          new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=${badId}`),
        )
        expect(res.status, `${badId}: 404`).toBe(404)
      }
      expect(imageReadCounts.get(String(hiddenImage.attachmentId)) ?? 0).toBe(0)
    } finally {
      stringifySpy.mockRestore()
    }
  })
})

describe('session log ZIP and Markdown routes with real read-only history admission policies', () => {
  it('denies desktop-assist sessions fail-closed without policy and admits real omitted-cwd confirmed records with image export via prepared policy', async () => {
    const assistHeader = makeAssistHeader('assist-sess-1')
    expect('cwd' in assistHeader).toBe(false)
    const assistImage = makeImageRef('e')

    const taskRow = makeConfirmedTask('assist-sess-1', true)
    const realPolicy = createAssistReadOnlyHistoryPolicy(
      id => (id === taskRow.sessionId ? taskRow : undefined),
    )
    expect(realPolicy.evaluateHeader(assistHeader).visible).toBe(true)

    // 1. No agentPresets service -> fail-closed 404 for both ZIP and Markdown, zero image reads.
    const noPolicyReads: string[] = []
    const noPolicy = await createExportHarness({
      logs: { 'assist-sess-1': { header: assistHeader, events: [titleEvent, makeUserImageEvent(assistImage)] } },
      attachmentsReadImage: async (ref) => {
        noPolicyReads.push(String(ref.attachmentId))
        return { ref, data: new Uint8Array([1, 2]) }
      },
    })
    const zipDenied = await noPolicy.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=assist-sess-1&includeDescendants=false`),
    )
    expect(zipDenied.status).toBe(404)

    const mdDenied = await noPolicy.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=assist-sess-1`),
    )
    expect(mdDenied.status).toBe(404)
    expect(noPolicyReads).toEqual([])

    // 2. Real Assist policy wrapped in prepareOperation -> invoked once per operation and admits valid record + image.
    const prepareSpy = vi.fn(async () => realPolicy)
    const allowedReads: string[] = []
    const withPrepared = await createExportHarness({
      logs: { 'assist-sess-1': { header: assistHeader, events: [titleEvent, makeUserImageEvent(assistImage)] } },
      policies: {
        'desktop-assist': {
          evaluateHeader: () => ({ visible: false, readOnly: true }),
          prepareOperation: prepareSpy,
        },
      },
      attachmentsReadImage: async (ref) => {
        allowedReads.push(String(ref.attachmentId))
        return { ref, data: new Uint8Array([5, 6, 7, 8]) }
      },
    })

    const zipAllowed = await withPrepared.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=assist-sess-1&includeDescendants=false`),
    )
    expect(zipAllowed.status).toBe(200)
    const files = unzipSync(new Uint8Array(await zipAllowed.arrayBuffer()))
    const serializedLog = strFromU8(files[SessionLogExport.SESSION_LOG_FILENAME]!)
    expect(serializedLog).toContain('assist-sess-1')
    expect(JSON.parse(serializedLog.split('\n', 1)[0]!) as Record<string, unknown>).not.toHaveProperty('cwd')
    expect(files[`media/${String(assistImage.attachmentId)}.png`]).toEqual(new Uint8Array([5, 6, 7, 8]))
    expect(allowedReads).toEqual([String(assistImage.attachmentId)])
    expect(prepareSpy).toHaveBeenCalledTimes(1)

    const mdAllowed = await withPrepared.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=assist-sess-1`),
    )
    expect(mdAllowed.status).toBe(200)
    expect(await mdAllowed.text()).toContain('Assist Export Title')
    expect(prepareSpy).toHaveBeenCalledTimes(2)

    // HEAD on Markdown route returns headers and empty body.
    const mdHead = await withPrepared.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=assist-sess-1`, { method: 'HEAD' }),
    )
    expect(mdHead.status).toBe(200)
    expect(await mdHead.text()).toBe('')
  })

  it('supports synchronous real Assist policy without prepareOperation, rejects cwd-bearing Assist records, and enforces custom read-only policies', async () => {
    const assistValid = makeAssistHeader('assist-sync')
    const assistWithCwd = makeAssistHeader('assist-bad-cwd', { cwd: '/tmp/example' })
    const customHeader = makeOrdinaryHeader('custom-ro', { agentPreset: 'custom-reserved' })
    expect('cwd' in assistValid).toBe(false)

    const tasks = new Map<string, AssistTaskRecord>([
      ['assist-sync', makeConfirmedTask('assist-sync', true)],
      ['assist-bad-cwd', makeConfirmedTask('assist-bad-cwd', true)],
    ])
    const realSyncPolicy = createAssistReadOnlyHistoryPolicy(id => tasks.get(id))

    const harness = await createExportHarness({
      logs: {
        'assist-sync': { header: assistValid },
        'assist-bad-cwd': { header: assistWithCwd },
        'custom-ro': { header: customHeader },
      },
      policies: {
        'desktop-assist': realSyncPolicy,
        'custom-reserved': {
          evaluateHeader: () => ({ visible: false, readOnly: true }),
        },
      },
    })

    const assistRes = await harness.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=assist-sync`),
    )
    expect(assistRes.status).toBe(200)

    const assistCwdDenied = await harness.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=assist-bad-cwd`),
    )
    expect(assistCwdDenied.status).toBe(404)

    const customDenied = await harness.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=custom-ro`),
    )
    expect(customDenied.status).toBe(404)
  })

  it('rejects id-less root logs and SESSION_QUERY_SESSION_NOT_FOUND with 404 on ZIP export', async () => {
    const missingId = await createExportHarness({
      logs: {
        'no-id': {
          header: {
            version: SESSION_FORMAT_VERSION,
            createdAt: 1000,
            isSeeded: false,
          } as never,
        },
      },
    })

    const res = await missingId.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=no-id`),
    )
    expect(res.status).toBe(404)

    const queryNotFound = await createExportHarness({
      logs: {},
      openOverride: async () => {
        const err = Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        throw err
      },
    })
    const nfRes = await queryNotFound.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_LOG_EXPORT_PATH}?sessionId=gone`),
    )
    expect(nfRes.status).toBe(404)
  })

  it('handles Markdown route 400 invalid query, 500 missing service, 404 missing session, and 500 read failure', async () => {
    const missingQuery = await createExportHarness({ logs: {}, provideSessionQuery: false })
    const badParam = await missingQuery.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}`),
    )
    expect(badParam.status).toBe(400)

    const emptyParam = await missingQuery.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=`),
    )
    expect(emptyParam.status).toBe(400)

    const noService = await missingQuery.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=s1`),
    )
    expect(noService.status).toBe(500)

    const notFoundHarness = await createExportHarness({ logs: {} })
    const notFound = await notFoundHarness.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=missing`),
    )
    expect(notFound.status).toBe(404)

    const readFailHarness = await createExportHarness({
      logs: {},
      readSessionThrow: new Error('/secret/disk/error'),
    })
    const readFail = await readFailHarness.fetch.fetch(
      new Request(`http://host${SessionLogExport.SESSION_MARKDOWN_EXPORT_PATH}?sessionId=boom`),
    )
    expect(readFail.status).toBe(500)
    expect(await readFail.text()).not.toContain('/secret/disk/error')
  })
})

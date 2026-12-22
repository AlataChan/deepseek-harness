/**
 * Private masked-view validation, LocalAttachmentStore publication, and scoped
 * request-image resolution for the sealed Desktop Assistance worker.
 * Never exported from the package barrel.
 */

import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs'
import { chmod, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  AttachmentError,
  AttachmentStore,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type ImageRequestTarget,
  type RequestImageAttachment,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import {
  commitPreparedImageFile,
  prepareImageFile,
  requestImageVariantId,
  type LocalAttachmentStore,
} from '@deepseek-ai/dsh-attachment-local'
import {
  resolveRequestImageTarget,
  type DeepSeekCatalogModel,
} from '@deepseek-ai/dsh-llm-deepseek'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type {
  AssistAttachmentPort,
  AuthorizedMaskedImageRecord,
  HelperMaskedViewCandidate,
  HelperObserveImageLimits,
  PendingMaskedViewPublication,
} from './assist-service.ts'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const ALLOWED_MASKED_VIEW_KEYS = new Set(['windowIndex', 'revocationSeq', 'width', 'height', 'pngBase64'])

/** Private append-only publication journal written synchronously on new object link creation. */
export const ASSIST_ATTACHMENT_JOURNAL_FILENAME = 'desktop-assist-attachment-journal.jsonl'

/** Private reconciled report of newly created attachment IDs lacking any durable session reference. */
export const ASSIST_ORPHAN_REPORT_FILENAME = 'desktop-assist-orphans.json'

/** Metadata-only record for one newly published desktop-assist attachment (zero image or app content). */
export interface AssistAttachmentOrphanRecord {
  readonly sessionId: string
  readonly attachmentId: string
  readonly createdAtMs: number
}

/**
 * Synchronously append and fsync one metadata-only record for a newly linked attachment object.
 * Invoked exclusively from `commitPreparedImageFile`'s synchronous `onPublished(true)` callback
 * before any subsequent await, chmod, directory sync, readback, or abrupt process exit.
 * @param dshHome - sealed worker `$DSH_HOME`.
 * @param sessionId - owning desktop-assist session identifier.
 * @param attachmentId - content-addressed `sha256:` attachment identifier.
 */
export function appendAssistAttachmentJournalSync(
  dshHome: string,
  sessionId: string,
  attachmentId: string,
): void {
  const journalPath = join(dshHome, ASSIST_ATTACHMENT_JOURNAL_FILENAME)
  const line = `${JSON.stringify({ sessionId, attachmentId, createdAtMs: Date.now() })}\n`
  const fd = openSync(journalPath, 'a', 0o600)
  try {
    writeSync(fd, line, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function parseOrphanRecord(value: unknown): AssistAttachmentOrphanRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  if (
    typeof rec.sessionId !== 'string' || rec.sessionId.length === 0
    || typeof rec.attachmentId !== 'string' || !rec.attachmentId.startsWith('sha256:')
    || typeof rec.createdAtMs !== 'number' || !Number.isFinite(rec.createdAtMs)
  ) {
    return undefined
  }
  return {
    sessionId: rec.sessionId,
    attachmentId: rec.attachmentId,
    createdAtMs: rec.createdAtMs,
  }
}

/**
 * Read the persisted private orphan report under `$DSH_HOME`, if present.
 * @param dshHome - sealed worker `$DSH_HOME`.
 * @returns persisted metadata-only orphan records.
 */
export async function readAssistOrphanReport(dshHome: string): Promise<readonly AssistAttachmentOrphanRecord[]> {
  let raw: string
  try {
    raw = await readFile(join(dshHome, ASSIST_ORPHAN_REPORT_FILENAME), 'utf8')
  } catch {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as Record<string, unknown>).orphans)) {
      return []
    }
    return ((parsed as Record<string, unknown>).orphans as unknown[])
      .map(parseOrphanRecord)
      .filter((item): item is AssistAttachmentOrphanRecord => item !== undefined)
  } catch {
    return []
  }
}

async function collectDurableSessionAttachmentIds(dshHome: string): Promise<Set<string>> {
  const referenced = new Set<string>()
  const sessionsRoot = join(dshHome, 'sessions')
  const noCwdRoot = join(sessionsRoot, '_no-cwd')
  let sessionDirs: string[]
  try {
    sessionDirs = await readdir(noCwdRoot)
  } catch {
    return referenced
  }
  if (sessionDirs.length === 0) return referenced

  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot })
  try {
    for (const encodedDir of sessionDirs) {
      let decodedId: string
      try {
        decodedId = decodeURIComponent(encodedDir)
      } catch {
        continue
      }
      let handle
      try {
        handle = await ctx.sessionPersistence.open(SessionId(decodedId), 'read')
      } catch {
        continue
      }
      try {
        const loaded = await handle.read()
        for (const ev of loaded.events) {
          if (ev.type === 'user/message') {
            for (const blk of ev.data.content) {
              if (blk.type === 'image') referenced.add(String(blk.attachment.attachmentId))
            }
          } else if (ev.type === 'tool/result') {
            for (const blk of ev.data.message.content) {
              if (blk.type === 'image') referenced.add(String(blk.attachment.attachmentId))
            }
          }
        }
      } catch {
        /* Ignore unreadable or torn session files; unreferenced journal entries remain conservatively reported. */
      } finally {
        await handle.close()
      }
    }
  } finally {
    await ctx.fiber.dispose()
  }
  return referenced
}

async function writeAtomicPrivateFile(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp.${String(process.pid)}.${String(Date.now())}`
  await writeFile(tmpPath, content, { mode: 0o600 })
  await chmod(tmpPath, 0o600)
  await rename(tmpPath, filePath)
}

/**
 * Reconcile the private attachment publication journal and any prior orphan report against
 * genuine durable session logs on disk under `$DSH_HOME/sessions/_no-cwd/`.
 * Clears any attachment ID that is durably referenced in a persisted session log (zero false
 * orphans), persists unreferenced newly created attachment IDs in `$DSH_HOME/desktop-assist-orphans.json`
 * (`0o600`, metadata-only), prunes the journal, and never deletes shared content-addressed objects.
 * @param dshHome - sealed worker `$DSH_HOME`.
 * @returns reconciled unreferenced orphan records.
 */
export async function reconcileAssistOrphanAttachments(
  dshHome: string,
): Promise<readonly AssistAttachmentOrphanRecord[]> {
  const journalPath = join(dshHome, ASSIST_ATTACHMENT_JOURNAL_FILENAME)
  const reportPath = join(dshHome, ASSIST_ORPHAN_REPORT_FILENAME)
  const candidates = new Map<string, AssistAttachmentOrphanRecord>()

  for (const prev of await readAssistOrphanReport(dshHome)) {
    candidates.set(`${prev.sessionId}\0${prev.attachmentId}`, prev)
  }

  let hasJournal = false
  try {
    const journalText = await readFile(journalPath, 'utf8')
    hasJournal = true
    for (const line of journalText.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const rec = parseOrphanRecord(JSON.parse(trimmed))
        if (rec !== undefined) {
          const key = `${rec.sessionId}\0${rec.attachmentId}`
          if (!candidates.has(key)) candidates.set(key, rec)
        }
      } catch {
        /* Ignore truncated trailing journal line from abrupt crash. */
      }
    }
  } catch {
    /* Journal absent when no new objects were linked in this home. */
  }

  if (candidates.size === 0) {
    if (hasJournal) {
      await rm(journalPath, { force: true })
    }
    return []
  }

  const durableRefs = await collectDurableSessionAttachmentIds(dshHome)
  const remaining: AssistAttachmentOrphanRecord[] = []
  for (const rec of candidates.values()) {
    if (!durableRefs.has(rec.attachmentId)) {
      remaining.push(rec)
    }
  }

  if (remaining.length > 0) {
    await writeAtomicPrivateFile(
      reportPath,
      `${JSON.stringify({ version: 1, orphans: remaining }, null, 2)}\n`,
    )
  } else {
    await rm(reportPath, { force: true })
  }
  if (hasJournal) {
    await rm(journalPath, { force: true })
  }
  return remaining
}

function isStrictPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isStrictNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Validate optional narrowing `imageLimits` before attaching them to an `observe_app` wire frame.
 * @param limits - candidate crop byte and pixel caps.
 * @returns validated positive integer caps, or `undefined` when absent or invalid.
 */
export function sanitizeObserveImageLimits(
  limits: HelperObserveImageLimits | undefined,
): HelperObserveImageLimits | undefined {
  if (limits === undefined) return undefined
  if (!isStrictPositiveSafeInt(limits.maxCropBytes) || !isStrictPositiveSafeInt(limits.maxCropPixels)) {
    return undefined
  }
  return {
    maxCropBytes: limits.maxCropBytes,
    maxCropPixels: limits.maxCropPixels,
  }
}

/**
 * Strictly parse an optional top-level `maskedView` object from a successful `observe_app` reply.
 * Rejects extra keys, non-integer metadata, or empty base64 payloads without logging image bytes.
 * @param raw - untrusted JSON field from helper `observe_app` reply.
 * @returns validated {@link HelperMaskedViewCandidate}, or `undefined` when absent or invalid.
 */
export function parseHelperMaskedView(raw: unknown): HelperMaskedViewCandidate | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_MASKED_VIEW_KEYS.has(key)) return undefined
  }
  if (
    !isStrictNonNegativeSafeInt(rec.windowIndex)
    || !isStrictNonNegativeSafeInt(rec.revocationSeq)
    || !isStrictPositiveSafeInt(rec.width)
    || !isStrictPositiveSafeInt(rec.height)
    || typeof rec.pngBase64 !== 'string'
    || rec.pngBase64.length === 0
  ) {
    return undefined
  }
  return {
    windowIndex: rec.windowIndex,
    revocationSeq: rec.revocationSeq,
    width: rec.width,
    height: rec.height,
    pngBase64: rec.pngBase64,
  }
}

/**
 * Strictly decode canonical base64 PNG bytes and verify signature, byte budget, and IHDR dimensions.
 * @param pngBase64 - canonical base64-encoded PNG bytes.
 * @param expectedWidth - declared pixel width.
 * @param expectedHeight - declared pixel height.
 * @param maxBytes - maximum permitted decoded byte count.
 * @returns verified PNG byte buffer, or `undefined` on any mismatch or limit violation.
 */
export function parseStrictPngBase64(
  pngBase64: string,
  expectedWidth: number,
  expectedHeight: number,
  maxBytes: number,
): Buffer | undefined {
  if (
    pngBase64.length === 0
    || !isStrictPositiveSafeInt(expectedWidth)
    || !isStrictPositiveSafeInt(expectedHeight)
    || !isStrictPositiveSafeInt(maxBytes)
  ) {
    return undefined
  }
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4
  if (pngBase64.length > maxEncodedLen || !BASE64_RE.test(pngBase64)) {
    return undefined
  }
  const decoded = Buffer.from(pngBase64, 'base64')
  if (decoded.length < 24 || decoded.length > maxBytes || decoded.toString('base64') !== pngBase64) {
    return undefined
  }
  if (!decoded.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return undefined
  }
  if (decoded.toString('ascii', 12, 16) !== 'IHDR') {
    return undefined
  }
  const ihdrWidth = decoded.readUInt32BE(16)
  const ihdrHeight = decoded.readUInt32BE(20)
  if (ihdrWidth !== expectedWidth || ihdrHeight !== expectedHeight) {
    return undefined
  }
  return decoded
}

/**
 * Create a real {@link AssistAttachmentPort} backed by {@link LocalAttachmentStore}.
 * Decodes, normalizes, and preflights route target and inline byte/count budgets privately
 * in memory BEFORE touching disk; commits atomically only while the grant remains active;
 * verifies readback byte-for-byte; and never deletes shared content-addressed store objects.
 * @param store - mounted {@link LocalAttachmentStore} rooted under the sealed worker `$DSH_HOME`.
 * @param model - approved DeepSeek catalog model metadata used to resolve request image target.
 * @param inlineBudget - route-level inline image count and aggregate base64 byte ceilings.
 * @param dshHome - sealed worker `$DSH_HOME` root for the synchronous publication journal.
 * @returns verified {@link AssistAttachmentPort}.
 */
export function createLocalAssistAttachmentPort(
  store: LocalAttachmentStore,
  model: DeepSeekCatalogModel,
  inlineBudget: {
    readonly maxImagesPerRequest: number
    readonly maxInlineRequestImageBytes: number
  },
  dshHome: string,
): AssistAttachmentPort {
  return {
    async publishVerifiedMaskedPng(input) {
      if (
        !isStrictPositiveSafeInt(input.width)
        || !isStrictPositiveSafeInt(input.height)
        || input.width * input.height > input.maxCropPixels
        || input.pngBytes.length === 0
        || input.pngBytes.length > input.maxCropBytes
      ) {
        return { status: 'rejected', reason: 'crop exceeds pixel or byte limit' }
      }
      if (!input.isStillActive()) {
        return { status: 'rejected', reason: 'grant revoked before image preparation' }
      }
      let prepared
      try {
        prepared = await prepareImageFile(
          { data: input.pngBytes, mediaType: 'image/png', name: 'masked-view.png' },
          store.imageLimits,
          store.normalizationPolicy,
        )
      } catch {
        return { status: 'rejected', reason: 'masked PNG decode or normalization failed' }
      }
      const decodedWidth = prepared.ref.originalDimensions?.width ?? prepared.ref.width
      const decodedHeight = prepared.ref.originalDimensions?.height ?? prepared.ref.height
      if (decodedWidth !== input.width || decodedHeight !== input.height) {
        return { status: 'rejected', reason: 'decoded PNG dimensions do not match candidate metadata' }
      }
      if (
        prepared.ref.width * prepared.ref.height > input.maxCropPixels
        || prepared.data.byteLength > input.maxCropBytes
      ) {
        return { status: 'rejected', reason: 'normalized masked image exceeds crop caps' }
      }
      const target = resolveRequestImageTarget(model, prepared.ref)
      if (
        prepared.ref.width > target.width
        || prepared.ref.height > target.height
        || prepared.data.byteLength > target.maxBytes
      ) {
        return { status: 'rejected', reason: 'normalized masked image does not fit route target unchanged' }
      }
      const normalizedBase64 = Buffer.from(prepared.data).toString('base64')
      if (
        input.existingInlineImageCount + 1 > inlineBudget.maxImagesPerRequest
        || input.existingInlineBase64Bytes + normalizedBase64.length > inlineBudget.maxInlineRequestImageBytes
      ) {
        return { status: 'rejected', reason: 'route inline image count or byte budget exceeded' }
      }
      if (!input.isStillActive()) {
        return { status: 'rejected', reason: 'grant revoked before attachment commit' }
      }

      /* Pass synchronous pre-link gate and post-link journal callback to attachment-local:
         - canPublish denies linking if revoked during async staging/dir preparation (zero new objects)
         - onPublished(true) synchronously fsyncs the newly created attachment ID before any chmod/dirSync/readback/exit
         - onPublished(false) records nothing because an existing shared object was reused */
      const publishState: {
        deniedPreLink: boolean
        publishedAny: boolean
        createdNewObject: boolean | undefined
      } = {
        deniedPreLink: false,
        publishedAny: false,
        createdNewObject: undefined,
      }
      const preparedId = String(prepared.ref.attachmentId)
      let ref: ImageAttachmentRef
      try {
        ref = await commitPreparedImageFile(store.root, prepared, {
          canPublish: () => {
            const allowed = input.isStillActive()
            if (!allowed) publishState.deniedPreLink = true
            return allowed
          },
          onPublished: (created) => {
            publishState.publishedAny = true
            publishState.createdNewObject = created
            if (created) {
              appendAssistAttachmentJournalSync(dshHome, input.sessionId, preparedId)
              input.onPublishedNew?.(preparedId)
            }
          },
        })
      } catch (commitErr: unknown) {
        if (publishState.deniedPreLink && !publishState.publishedAny) {
          return { status: 'rejected', reason: 'grant revoked before attachment publication' }
        }
        throw commitErr
      }

      const saved = await store.readImage(ref)
      if (
        saved.ref.attachmentId !== ref.attachmentId
        || saved.ref.mediaType !== ref.mediaType
        || saved.ref.width !== ref.width
        || saved.ref.height !== ref.height
        || saved.data.byteLength !== prepared.data.byteLength
        || !Buffer.from(saved.data).equals(Buffer.from(prepared.data))
      ) {
        return { status: 'rejected', reason: 'committed attachment readback verification mismatch' }
      }
      return {
        status: 'committed',
        ref,
        normalizedBase64,
        createdNewObject: publishState.createdNewObject,
      }
    },
  }
}

class ScopedAssistAttachmentStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits

  constructor(
    ctx: Context,
    private readonly innerStore: LocalAttachmentStore,
    private readonly resolveAuthorized: (
      ref: ImageAttachmentRef,
      signal?: AbortSignal,
    ) => Promise<{ readonly ref: ImageAttachmentRef; readonly base64: string } | undefined>,
  ) {
    super(ctx)
    this.imageLimits = innerStore.imageLimits
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new AttachmentError(
      'Direct image validation is disabled on the sealed desktop-assist attachment resolver.',
      'INVALID_ATTACHMENT_REF',
    ))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new AttachmentError(
      'Direct image writes are disabled on the sealed desktop-assist attachment resolver.',
      'INVALID_ATTACHMENT_REF',
    ))
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    signal?.throwIfAborted()
    const authorized = await this.resolveAuthorized(ref, signal)
    if (authorized === undefined) {
      throw new AttachmentError(
        'Refused unauthorized or unlogged desktop-assist attachment reference.',
        'INVALID_ATTACHMENT_REF',
      )
    }
    signal?.throwIfAborted()
    const stored = await this.innerStore.readImage(ref, signal)
    if (
      stored.ref.attachmentId !== authorized.ref.attachmentId
      || stored.ref.mediaType !== authorized.ref.mediaType
      || stored.ref.width !== authorized.ref.width
      || stored.ref.height !== authorized.ref.height
      || stored.data.byteLength !== authorized.ref.bytes
      || Buffer.from(stored.data).toString('base64') !== authorized.base64
    ) {
      throw new AttachmentError(
        'Stored desktop-assist attachment bytes do not match the authorized logged reference.',
        'ATTACHMENT_CORRUPT',
      )
    }
    return stored
  }

  override async readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    const stored = await this.readImage(ref, signal)
    if (
      stored.ref.width > target.width
      || stored.ref.height > target.height
      || stored.data.byteLength > target.maxBytes
    ) {
      throw new AttachmentError(
        'Stored desktop-assist attachment requires unchecked re-encoding for the requested target.',
        'INVALID_ATTACHMENT_REF',
      )
    }
    const variantId = requestImageVariantId(stored.ref, target)
    return {
      variantId,
      attachment: stored.ref,
      data: stored.data,
      mediaType: stored.ref.mediaType,
      bytes: stored.data.byteLength,
      width: stored.ref.width,
      height: stored.ref.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: stored.ref.mediaType === 'image/webp' || stored.ref.mediaType === 'image/png',
    }
  }
}

/**
 * Create a strictly scoped read-only {@link AttachmentStore} for `DeepSeekAdapter.resolveAttachments`.
 * Serves ONLY authorized, session-logged, byte-verified normalized attachments directly without
 * writing unchecked variants to `request-images/` or exposing host paths.
 * @param innerStore - mounted {@link LocalAttachmentStore} for this worker home.
 * @param resolveAuthorized - authorization & flush callback verifying that `ref` belongs to the active logged session.
 * @returns scoped store and disposer for its private Cordis fiber.
 */
export function createScopedAssistAttachmentStore(
  innerStore: LocalAttachmentStore,
  resolveAuthorized: (
    ref: ImageAttachmentRef,
    signal?: AbortSignal,
  ) => Promise<{ readonly ref: ImageAttachmentRef; readonly base64: string } | undefined>,
): {
  readonly store: AttachmentStore
  dispose(): Promise<void>
} {
  const scopedCtx = new Context()
  const store = new ScopedAssistAttachmentStore(scopedCtx, innerStore, resolveAuthorized)
  return {
    store,
    async dispose() {
      await scopedCtx.fiber.dispose()
    },
  }
}

/** Narrow runtime hooks used by {@link createAssistSessionImageCoordinator}. */
export interface AssistImageCoordinatorRuntime {
  /** Record one durably flushed masked-view occurrence (charging occurrence-level inline budgets). */
  recordDurableLoggedMaskedView(pending: PendingMaskedViewPublication): void
  /** Authorize a durably logged image reference for the current active observed grant. */
  authorizeLoggedImageForActiveDispatch(ref: ImageAttachmentRef): AuthorizedMaskedImageRecord | undefined
  /** Record an unlogged committed attachment ID as an orphan without deleting shared objects. */
  recordOrphanMaskedView(attachmentId: string): void
}

/** Per-session masked-view staging and scoped attachment resolver for the sealed worker. */
export interface AssistSessionImageCoordinator {
  /** Scoped read-only store passed to `DeepSeekAdapter.resolveAttachments`. */
  readonly store: AttachmentStore
  /** Stage one committed masked-view occurrence awaiting session-event logging and durable flush. */
  stagePending(pending: PendingMaskedViewPublication): void
  /** Mark one logged attachment occurrence as appended to a session `user/message` or `tool/result` event. */
  markLoggedAttachment(attachmentId: string): void
  /** Promote all appended logged occurrences to durable history after a verified session flush. */
  markFlushedLoggedOccurrences(): void
  /** Record all unconfirmed, unlogged pending attachments as orphans and clear staged state. */
  recordRemainingOrphans(): void
  /** Dispose the private scoped Cordis fiber. */
  dispose(): Promise<void>
}

/**
 * Create the per-session masked-view coordinator binding committed masked crops to
 * occurrence-level `session/event` logging, durable session flush, and decoupled active-grant
 * reauthorization before `DeepSeekAdapter` serializes any inline image bytes.
 * @param innerStore - mounted {@link LocalAttachmentStore} for this worker home.
 * @param runtime - active desktop-assist runtime authorization hooks.
 * @param flushBeforeDispatch - durable session-log flush barrier executed before authorizing dispatch.
 * @returns session-scoped masked-view coordinator.
 */
export function createAssistSessionImageCoordinator(
  innerStore: LocalAttachmentStore,
  runtime: AssistImageCoordinatorRuntime,
  flushBeforeDispatch: () => Promise<void>,
): AssistSessionImageCoordinator {
  const stagedOccurrences: PendingMaskedViewPublication[] = []
  const loggedUnflushedOccurrences: PendingMaskedViewPublication[] = []
  const flushedLoggedAttachmentIds = new Set<string>()
  const scoped = createScopedAssistAttachmentStore(innerStore, async (ref, signal) => {
    await flushBeforeDispatch()
    signal?.throwIfAborted()
    const authorized = runtime.authorizeLoggedImageForActiveDispatch(ref)
    if (authorized === undefined) {
      return undefined
    }
    return { ref: authorized.ref, base64: authorized.base64 }
  })
  return {
    store: scoped.store,
    stagePending(pending) {
      stagedOccurrences.push(pending)
    },
    markLoggedAttachment(attachmentId) {
      const idx = stagedOccurrences.findIndex(item => String(item.ref.attachmentId) === attachmentId)
      const matched = idx >= 0 ? stagedOccurrences.splice(idx, 1)[0] : undefined
      if (matched !== undefined) {
        loggedUnflushedOccurrences.push(matched)
      }
    },
    markFlushedLoggedOccurrences() {
      for (const occ of loggedUnflushedOccurrences.splice(0)) {
        runtime.recordDurableLoggedMaskedView(occ)
        flushedLoggedAttachmentIds.add(String(occ.ref.attachmentId))
      }
    },
    recordRemainingOrphans() {
      for (const occ of [...stagedOccurrences.splice(0), ...loggedUnflushedOccurrences.splice(0)]) {
        const id = String(occ.ref.attachmentId)
        if (!flushedLoggedAttachmentIds.has(id)) {
          runtime.recordOrphanMaskedView(id)
        }
      }
    },
    dispose() {
      return scoped.dispose()
    },
  }
}

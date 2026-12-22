/**
 * Private masked-view validation, LocalAttachmentStore publication, and scoped
 * request-image resolution for the sealed Desktop Assistance worker.
 * Never exported from the package barrel.
 */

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
 * @returns verified {@link AssistAttachmentPort}.
 */
export function createLocalAssistAttachmentPort(
  store: LocalAttachmentStore,
  model: DeepSeekCatalogModel,
  inlineBudget: {
    readonly maxImagesPerRequest: number
    readonly maxInlineRequestImageBytes: number
  },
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
      const ref = await commitPreparedImageFile(store.root, prepared)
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
      return { status: 'committed', ref, normalizedBase64 }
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

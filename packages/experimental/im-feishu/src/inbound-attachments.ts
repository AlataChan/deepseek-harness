/**
 * Bounded inbound attachment validation, chunked IPC transfer assembly, and confined
 * child-process worker execution for PDF, document, tabular, and image inputs.
 *
 * Ingress validates only declared type and byte ceiling before chunk transfer.
 * The tenant runtime executes actual magic-byte verification and parsing inside a
 * confined one-shot worker process, keeping parsed content and verified images
 * bound strictly to task, owner, and audience, and permitting images only on
 * qualified model routes.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/inbound-attachments
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** Approved inbound attachment classes for Phase B. */
export const INBOUND_ATTACHMENT_KINDS = ['pdf', 'document', 'table', 'image'] as const

/** Zod schema for the four approved inbound attachment classes. */
export const inboundAttachmentKindSchema = z.enum(INBOUND_ATTACHMENT_KINDS)

/** Approved inbound attachment class. */
export type InboundAttachmentKind = z.infer<typeof inboundAttachmentKindSchema>

/** Validated deployment limits controlling inbound attachment intake and confined worker parsing. */
export const inboundAttachmentLimitsSchema = z.object({
  maxAttachmentsPerMessage: z.number().int().min(1).max(16).default(4),
  maxAttachmentBytes: z.number().int().min(1024).max(16 * 1024 * 1024).default(5 * 1024 * 1024),
  maxTotalAttachmentBytes: z.number().int().min(1024).max(32 * 1024 * 1024).default(10 * 1024 * 1024),
  maxChunkBytes: z.number().int().min(4096).max(262_144).default(131_072),
  maxParsedTextChars: z.number().int().min(256).max(262_144).default(32_768),
  maxTableRows: z.number().int().min(1).max(2000).default(200),
  maxTableCols: z.number().int().min(1).max(128).default(32),
  maxImagePixels: z.number().int().min(1).max(64_000_000).default(16_000_000),
  maxZipEntries: z.number().int().min(1).max(1024).default(256),
  maxZipUncompressedBytes: z.number().int().min(1024).max(32 * 1024 * 1024).default(16 * 1024 * 1024),
  maxStagedEntries: z.number().int().min(1).max(512).default(64),
  staleEntryTtlMs: z.number().int().min(1_000).max(3_600_000).default(5 * 60_000),
  workerTimeoutMs: z.number().int().min(500).max(60_000).default(15_000),
}).strict()

/** Raw configuration input for inbound attachment bounds. */
export type InboundAttachmentLimitsInput = z.input<typeof inboundAttachmentLimitsSchema>

/** Resolved configuration limits for inbound attachment intake and parsing. */
export type InboundAttachmentLimits = z.output<typeof inboundAttachmentLimitsSchema>

/** Declared attachment metadata extracted from a normalized inbound IM message before byte download. */
export const incomingAttachmentMetaSchema = z.object({
  attachmentId: z.string().trim().min(1).max(128),
  resourceType: z.enum(['file', 'image']),
  resourceKey: z.string().trim().min(1).max(512),
  messageId: z.string().trim().min(1).max(256),
  fileName: z.string().trim().min(1).max(256),
  declaredKind: inboundAttachmentKindSchema,
  declaredMimeType: z.string().trim().min(1).max(256),
  declaredBytes: z.number().int().nonnegative().optional(),
}).strict()

/** Normalized inbound attachment descriptor from a platform message. */
export type IncomingAttachmentMeta = z.infer<typeof incomingAttachmentMetaSchema>

/** Compact reference to a staged bounded attachment transferred from ingress to tenant runtime. */
export const stagedAttachmentRefSchema = z.object({
  attachmentId: z.string().trim().min(1).max(128),
  fileName: z.string().trim().min(1).max(256),
  declaredKind: inboundAttachmentKindSchema,
  declaredMimeType: z.string().trim().min(1).max(256),
  totalBytes: z.number().int().positive(),
  sha256: z.string().regex(SHA256_HEX_RE),
}).strict()

/** Reference carried on `submit_delivery` naming an already-staged bounded attachment for the same delivery. */
export type StagedAttachmentRef = z.infer<typeof stagedAttachmentRefSchema>

/** One bounded chunk sent over IPC before `submit_delivery`. */
export const stageAttachmentChunkInputSchema = z.object({
  deliveryKey: z.string().min(1),
  attachmentId: z.string().trim().min(1).max(128),
  fileName: z.string().trim().min(1).max(256),
  declaredKind: inboundAttachmentKindSchema,
  declaredMimeType: z.string().trim().min(1).max(256),
  totalBytes: z.number().int().positive(),
  sha256: z.string().regex(SHA256_HEX_RE),
  chunkIndex: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive().max(256),
  dataBase64: z.string().min(1),
}).strict()

/** Validated chunk transfer payload. */
export type StageAttachmentChunkInput = z.infer<typeof stageAttachmentChunkInputSchema>

/** Structured result produced by the confined tenant attachment parser worker. */
export const workerAttachmentParseResultSchema = z.object({
  ok: z.boolean(),
  code: z.string().min(1),
  error: z.string().optional(),
  verifiedKind: inboundAttachmentKindSchema.optional(),
  verifiedMimeType: z.string().min(1).optional(),
  rawSha256: z.string().regex(SHA256_HEX_RE),
  rawBytes: z.number().int().nonnegative(),
  parsedText: z.string().optional(),
  truncated: z.boolean().optional(),
  tableMeta: z.object({
    sheetNames: z.array(z.string()),
    rowCount: z.number().int().nonnegative(),
    columnCount: z.number().int().nonnegative(),
  }).strict().optional(),
  imageMeta: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }).strict().optional(),
}).strict()

/** Validated worker parsing result payload. */
export type WorkerAttachmentParseResult = z.infer<typeof workerAttachmentParseResultSchema>

const workerStdoutEnvelopeSchema = z.object({
  protocol: z.literal('im-attachment-parse-v1'),
  jobId: z.string().min(1),
  outputPath: z.string().min(1),
  outputSha256: z.string().regex(SHA256_HEX_RE),
  ok: z.boolean(),
  code: z.string().min(1),
}).strict()

/** Final task-confined attachment intake outcome stored with task, owner, and audience metadata. */
export interface TaskAttachmentIntakeOutcome {
  readonly attachmentId: string
  readonly fileName: string
  readonly declaredKind: InboundAttachmentKind
  readonly verifiedKind: InboundAttachmentKind | null
  readonly verifiedMimeType: string | null
  readonly rawSha256: string
  readonly rawBytes: number
  readonly status: 'parsed' | 'rejected_type_mismatch' | 'rejected_oversized' | 'rejected_unqualified_model' | 'parse_failed'
  readonly reason?: string | undefined
  readonly parsedText?: string | undefined
  readonly parsedSha256?: string | undefined
  readonly truncated?: boolean | undefined
  readonly confinedRawPath?: string | undefined
  readonly confinedParsedPath?: string | undefined
  readonly imageMeta?: { readonly width: number; readonly height: number } | undefined
  readonly tableMeta?: { readonly sheetNames: readonly string[]; readonly rowCount: number; readonly columnCount: number } | undefined
}

const EXTENSION_TYPE_MAP: Readonly<Record<string, { readonly kind: InboundAttachmentKind; readonly mimeType: string }>> = {
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.txt': { kind: 'document', mimeType: 'text/plain' },
  '.md': { kind: 'document', mimeType: 'text/markdown' },
  '.docx': { kind: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  '.csv': { kind: 'table', mimeType: 'text/csv' },
  '.tsv': { kind: 'table', mimeType: 'text/tab-separated-values' },
  '.xlsx': { kind: 'table', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
}

const MIME_TYPE_MAP: Readonly<Record<string, InboundAttachmentKind>> = {
  'application/pdf': 'pdf',
  'text/plain': 'document',
  'text/markdown': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'text/csv': 'table',
  'text/tab-separated-values': 'table',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'table',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
}

/**
 * Sanitize an untrusted attachment filename into a safe non-traversing basename.
 *
 * @param rawName - Untrusted filename supplied by the messaging platform.
 * @param fallback - Safe fallback filename when rawName is empty or unsafe.
 * @returns Safe basename without directory separators, `..`, or control characters.
 */
export function sanitizeAttachmentFileName(rawName: string, fallback = 'attachment.bin'): string {
  const leaf = basename(rawName.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (leaf === '' || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    return fallback
  }
  return leaf.slice(0, 200)
}

/**
 * Validate a declared attachment filename, MIME type, and platform message type at ingress
 * before downloading or transferring any bytes. Rejects unsupported or conflicting declarations.
 *
 * @param input - Untrusted platform filename, optional MIME type, and Feishu message type.
 * @returns Classified attachment kind and canonical declared MIME type, or a fail-closed rejection reason.
 */
export function classifyDeclaredAttachment(input: {
  readonly fileName: string
  readonly mimeType?: string | undefined
  readonly resourceType: 'file' | 'image'
}): {
  readonly ok: true
  readonly fileName: string
  readonly declaredKind: InboundAttachmentKind
  readonly declaredMimeType: string
} | {
  readonly ok: false
  readonly reason: string
} {
  const safeName = sanitizeAttachmentFileName(
    input.fileName,
    input.resourceType === 'image' ? 'image.png' : '',
  )
  if (!safeName) {
    return { ok: false, reason: 'Attachment filename is missing or invalid' }
  }
  const normalizedMime = input.mimeType?.split(';')[0]?.trim().toLowerCase()
  const ext = extname(safeName).toLowerCase()
  const byExt = EXTENSION_TYPE_MAP[ext]
  const byMimeKind = normalizedMime ? MIME_TYPE_MAP[normalizedMime] : undefined

  if (input.resourceType === 'image') {
    if (byExt && byExt.kind !== 'image') {
      return { ok: false, reason: `Image attachment has non-image extension '${ext}'` }
    }
    if (byMimeKind && byMimeKind !== 'image') {
      return { ok: false, reason: `Image attachment has non-image MIME type '${normalizedMime}'` }
    }
    const mimeType = normalizedMime && byMimeKind === 'image'
      ? normalizedMime
      : (byExt?.mimeType ?? 'image/png')
    return { ok: true, fileName: safeName, declaredKind: 'image', declaredMimeType: mimeType }
  }

  if (!byExt && !byMimeKind) {
    return {
      ok: false,
      reason: `Unsupported attachment type '${safeName}' (${normalizedMime ?? 'unknown MIME'}); allowed: PDF, document, table, image`,
    }
  }
  if (byExt && byMimeKind && byExt.kind !== byMimeKind) {
    return {
      ok: false,
      reason: `Attachment extension '${ext}' (${byExt.kind}) conflicts with declared MIME type '${normalizedMime}' (${byMimeKind})`,
    }
  }
  const declaredKind = byExt?.kind ?? byMimeKind
  if (!declaredKind) {
    return {
      ok: false,
      reason: `Unsupported attachment type '${safeName}' (${normalizedMime ?? 'unknown MIME'}); allowed: PDF, document, table, image`,
    }
  }
  const declaredMimeType = (normalizedMime && byMimeKind === declaredKind)
    ? normalizedMime
    : (byExt?.mimeType ?? normalizedMime ?? 'application/octet-stream')
  return { ok: true, fileName: safeName, declaredKind, declaredMimeType }
}

/**
 * Split a bounded raw attachment buffer into fixed-size IPC chunks alongside its SHA-256 digest.
 *
 * @param input - Delivery key, attachment metadata, raw bytes, and maximum chunk ceiling.
 * @returns Ordered chunk payloads and final {@link StagedAttachmentRef}.
 */
export function buildAttachmentChunks(input: {
  readonly deliveryKey: string
  readonly attachmentId: string
  readonly fileName: string
  readonly declaredKind: InboundAttachmentKind
  readonly declaredMimeType: string
  readonly rawBytes: Buffer
  readonly maxChunkBytes: number
  readonly maxAttachmentBytes: number
}): {
  readonly ref: StagedAttachmentRef
  readonly chunks: readonly StageAttachmentChunkInput[]
} {
  if (input.rawBytes.byteLength <= 0 || input.rawBytes.byteLength > input.maxAttachmentBytes) {
    throw new Error(`Attachment byte length ${input.rawBytes.byteLength} outside bounds (1..${input.maxAttachmentBytes})`)
  }
  const sha256 = createHash('sha256').update(input.rawBytes).digest('hex')
  const totalBytes = input.rawBytes.byteLength
  const totalChunks = Math.ceil(totalBytes / input.maxChunkBytes)
  const chunks: StageAttachmentChunkInput[] = []
  for (let idx = 0; idx < totalChunks; idx++) {
    const start = idx * input.maxChunkBytes
    const slice = input.rawBytes.subarray(start, Math.min(totalBytes, start + input.maxChunkBytes))
    chunks.push({
      deliveryKey: input.deliveryKey,
      attachmentId: input.attachmentId,
      fileName: input.fileName,
      declaredKind: input.declaredKind,
      declaredMimeType: input.declaredMimeType,
      totalBytes,
      sha256,
      chunkIndex: idx,
      totalChunks,
      dataBase64: slice.toString('base64'),
    })
  }
  return {
    ref: {
      attachmentId: input.attachmentId,
      fileName: input.fileName,
      declaredKind: input.declaredKind,
      declaredMimeType: input.declaredMimeType,
      totalBytes,
      sha256,
    },
    chunks,
  }
}

interface PendingStagedAttachment {
  readonly deliveryKey: string
  readonly attachmentId: string
  readonly fileName: string
  readonly declaredKind: InboundAttachmentKind
  readonly declaredMimeType: string
  readonly totalBytes: number
  readonly sha256: string
  readonly totalChunks: number
  readonly chunks: Map<number, Buffer>
  receivedBytes: number
  readonly createdAtMs: number
  updatedAtMs: number
  completePath?: string | undefined
}

/** Optional lifecycle hooks for {@link TenantAttachmentStagingArea}. */
export interface TenantAttachmentStagingOptions {
  readonly now?: (() => number) | undefined
  readonly isDeliveryInFlight?: ((deliveryKey: string) => boolean) | undefined
}

/**
 * Tenant-owned bounded staging buffer assembling chunked raw attachments per delivery.
 * Writes complete raw bytes exclusively (`0o600`) inside a private `0o700` staging directory
 * only after verifying exact total byte count and SHA-256 digest.
 */
export class TenantAttachmentStagingArea {
  private readonly limits: InboundAttachmentLimits
  private readonly now: () => number
  private readonly isDeliveryInFlight: ((deliveryKey: string) => boolean) | undefined
  private readonly entries = new Map<string, PendingStagedAttachment>()

  /**
   * @param stagingRoot - Private tenant directory where staged raw attachments are held until parsed.
   * @param rawLimits - Validated byte and count limits.
   * @param options - Optional clock and in-flight delivery guard preventing premature pruning.
   */
  constructor(
    private readonly stagingRoot: string,
    rawLimits: InboundAttachmentLimitsInput = {},
    options: TenantAttachmentStagingOptions = {},
  ) {
    this.limits = inboundAttachmentLimitsSchema.parse(rawLimits)
    this.now = options.now ?? Date.now
    this.isDeliveryInFlight = options.isDeliveryInFlight
  }

  /**
   * Current number of in-memory pending or sealed staged attachment entries.
   *
   * @returns Count of tracked entries.
   */
  pendingEntryCount(): number {
    return this.entries.size
  }

  /**
   * Remove orphaned `.raw` and `.tmp` files left in the staging directory from a previous process
   * before accepting new deliveries. Never deletes files owned by currently tracked entries.
   *
   * @returns Number of orphaned files removed.
   */
  async cleanupOrphanedFiles(): Promise<number> {
    const trackedPaths = new Set<string>()
    for (const entry of this.entries.values()) {
      if (entry.completePath !== undefined) trackedPaths.add(resolve(entry.completePath))
    }
    let names: string[]
    try {
      names = await readdir(this.stagingRoot)
    } catch {
      return 0
    }
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.raw') && !name.endsWith('.tmp')) continue
      const fullPath = resolve(join(this.stagingRoot, name))
      if (trackedPaths.has(fullPath)) continue
      await rm(fullPath, { force: true }).catch(() => undefined)
      removed += 1
    }
    return removed
  }

  /**
   * Evict stale incomplete or unconsumed entries older than `staleEntryTtlMs` while preserving
   * any delivery currently reported as in-flight.
   *
   * @returns Number of expired entries removed.
   */
  async pruneStaleEntries(): Promise<number> {
    const nowMs = this.now()
    const removals: Promise<void>[] = []
    let pruned = 0
    for (const [k, entry] of this.entries) {
      if (nowMs - entry.updatedAtMs <= this.limits.staleEntryTtlMs) continue
      if (this.isDeliveryInFlight?.(entry.deliveryKey) === true) continue
      this.entries.delete(k)
      entry.chunks.clear()
      pruned += 1
      if (entry.completePath !== undefined) {
        removals.push(rm(entry.completePath, { force: true }))
      }
    }
    if (removals.length > 0) await Promise.allSettled(removals)
    return pruned
  }

  private key(deliveryKey: string, attachmentId: string): string {
    return `${deliveryKey}\0${attachmentId}`
  }

  /**
   * Accept one bounded attachment chunk from ingress over IPC and seal the raw file when complete.
   *
   * @param rawInput - Unvalidated chunk transfer message.
   * @returns Completion status and running received byte count.
   */
  async acceptChunk(rawInput: StageAttachmentChunkInput): Promise<{
    readonly complete: boolean
    readonly receivedBytes: number
    readonly sha256: string
  }> {
    await this.pruneStaleEntries()
    const input = stageAttachmentChunkInputSchema.parse(rawInput)
    if (input.totalBytes > this.limits.maxAttachmentBytes) {
      throw new Error(`Attachment exceeds maxAttachmentBytes (${this.limits.maxAttachmentBytes})`)
    }
    if (input.chunkIndex >= input.totalChunks) {
      throw new Error(`Chunk index ${input.chunkIndex} out of range for totalChunks=${input.totalChunks}`)
    }
    const chunkBuf = Buffer.from(input.dataBase64, 'base64')
    if (chunkBuf.byteLength === 0 || chunkBuf.byteLength > this.limits.maxChunkBytes) {
      throw new Error(`Chunk size ${chunkBuf.byteLength} outside limit ${this.limits.maxChunkBytes}`)
    }
    const deliveryEntries = [...this.entries.values()].filter(e => e.deliveryKey === input.deliveryKey)
    const compositeKey = this.key(input.deliveryKey, input.attachmentId)
    let entry = this.entries.get(compositeKey)
    const nowMs = this.now()
    if (!entry) {
      if (this.entries.size >= this.limits.maxStagedEntries) {
        throw new Error(`Attachment staging area reached maxStagedEntries (${this.limits.maxStagedEntries})`)
      }
      if (deliveryEntries.length >= this.limits.maxAttachmentsPerMessage) {
        throw new Error(`Delivery exceeds maxAttachmentsPerMessage (${this.limits.maxAttachmentsPerMessage})`)
      }
      const deliveryTotalDeclared = deliveryEntries.reduce((sum, item) => sum + item.totalBytes, 0) + input.totalBytes
      if (deliveryTotalDeclared > this.limits.maxTotalAttachmentBytes) {
        throw new Error(`Delivery exceeds maxTotalAttachmentBytes (${this.limits.maxTotalAttachmentBytes})`)
      }
      entry = {
        deliveryKey: input.deliveryKey,
        attachmentId: input.attachmentId,
        fileName: sanitizeAttachmentFileName(input.fileName),
        declaredKind: input.declaredKind,
        declaredMimeType: input.declaredMimeType,
        totalBytes: input.totalBytes,
        sha256: input.sha256,
        totalChunks: input.totalChunks,
        chunks: new Map(),
        receivedBytes: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      this.entries.set(compositeKey, entry)
    } else {
      if (
        entry.totalBytes !== input.totalBytes
        || entry.sha256 !== input.sha256
        || entry.totalChunks !== input.totalChunks
        || entry.declaredKind !== input.declaredKind
      ) {
        throw new Error('Conflicting attachment metadata across chunks')
      }
      entry.updatedAtMs = nowMs
      if (entry.completePath !== undefined) {
        return { complete: true, receivedBytes: entry.totalBytes, sha256: entry.sha256 }
      }
    }

    if (!entry.chunks.has(input.chunkIndex)) {
      if (entry.receivedBytes + chunkBuf.byteLength > entry.totalBytes) {
        this.entries.delete(compositeKey)
        entry.chunks.clear()
        throw new Error('Cumulative staged attachment bytes exceed declared totalBytes')
      }
      entry.chunks.set(input.chunkIndex, chunkBuf)
      entry.receivedBytes += chunkBuf.byteLength
      entry.updatedAtMs = nowMs
    }

    if (entry.chunks.size < entry.totalChunks) {
      return { complete: false, receivedBytes: entry.receivedBytes, sha256: entry.sha256 }
    }

    const ordered: Buffer[] = []
    for (let i = 0; i < entry.totalChunks; i++) {
      const part = entry.chunks.get(i)
      if (!part) {
        this.entries.delete(compositeKey)
        entry.chunks.clear()
        throw new Error(`Missing attachment chunk ${i}`)
      }
      ordered.push(part)
    }
    const combined = Buffer.concat(ordered)
    if (combined.byteLength !== entry.totalBytes) {
      this.entries.delete(compositeKey)
      entry.chunks.clear()
      throw new Error(`Staged attachment byte count ${combined.byteLength} does not match declared ${entry.totalBytes}`)
    }
    const actualSha = createHash('sha256').update(combined).digest('hex')
    if (actualSha !== entry.sha256) {
      this.entries.delete(compositeKey)
      entry.chunks.clear()
      throw new Error('Staged attachment SHA-256 digest mismatch')
    }

    await mkdir(this.stagingRoot, { recursive: true, mode: 0o700 })
    const safeFile = join(this.stagingRoot, `${createHash('sha256').update(compositeKey).digest('hex')}.raw`)
    const tempFile = `${safeFile}.${randomUUID()}.tmp`
    try {
      const handle = await open(tempFile, 'wx', 0o600)
      try {
        await handle.writeFile(combined)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tempFile, safeFile)
    } catch (error) {
      await rm(tempFile, { force: true }).catch(() => undefined)
      this.entries.delete(compositeKey)
      entry.chunks.clear()
      throw error
    }
    entry.chunks.clear()
    entry.completePath = safeFile
    entry.updatedAtMs = this.now()
    return { complete: true, receivedBytes: entry.totalBytes, sha256: entry.sha256 }
  }

  /**
   * Consume a verified staged raw attachment for a matching `deliveryKey` and `ref`.
   *
   * @param deliveryKey - Exact delivery key that staged the attachment.
   * @param ref - Reference submitted on `submit_delivery`.
   * @returns Canonical path to the staged raw bytes file, or undefined if missing or mismatched.
   */
  consumeStagedFile(deliveryKey: string, ref: StagedAttachmentRef): string | undefined {
    const compositeKey = this.key(deliveryKey, ref.attachmentId)
    const entry = this.entries.get(compositeKey)
    if (!entry || entry.completePath === undefined) return undefined
    if (entry.sha256 !== ref.sha256 || entry.totalBytes !== ref.totalBytes || entry.declaredKind !== ref.declaredKind) {
      return undefined
    }
    this.entries.delete(compositeKey)
    return entry.completePath
  }

  /**
   * Remove any staged raw files remaining for a rejected or cancelled delivery.
   *
   * @param deliveryKey - Delivery key whose staged files should be discarded.
   */
  async discardDelivery(deliveryKey: string): Promise<void> {
    const removals: Promise<void>[] = []
    for (const [k, entry] of this.entries) {
      if (entry.deliveryKey !== deliveryKey) continue
      this.entries.delete(k)
      if (entry.completePath !== undefined) {
        removals.push(rm(entry.completePath, { force: true }))
      }
    }
    await Promise.allSettled(removals)
  }
}

function buildScrubbedWorkerEnv(workDir: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: workDir,
    TMPDIR: workDir,
    NODE_ENV: 'production',
  }
  if (typeof process.env.PATH === 'string' && process.env.PATH.length > 0) {
    env.PATH = process.env.PATH
  }
  if (typeof process.env.TSX_TSCONFIG_PATH === 'string' && process.env.TSX_TSCONFIG_PATH.length > 0) {
    env.TSX_TSCONFIG_PATH = process.env.TSX_TSCONFIG_PATH
  }
  return env
}

function resolveWorkerInvocation(specPath: string): { readonly command: string; readonly args: readonly string[] } {
  const selfPath = fileURLToPath(import.meta.url)
  if (selfPath.endsWith('.ts')) {
    const workerTs = fileURLToPath(new URL('./attachment-parser-worker.ts', import.meta.url))
    return {
      command: process.execPath,
      args: ['--import', import.meta.resolve('tsx/esm'), workerTs, specPath],
    }
  }
  const workerJs = fileURLToPath(new URL('./attachment-parser-worker.js', import.meta.url))
  return {
    command: process.execPath,
    args: [workerJs, specPath],
  }
}

/**
 * Parse and validate one staged inbound attachment inside a confined one-shot child process worker,
 * then place verified outputs strictly inside the task's private confined draft directory.
 * Image inputs are accepted ONLY when `imageModelQualified` is true for the pinned model route.
 *
 * @param input - Staged raw file path, task draft confinement path, model image qualification flag, and limits.
 * @returns Structured task attachment intake outcome bound to the task draft.
 */
export async function parseAndConfineTaskAttachment(input: {
  readonly attachmentId: string
  readonly fileName: string
  readonly declaredKind: InboundAttachmentKind
  readonly declaredMimeType: string
  readonly stagedRawPath: string
  readonly draftPath: string
  readonly imageModelQualified: boolean
  readonly limits?: InboundAttachmentLimitsInput | undefined
  readonly removeStagedAfter?: boolean | undefined
}): Promise<TaskAttachmentIntakeOutcome> {
  const limits = inboundAttachmentLimitsSchema.parse(input.limits ?? {})
  const safeFileName = sanitizeAttachmentFileName(input.fileName)
  const rawInfo = await lstat(input.stagedRawPath)
  if (rawInfo.isSymbolicLink() || !rawInfo.isFile()) {
    throw new Error('Staged attachment path must be a regular non-symlink file')
  }
  const rawBytes = rawInfo.size
  const rawBufferForHash = await readFile(input.stagedRawPath)
  const rawSha256 = createHash('sha256').update(rawBufferForHash).digest('hex')
  if (rawBytes > limits.maxAttachmentBytes) {
    if (input.removeStagedAfter !== false) await rm(input.stagedRawPath, { force: true }).catch(() => undefined)
    return {
      attachmentId: input.attachmentId,
      fileName: safeFileName,
      declaredKind: input.declaredKind,
      verifiedKind: null,
      verifiedMimeType: null,
      rawSha256,
      rawBytes,
      status: 'rejected_oversized',
      reason: `Attachment exceeds maximum byte limit (${limits.maxAttachmentBytes} bytes)`,
    }
  }

  const canonicalDraft = await realpath(input.draftPath)
  const attachmentsRoot = join(canonicalDraft, '.attachments')
  await mkdir(attachmentsRoot, { recursive: true, mode: 0o700 })
  await chmod(attachmentsRoot, 0o700)

  const workDir = await mkdtemp(join(attachmentsRoot, '.worker-'))
  await chmod(workDir, 0o700)
  const workerInputPath = join(workDir, 'input.raw')
  const workerSpecPath = join(workDir, 'job.json')
  const workerOutputPath = join(workDir, 'output.json')

  try {
    await copyFile(input.stagedRawPath, workerInputPath)
    await chmod(workerInputPath, 0o600)
    const jobId = randomUUID()
    const spec = {
      protocol: 'im-attachment-parse-v1' as const,
      jobId,
      inputPath: workerInputPath,
      outputPath: workerOutputPath,
      fileName: safeFileName,
      declaredKind: input.declaredKind,
      declaredMimeType: input.declaredMimeType,
      maxRawBytes: limits.maxAttachmentBytes,
      maxParsedTextChars: limits.maxParsedTextChars,
      maxTableRows: limits.maxTableRows,
      maxTableCols: limits.maxTableCols,
      maxImagePixels: limits.maxImagePixels,
      maxZipEntries: limits.maxZipEntries,
      maxZipUncompressedBytes: limits.maxZipUncompressedBytes,
    }
    const specHandle = await open(workerSpecPath, 'wx', 0o600)
    try {
      await specHandle.writeFile(`${JSON.stringify(spec)}\n`, 'utf8')
      await specHandle.sync()
    } finally {
      await specHandle.close()
    }

    const invocation = resolveWorkerInvocation(workerSpecPath)
    const { exitCode, stdout, stderr, timedOut } = await runConfinedWorker(
      invocation.command,
      invocation.args,
      workDir,
      limits.workerTimeoutMs,
    )
    if (timedOut) {
      return {
        attachmentId: input.attachmentId,
        fileName: safeFileName,
        declaredKind: input.declaredKind,
        verifiedKind: null,
        verifiedMimeType: null,
        rawSha256,
        rawBytes,
        status: 'parse_failed',
        reason: `Confined attachment parser timed out after ${limits.workerTimeoutMs}ms`,
      }
    }
    if (exitCode !== 0) {
      return {
        attachmentId: input.attachmentId,
        fileName: safeFileName,
        declaredKind: input.declaredKind,
        verifiedKind: null,
        verifiedMimeType: null,
        rawSha256,
        rawBytes,
        status: 'parse_failed',
        reason: `Confined attachment parser exited ${exitCode}: ${stderr.trim().slice(0, 240)}`,
      }
    }

    const envelopeLine = stdout.trim().split('\n').at(-1) ?? ''
    const envelope = workerStdoutEnvelopeSchema.parse(JSON.parse(envelopeLine))
    if (envelope.jobId !== jobId || resolve(envelope.outputPath) !== resolve(workerOutputPath)) {
      throw new Error('Confined worker returned mismatched job envelope')
    }
    const outText = await readFile(workerOutputPath, 'utf8')
    const outHash = createHash('sha256').update(outText, 'utf8').digest('hex')
    if (outHash !== envelope.outputSha256) {
      throw new Error('Confined worker output SHA-256 verification failed')
    }
    const parsed = workerAttachmentParseResultSchema.parse(JSON.parse(outText))
    if (!parsed.ok || parsed.verifiedKind === undefined || parsed.verifiedMimeType === undefined) {
      return {
        attachmentId: input.attachmentId,
        fileName: safeFileName,
        declaredKind: input.declaredKind,
        verifiedKind: null,
        verifiedMimeType: null,
        rawSha256: parsed.rawSha256,
        rawBytes: parsed.rawBytes,
        status: parsed.code === 'TYPE_MISMATCH' || parsed.code === 'IMAGE_DIMENSIONS_INVALID'
          ? 'rejected_type_mismatch'
          : 'parse_failed',
        reason: parsed.error ?? `Worker rejected attachment (${parsed.code})`,
      }
    }

    if (parsed.verifiedKind === 'image' && !input.imageModelQualified) {
      return {
        attachmentId: input.attachmentId,
        fileName: safeFileName,
        declaredKind: input.declaredKind,
        verifiedKind: 'image',
        verifiedMimeType: parsed.verifiedMimeType,
        rawSha256: parsed.rawSha256,
        rawBytes: parsed.rawBytes,
        status: 'rejected_unqualified_model',
        reason: 'Pinned model route is not qualified for image inputs; image bytes were withheld',
        ...(parsed.imageMeta !== undefined ? { imageMeta: parsed.imageMeta } : {}),
      }
    }

    // Store verified attachment outputs strictly inside this task's private confined draft directory.
    const safeAttachDir = join(attachmentsRoot, createHash('sha256').update(input.attachmentId).digest('hex').slice(0, 24))
    await mkdir(safeAttachDir, { recursive: true, mode: 0o700 })
    await chmod(safeAttachDir, 0o700)
    const confinedRawPath = join(safeAttachDir, `raw-${safeFileName}`)
    await copyFile(workerInputPath, confinedRawPath)
    await chmod(confinedRawPath, 0o400)

    let confinedParsedPath: string | undefined
    let parsedSha256: string | undefined
    if (parsed.parsedText !== undefined) {
      confinedParsedPath = join(safeAttachDir, 'parsed.txt')
      const tmpParsed = `${confinedParsedPath}.${randomUUID()}.tmp`
      const handle = await open(tmpParsed, 'wx', 0o400)
      try {
        await handle.writeFile(parsed.parsedText, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tmpParsed, confinedParsedPath)
      parsedSha256 = createHash('sha256').update(parsed.parsedText, 'utf8').digest('hex')
    }

    return {
      attachmentId: input.attachmentId,
      fileName: safeFileName,
      declaredKind: input.declaredKind,
      verifiedKind: parsed.verifiedKind,
      verifiedMimeType: parsed.verifiedMimeType,
      rawSha256: parsed.rawSha256,
      rawBytes: parsed.rawBytes,
      status: 'parsed',
      ...(parsed.parsedText !== undefined ? { parsedText: parsed.parsedText } : {}),
      ...(parsedSha256 !== undefined ? { parsedSha256 } : {}),
      ...(parsed.truncated !== undefined ? { truncated: parsed.truncated } : {}),
      confinedRawPath,
      ...(confinedParsedPath !== undefined ? { confinedParsedPath } : {}),
      ...(parsed.imageMeta !== undefined ? { imageMeta: parsed.imageMeta } : {}),
      ...(parsed.tableMeta !== undefined ? { tableMeta: parsed.tableMeta } : {}),
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    if (input.removeStagedAfter !== false) {
      await rm(input.stagedRawPath, { force: true }).catch(() => undefined)
    }
  }
}

function runConfinedWorker(
  command: string,
  args: readonly string[],
  workDir: string,
  timeoutMs: number,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolveDone) => {
    const child = spawn(command, [...args], {
      cwd: workDir,
      env: buildScrubbedWorkerEnv(workDir),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const maxLogBytes = 256 * 1024

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < maxLogBytes) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxLogBytes) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    const settle = (code: number | null) => {
      clearTimeout(timer)
      resolveDone({ exitCode: code, stdout, stderr, timedOut })
    }
    child.once('error', (error) => {
      stderr += `\n${error.message}`
      settle(-1)
    })
    child.once('close', (code) => {
      settle(code)
    })
  })
}

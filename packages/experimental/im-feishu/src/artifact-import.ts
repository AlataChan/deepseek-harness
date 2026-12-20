/**
 * Shared chunked, digest-verified immutable artifact downloader and atomic local importer.
 * Used identically by Octopus Desktop continuation (`拉取到本地继续处理`) and the enrolled-device
 * CLI (`dsh --profile octopus-cloud-cli artifact-download`).
 *
 * Enforces:
 * - canonical real directory validation (rejects symlinks and path traversal)
 * - bounded chunk transfers with per-chunk SHA-256 and server-side live authorization rechecks
 * - full-file byte length and SHA-256 digest verification before atomic commit
 * - explicit collision handling (`fail`, `rename`, or `overwrite` of regular non-symlink files only)
 * - zero partial output left behind on revocation, digest mismatch, or cancellation
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/artifact-import
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES,
  type ArtifactDownloadChunkResult,
  type ArtifactKind,
} from './cloud-artifact-store.ts'
import type { PublicationAudienceScope } from './cloud-org-schema.ts'

/** Explicit local file collision policy during artifact import. */
export const artifactCollisionPolicySchema = z.enum(['fail', 'rename', 'overwrite'])

/** Explicit local file collision policy. */
export type ArtifactCollisionPolicy = z.infer<typeof artifactCollisionPolicySchema>

/** Durable continuation reference linking a locally imported copy back to its immutable cloud task and version. */
export interface CloudContinuationReference {
  readonly schemaVersion: 1
  readonly tenantId: string
  readonly projectCode: string
  readonly taskId: string
  readonly revisionId: string
  readonly generation: number
  readonly snapshotVersion: string
  readonly artifactId: string
  readonly version: number
  readonly versionLabel: string
  readonly kind: ArtifactKind
  readonly title: string
  readonly fileName: string
  readonly mimeType: string
  readonly bytes: number
  readonly sha256: string
  readonly sourceRefs: readonly string[]
  /** Authoritative disclosure ceiling (`narrow` fail-closed when omitted by older servers). */
  readonly sourceAudienceScope?: PublicationAudienceScope | undefined
  readonly importedPath: string
  readonly importedAt: string
}

/** Closed error codes thrown by {@link downloadAndImportCloudArtifact}. */
export type ArtifactImportErrorCode =
  | 'INVALID_DESTINATION'
  | 'UNSAFE_PATH'
  | 'SYMLINK_REJECTED'
  | 'COLLISION_EXISTS'
  | 'ABORTED'
  | 'DIGEST_MISMATCH'
  | 'SIZE_MISMATCH'
  | 'CHUNK_MISMATCH'

/** Typed error raised when artifact download or local atomic import fails closed. */
export class ArtifactImportError extends Error {
  /**
   * @param code - Closed artifact import error code.
   * @param message - Safe diagnostic explanation.
   */
  constructor(
    readonly code: ArtifactImportErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ArtifactImportError'
  }
}

/** Inputs required to download and atomically import one immutable cloud artifact version. */
export interface DownloadAndImportArtifactInput {
  readonly taskId: string
  readonly artifactId: string
  readonly version: number
  readonly expectedSha256: string
  readonly destinationDir: string
  readonly targetFileName?: string | undefined
  readonly collisionPolicy?: ArtifactCollisionPolicy | undefined
  readonly chunkSizeBytes?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly onProgress?: ((progress: { readonly receivedBytes: number; readonly totalBytes: number }) => void) | undefined
  readonly fetchChunk: (params: {
    readonly taskId: string
    readonly artifactId: string
    readonly version: number
    readonly expectedSha256: string
    readonly offset: number
    readonly length: number
  }) => Promise<ArtifactDownloadChunkResult>
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function validateSafeTargetLeaf(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed === ''
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(trimmed)
    || basename(trimmed) !== trimmed
  ) {
    throw new ArtifactImportError('UNSAFE_PATH', `Unsafe target filename '${raw}'`)
  }
  return trimmed
}

async function resolveNonCollidingPath(
  canonicalDir: string,
  fileName: string,
  policy: ArtifactCollisionPolicy,
): Promise<string> {
  const baseTarget = resolve(canonicalDir, fileName)
  if (!inside(canonicalDir, baseTarget)) {
    throw new ArtifactImportError('UNSAFE_PATH', 'Resolved target path escapes destination directory')
  }
  const existing = await lstat(baseTarget).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null
    throw error
  })
  if (existing === null) return baseTarget
  if (existing.isSymbolicLink()) {
    throw new ArtifactImportError('SYMLINK_REJECTED', `Refusing to import over symlink '${fileName}'`)
  }
  if (existing.isDirectory()) {
    if (policy === 'rename') {
      return findRenamedSlot(canonicalDir, fileName)
    }
    throw new ArtifactImportError('COLLISION_EXISTS', `Destination path '${fileName}' is an existing directory`)
  }
  if (policy === 'fail') {
    throw new ArtifactImportError('COLLISION_EXISTS', `Destination file '${fileName}' already exists`)
  }
  if (policy === 'overwrite') {
    return baseTarget
  }
  return findRenamedSlot(canonicalDir, fileName)
}

async function findRenamedSlot(canonicalDir: string, fileName: string): Promise<string> {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  for (let suffix = 2; suffix <= 999; suffix++) {
    const candidateName = `${stem} (${suffix})${ext}`
    const candidatePath = resolve(canonicalDir, candidateName)
    if (!inside(canonicalDir, candidatePath)) {
      throw new ArtifactImportError('UNSAFE_PATH', 'Renamed target escapes destination directory')
    }
    const exists = await lstat(candidatePath).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })
    if (exists === null) return candidatePath
  }
  throw new ArtifactImportError('COLLISION_EXISTS', `Could not allocate a unique filename for '${fileName}'`)
}

/**
 * Download one immutable cloud artifact version in bounded chunks, verify every chunk digest
 * and the complete file byte length + SHA-256 digest, and atomically import into `destinationDir`.
 * Leaves zero partial files behind on revocation, cancellation, symlink, traversal, or digest mismatch.
 *
 * @param input - Artifact identity, expected digest, destination directory, collision policy, and chunk fetcher.
 * @returns Continuation reference linking the local file back to the cloud task and artifact version.
 */
export async function downloadAndImportCloudArtifact(
  input: DownloadAndImportArtifactInput,
): Promise<CloudContinuationReference> {
  if (!isAbsolute(input.destinationDir)) {
    throw new ArtifactImportError('INVALID_DESTINATION', 'Destination directory must be an absolute path')
  }
  const destStat = await lstat(input.destinationDir).catch(() => null)
  if (!destStat) {
    throw new ArtifactImportError('INVALID_DESTINATION', 'Destination directory does not exist')
  }
  if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
    throw new ArtifactImportError('SYMLINK_REJECTED', 'Destination path must be a real non-symlink directory')
  }
  const canonicalDir = await realpath(input.destinationDir)
  const policy = artifactCollisionPolicySchema.parse(input.collisionPolicy ?? 'fail')
  const chunkSize = Math.max(1024, Math.min(input.chunkSizeBytes ?? MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES, MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES))

  const tempPath = join(canonicalDir, `.dsh-import-${randomUUID()}.tmp`)
  let tempCreated = false
  let committed = false
  let handle: Awaited<ReturnType<typeof open>> | undefined

  try {
    if (input.signal?.aborted) {
      throw new ArtifactImportError('ABORTED', 'Artifact import was cancelled before download began')
    }
    handle = await open(tempPath, 'wx', 0o600)
    tempCreated = true

    const fullHasher = createHash('sha256')
    let offset = 0
    let firstMeta: ArtifactDownloadChunkResult | undefined

    while (true) {
      if (input.signal?.aborted) {
        throw new ArtifactImportError('ABORTED', 'Artifact import was cancelled during chunk download')
      }
      const chunk = await input.fetchChunk({
        taskId: input.taskId,
        artifactId: input.artifactId,
        version: input.version,
        expectedSha256: input.expectedSha256,
        offset,
        length: chunkSize,
      })
      if (
        chunk.taskId !== input.taskId
        || chunk.artifactId !== input.artifactId
        || chunk.version !== input.version
        || chunk.sha256 !== input.expectedSha256
        || chunk.offset !== offset
      ) {
        throw new ArtifactImportError('CHUNK_MISMATCH', 'Server chunk metadata does not match requested immutable artifact')
      }
      if (!firstMeta) {
        firstMeta = chunk
      } else if (
        chunk.totalBytes !== firstMeta.totalBytes
        || chunk.fileName !== firstMeta.fileName
        || chunk.sourceAudienceScope !== firstMeta.sourceAudienceScope
      ) {
        throw new ArtifactImportError('CHUNK_MISMATCH', 'Artifact metadata changed across chunks')
      }
      const raw = Buffer.from(chunk.dataBase64, 'base64')
      if (raw.byteLength !== chunk.chunkBytes) {
        throw new ArtifactImportError('SIZE_MISMATCH', 'Decoded chunk byte length did not match declared chunkBytes')
      }
      const actualChunkSha = createHash('sha256').update(raw).digest('hex')
      if (actualChunkSha !== chunk.chunkSha256) {
        throw new ArtifactImportError('DIGEST_MISMATCH', `Chunk SHA-256 verification failed at offset ${offset}`)
      }
      if (raw.byteLength > 0) {
        await handle.writeFile(raw)
        fullHasher.update(raw)
      }
      offset += raw.byteLength
      if (offset !== chunk.nextOffset || offset > chunk.totalBytes) {
        throw new ArtifactImportError('SIZE_MISMATCH', 'Cumulative downloaded bytes diverged from expected offset')
      }
      input.onProgress?.({ receivedBytes: offset, totalBytes: chunk.totalBytes })
      if (chunk.done) break
      if (raw.byteLength === 0) {
        throw new ArtifactImportError('CHUNK_MISMATCH', 'Received empty non-terminal chunk from server')
      }
    }

    if (offset !== firstMeta.totalBytes) {
      throw new ArtifactImportError(
        'SIZE_MISMATCH',
        `Downloaded ${offset} bytes but expected ${firstMeta.totalBytes} bytes`,
      )
    }
    const finalSha256 = fullHasher.digest('hex')
    if (finalSha256 !== input.expectedSha256 || finalSha256 !== firstMeta.sha256) {
      throw new ArtifactImportError(
        'DIGEST_MISMATCH',
        `Imported artifact SHA-256 '${finalSha256}' does not match expected '${input.expectedSha256}'`,
      )
    }

    if (input.signal?.aborted) {
      throw new ArtifactImportError('ABORTED', 'Artifact import was cancelled before atomic commit')
    }

    const safeName = validateSafeTargetLeaf(input.targetFileName ?? firstMeta.fileName)
    const finalPath = await resolveNonCollidingPath(canonicalDir, safeName, policy)
    await handle.sync()
    await handle.close()
    handle = undefined

    // Re-check target is not a symlink right before atomic rename.
    const preRename = await lstat(finalPath).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })
    if (preRename !== null) {
      if (preRename.isSymbolicLink()) {
        throw new ArtifactImportError('SYMLINK_REJECTED', `Refusing to overwrite symlink '${safeName}'`)
      }
      if (policy === 'fail') {
        throw new ArtifactImportError('COLLISION_EXISTS', `Destination file '${safeName}' already exists`)
      }
    }

    await rename(tempPath, finalPath)
    committed = true

    return {
      schemaVersion: 1,
      tenantId: firstMeta.tenantId,
      projectCode: firstMeta.projectCode,
      taskId: firstMeta.taskId,
      revisionId: firstMeta.revisionId,
      generation: firstMeta.generation,
      snapshotVersion: firstMeta.snapshotVersion,
      artifactId: firstMeta.artifactId,
      version: firstMeta.version,
      versionLabel: firstMeta.versionLabel,
      kind: firstMeta.kind,
      title: firstMeta.title,
      fileName: safeName,
      mimeType: firstMeta.mimeType,
      bytes: firstMeta.totalBytes,
      sha256: finalSha256,
      sourceRefs: [...firstMeta.sourceRefs],
      sourceAudienceScope: firstMeta.sourceAudienceScope ?? 'narrow',
      importedPath: finalPath,
      importedAt: new Date().toISOString(),
    }
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined)
    }
    if (tempCreated && !committed) {
      await unlink(tempPath).catch(() => undefined)
    }
  }
}

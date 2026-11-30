/**
 * Canonical `realpath` path confinement, read-only snapshot inventory, and atomic durable step artifacts.
 *
 * Read access is restricted to pinned `snapshotPath`, `guidelinesFile`, and `runOutDir`.
 * Write access is restricted strictly to `runOutDir`. Symlinks and parent escapes fail closed.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/paths
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  FLOW_SCHEMA_VERSION,
  FLOW_STEP_IDS,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  FlowPathDeniedError,
  FlowVersionMismatchError,
  flowStepArtifactEnvelopeSchema,
  type FlowRunId,
  type FlowStepArtifactEnvelope,
  type FlowStepId,
  type SnapshotFileEntry,
  type SnapshotInventoryResult,
} from './types.ts'

/** Runner-owned checkpoint and final output basenames inside `runOutDir` protected from model file writes. */
export const RESERVED_FLOW_ARTIFACT_NAMES: readonly string[] = [
  ...FLOW_STEP_IDS.map((stepId, index) => `${String(index + 1).padStart(2, '0')}-${stepId.replaceAll('_', '-')}.json`),
  'checklist-verified.md',
]

/**
 * Whether `canonicalTarget` refers to a runner-owned checkpoint, final output, or temporary file inside `runOutDir`.
 * @param runOutDir - Canonical private run output directory.
 * @param canonicalTarget - Canonical resolved target path.
 * @returns True when the target is reserved for trusted runner writes only.
 */
export async function isReservedFlowArtifactPath(runOutDir: string, canonicalTarget: string): Promise<boolean> {
  const canonicalOut = await realpath(runOutDir)
  const rel = relative(canonicalOut, canonicalTarget)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
  if (rel.includes(sep)) return false
  for (const reserved of RESERVED_FLOW_ARTIFACT_NAMES) {
    if (rel === reserved || (rel.startsWith(`${reserved}.`) && rel.endsWith('.tmp'))) {
      return true
    }
  }
  return false
}

/** Canonical directories pinned for one Flow run. */
export interface PinnedFlowPaths {
  readonly projectCode: string
  readonly projectTitle?: string | undefined
  readonly snapshotVersion: string
  readonly snapshotPath: string
  readonly guidelinesFile: string
  readonly runOutDir: string
}

/** Bounds for deterministic Step 0 (`snapshot_inventory`) enumeration. */
export interface SnapshotInventoryLimits {
  readonly maxSnapshotFiles: number
  readonly maxSnapshotFileBytes: number
  readonly maxExcerptChars: number
}

const manifestSchema = z.object({
  projectCode: z.string().min(1),
  projectTitle: z.string().min(1).optional(),
  version: z.string().min(1),
  guidelines: z.string().min(1).optional(),
  guidelinesFile: z.string().min(1).optional(),
}).loose().refine(
  data => data.guidelines !== undefined || data.guidelinesFile !== undefined,
  'Snapshot manifest must declare guidelines',
)

/**
 * Compute lowercase hexadecimal SHA-256 of UTF-8 text or binary bytes.
 * @param data - Input string or buffer.
 * @returns 64-character lowercase hex digest.
 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Produce canonical deterministic JSON serialization with sorted object keys.
 * @param value - JSON-compatible value.
 * @returns Canonical JSON string.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
  const fields: string[] = []
  for (const [key, val] of entries) {
    if (val === undefined) continue
    fields.push(`${JSON.stringify(key)}:${canonicalJson(val)}`)
  }
  return `{${fields.join(',')}}`
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function resolveNoSymlinkPrefix(root: string, target: string): Promise<string> {
  const canonicalRoot = await realpath(root)
  const rel = relative(canonicalRoot, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new FlowPathDeniedError(`Path escapes confined root '${canonicalRoot}'`)
  }
  let current = canonicalRoot
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean)
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new FlowPathDeniedError(`Path segment '${segment}' is not permitted`)
    }
    const next = join(current, segment)
    try {
      const stat = await lstat(next)
      if (stat.isSymbolicLink()) {
        throw new FlowPathDeniedError(`Symbolic link '${next}' is not permitted`)
      }
      current = await realpath(next)
      if (!insideRoot(canonicalRoot, current)) {
        throw new FlowPathDeniedError(`Resolved path '${current}' escapes confined root`)
      }
    } catch (error) {
      if (error instanceof FlowPathDeniedError) throw error
      if (isEnoent(error)) {
        current = next
        continue
      }
      throw error
    }
  }
  return current
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/**
 * Re-resolve and verify pinned canonical `snapshotPath`, `guidelinesFile`, and `runOutDir`
 * plus live snapshot manifest identity. Called before execution and before every resumed step.
 * @param paths - Pinned path specification from the Flow run record.
 * @returns Verified canonical paths for snapshot, guidelines, and private run output.
 */
export async function verifyPinnedSnapshot(paths: PinnedFlowPaths): Promise<{
  readonly snapshotPath: string
  readonly guidelinesPath: string
  readonly runOutDir: string
  readonly projectTitle?: string | undefined
}> {
  let canonicalSnapshot: string
  try {
    canonicalSnapshot = await realpath(paths.snapshotPath)
  } catch (error) {
    throw new FlowPathDeniedError(`Pinned snapshot path is inaccessible: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (canonicalSnapshot !== resolve(paths.snapshotPath)) {
    throw new FlowPathDeniedError('Pinned snapshot path must remain canonical')
  }
  const snapStat = await lstat(canonicalSnapshot)
  if (!snapStat.isDirectory() || snapStat.isSymbolicLink()) {
    throw new FlowPathDeniedError('Pinned snapshot path must be a real directory')
  }

  const manifestCandidate = join(canonicalSnapshot, 'manifest.json')
  const manifestReal = await resolveNoSymlinkPrefix(canonicalSnapshot, manifestCandidate)
  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(await readFile(manifestReal, 'utf8'))
  } catch (error) {
    throw new FlowVersionMismatchError(`Pinned snapshot manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = manifestSchema.safeParse(rawManifest)
  if (!parsed.success) {
    throw new FlowVersionMismatchError('Pinned snapshot manifest schema is invalid')
  }
  if (parsed.data.projectCode !== paths.projectCode || parsed.data.version !== paths.snapshotVersion) {
    throw new FlowVersionMismatchError(
      `Snapshot manifest mismatch: expected ${paths.projectCode}@${paths.snapshotVersion}, `
      + `found ${parsed.data.projectCode}@${parsed.data.version}`,
    )
  }
  const declaredGuidelines = parsed.data.guidelines ?? parsed.data.guidelinesFile
  if (declaredGuidelines !== paths.guidelinesFile) {
    throw new FlowVersionMismatchError(
      `Snapshot guidelines mismatch: expected '${paths.guidelinesFile}', found '${declaredGuidelines}'`,
    )
  }

  const guidelinesCandidate = resolve(canonicalSnapshot, paths.guidelinesFile)
  const guidelinesReal = await resolveNoSymlinkPrefix(canonicalSnapshot, guidelinesCandidate)
  const guidelinesStat = await lstat(guidelinesReal)
  if (!guidelinesStat.isFile() || guidelinesStat.isSymbolicLink()) {
    throw new FlowPathDeniedError('Pinned guidelines file must be a regular file inside the snapshot')
  }

  await mkdir(paths.runOutDir, { recursive: true, mode: 0o700 })
  const canonicalRunOut = await realpath(paths.runOutDir)
  if (canonicalRunOut !== resolve(paths.runOutDir)) {
    throw new FlowPathDeniedError('Private run output directory must remain canonical')
  }
  const outStat = await lstat(canonicalRunOut)
  if (!outStat.isDirectory() || outStat.isSymbolicLink()) {
    throw new FlowPathDeniedError('Private run output directory must be a real directory')
  }
  if (insideRoot(canonicalSnapshot, canonicalRunOut) || insideRoot(canonicalRunOut, canonicalSnapshot)) {
    throw new FlowPathDeniedError('Private run output directory must not overlap the pinned snapshot')
  }

  const manifestProjectTitle = parsed.data.projectTitle?.trim()
  const requestedProjectTitle = paths.projectTitle?.trim()
  if (
    manifestProjectTitle !== undefined
    && manifestProjectTitle.length > 0
    && requestedProjectTitle !== undefined
    && requestedProjectTitle.length > 0
    && manifestProjectTitle !== requestedProjectTitle
  ) {
    throw new FlowVersionMismatchError(
      `Snapshot projectTitle mismatch: expected '${requestedProjectTitle}', found '${manifestProjectTitle}'`,
    )
  }
  const projectTitle = (manifestProjectTitle && manifestProjectTitle.length > 0)
    ? manifestProjectTitle
    : (requestedProjectTitle && requestedProjectTitle.length > 0 ? requestedProjectTitle : undefined)

  return {
    snapshotPath: canonicalSnapshot,
    guidelinesPath: guidelinesReal,
    runOutDir: canonicalRunOut,
    ...(projectTitle !== undefined ? { projectTitle } : {}),
  }
}

/**
 * Confine a requested file path under Flow access rules:
 * - `read`: allowed only inside canonical `snapshotPath` or `runOutDir` (symlinks rejected).
 * - `write`: allowed ONLY inside canonical `runOutDir`; writes to `snapshotPath` or guidelines fail closed.
 *   When `protectReservedArtifacts` is true, writes to runner-owned checkpoint envelopes, `.tmp` files,
 *   and `checklist-verified.md` inside `runOutDir` also fail closed.
 * @param paths - Verified canonical Flow roots, effective tool `cwd`, and optional reserved-artifact guard.
 * @param requested - Relative or absolute path requested by a step or tool call.
 * @param mode - Requested access mode.
 * @returns Canonical confined absolute path.
 */
export async function confineFlowPath(
  paths: {
    readonly snapshotPath: string
    readonly runOutDir: string
    readonly cwd?: string
    readonly protectReservedArtifacts?: boolean
  },
  requested: string,
  mode: 'read' | 'write',
): Promise<string> {
  if (requested.trim() === '') {
    throw new FlowPathDeniedError('File path must be non-empty')
  }
  const baseCwd = paths.cwd ?? paths.runOutDir
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(baseCwd, requested)
  const canonicalOut = await realpath(paths.runOutDir)
  const canonicalSnap = await realpath(paths.snapshotPath)

  if (mode === 'write') {
    if (!insideRoot(canonicalOut, candidate)) {
      throw new FlowPathDeniedError('Writes are confined strictly to the private run output directory; snapshot and guidelines are read-only')
    }
    const resolvedWrite = await resolveNoSymlinkPrefix(canonicalOut, candidate)
    if (paths.protectReservedArtifacts && await isReservedFlowArtifactPath(canonicalOut, resolvedWrite)) {
      throw new FlowPathDeniedError(`Cannot write or edit runner-owned Flow checkpoint or output artifact '${basename(resolvedWrite)}'`)
    }
    return resolvedWrite
  }

  if (insideRoot(canonicalOut, candidate)) {
    return resolveNoSymlinkPrefix(canonicalOut, candidate)
  }
  if (insideRoot(canonicalSnap, candidate)) {
    return resolveNoSymlinkPrefix(canonicalSnap, candidate)
  }
  throw new FlowPathDeniedError('Reads are confined strictly to the pinned snapshot, guidelines, and private run output directory')
}

/**
 * Deterministically walk the read-only pinned snapshot, verifying every regular file is symlink-free,
 * hashing its exact bytes, and capturing bounded UTF-8 excerpts in sorted relative-path order.
 * @param paths - Pinned Flow paths.
 * @param limits - Validated enumeration limits from deployment config.
 * @returns Deterministic `SnapshotInventoryResult`.
 */
export async function buildSnapshotInventory(
  paths: PinnedFlowPaths,
  limits: SnapshotInventoryLimits,
): Promise<SnapshotInventoryResult> {
  const verified = await verifyPinnedSnapshot(paths)
  const files: SnapshotFileEntry[] = []

  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(directory, entry.name)
      const stat = await lstat(fullPath)
      if (stat.isSymbolicLink()) {
        throw new FlowPathDeniedError(`Symbolic link '${fullPath}' is forbidden inside pinned snapshot`)
      }
      if (stat.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!stat.isFile()) {
        throw new FlowPathDeniedError(`Unsupported non-regular file '${fullPath}' inside pinned snapshot`)
      }
      const rel = relative(verified.snapshotPath, fullPath).split(sep).join('/')
      if (rel === 'manifest.json') continue
      if (files.length >= limits.maxSnapshotFiles) {
        throw new FlowPathDeniedError(`Pinned snapshot exceeds maxSnapshotFiles limit (${limits.maxSnapshotFiles})`)
      }
      if (stat.size > limits.maxSnapshotFileBytes) {
        throw new FlowPathDeniedError(`Pinned snapshot file '${rel}' exceeds maxSnapshotFileBytes (${limits.maxSnapshotFileBytes})`)
      }
      const bytes = await readFile(fullPath)
      const text = bytes.toString('utf8')
      const truncated = text.length > limits.maxExcerptChars
      const excerpt = truncated ? text.slice(0, limits.maxExcerptChars) : text
      files.push({
        relativePath: rel,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        excerpt,
        truncated,
      })
    }
  }

  await walk(verified.snapshotPath)
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  const guidelinesBytes = await readFile(verified.guidelinesPath)
  const guidelinesRel = relative(verified.snapshotPath, verified.guidelinesPath).split(sep).join('/')
  const guidelinesSha256 = sha256Hex(guidelinesBytes)

  return {
    projectCode: paths.projectCode,
    ...(verified.projectTitle !== undefined ? { projectTitle: verified.projectTitle } : {}),
    snapshotVersion: paths.snapshotVersion,
    guidelinesFile: guidelinesRel,
    guidelinesSha256,
    fileCount: files.length,
    files,
  }
}

/**
 * Compute the deterministic artifact filename for one linear Flow step.
 * @param stepIndex - Zero-based step index (`0`, `1`, or `2`).
 * @param stepId - Fixed step identifier.
 * @returns Canonical artifact filename inside `runOutDir`.
 */
export function stepArtifactFileName(stepIndex: number, stepId: FlowStepId): string {
  const prefix = String(stepIndex + 1).padStart(2, '0')
  return `${prefix}-${stepId.replaceAll('_', '-')}.json`
}

/**
 * Atomically write arbitrary text content into a confined file inside `runOutDir`
 * using `.tmp` + `fsync` + `rename` + parent-directory `fsync`.
 * @param runOutDir - Canonical private run output directory.
 * @param targetFile - Target path strictly inside `runOutDir`.
 * @param content - UTF-8 content to persist.
 * @returns Canonical committed target path.
 */
export async function writeFileAtomic(runOutDir: string, targetFile: string, content: string): Promise<string> {
  const canonicalOut = await realpath(runOutDir)
  const safeTarget = await resolveNoSymlinkPrefix(canonicalOut, targetFile)
  await mkdir(dirname(safeTarget), { recursive: true, mode: 0o700 })
  const tmpPath = `${safeTarget}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmpPath, safeTarget)
  await syncDirectory(dirname(safeTarget))
  return safeTarget
}

async function syncDirectory(dirPath: string): Promise<void> {
  try {
    const dirHandle = await open(dirPath, 'r')
    try {
      await dirHandle.sync()
    } finally {
      await dirHandle.close()
    }
  } catch (error) {
    // Some filesystems (e.g., certain virtual mounts) reject fsync on directory fds with EINVAL/EPERM; tolerate only those.
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EBADF') throw error
  }
}

/**
 * Remove any orphan `.tmp` files left behind by a crash prior to atomic step artifact rename.
 * @param runOutDir - Canonical private run output directory.
 * @param stepIndex - Step index being recovered.
 * @param stepId - Step identifier being recovered.
 * @returns Number of orphan temp files removed.
 */
export async function cleanupStepTempFiles(runOutDir: string, stepIndex: number, stepId: FlowStepId): Promise<number> {
  const canonicalOut = await realpath(runOutDir)
  const fileName = stepArtifactFileName(stepIndex, stepId)
  const entries = await readdir(canonicalOut)
  let removed = 0
  for (const name of entries) {
    if (name.startsWith(`${fileName}.`) && name.endsWith('.tmp')) {
      const candidate = join(canonicalOut, name)
      const stat = await lstat(candidate)
      if (!stat.isSymbolicLink() && stat.isFile()) {
        await rm(candidate, { force: true })
        removed += 1
      }
    }
  }
  return removed
}

/**
 * Atomically persist a durable step artifact envelope before committing its SQLite checkpoint.
 * @param options - Run identity, step metadata, payload, and optional pre-rename crash observer.
 * @returns Committed canonical artifact path, payload SHA-256, and written envelope.
 */
export async function writeDurableStepArtifact(options: {
  readonly runOutDir: string
  readonly runId: FlowRunId
  readonly snapshotVersion: string
  readonly stepIndex: number
  readonly stepId: FlowStepId
  readonly inputFingerprint: string
  readonly executorSessionId: string | null
  readonly payload: unknown
  readonly writtenAt: string
  readonly onBeforeAtomicRename?: (tmpPath: string, finalPath: string) => Promise<void> | void
}): Promise<{
  readonly artifactPath: string
  readonly payloadSha256: string
  readonly envelope: FlowStepArtifactEnvelope
}> {
  const canonicalOut = await realpath(options.runOutDir)
  const targetPath = join(canonicalOut, stepArtifactFileName(options.stepIndex, options.stepId))
  const safeTarget = await resolveNoSymlinkPrefix(canonicalOut, targetPath)
  const payloadSha256 = sha256Hex(canonicalJson(options.payload))
  const envelope: FlowStepArtifactEnvelope = flowStepArtifactEnvelopeSchema.parse({
    schemaVersion: FLOW_SCHEMA_VERSION,
    runId: options.runId,
    workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
    workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
    snapshotVersion: options.snapshotVersion,
    stepIndex: options.stepIndex,
    stepId: options.stepId,
    inputFingerprint: options.inputFingerprint,
    payloadSha256,
    executorSessionId: options.executorSessionId,
    writtenAt: options.writtenAt,
    payload: options.payload,
  })
  const serialized = `${JSON.stringify(envelope, null, 2)}\n`
  const tmpPath = `${safeTarget}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(serialized, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await options.onBeforeAtomicRename?.(tmpPath, safeTarget)
  await rename(tmpPath, safeTarget)
  await syncDirectory(dirname(safeTarget))
  return { artifactPath: safeTarget, payloadSha256, envelope }
}

/**
 * Attempt to read and strictly verify an already-committed durable step artifact on disk.
 * Returns `undefined` when absent. Throws if a committed file is corrupted, tampered, or mismatched.
 * When `expectedPayloadSha256` (from the independent SQLite step checkpoint) is provided, both the
 * envelope digest and recomputed payload digest MUST equal it so a recomputed-hash replacement is rejected.
 * @param options - Expected identity, input fingerprint, optional independent SQLite digest/path, and payload schema.
 * @returns Verified payload and metadata, or `undefined` when no committed artifact exists.
 */
export async function readVerifiedStepArtifact<TPayload>(options: {
  readonly runOutDir: string
  readonly runId: FlowRunId
  readonly snapshotVersion: string
  readonly stepIndex: number
  readonly stepId: FlowStepId
  readonly inputFingerprint: string
  readonly expectedPayloadSha256?: string | null | undefined
  readonly expectedArtifactPath?: string | null | undefined
  readonly payloadSchema: z.ZodType<TPayload>
}): Promise<{
  readonly artifactPath: string
  readonly payloadSha256: string
  readonly executorSessionId: string | null
  readonly payload: TPayload
} | undefined> {
  const canonicalOut = await realpath(options.runOutDir)
  const candidate = join(canonicalOut, stepArtifactFileName(options.stepIndex, options.stepId))
  let safeTarget: string
  try {
    safeTarget = await resolveNoSymlinkPrefix(canonicalOut, candidate)
    const stat = await lstat(safeTarget)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new FlowPathDeniedError(`Step artifact '${basename(candidate)}' is not a regular file`)
    }
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }

  if (options.expectedArtifactPath !== undefined && options.expectedArtifactPath !== null && safeTarget !== options.expectedArtifactPath) {
    throw new FlowVersionMismatchError(
      `Committed step artifact path '${safeTarget}' does not match SQLite checkpoint path '${options.expectedArtifactPath}'`,
    )
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(await readFile(safeTarget, 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new FlowVersionMismatchError(`Committed step artifact '${basename(safeTarget)}' contains invalid JSON: ${detail}`)
  }
  const envelope = flowStepArtifactEnvelopeSchema.parse(parsedRaw)
  if (
    envelope.runId !== options.runId
    || envelope.snapshotVersion !== options.snapshotVersion
    || envelope.stepIndex !== options.stepIndex
    || envelope.stepId !== options.stepId
    || envelope.inputFingerprint !== options.inputFingerprint
  ) {
    throw new FlowVersionMismatchError(`Committed step artifact '${basename(safeTarget)}' identity or input fingerprint mismatch`)
  }
  const actualSha = sha256Hex(canonicalJson(envelope.payload))
  if (actualSha !== envelope.payloadSha256) {
    throw new FlowVersionMismatchError(`Committed step artifact '${basename(safeTarget)}' failed SHA-256 verification`)
  }
  if (
    options.expectedPayloadSha256 !== undefined
    && options.expectedPayloadSha256 !== null
    && (envelope.payloadSha256 !== options.expectedPayloadSha256 || actualSha !== options.expectedPayloadSha256)
  ) {
    throw new FlowVersionMismatchError(
      `Committed step artifact '${basename(safeTarget)}' digest does not match independent SQLite checkpoint digest`,
    )
  }
  const payload = options.payloadSchema.parse(envelope.payload)
  return {
    artifactPath: safeTarget,
    payloadSha256: envelope.payloadSha256,
    executorSessionId: envelope.executorSessionId,
    payload,
  }
}

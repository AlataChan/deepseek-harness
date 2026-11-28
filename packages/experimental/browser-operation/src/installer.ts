/**
 * Frozen artifact lock, atomic generation staging, SHA-256 pre-execution verification,
 * and qualified macOS system-browser resolution for `agent-browser 0.43.0`.
 * @module @deepseek-ai/dsh-experimental-browser-operation/installer
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import * as fs from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'
import lockJson from '../dependency-lock.json' with { type: 'json' }
import { scrubUrlCredentials, type ResolvedBrowserOperationConfig } from './config.ts'

const execFileAsync = promisify(execFile)

/** Schema version accepted by `installation-record.json`. */
export const INSTALLATION_RECORD_SCHEMA_VERSION = 1

/** Maximum downloaded artifact size (64 MiB; pinned `agent-browser` binary is ~18 MiB). */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024

/** Platform entry in `dependency-lock.json`. */
export interface PlatformLockEntry {
  readonly qualified: boolean
  readonly package: string
  readonly url: string
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
}

/** Frozen `agent-browser` dependency lock schema. */
export interface DependencyLock {
  readonly schemaVersion: number
  readonly package: string
  readonly version: string
  readonly license: string
  readonly upstreamReleaseUrl: string
  readonly platforms: Readonly<Record<string, PlatformLockEntry>>
}

/** Persisted atomic installation owner record stored under `<installRoot>/installation-record.json`. */
export interface InstallationRecord {
  readonly schemaVersion: number
  readonly manifestDigest: string
  readonly lockId: string
  readonly version: string
  readonly platform: string
  readonly installedAt: string
  readonly installRoot: string
  readonly binaryPath: string
  readonly sha256: string
  readonly bytes: number
}

/** Result of reading and integrity-checking the local installation record. */
export type ReadInstallationRecordResult =
  | { readonly status: 'present'; readonly record: InstallationRecord }
  | { readonly status: 'absent' }
  | { readonly status: 'corrupt'; readonly error: string }

/** Result of resolving and verifying the pinned `agent-browser` binary before execution. */
export type BinaryVerificationResult =
  | {
    readonly ok: true
    readonly binaryPath: string
    readonly sha256: string
    readonly source: 'override' | 'managed'
  }
  | {
    readonly ok: false
    readonly code: 'NEED_SETUP' | 'CHECKSUM_MISMATCH' | 'UNSUPPORTED_PLATFORM'
    readonly message: string
    readonly expectedSha256?: string | undefined
  }

/** Result of resolving a qualified system browser executable (never imports personal profiles). */
export type BrowserExecutableResult =
  | { readonly ok: true; readonly executablePath: string; readonly source: 'override' | 'system-chrome' | 'system-edge' }
  | { readonly ok: false; readonly code: 'NEED_SETUP' | 'UNSUPPORTED_PLATFORM'; readonly message: string }

const DEPENDENCY_LOCK: DependencyLock = lockJson

/** SHA-256 digest of the complete frozen `dependency-lock.json` recipe. */
export const RUNTIME_MANIFEST_DIGEST = createHash('sha256').update(JSON.stringify(DEPENDENCY_LOCK)).digest('hex')

/** Short lock directory identifier derived from {@link RUNTIME_MANIFEST_DIGEST}. */
export const RUNTIME_LOCK_ID = RUNTIME_MANIFEST_DIGEST.slice(0, 12)

/** Qualified macOS system browser candidate executables (no personal user-data dir is ever touched). */
export const MACOS_SYSTEM_BROWSERS: ReadonlyArray<{
  readonly source: 'system-chrome' | 'system-edge'
  readonly path: string
}> = [
  { source: 'system-chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  { source: 'system-edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
]

/**
 * Return the normalized platform key matching `dependency-lock.json`.
 * @param platform - Node platform identifier (defaults to `process.platform`).
 * @param arch - Node CPU architecture (defaults to `process.arch`).
 * @returns Platform lock key such as `darwin-arm64`.
 */
export function platformLockKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`
}

/**
 * Return the qualified lock entry for the current (or given) host platform, if qualified.
 * @param platform - Node platform identifier.
 * @param arch - Node CPU architecture.
 * @returns Qualified lock entry, or `undefined` when unqualified on this host.
 */
export function qualifiedPlatformTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformLockEntry | undefined {
  const entry = DEPENDENCY_LOCK.platforms[platformLockKey(platform, arch)]
  if (entry === undefined || !entry.qualified) return undefined
  return entry
}

/**
 * Return the parsed frozen dependency lock manifest.
 * @returns Immutable dependency lock descriptor.
 */
export function readDependencyLock(): DependencyLock {
  return DEPENDENCY_LOCK
}

/**
 * Compute the installation release root for a resolved plugin configuration.
 * @param config - Resolved plugin configuration.
 * @returns Absolute release directory `<runtimeRoot>/releases/<lockId>`.
 */
export function releaseInstallRoot(config: ResolvedBrowserOperationConfig): string {
  return join(config.runtimeRoot, 'releases', RUNTIME_LOCK_ID)
}

/**
 * Compute SHA-256 hex digest of a regular file via streaming read.
 * @param filePath - Absolute file path.
 * @returns Lowercase 64-character hex digest.
 */
export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', rejectHash)
    stream.on('end', () => { resolveHash(hash.digest('hex')) })
  })
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertWithinRoot(rootDir: string, candidate: string, label: string): string {
  if (!isAbsolute(candidate)) {
    throw new Error(`${label} must be absolute`)
  }
  const rel = relative(resolve(rootDir), resolve(candidate))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} escapes install root`)
  }
  return resolve(candidate)
}

/**
 * Validate an untrusted parsed installation record against the pinned manifest and directory root.
 * @param raw - Parsed JSON object from `installation-record.json`.
 * @returns Validated `InstallationRecord`.
 */
export function validateInstallationRecord(raw: unknown): InstallationRecord {
  if (!isObjectRecord(raw)) {
    throw new Error('Installation record must be an object')
  }
  if (raw.schemaVersion !== INSTALLATION_RECORD_SCHEMA_VERSION) {
    throw new Error(`Unsupported installation record schemaVersion: ${String(raw.schemaVersion)}`)
  }
  if (raw.manifestDigest !== RUNTIME_MANIFEST_DIGEST || raw.lockId !== RUNTIME_LOCK_ID) {
    throw new Error('Installation record does not match current frozen manifest digest')
  }
  if (
    typeof raw.version !== 'string' ||
    raw.version !== DEPENDENCY_LOCK.version ||
    typeof raw.platform !== 'string' ||
    typeof raw.installedAt !== 'string' ||
    typeof raw.installRoot !== 'string' ||
    typeof raw.binaryPath !== 'string' ||
    typeof raw.sha256 !== 'string' ||
    typeof raw.bytes !== 'number'
  ) {
    throw new Error('Installation record missing required fields')
  }
  if (!Number.isFinite(Date.parse(raw.installedAt))) {
    throw new Error('Invalid installation timestamp')
  }
  if (!/^[a-f0-9]{64}$/u.test(raw.sha256)) {
    throw new Error('Invalid installation SHA-256 digest')
  }
  if (!Number.isSafeInteger(raw.bytes) || raw.bytes <= 0) {
    throw new Error('Invalid installation byte count')
  }
  const installRoot = resolve(raw.installRoot)
  const binaryPath = assertWithinRoot(installRoot, raw.binaryPath, 'binaryPath')
  return {
    schemaVersion: INSTALLATION_RECORD_SCHEMA_VERSION,
    manifestDigest: RUNTIME_MANIFEST_DIGEST,
    lockId: RUNTIME_LOCK_ID,
    version: raw.version,
    platform: raw.platform,
    installedAt: raw.installedAt,
    installRoot,
    binaryPath,
    sha256: raw.sha256,
    bytes: raw.bytes,
  }
}

/**
 * Read and validate `installation-record.json` without spawning any subprocesses.
 * @param recordFilePath - Absolute path to `installation-record.json`.
 * @returns Status classification (`present`, `absent`, or `corrupt`).
 */
export function readInstallationRecordDetailed(recordFilePath: string): ReadInstallationRecordResult {
  try {
    const stat = lstatSync(recordFilePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'corrupt', error: 'Installation record is not a regular file' }
    }
    const parsed: unknown = JSON.parse(readFileSync(recordFilePath, 'utf8'))
    const record = validateInstallationRecord(parsed)
    if (resolve(record.installRoot) !== resolve(dirname(recordFilePath))) {
      return { status: 'corrupt', error: 'Installation record root mismatch' }
    }
    const realRoot = realpathSync(record.installRoot)
    const realBinary = realpathSync(record.binaryPath)
    assertWithinRoot(realRoot, realBinary, 'Real binaryPath')
    return { status: 'present', record }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && !existsSync(recordFilePath)) {
      return { status: 'absent' }
    }
    return { status: 'corrupt', error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Atomically persist `installation-record.json` with `0o600` permissions inside `0o700` directories.
 * @param recordFilePath - Target `installation-record.json` path.
 * @param record - Validated installation record.
 */
export function writeInstallationRecordAtomic(recordFilePath: string, record: InstallationRecord): void {
  const dir = dirname(recordFilePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const validated = validateInstallationRecord(record)
  const tmpPath = `${recordFilePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, JSON.stringify(validated, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmpPath, recordFilePath)
}

async function verifyRegularBinaryDigest(
  binaryPath: string,
  expectedSha256: string,
  source: 'override' | 'managed',
): Promise<BinaryVerificationResult> {
  let stat
  try {
    stat = lstatSync(binaryPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return {
        ok: false,
        code: 'NEED_SETUP',
        expectedSha256,
        message: `Pinned agent-browser ${DEPENDENCY_LOCK.version} binary missing at ${binaryPath}. Run browser-operation setup before browser operations.`,
      }
    }
    return {
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      expectedSha256,
      message: `Unable to stat pinned agent-browser binary at ${binaryPath}: ${String(code ?? error)}`,
    }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      expectedSha256,
      message: `Pinned agent-browser binary must be a regular non-symlink file: ${binaryPath}`,
    }
  }
  const actual = await sha256File(binaryPath)
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      expectedSha256,
      message: `Pinned agent-browser SHA-256 mismatch at ${binaryPath}: expected ${expectedSha256}, got ${actual}`,
    }
  }
  return { ok: true, binaryPath, sha256: actual.toLowerCase(), source }
}

/**
 * Resolve and SHA-256-verify the pinned `agent-browser 0.43.0` binary before any execution.
 * Never searches ambient `PATH`.
 * @param config - Resolved plugin configuration.
 * @returns Verification result or actionable setup/checksum failure.
 */
export async function resolveAndVerifyPinnedBinary(
  config: ResolvedBrowserOperationConfig,
): Promise<BinaryVerificationResult> {
  const target = qualifiedPlatformTarget()
  if (target === undefined && config.binaryPath === undefined) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PLATFORM',
      message: `Platform ${platformLockKey()} is not yet qualified for pinned agent-browser ${DEPENDENCY_LOCK.version}.`,
    }
  }
  const expectedSha256 = config.expectedBinarySha256 ?? target?.sha256
  if (expectedSha256 === undefined) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PLATFORM',
      message: `No pinned SHA-256 digest available for platform ${platformLockKey()}.`,
    }
  }

  if (config.binaryPath !== undefined) {
    return verifyRegularBinaryDigest(config.binaryPath, expectedSha256, 'override')
  }

  const installRoot = releaseInstallRoot(config)
  const recordPath = join(installRoot, 'installation-record.json')
  const recordResult = readInstallationRecordDetailed(recordPath)
  if (recordResult.status === 'absent') {
    return {
      ok: false,
      code: 'NEED_SETUP',
      expectedSha256,
      message: `Pinned agent-browser ${DEPENDENCY_LOCK.version} is not staged under ${installRoot}. Run browser-operation setup before browser operations.`,
    }
  }
  if (recordResult.status === 'corrupt') {
    return {
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      expectedSha256,
      message: `Staged browser-operation installation record is invalid or tampered (${recordResult.error}). Re-run browser-operation setup.`,
    }
  }
  if (recordResult.record.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      expectedSha256,
      message: `Staged installation record digest ${recordResult.record.sha256} disagrees with pinned ${expectedSha256}.`,
    }
  }
  return verifyRegularBinaryDigest(recordResult.record.binaryPath, expectedSha256, 'managed')
}

/**
 * Resolve a qualified system browser executable on macOS arm64 (never uses personal Chrome user-data).
 * Fails closed if an explicit `executablePath` is missing or invalid.
 * @param config - Resolved plugin configuration.
 * @returns Verified browser executable path or setup guidance.
 */
export function resolveQualifiedBrowserExecutable(
  config: ResolvedBrowserOperationConfig,
): BrowserExecutableResult {
  if (config.executablePath !== undefined) {
    try {
      const stat = lstatSync(config.executablePath)
      if (!stat.isFile()) {
        return {
          ok: false,
          code: 'NEED_SETUP',
          message: `Configured browser executablePath is not a regular file: ${config.executablePath}`,
        }
      }
      return { ok: true, executablePath: config.executablePath, source: 'override' }
    } catch (error) {
      return {
        ok: false,
        code: 'NEED_SETUP',
        message: `Configured browser executablePath is missing (${String((error as NodeJS.ErrnoException).code ?? error)}): ${config.executablePath}`,
      }
    }
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return {
      ok: false,
      code: 'UNSUPPORTED_PLATFORM',
      message: `System browser resolution in B1 is only qualified for macOS arm64 (got ${platformLockKey()}).`,
    }
  }
  for (const candidate of MACOS_SYSTEM_BROWSERS) {
    try {
      const stat = lstatSync(candidate.path)
      if (stat.isFile()) {
        return { ok: true, executablePath: candidate.path, source: candidate.source }
      }
    } catch {
      // Try next qualified candidate.
    }
  }
  return {
    ok: false,
    code: 'NEED_SETUP',
    message: 'No qualified Google Chrome or Microsoft Edge binary found under /Applications, and no fallback private Chromium archive is qualified yet.',
  }
}

async function stageArtifactExclusive(
  source: AsyncIterable<Uint8Array>,
  expectedSha256: string,
  expectedBytes: number | undefined,
  reportedTotal: number | undefined,
  destination: string,
  signal: AbortSignal,
  onProgress?: InstallProgressCallback,
): Promise<number> {
  onProgress?.(0, reportedTotal)
  const file = await fs.open(destination, 'wx', 0o600)
  const hash = createHash('sha256')
  let totalBytes = 0
  try {
    for await (const chunk of source) {
      signal.throwIfAborted()
      totalBytes += chunk.length
      if (totalBytes > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Artifact exceeds maximum size limit (${MAX_DOWNLOAD_BYTES} bytes)`)
      }
      hash.update(chunk)
      await file.writeFile(chunk)
      onProgress?.(totalBytes, reportedTotal)
    }
    const digest = hash.digest('hex')
    if (digest.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`Artifact SHA-256 mismatch: expected ${expectedSha256}, got ${digest}`)
    }
    if (expectedBytes !== undefined && expectedBytes > 0 && totalBytes !== expectedBytes) {
      throw new Error(`Artifact byte count mismatch: expected ${expectedBytes}, got ${totalBytes}`)
    }
    await file.sync()
    return totalBytes
  } finally {
    await file.close()
  }
}

async function acquireArtifactExclusive(
  config: ResolvedBrowserOperationConfig,
  target: PlatformLockEntry,
  destination: string,
  signal: AbortSignal,
  onProgress?: InstallProgressCallback,
): Promise<number> {
  if (config.bundledArtifactPath !== undefined) {
    const archive = createReadStream(config.bundledArtifactPath, { signal })
    const binary = archive.compose(createGunzip(), { signal })
    try {
      return await stageArtifactExclusive(binary, target.sha256, target.bytes, target.bytes, destination, signal, onProgress)
    } finally {
      binary.destroy()
      archive.destroy()
    }
  }

  const url = config.downloadUrl ?? target.url
  const response = await fetch(url, { signal, headers: { Accept: 'application/octet-stream' } })
  if (!response.ok || !response.body) {
    throw new Error(`Artifact download failed: HTTP ${response.status} from ${scrubUrlCredentials(url)}`)
  }
  const expectedBytes = config.expectedBinarySha256 === undefined ? target.bytes : undefined
  const headerLength = Number(response.headers.get('content-length') ?? '')
  const reportedTotal = expectedBytes ?? (Number.isSafeInteger(headerLength) && headerLength > 0 ? headerLength : undefined)
  return await stageArtifactExclusive(
    response.body, config.expectedBinarySha256 ?? target.sha256, expectedBytes, reportedTotal, destination, signal, onProgress,
  )
}

/** Progress callback invoked as bytes stream during explicit artifact staging. */
export type InstallProgressCallback = (downloadedBytes: number, totalBytes?: number) => void

/**
 * Acquire, verify, atomically stage, and promote the pinned `agent-browser 0.43.0` binary.
 * Serialized by an exclusive `.setup.lock` directory; failed attempts clean only their staging
 * generation and preserve any prior valid installation record.
 * @param config - Resolved plugin configuration.
 * @param callerSignal - Optional cancellation signal.
 * @param onProgress - Optional byte progress callback during artifact staging.
 * @returns Newly promoted `InstallationRecord`.
 */
export async function installPinnedRuntime(
  config: ResolvedBrowserOperationConfig,
  callerSignal?: AbortSignal,
  onProgress?: InstallProgressCallback,
): Promise<InstallationRecord> {
  const target = qualifiedPlatformTarget()
  if (target === undefined) {
    throw new Error(`browser-operation: platform ${platformLockKey()} has no qualified agent-browser artifact recipe`)
  }
  const expectedSha256 = config.expectedBinarySha256 ?? target.sha256

  const signal = callerSignal !== undefined
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(config.installTimeoutMs)])
    : AbortSignal.timeout(config.installTimeoutMs)
  signal.throwIfAborted()

  const installRoot = releaseInstallRoot(config)
  await fs.mkdir(installRoot, { recursive: true, mode: 0o700 })
  const lockDir = join(installRoot, '.setup.lock')
  try {
    await fs.mkdir(lockDir, { mode: 0o700 })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      throw new Error(`browser-operation: setup already in progress or interrupted lock exists at ${lockDir}`, { cause: error })
    }
    throw error
  }

  const generationDir = join(installRoot, 'generations', randomUUID())
  let promoted = false
  try {
    await fs.mkdir(generationDir, { recursive: true, mode: 0o700 })
    const stagedPart = join(generationDir, `${target.filename}.part`)
    const finalBinary = join(generationDir, target.filename)

    const actualBytes = await acquireArtifactExclusive(config, target, stagedPart, signal, onProgress)
    signal.throwIfAborted()
    await fs.chmod(stagedPart, 0o755)
    await fs.rename(stagedPart, finalBinary)

    const verified = await verifyRegularBinaryDigest(finalBinary, expectedSha256, 'managed')
    if (!verified.ok) {
      throw new Error(verified.message)
    }

    const { stdout } = await execFileAsync(finalBinary, ['--version'], {
      timeout: 5000,
      maxBuffer: 64 * 1024,
      signal,
    })
    const versionLine = stdout.trim()
    if (!versionLine.includes(DEPENDENCY_LOCK.version)) {
      throw new Error(`Pinned binary version mismatch: expected ${DEPENDENCY_LOCK.version}, got ${JSON.stringify(versionLine)}`)
    }

    const record: InstallationRecord = {
      schemaVersion: INSTALLATION_RECORD_SCHEMA_VERSION,
      manifestDigest: RUNTIME_MANIFEST_DIGEST,
      lockId: RUNTIME_LOCK_ID,
      version: DEPENDENCY_LOCK.version,
      platform: platformLockKey(),
      installedAt: new Date().toISOString(),
      installRoot,
      binaryPath: finalBinary,
      sha256: expectedSha256.toLowerCase(),
      bytes: actualBytes,
    }
    signal.throwIfAborted()
    writeInstallationRecordAtomic(join(installRoot, 'installation-record.json'), record)
    promoted = true
    return record
  } finally {
    try {
      if (!promoted) {
        const info = await fs.lstat(generationDir).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
          throw error
        })
        if (info?.isSymbolicLink()) await fs.unlink(generationDir)
        else if (info !== undefined) await fs.rm(generationDir, { recursive: true, force: true })
      }
    } finally {
      await fs.rmdir(lockDir)
    }
  }
}

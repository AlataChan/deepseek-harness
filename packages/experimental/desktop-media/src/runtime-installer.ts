/**
 * User-initiated, verified macOS arm64 FFmpeg/ffprobe acquisition and capability detection.
 * @module @deepseek-ai/dsh-experimental-desktop-media/runtime-installer
 */

import { createHash, randomUUID, verify } from 'node:crypto'
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { runNativeCommand, type NativeCommandRunner } from '@deepseek-ai/dsh-native-command'
import { z } from 'zod'
import { MediaError } from './error.ts'
import {
  MANAGED_RUNTIME_RECORD_FILE,
  managedRuntimeHome,
  mediaRuntimeBinaries,
  resolveMediaHome,
  writeUserRuntimeHome,
  type MediaRuntimeHomeConfig,
} from './media-home.ts'
import {
  assertShippableFfmpeg,
  inspectFfmpegLicense,
  probeRuntimeCapabilities,
  type RuntimeCapabilities,
} from './runtime.ts'

const sha256Pattern = /^[a-f0-9]{64}$/u

/** Schema for a pinned macOS arm64 FFmpeg/ffprobe distribution manifest. */
export const runtimeDistributionManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: z.string().min(1).max(64),
  platform: z.literal('darwin'),
  arch: z.literal('arm64'),
  license: z.enum(['LGPL-2.1-or-later', 'LGPL-3.0-or-later']),
  archiveUrl: z.string().min(1),
  archiveType: z.enum(['tar.gz', 'directory']).default('tar.gz'),
  archiveSha256: z.string().regex(sha256Pattern),
  ffmpegSha256: z.string().regex(sha256Pattern),
  ffprobeSha256: z.string().regex(sha256Pattern),
  requireSignature: z.boolean().optional(),
  signature: z.strictObject({
    algorithm: z.literal('ed25519'),
    publicKeyPem: z.string().min(1),
    signatureBase64: z.string().min(1),
  }).optional(),
})

/** Validated pinned distribution manifest. */
export type RuntimeDistributionManifest = z.infer<typeof runtimeDistributionManifestSchema>

/** Durable installation receipt stored inside `$DSH_HOME/media/runtime/darwin-arm64/install-record.json`. */
export const runtimeInstallRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  platform: z.literal('darwin'),
  arch: z.literal('arm64'),
  license: z.string().min(1),
  archiveSha256: z.string().regex(sha256Pattern),
  ffmpegSha256: z.string().regex(sha256Pattern),
  ffprobeSha256: z.string().regex(sha256Pattern),
  signatureVerified: z.boolean(),
  installedAt: z.iso.datetime(),
  capabilities: z.strictObject({
    encodersReady: z.boolean(),
    ffprobeReady: z.boolean(),
    libassAvailable: z.boolean(),
    chineseFontAvailable: z.boolean(),
    fontName: z.string().optional(),
    subtitleMode: z.enum(['burn-in', 'external-srt']),
    versionLine: z.string(),
  }),
})

/** Persisted installation record. */
export type RuntimeInstallRecord = z.infer<typeof runtimeInstallRecordSchema>

/**
 * Approved hosted production manifest.
 * Remains undefined until an LGPL macOS arm64 release build, license notice,
 * signature, and hosted mirror URL are approved for production release.
 */
export const APPROVED_MACOS_ARM64_MANIFEST: RuntimeDistributionManifest | undefined = undefined

/** Injectable dependencies for testing installation, cancellation, and verification. */
export interface RuntimeInstallerInternals {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly run?: NativeCommandRunner
  readonly fontExists?: (path: string) => Promise<boolean>
  readonly now?: () => Date
}

/**
 * Load a pinned distribution manifest from explicit plugin config or environment,
 * falling back to {@link APPROVED_MACOS_ARM64_MANIFEST} (currently undefined).
 * @param config - plugin config.
 * @param env - process environment.
 * @returns validated manifest, or undefined when no approved URL or local candidate is configured.
 */
export async function resolveDistributionManifest(
  config: MediaRuntimeHomeConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeDistributionManifest | undefined> {
  const configured = config.mediaRuntimeManifestPath?.trim() || env.OCTOPUS_MEDIA_RUNTIME_MANIFEST?.trim() || ''
  if (configured === '') return APPROVED_MACOS_ARM64_MANIFEST
  if (!isAbsolute(configured)) {
    throw new MediaError('runtime-relative', 'mediaRuntimeManifestPath must be an absolute path')
  }
  let text: string
  try {
    text = await readFile(configured, 'utf8')
  } catch (error) {
    throw new MediaError(
      'install-failed',
      `Failed to read runtime distribution manifest: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    return runtimeDistributionManifestSchema.parse(JSON.parse(text))
  } catch (error) {
    throw new MediaError(
      'install-failed',
      `Invalid runtime distribution manifest: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Verify an Ed25519 detached signature over raw archive bytes.
 * @param bytes - archive payload bytes.
 * @param publicKeyPem - PEM-encoded Ed25519 public key.
 * @param signatureBase64 - base64 signature bytes.
 * @returns true when the signature verifies against the archive payload.
 */
export function verifyRuntimeSignature(
  bytes: Uint8Array,
  publicKeyPem: string,
  signatureBase64: string,
): boolean {
  try {
    const signature = Buffer.from(signatureBase64, 'base64')
    if (signature.length === 0) return false
    return verify(null, bytes, publicKeyPem, signature)
  } catch {
    return false
  }
}

/**
 * Read an existing managed runtime installation record if present and valid.
 * @param env - process environment.
 * @returns installation record, or undefined if missing/corrupt.
 */
export async function readManagedInstallRecord(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeInstallRecord | undefined> {
  const path = join(managedRuntimeHome(env), MANAGED_RUNTIME_RECORD_FILE)
  try {
    const text = await readFile(path, 'utf8')
    return runtimeInstallRecordSchema.parse(JSON.parse(text))
  } catch {
    return undefined
  }
}

async function sha256FileBytes(path: string): Promise<{ sha256: string; bytes: Buffer }> {
  const bytes = await readFile(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { sha256, bytes }
}

async function acquireArchive(
  url: string,
  stagingDir: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<{ archivePath: string; bytes: Buffer }> {
  signal.throwIfAborted()
  if (url.startsWith('https://')) {
    const response = await fetchImpl(url, { signal, redirect: 'follow' })
    if (!response.ok || response.body === null) {
      throw new MediaError('install-failed', `Failed to download video tools (HTTP ${response.status})`)
    }
    const finalUrl = response.url || url
    if (!finalUrl.startsWith('https://')) {
      throw new MediaError('install-failed', 'Video tools download redirected off HTTPS')
    }
    const chunks: Buffer[] = []
    const reader = response.body.getReader()
    try {
      while (true) {
        signal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock()
    }
    const bytes = Buffer.concat(chunks)
    const archivePath = join(stagingDir, 'runtime.tar.gz')
    await writeFile(archivePath, bytes, { mode: 0o600 })
    return { archivePath, bytes }
  }
  if (url.startsWith('file://')) {
    const sourcePath = resolve(fileURLToPath(url))
    const bytes = await readFile(sourcePath)
    signal.throwIfAborted()
    const archivePath = join(stagingDir, 'runtime.tar.gz')
    await writeFile(archivePath, bytes, { mode: 0o600 })
    return { archivePath, bytes }
  }
  throw new MediaError('install-failed', 'Video tools source URL must use HTTPS or a verified local file:// candidate')
}

async function assertRegularExecutableBinary(path: string, expectedSha256: string, label: string): Promise<void> {
  let info
  try {
    info = await lstat(path)
  } catch {
    throw new MediaError('install-failed', `Extracted runtime is missing ${label}`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new MediaError('install-failed', `Extracted ${label} must be a regular file`)
  }
  const { sha256 } = await sha256FileBytes(path)
  if (sha256 !== expectedSha256) {
    throw new MediaError('checksum-mismatch', `${label} SHA-256 verification failed`)
  }
  await chmod(path, 0o755)
}

/**
 * Download or load, verify, capability-probe, and atomically install a pinned macOS arm64 FFmpeg/ffprobe package.
 * @param manifestOrConfig - validated distribution manifest or runtime home config carrying the manifest.
 * @param signal - caller cancellation signal (cancels download/extraction and cleans staging).
 * @param internals - injectable platform, network, and command seams.
 * @returns installation record and runtime path.
 */
export async function installMediaRuntime(
  manifestOrConfig: RuntimeDistributionManifest | MediaRuntimeHomeConfig,
  signal: AbortSignal,
  internals: RuntimeInstallerInternals = {},
): Promise<{ readonly home: string; readonly record: RuntimeInstallRecord; readonly capabilities: RuntimeCapabilities }> {
  const platform = internals.platform ?? process.platform
  const arch = internals.arch ?? process.arch
  if (platform !== 'darwin' || arch !== 'arm64') {
    throw new MediaError('install-failed', `Managed video tools require macOS arm64 (found ${platform}/${arch})`)
  }
  const env = internals.env ?? process.env
  const manifest = 'archiveUrl' in manifestOrConfig
    ? runtimeDistributionManifestSchema.parse(manifestOrConfig)
    : await resolveDistributionManifest(manifestOrConfig, env)
  if (manifest === undefined) {
    throw new MediaError('install-unconfigured', 'No verified macOS arm64 video tools distribution is configured')
  }
  const run = internals.run ?? runNativeCommand
  const fetchImpl = internals.fetchImpl ?? fetch
  const mediaRoot = resolveMediaHome(env)
  const runtimeParent = join(mediaRoot, 'runtime')
  await mkdir(runtimeParent, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(runtimeParent, '.staging-'))
  const extractDir = join(staging, 'extracted')
  await mkdir(extractDir, { recursive: true, mode: 0o700 })

  try {
    signal.throwIfAborted()
    let archiveBytes: Buffer
    if (manifest.archiveType === 'directory') {
      const sourceDir = manifest.archiveUrl.startsWith('file://')
        ? resolve(fileURLToPath(manifest.archiveUrl))
        : resolve(manifest.archiveUrl)
      if (!isAbsolute(sourcePathSafe(sourceDir))) {
        throw new MediaError('install-failed', 'Directory candidate must be absolute')
      }
      const binDir = join(extractDir, 'bin')
      await mkdir(binDir, { recursive: true, mode: 0o755 })
      await copyFile(join(sourceDir, 'bin', 'ffmpeg'), join(binDir, 'ffmpeg'))
      await copyFile(join(sourceDir, 'bin', 'ffprobe'), join(binDir, 'ffprobe'))
      const ffBytes = await readFile(join(binDir, 'ffmpeg'))
      const fpBytes = await readFile(join(binDir, 'ffprobe'))
      archiveBytes = Buffer.concat([ffBytes, fpBytes])
    } else {
      const acquired = await acquireArchive(manifest.archiveUrl, staging, signal, fetchImpl)
      archiveBytes = acquired.bytes
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex')
      if (archiveSha !== manifest.archiveSha256) {
        throw new MediaError('checksum-mismatch', 'Downloaded video tools archive failed SHA-256 verification')
      }
      if (manifest.signature !== undefined) {
        if (!verifyRuntimeSignature(archiveBytes, manifest.signature.publicKeyPem, manifest.signature.signatureBase64)) {
          throw new MediaError('signature-invalid', 'Video tools signature verification failed')
        }
      } else if (manifest.requireSignature === true) {
        throw new MediaError('signature-invalid', 'Video tools package is missing a required signature')
      }
      signal.throwIfAborted()
      await run('/usr/bin/tar', ['-xzf', acquired.archivePath, '-C', extractDir, '--no-same-owner'], signal, 'hidden')
    }

    if (manifest.archiveType === 'directory') {
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex')
      if (archiveSha !== manifest.archiveSha256) {
        throw new MediaError('checksum-mismatch', 'Candidate video tools archive failed SHA-256 verification')
      }
      if (manifest.signature !== undefined) {
        if (!verifyRuntimeSignature(archiveBytes, manifest.signature.publicKeyPem, manifest.signature.signatureBase64)) {
          throw new MediaError('signature-invalid', 'Video tools signature verification failed')
        }
      } else if (manifest.requireSignature === true) {
        throw new MediaError('signature-invalid', 'Video tools package is missing a required signature')
      }
    }

    signal.throwIfAborted()
    const stagedBins = mediaRuntimeBinaries(extractDir)
    await assertRegularExecutableBinary(stagedBins.ffmpeg, manifest.ffmpegSha256, 'ffmpeg')
    await assertRegularExecutableBinary(stagedBins.ffprobe, manifest.ffprobeSha256, 'ffprobe')

    const licenseReport = await inspectFfmpegLicense(stagedBins.ffmpeg, signal, run)
    assertShippableFfmpeg(licenseReport)

    const capabilities = await probeRuntimeCapabilities(stagedBins, signal, {
      run,
      ...(internals.fontExists === undefined ? {} : { fontExists: internals.fontExists }),
    })
    if (!capabilities.encodersReady || !capabilities.ffprobeReady) {
      throw new MediaError('capability-missing', 'Video tools lack required H.264 VideoToolbox, AAC, or ffprobe support')
    }

    const record: RuntimeInstallRecord = {
      schemaVersion: 1,
      version: manifest.version,
      platform: manifest.platform,
      arch: manifest.arch,
      license: manifest.license,
      archiveSha256: manifest.archiveSha256,
      ffmpegSha256: manifest.ffmpegSha256,
      ffprobeSha256: manifest.ffprobeSha256,
      signatureVerified: manifest.signature !== undefined,
      installedAt: (internals.now ?? (() => new Date()))().toISOString(),
      capabilities,
    }
    signal.throwIfAborted()

    const target = managedRuntimeHome(env)
    const backup = join(runtimeParent, `.backup-${randomUUID()}`)
    const moveExistingToBackup = async (): Promise<boolean> => {
      try {
        await access(target)
        await rename(target, backup)
        return true
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
        throw error
      }
    }
    const backupCreated = await moveExistingToBackup()
    try {
      await rename(extractDir, target)
      await writeFileAtomic(
        join(target, MANAGED_RUNTIME_RECORD_FILE),
        JSON.stringify(record, null, 2) + '\n',
        { mode: 0o600 },
      )
      if (backupCreated) {
        await rm(backup, { recursive: true, force: true })
      }
      return { home: target, record, capabilities }
    } catch (error) {
      if (backupCreated) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
        await rename(backup, target).catch(() => undefined)
      }
      throw error
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new MediaError('install-cancelled', 'Video tools installation was cancelled')
    }
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Scan standard Homebrew prefixes on macOS for a compatible FFmpeg/ffprobe pair,
 * validate capabilities, and record the prefix in `$DSH_HOME/media/user-runtime-home`.
 * @param signal - caller lifetime.
 * @param options - injectable prefixes, runner, font checker, and env for tests.
 * @returns detected prefix and capabilities, or undefined when none qualify.
 */
export async function detectHomebrewRuntime(
  signal: AbortSignal,
  options: {
    readonly prefixes?: readonly string[]
    readonly env?: NodeJS.ProcessEnv
    readonly run?: NativeCommandRunner
    readonly fontExists?: (path: string) => Promise<boolean>
  } = {},
): Promise<{ readonly home: string; readonly capabilities: RuntimeCapabilities } | undefined> {
  const prefixes = options.prefixes ?? ['/opt/homebrew', '/usr/local']
  for (const prefix of prefixes) {
    signal.throwIfAborted()
    const bins = mediaRuntimeBinaries(prefix)
    try {
      await access(bins.ffmpeg)
      await access(bins.ffprobe)
      const capabilities = await probeRuntimeCapabilities(bins, signal, {
        ...(options.run === undefined ? {} : { run: options.run }),
        ...(options.fontExists === undefined ? {} : { fontExists: options.fontExists }),
      })
      if (!capabilities.encodersReady || !capabilities.ffprobeReady) continue
      await writeUserRuntimeHome(prefix, options.env ?? process.env)
      return { home: prefix, capabilities }
    } catch {
      // Candidate missing or failed capability check; try next prefix.
    }
  }
  return undefined
}

function sourcePathSafe(value: string): string {
  return value
}

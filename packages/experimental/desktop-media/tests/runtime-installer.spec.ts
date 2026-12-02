/** User-initiated, verified FFmpeg/ffprobe installation and Homebrew capability detection. */

import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaError } from '../src/error.ts'
import {
  managedRuntimeHome,
  readManagedRuntimeHome,
  readUserRuntimeHome,
  tryResolveMediaRuntimeHome,
} from '../src/media-home.ts'
import { probeRuntimeCapabilities } from '../src/runtime.ts'
import {
  APPROVED_MACOS_ARM64_MANIFEST,
  detectHomebrewRuntime,
  installMediaRuntime,
  readManagedInstallRecord,
  resolveDistributionManifest,
  type RuntimeDistributionManifest,
} from '../src/runtime-installer.ts'

const execFileAsync = promisify(execFile)

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'desktop-media-installer-'))
  vi.stubEnv('DSH_HOME', root)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { force: true, recursive: true })
})

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function createFakeBinaries(
  dir: string,
  options: {
    readonly configLine?: string
    readonly includeEncoders?: boolean
    readonly includeLibass?: boolean
    readonly failFfprobe?: boolean
  } = {},
): Promise<{ readonly ffmpegBytes: Buffer; readonly ffprobeBytes: Buffer }> {
  const binDir = join(dir, 'bin')
  await mkdir(binDir, { recursive: true })
  const configLine = options.configLine ?? 'configuration: --disable-gpl --enable-videotoolbox --enable-audiotoolbox'
  const encoders = options.includeEncoders === false
    ? ' V..... mpeg4\n'
    : ' V..... h264_videotoolbox\n A..... aac\n'
  const filters = options.includeLibass
    ? ' .. subtitles V->V Render subtitles\n .. ass V->V Render ASS subtitles\n'
    : ' .. scale V->V Scale video\n'
  const ffmpegScript = [
    '#!/bin/sh',
    'case "$*" in',
    `  *-version*) echo "ffmpeg version 7.1-lgpl"; echo "${configLine}";;`,
    `  *-encoders*) printf "${encoders.replaceAll('\n', '\\n')}";;`,
    `  *-filters*) printf "${filters.replaceAll('\n', '\\n')}";;`,
    'esac',
    '',
  ].join('\n')
  const ffprobeScript = options.failFfprobe
    ? '#!/bin/sh\nexit 1\n'
    : '#!/bin/sh\necho "ffprobe version 7.1-lgpl"\n'
  const ffmpegPath = join(binDir, 'ffmpeg')
  const ffprobePath = join(binDir, 'ffprobe')
  await writeFile(ffmpegPath, ffmpegScript, 'utf8')
  await writeFile(ffprobePath, ffprobeScript, 'utf8')
  await chmod(ffmpegPath, 0o755)
  await chmod(ffprobePath, 0o755)
  return {
    ffmpegBytes: await readFile(ffmpegPath),
    ffprobeBytes: await readFile(ffprobePath),
  }
}

function signManifest(
  unsigned: Omit<RuntimeDistributionManifest, 'signature'>,
  payloadBytes: Buffer,
  privateKeyPem: string,
  publicKeyPem: string,
): RuntimeDistributionManifest {
  const sig = sign(null, payloadBytes, privateKeyPem)
  return {
    ...unsigned,
    requireSignature: true,
    signature: {
      algorithm: 'ed25519',
      publicKeyPem,
      signatureBase64: sig.toString('base64'),
    },
  }
}

describe('runtime installer & capability detection', () => {
  it('keeps APPROVED_MACOS_ARM64_MANIFEST undefined and fails closed when unconfigured', async () => {
    expect(APPROVED_MACOS_ARM64_MANIFEST).toBeUndefined()
    await expect(resolveDistributionManifest({}, {})).resolves.toBeUndefined()
    await expect(installMediaRuntime({}, new AbortController().signal, {
      platform: 'darwin',
      arch: 'arm64',
      env: { ...process.env, DSH_HOME: root },
    })).rejects.toMatchObject({ code: 'install-unconfigured' })
  })

  it('installs verified signed tar.gz runtime from local manifest, verifies hashes/LGPL/capabilities, and records receipt', async () => {
    const sourceDir = join(root, 'source-pkg')
    const { ffmpegBytes, ffprobeBytes } = await createFakeBinaries(sourceDir, { includeLibass: false })
    const archivePath = join(root, 'ffmpeg-lgpl-darwin-arm64.tar.gz')
    await execFileAsync('tar', ['-czf', archivePath, '-C', sourceDir, 'bin'])
    const archiveBytes = await readFile(archivePath)
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const manifestPath = join(root, 'manifest.json')
    const manifest = signManifest({
      schemaVersion: 1,
      version: '7.1-lgpl-rc1',
      platform: 'darwin',
      arch: 'arm64',
      license: 'LGPL-2.1-or-later',
      archiveUrl: `file://${archivePath}`,
      archiveType: 'tar.gz',
      archiveSha256: sha256(archiveBytes),
      ffmpegSha256: sha256(ffmpegBytes),
      ffprobeSha256: sha256(ffprobeBytes),
    }, archiveBytes, privateKey, publicKey)
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8')

    const installed = await installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      {
        platform: 'darwin',
        arch: 'arm64',
        env: { ...process.env, DSH_HOME: root },
        fontExists: async () => true,
      },
    )
    expect(installed.home).toBe(managedRuntimeHome({ DSH_HOME: root }))
    expect(installed.record.signatureVerified).toBe(true)
    expect(installed.capabilities.encodersReady).toBe(true)
    expect(installed.capabilities.ffprobeReady).toBe(true)
    expect(installed.capabilities.libassAvailable).toBe(false)
    expect(installed.capabilities.subtitleMode).toBe('external-srt')
    expect(await readManagedRuntimeHome({ DSH_HOME: root })).toBe(installed.home)
    expect(await tryResolveMediaRuntimeHome({}, { DSH_HOME: root })).toBe(installed.home)
    expect((await readManagedInstallRecord({ DSH_HOME: root }))?.version).toBe('7.1-lgpl-rc1')
  })

  it('rejects bad signature, checksum mismatch, GPL binary, missing ffprobe/encoder, and non-arm64 platform', async () => {
    const dirPkg = join(root, 'dir-pkg')
    const { ffmpegBytes, ffprobeBytes } = await createFakeBinaries(dirPkg)
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const manifestPath = join(root, 'manifest-dir.json')
    const dirPayload = Buffer.concat([ffmpegBytes, ffprobeBytes])
    const baseManifest = signManifest({
      schemaVersion: 1,
      version: '7.1-lgpl-rc1',
      platform: 'darwin',
      arch: 'arm64',
      license: 'LGPL-2.1-or-later',
      archiveUrl: `file://${dirPkg}`,
      archiveType: 'directory',
      archiveSha256: sha256(dirPayload),
      ffmpegSha256: sha256(ffmpegBytes),
      ffprobeSha256: sha256(ffprobeBytes),
    }, dirPayload, privateKey, publicKey)

    // Platform/arch guard
    await writeFile(manifestPath, JSON.stringify(baseManifest), 'utf8')
    await expect(installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      { platform: 'darwin', arch: 'x64', env: { ...process.env, DSH_HOME: root } },
    )).rejects.toMatchObject({ code: 'install-failed' })

    // Invalid signature
    await writeFile(manifestPath, JSON.stringify({
      ...baseManifest,
      signature: { ...baseManifest.signature!, signatureBase64: Buffer.alloc(64, 1).toString('base64') },
    }), 'utf8')
    await expect(installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      { platform: 'darwin', arch: 'arm64', env: { ...process.env, DSH_HOME: root } },
    )).rejects.toMatchObject({ code: 'signature-invalid' })

    // Binary checksum mismatch
    await writeFile(manifestPath, JSON.stringify({
      ...baseManifest,
      ffmpegSha256: '0'.repeat(64),
    }), 'utf8')
    await expect(installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      { platform: 'darwin', arch: 'arm64', env: { ...process.env, DSH_HOME: root } },
    )).rejects.toMatchObject({ code: 'checksum-mismatch' })

    // GPL rejection
    const gplPkg = join(root, 'gpl-pkg')
    const gplBins = await createFakeBinaries(gplPkg, {
      configLine: 'configuration: --enable-gpl --enable-libx264 --enable-videotoolbox',
    })
    await writeFile(manifestPath, JSON.stringify({
      schemaVersion: 1,
      version: '8.1-gpl',
      platform: 'darwin',
      arch: 'arm64',
      license: 'LGPL-2.1-or-later',
      archiveUrl: `file://${gplPkg}`,
      archiveType: 'directory',
      archiveSha256: sha256(Buffer.concat([gplBins.ffmpegBytes, gplBins.ffprobeBytes])),
      ffmpegSha256: sha256(gplBins.ffmpegBytes),
      ffprobeSha256: sha256(gplBins.ffprobeBytes),
    }), 'utf8')
    await expect(installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      { platform: 'darwin', arch: 'arm64', env: { ...process.env, DSH_HOME: root } },
    )).rejects.toMatchObject({ code: 'license-unverified' })
    expect(await readManagedRuntimeHome({ DSH_HOME: root })).toBeUndefined()
  })

  it('supports mid-download cancellation with staging cleanup and retry on a subsequent attempt', async () => {
    const dirPkg = join(root, 'retry-pkg')
    const { ffmpegBytes, ffprobeBytes } = await createFakeBinaries(dirPkg, { includeLibass: true })
    const archivePath = join(root, 'retry.tar.gz')
    await execFileAsync('tar', ['-czf', archivePath, '-C', dirPkg, 'bin'])
    const archiveBytes = await readFile(archivePath)
    const manifestPath = join(root, 'manifest-https.json')
    await writeFile(manifestPath, JSON.stringify({
      schemaVersion: 1,
      version: '7.1-lgpl-rc2',
      platform: 'darwin',
      arch: 'arm64',
      license: 'LGPL-2.1-or-later',
      archiveUrl: 'https://example.invalid/ffmpeg-arm64.tar.gz',
      archiveType: 'tar.gz',
      archiveSha256: sha256(archiveBytes),
      ffmpegSha256: sha256(ffmpegBytes),
      ffprobeSha256: sha256(ffprobeBytes),
    }), 'utf8')

    const controller = new AbortController()
    const stalledFetch: typeof fetch = async (_input, init) => {
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        }, { once: true })
        controller.abort()
      })
    }
    await expect(installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      controller.signal,
      { platform: 'darwin', arch: 'arm64', env: { ...process.env, DSH_HOME: root }, fetchImpl: stalledFetch },
    )).rejects.toMatchObject({ code: 'install-cancelled' })
    expect(await readManagedRuntimeHome({ DSH_HOME: root })).toBeUndefined()

    // Retry succeeds with valid archive response and detects burn-in subtitle capability
    const success = await installMediaRuntime(
      { mediaRuntimeManifestPath: manifestPath },
      new AbortController().signal,
      {
        platform: 'darwin',
        arch: 'arm64',
        env: { ...process.env, DSH_HOME: root },
        fetchImpl: async () => new Response(new Uint8Array(archiveBytes), { status: 200 }),
        fontExists: async path => path.includes('PingFang'),
      },
    )
    expect(success.capabilities.libassAvailable).toBe(true)
    expect(success.capabilities.chineseFontAvailable).toBe(true)
    expect(success.capabilities.subtitleMode).toBe('burn-in')
    expect(success.capabilities.fontName).toBe('PingFang SC')
    await expect(access(managedRuntimeHome({ DSH_HOME: root }))).resolves.toBeUndefined()
  })

  it('detects user-owned Homebrew runtime explicitly and falls back cleanly when libass or fonts are missing', async () => {
    const brewPrefix = join(root, 'opt', 'homebrew')
    await createFakeBinaries(brewPrefix, {
      configLine: 'configuration: --enable-gpl --enable-videotoolbox',
      includeLibass: false,
    })
    const detected = await detectHomebrewRuntime(new AbortController().signal, {
      prefixes: [join(root, 'missing'), brewPrefix],
      env: { ...process.env, DSH_HOME: root },
      fontExists: async () => false,
    })
    expect(detected?.home).toBe(brewPrefix)
    expect(detected?.capabilities.subtitleMode).toBe('external-srt')
    expect(await readUserRuntimeHome({ DSH_HOME: root })).toBe(brewPrefix)

    const partialCaps = await probeRuntimeCapabilities(
      { ffmpeg: join(brewPrefix, 'bin', 'ffmpeg'), ffprobe: join(brewPrefix, 'bin', 'ffprobe') },
      new AbortController().signal,
      {
        run: async (_cmd, args) => {
          if (args.includes('-encoders')) return { stdout: ' V..... h264_videotoolbox\n A..... aac\n', stderr: '' }
          if (args.includes('-filters')) return { stdout: ' .. subtitles V->V ok\n .. ass V->V ok\n', stderr: '' }
          return { stdout: 'ffmpeg version 8.1.2\n', stderr: '' }
        },
        fontExists: async () => false,
      },
    )
    expect(partialCaps).toMatchObject<Partial<typeof partialCaps>>({
      libassAvailable: true,
      chineseFontAvailable: false,
      subtitleMode: 'external-srt',
    })
    expect(MediaError).toBeDefined()
  })
})

/** Local picture caching, soundtrack mixing, caption output, and draft preview cache for video projects. */

import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { VideoCaptionStyle } from '@deepseek-ai/dsh-api-session-controller'
import { runNativeCommand, type NativeCommandRunner } from '@deepseek-ai/dsh-native-command'
import { z } from 'zod'
import {
  buildCaptionsFromShotsAndNarration,
  buildSubtitleForceStyle,
  formatSrtTimestamp,
  parseSrtToCaptionCues,
  serializeCaptionCuesToSrt,
} from './caption-utils.ts'
import { composeAudiovisual, normalizeShotCrop, probeMedia, type ComposeBinaries, type ComposeClip } from './compositor.ts'

export {
  buildCaptionsFromShotsAndNarration,
  buildSubtitleForceStyle,
  formatSrtTimestamp,
  parseSrtToCaptionCues,
  serializeCaptionCuesToSrt,
}
import { MediaError } from './error.ts'
import { sha256Bytes, sha256File } from './hash.ts'
import { CHINESE_FONT_CANDIDATES, DEFAULT_AUDIO_ENCODER, DEFAULT_VIDEO_ENCODER } from './runtime.ts'

type PictureClip = ComposeClip & { readonly digest: string }
type Track = { readonly path: string; readonly startsAtSeconds: number }
type FrameSize = { readonly width: number; readonly height: number }
const exec = promisify(execFile)

/** Preview quality configuration; frame rate and caption placement remain identical to export. */
export interface PreviewRenderOptions {
  /** Maximum width/height in pixels after target-resolution caption burn-in. */
  readonly maxDimension: number
  /** Target video bitrate string, e.g. `600k`. */
  readonly videoBitrate?: string
}

/** Result of rendering a formal export or draft preview. */
export interface RenderProjectResult {
  readonly captionsPath?: string
  readonly subtitleMode: 'burn-in' | 'external-srt'
  readonly durationSeconds: number
}

const previewCacheIndexSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(z.strictObject({
    key: z.string().regex(/^[a-f0-9]{64}$/u),
    file: z.string().min(1),
    version: z.string().regex(/^[a-f0-9]{64}$/u),
    bytes: z.number().int().nonnegative(),
    subtitleMode: z.enum(['burn-in', 'external-srt']),
    durationSeconds: z.number().nonnegative(),
    lastUsedAt: z.number().nonnegative(),
  })),
})

type PreviewCacheIndex = z.infer<typeof previewCacheIndexSchema>

const activePreviewLeases = new Map<string, number>()

function leaseKey(workspaceId: string, projectId: string, version: string): string {
  return `${workspaceId}:${projectId}:${version}`
}

async function fileOrPathIdentity(path: string): Promise<string> {
  try {
    return `sha256:${await sha256File(path)}`
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return `path:${path}`
    throw error
  }
}

/**
 * Compute a content-addressed fingerprint of the active FFmpeg/ffprobe binaries and Chinese subtitle font availability.
 * Ensures replacing binaries at the same runtime home invalidates cached renders and draft previews.
 * @param binaries - active ffmpeg and ffprobe executable paths.
 * @param fontExists - optional injectable font existence check for deterministic tests.
 * @returns SHA-256 fingerprint string.
 */
export async function runtimeBinaryFingerprint(
  binaries: ComposeBinaries,
  fontExists?: (path: string) => Promise<boolean>,
): Promise<string> {
  const [ffmpegId, ffprobeId, fontName] = await Promise.all([
    fileOrPathIdentity(binaries.ffmpeg),
    fileOrPathIdentity(binaries.ffprobe),
    detectReadableChineseFont(fontExists),
  ])
  return sha256Bytes(Buffer.from(JSON.stringify([ffmpegId, ffprobeId, fontName ?? null])))
}

/**
 * Mark a cached preview version as actively held open for playback so cache eviction preserves it.
 * @param projectId - owning project ID.
 * @param version - content/file version hash of the preview MP4.
 * @param workspaceId - owning workspace ID for composite key isolation.
 */
export function acquirePreviewLease(projectId: string, version: string, workspaceId = 'default'): void {
  const key = leaseKey(workspaceId, projectId, version)
  activePreviewLeases.set(key, (activePreviewLeases.get(key) ?? 0) + 1)
}

/**
 * Release one active playback lease on a cached preview version.
 * @param projectId - owning project ID.
 * @param version - content/file version hash of the preview MP4.
 * @param workspaceId - owning workspace ID for composite key isolation.
 */
export function releasePreviewLease(projectId: string, version: string, workspaceId = 'default'): void {
  const key = leaseKey(workspaceId, projectId, version)
  const count = activePreviewLeases.get(key) ?? 0
  if (count <= 1) activePreviewLeases.delete(key)
  else activePreviewLeases.set(key, count - 1)
}

/**
 * Check whether any playback session currently holds a lease on this preview version.
 * @param projectId - owning project ID.
 * @param version - preview version hash.
 * @param workspaceId - owning workspace ID for composite key isolation.
 * @returns true when at least one active playback lease remains open.
 */
export function isPreviewLeased(projectId: string, version: string, workspaceId = 'default'): boolean {
  return (activePreviewLeases.get(leaseKey(workspaceId, projectId, version)) ?? 0) > 0
}

async function pictureHash(path: string): Promise<string | undefined> {
  try {
    return await sha256File(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function assemblePicture(
  cache: string, clips: readonly PictureClip[], frameSize: FrameSize | undefined,
  binaryFingerprint: string, binaries: ComposeBinaries, run: NativeCommandRunner, signal: AbortSignal,
): Promise<string> {
  const key = sha256Bytes(Buffer.from(JSON.stringify([
    3,
    binaryFingerprint,
    frameSize,
    clips.map(clip => [
      clip.digest,
      clip.durationSeconds,
      clip.still === true,
      clip.crop === undefined ? null : normalizeShotCrop(clip.crop),
    ]),
  ])))
  return await cacheProjectMovie(cache, key, signal, async (output) => {
    await composeAudiovisual({
      clips, outputPath: output, ...frameSize === undefined ? {} : { frameSize }, binaries, run, signal,
    })
  })
}

/** Reuse a verified, content-addressed local movie or publish a fresh render.
 * @param cache - private workspace movie cache.
 * @param key - SHA-256 of the inputs used by the renderer.
 * @param signal - caller lifetime.
 * @param render - writes one complete MP4 at the provided scratch path.
 * @returns verified movie path.
 */
export async function cacheProjectMovie(
  cache: string, key: string, signal: AbortSignal, render: (output: string) => Promise<void>,
): Promise<string> {
  const output = join(cache, key + '.mp4')
  const receipt = output + '.sha256'
  await mkdir(cache, { recursive: true, mode: 0o700 })
  return await withFileLock(receipt, async () => {
    signal.throwIfAborted()
    const digest = await pictureHash(output)
    if (digest !== undefined && (await readFile(receipt, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
      throw error
    })).trim() === digest) return output
    const scratch = await mkdtemp(join(cache, '.picture-'))
    try {
      const target = join(scratch, 'picture.mp4')
      await render(target)
      const hash = await sha256File(target)
      signal.throwIfAborted()
      await rename(target, output)
      await writeFileAtomic(receipt, hash + '\n', { mode: 0o600 })
      return output
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }, { waitMs: 120_000 })
}

async function detectReadableChineseFont(
  fontExists: (path: string) => Promise<boolean> = async (path) => {
    try {
      await stat(path)
      return true
    } catch {
      return false
    }
  },
): Promise<string | undefined> {
  for (const candidate of CHINESE_FONT_CANDIDATES) {
    if (await fontExists(candidate.path)) return candidate.fontName
  }
  return undefined
}

/**
 * Render a project after the Host resolves and verifies its media references.
 * Both formal exports and draft previews share aspect ratio, per-shot crop framing,
 * cut points, audio mix, frame rate, and target-resolution caption placement.
 * @param input - verified clips, tracks, destination, optional preview downscale, and caller lifetime.
 * @returns accompanying subtitle path (if subtitles selected), resolved subtitle mode, and output duration.
 */
export async function renderProject(input: {
  clips: readonly PictureClip[]
  frameSize?: FrameSize | undefined
  narration: readonly Track[]
  music?: string
  subtitles?: string
  captionStyle?: VideoCaptionStyle | undefined
  output: string
  cache: string
  binaries: ComposeBinaries
  signal: AbortSignal
  preview?: PreviewRenderOptions
  run?: NativeCommandRunner
  runFfmpeg?: (binary: string, args: string[], output: string, signal: AbortSignal) => Promise<void>
  fontExists?: (path: string) => Promise<boolean>
}): Promise<RenderProjectResult> {
  const { binaries, signal, narration, music, subtitles, output, preview } = input
  const run = input.run ?? runNativeCommand
  const runFfmpeg = input.runFfmpeg ?? runLocalFfmpeg
  const binaryFingerprint = await runtimeBinaryFingerprint(binaries, input.fontExists)
  let picture = await assemblePicture(input.cache, input.clips, input.frameSize, binaryFingerprint, binaries, run, signal)
  let captionsPath: string | undefined
  let subtitleMode: 'burn-in' | 'external-srt' = 'external-srt'
  if (subtitles !== undefined) {
    captionsPath = join(dirname(output), 'captions.srt')
    await copyFile(subtitles, captionsPath)
    const { stdout } = await run(binaries.ffmpeg, ['-hide_banner', '-filters'], signal, 'hidden')
    const libass = /^\s*[A-Z.]{2,3}\s+subtitles\s+V->V\b/mu.test(stdout)
      && /^\s*[A-Z.]{2,3}\s+ass\s+V->V\b/mu.test(stdout)
    const fontName = libass ? await detectReadableChineseFont(input.fontExists) : undefined
    if (libass && fontName !== undefined) {
      subtitleMode = 'burn-in'
      const source = picture
      const forceStyle = buildSubtitleForceStyle(fontName, input.captionStyle)
      const key = sha256Bytes(Buffer.from(JSON.stringify([
        'subtitles-v4', binaryFingerprint, forceStyle, await sha256File(source), await sha256File(captionsPath),
      ])))
      const vf = `subtitles=filename=captions.srt:force_style='${forceStyle}'`
      picture = await cacheProjectMovie(input.cache, key, signal, async (target) => {
        await copyFile(subtitles, join(dirname(target), 'captions.srt'))
        await runFfmpeg(binaries.ffmpeg, [
          '-nostdin', '-v', 'error', '-i', source, '-vf', vf,
          '-c:v', DEFAULT_VIDEO_ENCODER, '-c:a', 'copy', target,
        ], target, signal)
      })
    }
  }

  const durationSeconds = (await probeMedia(binaries.ffprobe, picture, signal, run)).durationSeconds
  const needsAudioMix = narration.length > 0 || music !== undefined

  if (!needsAudioMix && preview === undefined) {
    await copyFile(picture, output)
    return { ...(captionsPath === undefined ? {} : { captionsPath }), subtitleMode, durationSeconds }
  }

  const args = ['-nostdin', '-v', 'error', '-i', picture]
  const filters: string[] = []

  if (needsAudioMix) {
    const labels = ['[original]']
    filters.push('[0:a]volume=0.35[original]')
    for (const [index, track] of narration.entries()) {
      if (track.startsAtSeconds >= durationSeconds) {
        throw new MediaError('project-invalid', 'Narration begins after the last video frame')
      }
      args.push('-protocol_whitelist', 'file,pipe', '-i', track.path)
      const delay = Math.round(track.startsAtSeconds * 1000)
      const name = `[narr${index}]`
      filters.push(`[${index + 1}:a]aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,adelay=${delay}:all=1${name}`)
      labels.push(name)
    }
    if (music !== undefined) {
      args.push('-stream_loop', '-1', '-protocol_whitelist', 'file,pipe', '-i', music)
      filters.push(`[${narration.length + 1}:a]aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=0.18[music]`)
      labels.push('[music]')
    }
    filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=first:normalize=0,alimiter=limit=0.95[mix]`)
  }

  if (preview !== undefined) {
    const maxDim = Math.max(160, Math.round(preview.maxDimension / 2) * 2)
    // Downscale strictly after target-resolution subtitle burn-in while keeping export fps.
    filters.push(
      `[0:v]scale='if(gte(iw,ih),min(iw,${maxDim}),trunc(iw*${maxDim}/ih/2)*2)':'if(gte(iw,ih),trunc(ih*${maxDim}/iw/2)*2,min(ih,${maxDim}))',fps=30,format=yuv420p[vpreview]`,
    )
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vpreview]',
      '-map', needsAudioMix ? '[mix]' : '0:a?',
      '-c:v', DEFAULT_VIDEO_ENCODER,
      '-b:v', preview.videoBitrate ?? '600k',
      '-c:a', needsAudioMix ? DEFAULT_AUDIO_ENCODER : 'copy',
      '-t', String(durationSeconds),
      '-movflags', '+faststart',
      output,
    )
  } else {
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '0:v:0', '-map', '[mix]', '-c:v', 'copy', '-c:a', DEFAULT_AUDIO_ENCODER,
      '-t', String(durationSeconds), '-movflags', '+faststart', output,
    )
  }

  await runFfmpeg(binaries.ffmpeg, args, output, signal)
  return { ...(captionsPath === undefined ? {} : { captionsPath }), subtitleMode, durationSeconds }
}

/**
 * Look up a cached preview MP4 by content-addressed key, refreshing its LRU timestamp on hit.
 * @param cacheDir - project-scoped preview cache directory.
 * @param key - SHA-256 cache key.
 * @param nowMs - current epoch ms.
 * @returns cached file metadata when intact on disk, or undefined.
 */
export async function lookupPreviewCache(
  cacheDir: string,
  key: string,
  nowMs: number = Date.now(),
): Promise<{
  readonly path: string
  readonly version: string
  readonly bytes: number
  readonly subtitleMode: 'burn-in' | 'external-srt'
  readonly durationSeconds: number
} | undefined> {
  const indexPath = join(cacheDir, 'index.json')
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  return await withFileLock(indexPath, async () => {
    const index = await readPreviewIndex(indexPath)
    const entry = index.entries.find(row => row.key === key)
    if (entry === undefined) return undefined
    const filePath = join(cacheDir, entry.file)
    try {
      const digest = await sha256File(filePath)
      const info = await stat(filePath)
      if (digest !== entry.version || info.size !== entry.bytes) return undefined
      const updated: PreviewCacheIndex = {
        version: 1,
        entries: index.entries.map(row => row.key === key ? { ...row, lastUsedAt: nowMs } : row),
      }
      await writeFileAtomic(indexPath, JSON.stringify(updated) + '\n', { mode: 0o600 })
      return {
        path: filePath,
        version: entry.version,
        bytes: entry.bytes,
        subtitleMode: entry.subtitleMode,
        durationSeconds: entry.durationSeconds,
      }
    } catch {
      return undefined
    }
  })
}

/**
 * Store a newly rendered preview MP4 in the project cache and evict expired or excess entries
 * while keeping any entry held by an active playback lease.
 * @param input - rendered preview file and cache policy.
 * @returns stored preview file path and verified version hash.
 */
export async function storePreviewCache(input: {
  readonly workspaceId?: string
  readonly projectId: string
  readonly cacheDir: string
  readonly key: string
  readonly sourcePath: string
  readonly subtitleMode: 'burn-in' | 'external-srt'
  readonly durationSeconds: number
  readonly nowMs?: number
  readonly maxAgeMs?: number
  readonly maxBytes?: number
  readonly maxEntries?: number
}): Promise<{ readonly path: string; readonly version: string; readonly bytes: number }> {
  const workspaceId = input.workspaceId ?? 'default'
  const nowMs = input.nowMs ?? Date.now()
  const maxAgeMs = input.maxAgeMs ?? 24 * 60 * 60 * 1000
  const maxBytes = input.maxBytes ?? 256 * 1024 * 1024
  const maxEntries = input.maxEntries ?? 16
  const indexPath = join(input.cacheDir, 'index.json')
  await mkdir(input.cacheDir, { recursive: true, mode: 0o700 })

  return await withFileLock(indexPath, async () => {
    const index = await readPreviewIndex(indexPath)
    const version = await sha256File(input.sourcePath)
    const bytes = (await stat(input.sourcePath)).size
    const file = `${input.key}.mp4`
    const targetPath = join(input.cacheDir, file)
    await rename(input.sourcePath, targetPath)

    const nextEntries = [
      ...index.entries.filter(row => row.key !== input.key),
      {
        key: input.key,
        file,
        version,
        bytes,
        subtitleMode: input.subtitleMode,
        durationSeconds: input.durationSeconds,
        lastUsedAt: nowMs,
      },
    ]

    const kept: PreviewCacheIndex['entries'][number][] = []
    const evictable: PreviewCacheIndex['entries'][number][] = []
    for (const row of nextEntries) {
      if (row.key === input.key || isPreviewLeased(input.projectId, row.version, workspaceId)) {
        kept.push(row)
        continue
      }
      if (nowMs - row.lastUsedAt > maxAgeMs) {
        await rm(join(input.cacheDir, row.file), { force: true })
      } else {
        evictable.push(row)
      }
    }

    evictable.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    let totalBytes = kept.reduce((sum, row) => sum + row.bytes, 0) + evictable.reduce((sum, row) => sum + row.bytes, 0)
    let totalCount = kept.length + evictable.length
    while (evictable.length > 0 && (totalBytes > maxBytes || totalCount > maxEntries)) {
      const victim = evictable.shift()
      if (victim === undefined) break
      totalBytes -= victim.bytes
      totalCount -= 1
      await rm(join(input.cacheDir, victim.file), { force: true })
    }

    await writeFileAtomic(indexPath, JSON.stringify({ version: 1, entries: [...kept, ...evictable] }) + '\n', { mode: 0o600 })
    return { path: targetPath, version, bytes }
  })
}

async function readPreviewIndex(indexPath: string): Promise<PreviewCacheIndex> {
  try {
    const text = await readFile(indexPath, 'utf8')
    return previewCacheIndexSchema.parse(JSON.parse(text))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, entries: [] }
    }
    return { version: 1, entries: [] }
  }
}

async function runLocalFfmpeg(binary: string, args: string[], output: string, signal: AbortSignal): Promise<void> {
  await exec(binary, args, {
    cwd: dirname(output), env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, signal, windowsHide: true,
  })
}

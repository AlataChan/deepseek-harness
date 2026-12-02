/**
 * Join approved clips and optional narration through injectable FFmpeg.
 * @module @deepseek-ai/dsh-experimental-desktop-media/compositor
 */

import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { VideoShotCrop } from '@deepseek-ai/dsh-api-session-controller'
import type { NativeCommandRunner } from '@deepseek-ai/dsh-native-command'
import { MediaError } from './error.ts'
import { assertEncodersAvailable, DEFAULT_AUDIO_ENCODER, DEFAULT_VIDEO_ENCODER } from './runtime.ts'

/** One clip in the approved identifier-array order. */
export interface ComposeClip {
  /** Stable clip identifier used only for the result order list. */
  readonly id: string
  /** Absolute Host-resolved media path. */
  readonly path: string
  /** Loop a still image for the full requested duration. */
  readonly still?: boolean
  /** Maximum time to read this clip, or the exact duration of a still image. */
  readonly durationSeconds?: number
  /** Optional aspect crop framing applied at the target resolution. */
  readonly crop?: VideoShotCrop
}

/**
 * Clamp and normalize a shot crop framing setting.
 * @param crop - focal point and zoom.
 * @returns sanitized crop parameters.
 */
export function normalizeShotCrop(crop: VideoShotCrop): VideoShotCrop {
  const clamp = (value: number, min: number, max: number): number =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min
  return {
    focalX: Number(clamp(crop.focalX, 0, 1).toFixed(4)),
    focalY: Number(clamp(crop.focalY, 0, 1).toFixed(4)),
    zoom: Number(clamp(crop.zoom, 1, 4).toFixed(4)),
  }
}

/**
 * Build the FFmpeg scale/crop filter chain shared between preview and export.
 * @param width - target even frame width.
 * @param height - target even frame height.
 * @param crop - optional per-aspect crop focal point and zoom.
 * @returns FFmpeg video filter segment.
 */
export function buildClipFramingFilter(width: number, height: number, crop?: VideoShotCrop): string {
  if (crop === undefined) {
    return `scale=${width}:${height}:force_original_aspect_ratio=decrease,`
      + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
  }
  const { focalX, focalY, zoom } = normalizeShotCrop(crop)
  const cover = `scale=${width}:${height}:force_original_aspect_ratio=increase`
  const zoomed = zoom > 1 ? `,scale=trunc(iw*${zoom}/2)*2:trunc(ih*${zoom}/2)*2` : ''
  const cropExpr = `crop=${width}:${height}:'max(0,min(iw-${width},(iw-${width})*${focalX}))':'max(0,min(ih-${height},(ih-${height})*${focalY}))'`
  return `${cover}${zoomed},${cropExpr}`
}

/** Optional narration audio that replaces or mixes with the joined soundtrack. */
export interface ComposeNarration {
  /** Absolute Host-resolved audio path. */
  readonly path: string
}

/** Absolute ffmpeg/ffprobe executables. */
export interface ComposeBinaries {
  /** Absolute ffmpeg path. */
  readonly ffmpeg: string
  /** Absolute ffprobe path. */
  readonly ffprobe: string
}

/** One audiovisual composition request. */
export interface ComposeRequest {
  /** Clips in the approved join order. */
  readonly clips: readonly ComposeClip[]
  /** Absolute output MP4 path. */
  readonly outputPath: string
  /** Optional narration track. */
  readonly narration?: ComposeNarration
  /** When true, mix narration with the joined clip audio. Default replaces it. */
  readonly mixOriginalAudio?: boolean
  /** Fixed frame size for horizontal and vertical project exports. */
  readonly frameSize?: { readonly width: number; readonly height: number }
  /** Video encoder name. Default {@link DEFAULT_VIDEO_ENCODER}. */
  readonly videoEncoder?: string
  /** Audio encoder name. Default {@link DEFAULT_AUDIO_ENCODER}. */
  readonly audioEncoder?: string
  /** Runtime binaries. */
  readonly binaries: ComposeBinaries
  /** Command runner. Tests inject a fake; production passes `runNativeCommand`. */
  readonly run: NativeCommandRunner
  /** Caller lifetime; required so composition never invents a detached signal. */
  readonly signal: AbortSignal
}

/** Successful composition facts. */
export interface ComposeResult {
  /** Absolute output path. */
  readonly outputPath: string
  /** Joined video duration in seconds. */
  readonly durationSeconds: number
  /** Clip identifiers in the order actually joined. */
  readonly clipIds: readonly string[]
}

/** ffprobe facts required to build the filter graph. */
export interface MediaProbe {
  /** Duration in seconds. */
  readonly durationSeconds: number
  /** Pixel width. */
  readonly width: number
  /** Pixel height. */
  readonly height: number
  /** True when an audio stream exists. */
  readonly hasAudio: boolean
}

/**
 * Probe one media file with ffprobe.
 * @param ffprobe - absolute ffprobe path.
 * @param path - absolute media path.
 * @param signal - caller lifetime.
 * @param run - injectable command runner.
 * @returns duration, dimensions, and whether audio exists.
 */
export async function probeMedia(
  ffprobe: string,
  path: string,
  signal: AbortSignal,
  run: NativeCommandRunner,
): Promise<MediaProbe> {
  await assertExistingAbsoluteFile(path)
  const { stdout } = await run(
    ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path],
    signal,
    'hidden',
  )
  return parseProbe(stdout)
}

/**
 * Join clips in the approved order and attach narration.
 * @param request - composition inputs and binaries.
 * @returns output path, duration, and joined clip ids.
 */
export async function composeAudiovisual(request: ComposeRequest): Promise<ComposeResult> {
  const firstClip = request.clips[0]
  if (firstClip === undefined) {
    throw new MediaError('clips-empty', 'composition requires at least one clip')
  }
  await assertExistingAbsoluteFile(request.outputPath, { allowMissing: true })
  const signal = request.signal
  const run = request.run
  const videoEncoder = request.videoEncoder ?? DEFAULT_VIDEO_ENCODER
  const audioEncoder = request.audioEncoder ?? DEFAULT_AUDIO_ENCODER
  await assertEncodersAvailable(request.binaries.ffmpeg, [videoEncoder, audioEncoder], signal, run)

  const probes = await Promise.all(request.clips.map(async (clip) => {
    if (clip.still) {
      await assertExistingAbsoluteFile(clip.path)
      if (clip.durationSeconds === undefined || request.frameSize === undefined) {
        throw new MediaError('probe-invalid', 'A still image needs a duration and output frame size')
      }
      return { ...request.frameSize, hasAudio: false, durationSeconds: clip.durationSeconds }
    }
    const probe = await probeMedia(request.binaries.ffprobe, clip.path, signal, run)
    return { ...probe, durationSeconds: Math.min(clip.durationSeconds ?? probe.durationSeconds, probe.durationSeconds) }
  }))
  const target = request.frameSize ?? probes[0]
  if (target === undefined) throw new MediaError('clips-empty', 'Composition requires a clip')
  const width = even(target.width)
  const height = even(target.height)
  const totalDuration = probes.reduce((sum, probe) => sum + probe.durationSeconds, 0)
  const keepJoinedAudio = request.narration === undefined || request.mixOriginalAudio === true

  if (request.narration !== undefined) {
    const narration = await probeAudio(
      request.binaries.ffprobe,
      request.narration.path,
      signal,
      run,
    )
    if (narration.durationSeconds > totalDuration) {
      throw new MediaError(
        'narration-too-long',
        'narration is longer than the joined video; shorten the copy or add footage',
      )
    }
  }

  const inputs: string[] = []
  for (const clip of request.clips) {
    if (clip.still) inputs.push('-loop', '1', '-framerate', '30')
    if (clip.durationSeconds !== undefined) inputs.push('-t', String(clip.durationSeconds))
    inputs.push('-i', clip.path)
  }
  if (request.narration !== undefined) {
    inputs.push('-i', request.narration.path)
  }

  const filters: string[] = []
  for (const [index, probe] of probes.entries()) {
    const clip = request.clips[index]
    const framing = buildClipFramingFilter(width, height, clip?.crop)
    filters.push(
      `[${index}:v]${framing},fps=30,format=yuv420p[v${index}]`,
    )
    if (keepJoinedAudio) {
      if (probe.hasAudio) {
        filters.push(`[${index}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${index}]`)
      } else {
        filters.push(
          `anullsrc=channel_layout=stereo:sample_rate=44100,atrim=duration=${probe.durationSeconds},`
          + `asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${index}]`,
        )
      }
    }
  }

  if (keepJoinedAudio) {
    const concatPairs = probes.map((_, index) => `[v${index}][a${index}]`).join('')
    filters.push(`${concatPairs}concat=n=${probes.length}:v=1:a=1[vcat][acat]`)
  } else {
    // FFmpeg 8 fails closed when concat emits an unused [acat]; replace-narration maps [narr] only.
    const concatPairs = probes.map((_, index) => `[v${index}]`).join('')
    filters.push(`${concatPairs}concat=n=${probes.length}:v=1:a=0[vcat]`)
  }

  let audioMap = '[acat]'
  if (request.narration !== undefined) {
    const narrIndex = request.clips.length
    filters.push(
      `[${narrIndex}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,`
      + `apad=whole_dur=${totalDuration}[narr]`,
    )
    if (request.mixOriginalAudio === true) {
      filters.push('[acat][narr]amix=inputs=2:duration=first:dropout_transition=0[aout]')
      audioMap = '[aout]'
    } else {
      audioMap = '[narr]'
    }
  }

  await run(
    request.binaries.ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      ...inputs,
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[vcat]',
      '-map',
      audioMap,
      '-c:v',
      videoEncoder,
      '-c:a',
      audioEncoder,
      request.outputPath,
    ],
    signal,
    'hidden',
  )

  return {
    outputPath: request.outputPath,
    durationSeconds: totalDuration,
    clipIds: request.clips.map(clip => clip.id),
  }
}

/**
 * Parse ffprobe JSON into the fields composition needs.
 * @param stdout - ffprobe JSON.
 * @returns probe facts.
 */
export function parseProbe(stdout: string): MediaProbe {
  let doc: {
    format?: { duration?: string }
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string }>
  }
  try {
    doc = JSON.parse(stdout) as typeof doc
  } catch {
    throw new MediaError('probe-invalid', 'ffprobe returned invalid JSON')
  }
  const video = doc.streams?.find(stream => stream.codec_type === 'video')
  if (video === undefined) {
    throw new MediaError('probe-no-video', 'media file has no video stream')
  }
  const width = video.width
  const height = video.height
  if (width === undefined || height === undefined || width < 2 || height < 2) {
    throw new MediaError('probe-invalid', 'video stream is missing usable dimensions')
  }
  const duration = Number(doc.format?.duration ?? video.duration)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new MediaError('probe-invalid', 'media file is missing a usable duration')
  }
  return {
    durationSeconds: duration,
    width,
    height,
    hasAudio: doc.streams?.some(stream => stream.codec_type === 'audio') === true,
  }
}

/**
 * Probe narration audio duration.
 * @param ffprobe - absolute ffprobe path.
 * @param path - absolute audio path.
 * @param signal - caller lifetime.
 * @param run - injectable command runner.
 * @returns duration in seconds.
 */
async function probeAudio(
  ffprobe: string,
  path: string,
  signal: AbortSignal,
  run: NativeCommandRunner,
): Promise<{ durationSeconds: number }> {
  await assertExistingAbsoluteFile(path)
  const { stdout } = await run(
    ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path],
    signal,
    'hidden',
  )
  let doc: {
    format?: { duration?: string }
    streams?: Array<{ codec_type?: string; duration?: string }>
  }
  try {
    doc = JSON.parse(stdout) as typeof doc
  } catch {
    throw new MediaError('probe-invalid', 'ffprobe returned invalid JSON')
  }
  if (doc.streams?.some(stream => stream.codec_type === 'audio') !== true) {
    throw new MediaError('probe-invalid', 'narration file has no audio stream')
  }
  const audio = doc.streams.find(stream => stream.codec_type === 'audio')
  const duration = Number(doc.format?.duration ?? audio?.duration)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new MediaError('probe-invalid', 'narration is missing a usable duration')
  }
  return { durationSeconds: duration }
}

/**
 * Require an absolute path that is a regular file, or a writable output parent.
 * @param path - candidate path.
 * @param options.allowMissing - when true, the path need not exist yet.
 */
async function assertExistingAbsoluteFile(
  path: string,
  options: { allowMissing?: boolean } = {},
): Promise<void> {
  if (!isAbsolute(path)) {
    throw new MediaError('path-not-absolute', 'composition accepts only absolute filesystem paths')
  }
  if (options.allowMissing === true) return
  let info
  try {
    info = await stat(path)
  } catch {
    throw new MediaError('input-missing', 'media file is missing')
  }
  if (!info.isFile()) {
    throw new MediaError('path-not-a-file', 'composition requires a regular file')
  }
}

/**
 * Round a dimension up to an even value for yuv420p.
 * @param value - pixel size.
 * @returns even pixel size.
 */
function even(value: number): number {
  return value % 2 === 0 ? value : value + 1
}

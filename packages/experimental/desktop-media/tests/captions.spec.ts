/** Unit coverage for editable caption generation, SRT round-trip, subtitle style presets, and visual hash reuse. */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCaptionsFromShotsAndNarration,
  buildSubtitleForceStyle,
  formatSrtTimestamp,
  parseSrtToCaptionCues,
  serializeCaptionCuesToSrt,
} from '../src/caption-utils.ts'
import { renderProject } from '../src/project-render.ts'

const execFileAsync = promisify(execFile)
const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('editable captions and subtitle styles', () => {
  it('derives narration-timed caption cues, round-trips SRT, and formats deterministic ASS force styles', () => {
    const cues = buildCaptionsFromShotsAndNarration(
      [
        { shotId: 's1', copy: '第一句。第二句！', durationSeconds: 5 },
        { shotId: 's2', label: '结尾镜头', durationSeconds: 3 },
      ],
      [
        { artifactId: 'a_narr1', startsAtSeconds: 1.5, shotId: 's1', durationSeconds: 4.0 },
      ],
    )
    expect(cues).toHaveLength(3)
    expect(cues[0]).toMatchObject({ shotId: 's1', startSeconds: 1.5, text: '第一句。' })
    expect(cues[1]).toMatchObject({ shotId: 's1', endSeconds: 5.5, text: '第二句！' })
    expect(cues[2]).toMatchObject({ shotId: 's2', startSeconds: 5, endSeconds: 8, text: '结尾镜头' })

    const srt = serializeCaptionCuesToSrt(cues)
    expect(srt).toContain('00:00:01,500 --> ')
    const reparsed = parseSrtToCaptionCues(`\uFEFF${srt}`)
    expect(reparsed.map(c => c.text)).toEqual(['第一句。', '第二句！', '结尾镜头'])
    expect(formatSrtTimestamp(3661.25)).toBe('01:01:01,250')

    const styleA = buildSubtitleForceStyle('PingFang SC', { size: 'large', position: 'top', background: 'dark' })
    expect(styleA).toContain('FontName=PingFang SC')
    expect(styleA).toContain('FontSize=28')
    expect(styleA).toContain('Alignment=8')
    expect(styleA).toContain('BorderStyle=3')

    const styleB = buildSubtitleForceStyle('PingFang SC', { size: 'small', position: 'center', background: 'light' })
    expect(styleB).toContain('FontSize=16')
    expect(styleB).toContain('Alignment=5')
    expect(styleB).toContain('BackColour=&H80FFFFFF')
  })

  it('reuses cached visual assemblePicture hash when narration or editable captions change', async () => {
    const brewFfmpeg = '/opt/homebrew/bin/ffmpeg'
    const brewFfprobe = '/opt/homebrew/bin/ffprobe'
    if (!existsSync(brewFfmpeg) || !existsSync(brewFfprobe)) return

    const root = await mkdtemp(join(tmpdir(), 'desktop-media-caption-reuse-'))
    tempRoots.push(root)
    const pngPath = join(root, 'frame.png')
    const wavPathA = join(root, 'narr-a.wav')
    const wavPathB = join(root, 'narr-b.wav')
    await mkdir(join(root, 'cache'), { recursive: true })
    await execFileAsync(brewFfmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1', '-frames:v', '1', '-update', '1', pngPath])
    await execFileAsync(brewFfmpeg, ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', wavPathA])
    await execFileAsync(brewFfmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', wavPathB])

    const imgDigest = createHash('sha256').update(await readFile(pngPath)).digest('hex')
    const srtA = join(root, 'sub-a.srt')
    const srtB = join(root, 'sub-b.srt')
    await writeFile(srtA, serializeCaptionCuesToSrt([{ cueId: '1', startSeconds: 0, endSeconds: 0.8, text: '字幕甲' }]), 'utf8')
    await writeFile(srtB, serializeCaptionCuesToSrt([{ cueId: '1', startSeconds: 0, endSeconds: 0.9, text: '字幕乙' }]), 'utf8')

    const binaries = { ffmpeg: brewFfmpeg, ffprobe: brewFfprobe }
    const ac = new AbortController()
    const clips = [{ id: 'clip-1', path: pngPath, still: true, durationSeconds: 1, digest: imgDigest }]

    await renderProject({
      clips,
      frameSize: { width: 640, height: 360 },
      narration: [{ path: wavPathA, startsAtSeconds: 0 }],
      subtitles: srtA,
      captionStyle: { size: 'medium', position: 'bottom', background: 'dark' },
      output: join(root, 'out-1.mp4'),
      binaries,
      cache: join(root, 'cache'),
      signal: ac.signal,
    })
    const { readdir } = await import('node:fs/promises')
    const cacheCountAfterFirst = (await readdir(join(root, 'cache'))).filter(name => name.endsWith('.mp4')).length
    expect(cacheCountAfterFirst).toBeGreaterThanOrEqual(1)

    const res3 = await renderProject({
      clips,
      frameSize: { width: 360, height: 640 },
      narration: [{ path: wavPathB, startsAtSeconds: 0 }],
      subtitles: srtB,
      captionStyle: { size: 'large', position: 'top', background: 'none' },
      output: join(root, 'out-3.mp4'),
      binaries,
      cache: join(root, 'cache'),
      signal: ac.signal,
    })

    // Remove raw pngPath while keeping the same digest; landscape re-render must reuse cached picture hash without reading pngPath
    await rm(pngPath)
    const out2 = join(root, 'out-2.mp4')
    const res2 = await renderProject({
      clips,
      frameSize: { width: 640, height: 360 },
      narration: [{ path: wavPathB, startsAtSeconds: 0.1 }],
      subtitles: srtB,
      captionStyle: { size: 'large', position: 'top', background: 'light' },
      output: out2,
      binaries,
      cache: join(root, 'cache'),
      signal: ac.signal,
    })
    expect(res2.durationSeconds).toBeGreaterThan(0)
    expect(res3.durationSeconds).toBeGreaterThan(0)
  }, 30_000)

  it('branches cleanly between burn-in (with captionStyle) and external-srt fallback by libass/font capability', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-media-caption-branch-'))
    tempRoots.push(root)
    const clipPath = join(root, 'clip.mp4')
    const srtPath = join(root, 'input.srt')
    const fakeFfmpeg = join(root, 'ffmpeg')
    const fakeFfprobe = join(root, 'ffprobe')
    await writeFile(clipPath, 'clip-bytes')
    await writeFile(fakeFfmpeg, 'bin')
    await writeFile(fakeFfprobe, 'bin')
    await writeFile(srtPath, serializeCaptionCuesToSrt([{ cueId: 'c1', startSeconds: 0, endSeconds: 1.5, text: '测试双分支字幕' }]), 'utf8')
    const clipDigest = createHash('sha256').update(await readFile(clipPath)).digest('hex')
    const binaries = { ffmpeg: fakeFfmpeg, ffprobe: fakeFfprobe }
    const ac = new AbortController()
    const clips = [{ id: 'c1', path: clipPath, digest: clipDigest, durationSeconds: 2 }]

    // Case 1: libass + readable font present -> burn-in with force_style matching preset
    const burnInArgs: string[][] = []
    const burnRes = await renderProject({
      clips,
      frameSize: { width: 1280, height: 720 },
      narration: [],
      subtitles: srtPath,
      captionStyle: { size: 'large', position: 'top', background: 'dark' },
      output: join(root, 'out-burn.mp4'),
      cache: join(root, 'cache-1'),
      binaries,
      signal: ac.signal,
      fontExists: async () => true,
      run: async (_bin, args) => {
        if (args.includes('-encoders')) return { stdout: ' V..... h264_videotoolbox\n A..... aac\n', stderr: '' }
        if (args.includes('-filters')) return { stdout: ' .. subtitles V->V\n .. ass V->V\n', stderr: '' }
        if (args.includes('-print_format')) return { stdout: JSON.stringify({ format: { duration: '2.0' }, streams: [{ codec_type: 'video', width: 1280, height: 720 }] }), stderr: '' }
        const lastArg = args[args.length - 1]
        if (lastArg !== undefined && lastArg.endsWith('.mp4')) {
          await mkdir(join(lastArg, '..'), { recursive: true })
          await writeFile(lastArg, 'composed-picture-mp4')
        }
        return { stdout: '', stderr: '' }
      },
      runFfmpeg: async (_bin, args, target) => {
        burnInArgs.push(args)
        await mkdir(join(target, '..'), { recursive: true })
        await writeFile(target, 'rendered-mp4')
      },
    })
    expect(burnRes.subtitleMode).toBe('burn-in')
    expect(burnInArgs.some(args => args.some(arg => arg.includes("subtitles=filename=captions.srt:force_style='") && arg.includes('FontSize=28') && arg.includes('Alignment=8')))).toBe(true)

    // Case 2: libass or Chinese font missing -> external-srt fallback copying UTF-8 captions.srt
    const extArgs: string[][] = []
    const extRes = await renderProject({
      clips,
      frameSize: { width: 1280, height: 720 },
      narration: [],
      subtitles: srtPath,
      captionStyle: { size: 'small', position: 'bottom', background: 'light' },
      output: join(root, 'out-ext.mp4'),
      cache: join(root, 'cache-2'),
      binaries,
      signal: ac.signal,
      fontExists: async () => false,
      run: async (_bin, args) => {
        if (args.includes('-encoders')) return { stdout: ' V..... h264_videotoolbox\n A..... aac\n', stderr: '' }
        if (args.includes('-filters')) return { stdout: ' .. scale V->V\n', stderr: '' }
        if (args.includes('-print_format')) return { stdout: JSON.stringify({ format: { duration: '2.0' }, streams: [{ codec_type: 'video', width: 1280, height: 720 }] }), stderr: '' }
        const lastArg = args[args.length - 1]
        if (lastArg !== undefined && lastArg.endsWith('.mp4')) {
          await mkdir(join(lastArg, '..'), { recursive: true })
          await writeFile(lastArg, 'composed-picture-mp4')
        }
        return { stdout: '', stderr: '' }
      },
      runFfmpeg: async (_bin, args, target) => {
        extArgs.push(args)
        await mkdir(join(target, '..'), { recursive: true })
        await writeFile(target, 'rendered-ext-mp4')
      },
    })
    expect(extRes.subtitleMode).toBe('external-srt')
    expect(extRes.captionsPath).toBe(join(root, 'captions.srt'))
    expect(await readFile(extRes.captionsPath!, 'utf8')).toContain('测试双分支字幕')
    expect(extArgs.some(args => args.some(arg => arg.includes('subtitles=filename=')))).toBe(false)
  })
})

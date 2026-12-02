/**
 * Browser- and Host-shared helpers for editable captions, SRT serialization, and subtitle styles.
 * @module @deepseek-ai/dsh-experimental-desktop-media/caption-utils
 */

import type {
  VideoCaptionCue,
  VideoCaptionStyle,
  VideoNarrationTrackItem,
  VideoProjectShot,
} from '@deepseek-ai/dsh-api-session-controller'

/**
 * Format a non-negative time in seconds as `HH:MM:SS,mmm` for SRT cues.
 * @param rawSeconds - timestamp in seconds.
 * @returns canonical SRT timestamp string.
 */
export function formatSrtTimestamp(rawSeconds: number): string {
  const safeMs = Math.max(0, Math.round((Number.isFinite(rawSeconds) ? rawSeconds : 0) * 1000))
  const hours = Math.floor(safeMs / 3_600_000)
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000)
  const seconds = Math.floor((safeMs % 60_000) / 1000)
  const millis = safeMs % 1000
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`
}

/**
 * Serialize editable caption cues to canonical UTF-8 SubRip (`.srt`) text.
 * @param cues - ordered or unordered caption cues.
 * @returns canonical SRT file contents.
 */
export function serializeCaptionCuesToSrt(cues: readonly VideoCaptionCue[]): string {
  const ordered = [...cues]
    .filter(cue => cue.text.trim() !== '')
    .sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds)
  return ordered.map((cue, index) => {
    const start = Math.max(0, cue.startSeconds)
    const end = Math.max(start + 0.1, cue.endSeconds)
    return `${String(index + 1)}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${cue.text.trim()}\n`
  }).join('\n')
}

function parseSrtTimestamp(value: string): number | undefined {
  const match = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/u.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const millis = Number(match[4])
  return hours * 3600 + minutes * 60 + seconds + millis / 1000
}

/**
 * Parse SubRip (`.srt`) contents into editable caption cues.
 * @param srtText - UTF-8 SRT content.
 * @returns normalized editable cues.
 */
export function parseSrtToCaptionCues(srtText: string): VideoCaptionCue[] {
  const blocks = srtText.replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n').split(/\n\s*\n/u)
  const cues: VideoCaptionCue[] = []
  for (const block of blocks) {
    const lines = block.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (lines.length < 2) continue
    const timingIndex = lines[0]?.includes('-->') ? 0 : 1
    const timingLine = lines[timingIndex]
    if (timingLine === undefined || !timingLine.includes('-->')) continue
    const [rawStart, rawEnd] = timingLine.split('-->')
    const startSeconds = rawStart === undefined ? undefined : parseSrtTimestamp(rawStart)
    const endSeconds = rawEnd === undefined ? undefined : parseSrtTimestamp(rawEnd.trim().split(/\s+/u)[0] ?? '')
    const text = lines.slice(timingIndex + 1).join('\n').trim()
    if (startSeconds === undefined || endSeconds === undefined || text === '') continue
    cues.push({
      cueId: `cue-${String(cues.length + 1)}`,
      startSeconds: Number(startSeconds.toFixed(3)),
      endSeconds: Number(Math.max(startSeconds + 0.1, endSeconds).toFixed(3)),
      text,
    })
  }
  return cues
}

function splitCaptionPhrase(text: string): string[] {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (normalized === '') return []
  const parts = normalized.split(/(?<=[。！？；.!?])\s*|\n+/u).map(part => part.trim()).filter(Boolean)
  return parts.length > 0 ? parts : [normalized]
}

/**
 * Derive editable caption cues from shot copy and narration segment durations.
 * Matched narration segments anchor start time and duration; shots without narration
 * use sequential shot durations.
 * @param shots - timeline shots carrying optional per-shot copy and duration.
 * @param narration - timed narration track items.
 * @param durationByArtifactId - known audio durations in seconds keyed by artifact id.
 * @param fallbackScript - project-level copy used when individual shots omit copy.
 * @returns timed editable caption cues.
 */
export function buildCaptionsFromShotsAndNarration(
  shots: readonly VideoProjectShot[],
  narration: readonly VideoNarrationTrackItem[] = [],
  durationByArtifactId: Readonly<Record<string, number>> = {},
  fallbackScript?: string,
): VideoCaptionCue[] {
  const cues: VideoCaptionCue[] = []
  let cursor = 0

  if (shots.length === 0 && fallbackScript !== undefined && fallbackScript.trim() !== '') {
    const phrases = splitCaptionPhrase(fallbackScript)
    const totalChars = Math.max(1, phrases.reduce((sum, p) => sum + p.length, 0))
    const totalNarration = narration.reduce((sum, item) => sum + (item.durationSeconds ?? durationByArtifactId[item.artifactId] ?? 3), 0)
    const totalDuration = totalNarration > 0 ? totalNarration : Math.max(2, phrases.length * 2.5)
    let start = narration[0]?.startsAtSeconds ?? 0
    for (const phrase of phrases) {
      const span = Math.max(0.5, Number(((phrase.length / totalChars) * totalDuration).toFixed(2)))
      cues.push({
        cueId: `cue-${String(cues.length + 1)}`,
        startSeconds: Number(start.toFixed(2)),
        endSeconds: Number((start + span).toFixed(2)),
        text: phrase,
      })
      start += span
    }
    return cues
  }

  const fallbackPhrases = shots.every(shot => (shot.copy ?? '').trim() === '') && fallbackScript?.trim()
    ? splitCaptionPhrase(fallbackScript)
    : []

  for (const [index, shot] of shots.entries()) {
    const shotDur = shot.durationSeconds ?? 4
    const matchedNarration = narration.find(item => item.shotId === shot.shotId) ?? narration[index]
    const narrationDur = matchedNarration === undefined
      ? undefined
      : (matchedNarration.durationSeconds ?? durationByArtifactId[matchedNarration.artifactId])
    const segmentStart = matchedNarration !== undefined ? matchedNarration.startsAtSeconds : cursor
    const segmentDur = Math.max(0.4, narrationDur ?? shotDur)
    const rawText = (shot.copy ?? '').trim() || fallbackPhrases[index] || (shot.label ?? '').trim()
    if (rawText !== '') {
      const phrases = splitCaptionPhrase(rawText)
      const totalChars = Math.max(1, phrases.reduce((sum, p) => sum + p.length, 0))
      let localStart = segmentStart
      for (const phrase of phrases) {
        const share = Math.max(0.3, (phrase.length / totalChars) * segmentDur)
        cues.push({
          cueId: `cue-${String(cues.length + 1)}`,
          startSeconds: Number(localStart.toFixed(2)),
          endSeconds: Number((localStart + share).toFixed(2)),
          text: phrase,
          shotId: shot.shotId,
        })
        localStart += share
      }
    }
    cursor += shotDur
  }
  return cues
}

/**
 * Build deterministic ASS `force_style` parameters shared identically by preview and export.
 * @param fontName - verified readable Chinese font family name.
 * @param style - optional caption size, position, and background preset.
 * @returns ASS `force_style` parameter string.
 */
export function buildSubtitleForceStyle(fontName: string, style?: VideoCaptionStyle): string {
  const fontSize = style?.size === 'small' ? 16 : style?.size === 'large' ? 28 : 22
  const alignment = style?.position === 'top' ? 8 : style?.position === 'center' ? 5 : 2
  const marginV = style?.position === 'center' ? 10 : 20
  const background = style?.background ?? 'none'
  const parts = [
    `FontName=${fontName}`,
    `FontSize=${String(fontSize)}`,
    `Alignment=${String(alignment)}`,
    `MarginV=${String(marginV)}`,
  ]
  if (background === 'dark') {
    parts.push('BorderStyle=3', 'BackColour=&H80000000', 'PrimaryColour=&H00FFFFFF', 'Outline=1')
  } else if (background === 'light') {
    parts.push('BorderStyle=3', 'BackColour=&H80FFFFFF', 'PrimaryColour=&H00111111', 'Outline=1')
  } else {
    parts.push('BorderStyle=1', 'Outline=2', 'Shadow=0')
  }
  return parts.join(',')
}

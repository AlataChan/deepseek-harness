/**
 * Browser-side volatile 16 kHz mono PCM16 WAV capture and canonical base64 encoder
 * for the Octopus Desktop Assistance setup modal. Zeroes temporary PCM buffers on
 * completion or cancellation and never writes audio to disk or browser storage.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/assist-voice-audio
 */

/** Typed capture failure mapped by the setup modal into localized guidance. */
export type AssistVoiceRecordErrorKind =
  | 'insecure'
  | 'unavailable'
  | 'permission'
  | 'empty'
  | 'cancelled'
  | 'interrupted'

/** Capture error whose `kind` maps to localized user copy. */
export class AssistVoiceRecordError extends Error {
  /** Structured capture failure kind. */
  readonly kind: AssistVoiceRecordErrorKind

  /**
   * @param kind - Structured failure classification.
   */
  constructor(kind: AssistVoiceRecordErrorKind) {
    super(kind)
    this.name = 'AssistVoiceRecordError'
    this.kind = kind
  }
}

/** Browser microphone recorder interface owned by one setup-modal utterance. */
export interface AssistVoiceRecorder {
  /** Acquire the microphone and begin recording. */
  start(onError?: (error: AssistVoiceRecordError) => void): Promise<void>
  /** Stop recording, resample to 16 kHz mono PCM16 WAV, encode base64, and release tracks. */
  stop(maxDurationSeconds: number): Promise<string>
  /** Cancel recording immediately and release all media tracks and AudioContext handles. */
  cancel(): Promise<void>
}

/**
 * Encode mono 16 kHz floating-point PCM samples into a canonical 44-byte RIFF/WAVE PCM16 buffer.
 * @param samples - Resampled 16 kHz mono audio samples in `[-1, 1]`.
 * @returns Canonical little-endian WAV bytes matching `validateWave`.
 */
export function encodeMono16kWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const writeAscii = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) {
      bytes[offset + i] = value.charCodeAt(i)
    }
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (const [i, sample] of samples.entries()) {
    const clamped = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + i * 2, Math.round(clamped * (clamped < 0 ? 32_768 : 32_767)), true)
  }
  return bytes
}

/**
 * Convert binary WAV bytes into canonical base64 without any data-URL prefix.
 * @param bytes - Canonical WAV byte buffer.
 * @returns Canonical base64 string.
 */
export function encodeWavToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8_192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8_192))
  }
  return btoa(binary)
}

/**
 * Create one browser Web Audio microphone recorder bounded to volatile RAM.
 * @returns Disposable {@link AssistVoiceRecorder} instance.
 */
export function createAssistVoiceRecorder(): AssistVoiceRecorder {
  let stream: MediaStream | undefined
  let recorder: MediaRecorder | undefined
  let context: AudioContext | undefined
  let chunks: Blob[] = []
  let cancelled = false
  let releasePromise: Promise<void> | undefined

  const release = async (): Promise<void> => {
    cancelled = true
    const activeRecorder = recorder
    recorder = undefined
    if (activeRecorder?.state === 'recording') {
      activeRecorder.stop()
    }
    stream?.getTracks().forEach((track) => { track.stop() })
    stream = undefined
    chunks = []
    const activeCtx = context
    context = undefined
    if (activeCtx !== undefined && activeCtx.state !== 'closed') {
      await activeCtx.close()
    }
  }

  const dispose = (): Promise<void> => {
    releasePromise ??= release()
    return releasePromise
  }

  return {
    async start(onError?: (error: AssistVoiceRecordError) => void): Promise<void> {
      if (globalThis.isSecureContext === false) {
        throw new AssistVoiceRecordError('insecure')
      }
      const devices = (navigator as Partial<Navigator>).mediaDevices
      if (!devices || typeof devices.getUserMedia !== 'function' || typeof MediaRecorder !== 'function') {
        throw new AssistVoiceRecordError('unavailable')
      }
      let acquired: MediaStream
      try {
        acquired = await devices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        })
      } catch (error: unknown) {
        if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
          throw new AssistVoiceRecordError('permission')
        }
        throw error
      }
      if (cancelled) {
        acquired.getTracks().forEach((track) => { track.stop() })
        throw new AssistVoiceRecordError('cancelled')
      }
      stream = acquired
      try {
        context = new AudioContext()
        recorder = new MediaRecorder(acquired)
        recorder.ondataavailable = (event) => {
          if (!cancelled && event.data.size > 0) {
            chunks.push(event.data)
          }
        }
        recorder.onerror = () => {
          if (cancelled) return
          void dispose().catch(() => undefined)
          onError?.(new AssistVoiceRecordError('interrupted'))
        }
        recorder.start()
      } catch (error: unknown) {
        await dispose()
        throw error
      }
    },

    async stop(maxDurationSeconds: number): Promise<string> {
      const activeRecorder = recorder
      const activeContext = context
      if (activeRecorder === undefined || activeContext === undefined || activeRecorder.state !== 'recording') {
        await dispose()
        throw new AssistVoiceRecordError('empty')
      }
      let wavBytes: Uint8Array<ArrayBuffer> | undefined
      try {
        await new Promise<void>((resolve, reject) => {
          activeRecorder.onstop = () => { resolve() }
          activeRecorder.onerror = () => { reject(new AssistVoiceRecordError('empty')) }
          activeRecorder.stop()
        })
        stream?.getTracks().forEach((track) => { track.stop() })
        if (cancelled) {
          throw new AssistVoiceRecordError('cancelled')
        }
        const blob = new Blob(chunks, { type: activeRecorder.mimeType })
        if (blob.size === 0) {
          throw new AssistVoiceRecordError('empty')
        }
        const decoded = await activeContext.decodeAudioData(await blob.arrayBuffer())
        if (cancelled) {
          throw new AssistVoiceRecordError('cancelled')
        }
        const frameCount = Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16_000))
        const offline = new OfflineAudioContext(1, frameCount, 16_000)
        const bufferSource = offline.createBufferSource()
        bufferSource.buffer = decoded
        bufferSource.connect(offline.destination)
        bufferSource.start()
        const resampled = await offline.startRendering()
        if (cancelled) {
          throw new AssistVoiceRecordError('cancelled')
        }
        wavBytes = encodeMono16kWav(resampled.getChannelData(0))
        return encodeWavToBase64(wavBytes)
      } finally {
        wavBytes?.fill(0)
        await dispose()
      }
    },

    async cancel(): Promise<void> {
      await dispose()
    },
  }
}

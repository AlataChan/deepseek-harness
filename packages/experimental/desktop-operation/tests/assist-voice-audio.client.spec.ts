// @vitest-environment jsdom
/**
 * 100% coverage tests for `src/client/assist-voice-audio.ts`:
 * - Canonical 16 kHz mono PCM16 WAV encoding matching `validateWave`
 * - Canonical base64 encoding across multi-chunk payloads
 * - Browser microphone capture start/stop/cancel, secure-context, unavailable API,
 *   permission-denied, mid-permission cancel, error callback, empty blob, and PCM zeroing.
 */

import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AssistVoiceRecordError,
  createAssistVoiceRecorder,
  encodeMono16kWav,
  encodeWavToBase64,
} from '../src/client/assist-voice-audio.ts'

const originalSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
const originalMediaRecorder = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder')
const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
const originalOfflineAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext')

afterEach(() => {
  if (originalSecureContext) Object.defineProperty(globalThis, 'isSecureContext', originalSecureContext)
  if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
  else Reflect.deleteProperty(navigator, 'mediaDevices')
  if (originalMediaRecorder) Object.defineProperty(globalThis, 'MediaRecorder', originalMediaRecorder)
  else delete (globalThis as Record<string, unknown>).MediaRecorder
  if (originalAudioContext) Object.defineProperty(globalThis, 'AudioContext', originalAudioContext)
  else delete (globalThis as Record<string, unknown>).AudioContext
  if (originalOfflineAudioContext) Object.defineProperty(globalThis, 'OfflineAudioContext', originalOfflineAudioContext)
  else delete (globalThis as Record<string, unknown>).OfflineAudioContext
})

interface FakeMediaRecorderLike {
  state: 'inactive' | 'recording'
  onerror: (() => void) | null
  onstop: (() => void) | null
  stop(): void
}

function installFakeAudioGlobals(opts: {
  readonly blobSize?: number
  readonly startError?: Error
  readonly stopError?: boolean
  readonly onRecorderCreated?: (rec: FakeMediaRecorderLike) => void
  readonly beforeDecode?: () => Promise<void>
  readonly beforeRender?: () => Promise<void>
  readonly closeState?: 'running' | 'closed'
} = {}) {
  const stopTrack = vi.fn()
  const closeCtx = vi.fn(async () => {})
  const fakeStream = { getTracks: () => [{ stop: stopTrack }] } as never as MediaStream

  class FakeMediaRecorder {
    state: 'inactive' | 'recording' = 'inactive'
    mimeType = 'audio/webm'
    ondataavailable: ((e: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(_stream: MediaStream) {
      opts.onRecorderCreated?.(this)
    }
    start(): void {
      if (opts.startError) throw opts.startError
      this.state = 'recording'
      const size = opts.blobSize ?? 32
      if (size > 0) {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(size)], { type: 'audio/webm' }) })
      } else {
        this.ondataavailable?.({ data: new Blob([], { type: 'audio/webm' }) })
      }
    }
    stop(): void {
      this.state = 'inactive'
      if (opts.stopError) {
        this.onerror?.()
      } else {
        this.onstop?.()
      }
    }
  }

  class FakeAudioContext {
    state = opts.closeState ?? 'running'
    async decodeAudioData(_buf: ArrayBuffer): Promise<AudioBuffer> {
      await opts.beforeDecode?.()
      return { duration: 0.05 } as never as AudioBuffer
    }
    close = closeCtx
  }

  class FakeOfflineAudioContext {
    destination = {}
    constructor(public channels: number, public length: number, public sampleRate: number) {}
    createBufferSource() {
      return { buffer: null as AudioBuffer | null, connect: vi.fn(), start: vi.fn() }
    }
    async startRendering(): Promise<AudioBuffer> {
      await opts.beforeRender?.()
      return {
        getChannelData: () => new Float32Array([0.5, -0.5, 1.5, -1.5, 0]),
      } as never as AudioBuffer
    }
  }

  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true })
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: vi.fn(async () => fakeStream) },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'MediaRecorder', { value: FakeMediaRecorder, configurable: true })
  Object.defineProperty(globalThis, 'AudioContext', { value: FakeAudioContext, configurable: true })
  Object.defineProperty(globalThis, 'OfflineAudioContext', { value: FakeOfflineAudioContext, configurable: true })

  return { stopTrack, closeCtx, fakeStream }
}

describe('assist-voice-audio WAV encoding and Web Audio recorder', () => {
  it('encodes canonical 16 kHz mono PCM16 WAV validated by validateWave and base64 chunks', () => {
    const samples = new Float32Array(10_000)
    samples[0] = 2.0
    samples[1] = -2.0
    samples[2] = 0.25
    const wav = encodeMono16kWav(samples)
    expect(validateWave(wav, 60)).toBeCloseTo(10_000 / 16_000, 4)

    const b64 = encodeWavToBase64(wav)
    const roundTrip = Buffer.from(b64, 'base64')
    expect(roundTrip.toString('base64')).toBe(b64)
    expect(roundTrip.length).toBe(wav.length)
  })

  it('rejects insecure context, unavailable media APIs, and permission denials cleanly', async () => {
    Object.defineProperty(globalThis, 'isSecureContext', { value: false, configurable: true })
    await expect(createAssistVoiceRecorder().start()).rejects.toMatchObject({ kind: 'insecure' })

    Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true })
    await expect(createAssistVoiceRecorder().start()).rejects.toMatchObject({ kind: 'unavailable' })

    installFakeAudioGlobals()
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError') }) },
      configurable: true,
    })
    await expect(createAssistVoiceRecorder().start()).rejects.toMatchObject({ kind: 'permission' })

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => { throw new DOMException('denied', 'PermissionDeniedError') }) },
      configurable: true,
    })
    await expect(createAssistVoiceRecorder().start()).rejects.toMatchObject({ kind: 'permission' })

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => { throw new Error('device busy') }) },
      configurable: true,
    })
    await expect(createAssistVoiceRecorder().start()).rejects.toThrow('device busy')
  })

  it('captures, resamples, encodes base64 WAV, and releases tracks on stop', async () => {
    const { stopTrack, closeCtx } = installFakeAudioGlobals()
    const rec = createAssistVoiceRecorder()
    await rec.start()
    const b64 = await rec.stop(60)
    const wav = Buffer.from(b64, 'base64')
    expect(validateWave(wav, 60)).toBeGreaterThan(0)
    expect(stopTrack).toHaveBeenCalled()
    expect(closeCtx).toHaveBeenCalledTimes(1)
    /* Idempotent second cancel reuses release promise. */
    await rec.cancel()
    expect(closeCtx).toHaveBeenCalledTimes(1)
  })

  it('handles start error, runtime recorder error, empty audio, stop error, and mid-stage cancellations', async () => {
    /* 1. Synchronous MediaRecorder.start() error disposes resources. */
    installFakeAudioGlobals({ startError: new Error('start boom') })
    await expect(createAssistVoiceRecorder().start()).rejects.toThrow('start boom')

    /* 2. Mid-permission cancel stops newly granted tracks immediately. */
    const stopLateTrack = vi.fn()
    let resolvePerm!: (s: MediaStream) => void
    installFakeAudioGlobals()
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: () => new Promise<MediaStream>((r) => { resolvePerm = r }) },
      configurable: true,
    })
    const recPerm = createAssistVoiceRecorder()
    const startP = recPerm.start()
    await recPerm.cancel()
    resolvePerm({ getTracks: () => [{ stop: stopLateTrack }] } as never as MediaStream)
    await expect(startP).rejects.toMatchObject({ kind: 'cancelled' })
    expect(stopLateTrack).toHaveBeenCalledTimes(1)

    /* 3. Runtime recorder error fires callback once, ignores after cancel, and swallows close rejections. */
    let capturedRec: { onerror: (() => void) | null } | undefined
    const { closeCtx: rejectClose } = installFakeAudioGlobals({ onRecorderCreated: (r) => { capturedRec = r } })
    rejectClose.mockRejectedValueOnce(new Error('close failed'))
    const onErr = vi.fn()
    const recErr = createAssistVoiceRecorder()
    await recErr.start(onErr)
    capturedRec?.onerror?.()
    capturedRec?.onerror?.()
    await Promise.resolve()
    expect(onErr).toHaveBeenCalledTimes(1)
    expect(onErr.mock.calls[0]?.[0]).toBeInstanceOf(AssistVoiceRecordError)

    /* 4. Stop when not recording, empty blob, and recorder.onerror during stop. */
    await expect(createAssistVoiceRecorder().stop(60)).rejects.toMatchObject({ kind: 'empty' })

    installFakeAudioGlobals({ blobSize: 0, closeState: 'closed' })
    const recEmpty = createAssistVoiceRecorder()
    await recEmpty.start()
    await expect(recEmpty.stop(60)).rejects.toMatchObject({ kind: 'empty' })

    installFakeAudioGlobals({ stopError: true })
    const recStopErr = createAssistVoiceRecorder()
    await recStopErr.start()
    await expect(recStopErr.stop(60)).rejects.toMatchObject({ kind: 'empty' })

    /* 5. Cancel during stop (before decode, during decode, during offline render). */
    const recMid = createAssistVoiceRecorder()
    installFakeAudioGlobals({
      beforeDecode: async () => { await recMid.cancel() },
    })
    await recMid.start()
    await expect(recMid.stop(60)).rejects.toMatchObject({ kind: 'cancelled' })

    const recRender = createAssistVoiceRecorder()
    installFakeAudioGlobals({
      beforeRender: async () => { await recRender.cancel() },
    })
    await recRender.start()
    await expect(recRender.stop(60)).rejects.toMatchObject({ kind: 'cancelled' })

    let stopTrigger!: { onstop: (() => void) | null; stop: () => void }
    installFakeAudioGlobals({
      onRecorderCreated: (r) => {
        stopTrigger = r
        const origStop = r.stop.bind(r)
        r.stop = () => {
          r.state = 'inactive'
          void recBeforeBlob.cancel().then(() => origStop())
        }
      },
    })
    const recBeforeBlob = createAssistVoiceRecorder()
    await recBeforeBlob.start()
    expect(stopTrigger).toBeDefined()
    await expect(recBeforeBlob.stop(60)).rejects.toMatchObject({ kind: 'cancelled' })
  })
})

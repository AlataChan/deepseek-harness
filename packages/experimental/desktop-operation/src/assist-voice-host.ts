/**
 * Coexistence-safe local SenseVoice speech controller for Octopus Desktop Assistance.
 * Delegates to `ctx.get('speechToText')` (`sensevoice-local`) whenever the optional
 * `voice-input-bundle` is enabled on the Host, and otherwise lazily manages a single
 * plugin-scoped {@link SenseVoiceWorker} sharing `<dshHome>/speech-to-text/sensevoice`
 * and `ctx.subprocess` without double-registering global speech services.
 * Never persists raw audio to disk, SQLite, or attachments; zeroes PCM buffers on settlement.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-voice-host
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SpeechPreparationOptions,
  SpeechPreparationState,
  SpeechProviderId,
  SpeechProviderView,
  SpeechSnapshot,
  SpeechSpec,
  Transcript,
} from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'
import {
  Config as SenseVoiceConfig,
  SenseVoiceWorker,
} from '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'
import type { DesktopAssistPolicyConfig } from './assist-config.ts'
import type {
  DesktopAssistSimpleActionResult,
  DesktopAssistTranscribeAudioInput,
  DesktopAssistTranscribeAudioResult,
  DesktopAssistVoiceStatus,
} from './assist-remote-types.ts'

/** Default SenseVoice local provider identifier shared with `voice-input-bundle`. */
export const SENSEVOICE_LOCAL_PROVIDER_ID = 'sensevoice-local' as SpeechProviderId

/** Minimal subset of Host `ctx.speechToText` used for coexistence delegation. */
export interface SharedSpeechRegistryLike {
  snapshot(): SpeechSnapshot
  prepare(providerId: SpeechProviderId, options?: SpeechPreparationOptions): void
  cancelPreparation(providerId: SpeechProviderId): Promise<void>
  resolve(request: { readonly audio: Uint8Array; readonly providerId?: SpeechProviderId; readonly language?: string }): SpeechSpec
  transcribe(spec: SpeechSpec, signal: AbortSignal): Promise<Transcript>
}

/** Minimal subset of a plugin-scoped SenseVoice worker used for offline local recognition. */
export interface ScopedSenseVoiceWorkerLike {
  readonly downloadSources: readonly string[]
  snapshot(): SpeechPreparationState
  inspect(): void
  prepare(options?: SpeechPreparationOptions): void
  cancel(): Promise<void>
  transcribe(input: { readonly audio: Uint8Array; readonly language: string }, signal: AbortSignal): Promise<Transcript>
  dispose(): Promise<void>
}

/** Injectable dependencies for {@link DesktopAssistVoiceController}. */
export interface DesktopAssistVoiceControllerDeps {
  readonly policy: DesktopAssistPolicyConfig
  readonly getContext: () => Context | undefined
  readonly dshHome: () => string
  readonly createScopedWorker?: (ctx: Context, dataRoot: string) => ScopedSenseVoiceWorkerLike
}

function projectPreparationToVoiceStatus(
  policy: DesktopAssistPolicyConfig,
  providerSource: 'shared-speech-service' | 'scoped-sensevoice',
  preparation: SpeechPreparationState,
  downloadSources: readonly string[],
): DesktopAssistVoiceStatus {
  const base: DesktopAssistVoiceStatus = {
    voiceInputEnabled: true,
    globalPttHotkeyEnabled: policy.globalPttHotkeyEnabled,
    maxPttDurationMs: policy.maxPttDurationMs,
    providerSource,
    phase: preparation.phase,
    downloadSources,
  }
  if (preparation.phase === 'downloading') {
    return {
      ...base,
      activeResource: preparation.resource,
      completedBytes: preparation.completedBytes,
      ...(preparation.totalBytes === undefined ? {} : { totalBytes: preparation.totalBytes }),
    }
  }
  if (preparation.phase === 'failed') {
    return {
      ...base,
      errorMessage: preparation.message,
    }
  }
  return base
}

function defaultCreateScopedWorker(
  ctx: Context,
  dataRoot: string,
  policy: DesktopAssistPolicyConfig,
): ScopedSenseVoiceWorkerLike {
  const maxAudioBytes = Math.max(
    4 * 1024 * 1024,
    44 + Math.ceil(policy.maxPttDurationMs / 1000) * 32_000,
  )
  const config = SenseVoiceConfig({
    dataRoot,
    maxAudioBytes,
    inferenceTimeoutMs: policy.barTranscribeTimeoutMs,
  })
  return new SenseVoiceWorker(ctx, config)
}

function readSharedSpeechRegistry(ctx: Context | undefined): SharedSpeechRegistryLike | undefined {
  if (ctx === undefined) return undefined
  const raw: unknown = Reflect.apply(ctx.get, ctx, ['speechToText'])
  if (typeof raw !== 'object' || raw === null) return undefined
  const candidate = raw as Partial<SharedSpeechRegistryLike>
  if (
    typeof candidate.snapshot !== 'function'
    || typeof candidate.prepare !== 'function'
    || typeof candidate.cancelPreparation !== 'function'
    || typeof candidate.resolve !== 'function'
    || typeof candidate.transcribe !== 'function'
  ) {
    return undefined
  }
  return candidate as SharedSpeechRegistryLike
}

function hasSubprocessService(ctx: Context): boolean {
  const raw: unknown = Reflect.apply(ctx.get, ctx, ['subprocess'])
  return typeof raw === 'object' && raw !== null
}

/**
 * Host-owned local speech readiness, download preparation, cancellation, and
 * in-memory WAV transcription controller for Desktop Assistance.
 */
export class DesktopAssistVoiceController {
  private scopedWorker: ScopedSenseVoiceWorkerLike | undefined
  private disposed = false

  /**
   * @param deps - Sealed policy, Host Cordis context accessor, home directory, and optional worker factory.
   */
  constructor(private readonly deps: DesktopAssistVoiceControllerDeps) {}

  private findSharedSenseVoice(): {
    readonly registry: SharedSpeechRegistryLike
    readonly view: SpeechProviderView
  } | undefined {
    const registry = readSharedSpeechRegistry(this.deps.getContext())
    if (registry === undefined) return undefined
    const snap = registry.snapshot()
    const view = snap.providers.find(p => p.id === SENSEVOICE_LOCAL_PROVIDER_ID)
    return view === undefined ? undefined : { registry, view }
  }

  private ensureScopedWorker(): ScopedSenseVoiceWorkerLike | undefined {
    if (this.disposed) return undefined
    if (this.scopedWorker !== undefined) return this.scopedWorker
    const ctx = this.deps.getContext()
    if (ctx === undefined) return undefined
    const dataRoot = join(this.deps.dshHome(), 'speech-to-text', 'sensevoice')
    if (this.deps.createScopedWorker !== undefined) {
      const worker = this.deps.createScopedWorker(ctx, dataRoot)
      this.scopedWorker = worker
      worker.inspect()
      return worker
    }
    if (!hasSubprocessService(ctx)) return undefined
    const worker = defaultCreateScopedWorker(ctx, dataRoot, this.deps.policy)
    this.scopedWorker = worker
    worker.inspect()
    return worker
  }

  /**
   * Read local SenseVoice readiness and download progress without triggering model downloads.
   * Returns `phase: 'disabled'` immediately when `voiceInputEnabled` is `false`.
   * @returns Structured {@link DesktopAssistVoiceStatus}.
   */
  getStatus(): DesktopAssistVoiceStatus {
    const { policy } = this.deps
    if (!policy.voiceInputEnabled) {
      return {
        voiceInputEnabled: false,
        globalPttHotkeyEnabled: false,
        maxPttDurationMs: policy.maxPttDurationMs,
        providerSource: 'unavailable',
        phase: 'disabled',
        downloadSources: [],
      }
    }

    const shared = this.findSharedSenseVoice()
    if (shared !== undefined) {
      return projectPreparationToVoiceStatus(
        policy,
        'shared-speech-service',
        shared.view.preparation,
        shared.view.downloadSources ?? [],
      )
    }

    const scoped = this.ensureScopedWorker()
    if (scoped !== undefined) {
      return projectPreparationToVoiceStatus(
        policy,
        'scoped-sensevoice',
        scoped.snapshot(),
        scoped.downloadSources,
      )
    }

    return {
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: policy.globalPttHotkeyEnabled,
      maxPttDurationMs: policy.maxPttDurationMs,
      providerSource: 'unavailable',
      phase: 'unavailable',
      downloadSources: [],
    }
  }

  /**
   * Start or join one Host-owned local SenseVoice download/preparation task.
   * @param input - Optional explicit advertised download mirror origin (`HF-Mirror` or `Hugging Face`).
   * @returns Whether preparation started cleanly.
   */
  prepareModel(input: { readonly downloadSource?: string | undefined }): DesktopAssistSimpleActionResult {
    if (!this.deps.policy.voiceInputEnabled) {
      return { ok: false, detail: 'VOICE_DISABLED' }
    }
    const options: SpeechPreparationOptions = input.downloadSource === undefined
      ? {}
      : { downloadSource: input.downloadSource }
    try {
      const shared = this.findSharedSenseVoice()
      if (shared !== undefined) {
        shared.registry.prepare(SENSEVOICE_LOCAL_PROVIDER_ID, options)
        return { ok: true, detail: 'shared-speech-service' }
      }
      const scoped = this.ensureScopedWorker()
      if (scoped === undefined) {
        return { ok: false, detail: 'VOICE_UNAVAILABLE' }
      }
      scoped.prepare(options)
      return { ok: true, detail: 'scoped-sensevoice' }
    } catch (error: unknown) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Cancel any in-flight local SenseVoice model preparation.
   * @returns Whether cancellation settled cleanly.
   */
  async cancelPreparation(): Promise<DesktopAssistSimpleActionResult> {
    if (!this.deps.policy.voiceInputEnabled) {
      return { ok: false, detail: 'VOICE_DISABLED' }
    }
    try {
      const shared = this.findSharedSenseVoice()
      if (shared !== undefined) {
        await shared.registry.cancelPreparation(SENSEVOICE_LOCAL_PROVIDER_ID)
        return { ok: true, detail: 'cancelled' }
      }
      if (this.scopedWorker !== undefined) {
        await this.scopedWorker.cancel()
        return { ok: true, detail: 'cancelled' }
      }
      return { ok: true, detail: 'idle' }
    } catch (error: unknown) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Validate and transcribe one canonical 16 kHz mono PCM16 WAV buffer in memory,
   * bounded by `barTranscribeTimeoutMs`, and zero the raw audio bytes before returning.
   * @param input - Base64-encoded canonical WAV and optional language hint.
   * @param signal - Caller cancellation signal.
   * @returns Recognized plain text and duration metrics, or a typed refusal code.
   */
  async transcribeAudio(
    input: DesktopAssistTranscribeAudioInput,
    signal: AbortSignal,
  ): Promise<DesktopAssistTranscribeAudioResult> {
    const { policy } = this.deps
    if (!policy.voiceInputEnabled) {
      return { ok: false, code: 'VOICE_DISABLED', reason: 'Voice input is disabled by sealed policy' }
    }
    if (signal.aborted) {
      return { ok: false, code: 'CANCELLED', reason: 'Transcription cancelled' }
    }

    const encoded = input.audioBase64
    const maxSeconds = policy.maxPttDurationMs / 1000
    const maxWaveBytes = 44 + Math.ceil(maxSeconds) * 32_000
    if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > Math.ceil(maxWaveBytes / 3) * 4) {
      return { ok: false, code: 'INVALID_AUDIO', reason: 'Audio is empty or exceeds the maximum Push-to-Talk byte limit' }
    }

    const audio = Buffer.from(encoded, 'base64')
    try {
      if (audio.toString('base64') !== encoded) {
        return { ok: false, code: 'INVALID_AUDIO', reason: 'Audio must use canonical base64 encoding' }
      }
      try {
        validateWave(audio, maxSeconds)
      } catch (waveErr: unknown) {
        return {
          ok: false,
          code: 'INVALID_AUDIO',
          reason: (waveErr as Error).message,
        }
      }

      const language = input.language?.trim() || 'auto'
      const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(policy.barTranscribeTimeoutMs)])

      const shared = this.findSharedSenseVoice()
      if (shared !== undefined) {
        const spec = shared.registry.resolve({
          audio,
          providerId: SENSEVOICE_LOCAL_PROVIDER_ID,
          language,
        })
        const transcript = await shared.registry.transcribe(spec, boundedSignal)
        return {
          ok: true,
          text: transcript.text.trim(),
          audioSeconds: transcript.audioSeconds,
          inferenceSeconds: transcript.inferenceSeconds,
        }
      }

      const scoped = this.ensureScopedWorker()
      if (scoped === undefined) {
        return { ok: false, code: 'VOICE_UNAVAILABLE', reason: 'Local SenseVoice service is unavailable' }
      }
      const transcript = await scoped.transcribe({ audio, language }, boundedSignal)
      return {
        ok: true,
        text: transcript.text.trim(),
        audioSeconds: transcript.audioSeconds,
        inferenceSeconds: transcript.inferenceSeconds,
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        return { ok: false, code: 'CANCELLED', reason: 'Transcription cancelled' }
      }
      return {
        ok: false,
        code: 'TRANSCRIPTION_FAILED',
        reason: error instanceof Error ? error.message : String(error),
      }
    } finally {
      /* Zero volatile PCM audio bytes immediately after settlement; never persist audio. */
      audio.fill(0)
    }
  }

  /**
   * Join and tear down any plugin-scoped SenseVoice worker during plugin disposal.
   * Never disposes a shared `ctx.speechToText` service owned by `voice-input-bundle`.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const worker = this.scopedWorker
    this.scopedWorker = undefined
    if (worker !== undefined) {
      await worker.dispose()
    }
  }
}

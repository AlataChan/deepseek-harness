/**
 * Stage P2a unit & coverage tests:
 * - Stage P2 sealed policy config validation & ceiling intersection (co-gating `uiActionsEnabled`
 *   on `multiTurnEnabled`, row/tab identifier-only rules, wildcard rejection, menu-role refusal)
 * - Coexistence-safe `DesktopAssistVoiceController` (disabled, shared `ctx.speechToText` when
 *   `voice-input-bundle` is enabled, scoped `SenseVoiceWorker`, unavailable subprocess, WAV
 *   validation, cancellation/errors, PCM zeroing, and disposal isolation)
 * - `DesktopAssistService` voice methods, `microphone` System Settings pane, and probe parsing.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SpeechProviderId, SpeechSnapshot, SpeechSpec } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ASSIST_POLICY_CONFIG,
  deriveVerifiedRoute,
  intersectAssistPolicyWithSealedCeiling,
  resolveAssistPolicyConfig,
  type UiActionAllowlistEntry,
} from '../src/assist-config.ts'
import { DesktopAssistService, type DesktopAssistHostOps } from '../src/assist-host.ts'
import {
  DesktopAssistVoiceController,
  SENSEVOICE_LOCAL_PROVIDER_ID,
  type ScopedSenseVoiceWorkerLike,
  type SharedSpeechRegistryLike,
} from '../src/assist-voice-host.ts'
import { posixFsTeardownOps } from '../src/assist-teardown.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-assist-voice-p2a-'))
  tempDirs.push(dir)
  return dir
}

function makeCanonicalWavBase64(sampleCount = 160): string {
  const bytes = new Uint8Array(44 + sampleCount * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (off: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) bytes[off + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, sampleCount * 2, true)
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(44 + i * 2, 1_234, true)
  }
  return Buffer.from(bytes).toString('base64')
}

const VALID_BUTTON_RULE: UiActionAllowlistEntry = {
  bundleId: 'com.apple.Notes',
  signingTeam: 'APPLE',
  minVersion: '4.0',
  maxVersion: '9.9',
  action: 'press',
  controlRole: 'AXButton',
  expectedEffect: 'target-control-appeared',
  expectedTargetIdentifier: 'note-body-area',
  match: { controlIdentifier: 'new-note-btn', exactStaticLabels: ['New Note', '新建备忘录'] },
}

const VALID_CHECKBOX_RULE: UiActionAllowlistEntry = {
  bundleId: 'com.apple.Notes',
  signingTeam: 'APPLE',
  minVersion: '4.0',
  maxVersion: '9.9',
  action: 'toggle',
  controlRole: 'AXCheckBox',
  match: { exactStaticLabels: ['Checklist'] },
}

const VALID_ROW_RULE: UiActionAllowlistEntry = {
  bundleId: 'com.apple.Notes',
  signingTeam: 'APPLE',
  minVersion: '4.0',
  maxVersion: '9.9',
  action: 'select',
  controlRole: 'AXRow',
  match: { controlIdentifier: 'sidebar-notes-folder' },
}

describe('Stage P2 sealed policy config validation and ceiling intersection', () => {
  it('keeps all P2 capabilities off by default in DEFAULT_ASSIST_POLICY_CONFIG', () => {
    expect(DEFAULT_ASSIST_POLICY_CONFIG.voiceInputEnabled).toBe(false)
    expect(DEFAULT_ASSIST_POLICY_CONFIG.globalPttHotkeyEnabled).toBe(false)
    expect(DEFAULT_ASSIST_POLICY_CONFIG.spokenFeedbackEnabled).toBe(false)
    expect(DEFAULT_ASSIST_POLICY_CONFIG.multiTurnEnabled).toBe(false)
    expect(DEFAULT_ASSIST_POLICY_CONFIG.uiActionsEnabled).toBe(false)
    expect(DEFAULT_ASSIST_POLICY_CONFIG.uiActionAllowlist).toEqual([])
    expect(DEFAULT_ASSIST_POLICY_CONFIG.barTranscribeTimeoutMs).toBe(15_000)
  })

  it('validates positive uiActionAllowlist rules and rejects wildcards, menu roles, and row/tab labels', () => {
    const valid = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      spokenFeedbackEnabled: true,
      editAllowlist: [{
        bundleId: 'com.apple.Notes',
        signingTeam: 'APPLE',
        minVersion: '4.0',
        maxVersion: '9.9',
        controlRole: 'AXTextArea',
      }],
      uiActionAllowlist: [
        VALID_BUTTON_RULE,
        VALID_CHECKBOX_RULE,
        VALID_ROW_RULE,
        {
          bundleId: 'com.kingsoft.wpsoffice.mac',
          signingTeam: 'YK4WKE5WAM',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXMenuItem',
          expectedEffect: 'in-scope-window-opened',
          match: { exactStaticLabels: ['Slide Show > Play', '幻灯片放映 > 播放'] },
        },
      ],
    })
    expect(valid.uiActionsEnabled).toBe(true)
    expect(valid.uiActionAllowlist).toHaveLength(4)

    /* uiActionsEnabled requires multiTurnEnabled, editEnabled, and non-empty uiActionAllowlist. */
    expect(() => resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      multiTurnEnabled: false,
      uiActionsEnabled: true,
      editAllowlist: valid.editAllowlist,
      uiActionAllowlist: [VALID_BUTTON_RULE],
    })).toThrow(/multiTurnEnabled/)

    expect(() => resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: false,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      uiActionAllowlist: [VALID_BUTTON_RULE],
    })).toThrow(/editEnabled/)

    expect(() => resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      editAllowlist: valid.editAllowlist,
      uiActionAllowlist: [],
    })).toThrow(/uiActionAllowlist/)

    /* Reject wildcard bundleId, controlIdentifier, expectedTargetIdentifier, and missing match. */
    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, bundleId: '*' }],
    })).toThrow(/wildcards/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, match: { controlIdentifier: 'btn-*' } }],
    })).toThrow(/wildcards/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, expectedTargetIdentifier: '*' }],
    })).toThrow(/expectedTargetIdentifier/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, expectedEffect: undefined }],
    })).toThrow(/expectedEffect/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, match: {} }],
    })).toThrow(/controlIdentifier or exactStaticLabels/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, match: { exactStaticLabels: ['   '] } }],
    })).toThrow(/non-empty strings/)

    /* Reject AXPopUpButton / AXMenuButton, wrong toggle/select roles, and row/tab exactStaticLabels. */
    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_BUTTON_RULE, controlRole: 'AXPopUpButton' as never }],
    })).toThrow(/does not admit role/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_CHECKBOX_RULE, controlRole: 'AXButton' }],
    })).toThrow(/admits only AXCheckBox/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_ROW_RULE, controlRole: 'AXButton' }],
    })).toThrow(/select action does not admit role/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{ ...VALID_ROW_RULE, action: 'drag' as never }],
    })).toThrow(/unsupported uiActionAllowlist action/)

    expect(() => resolveAssistPolicyConfig({
      uiActionAllowlist: [{
        ...VALID_ROW_RULE,
        match: { controlIdentifier: 'sidebar-notes-folder', exactStaticLabels: ['Private Note Title'] },
      }],
    })).toThrow(/forbids exactStaticLabels/)

    expect(() => resolveAssistPolicyConfig({
      barTranscribeTimeoutMs: 500,
    })).toThrow(/between 1000 and 60000/)

    expect(() => resolveAssistPolicyConfig({
      voiceInputEnabled: 'yes' as never,
    })).toThrow(/must be booleans/)
  })

  it('intersects P2 flags and timers strictly downward and blocks widening in deriveVerifiedRoute', () => {
    const ceiling = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      spokenFeedbackEnabled: true,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      editAllowlist: [{
        bundleId: 'com.apple.Notes',
        signingTeam: 'APPLE',
        minVersion: '4.0',
        maxVersion: '9.9',
        controlRole: 'AXTextArea',
      }],
      uiActionAllowlist: [VALID_BUTTON_RULE, VALID_CHECKBOX_RULE],
      barTranscribeTimeoutMs: 15_000,
    })

    /* Disabling multiTurnEnabled clamps uiActionsEnabled to false automatically. */
    const singleTurn = intersectAssistPolicyWithSealedCeiling(ceiling, {
      multiTurnEnabled: false,
      uiActionsEnabled: true,
      barTranscribeTimeoutMs: 10_000,
      uiActionAllowlist: [VALID_BUTTON_RULE],
    })
    expect(singleTurn.multiTurnEnabled).toBe(false)
    expect(singleTurn.uiActionsEnabled).toBe(false)
    expect(singleTurn.barTranscribeTimeoutMs).toBe(10_000)
    expect(singleTurn.uiActionAllowlist).toHaveLength(1)

    /* Disabling voiceInputEnabled clamps globalPttHotkeyEnabled to false. */
    const noVoice = intersectAssistPolicyWithSealedCeiling(ceiling, { voiceInputEnabled: false })
    expect(noVoice.voiceInputEnabled).toBe(false)
    expect(noVoice.globalPttHotkeyEnabled).toBe(false)

    /* Untrusted selectors cannot widen P2 flags or uiActionAllowlist. */
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { voiceInputEnabled: true })).toThrow(/voiceInputEnabled/)
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { globalPttHotkeyEnabled: true })).toThrow(/globalPttHotkeyEnabled/)
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { spokenFeedbackEnabled: true })).toThrow(/spokenFeedbackEnabled/)
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { multiTurnEnabled: true })).toThrow(/multiTurnEnabled/)
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { uiActionsEnabled: true })).toThrow(/uiActionsEnabled/)
    expect(() => deriveVerifiedRoute(DEFAULT_ASSIST_POLICY_CONFIG, { uiActionAllowlist: [VALID_BUTTON_RULE] })).toThrow(/uiActionAllowlist/)
  })
})

describe('DesktopAssistVoiceController coexistence and zero-persistence guarantees', () => {
  const voicePolicy = resolveAssistPolicyConfig({
    voiceInputEnabled: true,
    globalPttHotkeyEnabled: true,
    maxPttDurationMs: 5_000,
    barTranscribeTimeoutMs: 5_000,
  })

  it('fails closed with zero worker creation when voiceInputEnabled is false', async () => {
    const createScopedWorker = vi.fn()
    const ctrl = new DesktopAssistVoiceController({
      policy: DEFAULT_ASSIST_POLICY_CONFIG,
      getContext: () => undefined,
      dshHome: makeTempDir,
      createScopedWorker,
    })

    expect(ctrl.getStatus()).toEqual({
      voiceInputEnabled: false,
      globalPttHotkeyEnabled: false,
      maxPttDurationMs: 60_000,
      providerSource: 'unavailable',
      phase: 'disabled',
      downloadSources: [],
    })
    expect(ctrl.prepareModel({})).toEqual({ ok: false, detail: 'VOICE_DISABLED' })
    expect(await ctrl.cancelPreparation()).toEqual({ ok: false, detail: 'VOICE_DISABLED' })
    expect(await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, new AbortController().signal)).toEqual({
      ok: false,
      code: 'VOICE_DISABLED',
      reason: 'Voice input is disabled by sealed policy',
    })
    expect(createScopedWorker).not.toHaveBeenCalled()
    await ctrl.dispose()
  })

  it('delegates to shared ctx.speechToText when voice-input-bundle is active without spawning a second worker', async () => {
    let observedAudioRef: Uint8Array | undefined
    const sharedSnapshot: SpeechSnapshot = {
      providers: [{
        id: SENSEVOICE_LOCAL_PROVIDER_ID,
        name: 'SenseVoiceSmall (INT8)',
        location: 'host-local',
        languages: ['auto', 'zh', 'en'],
        downloadSources: ['https://huggingface.co', 'https://hf-mirror.com'],
        preparation: {
          phase: 'downloading',
          resource: 'model.int8.onnx',
          completedBytes: 1_048_576,
          totalBytes: 2_097_152,
        },
      }],
      selection: { providerId: SENSEVOICE_LOCAL_PROVIDER_ID, language: 'auto' },
    }

    const sharedRegistry: SharedSpeechRegistryLike = {
      snapshot: vi.fn(() => sharedSnapshot),
      prepare: vi.fn(),
      cancelPreparation: vi.fn(async () => {}),
      resolve: vi.fn((req): SpeechSpec => ({
        audio: req.audio,
        language: req.language ?? 'auto',
        provider: {
          info: sharedSnapshot.providers[0]!,
          transcribe: vi.fn(),
        },
      })),
      transcribe: vi.fn(async (spec) => {
        observedAudioRef = spec.audio
        /* Verify non-zero audio arrived before finally zeroes it. */
        expect(spec.audio[44]).not.toBe(0)
        return { text: '  打开备忘录写周报  ', audioSeconds: 1.1, inferenceSeconds: 0.2 }
      }),
    }
    const fakeCtx = {
      get: (key: string) => (key === 'speechToText' ? sharedRegistry : undefined),
    } as never as Context
    const createScopedWorker = vi.fn()

    const ctrl = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => fakeCtx,
      dshHome: makeTempDir,
      createScopedWorker,
    })

    expect(ctrl.getStatus()).toEqual({
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      maxPttDurationMs: 5_000,
      providerSource: 'shared-speech-service',
      phase: 'downloading',
      downloadSources: ['https://huggingface.co', 'https://hf-mirror.com'],
      activeResource: 'model.int8.onnx',
      completedBytes: 1_048_576,
      totalBytes: 2_097_152,
    })

    expect(ctrl.prepareModel({ downloadSource: 'https://hf-mirror.com' })).toEqual({
      ok: true,
      detail: 'shared-speech-service',
    })
    expect(sharedRegistry.prepare).toHaveBeenCalledWith(
      SENSEVOICE_LOCAL_PROVIDER_ID,
      { downloadSource: 'https://hf-mirror.com' },
    )
    expect(await ctrl.cancelPreparation()).toEqual({ ok: true, detail: 'cancelled' })

    const res = await ctrl.transcribeAudio(
      { audioBase64: makeCanonicalWavBase64(), language: 'zh' },
      new AbortController().signal,
    )
    expect(res).toEqual({
      ok: true,
      text: '打开备忘录写周报',
      audioSeconds: 1.1,
      inferenceSeconds: 0.2,
    })
    /* Volatile PCM buffer MUST be zeroed immediately after transcription settles. */
    expect(observedAudioRef).toBeDefined()
    expect(observedAudioRef?.every(b => b === 0)).toBe(true)
    expect(createScopedWorker).not.toHaveBeenCalled()
    await ctrl.dispose()
  })

  it('uses a plugin-scoped SenseVoiceWorker when voice-input-bundle is absent and validates all error paths', async () => {
    const dshHome = makeTempDir()
    let workerState: ReturnType<ScopedSenseVoiceWorkerLike['snapshot']> = {
      phase: 'failed',
      message: 'mirror unreachable',
    }
    const scopedWorker: ScopedSenseVoiceWorkerLike = {
      downloadSources: ['https://hf-mirror.com', 'https://huggingface.co'],
      snapshot: vi.fn(() => workerState),
      inspect: vi.fn(),
      prepare: vi.fn(),
      cancel: vi.fn(async () => {}),
      transcribe: vi.fn(async () => ({ text: 'Draft meeting notes', audioSeconds: 0.8, inferenceSeconds: 0.1 })),
      dispose: vi.fn(async () => {}),
    }

    const fakeCtx = {
      get: (key: string) => (key === 'speechToText' ? { snapshot: () => ({ providers: [] }) } : undefined),
    } as never as Context
    const createScopedWorker = vi.fn(() => scopedWorker)

    const ctrl = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => fakeCtx,
      dshHome: () => dshHome,
      createScopedWorker,
    })

    expect(ctrl.getStatus()).toEqual({
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      maxPttDurationMs: 5_000,
      providerSource: 'scoped-sensevoice',
      phase: 'failed',
      downloadSources: ['https://hf-mirror.com', 'https://huggingface.co'],
      errorMessage: 'mirror unreachable',
    })
    expect(createScopedWorker).toHaveBeenCalledWith(fakeCtx, join(dshHome, 'speech-to-text', 'sensevoice'))
    expect(scopedWorker.inspect).toHaveBeenCalledTimes(1)

    workerState = { phase: 'ready' }
    expect(ctrl.getStatus().phase).toBe('ready')
    expect(ctrl.prepareModel({})).toEqual({ ok: true, detail: 'scoped-sensevoice' })
    expect(await ctrl.cancelPreparation()).toEqual({ ok: true, detail: 'cancelled' })

    const okRes = await ctrl.transcribeAudio(
      { audioBase64: makeCanonicalWavBase64() },
      new AbortController().signal,
    )
    expect(okRes).toEqual({
      ok: true,
      text: 'Draft meeting notes',
      audioSeconds: 0.8,
      inferenceSeconds: 0.1,
    })

    /* Reject aborted signal, empty/oversized/non-canonical base64, invalid WAV header, and over-duration WAV. */
    const aborted = new AbortController()
    aborted.abort()
    expect((await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, aborted.signal)).code).toBe('CANCELLED')
    expect((await ctrl.transcribeAudio({ audioBase64: '' }, new AbortController().signal)).code).toBe('INVALID_AUDIO')
    expect((await ctrl.transcribeAudio({ audioBase64: 'not*canonical!' }, new AbortController().signal)).code).toBe('INVALID_AUDIO')
    expect((await ctrl.transcribeAudio({
      audioBase64: Buffer.from('not-a-wav-file').toString('base64'),
    }, new AbortController().signal)).code).toBe('INVALID_AUDIO')
    /* 6 seconds exceeds 5-second maxPttDurationMs limit. */
    expect((await ctrl.transcribeAudio({
      audioBase64: makeCanonicalWavBase64(16_000 * 6),
    }, new AbortController().signal)).code).toBe('INVALID_AUDIO')

    /* Handle prepare/cancel/transcribe thrown errors cleanly. */
    vi.mocked(scopedWorker.prepare).mockImplementationOnce(() => { throw new Error('source unavailable') })
    expect(ctrl.prepareModel({ downloadSource: 'https://bad.example' })).toEqual({ ok: false, detail: 'source unavailable' })
    vi.mocked(scopedWorker.prepare).mockImplementationOnce(() => { throw 'raw-err' })
    expect(ctrl.prepareModel({})).toEqual({ ok: false, detail: 'raw-err' })

    vi.mocked(scopedWorker.cancel).mockRejectedValueOnce(new Error('cancel failed'))
    expect(await ctrl.cancelPreparation()).toEqual({ ok: false, detail: 'cancel failed' })
    vi.mocked(scopedWorker.cancel).mockRejectedValueOnce('raw-cancel')
    expect(await ctrl.cancelPreparation()).toEqual({ ok: false, detail: 'raw-cancel' })

    vi.mocked(scopedWorker.transcribe).mockRejectedValueOnce(new Error('onnx busy'))
    expect(await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, new AbortController().signal)).toEqual({
      ok: false,
      code: 'TRANSCRIPTION_FAILED',
      reason: 'onnx busy',
    })
    vi.mocked(scopedWorker.transcribe).mockRejectedValueOnce('raw-infer')
    expect(await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, new AbortController().signal)).toEqual({
      ok: false,
      code: 'TRANSCRIPTION_FAILED',
      reason: 'raw-infer',
    })

    const midAbort = new AbortController()
    vi.mocked(scopedWorker.transcribe).mockImplementationOnce(async () => {
      midAbort.abort()
      throw new Error('aborted mid-call')
    })
    expect((await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, midAbort.signal)).code).toBe('CANCELLED')

    await ctrl.dispose()
    expect(scopedWorker.dispose).toHaveBeenCalledTimes(1)
    /* After disposal, scoped worker is no longer recreated. */
    expect(ctrl.getStatus().phase).toBe('unavailable')
  })

  it('reports unavailable gracefully when neither speechToText nor subprocess is mounted on ctx, and exercises defaultCreateScopedWorker', async () => {
    /* Undefined context returns unavailable safely. */
    const noCtxCtrl = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => undefined,
      dshHome: makeTempDir,
    })
    expect(noCtxCtrl.getStatus().phase).toBe('unavailable')

    /* Real Context with subprocess constructs default SenseVoiceWorker cleanly and disposes. */
    const realHome = makeTempDir()
    const subCtx = {
      get: (k: string) => (k === 'subprocess' ? { spawn: vi.fn() } : undefined),
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    } as never as Context
    const defaultCtrl = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => subCtx,
      dshHome: () => realHome,
    })
    expect(defaultCtrl.getStatus().providerSource).toBe('scoped-sensevoice')
    await defaultCtrl.dispose()

    const emptyCtx = { get: () => undefined } as never as Context
    const ctrl = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => emptyCtx,
      dshHome: makeTempDir,
    })
    expect(ctrl.getStatus().phase).toBe('unavailable')
    expect(ctrl.prepareModel({})).toEqual({ ok: false, detail: 'VOICE_UNAVAILABLE' })
    expect(await ctrl.cancelPreparation()).toEqual({ ok: true, detail: 'idle' })
    expect((await ctrl.transcribeAudio({ audioBase64: makeCanonicalWavBase64() }, new AbortController().signal)).code).toBe('VOICE_UNAVAILABLE')

    /* Also cover shared registry without sensevoice-local, downloading without totalBytes, and invalid wave non-Error. */
    const partialRegistry: SharedSpeechRegistryLike = {
      snapshot: () => ({
        providers: [{
          id: 'other-provider' as SpeechProviderId,
          name: 'Other',
          location: 'cloud',
          languages: ['en'],
          preparation: { phase: 'ready' },
        }],
        selection: { providerId: 'other-provider' as SpeechProviderId, language: 'en' },
      }),
      prepare: vi.fn(),
      cancelPreparation: vi.fn(async () => {}),
      resolve: vi.fn() as never,
      transcribe: vi.fn(),
    }
    const ctrl2 = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => ({ get: (k: string) => (k === 'speechToText' ? partialRegistry : undefined) }) as never as Context,
      dshHome: makeTempDir,
    })
    expect(ctrl2.getStatus().phase).toBe('unavailable')

    /* Downloading without totalBytes + missing downloadSources on shared provider. */
    const noTotalRegistry: SharedSpeechRegistryLike = {
      ...partialRegistry,
      snapshot: () => ({
        providers: [{
          id: SENSEVOICE_LOCAL_PROVIDER_ID,
          name: 'SenseVoice',
          location: 'host-local',
          languages: ['auto'],
          preparation: { phase: 'downloading', resource: 'silero_vad.onnx', completedBytes: 512 },
        }],
        selection: { providerId: SENSEVOICE_LOCAL_PROVIDER_ID, language: 'auto' },
      }),
    }
    const ctrl3 = new DesktopAssistVoiceController({
      policy: voicePolicy,
      getContext: () => ({ get: (k: string) => (k === 'speechToText' ? noTotalRegistry : undefined) }) as never as Context,
      dshHome: makeTempDir,
    })
    const st = ctrl3.getStatus()
    expect(st.totalBytes).toBeUndefined()
    expect(st.downloadSources).toEqual([])
  })

  it('wires DesktopAssistService voice methods, microphone System Settings pane, and probe microphone parsing', async () => {
    const home = makeTempDir()
    const openCalls: string[][] = []
    const effectDisposers: Array<() => Promise<void> | void> = []
    const scopedWorker: ScopedSenseVoiceWorkerLike = {
      downloadSources: ['https://hf-mirror.com'],
      snapshot: () => ({ phase: 'ready' }),
      inspect: vi.fn(),
      prepare: vi.fn(),
      cancel: vi.fn(async () => {}),
      transcribe: vi.fn(async () => ({ text: 'hello world', audioSeconds: 0.5, inferenceSeconds: 0.1 })),
      dispose: vi.fn(async () => {}),
    }
    const ops: DesktopAssistHostOps = {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({}),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: {
        ...posixFsTeardownOps,
        probeProcessGroupAlive: () => false,
        inspectProcess: () => undefined,
        waitpidNoHang: () => 'echild',
        signalProcess: () => 'esrch',
        scanTokenHolders: async () => ({ complete: true, holders: [] }),
        probeSentinelEof: async () => true,
        probeFlockFree: async () => true,
      },
      verifyCarrierAncestry: () => true,
      sealedPolicy: voicePolicy,
      createScopedVoiceWorker: () => scopedWorker,
      runOpenCommand: (args) => { openCalls.push([...args]); return { status: 0 } },
      inspectResponsibleBuild: () => ({ sealedBundleDetected: true, signingMode: 'internal-adhoc' }),
      runHelperCli: () => ({
        status: 0,
        stdout: JSON.stringify({
          ok: true,
          permissions: { accessibility: true, inputMonitoring: true, screenRecording: false, microphone: 'denied' },
          windows: [],
        }),
      }),
    }
    const svc = new DesktopAssistService({}, [], ops)
    const fakeCtx = {
      agentPresets: {
        registerReservedPresetGuard: () => () => {},
        registerReadOnlyHistoryPolicy: () => () => {},
      },
      effect: (fn: () => () => Promise<void> | void) => { effectDisposers.push(fn()) },
      get: () => undefined,
    } as never as Context
    svc.mountOnContext(fakeCtx)

    const setup = svc.inspectSetup({ includeProbe: true })
    expect(setup.voiceInputEnabled).toBe(true)
    expect(setup.globalPttHotkeyEnabled).toBe(true)
    expect(setup.permissions?.microphone).toBe('denied')

    expect(svc.openPrivacySettings('microphone')).toEqual({ ok: true, detail: 'microphone' })
    expect(openCalls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']])

    expect(svc.getVoiceStatus().phase).toBe('ready')
    expect(svc.prepareVoiceModel({ downloadSource: 'https://hf-mirror.com' }).ok).toBe(true)
    expect((await svc.cancelVoicePreparation()).ok).toBe(true)
    expect((await svc.transcribeSetupAudio({ audioBase64: makeCanonicalWavBase64() }, new AbortController().signal)).text).toBe('hello world')

    for (const d of effectDisposers) await d()
    expect(scopedWorker.dispose).toHaveBeenCalledTimes(1)
  })
})

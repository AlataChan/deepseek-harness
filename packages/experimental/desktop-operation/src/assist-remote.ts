/**
 * Thin Typert RPC gateway (`desktopAssist` wire namespace) exposing untrusted
 * setup, non-prompting permission/app inspection, zero-pixel window preview,
 * System Settings navigation, active-task stop, and native Start handoff to
 * the Desktop Client UI while keeping `DesktopAssistService` policy enforcement
 * and native SwiftUI consent strictly on the Host / signed helper side.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { DesktopAssistService } from './assist-host.ts'
import type {
  DesktopAssistPrepareQuickAppResult,
  DesktopAssistPrivacyPane,
  DesktopAssistQuickAppTarget,
  DesktopAssistSetupSnapshot,
  DesktopAssistSimpleActionResult,
  DesktopAssistStartTaskInput,
  DesktopAssistStartTaskResult,
  DesktopAssistTranscribeAudioInput,
  DesktopAssistTranscribeAudioResult,
  DesktopAssistVoiceStatus,
} from './assist-remote-types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Typert Remote gateway forwarding Client setup/launch requests to `ctx.desktopAssist`. */
    desktopAssistRemote: DesktopAssistRemote
  }
}

/** Configuration binding {@link DesktopAssistRemote} to the Host {@link DesktopAssistService}. */
export interface DesktopAssistRemoteConfig {
  readonly service: DesktopAssistService
}

/**
 * Host Typert Remote namespace (`desktopAssist`) mounted alongside `ctx.desktopAssist`.
 * Performs zero startup probes or background timers; every inspection runs strictly on demand.
 */
export class DesktopAssistRemote extends TypertRemoteService {
  static inject = [] as const

  private readonly service: DesktopAssistService

  /**
   * @param ctx - Owning Host Cordis context.
   * @param config - Bound {@link DesktopAssistService} instance.
   */
  constructor(ctx: Context, config: DesktopAssistRemoteConfig) {
    super(ctx, 'desktopAssistRemote', { namespace: 'desktopAssist' })
    this.service = config.service
  }

  /**
   * Inspect platform readiness, sealed policy posture, active run status, and
   * (when `probeApps` is `true`) non-prompting macOS permissions and visible user windows.
   * @param input - Whether to invoke the short-lived non-prompting helper `--probe`.
   * @returns Structured setup snapshot.
   */
  @Remote
  getSetupSnapshot(input: { readonly probeApps: boolean }): Promise<DesktopAssistSetupSnapshot> {
    return Promise.resolve(this.service.inspectSetup({ includeProbe: input.probeApps }))
  }

  /**
   * Flash a zero-pixel local click-through outline around one running app window
   * so the user can identify windows when titles are suppressed or ambiguous.
   * @param input - Target PID, CGWindowID, and optional highlight duration in milliseconds.
   * @returns Whether the window outline preview succeeded.
   */
  @Remote
  highlightWindow(input: {
    readonly pid: number
    readonly windowId: number
    readonly durationMs?: number | undefined
  }): Promise<DesktopAssistSimpleActionResult> {
    return Promise.resolve(this.service.highlightTargetWindow(input))
  }

  /**
   * Request native macOS microphone authorization when still undetermined, or open the exact
   * macOS System Settings Privacy & Security pane for one assistance permission.
   * @param input - Closed privacy pane identifier.
   * @returns Whether authorization or the System Settings URL launch succeeded.
   */
  @Remote
  openPrivacySettings(input: {
    readonly pane: DesktopAssistPrivacyPane
  }): Promise<DesktopAssistSimpleActionResult> {
    return this.service.openOrRequestPrivacySettings(input.pane)
  }

  /**
   * Reveal the responsible sealed `.app` bundle in Finder as an accessible fallback to dragging the app icon.
   * @returns Whether Finder reveal succeeded.
   */
  @Remote
  revealResponsibleApp(): Promise<DesktopAssistSimpleActionResult> {
    return Promise.resolve(this.service.revealAppInFinder())
  }

  /**
   * Prepare a supported macOS local app (such as a fresh TextEdit draft or Apple Notes)
   * on demand without stealing foreground focus so the user can launch immediately.
   * @param input - Closed quick-prepare target identifier.
   * @returns Prepared process/window metadata or refusal detail.
   */
  @Remote
  async prepareQuickApp(input: {
    readonly target: DesktopAssistQuickAppTarget
  }): Promise<DesktopAssistPrepareQuickAppResult> {
    return await this.service.prepareQuickApp(input.target)
  }

  /**
   * Prepare one desktop assistance task and hand off to the signed native helper's
   * confirmation dialog (`NativeConfirmView`). Enforces sealed policy ceilings and returns
   * only after confirmation and worker handshake settle (or refuse).
   * @param input - Mode, task draft, verified running target app metadata, and locale.
   * @returns Structured launch outcome or refusal code.
   */
  @Remote
  async startTask(input: DesktopAssistStartTaskInput): Promise<DesktopAssistStartTaskResult> {
    return await this.service.startInteractiveTask(input)
  }

  /**
   * Immediately revoke and tear down any active desktop assistance run owned by this Host.
   * @returns Teardown outcome.
   */
  @Remote
  async stopActiveTask(): Promise<DesktopAssistSimpleActionResult> {
    return await this.service.stopActiveRun()
  }

  /**
   * Read local SenseVoice voice-input readiness and download progress without initiating downloads.
   * @returns Structured local voice readiness status.
   */
  @Remote
  getVoiceStatus(): Promise<DesktopAssistVoiceStatus> {
    return Promise.resolve(this.service.getVoiceStatus())
  }

  /**
   * Start or join one Host-owned local SenseVoice model preparation download (`HF-Mirror` or `Hugging Face`).
   * @param input - Optional advertised download source origin.
   * @returns Whether preparation started cleanly.
   */
  @Remote
  prepareVoiceModel(input: {
    readonly downloadSource?: string | undefined
  }): Promise<DesktopAssistSimpleActionResult> {
    return Promise.resolve(this.service.prepareVoiceModel(input))
  }

  /**
   * Cancel any in-flight local SenseVoice model preparation download.
   * @returns Whether cancellation settled cleanly.
   */
  @Remote
  async cancelVoicePreparation(): Promise<DesktopAssistSimpleActionResult> {
    return await this.service.cancelVoicePreparation()
  }

  /**
   * Transcribe one canonical 16 kHz mono PCM16 WAV setup-modal recording locally in memory.
   * @param input - Canonical base64 WAV payload and optional language hint.
   * @param signal - Client cancellation signal.
   * @returns Recognized plain text and measured durations, or a typed refusal code.
   */
  @Remote
  async transcribeSetupAudio(
    input: DesktopAssistTranscribeAudioInput,
    signal: AbortSignal,
  ): Promise<DesktopAssistTranscribeAudioResult> {
    return await this.service.transcribeSetupAudio(input, signal)
  }
}

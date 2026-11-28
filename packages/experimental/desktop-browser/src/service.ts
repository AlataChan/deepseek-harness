/**
 * Host service (`desktopBrowser` Remote namespace) that gates `browser-operation`
 * exclusively to macOS arm64, prepares pinned `agent-browser 0.43.0` on explicit
 * operator request, supports cancellation and retry, and exposes honest readiness states.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/service
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  Config as BrowserOperationConfigSchema,
  mountBrowserOperationHost,
  resolveConfig,
  type BrowserOperationConfig,
  type BrowserOperationRunner,
  type BrowserOperationStatus,
} from '@deepseek-ai/dsh-experimental-browser-operation'
import { isBrowserOperationPlatform, resolveTargetPlatform } from './platform.ts'
import { loadBrowserOperationPreset } from './preset.ts'
import {
  BROWSER_OPERATION_PRESET_ID,
  type BrowserPrepStage,
  type DesktopBrowserActionResult,
  type DesktopBrowserStatus,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    desktopBrowser: DesktopBrowserService
  }
}

/** Validated configuration for `@deepseek-ai/dsh-experimental-desktop-browser`. */
export interface DesktopBrowserConfig {
  /** Disable plugin activation and preset exposure without unloading. */
  readonly enabled: boolean
  /** Optional `<platform>-<arch>` override for deterministic platform-gate testing. */
  readonly platformOverride: string
  /** Forwarded configuration overrides for the underlying `browser-operation` runner. */
  readonly browserOperation: BrowserOperationConfig
}

const UNSUPPORTED_MESSAGE = '受控浏览器操作仅在 macOS arm64 启用，当前平台不支持或未开放。'

/**
 * Host Cordis service and Typert Remote namespace (`desktopBrowser`) orchestrating
 * platform-gated preset registration and lazy first-use dependency preparation.
 */
export default class DesktopBrowserService extends TypertRemoteService {
  static inject = [] as const

  static Config: z<DesktopBrowserConfig> = z.object({
    enabled: z.boolean().default(true),
    platformOverride: z.string().default(''),
    browserOperation: BrowserOperationConfigSchema.default({}),
  })

  private readonly config: DesktopBrowserConfig
  private readonly platformInfo: ReturnType<typeof resolveTargetPlatform>
  private readonly supportedPlatform: boolean
  private runner: BrowserOperationRunner | undefined
  private presetRegistered = false
  private activationError: string | undefined
  private preparePhase: 'idle' | 'checking' | 'preparing' = 'idle'
  private lastOutcome: 'none' | 'failed' | 'canceled' = 'none'
  private lastError: string | undefined
  private downloadedBytes = 0
  private totalBytes: number | undefined
  private prepareController: AbortController | undefined
  private activePrepare: Promise<DesktopBrowserActionResult> | undefined

  /**
   * Construct the `desktopBrowser` Host service on `ctx`.
   * @param ctx - Owning Host Cordis context.
   * @param config - Validated plugin configuration.
   */
  constructor(ctx: Context, config: DesktopBrowserConfig) {
    super(ctx, 'desktopBrowser')
    this.config = config
    this.platformInfo = resolveTargetPlatform(config.platformOverride)
    this.supportedPlatform = this.config.enabled
      && isBrowserOperationPlatform(this.platformInfo.platform, this.platformInfo.arch)
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => () => {
      this.prepareController?.abort()
      this.prepareController = undefined
      this.activePrepare = undefined
    }, 'desktopBrowser.abortCleanup')

    if (!this.supportedPlatform) {
      return
    }

    const required = ['browserUse', 'agents', 'agentPresets'] as const
    if (required.every(name => this.ctx.get(name) !== undefined)) {
      await this.ctx.inject([...required], depsCtx => this.activate(depsCtx))
      return
    }
    this.ctx.inject([...required], depsCtx => this.activate(depsCtx))
  }

  private async activate(depsCtx: Context): Promise<void> {
    this.activationError = undefined
    const requested = this.config.browserOperation
    const packagedArtifact = fileURLToPath(new URL('../native/agent-browser.gz', import.meta.url))
    const resolved = resolveConfig({
      ...(existsSync(packagedArtifact) && requested.binaryPath === undefined
        && requested.downloadUrl === undefined && requested.expectedBinarySha256 === undefined
        ? { bundledArtifactPath: packagedArtifact }
        : {}),
      ...requested,
    })
    const runner = mountBrowserOperationHost(depsCtx, resolved)
    this.runner = runner
    let presetDispose: (() => Promise<void>) | undefined
    try {
      const preset = await loadBrowserOperationPreset()
      presetDispose = await depsCtx.agentPresets.register(preset)
      this.presetRegistered = true
    } catch (error) {
      this.activationError = error instanceof Error ? error.message : String(error)
    }

    depsCtx.effect(() => async () => {
      await presetDispose?.()
      this.presetRegistered = false
      this.runner = undefined
    }, 'desktopBrowser.activation')
  }

  private unsupportedStatus(): DesktopBrowserStatus {
    return {
      supportedPlatform: false,
      platform: this.platformInfo.platform,
      arch: this.platformInfo.arch,
      presetAvailable: false,
      presetId: BROWSER_OPERATION_PRESET_ID,
      stage: 'unsupported',
      dependencyReady: false,
      browserReady: false,
      providerConflict: false,
      activeSessions: 0,
      downloadedBytes: 0,
      code: 'UNSUPPORTED_PLATFORM',
      message: !this.config.enabled
        ? 'Desktop browser integration is disabled by configuration.'
        : `${UNSUPPORTED_MESSAGE} (${this.platformInfo.platform}-${this.platformInfo.arch})`,
    }
  }

  private deriveStage(raw: BrowserOperationStatus): BrowserPrepStage {
    if (raw.code === 'PROVIDER_CONFLICT' || !raw.available) return 'conflict'
    if (this.preparePhase === 'checking') return 'checking'
    if (this.preparePhase === 'preparing') return 'preparing'
    if (raw.dependencyReady && raw.browserReady) return 'ready'
    if (raw.code === 'CHECKSUM_MISMATCH') return 'failed'
    if (this.lastOutcome === 'canceled') return 'canceled'
    if (this.lastOutcome === 'failed') return 'failed'
    return 'not_ready'
  }

  private async readCurrentStatus(): Promise<DesktopBrowserStatus> {
    if (!this.supportedPlatform) {
      return this.unsupportedStatus()
    }
    if (this.runner === undefined) {
      return {
        supportedPlatform: true,
        platform: this.platformInfo.platform,
        arch: this.platformInfo.arch,
        presetAvailable: this.presetRegistered,
        presetId: BROWSER_OPERATION_PRESET_ID,
        stage: this.activationError !== undefined ? 'failed' : 'not_ready',
        dependencyReady: false,
        browserReady: false,
        providerConflict: false,
        activeSessions: 0,
        downloadedBytes: 0,
        code: 'NEED_SETUP',
        message: this.activationError ?? '等待宿主浏览器运行服务初始化完成。',
      }
    }
    const raw = await this.runner.status()
    const stage = this.deriveStage(raw)
    if (stage === 'ready') {
      this.lastOutcome = 'none'
      this.lastError = undefined
    }
    const message = stage === 'failed' || stage === 'canceled'
      ? (this.lastError ?? raw.message)
      : raw.message
    return {
      supportedPlatform: true,
      platform: this.platformInfo.platform,
      arch: this.platformInfo.arch,
      presetAvailable: this.presetRegistered,
      presetId: BROWSER_OPERATION_PRESET_ID,
      stage,
      dependencyReady: raw.dependencyReady,
      browserReady: raw.browserReady,
      providerConflict: raw.code === 'PROVIDER_CONFLICT' || !raw.available,
      activeSessions: raw.activeSessions,
      downloadedBytes: this.downloadedBytes,
      ...(this.totalBytes === undefined ? {} : { totalBytes: this.totalBytes }),
      message,
      ...(raw.code === undefined ? {} : { code: raw.code }),
      ...(raw.conflictReason === undefined ? {} : { conflictReason: raw.conflictReason }),
    }
  }

  /**
   * Read current platform, preset, and dependency readiness without downloading or spawning.
   * @returns Current {@link DesktopBrowserStatus}.
   */
  @Remote
  async getStatus(): Promise<DesktopBrowserStatus> {
    return await this.readCurrentStatus()
  }

  /**
   * Trigger explicit first-use or retry preparation of pinned `agent-browser 0.43.0`.
   * Coalesces concurrent calls and never auto-runs outside explicit user action.
   * @returns Action outcome with updated {@link DesktopBrowserStatus}.
   */
  @Remote
  async prepare(): Promise<DesktopBrowserActionResult> {
    if (!this.supportedPlatform) {
      const status = this.unsupportedStatus()
      return { ok: false, status, error: status.message }
    }
    if (this.activePrepare !== undefined) {
      return await this.activePrepare
    }
    const run = this.executePrepare().finally(() => {
      if (this.activePrepare === run) {
        this.activePrepare = undefined
      }
    })
    this.activePrepare = run
    return await run
  }

  private async executePrepare(): Promise<DesktopBrowserActionResult> {
    const runner = this.runner
    if (runner === undefined) {
      const status = await this.readCurrentStatus()
      return { ok: false, status, error: status.message }
    }

    this.lastOutcome = 'none'
    this.lastError = undefined
    this.downloadedBytes = 0
    this.totalBytes = undefined
    this.preparePhase = 'checking'

    const controller = new AbortController()
    this.prepareController = controller

    try {
      const initial = await runner.status()
      if (!initial.available || initial.code === 'PROVIDER_CONFLICT') {
        this.preparePhase = 'idle'
        const status = await this.readCurrentStatus()
        return { ok: false, status, error: initial.conflictReason ?? initial.message }
      }
      if (initial.dependencyReady && initial.browserReady) {
        this.preparePhase = 'idle'
        const status = await this.readCurrentStatus()
        return { ok: true, status }
      }

      if (!initial.dependencyReady) {
        this.preparePhase = 'preparing'
        await runner.install(controller.signal, (downloaded, total) => {
          this.downloadedBytes = downloaded
          this.totalBytes = total
        })
      }

      controller.signal.throwIfAborted()
      this.preparePhase = 'idle'
      const after = await runner.status()
      if (after.dependencyReady && after.browserReady) {
        const status = await this.readCurrentStatus()
        return { ok: true, status }
      }
      this.lastOutcome = 'failed'
      this.lastError = after.message
      const status = await this.readCurrentStatus()
      return { ok: false, status, error: after.message }
    } catch (error) {
      this.preparePhase = 'idle'
      if (this.isCanceled(controller)) {
        this.lastOutcome = 'canceled'
        this.lastError = '已取消浏览器依赖准备。'
      } else {
        this.lastOutcome = 'failed'
        this.lastError = error instanceof Error ? error.message : String(error)
      }
      const status = await this.readCurrentStatus()
      return { ok: false, status, error: this.lastError }
    } finally {
      if (this.prepareController === controller) {
        this.prepareController = undefined
      }
    }
  }

  private isCanceled(controller: AbortController): boolean {
    return controller.signal.aborted || this.lastOutcome === 'canceled'
  }

  /**
   * Cancel an active dependency preparation run cleanly and preserve prior state.
   * @returns Outcome containing the honest `canceled` or idle status.
   */
  @Remote
  async cancelPrepare(): Promise<DesktopBrowserActionResult> {
    if (this.prepareController !== undefined) {
      this.lastOutcome = 'canceled'
      this.lastError = '已取消浏览器依赖准备。'
      this.prepareController.abort()
      if (this.activePrepare !== undefined) {
        return await this.activePrepare
      }
    }
    const status = await this.readCurrentStatus()
    return { ok: true, status }
  }
}

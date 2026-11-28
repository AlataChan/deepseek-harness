/**
 * Constrained Host service implementation bridging `BrowserSessionRuntime`,
 * pinned binary/browser resolution, active-write route guards, and attachment storage.
 * @module @deepseek-ai/dsh-experimental-browser-operation/runner
 */

import { randomUUID } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import {
  assertNoForbiddenOverrides,
  scrubUrlCredentials,
  validateHttpUrl,
  validateRef,
  validateSelector,
  validateTabId,
  type ResolvedBrowserOperationConfig,
} from './config.ts'
import {
  installPinnedRuntime,
  readDependencyLock,
  resolveAndVerifyPinnedBinary,
  resolveQualifiedBrowserExecutable,
  type InstallProgressCallback,
  type InstallationRecord,
} from './installer.ts'
import type { BrowserToolResult } from './presentation.ts'
import {
  BrowserOperationError,
  BrowserSessionRuntime,
  type OwnedBrowserState,
  type OwnedProcessInspection,
  type ProcessInspector,
  type RuntimeLifecycleObserver,
} from './runtime.ts'

/** Diagnostic readiness summary returned by {@link BrowserOperationService.status}. */
export interface BrowserOperationStatus {
  readonly available: boolean
  readonly dependencyReady: boolean
  readonly browserReady: boolean
  readonly code?: 'NEED_SETUP' | 'CHECKSUM_MISMATCH' | 'PROVIDER_CONFLICT' | 'UNSUPPORTED_PLATFORM' | undefined
  readonly message: string
  readonly activeSessions: number
  readonly conflictReason?: string | undefined
}

/** Host service contract exposed on `ctx.browserOperation`. */
export interface BrowserOperationService {
  /** Whether this adapter owns the `browserUse` slot without conflict. */
  readonly available: boolean
  /** Human-readable provider conflict message when another `browserUse` provider holds the slot. */
  readonly conflictReason?: string | undefined
  /** Whether this plugin registered on `ctx.browserUse`. */
  readonly providerRegistered: boolean
  /**
   * Inspect readiness without launching or downloading.
   * @returns Current provider, binary, and system browser readiness.
   */
  status(): Promise<BrowserOperationStatus>
  /**
   * Prepare the pinned CLI with checksum verification and atomic staging.
   * @param signal - Optional cancellation signal.
   * @param onProgress - Optional byte progress callback.
   * @returns The promoted installation record.
   */
  install(signal?: AbortSignal, onProgress?: InstallProgressCallback): Promise<InstallationRecord>
  /**
   * Open a public HTTP or HTTPS URL in the Agent's isolated browser.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @param args - URL and optional new-tab preference.
   * @returns Navigation result.
   */
  navigate(agent: Agent, signal: AbortSignal, args: { url: string; newTab?: boolean | undefined }): Promise<BrowserToolResult>
  /**
   * Capture an accessibility snapshot with element references.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @param args - Optional depth, selector, and interaction filter.
   * @returns The accessibility snapshot or action error.
   */
  snapshot(
    agent: Agent,
    signal: AbortSignal,
    args: { interactiveOnly?: boolean | undefined; maxDepth?: number | undefined; selector?: string | undefined },
  ): Promise<BrowserToolResult>
  /**
   * Read an HTTP or HTTPS link from a snapshot reference without clicking.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @param args - Snapshot element reference.
   * @returns The validated link or action error.
   */
  linkUrl(agent: Agent, signal: AbortSignal, args: { ref: string }): Promise<BrowserToolResult>
  /**
   * List open tabs or select a tab.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @param args - List or select action and optional tab identifier.
   * @returns Tab state or action error.
   */
  tabs(agent: Agent, signal: AbortSignal, args: { action: 'list' | 'select'; tabId?: string | undefined }): Promise<BrowserToolResult>
  /**
   * Read visible text or capture a PNG screenshot.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @param args - Read mode, selector, and page coverage.
   * @returns Bounded text, a screenshot attachment, or an action error.
   */
  read(
    agent: Agent,
    signal: AbortSignal,
    args: { mode?: 'text' | 'screenshot' | undefined; selector?: string | undefined; fullPage?: boolean | undefined },
  ): Promise<BrowserToolResult>
  /**
   * Close the Agent's isolated browser and verify process disappearance.
   * @param agent - Owning Agent.
   * @param signal - Action cancellation signal.
   * @returns The shutdown result.
   */
  close(agent: Agent, signal: AbortSignal): Promise<BrowserToolResult>
  /**
   * Inspect the runtime’s owned processes.
   * @param agent - Owning Agent.
   * @returns Verified process identities and cleanup state, if the Agent owns a runtime.
   */
  inspectOwnedProcesses(agent: Agent): OwnedProcessInspection | undefined
}

function boundText(text: string, maxChars: number): { content: string; truncated: boolean } {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return { content: text, truncated: false }
  return { content: `${chars.slice(0, maxChars).join('')}\n...[truncated at ${maxChars} chars]`, truncated: true }
}

function parseJsonObject(stdout: string, label: string): Record<string, unknown> {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    throw new BrowserOperationError('EXECUTION_ERROR', `Empty JSON response from ${label}`)
  }
  const parsed: unknown = JSON.parse(trimmed)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BrowserOperationError('EXECUTION_ERROR', `Malformed JSON object from ${label}`)
  }
  return parsed as Record<string, unknown>
}

function getDataField(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = parsed.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  return data as Record<string, unknown>
}

/** Optional test-only hooks for deterministic runtime inspection and lifecycle ordering. */
export interface BrowserRunnerHooks {
  readonly inspector?: ProcessInspector | undefined
  readonly observer?: RuntimeLifecycleObserver | undefined
}

/**
 * Constrained read-only browser runner backed by `BrowserSessionRuntime` and
 * SHA-256-verified `agent-browser 0.43.0`.
 */
export class BrowserOperationRunner implements BrowserOperationService {
  /** Session-scoped process ownership and serialized CLI runtime. */
  readonly runtime: BrowserSessionRuntime
  private readonly setupHint: string

  /**
   * @param ctx - Host Cordis context.
   * @param config - Resolved configuration.
   * @param state - Provider slot ownership outcome.
   * @param hooks - Optional lifecycle/inspector overrides for deterministic tests.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedBrowserOperationConfig,
    private readonly state: { readonly providerRegistered: boolean; readonly conflictReason?: string | undefined },
    hooks?: BrowserRunnerHooks,
  ) {
    this.runtime = new BrowserSessionRuntime(ctx, config, hooks?.inspector, hooks?.observer)
    const lock = readDependencyLock()
    this.setupHint = `Stage pinned ${lock.package}@${lock.version} via browserOperation.install() or configure an administrator-verified binaryPath in cordis.patch.yml, then retry in this same session.`
  }

  /** Whether this adapter owns the `browserUse` slot without conflict. */
  get available(): boolean {
    return this.state.conflictReason === undefined
  }

  /** Conflict explanation when another `browserUse` provider already registered. */
  get conflictReason(): string | undefined {
    return this.state.conflictReason
  }

  /** Whether this plugin registered on `ctx.browserUse`. */
  get providerRegistered(): boolean {
    return this.state.providerRegistered
  }

  /**
   * Inspect dependency, browser, and provider-slot status without downloading or launching processes.
   * @returns Current {@link BrowserOperationStatus}.
   */
  async status(): Promise<BrowserOperationStatus> {
    if (this.state.conflictReason !== undefined) {
      return {
        available: false,
        dependencyReady: false,
        browserReady: false,
        code: 'PROVIDER_CONFLICT',
        message: this.state.conflictReason,
        conflictReason: this.state.conflictReason,
        activeSessions: this.runtime.activeSessionCount,
      }
    }
    const dep = await resolveAndVerifyPinnedBinary(this.config)
    const browser = resolveQualifiedBrowserExecutable(this.config)
    if (!dep.ok) {
      return {
        available: true,
        dependencyReady: false,
        browserReady: browser.ok,
        code: dep.code,
        message: scrubUrlCredentials(dep.message),
        activeSessions: this.runtime.activeSessionCount,
      }
    }
    if (!browser.ok) {
      return {
        available: true,
        dependencyReady: true,
        browserReady: false,
        code: browser.code,
        message: browser.message,
        activeSessions: this.runtime.activeSessionCount,
      }
    }
    return {
      available: true,
      dependencyReady: true,
      browserReady: true,
      message: `agent-browser ${readDependencyLock().version} verified (${dep.source}); browser ready (${browser.source}).`,
      activeSessions: this.runtime.activeSessionCount,
    }
  }

  /**
   * Explicitly acquire, SHA-256 verify, and atomically stage the pinned `agent-browser 0.43.0` binary.
   * @param signal - Optional cancellation signal.
   * @param onProgress - Optional byte progress callback during setup.
   * @returns Promoted {@link InstallationRecord}.
   */
  async install(signal?: AbortSignal, onProgress?: InstallProgressCallback): Promise<InstallationRecord> {
    if (this.state.conflictReason !== undefined) {
      throw new Error(this.state.conflictReason)
    }
    return installPinnedRuntime(this.config, signal, onProgress)
  }

  /**
   * Open an `http:` or `https:` public URL inside the Agent's isolated session browser.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @param args - Target URL and optional `newTab` flag.
   * @returns Navigation outcome.
   */
  async navigate(
    agent: Agent,
    signal: AbortSignal,
    args: { url: string; newTab?: boolean | undefined },
  ): Promise<BrowserToolResult> {
    try {
      assertNoForbiddenOverrides(args)
      const url = validateHttpUrl(args.url)
      return await this.runAction(agent, signal, async (state, combined) => {
        const browser = resolveQualifiedBrowserExecutable(this.config)
        if (!browser.ok) {
          return {
            ok: false,
            code: browser.code === 'UNSUPPORTED_PLATFORM' ? 'UNSUPPORTED' : 'NEED_SETUP',
            message: browser.message,
            hint: 'Install Google Chrome or Microsoft Edge, or configure a qualified executablePath.',
          }
        }
        const flags = [
          '--profile',
          state.profileDir,
          '--executable-path',
          browser.executablePath,
          ...(this.config.headless ? [] : ['--headed']),
        ]
        const sub = args.newTab
          ? [...flags, 'tab', 'new', url, '--json']
          : [...flags, 'open', url, '--json']
        const { stdout } = await this.runtime.runCli(state, sub, combined)
        const infoOut = await this.runtime.runCli(state, ['session', 'info', '--json'], combined).catch(() => undefined)
        let daemonHint: number | undefined
        if (infoOut !== undefined) {
          const infoParsed = parseJsonObject(infoOut.stdout, 'session info')
          const infoData = getDataField(infoParsed)
          if (
            infoData !== undefined &&
            infoData.socketDir === state.socketDir &&
            infoData.session === state.sessionKey &&
            typeof infoData.pid === 'number'
          ) {
            daemonHint = infoData.pid
          }
        }
        await this.runtime.captureOwnedIdentities(state, daemonHint)
        await this.ensureWriteRouteGuard(state, combined)
        const parsed = parseJsonObject(stdout, 'navigate')
        const data = getDataField(parsed)
        return {
          ok: true,
          url: typeof data?.url === 'string' ? scrubUrlCredentials(data.url) : url,
          title: typeof data?.title === 'string' ? data.title : '',
        }
      })
    } catch (error) {
      return this.mapError(error, 'INVALID_INPUT')
    }
  }

  /**
   * Capture a compact accessibility snapshot with `@eN` element refs.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @param args - Snapshot options (`interactiveOnly`, `maxDepth`, `selector`).
   * @returns Snapshot outcome bounded by `maxOutputChars`.
   */
  async snapshot(
    agent: Agent,
    signal: AbortSignal,
    args: { interactiveOnly?: boolean | undefined; maxDepth?: number | undefined; selector?: string | undefined },
  ): Promise<BrowserToolResult> {
    try {
      assertNoForbiddenOverrides(args)
      const cliArgs = ['snapshot']
      if (args.interactiveOnly !== false) cliArgs.push('-i')
      if (args.maxDepth !== undefined) {
        if (!Number.isFinite(args.maxDepth)) {
          throw new Error('browser-operation: maxDepth must be a finite number')
        }
        cliArgs.push('-d', String(Math.max(1, Math.min(20, Math.floor(args.maxDepth)))))
      }
      if (args.selector !== undefined) cliArgs.push('-s', validateSelector(args.selector))
      cliArgs.push('--json')

      return await this.runAction(agent, signal, async (state, combined) => {
        const { stdout } = await this.runtime.runCli(state, cliArgs, combined)
        const parsed = parseJsonObject(stdout, 'snapshot')
        const data = getDataField(parsed)
        const rawSnapshot = typeof data?.snapshot === 'string' ? data.snapshot : ''
        const bounded = boundText(scrubUrlCredentials(rawSnapshot), this.config.maxOutputChars)
        return {
          ok: true,
          ...(typeof data?.origin === 'string' ? { url: scrubUrlCredentials(data.origin) } : {}),
          content: bounded.content,
          truncated: bounded.truncated,
        }
      })
    } catch (error) {
      return this.mapError(error, 'INVALID_INPUT')
    }
  }

  /**
   * Resolve and validate an `http:`/`https:` `href` attribute for a snapshot element ref without clicking.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @param args - Snapshot element ref (`eN` or `@eN`).
   * @returns Validated link URL.
   */
  async linkUrl(agent: Agent, signal: AbortSignal, args: { ref: string }): Promise<BrowserToolResult> {
    try {
      assertNoForbiddenOverrides(args)
      const ref = validateRef(args.ref)
      return await this.runAction(agent, signal, async (state, combined) => {
        const { stdout } = await this.runtime.runCli(state, ['get', 'attr', ref, 'href', '--json'], combined)
        const parsed = parseJsonObject(stdout, 'linkUrl')
        const data = getDataField(parsed)
        const rawHref = data?.value
        if (typeof rawHref !== 'string' || rawHref.trim() === '') {
          return { ok: false, code: 'INVALID_INPUT', message: `Element ${ref} has no href attribute` }
        }
        const resolved = typeof data?.origin === 'string'
          ? new URL(rawHref, data.origin).toString()
          : rawHref
        const safeUrl = validateHttpUrl(resolved)
        return { ok: true, url: safeUrl }
      })
    } catch (error) {
      return this.mapError(error, 'INVALID_INPUT')
    }
  }

  /**
   * List open browser tabs or select a tab by `tN` identifier.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @param args - Tab action (`list` or `select`) and optional `tabId`.
   * @returns Tab list or selected tab URL.
   */
  async tabs(
    agent: Agent,
    signal: AbortSignal,
    args: { action: 'list' | 'select'; tabId?: string | undefined },
  ): Promise<BrowserToolResult> {
    try {
      assertNoForbiddenOverrides(args)
      if (args.action === 'list') {
        return await this.runAction(agent, signal, async (state, combined) => {
          const { stdout } = await this.runtime.runCli(state, ['tab', 'list'], combined)
          const bounded = boundText(scrubUrlCredentials(stdout.trim()), this.config.maxOutputChars)
          return { ok: true, tabs: bounded.content, truncated: bounded.truncated }
        })
      }
      const rawAction: string = args.action
      if (rawAction !== 'select') {
        throw new Error(`browser-operation: unsupported tab action ${JSON.stringify(args.action)}`)
      }
      const rawTabId = args.tabId
      if (rawTabId === undefined) {
        throw new Error('browser-operation: tabId is required for select')
      }
      const tabId = validateTabId(rawTabId)
      return await this.runAction(agent, signal, async (state, combined) => {
        await this.runtime.runCli(state, ['tab', tabId, '--json'], combined)
        const { stdout } = await this.runtime.runCli(state, ['get', 'url', '--json'], combined)
        const parsed = parseJsonObject(stdout, 'tabs.select')
        const data = getDataField(parsed)
        return {
          ok: true,
          ...(typeof data?.url === 'string' ? { url: scrubUrlCredentials(data.url) } : {}),
        }
      })
    } catch (error) {
      return this.mapError(error, 'INVALID_INPUT')
    }
  }

  /**
   * Read bounded visible text or capture a safe PNG screenshot attachment.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @param args - Read mode (`text` default or `screenshot`), optional `selector`, and `fullPage`.
   * @returns Text or durable screenshot attachment reference.
   */
  async read(
    agent: Agent,
    signal: AbortSignal,
    args: { mode?: 'text' | 'screenshot' | undefined; selector?: string | undefined; fullPage?: boolean | undefined },
  ): Promise<BrowserToolResult> {
    try {
      assertNoForbiddenOverrides(args)
      const mode: string = args.mode ?? 'text'
      if (mode !== 'text' && mode !== 'screenshot') {
        throw new Error(`browser-operation: unsupported read mode ${JSON.stringify(mode)}`)
      }
      const selector = args.selector !== undefined ? validateSelector(args.selector) : undefined

      if (mode === 'screenshot') {
        return await this.captureScreenshot(agent, signal, { selector, fullPage: args.fullPage === true })
      }

      return await this.runAction(agent, signal, async (state, combined) => {
        const { stdout } = await this.runtime.runCli(state, ['get', 'text', selector ?? 'body', '--json'], combined)
        const parsed = parseJsonObject(stdout, 'read')
        const data = getDataField(parsed)
        const rawText = typeof data?.text === 'string' ? data.text : ''
        const bounded = boundText(scrubUrlCredentials(rawText), this.config.maxOutputChars)
        return { ok: true, content: bounded.content, truncated: bounded.truncated }
      })
    } catch (error) {
      return this.mapError(error, 'INVALID_INPUT')
    }
  }

  /**
   * Close this Agent's isolated browser and daemon cleanly and verify process disappearance.
   * @param agent - Owning live Agent.
   * @param signal - Caller cancellation signal.
   * @returns Close verification outcome.
   */
  async close(agent: Agent, signal: AbortSignal): Promise<BrowserToolResult> {
    if (this.state.conflictReason !== undefined) {
      return { ok: false, code: 'PROVIDER_CONFLICT', message: this.state.conflictReason }
    }
    try {
      await this.runtime.closeSession(agent, signal)
      return { ok: true, message: 'Owned browser session closed cleanly' }
    } catch (error) {
      return this.mapError(error, 'OWNERSHIP_ERROR')
    }
  }

  /**
   * Return verified owned process birth identities and cleanup state for `agent`.
   * @param agent - Owning live Agent.
   * @returns Ownership inspection snapshot, or `undefined`.
   */
  inspectOwnedProcesses(agent: Agent): OwnedProcessInspection | undefined {
    return this.runtime.inspectOwnedProcesses(agent)
  }

  private async captureScreenshot(
    agent: Agent,
    signal: AbortSignal,
    options: { readonly selector?: string | undefined; readonly fullPage: boolean },
  ): Promise<BrowserToolResult> {
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: 'Screenshot attachment storage (ctx.attachments) is unavailable in this composition.',
      }
    }
    const llm = this.ctx.get('llm')
    if (llm !== undefined) {
      const routed = agent.session.requestHeader()?.config
      const provider = routed?.provider ?? agent.options.provider
      const model = routed?.model ?? agent.options.model
      if (provider !== undefined && model !== undefined) {
        const info = await llm.resolveModelInfo(provider, model, signal)
        if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
          return {
            ok: false,
            code: 'UNSUPPORTED',
            message: `Model "${model}" does not declare image input; switch to an image-capable model or use browser_read with mode="text".`,
          }
        }
      }
    }

    return this.runAction(agent, signal, async (state, combined) => {
      const shotPath = join(state.socketDir, `shot-${randomUUID()}.png`)
      const cliArgs = ['screenshot']
      if (options.fullPage) cliArgs.push('--full')
      if (options.selector !== undefined) cliArgs.push(options.selector)
      cliArgs.push(shotPath, '--json')

      try {
        await this.runtime.runCli(state, cliArgs, combined)
        const data = await readFile(shotPath)
        const saved = await attachments.saveImage({
          mediaType: 'image/png',
          data,
          name: 'browser-screenshot.png',
        })
        const urlOut = await this.runtime.runCli(state, ['get', 'url', '--json'], combined).catch(() => undefined)
        const currentUrl = urlOut !== undefined
          ? getDataField(parseJsonObject(urlOut.stdout, 'screenshot.url'))?.url
          : undefined
        return {
          ok: true,
          ...(typeof currentUrl === 'string' ? { url: scrubUrlCredentials(currentUrl) } : {}),
          image: {
            attachmentId: String(saved.attachmentId),
            mediaType: saved.mediaType,
            bytes: saved.bytes,
            width: saved.width,
            height: saved.height,
          },
        }
      } finally {
        await unlink(shotPath).catch(() => {})
      }
    })
  }

  private async runAction(
    agent: Agent,
    signal: AbortSignal,
    fn: (state: OwnedBrowserState, combinedSignal: AbortSignal) => Promise<BrowserToolResult>,
  ): Promise<BrowserToolResult> {
    if (this.state.conflictReason !== undefined) {
      return { ok: false, code: 'PROVIDER_CONFLICT', message: this.state.conflictReason }
    }
    const dep = await resolveAndVerifyPinnedBinary(this.config)
    if (!dep.ok) {
      return {
        ok: false,
        code: dep.code === 'CHECKSUM_MISMATCH' ? 'CHECKSUM_MISMATCH' : dep.code === 'UNSUPPORTED_PLATFORM' ? 'UNSUPPORTED' : 'NEED_SETUP',
        message: scrubUrlCredentials(dep.message),
        hint: this.setupHint,
      }
    }
    try {
      return await this.runtime.runSerialized(agent, signal, fn)
    } catch (error) {
      return this.mapError(error, 'EXECUTION_ERROR')
    }
  }

  private async ensureWriteRouteGuard(state: OwnedBrowserState, signal: AbortSignal): Promise<void> {
    if (!this.config.blockActiveWrites || state.routesInstalled) return
    await this.runtime.runCli(
      state,
      ['network', 'route', '**/*', '--abort', '--resource-type', 'xhr,fetch,ping,websocket', '--json'],
      signal,
    )
    state.routesInstalled = true
  }

  private mapError(
    error: unknown,
    fallbackCode: string,
  ): BrowserToolResult {
    if (error instanceof BrowserOperationError) {
      return {
        ok: false,
        code: error.code,
        message: scrubUrlCredentials(error.message),
        ...(error.code === 'NEED_SETUP' || error.code === 'CHECKSUM_MISMATCH' ? { hint: this.setupHint } : {}),
      }
    }
    const raw = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: fallbackCode,
      message: scrubUrlCredentials(raw),
    }
  }
}

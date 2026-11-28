# Browser use

English | [中文](browser-use.zh.md)

Browser use lets a model inspect and operate web pages through a configured backend. DSH owns the task loop; the provider supplies browser operations and keeps browser state across turns of one live Session.

## Choose a provider

Mount [`dsh-browser-use`](../../packages/browser-use/browser-use/README.md) and one provider in the same composition. The providers are experimental public npm packages and require explicit activation. Their initial browser engine is Chromium.

| Provider | Integration |
|---|---|
| [Playwright MCP](../../packages/experimental/browser-use-playwright-mcp/README.md) | Playwright's browser-control MCP tools |
| [Chrome DevTools MCP](../../packages/experimental/browser-use-chrome-devtools-mcp/README.md) | Chrome DevTools inspection and control through MCP |
| [Stagehand](../../packages/experimental/browser-use-stagehand-native/README.md) | Native browser operations with AI-assisted actions, observation, and extraction |

The shared service registers only a name and rejects any second provider, including another instance with the same name. It has no common browser-operation methods, browser resources, or model-controlled selector. Provider configuration in a profile or preset selects launch or attachment for that activation.

## Session ownership

A launched browser belongs to the exact live Agent and Session that uses it. Calls across turns reuse that browser. Disposing the Session runtime closes its launched resources; reloading or forking a Session starts fresh browser state. Browser profiles and login state are not restored from the Session log.

An attached browser remains externally owned. The provider reserves it for one Session within that provider instance, preserves its existing browser state, and rejects simultaneous attachment by another Session. Teardown disconnects and leaves the external browser running. Separate DSH processes and other clients remain outside this reservation.

Provider shutdown stops tool admission and waits for owned work and resource cleanup before releasing the shared provider registration. Cancellation cannot undo a browser action already delivered.

## MCP initialization

An MCP provider initializes one client for each live Agent created after the provider loads. The existing serial `agent/created` event awaits connection and discovery before creation or resume completes and queued input runs. The client remains with the Session across turns. Startup failure or cancellation rejects creation or resume and triggers client cleanup.

If an attachment is busy, that activation continues without the browser and does not retry on later turns. After release, a newly created or resumed activation can acquire it. Loading or reloading the provider does not adopt already active Sessions; the [shared runtime](../../packages/experimental/browser-use-runtime/README.md) owns these initialization rules.

## Tools and recorded results

Provider tools use the normal DSH execution pipeline and Session log. The providers own their tool schemas, result rendering, image support, configuration, and upstream limitations; the shared service adds no model-visible content. Stagehand's AI-assisted operations use its explicitly configured native model while DSH retains the task loop. DSH model routing, credential reuse, underlying inference request/response capture, and integration into Session usage accounting are deferred; returned SDK data and metadata remain ordinary logged tool results.

Browser MCP connections also expose [resources and server instructions](mcp.md). Resource calls addressed to a browser server use its Session queue and reject other Sessions; server instructions are assembled only for its owning Session.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-browser-use-provider-registration.md) explains the registration-only service and per-Session ownership.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxbrowseroperation--browseroperationservice"></a>

### `ctx.browserOperation` — `BrowserOperationService`

Host service contract exposed on `ctx.browserOperation`.

```ts cordis-catalog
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
snapshot( agent: Agent, signal: AbortSignal, args: { interactiveOnly?: boolean | undefined; maxDepth?: number | undefined; selector?: string | undefined }, ): Promise<BrowserToolResult>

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
read( agent: Agent, signal: AbortSignal, args: { mode?: 'text' | 'screenshot' | undefined; selector?: string | undefined; fullPage?: boolean | undefined }, ): Promise<BrowserToolResult>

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
```

Types: [Agent](core.md)

Source: [`packages/experimental/browser-operation/src/runner.ts`](../../packages/experimental/browser-operation/src/runner.ts)

<a id="ctxbrowseruse--browseruseregistry"></a>

### `ctx.browserUse` — `BrowserUseRegistry`

Owns one optional provider registration in the shared browser-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: BrowserUseProviderName): () => Promise<void>
```

Source: [`packages/browser-use/browser-use/src/index.ts`](../../packages/browser-use/browser-use/src/index.ts)

<a id="ctxdesktopbrowser--desktopbrowserservice"></a>

### `ctx.desktopBrowser` — `DesktopBrowserService`

Host Cordis service and Typert Remote namespace (`desktopBrowser`) orchestrating platform-gated preset registration and lazy first-use dependency preparation.

```ts cordis-catalog
/**
 * Read current platform, preset, and dependency readiness without downloading or spawning.
 * @returns Current {@link DesktopBrowserStatus}.
 */
@Remote async getStatus(): Promise<DesktopBrowserStatus>

/**
 * Trigger explicit first-use or retry preparation of pinned `agent-browser 0.43.0`.
 * Coalesces concurrent calls and never auto-runs outside explicit user action.
 * @returns Action outcome with updated {@link DesktopBrowserStatus}.
 */
@Remote async prepare(): Promise<DesktopBrowserActionResult>

/**
 * Cancel an active dependency preparation run cleanly and preserve prior state.
 * @returns Outcome containing the honest `canceled` or idle status.
 */
@Remote async cancelPrepare(): Promise<DesktopBrowserActionResult>
```

Source: [`packages/experimental/desktop-browser/src/service.ts`](../../packages/experimental/desktop-browser/src/service.ts)
<!-- END GENERATED cordis-surface -->

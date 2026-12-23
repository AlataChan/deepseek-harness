# Computer use

English | [中文](computer-use.zh.md)

Computer use lets a model observe and operate the local desktop through a configured provider. The shared DSH capability is called **computer use**; **Cua Driver** names the upstream implementation.

## Choose a provider

Mount [`dsh-computer-use`](../../packages/computer-use/computer-use/README.md) and one provider in the same composition. Both Cua Driver providers are experimental public npm packages and require explicit activation.

| Provider | Runtime |
|---|---|
| [Cua Driver MCP](../../packages/experimental/computer-use-cua-driver-mcp/README.md) | An already installed `cua-driver` executable connected through MCP |
| [Cua Driver native](../../packages/experimental/computer-use-cua-driver-native/README.md) | The platform-native runtime installed with the npm dependency |

Each provider supplies its upstream tool catalog. The shared service registers only a name and rejects any second provider, including another instance with the same name. It has no common desktop-operation methods or model-controlled selector.

## Lifetime and desktop sharing

A provider retains its registration while it shuts down its tools and owned resources. Startup failure releases the attempted registration. The MCP provider keeps its registration during reconnects.

One registered provider does not reserve a desktop for a Session. Callers coordinate complete observe, act, and verify workflows across Sessions and separate DSH processes. A cancelled call cannot undo input that the desktop already received.

## Results and platform requirements

Tools use the normal execution pipeline and Session log. Image-capable model routes with an attachment store receive durable screenshots; unsupported image routes receive the existing MCP image diagnostic. Provider READMEs own installation, permission, and platform limitations.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-computer-use-provider-registration.md) explains the registration-only service and the two Cua Driver integrations.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcomputeruse--computeruseregistry"></a>

### `ctx.computerUse` — `ComputerUseRegistry`

Owns one optional provider registration in the shared computer-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: ComputerUseProviderName): () => Promise<void>
```

Source: [`packages/computer-use/computer-use/src/index.ts`](../../packages/computer-use/computer-use/src/index.ts)

<a id="ctxdesktopassist--desktopassistservice"></a>

### `ctx.desktopAssist` — `DesktopAssistService`

Plugin-owned Host service coordinating desktop-assist sealed policy enforcement, preset reservation, non-blocking cold read-only history inspection, automatic startup crash reconciliation, carrier verification, and fail-closed supervised launches with joined disposal.

```ts cordis-catalog
/**
 * Register reserved preset admission guard, non-blocking read-only cold history policy on
 * `ctx.agentPresets`, and automatic bounded startup reconciliation with deterministic `ctx.effect()` teardown.
 * Runs even while `guideEnabled: false` and `editEnabled: false` so cold read-only history
 * remains inspectable and `desktop-assist` can never be activated through generic preset routes.
 * @param ctx - Cordis plugin context hosting `agentPresets`.
 */
mountOnContext(ctx: Context): void

/**
 * Subscribe to payload-free notifications emitted when durable desktop assistance history
 * visibility updates after lifecycle teardown confirmation commits to SQLite (including
 * zero-edit runs). Subscribers never receive raw session content, field values, or paths.
 * @param listener - callback invoked after durable history visibility changes.
 * @returns disposer that unsubscribes `listener`.
 */
onHistoryChanged(listener: () => void): () => void

/**
 * Read fresh read-only SQLite overview (tasks, actions, standalone recovery candidates) without DDL or writes.
 * @param options - optional session trace flags and existing session log ID set.
 * @returns read-only {@link CompanionAssistSnapshot}.
 */
async readColdHistoryOverview(options?: { readonly hasAssistSessionTraces?: boolean readonly existingSessionLogIds?: ReadonlySet<string> }): Promise<CompanionAssistSnapshot>

/**
 * Read reconciled desktop assistance actions for one session or all orphaned unresolved rows
 * without activating any Session, Agent, or controller and without mutating SQLite or pending
 * proofs (plan lines 205-216 and 228). Enforces `createAssistReadOnlyHistoryPolicy` against any
 * present session header and computes `recoveryEligible` using non-activating capability readiness.
 * Returns only client-localizable outcome codes and sanitized static labels; never returns raw
 * field values, hashes, filesystem paths, target process identity, or credentials.
 * @param request - session-scoped or orphaned recovery query.
 * @param signal - optional caller cancellation signal.
 * @returns reconciled sanitized action summaries or `{ status: 'unavailable' }`.
 */
async readRecoveryActions( request: DesktopAssistRecoveryActionsRequest, signal?: AbortSignal, ): Promise<DesktopAssistRecoveryActionsResult>

/**
 * Run one local post-termination field recovery check after fresh native human confirmation
 * (`ASSIST_CONTROL_RECOVERY`) and one-use desktop lease acquisition (plan line 228).
 * Target process, document, and control identity are revalidated strictly from durable SQLite
 * state; caller parameters never supply PIDs, paths, or control identifiers, and the return
 * value never exposes raw field contents, hashes, paths, target identity, or credentials.
 * @param request - owning `sessionId` and unresolved `actionId`.
 * @param signal - optional caller cancellation signal (immediately kills helper and releases lease).
 * @returns sanitized local field state (`checked`, `cancelled`, `manual-inspection`, or `unavailable`).
 */
async runRecoveryCheck( request: DesktopAssistRecoveryCheckRequest, signal?: AbortSignal, ): Promise<DesktopAssistRecoveryCheckResult>

/**
 * Reconcile one stored action record against durable session log status and teardown confirmation.
 * @param action - durable action record from SQLite.
 * @param sessionLogResult - session log tool-result classification.
 * @param taskTerminated - whether task teardown is confirmed.
 * @param hasValidatedTargetIdentity - whether target identity was verified.
 * @returns reconciled {@link ReconciledActionPresentation}.
 */
reconcileActionOutcome( action: AssistActionRecord, sessionLogResult: 'succeeded' | 'aborted' | 'missing-or-unknown', taskTerminated: boolean, hasValidatedTargetIdentity?: boolean, ): ReconciledActionPresentation

/**
 * Reconcile any surviving `active-teardown.json` before permitting a new assistance launch.
 * Joins any outstanding in-process retained owner for the same canonical app directory and
 * `dshHome` so replacement services can recover after disposal, timer exhaustion, or a
 * trailing post-unlink directory `fsync` fault while retaining exclusion until durable evidence.
 * @returns {@link TeardownResult} from bounded replacement reconciliation.
 */
async reconcilePendingRun(): Promise<TeardownResult>

/**
 * Non-prompting inspection of platform, sealed bundle, carrier ancestry, shell liveness, and policy.
 * @param signingMode - signature verification policy.
 * @param expectedTeamId - expected Apple Team ID for public builds.
 * @returns structured {@link DesktopAssistCarrierReadiness}.
 */
inspectCarrierReadiness( signingMode: AssistSigningVerificationMode = 'internal-adhoc', expectedTeamId?: string, ): DesktopAssistCarrierReadiness

/**
 * Attempt one supervised assistance launch using strictly sealed bundle paths, Host-owned canonical+legacy
 * `flock` lease set, real Unix socketpair sentinel, exclusive token file, `--setpgid-exec` isolated
 * supervisor PGID (no `detached`/`setsid`), 3-phase `active-teardown.json` publication, and verified
 * `helper_published` handshake BEFORE returning `{ ok: true }`.
 * Reserves an in-flight cancellation slot before the first `await` so plugin disposal at any point
 * aborts launch cleanly, releases partial resources, and joins teardown before returning.
 * @param request - supervised assistance launch request.
 * @returns refusal code or live supervised run handle ({@link DesktopAssistLaunchOutcome}).
 */
async launchTask(request: DesktopAssistLaunchRequest): Promise<DesktopAssistLaunchOutcome>

/**
 * Read the sanitized status of any active desktop assistance run owned by this Host.
 * @returns Current active run view or `undefined` when idle.
 */
getActiveRunView(): DesktopAssistActiveRunView | undefined

/**
 * Immediately stop and tear down the active desktop assistance run owned by this Host.
 * @returns Teardown result.
 */
async stopActiveRun(): Promise<DesktopAssistSimpleActionResult>

/**
 * Inspect setup readiness, sealed policy flags, responsible `.app` signing metadata,
 * active run status, and — only when `options.includeProbe` is `true` — non-prompting
 * macOS privacy permissions and visible running user apps via `octopus-assist-helper --probe`.
 * Never prompts for OS permissions and never runs at startup.
 * @param options - Optional probe control (`includeProbe` defaults to `false`).
 * @returns Structured {@link DesktopAssistSetupSnapshot}.
 */
inspectSetup(options?: { readonly includeProbe?: boolean }): DesktopAssistSetupSnapshot

/**
 * Flash a zero-pixel local click-through outline around one running app window via
 * `octopus-assist-helper --highlight-window` so users can identify untitled or duplicate windows.
 * @param input - Target PID, CGWindowID, and bounded duration in milliseconds.
 * @returns Whether the highlight preview succeeded.
 */
highlightTargetWindow(input: { readonly pid: number readonly windowId: number readonly durationMs?: number | undefined }): DesktopAssistSimpleActionResult

/**
 * Read local SenseVoice readiness and download status without initiating downloads.
 * @returns Structured {@link DesktopAssistVoiceStatus}.
 */
getVoiceStatus(): DesktopAssistVoiceStatus

/**
 * Start or join one Host-owned local SenseVoice download/preparation task.
 * @param input - Optional advertised download source origin (`HF-Mirror` or `Hugging Face`).
 * @returns Whether preparation started cleanly.
 */
prepareVoiceModel(input: { readonly downloadSource?: string | undefined }): DesktopAssistSimpleActionResult

/**
 * Cancel any in-flight local SenseVoice model preparation.
 * @returns Whether cancellation settled cleanly.
 */
async cancelVoicePreparation(): Promise<DesktopAssistSimpleActionResult>

/**
 * Transcribe one canonical 16 kHz mono PCM16 WAV setup-modal recording locally in memory.
 * @param input - Canonical base64 WAV payload and optional language hint.
 * @param signal - Caller cancellation signal.
 * @returns Recognized plain text and measured durations, or a typed refusal code.
 */
async transcribeSetupAudio( input: DesktopAssistTranscribeAudioInput, signal: AbortSignal, ): Promise<DesktopAssistTranscribeAudioResult>

/**
 * Open one exact macOS System Settings Privacy & Security pane from the closed 4-member enum.
 * @param pane - Privacy pane target (`accessibility`, `input-monitoring`, `screen-recording`, or `microphone`).
 * @returns Whether `/usr/bin/open` launched cleanly.
 */
openPrivacySettings(pane: DesktopAssistPrivacyPane): DesktopAssistSimpleActionResult

/**
 * Reveal the responsible sealed `.app` bundle in Finder (`open -R`) as an accessible fallback to dragging.
 * @returns Whether Finder reveal succeeded.
 */
revealAppInFinder(): DesktopAssistSimpleActionResult

/**
 * Prepare a supported macOS local app (fresh empty TextEdit draft or Apple Notes)
 * without stealing foreground focus, then wait briefly until the helper probe observes
 * its process and visible window.
 * @param target - Closed quick-prepare target (`textedit-new` or `notes`).
 * @returns Prepared process/window metadata or failure reason.
 */
async prepareQuickApp(target: DesktopAssistQuickAppTarget): Promise<DesktopAssistPrepareQuickAppResult>

/**
 * Launch one interactive desktop assistance task from the Client setup modal and await
 * the native SwiftUI confirmation + worker handshake result.
 * @param input - Untrusted client launch parameters (re-validated against sealed policy on Host).
 * @returns Structured start result with `runId` / `sessionId` or refusal code.
 */
async startInteractiveTask(input: DesktopAssistStartTaskInput): Promise<DesktopAssistStartTaskResult>

/**
 * Run the sealed native attribution diagnostic fixture (`octopus-assist-diagnostic-fixture`)
 * through the Host service without weakening default-off policy or mutating OS permissions.
 * @param signingMode - signature verification mode (`internal-adhoc` or `public-developer-id`).
 * @returns structured carrier readiness plus executed diagnostic counts.
 */
runInstalledDiagnostic(signingMode: AssistSigningVerificationMode = 'internal-adhoc'): { readonly ok: boolean readonly readiness: DesktopAssistCarrierReadiness readonly diagnostic?: { readonly executed: number; readonly passed: number; readonly failed: number } readonly error?: string }
```

Source: [`packages/experimental/desktop-operation/src/assist-host.ts`](../../packages/experimental/desktop-operation/src/assist-host.ts)

<a id="ctxdesktopassistremote--desktopassistremote"></a>

### `ctx.desktopAssistRemote` — `DesktopAssistRemote`

Host Typert Remote namespace (`desktopAssist`) mounted alongside `ctx.desktopAssist`. Performs zero startup probes or background timers; every inspection runs strictly on demand.

```ts cordis-catalog
/**
 * Inspect platform readiness, sealed policy posture, active run status, and
 * (when `probeApps` is `true`) non-prompting macOS permissions and visible user windows.
 * @param input - Whether to invoke the short-lived non-prompting helper `--probe`.
 * @returns Structured setup snapshot.
 */
@Remote getSetupSnapshot(input: { readonly probeApps: boolean }): Promise<DesktopAssistSetupSnapshot>

/**
 * Flash a zero-pixel local click-through outline around one running app window
 * so the user can identify windows when titles are suppressed or ambiguous.
 * @param input - Target PID, CGWindowID, and optional highlight duration in milliseconds.
 * @returns Whether the window outline preview succeeded.
 */
@Remote highlightWindow(input: { readonly pid: number readonly windowId: number readonly durationMs?: number | undefined }): Promise<DesktopAssistSimpleActionResult>

/**
 * Open the exact macOS System Settings Privacy & Security pane for one assistance permission.
 * @param input - Closed privacy pane identifier.
 * @returns Whether the System Settings URL launch succeeded.
 */
@Remote openPrivacySettings(input: { readonly pane: DesktopAssistPrivacyPane }): Promise<DesktopAssistSimpleActionResult>

/**
 * Reveal the responsible sealed `.app` bundle in Finder as an accessible fallback to dragging the app icon.
 * @returns Whether Finder reveal succeeded.
 */
@Remote revealResponsibleApp(): Promise<DesktopAssistSimpleActionResult>

/**
 * Prepare a supported macOS local app (such as a fresh TextEdit draft or Apple Notes)
 * on demand without stealing foreground focus so the user can launch immediately.
 * @param input - Closed quick-prepare target identifier.
 * @returns Prepared process/window metadata or refusal detail.
 */
@Remote async prepareQuickApp(input: { readonly target: DesktopAssistQuickAppTarget }): Promise<DesktopAssistPrepareQuickAppResult>

/**
 * Prepare one desktop assistance task and hand off to the signed native helper's
 * confirmation dialog (`NativeConfirmView`). Enforces sealed policy ceilings and returns
 * only after confirmation and worker handshake settle (or refuse).
 * @param input - Mode, task draft, verified running target app metadata, and locale.
 * @returns Structured launch outcome or refusal code.
 */
@Remote async startTask(input: DesktopAssistStartTaskInput): Promise<DesktopAssistStartTaskResult>

/**
 * Immediately revoke and tear down any active desktop assistance run owned by this Host.
 * @returns Teardown outcome.
 */
@Remote async stopActiveTask(): Promise<DesktopAssistSimpleActionResult>

/**
 * Read local SenseVoice voice-input readiness and download progress without initiating downloads.
 * @returns Structured local voice readiness status.
 */
@Remote getVoiceStatus(): Promise<DesktopAssistVoiceStatus>

/**
 * Start or join one Host-owned local SenseVoice model preparation download (`HF-Mirror` or `Hugging Face`).
 * @param input - Optional advertised download source origin.
 * @returns Whether preparation started cleanly.
 */
@Remote prepareVoiceModel(input: { readonly downloadSource?: string | undefined }): Promise<DesktopAssistSimpleActionResult>

/**
 * Cancel any in-flight local SenseVoice model preparation download.
 * @returns Whether cancellation settled cleanly.
 */
@Remote async cancelVoicePreparation(): Promise<DesktopAssistSimpleActionResult>

/**
 * Transcribe one canonical 16 kHz mono PCM16 WAV setup-modal recording locally in memory.
 * @param input - Canonical base64 WAV payload and optional language hint.
 * @param signal - Client cancellation signal.
 * @returns Recognized plain text and measured durations, or a typed refusal code.
 */
@Remote async transcribeSetupAudio( input: DesktopAssistTranscribeAudioInput, signal: AbortSignal, ): Promise<DesktopAssistTranscribeAudioResult>
```

Source: [`packages/experimental/desktop-operation/src/assist-remote.ts`](../../packages/experimental/desktop-operation/src/assist-remote.ts)
<!-- END GENERATED cordis-surface -->

# Conversation Media

English | [中文](media.zh.md)

The conversation-driven media seam owned by [`@deepseek-ai/dsh-experimental-desktop-media`](../../packages/experimental/desktop-media/README.md). It catalogues retained works and voices, opens or reveals a registered work, admits uploaded bytes, and produces paid video and speech through a user-installed FFmpeg runtime. The Session Controller exposes it through its media remotes; a Host without the overlay answers `session/media-unavailable`.

Source: [`packages/experimental/desktop-media/src/service.ts`](../../packages/experimental/desktop-media/src/service.ts)

## Durable events

Each media event is log-only: consumers reconstruct request, approval, task, artifact, and stop state through the package's Session projection rather than replaying payloads.

- `media/request`
- `media/approval`
- `media/task`
- `media/artifact`
- `media/stop`

The scope `media/*` belongs to this seam.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdesktopmedia--desktopmedia"></a>

### `ctx.desktopMedia` — `DesktopMedia`

Overlay media service: catalogues, open/reveal, and paid producers.

```ts cordis-catalog
/**
 * Synchronously check whether a session is a hidden project-owned backing session.
 * @param sessionId - candidate session identity.
 * @returns true when the session belongs exclusively to a created video project.
 */
isDedicatedProjectSession(sessionId: SessionId): boolean

/**
 * Check whether any active or archived video project references a session so archival is denied.
 * @param sessionId - candidate session identity.
 * @returns true when archival must be blocked.
 */
isProjectReferencedSession(sessionId: SessionId): Promise<boolean>

/**
 * Read the current Ark destination for a paid Seedance proposal.
 * @returns normalized API address and configured model or endpoint ID.
 */
seedanceRoute(): { baseUrl: string; model: string }

/**
 * Retain the awaited media projection.
 * @param handle - registration handle; its disposer releases the unit.
 */
bindMediaProjection(handle: ProjectionHandle<MediaProjectionState>): void

/**
 * Whether user FFmpeg is recorded, which capabilities it provides, and install state.
 * @param signal - caller lifetime.
 * @returns ready flag, install guidance, subtitle mode, and install status.
 */
async runtimeStatus(signal: AbortSignal): Promise<MediaRuntimeStatus>

/**
 * User-initiated installation of verified FFmpeg/ffprobe binaries into `$DSH_HOME/media/runtime/darwin-arm64`.
 * @param callerSignal - caller lifetime.
 * @returns updated runtime status after verification and promotion.
 */
async installRuntime(callerSignal: AbortSignal): Promise<MediaRuntimeStatus>

/**
 * Abort an in-flight user-initiated FFmpeg/ffprobe installation.
 * @returns true when an active installation was signalled to abort.
 */
cancelRuntimeInstall(): boolean

/**
 * User-initiated detection of an existing Homebrew FFmpeg/ffprobe installation.
 * @param signal - caller lifetime.
 * @returns whether a qualifying Homebrew pair was found plus updated status.
 */
async detectRuntime(signal: AbortSignal): Promise<{ readonly detected: boolean; readonly status: MediaRuntimeStatus }>

/**
 * List retained works without activating a session.
 * @param filter - optional workspace or session filter.
 * @returns catalogue rows.
 */
listWorks(filter: { workspaceId?: string; sessionId?: string } = {}): Promise<readonly MediaArtifactRecord[]>

/**
 * List system and cloned voices.
 * @returns catalogue rows.
 */
listVoices(): Promise<readonly MediaVoiceRecord[]>

/**
 * Open a registered work in the system default application.
 * @param artifactId - opaque catalogue id.
 * @param signal - caller lifetime.
 * @returns model-safe open wording.
 */
async openWork(artifactId: string, signal: AbortSignal): Promise<{ requested: true; message: string }>

/**
 * Reveal a registered work in the file manager.
 * @param artifactId - opaque catalogue id.
 * @param signal - caller lifetime.
 * @returns model-safe open wording.
 */
async revealWork(artifactId: string, signal: AbortSignal): Promise<{ requested: true; message: string }>

/**
 * Copyable absolute path for a registered work.
 * @param artifactId - opaque catalogue id.
 * @returns absolute path.
 */
async copyWorkPath(artifactId: string): Promise<{ path: string }>

/**
 * Copy a registered work into a user-chosen directory.
 * @param artifactId - opaque catalogue id.
 * @param destDir - absolute destination directory.
 * @param filename - basename only.
 * @returns written path.
 */
async saveWorkAs(artifactId: string, destDir: string, filename: string): Promise<{ path: string }>

/**
 * Admit selected bytes into managed storage.
 * @param request - filename and bytes.
 * @param sessionId - owning session.
 * @param workspaceId - optional workspace.
 * @returns committed artifact.
 */
async importBytes( request: ImportBytes, sessionId: string, workspaceId: string | undefined, ): Promise<MediaArtifactRecord>

/** Run a local workspace project operation or runtime management command.
 * @param request - operation authorized by the Session Controller.
 * @param signal - caller lifetime.
 * @returns project data, draft, preview, runtime status, or committed export.
 */
async videoProject(request: SessionVideoProjectRequest, signal: AbortSignal): Promise<SessionVideoProjectResult>

/** List media that the current workspace can use in a local project.
 * @param owner - the calling agent.
 * @returns up to 24 recent workspace assets.
 */
async conversationProjectAssets(owner: Agent): Promise<readonly MediaArtifactRecord[]>

/** Save a local project from a live conversation session in its current workspace.
 * @param owner - the calling agent.
 * @param operation - proposed local project revision.
 * @param signal - caller lifetime.
 * @returns the saved project and immutable revision.
 */
async saveConversationProject( owner: Agent, operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'save' }>, signal: AbortSignal, ): Promise<Extract<SessionVideoProjectResult, { kind: 'save' }>>

/** Read the current local inputs before asking for a video generation decision.
 * @param owner - calling agent.
 * @param args - chosen provider and input identities.
 * @returns checksums in input order.
 */
async videoInputHashes(owner: Agent, args: CreateVideoArgs): Promise<readonly string[]>

/**
 * Start a paid video job after the caller has a live owner and approval.
 * @param owner - live agent.
 * @param args - validated generation args.
 * @param approval - hash-bound confirmation.
 * @returns durable request id and process-local job id.
 */
async createVideo( owner: Agent, args: CreateVideoArgs, approval: MediaApprovalInput, ): Promise<{ requestId: MediaRequestId; jobId: JobId }>

/**
 * Start a paid speech job.
 * @param owner - live agent.
 * @param text - narration copy.
 * @param voiceId - system or cloned voice.
 * @param approval - hash-bound confirmation.
 * @returns durable request id and job id.
 */
async createSpeech( owner: Agent, text: string, voiceId: string, approval: MediaApprovalInput, ): Promise<{ requestId: MediaRequestId; jobId: JobId }>

/** Start one approved MiniMax Image-01 request and register the resulting still.
 * @param owner - owning live agent.
 * @param prompt - approved still description.
 * @param ratio - approved image aspect ratio.
 * @param approval - approval bound to the prompt and ratio.
 * @returns request and job identities.
 */
async createStill( owner: Agent, prompt: string, ratio: string, approval: MediaApprovalInput, ): Promise<{ requestId: MediaRequestId; jobId: JobId }>

/**
 * Clone a voice from a registered import after consent.
 * @param owner - live agent.
 * @param artifactId - imported sample.
 * @param label - display name.
 * @param consent - speaker declaration.
 * @returns new local voice id.
 */
async cloneVoiceFromArtifact( owner: Agent, artifactId: string, label: string, consent: { speakerIsUser: boolean; authorized: boolean }, ): Promise<{ voiceId: MediaVoiceId }>

/**
 * Join approved clips and optional narration.
 * @param owner - live agent.
 * @param clipIds - artifact ids in join order.
 * @param narrationId - optional narration artifact.
 * @param mix - mix instead of replace.
 * @returns composed artifact.
 */
async compose( owner: Agent, clipIds: readonly string[], narrationId: string | undefined, mix: boolean, ): Promise<MediaArtifactRecord>

/**
 * Recover known provider tasks for a newly created live agent.
 * @param owner - live agent.
 * @returns started job ids.
 */
recover(owner: Agent): readonly JobId[]

/**
 * Estimate used when the provider does not return a charge.
 * @param kind - paid operation.
 * @returns yuan estimate.
 */
estimateYuan(kind: 'video' | 'speech' | 'clone'): number
```

Types: [Agent](core.md) · [JobId](jobs.md) · [ProjectionHandle](session-projection.md) · [SessionId](core.md)

Source: [`packages/experimental/desktop-media/src/service.ts`](../../packages/experimental/desktop-media/src/service.ts)
<!-- END GENERATED cordis-surface -->

## Runtime reader and execution records

```ts type-equiv
/** Session projection state. */
interface MediaProjectionState {
  readonly requests: Readonly<Record<string, MediaRequestRecord>>
  readonly artifacts: Readonly<Record<string, MediaArtifactRecord>>
}
```

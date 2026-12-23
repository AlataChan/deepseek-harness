/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'

import type {
  AttachmentIdType, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host state persisted for cold Session list summaries. */
    sessionListMetadata: SessionListMetadata
    /** Host state for the boot-constant image-limit view. */
    imageLimits: null
  }
  interface SessionProjectionMap {
    /** Persisted facts used to summarize a Session without activating it. */
    sessionListMetadata: SessionListMetadata
    /** Image-intake limits enforced by the Session prompt endpoint. */
    imageLimits: ImageAttachmentLimits
  }
}

/** Persisted hints used to summarize a cold Session. */
export interface SessionListMetadata {
  /** Whether the folded prefix contains no turn. */
  readonly blank: boolean
  /** Latest human-authored prompt time in the folded prefix. */
  readonly lastPromptAt: number | null
}

/**
 * Every available wire value a Session-list row carries as partial, possibly
 * stale hints. `kind` and `asOfSeq` are independent facts: `kind` says which
 * sequence space `asOfSeq` belongs to, and therefore how a client may merge
 * the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated values present in the block; omitted keys remain unknown. */
  readonly values: SessionProjectionValues
}

/** Complete projection values at an exact Session event cursor. */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; omitted keys are absent capabilities at this cut. */
  readonly values: SessionProjectionValues
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * `uploadFile` call on the same Session.
 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

/** Complete model selection for one Session. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Host fold state for durable model selection. */
export interface ModelSelectionProjectionState {
  /** Selection consumed by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Later user selection not yet consumed by a matching model request. */
  readonly pending: ModelSelection | null
}

/** Client view of the durable model-selection fold. */
export interface ModelSelectionProjection {
  /** Selection consumed by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Selection the next request should use, falling back to {@link lastUsed}. */
  readonly next: ModelSelection | null
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  /** True when the Session is a dedicated backing record hidden from ordinary lists and search. */
  readonly hidden?: boolean
  /** True when the Session is a cold read-only record (e.g. `desktop-assist`) that never activates an Agent. */
  readonly readOnly?: boolean
  /** Optional local display title (e.g. recorded application name when projection cache is cold). */
  readonly displayTitle?: string
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
}

/** One session-content search result. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  readonly snippet: string
}

/** Maximum number of Sessions returned by one search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

/** Maximum search snippet length in Unicode code points. */
export const SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'session/provider-credentials-unavailable': Record<string, never>
    'session/provider-models-unavailable': { readonly provider: string }
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
      readonly existingPreset?: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    'session/steer-unavailable': { readonly itemId: MessageId }
    'session/title-invalid': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/entries-unavailable': {}
    'session/entries-unreadable': { readonly path: string }
    'session/entries-outside-root': { readonly path: string; readonly root: string }
    'session/ask-data-unavailable': {}
    'session/ask-data-unbound': { readonly sessionId: SessionId }
    'session/ask-data-bound': { readonly sessionId: SessionId }
    'session/busy': { readonly sessionId: SessionId }
    'session/ask-data-failed': {
      readonly code: string
      readonly ruleId?: string
      readonly limit?: number
    }
    'session/commerce-unavailable': {}
    'session/commerce-preset-unavailable': { readonly preset: string }
    'session/commerce-failed': {
      readonly code: string
      readonly ruleId?: string
      readonly limit?: number
    }
    'session/ask-knowledge-unavailable': {}
    'session/ask-knowledge-unbound': { readonly sessionId: SessionId }
    'session/ask-knowledge-failed': {
      readonly code: string
      readonly ruleId?: string
      readonly limit?: number
    }
    'session/media-unavailable': {}
    'session/media-failed': {
      readonly code: string
      readonly ruleId?: string
      readonly limit?: number
    }
    'session/transcript-audio-unavailable': {}
    'session/transcript-audio-failed': {
      readonly code: string
      readonly ruleId?: string
      readonly limit?: number
    }
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
  }
}

/** Decoded-byte cap for `importMediaBytes`; matches overlay `maxFileBytes` default. */
export const MEDIA_MAX_DECODED_BYTES = 20 * 1024 * 1024

/** One retained work on the wire. */
export interface SessionMediaWork {
  readonly artifactId: string
  readonly requestId: string
  readonly kind: 'video' | 'speech' | 'composed' | 'import'
  readonly name: string
  readonly sessionId: string
  readonly workspaceId?: string
  readonly createdAt: string
  readonly durationSeconds?: number
}

/** One voice catalogue row on the wire. */
export interface SessionMediaVoice {
  readonly voiceId: string
  readonly label: string
  readonly system: boolean
}

/** User-runtime status for composition. */
export interface SessionMediaRuntimeStatus {
  readonly ready: boolean
  readonly guidance: string
  readonly homeDisplay?: string | undefined
  readonly workbenchEnabled?: boolean | undefined
  readonly source?: 'configured' | 'env' | 'managed' | 'user' | 'none' | undefined
  readonly subtitleMode?: 'burn-in' | 'external-srt' | undefined
  readonly libassAvailable?: boolean | undefined
  readonly chineseFontAvailable?: boolean | undefined
  readonly fontName?: string | undefined
  readonly distributionConfigured?: boolean | undefined
  readonly installState?: 'idle' | 'installing' | 'failed' | 'cancelled' | undefined
  readonly installError?: string | undefined
  readonly runtimeVersion?: string | undefined
}

/** Optional workspace or session filter for Works. */
export interface SessionListMediaWorksRequest {
  readonly workspaceId?: string
  readonly sessionId?: string
}

/** Normalized crop framing for one aspect ratio. */
export interface VideoShotCrop {
  readonly focalX: number
  readonly focalY: number
  readonly zoom: number
}

/** Independent aspect framing settings stored per shot. */
export interface VideoShotFraming {
  readonly landscape?: VideoShotCrop | undefined
  readonly portrait?: VideoShotCrop | undefined
}

/** One saved position in a video timeline. */
export interface VideoProjectShot {
  readonly shotId: string
  readonly artifactId?: string | undefined
  readonly label?: string | undefined
  readonly copy?: string | undefined
  readonly durationSeconds?: number | undefined
  readonly visualSource?: 'local' | 'generate-still' | 'generate-video' | 'missing' | undefined
  readonly visualPrompt?: string | undefined
  readonly framing?: VideoShotFraming | undefined
}

/** One editable caption cue timed from narration duration or imported SRT. */
export interface VideoCaptionCue {
  readonly cueId: string
  readonly startSeconds: number
  readonly endSeconds: number
  readonly text: string
  readonly shotId?: string | undefined
}

/** Initial caption presentation presets shared between preview and export. */
export interface VideoCaptionStyle {
  readonly size?: 'small' | 'medium' | 'large' | undefined
  readonly position?: 'bottom' | 'center' | 'top' | undefined
  readonly background?: 'none' | 'dark' | 'light' | undefined
}

/** One timed narration segment bound to an audio artifact and optional shot. */
export interface VideoNarrationTrackItem {
  readonly artifactId: string
  readonly startsAtSeconds: number
  readonly shotId?: string | undefined
  readonly label?: string | undefined
  readonly durationSeconds?: number | undefined
}

/** Optional local tracks and output aspect ratio for a project revision. */
export interface VideoProjectTracks {
  readonly layout?: 'landscape' | 'portrait' | undefined
  readonly narration?: readonly VideoNarrationTrackItem[] | undefined
  readonly musicId?: string | undefined
  readonly subtitlesId?: string | undefined
  readonly captions?: readonly VideoCaptionCue[] | undefined
  readonly captionSource?: 'editable' | 'srt' | undefined
  readonly captionStyle?: VideoCaptionStyle | undefined
}

/** Parameters for the pinned Shotcraft template and workspace PNG replacements. */
export interface VideoProjectRecipe {
  readonly theme: string
  readonly shot?: string | undefined
  readonly frame: number
  readonly screenshots?: readonly { readonly texture: string; readonly artifactId: string }[] | undefined
}

/** Read-only source shot entry captured from a conversation or topic draft. */
export interface VideoProjectSourceShot {
  readonly label: string
  readonly durationSeconds?: number | undefined
  readonly assetRef?: string | undefined
}

/** Read-only source asset reference captured for the workbench source panel. */
export interface VideoProjectSourceAssetRef {
  readonly artifactId: string
  readonly name: string
  readonly kind: string
}

/** Read-only source context attached to a video project. */
export interface VideoProjectSource {
  readonly sessionId?: SessionId | undefined
  readonly copy?: string | undefined
  readonly shots?: readonly VideoProjectSourceShot[] | undefined
  readonly assetRefs?: readonly VideoProjectSourceAssetRef[] | undefined
}

/** Autosaved working draft distinct from immutable formal revisions. */
export interface VideoProjectDraft {
  readonly baseRevision: number
  readonly updatedAt: string
  readonly title: string
  readonly script?: string | undefined
  readonly targetDurationSeconds?: number | undefined
  readonly shots: readonly VideoProjectShot[]
  readonly tracks?: VideoProjectTracks | undefined
  readonly recipe?: VideoProjectRecipe | undefined
  readonly selectedShotId?: string | undefined
  readonly previewPositionSeconds?: number | undefined
}

/** Immutable saved title and ordered shots. */
export interface VideoProjectRevision {
  readonly revision: number
  readonly title: string
  readonly script?: string | undefined
  readonly targetDurationSeconds?: number | undefined
  readonly shots: readonly VideoProjectShot[]
  readonly tracks?: VideoProjectTracks | undefined
  readonly recipe?: VideoProjectRecipe | undefined
}

/** Status of one project-scoped paid media generation request. */
export interface VideoProjectGenerationRecord {
  readonly requestId: string
  readonly createRequestId: string
  readonly projectId: string
  readonly shotId?: string | undefined
  readonly mode: 'still' | 'video' | 'speech'
  readonly stage:
    | 'proposed'
    | 'approved'
    | 'submitted'
    | 'running'
    | 'downloaded'
    | 'composed'
    | 'failed'
    | 'stopped'
    | 'pending-recovery'
  readonly label: string
  readonly prompt: string
  readonly model?: string | undefined
  readonly provider?: 'minimax' | 'seedance' | undefined
  readonly seedanceBaseUrl?: string | undefined
  readonly ratio?: '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | undefined
  readonly duration?: number | undefined
  readonly resolution?: string | undefined
  readonly imageIds?: readonly string[] | undefined
  readonly imageMode?: 'reference' | 'first_last' | undefined
  readonly voiceId?: string | undefined
  readonly promptHash: string
  readonly inputHashes: readonly string[]
  readonly estimatedYuan: number
  readonly providerTaskId?: string | undefined
  readonly jobId?: string | undefined
  readonly artifactId?: string | undefined
  readonly durationSeconds?: number | undefined
  readonly failure?: string | undefined
  readonly createdAt: string
}

/** A workspace project and its saved history, newest first. */
export interface VideoProject {
  readonly projectId: string
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly backingSessionId?: SessionId
  readonly sessionStatus?: 'dedicated' | 'verified-legacy' | 'unverified'
  readonly source?: VideoProjectSource | undefined
  readonly sourceAccessible?: boolean
  readonly draft?: VideoProjectDraft | undefined
  readonly draftConflict?: boolean
  readonly archived?: boolean
  readonly activeJob?: { readonly kind: 'export' | 'preview'; readonly startedAt: string }
  readonly pendingApprovalCount?: number
  readonly latestExport?: SessionMediaWork
  readonly revisions: readonly VideoProjectRevision[]
}

/** Shot input accepted by project save, create, draft, and preview operations. */
export interface VideoProjectShotInput {
  readonly shotId?: string | undefined
  readonly artifactId?: string | undefined
  readonly label?: string | undefined
  readonly copy?: string | undefined
  readonly durationSeconds?: number | undefined
  readonly visualSource?: 'local' | 'generate-still' | 'generate-video' | 'missing' | undefined
  readonly visualPrompt?: string | undefined
  readonly framing?: VideoShotFraming | undefined
}

/** Workspace-scoped video workbench operation. */
export interface SessionVideoProjectRequest {
  readonly sessionId?: SessionId
  readonly workspaceId?: string
  readonly operation:
    | { readonly kind: 'list'; readonly includeArchived?: boolean }
    | { readonly kind: 'listAll'; readonly includeArchived?: boolean }
    | { readonly kind: 'get'; readonly projectId: string }
    | {
      readonly kind: 'create'
      readonly createRequestId: string
      readonly title: string
      readonly script?: string | undefined
      readonly targetDurationSeconds?: number | undefined
      readonly shots?: readonly VideoProjectShotInput[]
      readonly tracks?: VideoProjectTracks | undefined
      readonly recipe?: VideoProjectRecipe | undefined
      readonly source?: VideoProjectSource | undefined
    }
    | {
      readonly kind: 'save'
      readonly projectId?: string
      readonly createRequestId?: string
      readonly expectedRevision: number
      readonly clearDraft?: boolean | undefined
      readonly title: string
      readonly script?: string | undefined
      readonly targetDurationSeconds?: number | undefined
      readonly shots: readonly VideoProjectShotInput[]
      readonly tracks?: VideoProjectTracks | undefined
      readonly recipe?: VideoProjectRecipe | undefined
      readonly source?: VideoProjectSource | undefined
    }
    | {
      readonly kind: 'saveDraft'
      readonly projectId: string
      readonly baseRevision: number
      readonly title: string
      readonly script?: string | undefined
      readonly targetDurationSeconds?: number | undefined
      readonly shots: readonly VideoProjectShotInput[]
      readonly tracks?: VideoProjectTracks | undefined
      readonly recipe?: VideoProjectRecipe | undefined
      readonly selectedShotId?: string | undefined
      readonly previewPositionSeconds?: number | undefined
    }
    | { readonly kind: 'discardDraft'; readonly projectId: string }
    | { readonly kind: 'duplicate'; readonly projectId: string; readonly createRequestId: string; readonly fromDraft?: boolean }
    | { readonly kind: 'archive'; readonly projectId: string; readonly archived: boolean }
    | { readonly kind: 'export'; readonly projectId: string; readonly revision: number }
    | { readonly kind: 'budget'; readonly projectId: string }
    | { readonly kind: 'preview'; readonly artifactId: string; readonly projectId?: string; readonly offset: number; readonly version?: string; readonly lease?: boolean }
    | { readonly kind: 'readAudio'; readonly artifactId: string; readonly projectId?: string; readonly offset: number }
    | {
      readonly kind: 'renderPreview'
      readonly projectId: string
      readonly scope: 'full' | 'shot'
      readonly shotId?: string
      readonly title: string
      readonly script?: string | undefined
      readonly targetDurationSeconds?: number | undefined
      readonly shots: readonly VideoProjectShotInput[]
      readonly tracks?: VideoProjectTracks | undefined
      readonly recipe?: VideoProjectRecipe | undefined
    }
    | { readonly kind: 'cancelPreview'; readonly projectId: string }
    | { readonly kind: 'releasePreview'; readonly projectId: string; readonly version: string }
    | { readonly kind: 'openSource'; readonly projectId: string }
    | {
      readonly kind: 'draftTopic'
      readonly projectId: string
      readonly topic: string
      readonly targetDurationSeconds: number
      readonly layout: 'landscape' | 'portrait'
      readonly expectedRevision: number
      readonly notes?: string | undefined
    }
    | {
      readonly kind: 'proposeGeneration'
      readonly projectId: string
      readonly createRequestId: string
      readonly shotId?: string | undefined
      readonly mode: 'still' | 'video' | 'speech'
      readonly prompt: string
      readonly provider?: 'minimax' | 'seedance' | undefined
      readonly ratio?: '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | undefined
      readonly duration?: number | undefined
      readonly resolution?: string | undefined
      readonly imageIds?: readonly string[] | undefined
      readonly imageMode?: 'reference' | 'first_last' | undefined
      readonly voiceId?: string | undefined
    }
    | {
      readonly kind: 'confirmGeneration'
      readonly projectId: string
      readonly requestId: string
      readonly promptHash: string
      readonly inputHashes: readonly string[]
      readonly estimatedYuan: number
      readonly decision: 'approve' | 'reject'
    }
    | { readonly kind: 'cancelGeneration'; readonly projectId: string; readonly requestId: string }
    | { readonly kind: 'generationStatus'; readonly projectId: string }
    | { readonly kind: 'runtimeInstall' }
    | { readonly kind: 'runtimeDetect' }
    | { readonly kind: 'runtimeCancel' }
    | { readonly kind: 'recipeOptions' }
    | { readonly kind: 'recipePreview'; readonly projectId: string; readonly revision: number }
}

/** Result of a video workbench operation. */
export type SessionVideoProjectResult =
  | { readonly kind: 'list'; readonly projects: readonly VideoProject[] }
  | { readonly kind: 'listAll'; readonly projects: readonly VideoProject[] }
  | { readonly kind: 'get'; readonly project: VideoProject }
  | { readonly kind: 'create'; readonly project: VideoProject }
  | { readonly kind: 'save'; readonly project: VideoProject }
  | { readonly kind: 'saveDraft'; readonly project: VideoProject }
  | { readonly kind: 'discardDraft'; readonly project: VideoProject }
  | { readonly kind: 'duplicate'; readonly project: VideoProject }
  | { readonly kind: 'archive'; readonly project: VideoProject }
  | { readonly kind: 'export'; readonly work: SessionMediaWork; readonly subtitleMode?: 'burn-in' | 'external-srt' }
  | {
    readonly kind: 'budget'
    readonly session: { readonly calls: number; readonly yuan: number; readonly maxCalls: number; readonly maxYuan: number }
    readonly project: { readonly calls: number; readonly yuan: number; readonly unavailableSources: number }
  }
  | { readonly kind: 'preview'; readonly size: number; readonly version: string; readonly bytes: string }
  | { readonly kind: 'readAudio'; readonly size: number; readonly mimeType: string; readonly bytes: string }
  | {
    readonly kind: 'renderPreview'
    readonly artifactId: string
    readonly version: string
    readonly size: number
    readonly subtitleMode: 'burn-in' | 'external-srt'
    readonly durationSeconds: number
    readonly cached: boolean
    readonly token: number
  }
  | { readonly kind: 'cancelPreview'; readonly cancelled: boolean }
  | { readonly kind: 'releasePreview'; readonly released: boolean }
  | { readonly kind: 'openSource'; readonly sessionId: SessionId; readonly workspaceId: string }
  | {
    readonly kind: 'draftTopic'
    readonly status: 'started' | 'model-missing' | 'already-running'
    readonly project: VideoProject
    readonly message?: string | undefined
  }
  | {
    readonly kind: 'proposeGeneration'
    readonly record: VideoProjectGenerationRecord
    readonly budget: { readonly calls: number; readonly yuan: number; readonly maxCalls: number; readonly maxYuan: number }
  }
  | {
    readonly kind: 'confirmGeneration'
    readonly record: VideoProjectGenerationRecord
    readonly deduplicated?: boolean | undefined
  }
  | { readonly kind: 'cancelGeneration'; readonly record: VideoProjectGenerationRecord }
  | {
    readonly kind: 'generationStatus'
    readonly generations: readonly VideoProjectGenerationRecord[]
    readonly topicDraftStatus: 'idle' | 'running' | 'completed' | 'model-missing' | 'failed'
    readonly topicDraftError?: string | undefined
    readonly budget: { readonly calls: number; readonly yuan: number; readonly maxCalls: number; readonly maxYuan: number }
  }
  | { readonly kind: 'runtimeInstall'; readonly status: SessionMediaRuntimeStatus }
  | { readonly kind: 'runtimeDetect'; readonly detected: boolean; readonly status: SessionMediaRuntimeStatus }
  | { readonly kind: 'runtimeCancel'; readonly cancelled: boolean; readonly status: SessionMediaRuntimeStatus }
  | {
    readonly kind: 'recipeOptions'
    readonly ready: boolean
    readonly themes: readonly string[]
    readonly frames: number
    readonly shots: readonly { readonly id: string; readonly frames: number }[]
    readonly textures: readonly string[]
  }
  | { readonly kind: 'recipePreview'; readonly bytes: string }

/** Artifact addressed by an opaque catalogue id. */
export interface SessionMediaWorkRequest {
  readonly artifactId: string
}

/** Client-selected bytes for media import. `bytes` is canonical base64. */
export interface SessionImportMediaBytesRequest {
  readonly filename: string
  readonly bytes: string
  readonly sessionId: SessionId
  readonly workspaceId?: string
}

/** Copy a registered work into a user-chosen directory. */
export interface SessionSaveMediaWorkAsRequest {
  readonly artifactId: string
  readonly directory: string
  readonly filename: string
}

/** Decoded-byte cap for `importTranscriptAudio`; matches overlay `maxUploadMiB` default. */
export const TRANSCRIPT_AUDIO_MAX_DECODED_BYTES = 64 * 1024 * 1024

/** Client-selected recording bytes for workspace staging. `bytes` is canonical base64. */
export interface SessionImportTranscriptAudioRequest {
  readonly filename: string
  readonly bytes: string
  readonly sessionId: SessionId
  readonly workspaceId?: string
}

/** Workspace-relative location of one staged recording. */
export interface SessionImportTranscriptAudioValue {
  /** Workspace-relative POSIX path the transcription tool can read. */
  readonly path: string
  /** Stored file name, suffixed when a same-name file already existed. */
  readonly filename: string
}

/** Session-addressed request for the human-invocable skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
}

/** One skill available to the Session's human-facing composer. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Session list request. */
export interface SessionListRequest {
  readonly cursor?: string
}

/** Session list response value. */
export interface SessionListValue {
  readonly items: readonly SessionSummary[]
}

/** Session search request. */
export interface SessionSearchRequest {
  readonly query: string
}

/** Session search response value. */
export interface SessionSearchValue {
  readonly items: readonly SessionSearchItem[]
  readonly hasMore: boolean
}

/** Session creation or explicit-id adoption request. */
export interface SessionCreateRequest {
  readonly workspaceId?: WorkspaceId
  readonly cwd?: string
  readonly sessionId?: SessionId
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  readonly sessionId: SessionId
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  /** Client-minted identity persisted on the exact accepted user message. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /** At least one non-whitespace text part or attachment. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  readonly sessionId: SessionId
  readonly attachmentId: AttachmentIdType
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: QueueAction
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Request to open one path prepared by a Session-aware caller on the Host desktop. */
export interface SessionOpenWorkspacePathRequest {
  /** File-manager navigation when requested; omission uses the default application. */
  readonly action?: 'reveal'
  /** Registered application identifier; ignored for reveal. Omission preserves the operating system default. */
  readonly application?: string
  /** Path after best-effort Session workspace resolution, in Host filesystem syntax. */
  readonly path: string
}

/** Confirmation that the Host handed a workspace path to its native opener. */
export interface SessionOpenWorkspacePathValue {
  readonly opened: true
}

/** Request to list one directory under a Session's project cwd. */
export interface SessionListEntriesRequest {
  /** Session whose `header.cwd` is the listing fence. */
  readonly sessionId: SessionId
  /** Absolute directory to list; absent lists the Session cwd. */
  readonly path?: string
}

/** Kind of one listed workspace row. */
export type SessionWorkspaceEntryKind = 'file' | 'directory' | 'broken-symlink'

/** One child of a listed Session project directory. */
export interface SessionWorkspaceEntry {
  readonly name: string
  readonly path: string
  readonly kind: SessionWorkspaceEntryKind
  readonly hidden: boolean
  readonly symlink: boolean
}

/** One directory level fenced to a Session cwd. */
export interface SessionListEntriesValue {
  readonly path: string
  readonly root: string
  readonly entries: readonly SessionWorkspaceEntry[]
  readonly truncated: boolean
}

/** Decoded-byte cap for `importAskDataSpreadsheet`; matches overlay `limits.ts`. */
export const ASK_DATA_MAX_DECODED_BYTES = 50 * 1024 * 1024

/** One listed ask-data source on the wire. */
export interface SessionAskDataSource {
  readonly id: string
  readonly displayName: string
  readonly kind: 'sample' | 'import' | 'saved'
  readonly connectionRef?: string
  readonly lastUsedAt?: string
  readonly warnings: readonly string[]
  readonly missing: boolean
  readonly sourceFormat?: string
  readonly sizeBytes?: number
  readonly updatedAt?: string
  readonly databaseHint?: string
  readonly readonly?: boolean
}

/** Request a bounded preview for one locally managed ask-data source. */
export interface SessionPreviewAskDataSourceRequest {
  readonly sourceId: string
}

/** One cell value in a bounded table sample preview. */
export type SessionAskDataPreviewCell = string | number | null

/** One imported table as shown in preview. */
export interface SessionAskDataTablePreview {
  readonly name: string
  readonly rowCount: number
  readonly columns: readonly string[]
  readonly sampleRows?: readonly (readonly SessionAskDataPreviewCell[])[]
}

/** Result of an ask-data import Remote. */
export interface SessionAskDataImportPreview {
  readonly source: SessionAskDataSource
  readonly tables: readonly SessionAskDataTablePreview[]
  readonly warnings: readonly string[]
}

/** Spreadsheet import request; `bytes` is canonical base64. */
export interface SessionImportAskDataSpreadsheetRequest {
  readonly filename: string
  readonly bytes: string
  readonly replaceSourceId?: string
}

/** Bind one source to a Session; Host does not guess the current Session. */
export interface SessionCommitAskDataRequest {
  readonly sourceId: string
  readonly sessionId?: SessionId
  readonly workspaceId?: WorkspaceId
}

/** Identity of the Session that now carries the bind. */
export interface SessionCommitAskDataValue {
  readonly sessionId: SessionId
}

/** Fields recorded when a Session is bound to one data source. */
export interface SessionAskDataBinding {
  readonly sourceId: string
  readonly connectionRef: string
  readonly displayName: string
  readonly readonly: boolean
}

/** Request the current ask-data bind of one Session. */
export interface SessionAskDataBindingRequest {
  readonly sessionId: SessionId
}

/** Decoded-byte cap for `importCommerceSpreadsheet`; matches the tools `maxImportBytes` default. */
export const COMMERCE_MAX_DECODED_BYTES = 32 * 1024 * 1024

/** One listed commerce source on the wire. */
export interface SessionCommerceSource {
  readonly id: string
  readonly displayName: string
  readonly kinds: readonly ('orders' | 'products' | 'inventory')[]
}

/** One imported commerce table as shown in preview. */
export interface SessionCommerceTablePreview {
  readonly kind: 'orders' | 'products' | 'inventory'
  readonly rowCount: number
  readonly columns: readonly string[]
}

/** Result of a commerce import Remote. */
export interface SessionCommerceImportPreview {
  readonly source: SessionCommerceSource
  readonly tables: readonly SessionCommerceTablePreview[]
  readonly warnings: readonly string[]
}

/** Commerce spreadsheet import request; `bytes` is canonical base64 of one table file. */
export interface SessionImportCommerceSpreadsheetRequest {
  readonly filename: string
  readonly bytes: string
  readonly kind: 'orders' | 'products' | 'inventory'
  readonly platform: string
  readonly sourceId?: string
}

/** Bind one commerce source to a Session; Host does not guess the current Session. */
export interface SessionCommitCommerceRequest {
  readonly sourceId: string
  readonly sessionId?: SessionId
  readonly workspaceId?: WorkspaceId
}

/** Identity of the Session that now carries the commerce bind. */
export interface SessionCommitCommerceValue {
  readonly sessionId: SessionId
}

/** Decoded-byte cap for one ask-knowledge ingest chunk. */
export const ASK_KNOWLEDGE_MAX_CHUNK_BYTES = 160 * 1024

/** One listed ask-knowledge library on the wire. */
export interface SessionAskKnowledgeLibrary {
  readonly id: string
  readonly displayName: string
  readonly createdAt: string
  readonly lastUsedAt: string
  readonly missing: boolean
  readonly deleting: boolean
  /** Ingested `raw/*.md` files, when the Provider counted them. */
  readonly documentCount?: number
}

/** Create a library; Host does not guess the current Session. */
export interface SessionCreateAskKnowledgeLibraryRequest {
  readonly displayName: string
  readonly workspaceId?: WorkspaceId
}

/** Rename one catalog row. */
export interface SessionRenameAskKnowledgeLibraryRequest {
  readonly libraryId: string
  readonly displayName: string
}

/** Remove one catalog row and its vault. */
export interface SessionRemoveAskKnowledgeLibraryRequest {
  readonly libraryId: string
}

/**
 * Bind a library to a Session; omit sessionId to create a standard Session.
 * A named data-agent Session with an ask-data bind creates a new standard Session.
 */
export interface SessionAttachAskKnowledgeRequest {
  readonly libraryId: string
  readonly sessionId?: SessionId
  readonly workspaceId?: WorkspaceId
  readonly mode?: 'replace' | 'append'
}

/** Identity of the Session that now carries the library bind. */
export interface SessionAttachAskKnowledgeValue {
  readonly sessionId: SessionId
}

/** Clear all library binds on one live Session, or detach a single `libraryId`. */
export interface SessionDetachAskKnowledgeRequest {
  readonly sessionId: SessionId
  readonly libraryId?: string
}

/** Explicitly reorder the bound knowledge libraries on one live Session. */
export interface SessionReorderAskKnowledgeBindingsRequest {
  readonly sessionId: SessionId
  readonly libraryIds: readonly string[]
}

/** Open an ingest upload. */
export interface SessionBeginAskKnowledgeIngestRequest {
  readonly libraryId: string
  readonly filename: string
}

/** One canonical-base64 ingest chunk. */
export interface SessionAppendAskKnowledgeIngestChunkRequest {
  readonly handle: string
  readonly bytes: string
}

/** Finish one ingest upload. */
export interface SessionFinishAskKnowledgeIngestRequest {
  readonly handle: string
  readonly reuseRawPath?: string
}

/** Result of finishAskKnowledgeIngest. */
export interface SessionAskKnowledgeIngestResult {
  readonly status: 'applied' | 'deferred' | 'failed'
  readonly deferredCount?: number
  readonly rawRelPath?: string
  readonly retryable?: boolean
  readonly proposalId?: string
  /** Operator-facing reason when `status` is `failed`. */
  readonly error?: string
}

/** Open a session-only extract upload. */
export interface SessionBeginAskKnowledgeExtractRequest {
  readonly filename: string
}

/** One canonical-base64 extract chunk. */
export interface SessionAppendAskKnowledgeExtractChunkRequest {
  readonly handle: string
  readonly bytes: string
}

/** Finish one session-only extract upload. */
export interface SessionFinishAskKnowledgeExtractRequest {
  readonly handle: string
}

/** Result of finishAskKnowledgeExtract. */
export interface SessionAskKnowledgeExtractResult {
  readonly filename: string
  readonly text: string
  readonly truncated: boolean
}

/** Retrieve pages for already-validated terms on a bound Session. */
export interface SessionAskKnowledgeRetrieveRequest {
  readonly sessionId: SessionId
  readonly terms: string[]
  readonly libraryId?: string
}

/** One retrieved page after sidecar body load. */
export interface SessionAskKnowledgeBundleItem {
  readonly libraryId?: string
  readonly path: string
  readonly title: string
  readonly reason: string
  readonly text: string
  readonly kind: 'concept' | 'entity' | 'raw'
}

/** Bounded retrieve payload. */
export interface SessionAskKnowledgeBundle {
  readonly items: readonly SessionAskKnowledgeBundleItem[]
  readonly warnings: readonly { readonly ruleId: string; readonly message: string }[]
  readonly tokenEstimate: number
}

/** Look up one term on a bound Session. */
export interface SessionAskKnowledgeLookupRequest {
  readonly sessionId: SessionId
  readonly term: string
  readonly libraryId?: string
}

/** Lookup payload with sidecar-supplied body. */
export interface SessionAskKnowledgeLookup {
  readonly libraryId?: string
  readonly term: string
  readonly canonicalPath?: string
  readonly text?: string
  readonly warnings: readonly { readonly ruleId: string; readonly message: string }[]
}

/** Fields recorded when a Session is bound to one knowledge library. */
export interface SessionAskKnowledgeBinding {
  readonly libraryId: string
  readonly displayName: string
}

/** Request the current ask-knowledge bind of one Session. */
export interface SessionAskKnowledgeBindingRequest {
  readonly sessionId: SessionId
}

/** Request document paths inside one library vault. */
export interface SessionAskKnowledgeListDocumentsRequest {
  readonly libraryId: string
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

/** Result of listing documents in a knowledge library vault. */
export interface SessionAskKnowledgeListDocumentsResult {
  readonly documentPaths: readonly string[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Authenticated client or ingress prompt correlation and optional Host-validated time zone. */
    'user-rpc': { kind: 'user'; rpcId: SessionRequestId; clientTimeZone?: string }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Complete Session projection baseline; null when the Session does not exist. */
export type SessionProjectionsValue = SessionProjectionBaseline | null

/** One raw Session event in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly agentPreset?: string
  /** True when the Session is strictly read-only and refuses live promotion or mutation. */
  readonly readOnly?: boolean
  /** Optional policy-derived display title carried on cold read-only snapshots. */
  readonly displayTitle?: string
}

/** Reconciled durable action outcome surfaced for local read-only assistance history. */
export type SessionRecoveryActionOutcome =
  | 'verified'
  | 'verified-cancelled'
  | 'verified-unavailable'
  | 'not-submitted'
  | 'requires-user-click'
  | 'rejected'
  | 'unresolved'

/** One sanitized local assistance recovery row with no field values, paths, hashes, or target identities. */
export interface SessionRecoveryActionItem {
  readonly sessionId: SessionId
  readonly actionId: string
  readonly fieldLabel: string
  readonly outcome: SessionRecoveryActionOutcome
  readonly recoveryEligible: boolean
}

/** Request to read reconciled local assistance recovery actions for a Session or orphaned records. */
export type SessionReadRecoveryActionsRequest =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | { readonly kind: 'orphaned' }

/** Non-activating read of reconciled local assistance recovery state. */
export type SessionReadRecoveryActionsValue =
  | { readonly status: 'unavailable' }
  | { readonly status: 'ok'; readonly actions: readonly SessionRecoveryActionItem[] }

/** Request to trigger one native post-termination Recovery check for an unresolved local action. */
export interface SessionRunRecoveryCheckRequest {
  readonly sessionId: SessionId
  readonly actionId: string
}

/** Terminal outcome of one native post-termination Recovery check; never implies authorship or edit success. */
export type SessionRunRecoveryCheckValue =
  | { readonly status: 'checked'; readonly empty: boolean }
  | { readonly status: 'cancelled' | 'manual-inspection' | 'unavailable' }

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** One history-page record with compact Assistant streams embedded inside events. */
export type SessionHistoryRecord = SessionEventEntry

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/** One message-aligned backwards-history request. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /** Inclusive log cut obtained from the corresponding follow opening frame. */
  readonly throughSeq: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {
  readonly address: SessionAddress
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
}

/** Complete opening window followed by ordered durable events and opted-in assistant frames. */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/** Complete live control baseline emitted once per control stream generation. */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
}

/** One finished projection value and its durable watermark. */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  readonly key: string
  readonly value: JsonValue
  readonly seq: number
}

/** Host-wide live state stream. Each generation starts with exactly one baseline. */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     */
    'api-session/removed'(sessionId: SessionId): void
    /**
     * One Agent changed running state.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     */
    'api-session/status'(sessionId: SessionId, running: boolean): void
    /**
     * One user-authored durable message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - durable message time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
    /**
     * Committed read-only history or local Recovery state changed and clients should refresh through normal policy.
     * Payload-free invalidation carrying no session summaries, authority, or file data.
     * @mode emit
     */
    'api-session/history-invalidated'(): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue

/** Application metadata returned by the serving desktop for one file. */
export type SessionWorkspacePathApplication = NativeFileApplication

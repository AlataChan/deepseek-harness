/**
 * Host `ctx.desktopMedia` service.
 * @module @deepseek-ai/dsh-experimental-desktop-media/service
 */

import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { AskUserQuestionAnswer, AskUserQuestionRequest, PendingUserQuestion } from '@deepseek-ai/dsh-user-questions'
import type { JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type {
  SessionVideoProjectRequest,
  SessionVideoProjectResult,
  VideoProjectGenerationRecord,
} from '@deepseek-ai/dsh-api-session-controller'
import { MediaError } from './error.ts'
import { sha256Bytes, sha256File } from './hash.ts'
import { MediaArtifactId, MediaRequestId, MediaVoiceId, mintMediaId } from './ids.ts'
import { admitImportBytes, artifactFilePath, classifyImportName, imageMediaType, type ImportBytes, type ImportLimits } from './admission.ts'
import { assertApprovalMatches, sameHashSet } from './approval.ts'
import {
  assertBudgetAllows, spentBudget, ESTIMATE_CLONE_YUAN, ESTIMATE_IMAGE_YUAN, ESTIMATE_TTS_YUAN, ESTIMATE_VIDEO_YUAN,
  type MediaBudgetConfig,
} from './budget.ts'
import { findWork, listVoices, listWorks, upsertVoice, upsertWork } from './catalogue.ts'
import { runNativeCommand } from '@deepseek-ai/dsh-native-command'
import { composeAudiovisual, type ComposeRequest, type ComposeResult } from './compositor.ts'
import { appendMediaEvent, type SessionFlush } from './journal.ts'
import { isMissingJobController, startMediaJob } from './jobs.ts'
import { openMediaFile, revealMediaFile, SYSTEM_OPEN_REQUESTED } from './local-open.ts'
import {
  mediaRuntimeBinaries,
  readManagedRuntimeHome,
  resolveMediaHome,
  tryResolveMediaRuntimeHome,
  type MediaRuntimeHomeConfig,
} from './media-home.ts'
import {
  createCloneVoiceId, createMinimaxTransport, createVideoTask, downloadProviderFile,
  MINIMAX_API_KEY_REF, resolveMinimaxApiKey, synthesizeSpeech, uploadVoiceCloneFile,
  cloneVoice, createImage, waitForVideoTask, type MinimaxCredentialLookup, type MinimaxTransport,
  type VideoImageInput,
} from './provider.ts'
import {
  ARK_API_KEY_REF, assertSeedanceFormat, createSeedanceTask, estimateSeedanceYuan,
  waitForSeedanceTask, type SeedanceRequest,
} from './seedance.ts'
import { SEEDANCE_BASE_URL, SEEDANCE_MODEL, SEEDANCE_TARGET_PATTERN, seedanceBaseUrl } from './seedance-route.ts'
import { applyMediaEvent, emptyMediaState } from './projection.ts'
import { recoverMediaJobs, recoverableRequests } from './recovery.ts'
import { hashPrompt } from './tools.ts'
import { probeRuntimeCapabilities } from './runtime.ts'
import {
  detectHomebrewRuntime,
  installMediaRuntime,
  readManagedInstallRecord,
  resolveDistributionManifest,
  type RuntimeInstallerInternals,
} from './runtime-installer.ts'
import type { MediaArtifactRecord, MediaProjectionState, MediaRequestRecord, MediaVoiceRecord, MediaWorkKind } from './types.ts'
import {
  dedicatedProjectSessionBinding,
  isDedicatedProjectSession,
  isProjectReferencedSession,
  projectBudgetSources,
  readProjectGenerations,
  resolveProjectBudgetContext,
  resolveProjectLocation,
  runVideoProject,
  upsertProjectGeneration,
  type VideoProjectHostBridge,
} from './video-projects.ts'

/** Validated plugin configuration. */
export interface DesktopMediaConfig extends MediaRuntimeHomeConfig, MediaBudgetConfig, ImportLimits {
  /** Provider task polling cadence in milliseconds. */
  readonly pollIntervalMs: number
  /** Deadline in milliseconds for one provider task to finish. */
  readonly pollTimeoutMs: number
  /** Video provider model id sent in create requests. */
  readonly videoModel: 'MiniMax-H3' | 'MiniMax-H3-Max'
  /** Editable Ark API base URL. */
  readonly seedanceBaseUrl?: Volatile<string>
  /** Editable Seedance model or inference endpoint ID. */
  readonly seedanceModel?: Volatile<string>
  /** TTS provider model id sent in speech requests. */
  readonly ttsModel: string
  /** Default video duration in seconds when the caller omits one. */
  readonly defaultDurationSeconds: number
  /** Default video resolution when the caller omits one. */
  readonly defaultResolution: '480P' | '768P' | '2K'
  /** Default aspect ratio when the caller omits one. */
  readonly defaultRatio: '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16'
  /** Maximum clips one compose call may join. */
  readonly maxClipCount: number
  /** Allow editing/exporting projects while preserving the existing Works surface. */
  readonly workbenchEnabled?: boolean
}

/** Injectable Host seams. */
export interface DesktopMediaInternals {
  readonly credentials?: MinimaxCredentialLookup
  readonly flush?: SessionFlush
  readonly transport?: MinimaxTransport
  readonly seedanceFetch?: typeof fetch
  readonly now?: () => Date
  readonly compose?: (request: ComposeRequest) => Promise<ComposeResult>
  readonly runtimeReady?: (signal: AbortSignal) => Promise<MediaRuntimeStatus>
  readonly runtimeInstall?: RuntimeInstallerInternals
}

/** Runtime status for the Works empty/install state and workbench video tools panel. */
export interface MediaRuntimeStatus {
  readonly ready: boolean
  readonly homeDisplay: string
  readonly guidance: string
  readonly workbenchEnabled?: boolean | undefined
  readonly source?: 'configured' | 'env' | 'managed' | 'user' | 'none' | undefined
  readonly subtitleMode?: 'burn-in' | 'external-srt' | undefined
  readonly libassAvailable?: boolean | undefined
  readonly chineseFontAvailable?: boolean | undefined
  readonly fontName?: string | undefined
  readonly distributionConfigured?: boolean | undefined
  readonly installState?: 'idle' | 'installing' | 'cancelled' | 'failed' | undefined
  readonly installError?: string | undefined
  readonly runtimeVersion?: string | undefined
}

/** Video creation arguments after Host validation. */
export type CreateVideoArgs = ({
  readonly provider?: 'minimax'
  readonly prompt: string
  readonly duration: number
  readonly ratio: DesktopMediaConfig['defaultRatio']
  readonly resolution: DesktopMediaConfig['defaultResolution']
  readonly model: DesktopMediaConfig['videoModel']
} | (Omit<SeedanceRequest, 'images' | 'model'> & {
  readonly provider: 'seedance'
  readonly seedanceRoute: { readonly baseUrl: string; readonly model: string }
})) & {
  /** Imported still artifact ids. */
  readonly imageIds?: readonly string[]
  /** Reference stills, or exclusive first/last-frame pair. */
  readonly imageMode?: 'reference' | 'first_last'
}

function sameImageInputs(args: CreateVideoArgs, actual: readonly string[], approved: readonly string[]): boolean {
  if (args.imageMode === 'first_last' || args.provider === 'seedance') {
    return actual.length === approved.length && actual.every((hash, index) => hash === approved[index])
  }
  return sameHashSet(actual, approved)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    desktopMedia: DesktopMedia
  }
}

/** Hash-bound confirmation for a paid create call. */
export interface MediaApprovalInput {
  readonly promptHash: string
  readonly estimatedYuan: number
  readonly inputHashes?: readonly string[]
  readonly requestId?: string
}

/**
 * Look up an optional Host seam on this fiber or the root context.
 * @param ctx - plugin or service context.
 * @param name - provided service name.
 * @returns the untyped seam, or undefined; callers assert their expected service.
 */
export function optionalHostSeam(ctx: Context, name: string): unknown {
  return ctx.get(name) ?? ctx.root.get(name)
}

interface ActiveTopicDraftAttempt {
  readonly attemptId: string
  readonly projectId: string
  readonly expectedRevision: number
  phase: 'starting' | 'running'
  sessionId?: SessionId
  agent?: Agent
  saved: boolean
}

interface PendingProposalQuestion {
  readonly requestId: MediaRequestId
  readonly projectId: string
  readonly workspaceId: string
  readonly backingSessionId: SessionId
  readonly callId: ToolCallId
  readonly questionId: string
  readonly promptHash: string
  readonly inputHashes: readonly string[]
  readonly estimatedYuan: number
  readonly controller: AbortController
  settled: boolean
}

/**
 * Overlay media service: catalogues, open/reveal, and paid producers.
 */
export class DesktopMedia extends Service {
  private mediaProjection: ProjectionHandle<MediaProjectionState> | undefined
  private runtimeInstallController: AbortController | undefined
  private lastInstallState: 'idle' | 'cancelled' | 'failed' = 'idle'
  private lastInstallError: string | undefined
  private defaultWorkspacePromise: Promise<{ readonly id: string; readonly title: string; readonly path: string }> | undefined
  private readonly topicDraftStates = new Map<string, {
    status: 'idle' | 'running' | 'completed' | 'model-missing' | 'failed'
    error?: string
  }>()
  private readonly activeTopicDraftsByProject = new Map<string, ActiveTopicDraftAttempt>()
  private readonly activeTopicDraftsBySession = new Map<SessionId, ActiveTopicDraftAttempt>()
  private readonly pendingProposalQuestions = new Map<string, PendingProposalQuestion>()
  private readonly proposeGenerationInFlight = new Map<string, Promise<Extract<SessionVideoProjectResult, { kind: 'proposeGeneration' }>>>()
  private readonly liveGenerationJobs = new Set<string>()
  private disposed = false

  /**
   * @param ctx - Host context.
   * @param config - validated plugin configuration.
   * @param internals - test seams.
   */
  constructor(
    ctx: Context,
    readonly config: DesktopMediaConfig,
    private readonly internals: DesktopMediaInternals = {},
  ) {
    super(ctx, 'desktopMedia')
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const attempt = this.activeTopicDraftsBySession.get(agent.session.id)
      if (attempt === undefined || attempt.phase !== 'running') return
      if (attempt.agent !== undefined && attempt.agent !== agent) return
      this.clearTopicDraftAttempt(attempt)
      if (attempt.saved) {
        this.topicDraftStates.set(attempt.projectId, { status: 'completed' })
        return
      }
      this.topicDraftStates.set(attempt.projectId, {
        status: 'failed',
        error: 'Agent finished without saving a video project draft',
      })
    })
    ctx.on('agent/error', ({ agent, error }) => {
      const attempt = this.activeTopicDraftsBySession.get(agent.session.id)
      if (attempt === undefined || attempt.phase !== 'running') return
      if (attempt.agent !== undefined && attempt.agent !== agent) return
      this.clearTopicDraftAttempt(attempt)
      const message = error instanceof Error ? error.message : String(error)
      this.topicDraftStates.set(attempt.projectId, { status: 'failed', error: message })
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const attempt = this.activeTopicDraftsBySession.get(agent.session.id)
      if (attempt === undefined || attempt.phase !== 'running') return
      if (attempt.agent !== undefined && attempt.agent !== agent) return
      this.clearTopicDraftAttempt(attempt)
      this.topicDraftStates.set(attempt.projectId, {
        status: 'failed',
        error: 'Backing agent stopped before saving a video project draft',
      })
    })
    ctx.effect(() => () => {
      this.disposed = true
      this.activeTopicDraftsByProject.clear()
      this.activeTopicDraftsBySession.clear()
      for (const pending of this.pendingProposalQuestions.values()) {
        pending.settled = true
        pending.controller.abort(new Error('DesktopMedia service disposed'))
      }
      this.pendingProposalQuestions.clear()
    }, 'desktop-media: active draft & approval cleanup')
  }

  private clearTopicDraftAttempt(attempt: ActiveTopicDraftAttempt): void {
    if (this.activeTopicDraftsByProject.get(attempt.projectId)?.attemptId === attempt.attemptId) {
      this.activeTopicDraftsByProject.delete(attempt.projectId)
    }
    if (attempt.sessionId !== undefined
      && this.activeTopicDraftsBySession.get(attempt.sessionId)?.attemptId === attempt.attemptId) {
      this.activeTopicDraftsBySession.delete(attempt.sessionId)
    }
  }

  /**
   * Synchronously check whether a session is a hidden project-owned backing session.
   * @param sessionId - candidate session identity.
   * @returns true when the session belongs exclusively to a created video project.
   */
  isDedicatedProjectSession(sessionId: SessionId): boolean {
    return isDedicatedProjectSession(sessionId, this.runtimeInstallEnv())
  }

  /**
   * Check whether any active or archived video project references a session so archival is denied.
   * @param sessionId - candidate session identity.
   * @returns true when archival must be blocked.
   */
  isProjectReferencedSession(sessionId: SessionId): Promise<boolean> {
    return isProjectReferencedSession(sessionId, this.runtimeInstallEnv())
  }

  /**
   * Read the current Ark destination for a paid Seedance proposal.
   * @returns normalized API address and configured model or endpoint ID.
   */
  seedanceRoute(): { baseUrl: string; model: string } {
    const baseUrl = seedanceBaseUrl(this.config.seedanceBaseUrl?.get() ?? SEEDANCE_BASE_URL)
    const model = this.config.seedanceModel?.get() ?? SEEDANCE_MODEL
    if (baseUrl === undefined || !SEEDANCE_TARGET_PATTERN.test(model)) {
      throw new MediaError('provider-invalid', 'Check the Seedance API URL and model or endpoint ID in Settings')
    }
    return { baseUrl, model }
  }

  /**
   * Retain the awaited media projection.
   * @param handle - registration handle; its disposer releases the unit.
   */
  bindMediaProjection(handle: ProjectionHandle<MediaProjectionState>): void {
    this.mediaProjection = handle
  }

  /**
   * Whether user FFmpeg is recorded, which capabilities it provides, and install state.
   * @param signal - caller lifetime.
   * @returns ready flag, install guidance, subtitle mode, and install status.
   */
  async runtimeStatus(signal: AbortSignal): Promise<MediaRuntimeStatus> {
    const project = this.config.workbenchEnabled === false ? { workbenchEnabled: false } : {}
    if (this.internals.runtimeReady !== undefined) return { ...await this.internals.runtimeReady(signal), ...project }
    const env = this.runtimeInstallEnv()
    const distributionConfigured = await resolveDistributionManifest(this.config, env) !== undefined
    const installState = this.runtimeInstallController !== undefined ? 'installing' as const : this.lastInstallState
    const installErrorField = this.lastInstallError === undefined ? {} : { installError: this.lastInstallError }
    const home = await tryResolveMediaRuntimeHome(this.config, env)
    if (home === undefined) {
      return {
        ready: false,
        homeDisplay: '$DSH_HOME/media',
        guidance: 'open the disk image and run 设置视频工具.command',
        source: 'none',
        distributionConfigured,
        installState,
        ...installErrorField,
        ...project,
      }
    }
    const configured = (this.config.mediaRuntimePath?.trim() ?? '') !== ''
    const fromEnv = (env.OCTOPUS_MEDIA_HOME?.trim() ?? '') !== ''
    const managed = !configured && !fromEnv ? await readManagedRuntimeHome(env) : undefined
    const source: MediaRuntimeStatus['source'] = configured
      ? 'configured'
      : fromEnv
        ? 'env'
        : managed === home
          ? 'managed'
          : 'user'
    try {
      const capabilities = await probeRuntimeCapabilities(mediaRuntimeBinaries(home), signal, {
        ...(this.internals.runtimeInstall?.run === undefined ? {} : { run: this.internals.runtimeInstall.run }),
        ...(this.internals.runtimeInstall?.fontExists === undefined ? {} : { fontExists: this.internals.runtimeInstall.fontExists }),
      })
      const record = source === 'managed' ? await readManagedInstallRecord(env).catch(() => undefined) : undefined
      const runtimeVersion = record?.version ?? (capabilities.versionLine || undefined)
      return {
        ready: true,
        homeDisplay: '$DSH_HOME/media',
        guidance: '',
        source,
        subtitleMode: capabilities.subtitleMode,
        libassAvailable: capabilities.libassAvailable,
        chineseFontAvailable: capabilities.chineseFontAvailable,
        ...(capabilities.fontName === undefined ? {} : { fontName: capabilities.fontName }),
        distributionConfigured,
        installState,
        ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
        ...project,
      }
    } catch {
      // Encoder probe failed; keep the recorded home but do not compose.
      return {
        ready: false,
        homeDisplay: '$DSH_HOME/media',
        guidance: 'FFmpeg is missing h264_videotoolbox or aac',
        source,
        distributionConfigured,
        installState,
        ...installErrorField,
        ...project,
      }
    }
  }

  /**
   * User-initiated installation of verified FFmpeg/ffprobe binaries into `$DSH_HOME/media/runtime/darwin-arm64`.
   * @param callerSignal - caller lifetime.
   * @returns updated runtime status after verification and promotion.
   */
  async installRuntime(callerSignal: AbortSignal): Promise<MediaRuntimeStatus> {
    if (this.config.workbenchEnabled === false) {
      throw new MediaError('workbench-disabled', 'The video workbench is disabled')
    }
    if (this.runtimeInstallController !== undefined) {
      throw new MediaError('install-in-progress', 'Video tools installation is already running')
    }
    const controller = new AbortController()
    this.runtimeInstallController = controller
    this.lastInstallState = 'idle'
    this.lastInstallError = undefined
    const signal = AbortSignal.any([callerSignal, controller.signal])
    try {
      await installMediaRuntime(this.config, signal, this.internals.runtimeInstall)
      this.lastInstallState = 'idle'
      this.lastInstallError = undefined
      return await this.runtimeStatus(callerSignal)
    } catch (error) {
      if (error instanceof MediaError && error.code === 'install-cancelled') {
        this.lastInstallState = 'cancelled'
        this.lastInstallError = undefined
      } else {
        this.lastInstallState = 'failed'
        this.lastInstallError = error instanceof Error ? error.message : String(error)
      }
      throw error
    } finally {
      if (this.runtimeInstallController === controller) {
        this.runtimeInstallController = undefined
      }
    }
  }

  /**
   * Abort an in-flight user-initiated FFmpeg/ffprobe installation.
   * @returns true when an active installation was signalled to abort.
   */
  cancelRuntimeInstall(): boolean {
    if (this.config.workbenchEnabled === false) {
      throw new MediaError('workbench-disabled', 'The video workbench is disabled')
    }
    if (this.runtimeInstallController === undefined) return false
    this.lastInstallState = 'cancelled'
    this.runtimeInstallController.abort()
    return true
  }

  /**
   * User-initiated detection of an existing Homebrew FFmpeg/ffprobe installation.
   * @param signal - caller lifetime.
   * @returns whether a qualifying Homebrew pair was found plus updated status.
   */
  async detectRuntime(signal: AbortSignal): Promise<{ readonly detected: boolean; readonly status: MediaRuntimeStatus }> {
    if (this.config.workbenchEnabled === false) {
      throw new MediaError('workbench-disabled', 'The video workbench is disabled')
    }
    const found = await detectHomebrewRuntime(signal, this.internals.runtimeInstall)
    if (found !== undefined) {
      this.lastInstallState = 'idle'
      this.lastInstallError = undefined
    }
    return {
      detected: found !== undefined,
      status: await this.runtimeStatus(signal),
    }
  }

  /**
   * List retained works without activating a session.
   * @param filter - optional workspace or session filter.
   * @returns catalogue rows.
   */
  listWorks(filter: { workspaceId?: string; sessionId?: string } = {}): Promise<readonly MediaArtifactRecord[]> {
    return listWorks(filter)
  }

  /**
   * List system and cloned voices.
   * @returns catalogue rows.
   */
  listVoices(): Promise<readonly MediaVoiceRecord[]> {
    return listVoices()
  }

  /**
   * Open a registered work in the system default application.
   * @param artifactId - opaque catalogue id.
   * @param signal - caller lifetime.
   * @returns model-safe open wording.
   */
  async openWork(artifactId: string, signal: AbortSignal): Promise<{ requested: true; message: string }> {
    await openMediaFile(await this.resolveWorkPath(artifactId), signal)
    return { requested: true, message: SYSTEM_OPEN_REQUESTED }
  }

  /**
   * Reveal a registered work in the file manager.
   * @param artifactId - opaque catalogue id.
   * @param signal - caller lifetime.
   * @returns model-safe open wording.
   */
  async revealWork(artifactId: string, signal: AbortSignal): Promise<{ requested: true; message: string }> {
    await revealMediaFile(await this.resolveWorkPath(artifactId), signal)
    return { requested: true, message: SYSTEM_OPEN_REQUESTED }
  }

  /**
   * Copyable absolute path for a registered work.
   * @param artifactId - opaque catalogue id.
   * @returns absolute path.
   */
  async copyWorkPath(artifactId: string): Promise<{ path: string }> {
    return { path: await this.resolveWorkPath(artifactId) }
  }

  /**
   * Copy a registered work into a user-chosen directory.
   * @param artifactId - opaque catalogue id.
   * @param destDir - absolute destination directory.
   * @param filename - basename only.
   * @returns written path.
   */
  async saveWorkAs(artifactId: string, destDir: string, filename: string): Promise<{ path: string }> {
    if (!isAbsolute(destDir)) {
      throw new MediaError('path-not-absolute', 'save-as directory must be absolute')
    }
    if (filename.includes('/') || filename.includes('\\') || filename === '' || filename === '.' || filename === '..') {
      throw new MediaError('import-rejected', 'save-as filename is invalid')
    }
    const dest = join(destDir, filename)
    try {
      await access(dest)
      throw new MediaError('save-as-exists', 'save-as destination already exists')
    } catch (error: unknown) {
      if (error instanceof MediaError) throw error
      if (!isMissingPath(error)) throw error
    }
    await copyFile(await this.resolveWorkPath(artifactId), dest)
    return { path: dest }
  }

  /**
   * Admit selected bytes into managed storage.
   * @param request - filename and bytes.
   * @param sessionId - owning session.
   * @param workspaceId - optional workspace.
   * @returns committed artifact.
   */
  async importBytes(
    request: ImportBytes,
    sessionId: string,
    workspaceId: string | undefined,
  ): Promise<MediaArtifactRecord> {
    const artifact = await admitImportBytes(request, sessionId, workspaceId, this.config)
    await upsertWork(artifact)
    return artifact
  }

  /** Run a local workspace project operation or runtime management command.
   * @param request - operation authorized by the Session Controller.
   * @param signal - caller lifetime.
   * @returns project data, draft, preview, runtime status, or committed export.
   */
  async videoProject(request: SessionVideoProjectRequest, signal: AbortSignal): Promise<SessionVideoProjectResult> {
    const readOnlyWhenDisabled = new Set([
      'preview',
      'readAudio',
      'list',
      'listAll',
      'get',
      'budget',
      'generationStatus',
      'openSource',
      'releasePreview',
    ])
    if (this.config.workbenchEnabled === false && !readOnlyWhenDisabled.has(request.operation.kind)) {
      throw new MediaError('workbench-disabled', 'The video workbench is disabled')
    }
    if (request.operation.kind === 'runtimeInstall') {
      return { kind: 'runtimeInstall', status: await this.installRuntime(signal) }
    }
    if (request.operation.kind === 'runtimeDetect') {
      const detected = await this.detectRuntime(signal)
      return { kind: 'runtimeDetect', detected: detected.detected, status: detected.status }
    }
    if (request.operation.kind === 'runtimeCancel') {
      const cancelled = this.cancelRuntimeInstall()
      return { kind: 'runtimeCancel', cancelled, status: await this.runtimeStatus(signal) }
    }
    if (request.operation.kind === 'budget') {
      return this.projectBudget(request.workspaceId, request.sessionId, request.operation.projectId, signal)
    }
    if (request.operation.kind === 'draftTopic') {
      return this.draftTopic(request.workspaceId, request.operation, signal)
    }
    if (request.operation.kind === 'proposeGeneration') {
      return this.proposeGeneration(request.workspaceId, request.operation, signal)
    }
    if (request.operation.kind === 'confirmGeneration') {
      return this.confirmGeneration(request.workspaceId, request.operation, signal)
    }
    if (request.operation.kind === 'cancelGeneration') {
      return this.cancelGeneration(request.workspaceId, request.operation, signal)
    }
    if (request.operation.kind === 'generationStatus') {
      return this.generationStatus(request.workspaceId, request.operation.projectId, signal)
    }
    return runVideoProject(request, this.config, signal, this.videoProjectHostBridge())
  }

  /** List media that the current workspace can use in a local project.
   * @param owner - the calling agent.
   * @returns up to 24 recent workspace assets.
   */
  async conversationProjectAssets(owner: Agent): Promise<readonly MediaArtifactRecord[]> {
    const workspaceId = this.currentWorkspaceId(owner.session.id)
    if (workspaceId === undefined || this.config.workbenchEnabled === false) {
      throw new MediaError('project-missing', 'Open an enabled workspace before listing project assets')
    }
    return (await this.listWorks({ workspaceId })).slice(0, 24)
  }

  /** Save a local project from a live conversation session in its current workspace.
   * @param owner - the calling agent.
   * @param operation - proposed local project revision.
   * @param signal - caller lifetime.
   * @returns the saved project and immutable revision.
   */
  async saveConversationProject(
    owner: Agent, operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'save' }>, signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'save' }>> {
    const dedicatedBinding = dedicatedProjectSessionBinding(owner.session.id, this.runtimeInstallEnv())
    if (dedicatedBinding !== undefined && operation.projectId !== dedicatedBinding.projectId) {
      throw new MediaError('project-missing', 'Backing session may only save its own video project')
    }
    let workspaceId = this.currentWorkspaceId(owner.session.id)
    if (workspaceId !== undefined && dedicatedBinding !== undefined && workspaceId !== dedicatedBinding.workspaceId) {
      throw new MediaError('project-missing', 'Backing session workspace does not match its video project')
    }
    if (workspaceId === undefined && dedicatedBinding !== undefined && operation.projectId === dedicatedBinding.projectId) {
      const registry = this.seam('workspaceRegistry') as {
        archivedSessionIds?: readonly SessionId[]
      } | undefined
      if (registry?.archivedSessionIds?.includes(owner.session.id) === true) {
        throw new MediaError('project-missing', 'Archived backing session cannot save video projects')
      }
      const bridge = this.videoProjectHostBridge()
      const authorizedWorkspace = bridge.listWorkspaces?.().find(item => item.id === dedicatedBinding.workspaceId)
      if (authorizedWorkspace !== undefined) {
        const located = await resolveProjectLocation(operation.projectId, authorizedWorkspace.id, bridge)
          .catch(() => undefined)
        if (located?.backingSessionId === owner.session.id && located.project.sessionStatus === 'dedicated') {
          workspaceId = located.workspaceId
        }
      }
    }
    if (workspaceId === undefined) throw new MediaError('project-missing', 'Open a workspace before saving the video project')
    const works = new Map((await this.listWorks({ workspaceId })).map(item => [String(item.artifactId), item]))
    const assetIds = new Set<string>(operation.shots.flatMap(shot => (shot.artifactId === undefined ? [] : [shot.artifactId])))
    for (const narration of operation.tracks?.narration ?? []) assetIds.add(narration.artifactId)
    if (operation.tracks?.musicId !== undefined) assetIds.add(operation.tracks.musicId)
    if (operation.tracks?.subtitlesId !== undefined) assetIds.add(operation.tracks.subtitlesId)
    const assetRefs = [...assetIds].flatMap((id) => {
      const work = works.get(id)
      return work === undefined ? [] : [{ artifactId: work.artifactId, name: work.name, kind: classifyImportName(work.file) }]
    })
    const sourceShots = operation.source?.shots ?? operation.shots.map((shot, index) => {
      const work = shot.artifactId === undefined ? undefined : works.get(shot.artifactId)
      return {
        label: shot.label ?? work?.name ?? `镜头 ${index + 1}`,
        ...(shot.durationSeconds === undefined ? {} : { durationSeconds: shot.durationSeconds }),
        ...(shot.artifactId === undefined ? {} : { assetRef: shot.artifactId }),
      }
    })
    const shouldWriteSource = operation.projectId === undefined || operation.source !== undefined
    const enrichedOperation: Extract<SessionVideoProjectRequest['operation'], { kind: 'save' }> = {
      ...operation,
      ...(shouldWriteSource
        ? {
          source: {
            sessionId: owner.session.id,
            ...(operation.source?.copy === undefined ? {} : { copy: operation.source.copy }),
            ...(sourceShots.length === 0 ? {} : { shots: sourceShots }),
            ...(assetRefs.length === 0 ? {} : { assetRefs }),
          },
        }
        : {}),
    }
    const result = await this.videoProject({ workspaceId, sessionId: owner.session.id, operation: enrichedOperation }, signal)
    if (result.kind !== 'save') throw new MediaError('project-invalid', 'The video project was not saved')
    const attempt = this.activeTopicDraftsBySession.get(owner.session.id)
    if (
      attempt !== undefined
      && attempt.phase === 'running'
      && attempt.projectId === result.project.projectId
    ) {
      const savedRevision = result.project.revisions[0]?.revision ?? 0
      if (savedRevision > attempt.expectedRevision) {
        attempt.saved = true
        this.clearTopicDraftAttempt(attempt)
        this.topicDraftStates.set(attempt.projectId, { status: 'completed' })
      }
    }
    return result
  }

  /** Read the current local inputs before asking for a video generation decision.
   * @param owner - calling agent.
   * @param args - chosen provider and input identities.
   * @returns checksums in input order.
   */
  async videoInputHashes(owner: Agent, args: CreateVideoArgs): Promise<readonly string[]> {
    const images = await this.resolveVideoImages(owner, args.imageIds, args.imageMode)
    return images.map(image => sha256Bytes(image.bytes))
  }

  /**
   * Start a paid video job after the caller has a live owner and approval.
   * @param owner - live agent.
   * @param args - validated generation args.
   * @param approval - hash-bound confirmation.
   * @returns durable request id and process-local job id.
   */
  async createVideo(
    owner: Agent,
    args: CreateVideoArgs,
    approval: MediaApprovalInput,
  ): Promise<{ requestId: MediaRequestId; jobId: JobId }> {
    if (args.provider === 'seedance') {
      const current = this.seedanceRoute()
      if (args.seedanceRoute.baseUrl !== current.baseUrl || args.seedanceRoute.model !== current.model) {
        throw new MediaError('approval-mismatch', 'Seedance settings changed during approval')
      }
      assertSeedanceFormat(args)
      if (args.imageMode === 'first_last' && args.imageIds?.length !== 2) {
        throw new MediaError('image-mode-conflict', 'Seedance first/last mode requires two images')
      }
      if (approval.estimatedYuan < estimateSeedanceYuan(args)) {
        throw new MediaError('approval-mismatch', 'approved spend is below the Seedance estimate')
      }
    }
    const images = await this.resolveVideoImages(owner, args.imageIds, args.imageMode)
    const imageHashes = images.map(image => sha256Bytes(image.bytes))
    if (images.length > 0 && approval.inputHashes !== undefined && !sameImageInputs(args, imageHashes, approval.inputHashes)) {
      throw new MediaError('approval-mismatch', 'image bytes changed after approval')
    }
    const request = await this.reservePaid(owner, approval.estimatedYuan, state => this.approvedRequest(state, {
      ...approval,
      inputHashes: approval.inputHashes ?? imageHashes,
    }, {
      kind: 'video',
      label: args.prompt.slice(0, 80),
      model: args.provider === 'seedance' ? args.seedanceRoute.model : args.model,
      ...args.provider === 'seedance' ? { seedanceBaseUrl: args.seedanceRoute.baseUrl } : {},
    }))
    const jobId = await this.startOwnedJob(
      owner,
      request.label,
      request.requestId,
      signal => this.runVideo(owner, request, args, images, signal),
    )
    return { requestId: request.requestId, jobId }
  }

  /**
   * Start a paid speech job.
   * @param owner - live agent.
   * @param text - narration copy.
   * @param voiceId - system or cloned voice.
   * @param approval - hash-bound confirmation.
   * @returns durable request id and job id.
   */
  async createSpeech(
    owner: Agent,
    text: string,
    voiceId: string,
    approval: MediaApprovalInput,
  ): Promise<{ requestId: MediaRequestId; jobId: JobId }> {
    const voices = await listVoices()
    if (!voices.some(row => row.voiceId === voiceId)) {
      throw new MediaError('voice-unavailable', 'voice is not in the local catalogue')
    }
    const request = await this.reservePaid(owner, approval.estimatedYuan, state => this.approvedRequest(state, approval, {
      kind: 'speech',
      label: text.slice(0, 80),
      model: this.config.ttsModel,
    }))
    const jobId = await this.startOwnedJob(
      owner,
      request.label,
      request.requestId,
      signal => this.runSpeech(owner, request, text, voiceId, signal),
    )
    return { requestId: request.requestId, jobId }
  }

  /** Start one approved MiniMax Image-01 request and register the resulting still.
   * @param owner - owning live agent.
   * @param prompt - approved still description.
   * @param ratio - approved image aspect ratio.
   * @param approval - approval bound to the prompt and ratio.
   * @returns request and job identities.
   */
  async createStill(
    owner: Agent, prompt: string, ratio: string, approval: MediaApprovalInput,
  ): Promise<{ requestId: MediaRequestId; jobId: JobId }> {
    if (prompt.trim() === '' || Array.from(prompt).length > 1500 || !['16:9', '9:16', '1:1'].includes(ratio)
      || approval.estimatedYuan < ESTIMATE_IMAGE_YUAN) {
      throw new MediaError('approval-mismatch', 'Image-01 requires approved copy, ratio, and cost')
    }
    const request = await this.reservePaid(owner, approval.estimatedYuan, state => this.approvedRequest(state, approval, {
      kind: 'import', label: prompt.slice(0, 80), model: 'image-01',
    }))
    const jobId = await this.startOwnedJob(owner, request.label, request.requestId, async (signal) => {
      const transport = await this.transport()
      await this.beginDispatch(owner, request, signal)
      const url = await createImage(transport, prompt, ratio, signal)
      const artifactId = MediaArtifactId(mintMediaId('a'))
      const dir = join(resolveMediaHome(), 'files', artifactId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const staging = join(dir, 'image.download')
      let file: string
      let digest: string
      try {
        await downloadProviderFile(transport, url, staging, signal)
        const bytes = await readFile(staging)
        if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) file = 'image.png'
        else if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) file = 'image.jpg'
        else throw new MediaError('provider-invalid', 'Image-01 returned an unsupported image format')
        digest = sha256Bytes(bytes)
        await rename(staging, join(dir, file))
      } finally {
        await rm(staging, { force: true })
      }
      const artifact: MediaArtifactRecord = {
        artifactId, requestId: request.requestId, kind: 'import', name: file, file, digest,
        sessionId: owner.session.id, createdAt: this.timestamp(), ...await this.inheritedWorkspace(owner.session.id),
      }
      await appendMediaEvent(owner, 'media/artifact', { version: 1, artifact }, this.sessionFlush())
      await upsertWork(artifact)
      return `request ${request.requestId} artifact ${artifactId}`
    })
    return { requestId: request.requestId, jobId }
  }

  /**
   * Clone a voice from a registered import after consent.
   * @param owner - live agent.
   * @param artifactId - imported sample.
   * @param label - display name.
   * @param consent - speaker declaration.
   * @returns new local voice id.
   */
  async cloneVoiceFromArtifact(
    owner: Agent,
    artifactId: string,
    label: string,
    consent: { speakerIsUser: boolean; authorized: boolean },
  ): Promise<{ voiceId: MediaVoiceId }> {
    if (!consent.authorized) {
      throw new MediaError('consent-missing', 'voice clone requires explicit consent')
    }
    const work = await findWork(artifactId)
    if (work === undefined) throw new MediaError('artifact-missing', 'clone sample is not registered')
    if (work.sessionId !== owner.session.id) {
      throw new MediaError('session-mismatch', 'clone sample belongs to another session')
    }
    const path = artifactFilePath(work.artifactId, work.file)
    const digest = await sha256File(path)
    const transport = await this.transport()
    const bytes = await readFile(path)
    const request = await this.reservePaid(owner, ESTIMATE_CLONE_YUAN, () => this.requestRecord({
      kind: 'import',
      label: `clone ${label}`,
      estimatedYuan: ESTIMATE_CLONE_YUAN,
      stage: 'approved',
      promptHash: digest,
      inputHashes: [digest],
    }))
    const signal = new AbortController().signal
    await this.beginDispatch(owner, request, signal)
    const fileId = await uploadVoiceCloneFile(transport, {
      filename: work.file,
      bytes,
    }, signal)
    const voiceId = MediaVoiceId(createCloneVoiceId())
    await cloneVoice(transport, fileId, voiceId, signal)
    const record: MediaVoiceRecord = {
      voiceId,
      label,
      system: false,
      digest,
      consentAt: this.timestamp(),
      speakerIsUser: consent.speakerIsUser,
      requestId: request.requestId,
    }
    await upsertVoice(record)
    return { voiceId }
  }

  /**
   * Join approved clips and optional narration.
   * @param owner - live agent.
   * @param clipIds - artifact ids in join order.
   * @param narrationId - optional narration artifact.
   * @param mix - mix instead of replace.
   * @returns composed artifact.
   */
  async compose(
    owner: Agent,
    clipIds: readonly string[],
    narrationId: string | undefined,
    mix: boolean,
  ): Promise<MediaArtifactRecord> {
    if (clipIds.length === 0 || clipIds.length > this.config.maxClipCount) {
      throw new MediaError('clips-empty', 'compose needs 1 to maxClipCount clips')
    }
    const signal = new AbortController().signal
    const status = await this.runtimeStatus(signal)
    if (!status.ready) throw new MediaError('runtime-unready', status.guidance)
    const home = await tryResolveMediaRuntimeHome(this.config)
    if (home === undefined) throw new MediaError('runtime-missing', status.guidance)
    const clips = []
    for (const id of clipIds) {
      const work = await findWork(id)
      if (work === undefined) throw new MediaError('artifact-missing', 'compose clip is not registered')
      clips.push({ id, path: artifactFilePath(work.artifactId, work.file) })
    }
    let narration: { path: string } | undefined
    if (narrationId !== undefined) {
      const work = await findWork(narrationId)
      if (work === undefined) throw new MediaError('artifact-missing', 'narration is not registered')
      narration = { path: artifactFilePath(work.artifactId, work.file) }
    }
    const artifactId = MediaArtifactId(mintMediaId('a'))
    const request = this.requestRecord({
      kind: 'composed',
      label: 'compose',
      estimatedYuan: 0,
      stage: 'composed',
      artifactId,
    })
    const destDir = join(resolveMediaHome(), 'files', artifactId)
    await mkdir(destDir, { recursive: true })
    const outputPath = join(destDir, 'result.mp4')
    const compose = this.internals.compose ?? composeAudiovisual
    await compose({
      clips,
      outputPath,
      binaries: mediaRuntimeBinaries(home),
      run: runNativeCommand,
      signal,
      ...narration === undefined ? {} : { narration, mixOriginalAudio: mix },
    })
    const digest = await sha256File(outputPath)
    const artifact: MediaArtifactRecord = {
      artifactId,
      requestId: request.requestId,
      kind: 'composed',
      name: '合成.mp4',
      file: 'result.mp4',
      digest,
      sessionId: owner.session.id,
      createdAt: this.timestamp(),
      ...await this.inheritedWorkspace(owner.session.id),
    }
    await appendMediaEvent(owner, 'media/request', { version: 1, request }, this.sessionFlush())
    await appendMediaEvent(owner, 'media/artifact', { version: 1, artifact }, this.sessionFlush())
    await upsertWork(artifact)
    return artifact
  }

  /**
   * Recover known provider tasks for a newly created live agent.
   * @param owner - live agent.
   * @returns started job ids.
   */
  recover(owner: Agent): readonly JobId[] {
    const jobs = this.seam('jobs') as JobRegistry | undefined
    if (jobs === undefined) return []
    return recoverMediaJobs(
      jobs,
      owner,
      this.projectionOf(owner),
      async (request, signal) => {
        if (request.kind === 'video' && request.providerTaskId !== undefined) {
          this.liveGenerationJobs.add(request.requestId)
          try {
            return await this.resumeVideo(owner, request, request.providerTaskId, signal)
          } finally {
            this.liveGenerationJobs.delete(request.requestId)
          }
        }
        return 'nothing to recover'
      },
      request => appendMediaEvent(owner, 'media/stop', {
        version: 1,
        requestId: request.requestId,
      }, this.sessionFlush()),
    )
  }

  /**
   * Estimate used when the provider does not return a charge.
   * @param kind - paid operation.
   * @returns yuan estimate.
   */
  estimateYuan(kind: 'video' | 'speech' | 'clone'): number {
    if (kind === 'video') return ESTIMATE_VIDEO_YUAN
    if (kind === 'speech') return ESTIMATE_TTS_YUAN
    return ESTIMATE_CLONE_YUAN
  }

  private async resolveWorkPath(artifactId: string): Promise<string> {
    const work = await findWork(artifactId)
    if (work === undefined) throw new MediaError('artifact-missing', 'work is not registered')
    return artifactFilePath(work.artifactId, work.file)
  }

  private projectionOf(owner: Agent): MediaProjectionState {
    return this.mediaProjection?.stateOf(owner.session) ?? emptyMediaState()
  }

  private runtimeInstallEnv(): NodeJS.ProcessEnv {
    return this.internals.runtimeInstall?.env ?? process.env
  }

  private videoProjectHostBridge(): VideoProjectHostBridge {
    type SeamWorkspace = {
      id: string
      title: string
      path: string
      sessionIds: readonly SessionId[]
      attachSession?(id: SessionId): Promise<void>
    }
    const registry = this.seam('workspaceRegistry') as {
      list(): readonly SeamWorkspace[]
      get?(id: string): SeamWorkspace | undefined
      create?(path: string, title?: string): Promise<SeamWorkspace>
      archivedSessionIds?: readonly SessionId[]
    } | undefined
    const sessions = this.seam('sessions') as {
      get?(id: SessionId): Session | undefined
      create?(id?: SessionId, options?: { meta?: { cwd?: string } }): Session
      flush?(session: Session): Promise<void>
    } | undefined
    const agents = this.seam('agents') as {
      get?(id: SessionId): Agent | undefined
      create?(options: {
        sessionId?: SessionId
        agentOptions: { provider: string; model: string }
        meta?: { cwd?: string; agentPreset?: string }
        setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
      }): Promise<{ agent: Agent }>
      resume?(options: {
        resumeSessionId: SessionId
        agentOptions: { provider: string; model: string }
        setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
      }): Promise<{ agent: Agent }>
    } | undefined
    const agentPresets = this.seam('agentPresets') as {
      resolve(id?: string): Promise<{ id: string }>
      mount(agentCtx: Context, id?: string): Promise<unknown>
    } | undefined
    const agentDefaultModel = this.seam('agentDefaultModel') as {
      currentSelection(): { provider: string; model: string }
    } | undefined
    const persistence = this.seam('sessionPersistence') as {
      open(id: SessionId, access: 'read', options: { signal: AbortSignal }): Promise<{ close(): Promise<void> }>
    } | undefined
    const userQuestions = this.seam('userQuestions') as {
      pendingOf?(session: Session): readonly PendingUserQuestion[]
    } | undefined

    return {
      ...(registry === undefined ? {} : {
        listWorkspaces: () => registry.list(),
        ensureDefaultWorkspace: async () => {
          const defaultDir = join(resolveMediaHome(this.runtimeInstallEnv()), 'default-workspace')
          await mkdir(defaultDir, { recursive: true })
          if (this.defaultWorkspacePromise === undefined) {
            this.defaultWorkspacePromise = (async () => {
              const existing = registry.list().find(item => resolve(item.path) === resolve(defaultDir))
              if (existing !== undefined) return { id: existing.id, title: existing.title, path: existing.path }
              if (registry.create === undefined) {
                throw new MediaError('workspace-mismatch', 'Workspace registry cannot create the default video workspace')
              }
              const created = await registry.create(defaultDir, '视频创作工作区')
              return { id: created.id, title: created.title, path: created.path }
            })().catch((_error: unknown) => {
              this.defaultWorkspacePromise = undefined
              throw _error
            })
          }
          return await this.defaultWorkspacePromise
        },
        ensureBackingSession: async (workspaceId, sessionId) => {
          const workspace = registry.get?.(workspaceId)
            ?? registry.list().find(item => item.id === workspaceId)
          if (workspace === undefined) {
            throw new MediaError('workspace-mismatch', 'Project workspace is unavailable')
          }
          if (workspace.sessionIds.includes(sessionId)) return
          const cwd = typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : undefined
          if (cwd === undefined) return
          await mkdir(cwd, { recursive: true })
          const liveSession = sessions?.get?.(sessionId)
          if (liveSession === undefined) {
            let existsInPersistence = false
            if (persistence !== undefined) {
              const check = await persistence.open(sessionId, 'read', { signal: new AbortController().signal }).catch(() => undefined)
              if (check !== undefined) {
                existsInPersistence = true
                await check.close()
              }
            }
            if (!existsInPersistence) {
              if (agents?.create !== undefined && agentDefaultModel !== undefined) {
                try {
                  const preset = agentPresets === undefined ? undefined : await agentPresets.resolve('standard').catch(() => undefined)
                  const { agent } = await agents.create({
                    sessionId,
                    agentOptions: agentDefaultModel.currentSelection(),
                    meta: {
                      cwd,
                      ...(preset === undefined ? {} : { agentPreset: preset.id }),
                    },
                    setup: preset === undefined || agentPresets === undefined
                      ? () => {}
                      : async (agentCtx) => { await agentPresets.mount(agentCtx, preset.id) },
                  })
                  await sessions?.flush?.(agent.session)
                } catch {
                  if (sessions?.create !== undefined) {
                    const created = sessions.create(sessionId, { meta: { cwd } })
                    await sessions.flush?.(created)
                  }
                }
              } else if (sessions?.create !== undefined) {
                const created = sessions.create(sessionId, { meta: { cwd } })
                await sessions.flush?.(created)
              }
            }
          }
          if (workspace.attachSession !== undefined) {
            await workspace.attachSession(sessionId)
          }
        },
        isSourceAccessible: async (projectWorkspaceId, sourceSessionId) => {
          if (registry.archivedSessionIds?.includes(sourceSessionId)) return false
          const workspace = registry.get?.(projectWorkspaceId)
            ?? registry.list().find(item => item.id === projectWorkspaceId)
          if (workspace === undefined || !workspace.sessionIds.includes(sourceSessionId)) return false
          if (sessions?.get?.(sourceSessionId) !== undefined) return true
          if (persistence !== undefined) {
            const handle = await persistence.open(sourceSessionId, 'read', { signal: new AbortController().signal }).catch(() => undefined)
            if (handle === undefined) return false
            await handle.close()
          }
          return true
        },
      }),
      pendingApprovalCount: (sessionId) => {
        const live = sessions?.get?.(sessionId)
        const projectedCount = live !== undefined && userQuestions?.pendingOf !== undefined
          ? userQuestions.pendingOf(live).length
          : 0
        let liveProposalCount = 0
        for (const pending of this.pendingProposalQuestions.values()) {
          if (pending.backingSessionId === sessionId && !pending.settled) {
            liveProposalCount += 1
          }
        }
        return projectedCount + liveProposalCount
      },
      ...(this.internals.now === undefined ? {} : { now: this.internals.now }),
    }
  }

  private async projectBudget(
    explicitWorkspaceId: string | undefined, sessionId: SessionId | undefined, projectId: string, signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'budget' }>> {
    const bridge = this.videoProjectHostBridge()
    const resolved = await resolveProjectBudgetContext(projectId, explicitWorkspaceId, bridge)
    const workspaceId = resolved.workspaceId
    const targetSessionId = sessionId ?? resolved.backingSessionId
    const { works, missing } = await projectBudgetSources(workspaceId, projectId)
    const active = targetSessionId === undefined ? undefined : await this.budgetState(targetSessionId, signal)
    const session = {
      ...spentBudget(active ?? emptyMediaState()),
      maxCalls: this.config.maxPaidCallsPerSession, maxYuan: this.config.maxEstimatedSpendYuan,
    }
    const selected = new Map<string, MediaRequestRecord>()
    let unavailableSources = missing
    const sessions = new Map<SessionId, MediaProjectionState | undefined>(
      targetSessionId === undefined ? [] : [[targetSessionId, active]],
    )
    for (const work of works) {
      signal.throwIfAborted()
      if (!sessions.has(work.sessionId)) sessions.set(work.sessionId, await this.budgetState(work.sessionId, signal))
      const source = sessions.get(work.sessionId)
      if (source === undefined) {
        unavailableSources += 1
        continue
      }
      const paid = source.requests[work.requestId]
      if (paid !== undefined) selected.set(work.requestId, paid)
    }
    const project = { ...spentBudget({ ...emptyMediaState(), requests: Object.fromEntries(selected) }), unavailableSources }
    return { kind: 'budget', session, project }
  }

  private async budgetState(sessionId: SessionId, signal: AbortSignal): Promise<MediaProjectionState | undefined> {
    const sessions = this.seam('sessions') as { get?: (id: SessionId) => Session | undefined } | undefined
    const session = sessions?.get?.(sessionId)
    if (session !== undefined && this.mediaProjection !== undefined) return this.mediaProjection.stateOf(session)
    const storage = this.seam('sessionPersistence') as {
      open(id: SessionId, access: 'read', options: { signal: AbortSignal }): Promise<{
        read(offset: undefined, length: undefined, options: { signal: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
        close(): Promise<void>
      }>
    } | undefined
    if (storage === undefined) return undefined
    const handle = await storage.open(sessionId, 'read', { signal }).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return undefined
      throw error
    })
    if (handle === undefined) return undefined
    try {
      const { events } = await handle.read(undefined, undefined, { signal })
      return events.reduce(applyMediaEvent, emptyMediaState())
    } finally {
      await handle.close()
    }
  }

  private seam(name: string): unknown {
    return optionalHostSeam(this.ctx, name)
  }

  private sessionFlush(): SessionFlush | undefined {
    const injected = this.internals.flush
    if (injected !== undefined) return injected
    const sessions = this.seam('sessions') as { flush: SessionFlush } | undefined
    if (sessions?.flush === undefined) return undefined
    return sessions.flush.bind(sessions)
  }

  private async withPaidLock<T>(owner: Agent, operation: () => Promise<T>): Promise<T> {
    const dir = join(resolveMediaHome(), 'paid-reservations')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const id = sha256Bytes(Buffer.from(owner.session.id))
    return await withFileLock(join(dir, id), operation)
  }

  private async reservePaid(
    owner: Agent, estimate: number, prepare: (state: MediaProjectionState) => MediaRequestRecord,
  ): Promise<MediaRequestRecord> {
    return await this.withPaidLock(owner, async () => {
      const state = this.projectionOf(owner)
      assertBudgetAllows(state, this.config, estimate)
      const request = prepare(state)
      if (request.promptHash === undefined || request.estimatedYuan <= 0) {
        throw new MediaError('approval-required', 'A priced approval bound to the request is required')
      }
      const flush = this.sessionFlush()
      await appendMediaEvent(owner, 'media/request', { version: 1, request }, flush)
      await appendMediaEvent(owner, 'media/approval', {
        version: 1, requestId: request.requestId, inputHashes: request.inputHashes,
        promptHash: request.promptHash, estimatedYuan: request.estimatedYuan,
      }, flush)
      return request
    })
  }

  private async beginDispatch(owner: Agent, request: MediaRequestRecord, signal: AbortSignal): Promise<void> {
    await this.withPaidLock(owner, async () => {
      signal.throwIfAborted()
      const entry = this.projectionOf(owner).requests[request.requestId]
      if (entry !== undefined && entry.stage !== 'approved') {
        throw new MediaError('approval-mismatch', 'An approved request can only dispatch once')
      }
      await appendMediaEvent(owner, 'media/request', { version: 1, request: { ...request, stage: 'submitted' } }, this.sessionFlush())
    })
  }

  private async releaseUnsent(owner: Agent, requestId: MediaRequestId): Promise<void> {
    await this.withPaidLock(owner, async () => {
      const current = this.projectionOf(owner).requests[requestId]
      if (current?.stage === 'approved') {
        const request = { ...current, stage: 'stopped' as const, stopIntent: true, estimatedYuan: 0 }
        await appendMediaEvent(owner, 'media/request', { version: 1, request }, this.sessionFlush())
      }
    })
  }

  private approvedRequest(
    state: MediaProjectionState,
    approval: MediaApprovalInput,
    partial: {
      kind: MediaWorkKind
      label: string
      model: string
      seedanceBaseUrl?: string
    },
  ): MediaRequestRecord {
    const inputHashes = approval.inputHashes ?? []
    if (approval.requestId !== undefined) {
      const existing = state.requests[approval.requestId]
      if (existing === undefined) {
        throw new MediaError('approval-required', 'approved request is not in the session')
      }
      if (existing.stage !== 'proposed') {
        throw new MediaError('approval-mismatch', 'Existing media request has already been reserved or dispatched')
      }
      if (existing.kind !== partial.kind
        || ((existing.model !== undefined || partial.seedanceBaseUrl !== undefined) && existing.model !== partial.model)
        || existing.seedanceBaseUrl !== partial.seedanceBaseUrl) {
        throw new MediaError('approval-mismatch', 'approved media operation or model changed')
      }
      if (partial.seedanceBaseUrl !== undefined && existing.providerTaskId !== undefined) {
        throw new MediaError('approval-mismatch', 'Seedance request already has a provider task')
      }
      assertApprovalMatches(existing, {
        requestId: existing.requestId,
        inputHashes,
        promptHash: approval.promptHash,
        estimatedYuan: approval.estimatedYuan,
      })
      return {
        ...existing,
        stage: 'approved',
        promptHash: approval.promptHash,
        inputHashes,
        estimatedYuan: approval.estimatedYuan,
      }
    }
    return this.requestRecord({
      kind: partial.kind,
      label: partial.label,
      estimatedYuan: approval.estimatedYuan,
      stage: 'approved',
      inputHashes,
      promptHash: approval.promptHash,
      model: partial.model,
      ...partial.seedanceBaseUrl === undefined ? {} : { seedanceBaseUrl: partial.seedanceBaseUrl },
    })
  }

  private async startOwnedJob(
    owner: Agent,
    label: string,
    requestId: MediaRequestId,
    work: (signal: AbortSignal) => Promise<string>,
  ): Promise<JobId> {
    const jobs = this.seam('jobs') as JobRegistry | undefined
    try {
      if (jobs === undefined) throw new MediaError('task-failed', 'background jobs are unavailable')
      this.liveGenerationJobs.add(requestId)
      return startMediaJob({
        jobs,
        owner: owner.session.id,
        label,
        work: async (signal) => {
          try {
            return await work(signal)
          } catch (error) {
            await this.releaseUnsent(owner, requestId)
            const current = this.projectionOf(owner).requests[requestId]
            if (!signal.aborted && current !== undefined && current.stopIntent !== true
              && (current.stage === 'submitted' || current.stage === 'running')) {
              const failure = error instanceof Error ? error.message : String(error)
              await appendMediaEvent(owner, 'media/request', {
                version: 1,
                request: { ...current, stage: 'failed', failure },
              }, this.sessionFlush())
            }
            throw error
          } finally {
            this.liveGenerationJobs.delete(requestId)
          }
        },
        onStop: async () => {
          this.liveGenerationJobs.delete(requestId)
          await this.releaseUnsent(owner, requestId)
          await appendMediaEvent(owner, 'media/stop', { version: 1, requestId }, this.sessionFlush())
        },
      })
    } catch (error: unknown) {
      this.liveGenerationJobs.delete(requestId)
      await this.releaseUnsent(owner, requestId)
      if (isMissingJobController(error)) {
        throw new MediaError('task-failed', 'background jobs are unavailable')
      }
      throw error
    }
  }

  private currentWorkspaceId(sessionId: string): string | undefined {
    const registry = this.seam('workspaceRegistry') as {
      list: () => readonly { id: string; sessionIds: readonly string[] }[]
    } | undefined
    return registry?.list().find(workspace => workspace.sessionIds.includes(sessionId))?.id
  }

  private async inheritedWorkspace(sessionId: string): Promise<{ workspaceId: string } | Record<string, never>> {
    const current = this.currentWorkspaceId(sessionId)
    if (current !== undefined) return { workspaceId: current }
    const existing = await listWorks({ sessionId })
    const workspaceId = existing.find(row => row.workspaceId !== undefined)?.workspaceId
    return workspaceId === undefined ? {} : { workspaceId }
  }

  private async resolveVideoImages(
    owner: Agent,
    imageIds: readonly string[] | undefined,
    imageMode: 'reference' | 'first_last' | undefined,
  ): Promise<readonly VideoImageInput[]> {
    if (imageIds === undefined || imageIds.length === 0) return []
    if (imageMode === 'first_last' && imageIds.length !== 2) {
      throw new MediaError('image-mode-conflict', 'first/last-frame mode needs exactly two images')
    }
    const workspaceId = this.currentWorkspaceId(owner.session.id)
    const images: VideoImageInput[] = []
    for (const [index, id] of imageIds.entries()) {
      const work = await findWork(id)
      if (work === undefined || (work.sessionId !== owner.session.id
        && (workspaceId === undefined || work.workspaceId !== workspaceId))) {
        throw new MediaError('artifact-missing', 'video image is unavailable in the current workspace')
      }
      const role = imageMode === 'first_last'
        ? index === 0 ? 'first_frame' : 'last_frame'
        : 'reference'
      const bytes = await readFile(artifactFilePath(work.artifactId, work.file))
      images.push({
        role,
        mediaType: imageMediaType(work.name),
        bytes,
      })
    }
    return images
  }

  private requestRecord(partial: {
    kind: MediaWorkKind
    label: string
    estimatedYuan: number
    stage: MediaRequestRecord['stage']
    model?: string
    seedanceBaseUrl?: string
    promptHash?: string
    artifactId?: MediaArtifactId
    inputHashes?: readonly string[]
  }): MediaRequestRecord {
    return {
      requestId: MediaRequestId(mintMediaId('r')),
      kind: partial.kind,
      stage: partial.stage,
      label: partial.label,
      inputHashes: partial.inputHashes ?? [],
      estimatedYuan: partial.estimatedYuan,
      ...partial.model === undefined ? {} : { model: partial.model },
      ...partial.seedanceBaseUrl === undefined ? {} : { seedanceBaseUrl: partial.seedanceBaseUrl },
      ...partial.promptHash === undefined ? {} : { promptHash: partial.promptHash },
      ...partial.artifactId === undefined ? {} : { artifactId: partial.artifactId },
    }
  }

  private async transport(): Promise<MinimaxTransport> {
    if (this.internals.transport !== undefined) return this.internals.transport
    const credentials = this.internals.credentials
      ?? this.seam('credentials') as MinimaxCredentialLookup | undefined
    if (credentials === undefined) {
      throw new MediaError('credential-missing', 'MINIMAX_API_KEY is not configured')
    }
    const apiKey = await resolveMinimaxApiKey(credentials, MINIMAX_API_KEY_REF)
    return createMinimaxTransport({ apiKey })
  }

  private async arkKey(): Promise<string> {
    const credentials = this.internals.credentials
      ?? this.seam('credentials') as MinimaxCredentialLookup | undefined
    const key = (await credentials?.resolve(ARK_API_KEY_REF))?.value.trim()
    if (!key) throw new MediaError('credential-missing', 'Configure ARK_API_KEY in Settings → Models → Volcengine Ark')
    return key
  }

  private async runVideo(
    owner: Agent,
    request: MediaRequestRecord,
    args: CreateVideoArgs,
    images: readonly VideoImageInput[],
    signal: AbortSignal,
  ): Promise<string> {
    let resolved = images
    if (args.imageIds !== undefined && args.imageIds.length > 0) {
      resolved = await this.resolveVideoImages(owner, args.imageIds, args.imageMode)
      const hashes = resolved.map(image => sha256Bytes(image.bytes))
      if (!sameImageInputs(args, hashes, request.inputHashes)) {
        throw new MediaError('approval-mismatch', 'image bytes changed after approval')
      }
    }
    let arkKey: string | undefined
    let taskId: string
    if (args.provider === 'seedance') {
      arkKey = await this.arkKey()
      const route = this.seedanceRoute()
      if (request.seedanceBaseUrl !== route.baseUrl || request.model !== route.model) {
        throw new MediaError('approval-mismatch', 'Seedance route changed before submission')
      }
      await this.beginDispatch(owner, request, signal)
      taskId = await createSeedanceTask(arkKey, { ...args, model: args.seedanceRoute.model, images: resolved },
        AbortSignal.any([signal, AbortSignal.timeout(this.config.pollTimeoutMs)]), this.internals.seedanceFetch,
        request.seedanceBaseUrl)
    } else {
      const transport = await this.transport()
      await this.beginDispatch(owner, request, signal)
      taskId = await createVideoTask(transport, { ...args, images: resolved }, signal)
    }
    await appendMediaEvent(owner, 'media/task', {
      version: 1, requestId: request.requestId, providerTaskId: taskId,
    }, this.sessionFlush())
    return this.resumeVideo(owner, request, taskId, signal, arkKey)
  }

  private async resumeVideo(
    owner: Agent,
    request: MediaRequestRecord,
    taskId: string,
    signal: AbortSignal,
    submittedWithArkKey?: string,
  ): Promise<string> {
    const timing = { intervalMs: this.config.pollIntervalMs, timeoutMs: this.config.pollTimeoutMs }
    let downloadUrl: string | undefined
    let downloadTransport: Pick<MinimaxTransport, 'fetch'>
    if (request.seedanceBaseUrl !== undefined || request.model === SEEDANCE_MODEL) {
      const baseUrl = request.seedanceBaseUrl ?? SEEDANCE_BASE_URL
      if (submittedWithArkKey === undefined && baseUrl !== this.seedanceRoute().baseUrl) {
        throw new MediaError('provider-invalid', 'Restore the original Seedance API address before recovering this task')
      }
      const arkKey = submittedWithArkKey ?? await this.arkKey()
      if (submittedWithArkKey === undefined && baseUrl !== this.seedanceRoute().baseUrl) {
        throw new MediaError('provider-invalid', 'Seedance API address changed before recovery')
      }
      const fetchImpl = this.internals.seedanceFetch ?? fetch
      downloadUrl = await waitForSeedanceTask(arkKey, taskId, signal, timing, fetchImpl, baseUrl)
      downloadTransport = { fetch: fetchImpl }
    } else {
      const transport = await this.transport()
      downloadUrl = (await waitForVideoTask(transport, taskId, signal, timing)).downloadUrl
      downloadTransport = transport
    }
    if (downloadUrl === undefined) throw new MediaError('provider-invalid', 'video task has no download URL')
    const artifactId = MediaArtifactId(mintMediaId('a'))
    const destDir = join(resolveMediaHome(), 'files', artifactId)
    await mkdir(destDir, { recursive: true })
    const destPath = join(destDir, 'result.mp4')
    await downloadProviderFile(downloadTransport, downloadUrl, destPath, signal)
    const digest = await sha256File(destPath)
    const artifact: MediaArtifactRecord = {
      artifactId,
      requestId: request.requestId,
      kind: 'video',
      name: '样片.mp4',
      file: 'result.mp4',
      digest,
      sessionId: owner.session.id,
      createdAt: this.timestamp(),
      ...await this.inheritedWorkspace(owner.session.id),
    }
    await appendMediaEvent(owner, 'media/artifact', { version: 1, artifact }, this.sessionFlush())
    await upsertWork(artifact)
    return `request ${request.requestId} artifact ${artifactId}`
  }

  private async runSpeech(
    owner: Agent,
    request: MediaRequestRecord,
    text: string,
    voiceId: string,
    signal: AbortSignal,
  ): Promise<string> {
    const transport = await this.transport()
    await this.beginDispatch(owner, request, signal)
    const result = await synthesizeSpeech(transport, {
      model: this.config.ttsModel,
      text,
      voiceId,
    }, signal)
    const artifactId = MediaArtifactId(mintMediaId('a'))
    const destDir = join(resolveMediaHome(), 'files', artifactId)
    await mkdir(destDir, { recursive: true })
    const destPath = join(destDir, 'speech.mp3')
    await writeFile(destPath, result.audio)
    const digest = sha256Bytes(result.audio)
    const durationSeconds = result.durationMs !== undefined && result.durationMs > 0
      ? Number((result.durationMs / 1000).toFixed(3))
      : undefined
    const artifact: MediaArtifactRecord = {
      artifactId,
      requestId: request.requestId,
      kind: 'speech',
      name: '配音.mp3',
      file: 'speech.mp3',
      digest,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      sessionId: owner.session.id,
      createdAt: this.timestamp(),
      ...await this.inheritedWorkspace(owner.session.id),
    }
    await appendMediaEvent(owner, 'media/artifact', { version: 1, artifact }, this.sessionFlush())
    await upsertWork(artifact)
    const voices = await listVoices()
    const used = voices.find(row => row.voiceId === voiceId)
    if (used !== undefined) {
      await upsertVoice({ ...used, lastFormalAt: this.timestamp() })
    }
    return `request ${request.requestId} artifact ${artifactId}`
  }

  private async resolveBackingAgent(
    workspaceId: string,
    sessionId: SessionId,
    signal: AbortSignal,
  ): Promise<Agent> {
    const agents = this.seam('agents') as {
      get?(id: SessionId): Agent | undefined
      create?(options: {
        sessionId?: SessionId
        agentOptions: { provider: string; model: string }
        meta?: { cwd?: string; agentPreset?: string }
        setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
      }): Promise<{ agent: Agent }>
      resume?(options: {
        resumeSessionId: SessionId
        agentOptions: { provider: string; model: string }
        setup?: (agentCtx: Context, agent: Agent) => void | Promise<void>
      }): Promise<{ agent: Agent }>
    } | undefined
    const live = agents?.get?.(sessionId)
    if (live !== undefined) return live

    const sessionController = this.seam('sessionController') as {
      resolveAgent?(id: SessionId): Promise<{ agent: Agent } | { error: unknown }>
    } | undefined
    if (sessionController?.resolveAgent !== undefined) {
      const resolved = await sessionController.resolveAgent(sessionId)
      if ('agent' in resolved) return resolved.agent
    }

    const bridge = this.videoProjectHostBridge()
    if (bridge.ensureBackingSession !== undefined) {
      await bridge.ensureBackingSession(workspaceId, sessionId)
    }
    const afterEnsure = agents?.get?.(sessionId)
    if (afterEnsure !== undefined) return afterEnsure

    const agentDefaultModel = this.seam('agentDefaultModel') as {
      currentSelection(): { provider: string; model: string }
    } | undefined
    const agentPresets = this.seam('agentPresets') as {
      resolve(id?: string): Promise<{ id: string }>
      mount(agentCtx: Context, id?: string): Promise<unknown>
    } | undefined
    const sessions = this.seam('sessions') as {
      flush?(session: Session): Promise<void>
    } | undefined
    const selection = agentDefaultModel?.currentSelection() ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
    const preset = agentPresets === undefined ? undefined : await agentPresets.resolve('standard').catch(() => undefined)
    const setup = preset === undefined || agentPresets === undefined
      ? () => {}
      : async (agentCtx: Context) => { await agentPresets.mount(agentCtx, preset.id) }

    if (agents?.resume !== undefined) {
      try {
        signal.throwIfAborted()
        return (await agents.resume({
          resumeSessionId: sessionId,
          agentOptions: selection,
          setup,
        })).agent
      } catch (error: unknown) {
        if (signal.aborted) throw error
      }
    }
    if (agents?.create !== undefined) {
      const workspace = bridge.listWorkspaces?.().find(item => item.id === workspaceId)
      const cwd = workspace?.path ?? join(resolveMediaHome(this.runtimeInstallEnv()), 'default-workspace')
      await mkdir(cwd, { recursive: true })
      const { agent } = await agents.create({
        sessionId,
        agentOptions: selection,
        meta: {
          cwd,
          ...(preset === undefined ? {} : { agentPreset: preset.id }),
        },
        setup,
      })
      await sessions?.flush?.(agent.session)
      return agent
    }
    throw new MediaError('task-failed', 'Agent runtime is unavailable for this video project backing session')
  }

  private async checkTopicModelReady(
    signal: AbortSignal,
  ): Promise<{ readonly ready: true } | { readonly ready: false; readonly message: string }> {
    const agentDefaultModel = this.seam('agentDefaultModel') as {
      currentSelection(): { provider: string; model: string }
    } | undefined
    const selection = agentDefaultModel?.currentSelection()
    if (selection === undefined || selection.provider.trim() === '' || selection.model.trim() === '') {
      return { ready: false, message: 'No text model is configured; draft retained for local import and editing.' }
    }
    const llm = this.seam('llm') as {
      resolveCallConfig?(cfg: { provider: string; model: string }, signal?: AbortSignal): Promise<unknown>
      listConfigurableProviders?(): readonly { provider: string; settingsNs: string; settingsPath: readonly string[] }[]
    } | undefined
    if (llm === undefined) {
      return { ready: false, message: 'Text model service is unavailable; draft retained for local import and editing.' }
    }
    if (llm.resolveCallConfig !== undefined) {
      try {
        await llm.resolveCallConfig(selection, signal)
      } catch (error: unknown) {
        return {
          ready: false,
          message: error instanceof Error ? error.message : 'Configured text model is unavailable; draft retained.',
        }
      }
    }
    const settings = this.seam('settings') as {
      describe?(options: { redactSecrets: boolean }): readonly { ns: string; value: unknown }[]
    } | undefined
    const credentials = (this.internals.credentials ?? this.seam('credentials')) as {
      describe?(ref: unknown): Promise<{ configured: boolean }>
    } | undefined
    if (settings?.describe !== undefined && credentials?.describe !== undefined && llm.listConfigurableProviders !== undefined) {
      const configurable = llm.listConfigurableProviders().find(item => item.provider === selection.provider)
      if (configurable !== undefined && configurable.provider !== 'deepseek-account') {
        const namespaces = settings.describe({ redactSecrets: true })
        let profile: unknown = namespaces.find(ns => ns.ns === configurable.settingsNs)?.value
        for (const key of configurable.settingsPath) {
          profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
        }
        const ref: unknown = typeof profile === 'object' && profile !== null ? Reflect.get(profile, 'apiKeyEnv') : undefined
        if (typeof ref === 'string' && ref !== '') {
          const { credentialRef } = await import('@deepseek-ai/dsh-credentials')
          const described = await credentials.describe(credentialRef(ref))
          if (!described.configured) {
            return { ready: false, message: 'Configure a text model API key in Settings → Models; draft retained for local editing.' }
          }
        }
      }
    }
    return { ready: true }
  }

  private async draftTopic(
    explicitWorkspaceId: string | undefined,
    operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'draftTopic' }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'draftTopic' }>> {
    const bridge = this.videoProjectHostBridge()
    if (
      this.activeTopicDraftsByProject.has(operation.projectId)
      || this.topicDraftStates.get(operation.projectId)?.status === 'running'
    ) {
      const located = await resolveProjectLocation(operation.projectId, explicitWorkspaceId, bridge)
      return { kind: 'draftTopic', status: 'already-running', project: located.project }
    }
    const attemptId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const attempt: ActiveTopicDraftAttempt = {
      attemptId,
      projectId: operation.projectId,
      expectedRevision: operation.expectedRevision,
      phase: 'starting',
      saved: false,
    }
    this.activeTopicDraftsByProject.set(operation.projectId, attempt)
    let locatedProjectId: string | undefined
    try {
      signal.throwIfAborted()
      const located = await resolveProjectLocation(operation.projectId, explicitWorkspaceId, bridge)
      locatedProjectId = located.project.projectId
      if (located.backingSessionId === undefined) {
        throw new MediaError('session-mismatch', 'Project has no verified backing session for topic drafting')
      }
      const modelCheck = await this.checkTopicModelReady(signal)
      if (!modelCheck.ready) {
        this.clearTopicDraftAttempt(attempt)
        this.topicDraftStates.set(located.project.projectId, { status: 'model-missing', error: modelCheck.message })
        return { kind: 'draftTopic', status: 'model-missing', project: located.project, message: modelCheck.message }
      }
      const agent = await this.resolveBackingAgent(located.workspaceId, located.backingSessionId, signal)
      signal.throwIfAborted()
      const existingSessionAttempt = this.activeTopicDraftsBySession.get(agent.session.id)
      if (existingSessionAttempt !== undefined && existingSessionAttempt.attemptId !== attempt.attemptId) {
        this.clearTopicDraftAttempt(attempt)
        return { kind: 'draftTopic', status: 'already-running', project: located.project }
      }
      attempt.phase = 'running'
      attempt.sessionId = agent.session.id
      attempt.agent = agent
      this.activeTopicDraftsBySession.set(agent.session.id, attempt)
      this.topicDraftStates.set(located.project.projectId, { status: 'running' })
      const aspectLabel = operation.layout === 'portrait' ? 'portrait (9:16)' : 'landscape (16:9)'
      const promptLines = [
        `Draft an editable video project plan for project ${located.project.projectId} (expectedRevision: ${String(operation.expectedRevision)}).`,
        `Topic: ${operation.topic}`,
        `Target duration: ${String(operation.targetDurationSeconds)} seconds`,
        `Aspect ratio: ${aspectLabel}`,
        ...(operation.notes !== undefined && operation.notes.trim() !== '' ? [`User notes: ${operation.notes.trim()}`] : []),
        'First call media_list_project_assets to check existing local assets in this workspace.',
        'Then call media_save_video_project with projectId, expectedRevision, title, script (editable narration copy), targetDurationSeconds, layout, ordered shots (each with label, copy, durationSeconds, visualSource, visualPrompt, and artifactId only when matching an existing local asset), and timed captions.',
        'Do not call any paid generation tools (media_create_video, media_create_image, media_synthesize_speech, media_clone_voice) during drafting.',
      ]
      const message = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: promptLines.join('\n') }],
      })
      agent.followup(message)
      return { kind: 'draftTopic', status: 'started', project: located.project }
    } catch (error: unknown) {
      this.clearTopicDraftAttempt(attempt)
      if (locatedProjectId !== undefined && !signal.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        this.topicDraftStates.set(locatedProjectId, { status: 'failed', error: message })
      }
      throw error
    }
  }

  private async proposeGeneration(
    explicitWorkspaceId: string | undefined,
    operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'proposeGeneration' }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'proposeGeneration' }>> {
    const dedupKey = `${operation.projectId}:${operation.createRequestId}`
    const existingInFlight = this.proposeGenerationInFlight.get(dedupKey)
    if (existingInFlight !== undefined) {
      return await existingInFlight
    }
    const run = this.proposeGenerationInner(explicitWorkspaceId, operation, signal)
    this.proposeGenerationInFlight.set(dedupKey, run)
    try {
      return await run
    } finally {
      if (this.proposeGenerationInFlight.get(dedupKey) === run) {
        this.proposeGenerationInFlight.delete(dedupKey)
      }
    }
  }

  private async proposeGenerationInner(
    explicitWorkspaceId: string | undefined,
    operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'proposeGeneration' }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'proposeGeneration' }>> {
    const userQuestions = this.seam('userQuestions') as {
      ask?(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
      pendingOf?(session: Session): readonly PendingUserQuestion[]
    } | undefined
    if (userQuestions?.ask === undefined) {
      throw new MediaError('approval-required', 'Paid generation requires userQuestions')
    }
    const bridge = this.videoProjectHostBridge()
    const located = await resolveProjectLocation(operation.projectId, explicitWorkspaceId, bridge)
    if (located.backingSessionId === undefined) {
      throw new MediaError('session-mismatch', 'Project has no verified backing session for paid generation')
    }
    const existingList = await readProjectGenerations(located.workspaceId, operation.projectId)
    const duplicate = existingList.find(row => row.createRequestId === operation.createRequestId)
    const currentState = await this.budgetState(located.backingSessionId, signal) ?? emptyMediaState()
    const budget = {
      ...spentBudget(currentState),
      maxCalls: this.config.maxPaidCallsPerSession,
      maxYuan: this.config.maxEstimatedSpendYuan,
    }
    if (duplicate !== undefined) {
      if (duplicate.stage === 'proposed' && !this.pendingProposalQuestions.has(duplicate.requestId)) {
        const stopped: VideoProjectGenerationRecord = { ...duplicate, stage: 'stopped', estimatedYuan: 0 }
        await upsertProjectGeneration(located.workspaceId, operation.projectId, stopped)
        return { kind: 'proposeGeneration', record: stopped, budget }
      }
      return { kind: 'proposeGeneration', record: duplicate, budget }
    }

    const prompt = operation.prompt.trim()
    if (prompt === '') throw new MediaError('provider-invalid', 'Generation prompt must be non-empty')
    const owner = await this.resolveBackingAgent(located.workspaceId, located.backingSessionId, signal)
    const liveState = this.projectionOf(owner)

    let kind: MediaWorkKind
    let model: string
    let seedanceBaseUrl: string | undefined
    let provider: 'minimax' | 'seedance' | undefined
    let ratio: VideoProjectGenerationRecord['ratio']
    let duration: number | undefined
    let resolution: string | undefined
    let inputHashes: readonly string[] = []
    let promptHash: string
    let estimatedYuan: number
    let questionText: string

    if (operation.mode === 'still') {
      ratio = operation.ratio ?? '16:9'
      if (Array.from(prompt).length > 1500 || !['16:9', '9:16', '1:1'].includes(ratio)) {
        throw new MediaError('provider-invalid', 'Image-01 requires a prompt up to 1500 characters and 16:9, 9:16, or 1:1 ratio')
      }
      kind = 'import'
      model = 'image-01'
      estimatedYuan = ESTIMATE_IMAGE_YUAN
      promptHash = hashPrompt(JSON.stringify({ model, prompt, ratio }))
      questionText = `确认使用 MiniMax Image-01 付费生成一张图片（${ratio} · 约 ¥${estimatedYuan.toFixed(2)}）？`
    } else if (operation.mode === 'speech') {
      const voiceId = operation.voiceId?.trim() ?? ''
      const voices = await listVoices()
      if (voiceId === '' || !voices.some(row => row.voiceId === voiceId)) {
        throw new MediaError('voice-unavailable', 'Selected voice is not in the local catalogue')
      }
      kind = 'speech'
      model = this.config.ttsModel
      estimatedYuan = ESTIMATE_TTS_YUAN
      promptHash = hashPrompt(prompt)
      questionText = `确认付费合成这段配音（约 ¥${estimatedYuan.toFixed(2)}）？`
    } else {
      provider = operation.provider ?? 'minimax'
      ratio = operation.ratio ?? this.config.defaultRatio
      duration = operation.duration ?? this.config.defaultDurationSeconds
      let videoArgs: CreateVideoArgs
      if (provider === 'seedance') {
        const resLower = (operation.resolution?.toLowerCase() ?? '720p')
        if (resLower !== '480p' && resLower !== '720p') {
          throw new MediaError('provider-invalid', 'Seedance resolution must be 480p or 720p')
        }
        const route = this.seedanceRoute()
        resolution = resLower
        videoArgs = {
          provider: 'seedance',
          prompt,
          duration,
          ratio,
          resolution: resLower,
          seedanceRoute: route,
          ...(operation.imageIds === undefined ? {} : { imageIds: operation.imageIds }),
          ...(operation.imageMode === undefined ? {} : { imageMode: operation.imageMode }),
        }
        assertSeedanceFormat(videoArgs)
        estimatedYuan = estimateSeedanceYuan(videoArgs)
        model = route.model
        seedanceBaseUrl = route.baseUrl
        questionText = `确认使用 火山方舟 Seedance（${model}）付费生成视频（${duration} 秒 · ${resLower} · ${ratio} · 约 ¥${estimatedYuan.toFixed(2)}）？`
      } else {
        const mmRes = (operation.resolution ?? this.config.defaultResolution) as DesktopMediaConfig['defaultResolution']
        resolution = mmRes
        videoArgs = {
          prompt,
          duration,
          ratio,
          resolution: mmRes,
          model: this.config.videoModel,
          ...(operation.imageIds === undefined ? {} : { imageIds: operation.imageIds }),
          ...(operation.imageMode === undefined ? {} : { imageMode: operation.imageMode }),
        }
        estimatedYuan = ESTIMATE_VIDEO_YUAN
        model = this.config.videoModel
        questionText = `确认使用 MiniMax 付费生成视频（${duration} 秒 · ${mmRes} · ${ratio} · 约 ¥${estimatedYuan.toFixed(2)}）？`
      }
      kind = 'video'
      inputHashes = await this.videoInputHashes(owner, videoArgs)
      promptHash = hashPrompt(JSON.stringify(videoArgs))
    }

    assertBudgetAllows(liveState, this.config, estimatedYuan)
    const request = this.requestRecord({
      kind,
      label: prompt.slice(0, 80),
      estimatedYuan,
      stage: 'proposed',
      model,
      ...(seedanceBaseUrl === undefined ? {} : { seedanceBaseUrl }),
      promptHash,
      inputHashes,
    })
    await appendMediaEvent(owner, 'media/request', { version: 1, request }, this.sessionFlush())
    const record: VideoProjectGenerationRecord = {
      requestId: request.requestId,
      createRequestId: operation.createRequestId,
      projectId: operation.projectId,
      ...(operation.shotId === undefined ? {} : { shotId: operation.shotId }),
      mode: operation.mode,
      stage: 'proposed',
      label: request.label,
      prompt,
      model,
      ...(provider === undefined ? {} : { provider }),
      ...(seedanceBaseUrl === undefined ? {} : { seedanceBaseUrl }),
      ...(ratio === undefined ? {} : { ratio }),
      ...(duration === undefined ? {} : { duration }),
      ...(resolution === undefined ? {} : { resolution }),
      ...(operation.imageIds === undefined ? {} : { imageIds: operation.imageIds }),
      ...(operation.imageMode === undefined ? {} : { imageMode: operation.imageMode }),
      ...(operation.voiceId === undefined ? {} : { voiceId: operation.voiceId }),
      promptHash,
      inputHashes: [...inputHashes],
      estimatedYuan,
      createdAt: this.timestamp(),
    }
    await upsertProjectGeneration(located.workspaceId, operation.projectId, record)

    const callId = ToolCallId(`media-gen-${request.requestId}`)
    const questionId = `media-gen:${request.requestId}:${promptHash}`
    const detail = `${prompt.slice(0, 120)} · 请求 ${request.requestId} · 摘要 ${promptHash.slice(0, 12)} · 预估 ¥${estimatedYuan.toFixed(2)}`
    const controller = new AbortController()
    const pendingEntry: PendingProposalQuestion = {
      requestId: request.requestId,
      projectId: operation.projectId,
      workspaceId: located.workspaceId,
      backingSessionId: located.backingSessionId,
      callId,
      questionId,
      promptHash,
      inputHashes: [...inputHashes],
      estimatedYuan,
      controller,
      settled: false,
    }
    this.pendingProposalQuestions.set(request.requestId, pendingEntry)

    const askPromise = userQuestions.ask({
      agent: owner,
      signal: controller.signal,
      wait: { callId },
      questions: [{
        id: questionId,
        question: questionText,
        detail,
        options: [
          { label: '确认', description: `批准并按预估 ¥${estimatedYuan.toFixed(2)} 执行` },
          { label: '取消', description: '拒绝本次生成（¥0 扣费）' },
        ],
      }],
    })
    const settlement = askPromise.then(
      answer => this.settleProposalQuestion(request.requestId, owner, { ok: true, answer }),
      (error: unknown) => this.settleProposalQuestion(request.requestId, owner, { ok: false, error }),
    )

    const immediateAsk = await Promise.race([
      askPromise.then(
        answer => ({ kind: 'answered' as const, answer }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<'pending'>((resolve) => {
        setImmediate(() => { resolve('pending') })
      }),
    ])
    if (immediateAsk !== 'pending') {
      await settlement
      if (immediateAsk.kind === 'rejected') {
        const code = typeof immediateAsk.error === 'object' && immediateAsk.error !== null && 'code' in immediateAsk.error
          ? String(immediateAsk.error.code)
          : undefined
        if (code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') {
          throw new MediaError(
            'approval-required',
            immediateAsk.error instanceof Error ? immediateAsk.error.message : 'Paid generation requires a live userQuestions answerer',
          )
        }
      }
    }
    const latestRecord = immediateAsk !== 'pending'
      ? ((await readProjectGenerations(located.workspaceId, operation.projectId)).find(r => r.requestId === request.requestId) ?? record)
      : record
    const updatedBudget = {
      ...spentBudget(this.projectionOf(owner)),
      maxCalls: this.config.maxPaidCallsPerSession,
      maxYuan: this.config.maxEstimatedSpendYuan,
    }
    return { kind: 'proposeGeneration', record: latestRecord, budget: updatedBudget }
  }

  private async settleProposalQuestion(
    requestId: MediaRequestId,
    owner: Agent,
    outcome:
      | { readonly ok: true; readonly answer: AskUserQuestionAnswer }
      | { readonly ok: false; readonly error: unknown },
  ): Promise<void> {
    const entry = this.pendingProposalQuestions.get(requestId)
    if (entry === undefined || entry.settled) return
    entry.settled = true
    this.pendingProposalQuestions.delete(requestId)

    if (this.disposed || entry.controller.signal.aborted) {
      await this.stopProposedGeneration(owner, entry)
      return
    }
    if (!outcome.ok) {
      const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
      const isNoProvider = outcome.error instanceof Error && 'code' in outcome.error && outcome.error.code === 'NO_PROVIDER'
      await this.stopProposedGeneration(
        owner,
        entry,
        isNoProvider ? 'No userQuestions answerer accepted the approval request' : reason,
      )
      return
    }
    const answers = outcome.answer?.answers
    const item = Array.isArray(answers) && answers.length === 1 ? answers[0] : undefined
    const selected = item !== undefined
      && item.id === entry.questionId
      && Array.isArray(item.selected)
      && item.selected.length === 1
      ? item.selected[0]
      : undefined
    if (selected !== '确认') {
      await this.stopProposedGeneration(owner, entry)
      return
    }

    try {
      const existingList = await readProjectGenerations(entry.workspaceId, entry.projectId)
      const stored = existingList.find(row => row.requestId === entry.requestId)
      const reqEntry = this.projectionOf(owner).requests[entry.requestId]
      if (
        stored === undefined
        || reqEntry === undefined
        || stored.stage !== 'proposed'
        || reqEntry.stage !== 'proposed'
        || entry.controller.signal.aborted
        || this.disposed
      ) {
        return
      }
      assertApprovalMatches(reqEntry, {
        requestId: entry.requestId,
        promptHash: entry.promptHash,
        inputHashes: entry.inputHashes,
        estimatedYuan: entry.estimatedYuan,
      })
      if (
        stored.promptHash !== entry.promptHash
        || !sameHashSet(stored.inputHashes, entry.inputHashes)
        || stored.estimatedYuan !== entry.estimatedYuan
      ) {
        throw new MediaError('approval-mismatch', 'Generation proposal details changed before consent')
      }
      const started = await this.dispatchApprovedGeneration(owner, stored, {
        requestId: entry.requestId,
        promptHash: entry.promptHash,
        inputHashes: entry.inputHashes,
        estimatedYuan: entry.estimatedYuan,
      })
      const nextRecord: VideoProjectGenerationRecord = {
        ...stored,
        stage: 'approved',
        jobId: started.jobId,
      }
      await upsertProjectGeneration(entry.workspaceId, entry.projectId, nextRecord)
    } catch (error: unknown) {
      const failure = error instanceof Error ? error.message : String(error)
      await this.failProposedGeneration(owner, entry, failure)
    }
  }

  private async stopProposedGeneration(
    owner: Agent,
    entry: PendingProposalQuestion,
    failure?: string,
  ): Promise<void> {
    await this.withPaidLock(owner, async () => {
      const reqEntry = this.projectionOf(owner).requests[entry.requestId]
      if (reqEntry?.stage === 'proposed') {
        await appendMediaEvent(owner, 'media/request', {
          version: 1,
          request: {
            ...reqEntry,
            stage: 'stopped',
            stopIntent: true,
            estimatedYuan: 0,
            ...(failure === undefined ? {} : { failure }),
          },
        }, this.sessionFlush())
      }
    })
    const existingList = await readProjectGenerations(entry.workspaceId, entry.projectId)
    const stored = existingList.find(row => row.requestId === entry.requestId)
    if (stored !== undefined && stored.stage === 'proposed') {
      await upsertProjectGeneration(entry.workspaceId, entry.projectId, {
        ...stored,
        stage: 'stopped',
        estimatedYuan: 0,
        ...(failure === undefined ? {} : { failure }),
      })
    }
  }

  private async failProposedGeneration(
    owner: Agent,
    entry: PendingProposalQuestion,
    failure: string,
  ): Promise<void> {
    await this.withPaidLock(owner, async () => {
      const reqEntry = this.projectionOf(owner).requests[entry.requestId]
      if (reqEntry?.stage === 'proposed') {
        await appendMediaEvent(owner, 'media/request', {
          version: 1,
          request: { ...reqEntry, stage: 'failed', estimatedYuan: 0, failure },
        }, this.sessionFlush())
      }
    })
    const existingList = await readProjectGenerations(entry.workspaceId, entry.projectId)
    const stored = existingList.find(row => row.requestId === entry.requestId)
    if (stored !== undefined && stored.stage === 'proposed') {
      await upsertProjectGeneration(entry.workspaceId, entry.projectId, {
        ...stored,
        stage: 'failed',
        estimatedYuan: 0,
        failure,
      })
    }
  }

  private async dispatchApprovedGeneration(
    owner: Agent,
    stored: VideoProjectGenerationRecord,
    approval: MediaApprovalInput,
  ): Promise<{ requestId: MediaRequestId; jobId: JobId }> {
    if (stored.mode === 'still') {
      return await this.createStill(owner, stored.prompt, stored.ratio ?? '16:9', approval)
    }
    if (stored.mode === 'speech') {
      return await this.createSpeech(owner, stored.prompt, stored.voiceId ?? '', approval)
    }
    const videoArgs: CreateVideoArgs = stored.provider === 'seedance'
      ? {
        provider: 'seedance',
        prompt: stored.prompt,
        duration: stored.duration ?? 5,
        ratio: stored.ratio ?? this.config.defaultRatio,
        resolution: (stored.resolution as '480p' | '720p' | undefined) ?? '720p',
        seedanceRoute: this.seedanceRoute(),
        ...(stored.imageIds === undefined ? {} : { imageIds: stored.imageIds }),
        ...(stored.imageMode === undefined ? {} : { imageMode: stored.imageMode }),
      }
      : {
        prompt: stored.prompt,
        duration: stored.duration ?? this.config.defaultDurationSeconds,
        ratio: stored.ratio ?? this.config.defaultRatio,
        resolution: (stored.resolution as DesktopMediaConfig['defaultResolution'] | undefined) ?? this.config.defaultResolution,
        model: (stored.model as DesktopMediaConfig['videoModel'] | undefined) ?? this.config.videoModel,
        ...(stored.imageIds === undefined ? {} : { imageIds: stored.imageIds }),
        ...(stored.imageMode === undefined ? {} : { imageMode: stored.imageMode }),
      }
    return await this.createVideo(owner, videoArgs, approval)
  }

  private async confirmGeneration(
    explicitWorkspaceId: string | undefined,
    operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'confirmGeneration' }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'confirmGeneration' }>> {
    if (operation.decision === 'approve') {
      throw new MediaError(
        'approval-required',
        'Paid generation approval must come from the backing-session userQuestions answer',
      )
    }
    const bridge = this.videoProjectHostBridge()
    const located = await resolveProjectLocation(operation.projectId, explicitWorkspaceId, bridge)
    if (located.backingSessionId === undefined) {
      throw new MediaError('session-mismatch', 'Project has no verified backing session')
    }
    const existingList = await readProjectGenerations(located.workspaceId, operation.projectId)
    const stored = existingList.find(row => row.requestId === operation.requestId)
    if (stored === undefined) {
      throw new MediaError('approval-required', 'Generation proposal was not found for this project')
    }
    if (stored.stage === 'stopped') {
      return { kind: 'confirmGeneration', record: stored, deduplicated: true }
    }
    if (stored.stage !== 'proposed') {
      throw new MediaError('approval-mismatch', 'Generation request has already been dispatched')
    }
    const cancelled = await this.cancelGeneration(explicitWorkspaceId, {
      kind: 'cancelGeneration',
      projectId: operation.projectId,
      requestId: operation.requestId,
    }, signal)
    return { kind: 'confirmGeneration', record: cancelled.record }
  }

  private async cancelGeneration(
    explicitWorkspaceId: string | undefined,
    operation: Extract<SessionVideoProjectRequest['operation'], { kind: 'cancelGeneration' }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'cancelGeneration' }>> {
    const bridge = this.videoProjectHostBridge()
    const located = await resolveProjectLocation(operation.projectId, explicitWorkspaceId, bridge)
    if (located.backingSessionId === undefined) {
      throw new MediaError('session-mismatch', 'Project has no verified backing session')
    }
    const existingList = await readProjectGenerations(located.workspaceId, operation.projectId)
    const stored = existingList.find(row => row.requestId === operation.requestId)
    if (stored === undefined) {
      throw new MediaError('project-missing', 'Generation request was not found')
    }
    if (stored.stage === 'stopped' || stored.stage === 'downloaded' || stored.stage === 'failed') {
      return { kind: 'cancelGeneration', record: stored }
    }
    const owner = await this.resolveBackingAgent(located.workspaceId, located.backingSessionId, signal)
    const stoppedFromProposed = await this.withPaidLock(owner, async () => {
      const reqEntry = this.projectionOf(owner).requests[operation.requestId]
      if (reqEntry?.stage !== 'proposed') return undefined
      const pending = this.pendingProposalQuestions.get(operation.requestId)
      if (pending !== undefined && (
        pending.projectId !== located.project.projectId
        || pending.workspaceId !== located.workspaceId
        || pending.backingSessionId !== owner.session.id
      )) {
        throw new MediaError('session-mismatch', 'Generation approval belongs to a different project session')
      }
      await appendMediaEvent(owner, 'media/request', {
        version: 1,
        request: { ...reqEntry, stage: 'stopped', stopIntent: true, estimatedYuan: 0 },
      }, this.sessionFlush())
      if (pending !== undefined) {
        pending.settled = true
        this.pendingProposalQuestions.delete(operation.requestId)
        pending.controller.abort(new Error('Generation proposal cancelled'))
      }
      return { ...stored, stage: 'stopped' as const, estimatedYuan: 0 }
    })
    if (stoppedFromProposed !== undefined) {
      await upsertProjectGeneration(located.workspaceId, operation.projectId, stoppedFromProposed)
      return { kind: 'cancelGeneration', record: stoppedFromProposed }
    }
    const reqEntry = this.projectionOf(owner).requests[operation.requestId]
    if (reqEntry?.stage === 'stopped') {
      const next: VideoProjectGenerationRecord = { ...stored, stage: 'stopped' }
      await upsertProjectGeneration(located.workspaceId, operation.projectId, next)
      return { kind: 'cancelGeneration', record: next }
    }
    const jobs = this.seam('jobs') as { cancel?(id: string, reason?: string): void } | undefined
    if (stored.jobId !== undefined && jobs?.cancel !== undefined) {
      try {
        jobs.cancel(stored.jobId, 'cancelled by user')
      } catch {
        // Job may no longer be active after restart; fall through to durable media/stop.
      }
    }
    await this.releaseUnsent(owner, MediaRequestId(operation.requestId))
    await appendMediaEvent(owner, 'media/stop', {
      version: 1,
      requestId: MediaRequestId(operation.requestId),
    }, this.sessionFlush())
    const updatedReq = this.projectionOf(owner).requests[operation.requestId]
    const next: VideoProjectGenerationRecord = {
      ...stored,
      stage: 'stopped',
      ...(updatedReq?.estimatedYuan === undefined ? {} : { estimatedYuan: updatedReq.estimatedYuan }),
    }
    await upsertProjectGeneration(located.workspaceId, operation.projectId, next)
    return { kind: 'cancelGeneration', record: next }
  }

  private async generationStatus(
    explicitWorkspaceId: string | undefined,
    projectId: string,
    signal: AbortSignal,
  ): Promise<Extract<SessionVideoProjectResult, { kind: 'generationStatus' }>> {
    const bridge = this.videoProjectHostBridge()
    const located = await resolveProjectLocation(projectId, explicitWorkspaceId, bridge)
    const rawRecords = await readProjectGenerations(located.workspaceId, projectId)
    let state = located.backingSessionId === undefined
      ? emptyMediaState()
      : (await this.budgetState(located.backingSessionId, signal)) ?? emptyMediaState()

    // Trigger durable task recovery on reopen when a provider task was left in flight.
    if (located.backingSessionId !== undefined && recoverableRequests(state).length > 0) {
      const agents = this.seam('agents') as { get?(id: SessionId): Agent | undefined } | undefined
      if (agents?.get?.(located.backingSessionId) === undefined) {
        const recoveredAgent = await this.resolveBackingAgent(located.workspaceId, located.backingSessionId, signal)
          .catch(() => undefined)
        if (recoveredAgent !== undefined) {
          state = this.projectionOf(recoveredAgent)
        }
      }
    }

    const reconciled: VideoProjectGenerationRecord[] = []
    for (const row of rawRecords) {
      const reqEntry = state.requests[row.requestId]
      let next = reqEntry === undefined ? row : this.syncGenerationRecord(row, reqEntry, state)
      if (next.stage === 'proposed' && !this.pendingProposalQuestions.has(next.requestId)) {
        next = { ...next, stage: 'stopped', estimatedYuan: 0 }
      }
      if ((next.stage === 'submitted' || next.stage === 'running') && !this.liveGenerationJobs.has(next.requestId)) {
        next = { ...next, stage: 'pending-recovery' }
      }
      if (next !== row) {
        await upsertProjectGeneration(located.workspaceId, projectId, next)
      }
      reconciled.push(next)
    }
    const topicState = this.topicDraftStates.get(projectId)
    return {
      kind: 'generationStatus',
      generations: reconciled,
      topicDraftStatus: topicState?.status ?? 'idle',
      ...(topicState?.error === undefined ? {} : { topicDraftError: topicState.error }),
      budget: {
        ...spentBudget(state),
        maxCalls: this.config.maxPaidCallsPerSession,
        maxYuan: this.config.maxEstimatedSpendYuan,
      },
    }
  }

  private syncGenerationRecord(
    row: VideoProjectGenerationRecord,
    reqEntry: MediaRequestRecord,
    state: MediaProjectionState,
  ): VideoProjectGenerationRecord {
    const artifact = reqEntry.artifactId === undefined ? undefined : state.artifacts[reqEntry.artifactId]
    if (
      row.stage === reqEntry.stage
      && row.providerTaskId === reqEntry.providerTaskId
      && row.artifactId === reqEntry.artifactId
      && row.durationSeconds === artifact?.durationSeconds
      && row.failure === reqEntry.failure
      && row.estimatedYuan === reqEntry.estimatedYuan
    ) {
      return row
    }
    return {
      ...row,
      stage: reqEntry.stage,
      estimatedYuan: reqEntry.estimatedYuan,
      ...(reqEntry.providerTaskId === undefined ? {} : { providerTaskId: reqEntry.providerTaskId }),
      ...(reqEntry.artifactId === undefined ? {} : { artifactId: reqEntry.artifactId }),
      ...(artifact?.durationSeconds === undefined ? {} : { durationSeconds: artifact.durationSeconds }),
      ...(reqEntry.failure === undefined ? {} : { failure: reqEntry.failure }),
    }
  }

  private timestamp(): string {
    return (this.internals.now ?? (() => new Date()))().toISOString()
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && error.code === 'ENOENT'
}

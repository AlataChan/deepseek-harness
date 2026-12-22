/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import {
  canOpenNativePath,
  nativeFileManager,
  nativeFileApplications,
  openNativeFileApplication,
  openNativeAssociatedPath,
  revealNativePath,
} from '@deepseek-ai/dsh-native-command'
import type {} from '@deepseek-ai/dsh-host-workspace-entries'
import {
  WorkspaceEntriesError,
} from '@deepseek-ai/dsh-host-workspace-entries'
import type {} from '@deepseek-ai/dsh-host-ask-data'
import type {} from '@deepseek-ai/dsh-host-ask-knowledge'
import type {} from '@deepseek-ai/dsh-host-commerce'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  ApiSessionAgentController,
  inspectApiSession,
  isReservedReadOnlyPreset,
  readOnlyHistoryPolicyFor,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController } from './commands.ts'
import { SessionControlController } from './control.ts'
import { SessionHistoryController } from './history.ts'
import { SessionFileReferences } from './file-references.ts'
import { ApiSessionList } from './list.ts'
import { buildModelCatalog, hasProviderApiKey } from './catalog.ts'
import { installModelSelectionProjection } from './model-selection-projection.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  ModelCatalog,
  SessionWorkspacePathApplication,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionListEntriesRequest,
  SessionListEntriesValue,
  SessionOpenWorkspacePathRequest,
  SessionOpenWorkspacePathValue,
  SessionPage,
  SessionPageRequest,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionProjectionValues,
  SessionReadRecoveryActionsRequest,
  SessionReadRecoveryActionsValue,
  SessionRunRecoveryCheckRequest,
  SessionRunRecoveryCheckValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionAskDataBinding,
  SessionAskDataBindingRequest,
  SessionAskDataImportPreview,
  SessionAskDataSource,
  SessionCommitAskDataRequest,
  SessionCommitAskDataValue,
  SessionImportAskDataSpreadsheetRequest,
  SessionPreviewAskDataSourceRequest,
  SessionCommerceImportPreview,
  SessionCommerceSource,
  SessionCommitCommerceRequest,
  SessionCommitCommerceValue,
  SessionImportCommerceSpreadsheetRequest,
  SessionAskKnowledgeBinding,
  SessionAskKnowledgeBindingRequest,
  SessionAskKnowledgeBundle,
  SessionAskKnowledgeExtractResult,
  SessionAskKnowledgeIngestResult,
  SessionAskKnowledgeLibrary,
  SessionAskKnowledgeLookup,
  SessionAskKnowledgeLookupRequest,
  SessionAskKnowledgeRetrieveRequest,
  SessionAskKnowledgeListDocumentsRequest,
  SessionAskKnowledgeListDocumentsResult,
  SessionAppendAskKnowledgeExtractChunkRequest,
  SessionAppendAskKnowledgeIngestChunkRequest,
  SessionAttachAskKnowledgeRequest,
  SessionAttachAskKnowledgeValue,
  SessionBeginAskKnowledgeExtractRequest,
  SessionBeginAskKnowledgeIngestRequest,
  SessionCreateAskKnowledgeLibraryRequest,
  SessionDetachAskKnowledgeRequest,
  SessionFinishAskKnowledgeExtractRequest,
  SessionFinishAskKnowledgeIngestRequest,
  SessionRemoveAskKnowledgeLibraryRequest,
  SessionRenameAskKnowledgeLibraryRequest,
  SessionReorderAskKnowledgeBindingsRequest,
  SessionImportMediaBytesRequest,
  SessionImportTranscriptAudioRequest,
  SessionImportTranscriptAudioValue,
  SessionListMediaWorksRequest,
  SessionMediaRuntimeStatus,
  SessionMediaVoice,
  SessionMediaWork,
  SessionMediaWorkRequest,
  SessionSaveMediaWorkAsRequest,
  SessionVideoProjectRequest,
  SessionVideoProjectResult,
} from './types.ts'
import { SessionAskDataController } from './ask-data.ts'
import { SessionCommerceController } from './commerce.ts'
import { SessionAskKnowledgeController } from './ask-knowledge.ts'
import { SessionMediaController } from './session-media.ts'
import { SessionRecoveryController } from './session-recovery.ts'
import { mapSeamFailure } from './seam-error.ts'
import { TRANSCRIPT_AUDIO_MAX_DECODED_BYTES } from './types.ts'
import { decodeBase64Payload } from './wire-bytes.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionFileReferences } from './file-references.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Override platform desktop-opener detection. */
  readonly nativeOpen?: boolean
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Config & { readonly listWorkSliceMs: number }

/** Host integrations replaceable by direct unit tests. */
export interface SessionControllerInternals {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Host methods the transcription overlay registers as `ctx.transcriptAudio`. */
export interface TranscriptAudioSeam {
  /**
   * Write one selected recording under the workspace's `recordings` directory.
   * @param request - user file name and decoded bytes.
   * @param workspaceRoot - absolute Session workspace root.
   * @returns workspace-relative path and stored file name.
   */
  importAudio(
    request: { filename: string; bytes: Uint8Array },
    workspaceRoot: string,
  ): Promise<SessionImportTranscriptAudioValue>
}

/**
 * Read the overlay's typed staging failure out of a thrown value.
 * @param error - thrown value.
 * @returns the failure, or undefined for anything else.
 */
export function transcriptAudioFailureOf(error: unknown): { code: string; message: string } | undefined {
  if (typeof error !== 'object' || error === null
    || !('name' in error) || error.name !== 'TranscriptAudioError'
    || !('code' in error) || typeof error.code !== 'string'
    || !('message' in error) || typeof error.message !== 'string') return undefined
  return { code: error.code, message: error.message }
}

/**
 * Map one staging failure onto a RemoteError.
 * @param error - thrown value.
 * @param signal - caller lifetime.
 * @returns never; always throws.
 */
export function mapTranscriptAudioError(error: unknown, signal: AbortSignal): never {
  return mapSeamFailure(error, signal, {
    aborted: 'transcript audio import was aborted',
    unavailable: 'session/transcript-audio-unavailable',
    // The missing-service case fails as a RemoteError before any seam call,
    // so no seam failure ever carries this code.
    unavailableSeamCode: 'unavailable',
    failed: 'session/transcript-audio-failed',
    failureOf: transcriptAudioFailureOf,
  })
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'fs',
    'llm',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.boolean(),
    listWorkSliceMs: z.natural().min(1).default(16),
  })

  private readonly agents: ApiSessionAgentController
  private readonly commands: SessionCommandController
  private readonly controlState: SessionControlController
  private readonly history: SessionHistoryController
  private readonly listState: ApiSessionList
  private readonly modelSelectionReady: Promise<void>
  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean
  private readonly promotions = new Set<Promise<void>>()
  private readonly askData: SessionAskDataController
  private readonly askKnowledge: SessionAskKnowledgeController
  private readonly commerce: SessionCommerceController
  private readonly media: SessionMediaController
  private readonly recovery: SessionRecoveryController

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - native-opener and list-scheduling deployment policy.
   * @param internals - host integrations replaceable by direct unit tests.
   */
  constructor(ctx: Context, config: Config, internals: SessionControllerInternals = {}) {
    super(ctx, 'sessionController', { namespace: 'session' })
    const resolved = SessionController.Config(config)
    this.modelSelectionReady = installModelSelectionProjection(ctx)
    this.agents = new ApiSessionAgentController(ctx)
    this.askData = new SessionAskDataController(ctx, this.agents, process.cwd())
    this.askKnowledge = new SessionAskKnowledgeController(
      ctx,
      this.agents,
      this.askData.gate,
      process.cwd(),
    )
    this.commerce = new SessionCommerceController(ctx, this.agents, this.askData.gate, process.cwd())
    this.media = new SessionMediaController(ctx)
    this.recovery = new SessionRecoveryController(ctx)
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
    const presets = ctx.get('agentPresets')
    if (presets !== undefined && 'admitSelect' in presets) {
      ctx.effect(
        () => presets.admitSelect((agent, next) => { this.askData.assertSelectAllowed(agent, next) }),
        'session-controller.ask-data.admitSelect',
      )
    }
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    this.history = new SessionHistoryController(ctx, (observation) => { this.promote(observation) })
    this.listState = new ApiSessionList(ctx, resolved.listWorkSliceMs)
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
    ctx.plugin(SessionFileReferences)
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      if (isReservedReadOnlyPreset(ctx, session.header.agentPreset)) return
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      ctx.emit('api-session/removed', session.id)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        if (isReservedReadOnlyPreset(ctx, agent.session.header.agentPreset)) return
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'request/header') {
        const agent = ctx.agents.get(session.id)
        if (agent?.session === session) this.agents.consumeSelection(
          agent,
          event.data.header.config.provider,
          event.data.header.config.model,
          event.data.header.config.reasoningEffort,
        )
      }
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      if (isReservedReadOnlyPreset(ctx, session.header.agentPreset)) return
      ctx.emit('api-session/activity', session.id, event.time)
    })
    ctx.inject(['desktopAssist'], (scope) => {
      const assist = scope.get('desktopAssist') as {
        readonly onHistoryChanged?: (listener: () => void) => () => void
      } | undefined
      const subscribe = assist?.onHistoryChanged
      if (typeof subscribe !== 'function') return
      scope.effect(() => subscribe.call(assist, () => {
        ctx.emit('api-session/history-invalidated')
      }), 'session-controller.desktop-assist-history')
    })
  }

  /** Await model-selection and list projection registration before serving. */
  protected async [Service.init](): Promise<void> {
    await this.modelSelectionReady
    await this.listState.ready
  }

  private promote(observation: SessionObservation): void {
    const sessionId = observation.header.id
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Register a waiter consulted before a cold resume opens the Session writer.
   * @param waiter - Callback returning a pending promise for `sessionId` when active, or undefined.
   * @returns Idempotent disposer that unregisters the waiter.
   */
  registerPreResumeWaiter(waiter: (sessionId: SessionId) => Promise<void> | undefined): () => void {
    return this.agents.registerPreResumeWaiter(waiter)
  }

  /**
   * Return the active cold resume promise for `sessionId` once pre-resume
   * coordination has passed and the Session writer is being acquired.
   * @param sessionId - Session identity to inspect.
   * @returns Settling promise for the active cold resume, or undefined when idle.
   */
  activeResumeOf(sessionId: SessionId): Promise<void> | undefined {
    return this.agents.activeResumeOf(sessionId)
  }

  /**
   * Create one new ordinary Session owned by the caller for compensation,
   * using SessionController's preset composition and model-selection policy.
   * @param sessionId - New Session identity.
   * @param cwd - Directory the Session owns.
   * @param presetId - Agent preset to compose, or the deployment default when omitted.
   * @returns The live Agent and its compensation handle.
   */
  createOwnedSession(
    sessionId: SessionId,
    cwd: string,
    presetId?: string,
  ): Promise<{ readonly agent: Agent; readonly handle: AgentHandle }> {
    return this.agents.createOwnedSession(sessionId, cwd, presetId)
  }

  /**
   * Inspect one attached or persisted Session without activating its Agent.
   * @param sessionId - durable Session identity.
   * @param signal - optional caller cancellation for persistence reads.
   * @returns the current attached state or persisted header and event prefix.
   */
  inspect(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionInspection> {
    return inspectApiSession(this.ctx, sessionId, signal)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    return { items: await this.listState.list(signal) }
  }

  /**
   * Search visible Session content without resuming an Agent.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    return this.listState.search(request.query, signal)
  }

  /**
   * Create or idempotently adopt one ordinary Session.
   * @param request - requested identity, location, and Agent preset.
   * @returns the Session identity and resolved preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request)
  }

  /**
   * Select the first available account model after login when no provider API key is configured.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const model = catalog.groups.find(group => group.id === provider)?.models[0]
    if (model === undefined) throw new RemoteError('session/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Report whether this deployment can hand a Session workspace path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpenWorkspacePath(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - path after best-effort Session workspace resolution.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote('openWorkspacePath')
  async openWorkspacePath(
    request: SessionOpenWorkspacePathRequest,
    signal: AbortSignal,
  ): Promise<SessionOpenWorkspacePathValue> {
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * List one directory under a Session's project cwd. The Host derives the
   * fence from the Session header; the Client must not send a root.
   * @param request - Session identity and optional absolute list path.
   * @param signal - caller lifetime; abort stops the filesystem scan.
   * @returns one fenced directory level.
   * @throws RemoteError when the capability is absent, the Session has no cwd,
   * the path leaves the fence, or the scan fails.
   */
  @Remote('listEntries')
  async listEntries(
    request: SessionListEntriesRequest,
    signal: AbortSignal,
  ): Promise<SessionListEntriesValue> {
    signal.throwIfAborted()
    const capability = this.ctx.get('workspaceEntries')
    if (capability === undefined) {
      throw new RemoteError(
        'session/entries-unavailable',
        'session.listEntries needs the workspace-entries capability',
        {},
      )
    }
    const root = await this.sessionEntriesRoot(request.sessionId, signal)
    signal.throwIfAborted()
    try {
      return await capability.list({
        root,
        ...request.path === undefined ? {} : { path: request.path },
      }, signal)
    } catch (error: unknown) {
      if (signal.aborted) {
        throw new RemoteError('gateway/cancelled', 'workspace listing was aborted', {})
      }
      if (error instanceof WorkspaceEntriesError) {
        throw new RemoteError(
          error.code === 'entries-outside-root'
            ? 'session/entries-outside-root'
            : 'session/entries-unreadable',
          error.message,
          error.code === 'entries-outside-root'
            ? { path: error.path, root: error.root ?? '' }
            : { path: error.path },
        )
      }
      throw new RemoteError(
        'gateway/internal',
        error instanceof Error ? error.message : String(error),
        {},
      )
    }
  }

  /**
   * List overlay-managed sources plus unmatched data-agent connections.
   * @param signal - caller lifetime; abort stops the listing.
   * @returns listed sources.
   * @throws RemoteError when the ask-data capability is absent.
   */
  @Remote('listAskDataSources')
  listAskDataSources(signal: AbortSignal): Promise<readonly SessionAskDataSource[]> {
    return this.askData.listSources(signal)
  }

  /**
   * Import one `.xlsx` / `.csv`. `bytes` is canonical base64 of the decoded file.
   * Does not apply a preset or open a session.
   * @param request - filename, encoded bytes, optional replace target.
   * @param signal - caller lifetime; abort stops the import.
   * @returns preview read from the written sqlite.
   */
  @Remote('importAskDataSpreadsheet')
  importAskDataSpreadsheet(
    request: SessionImportAskDataSpreadsheetRequest,
    signal: AbortSignal,
  ): Promise<SessionAskDataImportPreview> {
    return this.askData.importSpreadsheet(request, signal)
  }

  /**
   * Copy the packaged sample sqlite. Does not need host `sqlite3`.
   * @param signal - caller lifetime; abort stops the copy.
   * @returns preview of the copied sqlite.
   */
  @Remote('importAskDataSample')
  importAskDataSample(signal: AbortSignal): Promise<SessionAskDataImportPreview> {
    return this.askData.importSample(signal)
  }

  /**
   * Read a bounded schema and sample preview for one locally managed ask-data source.
   * @param request - source identity.
   * @param signal - caller lifetime; abort stops the preview read.
   * @returns bounded preview, or null when the source has no local preview.
   */
  @Remote('previewAskDataSource')
  previewAskDataSource(
    request: SessionPreviewAskDataSourceRequest,
    signal: AbortSignal,
  ): Promise<SessionAskDataImportPreview | null> {
    return this.askData.previewSource(request, signal)
  }

  /**
   * Bind one source to a Session. Host does not guess the current Session.
   * Pass `sessionId` only when the caller already has a blank (or already
   * bound-to-this-source) Session.
   * @param request - source and optional session / workspace.
   * @param signal - caller lifetime; abort stops the commit.
   * @returns the Session identity after bind + `ask-data/bound`.
   */
  @Remote('commitAskData')
  commitAskData(
    request: SessionCommitAskDataRequest,
    signal: AbortSignal,
  ): Promise<SessionCommitAskDataValue> {
    return this.askData.commit(request, signal)
  }

  /**
   * Read the current ask-data bind of a live Session.
   * @param request - Session identity.
   * @returns the bind, or null before one.
   */
  @Remote('askDataBinding')
  askDataBinding(request: SessionAskDataBindingRequest): SessionAskDataBinding | null {
    return this.askData.askDataBinding(request.sessionId)
  }

  /**
   * List the commerce sources the provider stores.
   * @param signal - caller lifetime; abort stops the listing.
   * @returns listed sources.
   * @throws RemoteError when the commerce capability is absent.
   */
  @Remote('listCommerceSources')
  listCommerceSources(signal: AbortSignal): Promise<readonly SessionCommerceSource[]> {
    return this.commerce.listSources(signal)
  }

  /**
   * List the platform mapping ids this deployment configured. A Client picks
   * one before importing a spreadsheet.
   * @returns the configured platform ids.
   * @throws RemoteError when the commerce capability is absent.
   */
  @Remote('listCommercePlatforms')
  listCommercePlatforms(): readonly string[] {
    return this.commerce.platforms()
  }

  /**
   * Import or replace one commerce table from a spreadsheet. `bytes` is
   * canonical base64 of the decoded file. Does not apply a preset or open a
   * session.
   * @param request - table family, platform mapping, filename, encoded bytes,
   * and the source to extend.
   * @param signal - caller lifetime; abort stops the import.
   * @returns preview of the imported source.
   */
  @Remote('importCommerceSpreadsheet')
  importCommerceSpreadsheet(
    request: SessionImportCommerceSpreadsheetRequest,
    signal: AbortSignal,
  ): Promise<SessionCommerceImportPreview> {
    return this.commerce.importSpreadsheet(request, signal)
  }

  /**
   * Import the packaged fictional commerce sample as one source.
   * @param signal - caller lifetime; abort stops the import.
   * @returns preview of the imported sample.
   */
  @Remote('importCommerceSample')
  importCommerceSample(signal: AbortSignal): Promise<SessionCommerceImportPreview> {
    return this.commerce.importSample(signal)
  }

  /**
   * Bind one commerce source to a Session. Host does not guess the current
   * Session: pass `sessionId` only for a blank Session, or one already bound
   * to this source.
   * @param request - source and optional session / workspace.
   * @param signal - caller lifetime; abort stops the commit.
   * @returns the Session identity after bind + `commerce/bound`.
   */
  @Remote('commitCommerce')
  commitCommerce(
    request: SessionCommitCommerceRequest,
    signal: AbortSignal,
  ): Promise<SessionCommitCommerceValue> {
    return this.commerce.commit(request, signal)
  }

  /**
   * List retained media works without activating a session.
   * @param request - optional workspace or session filter.
   * @param signal - caller lifetime; abort stops the listing.
   * @returns catalogue rows.
   * @throws RemoteError when the desktop-media overlay is absent.
   */
  @Remote('listMediaWorks')
  listMediaWorks(
    request: SessionListMediaWorksRequest,
    signal: AbortSignal,
  ): Promise<readonly SessionMediaWork[]> {
    return this.media.listWorks(request, signal)
  }

  /**
   * List system and cloned voices.
   * @param signal - caller lifetime; abort stops the listing.
   * @returns catalogue rows.
   */
  @Remote('listMediaVoices')
  listMediaVoices(signal: AbortSignal): Promise<readonly SessionMediaVoice[]> {
    return this.media.listVoices(signal)
  }

  /**
   * Whether user FFmpeg is recorded and has the V1 encoders.
   * @param signal - caller lifetime; abort stops the probe.
   * @returns ready flag and install guidance.
   */
  @Remote('mediaRuntimeStatus')
  mediaRuntimeStatus(signal: AbortSignal): Promise<SessionMediaRuntimeStatus> {
    return this.media.runtimeStatus(signal)
  }

  /**
   * Open a registered work in the system default application.
   * @param request - artifact id.
   * @param signal - caller lifetime; abort stops the open.
   * @returns confirmation that the system opener was requested.
   */
  @Remote('openMediaWork')
  openMediaWork(
    request: SessionMediaWorkRequest,
    signal: AbortSignal,
  ): Promise<{ requested: true }> {
    return this.media.openWork(request, signal)
  }

  /**
   * Reveal a registered work in the file manager.
   * @param request - artifact id.
   * @param signal - caller lifetime; abort stops the reveal.
   * @returns confirmation that the file manager was requested.
   */
  @Remote('revealMediaWork')
  revealMediaWork(
    request: SessionMediaWorkRequest,
    signal: AbortSignal,
  ): Promise<{ requested: true }> {
    return this.media.revealWork(request, signal)
  }

  /**
   * Copyable absolute path for a registered work.
   * @param request - artifact id.
   * @returns absolute path.
   */
  @Remote('copyMediaWorkPath')
  copyMediaWorkPath(request: SessionMediaWorkRequest): Promise<{ path: string }> {
    return this.media.copyWorkPath(request, new AbortController().signal)
  }

  /**
   * Admit selected media bytes. Does not activate an Agent.
   * @param request - filename, encoded bytes, and owning session.
   * @param signal - caller lifetime; abort stops the import.
   * @returns committed work row.
   */
  @Remote('importMediaBytes')
  importMediaBytes(
    request: SessionImportMediaBytesRequest,
    signal: AbortSignal,
  ): Promise<SessionMediaWork> {
    return this.media.importBytes(request, signal)
  }

  /**
   * Read, save, or export a video project without activating an Agent.
   * @param request - workspace, session, and operation.
   * @param signal - caller lifetime.
   * @returns result of the selected operation.
   */
  @Remote('videoProject')
  videoProject(request: SessionVideoProjectRequest, signal: AbortSignal): Promise<SessionVideoProjectResult> {
    return this.media.videoProject(request, signal)
  }

  /**
   * Stage one selected recording into the Session workspace for the
   * transcription tool. Does not activate an Agent.
   * @param request - filename, encoded bytes, and owning Session.
   * @param signal - caller lifetime; abort stops the import.
   * @returns workspace-relative path and stored file name.
   */
  @Remote('importTranscriptAudio')
  async importTranscriptAudio(
    request: SessionImportTranscriptAudioRequest,
    signal: AbortSignal,
  ): Promise<SessionImportTranscriptAudioValue> {
    signal.throwIfAborted()
    const bytes = decodeBase64Payload(request.bytes, {
      limit: TRANSCRIPT_AUDIO_MAX_DECODED_BYTES,
      code: 'session/transcript-audio-failed',
      ruleId: 'file-size',
    })
    try {
      return await this.requireTranscriptAudio().importAudio(
        { filename: request.filename, bytes },
        this.transcriptAudioRoot(request),
      )
    } catch (error: unknown) {
      mapTranscriptAudioError(error, signal)
    }
  }

  /**
   * Require `ctx.transcriptAudio` or fail `session/transcript-audio-unavailable`.
   * @returns the duck-typed staging service.
   */
  private requireTranscriptAudio(): TranscriptAudioSeam {
    const capability = this.ctx.get('transcriptAudio') as TranscriptAudioSeam | undefined
    if (capability === undefined) {
      throw new RemoteError(
        'session/transcript-audio-unavailable',
        'session transcript-audio import needs the desktop-speech-transcribe overlay',
        {},
      )
    }
    return capability
  }

  /**
   * Resolve the directory one Session's staged recording belongs in: the
   * explicitly named workspace first, but only when it lists the Session, then
   * the workspace owning the Session, then the Session's own cwd (a Session can
   * run outside the registry).
   * @param request - import request carrying the Session and optional workspace.
   * @returns absolute workspace root.
   * @throws RemoteError `workspace/not-found` for an unknown named workspace.
   * @throws RemoteError `session/transcript-audio-failed` when the Session has no resolvable directory.
   */
  private transcriptAudioRoot(request: SessionImportTranscriptAudioRequest): string {
    if (request.workspaceId !== undefined) {
      const named = this.ctx.workspaceRegistry.get(WorkspaceId(request.workspaceId))
      if (named === undefined) {
        throw new RemoteError(
          'workspace/not-found',
          `workspace "${request.workspaceId}" not found`,
          { workspaceId: WorkspaceId(request.workspaceId) },
        )
      }
      // A client-supplied workspace the Session is not a member of must not
      // receive the write; fall through to the owning/cwd chain below.
      if (named.sessionIds.includes(request.sessionId)) return named.path
    }
    const owning = this.ctx.workspaceRegistry.list()
      .find(candidate => candidate.sessionIds.includes(request.sessionId))
    if (owning !== undefined) return owning.path
    const cwd = this.ctx.sessions.get(request.sessionId)?.header.cwd
    if (cwd === undefined) {
      throw new RemoteError(
        'session/transcript-audio-failed',
        'the Session has no workspace directory to stage into',
        { code: 'workspace-missing' },
      )
    }
    return cwd
  }

  /**
   * Copy a registered work into a user-chosen directory.
   * @param request - artifact, destination directory, and basename.
   * @param signal - caller lifetime; abort stops the copy.
   * @returns written path.
   */
  @Remote('saveMediaWorkAs')
  saveMediaWorkAs(
    request: SessionSaveMediaWorkAsRequest,
    signal: AbortSignal,
  ): Promise<{ path: string }> {
    return this.media.saveWorkAs(request, signal)
  }

  /**
   * List overlay-managed knowledge libraries.
   * @param signal - caller lifetime; abort stops the listing.
   * @returns catalog rows.
   */
  @Remote('listAskKnowledgeLibraries')
  listAskKnowledgeLibraries(signal: AbortSignal): Promise<readonly SessionAskKnowledgeLibrary[]> {
    return this.askKnowledge.listLibraries(signal)
  }

  /**
   * Create an empty knowledge library.
   * @param request - display name and optional workspace shortcut.
   * @param signal - caller lifetime; abort stops the create.
   * @returns the new catalog row.
   */
  @Remote('createAskKnowledgeLibrary')
  createAskKnowledgeLibrary(
    request: SessionCreateAskKnowledgeLibraryRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeLibrary> {
    return this.askKnowledge.createLibrary(request, signal)
  }

  /**
   * Rename a knowledge library.
   * @param request - library id and new display name.
   * @param signal - caller lifetime; abort stops the rename.
   * @returns the updated row.
   */
  @Remote('renameAskKnowledgeLibrary')
  renameAskKnowledgeLibrary(
    request: SessionRenameAskKnowledgeLibraryRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeLibrary> {
    return this.askKnowledge.renameLibrary(request, signal)
  }

  /**
   * Remove a knowledge library and unbind live and cold sessions.
   * @param request - library id.
   * @param signal - caller lifetime; abort stops the remove.
   */
  @Remote('removeAskKnowledgeLibrary')
  removeAskKnowledgeLibrary(
    request: SessionRemoveAskKnowledgeLibraryRequest,
    signal: AbortSignal,
  ): Promise<void> {
    return this.askKnowledge.removeLibrary(request, signal)
  }

  /**
   * Hang a library on a Session. Host does not guess the current Session.
   * Omit `sessionId` to create a standard Session, then attach.
   * A named data-agent Session with an ask-data bind creates a new standard
   * Session instead, because data-agent denies retrieve tools.
   * @param request - library and optional session / workspace.
   * @param signal - caller lifetime; abort stops the attach.
   * @returns the Session identity after bind.
   */
  @Remote('attachAskKnowledge')
  attachAskKnowledge(
    request: SessionAttachAskKnowledgeRequest,
    signal: AbortSignal,
  ): Promise<SessionAttachAskKnowledgeValue> {
    return this.askKnowledge.attach(request, signal)
  }

  /**
   * Clear the library bind on a live Session.
   * @param request - Session identity.
   * @param signal - caller lifetime; abort stops the detach.
   */
  @Remote('detachAskKnowledge')
  detachAskKnowledge(
    request: SessionDetachAskKnowledgeRequest,
    signal: AbortSignal,
  ): Promise<void> {
    return this.askKnowledge.detach(request, signal)
  }

  /**
   * Open an ingest upload. `bytes` chunks follow on append.
   * @param request - library and original filename.
   * @param signal - caller lifetime; abort stops the begin.
   * @returns the ingest handle.
   */
  @Remote('beginAskKnowledgeIngest')
  beginAskKnowledgeIngest(
    request: SessionBeginAskKnowledgeIngestRequest,
    signal: AbortSignal,
  ): Promise<string> {
    return this.askKnowledge.beginIngest(request, signal)
  }

  /**
   * Append one canonical-base64 chunk. Decoded size must be ≤ 160KiB.
   * @param request - handle and encoded bytes.
   * @param signal - caller lifetime; abort stops the append.
   */
  @Remote('appendAskKnowledgeIngestChunk')
  appendAskKnowledgeIngestChunk(
    request: SessionAppendAskKnowledgeIngestChunkRequest,
    signal: AbortSignal,
  ): Promise<void> {
    return this.askKnowledge.appendIngestChunk(request, signal)
  }

  /**
   * Assemble chunks and run ingest → propose → apply.
   * @param request - handle and optional raw reuse path.
   * @param signal - caller lifetime; abort stops the finish.
   * @returns applied, deferred, or failed ingest status.
   */
  @Remote('finishAskKnowledgeIngest')
  finishAskKnowledgeIngest(
    request: SessionFinishAskKnowledgeIngestRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeIngestResult> {
    return this.askKnowledge.finishIngest(request, signal)
  }

  /**
   * Open a session-only extract upload. Does not write catalog.
   * @param request - original filename.
   * @param signal - caller lifetime; abort stops the begin.
   * @returns the extract handle.
   */
  @Remote('beginAskKnowledgeExtract')
  beginAskKnowledgeExtract(
    request: SessionBeginAskKnowledgeExtractRequest,
    signal: AbortSignal,
  ): Promise<string> {
    return this.askKnowledge.beginExtract(request, signal)
  }

  /**
   * Append one canonical-base64 chunk to a session-only extract upload.
   * @param request - handle and encoded bytes.
   * @param signal - caller lifetime; abort stops the append.
   */
  @Remote('appendAskKnowledgeExtractChunk')
  appendAskKnowledgeExtractChunk(
    request: SessionAppendAskKnowledgeExtractChunkRequest,
    signal: AbortSignal,
  ): Promise<void> {
    return this.askKnowledge.appendExtractChunk(request, signal)
  }

  /**
   * Convert the assembled file to text. Does not write catalog or vault.
   * @param request - handle.
   * @param signal - caller lifetime; abort stops the finish.
   * @returns extracted text and whether it was truncated.
   */
  @Remote('finishAskKnowledgeExtract')
  finishAskKnowledgeExtract(
    request: SessionFinishAskKnowledgeExtractRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeExtractResult> {
    return this.askKnowledge.finishExtract(request, signal)
  }

  /**
   * Retrieve pages for the Session's hung library.
   * @param request - Session identity and terms.
   * @param signal - caller lifetime; abort stops the retrieve.
   * @returns a bounded bundle.
   */
  @Remote('askKnowledgeRetrieve')
  askKnowledgeRetrieve(
    request: SessionAskKnowledgeRetrieveRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeBundle> {
    return this.askKnowledge.retrieve(request, signal)
  }

  /**
   * Look up one term on the Session's hung library.
   * @param request - Session identity and term.
   * @param signal - caller lifetime; abort stops the lookup.
   * @returns lookup fields plus optional text.
   */
  @Remote('askKnowledgeLookup')
  askKnowledgeLookup(
    request: SessionAskKnowledgeLookupRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeLookup> {
    return this.askKnowledge.lookup(request, signal)
  }

  /**
   * List ingested document paths in one library vault.
   * @param request - library identity.
   * @param signal - caller lifetime; abort stops the list.
   * @returns document file paths (e.g., `raw/sample.md`).
   */
  @Remote('askKnowledgeListDocuments')
  askKnowledgeListDocuments(
    request: SessionAskKnowledgeListDocumentsRequest,
    signal: AbortSignal,
  ): Promise<SessionAskKnowledgeListDocumentsResult> {
    return this.askKnowledge.listLibraryDocuments(request, signal)
  }

  /**
   * Reorder a live Session's bound knowledge libraries explicitly.
   * @param request - Session identity and ordered library ids.
   * @param signal - caller lifetime; abort stops the reorder.
   * @returns updated ordered bindings.
   */
  @Remote('reorderAskKnowledgeBindings')
  reorderAskKnowledgeBindings(
    request: SessionReorderAskKnowledgeBindingsRequest,
    signal: AbortSignal,
  ): Promise<readonly SessionAskKnowledgeBinding[]> {
    return this.askKnowledge.reorderBindings(request, signal)
  }

  /**
   * Read the current ask-knowledge bind of a live Session.
   * @param request - Session identity.
   * @returns the bind, or null before one.
   */
  @Remote('askKnowledgeBinding')
  askKnowledgeBinding(request: SessionAskKnowledgeBindingRequest): SessionAskKnowledgeBinding | null {
    return this.askKnowledge.askKnowledgeBinding(request.sessionId)
  }

  /**
   * Read the ordered multi-library ask-knowledge bindings of a live Session.
   * @param request - Session identity.
   * @returns ordered bindings, empty when unbound.
   */
  @Remote('askKnowledgeBindings')
  askKnowledgeBindings(request: SessionAskKnowledgeBindingRequest): readonly SessionAskKnowledgeBinding[] {
    return this.askKnowledge.askKnowledgeBindings(request.sessionId)
  }

  /**
   * Query current file handlers on the serving desktop without activating an Agent.
   * @param request - file path in Host filesystem syntax.
   * @param signal - caller lifetime, propagated to filesystem and desktop queries.
   * @returns OS application names, icons, and default selection; empty when desktop opening is unavailable.
   * @throws RemoteError when the path is invalid, the query is cancelled, or native discovery fails.
   */
  @Remote('workspacePathApplications')
  async workspacePathApplications(
    request: { readonly path: string }, signal: AbortSignal,
  ): Promise<readonly SessionWorkspacePathApplication[]> {
    if (!this.canOpenPath()) return []
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      return await this.fileApplications(path, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'application query was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'file application query failed', {}, { cause: error })
    }
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    signal.throwIfAborted()
    return hostPath
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session and optional exact inclusive event boundary.
   * @returns the new Session identity.
   */
  @Remote('fork')
  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    return this.commands.fork(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    return this.askData.gate.run(request.sessionId, 'wait', async () => {
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) throw found.error
      this.askData.assertPromptAllowed(request.sessionId, found.agent)
      return this.askKnowledge.withOverlaySession(request.sessionId, () =>
        this.commands.prompt(request))
    })
  }

  /**
   * Read one image proven reachable from the addressed Session log.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): SessionCancelValue {
    return this.commands.cancel(request)
  }

  /**
   * Read reconciled local desktop assistance recovery actions without activating a Session or Agent.
   * @param request - session-scoped or standalone orphaned query.
   * @param signal - caller cancellation.
   * @returns sanitized local recovery rows, or unavailable when the local assistance service is absent.
   */
  @Remote('readRecoveryActions')
  readRecoveryActions(
    request: SessionReadRecoveryActionsRequest,
    signal: AbortSignal,
  ): Promise<SessionReadRecoveryActionsValue> {
    return this.recovery.readRecoveryActions(request, signal)
  }

  /**
   * Request one native post-termination Recovery check after fresh native confirmation without activating a Session or Agent.
   * @param request - session and unresolved action identity.
   * @param signal - caller cancellation.
   * @returns terminal local check outcome without field values or authorship claims.
   */
  @Remote('runRecoveryCheck')
  runRecoveryCheck(
    request: SessionRunRecoveryCheckRequest,
    signal: AbortSignal,
  ): Promise<SessionRunRecoveryCheckValue> {
    return this.recovery.runRecoveryCheck(request, signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionPage> {
    return this.history.page(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.history.follow(request, signal)
  }

  /**
   * Read all registered projections without activating an Agent.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session observation.
   * @returns complete baseline, or null when the Session does not exist.
   */
  @Remote('projections')
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId, { signal })
      const policy = readOnlyHistoryPolicyFor(this.ctx, observation.header.agentPreset)
      if (policy !== undefined) {
        const evaluator = policy.prepareOperation !== undefined
          ? await policy.prepareOperation(signal)
          : policy
        if (!evaluator.evaluateHeader(observation.header).visible) return null
      } else if (observation.header.agentPreset === 'desktop-assist') {
        return null
      }
      const projections = observation.projections
      if (projections === undefined) {
        throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
      }
      return { asOfSeq: projections.asOfSeq, values: projections.values as SessionProjectionValues }
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null
      if (signal.aborted
        || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')) {
        throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
      }
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
    }
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    return this.controlState.control(signal)
  }

  /**
   * Resolve the project root `session.listEntries` fences to: the named
   * Session's `header.cwd`. Live Sessions win; otherwise a persistence
   * index row. This does not resume an Agent.
   * @param sessionId - Session whose cwd is the listing fence.
   * @param signal - cancellation for persistence reads.
   */
  private async sessionEntriesRoot(sessionId: SessionId, signal: AbortSignal): Promise<string> {
    const isReadOnlyPreset = (preset: string | undefined): boolean =>
      preset === 'desktop-assist' || readOnlyHistoryPolicyFor(this.ctx, preset) !== undefined
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      if (isReadOnlyPreset(attached.header.agentPreset)
        || attached.header.cwd === undefined || attached.header.cwd === '') {
        throw new RemoteError(
          'session/entries-unreadable',
          `session "${sessionId}" has no project directory`,
          { path: '' },
        )
      }
      return attached.header.cwd
    }
    const stored = (await this.ctx.get('sessionPersistence')?.list({ signal }))
      ?.find(snapshot => snapshot.header.id === sessionId)
    if (stored === undefined) {
      throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
    }
    if (isReadOnlyPreset(stored.header.agentPreset)
      || stored.header.cwd === undefined || stored.header.cwd === '') {
      throw new RemoteError(
        'session/entries-unreadable',
        `session "${sessionId}" has no project directory`,
        { path: '' },
      )
    }
    return stored.header.cwd
  }

}

export { buildModelCatalog }
export default SessionController

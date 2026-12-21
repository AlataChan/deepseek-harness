/**
 * Octopus local Project Workbench Provider (`ctx.projectWorkspaces`), RPC
 * gateway (`ctx.desktopProjectWorkspace`), immutable session binding + exact
 * mention replay prompt sections, and transactional Plan tools.
 * Works completely offline with zero cloud services required.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { z as zod } from 'zod'
import { FiberState, Service, type Context, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CredentialAccessDeniedError,
  createCredentialTaskScope,
  isModelProviderAuthContext,
  type LiveCredentialTaskScope,
} from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-experimental-assistant-registry'
import type { AskKnowledgeBinding, AskKnowledgeLibraryId } from '@deepseek-ai/dsh-host-ask-knowledge'
import type { GrantScopedPermissionRequest } from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId, type DurableSessionEventInput, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-skill'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import {
  KNOWLEDGE_LIBRARY_ASSET_PREFIX,
  ProjectPlanCardId,
  ProjectWorkspaceError,
  ProjectWorkspaceService,
  canonicalizeMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  parseProjectMentions,
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
  type CreateProjectPlanCardRequest,
  type DeleteProjectPlanCardRequest,
  type LocalDisclosureEvidence,
  type LocalDisclosureEvidenceFileMatch,
  type MoveProjectPlanCardRequest,
  type ParsedProjectMention,
  type ProjectActivityEntry,
  type ProjectBundle,
  type ProjectCredentialBinding,
  type ProjectKnowledgeLibraryRef,
  type ProjectMentionKind,
  type ProjectPlanBoard,
  type ProjectPlanCard,
  type ProjectPlanExportResult,
  type ProjectPlanPriority,
  type ProjectPlanStatus,
  type ProjectProjectionAudience,
  type ProjectResolvedSkill,
  type ProjectSessionBinding,
  type ProjectSessionCollaborationTransitionResult,
  type ProjectSessionCredentialStatus,
  type ProjectSessionSummary,
  type ProjectSnapshot,
  type ResolvedProjectMention,
  type SubmitProjectComposerRequest,
  type SubmitProjectComposerResult,
  type UpdateProjectBundleRequest,
  type UpdateProjectPlanCardRequest,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import type {
  CloudAudienceScope,
  CloudDisclosureSourceOrigin,
  CloudDownloadedContinuationView,
  CloudJoinedProjectsResult,
  CloudJsonObject,
  CloudProjectAssetDownloadInput,
  CloudProjectAssetDownloadResult,
  CloudProjectAssetItemView,
  CloudProjectAssetRemoveInput,
  CloudProjectAssetUploadInput,
  CloudProjectAssetUploadResult,
  CloudProjectAssignmentCancelInput,
  CloudProjectAssignmentSubmitInput,
  CloudProjectAssignmentSubmitResult,
  CloudProjectAssignmentView,
  CloudProjectDisclosureApprovalView,
  CloudProjectDisclosureCancelInput,
  CloudProjectDisclosureEvidence,
  CloudProjectDisclosureReviewRequestInput,
  CloudProjectDisclosureReviewRequestResult,
  CloudProjectHandoffCancelInput,
  CloudProjectHandoffInput,
  CloudProjectHandoffPackageView,
  CloudProjectHandoffPreviewView,
  CloudProjectHandoffSubmitInput,
  CloudProjectKbReadInput,
  CloudProjectKbReadView,
  CloudProjectKbRetrieveInput,
  CloudProjectKbRetrieveView,
  CloudProjectOverview,
  CloudProjectPlanMutateInput,
  CloudProjectPlanMutateResult,
  CloudProjectScheduleActionKind,
  CloudProjectScheduleBrokerPrepared,
  CloudProjectScheduleOccurrenceView,
  CloudProjectSchedulesOverview,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { runProjectPlanExport } from './plan-export.ts'
import type {
  ProjectAssetFileItem,
  ProjectLibraryOption,
  ProjectScopedGrantItem,
  ProjectSkillOption,
  ProjectTeamOption,
  ProjectWorkspaceOverview,
} from './remote-types.ts'
import {
  ProjectWorkspaceSqliteStore,
  type CommittedProjectSessionRecord,
  type PersistedDownloadedCloudAsset,
  type PersistedSessionCredentialScope,
  type ResolvedWorkspaceMeta,
  type StagedProjectSessionRecord,
} from './sqlite-store.ts'
import { registerProjectPlanTools } from './tools.ts'

export {
  CLOUD_DISCLOSURE_SCHEMA_VERSION,
  PROJECT_WORKSPACE_SCHEMA_VERSION,
  ProjectWorkspaceSqliteStore,
  type CommittedProjectSessionRecord,
  type ExportedCardBaseline,
  type PersistedDownloadedCloudAsset,
  type PersistedSessionCredentialScope,
  type ReconciledCardEdit,
  type RecordedProjectSessionReceipt,
  type ResolvedWorkspaceMeta,
  type StagedProjectSessionRecord,
} from './sqlite-store.ts'
export {
  PROJECT_PLAN_FILENAME,
  assertSafeExportPath,
  atomicWritePlanMarkdown,
  digestPlanMarkdown,
  filterSharedPlanCards,
  parseProjectPlanMarkdown,
  renderProjectPlanMarkdown,
  runProjectPlanExport,
} from './plan-export.ts'
export { registerProjectPlanTools } from './tools.ts'
export type * from './remote-types.ts'

/** Default built-in standing institution squads available offline in P0. */
const BUILTIN_STANDING_TEAMS: readonly ProjectTeamOption[] = [
  { id: 'document', name: '公文与材料班子', description: 'Standing documentation and drafting squad (document).' },
  { id: 'case', name: '项目与案例班子', description: 'Standing case research and analysis squad (case).' },
  { id: 'comms', name: '传播与对外班子', description: 'Standing communications and outreach squad (comms).' },
]

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Domain failure surfaced from the Desktop Project Workspace RPC gateway. */
    'desktopProjectWorkspace/failed': {
      readonly code: string
      readonly expectedRevision?: number
      readonly actualRevision?: number
      readonly expectedDigest?: string | null
      readonly externalDigest?: string
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host-only display title state folded for adopted workspace sessions. */
    projectAdoptedTitle: AdoptedSessionTitleState
  }
}

interface AdoptedSessionTitleState {
  readonly explicit: string | null
  readonly firstPrompt: string | null
  readonly boundSeen: boolean
  readonly preBindExplicit: string | null
  readonly preBindFirstPrompt: string | null
  readonly postBindUserTitle: string | null
}

const INITIAL_ADOPTED_TITLE_STATE: AdoptedSessionTitleState = {
  explicit: null,
  firstPrompt: null,
  boundSeen: false,
  preBindExplicit: null,
  preBindFirstPrompt: null,
  postBindUserTitle: null,
}

const adoptedSessionTitleStateSchema: zod.ZodType<AdoptedSessionTitleState> = zod.object({
  explicit: zod.string().nullable(),
  firstPrompt: zod.string().nullable(),
  boundSeen: zod.boolean(),
  preBindExplicit: zod.string().nullable(),
  preBindFirstPrompt: zod.string().nullable(),
  postBindUserTitle: zod.string().nullable(),
})

const sessionTitlePayloadSchema = zod.object({
  title: zod.string().trim().min(1),
  source: zod.object({
    kind: zod.string(),
  }).optional(),
})

const coldSessionBindingHeaderSchema = zod.object({
  workspaceId: zod.string().min(1),
  projectTitle: zod.string(),
  isPrivate: zod.boolean(),
  bundleRevision: zod.number().int().nonnegative(),
  boundAt: zod.number(),
})

const workspaceDomainPutSchema = zod.object({
  path: zod.string().min(1),
  title: zod.string(),
  sessionIds: zod.array(zod.string()),
})

interface StagedKnowledgeLibraries {
  readonly validated: readonly ProjectKnowledgeLibraryRef[]
  readonly finalize: () => Promise<void>
}

interface PendingPostAttachFork {
  readonly session: Session
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly isPrivate: boolean
  readonly bundleRevision: number
  readonly createdAt: number
}

interface PendingIndexPromotion {
  readonly workspaceId: WorkspaceId
  readonly record: CommittedProjectSessionRecord
}

type ColdSessionReadResult =
  | {
    readonly status: 'ok'
    readonly header: {
      readonly id: SessionId
      readonly cwd?: string
      readonly origin?: string
      readonly delegationDepth?: number
      readonly isSeeded?: boolean
      readonly parentSession?: SessionId
      readonly createdAt: number
    }
    readonly events: readonly SessionEvent[]
  }
  | { readonly status: 'not-found' }
  | { readonly status: 'unreadable'; readonly error: unknown }

type AdoptedSessionInspection =
  | { readonly status: 'ok'; readonly summary: ProjectSessionSummary }
  | { readonly status: 'unreadable'; readonly error: unknown }
  | { readonly status: 'ineligible' }

function resolveBoundSessionCreatedAt(
  header: { readonly isSeeded?: boolean; readonly parentSession?: SessionId; readonly createdAt: number },
  boundAt: number,
): number {
  return header.isSeeded === true && header.parentSession !== undefined ? header.createdAt : boundAt
}

type StagedCommitStatus =
  | { readonly kind: 'committed'; readonly titleState: AdoptedSessionTitleState }
  | { readonly kind: 'uncommitted'; readonly hasConversationHistory: boolean }
  | { readonly kind: 'unreadable'; readonly error: unknown }

function isConfirmedSessionNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'SessionPersistenceNotFoundError') return true
  if (error.constructor.name === 'ApiSessionNotFound') return true
  if (error instanceof RemoteError && error.code === 'session/not-found') return true
  return 'code' in error && (error as { readonly code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

function isSchemaIncompatibleError(error: unknown): boolean {
  return error instanceof ProjectWorkspaceError && error.code === 'SCHEMA_INCOMPATIBLE'
}

function firstUserTextSnippet(
  content: Extract<SessionEvent, { type: 'user/message' }>['data']['content'],
): string | null {
  for (const part of content) {
    if (part.type !== 'text') continue
    const trimmed = part.text.trim()
    if (trimmed.length === 0) continue
    return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed
  }
  return null
}

function foldAdoptedSessionTitle(
  state: AdoptedSessionTitleState,
  event: SessionEvent,
): AdoptedSessionTitleState {
  const raw: { readonly type: string; readonly data?: unknown } = event
  if (raw.type === 'project/session-bound') {
    return coldSessionBindingHeaderSchema.safeParse(raw.data).success
      ? { ...state, boundSeen: true }
      : state
  }
  if (raw.type === 'session/title') {
    const parsed = sessionTitlePayloadSchema.safeParse(raw.data)
    if (!parsed.success) return state
    const title = parsed.data.title
    if (!state.boundSeen) {
      return { ...state, explicit: title, preBindExplicit: title }
    }
    return parsed.data.source?.kind === 'user'
      ? { ...state, explicit: title, postBindUserTitle: title }
      : { ...state, explicit: title }
  }
  if (state.firstPrompt === null && event.type === 'user/message' && event.data.source.kind === 'user') {
    const snippet = firstUserTextSnippet(event.data.content)
    if (snippet !== null) {
      return state.boundSeen
        ? { ...state, firstPrompt: snippet }
        : { ...state, firstPrompt: snippet, preBindFirstPrompt: snippet }
    }
  }
  return state
}

function resolveAdoptedTitle(state: AdoptedSessionTitleState, fallback: string): string {
  return state.explicit ?? state.firstPrompt ?? fallback
}

function resolveCommittedStagedTitle(
  state: AdoptedSessionTitleState,
  staged: StagedProjectSessionRecord,
): string {
  if (staged.hasExplicitTitle) return staged.title
  return state.postBindUserTitle ?? state.preBindExplicit ?? state.preBindFirstPrompt ?? staged.title
}

function toPromotedStagedRecord(
  staged: StagedProjectSessionRecord,
  titleState: AdoptedSessionTitleState,
): CommittedProjectSessionRecord {
  return {
    sessionId: staged.sessionId,
    workspaceId: staged.workspaceId,
    title: resolveCommittedStagedTitle(titleState, staged),
    isPrivate: staged.isPrivate,
    bundleRevision: staged.bundleRevision,
    createdAt: staged.createdAt,
  }
}

const projectAdoptedTitleProjectionDefinition = {
  key: 'projectAdoptedTitle',
  stateSchema: adoptedSessionTitleStateSchema,
  init: (): AdoptedSessionTitleState => INITIAL_ADOPTED_TITLE_STATE,
  apply: (state: AdoptedSessionTitleState, event: SessionEvent): AdoptedSessionTitleState =>
    foldAdoptedSessionTitle(state, event),
  stateVersion: 2,
} satisfies ProjectionDefinition<'projectAdoptedTitle', AdoptedSessionTitleState>

declare module '@deepseek-ai/cordis' {
  interface Context {
    desktopProjectWorkspace: DesktopProjectWorkspaceRemote
  }
}

/** Validated configuration for {@link DesktopProjectWorkspaceProvider}. */
export interface Config {
  /** Absolute directory under `$DSH_HOME` storing per-workspace `.sqlite` files; empty selects `<dshHome>/project-workspaces`. */
  readonly projectsRoot?: string
  /** Maximum UTF-8 bytes read when resolving one `@asset` workspace file mention into model-visible context. */
  readonly maxMentionAssetBytes?: number
}

/** Whether a Session header identifies a provider-owned delegated subagent rather than an ordinary user fork. */
function isDelegatedSubagentHeader(header: {
  readonly origin?: string
  readonly delegationDepth?: number
}): boolean {
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

/** Whether an error from optional `ctx.askKnowledge` signals a deleted or absent library. */
function isMissingLibraryError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as { readonly code?: unknown }).code === 'library-missing'
}

function mapProjectError(error: unknown): never {
  if (error instanceof RemoteError) {
    throw error
  }
  if (error instanceof ProjectWorkspaceError) {
    throw new RemoteError('desktopProjectWorkspace/failed', error.message, {
      code: error.code,
      ...error.details.expectedRevision === undefined ? {} : { expectedRevision: error.details.expectedRevision },
      ...error.details.actualRevision === undefined ? {} : { actualRevision: error.details.actualRevision },
      ...error.details.expectedDigest === undefined ? {} : { expectedDigest: error.details.expectedDigest },
      ...error.details.externalDigest === undefined ? {} : { externalDigest: error.details.externalDigest },
    })
  }
  const errorCode = error instanceof Error && 'code' in error && typeof (error as { readonly code?: unknown }).code === 'string'
    ? (error as { readonly code: string }).code.trim()
    : ''
  throw new RemoteError(
    'desktopProjectWorkspace/failed',
    error instanceof Error ? error.message : String(error),
    { code: errorCode.length > 0 ? errorCode : 'INTERNAL' },
  )
}

function resolveProjectsRoot(configured: string): string {
  const trimmed = configured.trim()
  return trimmed.length > 0 ? trimmed : dshHomePath('project-workspaces')
}

function splitRelativeAssetSegments(rawPath: string): readonly string[] | null {
  if (rawPath.length === 0 || rawPath.trim().length === 0 || rawPath.includes('\0') || isAbsolute(rawPath)) {
    return null
  }
  // On POSIX only `/` separates path components so literal `\` remains an exact
  // filename character; on Windows both `/` and `\` act as path separators.
  let parts: readonly string[]
  /* v8 ignore if -- Windows path separator; POSIX preserves literal backslashes in filenames. */
  if (sep === '\\') {
    parts = rawPath.split(/[\\/]/)
  } else {
    parts = rawPath.split('/')
  }
  const segments: string[] = []
  for (const part of parts) {
    if (part === '..' || part.length === 0) return null
    if (part === '.') continue
    segments.push(part)
  }
  return segments.length > 0 ? segments : null
}

async function readSafeWorkspaceFile(
  workspacePath: string,
  relPath: string,
  maxBytes: number,
): Promise<{ readonly relativePath: string; readonly content: string }> {
  const segments = splitRelativeAssetSegments(relPath)
  if (segments === null) {
    throw new ProjectWorkspaceError('UNSAFE_EXPORT_PATH', `asset path "${relPath}" must be workspace-relative`)
  }
  const canonicalRoot = await realpath(workspacePath)
  // Walk each exact component from canonicalRoot to reject symlinks inside the workspace.
  let current = canonicalRoot
  let finalIsFile = false
  for (const segment of segments) {
    current = join(current, segment)
    const info = await lstat(current)
    if (info.isSymbolicLink()) {
      throw new ProjectWorkspaceError('UNSAFE_EXPORT_PATH', `refusing to read symlinked asset "${relPath}"`)
    }
    finalIsFile = info.isFile()
  }
  const rel = relative(canonicalRoot, current)
  /* v8 ignore next 3 -- splitRelativeAssetSegments rejects empty, `..`, and absolute components. */
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ProjectWorkspaceError('UNSAFE_EXPORT_PATH', `asset path "${relPath}" escapes workspace root`)
  }
  if (!finalIsFile) {
    throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `workspace asset "${relPath}" is not a regular file`)
  }
  const handle = await open(current, 'r')
  const buf = Buffer.allocUnsafe(maxBytes + 1)
  let totalRead = 0
  try {
    while (totalRead < buf.length) {
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
  } finally {
    await handle.close()
  }
  const truncated = totalRead > maxBytes
  const text = truncated
    ? new StringDecoder('utf8').write(buf.subarray(0, maxBytes))
    : buf.subarray(0, totalRead).toString('utf8')
  return {
    relativePath: segments.join('/'),
    content: truncated ? `${text}\n[... truncated at ${maxBytes} bytes]` : text,
  }
}

async function listWorkspaceFiles(workspacePath: string, limit = 80): Promise<readonly ProjectAssetFileItem[]> {
  try {
    const canonicalRoot = await realpath(workspacePath)
    const entries = await readdir(canonicalRoot, { withFileTypes: true })
    const items: ProjectAssetFileItem[] = []
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.startsWith('.PROJECT_PLAN.')) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isFile() || entry.isDirectory()) {
        items.push({
          relativePath: entry.name,
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : 'file',
        })
      }
      if (items.length >= limit) break
    }
    return items.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1))
  } catch (error: unknown) {
    // Missing or unreadable directory returns empty asset list cleanly.
    void error
    return []
  }
}

interface SessionCredentialScopeRecord {
  readonly rootSessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly scope: LiveCredentialTaskScope
  readonly approvedCredentialRefs: readonly ProjectCredentialBinding[]
  readonly approvedIdentifiers: ReadonlySet<string>
  readonly childSessionIds: Set<SessionId>
  transitionReason: string | null
  personalCredentialTainted: boolean
}

interface DownloadedCloudAssetRecord {
  readonly projectCode: string
  readonly relativePath: string
  readonly downloadedDigest: string
  readonly sourceAudienceScope: CloudAudienceScope
}

const AUDIENCE_SCOPE_RANK: Readonly<Record<CloudAudienceScope, number>> = {
  narrow: 1,
  project_members: 2,
  organization_wide: 3,
}

const CONTINUATION_MAX_UPLOAD_BYTES = 25 * 1024 * 1024

const CONTINUATION_CONTENT_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

function narrowestAudienceScope(
  ...scopes: readonly (CloudAudienceScope | undefined)[]
): CloudAudienceScope | undefined {
  let narrowest: CloudAudienceScope | undefined
  for (const scope of scopes) {
    if (scope === undefined) continue
    if (narrowest === undefined || AUDIENCE_SCOPE_RANK[scope] < AUDIENCE_SCOPE_RANK[narrowest]) {
      narrowest = scope
    }
  }
  return narrowest
}

type VerifiedContinuationReadResult =
  | {
    readonly ok: true
    readonly record: PersistedDownloadedCloudAsset
    readonly bytes: Buffer
    readonly sha256: string
    readonly contentType: string
  }
  | {
    readonly ok: false
    readonly record: PersistedDownloadedCloudAsset
    readonly liveState: 'missing' | 'invalid_type' | 'too_large' | 'unreadable'
    readonly reason: string
  }

/**
 * Local offline implementation of `ctx.projectWorkspaces`.
 * Owns SQLite persistence under `$DSH_HOME`, immutable session inheritance,
 * canonical `@` mention resolution, opt-in `PROJECT_PLAN.md` export, Plan
 * tools, and the Desktop RPC gateway.
 */
export default class DesktopProjectWorkspaceProvider extends ProjectWorkspaceService {
  static inject = ['workspaceRegistry', 'sessions', 'sessionProjections', 'systemPrompt']

  static Config: z<Config> = z.object({
    projectsRoot: z.string().default(''),
    maxMentionAssetBytes: z.natural().min(256).max(262_144).default(16_384),
  })

  private readonly store: ProjectWorkspaceSqliteStore
  private readonly maxMentionAssetBytes: number
  private clock: () => number = Date.now
  private disposed = false
  private bindingProjection: ProjectionHandle<ProjectSessionBinding | null> | undefined
  private adoptedTitleProjection: ProjectionHandle<AdoptedSessionTitleState> | undefined
  private readonly liveConversationSessions = new WeakSet<Session>()
  private readonly composerOwnedSessions = new Set<SessionId>()
  private readonly failedComposerSessions = new Set<SessionId>()
  private readonly composerSessionLocks = new Map<SessionId, Promise<void>>()
  private readonly pendingAutoBinds = new Map<SessionId, { readonly workspaceId: WorkspaceId; readonly task: Promise<void> }>()
  private readonly pendingPostAttachForks = new Map<SessionId, PendingPostAttachFork>()
  private readonly pendingPostAttachRegistrations = new Map<
    SessionId,
    { readonly workspaceId: WorkspaceId; readonly task: Promise<void> }
  >()
  private readonly knownWorkspaceSessions = new Map<WorkspaceId, Set<SessionId>>()
  private readonly activeStagedCommits = new Set<SessionId>()
  private readonly activeStagedRecoveries = new Map<WorkspaceId, Promise<void>>()
  private readonly pendingIndexPromotions = new Map<SessionId, PendingIndexPromotion>()
  private readonly activeComposerSubmits = new Set<Promise<unknown>>()
  private readonly sessionCredentialScopes = new Map<SessionId, SessionCredentialScopeRecord>()
  private readonly childToRootSession = new Map<SessionId, SessionId>()
  private readonly workspacePersonalTaint = new Set<WorkspaceId>()
  private readonly downloadedCloudAssets = new Map<string, DownloadedCloudAssetRecord>()

  /**
   * @param ctx - Host Cordis context.
   * @param config - Validated plugin configuration.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    const resolved = DesktopProjectWorkspaceProvider.Config(config)
    this.store = new ProjectWorkspaceSqliteStore(resolveProjectsRoot(resolved.projectsRoot as string), () => this.clock())
    this.maxMentionAssetBytes = resolved.maxMentionAssetBytes as number

    ctx.effect(() => async () => {
      this.disposed = true
      await this.awaitQuiescence()
      this.pendingPostAttachForks.clear()
      this.pendingIndexPromotions.clear()
      this.knownWorkspaceSessions.clear()
      this.activeStagedCommits.clear()
      this.composerOwnedSessions.clear()
      this.failedComposerSessions.clear()
      this.store.close()
    }, 'desktop-project-workspace.sqlite-close')

    ctx.inject(['tools'], (toolsCtx) => {
      toolsCtx.effect(
        () => registerProjectPlanTools(toolsCtx, this, {
          awaitSessionBind: sessionId => this.awaitPendingAutoBind(sessionId),
        }),
        'desktop-project-workspace.plan-tools',
      )
    })

    ctx.plugin(DesktopProjectWorkspaceRemote, { provider: this })
  }

  /**
   * Override the wall clock used for deterministic snapshot and unit tests.
   * @param clock - Millisecond timestamp supplier.
   */
  setClock(clock: () => number): void {
    this.clock = clock
  }

  /** Register durable Session projections, hooks, and prompt sections with automatic disposal on unload. */
  protected async [Service.init](): Promise<void> {
    const [bindingHandle, mentionsHandle, adoptedTitleHandle] = await Promise.all([
      this.ctx.sessionProjections.register(projectSessionBindingProjectionDefinition),
      this.ctx.sessionProjections.register(projectMentionsProjectionDefinition),
      this.ctx.sessionProjections.register(projectAdoptedTitleProjectionDefinition),
    ])
    this.bindingProjection = bindingHandle
    this.adoptedTitleProjection = adoptedTitleHandle

    this.ctx.effect(() => async () => {
      this.disposed = true
      await this.awaitQuiescence()
      this.bindingProjection = undefined
      this.adoptedTitleProjection = undefined
      await adoptedTitleHandle.dispose()
      await mentionsHandle.dispose()
      await bindingHandle.dispose()
    }, 'desktop-project-workspace.projections')

    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'turn/start') {
        this.liveConversationSessions.add(session)
      }
    })

    for (const workspace of this.ctx.workspaceRegistry.list()) {
      this.knownWorkspaceSessions.set(workspace.id, new Set(workspace.sessionIds))
    }

    this.ctx.on('session/disposed', (session) => {
      this.pendingPostAttachForks.delete(session.id)
    })

    this.ctx.on('domain/changed', (change) => {
      this.handleWorkspaceDomainChanged(change)
    })

    // Standalone Sessions (without a lifecycle-owning Agent) inherit the
    // workspace bundle automatically without mutating workspace membership.
    // Agent-backed Sessions defer to `agent/created`, which carries the
    // authoritative startup vs resume source so resumed, detached, or
    // removed-workspace Sessions are never rebound or reattached.
    this.ctx.on('session/created', (session) => {
      if (this.ctx.get('agents')?.get(session.id) !== undefined) return
      this.scheduleOrdinarySessionBind(session, bindingHandle, { attachWorkspace: false, propagateError: false })
    })

    // Serial agent/created hook runs verified project binding and workspace
    // membership registration ONLY for brand-new startup Agents before
    // `agents.create()` / `sessionController.create()` resolves.
    this.ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'resume' || source === 'compact') return undefined
      this.scheduleOrdinarySessionBind(agent.session, bindingHandle, { attachWorkspace: true, propagateError: true })
      await this.awaitPendingAutoBind(agent.session.id)
      return undefined
    })

    this.ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const session = context.agent?.session
      if (session !== undefined) {
        await this.awaitPendingAutoBind(session.id)
        const binding = bindingHandle.stateOf(session)
        if (binding !== null) {
          const rendered = formatProjectSessionPrompt(binding)
          if (rendered.length > 0) {
            for (const section of assembly.sections) {
              if (section.name === 'project-workspace:bundle') section.text = rendered
            }
          }
        }
      }
      return next()
    })

    this.ctx.effect(() => this.ctx.systemPrompt.section({
      name: 'project-workspace:bundle',
      order: 88,
      interpolate: false,
      text: (context) => {
        const session = context.agent?.session
        if (session === undefined) return ''
        const binding = bindingHandle.stateOf(session)
        return binding === null ? '' : formatProjectSessionPrompt(binding)
      },
    }), 'desktop-project-workspace.bundle-prompt')

    this.ctx.effect(() => this.ctx.systemPrompt.context({
      name: 'project-workspace:mentions',
      order: 92,
      interpolate: false,
      required: true,
      text: (context) => {
        const session = context.agent?.session
        if (session === undefined) return ''
        return formatProjectMentionsContext(mentionsHandle.stateOf(session))
      },
    }), 'desktop-project-workspace.mentions-context')

    this.ctx.inject(['sandboxPolicy'], (policyCtx) => {
      policyCtx.effect(
        () => policyCtx.sandboxPolicy.registerSessionWorkspaceResolver(
          session => bindingHandle.stateOf(session)?.workspaceId ?? this.pendingAutoBinds.get(session.id)?.workspaceId,
        ),
        'desktop-project-workspace.sandbox-workspace-resolver',
      )
    })

    // Live Desktop credential task-scope consumer across model streaming, tool execution,
    // delegated subagents/teammate seats, and pre-resolution credential access gates.
    this.ctx.inject(['credentials'], (credCtx) => {
      credCtx.effect(
        () => credCtx.credentials.registerAccessGate((operation, target, activeTaskId) => {
          if (activeTaskId === null || isModelProviderAuthContext()) return
          const entry = this.sessionCredentialScopes.get(SessionId(activeTaskId))
          if (entry === undefined) return
          const liveWs = this.ctx.workspaceRegistry.get(entry.workspaceId)
          if (liveWs === undefined || this.ctx.workspaceRegistry.archivedSessionIds.includes(entry.rootSessionId)) {
            throw new CredentialAccessDeniedError(
              'PERSONAL_CREDENTIAL_BLOCKED',
              operation,
              target,
              activeTaskId,
              `Credential '${target}' denied because workspace '${entry.workspaceId}' or session '${entry.rootSessionId}' is no longer active`,
            )
          }
          if (
            entry.scope.mode === 'local_single_user'
            && !entry.approvedIdentifiers.has(target)
          ) {
            entry.personalCredentialTainted = true
            this.workspacePersonalTaint.add(entry.workspaceId)
            this.store.markWorkspacePersonalTainted(
              { workspaceId: liveWs.id, title: liveWs.title, workspacePath: liveWs.path },
              entry.rootSessionId,
              entry.approvedCredentialRefs,
            )
          }
        }),
        'desktop-project-workspace.credential-access-gate',
      )
    })

    this.ctx.on('llm/stream', (options, next) => {
      if (options.sessionId === undefined) return next()
      const liveSession = this.ctx.sessions.get(options.sessionId)
      const entry = this.resolveTrackedCredentialScope(options.sessionId, liveSession?.header.parentSession)
      if (entry === undefined) return next()
      const startedEpoch = entry.scope.epoch
      const callController = new AbortController()
      const detachChild = entry.scope.transitionedToCollaboration
        ? (): void => {}
        : entry.scope.attachChildAbortController(callController)
      const upstreamSignal = options.signal
      const onCallerAbort = (): void => {
        callController.abort(upstreamSignal?.reason)
      }
      if (upstreamSignal !== undefined) {
        if (upstreamSignal.aborted) {
          callController.abort(upstreamSignal.reason)
        } else {
          upstreamSignal.addEventListener('abort', onCallerAbort, { once: true })
        }
      }
      const fusedSignal = upstreamSignal === undefined
        ? callController.signal
        : AbortSignal.any([upstreamSignal, callController.signal])
      const hadSignalProp = Object.prototype.hasOwnProperty.call(options, 'signal')
      const canAssignSignal = !Object.isFrozen(options)
      const mutableOptions = options as { signal?: AbortSignal | undefined }
      return (async function* () {
        if (entry.personalCredentialTainted && !entry.scope.isPersonalResultAdmissible(startedEpoch)) {
          detachChild()
          upstreamSignal?.removeEventListener('abort', onCallerAbort)
          throw new CredentialAccessDeniedError(
            'COLLABORATION_TRANSITION_CANCELLED',
            'resolve',
            'llm/stream',
            entry.scope.taskId,
            'Personal-tainted session cannot transmit model requests after transition to multi-member collaboration',
          )
        }
        if (canAssignSignal) {
          mutableOptions.signal = fusedSignal
        }
        const inner = entry.scope.run(() => next())
        const iterator = entry.scope.run(() => inner[Symbol.asyncIterator]())
        try {
          while (true) {
            if (entry.scope.epoch !== startedEpoch) {
              throw entry.scope.signal.reason instanceof Error
                ? entry.scope.signal.reason
                : new CredentialAccessDeniedError(
                  'COLLABORATION_TRANSITION_CANCELLED',
                  'resolve',
                  'llm/stream',
                  entry.scope.taskId,
                  'Model stream aborted by transition to multi-member collaboration',
                )
            }
            const step = await entry.scope.run(() => iterator.next())
            if (step.done) break
            if (
              entry.scope.epoch !== startedEpoch
              || (entry.personalCredentialTainted && !entry.scope.isPersonalResultAdmissible(startedEpoch))
            ) {
              const contained = entry.scope.containPersonalResult(startedEpoch, step.value)
              throw new CredentialAccessDeniedError(
                contained.admitted ? 'COLLABORATION_TRANSITION_CANCELLED' : contained.code,
                'resolve',
                'llm/stream',
                entry.scope.taskId,
                'Late personal-connector model output contained after transition to multi-member collaboration',
              )
            }
            yield step.value
          }
        } finally {
          detachChild()
          upstreamSignal?.removeEventListener('abort', onCallerAbort)
          try {
            await entry.scope.run(() => iterator.return?.())
          } finally {
            if (canAssignSignal) {
              if (hadSignalProp) {
                mutableOptions.signal = upstreamSignal
              } else {
                Reflect.deleteProperty(mutableOptions, 'signal')
              }
            }
          }
        }
      })()
    })

    this.ctx.on('tools/execute', async (exec, next) => {
      const sessionId = exec.agent?.session.id
      const parentId = exec.agent?.session.header.parentSession
      if (sessionId === undefined) return next()
      const entry = this.resolveTrackedCredentialScope(sessionId, parentId)
      if (entry === undefined) return next()
      const startedEpoch = entry.scope.epoch
      const toolController = new AbortController()
      const detachChild = entry.scope.transitionedToCollaboration
        ? (): void => {}
        : entry.scope.attachChildAbortController(toolController)
      const upstreamSignal = exec.signal
      exec.signal = AbortSignal.any([upstreamSignal, toolController.signal])
      try {
        const result = await entry.scope.run(() => next())
        if (
          entry.scope.epoch !== startedEpoch
          || (entry.personalCredentialTainted && !entry.scope.isPersonalResultAdmissible(startedEpoch))
        ) {
          const contained = entry.scope.containPersonalResult(startedEpoch, result)
          if (!contained.admitted || entry.scope.epoch !== startedEpoch) {
            const rawReason: unknown = entry.scope.signal.reason ?? entry.transitionReason
            const transitionDetail = rawReason instanceof Error
              ? `: ${rawReason.message}`
              : (typeof rawReason === 'string' && rawReason.length > 0
                ? `: ${rawReason}`
                : '')
            throw new CredentialAccessDeniedError(
              contained.admitted ? 'COLLABORATION_TRANSITION_CANCELLED' : contained.code,
              'resolve',
              exec.name,
              entry.scope.taskId,
              `Late personal-connector tool result contained after transition to multi-member collaboration${transitionDetail}`,
            )
          }
        }
        return result
      } finally {
        exec.signal = upstreamSignal
        detachChild()
      }
    })
  }

  private resolveWorkspaceMetaIfRegistered(workspaceId: WorkspaceId): ResolvedWorkspaceMeta | undefined {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) return undefined
    return {
      workspaceId: workspace.id,
      title: workspace.title,
      workspacePath: workspace.path,
    }
  }

  private hydratePersistedCredentialScope(
    meta: ResolvedWorkspaceMeta,
    persisted: PersistedSessionCredentialScope,
    bindingRefs?: readonly ProjectCredentialBinding[],
  ): SessionCredentialScopeRecord {
    const existing = this.sessionCredentialScopes.get(persisted.sessionId)
    if (existing !== undefined) {
      if (persisted.personalCredentialTainted) {
        existing.personalCredentialTainted = true
        this.workspacePersonalTaint.add(meta.workspaceId)
      }
      if (persisted.transitionedToCollaboration) {
        const persistedTargetMode = persisted.mode === 'cloud_project' ? 'cloud_project' : 'collaborative'
        if (!existing.scope.transitionedToCollaboration || (persistedTargetMode === 'cloud_project' && existing.scope.mode !== 'cloud_project')) {
          existing.scope.transitionToCollaboration(persisted.transitionReason ?? undefined, persistedTargetMode)
        }
      }
      return existing
    }
    const effectiveRefs = bindingRefs !== undefined && bindingRefs.length > 0
      ? bindingRefs
      : persisted.approvedCredentialRefs
    const allowedRefs = effectiveRefs.filter(item => item.kind === 'ref').map(item => item.identifier)
    const allowedKeys = effectiveRefs.filter(item => item.kind === 'key').map(item => item.identifier)
    const confirmedRefs = effectiveRefs
      .filter(item => item.kind === 'ref' && item.confirmedAt > 0)
      .map(item => item.identifier)
    const confirmedKeys = effectiveRefs
      .filter(item => item.kind === 'key' && item.confirmedAt > 0)
      .map(item => item.identifier)
    const scope = createCredentialTaskScope({
      taskId: persisted.sessionId,
      mode: persisted.mode,
      allowedRefs,
      allowedKeys,
      explicitLocalConfirmedRefs: confirmedRefs,
      explicitLocalConfirmedKeys: confirmedKeys,
      initialEpoch: persisted.epoch,
      initialTransitionedToCollaboration: persisted.transitionedToCollaboration,
    })
    const persistedChildren = this.store.listDelegatedChildren(meta, persisted.sessionId)
    const record: SessionCredentialScopeRecord = {
      rootSessionId: persisted.sessionId,
      workspaceId: meta.workspaceId,
      scope,
      approvedCredentialRefs: [...effectiveRefs],
      approvedIdentifiers: new Set([...allowedRefs, ...allowedKeys]),
      childSessionIds: new Set<SessionId>(persistedChildren),
      transitionReason: persisted.transitionReason,
      personalCredentialTainted: persisted.personalCredentialTainted,
    }
    this.sessionCredentialScopes.set(persisted.sessionId, record)
    for (const childId of persistedChildren) {
      this.childToRootSession.set(childId, persisted.sessionId)
    }
    if (persisted.personalCredentialTainted) {
      this.workspacePersonalTaint.add(meta.workspaceId)
    }
    return record
  }

  private linkDelegatedChildToRoot(
    root: SessionCredentialScopeRecord,
    childSessionId: SessionId,
  ): SessionCredentialScopeRecord {
    if (childSessionId === root.rootSessionId) return root
    root.childSessionIds.add(childSessionId)
    this.childToRootSession.set(childSessionId, root.rootSessionId)
    const meta = this.resolveWorkspaceMetaIfRegistered(root.workspaceId)
    if (meta !== undefined) {
      this.store.recordDelegatedChildSession(meta, root.rootSessionId, childSessionId)
    }
    return root
  }

  private findPersistedCredentialScope(
    sessionId: SessionId,
    parentSessionId?: SessionId,
    workspaceHint?: WorkspaceId,
  ): { readonly meta: ResolvedWorkspaceMeta; readonly persisted: PersistedSessionCredentialScope } | undefined {
    const candidates: ResolvedWorkspaceMeta[] = []
    if (workspaceHint !== undefined) {
      const meta = this.resolveWorkspaceMetaIfRegistered(workspaceHint)
      if (meta !== undefined) candidates.push(meta)
    } else {
      const liveSession = this.ctx.sessions.get(sessionId)
      const sessionCwd = safeRealpathSyncLocal(liveSession?.header.cwd)
      const allWorkspaces = this.ctx.workspaceRegistry.list()
      if (sessionCwd !== undefined) {
        const matched = allWorkspaces.find(ws => safeRealpathSyncLocal(ws.path) === sessionCwd)
        if (matched !== undefined) {
          candidates.push({ workspaceId: matched.id, title: matched.title, workspacePath: matched.path })
        }
      }
      for (const ws of allWorkspaces) {
        if (candidates.some(c => c.workspaceId === ws.id)) continue
        candidates.push({ workspaceId: ws.id, title: ws.title, workspacePath: ws.path })
      }
    }
    for (const meta of candidates) {
      const direct = this.store.getSessionCredentialScope(meta, sessionId)
      if (direct !== null) return { meta, persisted: direct }
      if (parentSessionId !== undefined) {
        const fromParent = this.store.getSessionCredentialScope(meta, parentSessionId)
        if (fromParent !== null) return { meta, persisted: fromParent }
      }
    }
    return undefined
  }

  private ensureCredentialScopeForSession(
    session: Session,
    binding: ProjectSessionBinding,
  ): SessionCredentialScopeRecord {
    const meta = this.resolveWorkspaceMetaIfRegistered(binding.workspaceId)
    // Walk delegation parent chain so delegated subagents and teammate seats inherit the exact root scope.
    let ancestorId = session.header.parentSession
    const visited = new Set<SessionId>([session.id])
    while (ancestorId !== undefined && !visited.has(ancestorId)) {
      visited.add(ancestorId)
      const rootId = this.childToRootSession.get(ancestorId) ?? ancestorId
      const existingRoot = this.sessionCredentialScopes.get(rootId)
      if (existingRoot !== undefined) {
        if (existingRoot.workspaceId === binding.workspaceId) {
          return this.linkDelegatedChildToRoot(existingRoot, session.id)
        }
        break
      }
      const ancestorSession = this.ctx.sessions.get(ancestorId)
      if (ancestorSession !== undefined) {
        const ancestorBinding = this.bindingOf(ancestorSession)
        if (ancestorBinding !== null && ancestorBinding.workspaceId === binding.workspaceId) {
          const createdRoot = this.ensureCredentialScopeForSession(ancestorSession, ancestorBinding)
          return this.linkDelegatedChildToRoot(createdRoot, session.id)
        }
      }
      if (meta !== undefined) {
        const persistedAncestor = this.store.getSessionCredentialScope(meta, ancestorId)
        if (persistedAncestor !== null) {
          const hydratedRoot = this.hydratePersistedCredentialScope(meta, persistedAncestor, binding.approvedCredentialRefs)
          return this.linkDelegatedChildToRoot(hydratedRoot, session.id)
        }
      }
      ancestorId = ancestorSession?.header.parentSession
    }
    const existing = this.sessionCredentialScopes.get(session.id)
    if (existing !== undefined) return existing
    if (meta !== undefined) {
      const persisted = this.store.getSessionCredentialScope(meta, session.id)
      if (persisted !== null) {
        const hydrated = this.hydratePersistedCredentialScope(meta, persisted, binding.approvedCredentialRefs)
        return persisted.sessionId !== session.id
          ? this.linkDelegatedChildToRoot(hydrated, session.id)
          : hydrated
      }
    }
    const allowedRefs = binding.approvedCredentialRefs
      .filter(item => item.kind === 'ref')
      .map(item => item.identifier)
    const allowedKeys = binding.approvedCredentialRefs
      .filter(item => item.kind === 'key')
      .map(item => item.identifier)
    const confirmedRefs = binding.approvedCredentialRefs
      .filter(item => item.kind === 'ref' && item.confirmedAt > 0)
      .map(item => item.identifier)
    const confirmedKeys = binding.approvedCredentialRefs
      .filter(item => item.kind === 'key' && item.confirmedAt > 0)
      .map(item => item.identifier)
    const scope = createCredentialTaskScope({
      taskId: session.id,
      mode: binding.isPrivate ? 'local_single_user' : 'collaborative',
      allowedRefs,
      allowedKeys,
      explicitLocalConfirmedRefs: confirmedRefs,
      explicitLocalConfirmedKeys: confirmedKeys,
    })
    const record: SessionCredentialScopeRecord = {
      rootSessionId: session.id,
      workspaceId: binding.workspaceId,
      scope,
      approvedCredentialRefs: [...binding.approvedCredentialRefs],
      approvedIdentifiers: new Set([...allowedRefs, ...allowedKeys]),
      childSessionIds: new Set<SessionId>(),
      transitionReason: null,
      personalCredentialTainted: false,
    }
    this.sessionCredentialScopes.set(session.id, record)
    return record
  }

  private resolveTrackedCredentialScope(
    sessionId: SessionId,
    parentSessionId?: SessionId,
    workspaceHint?: WorkspaceId,
  ): SessionCredentialScopeRecord | undefined {
    const mappedRoot = this.childToRootSession.get(sessionId)
    if (mappedRoot !== undefined) {
      return this.sessionCredentialScopes.get(mappedRoot)
    }
    const direct = this.sessionCredentialScopes.get(sessionId)
    if (direct !== undefined) return direct
    if (parentSessionId !== undefined) {
      const parentRootId = this.childToRootSession.get(parentSessionId) ?? parentSessionId
      const parentEntry = this.sessionCredentialScopes.get(parentRootId)
      if (parentEntry !== undefined) {
        return this.linkDelegatedChildToRoot(parentEntry, sessionId)
      }
    }
    const liveSession = this.ctx.sessions.get(sessionId)
    const effectiveParentId = parentSessionId ?? liveSession?.header.parentSession
    if (liveSession !== undefined && this.bindingProjection !== undefined) {
      const binding = this.bindingOf(liveSession)
      if (binding !== null) {
        return this.ensureCredentialScopeForSession(liveSession, binding)
      }
    }
    const parentSession = effectiveParentId !== undefined ? this.ctx.sessions.get(effectiveParentId) : undefined
    if (parentSession !== undefined && this.bindingProjection !== undefined) {
      const parentBinding = this.bindingOf(parentSession)
      if (parentBinding !== null) {
        const root = this.ensureCredentialScopeForSession(parentSession, parentBinding)
        return this.linkDelegatedChildToRoot(root, sessionId)
      }
    }
    const persistedHit = this.findPersistedCredentialScope(sessionId, effectiveParentId, workspaceHint)
    if (persistedHit !== undefined) {
      const hydrated = this.hydratePersistedCredentialScope(persistedHit.meta, persistedHit.persisted)
      return persistedHit.persisted.sessionId !== sessionId
        ? this.linkDelegatedChildToRoot(hydrated, sessionId)
        : hydrated
    }
    return undefined
  }

  /**
   * Durably record a downloaded cloud vault asset's immutable digest so Desktop detects locally
   * modified continuation files across restarts before any upload, attachment, publication, or handoff route.
   *
   * @param localPath - Absolute local destination path of the downloaded cloud asset.
   * @param record - Cloud project, relative path, downloaded SHA-256 digest, and source audience scope.
   */
  override recordDownloadedCloudAsset(localPath: string, record: DownloadedCloudAssetRecord): void {
    const canonical = safeRealpathSyncLocal(localPath) ?? localPath
    this.downloadedCloudAssets.set(canonical, record)
    this.store.recordDownloadedCloudAsset({
      canonicalPath: canonical,
      projectCode: record.projectCode,
      relativePath: record.relativePath,
      downloadedDigest: record.downloadedDigest,
      sourceAudienceScope: record.sourceAudienceScope,
    })
  }

  /**
   * Transition an active local project session (and all delegated child subagents/teammate seats)
   * from private single-user mode into multi-member collaboration. Persists the credential
   * restriction and delegated child links durably in SQLite before acknowledging while keeping
   * private session history and titles out of shared projections.
   */
  override async transitionSessionToCollaboration(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId: SessionId
    readonly targetMode?: 'collaborative' | 'cloud_project' | undefined
    readonly reason?: string | undefined
  }): Promise<ProjectSessionCollaborationTransitionResult> {
    await this.awaitPendingAutoBind(request.sessionId)
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    const liveSession = this.ctx.sessions.get(request.sessionId)
    const binding = liveSession !== undefined && this.bindingProjection !== undefined
      ? this.bindingOf(liveSession)
      : null
    const existingEntry = this.resolveTrackedCredentialScope(
      request.sessionId,
      liveSession?.header.parentSession,
      workspace.id,
    )
    const belongsToWorkspace = (binding !== null && binding.workspaceId === workspace.id)
      || (existingEntry !== undefined && existingEntry.workspaceId === workspace.id)
      || workspace.sessionIds.includes(request.sessionId)
    if (!belongsToWorkspace) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${request.sessionId}" does not belong to workspace "${workspace.id}"`,
      )
    }
    if (
      (binding !== null && binding.workspaceId !== workspace.id)
      || (existingEntry !== undefined && existingEntry.workspaceId !== workspace.id)
    ) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${request.sessionId}" belongs to a different project workspace`,
      )
    }
    let entry = existingEntry
    if (entry === undefined) {
      if (liveSession !== undefined && binding !== null) {
        entry = this.ensureCredentialScopeForSession(liveSession, binding)
      } else {
        const persisted = this.store.getSessionCredentialScope(meta, request.sessionId)
        if (persisted !== null) {
          entry = this.hydratePersistedCredentialScope(meta, persisted)
        } else {
          const scope = createCredentialTaskScope({
            taskId: request.sessionId,
            mode: 'local_single_user',
          })
          entry = {
            rootSessionId: request.sessionId,
            workspaceId: workspace.id,
            scope,
            approvedCredentialRefs: [],
            approvedIdentifiers: new Set<string>(),
            childSessionIds: new Set<SessionId>(),
            transitionReason: null,
            personalCredentialTainted: false,
          }
          this.sessionCredentialScopes.set(request.sessionId, entry)
        }
      }
    }
    const reason = request.reason
      ?? (request.targetMode === 'cloud_project'
        ? 'Session transitioned into cloud project collaboration'
        : 'Session transitioned into multi-member collaboration')

    // Discover every persisted and live delegated child session before committing the durable scope.
    const affectedSessionIds = new Set<SessionId>([
      entry.rootSessionId,
      ...entry.childSessionIds,
      ...this.store.listDelegatedChildren(meta, entry.rootSessionId),
    ])
    const agents = this.ctx.get('agents')
    let expanded = true
    while (expanded) {
      expanded = false
      if (agents !== undefined) {
        for (const agent of agents.list()) {
          const parent = agent.session.header.parentSession
          if (parent !== undefined && affectedSessionIds.has(parent) && !affectedSessionIds.has(agent.session.id)) {
            affectedSessionIds.add(agent.session.id)
            entry.childSessionIds.add(agent.session.id)
            this.childToRootSession.set(agent.session.id, entry.rootSessionId)
            expanded = true
          }
        }
      }
      for (const session of this.ctx.sessions.list()) {
        const parent = session.header.parentSession
        if (parent !== undefined && affectedSessionIds.has(parent) && !affectedSessionIds.has(session.id)) {
          affectedSessionIds.add(session.id)
          entry.childSessionIds.add(session.id)
          this.childToRootSession.set(session.id, entry.rootSessionId)
          expanded = true
        }
      }
    }

    const targetMode: 'collaborative' | 'cloud_project' = request.targetMode === 'cloud_project'
      ? 'cloud_project'
      : 'collaborative'
    const nextEpoch = !entry.scope.transitionedToCollaboration || entry.scope.mode === 'local_single_user'
      ? entry.scope.epoch + 1
      : entry.scope.epoch
    const persistedChildIds = [...affectedSessionIds].filter(id => id !== entry.rootSessionId)

    // Persist the collaboration restriction and delegated child mappings durably BEFORE acknowledging.
    const persisted = this.store.persistSessionCredentialScope(meta, {
      rootSessionId: entry.rootSessionId,
      mode: targetMode,
      epoch: nextEpoch,
      transitionedToCollaboration: true,
      personalCredentialTainted: entry.personalCredentialTainted,
      approvedCredentialRefs: entry.approvedCredentialRefs,
      transitionReason: reason,
      childSessionIds: persistedChildIds,
    })

    entry.transitionReason = persisted.transitionReason
    const effectiveMode = persisted.mode === 'cloud_project' ? 'cloud_project' : 'collaborative'
    const newEpoch = entry.scope.transitionToCollaboration(reason, effectiveMode)

    let cancelledAgentCount = 0
    if (agents !== undefined) {
      for (const sid of affectedSessionIds) {
        const agent = agents.get(sid)
        if (agent !== undefined) {
          agent.cancel({ kind: 'user' })
          cancelledAgentCount += 1
        }
      }
    }
    return {
      workspaceId: workspace.id,
      sessionId: entry.rootSessionId,
      epoch: newEpoch,
      transitionedToCollaboration: true,
      cancelledAgentCount,
      personalCredentialTainted: entry.personalCredentialTainted,
    }
  }

  /**
   * Inspect live or durably persisted credential task-scope status for a workspace-bound Desktop session.
   */
  override async getSessionCredentialStatus(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId: SessionId
  }): Promise<ProjectSessionCredentialStatus | null> {
    await this.awaitPendingAutoBind(request.sessionId)
    const { workspace } = this.resolveWorkspace(request.workspaceId)
    const liveSession = this.ctx.sessions.get(request.sessionId)
    const entry = this.resolveTrackedCredentialScope(
      request.sessionId,
      liveSession?.header.parentSession,
      workspace.id,
    )
    if (entry === undefined) return null
    if (entry.workspaceId !== workspace.id) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${request.sessionId}" does not belong to workspace "${workspace.id}"`,
      )
    }
    return {
      workspaceId: entry.workspaceId,
      sessionId: entry.rootSessionId,
      mode: entry.scope.mode,
      epoch: entry.scope.epoch,
      transitionedToCollaboration: entry.scope.transitionedToCollaboration,
      personalCredentialTainted: entry.personalCredentialTainted,
    }
  }

  /**
   * Merge in-memory and durably persisted downloaded cloud continuation records without
   * reading any filesystem path outside `_meta/cloud-disclosure.sqlite`.
   * @returns Recorded downloaded cloud asset entries ordered by most recent download first.
   */
  listKnownDownloadedCloudAssets(): readonly PersistedDownloadedCloudAsset[] {
    const byCanonical = new Map<string, PersistedDownloadedCloudAsset>()
    for (const persisted of this.store.listDownloadedCloudAssets()) {
      byCanonical.set(persisted.canonicalPath, persisted)
    }
    for (const [canonicalPath, mem] of this.downloadedCloudAssets.entries()) {
      const existing = byCanonical.get(canonicalPath)
      byCanonical.set(canonicalPath, {
        canonicalPath,
        projectCode: mem.projectCode,
        relativePath: mem.relativePath,
        downloadedDigest: mem.downloadedDigest,
        sourceAudienceScope: mem.sourceAudienceScope,
        downloadedAt: existing?.downloadedAt ?? this.clock(),
      })
    }
    return [...byCanonical.values()].sort(
      (a, b) => (b.downloadedAt - a.downloadedAt) || a.canonicalPath.localeCompare(b.canonicalPath),
    )
  }

  /**
   * Find a recorded downloaded cloud asset by exact direct absolute or workspace-relative path.
   * Rejects symlinks, symlinked ancestor directories, and workspace-escaping traversal (`indirect_path`),
   * and distinguishes an unresolvable relative path from a clean miss so callers fail closed.
   * @param sourceLocalPath - Direct absolute path or path relative to `workspaceId`.
   * @param workspaceId - Optional registered workspace identifier when `sourceLocalPath` is relative.
   * @returns Resolution outcome (`found`, `not_found`, `indirect_path`, or `unresolvable_relative`).
   */
  resolveDownloadedCloudAssetByPath(
    sourceLocalPath: string,
    workspaceId?: WorkspaceId,
  ):
    | { readonly kind: 'found'; readonly record: PersistedDownloadedCloudAsset }
    | { readonly kind: 'not_found' }
    | { readonly kind: 'indirect_path' }
    | { readonly kind: 'unresolvable_relative' } {
    let candidatePath: string | undefined
    if (isAbsolute(sourceLocalPath)) {
      candidatePath = sourceLocalPath
    } else if (workspaceId !== undefined) {
      const workspace = this.ctx.workspaceRegistry.get(workspaceId)
      if (workspace !== undefined) {
        const canonicalRoot = safeRealpathSyncLocal(workspace.path) ?? resolve(workspace.path)
        const joined = resolve(canonicalRoot, sourceLocalPath)
        const rel = relative(canonicalRoot, joined)
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          return { kind: 'indirect_path' }
        }
        candidatePath = joined
      }
    }
    if (candidatePath === undefined) {
      return { kind: 'unresolvable_relative' }
    }
    if (hasIndirectSymlinkSegment(candidatePath)) {
      return { kind: 'indirect_path' }
    }
    const canonicalFile = safeRealpathSyncLocal(candidatePath) ?? resolve(candidatePath)
    const mem = this.downloadedCloudAssets.get(canonicalFile)
    const persisted = this.store.getDownloadedCloudAsset(canonicalFile)
    if (mem !== undefined) {
      return {
        kind: 'found',
        record: {
          canonicalPath: canonicalFile,
          projectCode: mem.projectCode,
          relativePath: mem.relativePath,
          downloadedDigest: mem.downloadedDigest,
          sourceAudienceScope: mem.sourceAudienceScope,
          downloadedAt: persisted?.downloadedAt ?? this.clock(),
        },
      }
    }
    if (persisted !== null) {
      return { kind: 'found', record: persisted }
    }
    return { kind: 'not_found' }
  }

  /**
   * Find all recorded downloaded cloud assets matching an exact SHA-256 digest.
   * @param sha256 - Lowercase 64-character hex SHA-256 digest.
   * @returns Matching recorded downloads.
   */
  findDownloadedCloudAssetsByDigest(sha256: string): readonly PersistedDownloadedCloudAsset[] {
    const normalized = sha256.toLowerCase()
    return this.listKnownDownloadedCloudAssets().filter(item => item.downloadedDigest.toLowerCase() === normalized)
  }

  /**
   * Find all recorded downloaded cloud assets sharing a browser-supplied bare file name
   * with either their local canonical path or origin vault relative path.
   * @param fileName - Bare file name from `<input type="file">`.
   * @returns Matching recorded downloads.
   */
  findDownloadedCloudAssetsByFileName(fileName: string): readonly PersistedDownloadedCloudAsset[] {
    const safeBase = basename(fileName.trim())
    if (safeBase.length === 0) return []
    return this.listKnownDownloadedCloudAssets().filter(item => (
      basename(item.canonicalPath) === safeBase
      || basename(item.relativePath) === safeBase
    ))
  }

  /**
   * Read raw bytes and live SHA-256 for ONE path that is ALREADY durably recorded in
   * `downloaded_cloud_assets`, rejecting symlinks, symlink-swapped parents, unsupported
   * extensions, empty files, and files exceeding 25 MiB. Never reads unrecorded paths.
   * @param recorded - Verified recorded download entry from `_meta/cloud-disclosure.sqlite`.
   * @returns Verified raw bytes and digest, or structured non-uploadable live state.
   */
  async readVerifiedRecordedContinuation(
    recorded: PersistedDownloadedCloudAsset,
  ): Promise<VerifiedContinuationReadResult> {
    const ext = extname(recorded.canonicalPath).toLowerCase()
    const contentType = CONTINUATION_CONTENT_TYPE_BY_EXT[ext]
    if (contentType === undefined) {
      return {
        ok: false,
        record: recorded,
        liveState: 'invalid_type',
        reason: `Recorded continuation extension '${ext || '(none)'}' is not in the bounded vault allowlist`,
      }
    }
    let linkStat: Awaited<ReturnType<typeof lstat>>
    try {
      linkStat = await lstat(recorded.canonicalPath)
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      return {
        ok: false,
        record: recorded,
        liveState: code === 'ENOENT' ? 'missing' : 'unreadable',
        reason: code === 'ENOENT'
          ? 'Recorded downloaded file no longer exists on disk'
          : 'Recorded downloaded file cannot be inspected',
      }
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      return {
        ok: false,
        record: recorded,
        liveState: 'unreadable',
        reason: 'Recorded downloaded continuation path is not a regular file',
      }
    }
    let liveRealPath: string
    try {
      liveRealPath = await realpath(recorded.canonicalPath)
    } catch (_realpathError) {
      // Missing or broken parent chain makes the recorded path unverifiable.
      return {
        ok: false,
        record: recorded,
        liveState: 'unreadable',
        reason: 'Recorded downloaded continuation canonical path cannot be verified',
      }
    }
    if (liveRealPath !== recorded.canonicalPath) {
      return {
        ok: false,
        record: recorded,
        liveState: 'unreadable',
        reason: 'Recorded downloaded continuation path resolved outside its recorded canonical location',
      }
    }
    if (linkStat.size <= 0) {
      return {
        ok: false,
        record: recorded,
        liveState: 'unreadable',
        reason: 'Recorded downloaded continuation file is empty',
      }
    }
    if (linkStat.size > CONTINUATION_MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        record: recorded,
        liveState: 'too_large',
        reason: `Recorded downloaded continuation exceeds ${CONTINUATION_MAX_UPLOAD_BYTES} bytes`,
      }
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(recorded.canonicalPath, openFlags)
      const fdStat = await handle.stat()
      if (!fdStat.isFile() || fdStat.dev !== linkStat.dev || fdStat.ino !== linkStat.ino) {
        return {
          ok: false,
          record: recorded,
          liveState: 'unreadable',
          reason: 'Recorded downloaded continuation changed identity while opening',
        }
      }
      if (fdStat.size <= 0) {
        return {
          ok: false,
          record: recorded,
          liveState: 'unreadable',
          reason: 'Recorded downloaded continuation file is empty',
        }
      }
      if (fdStat.size > CONTINUATION_MAX_UPLOAD_BYTES) {
        return {
          ok: false,
          record: recorded,
          liveState: 'too_large',
          reason: `Recorded downloaded continuation exceeds ${CONTINUATION_MAX_UPLOAD_BYTES} bytes`,
        }
      }
      const bytes = await handle.readFile()
      if (bytes.byteLength <= 0 || bytes.byteLength > CONTINUATION_MAX_UPLOAD_BYTES) {
        return {
          ok: false,
          record: recorded,
          liveState: bytes.byteLength > CONTINUATION_MAX_UPLOAD_BYTES ? 'too_large' : 'unreadable',
          reason: 'Recorded downloaded continuation byte length is outside upload bounds',
        }
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return { ok: true, record: recorded, bytes, sha256, contentType }
    } catch (_readError) {
      // Surface unreadable state cleanly without exposing arbitrary OS internals.
      return {
        ok: false,
        record: recorded,
        liveState: 'unreadable',
        reason: 'Recorded downloaded continuation could not be read',
      }
    } finally {
      await handle?.close().catch((_closeError: unknown) => {
        // Ignore close error after read completion or failure.
      })
    }
  }

  /**
   * Return live metadata for every recorded downloaded cloud continuation on this Desktop.
   * Only inspects paths already stored in `_meta/cloud-disclosure.sqlite`.
   * @returns Recorded downloaded continuation views with live modification status and SHA-256.
   */
  async listDownloadedCloudContinuations(): Promise<readonly CloudDownloadedContinuationView[]> {
    const known = this.listKnownDownloadedCloudAssets()
    const results: CloudDownloadedContinuationView[] = []
    for (const recorded of known) {
      const checked = await this.readVerifiedRecordedContinuation(recorded)
      if (!checked.ok) {
        results.push({
          localPath: recorded.canonicalPath,
          fileName: basename(recorded.canonicalPath),
          originProjectCode: recorded.projectCode,
          originRelativePath: recorded.relativePath,
          downloadedDigest: recorded.downloadedDigest,
          sourceAudienceScope: recorded.sourceAudienceScope,
          downloadedAt: recorded.downloadedAt,
          liveState: checked.liveState,
          currentDigest: null,
          currentByteLength: null,
          contentType: null,
        })
        continue
      }
      const modified = checked.sha256 !== recorded.downloadedDigest.toLowerCase()
      results.push({
        localPath: recorded.canonicalPath,
        fileName: basename(recorded.canonicalPath),
        originProjectCode: recorded.projectCode,
        originRelativePath: recorded.relativePath,
        downloadedDigest: recorded.downloadedDigest,
        sourceAudienceScope: recorded.sourceAudienceScope,
        downloadedAt: recorded.downloadedAt,
        liveState: modified ? 'modified' : 'unchanged',
        currentDigest: checked.sha256,
        currentByteLength: checked.bytes.byteLength,
        contentType: checked.contentType,
      })
    }
    return results
  }

  /**
   * Inspect live and durably persisted Desktop personal-credential taint and downloaded-continuation
   * modification evidence for a local workspace and/or candidate files before transfer.
   */
  override inspectLocalDisclosureEvidence(request: {
    readonly workspaceId?: WorkspaceId | undefined
    readonly workspacePath?: string | undefined
    readonly files?: readonly { readonly relativePath: string; readonly sha256: string }[] | undefined
  }): Promise<LocalDisclosureEvidence> {
    return resolveSync(() => {
      let workspace: Workspace | undefined
      if (request.workspaceId !== undefined) {
        workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      } else if (request.workspacePath !== undefined) {
        const targetCanonical = safeRealpathSyncLocal(request.workspacePath)
        if (targetCanonical !== undefined) {
          workspace = this.ctx.workspaceRegistry.list().find(
            item => safeRealpathSyncLocal(item.path) === targetCanonical,
          )
        }
      }
      let workspacePersonalCredentialTainted = workspace !== undefined && (
        this.workspacePersonalTaint.has(workspace.id)
        || this.store.isWorkspacePersonalTainted({
          workspaceId: workspace.id,
          title: workspace.title,
          workspacePath: workspace.path,
        })
      )
      if (!workspacePersonalCredentialTainted && workspace !== undefined) {
        for (const entry of this.sessionCredentialScopes.values()) {
          if (entry.workspaceId === workspace.id && entry.personalCredentialTainted) {
            workspacePersonalCredentialTainted = true
            break
          }
        }
      }
      const rootPath = workspace?.path ?? request.workspacePath
      const modifiedContinuationFiles: Array<{
        readonly relativePath: string
        readonly localPath: string
        readonly downloadedDigest: string
        readonly currentDigest: string
        readonly sourceProjectCode: string
        readonly sourceAudienceScope: CloudAudienceScope
      }> = []
      const matchedContinuationFiles: LocalDisclosureEvidenceFileMatch[] = []
      const seenMatchKeys = new Set<string>()
      let restrictedSourceAudienceScope: CloudAudienceScope | undefined
      const recordMatchedContinuation = (match: LocalDisclosureEvidenceFileMatch): void => {
        const key = `${match.relativePath}\0${match.localPath}\0${match.sourceProjectCode}\0${match.sourceAudienceScope}\0${match.modified ? '1' : '0'}`
        if (!seenMatchKeys.has(key)) {
          seenMatchKeys.add(key)
          matchedContinuationFiles.push(match)
        }
        if (match.sourceAudienceScope !== 'organization_wide') {
          restrictedSourceAudienceScope = narrowestAudienceScope(
            restrictedSourceAudienceScope,
            match.sourceAudienceScope,
          )
        }
      }
      if (request.files !== undefined) {
        const canonicalRoot = rootPath !== undefined ? (safeRealpathSyncLocal(rootPath) ?? rootPath) : undefined
        const knownDownloads = this.listKnownDownloadedCloudAssets()
        for (const file of request.files) {
          const normalizedSha = file.sha256.toLowerCase()
          for (const entry of knownDownloads) {
            if (entry.downloadedDigest.toLowerCase() === normalizedSha) {
              recordMatchedContinuation({
                relativePath: file.relativePath,
                localPath: entry.canonicalPath,
                downloadedDigest: entry.downloadedDigest,
                currentDigest: file.sha256,
                sourceProjectCode: entry.projectCode,
                sourceAudienceScope: entry.sourceAudienceScope,
                modified: false,
              })
            }
          }
          if (file.relativePath.length === 0) continue
          const candidatePath = isAbsolute(file.relativePath)
            ? file.relativePath
            : canonicalRoot !== undefined
              ? join(canonicalRoot, file.relativePath)
              : undefined
          if (candidatePath === undefined) continue
          const canonicalFile = safeRealpathSyncLocal(candidatePath) ?? candidatePath
          const downloaded = this.downloadedCloudAssets.get(canonicalFile)
            ?? this.store.getDownloadedCloudAsset(canonicalFile)
            ?? undefined
          if (downloaded === undefined) continue
          const isModified = downloaded.downloadedDigest.toLowerCase() !== normalizedSha
          recordMatchedContinuation({
            relativePath: file.relativePath,
            localPath: canonicalFile,
            downloadedDigest: downloaded.downloadedDigest,
            currentDigest: file.sha256,
            sourceProjectCode: downloaded.projectCode,
            sourceAudienceScope: downloaded.sourceAudienceScope,
            modified: isModified,
          })
          if (isModified) {
            modifiedContinuationFiles.push({
              relativePath: file.relativePath,
              localPath: canonicalFile,
              downloadedDigest: downloaded.downloadedDigest,
              currentDigest: file.sha256,
              sourceProjectCode: downloaded.projectCode,
              sourceAudienceScope: downloaded.sourceAudienceScope,
            })
          }
        }
      }
      return {
        workspacePersonalCredentialTainted,
        modifiedContinuationFiles,
        ...(restrictedSourceAudienceScope !== undefined ? { restrictedSourceAudienceScope } : {}),
        matchedContinuationFiles,
      }
    })
  }

  private bindingOf(session: Session): ProjectSessionBinding | null {
    return (this.bindingProjection as ProjectionHandle<ProjectSessionBinding | null>).stateOf(session)
  }

  private adoptedTitleOf(session: Session): AdoptedSessionTitleState {
    return (this.adoptedTitleProjection as ProjectionHandle<AdoptedSessionTitleState>).stateOf(session)
  }

  private async withComposerSessionLock<T>(sessionId: SessionId, work: () => Promise<T>): Promise<T> {
    const previous = this.composerSessionLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate)
    this.composerSessionLocks.set(sessionId, tail)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (this.composerSessionLocks.get(sessionId) === tail) {
        this.composerSessionLocks.delete(sessionId)
      }
    }
  }

  private assertSessionWorkspaceOwnership(
    workspaceId: WorkspaceId,
    canonicalWorkspacePath: string | undefined,
    sessionId: SessionId,
    sessionCwd: string | undefined,
    expectedLiveSession?: Session,
  ): void {
    const { workspace } = this.resolveWorkspace(workspaceId)
    if (expectedLiveSession !== undefined && this.ctx.sessions.get(sessionId) !== expectedLiveSession) {
      throw new ProjectWorkspaceError('INVALID_INPUT', `session "${sessionId}" is no longer live`)
    }
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${sessionId}" is archived and cannot accept composer submissions`,
      )
    }
    if (
      !workspace.sessionIds.includes(sessionId)
      || safeRealpathSyncLocal(workspace.path) !== canonicalWorkspacePath
      || safeRealpathSyncLocal(sessionCwd) !== canonicalWorkspacePath
    ) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${sessionId}" does not belong to workspace "${workspace.id}"`,
      )
    }
  }

  private resolveWorkspace(workspaceId: WorkspaceId): { workspace: Workspace; meta: ResolvedWorkspaceMeta } {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) {
      throw new ProjectWorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `workspace "${workspaceId}" is not registered`,
      )
    }
    return {
      workspace,
      meta: {
        workspaceId: workspace.id,
        title: workspace.title,
        workspacePath: workspace.path,
      },
    }
  }

  override getBundle(workspaceId: WorkspaceId): Promise<ProjectBundle> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(workspaceId)
      return this.store.getBundle(meta)
    })
  }

  override updateBundle(request: UpdateProjectBundleRequest): Promise<ProjectBundle> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.updateBundle(meta, request)
    })
  }

  override confirmCredentialBinding(request: {
    readonly workspaceId: WorkspaceId
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
  }): Promise<ProjectCredentialBinding> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.confirmCredentialBinding(meta, request)
    })
  }

  override async exportSnapshot(workspaceId: WorkspaceId): Promise<ProjectSnapshot> {
    const { workspace, meta } = this.resolveWorkspace(workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    return this.store.exportSnapshot(meta)
  }

  override async queryPlan(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
    readonly status?: ProjectPlanStatus
  }): Promise<ProjectPlanBoard> {
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    return this.store.queryPlan(meta, request.audience ?? 'local-owner', request.status)
  }

  override createPlanCard(request: CreateProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.createPlanCard(meta, request)
    })
  }

  override updatePlanCard(request: UpdateProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.updatePlanCard(meta, request)
    })
  }

  override movePlanCard(request: MoveProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.movePlanCard(meta, request)
    })
  }

  override deletePlanCard(request: DeleteProjectPlanCardRequest): Promise<{
    readonly boardRevision: number
  }> {
    return resolveSync(() => {
      const { meta } = this.resolveWorkspace(request.workspaceId)
      return this.store.deletePlanCard(meta, request)
    })
  }

  override async exportPlanMarkdown(request: {
    readonly workspaceId: WorkspaceId
    readonly mode?: 'safe' | 'reconcile' | 'overwrite'
  }): Promise<ProjectPlanExportResult> {
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    return await runProjectPlanExport({
      workspacePath: meta.workspacePath,
      title: meta.title,
      mode: request.mode ?? 'safe',
      readSharedBoard: () => this.store.queryPlan(meta, 'shared'),
      applyReconciledEdits: edits => this.store.reconcilePlanCardEdits(meta, edits),
      recordExport: (digest, boardRevision, reconciled, exportedCards) => {
        this.store.recordPlanExport(meta, digest, boardRevision, reconciled, exportedCards)
      },
    })
  }

  override async listActivity(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
    readonly limit?: number
  }): Promise<readonly ProjectActivityEntry[]> {
    await this.awaitPendingAutoBindsForWorkspace(request.workspaceId)
    await this.awaitPendingPostAttachRegistrations(request.workspaceId)
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    return this.store.listActivity(meta, request.audience ?? 'local-owner', request.limit)
  }

  override async listProjectSessions(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
  }): Promise<readonly ProjectSessionSummary[]> {
    await this.awaitPendingAutoBindsForWorkspace(request.workspaceId)
    await this.awaitPendingPostAttachRegistrations(request.workspaceId)
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    return await this.listActiveProjectSessionsForAudience(workspace, meta, request.audience ?? 'local-owner')
  }

  override async resolveMentions(request: {
    readonly workspaceId: WorkspaceId
    readonly text: string
    readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[]
    readonly audience?: ProjectProjectionAudience
  }): Promise<readonly ResolvedProjectMention[]> {
    const { meta } = this.resolveWorkspace(request.workspaceId)
    const parsedFromText = parseProjectMentions(request.text)
    const merged: ParsedProjectMention[] = [...parsedFromText]
    const seen = new Set(parsedFromText.map(item => item.canonicalToken))
    for (const explicit of request.explicitMentions ?? []) {
      if (explicit.target.trim().length === 0) continue
      const target = explicit.kind === 'asset' ? explicit.target : explicit.target.trim()
      const canonicalToken = canonicalizeMentionToken(explicit.kind, target)
      if (seen.has(canonicalToken)) continue
      seen.add(canonicalToken)
      merged.push({
        kind: explicit.kind,
        canonicalToken,
        inputToken: canonicalToken,
        alias: explicit.kind,
        target,
      })
    }

    const audience = request.audience ?? 'local-owner'
    const resolved: ResolvedProjectMention[] = []
    for (const item of merged) {
      resolved.push(await this.resolveSingleMention(meta, item, audience))
    }
    return resolved
  }

  private async awaitQuiescence(): Promise<void> {
    const pending: Promise<unknown>[] = [
      ...this.activeStagedRecoveries.values(),
      ...this.activeComposerSubmits,
    ]
    for (const item of [...this.pendingAutoBinds.values(), ...this.pendingPostAttachRegistrations.values()]) {
      pending.push(item.task)
    }
    await Promise.allSettled(pending)
  }

  private assertNotDisposed(): void {
    if (this.isDisposed()) {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'project workspace provider is disposed')
    }
  }

  private assertLiveAgentActive(sessionId: SessionId, agent: Agent): Agent {
    const liveAgents = this.ctx.get('agents')
    if (liveAgents !== undefined && liveAgents.get(sessionId) !== agent) {
      throw new ProjectWorkspaceError('INVALID_INPUT', `session "${sessionId}" agent is no longer active`)
    }
    return agent
  }

  private trackComposerSubmit<T>(work: () => Promise<T>): Promise<T> {
    const task = work()
    this.activeComposerSubmits.add(task)
    const cleanup = (): void => {
      this.activeComposerSubmits.delete(task)
    }
    task.then(cleanup, cleanup)
    return task
  }

  override async submitComposer(request: SubmitProjectComposerRequest): Promise<SubmitProjectComposerResult> {
    this.assertNotDisposed()
    const prompt = request.prompt.trim()
    if (prompt.length === 0 && (request.explicitMentions === undefined || request.explicitMentions.length === 0)) {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'composer prompt must not be empty')
    }
    if (request.sessionId !== undefined) {
      const targetSessionId = request.sessionId
      return await this.trackComposerSubmit(() =>
        this.withComposerSessionLock(targetSessionId, () =>
          this.submitExistingComposerSession(request, targetSessionId, prompt),
        ),
      )
    }
    return await this.trackComposerSubmit(() => this.submitNewComposerSession(request, prompt))
  }

  private async submitExistingComposerSession(
    request: SubmitProjectComposerRequest,
    targetSessionId: SessionId,
    prompt: string,
  ): Promise<SubmitProjectComposerResult> {
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    const canonicalWorkspacePath = safeRealpathSyncLocal(meta.workspacePath)
    const bundle = this.store.getBundle(meta)

    // Validate existing target session membership, identity, archive state,
    // visibility, and immutable binding BEFORE mention resolution, cold resume,
    // or dispatch.
    const recordedSession = this.store.listProjectSessions(meta, 'local-owner')
      .find(item => item.sessionId === targetSessionId)
    const controller = this.ctx.get('sessionController')
    await this.awaitPendingAutoBind(targetSessionId)
    await this.awaitPendingPostAttachRegistrations(workspace.id)
    let existing = this.ctx.sessions.get(targetSessionId)
    if (existing === undefined) {
      if (controller === undefined) {
        throw new ProjectWorkspaceError('INVALID_INPUT', `session "${targetSessionId}" is not live`)
      }
      await this.ctx.get('permissionPresets')?.whenTaskIdle(targetSessionId)
      existing = this.ctx.sessions.get(targetSessionId)
    }
    let existingAgent = this.ctx.get('agents')?.get(targetSessionId)
    let existingBinding: ProjectSessionBinding | null = null
    let inspectedCwd: string | undefined
    let isSubagentOwned = false

    if (existing !== undefined) {
      await this.awaitPendingAutoBind(existing.id)
      existingBinding = this.bindingOf(existing)
      inspectedCwd = existing.header.cwd
      isSubagentOwned = isDelegatedSubagentHeader(existing.header)
    } else {
      // Guaranteed defined by the pre-validation check above when `existing` is absent.
      const coldController = controller as NonNullable<typeof controller>
      let inspected: Awaited<ReturnType<typeof coldController.inspect>>
      try {
        inspected = await coldController.inspect(targetSessionId)
      } catch (error: unknown) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          error instanceof Error ? error.message : `session "${targetSessionId}" not found`,
        )
      }
      if (inspected.meta.id !== targetSessionId) {
        throw new ProjectWorkspaceError('INVALID_INPUT', `session "${targetSessionId}" identity mismatch`)
      }
      inspectedCwd = inspected.meta.cwd
      isSubagentOwned = isDelegatedSubagentHeader(inspected.meta)
      const boundEvent = inspected.events.find(
        (event): event is Extract<typeof inspected.events[number], { type: 'project/session-bound' }> =>
          event.type === 'project/session-bound',
      )
      existingBinding = boundEvent?.data ?? null
    }

    if (isSubagentOwned) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${targetSessionId}" is owned by subagent routing`,
      )
    }
    if (existingBinding !== null && existingBinding.workspaceId !== workspace.id) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${targetSessionId}" is immutably bound to workspace "${existingBinding.workspaceId}", not "${workspace.id}"`,
      )
    }
    this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, targetSessionId, inspectedCwd, existing)
    // Adopted unbound ordinary conversations (bundleRevision: null) are
    // immutably private and can never be reclassified to shared on first use.
    const persistedPrivate = existingBinding !== null
      ? existingBinding.isPrivate
      : (recordedSession?.isPrivate ?? true)
    if (request.isPrivate !== undefined && request.isPrivate !== persistedPrivate) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${targetSessionId}" visibility is immutable and cannot be changed`,
      )
    }
    const effectivePrivate = persistedPrivate

    if (prompt.length > 0 && existingAgent === undefined && controller === undefined) {
      throw new ProjectWorkspaceError(
        'INVALID_INPUT',
        `session "${targetSessionId}" has no live agent available to dispatch the prompt`,
      )
    }

    const resolvedMentions = await this.resolveMentions({
      workspaceId: workspace.id,
      text: prompt,
      ...request.explicitMentions === undefined ? {} : { explicitMentions: request.explicitMentions },
      audience: effectivePrivate ? 'local-owner' : 'shared',
    })

    // Re-verify ownership, archive state, and SQLite writability before
    // activating a cold agent or staging first-use bindings.
    this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, targetSessionId, inspectedCwd, existing)
    if (existingBinding === null) {
      this.store.assertWritable(meta)
    }

    if (existing === undefined || (prompt.length > 0 && existingAgent === undefined)) {
      // Guaranteed defined by the pre-validation guards above.
      const resolved = await (controller as NonNullable<typeof controller>).resolveAgent(targetSessionId)
      if ('error' in resolved) {
        throw new ProjectWorkspaceError('INVALID_INPUT', resolved.error.message)
      }
      existingAgent = resolved.agent
      existing = resolved.agent.session
      await this.awaitPendingAutoBind(existing.id)
      existingBinding = this.bindingOf(existing) ?? existingBinding
    }

    // Verify persistence health and drain any prior buffered events BEFORE
    // staging durable events for this submission.
    await this.ctx.sessions.flush(existing)
    this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, existing.id, existing.header.cwd, existing)

    let binding: ProjectSessionBinding
    let newlyBound = false
    let stagedLibraries: StagedKnowledgeLibraries | undefined
    if (existingBinding !== null) {
      binding = existingBinding
    } else {
      const candidateBinding = await this.buildImmutableSessionBinding(meta, bundle, effectivePrivate)
      this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, existing.id, existing.header.cwd, existing)
      stagedLibraries = await this.stageOrderedLibraries(existing.id, candidateBinding.knowledgeLibraries)
      binding = this.ctx.get('askKnowledge') === undefined
        ? candidateBinding
        : { ...candidateBinding, knowledgeLibraries: stagedLibraries.validated }
      newlyBound = true
    }

    if (newlyBound || resolvedMentions.length > 0) {
      let stagedSession = false
      let activeStagedTracked = false
      let appendCommitted = false
      let stagedRow: StagedProjectSessionRecord | undefined
      try {
        // Run the session/flush durability barrier BEFORE staging SQLite or
        // mutating the live log, write a hidden staged intent before
        // appendDurable (never holding a SQLite lock across an await), stage
        // any changed Ask Knowledge bindings into the same atomic batch, and
        // promote the staged row into `project_sessions` + `project_activity`
        // only after durable session commit succeeds.
        await this.ctx.sessions.flush(existing)
        const explicitRequestTitle = request.title?.trim() ?? ''
        const existingAdoptedTitle = newlyBound && explicitRequestTitle.length === 0
          ? resolveAdoptedTitle(this.adoptedTitleOf(existing), '')
          : ''
        this.assertNotDisposed()
        this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, existing.id, existing.header.cwd, existing)
        if (prompt.length > 0) {
          this.assertLiveAgentActive(existing.id, existingAgent as Agent)
        }
        if (newlyBound) {
          const promptSnippet = prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt
          const sessionTitle = explicitRequestTitle || existingAdoptedTitle || promptSnippet || meta.title
          stagedRow = {
            sessionId: existing.id,
            workspaceId: meta.workspaceId,
            title: sessionTitle,
            isPrivate: effectivePrivate,
            bundleRevision: bundle.revision,
            createdAt: binding.boundAt,
            detachOnAbort: false,
            hasExplicitTitle: explicitRequestTitle.length > 0,
          }
          this.activeStagedCommits.add(existing.id)
          activeStagedTracked = true
          this.store.stageProjectSession(meta, stagedRow)
          stagedSession = true
        }
        await this.withAskKnowledgeSessionLock(existing.id, async () => {
          const entries: DurableSessionEventInput[] = []
          if (newlyBound && stagedLibraries !== undefined) {
            entries.push(...this.buildStagedKnowledgeAppendEntries(existing, stagedLibraries.validated))
            entries.push({ type: 'project/session-bound', data: binding })
          }
          if (resolvedMentions.length > 0) {
            entries.push({
              type: 'project/mentions',
              data: {
                workspaceId: meta.workspaceId,
                mentions: resolvedMentions,
              },
            })
          }
          await this.ctx.sessions.appendDurable(existing, entries)
        })
        appendCommitted = true

        try {
          this.assertNotDisposed()
          this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, existing.id, existing.header.cwd, existing)
          if (prompt.length > 0) {
            this.assertLiveAgentActive(existing.id, existingAgent as Agent)
          }
        } catch (reauthError: unknown) {
          if (stagedSession) {
            this.tryDeleteStagedProjectSession(meta, existing.id)
          }
          throw reauthError
        }

        if (stagedSession && stagedRow !== undefined) {
          this.tryPromoteStagedProjectSession(
            meta,
            toPromotedStagedRecord(stagedRow, this.adoptedTitleOf(existing)),
          )
        }
      } catch (commitError: unknown) {
        if (stagedSession && !appendCommitted) {
          this.tryDeleteStagedProjectSession(meta, existing.id)
        }
        throw commitError
      } finally {
        if (activeStagedTracked) {
          this.activeStagedCommits.delete(existing.id)
        }
      }
      if (stagedLibraries !== undefined) {
        await stagedLibraries.finalize()
      }
    }

    this.assertNotDisposed()
    this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, existing.id, existing.header.cwd, existing)
    let dispatched = false
    if (prompt.length > 0) {
      const activeAgent = this.assertLiveAgentActive(existing.id, existingAgent as Agent)
      activeAgent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }))
      dispatched = true
    }

    return {
      sessionId: existing.id,
      createdSession: false,
      binding,
      resolvedMentions,
      dispatched,
    }
  }

  private async submitNewComposerSession(
    request: SubmitProjectComposerRequest,
    prompt: string,
  ): Promise<SubmitProjectComposerResult> {
    const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    const canonicalWorkspacePath = safeRealpathSyncLocal(meta.workspacePath)
    const bundle = this.store.getBundle(meta)
    const isPrivate = request.isPrivate ?? true

    // New project session: resolve mentions and immutable binding BEFORE
    // creating live resources so failures leave zero orphaned sessions.
    const resolvedMentions = await this.resolveMentions({
      workspaceId: workspace.id,
      text: prompt,
      ...request.explicitMentions === undefined ? {} : { explicitMentions: request.explicitMentions },
      audience: isPrivate ? 'local-owner' : 'shared',
    })
    const initialBinding = await this.buildImmutableSessionBinding(meta, bundle, isPrivate)

    const sessionId = SessionId(`session-${randomUUID()}`)
    const explicitRequestTitle = request.title?.trim() ?? ''
    const sessionTitle = explicitRequestTitle || (prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt) || meta.title
    // Fail fast on SQLite lock contention or read-only storage BEFORE creating
    // persisted session files, while deferring the durable `project_sessions`
    // and `session_created` activity insert until right after
    // `workspace.attachSession` so an abrupt crash before attachment never
    // leaves a false "started" entry in project activity after restart.
    this.assertNotDisposed()
    this.resolveWorkspace(request.workspaceId)
    this.store.assertWritable(meta)
    this.composerOwnedSessions.add(sessionId)
    let createdHandle: AgentHandle | undefined
    let detachSessionOnly: (() => void) | undefined
    let attachedToWorkspace = false
    let stagedSession = false
    let activeStagedTracked = false
    let appendCommitted = false

    try {
      const created = await this.createWorkspaceSession(sessionId, meta.workspacePath, prompt.length > 0)
      createdHandle = created.handle
      detachSessionOnly = created.detachSession
      const session = created.session
      const liveAgent = created.agent
      const agentRegisteredInRegistry = liveAgent !== undefined && this.ctx.get('agents')?.get(sessionId) === liveAgent

      const stagedLibraries = await this.stageOrderedLibraries(sessionId, initialBinding.knowledgeLibraries)
      const binding: ProjectSessionBinding = this.ctx.get('askKnowledge') === undefined
        ? initialBinding
        : { ...initialBinding, knowledgeLibraries: stagedLibraries.validated }

      // Verify persistence writability and drain initial setup events BEFORE
      // staging registration, mutating workspace membership, or committing.
      await this.ctx.sessions.flush(session)
      this.assertNotDisposed()
      this.resolveWorkspace(request.workspaceId)

      // Stage the pending registration before workspace attachment and
      // `appendDurable` (never holding a SQLite lock across awaits, and never
      // inserting into `project_sessions` or `project_activity` before the
      // durable session log commits).
      const stagedRow: StagedProjectSessionRecord = {
        sessionId,
        workspaceId: meta.workspaceId,
        title: sessionTitle,
        isPrivate,
        bundleRevision: bundle.revision,
        createdAt: binding.boundAt,
        detachOnAbort: true,
        hasExplicitTitle: explicitRequestTitle.length > 0,
      }
      this.activeStagedCommits.add(sessionId)
      activeStagedTracked = true
      this.store.stageProjectSession(meta, stagedRow)
      stagedSession = true

      await workspace.attachSession(sessionId)
      attachedToWorkspace = true

      await this.withAskKnowledgeSessionLock(sessionId, async () => {
        const entries: DurableSessionEventInput[] = [
          ...this.buildStagedKnowledgeAppendEntries(session, stagedLibraries.validated),
          { type: 'project/session-bound', data: binding },
          ...resolvedMentions.length > 0
            ? [{
              type: 'project/mentions' as const,
              data: {
                workspaceId: meta.workspaceId,
                mentions: resolvedMentions,
              },
            }]
            : [],
        ]
        await this.ctx.sessions.appendDurable(session, entries)
      })
      appendCommitted = true

      const assertNewSessionAuthorized = (): void => {
        this.assertNotDisposed()
        this.assertSessionWorkspaceOwnership(workspace.id, canonicalWorkspacePath, sessionId, session.header.cwd, session)
        if (agentRegisteredInRegistry && this.ctx.get('agents')?.get(sessionId) !== liveAgent) {
          throw new ProjectWorkspaceError('INVALID_INPUT', `session "${sessionId}" agent is no longer active`)
        }
      }

      try {
        assertNewSessionAuthorized()
      } catch (reauthError: unknown) {
        this.tryDeleteStagedProjectSession(meta, sessionId)
        throw reauthError
      }

      this.tryPromoteStagedProjectSession(meta, toPromotedStagedRecord(stagedRow, this.adoptedTitleOf(session)))
      await stagedLibraries.finalize()
      assertNewSessionAuthorized()

      let dispatched = false
      if (prompt.length > 0) {
        (liveAgent as Agent).followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }))
        dispatched = true
      }

      if (createdHandle !== undefined) {
        const handleToDispose = createdHandle
        this.ctx.effect(() => () => handleToDispose.dispose(), `desktop-project-workspace.agent.${sessionId}`)
      } else {
        const detachFn = detachSessionOnly as () => void
        this.ctx.effect(() => detachFn, `desktop-project-workspace.session.${sessionId}`)
      }

      return {
        sessionId,
        createdSession: true,
        binding,
        resolvedMentions,
        dispatched,
      }
    } catch (error: unknown) {
      if (!appendCommitted) {
        let detachedOrNeverAttached = !attachedToWorkspace
        if (attachedToWorkspace) {
          detachedOrNeverAttached = await this.detachSessionBestEffort(workspace, sessionId)
          if (!detachedOrNeverAttached) {
            this.failedComposerSessions.add(sessionId)
          }
        }
        if (stagedSession && detachedOrNeverAttached) {
          this.tryDeleteStagedProjectSession(meta, sessionId)
        }
      }
      if (createdHandle !== undefined) {
        try {
          await createdHandle.dispose()
        } catch (disposeError: unknown) {
          // Best-effort compensation on failed setup.
          void disposeError
        }
      } else if (detachSessionOnly !== undefined) {
        detachSessionOnly()
      }
      throw error
    } finally {
      if (activeStagedTracked) {
        this.activeStagedCommits.delete(sessionId)
      }
      this.composerOwnedSessions.delete(sessionId)
    }
  }

  /**
   * Build the complete read model rendered by the Desktop four-view workbench.
   * @param workspaceId - Registered workspace identity.
   * @returns Complete overview payload.
   */
  async getOverview(workspaceId: WorkspaceId): Promise<ProjectWorkspaceOverview> {
    await this.awaitPendingAutoBindsForWorkspace(workspaceId)
    await this.awaitPendingPostAttachRegistrations(workspaceId)
    const { workspace, meta } = this.resolveWorkspace(workspaceId)
    await this.reconcileStagedProjectSessions(workspace, meta)
    const [sessions, workspaceFiles, availableLibraries, availableTeams, availableSkills] = await Promise.all([
      this.listActiveProjectSessionsForAudience(workspace, meta, 'local-owner'),
      listWorkspaceFiles(meta.workspacePath),
      this.listAvailableLibraries(),
      this.listAvailableTeams(),
      this.listAvailableSkills(meta.workspacePath),
    ])
    const sharedSessions = sessions.filter(item => item.bundleRevision !== null && !item.isPrivate)
    const bundle = this.store.getBundle(meta)
    const plan = this.store.queryPlan(meta, 'local-owner')
    const sharedPlan = this.store.queryPlan(meta, 'shared')
    const activity = this.store.listActivity(meta, 'local-owner', 100)
    const sharedActivity = this.store.listActivity(meta, 'shared', 100)
    const presets = this.ctx.get('permissionPresets')
    if (presets !== undefined) {
      await presets.whenStorageReady()
    }
    const activeGrants = this.listScopedGrantsForWorkspace(meta.workspaceId)
    const persistedScopes = new Map(
      this.store.listSessionCredentialScopes(meta).map(item => [item.sessionId, item] as const),
    )
    const sessionCredentialStatuses: Record<string, ProjectSessionCredentialStatus> = {}
    for (const session of sessions) {
      const liveEntry = this.sessionCredentialScopes.get(session.sessionId)
      if (liveEntry !== undefined && liveEntry.workspaceId === meta.workspaceId) {
        sessionCredentialStatuses[session.sessionId] = {
          workspaceId: liveEntry.workspaceId,
          sessionId: liveEntry.rootSessionId,
          mode: liveEntry.scope.mode,
          epoch: liveEntry.scope.epoch,
          transitionedToCollaboration: liveEntry.scope.transitionedToCollaboration,
          personalCredentialTainted: liveEntry.personalCredentialTainted,
        }
        continue
      }
      const persisted = persistedScopes.get(session.sessionId)
      if (persisted !== undefined) {
        sessionCredentialStatuses[session.sessionId] = {
          workspaceId: persisted.workspaceId,
          sessionId: persisted.sessionId,
          mode: persisted.mode,
          epoch: persisted.epoch,
          transitionedToCollaboration: persisted.transitionedToCollaboration,
          personalCredentialTainted: persisted.personalCredentialTainted,
        }
      }
    }
    return {
      bundle,
      plan,
      sharedPlan,
      activity,
      sharedActivity,
      sessions,
      sharedSessions,
      workspaceFiles,
      availableLibraries,
      availableTeams,
      availableSkills,
      activeGrants,
      sessionCredentialStatuses,
    }
  }

  /**
   * List currently available Ask Knowledge libraries from `ctx.askKnowledge`.
   * @returns Available libraries (empty when Ask Knowledge is unmounted).
   */
  async listAvailableLibraries(): Promise<readonly ProjectLibraryOption[]> {
    const ak = this.ctx.get('askKnowledge')
    if (ak === undefined) return []
    const rows = await ak.listLibraries()
    return rows.filter(row => !row.deleting).map(row => ({
      id: row.id,
      displayName: row.displayName,
      ...row.documentCount === undefined ? {} : { documentCount: row.documentCount },
    }))
  }

  /**
   * List available standing teams (built-in squads plus any live assistant registry teams).
   * @returns Standing team options.
   */
  async listAvailableTeams(): Promise<readonly ProjectTeamOption[]> {
    const byId = new Map<string, ProjectTeamOption>(BUILTIN_STANDING_TEAMS.map(t => [t.id, t]))
    const assistants = this.ctx.get('assistants')
    if (assistants !== undefined) {
      try {
        const listed = await assistants.listTeams()
        for (const team of listed) {
          byId.set(team.id, {
            id: team.id,
            name: team.name,
            description: team.description ?? '',
          })
        }
      } catch (error: unknown) {
        // Optional assistant registry failure falls back cleanly to built-in squads.
        void error
      }
    }
    return [...byId.values()]
  }

  /**
   * List available skills from `ctx.skills` plus workspace `.agents/skills`.
   * @param workspacePath - Canonical workspace path.
   * @returns Available skill summaries.
   */
  async listAvailableSkills(workspacePath: string): Promise<readonly ProjectSkillOption[]> {
    const byName = new Map<string, ProjectSkillOption>()
    const skills = this.ctx.get('skills')
    if (skills !== undefined) {
      try {
        for (const item of await skills.list()) {
          byName.set(item.name, { name: item.name, description: item.description })
        }
      } catch (error: unknown) {
        // Skill listing error falls back to workspace skills directory scan.
        void error
      }
    }
    try {
      const localSkillsDir = join(workspacePath, '.agents', 'skills')
      const entries = await readdir(localSkillsDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || byName.has(entry.name)) continue
        byName.set(entry.name, { name: entry.name, description: '' })
      }
    } catch (error: unknown) {
      // Missing local skills folder is normal for ordinary workspaces.
      void error
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * List active scoped permission grants for `workspaceId` via `ctx.permissionPresets`.
   * @param workspaceId - Registered workspace identity.
   * @returns Currently active unexpired grants.
   */
  listScopedGrantsForWorkspace(workspaceId: WorkspaceId): readonly ProjectScopedGrantItem[] {
    const presets = this.ctx.get('permissionPresets')
    if (presets === undefined) return []
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) return []
    const memberIds = new Set(workspace.sessionIds)
    const archivedIds = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    return presets
      .listScopedPermissions({ workspaceId })
      .filter(grant => (
        grant.scope !== 'task'
        || (grant.sessionId !== undefined && memberIds.has(grant.sessionId) && !archivedIds.has(grant.sessionId))
      ))
      .map(grant => ({
        grantId: grant.grantId,
        scope: grant.scope,
        mode: grant.mode,
        capabilities: [...grant.capabilities],
        workspaceId: grant.workspaceId,
        ...grant.sessionId === undefined ? {} : { sessionId: grant.sessionId },
        grantedAt: grant.grantedAt,
        expiresAt: grant.expiresAt,
      }))
  }

  /**
   * Delegate expiring scoped grant issuance to `ctx.permissionPresets`.
   * @param request - Scoped grant request.
   * @returns Created grant view.
   */
  async grantScopedPermission(request: GrantScopedPermissionRequest): Promise<ProjectScopedGrantItem> {
    const presets = this.ctx.get('permissionPresets')
    if (presets === undefined) {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'permissionPresets service is unavailable')
    }
    if ((request.mode as string) !== 'workspace-write') {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'scoped grants must remain confined ("workspace-write" only)')
    }
    if (request.scope === 'task') {
      if (request.sessionId === undefined || request.sessionId.trim().length === 0) {
        throw new ProjectWorkspaceError('INVALID_INPUT', 'task-scoped grant requires sessionId')
      }
      await this.awaitPendingAutoBind(request.sessionId)
      const { workspace, meta } = this.resolveWorkspace(request.workspaceId)
      await this.reconcileStagedProjectSessions(workspace, meta)
      if (
        !this.pendingIndexPromotions.has(request.sessionId)
        && this.store.listStagedProjectSessions(meta).some(
          row => row.sessionId === request.sessionId && row.detachOnAbort,
        )
      ) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `session "${request.sessionId}" has an unresolved staged registration and cannot receive scoped grants`,
        )
      }
      const liveSession = this.ctx.sessions.get(request.sessionId)
      if (liveSession !== undefined && isDelegatedSubagentHeader(liveSession.header)) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `cannot issue scoped grant directly to delegated subagent session "${request.sessionId}"`,
        )
      }
      if (this.ctx.workspaceRegistry.archivedSessionIds.includes(request.sessionId)) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `session "${request.sessionId}" is archived and cannot receive scoped grants`,
        )
      }
      if (!workspace.sessionIds.includes(request.sessionId)) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `session "${request.sessionId}" is not an active member of workspace "${workspace.id}"`,
        )
      }
    } else {
      this.resolveWorkspace(request.workspaceId)
    }
    const grant = await presets.grantScopedPermission(request)
    return {
      grantId: grant.grantId,
      scope: grant.scope,
      mode: grant.mode,
      capabilities: [...grant.capabilities],
      workspaceId: grant.workspaceId,
      ...grant.sessionId === undefined ? {} : { sessionId: grant.sessionId },
      grantedAt: grant.grantedAt,
      expiresAt: grant.expiresAt,
    }
  }

  /**
   * Delegate durable scoped grant revocation to `ctx.permissionPresets`.
   * @param grantId - Grant id to revoke immediately and durably.
   */
  async revokeScopedPermission(grantId: string): Promise<void> {
    const presets = this.ctx.get('permissionPresets')
    if (presets !== undefined) {
      await presets.revokeScopedPermission(grantId)
    }
  }

  private filterOwnedActiveProjectSessions(
    workspace: Workspace,
    sessions: readonly CommittedProjectSessionRecord[],
  ): readonly ProjectSessionSummary[] {
    const memberIds = new Set(workspace.sessionIds)
    const archivedIds = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    return sessions.filter(
      item => memberIds.has(item.sessionId)
        && !archivedIds.has(item.sessionId)
        && !this.failedComposerSessions.has(item.sessionId),
    )
  }

  private async listActiveProjectSessionsForAudience(
    workspace: Workspace,
    meta: ResolvedWorkspaceMeta,
    audience: ProjectProjectionAudience,
  ): Promise<readonly ProjectSessionSummary[]> {
    const recordedCommitted = this.store.listProjectSessions(meta, 'local-owner')
    const recordedIdsRaw = new Set(recordedCommitted.map(item => item.sessionId))
    const mergedCommitted: CommittedProjectSessionRecord[] = [...recordedCommitted]
    for (const [sessionId, pending] of this.pendingIndexPromotions) {
      if (pending.workspaceId === workspace.id && !recordedIdsRaw.has(sessionId)) {
        mergedCommitted.push(pending.record)
        recordedIdsRaw.add(sessionId)
      }
    }
    const recordedAll = this.filterOwnedActiveProjectSessions(workspace, mergedCommitted)
    const recordedIds = new Set(recordedAll.map(item => item.sessionId))
    const unresolvedDraftIds = new Set(
      this.store.listStagedProjectSessions(meta)
        .filter(row => row.detachOnAbort)
        .map(row => row.sessionId),
    )
    const adopted = await this.collectAdoptedSessions(workspace, meta, recordedIds, unresolvedDraftIds)
    const merged = adopted.length === 0
      ? recordedAll
      : [...recordedAll, ...adopted].sort(
        (a, b) => b.createdAt - a.createdAt || String(a.sessionId).localeCompare(String(b.sessionId)),
      )
    return audience === 'shared'
      ? merged.filter(item => item.bundleRevision !== null && !item.isPrivate)
      : merged
  }

  private async collectAdoptedSessions(
    workspace: Workspace,
    meta: ResolvedWorkspaceMeta,
    recordedIds: ReadonlySet<SessionId>,
    unresolvedDraftIds: ReadonlySet<SessionId>,
  ): Promise<readonly ProjectSessionSummary[]> {
    const canonicalWorkspacePath = safeRealpathSyncLocal(workspace.path)
    if (canonicalWorkspacePath === undefined) return []
    const archivedIds = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    const adopted: ProjectSessionSummary[] = []
    for (const sessionId of workspace.sessionIds) {
      if (
        recordedIds.has(sessionId)
        || unresolvedDraftIds.has(sessionId)
        || archivedIds.has(sessionId)
        || this.activeStagedCommits.has(sessionId)
        || this.composerOwnedSessions.has(sessionId)
        || this.failedComposerSessions.has(sessionId)
        || this.pendingAutoBinds.has(sessionId)
      ) {
        continue
      }
      const inspected = await this.inspectAdoptedSessionDetailed(workspace, meta, canonicalWorkspacePath, sessionId)
      if (inspected.status === 'ok') adopted.push(inspected.summary)
    }
    return adopted
  }

  private async inspectAdoptedSessionDetailed(
    workspace: Workspace,
    meta: ResolvedWorkspaceMeta,
    canonicalWorkspacePath: string,
    sessionId: SessionId,
  ): Promise<AdoptedSessionInspection> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      if (isDelegatedSubagentHeader(live.header)) return { status: 'ineligible' }
      if (safeRealpathSyncLocal(live.header.cwd) !== canonicalWorkspacePath) return { status: 'ineligible' }
      const title = resolveAdoptedTitle(this.adoptedTitleOf(live), meta.title)
      const binding = this.bindingOf(live)
      if (binding !== null) {
        if (binding.workspaceId !== workspace.id) return { status: 'ineligible' }
        return {
          status: 'ok',
          summary: {
            sessionId: live.id,
            workspaceId: workspace.id,
            title,
            isPrivate: binding.isPrivate,
            bundleRevision: binding.bundleRevision,
            createdAt: resolveBoundSessionCreatedAt(live.header, binding.boundAt),
          },
        }
      }
      return {
        status: 'ok',
        summary: {
          sessionId: live.id,
          workspaceId: workspace.id,
          title,
          isPrivate: true,
          bundleRevision: null,
          createdAt: live.header.createdAt,
        },
      }
    }

    const cold = await this.readColdSession(sessionId)
    if (cold.status === 'unreadable') return { status: 'unreadable', error: cold.error }
    if (cold.status === 'not-found') return { status: 'ineligible' }
    if (isDelegatedSubagentHeader(cold.header)) return { status: 'ineligible' }
    if (safeRealpathSyncLocal(cold.header.cwd) !== canonicalWorkspacePath) return { status: 'ineligible' }

    let titleState: AdoptedSessionTitleState = INITIAL_ADOPTED_TITLE_STATE
    let firstBound: zod.infer<typeof coldSessionBindingHeaderSchema> | undefined
    for (const event of cold.events) {
      titleState = foldAdoptedSessionTitle(titleState, event)
      const raw: { readonly type: string; readonly data?: unknown } = event
      if (firstBound === undefined && raw.type === 'project/session-bound') {
        const parsed = coldSessionBindingHeaderSchema.safeParse(raw.data)
        if (parsed.success) firstBound = parsed.data
      }
    }
    if (firstBound !== undefined) {
      if (firstBound.workspaceId !== workspace.id) return { status: 'ineligible' }
      return {
        status: 'ok',
        summary: {
          sessionId,
          workspaceId: workspace.id,
          title: resolveAdoptedTitle(titleState, meta.title),
          isPrivate: firstBound.isPrivate,
          bundleRevision: firstBound.bundleRevision,
          createdAt: resolveBoundSessionCreatedAt(cold.header, firstBound.boundAt),
        },
      }
    }
    return {
      status: 'ok',
      summary: {
        sessionId,
        workspaceId: workspace.id,
        title: resolveAdoptedTitle(titleState, meta.title),
        isPrivate: true,
        bundleRevision: null,
        createdAt: cold.header.createdAt,
      },
    }
  }

  private resolveVerifiedPostAttachRecord(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    summary: ProjectSessionSummary,
  ): { readonly meta: ResolvedWorkspaceMeta; readonly record: CommittedProjectSessionRecord } | undefined {
    const currentWorkspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (
      this.isDisposed()
      || summary.bundleRevision === null
      || currentWorkspace === undefined
      || !currentWorkspace.sessionIds.includes(sessionId)
      || this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
    ) {
      return undefined
    }
    const currentMeta: ResolvedWorkspaceMeta = {
      workspaceId: currentWorkspace.id,
      title: currentWorkspace.title,
      workspacePath: currentWorkspace.path,
    }
    const liveAfter = this.ctx.sessions.get(sessionId)
    const title = liveAfter === undefined
      ? summary.title
      : resolveAdoptedTitle(this.adoptedTitleOf(liveAfter), summary.title)
    return {
      meta: currentMeta,
      record: {
        ...summary,
        title,
        bundleRevision: summary.bundleRevision,
      },
    }
  }

  private async readColdSession(sessionId: SessionId): Promise<ColdSessionReadResult> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      let handle: Awaited<ReturnType<typeof persistence.open>> | undefined
      try {
        handle = await persistence.open(sessionId, 'read')
        const { events } = await handle.read(0)
        return { status: 'ok', header: handle.header, events }
      } catch (error: unknown) {
        if (isConfirmedSessionNotFoundError(error)) {
          return { status: 'not-found' }
        }
        return { status: 'unreadable', error }
      } finally {
        if (handle !== undefined) {
          try {
            await handle.close()
          } catch (closeError: unknown) {
            void closeError
          }
        }
      }
    }
    const controller = this.ctx.get('sessionController')
    if (controller !== undefined) {
      try {
        const inspected = await controller.inspect(sessionId)
        return { status: 'ok', header: inspected.meta, events: inspected.events }
      } catch (error: unknown) {
        if (isConfirmedSessionNotFoundError(error)) {
          return { status: 'not-found' }
        }
        return { status: 'unreadable', error }
      }
    }
    return { status: 'not-found' }
  }

  private isDisposed(): boolean {
    if (this.disposed) return true
    let fiber: Fiber = this.ctx.fiber
    for (;;) {
      if (fiber.uid === null || fiber.state === FiberState.DISPOSED || fiber.state === FiberState.UNLOADING) {
        return true
      }
      const parentFiber = fiber.parent.fiber
      if (parentFiber === fiber) return false
      fiber = parentFiber
    }
  }

  private tryPromoteStagedProjectSession(
    meta: ResolvedWorkspaceMeta,
    record: CommittedProjectSessionRecord,
  ): boolean {
    if (this.isDisposed() || this.ctx.workspaceRegistry.get(meta.workspaceId) === undefined) {
      return false
    }
    try {
      const promoted = this.store.commitStagedProjectSession(meta, record.sessionId, record.title)
      if (promoted === null) {
        this.store.recordProjectSession(meta, record, { preserveExisting: true })
      }
      this.pendingIndexPromotions.delete(record.sessionId)
      this.pendingPostAttachForks.delete(record.sessionId)
      return true
    } catch (error: unknown) {
      if (isSchemaIncompatibleError(error)) throw error
      this.pendingIndexPromotions.set(record.sessionId, {
        workspaceId: meta.workspaceId,
        record,
      })
      this.ctx.logger.warn(
        `desktop-project-workspace: deferred SQLite index promotion for committed session ${record.sessionId}: ${String(error)}`,
      )
      return false
    }
  }

  private async reconcileStagedProjectSessions(
    workspace: Workspace,
    meta: ResolvedWorkspaceMeta,
  ): Promise<void> {
    await this.awaitPendingPostAttachRegistrations(workspace.id)
    const inFlight = this.activeStagedRecoveries.get(workspace.id)
    if (inFlight !== undefined) {
      await inFlight
      return
    }
    const stagedRows = this.store.listStagedProjectSessions(meta)
    const stagedIds = new Set(stagedRows.map(row => row.sessionId))
    const directPending: CommittedProjectSessionRecord[] = []
    for (const [sessionId, pending] of this.pendingIndexPromotions) {
      if (pending.workspaceId === workspace.id && !stagedIds.has(sessionId) && !this.activeStagedCommits.has(sessionId)) {
        directPending.push(pending.record)
      }
    }
    const recordedIds = new Set(
      this.store.listProjectSessions(meta, 'local-owner').map(row => row.sessionId),
    )
    const archivedIds = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    const unrecordedActiveIds = workspace.sessionIds.filter(sessionId =>
      !recordedIds.has(sessionId)
      && !stagedIds.has(sessionId)
      && !archivedIds.has(sessionId)
      && !this.activeStagedCommits.has(sessionId)
      && !this.composerOwnedSessions.has(sessionId)
      && !this.failedComposerSessions.has(sessionId)
      && !this.pendingAutoBinds.has(sessionId)
      && !this.pendingPostAttachRegistrations.has(sessionId)
      && !this.pendingIndexPromotions.has(sessionId),
    )
    if (stagedRows.length === 0 && directPending.length === 0 && unrecordedActiveIds.length === 0) return
    const task = (async () => {
      for (const staged of stagedRows) {
        if (this.isDisposed() || this.activeStagedCommits.has(staged.sessionId)) continue
        const status = await this.inspectStagedSessionCommitStatus(workspace.id, staged.sessionId)
        if (this.isDisposed()) return
        switch (status.kind) {
          case 'committed': {
            const liveAfter = this.ctx.sessions.get(staged.sessionId)
            const effectiveTitleState = liveAfter === undefined ? status.titleState : this.adoptedTitleOf(liveAfter)
            this.tryPromoteStagedProjectSession(
              meta,
              toPromotedStagedRecord(staged, effectiveTitleState),
            )
            break
          }
          case 'unreadable': {
            this.ctx.logger.warn(
              `desktop-project-workspace: preserving staged session ${staged.sessionId} while session log is unreadable: ${String(status.error)}`,
            )
            break
          }
          case 'uncommitted': {
            let detachedOrNotNeeded = true
            if (
              staged.detachOnAbort
              && !status.hasConversationHistory
              && workspace.sessionIds.includes(staged.sessionId)
            ) {
              detachedOrNotNeeded = await this.detachSessionBestEffort(workspace, staged.sessionId)
              if (detachedOrNotNeeded) {
                this.failedComposerSessions.delete(staged.sessionId)
              }
            }
            if (detachedOrNotNeeded) {
              this.tryDeleteStagedProjectSession(meta, staged.sessionId)
              this.pendingIndexPromotions.delete(staged.sessionId)
            }
            break
          }
        }
      }
      for (const record of directPending) {
        this.tryPromoteStagedProjectSession(meta, record)
      }
      const canonicalWorkspacePath = safeRealpathSyncLocal(workspace.path)
      if (canonicalWorkspacePath !== undefined) {
        for (const sessionId of unrecordedActiveIds) {
          const inspected = await this.inspectAdoptedSessionDetailed(workspace, meta, canonicalWorkspacePath, sessionId)
          if (inspected.status === 'unreadable') {
            this.ctx.logger.warn(
              `desktop-project-workspace: deferring unrecorded active session ${sessionId} while session log is unreadable: ${String(inspected.error)}`,
            )
            continue
          }
          if (inspected.status !== 'ok') continue
          const verified = this.resolveVerifiedPostAttachRecord(workspace.id, sessionId, inspected.summary)
          if (verified === undefined) continue
          this.tryPromoteStagedProjectSession(verified.meta, verified.record)
        }
      }
    })().finally(() => {
      this.activeStagedRecoveries.delete(workspace.id)
    })
    this.activeStagedRecoveries.set(workspace.id, task)
    await task
  }

  private async inspectStagedSessionCommitStatus(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
  ): Promise<StagedCommitStatus> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      const binding = this.bindingOf(live)
      if (binding !== null) {
        return binding.workspaceId === workspaceId
          ? { kind: 'committed', titleState: this.adoptedTitleOf(live) }
          : { kind: 'uncommitted', hasConversationHistory: true }
      }
      return {
        kind: 'uncommitted',
        hasConversationHistory: this.liveConversationSessions.has(live) || live.deriveMessages().length > 0,
      }
    }
    const cold = await this.readColdSession(sessionId)
    if (cold.status === 'unreadable') {
      return { kind: 'unreadable', error: cold.error }
    }
    if (cold.status === 'not-found') {
      return { kind: 'uncommitted', hasConversationHistory: false }
    }
    let hasConversationHistory = false
    let committedForWorkspace = false
    let titleState: AdoptedSessionTitleState = INITIAL_ADOPTED_TITLE_STATE
    for (const event of cold.events) {
      titleState = foldAdoptedSessionTitle(titleState, event)
      const raw: { readonly type: string; readonly data?: unknown } = event
      if (raw.type === 'user/message' || raw.type === 'assistant/message' || raw.type === 'turn/start') {
        hasConversationHistory = true
      } else if (!committedForWorkspace && raw.type === 'project/session-bound') {
        const parsed = coldSessionBindingHeaderSchema.safeParse(raw.data)
        if (parsed.success) {
          if (parsed.data.workspaceId === workspaceId) {
            committedForWorkspace = true
          } else {
            return { kind: 'uncommitted', hasConversationHistory: true }
          }
        }
      }
    }
    if (committedForWorkspace) {
      return { kind: 'committed', titleState }
    }
    return { kind: 'uncommitted', hasConversationHistory }
  }

  private tryDeleteStagedProjectSession(
    meta: ResolvedWorkspaceMeta,
    sessionId: SessionId,
  ): void {
    if (this.isDisposed() || this.ctx.workspaceRegistry.get(meta.workspaceId) === undefined) return
    try {
      this.store.deleteStagedProjectSession(meta, sessionId)
    } catch (cleanupError: unknown) {
      this.ctx.logger.warn(
        `desktop-project-workspace: failed to delete staged project session ${sessionId}: ${String(cleanupError)}`,
      )
    }
  }

  private async detachSessionBestEffort(workspace: Workspace, sessionId: SessionId): Promise<boolean> {
    try {
      await workspace.detachSession(sessionId)
      return true
    } catch (detachError: unknown) {
      // Best-effort compensation on failed setup.
      void detachError
      return false
    }
  }

  private tryRecordAttachedSession(
    meta: ResolvedWorkspaceMeta,
    record: CommittedProjectSessionRecord,
  ): boolean {
    try {
      this.store.recordProjectSession(meta, record, { preserveExisting: true })
      this.pendingIndexPromotions.delete(record.sessionId)
      this.pendingPostAttachForks.delete(record.sessionId)
      return true
    } catch (recordError: unknown) {
      this.pendingIndexPromotions.set(record.sessionId, {
        workspaceId: meta.workspaceId,
        record,
      })
      this.ctx.logger.warn(
        `desktop-project-workspace: failed to record attached session ${record.sessionId}: ${String(recordError)}`,
      )
      return false
    }
  }

  private handleWorkspaceDomainChanged(change: DomainChanged): void {
    if (this.isDisposed() || change.domain !== 'workspace' || change.table !== 'workspaces') return
    const workspaceId = WorkspaceId(change.key)
    if (change.operation === 'deleted') {
      this.knownWorkspaceSessions.delete(workspaceId)
      for (const [sessionId, pending] of this.pendingIndexPromotions) {
        if (pending.workspaceId === workspaceId) this.pendingIndexPromotions.delete(sessionId)
      }
      for (const [sessionId, fork] of this.pendingPostAttachForks) {
        if (fork.workspaceId === workspaceId) this.pendingPostAttachForks.delete(sessionId)
      }
      return
    }
    const parsed = workspaceDomainPutSchema.safeParse(change.value)
    if (!parsed.success) return
    const liveWorkspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (liveWorkspace === undefined) return

    const previousIds = this.knownWorkspaceSessions.get(workspaceId) ?? new Set<SessionId>()
    const nextIds = parsed.data.sessionIds.map(id => brandString<SessionId>(id))
    const failedRecordIds = new Set<SessionId>()

    const meta: ResolvedWorkspaceMeta = {
      workspaceId,
      title: parsed.data.title,
      workspacePath: parsed.data.path,
    }
    const archivedIds = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    const canonicalWorkspacePath = safeRealpathSyncLocal(meta.workspacePath)

    for (const sessionId of nextIds) {
      if (
        this.composerOwnedSessions.has(sessionId)
        || this.pendingAutoBinds.has(sessionId)
        || this.pendingPostAttachRegistrations.has(sessionId)
      ) {
        continue
      }
      const pendingFork = this.pendingPostAttachForks.get(sessionId)
      if (pendingFork !== undefined && pendingFork.workspaceId === workspaceId) {
        if (archivedIds.has(sessionId)) {
          this.pendingPostAttachForks.delete(sessionId)
          continue
        }
        const recorded = this.tryRecordAttachedSession(meta, {
          sessionId,
          workspaceId,
          title: resolveAdoptedTitle(this.adoptedTitleOf(pendingFork.session), pendingFork.title),
          isPrivate: pendingFork.isPrivate,
          bundleRevision: pendingFork.bundleRevision,
          createdAt: pendingFork.createdAt,
        })
        if (!recorded) {
          failedRecordIds.add(sessionId)
        }
        continue
      }
      if (previousIds.has(sessionId) || archivedIds.has(sessionId)) continue
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        if (
          isDelegatedSubagentHeader(live.header)
          || canonicalWorkspacePath === undefined
          || safeRealpathSyncLocal(live.header.cwd) !== canonicalWorkspacePath
        ) {
          continue
        }
        const binding = this.bindingOf(live)
        if (binding !== null && binding.workspaceId === workspaceId) {
          const recorded = this.tryRecordAttachedSession(meta, {
            sessionId: live.id,
            workspaceId,
            title: resolveAdoptedTitle(this.adoptedTitleOf(live), meta.title),
            isPrivate: binding.isPrivate,
            bundleRevision: binding.bundleRevision,
            createdAt: resolveBoundSessionCreatedAt(live.header, binding.boundAt),
          })
          if (!recorded) {
            failedRecordIds.add(sessionId)
          }
        }
        continue
      }
      this.scheduleColdPostAttachRegistration(workspaceId, meta, sessionId)
    }

    this.knownWorkspaceSessions.set(
      workspaceId,
      new Set(nextIds.filter(id => !failedRecordIds.has(id))),
    )
  }

  private scheduleColdPostAttachRegistration(
    workspaceId: WorkspaceId,
    meta: ResolvedWorkspaceMeta,
    sessionId: SessionId,
  ): void {
    const task = (async () => {
      const canonicalWorkspacePath = safeRealpathSyncLocal(meta.workspacePath)
      const liveWorkspace = this.ctx.workspaceRegistry.get(workspaceId)
      if (canonicalWorkspacePath === undefined || liveWorkspace === undefined) return
      const inspected = await this.inspectAdoptedSessionDetailed(liveWorkspace, meta, canonicalWorkspacePath, sessionId)
      if (inspected.status === 'unreadable') {
        this.knownWorkspaceSessions.get(workspaceId)?.delete(sessionId)
        this.ctx.logger.warn(
          `desktop-project-workspace: deferred post-attach registration for ${sessionId} while session log is unreadable: ${String(inspected.error)}`,
        )
        return
      }
      if (inspected.status !== 'ok') return
      const verified = this.resolveVerifiedPostAttachRecord(workspaceId, sessionId, inspected.summary)
      if (verified === undefined) return
      const recorded = this.tryRecordAttachedSession(verified.meta, verified.record)
      if (!recorded) {
        this.knownWorkspaceSessions.get(workspaceId)?.delete(sessionId)
      }
    })().finally(() => {
      this.pendingPostAttachRegistrations.delete(sessionId)
    })
    this.pendingPostAttachRegistrations.set(sessionId, { workspaceId, task })
  }

  private scheduleOrdinarySessionBind(
    session: Session,
    bindingHandle: ProjectionHandle<ProjectSessionBinding | null>,
    options: { readonly attachWorkspace: boolean; readonly propagateError: boolean },
  ): void {
    if (this.composerOwnedSessions.has(session.id)) return
    if (this.pendingAutoBinds.has(session.id)) return
    const existingBinding = bindingHandle.stateOf(session)
    if (existingBinding !== null) {
      // User-forked startup sessions already inherit `project/session-bound`
      // from their seed; flush them here and defer SQLite `project_sessions` /
      // `session_created` registration until `workspace.attachSession` commits
      // membership so failed or interrupted attachment never leaves false rows.
      if (options.attachWorkspace && !isDelegatedSubagentHeader(session.header)) {
        const liveWorkspace = this.ctx.workspaceRegistry.get(existingBinding.workspaceId)
        const canonicalWorkspacePath = liveWorkspace === undefined ? undefined : safeRealpathSyncLocal(liveWorkspace.path)
        if (
          liveWorkspace !== undefined
          && canonicalWorkspacePath !== undefined
          && safeRealpathSyncLocal(session.header.cwd) === canonicalWorkspacePath
          && !this.ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
        ) {
          const forkMeta: ResolvedWorkspaceMeta = {
            workspaceId: liveWorkspace.id,
            title: liveWorkspace.title,
            workspacePath: liveWorkspace.path,
          }
          const forkTask = (async () => {
            await this.ctx.sessions.flush(session)
            const forkTitle = resolveAdoptedTitle(this.adoptedTitleOf(session), forkMeta.title)
            const forkCreatedAt = resolveBoundSessionCreatedAt(session.header, existingBinding.boundAt)
            if (
              this.isDisposed()
              || this.ctx.workspaceRegistry.get(liveWorkspace.id) === undefined
              || this.ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
            ) {
              return
            }
            if (liveWorkspace.sessionIds.includes(session.id)) {
              const forkRecord: CommittedProjectSessionRecord = {
                sessionId: session.id,
                workspaceId: liveWorkspace.id,
                title: forkTitle,
                isPrivate: existingBinding.isPrivate,
                bundleRevision: existingBinding.bundleRevision,
                createdAt: forkCreatedAt,
              }
              this.tryPromoteStagedProjectSession(forkMeta, forkRecord)
            } else {
              this.pendingPostAttachForks.set(session.id, {
                session,
                workspaceId: liveWorkspace.id,
                title: forkTitle,
                isPrivate: existingBinding.isPrivate,
                bundleRevision: existingBinding.bundleRevision,
                createdAt: forkCreatedAt,
              })
            }
          })().finally(() => {
            this.pendingAutoBinds.delete(session.id)
          })
          this.pendingAutoBinds.set(session.id, { workspaceId: liveWorkspace.id, task: forkTask })
        }
      } else if (
        isDelegatedSubagentHeader(session.header)
        && session.header.parentSession !== undefined
        && this.ctx.get('askKnowledge') !== undefined
      ) {
        const parent = this.ctx.sessions.get(session.header.parentSession)
        if (parent !== undefined) {
          const rawSyncTask = this.syncSeededChildAskKnowledge(session, parent, existingBinding)
          const syncTask = (options.propagateError
            ? rawSyncTask
            : rawSyncTask.catch((error: unknown) => {
              this.ctx.logger.warn(`desktop-project-workspace: child knowledge sync failed for session ${session.id}: ${String(error)}`)
            })).finally(() => {
            this.pendingAutoBinds.delete(session.id)
          })
          this.pendingAutoBinds.set(session.id, { workspaceId: existingBinding.workspaceId, task: syncTask })
        }
      }
      return
    }

    // Delegated subagents and late-bound forks inherit their parent's exact
    // workspace binding and visibility instead of re-resolving by cwd
    // (preventing redirection onto a replacement workspace after removal).
    if (session.header.parentSession !== undefined) {
      const parent = this.ctx.sessions.get(session.header.parentSession)
      const parentBinding = parent === undefined ? null : bindingHandle.stateOf(parent)
      const parentPending = parent === undefined ? undefined : this.pendingAutoBinds.get(session.header.parentSession)
      if (parent === undefined || (parentBinding === null && parentPending === undefined)) return
      if (!options.attachWorkspace && parentBinding !== null && this.ctx.get('askKnowledge') === undefined) {
        session.append('project/session-bound', {
          ...parentBinding,
          ...session.header.isSeeded ? {} : { knowledgeLibraries: [] },
          boundAt: this.clock(),
        })
        return
      }
      const targetWorkspaceId = parentBinding?.workspaceId ?? (parentPending as NonNullable<typeof parentPending>).workspaceId
      const rawInheritTask = (async () => {
        if (parentBinding === null && parentPending !== undefined) {
          await Promise.allSettled([parentPending.task])
        }
        if (bindingHandle.stateOf(session) !== null || this.ctx.sessions.get(session.id) !== session) return
        const resolvedParent = bindingHandle.stateOf(parent)
        if (resolvedParent === null) return
        await this.commitInheritedChildBinding(session, parent, resolvedParent)
      })()
      const inheritTask = (options.propagateError
        ? rawInheritTask
        : rawInheritTask.catch((error: unknown) => {
          this.ctx.logger.warn(`desktop-project-workspace: child auto-bind failed for session ${session.id}: ${String(error)}`)
        })).finally(() => {
        this.pendingAutoBinds.delete(session.id)
      })
      this.pendingAutoBinds.set(session.id, { workspaceId: targetWorkspaceId, task: inheritTask })
      return
    }

    if (isDelegatedSubagentHeader(session.header) || session.header.isSeeded) return
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(session.id)) return

    const canonicalCwd = safeRealpathSyncLocal(session.header.cwd)
    if (canonicalCwd === undefined) return
    const workspace = this.ctx.workspaceRegistry.list().find(
      item => safeRealpathSyncLocal(item.path) === canonicalCwd,
    )
    if (workspace === undefined) return

    const meta: ResolvedWorkspaceMeta = {
      workspaceId: workspace.id,
      title: workspace.title,
      workspacePath: workspace.path,
    }
    // Capture the immutable project bundle synchronously at session creation
    // so later project edits never leak into this session's initial binding.
    // Every ordinary session in a registered workspace is stamped with its
    // authoritative WorkspaceId (even when the bundle has no overrides yet) and
    // defaults to private (local-owner) visibility.
    let bundle: ProjectBundle
    try {
      bundle = this.store.getBundle(meta)
    } catch (bundleError: unknown) {
      if (options.propagateError) throw bundleError
      this.ctx.logger.warn(
        `desktop-project-workspace: auto-bind skipped for session ${session.id}: ${String(bundleError)}`,
      )
      return
    }
    const needsAsyncMetadata = bundle.knowledgeLibraryIds.length > 0
      || bundle.standingTeamId !== null
      || bundle.skillNames.length > 0
    const sessionTitle = meta.title

    const isSessionStillEligible = (): Workspace | undefined => {
      const liveWorkspace = this.ctx.workspaceRegistry.get(workspace.id)
      if (
        this.isDisposed()
        || liveWorkspace === undefined
        || this.ctx.sessions.get(session.id) !== session
        || this.ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
      ) {
        return undefined
      }
      return liveWorkspace
    }

    const commitOrdinaryBinding = async (
      binding: ProjectSessionBinding,
      stagedLibraries: StagedKnowledgeLibraries,
    ): Promise<void> => {
      const liveWorkspace = isSessionStillEligible()
      if (liveWorkspace === undefined) return
      let attached = false
      let stagedSession = false
      let activeStagedTracked = false
      try {
        const shouldRegister = options.attachWorkspace || liveWorkspace.sessionIds.includes(session.id)
        const stagedRow: StagedProjectSessionRecord = {
          sessionId: session.id,
          workspaceId: meta.workspaceId,
          title: sessionTitle,
          isPrivate: true,
          bundleRevision: bundle.revision,
          createdAt: binding.boundAt,
          detachOnAbort: options.attachWorkspace,
          hasExplicitTitle: false,
        }
        try {
          if (shouldRegister) {
            this.activeStagedCommits.add(session.id)
            activeStagedTracked = true
            this.store.stageProjectSession(meta, stagedRow)
            stagedSession = true
          }
          if (options.attachWorkspace) {
            await liveWorkspace.attachSession(session.id)
            attached = true
          }
          await this.withAskKnowledgeSessionLock(session.id, async () => {
            const entries: DurableSessionEventInput[] = [
              ...this.buildStagedKnowledgeAppendEntries(session, stagedLibraries.validated),
              { type: 'project/session-bound', data: binding },
            ]
            await this.ctx.sessions.appendDurable(session, entries)
          })
        } catch (commitError: unknown) {
          let detachedOrNeverAttached = !attached
          if (attached) {
            detachedOrNeverAttached = await this.detachSessionBestEffort(liveWorkspace, session.id)
            if (!detachedOrNeverAttached) {
              this.failedComposerSessions.add(session.id)
            }
          }
          if (stagedSession && detachedOrNeverAttached) {
            this.tryDeleteStagedProjectSession(meta, session.id)
          }
          throw commitError
        }
        const stillLive = isSessionStillEligible()
        if (stillLive === undefined || (attached && !stillLive.sessionIds.includes(session.id))) {
          if (stagedSession) {
            this.tryDeleteStagedProjectSession(meta, session.id)
          }
          if (attached) {
            await this.detachSessionBestEffort(liveWorkspace, session.id)
          }
          return
        }
        if (stagedSession) {
          this.tryPromoteStagedProjectSession(meta, toPromotedStagedRecord(stagedRow, this.adoptedTitleOf(session)))
        }
        await stagedLibraries.finalize()
      } finally {
        if (activeStagedTracked) {
          this.activeStagedCommits.delete(session.id)
        }
      }
    }

    const emptyStaged: StagedKnowledgeLibraries = { validated: [], finalize: () => Promise.resolve() }
    const rawBindTask = !needsAsyncMetadata
      ? (async () => {
        await this.ctx.sessions.flush(session)
        if (bindingHandle.stateOf(session) !== null || isSessionStillEligible() === undefined) return
        const boundAt = this.clock()
        const binding: ProjectSessionBinding = {
          workspaceId: meta.workspaceId,
          projectTitle: meta.title,
          bundleRevision: bundle.revision,
          instructions: bundle.instructions,
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: bundle.credentialRefs.map(ref => ({ ...ref })),
          isPrivate: true,
          boundAt,
        }
        await commitOrdinaryBinding(binding, emptyStaged)
      })()
      : (async () => {
        await this.ctx.sessions.flush(session)
        const binding = await this.buildImmutableSessionBinding(meta, bundle, true, { omitMissingLibraries: true })
        if (bindingHandle.stateOf(session) !== null || isSessionStillEligible() === undefined) return
        const stagedLibraries = await this.stageOrderedLibraries(session.id, binding.knowledgeLibraries, { skipMissing: true })
        const effectiveBinding: ProjectSessionBinding = this.ctx.get('askKnowledge') === undefined
          ? binding
          : { ...binding, knowledgeLibraries: stagedLibraries.validated }
        await commitOrdinaryBinding(effectiveBinding, stagedLibraries)
      })()

    const trackedTask = (options.propagateError
      ? rawBindTask
      : rawBindTask.catch((error: unknown) => {
        this.ctx.logger.warn(`desktop-project-workspace: auto-bind failed for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      })).finally(() => {
      this.pendingAutoBinds.delete(session.id)
    })
    this.pendingAutoBinds.set(session.id, { workspaceId: workspace.id, task: trackedTask })
  }

  private readParentAskKnowledgeBindings(
    parent: Session,
    fallback: readonly ProjectKnowledgeLibraryRef[],
  ): readonly ProjectKnowledgeLibraryRef[] {
    const liveBindings = this.ctx.sessionProjections.snapshot(parent, ['askKnowledgeBindings']).values.askKnowledgeBindings
    if (liveBindings !== undefined) {
      return liveBindings.map(item => ({
        libraryId: item.libraryId,
        displayName: item.displayName,
      }))
    }
    return fallback
  }

  private async commitInheritedChildBinding(
    session: Session,
    parent: Session,
    parentBinding: ProjectSessionBinding,
  ): Promise<void> {
    let knowledgeLibraries: readonly ProjectKnowledgeLibraryRef[] = parentBinding.knowledgeLibraries
    let stagedLibraries: StagedKnowledgeLibraries = { validated: [], finalize: () => Promise.resolve() }
    const hasAskKnowledge = this.ctx.get('askKnowledge') !== undefined
    if (!hasAskKnowledge) {
      knowledgeLibraries = session.header.isSeeded ? parentBinding.knowledgeLibraries : []
    } else {
      const candidateLibs = this.readParentAskKnowledgeBindings(parent, parentBinding.knowledgeLibraries)
      stagedLibraries = await this.stageOrderedLibraries(session.id, candidateLibs, { skipMissing: true })
      knowledgeLibraries = stagedLibraries.validated
    }
    const childBinding: ProjectSessionBinding = {
      ...parentBinding,
      knowledgeLibraries,
      boundAt: this.clock(),
    }
    await this.withAskKnowledgeSessionLock(session.id, async () => {
      const entries: DurableSessionEventInput[] = [
        ...hasAskKnowledge ? this.buildStagedKnowledgeSyncEntries(session, stagedLibraries.validated) : [],
        { type: 'project/session-bound', data: childBinding },
      ]
      await this.ctx.sessions.appendDurable(session, entries)
    })
    await stagedLibraries.finalize()
  }

  private async syncSeededChildAskKnowledge(
    session: Session,
    parent: Session,
    existingBinding: ProjectSessionBinding,
  ): Promise<void> {
    await this.awaitPendingAutoBind(parent.id)
    if (this.isDisposed() || this.ctx.sessions.get(session.id) !== session) return
    const desired = this.readParentAskKnowledgeBindings(parent, existingBinding.knowledgeLibraries)
    const current = this.readCurrentAskKnowledgeBindings(session)
    if (
      current.length === desired.length
      && current.map(item => `${item.libraryId}\0${item.displayName}`).join('\n')
      === desired.map(item => `${item.libraryId}\0${item.displayName}`).join('\n')
    ) {
      return
    }
    const stagedLibraries = await this.stageOrderedLibraries(session.id, desired, { skipMissing: true })
    if (this.isDisposed() || this.ctx.sessions.get(session.id) !== session) return
    await this.withAskKnowledgeSessionLock(session.id, async () => {
      const entries = this.buildStagedKnowledgeSyncEntries(session, stagedLibraries.validated)
      if (entries.length > 0) {
        await this.ctx.sessions.appendDurable(session, entries)
      }
    })
    await stagedLibraries.finalize()
  }

  private withAskKnowledgeSessionLock<T>(sessionId: SessionId, fn: () => Promise<T>): Promise<T> {
    const ak = this.ctx.get('askKnowledge')
    if (ak !== undefined && typeof ak.withSessionLock === 'function') {
      return ak.withSessionLock(sessionId, fn)
    }
    return fn()
  }

  private async awaitPendingAutoBind(sessionId: SessionId): Promise<void> {
    const pending = this.pendingAutoBinds.get(sessionId)
    if (pending !== undefined) {
      await pending.task
    }
  }

  private async awaitPendingAutoBindsForWorkspace(workspaceId: WorkspaceId): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const pending of this.pendingAutoBinds.values()) {
      if (pending.workspaceId === workspaceId) tasks.push(pending.task)
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
  }

  private async awaitPendingPostAttachRegistrations(workspaceId: WorkspaceId): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const pending of this.pendingPostAttachRegistrations.values()) {
      if (pending.workspaceId === workspaceId) tasks.push(pending.task)
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
  }

  private async buildImmutableSessionBinding(
    meta: ResolvedWorkspaceMeta,
    bundle: ProjectBundle,
    isPrivate: boolean,
    options: { readonly omitMissingLibraries?: boolean } = {},
  ): Promise<ProjectSessionBinding> {
    const availableLibraries = await this.listAvailableLibraries()
    const libNames = new Map(availableLibraries.map(l => [l.id, l.displayName]))
    const hasAskKnowledge = this.ctx.get('askKnowledge') !== undefined
    const knowledgeLibraries: ProjectKnowledgeLibraryRef[] = []
    for (const id of bundle.knowledgeLibraryIds) {
      const displayName = libNames.get(id)
      if (options.omitMissingLibraries && hasAskKnowledge && displayName === undefined) continue
      knowledgeLibraries.push({ libraryId: id, displayName: displayName ?? id })
    }

    const availableTeams = await this.listAvailableTeams()
    const team = bundle.standingTeamId === null
      ? undefined
      : availableTeams.find(item => item.id === bundle.standingTeamId)

    const skills: ProjectResolvedSkill[] = []
    for (const skillName of bundle.skillNames) {
      const resolved = await this.loadSkillBody(meta.workspacePath, skillName)
      if (resolved !== undefined) skills.push(resolved)
    }

    return {
      workspaceId: meta.workspaceId,
      projectTitle: meta.title,
      bundleRevision: bundle.revision,
      instructions: bundle.instructions,
      knowledgeLibraries,
      ...bundle.standingTeamId === null ? {} : { standingTeamId: bundle.standingTeamId },
      ...team === undefined ? {} : { standingTeamName: team.name },
      skills,
      approvedCredentialRefs: bundle.credentialRefs.map(ref => ({ ...ref })),
      isPrivate,
      boundAt: this.clock(),
    }
  }

  private readCurrentAskKnowledgeBindings(session: Session): readonly AskKnowledgeBinding[] {
    const live = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings
    if (Array.isArray(live)) {
      return live.map(item => ({
        libraryId: item.libraryId,
        displayName: item.displayName,
      }))
    }
    return []
  }

  private appendStagedKnowledgeEntries(
    initial: readonly AskKnowledgeBinding[],
    libraries: readonly ProjectKnowledgeLibraryRef[],
    entries: DurableSessionEventInput[],
  ): readonly AskKnowledgeBinding[] {
    let current = initial
    for (const lib of libraries) {
      const candidate: AskKnowledgeBinding = {
        libraryId: lib.libraryId,
        displayName: lib.displayName,
      }
      const existingIndex = current.findIndex(item => item.libraryId === candidate.libraryId)
      let next: readonly AskKnowledgeBinding[]
      if (existingIndex === -1) {
        next = [...current, candidate]
      } else if (current[existingIndex]?.displayName === candidate.displayName) {
        continue
      } else {
        next = current.map((item, idx) => (idx === existingIndex ? candidate : item))
      }
      current = next
      entries.push({
        type: 'ask-knowledge/binding-appended',
        data: {
          library: candidate,
          bindings: next,
        },
      })
    }
    return current
  }

  private buildStagedKnowledgeSyncEntries(
    session: Session,
    desired: readonly ProjectKnowledgeLibraryRef[],
  ): readonly DurableSessionEventInput[] {
    let current = this.readCurrentAskKnowledgeBindings(session)
    const desiredIds = new Set(desired.map(item => item.libraryId))
    const entries: DurableSessionEventInput[] = []
    for (const item of [...current]) {
      if (desiredIds.has(item.libraryId)) continue
      current = current.filter(entry => entry.libraryId !== item.libraryId)
      entries.push({
        type: 'ask-knowledge/binding-removed',
        data: {
          libraryId: item.libraryId,
          bindings: current,
        },
      })
    }
    current = this.appendStagedKnowledgeEntries(current, desired, entries)
    if (
      current.length > 1
      && desired.some((lib, idx) => current[idx]?.libraryId !== lib.libraryId)
    ) {
      entries.push({
        type: 'ask-knowledge/bindings-reordered',
        data: {
          libraryIds: desired.map(lib => lib.libraryId),
          bindings: desired.map(lib => ({ libraryId: lib.libraryId, displayName: lib.displayName })),
        },
      })
    }
    return entries
  }

  private buildStagedKnowledgeAppendEntries(
    session: Session,
    libraries: readonly ProjectKnowledgeLibraryRef[],
  ): readonly DurableSessionEventInput[] {
    if (libraries.length === 0) return []
    const entries: DurableSessionEventInput[] = []
    this.appendStagedKnowledgeEntries(this.readCurrentAskKnowledgeBindings(session), libraries, entries)
    return entries
  }

  private async stageOrderedLibraries(
    sessionId: SessionId,
    libraries: readonly ProjectKnowledgeLibraryRef[],
    options: { readonly skipMissing?: boolean } = {},
  ): Promise<StagedKnowledgeLibraries> {
    const ak = this.ctx.get('askKnowledge')
    if (ak === undefined || libraries.length === 0) {
      return { validated: [], finalize: () => Promise.resolve() }
    }
    const validated: ProjectKnowledgeLibraryRef[] = []
    const finalizers: Array<() => Promise<void>> = []
    const seen = new Set<string>()
    for (const lib of libraries) {
      if (seen.has(lib.libraryId)) continue
      seen.add(lib.libraryId)
      const libraryId = brandString<AskKnowledgeLibraryId>(lib.libraryId)
      try {
        if (typeof ak.prepareAppend === 'function') {
          const staged = await ak.prepareAppend({ libraryId, sessionId })
          validated.push({
            libraryId: staged.binding.libraryId,
            displayName: staged.binding.displayName,
          })
          finalizers.push(() => staged.finalize())
        } else {
          const status = await ak.libraryStatus({ libraryId })
          validated.push({
            libraryId: status.library.id,
            displayName: status.library.displayName,
          })
        }
      } catch (stageError: unknown) {
        if (options.skipMissing && isMissingLibraryError(stageError)) {
          continue
        }
        throw stageError
      }
    }
    return {
      validated,
      finalize: async () => {
        for (const runFinalizer of finalizers) {
          try {
            await runFinalizer()
          } catch (finalizeError: unknown) {
            this.ctx.logger.warn(
              `desktop-project-workspace: post-commit Ask Knowledge finalize failed for session ${sessionId}: ${String(finalizeError)}`,
            )
          }
        }
      },
    }
  }

  private async resolveDefaultModelSelection(): Promise<{ readonly provider: string; readonly model: string } | undefined> {
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (defaultModel !== undefined) {
      const current = defaultModel.currentSelection()
      return { provider: current.provider, model: current.model }
    }
    const llm = this.ctx.get('llm')
    if (llm === undefined) return undefined
    const provider = llm.listProviders()[0]
    if (provider === undefined) return undefined
    try {
      const models = await llm.listModels(provider.id)
      const firstModel = models[0]?.id
      if (firstModel !== undefined) {
        return { provider: provider.id, model: firstModel }
      }
    } catch (error: unknown) {
      // Minimal test adapters without listModels fall through cleanly.
      void error
    }
    return { provider: provider.id, model: provider.id }
  }

  private async createWorkspaceSession(
    sessionId: SessionId,
    workspacePath: string,
    requireAgent: boolean,
  ): Promise<{
    readonly session: Session
    readonly agent?: Agent
    readonly handle?: AgentHandle
    readonly detachSession?: () => void
  }> {
    const controller = this.ctx.get('sessionController')
    if (controller !== undefined && typeof controller.createOwnedSession === 'function') {
      const created = await controller.createOwnedSession(sessionId, workspacePath)
      return { session: created.agent.session, agent: created.agent, handle: created.handle }
    }
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      const selection = await this.resolveDefaultModelSelection()
      const presets = this.ctx.get('agentPresets')
      const presetComposition = presets === undefined
        ? undefined
        : {
          id: (await presets.resolve(undefined)).id,
          presets,
        }
      try {
        const handle = await agents.create({
          sessionId,
          ...selection === undefined ? {} : { agentOptions: { provider: selection.provider, model: selection.model } },
          meta: {
            cwd: workspacePath,
            ...presetComposition === undefined ? {} : { agentPreset: presetComposition.id },
          },
          ...presetComposition === undefined
            ? {}
            : {
              setup: async (agentCtx) => {
                await presetComposition.presets.mount(agentCtx, presetComposition.id)
              },
            },
        })
        return { session: handle.agent.session, agent: handle.agent, handle }
      } catch (error: unknown) {
        if (requireAgent || !(error instanceof Error && /no agent factory/i.test(error.message))) {
          throw error
        }
      }
    } else if (requireAgent) {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'agents service is unavailable to dispatch composer prompt')
    }
    const session = this.ctx.sessions.prepare(sessionId, { meta: { cwd: workspacePath } })
    const detachSession = this.ctx.sessions.enter(session)
    this.ctx.sessions.announce(session)
    return { session, detachSession }
  }

  private async loadSkillBody(workspacePath: string, skillName: string): Promise<ProjectResolvedSkill | undefined> {
    const registry = this.ctx.get('skills')
    if (registry !== undefined) {
      try {
        const def = await registry.get(skillName, { cwd: workspacePath })
        if (def !== undefined) {
          return {
            name: def.name,
            description: def.description,
            body: def.content,
          }
        }
      } catch (error: unknown) {
        // Fall through to workspace-local skill file lookup.
        void error
      }
    }
    const rel = `.agents/skills/${skillName}/SKILL.md`
    try {
      const file = await readSafeWorkspaceFile(workspacePath, rel, this.maxMentionAssetBytes)
      return {
        name: skillName,
        body: file.content,
      }
    } catch (error: unknown) {
      if (error instanceof ProjectWorkspaceError) throw error
      return undefined
    }
  }

  private async resolveSingleMention(
    meta: ResolvedWorkspaceMeta,
    mention: ParsedProjectMention,
    audience: ProjectProjectionAudience,
  ): Promise<ResolvedProjectMention> {
    switch (mention.kind) {
      case 'asset': {
        // Explicit `./` paths always target workspace files (disambiguating
        // filenames starting with `kb:` from `@asset:kb:<libraryId>` libraries).
        if (mention.target.startsWith(KNOWLEDGE_LIBRARY_ASSET_PREFIX)) {
          const libId = mention.target.slice(KNOWLEDGE_LIBRARY_ASSET_PREFIX.length).trim()
          const ak = this.ctx.get('askKnowledge')
          if (ak === undefined) {
            throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `knowledge library "${libId}" is unavailable`)
          }
          const libs = await ak.listLibraries()
          const found = libs.find(item => item.id === libId)
          if (found === undefined) {
            throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `knowledge library "${libId}" not found`)
          }
          const docs = await ak.listLibraryDocuments({ libraryId: found.id })
          return {
            kind: 'asset',
            canonicalToken: mention.canonicalToken,
            inputToken: mention.inputToken,
            targetId: found.id,
            label: found.displayName,
            resolvedContent: `Knowledge Library: ${found.displayName} (${found.id})\nDocuments:\n${docs.length > 0 ? docs.map(d => `- ${d}`).join('\n') : '(empty)'}`,
          }
        }
        try {
          const file = await readSafeWorkspaceFile(meta.workspacePath, mention.target, this.maxMentionAssetBytes)
          return {
            kind: 'asset',
            canonicalToken: mention.canonicalToken,
            inputToken: mention.inputToken,
            targetId: file.relativePath,
            label: file.relativePath,
            resolvedContent: file.content,
          }
        } catch (error: unknown) {
          if (error instanceof ProjectWorkspaceError) throw error
          throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `workspace asset "${mention.target}" not found`)
        }
      }
      case 'todo': {
        const board = this.store.queryPlan(meta, audience)
        const card = board.cards.find(item =>
          item.cardId === mention.target || item.title.toLowerCase() === mention.target.toLowerCase(),
        )
        if (card === undefined) {
          throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `plan card "${mention.target}" not found`)
        }
        const lines = [
          `Card ID: ${card.cardId}`,
          `Title: ${card.title}`,
          `Status: ${card.status}`,
          `Priority: ${card.priority}`,
          ...card.assigneeLabel ? [`Assignee: ${card.assigneeLabel}`] : [],
          ...card.description.trim().length > 0 ? [`Description:\n${card.description.trim()}`] : [],
        ]
        return {
          kind: 'todo',
          canonicalToken: mention.canonicalToken,
          inputToken: mention.inputToken,
          targetId: card.cardId,
          label: card.title,
          resolvedContent: lines.join('\n'),
          ...card.isPrivate ? { isPrivate: true } : {},
        }
      }
      case 'expert': {
        const teams = await this.listAvailableTeams()
        const team = teams.find(item =>
          item.id.toLowerCase() === mention.target.toLowerCase()
          || item.name.toLowerCase() === mention.target.toLowerCase(),
        )
        if (team === undefined) {
          throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `expert or standing team "${mention.target}" not found`)
        }
        return {
          kind: 'expert',
          canonicalToken: mention.canonicalToken,
          inputToken: mention.inputToken,
          targetId: team.id,
          label: team.name,
          resolvedContent: `Standing Team / Expert: ${team.name} (${team.id})\n${team.description}`,
        }
      }
      case 'skill': {
        const skill = await this.loadSkillBody(meta.workspacePath, mention.target)
        if (skill === undefined) {
          throw new ProjectWorkspaceError('MENTION_TARGET_NOT_FOUND', `skill "${mention.target}" not found`)
        }
        const header = skill.description !== undefined && skill.description.length > 0
          ? `Skill: ${skill.name} — ${skill.description}`
          : `Skill: ${skill.name}`
        return {
          kind: 'skill',
          canonicalToken: mention.canonicalToken,
          inputToken: mention.inputToken,
          targetId: skill.name,
          label: skill.name,
          resolvedContent: `${header}\n\n${skill.body}`,
        }
      }
    }
  }
}

/**
 * Thin Typert RPC gateway exposing local Project Workspace operations to the
 * Desktop Client UI under the `desktopProjectWorkspace/*` namespace.
 */
export class DesktopProjectWorkspaceRemote extends TypertRemoteService {
  private readonly provider: DesktopProjectWorkspaceProvider

  /**
   * @param ctx - Host context.
   * @param config - Owning local provider instance.
   */
  constructor(ctx: Context, config: { readonly provider: DesktopProjectWorkspaceProvider }) {
    super(ctx, 'desktopProjectWorkspace')
    this.provider = config.provider
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error: unknown) {
      mapProjectError(error)
    }
  }

  /**
   * Fetch the complete read model for one registered workspace.
   * @param input - Target workspace identity.
   * @returns Complete project overview.
   */
  @Remote
  getOverview(input: { readonly workspaceId: string }): Promise<ProjectWorkspaceOverview> {
    return this.run(() => this.provider.getOverview(WorkspaceId(input.workspaceId)))
  }

  /**
   * Update a project's declarative bundle under optimistic `expectedRevision`.
   * @param input - Bundle update payload and expected revision.
   * @returns Updated project bundle.
   */
  @Remote
  updateBundle(input: {
    readonly workspaceId: string
    readonly expectedRevision: number
    readonly instructions?: string
    readonly knowledgeLibraryIds?: readonly string[]
    readonly standingTeamId?: string | null
    readonly skillNames?: readonly string[]
    readonly credentialRefs?: readonly {
      readonly kind: 'ref' | 'key'
      readonly identifier: string
      readonly label?: string
      readonly confirmLocalUser?: boolean
    }[]
    readonly planExportEnabled?: boolean
  }): Promise<ProjectBundle> {
    return this.run(() => this.provider.updateBundle({
      ...input,
      workspaceId: WorkspaceId(input.workspaceId),
    }))
  }

  /**
   * Confirm a local credential reference explicitly for one project.
   * @param input - Workspace and non-secret credential reference identity.
   * @returns Recorded confirmation metadata.
   */
  @Remote
  confirmCredentialBinding(input: {
    readonly workspaceId: string
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
  }): Promise<ProjectCredentialBinding> {
    return this.run(() => this.provider.confirmCredentialBinding({
      ...input,
      workspaceId: WorkspaceId(input.workspaceId),
    }))
  }

  /**
   * Return a sanitized project snapshot excluding credentials, grants, and private items.
   * @param input - Target workspace identity.
   * @returns Sanitized project snapshot.
   */
  @Remote
  exportSnapshot(input: { readonly workspaceId: string }): Promise<ProjectSnapshot> {
    return this.run(() => this.provider.exportSnapshot(WorkspaceId(input.workspaceId)))
  }

  /**
   * Create a Plan card under optimistic `expectedRevision`.
   * @param input - Card creation payload and expected board revision.
   * @returns Created card and board revision.
   */
  @Remote
  createPlanCard(input: {
    readonly workspaceId: string
    readonly expectedRevision: number
    readonly title: string
    readonly description?: string
    readonly status?: ProjectPlanStatus
    readonly priority?: ProjectPlanPriority
    readonly assigneeKind?: 'unassigned' | 'member' | 'team'
    readonly assigneeId?: string | null
    readonly assigneeLabel?: string | null
    readonly linkedSessionId?: string
    readonly isPrivate?: boolean
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }> {
    const { linkedSessionId, ...rest } = input
    return this.run(() => this.provider.createPlanCard({
      ...rest,
      workspaceId: WorkspaceId(input.workspaceId),
      ...linkedSessionId === undefined ? {} : { linkedSessionId: brandString<SessionId>(linkedSessionId) },
    }))
  }

  /**
   * Update a Plan card under optimistic `expectedRevision`.
   * @param input - Card mutation payload and expected card revision.
   * @returns Updated card and board revision.
   */
  @Remote
  updatePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
    readonly title?: string
    readonly description?: string
    readonly status?: ProjectPlanStatus
    readonly priority?: ProjectPlanPriority
    readonly assigneeKind?: 'unassigned' | 'member' | 'team'
    readonly assigneeId?: string | null
    readonly assigneeLabel?: string | null
    readonly linkedSessionId?: string | null
    readonly isPrivate?: boolean
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }> {
    const { linkedSessionId, ...rest } = input
    return this.run(() => this.provider.updatePlanCard({
      ...rest,
      workspaceId: WorkspaceId(input.workspaceId),
      cardId: ProjectPlanCardId(input.cardId),
      ...linkedSessionId === undefined
        ? {}
        : { linkedSessionId: linkedSessionId === null ? null : brandString<SessionId>(linkedSessionId) },
    }))
  }

  /**
   * Move a Plan card across columns or positions under optimistic `expectedRevision`.
   * @param input - Move target and expected board revision.
   * @returns Moved card and board revision.
   */
  @Remote
  movePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
    readonly status: ProjectPlanStatus
    readonly position?: number
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }> {
    return this.run(() => this.provider.movePlanCard({
      ...input,
      workspaceId: WorkspaceId(input.workspaceId),
      cardId: ProjectPlanCardId(input.cardId),
    }))
  }

  /**
   * Delete a Plan card under optimistic `expectedRevision`.
   * @param input - Card identity and expected board revision.
   * @returns Updated board revision.
   */
  @Remote
  deletePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
  }): Promise<{ readonly boardRevision: number }> {
    return this.run(() => this.provider.deletePlanCard({
      workspaceId: WorkspaceId(input.workspaceId),
      cardId: ProjectPlanCardId(input.cardId),
      expectedRevision: input.expectedRevision,
    }))
  }

  /**
   * Export or reconcile opt-in path-safe `PROJECT_PLAN.md`.
   * @param input - Workspace identity and reconciliation mode.
   * @returns Export or reconciliation status and digest.
   */
  @Remote
  exportPlanMarkdown(input: {
    readonly workspaceId: string
    readonly mode?: 'safe' | 'reconcile' | 'overwrite'
  }): Promise<ProjectPlanExportResult> {
    return this.run(() => this.provider.exportPlanMarkdown({
      ...input,
      workspaceId: WorkspaceId(input.workspaceId),
    }))
  }

  /**
   * Submit a prompt with canonical `@` mentions from the persistent composer.
   * @param input - Composer submission payload.
   * @returns Session identity, immutable binding, and resolved mentions.
   */
  @Remote
  submitComposer(input: {
    readonly workspaceId: string
    readonly sessionId?: string
    readonly prompt: string
    readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[]
    readonly isPrivate?: boolean
    readonly title?: string
  }): Promise<SubmitProjectComposerResult> {
    const { sessionId, ...rest } = input
    return this.run(() => this.provider.submitComposer({
      ...rest,
      workspaceId: WorkspaceId(input.workspaceId),
      ...sessionId === undefined ? {} : { sessionId: brandString<SessionId>(sessionId) },
    }))
  }

  /**
   * Issue a confined expiring task- or workspace-scoped permission grant.
   * @param input - Scoped grant request parameters.
   * @returns Issued grant summary.
   */
  @Remote
  grantScopedPermission(input: {
    readonly scope: 'task' | 'workspace'
    readonly mode: 'workspace-write'
    readonly capabilities: readonly ('filesystem' | 'command')[]
    readonly workspaceId: string
    readonly sessionId?: string
    readonly ttlMs: number
  }): Promise<ProjectScopedGrantItem> {
    const { sessionId, ...rest } = input
    return this.run(() => this.provider.grantScopedPermission({
      ...rest,
      workspaceId: WorkspaceId(input.workspaceId),
      ...sessionId === undefined ? {} : { sessionId: brandString<SessionId>(sessionId) },
    }))
  }

  /**
   * Revoke an active scoped permission grant immediately and durably.
   * @param input - Target grant identity.
   * @returns Revocation confirmation.
   */
  @Remote
  revokeScopedPermission(input: { readonly grantId: string }): Promise<{ readonly revoked: true }> {
    return this.run(async () => {
      await this.provider.revokeScopedPermission(input.grantId)
      return { revoked: true as const }
    })
  }

  private requireCloudBridge() {
    const bridge = this.provider.getCloudBridge()
    if (bridge === undefined) {
      throw new RemoteError(
        'desktopProjectWorkspace/failed',
        'Cloud project hub is unavailable in offline mode',
        { code: 'CLOUD_NOT_ENROLLED' },
      )
    }
    return bridge
  }

  /**
   * Discover joined cloud projects over the enrolled member device without exposing SSH or host admin controls.
   * Returns `{ enrolled: false, projects: [] }` offline when no cloud bridge is registered.
   * @returns Joined cloud project discovery snapshot.
   */
  @Remote
  listJoinedCloudProjects(): Promise<CloudJoinedProjectsResult> {
    return this.run(async () => {
      const bridge = this.provider.getCloudBridge()
      if (bridge === undefined) {
        return { enrolled: false, organizationName: null, memberId: null, projects: [] }
      }
      return bridge.listJoinedProjects()
    })
  }

  /**
   * Load the complete authorized read model for one joined cloud project.
   * @param input - Target project code.
   * @returns Joined cloud project overview (summary, plan, activity, assets, assignments, handoffs).
   */
  @Remote
  getCloudProjectOverview(input: { readonly projectCode: string }): Promise<CloudProjectOverview> {
    return this.run(() => this.requireCloudBridge().getProjectOverview(input.projectCode))
  }

  /**
   * Apply transactional Plan edits to a joined cloud project under `expectedRevision`.
   * @param input - Cloud plan mutation payload.
   * @returns Updated plan board and idempotent replay flag.
   */
  @Remote
  mutateCloudPlan(input: CloudProjectPlanMutateInput): Promise<CloudProjectPlanMutateResult> {
    return this.run(() => this.requireCloudBridge().mutatePlan(input))
  }

  /**
   * Transition an active local project session and any delegated seats into multi-member collaboration.
   * @param input - Target workspace identity, session identity, and optional mode/reason.
   * @returns Transition receipt with new monotonic epoch and cancelled agent count.
   */
  @Remote
  transitionSessionToCollaboration(input: {
    readonly workspaceId: string
    readonly sessionId: string
    readonly targetMode?: 'collaborative' | 'cloud_project'
    readonly reason?: string
  }): Promise<ProjectSessionCollaborationTransitionResult> {
    return this.run(() => this.provider.transitionSessionToCollaboration({
      workspaceId: WorkspaceId(input.workspaceId),
      sessionId: brandString<SessionId>(input.sessionId),
      ...(input.targetMode !== undefined ? { targetMode: input.targetMode } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    }))
  }

  /**
   * Inspect live credential task-scope status for a workspace-bound Desktop session.
   * @param input - Target workspace identity and session identity.
   * @returns Current credential scope status or null.
   */
  @Remote
  getSessionCredentialStatus(input: {
    readonly workspaceId: string
    readonly sessionId: string
  }): Promise<ProjectSessionCredentialStatus | null> {
    return this.run(() => this.provider.getSessionCredentialStatus({
      workspaceId: WorkspaceId(input.workspaceId),
      sessionId: brandString<SessionId>(input.sessionId),
    }))
  }

  /**
   * List locally recorded downloaded cloud continuations from `_meta/cloud-disclosure.sqlite`
   * with live modification state and SHA-256 digest for unambiguous Desktop single-file re-upload.
   * Never scans arbitrary directories or reads paths outside recorded downloads.
   * @returns Recorded downloaded continuation entries ordered by most recent download first.
   */
  @Remote
  listDownloadedCloudContinuations(): Promise<readonly CloudDownloadedContinuationView[]> {
    return this.run(() => this.provider.listDownloadedCloudContinuations())
  }

  /**
   * Upload an immutable asset into a joined cloud project vault via resumable chunked transfer.
   * Enforces live Desktop personal-credential taint, unchanged narrow-audience preservation,
   * unambiguous recorded continuation resolution, and locally modified continuation evidence
   * BEFORE transfer.
   * @param input - Payload or verified recorded continuation path, expected base digest, and operation ID.
   * @returns Committed vault asset record and idempotent replay flag.
   */
  @Remote
  uploadCloudAsset(input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      const sourceWorkspaceId = input.sourceWorkspaceId !== undefined
        ? WorkspaceId(input.sourceWorkspaceId)
        : undefined
      let contentSha256: string
      let resolvedContentBase64 = input.contentBase64
      let exactContinuation: PersistedDownloadedCloudAsset | undefined

      if (input.expectedContinuationDigest !== undefined) {
        if (input.sourceLocalPath === undefined || !isAbsolute(input.sourceLocalPath)) {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            'Recorded continuation upload requires an exact absolute recorded download path',
            { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' },
          )
        }
        const resolved = this.provider.resolveDownloadedCloudAssetByPath(input.sourceLocalPath)
        if (resolved.kind !== 'found') {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            resolved.kind === 'indirect_path'
              ? 'Recorded continuation path must be a direct non-symlink path without traversal'
              : 'Requested continuation path is not a recorded downloaded cloud asset',
            { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' },
          )
        }
        const targetExt = extname(input.relativePath.trim()).toLowerCase()
        const sourceExt = extname(resolved.record.canonicalPath).toLowerCase()
        if (targetExt !== sourceExt) {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            `Target path extension '${targetExt || '(none)'}' must match recorded continuation '${sourceExt}'`,
            { code: 'UNSUPPORTED_ASSET_TYPE' },
          )
        }
        const readResult = await this.provider.readVerifiedRecordedContinuation(resolved.record)
        if (!readResult.ok) {
          const errorCode = readResult.liveState === 'too_large'
            ? 'UPLOAD_SIZE_EXCEEDED'
            : readResult.liveState === 'invalid_type'
              ? 'UNSUPPORTED_ASSET_TYPE'
              : 'CONTINUATION_SOURCE_UNVERIFIABLE'
          throw new RemoteError('desktopProjectWorkspace/failed', readResult.reason, { code: errorCode })
        }
        if (readResult.sha256 !== input.expectedContinuationDigest.toLowerCase()) {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            'Recorded downloaded file changed on disk since preview; re-select before uploading',
            {
              code: 'CONTINUATION_DIGEST_CHANGED',
              expectedDigest: input.expectedContinuationDigest.toLowerCase(),
              externalDigest: readResult.sha256,
            },
          )
        }
        if (input.contentBase64.length > 0) {
          const suppliedBytes = Buffer.from(input.contentBase64, 'base64')
          const suppliedSha = createHash('sha256').update(suppliedBytes).digest('hex')
          if (suppliedSha !== readResult.sha256) {
            throw new RemoteError(
              'desktopProjectWorkspace/failed',
              'Supplied bytes do not match the recorded continuation file on disk',
              {
                code: 'CONTINUATION_DIGEST_CHANGED',
                expectedDigest: readResult.sha256,
                externalDigest: suppliedSha,
              },
            )
          }
        }
        contentSha256 = readResult.sha256
        resolvedContentBase64 = readResult.bytes.toString('base64')
        exactContinuation = resolved.record
      } else {
        const decodedBytes = Buffer.from(input.contentBase64, 'base64')
        contentSha256 = createHash('sha256').update(decodedBytes).digest('hex')
        if (input.sourceLocalPath !== undefined) {
          const resolved = this.provider.resolveDownloadedCloudAssetByPath(input.sourceLocalPath, sourceWorkspaceId)
          if (resolved.kind === 'unresolvable_relative') {
            throw new RemoteError(
              'desktopProjectWorkspace/failed',
              'Relative sourceLocalPath requires a registered sourceWorkspaceId to verify continuation origin',
              { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' },
            )
          }
          if (resolved.kind === 'indirect_path') {
            throw new RemoteError(
              'desktopProjectWorkspace/failed',
              'Continuation sourceLocalPath must be a direct non-symlink path inside the workspace',
              { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' },
            )
          }
          if (resolved.kind === 'found') {
            exactContinuation = resolved.record
          }
        }
      }

      const evidence = await this.provider.inspectLocalDisclosureEvidence({
        ...(sourceWorkspaceId !== undefined ? { workspaceId: sourceWorkspaceId } : {}),
        files: [{ relativePath: input.sourceLocalPath ?? '', sha256: contentSha256 }],
      })
      const digestMatches = this.provider.findDownloadedCloudAssetsByDigest(contentSha256)

      // Browser <input type="file"> only exposes a bare File.name, never a canonical path.
      // When no unambiguous sourceLocalPath was supplied and bytes do not match an unchanged
      // recorded digest, any basename collision with recorded downloads is unverifiable and
      // MUST fail closed before transfer so nested or ambiguous continuations cannot bypass review.
      if (input.sourceLocalPath === undefined && input.sourceFileName !== undefined) {
        const nameMatches = this.provider.findDownloadedCloudAssetsByFileName(input.sourceFileName)
        if (digestMatches.length === 0 && nameMatches.length > 0) {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            `Cannot verify local origin for '${basename(input.sourceFileName)}' because ${nameMatches.length} recorded downloaded cloud asset(s) share that filename; select the exact recorded continuation source before uploading`,
            { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' },
          )
        }
      }

      const mod = evidence.modifiedContinuationFiles[0]
      const isPersonal = evidence.workspacePersonalCredentialTainted
        || input.disclosure?.containsPersonalConnectorOutput === true
        || input.disclosure?.origin === 'personal_connector'
      const isModifiedContinuation = mod !== undefined
        || input.disclosure?.locallyModifiedContinuation === true
        || (exactContinuation !== undefined && exactContinuation.downloadedDigest.toLowerCase() !== contentSha256)
      const collectedSourceOrigins: CloudDisclosureSourceOrigin[] = [
        ...(input.disclosure?.sourceOrigins ?? []),
        ...(exactContinuation !== undefined
          ? [{ projectCode: exactContinuation.projectCode, audienceScope: exactContinuation.sourceAudienceScope }]
          : [
            ...(evidence.matchedContinuationFiles ?? []).map(item => ({
              projectCode: item.sourceProjectCode,
              audienceScope: item.sourceAudienceScope,
            })),
            ...digestMatches.map(item => ({
              projectCode: item.projectCode,
              audienceScope: item.sourceAudienceScope,
            })),
          ]),
        ...evidence.modifiedContinuationFiles.map(item => ({
          projectCode: item.sourceProjectCode,
          audienceScope: item.sourceAudienceScope,
        })),
      ]
      const mergedSourceOrigins = mergeCloudSourceOrigins(collectedSourceOrigins)
      const effectiveSourceScope = narrowestAudienceScope(
        input.disclosure?.sourceAudienceScope,
        mod?.sourceAudienceScope,
        exactContinuation !== undefined ? exactContinuation.sourceAudienceScope : evidence.restrictedSourceAudienceScope,
        ...mergedSourceOrigins.map(item => item.audienceScope),
      )
      const sourceDigests = [...new Set([
        ...(input.disclosure?.sourceDigests ?? []),
        ...(exactContinuation !== undefined ? [exactContinuation.downloadedDigest] : []),
        ...evidence.modifiedContinuationFiles.map(item => item.downloadedDigest),
        ...digestMatches.map(item => item.downloadedDigest),
      ])]
      const hasRecordedContinuation = exactContinuation !== undefined
        || digestMatches.length > 0
        || mergedSourceOrigins.length > 0
        || evidence.restrictedSourceAudienceScope !== undefined

      const mergedDisclosure: CloudProjectDisclosureEvidence = isPersonal
        ? {
          ...input.disclosure,
          origin: 'personal_connector',
          containsPersonalConnectorOutput: true,
        }
        : isModifiedContinuation
          ? {
            ...input.disclosure,
            origin: 'continuation_artifact',
            locallyModifiedContinuation: true,
            ...(effectiveSourceScope !== undefined ? { sourceAudienceScope: effectiveSourceScope } : {}),
            ...(mergedSourceOrigins.length > 0 ? { sourceOrigins: mergedSourceOrigins } : {}),
            ...(sourceDigests.length > 0 ? { sourceDigests } : {}),
          }
          : hasRecordedContinuation
            ? {
              ...input.disclosure,
              origin: input.disclosure?.origin ?? 'continuation_artifact',
              ...(effectiveSourceScope !== undefined ? { sourceAudienceScope: effectiveSourceScope } : {}),
              ...(mergedSourceOrigins.length > 0 ? { sourceOrigins: mergedSourceOrigins } : {}),
              ...(sourceDigests.length > 0 ? { sourceDigests } : {}),
            }
            : { ...input.disclosure }

      return bridge.uploadAsset({
        ...input,
        contentBase64: resolvedContentBase64,
        ...(Object.keys(mergedDisclosure).length > 0 ? { disclosure: mergedDisclosure } : {}),
      })
    })
  }

  /**
   * Download an immutable cloud vault asset on demand into a local directory with SHA-256 verification.
   * Records downloaded continuation metadata locally so subsequent local edits require renewed review.
   * @param input - Project code, relative path, destination directory, and optional expected digest.
   * @returns Verified local path, digest, and byte length.
   */
  @Remote
  downloadCloudAssetToLocal(input: CloudProjectAssetDownloadInput): Promise<CloudProjectAssetDownloadResult> {
    return this.run(async () => {
      const result = await this.requireCloudBridge().downloadAssetToLocal(input)
      this.provider.recordDownloadedCloudAsset(result.localPath, {
        projectCode: input.projectCode,
        relativePath: input.relativePath,
        downloadedDigest: result.digest,
        sourceAudienceScope: result.sourceAudienceScope ?? 'project_members',
      })
      return result
    })
  }

  /**
   * Remove an asset from a cloud project vault and invalidate its KB derivatives.
   * @param input - Project code, relative path, and optional reason.
   * @returns Updated removed asset record.
   */
  @Remote
  removeCloudAsset(input: CloudProjectAssetRemoveInput): Promise<CloudProjectAssetItemView> {
    return this.run(() => this.requireCloudBridge().removeAsset(input))
  }

  /**
   * Search a joined cloud project's confined headless knowledge base using explicit `raw` or `all` layers.
   * @param input - Project code, search query, explicit layer, and limit.
   * @returns Source-verified retrieval hits and denied unverified/removed counts.
   */
  @Remote
  retrieveCloudKb(input: CloudProjectKbRetrieveInput): Promise<CloudProjectKbRetrieveView> {
    return this.run(() => this.requireCloudBridge().retrieveKb(input))
  }

  /**
   * Read one verified source document or passage from a joined cloud project's knowledge base.
   * @param input - Project code, raw path or passage ID, and maxChars.
   * @returns Source-verified excerpt and digest.
   */
  @Remote
  readCloudKb(input: CloudProjectKbReadInput): Promise<CloudProjectKbReadView> {
    return this.run(() => this.requireCloudBridge().readKb(input))
  }

  /**
   * Admit an idempotent content-bound private cloud assignment to a published employee or qualified standing team.
   * @param input - Assignment parameters, target identity, prompt, and optional pinned vault digests.
   * @returns Admitted assignment record and idempotent replay flag.
   */
  @Remote
  submitCloudAssignment(input: CloudProjectAssignmentSubmitInput): Promise<CloudProjectAssignmentSubmitResult> {
    return this.run(() => this.requireCloudBridge().submitAssignment(input))
  }

  /**
   * Cancel one owner-scoped private cloud project assignment.
   * @param input - Project code, assignment ID, and optional reason.
   * @returns Updated cancelled assignment record.
   */
  @Remote
  cancelCloudAssignment(input: CloudProjectAssignmentCancelInput): Promise<CloudProjectAssignmentView> {
    return this.run(() => this.requireCloudBridge().cancelAssignment(input))
  }

  /**
   * Preview redacted handoff deliverables, citations, and exact digest before confirmation.
   * Blocks personal-connector tainted workspaces and snippets locally before any network transmission.
   * @param input - Handoff source, destination, summary, deliverables, and citations.
   * @returns Redacted preview, redaction count, and bound SHA-256 digest.
   */
  @Remote
  previewCloudHandoff(input: CloudProjectHandoffInput): Promise<CloudProjectHandoffPreviewView> {
    return this.run(async () => {
      if (input.sourceWorkspaceId !== undefined) {
        const evidence = await this.provider.inspectLocalDisclosureEvidence({
          workspaceId: WorkspaceId(input.sourceWorkspaceId),
        })
        if (evidence.workspacePersonalCredentialTainted) {
          throw new RemoteError(
            'desktopProjectWorkspace/failed',
            'Workspace has personal-connector credential taint and cannot cross handoff_export',
            { code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' },
          )
        }
      }
      const hasExplicitRelease = (input.explicitReleaseApprovalId !== undefined && input.explicitReleaseApprovalId.trim().length > 0)
        || (input.explicitReleaseApprovalIds ?? []).some(id => id.trim().length > 0)
      if (!hasExplicitRelease) {
        const rank: Record<CloudAudienceScope, number> = { narrow: 1, project_members: 2, organization_wide: 3 }
        for (const item of input.deliverables) {
          const digestMatches = this.provider.findDownloadedCloudAssetsByDigest(item.sha256)
          const sameSourceActive = digestMatches.some(
            m => m.projectCode === input.sourceProjectCode && rank[m.sourceAudienceScope] >= rank[input.destinationAudienceScope],
          )
          for (const match of digestMatches) {
            if (
              !sameSourceActive
              && match.projectCode !== input.sourceProjectCode
              && match.projectCode !== input.destinationProjectCode
              && match.sourceAudienceScope !== 'organization_wide'
            ) {
              throw new RemoteError(
                'desktopProjectWorkspace/failed',
                `Deliverable '${item.relativePath}' matches restricted '${match.sourceAudienceScope}' content from project '${match.projectCode}' and requires an active source-project manager explicit release`,
                { code: 'AUDIENCE_ESCALATION_BLOCKED' },
              )
            }
          }
        }
      }
      return this.requireCloudBridge().previewHandoff(input)
    })
  }

  /**
   * Submit a confirmed digest-bound handoff package for designated project manager review.
   * @param input - Handoff payload bound to `expectedHandoffDigest`.
   * @returns Persisted handoff package awaiting manager review.
   */
  @Remote
  submitCloudHandoff(input: CloudProjectHandoffSubmitInput): Promise<CloudProjectHandoffPackageView> {
    return this.run(() => this.requireCloudBridge().submitHandoff(input))
  }

  /**
   * Cancel a pending handoff package.
   * @param input - Handoff ID and optional reason.
   * @returns Cancelled handoff package.
   */
  @Remote
  cancelCloudHandoff(input: CloudProjectHandoffCancelInput): Promise<CloudProjectHandoffPackageView> {
    return this.run(() => this.requireCloudBridge().cancelHandoff(input))
  }

  /**
   * Read an approved and delivered handoff export after live recipient and source reauthorization.
   * @param input - Target handoff identifier.
   * @returns Authorized immutable handoff export package.
   */
  @Remote
  readCloudHandoff(input: { readonly handoffId: string }): Promise<CloudProjectHandoffPackageView> {
    return this.run(() => this.requireCloudBridge().readHandoff(input.handoffId))
  }

  /**
   * Request a renewed disclosure or explicit audience release review through the single manager
   * review inbox (`CloudProjectPublicationService`).
   * @param input - Project code, exact 64-hex SHA-256 content digest, target audience scope, and optional context.
   * @returns Pending disclosure review record and linked single-inbox publication ID.
   */
  @Remote
  requestCloudDisclosureReview(
    input: CloudProjectDisclosureReviewRequestInput,
  ): Promise<CloudProjectDisclosureReviewRequestResult> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.requestDisclosureReview === undefined) {
        throw new RemoteError(
          'desktopProjectWorkspace/failed',
          'Renewed disclosure review is unavailable on the active cloud project bridge',
          { code: 'CLOUD_PROJECT_DISCLOSURE_UNAVAILABLE' },
        )
      }
      return bridge.requestDisclosureReview(input)
    })
  }

  /**
   * Cancel a pending renewed disclosure review request as the requester or designated project manager.
   * @param input - Approval identifier and optional reason.
   * @returns Cancelled disclosure review record.
   */
  @Remote
  cancelCloudDisclosureReview(
    input: CloudProjectDisclosureCancelInput,
  ): Promise<CloudProjectDisclosureApprovalView> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.cancelDisclosureReview === undefined) {
        throw new RemoteError(
          'desktopProjectWorkspace/failed',
          'Renewed disclosure review is unavailable on the active cloud project bridge',
          { code: 'CLOUD_PROJECT_DISCLOSURE_UNAVAILABLE' },
        )
      }
      return bridge.cancelDisclosureReview(input)
    })
  }

  /**
   * List renewed disclosure review requests and active approvals visible to the member on a project.
   * @param input - Project code filter.
   * @returns Visible renewed disclosure review records ordered newest-first.
   */
  @Remote
  listCloudDisclosureApprovals(
    input: { readonly projectCode: string },
  ): Promise<readonly CloudProjectDisclosureApprovalView[]> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.listDisclosureApprovals === undefined) return []
      return bridge.listDisclosureApprovals(input.projectCode)
    })
  }

  /**
   * List project-owned schedules, execution history, dedicated agent identity ACL/lifecycle,
   * and host-configured tenant ceilings visible to an authorized member on a joined project.
   * @param input - Target project code.
   * @returns Project schedules overview.
   */
  @Remote
  listCloudProjectSchedules(
    input: { readonly projectCode: string },
  ): Promise<CloudProjectSchedulesOverview> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.listProjectSchedules === undefined) {
        throw new RemoteError(
          'desktopProjectWorkspace/failed',
          'Project schedules are unavailable on the active cloud project bridge',
          { code: 'CLOUD_PROJECT_SCHEDULES_UNAVAILABLE' },
        )
      }
      return bridge.listProjectSchedules(input.projectCode)
    })
  }

  /**
   * List execution and delivery occurrence history for a project's schedules.
   * @param input - Project code and optional schedule rule UUID filter.
   * @returns Ordered project schedule occurrence history.
   */
  @Remote
  listCloudProjectScheduleOccurrences(
    input: { readonly projectCode: string; readonly scheduleRuleId?: string | undefined },
  ): Promise<readonly CloudProjectScheduleOccurrenceView[]> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.listProjectScheduleOccurrences === undefined) return []
      return bridge.listProjectScheduleOccurrences(input)
    })
  }

  /**
   * Prepare pinned TLS metadata and a single-use Ed25519 `actionProof` for a designated
   * project manager mutating a project schedule via OS-native confirmation.
   * @param input - Project code, exact schedule action, and canonical payload.
   * @returns Native confirmation broker context (never exposes raw device bearer tokens or private keys).
   */
  @Remote
  prepareCloudProjectScheduleBroker(input: {
    readonly projectCode: string
    readonly action: CloudProjectScheduleActionKind
    readonly payload: CloudJsonObject
  }): Promise<CloudProjectScheduleBrokerPrepared> {
    return this.run(async () => {
      const bridge = this.requireCloudBridge()
      if (bridge.prepareProjectScheduleBroker === undefined) {
        throw new RemoteError(
          'desktopProjectWorkspace/failed',
          'Native confirmation broker preparation for project schedules is unavailable',
          { code: 'CLOUD_PROJECT_SCHEDULES_UNAVAILABLE' },
        )
      }
      return bridge.prepareProjectScheduleBroker(input)
    })
  }
}

function mergeCloudSourceOrigins(
  origins: readonly CloudDisclosureSourceOrigin[],
): readonly CloudDisclosureSourceOrigin[] {
  const rank: Record<CloudAudienceScope, number> = {
    narrow: 1,
    project_members: 2,
    organization_wide: 3,
  }
  const byProject = new Map<string, CloudAudienceScope>()
  for (const item of origins) {
    const code = item.projectCode.trim()
    if (code.length === 0) continue
    const existing = byProject.get(code)
    if (existing === undefined || rank[item.audienceScope] < rank[existing]) {
      byProject.set(code, item.audienceScope)
    }
  }
  return [...byProject.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectCode, audienceScope]) => ({ projectCode, audienceScope }))
}

function hasIndirectSymlinkSegment(candidatePath: string): boolean {
  let current = resolve(candidatePath)
  while (true) {
    const isDarwinSystemRootAlias = process.platform === 'darwin'
      && (current === '/var' || current === '/tmp' || current === '/etc')
    if (!isDarwinSystemRootAlias) {
      try {
        if (lstatSync(current).isSymbolicLink()) return true
      } catch (error: unknown) {
        // Missing leaves are handled by recorded lookup; keep checking existing parent segments.
        void error
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

function safeRealpathSyncLocal(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  try {
    return realpathSync(path)
  } catch (error: unknown) {
    // Unreadable or absent paths cannot match a live workspace.
    void error
    return undefined
  }
}

function resolveSync<T>(fn: () => T): Promise<T> {
  return Promise.resolve().then(fn)
}

/**
 * Service Definition for the `ctx.projectWorkspaces` capability seam:
 * workspace-keyed declarative project bundles, transactional Plan boards,
 * opt-in path-safe `PROJECT_PLAN.md` export/reconciliation, canonical `@`
 * mention resolution, and immutable session inheritance.
 * @module @deepseek-ai/dsh-experimental-project-workspace
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type {
  CloudProjectHubBridge,
  LocalDisclosureEvidence,
  ProjectActivityEntry,
  ProjectBundle,
  ProjectCredentialBinding,
  ProjectMentionKind,
  ProjectPlanBoard,
  ProjectPlanCard,
  ProjectPlanCardId,
  ProjectPlanExportResult,
  ProjectPlanPriority,
  ProjectPlanStatus,
  ProjectProjectionAudience,
  ProjectSessionCollaborationTransitionResult,
  ProjectSessionCredentialStatus,
  ProjectSessionSummary,
  ProjectSnapshot,
  ProjectWorkspaceErrorCode,
  ResolvedProjectMention,
  SubmitProjectComposerResult,
} from './types.ts'

export type * from './types.ts'
export { ProjectActivityId, ProjectPlanCardId } from './ids.ts'
export {
  CANONICAL_MENTION_PREFIXES,
  KNOWLEDGE_LIBRARY_ASSET_PREFIX,
  LOCALIZED_MENTION_PREFIXES_ZH,
  PROJECT_MENTION_ALIASES,
  WORKSPACE_FILE_ASSET_PREFIX,
  canonicalizeMentionToken,
  formatLocalizedMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  formatWorkspaceFileAssetTarget,
  parseProjectMentions,
  resolveMentionAlias,
} from './mentions.ts'
export {
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
} from './session.ts'

/** Typed failure thrown by the Project Workspace capability seam. */
export class ProjectWorkspaceError extends Error {
  /**
   * @param code - Closed failure code.
   * @param message - Human-readable error message.
   * @param details - Optional structured conflict or diagnostic details.
   */
  constructor(
    readonly code: ProjectWorkspaceErrorCode,
    message: string,
    readonly details: {
      readonly expectedRevision?: number
      readonly actualRevision?: number
      readonly expectedDigest?: string | null
      readonly externalDigest?: string
      readonly path?: string
    } = {},
  ) {
    super(message)
    this.name = 'ProjectWorkspaceError'
  }
}

/** Request to update a workspace's declarative project bundle with optimistic concurrency. */
export interface UpdateProjectBundleRequest {
  readonly workspaceId: WorkspaceId
  readonly expectedRevision: number
  readonly instructions?: string
  readonly knowledgeLibraryIds?: readonly string[]
  readonly standingTeamId?: string | null
  readonly skillNames?: readonly string[]
  readonly credentialRefs?: readonly {
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
    /** Must be explicitly true when binding a local credential reference not yet confirmed for this project. */
    readonly confirmLocalUser?: boolean
  }[]
  readonly planExportEnabled?: boolean
}

/** Request to create one transactional Plan card. */
export interface CreateProjectPlanCardRequest {
  readonly workspaceId: WorkspaceId
  readonly expectedRevision: number
  readonly title: string
  readonly description?: string
  readonly status?: ProjectPlanStatus
  readonly priority?: ProjectPlanPriority
  readonly assigneeKind?: 'unassigned' | 'member' | 'team'
  readonly assigneeId?: string | null
  readonly assigneeLabel?: string | null
  readonly linkedSessionId?: SessionId
  readonly isPrivate?: boolean
  readonly actor?: string
}

/** Request to update one transactional Plan card with optimistic concurrency. */
export interface UpdateProjectPlanCardRequest {
  readonly workspaceId: WorkspaceId
  readonly cardId: ProjectPlanCardId
  readonly expectedRevision: number
  readonly title?: string
  readonly description?: string
  readonly status?: ProjectPlanStatus
  readonly priority?: ProjectPlanPriority
  readonly assigneeKind?: 'unassigned' | 'member' | 'team'
  readonly assigneeId?: string | null
  readonly assigneeLabel?: string | null
  readonly linkedSessionId?: SessionId | null
  readonly isPrivate?: boolean
  readonly actor?: string
}

/** Request to move a Plan card across columns or positions. */
export interface MoveProjectPlanCardRequest {
  readonly workspaceId: WorkspaceId
  readonly cardId: ProjectPlanCardId
  readonly expectedRevision: number
  readonly status: ProjectPlanStatus
  readonly position?: number
  readonly actor?: string
}

/** Request to delete a Plan card with optimistic concurrency. */
export interface DeleteProjectPlanCardRequest {
  readonly workspaceId: WorkspaceId
  readonly cardId: ProjectPlanCardId
  readonly expectedRevision: number
  readonly actor?: string
}

/** Request to create or submit to a project session via the persistent composer. */
export interface SubmitProjectComposerRequest {
  readonly workspaceId: WorkspaceId
  /** Omit to create a fresh project session inheriting the immutable bundle. */
  readonly sessionId?: SessionId
  readonly prompt: string
  readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[]
  readonly isPrivate?: boolean
  readonly title?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    projectWorkspaces: ProjectWorkspaceService
  }
}

/**
 * Abstract Service Definition for `ctx.projectWorkspaces`. Subclass, implement
 * storage and runtime integration, and mount the provider plugin.
 */
export abstract class ProjectWorkspaceService extends Service {
  private cloudBridge: CloudProjectHubBridge | undefined

  /**
   * @param ctx - Host context that registers `ctx.projectWorkspaces`.
   */
  constructor(ctx: Context) {
    super(ctx, 'projectWorkspaces')
  }

  /**
   * Register the enrolled-device Cloud Project Hub bridge on this Host context.
   * Returns a disposer suitable for `ctx.effect()`.
   * @param bridge - Enrolled-device HTTPS Cloud Project Hub bridge implementation.
   * @returns Disposer restoring the offline-only state.
   */
  registerCloudBridge(bridge: CloudProjectHubBridge): () => void {
    this.cloudBridge = bridge
    return () => {
      if (this.cloudBridge === bridge) {
        this.cloudBridge = undefined
      }
    }
  }

  /**
   * Return the active Cloud Project Hub bridge when enrolled, or undefined in offline mode.
   * @returns Active cloud bridge or undefined.
   */
  getCloudBridge(): CloudProjectHubBridge | undefined {
    return this.cloudBridge
  }

  /**
   * Transition an active local project session (and any delegated subagent or team seats)
   * from private single-user mode into multi-member collaboration: invalidates personal
   * credentials ahead of resolution, aborts in-flight calls and seats, and contains late results.
   *
   * @param request - Target workspace identity, session identity, and optional transition mode/reason.
   * @returns Transition receipt with new monotonic epoch and cancelled agent count.
   */
  transitionSessionToCollaboration(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId: SessionId
    readonly targetMode?: 'collaborative' | 'cloud_project' | undefined
    readonly reason?: string | undefined
  }): Promise<ProjectSessionCollaborationTransitionResult> {
    void request
    return Promise.reject(new ProjectWorkspaceError('INVALID_INPUT', 'Session collaboration transition is not supported by this provider'))
  }

  /**
   * Inspect live Desktop credential taint and downloaded-continuation modification evidence for
   * a workspace or selected files before they cross any upload, attachment, publication, or handoff route.
   *
   * @param request - Target workspace identity or workspace root path, plus optional files to inspect.
   * @returns Local Desktop disclosure evidence.
   */
  inspectLocalDisclosureEvidence(request: {
    readonly workspaceId?: WorkspaceId | undefined
    readonly workspacePath?: string | undefined
    readonly files?: readonly { readonly relativePath: string; readonly sha256: string }[] | undefined
  }): Promise<LocalDisclosureEvidence> {
    void request
    return Promise.resolve({
      workspacePersonalCredentialTainted: false,
      modifiedContinuationFiles: [],
    })
  }

  /**
   * Inspect live credential task-scope status for a workspace-bound Desktop session.
   *
   * @param request - Target workspace identity and session identity.
   * @returns Current credential task-scope status, or null when no scope is active.
   */
  getSessionCredentialStatus(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId: SessionId
  }): Promise<ProjectSessionCredentialStatus | null> {
    void request
    return Promise.resolve(null)
  }

  /**
   * Durably record a downloaded cloud vault or continuation artifact digest so local modifications
   * require renewed publication review even after a Desktop restart.
   *
   * @param localPath - Absolute local destination path of the downloaded cloud asset.
   * @param record - Cloud project, relative path, downloaded SHA-256 digest, and source audience scope.
   */
  recordDownloadedCloudAsset(
    localPath: string,
    record: {
      readonly projectCode: string
      readonly relativePath: string
      readonly downloadedDigest: string
      readonly sourceAudienceScope: 'narrow' | 'project_members' | 'organization_wide'
    },
  ): void {
    void localPath
    void record
  }

  /**
   * Resolve and return the declarative project bundle for a registered `WorkspaceId`.
   * @param workspaceId - Registered workspace identifier.
   * @returns Current project bundle.
   */
  abstract getBundle(workspaceId: WorkspaceId): Promise<ProjectBundle>

  /**
   * Update a project bundle transactionally under `expectedRevision`.
   * Rejects unapproved local credential references unless explicitly confirmed.
   * @param request - Bundle updates and expected revision.
   * @returns Updated project bundle.
   */
  abstract updateBundle(request: UpdateProjectBundleRequest): Promise<ProjectBundle>

  /**
   * Explicitly confirm a local `CredentialRef` or `CredentialKey` for a project.
   * @param request - Workspace and credential reference identity.
   * @returns Recorded non-secret confirmation metadata.
   */
  abstract confirmCredentialBinding(request: {
    readonly workspaceId: WorkspaceId
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
  }): Promise<ProjectCredentialBinding>

  /**
   * Build a shareable project snapshot with credentials, permission grants,
   * and private task/card metadata strictly stripped.
   * @param workspaceId - Registered workspace identifier.
   * @returns Sanitized project snapshot.
   */
  abstract exportSnapshot(workspaceId: WorkspaceId): Promise<ProjectSnapshot>

  /**
   * Query the transactional Plan board for one audience (`shared` excludes
   * private cards and private task links).
   * @param request - Workspace id and target projection audience.
   * @returns Current Plan board snapshot.
   */
  abstract queryPlan(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
    readonly status?: ProjectPlanStatus
  }): Promise<ProjectPlanBoard>

  /**
   * Create a Plan card transactionally under `expectedRevision`.
   * @param request - Card fields and expected board revision.
   * @returns Created card and updated board revision.
   */
  abstract createPlanCard(request: CreateProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }>

  /**
   * Update a Plan card transactionally under `expectedRevision`.
   * @param request - Updated fields and expected card revision.
   * @returns Updated card and board revision.
   */
  abstract updatePlanCard(request: UpdateProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }>

  /**
   * Move a Plan card across status columns or positions under `expectedRevision`.
   * @param request - Move parameters and expected board revision.
   * @returns Moved card and updated board revision.
   */
  abstract movePlanCard(request: MoveProjectPlanCardRequest): Promise<{
    readonly card: ProjectPlanCard
    readonly boardRevision: number
  }>

  /**
   * Delete a Plan card transactionally under `expectedRevision`.
   * @param request - Target card id and expected board revision.
   * @returns Updated board revision.
   */
  abstract deletePlanCard(request: DeleteProjectPlanCardRequest): Promise<{
    readonly boardRevision: number
  }>

  /**
   * Export or reconcile opt-in path-safe `PROJECT_PLAN.md` inside the workspace.
   * Rejects symlinks, escapes, disabled exports, and unacknowledged external edits.
   * @param request - Workspace id and reconciliation mode.
   * @returns Export/reconciliation outcome.
   */
  abstract exportPlanMarkdown(request: {
    readonly workspaceId: WorkspaceId
    readonly mode?: 'safe' | 'reconcile' | 'overwrite'
  }): Promise<ProjectPlanExportResult>

  /**
   * List chronological project Activity entries for the requested audience.
   * @param request - Workspace id, audience, and optional limit.
   * @returns Ordered activity entries.
   */
  abstract listActivity(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
    readonly limit?: number
  }): Promise<readonly ProjectActivityEntry[]>

  /**
   * List project-bound sessions for the requested audience (private titles and
   * links never leak to `'shared'` projections).
   * @param request - Workspace id and audience.
   * @returns Project session summaries.
   */
  abstract listProjectSessions(request: {
    readonly workspaceId: WorkspaceId
    readonly audience?: ProjectProjectionAudience
  }): Promise<readonly ProjectSessionSummary[]>

  /**
   * Resolve canonical `@asset`, `@todo`, `@expert`, and `@skill` mentions
   * against live project sources into exact model-visible text blocks.
   * @param request - Workspace id and raw composer text plus optional explicit mentions.
   * @returns Resolved canonical mentions with exact entity content.
   */
  abstract resolveMentions(request: {
    readonly workspaceId: WorkspaceId
    readonly text: string
    readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[]
    readonly audience?: ProjectProjectionAudience
  }): Promise<readonly ResolvedProjectMention[]>

  /**
   * Create a new session inheriting the immutable resolved project bundle, or
   * submit to an existing project session, logging required `project/session-bound`
   * and `project/mentions` events with exact model-visible content.
   * @param request - Composer submission request.
   * @returns Session identity, immutable binding, and resolved mentions.
   */
  abstract submitComposer(request: SubmitProjectComposerRequest): Promise<SubmitProjectComposerResult>
}

export default ProjectWorkspaceService

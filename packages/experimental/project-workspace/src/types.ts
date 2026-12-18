/**
 * Pure browser-safe types and SessionEventMap / SessionProjectionMap
 * declarations for the Project Workspace capability seam.
 * @module @deepseek-ai/dsh-experimental-project-workspace/types
 */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** Stable identifier of one transactional project Plan card. */
export type ProjectPlanCardId = Branded<'ProjectPlanCardId'>

/**
 * Brand a raw string as a {@link ProjectPlanCardId}.
 * @param id - Raw plan card identifier.
 * @returns Branded card identifier.
 */
export function ProjectPlanCardId(id: string): ProjectPlanCardId {
  return brandString<ProjectPlanCardId>(id)
}

/** Stable identifier of one project Activity entry. */
export type ProjectActivityId = Branded<'ProjectActivityId'>

/**
 * Brand a raw string as a {@link ProjectActivityId}.
 * @param id - Raw activity entry identifier.
 * @returns Branded activity identifier.
 */
export function ProjectActivityId(id: string): ProjectActivityId {
  return brandString<ProjectActivityId>(id)
}

/** Workflow columns shared by Table and Kanban Plan views. */
export type ProjectPlanStatus = 'todo' | 'in_progress' | 'review' | 'done'

/** Priority levels for project Plan cards. */
export type ProjectPlanPriority = 'low' | 'medium' | 'high'

/** Projection visibility audience separating private owner details from shared projections. */
export type ProjectProjectionAudience = 'shared' | 'local-owner'

/** Canonical entity categories supported by the persistent cross-view `@` composer. */
export type ProjectMentionKind = 'asset' | 'todo' | 'expert' | 'skill'

/** One confirmed, non-secret credential reference declared on a project bundle. */
export interface ProjectCredentialBinding {
  /** Whether the identifier names an env-var `CredentialRef` or a scoped `CredentialKey`. */
  readonly kind: 'ref' | 'key'
  /** Reference name or `<scope>/<id>` key; never a secret value. */
  readonly identifier: string
  /** Optional display label for project configuration UI. */
  readonly label?: string
  /** Epoch milliseconds when the local user explicitly confirmed this local reference. */
  readonly confirmedAt: number
}

/** One ordered Ask Knowledge library reference bound on a project or session. */
export interface ProjectKnowledgeLibraryRef {
  readonly libraryId: string
  readonly displayName: string
}

/** One resolved skill with its exact body frozen into a session binding. */
export interface ProjectResolvedSkill {
  readonly name: string
  readonly description?: string
  readonly body: string
}

/** Declarative local project configuration keyed by durable `WorkspaceId`. */
export interface ProjectBundle {
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly workspacePath: string
  readonly revision: number
  readonly instructions: string
  readonly knowledgeLibraryIds: readonly string[]
  readonly standingTeamId: string | null
  readonly skillNames: readonly string[]
  readonly credentialRefs: readonly ProjectCredentialBinding[]
  readonly planExportEnabled: boolean
  readonly planExportDigest: string | null
  readonly planExportRevision: number
  readonly updatedAt: number
}

/**
 * Shareable project snapshot omitting credentials, permission grants, and
 * private task/card metadata.
 */
export interface ProjectSnapshot {
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly revision: number
  readonly instructions: string
  readonly knowledgeLibraryIds: readonly string[]
  readonly standingTeamId: string | null
  readonly skillNames: readonly string[]
  readonly planCards: readonly ProjectPlanCard[]
}

/** One transactional Plan card stored independently of session-owned team boards. */
export interface ProjectPlanCard {
  readonly cardId: ProjectPlanCardId
  readonly workspaceId: WorkspaceId
  readonly revision: number
  readonly title: string
  readonly description: string
  readonly status: ProjectPlanStatus
  readonly priority: ProjectPlanPriority
  readonly position: number
  readonly assigneeKind: 'unassigned' | 'member' | 'team'
  readonly assigneeId: string | null
  readonly assigneeLabel: string | null
  readonly linkedSessionId?: SessionId
  readonly linkedSessionTitle?: string
  readonly isPrivate: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** Transactional project Plan board snapshot for one audience projection. */
export interface ProjectPlanBoard {
  readonly workspaceId: WorkspaceId
  readonly boardRevision: number
  readonly audience: ProjectProjectionAudience
  readonly cards: readonly ProjectPlanCard[]
  readonly planExportEnabled: boolean
  readonly planExportDigest: string | null
  readonly planExportRevision: number
}

/** One chronological project Activity entry. */
export interface ProjectActivityEntry {
  readonly activityId: ProjectActivityId
  readonly workspaceId: WorkspaceId
  readonly kind:
    | 'bundle_updated'
    | 'plan_card_created'
    | 'plan_card_updated'
    | 'plan_card_moved'
    | 'plan_card_deleted'
    | 'plan_exported'
    | 'plan_reconciled'
    | 'session_created'
    | 'knowledge_updated'
    | 'credential_confirmed'
  readonly summary: string
  readonly actor: string
  readonly entityId?: string
  readonly isPrivate: boolean
  readonly createdAt: number
}

/** One session linked to a project workspace. */
export interface ProjectSessionSummary {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly isPrivate: boolean
  readonly bundleRevision: number
  readonly createdAt: number
}

/** Parsed canonical `@` mention before host entity resolution. */
export interface ParsedProjectMention {
  readonly kind: ProjectMentionKind
  /** Canonical serialized form: `@asset:<target>`, `@todo:<target>`, `@expert:<target>`, `@skill:<target>`. */
  readonly canonicalToken: string
  /** Original localized or English token entered by the user. */
  readonly inputToken: string
  /** Input alias matched (e.g., `asset`, `资产`, `todo`, `待办`). */
  readonly alias: string
  /** Resolved unquoted target identifier or path. */
  readonly target: string
}

/** Resolved `@` mention retaining exact model-visible entity content for replay. */
export interface ResolvedProjectMention {
  readonly kind: ProjectMentionKind
  readonly canonicalToken: string
  readonly inputToken: string
  readonly targetId: string
  readonly label: string
  /** Exact resolved entity body seen by the model (never a digest alone). */
  readonly resolvedContent: string
  /** True when the referenced entity is marked private locally. */
  readonly isPrivate?: boolean
}

/**
 * Immutable project configuration resolved at session creation and persisted in
 * the session log so later project edits never mutate existing sessions and
 * replay reconstructs the exact model request.
 */
export interface ProjectSessionBinding {
  readonly workspaceId: WorkspaceId
  readonly projectTitle: string
  readonly bundleRevision: number
  /** Exact rendered project instructions inherited at session creation. */
  readonly instructions: string
  /** Ordered Ask Knowledge libraries inherited at session creation. */
  readonly knowledgeLibraries: readonly ProjectKnowledgeLibraryRef[]
  /** Optional default standing team inherited at session creation. */
  readonly standingTeamId?: string
  readonly standingTeamName?: string
  /** Exact resolved project skills and bodies inherited at session creation. */
  readonly skills: readonly ProjectResolvedSkill[]
  /** Confirmed non-secret credential references inherited at session creation. */
  readonly approvedCredentialRefs: readonly ProjectCredentialBinding[]
  /** Whether this session is private (private titles/links stay out of shared projections). */
  readonly isPrivate: boolean
  readonly boundAt: number
}

/** Durable session event carrying canonical `@` mentions and their exact resolved content. */
export interface ProjectMentionsEventData {
  readonly workspaceId: WorkspaceId
  readonly messageId?: string
  readonly mentions: readonly ResolvedProjectMention[]
}

/** Result of exporting or reconciling `PROJECT_PLAN.md`. */
export interface ProjectPlanExportResult {
  readonly status: 'exported' | 'reconciled' | 'external-edit-detected'
  readonly filePath: string
  readonly digest: string
  readonly boardRevision: number
  readonly updatedCardIds?: readonly ProjectPlanCardId[]
  readonly expectedDigest?: string | null
  readonly externalDigest?: string
}

/** Result of submitting a prompt through the persistent project composer. */
export interface SubmitProjectComposerResult {
  readonly sessionId: SessionId
  readonly createdSession: boolean
  readonly binding: ProjectSessionBinding
  readonly resolvedMentions: readonly ResolvedProjectMention[]
  readonly dispatched: boolean
}

/** Structured conflict or failure codes of the Project Workspace seam. */
export type ProjectWorkspaceErrorCode =
  | 'WORKSPACE_NOT_FOUND'
  | 'CARD_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'UNAPPROVED_CREDENTIAL'
  | 'INVALID_CREDENTIAL'
  | 'UNSAFE_EXPORT_PATH'
  | 'EXPORT_DISABLED'
  | 'EXTERNAL_EDIT_CONFLICT'
  | 'MENTION_TARGET_NOT_FOUND'
  | 'SCHEMA_INCOMPATIBLE'
  | 'INVALID_INPUT'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Required event recording the immutable resolved project bundle inherited
     * when a Session is created inside a Project Workspace, including exact
     * rendered instructions and skill bodies so replay reconstructs the model
     * request without consulting mutable project state.
     */
    'project/session-bound': ProjectSessionBinding
    /**
     * Required event recording canonical `@asset`, `@todo`, `@expert`, and
     * `@skill` mentions submitted through the persistent composer together
     * with their exact resolved content for deterministic model-visible replay.
     */
    'project/mentions': ProjectMentionsEventData
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Immutable project bundle binding inherited by this Session, or null. */
    projectSessionBinding: ProjectSessionBinding | null
    /** Cumulative resolved canonical `@` mentions logged on this Session. */
    projectMentions: ResolvedProjectMention[]
  }
  interface SessionProjectionMap {
    /** Client-visible immutable project bundle binding of this Session, or null. */
    projectSessionBinding: ProjectSessionBinding | null
    /** Client-visible resolved canonical `@` mentions logged on this Session. */
    projectMentions: ResolvedProjectMention[]
  }
}

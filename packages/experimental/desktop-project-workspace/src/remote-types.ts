/**
 * Browser-safe RPC payload types shared between the Host gateway and Client UI
 * of `@deepseek-ai/dsh-experimental-desktop-project-workspace`.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/remote-types
 */

import type {
  ProjectActivityEntry,
  ProjectBundle,
  ProjectPlanBoard,
  ProjectSessionCredentialStatus,
  ProjectSessionSummary,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'

/** One available standing team option surfaced in Project Configuration and `@expert` autocomplete. */
export interface ProjectTeamOption {
  readonly id: string
  readonly name: string
  readonly description: string
}

/** One available skill option surfaced in Project Configuration and `@skill` autocomplete. */
export interface ProjectSkillOption {
  readonly name: string
  readonly description: string
}

/** One available Ask Knowledge library option surfaced in Assets and Project Configuration. */
export interface ProjectLibraryOption {
  readonly id: string
  readonly displayName: string
  readonly documentCount?: number
}

/** One local file entry inside the workspace folder surfaced in Assets and `@asset` autocomplete. */
export interface ProjectAssetFileItem {
  readonly relativePath: string
  readonly name: string
  readonly kind: 'file' | 'directory'
}

/** One active confined scoped permission grant rendered in the Tasks view and composer. */
export interface ProjectScopedGrantItem {
  readonly grantId: string
  readonly scope: 'task' | 'workspace'
  readonly mode: 'workspace-write'
  readonly capabilities: readonly ('filesystem' | 'command')[]
  readonly workspaceId: string
  readonly sessionId?: string
  readonly grantedAt: number
  readonly expiresAt: number
}

/** Complete read model for one Project Workspace rendered by the four-view workbench. */
export interface ProjectWorkspaceOverview {
  readonly bundle: ProjectBundle
  readonly plan: ProjectPlanBoard
  readonly sharedPlan: ProjectPlanBoard
  readonly activity: readonly ProjectActivityEntry[]
  readonly sharedActivity: readonly ProjectActivityEntry[]
  readonly sessions: readonly ProjectSessionSummary[]
  readonly sharedSessions: readonly ProjectSessionSummary[]
  readonly workspaceFiles: readonly ProjectAssetFileItem[]
  readonly availableLibraries: readonly ProjectLibraryOption[]
  readonly availableTeams: readonly ProjectTeamOption[]
  readonly availableSkills: readonly ProjectSkillOption[]
  readonly activeGrants: readonly ProjectScopedGrantItem[]
  readonly sessionCredentialStatuses?: Readonly<Record<string, ProjectSessionCredentialStatus>> | undefined
}

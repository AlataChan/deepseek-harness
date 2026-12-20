/**
 * Typed browser RPC client wrapping `connection.rpc.call` for
 * `desktopProjectWorkspace/*` Host endpoints.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/rpc-client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {
  ProjectBundle,
  ProjectCredentialBinding,
  ProjectMentionKind,
  ProjectPlanCard,
  ProjectPlanExportResult,
  ProjectPlanPriority,
  ProjectPlanStatus,
  ProjectSnapshot,
  SubmitProjectComposerResult,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectScopedGrantItem, ProjectWorkspaceOverview } from '../remote-types.ts'

/** Structured error thrown when a `desktopProjectWorkspace/*` RPC fails. */
export class ProjectWorkbenchRpcError extends Error {
  /** Transport or Remote error code. */
  readonly code: string
  /** Domain `ProjectWorkspaceErrorCode` when supplied in error details. */
  readonly projectCode: string | undefined

  /**
   * @param message - Human-readable error message.
   * @param code - Transport or Remote error code.
   * @param projectCode - Domain `ProjectWorkspaceErrorCode` when supplied in details.
   */
  constructor(message: string, code: string, projectCode?: string) {
    super(message)
    this.name = 'ProjectWorkbenchRpcError'
    this.code = code
    this.projectCode = projectCode
  }
}

/** Browser operations consumed by the four-view Project Space workbench. */
export interface ProjectWorkbenchOps {
  getOverview(workspaceId: string, signal?: AbortSignal): Promise<ProjectWorkspaceOverview>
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
  }): Promise<ProjectBundle>
  confirmCredentialBinding(input: {
    readonly workspaceId: string
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
  }): Promise<ProjectCredentialBinding>
  exportSnapshot(workspaceId: string): Promise<ProjectSnapshot>
  createPlanCard(input: {
    readonly workspaceId: string
    readonly expectedRevision: number
    readonly title: string
    readonly description?: string
    readonly status?: ProjectPlanStatus
    readonly priority?: ProjectPlanPriority
    readonly isPrivate?: boolean
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>
  updatePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
    readonly title?: string
    readonly description?: string
    readonly status?: ProjectPlanStatus
    readonly priority?: ProjectPlanPriority
    readonly isPrivate?: boolean
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>
  movePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
    readonly status: ProjectPlanStatus
    readonly position?: number
  }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>
  deletePlanCard(input: {
    readonly workspaceId: string
    readonly cardId: string
    readonly expectedRevision: number
  }): Promise<{ readonly boardRevision: number }>
  exportPlanMarkdown(input: {
    readonly workspaceId: string
    readonly mode?: 'safe' | 'reconcile' | 'overwrite'
  }): Promise<ProjectPlanExportResult>
  submitComposer(input: {
    readonly workspaceId: string
    readonly sessionId?: string
    readonly prompt: string
    readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[]
    readonly isPrivate?: boolean
    readonly title?: string
  }): Promise<SubmitProjectComposerResult>
  grantScopedPermission(input: {
    readonly scope: 'task' | 'workspace'
    readonly workspaceId: string
    readonly sessionId?: string
    readonly mode: 'workspace-write'
    readonly capabilities: readonly ('filesystem' | 'command')[]
    readonly ttlMs: number
  }): Promise<ProjectScopedGrantItem>
  revokeScopedPermission(grantId: string): Promise<{ readonly revoked: true }>
}

function readProjectErrorCode(details: object): string | undefined {
  if ('code' in details && typeof details.code === 'string') {
    return details.code
  }
  if ('projectCode' in details && typeof details.projectCode === 'string') {
    return details.projectCode
  }
  return undefined
}

/**
 * Create a typed RPC client talking to `DesktopProjectWorkspaceRemote` over `/api`.
 * @param connection - Browser connection handle.
 * @returns Typed Project Workbench operations.
 */
export function createProjectWorkbenchOps(connection: ConnectionHandle): ProjectWorkbenchOps {
  const invoke = async <T>(method: string, input: object, signal?: AbortSignal): Promise<T> => {
    const result = await connection.rpc.call('/api', `desktopProjectWorkspace/${method}`, { args: { input } }, signal)
    if (!result.ok) {
      throw new ProjectWorkbenchRpcError(
        result.error.message,
        result.error.code,
        readProjectErrorCode(result.error.details),
      )
    }
    return result.value as T
  }

  return {
    getOverview: (workspaceId, signal) => invoke<ProjectWorkspaceOverview>('getOverview', { workspaceId }, signal),
    updateBundle: input => invoke<ProjectBundle>('updateBundle', input),
    confirmCredentialBinding: input => invoke<ProjectCredentialBinding>('confirmCredentialBinding', input),
    exportSnapshot: workspaceId => invoke<ProjectSnapshot>('exportSnapshot', { workspaceId }),
    createPlanCard: input => invoke<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>('createPlanCard', input),
    updatePlanCard: input => invoke<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>('updatePlanCard', input),
    movePlanCard: input => invoke<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>('movePlanCard', input),
    deletePlanCard: input => invoke<{ readonly boardRevision: number }>('deletePlanCard', input),
    exportPlanMarkdown: input => invoke<ProjectPlanExportResult>('exportPlanMarkdown', input),
    submitComposer: input => invoke<SubmitProjectComposerResult>('submitComposer', input),
    grantScopedPermission: input => invoke<ProjectScopedGrantItem>('grantScopedPermission', input),
    revokeScopedPermission: grantId => invoke<{ readonly revoked: true }>('revokeScopedPermission', { grantId }),
  }
}

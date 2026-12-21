/**
 * Typed browser RPC client wrapping `connection.rpc.call` for
 * `desktopProjectWorkspace/*` Host endpoints.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/rpc-client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {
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
  ProjectBundle,
  ProjectCredentialBinding,
  ProjectMentionKind,
  ProjectPlanCard,
  ProjectPlanExportResult,
  ProjectPlanPriority,
  ProjectPlanStatus,
  ProjectSessionCollaborationTransitionResult,
  ProjectSessionCredentialStatus,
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

/** Browser operations for joined Cloud Project Workspaces over enrolled-device HTTPS. */
export interface CloudProjectWorkbenchOps {
  listJoinedProjects(signal?: AbortSignal): Promise<CloudJoinedProjectsResult>
  getOverview(projectCode: string, signal?: AbortSignal): Promise<CloudProjectOverview>
  mutatePlan(input: CloudProjectPlanMutateInput): Promise<CloudProjectPlanMutateResult>
  uploadAsset(input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult>
  downloadAssetToLocal(input: CloudProjectAssetDownloadInput): Promise<CloudProjectAssetDownloadResult>
  listDownloadedCloudContinuations?(): Promise<readonly CloudDownloadedContinuationView[]>
  removeAsset(input: CloudProjectAssetRemoveInput): Promise<CloudProjectAssetItemView>
  retrieveKb(input: CloudProjectKbRetrieveInput): Promise<CloudProjectKbRetrieveView>
  readKb(input: CloudProjectKbReadInput): Promise<CloudProjectKbReadView>
  submitAssignment(input: CloudProjectAssignmentSubmitInput): Promise<CloudProjectAssignmentSubmitResult>
  cancelAssignment(input: CloudProjectAssignmentCancelInput): Promise<CloudProjectAssignmentView>
  previewHandoff(input: CloudProjectHandoffInput): Promise<CloudProjectHandoffPreviewView>
  submitHandoff(input: CloudProjectHandoffSubmitInput): Promise<CloudProjectHandoffPackageView>
  cancelHandoff(input: CloudProjectHandoffCancelInput): Promise<CloudProjectHandoffPackageView>
  readHandoff?(handoffId: string): Promise<CloudProjectHandoffPackageView>
  requestDisclosureReview?(input: CloudProjectDisclosureReviewRequestInput): Promise<CloudProjectDisclosureReviewRequestResult>
  cancelDisclosureReview?(input: CloudProjectDisclosureCancelInput): Promise<CloudProjectDisclosureApprovalView>
  listDisclosureApprovals?(projectCode: string): Promise<readonly CloudProjectDisclosureApprovalView[]>
  listProjectSchedules?(projectCode: string): Promise<CloudProjectSchedulesOverview>
  listProjectScheduleOccurrences?(input: {
    readonly projectCode: string
    readonly scheduleRuleId?: string | undefined
  }): Promise<readonly CloudProjectScheduleOccurrenceView[]>
  prepareProjectScheduleBroker?(input: {
    readonly projectCode: string
    readonly action: CloudProjectScheduleActionKind
    readonly payload: CloudJsonObject
  }): Promise<CloudProjectScheduleBrokerPrepared>
}

/** Browser operations consumed by the four-view Project Space workbench. */
export interface ProjectWorkbenchOps {
  /** Optional joined Cloud Project Hub RPC operations (absent in pure offline test doubles). */
  readonly cloud?: CloudProjectWorkbenchOps | undefined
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
  readonly transitionSessionToCollaboration?: (input: {
    readonly workspaceId: string
    readonly sessionId: string
    readonly targetMode?: 'collaborative' | 'cloud_project'
    readonly reason?: string
  }) => Promise<ProjectSessionCollaborationTransitionResult>
  readonly getSessionCredentialStatus?: (input: {
    readonly workspaceId: string
    readonly sessionId: string
  }) => Promise<ProjectSessionCredentialStatus | null>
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
    transitionSessionToCollaboration: input => invoke<ProjectSessionCollaborationTransitionResult>('transitionSessionToCollaboration', input),
    getSessionCredentialStatus: input => invoke<ProjectSessionCredentialStatus | null>('getSessionCredentialStatus', input),
    cloud: {
      listJoinedProjects: async (signal) => {
        const result = await connection.rpc.call('/api', 'desktopProjectWorkspace/listJoinedCloudProjects', { args: {} }, signal)
        if (!result.ok) {
          throw new ProjectWorkbenchRpcError(
            result.error.message,
            result.error.code,
            readProjectErrorCode(result.error.details),
          )
        }
        return result.value as CloudJoinedProjectsResult
      },
      getOverview: (projectCode, signal) => invoke<CloudProjectOverview>('getCloudProjectOverview', { projectCode }, signal),
      mutatePlan: input => invoke<CloudProjectPlanMutateResult>('mutateCloudPlan', input),
      uploadAsset: input => invoke<CloudProjectAssetUploadResult>('uploadCloudAsset', input),
      downloadAssetToLocal: input => invoke<CloudProjectAssetDownloadResult>('downloadCloudAssetToLocal', input),
      listDownloadedCloudContinuations: async () => {
        const result = await connection.rpc.call('/api', 'desktopProjectWorkspace/listDownloadedCloudContinuations', { args: {} })
        if (!result.ok) {
          throw new ProjectWorkbenchRpcError(
            result.error.message,
            result.error.code,
            readProjectErrorCode(result.error.details),
          )
        }
        return result.value as readonly CloudDownloadedContinuationView[]
      },
      removeAsset: input => invoke<CloudProjectAssetItemView>('removeCloudAsset', input),
      retrieveKb: input => invoke<CloudProjectKbRetrieveView>('retrieveCloudKb', input),
      readKb: input => invoke<CloudProjectKbReadView>('readCloudKb', input),
      submitAssignment: input => invoke<CloudProjectAssignmentSubmitResult>('submitCloudAssignment', input),
      cancelAssignment: input => invoke<CloudProjectAssignmentView>('cancelCloudAssignment', input),
      previewHandoff: input => invoke<CloudProjectHandoffPreviewView>('previewCloudHandoff', input),
      submitHandoff: input => invoke<CloudProjectHandoffPackageView>('submitCloudHandoff', input),
      cancelHandoff: input => invoke<CloudProjectHandoffPackageView>('cancelCloudHandoff', input),
      readHandoff: handoffId => invoke<CloudProjectHandoffPackageView>('readCloudHandoff', { handoffId }),
      requestDisclosureReview: input => invoke<CloudProjectDisclosureReviewRequestResult>('requestCloudDisclosureReview', input),
      cancelDisclosureReview: input => invoke<CloudProjectDisclosureApprovalView>('cancelCloudDisclosureReview', input),
      listDisclosureApprovals: projectCode => invoke<readonly CloudProjectDisclosureApprovalView[]>('listCloudDisclosureApprovals', { projectCode }),
      listProjectSchedules: projectCode => invoke<CloudProjectSchedulesOverview>('listCloudProjectSchedules', { projectCode }),
      listProjectScheduleOccurrences: input => invoke<readonly CloudProjectScheduleOccurrenceView[]>('listCloudProjectScheduleOccurrences', input),
      prepareProjectScheduleBroker: input => invoke<CloudProjectScheduleBrokerPrepared>('prepareCloudProjectScheduleBroker', input),
    },
  }
}

/**
 * Pure browser-safe types and Host capability bridge interface for joined Cloud
 * Project Workspaces discovered over enrolled-device HTTPS.
 * @module @deepseek-ai/dsh-experimental-project-workspace/types
 */

/** Approved standing team template identifiers eligible for cloud project execution. */
export type CloudStandingTeamTemplate = 'document' | 'case' | 'comms'

/** Publication audience scope for cloud revisions and handoffs. */
export type CloudAudienceScope = 'narrow' | 'project_members' | 'organization_wide'

/** One pinned seat declared on a published cloud employee or standing team revision. */
export interface CloudPublishedSeatView {
  readonly seatId: string
  readonly role: 'lead' | 'seat'
  readonly name: string
  readonly responsibility: string
  readonly modelRoute: { readonly provider: string; readonly model: string }
  readonly modelCredentialRef: string
}

/** One active or withdrawn published employee or standing team target in a cloud project. */
export interface CloudProjectPublishedTarget {
  readonly tenantId: string
  readonly projectCode: string
  readonly publishedTargetId: string
  readonly name: string
  readonly sourceKind: 'employee' | 'standing_team' | 'workflow'
  readonly standingTeamTemplate: CloudStandingTeamTemplate | null
  readonly activeRevisionId: string
  readonly previousRevisionId: string | null
  readonly generation: number
  readonly status: 'active' | 'withdrawn'
  readonly audienceScope: CloudAudienceScope
  readonly manifestVersion: number
  readonly approvedAtSeq: number | null
  readonly activatedAt: string
  readonly withdrawnAt: string | null
  readonly withdrawnReason: string | null
  readonly seats: readonly CloudPublishedSeatView[]
  readonly pinnedAssetDigests: readonly string[]
}

/** One authorized organization member belonging to a joined cloud project. */
export interface CloudProjectAuthorizedMember {
  readonly memberId: string
  readonly displayName: string
  readonly isDesignatedManager: boolean
}

/** Summary of one joined cloud project authorized for the enrolled desktop device. */
export interface CloudProjectSummary {
  readonly tenantId: string
  readonly organizationName: string
  readonly projectCode: string
  readonly isDesignatedManager: boolean
  readonly planRevision: number
  readonly planItemCount: number
  readonly assetCount: number
  readonly pendingHandoffCount: number
  readonly standingTeamsQualified: boolean
  readonly supportedStandingTeams: readonly CloudStandingTeamTemplate[]
  readonly targets: readonly CloudProjectPublishedTarget[]
  readonly authorizedMembers?: readonly CloudProjectAuthorizedMember[] | undefined
}

/** Result of discovering joined cloud projects on the Desktop Host. */
export interface CloudJoinedProjectsResult {
  readonly enrolled: boolean
  readonly organizationName: string | null
  readonly memberId: string | null
  readonly projects: readonly CloudProjectSummary[]
}

/** One transactional cloud project Plan item projected for the authenticated member. */
export interface CloudProjectPlanItemView {
  readonly itemId: string
  readonly title: string
  readonly description: string
  readonly status: 'todo' | 'in_progress' | 'blocked' | 'review' | 'done'
  readonly assigneeKind: 'unassigned' | 'human' | 'cloud_employee' | 'standing_team'
  readonly assigneeId: string | null
  readonly assigneeLabel: string | null
  readonly linkedAssetPaths: readonly string[]
  readonly privateTaskOwnerMemberId: string | null
  readonly privateTaskId: string | null
  readonly privateTaskTitle: string | null
  readonly updatedAt: string
  readonly updatedByMemberId: string
}

/** Transactional cloud project Plan snapshot. */
export interface CloudProjectPlanBoardView {
  readonly projectCode: string
  readonly revision: number
  readonly items: readonly CloudProjectPlanItemView[]
  readonly updatedAt: string
}

/** One structured Plan mutation operation sent to the Linux Project Hub. */
export type CloudProjectPlanMutationOp =
  | {
    readonly kind: 'add_item'
    readonly itemId?: string | undefined
    readonly title: string
    readonly description?: string | undefined
    readonly status?: CloudProjectPlanItemView['status'] | undefined
    readonly assigneeKind?: CloudProjectPlanItemView['assigneeKind'] | undefined
    readonly assigneeId?: string | null | undefined
    readonly assigneeLabel?: string | null | undefined
    readonly linkedAssetPaths?: readonly string[] | undefined
    readonly privateTaskId?: string | null | undefined
    readonly privateTaskTitle?: string | null | undefined
  }
  | {
    readonly kind: 'update_item'
    readonly itemId: string
    readonly title?: string | undefined
    readonly description?: string | undefined
    readonly status?: CloudProjectPlanItemView['status'] | undefined
    readonly assigneeKind?: CloudProjectPlanItemView['assigneeKind'] | undefined
    readonly assigneeId?: string | null | undefined
    readonly assigneeLabel?: string | null | undefined
    readonly linkedAssetPaths?: readonly string[] | undefined
  }
  | {
    readonly kind: 'remove_item'
    readonly itemId: string
  }

/** One chronological cloud project Activity entry projected for the authenticated member. */
export interface CloudProjectActivityItemView {
  readonly seq: number
  readonly eventId: string
  readonly projectCode: string
  readonly kind:
    | 'plan_updated'
    | 'asset_committed'
    | 'asset_published'
    | 'asset_removed'
    | 'handoff_submitted'
    | 'handoff_approved'
    | 'handoff_rejected'
    | 'handoff_decided'
    | 'handoff_cancelled'
    | 'private_task_event'
    | 'schedule_executed'
    | 'schedule_suppressed'
    | 'im_coentry_event'
  readonly visibility: 'shared' | 'private'
  readonly ownerMemberId: string | null
  readonly actorMemberId: string
  readonly summary: string
  readonly targetRef: string | null
  readonly sourceChannel?: 'desktop' | 'feishu' | 'dingtalk' | 'project_schedule' | undefined
  readonly executionIdentityId?: string | null | undefined
  readonly createdAt: string
}

/** Visible least-privilege ACL of a dedicated project agent execution identity. */
export interface CloudProjectAgentIdentityAclView {
  readonly projectCode: string
  readonly hostAdmin: false
  readonly allowedTools: readonly string[]
  readonly allowedChannels: readonly ('feishu' | 'dingtalk')[]
  readonly allowedTargetIds: readonly string[] | null
}

/** Public lifecycle and ACL view of a dedicated project agent execution identity (never carries secrets). */
export interface CloudProjectAgentIdentityView {
  readonly identityId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly displayName: string
  readonly status: 'active' | 'disabled' | 'revoked'
  readonly effectiveStatus: 'active' | 'renewal_required' | 'disabled' | 'revoked'
  readonly rotationGeneration: number
  readonly credentialFingerprint: string
  readonly identityAuthSeq: number
  readonly delegationExpiresAt: string
  readonly acl: CloudProjectAgentIdentityAclView
  readonly provisionedByMemberId: string
  readonly provisionedAt: string
  readonly lastRotatedAt: string | null
  readonly lastRenewedAt: string | null
  readonly disabledAt: string | null
  readonly disabledReason: string | null
  readonly revokedAt: string | null
  readonly revokedReason: string | null
  readonly updatedAt: string
}

/** Host-administrator-configured tenant-wide schedule ceilings and dispatcher toggle. */
export interface CloudTenantScheduleCeilingsView {
  readonly projectSchedulingEnabled: boolean
  readonly maxActiveSchedulesPerProject: number
  readonly maxActiveSchedulesPerTenant: number
  readonly minIntervalSeconds: number
  readonly maxStepsPerRun: number
  readonly maxRetriesPerOccurrence: number
  readonly maxConsecutiveFailures: number
  readonly maxTokensPerRun: number
  readonly maxTokensPerScheduleTotal: number
  readonly maxTokensPerProjectDaily: number
  readonly allowedChannels: readonly ('feishu' | 'dingtalk')[]
  readonly updatedByMemberId: string
  readonly updatedAt: string
}

/** Persisted per-schedule execution and token budget ceilings. */
export interface CloudProjectScheduleBudgetView {
  readonly maxStepsPerRun: number
  readonly maxRetriesPerOccurrence: number
  readonly maxConsecutiveFailures: number
  readonly maxTokensPerRun: number
  readonly maxTokensPerScheduleTotal: number
}

/** Schedule cadence expression projected for project schedules. */
export type CloudProjectScheduleTimingView =
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
  | {
    readonly kind: 'weekly'
    readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] }
  }
  | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
  | { readonly kind: 'after'; readonly after_seconds: number }
  | {
    readonly kind: 'at'
    readonly at:
      | string
      | { readonly date: string; readonly time: string; readonly time_zone: string }
      | { readonly date_time: string; readonly time_zone: string }
  }

/** Browser-safe view of a durable project-owned cloud schedule. */
export interface CloudProjectScheduleView {
  readonly scheduleRuleId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly dispatchId: string | null
  readonly targetId: string | null
  readonly employeeId: string
  readonly title: string
  readonly prompt: string
  readonly timing: CloudProjectScheduleTimingView
  readonly clientTimeZone: string
  readonly recipient: {
    readonly channel: 'feishu' | 'dingtalk'
    readonly appId: string
    readonly enterpriseId: string
    readonly personKey: string
    readonly memberId: string | null
    readonly destinationChatId: string
    readonly destinationType: 'p2p' | 'group'
  }
  readonly stopCondition: {
    readonly maxRuns: number | null
    readonly endAt: string | null
    readonly stopOnFailure: boolean
  }
  readonly budget?: CloudProjectScheduleBudgetView | undefined
  readonly state: 'active' | 'paused' | 'suspended' | 'stopped' | 'completed'
  readonly circuitBreakerState?: 'closed' | 'open_retry' | 'open_token' | undefined
  readonly executionIdentityId?: string | null | undefined
  readonly runCount: number
  readonly consecutiveFailures: number
  readonly totalTokensUsed?: number | undefined
  readonly stopReason: string | null
  readonly lastOccurrenceAt: string | null
  readonly createdByMemberId: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Browser-safe view of one project schedule execution and delivery occurrence. */
export interface CloudProjectScheduleOccurrenceView {
  readonly occurrenceKey: string
  readonly scheduleRuleId: string
  readonly projectCode: string
  readonly dispatchId?: string | null | undefined
  readonly occurrenceAt: string
  readonly executionStatus: 'admitted' | 'completed' | 'failed' | 'skipped_stopped'
  readonly deliveryStatus: 'pending' | 'sending' | 'sent' | 'platform_accepted' | 'uncertain' | 'suppressed' | 'failed'
  readonly deliveryChannel: 'feishu' | 'dingtalk'
  readonly deliveryReceiptKind: 'none' | 'platform_message_id' | 'platform_accepted' | 'recipient_confirmed'
  readonly executionIdentityId?: string | null | undefined
  readonly sentMessageId: string | null
  readonly recipientConfirmedAt: string | null
  readonly resultText: string | null
  readonly reason: string | null
  readonly attemptCount?: number | undefined
  readonly retryCount?: number | undefined
  readonly stepsUsed?: number | undefined
  readonly tokensUsed?: number | undefined
  readonly reconciliationAction: 'confirm_delivered' | 'mark_failed' | 'confirm_recipient_receipt' | 'reapprove_recipient_drift' | null
  readonly reconciliationNote: string | null
  readonly reconciledByMemberId: string | null
  readonly reconciledAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** Project-level schedule, execution history, dedicated identity, and ceiling overview. */
export interface CloudProjectSchedulesOverview {
  readonly schedules: readonly CloudProjectScheduleView[]
  readonly occurrences: readonly CloudProjectScheduleOccurrenceView[]
  readonly identity: CloudProjectAgentIdentityView | null
  readonly ceilings: CloudTenantScheduleCeilingsView
  readonly dispatcherEnabled: boolean
}

/** Allowed designated-manager project schedule mutation actions. */
export type CloudProjectScheduleActionKind =
  | 'create_project_schedule'
  | 'update_project_schedule'
  | 'stop_project_schedule'
  | 'trigger_project_schedule'
  | 'reconcile_project_schedule'

/** JSON-safe primitive value allowed across Typert `@Remote` boundaries. */
export type CloudJsonPrimitive = string | number | boolean | null

/** Recursive JSON-safe value allowed across Typert `@Remote` boundaries. */
export type CloudJsonValue =
  | CloudJsonPrimitive
  | readonly CloudJsonValue[]
  | { readonly [key: string]: CloudJsonValue }

/** JSON-safe object map allowed across Typert `@Remote` boundaries. */
export type CloudJsonObject = { readonly [key: string]: CloudJsonValue }

/** Signed single-use action-proof context prepared by Desktop Host for native OS confirmation. */
export interface CloudProjectScheduleBrokerPrepared {
  readonly organizationName: string
  readonly endpointUrl: string
  readonly caCertPem: string
  readonly serverCertSha256: string
  readonly path:
    | '/v1/org/projects/schedules/create'
    | '/v1/org/projects/schedules/update'
    | '/v1/org/projects/schedules/stop'
    | '/v1/org/projects/schedules/trigger'
    | '/v1/org/projects/schedules/reconcile'
  readonly body: CloudJsonObject
  readonly bindingDigest: string
  readonly targetId: string
  readonly actionProof: {
    readonly deviceId: string
    readonly challengeId: string
    readonly signatureBase64: string
    readonly expiresAt: string
  }
}

/** One immutable vault asset version record. */
export interface CloudProjectAssetVersionView {
  readonly versionNumber: number
  readonly digest: string
  readonly byteLength: number
  readonly contentType: string
  readonly committedByMemberId: string
  readonly committedAt: string
  readonly kbIndexed: boolean
}

/** One immutable digest-addressed cloud project Asset Vault entry. */
export interface CloudProjectAssetItemView {
  readonly projectCode: string
  readonly relativePath: string
  readonly currentDigest: string
  readonly currentVersion: number
  readonly byteLength: number
  readonly contentType: string
  readonly status: 'active' | 'removed'
  readonly sourceAudienceScope?: CloudAudienceScope | undefined
  readonly versions: readonly CloudProjectAssetVersionView[]
  readonly kbRawRelPath: string | null
  readonly updatedAt: string
}

/** One source-verified KB retrieval hit returned by the confined Linux worker. */
export interface CloudProjectKbHitView {
  readonly layer: 'raw' | 'wiki'
  readonly path: string
  readonly passageId: string
  readonly text: string
  readonly score: number
  readonly verification: 'source-verified'
  readonly sourceDigest: string | null
}

/** Response from confined project KB retrieval. */
export interface CloudProjectKbRetrieveView {
  readonly layer: 'raw' | 'all'
  readonly hits: readonly CloudProjectKbHitView[]
  readonly deniedUnverifiedCount: number
  readonly deniedRemovedOrUnauthorizedCount: number
}

/** Response from confined project KB source read. */
export interface CloudProjectKbReadView {
  readonly path: string
  readonly text: string
  readonly verification: 'source-verified'
  readonly sourceDigest: string | null
}

/** One owner-scoped private cloud project task assignment. */
export interface CloudProjectAssignmentView {
  readonly assignmentId: string
  readonly taskId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly planItemId: string | null
  readonly targetKind: 'employee' | 'standing_team'
  readonly targetId: string
  readonly targetName: string
  readonly standingTeamTemplate: CloudStandingTeamTemplate | null
  readonly pinnedRevisionId: string
  readonly pinnedTargetGeneration: number
  readonly pinnedSeats: readonly {
    readonly seatId: string
    readonly role: 'lead' | 'seat'
    readonly name: string
    readonly modelRoute: { readonly provider: string; readonly model: string }
    readonly modelCredentialRef: string
  }[]
  readonly pinnedAssetDigests: readonly string[]
  readonly prompt: string
  readonly ownerMemberId: string
  readonly status: 'pending_admission' | 'admitted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'suppressed'
  readonly resultSummary: string | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
  readonly sessionId?: string | null | undefined
  readonly executedTools?: readonly string[] | undefined
  readonly createdAt: string
  readonly admittedAt: string | null
  readonly completedAt: string | null
  readonly updatedAt: string
}

/** One deliverable item inside a digest-bound handoff package. */
export interface CloudProjectHandoffDeliverable {
  readonly relativePath: string
  readonly sha256: string
  readonly byteLength: number
  readonly mediaType: string
  readonly origin: 'project_vault' | 'local_authored' | 'continuation_artifact' | 'personal_connector' | 'published_employee_output' | 'derived_mixed'
  readonly containsPersonalConnectorOutput?: boolean | undefined
  readonly locallyModifiedContinuation?: boolean | undefined
}

/** One source citation inside a digest-bound handoff package. */
export interface CloudProjectHandoffCitation {
  readonly sourcePath: string
  readonly sourceDigest: string
  readonly excerpt: string
}

/** Redacted preview and server-persisted handoff identity computed before confirmation. */
export interface CloudProjectHandoffPreviewView {
  readonly handoffId: string
  readonly redactedSummary: string
  readonly redactionCount: number
  readonly handoffDigest: string
}

/** Durable digest-bound handoff package routed through designated project manager review. */
export interface CloudProjectHandoffPackageView {
  readonly handoffId: string
  readonly tenantId: string
  readonly sourceProjectCode: string
  readonly destinationProjectCode: string
  readonly destinationAudienceScope: CloudAudienceScope
  readonly submittedByMemberId: string
  readonly summary: string
  readonly deliverables: readonly CloudProjectHandoffDeliverable[]
  readonly citations: readonly CloudProjectHandoffCitation[]
  readonly handoffDigest: string
  readonly redactionCount: number
  readonly status: 'preview' | 'pending_review' | 'approved' | 'delivered' | 'rejected' | 'cancelled'
  readonly createdAt: string
  readonly updatedAt: string
}

/** Durable renewed disclosure or explicit audience release review record. */
export interface CloudProjectDisclosureApprovalView {
  readonly approvalId: string
  readonly projectCode: string
  readonly destinationProjectCode?: string | null | undefined
  readonly boundDigest: string
  readonly destinationAudienceScope: CloudAudienceScope
  readonly requestedByMemberId: string | null
  readonly requestedAt: string | null
  readonly sourcePath: string | null
  readonly reason: string | null
  readonly linkedPublicationId: string | null
  readonly approvedByMemberId: string | null
  readonly approvedAt: string | null
  readonly status: 'active' | 'revoked' | 'pending_review' | 'rejected' | 'cancelled'
}

/** Input to request a renewed disclosure or explicit audience release review through the single manager inbox. */
export interface CloudProjectDisclosureReviewRequestInput {
  readonly projectCode: string
  readonly destinationProjectCode?: string | undefined
  readonly boundDigest: string
  readonly destinationAudienceScope: CloudAudienceScope
  readonly sourcePath?: string | undefined
  readonly reason?: string | undefined
}

/** Result of submitting a renewed disclosure review request into the single manager inbox. */
export interface CloudProjectDisclosureReviewRequestResult {
  readonly approval: CloudProjectDisclosureApprovalView
  readonly publicationId: string | null
}

/** Input to cancel a pending renewed disclosure review request. */
export interface CloudProjectDisclosureCancelInput {
  readonly approvalId: string
  readonly reason?: string | undefined
}

/** Complete read model for one joined cloud project rendered in the Project Space workbench. */
export interface CloudProjectOverview {
  readonly summary: CloudProjectSummary
  readonly plan: CloudProjectPlanBoardView
  readonly activity: readonly CloudProjectActivityItemView[]
  readonly assets: readonly CloudProjectAssetItemView[]
  readonly assignments: readonly CloudProjectAssignmentView[]
  readonly handoffs: readonly CloudProjectHandoffPackageView[]
  readonly disclosureApprovals?: readonly CloudProjectDisclosureApprovalView[] | undefined
  readonly schedules?: CloudProjectSchedulesOverview | undefined
}

/** One source project and audience scope restriction contributing to shared content. */
export interface CloudDisclosureSourceOrigin {
  readonly projectCode: string
  readonly audienceScope: CloudAudienceScope
}

/** Disclosure evidence attached by Desktop or a caller before crossing a sharing route. */
export interface CloudProjectDisclosureEvidence {
  readonly origin?: 'project_vault' | 'local_authored' | 'continuation_artifact' | 'personal_connector' | 'published_employee_output' | 'derived_mixed' | undefined
  readonly containsPersonalConnectorOutput?: boolean | undefined
  readonly locallyModifiedContinuation?: boolean | undefined
  readonly sourceAudienceScope?: CloudAudienceScope | undefined
  readonly sourceOrigins?: readonly CloudDisclosureSourceOrigin[] | undefined
  readonly sourceDigests?: readonly string[] | undefined
  readonly renewedReviewApprovalId?: string | undefined
  readonly renewedReviewBoundDigest?: string | undefined
  readonly explicitReleaseApprovalId?: string | undefined
  readonly explicitReleaseApprovalIds?: readonly string[] | undefined
}

/** One matched downloaded continuation origin for an inspected local file. */
export interface LocalDisclosureEvidenceFileMatch {
  readonly relativePath: string
  readonly localPath: string
  readonly downloadedDigest: string
  readonly currentDigest: string
  readonly sourceProjectCode: string
  readonly sourceAudienceScope: CloudAudienceScope
  readonly modified: boolean
}

/** Local Desktop disclosure evidence inspected before uploading, attaching, or publishing files. */
export interface LocalDisclosureEvidence {
  readonly workspacePersonalCredentialTainted: boolean
  readonly modifiedContinuationFiles: readonly {
    readonly relativePath: string
    readonly localPath: string
    readonly downloadedDigest: string
    readonly currentDigest: string
    readonly sourceProjectCode: string
    readonly sourceAudienceScope: CloudAudienceScope
  }[]
  readonly restrictedSourceAudienceScope?: CloudAudienceScope | undefined
  readonly matchedContinuationFiles?: readonly LocalDisclosureEvidenceFileMatch[] | undefined
}

/** Result of transitioning an active local project session into multi-member collaboration. */
export interface ProjectSessionCollaborationTransitionResult {
  readonly workspaceId: string
  readonly sessionId: string
  readonly epoch: number
  readonly transitionedToCollaboration: true
  readonly cancelledAgentCount: number
  readonly personalCredentialTainted: boolean
}

/** Live credential task-scope status for a Desktop project session. */
export interface ProjectSessionCredentialStatus {
  readonly workspaceId: string
  readonly sessionId: string
  readonly mode: 'local_single_user' | 'collaborative' | 'cloud_project'
  readonly epoch: number
  readonly transitionedToCollaboration: boolean
  readonly personalCredentialTainted: boolean
}

/** One recorded downloaded cloud continuation eligible for unambiguous Desktop re-upload. */
export interface CloudDownloadedContinuationView {
  readonly localPath: string
  readonly fileName: string
  readonly originProjectCode: string
  readonly originRelativePath: string
  readonly downloadedDigest: string
  readonly sourceAudienceScope: CloudAudienceScope
  readonly downloadedAt: number
  readonly liveState: 'unchanged' | 'modified' | 'missing' | 'invalid_type' | 'too_large' | 'unreadable'
  readonly currentDigest: string | null
  readonly currentByteLength: number | null
  readonly contentType: string | null
}

/** Input to upload an asset into a cloud project's immutable vault via chunked transfer. */
export interface CloudProjectAssetUploadInput {
  readonly projectCode: string
  readonly relativePath: string
  readonly contentType: string
  readonly contentBase64: string
  readonly expectedBaseDigest: string | null
  readonly operationId: string
  readonly destinationAudienceScope?: CloudAudienceScope | undefined
  readonly disclosure?: CloudProjectDisclosureEvidence | undefined
  readonly sourceWorkspaceId?: string | undefined
  readonly sourceLocalPath?: string | undefined
  /** Browser-supplied bare file name from `<input type="file">`; never treated as a verified canonical path. */
  readonly sourceFileName?: string | undefined
  /** Exact live SHA-256 inspected by the user when uploading a verified recorded downloaded continuation directly. */
  readonly expectedContinuationDigest?: string | undefined
}

/** Input to download an immutable vault asset to a local directory with atomic verification. */
export interface CloudProjectAssetDownloadInput {
  readonly projectCode: string
  readonly relativePath: string
  readonly destinationDir: string
  readonly expectedDigest?: string | undefined
}

/** Result of downloading a cloud project asset to a local path. */
export interface CloudProjectAssetDownloadResult {
  readonly localPath: string
  readonly digest: string
  readonly byteLength: number
  /** Server-authoritative vault source audience scope (`narrow`, `project_members`, or `organization_wide`). */
  readonly sourceAudienceScope?: CloudAudienceScope | undefined
}

/** Input to mutate a cloud project's transactional Plan board under optimistic concurrency. */
export interface CloudProjectPlanMutateInput {
  readonly projectCode: string
  readonly expectedRevision: number
  readonly operationId: string
  readonly operations: readonly CloudProjectPlanMutationOp[]
}

/** Result of mutating a cloud project's Plan board. */
export interface CloudProjectPlanMutateResult {
  readonly plan: CloudProjectPlanBoardView
  readonly idempotentReplay: boolean
}

/** Result of uploading an asset to a cloud project's immutable vault. */
export interface CloudProjectAssetUploadResult {
  readonly asset: CloudProjectAssetItemView
  readonly idempotentReplay: boolean
}

/** Input to remove an asset from a cloud project's vault. */
export interface CloudProjectAssetRemoveInput {
  readonly projectCode: string
  readonly relativePath: string
  readonly reason?: string | undefined
}

/** Input to search a cloud project's confined headless knowledge base. */
export interface CloudProjectKbRetrieveInput {
  readonly projectCode: string
  readonly query: string
  readonly layer?: 'raw' | 'all' | undefined
  readonly limit?: number | undefined
}

/** Input to read one verified source excerpt from a cloud project's knowledge base. */
export interface CloudProjectKbReadInput {
  readonly projectCode: string
  readonly path?: string | undefined
  readonly passageId?: string | undefined
  readonly maxChars?: number | undefined
}

/** Input to admit an idempotent content-bound private cloud project assignment. */
export interface CloudProjectAssignmentSubmitInput {
  readonly projectCode: string
  readonly assignmentId: string
  readonly planItemId?: string | null | undefined
  readonly targetKind: 'employee' | 'standing_team'
  readonly targetId: string
  readonly standingTeamTemplate?: CloudStandingTeamTemplate | null | undefined
  readonly prompt: string
  readonly pinnedAssetDigests?: readonly string[] | undefined
}

/** Result of admitting a private cloud project assignment. */
export interface CloudProjectAssignmentSubmitResult {
  readonly assignment: CloudProjectAssignmentView
  readonly idempotentReplay: boolean
}

/** Input to cancel an owner-scoped private cloud project assignment. */
export interface CloudProjectAssignmentCancelInput {
  readonly projectCode: string
  readonly assignmentId: string
  readonly reason?: string | undefined
}

/** Input to preview or submit a digest-bound cloud project handoff. */
export interface CloudProjectHandoffInput {
  readonly sourceProjectCode: string
  readonly destinationProjectCode: string
  readonly destinationAudienceScope: CloudAudienceScope
  readonly summary: string
  readonly deliverables: readonly CloudProjectHandoffDeliverable[]
  readonly citations: readonly CloudProjectHandoffCitation[]
  readonly rawPersonalConnectorSnippets?: readonly string[] | undefined
  readonly renewedReviewApprovalId?: string | undefined
  readonly explicitReleaseApprovalId?: string | undefined
  readonly explicitReleaseApprovalIds?: readonly string[] | undefined
  readonly sourceWorkspaceId?: string | undefined
}

/** Input to submit a confirmed digest-bound cloud project handoff for manager review. */
export interface CloudProjectHandoffSubmitInput {
  readonly handoffId: string
  readonly expectedHandoffDigest: string
  readonly expectedDestinationProjectCode: string
  readonly expectedDestinationAudienceScope: CloudAudienceScope
}

/** Input to cancel a pending cloud project handoff package. */
export interface CloudProjectHandoffCancelInput {
  readonly handoffId: string
  readonly reason?: string | undefined
}

/**
 * Optional Host capability bridge connecting `ctx.projectWorkspaces` to the enrolled
 * organization member's pinned HTTPS Linux Project Hub without exposing SSH or host admin controls.
 */
export interface CloudProjectHubBridge {
  listJoinedProjects(): Promise<CloudJoinedProjectsResult>
  getProjectOverview(projectCode: string): Promise<CloudProjectOverview>
  mutatePlan(input: CloudProjectPlanMutateInput): Promise<CloudProjectPlanMutateResult>
  uploadAsset(input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult>
  downloadAssetToLocal(input: CloudProjectAssetDownloadInput): Promise<CloudProjectAssetDownloadResult>
  removeAsset(input: CloudProjectAssetRemoveInput): Promise<CloudProjectAssetItemView>
  retrieveKb(input: CloudProjectKbRetrieveInput): Promise<CloudProjectKbRetrieveView>
  readKb(input: CloudProjectKbReadInput): Promise<CloudProjectKbReadView>
  submitAssignment(input: CloudProjectAssignmentSubmitInput): Promise<CloudProjectAssignmentSubmitResult>
  cancelAssignment(input: CloudProjectAssignmentCancelInput): Promise<CloudProjectAssignmentView>
  previewHandoff(input: CloudProjectHandoffInput): Promise<CloudProjectHandoffPreviewView>
  submitHandoff(input: CloudProjectHandoffSubmitInput): Promise<CloudProjectHandoffPackageView>
  cancelHandoff(input: CloudProjectHandoffCancelInput): Promise<CloudProjectHandoffPackageView>
  readHandoff(handoffId: string): Promise<CloudProjectHandoffPackageView>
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

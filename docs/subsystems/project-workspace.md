# Project Workspace Subsystem

English | [中文](project-workspace.zh.md)

The Project Workspace subsystem owned by [`@deepseek-ai/dsh-experimental-project-workspace`](../../packages/experimental/project-workspace/README.md) (`ctx.projectWorkspaces`, `ProjectWorkspaceService`) and implemented for Desktop by [`@deepseek-ai/dsh-experimental-desktop-project-workspace`](../../packages/experimental/desktop-project-workspace/README.md) (`ctx.desktopProjectWorkspace`, `DesktopProjectWorkspaceProvider`) organizes durable `WorkspaceId`-keyed project configuration, transactional Plan boards, chronological Activity, canonical `@` mentions, scoped credentials and permissions, and optional joined Cloud Project Workspaces over enrolled-device HTTPS.

Source: [`packages/experimental/project-workspace/src/index.ts`](../../packages/experimental/project-workspace/src/index.ts), [`packages/experimental/project-workspace/src/types.ts`](../../packages/experimental/project-workspace/src/types.ts), [`packages/experimental/project-workspace/src/cloud-types.ts`](../../packages/experimental/project-workspace/src/cloud-types.ts), and [`packages/experimental/desktop-project-workspace/src/index.ts`](../../packages/experimental/desktop-project-workspace/src/index.ts)

## Local project workspace seam

`ProjectWorkspaceService` keys every project by its live `WorkspaceId` rather than a raw filesystem path and persists local state inside per-workspace SQLite databases at monotonic `PROJECT_WORKSPACE_SCHEMA_VERSION = 4` (with `CLOUD_DISCLOSURE_SCHEMA_VERSION = 1`). `ProjectBundle` and `UpdateProjectBundleRequest` manage instructions, ordered Ask Knowledge library ids, standing team defaults, skills, confirmed credential bindings (`ProjectCredentialBinding`), and opt-in `PROJECT_PLAN.md` export settings (`ProjectPlanExportResult`). `ProjectSnapshot` exports shareable project metadata while omitting credentials, permission grants, and private tasks or cards.

The transactional Plan board (`ProjectPlanBoard`, `ProjectPlanCard`, `ProjectPlanStatus`, `ProjectPlanPriority`) enforces optimistic `expectedRevision` checks across `CreateProjectPlanCardRequest`, `UpdateProjectPlanCardRequest`, `MoveProjectPlanCardRequest`, and `DeleteProjectPlanCardRequest`. Both Plan queries and Activity listings (`ProjectActivityEntry`) and session summaries (`ProjectSessionSummary`) project by `ProjectProjectionAudience` (`'local-owner'` vs `'shared'`) so private cards, sessions, and links never appear in shared projections.

## Session binding, mentions, and durable events

`SubmitProjectComposerRequest` and `SubmitProjectComposerResult` create or reuse a workspace Session, resolve localized or English canonical `@` mentions (`ProjectMentionKind`, `ResolvedProjectMention`) with exact model-visible bodies, attach ordered Ask Knowledge libraries, and record durable Session events before advancing local SQLite projections. Existing sessions inherit immutable configuration at creation so later project edits never rewrite earlier sessions.

- `project/session-bound` — immutable `ProjectSessionBinding` frozen at session creation and projected by `projectSessionBinding`.
- `project/mentions` — cumulative `ResolvedProjectMention` payloads and rollback replacements projected by `projectMentions`.

Desktop also projects adopted and post-attach titles through `projectAdoptedTitle` and exposes complete workbench read models (`ProjectWorkspaceOverview`, `ProjectScopedGrantItem`) through `ctx.desktopProjectWorkspace`.

## Scoped credentials and collaboration disclosure

Local project bundles admit only explicitly confirmed non-secret references (`ProjectCredentialBinding`). When an active local session enters collaborative or cloud execution, `transitionSessionToCollaboration` returns `ProjectSessionCollaborationTransitionResult` with a monotonic scope epoch, persists task-scope restrictions for the root session and delegated children, and surfaces live state through `ProjectSessionCredentialStatus`. Before any file crosses a sharing route, `inspectLocalDisclosureEvidence` returns `LocalDisclosureEvidence` (with per-file `LocalDisclosureEvidenceFileMatch` origins preserving both `'narrow'` and `'project_members'` ceilings across unchanged downloads, private task deliverables, and locally modified continuations without tainting unrelated clean sibling files).

## Joined Cloud Project Workspaces

When an enrolled Desktop member registers a `CloudProjectHubBridge` through `registerCloudBridge` / `getCloudBridge`, `ctx.desktopProjectWorkspace` proxies organization-scoped cloud operations over pinned HTTPS without exposing host administration or SSH controls. Read models include `CloudJoinedProjectsResult`, `CloudProjectOverview`, `CloudProjectAssetItemView`, and `CloudDownloadedContinuationView` (returned by `listDownloadedCloudContinuations` strictly from `_meta/cloud-disclosure.sqlite` with direct non-symlink path verification so nested, private-deliverable, and multi-origin downloaded continuations keep exact `CloudDisclosureSourceOrigin` project and scope ceilings even when unchanged, require live source-project manager explicit release bound to content digest, destination project, and scope for any project change or widening with rechecks at final commit, enforce separate digest-bound renewed approval when modified, and fail closed on unverifiable browser file names); structured mutations and workflows use `CloudProjectPlanMutateInput` / `CloudProjectPlanMutateResult`, `CloudProjectAssetUploadInput` / `CloudProjectAssetUploadResult`, `CloudProjectAssetDownloadInput` / `CloudProjectAssetDownloadResult`, `CloudProjectAssetRemoveInput`, `CloudProjectKbRetrieveInput` / `CloudProjectKbRetrieveView`, `CloudProjectKbReadInput` / `CloudProjectKbReadView`, `CloudProjectAssignmentSubmitInput` / `CloudProjectAssignmentSubmitResult`, `CloudProjectAssignmentCancelInput` / `CloudProjectAssignmentView`, `CloudProjectHandoffInput` / `CloudProjectHandoffPreviewView` / `CloudProjectHandoffSubmitInput` / `CloudProjectHandoffCancelInput` / `CloudProjectHandoffPackageView`, and `CloudProjectDisclosureReviewRequestInput` / `CloudProjectDisclosureReviewRequestResult` / `CloudProjectDisclosureCancelInput` / `CloudProjectDisclosureApprovalView`.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdesktopprojectworkspace--desktopprojectworkspaceremote"></a>

### `ctx.desktopProjectWorkspace` — `DesktopProjectWorkspaceRemote`

Thin Typert RPC gateway exposing local Project Workspace operations to the Desktop Client UI under the `desktopProjectWorkspace/*` namespace.

```ts cordis-catalog
/**
 * Fetch the complete read model for one registered workspace.
 * @param input - Target workspace identity.
 * @returns Complete project overview.
 */
@Remote getOverview(input: { readonly workspaceId: string }): Promise<ProjectWorkspaceOverview>

/**
 * Update a project's declarative bundle under optimistic `expectedRevision`.
 * @param input - Bundle update payload and expected revision.
 * @returns Updated project bundle.
 */
@Remote updateBundle(input: { readonly workspaceId: string readonly expectedRevision: number readonly instructions?: string readonly knowledgeLibraryIds?: readonly string[] readonly standingTeamId?: string | null readonly skillNames?: readonly string[] readonly credentialRefs?: readonly { readonly kind: 'ref' | 'key' readonly identifier: string readonly label?: string readonly confirmLocalUser?: boolean }[] readonly planExportEnabled?: boolean }): Promise<ProjectBundle>

/**
 * Confirm a local credential reference explicitly for one project.
 * @param input - Workspace and non-secret credential reference identity.
 * @returns Recorded confirmation metadata.
 */
@Remote confirmCredentialBinding(input: { readonly workspaceId: string readonly kind: 'ref' | 'key' readonly identifier: string readonly label?: string }): Promise<ProjectCredentialBinding>

/**
 * Return a sanitized project snapshot excluding credentials, grants, and private items.
 * @param input - Target workspace identity.
 * @returns Sanitized project snapshot.
 */
@Remote exportSnapshot(input: { readonly workspaceId: string }): Promise<ProjectSnapshot>

/**
 * Create a Plan card under optimistic `expectedRevision`.
 * @param input - Card creation payload and expected board revision.
 * @returns Created card and board revision.
 */
@Remote createPlanCard(input: { readonly workspaceId: string readonly expectedRevision: number readonly title: string readonly description?: string readonly status?: ProjectPlanStatus readonly priority?: ProjectPlanPriority readonly assigneeKind?: 'unassigned' | 'member' | 'team' readonly assigneeId?: string | null readonly assigneeLabel?: string | null readonly linkedSessionId?: string readonly isPrivate?: boolean }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>

/**
 * Update a Plan card under optimistic `expectedRevision`.
 * @param input - Card mutation payload and expected card revision.
 * @returns Updated card and board revision.
 */
@Remote updatePlanCard(input: { readonly workspaceId: string readonly cardId: string readonly expectedRevision: number readonly title?: string readonly description?: string readonly status?: ProjectPlanStatus readonly priority?: ProjectPlanPriority readonly assigneeKind?: 'unassigned' | 'member' | 'team' readonly assigneeId?: string | null readonly assigneeLabel?: string | null readonly linkedSessionId?: string | null readonly isPrivate?: boolean }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>

/**
 * Move a Plan card across columns or positions under optimistic `expectedRevision`.
 * @param input - Move target and expected board revision.
 * @returns Moved card and board revision.
 */
@Remote movePlanCard(input: { readonly workspaceId: string readonly cardId: string readonly expectedRevision: number readonly status: ProjectPlanStatus readonly position?: number }): Promise<{ readonly card: ProjectPlanCard; readonly boardRevision: number }>

/**
 * Delete a Plan card under optimistic `expectedRevision`.
 * @param input - Card identity and expected board revision.
 * @returns Updated board revision.
 */
@Remote deletePlanCard(input: { readonly workspaceId: string readonly cardId: string readonly expectedRevision: number }): Promise<{ readonly boardRevision: number }>

/**
 * Export or reconcile opt-in path-safe `PROJECT_PLAN.md`.
 * @param input - Workspace identity and reconciliation mode.
 * @returns Export or reconciliation status and digest.
 */
@Remote exportPlanMarkdown(input: { readonly workspaceId: string readonly mode?: 'safe' | 'reconcile' | 'overwrite' }): Promise<ProjectPlanExportResult>

/**
 * Submit a prompt with canonical `@` mentions from the persistent composer.
 * @param input - Composer submission payload.
 * @returns Session identity, immutable binding, and resolved mentions.
 */
@Remote submitComposer(input: { readonly workspaceId: string readonly sessionId?: string readonly prompt: string readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[] readonly isPrivate?: boolean readonly title?: string }): Promise<SubmitProjectComposerResult>

/**
 * Issue a confined expiring task- or workspace-scoped permission grant.
 * @param input - Scoped grant request parameters.
 * @returns Issued grant summary.
 */
@Remote grantScopedPermission(input: { readonly scope: 'task' | 'workspace' readonly mode: 'workspace-write' readonly capabilities: readonly ('filesystem' | 'command')[] readonly workspaceId: string readonly sessionId?: string readonly ttlMs: number }): Promise<ProjectScopedGrantItem>

/**
 * Revoke an active scoped permission grant immediately and durably.
 * @param input - Target grant identity.
 * @returns Revocation confirmation.
 */
@Remote revokeScopedPermission(input: { readonly grantId: string }): Promise<{ readonly revoked: true }>

/**
 * Discover joined cloud projects over the enrolled member device without exposing SSH or host admin controls.
 * Returns `{ enrolled: false, projects: [] }` offline when no cloud bridge is registered.
 * @returns Joined cloud project discovery snapshot.
 */
@Remote listJoinedCloudProjects(): Promise<CloudJoinedProjectsResult>

/**
 * Load the complete authorized read model for one joined cloud project.
 * @param input - Target project code.
 * @returns Joined cloud project overview (summary, plan, activity, assets, assignments, handoffs).
 */
@Remote getCloudProjectOverview(input: { readonly projectCode: string }): Promise<CloudProjectOverview>

/**
 * Apply transactional Plan edits to a joined cloud project under `expectedRevision`.
 * @param input - Cloud plan mutation payload.
 * @returns Updated plan board and idempotent replay flag.
 */
@Remote mutateCloudPlan(input: CloudProjectPlanMutateInput): Promise<CloudProjectPlanMutateResult>

/**
 * Transition an active local project session and any delegated seats into multi-member collaboration.
 * @param input - Target workspace identity, session identity, and optional mode/reason.
 * @returns Transition receipt with new monotonic epoch and cancelled agent count.
 */
@Remote transitionSessionToCollaboration(input: { readonly workspaceId: string readonly sessionId: string readonly targetMode?: 'collaborative' | 'cloud_project' readonly reason?: string }): Promise<ProjectSessionCollaborationTransitionResult>

/**
 * Inspect live credential task-scope status for a workspace-bound Desktop session.
 * @param input - Target workspace identity and session identity.
 * @returns Current credential scope status or null.
 */
@Remote getSessionCredentialStatus(input: { readonly workspaceId: string readonly sessionId: string }): Promise<ProjectSessionCredentialStatus | null>

/**
 * List locally recorded downloaded cloud continuations from `_meta/cloud-disclosure.sqlite`
 * with live modification state and SHA-256 digest for unambiguous Desktop single-file re-upload.
 * Never scans arbitrary directories or reads paths outside recorded downloads.
 * @returns Recorded downloaded continuation entries ordered by most recent download first.
 */
@Remote listDownloadedCloudContinuations(): Promise<readonly CloudDownloadedContinuationView[]>

/**
 * Upload an immutable asset into a joined cloud project vault via resumable chunked transfer.
 * Enforces live Desktop personal-credential taint, unchanged narrow-audience preservation,
 * unambiguous recorded continuation resolution, and locally modified continuation evidence
 * BEFORE transfer.
 * @param input - Payload or verified recorded continuation path, expected base digest, and operation ID.
 * @returns Committed vault asset record and idempotent replay flag.
 */
@Remote uploadCloudAsset(input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult>

/**
 * Download an immutable cloud vault asset on demand into a local directory with SHA-256 verification.
 * Records downloaded continuation metadata locally so subsequent local edits require renewed review.
 * @param input - Project code, relative path, destination directory, and optional expected digest.
 * @returns Verified local path, digest, and byte length.
 */
@Remote downloadCloudAssetToLocal(input: CloudProjectAssetDownloadInput): Promise<CloudProjectAssetDownloadResult>

/**
 * Remove an asset from a cloud project vault and invalidate its KB derivatives.
 * @param input - Project code, relative path, and optional reason.
 * @returns Updated removed asset record.
 */
@Remote removeCloudAsset(input: CloudProjectAssetRemoveInput): Promise<CloudProjectAssetItemView>

/**
 * Search a joined cloud project's confined headless knowledge base using explicit `raw` or `all` layers.
 * @param input - Project code, search query, explicit layer, and limit.
 * @returns Source-verified retrieval hits and denied unverified/removed counts.
 */
@Remote retrieveCloudKb(input: CloudProjectKbRetrieveInput): Promise<CloudProjectKbRetrieveView>

/**
 * Read one verified source document or passage from a joined cloud project's knowledge base.
 * @param input - Project code, raw path or passage ID, and maxChars.
 * @returns Source-verified excerpt and digest.
 */
@Remote readCloudKb(input: CloudProjectKbReadInput): Promise<CloudProjectKbReadView>

/**
 * Admit an idempotent content-bound private cloud assignment to a published employee or qualified standing team.
 * @param input - Assignment parameters, target identity, prompt, and optional pinned vault digests.
 * @returns Admitted assignment record and idempotent replay flag.
 */
@Remote submitCloudAssignment(input: CloudProjectAssignmentSubmitInput): Promise<CloudProjectAssignmentSubmitResult>

/**
 * Cancel one owner-scoped private cloud project assignment.
 * @param input - Project code, assignment ID, and optional reason.
 * @returns Updated cancelled assignment record.
 */
@Remote cancelCloudAssignment(input: CloudProjectAssignmentCancelInput): Promise<CloudProjectAssignmentView>

/**
 * Preview redacted handoff deliverables, citations, and exact digest before confirmation.
 * Blocks personal-connector tainted workspaces and snippets locally before any network transmission.
 * @param input - Handoff source, destination, summary, deliverables, and citations.
 * @returns Redacted preview, redaction count, and bound SHA-256 digest.
 */
@Remote previewCloudHandoff(input: CloudProjectHandoffInput): Promise<CloudProjectHandoffPreviewView>

/**
 * Submit a confirmed digest-bound handoff package for designated project manager review.
 * @param input - Handoff payload bound to `expectedHandoffDigest`.
 * @returns Persisted handoff package awaiting manager review.
 */
@Remote submitCloudHandoff(input: CloudProjectHandoffSubmitInput): Promise<CloudProjectHandoffPackageView>

/**
 * Cancel a pending handoff package.
 * @param input - Handoff ID and optional reason.
 * @returns Cancelled handoff package.
 */
@Remote cancelCloudHandoff(input: CloudProjectHandoffCancelInput): Promise<CloudProjectHandoffPackageView>

/**
 * Read an approved and delivered handoff export after live recipient and source reauthorization.
 * @param input - Target handoff identifier.
 * @returns Authorized immutable handoff export package.
 */
@Remote readCloudHandoff(input: { readonly handoffId: string }): Promise<CloudProjectHandoffPackageView>

/**
 * Request a renewed disclosure or explicit audience release review through the single manager
 * review inbox (`CloudProjectPublicationService`).
 * @param input - Project code, exact 64-hex SHA-256 content digest, target audience scope, and optional context.
 * @returns Pending disclosure review record and linked single-inbox publication ID.
 */
@Remote requestCloudDisclosureReview( input: CloudProjectDisclosureReviewRequestInput, ): Promise<CloudProjectDisclosureReviewRequestResult>

/**
 * Cancel a pending renewed disclosure review request as the requester or designated project manager.
 * @param input - Approval identifier and optional reason.
 * @returns Cancelled disclosure review record.
 */
@Remote cancelCloudDisclosureReview( input: CloudProjectDisclosureCancelInput, ): Promise<CloudProjectDisclosureApprovalView>

/**
 * List renewed disclosure review requests and active approvals visible to the member on a project.
 * @param input - Project code filter.
 * @returns Visible renewed disclosure review records ordered newest-first.
 */
@Remote listCloudDisclosureApprovals( input: { readonly projectCode: string }, ): Promise<readonly CloudProjectDisclosureApprovalView[]>

/**
 * List project-owned schedules, execution history, dedicated agent identity ACL/lifecycle,
 * and host-configured tenant ceilings visible to an authorized member on a joined project.
 * @param input - Target project code.
 * @returns Project schedules overview.
 */
@Remote listCloudProjectSchedules( input: { readonly projectCode: string }, ): Promise<CloudProjectSchedulesOverview>

/**
 * List execution and delivery occurrence history for a project's schedules.
 * @param input - Project code and optional schedule rule UUID filter.
 * @returns Ordered project schedule occurrence history.
 */
@Remote listCloudProjectScheduleOccurrences( input: { readonly projectCode: string; readonly scheduleRuleId?: string | undefined }, ): Promise<readonly CloudProjectScheduleOccurrenceView[]>

/**
 * Prepare pinned TLS metadata and a single-use Ed25519 `actionProof` for a designated
 * project manager mutating a project schedule via OS-native confirmation.
 * @param input - Project code, exact schedule action, and canonical payload.
 * @returns Native confirmation broker context (never exposes raw device bearer tokens or private keys).
 */
@Remote prepareCloudProjectScheduleBroker(input: { readonly projectCode: string readonly action: CloudProjectScheduleActionKind readonly payload: CloudJsonObject }): Promise<CloudProjectScheduleBrokerPrepared>
```

Source: [`packages/experimental/desktop-project-workspace/src/index.ts`](../../packages/experimental/desktop-project-workspace/src/index.ts)

<a id="ctxprojectworkspaces--projectworkspaceservice-abstract-seam"></a>

### `ctx.projectWorkspaces` — `ProjectWorkspaceService` (abstract seam)

Abstract Service Definition for `ctx.projectWorkspaces`. Subclass, implement storage and runtime integration, and mount the provider plugin.

```ts cordis-catalog
/**
 * Register the enrolled-device Cloud Project Hub bridge on this Host context.
 * Returns a disposer suitable for `ctx.effect()`.
 * @param bridge - Enrolled-device HTTPS Cloud Project Hub bridge implementation.
 * @returns Disposer restoring the offline-only state.
 */
registerCloudBridge(bridge: CloudProjectHubBridge): () => void

/**
 * Return the active Cloud Project Hub bridge when enrolled, or undefined in offline mode.
 * @returns Active cloud bridge or undefined.
 */
getCloudBridge(): CloudProjectHubBridge | undefined

/**
 * Transition an active local project session (and any delegated subagent or team seats)
 * from private single-user mode into multi-member collaboration: invalidates personal
 * credentials ahead of resolution, aborts in-flight calls and seats, and contains late results.
 *
 * @param request - Target workspace identity, session identity, and optional transition mode/reason.
 * @returns Transition receipt with new monotonic epoch and cancelled agent count.
 */
transitionSessionToCollaboration(request: { readonly workspaceId: WorkspaceId readonly sessionId: SessionId readonly targetMode?: 'collaborative' | 'cloud_project' | undefined readonly reason?: string | undefined }): Promise<ProjectSessionCollaborationTransitionResult>

/**
 * Inspect live Desktop credential taint and downloaded-continuation modification evidence for
 * a workspace or selected files before they cross any upload, attachment, publication, or handoff route.
 *
 * @param request - Target workspace identity or workspace root path, plus optional files to inspect.
 * @returns Local Desktop disclosure evidence.
 */
inspectLocalDisclosureEvidence(request: { readonly workspaceId?: WorkspaceId | undefined readonly workspacePath?: string | undefined readonly files?: readonly { readonly relativePath: string; readonly sha256: string }[] | undefined }): Promise<LocalDisclosureEvidence>

/**
 * Inspect live credential task-scope status for a workspace-bound Desktop session.
 *
 * @param request - Target workspace identity and session identity.
 * @returns Current credential task-scope status, or null when no scope is active.
 */
getSessionCredentialStatus(request: { readonly workspaceId: WorkspaceId readonly sessionId: SessionId }): Promise<ProjectSessionCredentialStatus | null>

/**
 * Durably record a downloaded cloud vault or continuation artifact digest so local modifications
 * require renewed publication review even after a Desktop restart.
 *
 * @param localPath - Absolute local destination path of the downloaded cloud asset.
 * @param record - Cloud project, relative path, downloaded SHA-256 digest, and source audience scope.
 */
recordDownloadedCloudAsset( localPath: string, record: { readonly projectCode: string readonly relativePath: string readonly downloadedDigest: string readonly sourceAudienceScope: 'narrow' | 'project_members' | 'organization_wide' }, ): void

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
abstract confirmCredentialBinding(request: { readonly workspaceId: WorkspaceId readonly kind: 'ref' | 'key' readonly identifier: string readonly label?: string }): Promise<ProjectCredentialBinding>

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
abstract queryPlan(request: { readonly workspaceId: WorkspaceId readonly audience?: ProjectProjectionAudience readonly status?: ProjectPlanStatus }): Promise<ProjectPlanBoard>

/**
 * Create a Plan card transactionally under `expectedRevision`.
 * @param request - Card fields and expected board revision.
 * @returns Created card and updated board revision.
 */
abstract createPlanCard(request: CreateProjectPlanCardRequest): Promise<{ readonly card: ProjectPlanCard readonly boardRevision: number }>

/**
 * Update a Plan card transactionally under `expectedRevision`.
 * @param request - Updated fields and expected card revision.
 * @returns Updated card and board revision.
 */
abstract updatePlanCard(request: UpdateProjectPlanCardRequest): Promise<{ readonly card: ProjectPlanCard readonly boardRevision: number }>

/**
 * Move a Plan card across status columns or positions under `expectedRevision`.
 * @param request - Move parameters and expected board revision.
 * @returns Moved card and updated board revision.
 */
abstract movePlanCard(request: MoveProjectPlanCardRequest): Promise<{ readonly card: ProjectPlanCard readonly boardRevision: number }>

/**
 * Delete a Plan card transactionally under `expectedRevision`.
 * @param request - Target card id and expected board revision.
 * @returns Updated board revision.
 */
abstract deletePlanCard(request: DeleteProjectPlanCardRequest): Promise<{ readonly boardRevision: number }>

/**
 * Export or reconcile opt-in path-safe `PROJECT_PLAN.md` inside the workspace.
 * Rejects symlinks, escapes, disabled exports, and unacknowledged external edits.
 * @param request - Workspace id and reconciliation mode.
 * @returns Export/reconciliation outcome.
 */
abstract exportPlanMarkdown(request: { readonly workspaceId: WorkspaceId readonly mode?: 'safe' | 'reconcile' | 'overwrite' }): Promise<ProjectPlanExportResult>

/**
 * List chronological project Activity entries for the requested audience.
 * @param request - Workspace id, audience, and optional limit.
 * @returns Ordered activity entries.
 */
abstract listActivity(request: { readonly workspaceId: WorkspaceId readonly audience?: ProjectProjectionAudience readonly limit?: number }): Promise<readonly ProjectActivityEntry[]>

/**
 * List project-bound sessions for the requested audience (private titles and
 * links never leak to `'shared'` projections).
 * @param request - Workspace id and audience.
 * @returns Project session summaries.
 */
abstract listProjectSessions(request: { readonly workspaceId: WorkspaceId readonly audience?: ProjectProjectionAudience }): Promise<readonly ProjectSessionSummary[]>

/**
 * Resolve canonical `@asset`, `@todo`, `@expert`, and `@skill` mentions
 * against live project sources into exact model-visible text blocks.
 * @param request - Workspace id and raw composer text plus optional explicit mentions.
 * @returns Resolved canonical mentions with exact entity content.
 */
abstract resolveMentions(request: { readonly workspaceId: WorkspaceId readonly text: string readonly explicitMentions?: readonly { readonly kind: ProjectMentionKind; readonly target: string }[] readonly audience?: ProjectProjectionAudience }): Promise<readonly ResolvedProjectMention[]>

/**
 * Create a new session inheriting the immutable resolved project bundle, or
 * submit to an existing project session, logging required `project/session-bound`
 * and `project/mentions` events with exact model-visible content.
 * @param request - Composer submission request.
 * @returns Session identity, immutable binding, and resolved mentions.
 */
abstract submitComposer(request: SubmitProjectComposerRequest): Promise<SubmitProjectComposerResult>
```

Types: [SessionId](core.md) · [WorkspaceId](workspace.md)

Source: [`packages/experimental/project-workspace/src/index.ts`](../../packages/experimental/project-workspace/src/index.ts)
<!-- END GENERATED cordis-surface -->

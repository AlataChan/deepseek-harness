# 项目工作区子系统

[English](project-workspace.md) | 中文

由 [`@deepseek-ai/dsh-experimental-project-workspace`](../../packages/experimental/project-workspace/README.zh.md)（`ctx.projectWorkspaces`、`ProjectWorkspaceService`）拥有、并由 [`@deepseek-ai/dsh-experimental-desktop-project-workspace`](../../packages/experimental/desktop-project-workspace/README.zh.md)（`ctx.desktopProjectWorkspace`、`DesktopProjectWorkspaceProvider`）在桌面端实现的项目工作区子系统，围绕持久化 `WorkspaceId` 组织项目配置、事务性 Plan 看板、时间序 Activity、规范 `@` 提及、作用域凭据与权限，以及通过已注册设备 HTTPS 接入的云端项目工作区。

源码：[`packages/experimental/project-workspace/src/index.ts`](../../packages/experimental/project-workspace/src/index.ts)、[`packages/experimental/project-workspace/src/types.ts`](../../packages/experimental/project-workspace/src/types.ts)、[`packages/experimental/project-workspace/src/cloud-types.ts`](../../packages/experimental/project-workspace/src/cloud-types.ts) 与 [`packages/experimental/desktop-project-workspace/src/index.ts`](../../packages/experimental/desktop-project-workspace/src/index.ts)

## 本地项目工作区接缝

`ProjectWorkspaceService` 按活跃 `WorkspaceId`（而非原始路径）索引每个项目，并在按工作区隔离的 SQLite 数据库中以单调递增的 `PROJECT_WORKSPACE_SCHEMA_VERSION = 4`（以及 `CLOUD_DISCLOSURE_SCHEMA_VERSION = 1`）持久化本地状态。`ProjectBundle` 与 `UpdateProjectBundleRequest` 管理指令、有序 Ask Knowledge 知识库 ID、常设班子默认项、技能、经确认的凭据引用（`ProjectCredentialBinding`）以及可选的 `PROJECT_PLAN.md` 导出配置（`ProjectPlanExportResult`）。`ProjectSnapshot` 导出可共享的项目元数据，同时排除凭据、权限授予以及私密任务或卡片。

事务性 Plan 看板（`ProjectPlanBoard`、`ProjectPlanCard`、`ProjectPlanStatus`、`ProjectPlanPriority`）在 `CreateProjectPlanCardRequest`、`UpdateProjectPlanCardRequest`、`MoveProjectPlanCardRequest` 与 `DeleteProjectPlanCardRequest` 上强制执行乐观锁 `expectedRevision` 检查。Plan 查询、Activity 列表（`ProjectActivityEntry`）与会话摘要（`ProjectSessionSummary`）均按 `ProjectProjectionAudience`（`'local-owner'` 与 `'shared'`）投影，确保私密卡片、会话与链接不会出现在共享投影中。

## 会话绑定、提及与持久事件

`SubmitProjectComposerRequest` 与 `SubmitProjectComposerResult` 创建或复用工作区 Session，将中文或英文规范 `@` 提及（`ProjectMentionKind`、`ResolvedProjectMention`）解析为模型可见的精确正文，按顺序挂载 Ask Knowledge 知识库，并在推进本地 SQLite 投影前记录持久 Session 事件。已有会话在创建时继承不可变配置，后续项目编辑不会改写既有会话。

- `project/session-bound`：在会话创建时冻结的不可变 `ProjectSessionBinding`，由 `projectSessionBinding` 投影。
- `project/mentions`：累计的 `ResolvedProjectMention` 载荷与回滚替换记录，由 `projectMentions` 投影。

桌面端还通过 `projectAdoptedTitle` 投影接管与挂载后标题，并通过 `ctx.desktopProjectWorkspace` 向工作台暴露完整只读视图（`ProjectWorkspaceOverview`、`ProjectScopedGrantItem`）。

## 作用域凭据与协作披露

本地项目配置包仅允许显式确认的非明文引用（`ProjectCredentialBinding`）。当本地活跃会话转入协作或云端执行时，`transitionSessionToCollaboration` 返回带单调 epoch 的 `ProjectSessionCollaborationTransitionResult`，为根会话及委派子会话持久化任务级作用域限制，并通过 `ProjectSessionCredentialStatus` 暴露实时状态。在任意文件跨越共享路由前，`inspectLocalDisclosureEvidence` 返回 `LocalDisclosureEvidence`（含逐文件 `LocalDisclosureEvidenceFileMatch` 来源记录，在未修改下载文件、私密任务交付物与本地改动续作上同时保留 `'narrow'` 与 `'project_members'` 上限，且不误污同目录无关本地新文件）。

## 已加入的云端项目工作区

当已注册桌面成员通过 `registerCloudBridge` / `getCloudBridge` 注册 `CloudProjectHubBridge` 后，`ctx.desktopProjectWorkspace` 经由固定证书 HTTPS 代理组织作用域云端操作，而不暴露宿主机管理或 SSH 控制。只读模型包括 `CloudJoinedProjectsResult`、`CloudProjectOverview`、`CloudProjectAssetItemView` 与 `CloudDownloadedContinuationView`（由 `listDownloadedCloudContinuations` 严格基于 `_meta/cloud-disclosure.sqlite` 与直接非符号链接路径核验返回，确保嵌套、私密交付物与多来源已下载续作在未修改时同样保留精确的 `CloudDisclosureSourceOrigin` 来源项目与披露范围上限，对跨项目变更或扩大范围强制要求来源项目在任负责人绑定摘要、目标项目与范围的显式放行并在最终提交时重检，对本地修改独立要求绑定摘要的负责人复审，并在浏览器文件名无法核验来源时安全闭合拒绝）；结构化变更与工作流使用 `CloudProjectPlanMutateInput` / `CloudProjectPlanMutateResult`、`CloudProjectAssetUploadInput` / `CloudProjectAssetUploadResult`、`CloudProjectAssetDownloadInput` / `CloudProjectAssetDownloadResult`、`CloudProjectAssetRemoveInput`、`CloudProjectKbRetrieveInput` / `CloudProjectKbRetrieveView`、`CloudProjectKbReadInput` / `CloudProjectKbReadView`、`CloudProjectAssignmentSubmitInput` / `CloudProjectAssignmentSubmitResult`、`CloudProjectAssignmentCancelInput` / `CloudProjectAssignmentView`、`CloudProjectHandoffInput` / `CloudProjectHandoffPreviewView` / `CloudProjectHandoffSubmitInput` / `CloudProjectHandoffCancelInput` / `CloudProjectHandoffPackageView`，以及 `CloudProjectDisclosureReviewRequestInput` / `CloudProjectDisclosureReviewRequestResult` / `CloudProjectDisclosureCancelInput` / `CloudProjectDisclosureApprovalView`。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [SessionId](core.zh.md) · [WorkspaceId](workspace.zh.md)

Source: [`packages/experimental/project-workspace/src/index.ts`](../../packages/experimental/project-workspace/src/index.ts)
<!-- END GENERATED cordis-surface -->

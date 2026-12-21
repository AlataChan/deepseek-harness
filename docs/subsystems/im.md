# Instant messaging subsystem

English | [中文](im.zh.md)

The instant messaging (IM) subsystem provides multi-tenant chat admission, authenticated operator bindings, receipt tracking, and runtime execution isolation. Ingress plugins validate incoming platform events and WebSocket messages and admit them into durable queues before returning platform ACKs. Runtime services manage isolated agent sessions with strict fail-closed operator verification and durable conversation mappings. The [Feishu IM package](../../packages/experimental/im-feishu/README.md) implements the Feishu adapter.

## Ingress admission

The ingress service listens for incoming platform messages, authenticates operator bindings, and commits messages into durable storage before acknowledging the platform delivery. Ingress and runtime run in separate isolated processes.

## Tenant runtime

The tenant runtime manages active agent sessions mapped to external conversations. It validates operator authorization, enforces private working directories, reconciles session logs asynchronously, and flushes sessions on shutdown.

## Cloud organization hub and desktop bridge

When resident TLS administration is enabled, the Linux tenant runtime exposes enrolled-device HTTPS workflows for shared employees, single-inbox publication and handoff reviews, artifact continuations, clarifications, scheduled deliveries, institution connectors, and resident project assignments. The [Desktop IM package](../../packages/experimental/desktop-im/README.md) owns the Desktop Remote enrollment, publishing, and inbox schemas, while the [Feishu IM package](../../packages/experimental/im-feishu/README.md) owns the Linux runtime services, stores, and IPC contracts.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdesktopim--desktopim"></a>

### `ctx.desktopIm` — `DesktopIm`

Remote service with two independently owned channel controllers.

```ts cordis-catalog
/** Read both channel configurations and live status.
 * @returns Non-secret configuration and connection status for both platforms.
 */
@Remote async list(): Promise<ImSnapshot[]>

/**
 * Save a connection without enabling it.
 * @param channel - Selected platform.
 * @param config - Non-secret form settings.
 * @param secret - Replacement secret or blank to retain.
 * @returns Saved OFF status.
 */
@Remote async save(channel: ImChannel, config: ConnectionConfig, secret: string): Promise<ImSnapshot>

/** Apply the operator's enabled choice and await its outcome.
 * @param channel - Selected platform.
 * @param enabled - Explicit ON/OFF choice.
 * @returns Settled lifecycle status.
 */
@Remote async setEnabled(channel: ImChannel, enabled: boolean): Promise<ImSnapshot>

/**
 * Authenticate a saved connection without executing tasks.
 * @param channel - Saved platform connection.
 * @returns Probe completion; no message admission or model invocation.
 */
@Remote async test(channel: ImChannel): Promise<ImSnapshot>

/**
 * Start a temporary local guided pairing listener with a short-lived single-use challenge code.
 * Requires the channel to be disabled and preserves existing saved settings until confirmation.
 * @param channel - Target platform.
 * @param input - App ID, secret (blank only for the same saved app), and optional expected private chat ID.
 * @returns Redacted status containing the active listening attempt and copyable challenge code.
 */
@Remote async beginPairing(channel: ImChannel, input: BeginPairingInput): Promise<ImSnapshot>

/**
 * Cancel an active local guided pairing attempt and close its transient transport.
 * @param channel - Target platform.
 * @param attemptId - Optional expected attempt ID; mismatches are rejected.
 * @returns Redacted status with preserved saved settings and cancelled pairing state.
 */
@Remote async cancelPairing(channel: ImChannel, attemptId?: string): Promise<ImSnapshot>

/**
 * Explicitly confirm a verified local guided pairing attempt and save the binding in OFF state.
 * Derives app, organization, chat, and sender IDs strictly from server-side matched state.
 * @param channel - Target platform.
 * @param input - Matched attempt ID and local workspace/provider/model execution settings.
 * @returns Saved OFF status ready for explicit operator enablement.
 */
@Remote async confirmPairing(channel: ImChannel, input: ConfirmPairingInput): Promise<ImSnapshot>

/**
 * Configure the authenticated TLS 1.3 Linux runtime endpoint for the participant room.
 * @param input - HTTPS endpoint URL and optional CA PEM or leaf SHA-256 certificate pin.
 * @returns Updated non-secret room configuration status.
 */
@Remote async configureParticipantRoom(input: ParticipantRoomEndpointInput): Promise<ParticipantRoomStatus>

/**
 * Read non-secret status of the desktop participant-room endpoint and pairing.
 * @returns Configured endpoint and persisted non-secret identifiers.
 */
@Remote async getParticipantRoomStatus(): Promise<ParticipantRoomStatus>

/**
 * Mint a desktop room connection. The operator cookie is not a participant identity.
 * @returns The connection id and the private-chat confirmation code.
 */
@Remote async beginParticipantRoom(): Promise<{ readonly connectionId: string; readonly code: string; readonly expiresAt: string }>

/**
 * Read the room for the persisted or host-minted connection. A person id is not accepted.
 * @param connectionId - Optional explicit connection id returned by `beginParticipantRoom`.
 * @param taskId - Optional task on that connection.
 * @returns The room read, active pairing challenge, unconfigured notice, or denial with no task body.
 */
@Remote async readParticipantRoom(connectionId?: string, taskId?: string): Promise<DesktopParticipantRoomRead>

/**
 * Read non-secret status of the Linux resident administration endpoint, enrollment, and local Feishu ownership.
 * @returns Redacted resident administration status.
 */
@Remote async getResidentAdminStatus(): Promise<ResidentAdminStatus>

/**
 * Verify a prospective member URL using the administrator's trusted TLS fingerprint.
 * @param input - Reachable organization endpoint and its certificate details.
 * @returns Whether the reachable service belongs to the enrolled tenant.
 */
@Remote async probeCloudMemberEndpoint(input: MemberEndpoint): Promise<boolean>

/**
 * Configure the pinned TLS 1.3 endpoint for the Linux resident administration service.
 * @param input - Clean `https://` URL and optional CA PEM or leaf SHA-256 certificate pin.
 * @returns Updated non-secret resident administration status.
 */
@Remote async configureResidentAdmin(input: ResidentAdminEndpointInput): Promise<ResidentAdminStatus>

/**
 * Verify the pinned Linux TLS 1.3 server and negotiate protocol versions and capabilities
 * before sending any bootstrap secret.
 * @returns Negotiated protocol version, live Linux capabilities, and updated status.
 */
@Remote async probeResidentAdmin(): Promise<CloudProbeResult>

/**
 * Negotiate protocol and exchange the expiring single-use bootstrap secret for a revocable
 * tenant-scoped admin token kept strictly in Desktop Host credentials.
 * @param input - Single-use bootstrap secret and optional label.
 * @returns Updated non-secret resident administration status.
 */
@Remote async enrollResidentAdmin(input: ResidentAdminEnrollInput): Promise<ResidentAdminStatus>

/**
 * Rotate the active tenant admin credential on Linux and replace the stored desktop credential.
 * @param label - Optional replacement token label.
 * @returns Updated non-secret resident administration status.
 */
@Remote async rotateResidentAdminToken(label?: string): Promise<ResidentAdminStatus>

/**
 * List real locally authored employees and standing teams from `ctx.assistants`
 * with roster compatibility and local-only dependency summaries.
 * @returns Publishable and inspectable local candidates.
 */
@Remote async listPublishCandidates(): Promise<readonly PublishCandidate[]>

/**
 * Derive an explicit portable release manifest from a real locally authored employee or standing team
 * and run desktop preflight against the live negotiated Linux inventory (or portable baseline when offline).
 * @param input - Local entity selection, workspace folder, approved relative paths, and optional overrides.
 * @returns Derived manifest, desktop preflight report, applied remediations, and inventory source.
 */
@Remote async preflightCloudRelease(input: CloudPreflightInput): Promise<CloudPreflightResult>

/**
 * Derive the portable release manifest and submit it over TLS 1.3 to Linux for independent validation.
 * @param input - Local entity selection, workspace folder, and approved relative paths.
 * @returns Derived manifest, desktop preflight report, and independent Linux validation report.
 */
@Remote async validateCloudReleaseOnServer(input: CloudPreflightInput): Promise<CloudServerValidationResult>

/**
 * Stage a derived portable release manifest and its approved files privately on the Linux service.
 * @param input - Local entity selection, workspace folder, approved files, and optional uploadRequestId.
 * @returns Staged Linux revision record, validation report, uploadRequestId, and idempotency flag.
 */
@Remote async stageCloudRelease(input: CloudStageInput): Promise<CloudStageResult>

/**
 * Promote a staged verified revision on Linux with compare-and-swap against the previous active revision.
 * @param input - Target revision ID, expected active revision ID, optional request ID, and ingress toggle.
 * @returns Activated revision and active deployment state.
 */
@Remote async activateCloudRelease(input: CloudActivateInput): Promise<CloudActivateResult>

/**
 * Roll back future runs on Linux to an earlier verified revision with compare-and-swap.
 * @param input - Target prior revision ID, expected current active revision ID, and optional request ID.
 * @returns Activated rolled-back revision and active deployment state.
 */
@Remote async rollbackCloudRelease(input: CloudRollbackInput): Promise<CloudActivateResult>

/**
 * Inspect active revision, revision history, bound Feishu routes, active challenges, and redacted audit log.
 * @returns Redacted operational snapshot from the Linux resident service.
 */
@Remote async inspectResidentService(): Promise<CloudInspectResult>

/**
 * Transfer ownership of a locally configured Feishu App ID to the cloud resident service by durably
 * recording intent, cancelling local pairing, disabling and draining the local listener, and verifying stop.
 * @param appId - Feishu App ID to stop locally before cloud binding.
 * @returns Updated resident administration status.
 */
@Remote async transferLocalFeishuOwnership(appId: string): Promise<ResidentAdminStatus>

/**
 * Verify no conflicting local Feishu listener is active for `appId` and durably record a local
 * cloud ownership hold before the OS-isolated native broker activates cloud ingress or binds a group.
 * @param appId - Feishu App ID being claimed by cloud.
 * @returns Updated resident administration status.
 */
@Remote async prepareLocalFeishuForCloudClaim(appId: string): Promise<ResidentAdminStatus>

/**
 * Clear a durable local Feishu transfer hold after the OS-isolated native administrator broker
 * receives server-confirmed listener stop from Linux `/v1/admin/feishu/release`.
 * @param appId - Released Feishu App ID.
 * @param releaseProof - Server-confirmed release proof fields.
 * @returns Updated resident administration status.
 */
@Remote async recordCloudFeishuReleaseVerified( appId: string, releaseProof: { readonly released: true; readonly listenerStopped: true; readonly releasedAt: string }, ): Promise<ResidentAdminStatus>

/**
 * Shut down cloud task admission and obtain server-confirmed Feishu WebSocket listener stop
 * for `appId`, releasing the local Desktop transfer hold only after the server confirms stop.
 * @param appId - Feishu App ID to release from cloud back to local Desktop.
 * @param releaseRequestId - Optional persistent idempotency request ID for retry recovery.
 * @returns Confirmed server listener stop metadata and updated resident administration status.
 */
@Remote async releaseCloudFeishuOwnership(appId: string, releaseRequestId?: string): Promise<CloudReleaseOwnershipResult>

/**
 * Start a short-lived single-use guided Feishu group binding challenge on Linux after verifying
 * no local listener actively owns the same App ID.
 * @param input - App ID, project code, target revision ID, authorized Feishu sender, and optional TTL.
 * @returns Challenge metadata and one-time copyable code.
 */
@Remote async beginResidentGroupBinding(input: CloudGroupBindingBeginInput): Promise<CloudGroupBindingBeginResult>

/**
 * Read the redacted status of an active guided Feishu group binding challenge.
 * @param challengeId - Challenge UUID.
 * @returns Updated redacted challenge status including captured group chat ID once matched.
 */
@Remote async getResidentGroupBindingStatus(challengeId: string): Promise<CloudGroupChallengeClient>

/**
 * Confirm a captured guided Feishu group binding challenge, committing the route and enabling admission.
 * @param input - Challenge ID, App ID, bot Open ID, recipient policy, group readability, and named approvers.
 * @returns Committed group route and confirmed challenge.
 */
@Remote async confirmResidentGroupBinding(input: CloudGroupBindingConfirmInput): Promise<CloudGroupBindingConfirmResult>

/**
 * Cancel a pending or captured guided Feishu group binding challenge without activating any route.
 * @param challengeId - Challenge UUID.
 * @returns Cancelled challenge status.
 */
@Remote async cancelResidentGroupBinding(challengeId: string): Promise<CloudGroupChallengeClient>

/**
 * Read the non-secret v2 organization connection summary, enrolled member device metadata,
 * pending enrollment verification code, and saved local publish draft.
 * @returns Non-secret organization connection status.
 */
@Remote async getCloudOrgConnectionStatus(): Promise<CloudOrgConnectionSummary>

/**
 * Inspect a trusted organization invitation over pinned TLS 1.3 BEFORE joining so Desktop displays
 * verified organization name and intended member identity without requiring Feishu.
 * @param input - Invitation code and optional endpoint/pin configuration.
 * @returns Verified organization and intended member identity.
 */
@Remote async inspectCloudInvite(input: CloudInviteInspectInput): Promise<CloudInviteInspectResult>

/**
 * Claim a trusted organization invitation using a fresh Ed25519 device key pair and return the
 * verification code for administrator confirmation.
 * @param input - Invitation code, optional endpoint/pin configuration, and device label.
 * @returns Verification code and updated connection summary.
 */
@Remote async claimCloudInvite(input: CloudInviteClaimInput): Promise<CloudInviteClaimResult>

/**
 * Complete a confirmed organization invitation enrollment and store only the member device credential.
 * @param enrollmentId - Optional pending enrollment UUID.
 * @returns Updated connected organization summary.
 */
@Remote async completeCloudInvite(enrollmentId?: string): Promise<CloudOrgConnectionSummary>

/**
 * Begin first-device administrator enrollment on the companion side (generates Ed25519 key pair
 * and signed device proof; native Rust broker owns SSH verification and `AdminSession` custody).
 * @param input - Member ID, optional endpoint/pin configuration, and device label.
 * @returns Challenge payload handed to the native Rust administrator broker.
 */
@Remote async beginFirstAdminCloudEnrollment(input: CloudFirstAdminBeginInput): Promise<CloudFirstAdminBeginResult>

/**
 * Persist only the member device credential and non-secret metadata after the native Rust broker
 * completed first-admin enrollment and kept `adminSession.sessionToken` strictly in Rust RAM.
 * @param input - Redacted enrollment output from the native Rust broker.
 * @returns Updated connected organization summary.
 */
@Remote async saveEnrolledFirstAdminDevice(input: CloudSaveFirstAdminDeviceInput): Promise<CloudOrgConnectionSummary>

/**
 * Start an SSH administrator session challenge using the enrolled device credential and return
 * the signed device proof payload for the native Rust administrator broker.
 * @returns Challenge payload handed to the native Rust broker.
 */
@Remote async beginCloudAdminSessionChallenge(): Promise<CloudAdminChallengeBeginResult>

/**
 * Revoke the current desktop device on Linux and wipe its local device credentials.
 * @param reason - Optional revocation reason recorded in the Linux audit log.
 * @returns Updated disconnected organization summary.
 */
@Remote async revokeOwnCloudDevice(reason?: string): Promise<CloudOrgConnectionSummary>

/**
 * Disconnect the local desktop from the organization while keeping local authoring data intact.
 * @returns Updated disconnected organization summary.
 */
@Remote async disconnectCloudOrg(): Promise<CloudOrgConnectionSummary>

/**
 * Persist a local cloud-publishing draft so a disconnected user returns straight to their chosen
 * employee or standing team after enrolling into an organization.
 * @param draft - Selected local entity and optional file/audience draft.
 * @returns Updated organization summary carrying the draft.
 */
@Remote async saveCloudPublishDraft(draft: CloudPublishDraft): Promise<CloudOrgConnectionSummary>

/**
 * Clear any saved local cloud-publishing draft.
 * @returns Updated organization summary without a pending draft.
 */
@Remote async clearCloudPublishDraft(): Promise<CloudOrgConnectionSummary>

/**
 * Enumerate safe workspace files with byte sizes and SHA-256 digests for the release file picker.
 * @param workspaceDir - Absolute local workspace directory path.
 * @returns Bounded file picker candidate list.
 */
@Remote async listWorkspaceReleaseFiles(workspaceDir: string): Promise<WorkspaceReleaseFileListResult>

/**
 * Submit an immutable candidate release into Linux's durable approval inbox using the enrolled
 * member device credential (works completely without Feishu).
 * @param input - Release selection, workspace files, audience scope, and optional summary note.
 * @returns Created publication request, staged revision, validation report, and idempotency flag.
 */
@Remote async submitCloudPublicationRequest(input: CloudPublicationRequestSubmitInput): Promise<CloudPublicationRequestSubmitResult>

/**
 * List online employees and the organization publishing policy.
 * @returns The tenant catalog.
 */
@Remote async listSharedEmployees(): Promise<SharedEmployeeCatalog>

/**
 * Publish a reviewed employee directly to the organization.
 * @param input - Selected local revision, reviewed files and confirmed audience.
 * @returns The active employee revision.
 */
@Remote async publishSharedEmployee(input: CloudPublicationRequestSubmitInput): Promise<SharedEmployeePublishResult>

/**
 * List private cloud conversations for this employee and member.
 * @param employeeId - Published employee identifier.
 * @returns Member-owned conversation titles.
 */
@Remote async listSharedEmployeeChats(employeeId: string): Promise<SharedEmployeeChats>

/**
 * Read a private conversation from the organization runtime.
 * @param input - Employee and conversation identifiers.
 * @returns The conversation transcript.
 */
@Remote async readSharedEmployeeChat(input: ReadSharedEmployeeChat): Promise<SharedEmployeeChat>

/**
 * Send a turn to the employee on Linux.
 * @param input - Message and stable turn identifier.
 * @returns The updated transcript.
 */
@Remote async sendSharedEmployeeMessage(input: SendSharedEmployeeMessage): Promise<SharedEmployeeChat>

/**
 * List durable publication requests from Linux's server-backed inbox without requiring Feishu.
 * @param filter - Optional status filter or search query (including request ID).
 * @returns Pending count, admin role flag, total count, and full request summaries.
 */
@Remote async listCloudPublicationRequests(filter?: { readonly status?: CloudPublicationRequestClient['status'] | undefined readonly query?: string | undefined }): Promise<CloudPublicationInboxResult>

/**
 * Look up a single durable publication request by exact request ID without requiring Feishu.
 * @param requestId - Publication request UUID.
 * @returns Exact publication request record including diff summary and notification states.
 */
@Remote async getCloudPublicationRequest(requestId: string): Promise<CloudPublicationRequestClient>

/**
 * Query live web capability readiness, active employee effective grants, monotonic
 * authorization sequence, and active disablements from Linux.
 * @returns Authenticated capability status snapshot, or `null` when unsupported or disconnected.
 */
@Remote async getCloudCapabilityStatus(): Promise<CloudCapabilityStatusClient | null>

/**
 * List authorized cloud tasks for the enrolled organization device.
 * @param filter - Optional project code filter.
 * @returns Authorized task progress, attachments, and deliverables.
 */
@Remote async listCloudTasks(filter?: { readonly projectCode?: string | undefined }): Promise<readonly CloudAuthorizedTaskClient[]>

/**
 * Fetch live progress, attachments, and deliverables for one authorized cloud task.
 * @param taskId - Cloud task identifier.
 * @returns Authorized task details.
 */
@Remote async getCloudTask(taskId: string): Promise<CloudAuthorizedTaskClient>

/**
 * List immutable versioned artifacts visible to the enrolled organization device.
 * @param filter - Optional task or project code filter.
 * @returns Authorized artifact versions.
 */
@Remote async listCloudArtifacts(filter?: { readonly taskId?: string | undefined readonly projectCode?: string | undefined }): Promise<readonly CloudArtifactVersionClient[]>

/**
 * Download and atomically import a digest-verified cloud artifact into a user-owned local folder
 * for local Desktop continuation (never pushes edits back to Linux).
 * @param input - Artifact UUID, destination directory, optional filename, and collision policy.
 * @returns Verified local path, digest, chunk count, and continuation reference.
 */
@Remote async importCloudArtifact(input: CloudArtifactImportInput): Promise<CloudArtifactImportResult>

/**
 * List durably persisted local continuation records surviving UI unmount and Desktop reload.
 * @param filter - Optional task ID or project code filter.
 * @returns Persisted local continuation records annotated with file and session availability.
 */
@Remote async listCloudContinuations(filter?: { readonly taskId?: string | undefined readonly projectCode?: string | undefined }): Promise<readonly CloudContinuationRecordClient[]>

/**
 * Verify a persisted local continuation record's regular file and pre-link digest before
 * creating or reopening its local Desktop Session.
 * @param continuationId - Persisted continuation UUID.
 * @returns Verified local continuation record.
 */
@Remote async verifyCloudContinuation(continuationId: string): Promise<CloudContinuationRecordClient>

/**
 * Persist the verified link between a durable local continuation record and its local Desktop
 * Workspace and Session so the continuation survives reload.
 * @param input - Continuation UUID, local Workspace ID, local Session ID, and Session title.
 * @returns Updated durable local continuation record.
 */
@Remote async linkCloudContinuationSession(input: CloudContinuationLinkInput): Promise<CloudContinuationRecordClient>

/**
 * Submit a project-owner private-to-group publication request pinned to exact task, revision,
 * material digest or immutable artifact version, and bound group destination.
 * @param input - Task ID, destination chat ID, payload kind, and text or artifact coordinates.
 * @returns Durable publication record and idempotency flag.
 */
@Remote async requestCloudProjectPublication(input: CloudProjectPublicationRequestInput): Promise<{ readonly record: CloudProjectPublicationRecordClient readonly idempotentReplay: boolean }>

/**
 * List durable project-owner publication records visible to the enrolled member (separate from host-admin inbox).
 * @param filter - Optional project code or lifecycle state filter.
 * @returns Durable project publication records.
 */
@Remote async listCloudProjectPublications(filter?: { readonly projectCode?: string | undefined readonly state?: CloudProjectPublicationStateClient | undefined }): Promise<readonly CloudProjectPublicationRecordClient[]>

/**
 * Look up a single durable project-owner publication record by UUID.
 * @param publicationId - Project publication UUID.
 * @returns Durable publication record with viewer role.
 */
@Remote async getCloudProjectPublication(publicationId: string): Promise<CloudProjectPublicationRecordClient>

/**
 * Dispatch an approved project-owner publication to its bound group after live pre-send checks.
 * @param publicationId - Project publication UUID.
 * @returns Updated durable publication record.
 */
@Remote async dispatchCloudProjectPublication(publicationId: string): Promise<{ readonly record: CloudProjectPublicationRecordClient }>

/**
 * Read the truthful Linux Phase C capability readiness snapshot (scheduling, standing teams,
 * declarative workflows, and Feishu/DingTalk per-feature qualification).
 * @returns Verified Phase C readiness snapshot.
 */
@Remote async getCloudPhaseCReadiness(): Promise<CloudPhaseCReadinessClient>

/**
 * List durable follow-up clarifications visible to the enrolled organization member.
 * @param filter - Optional project, task, or state filter.
 * @returns Matching clarification records.
 */
@Remote async listCloudClarifications(filter?: { readonly projectCode?: string | undefined readonly taskId?: string | undefined readonly state?: 'pending' | 'answered' | 'expired' | 'cancelled' | undefined }): Promise<readonly CloudClarificationClient[]>

/**
 * Answer a pending follow-up clarification as the authorized asker and resume the original task/session.
 * @param input - Clarification UUID and non-empty answer text.
 * @returns Updated clarification record and resumed execution outcome.
 */
@Remote async answerCloudClarification(input: { readonly clarificationId: string readonly answerText: string }): Promise<CloudClarificationAnswerResultClient>

/**
 * List durable cloud schedules visible to the enrolled organization member.
 * @param filter - Optional project or lifecycle state filter.
 * @returns Matching schedules.
 */
@Remote async listCloudSchedules(filter?: { readonly projectCode?: string | undefined readonly state?: 'active' | 'paused' | 'stopped' | 'completed' | undefined }): Promise<readonly CloudScheduleClient[]>

/**
 * Fetch one cloud schedule and its occurrence history.
 * @param scheduleRuleId - Schedule UUID.
 * @returns Schedule record and ordered occurrences.
 */
@Remote async getCloudSchedule(scheduleRuleId: string): Promise<{ readonly schedule: CloudScheduleClient readonly occurrences: readonly CloudScheduleOccurrenceClient[] }>

/**
 * List scheduled execution & delivery occurrences visible to the enrolled organization member.
 * @param filter - Optional schedule, project, or delivery status filter.
 * @returns Matching occurrence records.
 */
@Remote async listCloudScheduleOccurrences(filter?: { readonly scheduleRuleId?: string | undefined readonly projectCode?: string | undefined readonly deliveryStatus?: 'pending' | 'sent' | 'platform_accepted' | 'uncertain' | 'suppressed' | 'failed' | undefined }): Promise<readonly CloudScheduleOccurrenceClient[]>

/**
 * Read the tenant's non-secret DingTalk route config, live listener state, participants, and bound groups.
 * @returns DingTalk channel status snapshot.
 */
@Remote async getCloudDingTalkStatus(): Promise<CloudDingTalkOrgStatusClient>

/**
 * Prepare pinned TLS metadata and a single-use action-bound Ed25519 proof for a designated
 * non-host manager to confirm a project publication decision or uncertain-delivery reconciliation
 * natively without exposing the long-lived device bearer token or private key to the renderer.
 * @param input - Publication UUID, exact intended action, and optional reconciliation coordinates.
 * @returns Live publication record, pinned TLS trust anchor, and single-use `actionProof`.
 */
@Remote async prepareCloudProjectPublicationBroker( input: CloudProjectPublicationBrokerPrepareInput, ): Promise<CloudProjectPublicationBrokerContext>

/**
 * Read the versioned Phase D institution connector readiness snapshot.
 * @returns Phase D readiness snapshot, or null when the connected server does not support manifest v5.
 */
@Remote async getCloudPhaseDReadiness(): Promise<CloudPhaseDReadinessClient | null>

/**
 * List enrolled non-secret Phase D connector resources visible to this enrolled device.
 * @param filter - Optional projectCode filter.
 * @returns Enrolled connector resource records.
 */
@Remote async listCloudConnectorResources( filter?: { readonly projectCode?: string | undefined }, ): Promise<readonly CloudConnectorResourceClient[]>

/**
 * Preview one configured Feishu Base record with strict field projection under caller permissions.
 * @param resourceId - Enrolled connector resource identifier.
 * @returns Strictly projected fields and canonical digest.
 */
@Remote async previewCloudConnectorResource(resourceId: string): Promise<CloudConnectorPreviewClient>

/**
 * Prepare an inert single-field business write intent for Desktop approval.
 * @param input - Target resource ID, proposed plain-text marker value, and optional metadata.
 * @returns Persisted `prepared` write record.
 */
@Remote async prepareCloudConnectorWrite(input: CloudConnectorWritePrepareInput): Promise<CloudConnectorWriteClient>

/**
 * List durable Phase D connector write intents visible to this enrolled device.
 * @param filter - Optional project, resource, task, or state filter.
 * @returns Matching durable write records.
 */
@Remote async listCloudConnectorWrites(filter?: { readonly projectCode?: string | undefined readonly resourceId?: string | undefined readonly taskId?: string | undefined readonly state?: CloudConnectorWriteClient['state'] | undefined }): Promise<readonly CloudConnectorWriteClient[]>

/**
 * Prepare pinned TLS metadata and a single-use action-bound Ed25519 proof for native
 * Desktop confirmation of a Phase D connector write decision or reconciliation.
 * @param input - Write UUID and exact action (`approve`, `reject`, or `reconcile`).
 * @returns Live write record, pinned TLS trust anchor, and single-use `actionProof`.
 */
@Remote async prepareCloudConnectorWriteBroker( input: CloudConnectorWriteBrokerPrepareInput, ): Promise<CloudConnectorWriteBrokerContext>

/**
 * Execute an already-approved Phase D connector write after live pre-dispatch rechecks.
 * @param input - Write UUID and optional expected binding digest.
 * @returns Durable post-dispatch write record and idempotent replay flag.
 */
@Remote async executeCloudConnectorWrite(input: { readonly writeId: string readonly expectedBindingDigest?: string | undefined }): Promise<{ readonly write: CloudConnectorWriteClient; readonly idempotentReplay: boolean }>

/** Register a generic card kind on the existing Feishu connection.
 * @param kind - Explicit card action kind.
 * @param consumer - Callback receiving normalized SDK identity and the configured binding.
 * @returns Registration disposer; the caller owns its effect lifetime.
 */
registerCardConsumer(kind: string, consumer: CardConsumer): () => void

/** Read the already-owned online Feishu card channel.
 * @returns Current channel, or undefined while disabled, offline or closing.
 */
cardChannel(): CardChannel | undefined
```

Source: [`packages/experimental/desktop-im/src/index.ts`](../../packages/experimental/desktop-im/src/index.ts)

<a id="ctximgateway--imgatewayhandle"></a>

### `ctx.imGateway` — `ImGatewayHandle`

Handle provided on `ctx.imGateway` for read-only inspection and tests.

Source: [`packages/experimental/im-feishu/src/gateway-plugin.ts`](../../packages/experimental/im-feishu/src/gateway-plugin.ts)

<a id="ctximingress--ingressservice"></a>

### `ctx.imIngress` — `IngressService`

Durable inbound admission and an explicitly owned dispatcher.

```ts cordis-catalog
/**
 * Attach a pairing-only group binding challenge consumer so cloud ingress can capture
 * authenticated single-use `@bot + code` challenges before a group route is committed.
 * @param intake - Group binding challenge consumer.
 */
attachGroupBindingChallengeIntake(intake: GroupBindingChallengeIntake | undefined): void

/**
 * Attach a pairing-only participant verification intake consumer so cloud ingress can capture
 * authenticated 1:1 private DM verification codes before granting per-user access.
 * @param intake - Participant verification challenge consumer.
 */
attachParticipantVerificationChallengeIntake(intake: ParticipantVerificationChallengeIntake | undefined): void

/**
 * Attach the ingress-owned deployment route generation store so admitted deliveries carry
 * their pinned deployment generation, honor committed dynamic Feishu group routes, and retain
 * previous mappings until settled.
 *
 * @param store - Durable ingress deployment route store.
 * @param defaultOperators - Optional map of DSH `targetTenantId` -> authorized fallback `operatorId` for bound group routes.
 * @param scheduledDeliveryStore - Optional durable scheduled/clarification outbound store for verifying quoted bot replies.
 * @param projectScheduledDeliveryStore - Optional separate P2 project scheduled outbound store.
 */
attachDeploymentRouteStore( store: IngressDeploymentRouteStore | undefined, defaultOperators?: Readonly<Record<string, string>>, scheduledDeliveryStore?: IngressScheduledDeliveryStore, projectScheduledDeliveryStore?: IngressProjectScheduledDeliveryStore, ): void

/**
 * Select the exact authenticated private operator binding for a desktop-managed DingTalk stream.
 * @param binding - Validated binding for this process configuration. It is replaced on restart.
 */
attachManagedDingTalkBinding(binding: OperatorBindingRecord): void

/**
 * Attach a bounded platform resource downloader for inbound attachments transferred over IPC chunks.
 *
 * @param downloader - Platform resource downloader (e.g., `FeishuTransport`).
 * @param limits - Optional validated attachment size and chunk limits.
 */
attachAttachmentDownloader( downloader: IngressAttachmentDownloader | undefined, limits?: InboundAttachmentLimitsInput, ): void

/**
 * Whether at least one static or dynamically committed bound Feishu group route is currently active.
 *
 * @returns True when periodic group membership refresh should run.
 */
hasActiveGroupRoute(): boolean

/**
 * Resolve the currently active static or dynamically bound Feishu group route for an inbound message.
 *
 * @param message - Provider, app, Feishu org tenant, chat ID, and chat type.
 * @returns Matching registered group route, or undefined when absent or ingress is disabled.
 */
resolveGroupRouteForMessage(message: { readonly provider: 'feishu' | 'dingtalk' readonly appId: string readonly tenantId: string readonly chatId: string readonly chatType: 'p2p' | 'group' readonly replyToMessageId?: string | undefined }): RegisteredGroupRoute | undefined

/**
 * Authorize every delivery, including retries; persist before returning the platform ACK.
 * @param event - Platform-authenticated, normalized human private-chat message.
 * @returns Stable request ID and whether this delivery already existed.
 */
handleIncomingMessage(event: IncomingImMessage): Promise<IngressAcceptResult>

/**
 * Run one recovery/dispatch pass. The profile owns scheduling and error reporting.
 * @returns Completion of the shared pass; concurrent calls never start duplicate dispatchers.
 */
dispatchPending(): Promise<void>

/**
 * Poll pending Stage 3 / cloud manager-approved publication prompts and dispatches when wired.
 * @returns Completion of one publication poll pass (no-op when publication bridge is absent).
 */
async pollPublications(): Promise<void>

/**
 * Fetch authoritative group membership and push it to each registered tenant runtime
 * for both static project groups and dynamically bound cloud deployment group routes.
 * When no project group is active, this is a no-op.
 * @returns Resolution after each tenant runtime records its observation.
 */
async syncGroupAudience(): Promise<void>

/**
 * Serialize live binding administration and card decisions at one ingress authority.
 * @param deliveryKey - Canonical identity selected from a stored delivery.
 * @param operation - Bounded work authorized for the current binding.
 * @returns Operation result; queued revocation takes effect before subsequent decisions.
 */
withAuthorizedBinding<T>(deliveryKey: string, operation: (binding: OperatorBindingRecord) => Promise<T>): Promise<T>

/**
 * Serialize a durable binding-key authority check against concurrent revocations.
 * @param bindingKey - Durable operator binding key.
 * @param operation - Bounded work authorized only while the durable binding remains active.
 * @returns Operation result; throws {@link OperatorBindingUnavailableError} when absent or revoked.
 */
withAuthorizedBindingKey<T>(bindingKey: string, operation: (binding: OperatorBindingRecord) => Promise<T>): Promise<T>

/**
 * Revoke through this method, rather than directly editing the live backing domain.
 * @param bindingKey - Administrator-selected binding key.
 * @returns Durable revocation; active-delivery cancellation failures propagate without undoing revocation.
 */
revokeBinding(bindingKey: string): Promise<void>

/**
 * Persist a newly verified active private-DM operator binding through the serialized binding
 * queue. Atomically checks every stored row for this sender in `(provider, appId, tenantId)`,
 * refusing both reactivation of any revoked row and overwriting an active private-DM binding
 * on a different chat.
 *
 * @param binding - Verified active operator binding to store.
 * @returns `'activated'`, `'revoked'`, or `'conflict'`.
 */
activatePairedBinding(binding: OperatorBindingRecord): Promise<'activated' | 'revoked' | 'conflict'>

/**
 * Roll back an unconfirmed active self-service operator binding inside the serialized binding
 * queue if a downstream pairing step fails or observes a concurrent revocation/rotation.
 * Never deletes a durably revoked binding row, and when `expectedClaimId` is provided never
 * deletes a row whose `enrollmentClaimId` does not match.
 *
 * @param bindingKey - Encoded operator binding key.
 * @param expectedClaimId - Optional durable enrollment claim ID required before deleting.
 * @returns Resolution after rollback.
 */
rollbackPairedBinding(bindingKey: string, expectedClaimId?: string): Promise<void>

/**
 * Stop accepting messages and wait for the owned admission queue, binding operations, and dispatcher to settle.
 * Settled task rejections belong to their callers and do not prevent shutdown storage close or lease release.
 * @returns Completion after owned work settles; child deadlines belong to their providers.
 */
close(): Promise<void>
```

Source: [`packages/experimental/im-feishu/src/ingress.ts`](../../packages/experimental/im-feishu/src/ingress.ts)

<a id="ctximruntime--tenantruntimeservice"></a>

### `ctx.imRuntime` — `TenantRuntimeService`

Race-safe tenant admission using public Agent and Session methods.

```ts cordis-catalog
/**
 * Attach the durable first-DM self-service pairing and owner approval service owned by this runtime.
 *
 * @param service - Reconciled self-service pairing service.
 */
attachSelfServicePairing(service: SelfServicePairingService): void

/**
 * Read the opt-in first-DM self-service pairing service when configured on this runtime.
 *
 * @returns Active self-service pairing service, or undefined when disabled.
 */
getSelfServicePairing(): SelfServicePairingService | undefined

/**
 * Attach or update the runtime publication service (used when cloud deployment publication
 * is mounted alongside `adminTls`).
 *
 * @param publication - Durable manager-approved text publication service.
 */
attachPublicationService(publication: RuntimePublicationService): void

/**
 * Read the active runtime publication service when configured.
 *
 * @returns Runtime publication service or undefined.
 */
getPublicationService(): RuntimePublicationService | undefined

/**
 * Attach the tenant-owned cloud deployment store so each admitted delivery pins its active
 * revision, generation, and snapshot version atomically at admission time.
 *
 * @param store - Sole-writer tenant cloud deployment store.
 */
attachCloudDeploymentStore(store: CloudDeploymentStore): void

/**
 * Read the attached tenant cloud deployment store when enabled on this runtime.
 *
 * @returns Active cloud deployment store, or undefined when disabled.
 */
getCloudDeploymentStore(): CloudDeploymentStore | undefined

/**
 * Attach Phase D connector service for manifest v5 effective tool resolution and
 * delivery-time recipient readability verification of referenced business records.
 *
 * @param connectorService - Durable Phase D connector service.
 */
attachCloudConnectorService(connectorService: CloudConnectorService | undefined): void

/**
 * Read the attached Phase D connector service when configured.
 *
 * @returns Attached Phase D connector service or undefined.
 */
getCloudConnectorService(): CloudConnectorService | undefined

/**
 * Attach Phase B task artifact store, distinct project-publication service, bounded
 * attachment staging area, and image-capable model route qualifier.
 *
 * @param services - Phase B tenant runtime services.
 */
attachPhaseBServices(services: { readonly artifactStore?: CloudArtifactStore | undefined readonly projectPublication?: CloudProjectPublicationService | undefined readonly attachmentStaging?: TenantAttachmentStagingArea | undefined readonly attachmentLimits?: InboundAttachmentLimitsInput | undefined readonly isModelRouteImageQualified?: | ((route: { readonly provider: string; readonly model: string }) => Promise<boolean> | boolean) | undefined }): void

/**
 * Enforce per-run step and token ceilings BEFORE a scheduled AgentLoop step begins.
 *
 * @param sessionId - Current agent session ID.
 * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
 * @returns Allow decision or ceiling-exceeded denial reason.
 */
checkScheduledRunPreStep( sessionId: string | undefined, parentSessionId?: string, ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

/**
 * Enforce per-run step and token ceilings BEFORE any tool (including side-effecting project
 * tools) executes inside a scheduled run.
 *
 * @param sessionId - Current agent session ID.
 * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
 * @returns Allow decision or ceiling-exceeded denial reason.
 */
checkScheduledRunPreTool( sessionId: string | undefined, parentSessionId?: string, ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

/**
 * Observe live assistant-stream usage frames for an active scheduled run and cancel in-flight
 * immediately when `maxTokensPerRun` is exceeded.
 *
 * @param sessionId - Current agent session ID.
 * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
 * @param frame - Assistant stream publication emitted by AgentLoop.
 */
recordScheduledRunStreamFrame( sessionId: string | undefined, parentSessionId: string | undefined, frame: AssistantStreamFrame, ): void

/**
 * Read the attached Phase B artifact store when enabled on this runtime.
 *
 * @returns Active cloud artifact store, or undefined.
 */
getCloudArtifactStore(): CloudArtifactStore | undefined

/**
 * Read the attached Phase B project publication service when enabled on this runtime.
 *
 * @returns Active project publication service, or undefined.
 */
getCloudProjectPublicationService(): CloudProjectPublicationService | undefined

/**
 * Attach Phase C durable conversation/recall and follow-up clarification stores.
 *
 * @param services - Phase C conversation and clarification stores.
 */
attachPhaseCConversationAndClarification(services: { readonly conversationStore?: CloudConversationStore | undefined readonly clarificationStore?: CloudClarificationStore | undefined }): void

/**
 * Read the attached Phase C conversation and recall store when configured.
 *
 * @returns Attached conversation store or `undefined`.
 */
getCloudConversationStore(): CloudConversationStore | undefined

/**
 * Attach an outbound IM channel sender used after an authorized Desktop/CLI clarification
 * resumption completes, so delivery settles independently of task execution.
 *
 * @param sender - Channel outbound dispatcher backed by ingress durable pre-send tracking.
 */
attachCloudClarificationDeliverySender(sender: CloudClarificationDeliverySender | undefined): void

/**
 * Attach a live Feishu group membership refresher routed to ingress so Desktop/CLI-answered
 * group clarifications re-check live membership before admission, resumption, and delivery.
 *
 * @param refresher - Live group membership observation query, or `undefined` to clear.
 */
attachCloudGroupAudienceRefresher( refresher: | ((query: { readonly appId: string readonly feishuTenantId: string readonly chatId: string }) => Promise<GroupMembershipObservation>) | undefined, ): void

/**
 * Read the attached Phase C clarification store when configured.
 *
 * @returns Attached clarification store or `undefined`.
 */
getCloudClarificationStore(): CloudClarificationStore | undefined

/**
 * Attach the Phase C tenant-owned lifecycle-managed cloud schedule service.
 *
 * @param scheduleService - Tenant-owned `CloudScheduleService`.
 */
attachCloudScheduleService(scheduleService: CloudScheduleService | undefined): void

/**
 * Read the attached Phase C cloud schedule service when configured.
 *
 * @returns Attached schedule service or `undefined`.
 */
getCloudScheduleService(): CloudScheduleService | undefined

/**
 * Attach the Phase C tenant-owned DingTalk route, challenge, and participant grant store.
 *
 * @param dingTalkStore - Sole-writer `CloudDingTalkStore`.
 */
attachCloudDingTalkStore(dingTalkStore: CloudDingTalkStore | undefined): void

/**
 * Read the attached Phase C DingTalk store when configured.
 *
 * @returns Attached DingTalk store or `undefined`.
 */
getCloudDingTalkStore(): CloudDingTalkStore | undefined

/**
 * Attach the sole Linux P1/P2 `CloudProjectWorkspaceService` so verified IM group co-entry
 * commands and scheduled project runs update the same Plan board, Assets vault, and Activity feed.
 *
 * @param workspaceService - Sole transactional Linux project workspace service.
 */
attachCloudProjectWorkspaceService(workspaceService: CloudProjectWorkspaceService | undefined): void

/**
 * Read the attached `CloudProjectWorkspaceService` when configured.
 *
 * @returns Attached project workspace service or `undefined`.
 */
getCloudProjectWorkspaceService(): CloudProjectWorkspaceService | undefined

/**
 * Synchronize a scheduled occurrence's durable delivery settlement onto its matching task record
 * in `CloudArtifactStore` so Desktop and CLI display consistent execution vs delivery status.
 *
 * @param occurrence - Settled or reconciled scheduled occurrence record.
 */
async syncScheduledOccurrenceDeliveryToArtifact(occurrence: CloudScheduleOccurrenceRecord): Promise<void>

/**
 * Look up the active live credential task scope for a pinned session (or spawned seat).
 *
 * @param sessionId - Session identifier to inspect.
 * @param parentSessionId - Optional parent session identifier for standing-team child seats.
 * @returns Active {@link LiveCredentialTaskScope}, or undefined outside a scoped cloud run.
 */
resolveCredentialScopeForSession( sessionId: string, parentSessionId?: string, ): LiveCredentialTaskScope | undefined

/**
 * Execute one admitted private single-employee or qualified standing-team project assignment
 * through the real resident Agent, tool runtime, standing-team provisioner, and model adapters.
 *
 * Preserves the legacy IM `current` pointer and publication/approval paths, pins genuinely
 * private task state and seat model routes, enforces a `cloud_project` credential task scope,
 * and re-verifies live authorization before dispatch, before model transmission, on every tool,
 * and before result acceptance.
 *
 * @param input - Admitted assignment, authenticated caller device, isolated drafts directory, and abort signal.
 * @returns Real model output summary, isolated session ID, executed tool names, and spawned seat IDs.
 */
async executeProjectAssignment(input: { readonly assignment: CloudProjectAssignmentRecord readonly device: AuthenticatedOrgDevice readonly projectDraftsDir: string readonly signal: AbortSignal }): Promise<{ readonly resultSummary: string readonly sessionId: string readonly executedTools: readonly string[] readonly spawnedSeatSessionIds: readonly string[] }>

/**
 * Reconcile the durable receipt and Session log for a project assignment after process restart
 * so startup crash recovery never replays an already-logged turn and recovers completed results cleanly.
 *
 * @param assignment - Persisted project assignment record in non-terminal state.
 * @returns Durable execution state (`not_started`, `completed`, `failed`, or `interrupted`).
 */
async reconcileProjectAssignmentExecution(assignment: CloudProjectAssignmentRecord): Promise< | { readonly kind: 'not_started' } | { readonly kind: 'completed'; readonly resultSummary: string; readonly sessionId: string; readonly executedTools: readonly string[] } | { readonly kind: 'failed'; readonly error: string; readonly sessionId: string } | { readonly kind: 'interrupted'; readonly sessionId: string } >

/**
 * Immediately cancel a running project assignment's live Lead Agent, spawned child seats,
 * and credential task scope.
 *
 * @param assignment - Assignment being cancelled, revoked, or withdrawn.
 */
cancelProjectAssignmentExecution(assignment: Pick<CloudProjectAssignmentRecord, 'tenantId' | 'projectCode' | 'assignmentId'>): void

/**
 * Execute one scheduled occurrence against the currently authorized published revision
 * (`agent`, `standing_team`, or versioned `flow`), pinning an isolated session and recording
 * its task progress in `CloudArtifactStore` before outbound delivery runs.
 *
 * @param input - Schedule record, canonical occurrence/delivery keys, and verified revision/generation.
 * @returns Executed task ID, session ID, and rendered reply text for outbound delivery.
 */
async executePublishedScheduledRun(input: { readonly schedule: CloudScheduleRecord readonly occurrenceKey: string readonly deliveryKey: string readonly occurrenceAt: string readonly revisionId: string readonly generation: number readonly executionIdentity?: ProjectAgentIdentityRecord | undefined readonly maxStepsPerRun?: number | undefined readonly maxTokensPerRun?: number | undefined readonly attemptNumber?: number | undefined readonly signal?: AbortSignal | undefined }): Promise<ExecutedScheduledRunResult>

/**
 * Re-verify live connector record readability for EVERY recipient of a scheduled run right
 * before outbound delivery (including crash-resumed pending occurrences). Fails closed and
 * suppresses delivery if any referenced Feishu Base record is revoked, denied, or unverifiable,
 * or if a scheduled group's live membership cannot be verified.
 *
 * @param input - Schedule definition and completed pending occurrence.
 * @returns Allow verdict or concrete suppression reason.
 */
async verifyPublishedScheduledDelivery(input: { readonly schedule: CloudScheduleRecord readonly occurrence: CloudScheduleOccurrenceRecord }): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>

/**
 * Persist a durable follow-up clarification from a live published session (`ask_user_question`),
 * updating the task's clarification state before the asking turn concludes.
 *
 * @param input - Live pinned session, asking delivery key, tool call ID, question text, and optional choices.
 * @returns Persisted pending clarification record.
 */
async recordPublishedClarificationQuestion(input: { readonly pinned: PinnedSessionExecution readonly sessionId: string readonly callId?: string | null | undefined readonly questionText: string readonly options?: readonly { readonly label: string; readonly description?: string | undefined }[] | undefined readonly ttlMs?: number | undefined }): Promise<CloudClarificationRecord>

/**
 * Reconcile answered Desktop/CLI clarifications after a runtime restart:
 * - If the resumed turn never completed before shutdown, re-verify live grants (including
 *   channel participant and route status) and either resume execution once or suppress if revoked.
 * - If the resumed turn already completed in durable receipts, never re-execute; only settle
 *   any remaining pending authorized IM delivery.
 *
 * @returns Resolution once startup clarification recovery has settled.
 */
async reconcileOrgClarificationsStartup(): Promise<void>

/**
 * Answer a pending follow-up clarification from an authenticated Desktop or CLI org member,
 * verifying live ownership and channel/route/revision/project grants before durably saving
 * the answer, safely resuming the exact same task/session across restart or retry, and
 * settling observable execution and delivery states separately.
 *
 * @param input - Clarification ID, answer text, authenticated member ID, and optional verified person keys.
 * @returns Updated clarification record, resumed task execution status, and settled delivery state.
 */
async answerPublishedClarificationFromOrg(input: { readonly clarificationId: string readonly answerText: string readonly memberId: string readonly personKeys?: readonly string[] | undefined }): Promise<OrgClarificationAnswerOutcome>

/**
 * Re-evaluate live participant, member, revision, route, and group-audience authorization
 * for an already-pinned published session before executing project material search or deliverable writes.
 *
 * @param pinned - Pinned published session execution context.
 * @returns Allowed outcome or fail-closed denial reason.
 */
verifyLivePinnedTaskAccess( pinned: PinnedSessionExecution, ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

/**
 * Accept one bounded inbound attachment chunk from ingress over tenant IPC.
 *
 * @param request - Validated chunk transfer frame.
 * @returns Acknowledgement indicating received byte count and completion status.
 */
async handleStageAttachmentChunk(request: StageAttachmentChunkRequest): Promise<StageAttachmentChunkResponse>

/**
 * Process an authenticated Feishu interactive card approval decision for a Phase B cloud
 * project publication, applying identical live identity, private-DM, revision, audience,
 * and readable-source checks before auto-dispatching approved publications.
 *
 * @param request - Authenticated Feishu card decision frame forwarded from ingress.
 * @returns Structured decision status and localized toast message for FeishuTransport.
 */
async handleProjectPublicationCardDecision( request: ProjectPublicationCardDecisionRequest, ): Promise<ProjectPublicationCardDecisionResponse>

/**
 * Attach a standing-team seat provisioner for published standing-team revisions even when no
 * static `team` profile configuration is present.
 *
 * @param hooks - Standing-team seat spawn and settlement hooks.
 */
attachStandaloneTeamHooks(hooks: TeamSessionHooks): void

/**
 * Attach the durable private DM binding authority and optional audience freshness ceiling used
 * when evaluating published-revision group-to-DM policies.
 *
 * @param authority - Verified private DM binding authority.
 * @param audienceMaxAgeMs - Optional maximum age in milliseconds for group membership observations.
 */
attachDmBindingAuthority(authority: PrivateDmBindingAuthority, audienceMaxAgeMs?: number): void

/**
 * Apply a newly active or rolled-back deployment revision for subsequent deliveries without
 * mutating or interrupting any in-flight pinned sessions.
 *
 * @param state - Committed active deployment pointer and generation.
 * @param revision - Active revision record.
 */
applyActiveDeploymentRevision(state: ActiveDeploymentState, revision: DeploymentRevisionRecord): void

/**
 * Read the latest active deployment state and revision applied through `onActiveRevisionChanged`.
 *
 * @returns Applied active deployment pointer and revision, or undefined when no cloud deployment is active.
 */
getActiveDeploymentRevision(): { readonly state: ActiveDeploymentState readonly revision: DeploymentRevisionRecord } | undefined

/**
 * Mark which published standing-team seat is currently spawning for a pinned Lead session so
 * `agent/created` listeners immediately apply that seat's exact published tool allowlist.
 *
 * @param leadSessionId - Pinned standing-team Lead session identifier.
 * @param seatId - Seat identifier currently spawning, or undefined when spawning finished.
 */
setSpawningPinnedSeat(leadSessionId: string, seatId: string | undefined): void

/**
 * Permanently bind a spawned standing-team seat session to its Lead's pinned published revision
 * so tool and path gates remain pinned even after subsequent updates or rollbacks.
 *
 * @param leadSessionId - Pinned standing-team Lead session identifier.
 * @param seatId - Canonical seat identifier from the published manifest.
 * @param seatSessionId - Harness-assigned child session identifier.
 */
registerPinnedSeatSession(leadSessionId: string, seatId: string, seatSessionId: string): void

/**
 * Resolve the immutable published-revision execution context pinned to a live or cold-resumed
 * session (or one of its spawned standing-team seats).
 *
 * @param sessionId - Session identifier to inspect.
 * @param parentSessionId - Optional parent session identifier for spawned team seats.
 * @returns Pinned execution context, or undefined for legacy non-manifest sessions.
 */
resolvePinnedSession(sessionId: string, parentSessionId?: string): PinnedSessionExecution | undefined

/**
 * Read the opt-in group-to-requester private DM router when configured on this runtime.
 *
 * @returns Active group-to-DM router, or undefined when disabled.
 */
getGroupDmRouter(): GroupDmRouter | undefined

/**
 * Attach the durable scheduled dispatch controller owned by this runtime.
 * If an outbound sink was already attached, it is bound immediately.
 *
 * @param controller - Reconciled scheduled dispatch controller.
 */
attachScheduledDispatchController(controller: ScheduledDispatchController): void

/**
 * Attach the platform outbound sink used by opt-in scheduled private DM deliveries.
 *
 * @param sink - Live Feishu private-DM verifier and sender.
 * @returns Disposer detaching this sink and unregistering the ScheduleService dispatcher.
 */
attachScheduledOutboundSink(sink: ScheduledOutboundSink): () => void

/**
 * Create the target executor seam connecting `ScheduledDispatchController` to real
 * `Agent | StandingTeam | Flow` execution through this runtime's durable session and grant pipeline.
 *
 * @param configuredGroupChatIds - Group chat IDs that must never be accepted as private DM targets.
 * @param extraIsObservedGroupChat - Optional predicate checking durably observed group chats even when group-to-DM routing is disabled.
 * @returns Target executor bound to this runtime instance.
 */
createScheduledTargetExecutor( configuredGroupChatIds: readonly string[] = [], extraIsObservedGroupChat?: (chatId: string) => boolean, ): ScheduledTargetExecutor

/**
 * Check whether a delivery is currently reserved for admission or running an active Agent.
 *
 * @param deliveryKey - Canonical ingress delivery key.
 * @returns True while the delivery has active in-flight work.
 */
isDeliveryInFlight(deliveryKey: string): boolean

/**
 * Admit a fresh delivery once. An existing receipt is never followed up again.
 * @param request - Validated IPC submission.
 * @returns Admission status correlated with the caller's frame ID.
 */
async handleSubmitDelivery(request: SubmitDeliveryRequest): Promise<SubmitDeliveryResponse>

/**
 * Persist an accepted answer and link its task before the execution session is opened.
 * A retry of the same delivery reuses the stored request id.
 * @param request - Answer delivery.
 * @param decision - Question and task the host already validated.
 * @returns The stable resume request id and task.
 */
async commitAcceptedAnswer(request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'answer' }>): Promise<{ readonly nextRequestId: string readonly taskId: string }>

/**
 * Store the accepted answer and the request id that a retry must reuse.
 * The task is not linked here. A crash after this write is recovered from the stored row.
 * @param request - Answer delivery.
 * @param decision - Question and task the host already validated.
 * @returns The stable resume request id and task.
 */
async acceptDurableAnswer(request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'answer' }>): Promise<{ readonly nextRequestId: string readonly taskId: string }>

/**
 * Link the answer delivery to its checklist after the answer row is durable.
 * A second call for the same delivery does not create another task.
 * @param request - Answer delivery.
 * @param taskId - Checklist the answer resumes.
 * @param prompt - Answer text.
 * @returns Resolution after the link is durable.
 */
async linkAcceptedAnswer(request: SubmitDeliveryRequest, taskId: string, prompt: string): Promise<void>

/**
 * Resume all non-terminal `running` Qinghe checklist Flow runs persisted before a crash or restart,
 * and recover any open M3 or published v4 workflow receipts that crashed between receipt admission and Flow run pinning.
 * Must be invoked before `settleDurableReceipts()` so open Flow receipts never settle as plain agent work.
 * @returns Resolution after all resumable runs have been attached to live execution.
 */
async resumePendingFlows(): Promise<void>

/**
 * Resolve the current owned delivery for an exact live Agent instance.
 * @param agent - Calling Agent; a matching Session ID alone is insufficient.
 * @returns Active receipt, or undefined outside this runtime's owned interval.
 */
ownerOf(agent: Agent): TenantReceiptRecord | undefined

/**
 * Query the receipt-bound session; owned live deliveries remain admitted until settlement.
 * @param request - Delivery lookup.
 * @returns Reconciled durable result or explicit uncertainty.
 */
async handleGetDelivery(request: GetDeliveryRequest): Promise<GetDeliveryResponse>

/**
 * Store terminal session outcomes that survived a restart while the receipt was still non-terminal.
 * Live agents are left untouched; their own completion writes the receipt.
 * @returns Resolution after every idle receipt with a durable terminal turn has been stored.
 */
async settleDurableReceipts(): Promise<void>

/**
 * Whether any stored receipt is still `admitting` or `admitted`.
 * @returns True when shutdown has not stored a terminal outcome for every receipt.
 */
hasOpenReceipt(): boolean

/**
 * Store a terminal turn that a resolved agent disposal has already drained.
 * A rejected close is not a reason to call this. A log without a terminal turn is left unchanged.
 * @returns Resolution after every proven terminal receipt is stored.
 */
async settleProvenClosedReceipts(): Promise<void>

/**
 * Cancel only the Agent owned by this delivery and await its settlement.
 * @param request - Receipt-scoped cancellation.
 * @returns Actual settlement; absent and uncertain work is never reported cancelled.
 */
async handleCancelDelivery(request: CancelDeliveryRequest): Promise<CancelDeliveryResponse>

/**
 * Execute a private route command for the verified project owner.
 * @param request - Delivery-bound owner command.
 * @returns The published version, a safe import failure notice, or a rejected command.
 */
async handleRouteCommand(request: RouteCommandRequest): Promise<RouteCommandResponse>

/**
 * Recheck the bound audience and current grants before ingress sends a result or intake notice.
 * @param request - Delivery, Session, and audience supplied by verified ingress.
 * @returns The correlated send decision and any denial reason.
 */
async handleAuthorizeResult(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse>

/**
 * Record the platform outcome and preserve any confirmed clarification reply ID.
 * @param request - Delivery outcome and optional platform message ID.
 * @returns The correlated task delivery status, or none for a delivery outside task routing.
 */
async handleSettleResult(request: SettleResultRequest): Promise<SettleResultResponse>

/**
 * Refresh the verified group membership used by the standing-team or published-cloud runtime.
 * @param request - Group ID and current membership observation from ingress.
 * @returns Whether the runtime accepted the observation.
 */
handleSyncGroupAudience(request: SyncGroupAudienceRequest): Promise<SyncGroupAudienceResponse>

/**
 * Consume a single-use guided Feishu group binding challenge forwarded by ingress after
 * normalizing an authentic group message carrying an `OCTOPUS-GRP-...` code.
 * Fails closed when the cloud deployment store is not configured on this runtime.
 *
 * @param request - Normalized group binding challenge payload.
 * @returns Whether an active challenge matched and captured the group chat ID.
 */
async handleGroupBindingChallenge(request: GroupBindingChallengeRequest): Promise<GroupBindingChallengeResponse>

/**
 * Consume a single-use Feishu 1:1 private-DM participant verification challenge forwarded from ingress.
 *
 * @param request - Normalized 1:1 DM challenge payload.
 * @returns Whether an active challenge matched and captured the verified participant identity.
 */
async handleParticipantVerificationChallenge( request: ParticipantVerificationChallengeRequest, ): Promise<ParticipantVerificationChallengeResponse>

/**
 * Answer approval context lookup for the resident tenant runtime.
 * @param request - Ingress lookup for a Session's current approval context.
 * @returns The correlated response with no desktop approval context.
 */
handleGetApprovalContext(request: GetApprovalContextRequest): Promise<GetApprovalContextResponse>

/**
 * Handle one Stage 3 widened text publication IPC action when opted in by deployment config.
 *
 * @param request - Validated Stage 3 publication action request.
 * @returns Correlated publication action acknowledgement.
 */
async handlePublicationAction(request: PublicationActionRequest): Promise<PublicationActionResponse>

/**
 * Close admission and cancel owned Agents.
 * Connection-scoped transports call this on peer close. A resident runtime calls it for process shutdown.
 * @returns Bounded quiescence and persistence of the owned runtime work.
 */
handleClientDisconnected(): Promise<void>
```

Types: [Agent](core.md) · [AssistantStreamFrame](core.md) · [LiveCredentialTaskScope](credentials.md)

Source: [`packages/experimental/im-feishu/src/runtime-service.ts`](../../packages/experimental/im-feishu/src/runtime-service.ts)
<!-- END GENERATED cordis-surface -->

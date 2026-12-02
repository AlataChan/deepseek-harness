# Instant messaging subsystem

English | [中文](im.zh.md)

The instant messaging (IM) subsystem provides multi-tenant chat admission, authenticated operator bindings, receipt tracking, and runtime execution isolation. Ingress plugins validate incoming platform events and WebSocket messages and admit them into durable queues before returning platform ACKs. Runtime services manage isolated agent sessions with strict fail-closed operator verification and durable conversation mappings. The [Feishu IM package](../../packages/experimental/im-feishu/README.md) implements the Feishu adapter.

## Ingress admission

The ingress service listens for incoming platform messages, authenticates operator bindings, and commits messages into durable storage before acknowledging the platform delivery. Ingress and runtime run in separate isolated processes.

## Tenant runtime

The tenant runtime manages active agent sessions mapped to external conversations. It validates operator authorization, enforces private working directories, reconciles session logs asynchronously, and flushes sessions on shutdown.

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
 * Attach the ingress-owned deployment route generation store so admitted deliveries carry
 * their pinned deployment generation, honor committed dynamic Feishu group routes, and retain
 * previous mappings until settled.
 *
 * @param store - Durable ingress deployment route store.
 * @param defaultOperators - Optional map of DSH `targetTenantId` -> authorized fallback `operatorId` for bound group routes.
 */
attachDeploymentRouteStore( store: IngressDeploymentRouteStore | undefined, defaultOperators?: Readonly<Record<string, string>>, ): void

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
resolveGroupRouteForMessage(message: { readonly provider: 'feishu' | 'dingtalk' readonly appId: string readonly tenantId: string readonly chatId: string readonly chatType: 'p2p' | 'group' }): RegisteredGroupRoute | undefined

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
 * Stop accepting messages and await the owned admission queue and dispatcher.
 * @returns Completion after owned work stops; child deadlines belong to their providers.
 */
async close(): Promise<void>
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
 * and recover any open M3 task receipts that crashed between receipt admission and Flow run pinning.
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

Types: [Agent](core.md)

Source: [`packages/experimental/im-feishu/src/runtime-service.ts`](../../packages/experimental/im-feishu/src/runtime-service.ts)
<!-- END GENERATED cordis-surface -->

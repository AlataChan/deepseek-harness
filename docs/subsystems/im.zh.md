# 即时通信子系统

[English](im.md) | 中文

即时通信（IM）子系统提供多租户聊天接入准入、已认证操作员绑定、投递回执跟踪以及运行时执行隔离。接入（ingress）插件校验传入的平台事件与 WebSocket 消息并在返回平台 ACK 之前将其持久化存入队列。运行时服务管理隔离的 Agent 会话，执行严格的故障闭锁操作员校验与持久化会话映射。[飞书 IM 包](../../packages/experimental/im-feishu/README.zh.md)实现了飞书适配器。

## 接入准入

接入服务监听传入的平台消息，验证操作员绑定，并在确认平台投递前将消息提交至持久化存储。接入层与运行时层在独立的隔离进程中运行。

## 租户运行时

租户运行时管理映射到外部会话的活跃 Agent 会话。它验证操作员授权，强制执行私有工作目录，异步对齐会话日志，并在关闭时刷新会话。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

<a id="ctximingress--ingressservice"></a>

### `ctx.imIngress` — `IngressService`

Durable inbound admission and an explicitly owned dispatcher.

```ts cordis-catalog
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
 * Fetch authoritative group membership and push it to the registered tenant runtime.
 * When no project group is configured, this is a no-op.
 * @returns Resolution after the runtime records the observation.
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
 * Revoke through this method, rather than directly editing the live backing domain.
 * @param bindingKey - Administrator-selected binding key.
 * @returns Durable revocation; active-delivery cancellation failures propagate without undoing revocation.
 */
revokeBinding(bindingKey: string): Promise<void>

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
 * Refresh the verified group membership used by the standing-team runtime.
 * @param request - Group ID and current membership observation from ingress.
 * @returns Whether the team runtime accepted the observation.
 */
handleSyncGroupAudience(request: SyncGroupAudienceRequest): Promise<SyncGroupAudienceResponse>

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

Types: [Agent](core.zh.md)

Source: [`packages/experimental/im-feishu/src/runtime-service.ts`](../../packages/experimental/im-feishu/src/runtime-service.ts)
<!-- END GENERATED cordis-surface -->

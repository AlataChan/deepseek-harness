/**
 * Durable IM admission and separately driven delivery recovery. Platform ACKs depend
 * only on authorized inbox persistence, never on tenant availability or model output.
 * @module @deepseek-ai/dsh-experimental-im-feishu/ingress
 */
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { parseTargetTenantId, type IncomingImMessage, type IngressAcceptResult, type IngressDurableAcceptor } from './types.ts'
import type { TargetTenantId } from './types.ts'
import { encodeOperatorBindingKey, IngressStorage, type IngressDeliveryRecord, type OperatorBindingRecord } from './storage.ts'
import { isAdmissionRejected, isNotAdmitted, isSecondWriterRefused, MAX_FRAME_BYTES } from './ipc.ts'
import type { TenantIpcClient } from './ipc.ts'
import { encodeIngressDeliveryKey, parseIngressDeliveryKey } from './delivery-identity.ts'
import { groupIntakeDecision, stripBoundBotMention, type RegisteredGroupRoute } from './group-mention.ts'
import type { GroupMembershipObservation } from './group-audience.ts'
import type { IdentifierFamily } from './person-identity.ts'
import { parseStage3Command } from './publication-protocol.ts'
import type { PublicationIngressBridge } from './publication-ingress.ts'
import type {
  IngressDeploymentRouteStore,
  IngressGenerationSnapshot,
  IngressProjectScheduledDeliveryStore,
  IngressScheduledDeliveryStore,
} from './ingress-route-state.ts'
import type { BoundFeishuGroupRoute } from './cloud-deployment-store.ts'
import { isFeishuTopicReset, samePublishedFeishuConversation, type PublishedConversationTurn } from './published-conversation.ts'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import {
  buildAttachmentChunks,
  inboundAttachmentLimitsSchema,
  type InboundAttachmentLimits,
  type InboundAttachmentLimitsInput,
  type StagedAttachmentRef,
} from './inbound-attachments.ts'

/** Expected denial when a callback no longer has an active authorization binding. */
export class OperatorBindingUnavailableError extends Error {}

/** Local copies of a confirmed platform message id. Further failures leave the send confirmed. */
const MAX_CORRELATION_ATTEMPTS = 8

/** IPC methods the ingress uses. Route and send checks are present on the production client. */
export interface TenantDeliveryClient {
  submitDelivery: TenantIpcClient['submitDelivery']
  stageAttachmentChunk?: TenantIpcClient['stageAttachmentChunk']
  getDelivery: TenantIpcClient['getDelivery']
  cancelDelivery: TenantIpcClient['cancelDelivery']
  routeCommand?: TenantIpcClient['routeCommand']
  authorizeResult?: TenantIpcClient['authorizeResult']
  syncGroupAudience?: TenantIpcClient['syncGroupAudience']
  settleResult?: TenantIpcClient['settleResult']
  publicationAction?: TenantIpcClient['publicationAction']
  consumeGroupBindingChallenge?: TenantIpcClient['consumeGroupBindingChallenge']
}

/** Platform lookup supplying authoritative group membership for one registered project group. */
export interface GroupAudienceLookup {
  /**
   * Fetch current complete membership for the configured project group.
   * Must return `complete: false` on any API, pagination, or transport failure.
   * @param route - Registered project group route.
   * @returns Timestamped membership observation.
   */
  fetchGroupMembers(route: RegisteredGroupRoute): Promise<GroupMembershipObservation>
}

/** Provider-backed verifier confirming that a destination chat is an actual 1:1 (`p2p`) DM for the requester. */
export interface PrivateDmVerifier {
  /**
   * Verify with the messaging platform that `params.chatId` is a 1:1 `p2p` chat containing only `params.expectedMemberId`.
   * Must fail closed (`verified: false`) on any group/topic chat, extra member, or API error.
   * @param params - Destination chat, tenant, identifier family, and expected requester member ID.
   * @returns Verification outcome.
   */
  verifyPrivateDmChat(params: {
    readonly chatId: string
    readonly tenantId: string
    readonly memberIdType: IdentifierFamily
    readonly expectedMemberId: string
  }): Promise<{ readonly verified: boolean; readonly reason?: string | undefined }>
}

/** Optional opt-in first-DM self-service pairing and owner access-decision intake hook. */
export interface FirstDmPairingIntake {
  /**
   * Inspect an authenticated Feishu `p2p` message that has no active operator binding before the
   * default unbound rejection runs. Returning `handled: true` settles the event without queueing
   * a model delivery.
   * @param event - Normalized inbound Feishu `p2p` message already checked for size and time window.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Whether intake handled the event, along with its request identifier and dedupe flag.
   */
  handleUnboundPrivateDm(
    event: IncomingImMessage,
    deliveryKey: string,
  ): Promise<
    | { readonly handled: false }
    | { readonly handled: true; readonly requestId: string; readonly duplicate: boolean }
  >
  /**
   * Inspect an already-bound Feishu `p2p` message for revoked pairing guards or owner access
   * approval/denial text commands before queueing a model delivery.
   * @param event - Normalized inbound Feishu `p2p` message matching an active operator binding.
   * @param deliveryKey - Canonical ingress delivery key.
   * @param binding - Matched active operator binding.
   * @returns Handled command result, fail-closed rejection reason, or pass-through.
   */
  handleBoundPrivateDm(
    event: IncomingImMessage,
    deliveryKey: string,
    binding: OperatorBindingRecord,
  ): Promise<
    | { readonly handled: false; readonly rejectedReason?: undefined }
    | { readonly handled: false; readonly rejectedReason: string }
    | { readonly handled: true; readonly requestId: string; readonly duplicate: boolean }
  >
  /**
   * Optional synchronization hook invoked when an administrator revokes an operator binding
   * through `IngressService.revokeBinding`.
   * @param binding - Revoked operator binding record.
   * @returns Completion after synchronizing durable private DM revocation state.
   */
  onOperatorBindingRevoked?(binding: OperatorBindingRecord): Promise<void>
}

/** Optional pairing-only intake hook consuming authenticated Feishu group binding challenges before a route exists. */
export interface GroupBindingChallengeIntake {
  /**
   * Inspect an authenticated inbound Feishu group message for a single-use group binding code.
   * Returning `handled: true` settles the challenge without queueing a model delivery.
   * @param event - Normalized inbound Feishu group message.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Whether the message matched a pending single-use group binding challenge.
   */
  handleGroupBindingChallenge(
    event: IncomingImMessage,
    deliveryKey: string,
  ): Promise<
    | { readonly handled: false }
    | { readonly handled: true; readonly requestId: string; readonly duplicate: boolean }
  >
}

/** Optional pairing-only intake hook consuming authenticated Feishu 1:1 DM participant verification challenges. */
export interface ParticipantVerificationChallengeIntake {
  /**
   * Inspect an authenticated inbound Feishu 1:1 private DM for a single-use participant verification code.
   * Returning `handled: true` settles the challenge without queueing a model delivery.
   * @param event - Normalized inbound Feishu 1:1 private DM message.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Whether the message matched a pending single-use participant verification challenge.
   */
  handleParticipantVerificationChallenge(
    event: IncomingImMessage,
    deliveryKey: string,
  ): Promise<
    | { readonly handled: false }
    | { readonly handled: true; readonly requestId: string; readonly duplicate: boolean }
  >
}

/** Tenant client lookup must validate deployed socket ownership before connecting. */
export interface TenantIpcClientProvider {
  /**
   * @param targetTenantId - Administrator-bound tenant; never chosen by a message body.
   * @returns Handshaken client for exactly this tenant.
   */
  getClient(targetTenantId: TargetTenantId): Promise<TenantDeliveryClient>
}

/** Configured admission ceilings. Retention exhaustion fails closed until administrator pruning. */
export const ingressConfigSchema = z.object({
  maxStoredDeliveries: z.number().int().positive(),
  maxPendingAdmissions: z.number().int().positive(),
  maxPromptBytes: z.number().int().positive(),
  maxReplyBytes: z.number().int().positive(),
  maxEventAgeMs: z.number().int().positive(),
  maxFutureSkewMs: z.number().int().nonnegative(),
  maxOutboxAttempts: z.number().int().positive(),
}).strict()
/** Deployment-resolved ingress limits. */
export type IngressConfig = z.infer<typeof ingressConfigSchema>

/** Bounded raw attachment downloader invoked by ingress before chunk transfer to tenant runtime. */
export interface IngressAttachmentDownloader {
  downloadMessageResource(request: {
    readonly messageId: string
    readonly resourceKey: string
    readonly resourceType: 'file' | 'image'
    readonly maxBytes: number
  }): Promise<{ readonly bytes: Buffer; readonly contentType: string | null }>
}

/** Final public assistant text sender; implementations must not include raw tool or reasoning events. */
export interface ImReplySender {
  /**
   * @param record - Persisted reply version/attempt and destination composite identity.
   * @returns Actual external message ID, or null for confirmed acceptance without an ID; throws on failed or unknown acceptance.
   */
  sendReply(record: IngressDeliveryRecord): Promise<{ readonly messageId: string | null }>
}

/** Durable inbound admission and an explicitly owned dispatcher. */
export class IngressService implements IngressDurableAcceptor {
  private closed = false
  private closing: Promise<void> | undefined
  private pendingAdmissions = 0
  private pumping: Promise<void> | undefined
  private readonly admissions = new Map<string, Promise<IngressAcceptResult>>()
  private admissionTail: Promise<void> = Promise.resolve()
  private bindingTail: Promise<void> = Promise.resolve()
  private pendingBindingOperations = 0
  private readonly config: IngressConfig
  private groupBindingChallengeIntake: GroupBindingChallengeIntake | undefined
  private participantVerificationChallengeIntake: ParticipantVerificationChallengeIntake | undefined
  private deploymentRouteStore: IngressDeploymentRouteStore | undefined
  private scheduledDeliveryStore: IngressScheduledDeliveryStore | undefined
  private projectScheduledDeliveryStore: IngressProjectScheduledDeliveryStore | undefined
  private tenantDefaultOperators: Readonly<Record<string, string>> = {}
  private managedDingTalkBinding: OperatorBindingRecord | undefined
  private attachmentDownloader: IngressAttachmentDownloader | undefined
  private attachmentLimits: InboundAttachmentLimits = inboundAttachmentLimitsSchema.parse({})
  private readonly stagedDeliveryAttachments = new Map<string, {
    readonly client: TenantDeliveryClient
    readonly refs: readonly StagedAttachmentRef[]
    readonly stagedAtMs: number
  }>()

  /**
   * @param config - Validated deployment limits.
   * @param ingressStorage - Single-writer ingress database.
   * @param clientProvider - Tenant-specific authenticated IPC lookup.
   * @param replySender - Selected platform adapter for final reply sends.
   * @param projectGroup - Optional allowlisted Feishu project group route.
   * @param groupAudienceLookup - Optional authoritative group membership lookup.
   * @param publication - Optional Stage 3 publication bridge.
   * @param privateDmVerifier - Optional provider-backed 1:1 `p2p` destination verifier.
   * @param firstDmPairingIntake - Optional opt-in first-DM self-service pairing and approval hook.
   */
  constructor(config: IngressConfig, private readonly ingressStorage: IngressStorage,
    private readonly clientProvider: TenantIpcClientProvider, private readonly replySender: ImReplySender,
    private readonly projectGroup?: RegisteredGroupRoute,
    private readonly groupAudienceLookup?: GroupAudienceLookup,
    private readonly publication?: PublicationIngressBridge,
    private readonly privateDmVerifier?: PrivateDmVerifier,
    private readonly firstDmPairingIntake?: FirstDmPairingIntake) {
    this.config = ingressConfigSchema.parse(config)
  }

  /**
   * Attach a pairing-only group binding challenge consumer so cloud ingress can capture
   * authenticated single-use `@bot + code` challenges before a group route is committed.
   * @param intake - Group binding challenge consumer.
   */
  attachGroupBindingChallengeIntake(intake: GroupBindingChallengeIntake | undefined): void {
    this.groupBindingChallengeIntake = intake
  }

  /**
   * Attach a pairing-only participant verification intake consumer so cloud ingress can capture
   * authenticated 1:1 private DM verification codes before granting per-user access.
   * @param intake - Participant verification challenge consumer.
   */
  attachParticipantVerificationChallengeIntake(intake: ParticipantVerificationChallengeIntake | undefined): void {
    this.participantVerificationChallengeIntake = intake
  }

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
  attachDeploymentRouteStore(
    store: IngressDeploymentRouteStore | undefined,
    defaultOperators?: Readonly<Record<string, string>>,
    scheduledDeliveryStore?: IngressScheduledDeliveryStore,
    projectScheduledDeliveryStore?: IngressProjectScheduledDeliveryStore,
  ): void {
    this.deploymentRouteStore = store
    this.scheduledDeliveryStore = scheduledDeliveryStore
    this.projectScheduledDeliveryStore = projectScheduledDeliveryStore
    this.tenantDefaultOperators = defaultOperators ? { ...defaultOperators } : {}
  }

  /**
   * Select the exact authenticated private operator binding for a desktop-managed DingTalk stream.
   * @param binding - Validated binding for this process configuration. It is replaced on restart.
   */
  attachManagedDingTalkBinding(binding: OperatorBindingRecord): void {
    this.managedDingTalkBinding = binding
  }

  /**
   * Attach a bounded platform resource downloader for inbound attachments transferred over IPC chunks.
   *
   * @param downloader - Platform resource downloader (e.g., `FeishuTransport`).
   * @param limits - Optional validated attachment size and chunk limits.
   */
  attachAttachmentDownloader(
    downloader: IngressAttachmentDownloader | undefined,
    limits?: InboundAttachmentLimitsInput,
  ): void {
    this.attachmentDownloader = downloader
    if (limits !== undefined) {
      this.attachmentLimits = inboundAttachmentLimitsSchema.parse(limits)
    }
  }

  /**
   * Whether at least one static or dynamically committed bound Feishu group route is currently active.
   *
   * @returns True when periodic group membership refresh should run.
   */
  hasActiveGroupRoute(): boolean {
    return this.allActiveGroupRoutes().length > 0
  }

  /**
   * Resolve the currently active static or dynamically bound Feishu group route for an inbound message.
   *
   * @param message - Provider, app, Feishu org tenant, chat ID, and chat type.
   * @returns Matching registered group route, or undefined when absent or ingress is disabled.
   */
  resolveGroupRouteForMessage(message: {
    readonly provider: 'feishu' | 'dingtalk'
    readonly appId: string
    readonly tenantId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly replyToMessageId?: string | undefined
  }): RegisteredGroupRoute | undefined {
    if (message.chatType !== 'group') return undefined
    if (message.provider === 'dingtalk') {
      const dtRoute = this.deploymentRouteStore?.findActiveDingTalkGroupRoute(message.appId, message.tenantId, message.chatId)
      if (!dtRoute) return undefined
      const operatorId = this.tenantDefaultOperators[dtRoute.tenantId]
      if (!operatorId) return undefined
      return {
        appId: dtRoute.clientId,
        tenantId: dtRoute.corpId,
        chatId: dtRoute.conversationId,
        botOpenId: dtRoute.clientId,
        targetTenantId: dtRoute.tenantId,
        operatorId,
      }
    }
    const dynamic = this.deploymentRouteStore?.findActiveGroupRoute(message.appId, message.chatId)
    if (dynamic !== undefined) {
      const converted = this.toRegisteredGroupRoute(dynamic)
      if (!converted || converted.tenantId !== message.tenantId) return undefined
      const quoted = message.replyToMessageId
      const reply = quoted !== undefined && dynamic.recipientPolicy === 'group_reply'
        ? this.ingressStorage.deliveryForOutboxMessage(quoted)
        : undefined
      if (reply?.outboxDestinationChatId === message.chatId && reply.targetTenantId === converted.targetTenantId
        && reply.operatorId === converted.operatorId) {
        const source = parseIngressDeliveryKey(reply.deliveryKey)
        if (source.provider === 'feishu' && source.chatType === 'group' && source.appId === message.appId
          && source.tenantId === message.tenantId && source.chatId === message.chatId) {
          return { ...converted, verifiedBotReplyId: quoted }
        }
      }
      if (
        quoted !== undefined
        && dynamic.recipientPolicy === 'group_reply'
        && (
          this.scheduledDeliveryStore?.hasSentMessageToChat(converted.targetTenantId, 'feishu', message.chatId, quoted) === true
          || this.projectScheduledDeliveryStore?.hasSentMessageToChat(converted.targetTenantId, 'feishu', message.chatId, quoted) === true
        )
      ) {
        return { ...converted, verifiedBotReplyId: quoted }
      }
      return converted
    }
    if (
      this.projectGroup !== undefined
      && this.projectGroup.appId === message.appId
      && this.projectGroup.tenantId === message.tenantId
      && this.projectGroup.chatId === message.chatId
    ) {
      return this.projectGroup
    }
    return undefined
  }

  /**
   * Authorize every delivery, including retries; persist before returning the platform ACK.
   * @param event - Platform-authenticated, normalized human private-chat message.
   * @returns Stable request ID and whether this delivery already existed.
   */
  handleIncomingMessage(event: IncomingImMessage): Promise<IngressAcceptResult> {
    if (this.pendingAdmissions >= this.config.maxPendingAdmissions) {
      return Promise.reject(new Error('Ingress pending admission limit reached'))
    }
    this.pendingAdmissions++
    const operation = this.accept(event)
    void operation.finally(() => { this.pendingAdmissions-- }).catch(() => undefined)
    return operation
  }

  private accept(event: IncomingImMessage): Promise<IngressAcceptResult> {
    if (this.closed) return Promise.reject(new Error('Ingress admission is closed'))
    const key = encodeIngressDeliveryKey({
      provider: event.provider, appId: event.appId, tenantId: event.tenantId,
      chatId: event.chatId, senderId: event.senderId, eventId: event.eventId,
      // Prefer the full id set. Passing the binding family as well would collapse the key to one id.
      // Preserve legacy six-field DingTalk DM keys while tagging group messages with explicit chatType.
      ...(event.senderIds !== undefined
        ? { senderIds: event.senderIds, chatType: event.chatType }
        : event.senderFamily !== undefined
          ? { senderFamily: event.senderFamily, chatType: event.chatType }
          : event.chatType === 'group' ? { chatType: 'group' as const } : {}),
    })
    const pending = this.admissions.get(key)
    if (pending) return pending.then(() => this.accept(event))
    const operation = this.admissionTail.then(async () => {
      if (this.closed) throw new Error('Ingress admission is closed')
      if (event.provider === 'feishu' && this.deploymentRouteStore?.isFeishuAppReleased(event.appId) === true) {
        throw new Error(`Feishu App ID '${event.appId}' listener has been released from cloud ingress`)
      }
      if (Buffer.byteLength(event.text, 'utf8') > this.config.maxPromptBytes) throw new Error('Unsupported or oversized message')
      const age = Date.now() - event.createTime
      if (!Number.isFinite(age) || age > this.config.maxEventAgeMs || age < -this.config.maxFutureSkewMs) throw new Error('Message outside admission time window')
      if (event.provider === 'dingtalk' && (!event.replyRoute || event.replyRoute.expiresAt <= Date.now())) {
        throw new Error('DingTalk requires an unexpired durable reply route')
      }
      if (event.chatType === 'group') {
        if (this.groupBindingChallengeIntake !== undefined) {
          const captured = await this.groupBindingChallengeIntake.handleGroupBindingChallenge(event, key)
          if (captured.handled) {
            return { deliveryKey: key, requestId: captured.requestId, duplicate: captured.duplicate }
          }
        }
        for (const stored of this.ingressStorage.listBindings()) {
          if (stored.provider === event.provider && stored.appId === event.appId
            && stored.tenantId === event.tenantId && stored.chatId === event.chatId) {
            await this.ingressStorage.recordVerifiedChatType(stored.bindingKey, 'group')
          }
        }
      }
      if (event.chatType === 'p2p' && this.participantVerificationChallengeIntake !== undefined) {
        const captured = await this.participantVerificationChallengeIntake.handleParticipantVerificationChallenge(event, key)
        if (captured.handled) {
          return { deliveryKey: key, requestId: captured.requestId, duplicate: captured.duplicate }
        }
      }
      const binding = this.bindingFor(key)
      if (!binding) {
        if (event.provider === 'feishu' && event.chatType === 'p2p' && this.firstDmPairingIntake) {
          const paired = await this.firstDmPairingIntake.handleUnboundPrivateDm(event, key)
          if (paired.handled) {
            return { deliveryKey: key, requestId: paired.requestId, duplicate: paired.duplicate }
          }
        }
        throw new Error('No active operator binding for this message')
      }
      const tenantRouteState = this.deploymentRouteStore?.getTenantState(binding.targetTenantId)
      if (tenantRouteState !== undefined && !tenantRouteState.activeIngressEnabled) {
        throw new Error('Ingress task admission is disabled for this deployment')
      }
      if (event.chatType === 'p2p') {
        if (event.provider === 'feishu' && this.firstDmPairingIntake) {
          const inspected = await this.firstDmPairingIntake.handleBoundPrivateDm(event, key, binding)
          if (inspected.handled) {
            return { deliveryKey: key, requestId: inspected.requestId, duplicate: inspected.duplicate }
          }
          if (inspected.rejectedReason !== undefined) {
            throw new Error(inspected.rejectedReason)
          }
        }
        await this.ingressStorage.recordVerifiedChatType(binding.bindingKey, 'p2p')
      }
      const existing = this.ingressStorage.getDelivery(key)
      if (!existing && this.ingressStorage.listDeliveries().length >= this.config.maxStoredDeliveries) throw new Error('Ingress retained delivery limit reached')
      const activeGroupRoute = event.chatType === 'group' ? this.resolveGroupRouteForMessage(event) : undefined
      const dingTalkBotMentioned = event.isInAtList === true
        || (event.chatbotUserId !== undefined && (event.atUserIds ?? []).includes(event.chatbotUserId))
      const groupDecision = event.chatType === 'p2p'
        ? 'private'
        : event.provider === 'dingtalk'
          ? (activeGroupRoute !== undefined
            && event.appId === activeGroupRoute.appId
            && event.tenantId === activeGroupRoute.tenantId
            && event.chatId === activeGroupRoute.chatId
            && dingTalkBotMentioned
            ? 'admit'
            : 'ignore')
          : groupIntakeDecision(event, activeGroupRoute)
      const prompt = groupDecision === 'admit' && activeGroupRoute
        ? stripBoundBotMention(event.text, event.mentions, activeGroupRoute.botOpenId)
        : event.text
      const record = await this.ingressStorage.recordDeliveryReceived({
        deliveryKey: key, operatorId: binding.operatorId, targetTenantId: binding.targetTenantId, prompt,
        ...(event.replyRoute ? { replyRoute: event.replyRoute } : {}),
        ...(event.replyToMessageId !== undefined ? { replyToMessageId: event.replyToMessageId } : {}),
        ...(event.attachments !== undefined && event.attachments.length > 0 ? { attachments: event.attachments } : {}),
      })
      if (event.chatType !== 'p2p' && groupDecision !== 'admit') {
        await this.ingressStorage.updateDeliveryStatus(key, 'failed')
        return { deliveryKey: key, requestId: record.requestId, duplicate: existing !== undefined }
      }
      return { deliveryKey: key, requestId: record.requestId, duplicate: existing !== undefined }
    })
    this.admissions.set(key, operation)
    this.admissionTail = operation.then(() => undefined, () => undefined)
    void operation.finally(() => this.admissions.delete(key)).catch(() => undefined)
    return operation
  }

  /**
   * Run one recovery/dispatch pass. The profile owns scheduling and error reporting.
   * @returns Completion of the shared pass; concurrent calls never start duplicate dispatchers.
   */
  dispatchPending(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Ingress dispatcher is closed'))
    if (this.pumping) return this.pumping
    const operation = this.pump()
    this.pumping = operation
    void operation.finally(() => { if (this.pumping === operation) this.pumping = undefined }).catch(() => undefined)
    return operation
  }

  /**
   * Poll pending Stage 3 / cloud manager-approved publication prompts and dispatches when wired.
   * @returns Completion of one publication poll pass (no-op when publication bridge is absent).
   */
  async pollPublications(): Promise<void> {
    if (this.closed) return
    await this.publication?.pollPending()
  }

  private async pump(): Promise<void> {
    const blocked = new Set<string>()
    const occupiedTenants = new Set<string>()
    const failures: unknown[] = []
    const deferredBusy: Error[] = []
    const records = [...this.ingressStorage.listDeliveries()].sort((a, b) => Number(a.status === 'received') - Number(b.status === 'received'))
    for (const record of records) {
      if (this.closed) break
      const conversation = JSON.stringify(this.identity(record.deliveryKey).slice(0, 5))
      const parsedIdentity = parseIngressDeliveryKey(record.deliveryKey)
      const activeGroupForRecord = this.resolveGroupRouteForIdentity(parsedIdentity, record.targetTenantId, record.deliveryKey)
      const isGroupDelivery = parsedIdentity.chatType === 'group' && activeGroupForRecord !== undefined

      try {
        const binding = this.bindingFor(record.deliveryKey, record.targetTenantId)
        if (!binding || binding.operatorId !== record.operatorId || binding.targetTenantId !== record.targetTenantId) {
          const hasPinnedRoute = this.deploymentRouteStore
            ?.getTenantState(record.targetTenantId)
            ?.inFlightDeliveryGenerations[record.deliveryKey] !== undefined
          if (record.status === 'received') {
            if (this.stagedDeliveryAttachments.has(record.deliveryKey) || hasPinnedRoute) {
              const client = await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId)).catch(() => undefined)
              await client?.cancelDelivery(record.deliveryKey).catch(() => undefined)
              this.stagedDeliveryAttachments.delete(record.deliveryKey)
            }
            await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'failed')
            await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
          } else if (record.status === 'in_flight') {
            const client = await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId))
            await client.cancelDelivery(record.deliveryKey)
            this.stagedDeliveryAttachments.delete(record.deliveryKey)
            await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'unknown')
            await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
          } else if (record.status === 'completed' && record.outboxStatus === 'pending') {
            await this.ingressStorage.closeOutbox(record.deliveryKey, 'Operator binding revoked', false)
            await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
          } else if (record.status === 'completed' && record.outboxStatus !== 'in_flight') {
            await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
          }
          blocked.add(conversation)
          continue
        }
        // Refresh and Stage 3 host publication commands run without blocking on an active model turn.
        const ownerCommand = record.status === 'received' && routeCommandOf(record.prompt) !== undefined
        const stage3Command = record.status === 'received' && this.publication !== undefined
          && parseStage3Command(record.prompt) !== undefined
        const tenantBusy = record.status === 'received' && occupiedTenants.has(record.targetTenantId)
        // An older unknown group request must not block settlement of another admitted group task,
        // while ordinary received group deliveries still honor tenantBusy when the tenant is occupied.
        if (!ownerCommand && !stage3Command
          && (tenantBusy || (!isGroupDelivery && blocked.has(conversation)))) continue
        let observedRuntimeActive = false
        if (record.status === 'received' || record.status === 'in_flight' || record.status === 'unknown') {
          const client = await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId))
          const alreadyTrackedOnIngress = this.deploymentRouteStore
            ?.getTenantState(record.targetTenantId)
            ?.inFlightDeliveryGenerations[record.deliveryKey] !== undefined
          let trackedInFlight = false
          try {
            if (record.status === 'received') {
              const command = routeCommandOf(record.prompt)
              if (command) {
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'in_flight')
                await this.issueOwnerCommand(record, client, command)
              } else if (this.publication && parseStage3Command(record.prompt) !== undefined) {
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'in_flight')
                await this.issueStage3Command(record, client)
              } else {
                const groupAudience = isGroupDelivery && parsedIdentity.provider === 'feishu'
                  ? await this.fetchGroupAudience(activeGroupForRecord)
                  : undefined
                const requesterDmChatId = isGroupDelivery
                  ? this.activeRequesterDmChatFor(parsedIdentity, record.targetTenantId)
                  : undefined
                const stagedAttachments = await this.stageDeliveryAttachments(record, client)
                const pinnedRoute = this.deploymentRouteStore?.getTenantState(record.targetTenantId) !== undefined
                  ? await this.deploymentRouteStore.trackInFlightDelivery(record.targetTenantId, record.deliveryKey)
                  : undefined
                trackedInFlight = pinnedRoute !== undefined
                const conversation = await this.publishedConversationFields(record, pinnedRoute, groupAudience)
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'in_flight')
                const accepted = await client.submitDelivery({
                  deliveryKey: record.deliveryKey, requestId: record.requestId, operatorId: record.operatorId,
                  prompt: record.prompt, sessionId: record.sessionId,
                  ...this.quoteFields(record),
                  ...conversation,
                  ...(groupAudience !== undefined ? { groupAudience } : {}),
                  ...(pinnedRoute !== undefined ? { deploymentGeneration: pinnedRoute.generation } : {}),
                  ...(requesterDmChatId !== undefined ? { requesterDmChatId } : {}),
                  ...(stagedAttachments !== undefined && stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
                })
                this.stagedDeliveryAttachments.delete(record.deliveryKey)
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'in_flight', accepted.sessionId)
              }
            }
            const currentRecord = this.ingressStorage.getDelivery(record.deliveryKey)
            if (currentRecord && currentRecord.status !== 'completed' && currentRecord.status !== 'failed') {
              let delivery = await client.getDelivery(record.deliveryKey)
              let outcome = delivery.reconciliation
              const command = routeCommandOf(currentRecord.prompt)
              // Prepared Feishu context can survive a restart before the tenant receives its first request.
              const maySubmit = outcome.state === 'reserved' && outcome.queued !== true
                || outcome.state === 'not_found' && currentRecord.sessionId === null && currentRecord.publishedConversation !== undefined
              if (maySubmit && command === undefined
                && !blocked.has(conversation) && !occupiedTenants.has(record.targetTenantId)) {
                const groupAudience = isGroupDelivery && parsedIdentity.provider === 'feishu'
                  ? await this.fetchGroupAudience(activeGroupForRecord)
                  : undefined
                const requesterDmChatId = isGroupDelivery
                  ? this.activeRequesterDmChatFor(parsedIdentity, record.targetTenantId)
                  : undefined
                const stagedAttachments = await this.stageDeliveryAttachments(currentRecord, client)
                const pinnedRoute = this.deploymentRouteStore?.getTenantState(record.targetTenantId) !== undefined
                  ? await this.deploymentRouteStore.trackInFlightDelivery(record.targetTenantId, record.deliveryKey)
                  : undefined
                trackedInFlight = trackedInFlight || pinnedRoute !== undefined
                const accepted = await client.submitDelivery({
                  deliveryKey: record.deliveryKey, requestId: record.requestId, operatorId: record.operatorId,
                  prompt: record.prompt, sessionId: record.sessionId,
                  ...this.quoteFields(record),
                  ...await this.publishedConversationFields(currentRecord, pinnedRoute, groupAudience),
                  ...(groupAudience !== undefined ? { groupAudience } : {}),
                  ...(pinnedRoute !== undefined ? { deploymentGeneration: pinnedRoute.generation } : {}),
                  ...(requesterDmChatId !== undefined ? { requesterDmChatId } : {}),
                  ...(stagedAttachments !== undefined && stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
                })
                this.stagedDeliveryAttachments.delete(record.deliveryKey)
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'in_flight', accepted.sessionId)
                delivery = await client.getDelivery(record.deliveryKey)
                outcome = delivery.reconciliation
              }
              if (outcome.state === 'admitted' || outcome.state === 'reserved') {
                observedRuntimeActive = true
              }
              if (delivery.intakeAck && parsedIdentity.provider === 'feishu' && parsedIdentity.chatType === 'p2p') {
                const { taskId, assistantId, projectCode, snapshotVersion } = delivery.intakeAck
                const text = `已接单\n任务编号 ${taskId}\n处理目标 ${assistantId}\n项目 ${projectCode}\n资料版本 ${snapshotVersion}`
                if (Buffer.byteLength(text, 'utf8') > this.config.maxReplyBytes) throw new Error('Intake acknowledgement exceeds configured byte limit')
                await this.ingressStorage.prepareIntakeAck(record.deliveryKey, text)
              }
              if (command && outcome.state === 'published') {
                await this.ingressStorage.completeRouteReply(record.deliveryKey, outcome.version)
              } else if (command && (outcome.state === 'refresh_pending' || outcome.state === 'not_found')) {
                await this.issueOwnerCommand(record, client, command)
              } else if (outcome.state === 'completed') {
                if (outcome.resultText !== null && Buffer.byteLength(outcome.resultText, 'utf8') > this.config.maxReplyBytes) throw new Error('Reply exceeds configured byte limit')
                await this.ingressStorage.completeWithReply(
                  record.deliveryKey, outcome.sessionId, outcome.resultText, outcome.correlate === true,
                )
                if (outcome.resultText === null) {
                  await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
                }
              } else if (outcome.state === 'failed' || outcome.state === 'cancelled') {
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'failed', outcome.sessionId)
                await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
              } else if (outcome.state !== 'admitted' && outcome.state !== 'reserved' && outcome.state !== 'published') {
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'unknown')
              }
            }
          } catch (error) {
            // A route rejection is a stored result. It does not open a session or fail the dispatch pass.
            if (isAdmissionRejected(error)) {
              this.stagedDeliveryAttachments.delete(record.deliveryKey)
              await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'failed')
              await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
              continue
            }
            // A typed pre-receipt not-admitted error defers without mutating an already in-flight/unknown reservation.
            // Keep any ingress generation pin intact so retries stay consistent with runtime pinnedDeliveries across rollovers.
            if (isNotAdmitted(error)) {
              if (record.status === 'received') {
                await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'received')
              }
              throw error
            }
            this.stagedDeliveryAttachments.delete(record.deliveryKey)
            // A pre-handshake refusal has not submitted this record. Leave its identity unchanged for the next poll.
            if (!isSecondWriterRefused(error)) {
              await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'unknown')
            } else if (record.status === 'received') {
              await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'received')
              if (trackedInFlight && !alreadyTrackedOnIngress) {
                await this.deploymentRouteStore?.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
                await this.ingressStorage.clearPublishedConversation(record.deliveryKey)
              }
            }
            throw error
          }
        }
        const current = this.ingressStorage.getDelivery(record.deliveryKey)
        if (!current) throw new Error('Delivery disappeared under ingress writer')
        await this.sendIntakeAck(current)
        if (current.status === 'in_flight' || current.status === 'unknown') {
          blocked.add(conversation)
          // An older unknown group request that is not active on the runtime must not hold the tenant slot.
          if (current.status === 'in_flight' || observedRuntimeActive || !isGroupDelivery) {
            occupiedTenants.add(current.targetTenantId)
          }
        }
        if (current.outboxStatus === 'in_flight') {
          await this.ingressStorage.recordOutboxFailure(current.deliveryKey, current.outboxVersion, current.outboxAttempts, 'Previous send attempt has no durable confirmation', true)
          if (current.sessionId !== null || current.outboxDestinationChatId !== undefined) {
            const settleClient = await this.clientProvider.getClient(parseTargetTenantId(current.targetTenantId)).catch(() => undefined)
            await settleClient?.settleResult?.({ deliveryKey: current.deliveryKey, outcome: 'lost', messageId: null }).catch(() => undefined)
          }
        }
        const latest = this.ingressStorage.getDelivery(record.deliveryKey) ?? current
        if (latest.outboxStatus === 'sent' && latest.correlate && latest.correlationStatus !== 'confirmed'
          && latest.correlationAttempts < MAX_CORRELATION_ATTEMPTS) {
          await this.finishCorrelation(latest, latest.outboxMessageId)
        }
        const afterCorrelation = this.ingressStorage.getDelivery(record.deliveryKey) ?? latest
        if (afterCorrelation.outboxStatus === 'sent' && afterCorrelation.dmSettleStatus === 'pending') {
          await this.reconcileConfirmedDmSettle(afterCorrelation)
        }
        const afterSettle = this.ingressStorage.getDelivery(record.deliveryKey) ?? afterCorrelation
        await this.sendGroupNotice(afterSettle)
        const ready = this.ingressStorage.getDelivery(record.deliveryKey) ?? afterSettle
        if (ready.status === 'completed' && ready.outboxReplyText !== null && ready.outboxStatus === 'pending') {
          await this.sendReply(ready)
        }
        const settledRecord = this.ingressStorage.getDelivery(record.deliveryKey) ?? ready
        if (
          this.deploymentRouteStore !== undefined
          && (settledRecord.status === 'failed'
            || (settledRecord.status === 'completed'
              && (settledRecord.outboxReplyText === null
                || (settledRecord.outboxStatus !== 'pending' && settledRecord.outboxStatus !== 'in_flight'))
              && (settledRecord.groupNotice === undefined
                || (settledRecord.groupNotice.state !== 'pending' && settledRecord.groupNotice.state !== 'in_flight'))))
        ) {
          await this.deploymentRouteStore.settleInFlightDelivery(record.targetTenantId, record.deliveryKey)
        }
      } catch (error) {
        blocked.add(conversation)
        if (isSecondWriterRefused(error) || isNotAdmitted(error)) {
          if (isNotAdmitted(error)) occupiedTenants.add(record.targetTenantId)
          deferredBusy.push(error)
          continue
        }
        if (this.ingressStorage.getDelivery(record.deliveryKey)?.status !== 'received') occupiedTenants.add(record.targetTenantId)
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, 'One or more tenant deliveries could not be dispatched')
    const deferred = deferredBusy[0]
    if (deferredBusy.length === 1) {
      if (deferred === undefined) throw new Error('Tenant busy deferral was not retained')
      throw deferred
    }
    if (deferredBusy.length > 1) throw new AggregateError(deferredBusy, 'Tenant dispatch is deferred while busy')
  }

  private async sendIntakeAck(record: IngressDeliveryRecord): Promise<void> {
    const notice = record.intakeAck
    if (this.closed || !notice) return
    if (notice.state === 'in_flight') {
      await this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'in_flight', 'unknown')
      return
    }
    if (notice.state !== 'pending') return
    const client = await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId))
    const decision = await client.authorizeResult?.({ deliveryKey: record.deliveryKey, sessionId: record.sessionId, purpose: 'intake' })
    if (decision?.decision !== 'allow') {
      await this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'pending', 'failed')
      return
    }
    const claimed = await this.bindingOperation(async () => {
      const binding = this.bindingFor(record.deliveryKey)
      if (!binding || binding.operatorId !== record.operatorId || binding.targetTenantId !== record.targetTenantId) {
        await this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'pending', 'failed')
        return false
      }
      return this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'pending', 'in_flight')
    })
    if (!claimed) return
    let sent: { readonly messageId: string | null }
    try {
      sent = await this.replySender.sendReply({ ...record, outboxReplyText: notice.text })
    } catch (error) {
      const definiteFailure = z.object({ status: z.literal('failed') }).safeParse(error).success
      await this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'in_flight', definiteFailure ? 'failed' : 'unknown')
      return
    }
    await this.ingressStorage.transitionIntakeAck(record.deliveryKey, 'in_flight', 'sent', sent.messageId)
  }

  private async reconcileConfirmedDmSettle(
    record: IngressDeliveryRecord,
    providedClient?: TenantDeliveryClient,
  ): Promise<boolean> {
    if (this.closed || record.outboxStatus !== 'sent' || record.dmSettleStatus !== 'pending') return true
    try {
      const client = providedClient ?? await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId))
      if (client.settleResult) {
        await client.settleResult({
          deliveryKey: record.deliveryKey,
          outcome: 'confirmed',
          messageId: record.outboxMessageId,
        })
      }
      await this.ingressStorage.markDmSettleConfirmed(record.deliveryKey)
      return true
    } catch (_error) {
      // The DM send is already confirmed locally. Keep dmSettleStatus='pending' and retry on the next pass.
      return false
    }
  }

  private async sendGroupNotice(record: IngressDeliveryRecord): Promise<void> {
    const notice = record.groupNotice
    if (this.closed || !notice) return
    const client = await this.clientProvider.getClient(parseTargetTenantId(record.targetTenantId))
    if (notice.state === 'in_flight') {
      await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'in_flight', 'unknown')
      await client.settleResult?.({
        deliveryKey: record.deliveryKey,
        outcome: 'lost',
        messageId: null,
        purpose: 'group_notice',
      }).catch(() => undefined)
      return
    }
    if (notice.state !== 'pending') return
    if (record.outboxStatus !== 'sent' || record.dmSettleStatus === 'pending') return
    const parsedIdentity = parseIngressDeliveryKey(record.deliveryKey)
    if (parsedIdentity.provider !== 'feishu' || parsedIdentity.chatType !== 'group' || notice.chatId !== parsedIdentity.chatId) {
      await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'pending', 'failed')
      return
    }
    const activeGroupForNotice = this.resolveGroupRouteForIdentity(parsedIdentity, record.targetTenantId, record.deliveryKey)
    const groupAudience = activeGroupForNotice !== undefined
      ? await this.fetchGroupAudience(activeGroupForNotice)
      : undefined
    const decision = await client.authorizeResult?.({
      deliveryKey: record.deliveryKey,
      sessionId: record.sessionId,
      purpose: 'group_notice',
      ...(groupAudience !== undefined ? { groupAudience } : {}),
    })
    if (decision?.decision === 'uncertain') {
      await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'pending', 'unknown')
      return
    }
    if (decision?.decision !== 'allow' || decision.destinationChatId !== notice.chatId) {
      await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'pending', 'failed')
      return
    }
    const claimed = await this.bindingOperation(async () => {
      const binding = this.bindingFor(record.deliveryKey, record.targetTenantId)
      if (!binding || binding.operatorId !== record.operatorId || binding.targetTenantId !== record.targetTenantId) {
        await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'pending', 'failed')
        return false
      }
      return this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'pending', 'in_flight')
    })
    if (!claimed) return
    let sent: { readonly messageId: string | null }
    try {
      sent = await this.replySender.sendReply({
        ...record,
        outboxDestinationChatId: notice.chatId,
        outboxReplyText: notice.text,
      })
    } catch (error) {
      const definiteFailure = z.object({ status: z.literal('failed') }).safeParse(error).success
      await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'in_flight', definiteFailure ? 'failed' : 'unknown')
      if (!definiteFailure) {
        await client.settleResult?.({
          deliveryKey: record.deliveryKey,
          outcome: 'lost',
          messageId: null,
          purpose: 'group_notice',
        }).catch(() => undefined)
      }
      return
    }
    await this.ingressStorage.transitionGroupNotice(record.deliveryKey, 'in_flight', 'sent', sent.messageId)
    await client.settleResult?.({
      deliveryKey: record.deliveryKey,
      outcome: 'confirmed',
      messageId: sent.messageId,
      purpose: 'group_notice',
    }).catch(() => undefined)
  }

  private async sendReply(record: IngressDeliveryRecord): Promise<void> {
    if (this.closed) return
    // The outbox row is the send record. A terminal row is not settled again.
    if (record.outboxStatus === 'sent' || record.outboxStatus === 'unknown' || record.outboxStatus === 'failed') return
    const binding = this.bindingFor(record.deliveryKey, record.targetTenantId)
    if (!binding || binding.operatorId !== record.operatorId || binding.targetTenantId !== record.targetTenantId) {
      await this.ingressStorage.closeOutbox(record.deliveryKey, 'Operator binding revoked', false)
      return
    }
    const client = await this.clientProvider.getClient(parseTargetTenantId(binding.targetTenantId))
    if (record.outboxAttempts >= this.config.maxOutboxAttempts) throw new Error('Outbox retry budget exhausted')
    const parsedIdentity = parseIngressDeliveryKey(record.deliveryKey)
    const activeGroupForReply = this.resolveGroupRouteForIdentity(parsedIdentity, record.targetTenantId, record.deliveryKey)
    const isGroupDelivery = parsedIdentity.chatType === 'group' && activeGroupForReply !== undefined
    const groupAudience = isGroupDelivery && parsedIdentity.provider === 'feishu'
      ? await this.fetchGroupAudience(activeGroupForReply)
      : undefined
    const conversation = record.publishedConversation
    if (conversation?.groupAudienceDigest !== undefined && groupAudienceDigest(groupAudience) !== conversation.groupAudienceDigest) {
      await this.ingressStorage.closeOutbox(record.deliveryKey, 'Group membership changed during the conversation turn', false)
      return
    }
    const requesterDmChatId = isGroupDelivery
      ? this.activeRequesterDmChatFor(parsedIdentity, record.targetTenantId)
      : undefined
    const decision = client.authorizeResult
      ? await client.authorizeResult({
        deliveryKey: record.deliveryKey, sessionId: record.sessionId,
        ...(groupAudience !== undefined ? { groupAudience } : {}),
        ...(requesterDmChatId !== undefined ? { requesterDmChatId } : {}),
      })
      : { decision: 'allow' as const, reason: null }
    if (decision.decision === 'deny') {
      await this.ingressStorage.closeOutbox(record.deliveryKey, decision.reason ?? 'delivery denied', false)
      return
    }
    if (decision.decision === 'uncertain') {
      await this.ingressStorage.closeOutbox(record.deliveryKey, decision.reason ?? 'send confirmation lost', true)
      return
    }
    const destinationKind = 'destinationKind' in decision ? decision.destinationKind : undefined
    const decisionDestinationChatId = 'destinationChatId' in decision ? decision.destinationChatId : undefined
    const groupNoticeText = 'groupNoticeText' in decision ? (decision.groupNoticeText ?? null) : null
    let resolvedDestinationChatId: string | undefined
    if (destinationKind === 'requester_dm') {
      if (parsedIdentity.provider !== 'feishu' || parsedIdentity.chatType !== 'group' || !decisionDestinationChatId) {
        await this.ingressStorage.closeOutbox(record.deliveryKey, 'Invalid requester DM destination', false)
        return
      }
      if (
        decisionDestinationChatId === parsedIdentity.chatId
        || decisionDestinationChatId === this.projectGroup?.chatId
        || this.deploymentRouteStore?.hasBoundGroupChat(parsedIdentity.appId, decisionDestinationChatId) === true
        || this.ingressStorage.hasObservedGroupChat(
          parsedIdentity.provider, parsedIdentity.appId, parsedIdentity.tenantId, decisionDestinationChatId,
        )
      ) {
        await this.ingressStorage.closeOutbox(record.deliveryKey, 'Refused private DM delivery to a group chat destination', false)
        return
      }
      const precheckDmBinding = this.dmBindingFor(parsedIdentity, decisionDestinationChatId, record.targetTenantId)
      if (!precheckDmBinding || precheckDmBinding.verifiedChatType === 'group') {
        await this.ingressStorage.closeOutbox(record.deliveryKey, 'Requester private DM operator binding is absent, revoked, or marked as group', false)
        return
      }
      if (this.privateDmVerifier) {
        const memberIdType: IdentifierFamily = precheckDmBinding.senderFamily ?? parsedIdentity.senderFamily ?? 'open_id'
        const verified = await this.privateDmVerifier.verifyPrivateDmChat({
          chatId: decisionDestinationChatId,
          tenantId: parsedIdentity.tenantId,
          memberIdType,
          expectedMemberId: precheckDmBinding.senderId,
        })
        if (!verified.verified) {
          await this.ingressStorage.closeOutbox(
            record.deliveryKey,
            verified.reason ?? 'Destination chat is not a verified 1:1 private DM for requester',
            false,
          )
          return
        }
      } else if (!this.ingressStorage.hasVerifiedP2pObservation(precheckDmBinding)) {
        await this.ingressStorage.closeOutbox(
          record.deliveryKey,
          'Destination chat lacks a verified 1:1 p2p observation for requester',
          false,
        )
        return
      }
      if (groupNoticeText !== null && Buffer.byteLength(groupNoticeText, 'utf8') > this.config.maxReplyBytes) {
        throw new Error('Group status notice exceeds configured byte limit')
      }
      resolvedDestinationChatId = decisionDestinationChatId
    } else if (destinationKind === 'group_notice' || destinationKind === 'group_reply') {
      const validProvider = destinationKind === 'group_reply' || parsedIdentity.provider === 'feishu'
      if (!validProvider || parsedIdentity.chatType !== 'group' || decisionDestinationChatId !== parsedIdentity.chatId) {
        await this.ingressStorage.closeOutbox(record.deliveryKey, 'Invalid group destination', false)
        return
      }
      resolvedDestinationChatId = parsedIdentity.chatId
    }
    let attempt: IngressDeliveryRecord | undefined
    try {
      attempt = await this.bindingOperation(async () => {
        const current = this.ingressStorage.getDelivery(record.deliveryKey)
        if (!current || current.outboxStatus !== 'pending') return undefined
        const active = this.bindingFor(record.deliveryKey, current.targetTenantId)
        if (!active || active.operatorId !== current.operatorId || active.targetTenantId !== current.targetTenantId) {
          await this.ingressStorage.closeOutbox(record.deliveryKey, 'Operator binding revoked', false)
          return undefined
        }
        if (destinationKind === 'group_reply') {
          if (parsedIdentity.provider === 'dingtalk') {
            const dtRoute = this.deploymentRouteStore?.findActiveDingTalkGroupRoute(
              parsedIdentity.appId,
              parsedIdentity.tenantId,
              parsedIdentity.chatId,
            )
            if (dtRoute?.recipientPolicy !== 'group_reply' || dtRoute.tenantId !== current.targetTenantId) {
              await this.ingressStorage.closeOutbox(record.deliveryKey, 'Direct DingTalk group reply policy is no longer active', false)
              return undefined
            }
          } else {
            const route = this.deploymentRouteStore?.findActiveGroupRoute(parsedIdentity.appId, parsedIdentity.chatId)
            if (route?.recipientPolicy !== 'group_reply' || route.tenantId !== current.targetTenantId) {
              await this.ingressStorage.closeOutbox(record.deliveryKey, 'Direct group reply policy is no longer active', false)
              return undefined
            }
          }
        }
        if (destinationKind === 'requester_dm') {
          const dmBinding = resolvedDestinationChatId !== undefined
            ? this.dmBindingFor(parsedIdentity, resolvedDestinationChatId, current.targetTenantId)
            : undefined
          if (
            !dmBinding
            || dmBinding.verifiedChatType === 'group'
            || this.ingressStorage.hasObservedGroupChat(
              parsedIdentity.provider, parsedIdentity.appId, parsedIdentity.tenantId, dmBinding.chatId,
            )
          ) {
            await this.ingressStorage.closeOutbox(record.deliveryKey, 'Requester private DM operator binding is absent or revoked', false)
            return undefined
          }
        }
        return this.ingressStorage.recordOutboxAttempt(current.deliveryKey, current.outboxVersion, resolvedDestinationChatId)
      })
    } catch (error) {
      if (this.closed) return
      throw error
    }
    if (!attempt) return
    let sent: { messageId: string | null }
    try {
      if (attempt.replyRoute && attempt.replyRoute.expiresAt <= Date.now()) {
        await this.ingressStorage.recordOutboxFailure(record.deliveryKey, attempt.outboxVersion, attempt.outboxAttempts, 'Reply capability expired before dispatch', false)
        return
      }
      sent = await this.replySender.sendReply(attempt)
    } catch (error) {
      const status = z.object({ status: z.literal('failed') }).safeParse(error)
      const unknown = !status.success
      await this.ingressStorage.recordOutboxFailure(record.deliveryKey, attempt.outboxVersion, attempt.outboxAttempts,
        'External reply was not confirmed', unknown)
      if (unknown && (attempt.sessionId !== null || destinationKind !== undefined) && client.settleResult) {
        await client.settleResult({ deliveryKey: record.deliveryKey, outcome: 'lost', messageId: null }).catch(() => undefined)
      }
      return
    }
    const needsRuntimeSettle = !attempt.correlate
      && (attempt.sessionId !== null || destinationKind !== undefined)
      && client.settleResult !== undefined
    const pendingGroupNotice = destinationKind === 'requester_dm' && groupNoticeText !== null
      ? { chatId: parsedIdentity.chatId, text: groupNoticeText }
      : undefined
    const committed = await this.ingressStorage.recordOutboxSuccess(
      record.deliveryKey,
      attempt.outboxVersion,
      attempt.outboxAttempts,
      sent.messageId,
      {
        runtimeSettlePending: needsRuntimeSettle,
        ...(pendingGroupNotice !== undefined ? { pendingGroupNotice } : {}),
      },
    )
    if (attempt.correlate) {
      await this.finishCorrelation(attempt, sent.messageId)
      return
    }
    const settled = needsRuntimeSettle ? await this.reconcileConfirmedDmSettle(committed, client) : true
    if (settled && pendingGroupNotice !== undefined) {
      const latest = this.ingressStorage.getDelivery(record.deliveryKey) ?? committed
      await this.sendGroupNotice(latest)
    }
  }

  private async stageDeliveryAttachments(
    record: IngressDeliveryRecord,
    client: TenantDeliveryClient,
  ): Promise<readonly StagedAttachmentRef[] | undefined> {
    const items = record.attachments
    if (!items || items.length === 0) return undefined
    if (!this.attachmentDownloader || !client.stageAttachmentChunk) {
      throw new Error('Inbound attachments require a configured attachment downloader and tenant chunk staging support')
    }
    if (items.length > this.attachmentLimits.maxAttachmentsPerMessage) {
      throw new Error(`Delivery exceeds maxAttachmentsPerMessage (${this.attachmentLimits.maxAttachmentsPerMessage})`)
    }
    const cached = this.stagedDeliveryAttachments.get(record.deliveryKey)
    const maxCacheAgeMs = Math.max(1_000, Math.floor(this.attachmentLimits.staleEntryTtlMs / 2))
    if (cached !== undefined && cached.client === client && (Date.now() - cached.stagedAtMs) < maxCacheAgeMs) {
      return cached.refs
    }
    this.stagedDeliveryAttachments.delete(record.deliveryKey)
    const refs: StagedAttachmentRef[] = []
    let cumulativeBytes = 0
    let stagedAnyChunk = false
    try {
      for (const item of items) {
        if (item.declaredBytes !== undefined && item.declaredBytes > this.attachmentLimits.maxAttachmentBytes) {
          throw new Error(`Attachment '${item.fileName}' exceeds maxAttachmentBytes (${this.attachmentLimits.maxAttachmentBytes})`)
        }
        const downloaded = await this.attachmentDownloader.downloadMessageResource({
          messageId: item.messageId,
          resourceKey: item.resourceKey,
          resourceType: item.resourceType,
          maxBytes: this.attachmentLimits.maxAttachmentBytes,
        })
        cumulativeBytes += downloaded.bytes.byteLength
        if (cumulativeBytes > this.attachmentLimits.maxTotalAttachmentBytes) {
          throw new Error(`Delivery attachments exceed maxTotalAttachmentBytes (${this.attachmentLimits.maxTotalAttachmentBytes})`)
        }
        const { ref, chunks } = buildAttachmentChunks({
          deliveryKey: record.deliveryKey,
          attachmentId: item.attachmentId,
          fileName: item.fileName,
          declaredKind: item.declaredKind,
          declaredMimeType: item.declaredMimeType,
          rawBytes: downloaded.bytes,
          maxChunkBytes: this.attachmentLimits.maxChunkBytes,
          maxAttachmentBytes: this.attachmentLimits.maxAttachmentBytes,
        })
        for (const chunk of chunks) {
          stagedAnyChunk = true
          await client.stageAttachmentChunk(chunk)
        }
        refs.push(ref)
      }
      this.stagedDeliveryAttachments.set(record.deliveryKey, { client, refs, stagedAtMs: Date.now() })
      return refs
    } catch (error) {
      this.stagedDeliveryAttachments.delete(record.deliveryKey)
      if (stagedAnyChunk) {
        await client.cancelDelivery(record.deliveryKey).catch(() => undefined)
      }
      throw error
    }
  }

  /**
   * Fetch authoritative group membership and push it to each registered tenant runtime
   * for both static project groups and dynamically bound cloud deployment group routes.
   * When no project group is active, this is a no-op.
   * @returns Resolution after each tenant runtime records its observation.
   */
  async syncGroupAudience(): Promise<void> {
    if (this.closed) return
    const routes = this.allActiveGroupRoutes()
    if (routes.length === 0) return
    for (const route of routes) {
      const observation = await this.fetchGroupAudience(route)
      if (this.closed) break
      if (observation === undefined) continue
      const client = await this.clientProvider.getClient(parseTargetTenantId(route.targetTenantId))
      if (!client.syncGroupAudience) continue
      await client.syncGroupAudience({ chatId: route.chatId, observation })
    }
  }

  private async fetchGroupAudience(route?: RegisteredGroupRoute): Promise<GroupMembershipObservation | undefined> {
    const target = route ?? this.projectGroup
    if (!target || !this.groupAudienceLookup) return undefined
    try {
      return await this.groupAudienceLookup.fetchGroupMembers(target)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return { complete: false, members: [], observedAt: new Date().toISOString() }
    }
  }

  private toRegisteredGroupRoute(route: BoundFeishuGroupRoute): RegisteredGroupRoute | undefined {
    const feishuTenantId = route.feishuTenantId ?? route.approvers[0]?.tenantId
    const operatorId = route.operatorId ?? this.tenantDefaultOperators[route.tenantId]
    if (!feishuTenantId || !operatorId) return undefined
    return {
      appId: route.appId,
      tenantId: feishuTenantId,
      chatId: route.chatId,
      botOpenId: route.botOpenId,
      operatorId,
      targetTenantId: route.tenantId,
    }
  }

  private allActiveGroupRoutes(): readonly RegisteredGroupRoute[] {
    const byKey = new Map<string, RegisteredGroupRoute>()
    if (this.projectGroup !== undefined) {
      byKey.set(`${this.projectGroup.appId}:${this.projectGroup.chatId}`, this.projectGroup)
    }
    for (const bound of this.deploymentRouteStore?.listActiveGroupRoutes() ?? []) {
      const converted = this.toRegisteredGroupRoute(bound)
      if (converted !== undefined) {
        byKey.set(`${converted.appId}:${converted.chatId}`, converted)
      }
    }
    return [...byKey.values()]
  }

  private resolveGroupRouteForIdentity(
    identity: ReturnType<typeof parseIngressDeliveryKey>,
    targetTenantId?: string,
    deliveryKey?: string,
  ): RegisteredGroupRoute | undefined {
    if (identity.chatType !== 'group') return undefined
    if (identity.provider === 'dingtalk') {
      return this.resolveGroupRouteForMessage({
        provider: identity.provider,
        appId: identity.appId,
        tenantId: identity.tenantId,
        chatId: identity.chatId,
        chatType: identity.chatType,
      })
    }
    if (targetTenantId !== undefined && deliveryKey !== undefined) {
      const pinned = this.deploymentRouteStore?.findGroupRouteForDelivery(targetTenantId, deliveryKey)
      if (pinned !== undefined && pinned.appId === identity.appId && pinned.chatId === identity.chatId) {
        const converted = this.toRegisteredGroupRoute(pinned)
        if (converted && converted.tenantId === identity.tenantId) return converted
      }
    }
    return this.resolveGroupRouteForMessage({
      provider: identity.provider,
      appId: identity.appId,
      tenantId: identity.tenantId,
      chatId: identity.chatId,
      chatType: identity.chatType,
    })
  }

  /**
   * Copy a confirmed platform message id onto the runtime question.
   * A failure leaves the outbox sent and is retried without another platform send.
   * @param record - Delivery whose send is already confirmed.
   * @param messageId - Platform message id from that confirmation, or null when the protocol omitted one.
   * @returns Resolution after the local copy or its pending retry mark.
   */
  private async finishCorrelation(record: IngressDeliveryRecord, messageId: string | null): Promise<void> {
    const current = this.ingressStorage.getDelivery(record.deliveryKey) ?? record
    if (!current.correlate || current.correlationStatus === 'confirmed') return
    if (current.correlationAttempts >= MAX_CORRELATION_ATTEMPTS) return
    const binding = this.bindingFor(current.deliveryKey)
    if (!binding) return
    try {
      const client = await this.clientProvider.getClient(parseTargetTenantId(binding.targetTenantId))
      if (!client.settleResult) {
        if (messageId === null) {
          await this.ingressStorage.noteCorrelation(current.deliveryKey, 'confirmed')
        }
        return
      }
      await client.settleResult({ deliveryKey: current.deliveryKey, outcome: 'confirmed', messageId })
      await this.ingressStorage.noteCorrelation(current.deliveryKey, 'confirmed')
    } catch (error) {
      // The platform already accepted this send. A lost connection or a failed copy is retried locally.
      if (!(error instanceof Error)) throw error
      await this.ingressStorage.noteCorrelation(current.deliveryKey, 'pending')
    }
  }

  private quoteFields(record: IngressDeliveryRecord): { quotedMessageId?: string; quotedDeliveryKey?: string } {
    const quotedMessageId = record.replyToMessageId
    if (quotedMessageId === undefined) return {}
    const quoted = this.ingressStorage.deliveryForOutboxMessage(quotedMessageId)
    if (!quoted) return { quotedMessageId }
    const incoming = parseIngressDeliveryKey(record.deliveryKey)
    const prior = parseIngressDeliveryKey(quoted.deliveryKey)
    const sameChannel = incoming.provider === prior.provider && incoming.appId === prior.appId
      && incoming.tenantId === prior.tenantId && incoming.chatId === prior.chatId && incoming.chatType === prior.chatType
    const sameConversation = sameChannel && (incoming.chatType === 'group' || incoming.senderId === prior.senderId)
    return sameConversation ? { quotedMessageId, quotedDeliveryKey: quoted.deliveryKey } : { quotedMessageId }
  }

  private async publishedConversationFields(
    record: IngressDeliveryRecord,
    route: IngressGenerationSnapshot | undefined,
    groupAudience: GroupMembershipObservation | undefined,
  ): Promise<{ conversationHistory?: PublishedConversationTurn[] }> {
    if (route === undefined) return {}
    const current = parseIngressDeliveryKey(record.deliveryKey)
    if (current.provider !== 'feishu'
      || (current.chatType !== 'p2p' && (current.chatType !== 'group'
        || route.groupRoute?.chatId !== current.chatId || route.groupRoute.recipientPolicy !== 'group_reply'))) return {}

    const digest = groupAudienceDigest(groupAudience)
    const sameAudience = (prior: IngressDeliveryRecord): boolean => prior.deliveryKey !== record.deliveryKey
      && prior.targetTenantId === record.targetTenantId && prior.operatorId === record.operatorId
      && prior.publishedConversation?.generation === route.generation
      && (current.chatType === 'p2p' || (digest !== undefined && prior.publishedConversation.groupAudienceDigest === digest))
      && samePublishedFeishuConversation(current, parseIngressDeliveryKey(prior.deliveryKey))
    const turnFor = (prior: IngressDeliveryRecord): PublishedConversationTurn | undefined => {
      if (!sameAudience(prior) || prior.status !== 'completed' || prior.outboxStatus !== 'sent' || prior.outboxMessageId === null
        || prior.outboxReplyText === null
        || (current.chatType === 'group' && prior.outboxDestinationChatId !== current.chatId)
        || (current.chatType === 'p2p' && prior.outboxDestinationChatId != null && prior.outboxDestinationChatId !== current.chatId)) return undefined
      return { deliveryKey: prior.deliveryKey, question: prior.prompt, reply: sanitizeOutboundText(prior.outboxReplyText) }
    }
    const stored = this.ingressStorage.getDelivery(record.deliveryKey)?.publishedConversation
    if (stored !== undefined) {
      if (stored.generation !== route.generation || stored.groupAudienceDigest !== digest) return {}
      const turns = stored.history.flatMap((key) => {
        const prior = this.ingressStorage.getDelivery(key)
        const turn = prior === undefined ? undefined : turnFor(prior)
        return turn === undefined ? [] : [turn]
      })
      return turns.length > 0 ? { conversationHistory: turns } : {}
    }

    const recentFirst = []
    if (!isFeishuTopicReset(record.prompt)) {
      if (current.chatType === 'p2p') {
        const candidates = this.ingressStorage.listDeliveries()
          .filter(prior => prior.receivedAt <= record.receivedAt && sameAudience(prior))
          .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
        for (const prior of candidates) {
          if (isFeishuTopicReset(prior.prompt)) break
          const turn = turnFor(prior)
          if (turn !== undefined) recentFirst.push(turn)
        }
      } else if (record.replyToMessageId !== undefined) {
        const parent = this.ingressStorage.deliveryForOutboxMessage(record.replyToMessageId)
        const turn = parent === undefined ? undefined : turnFor(parent)
        if (parent !== undefined && turn !== undefined) {
          recentFirst.push(turn)
          for (const key of [...(parent.publishedConversation?.history ?? [])].reverse()) {
            const ancestor = this.ingressStorage.getDelivery(key)
            const earlier = ancestor === undefined ? undefined : turnFor(ancestor)
            if (earlier === undefined) break
            recentFirst.push(earlier)
          }
        }
      }
    }
    const history: PublishedConversationTurn[] = []
    const budget = Math.min(this.config.maxPromptBytes, Math.floor(MAX_FRAME_BYTES / 8))
    let bytes = 2
    for (const turn of recentFirst) {
      if (isFeishuTopicReset(turn.question)) break
      bytes += Buffer.byteLength(JSON.stringify(turn), 'utf8') + 1
      if (bytes > budget) break
      history.unshift(turn)
    }
    await this.ingressStorage.pinPublishedConversation(record.deliveryKey, {
      generation: route.generation,
      history: history.map(turn => turn.deliveryKey),
      ...(digest !== undefined ? { groupAudienceDigest: digest } : {}),
    })
    return history.length > 0 ? { conversationHistory: history } : {}
  }

  private async issueOwnerCommand(
    record: IngressDeliveryRecord, client: TenantDeliveryClient, command: 'refresh',
  ): Promise<void> {
    if (!client.routeCommand) throw new Error('Tenant route command is unavailable')
    const routed = await client.routeCommand({
      deliveryKey: record.deliveryKey, requestId: record.requestId, operatorId: record.operatorId, command,
    })
    if (routed.status !== 'completed') await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'failed')
    else await this.ingressStorage.completeRouteReply(record.deliveryKey, routed.detail ?? '')
  }

  private async issueStage3Command(
    record: IngressDeliveryRecord, client: TenantDeliveryClient,
  ): Promise<void> {
    const publicationAction = client.publicationAction
    if (!this.publication || !publicationAction) {
      throw new Error('Stage 3 publication command channel is unavailable')
    }
    const handled = await this.publication.handleCommand(record, {
      publicationAction: action => publicationAction.call(client, action),
    })
    if (handled.status !== 'completed') {
      await this.ingressStorage.updateDeliveryStatus(record.deliveryKey, 'failed')
      return
    }
    await this.ingressStorage.completeRouteReply(record.deliveryKey, handled.replyText)
  }

  private identity(key: string): ['feishu' | 'dingtalk', string, string, string, string, string] {
    const parsed = parseIngressDeliveryKey(key)
    return [parsed.provider, parsed.appId, parsed.tenantId, parsed.chatId, parsed.senderId, parsed.eventId]
  }

  private bindingFor(key: string, targetTenantId?: string): OperatorBindingRecord | undefined {
    const identity = parseIngressDeliveryKey(key)
    if (identity.provider === 'dingtalk' && this.managedDingTalkBinding) {
      const binding = this.managedDingTalkBinding
      if (binding.appId === identity.appId && binding.tenantId === identity.tenantId
        && binding.chatId === identity.chatId && binding.senderId === identity.senderId
        && (targetTenantId === undefined || binding.targetTenantId === targetTenantId)) {
        return binding
      }
    }
    const group = this.groupBinding(identity, targetTenantId, key)
    if (group) return group
    const lookup = (senderId: string) => this.ingressStorage.findActiveBinding(
      identity.provider, identity.appId, identity.tenantId, identity.chatId, senderId,
    )
    if (identity.senderIds === undefined) {
      const binding = lookup(identity.senderId)
      return binding && IngressStorage.senderMatches(binding, identity) ? binding : undefined
    }
    for (const family of ['open_id', 'user_id', 'union_id'] as const) {
      const value = identity.senderIds[family]
      if (value === undefined || value === '') continue
      const binding = lookup(value)
      if (!binding) continue
      if (binding.senderFamily === undefined) {
        if (value === identity.senderId) return binding
        continue
      }
      if (binding.senderFamily === family) return binding
    }
    return undefined
  }

  private activeRequesterDmChatFor(
    identity: ReturnType<typeof parseIngressDeliveryKey>,
    targetTenantId: string,
  ): string | undefined {
    for (const row of this.ingressStorage.listBindings()) {
      if (
        row.revokedAt !== null
        || row.provider !== identity.provider
        || row.appId !== identity.appId
        || row.tenantId !== identity.tenantId
        || row.targetTenantId !== targetTenantId
        || row.verifiedChatType === 'group'
        || row.chatId === identity.chatId
        || row.chatId === this.projectGroup?.chatId
        || this.deploymentRouteStore?.hasBoundGroupChat(identity.appId, row.chatId) === true
        || (identity.provider === 'dingtalk' && this.deploymentRouteStore?.hasBoundDingTalkGroupChat(identity.appId, row.chatId) === true)
        || this.ingressStorage.hasObservedGroupChat(identity.provider, identity.appId, identity.tenantId, row.chatId)
      ) {
        continue
      }
      if (!IngressStorage.senderMatches(row, identity)) continue
      return row.chatId
    }
    return undefined
  }

  private dmBindingFor(
    identity: ReturnType<typeof parseIngressDeliveryKey>,
    dmChatId: string,
    targetTenantId: string,
  ): OperatorBindingRecord | undefined {
    const lookup = (senderId: string) => {
      const binding = this.ingressStorage.findActiveBinding(
        identity.provider, identity.appId, identity.tenantId, dmChatId, senderId,
      )
      return binding && binding.targetTenantId === targetTenantId ? binding : undefined
    }
    if (identity.senderIds === undefined) {
      const binding = lookup(identity.senderId)
      return binding && IngressStorage.senderMatches(binding, identity) ? binding : undefined
    }
    for (const family of ['open_id', 'user_id', 'union_id'] as const) {
      const value = identity.senderIds[family]
      if (value === undefined || value === '') continue
      const binding = lookup(value)
      if (!binding) continue
      if (binding.senderFamily === undefined) {
        if (value === identity.senderId) return binding
        continue
      }
      if (binding.senderFamily === family) return binding
    }
    return undefined
  }

  private groupBinding(
    identity: ReturnType<typeof parseIngressDeliveryKey>,
    targetTenantId?: string,
    deliveryKey?: string,
  ): OperatorBindingRecord | undefined {
    const route = this.resolveGroupRouteForIdentity(identity, targetTenantId, deliveryKey)
    if (!route || identity.chatType !== 'group') return undefined
    if (identity.appId !== route.appId || identity.tenantId !== route.tenantId || identity.chatId !== route.chatId) return undefined
    if (identity.provider === 'dingtalk') {
      // No implicit permission expansion on DingTalk group entry: sender must already hold an active verified DM binding.
      if (this.activeRequesterDmChatFor(identity, route.targetTenantId) === undefined) return undefined
      return {
        bindingKey: encodeOperatorBindingKey('dingtalk', route.appId, route.tenantId, route.chatId, identity.senderId),
        operatorId: route.operatorId, targetTenantId: route.targetTenantId, provider: 'dingtalk',
        appId: route.appId, tenantId: route.tenantId, chatId: route.chatId, senderId: identity.senderId,
        authorizedAt: '1970-01-01T00:00:00.000Z', revokedAt: null,
      }
    }
    return {
      bindingKey: encodeOperatorBindingKey('feishu', route.appId, route.tenantId, route.chatId, identity.senderId),
      operatorId: route.operatorId, targetTenantId: route.targetTenantId, provider: 'feishu',
      appId: route.appId, tenantId: route.tenantId, chatId: route.chatId, senderId: identity.senderId,
      ...(identity.senderFamily !== undefined ? { senderFamily: identity.senderFamily } : {}),
      authorizedAt: '1970-01-01T00:00:00.000Z', revokedAt: null,
    }
  }

  /**
   * Serialize live binding administration and card decisions at one ingress authority.
   * @param deliveryKey - Canonical identity selected from a stored delivery.
   * @param operation - Bounded work authorized for the current binding.
   * @returns Operation result; queued revocation takes effect before subsequent decisions.
   */
  withAuthorizedBinding<T>(deliveryKey: string, operation: (binding: OperatorBindingRecord) => Promise<T>): Promise<T> {
    return this.bindingOperation(async () => {
      const binding = this.bindingFor(deliveryKey)
      if (!binding) throw new OperatorBindingUnavailableError('Operator binding is unavailable')
      return operation(binding)
    })
  }

  /**
   * Serialize a durable binding-key authority check against concurrent revocations.
   * @param bindingKey - Durable operator binding key.
   * @param operation - Bounded work authorized only while the durable binding remains active.
   * @returns Operation result; throws {@link OperatorBindingUnavailableError} when absent or revoked.
   */
  withAuthorizedBindingKey<T>(bindingKey: string, operation: (binding: OperatorBindingRecord) => Promise<T>): Promise<T> {
    return this.bindingOperation(async () => {
      const binding = this.ingressStorage.getBinding(bindingKey)
      if (!binding || binding.revokedAt !== null) {
        throw new OperatorBindingUnavailableError('Operator binding is unavailable')
      }
      return operation(binding)
    })
  }

  /**
   * Revoke through this method, rather than directly editing the live backing domain.
   * @param bindingKey - Administrator-selected binding key.
   * @returns Durable revocation; active-delivery cancellation failures propagate without undoing revocation.
   */
  revokeBinding(bindingKey: string): Promise<void> {
    return this.bindingOperation(async () => {
      const binding = this.ingressStorage.getBinding(bindingKey)
      if (!binding) throw new Error('Unknown binding')
      await this.ingressStorage.revokeBinding(bindingKey)
      const matching = this.ingressStorage.listDeliveries().filter((delivery) => {
        const identity = parseIngressDeliveryKey(delivery.deliveryKey)
        return identity.provider === binding.provider && identity.appId === binding.appId
          && identity.tenantId === binding.tenantId && identity.chatId === binding.chatId
          && IngressStorage.senderMatches(binding, identity)
      })
      // Suppress every pending outbox before any tenant IPC cancellation that might fail if the tenant is offline.
      for (const delivery of matching) {
        if (delivery.status === 'completed' && delivery.outboxStatus === 'pending') {
          await this.ingressStorage.closeOutbox(delivery.deliveryKey, 'Operator binding revoked', false)
          await this.deploymentRouteStore?.settleInFlightDelivery(binding.targetTenantId, delivery.deliveryKey)
        }
      }
      await this.publication?.notifyBindingRevoked(binding)
      await this.firstDmPairingIntake?.onOperatorBindingRevoked?.(binding)
      for (const delivery of matching) {
        const hasPinnedRoute = this.deploymentRouteStore
          ?.getTenantState(binding.targetTenantId)
          ?.inFlightDeliveryGenerations[delivery.deliveryKey] !== undefined
        if (
          delivery.status === 'in_flight'
          || delivery.status === 'unknown'
          || (delivery.status === 'received' && (this.stagedDeliveryAttachments.has(delivery.deliveryKey) || hasPinnedRoute))
        ) {
          const client = await this.clientProvider.getClient(parseTargetTenantId(binding.targetTenantId))
          await client.cancelDelivery(delivery.deliveryKey)
          this.stagedDeliveryAttachments.delete(delivery.deliveryKey)
          if (delivery.status === 'received') {
            await this.ingressStorage.updateDeliveryStatus(delivery.deliveryKey, 'failed')
          }
          await this.deploymentRouteStore?.settleInFlightDelivery(binding.targetTenantId, delivery.deliveryKey)
        }
      }
    })
  }

  /**
   * Persist a newly verified active private-DM operator binding through the serialized binding
   * queue. Atomically checks every stored row for this sender in `(provider, appId, tenantId)`,
   * refusing both reactivation of any revoked row and overwriting an active private-DM binding
   * on a different chat.
   *
   * @param binding - Verified active operator binding to store.
   * @returns `'activated'`, `'revoked'`, or `'conflict'`.
   */
  activatePairedBinding(binding: OperatorBindingRecord): Promise<'activated' | 'revoked' | 'conflict'> {
    return this.bindingOperation(async () => {
      const allBindings = this.ingressStorage.listBindings()
      const isSameSender = (row: OperatorBindingRecord): boolean => (
        row.provider === binding.provider
        && row.appId === binding.appId
        && row.tenantId === binding.tenantId
        && row.senderId === binding.senderId
        && (row.senderFamily === undefined || binding.senderFamily === undefined || row.senderFamily === binding.senderFamily)
      )
      const isPrivateBindingRow = (row: OperatorBindingRecord): boolean => {
        if (row.verifiedChatType === 'group') return false
        if (this.projectGroup !== undefined && row.chatId === this.projectGroup.chatId) return false
        if (this.deploymentRouteStore?.hasBoundGroupChat(row.appId, row.chatId) === true) return false
        if (this.ingressStorage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)) return false
        return true
      }

      const existing = this.ingressStorage.getBinding(binding.bindingKey)
      if (existing !== undefined && existing.revokedAt !== null) {
        return 'revoked'
      }
      if (allBindings.some(row => isSameSender(row) && row.revokedAt !== null)) {
        return 'revoked'
      }
      if (allBindings.some(row => (
        isSameSender(row)
        && row.revokedAt === null
        && isPrivateBindingRow(row)
        && row.chatId !== binding.chatId
      ))) {
        return 'conflict'
      }
      if (
        existing !== undefined
        && existing.revokedAt === null
        && existing.chatId === binding.chatId
        && existing.operatorId === binding.operatorId
        && existing.targetTenantId === binding.targetTenantId
        && existing.verifiedChatType === 'p2p'
      ) {
        return 'activated'
      }
      // Preserve an existing active row's ownership (never stamp a pairing claim onto an independent binding).
      const nextBinding: OperatorBindingRecord = existing !== undefined && existing.revokedAt === null
        ? (() => {
          const { enrollmentClaimId: _drop, ...base } = binding
          return existing.enrollmentClaimId !== undefined
            ? { ...base, enrollmentClaimId: existing.enrollmentClaimId }
            : base
        })()
        : binding
      await this.ingressStorage.putBinding(nextBinding)
      return 'activated'
    })
  }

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
  rollbackPairedBinding(bindingKey: string, expectedClaimId?: string): Promise<void> {
    return this.bindingOperation(async () => {
      await this.ingressStorage.deleteActiveBinding(bindingKey, expectedClaimId)
    })
  }

  private bindingOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.pendingBindingOperations >= this.config.maxPendingAdmissions) {
      return Promise.reject(new Error('Binding operation admission is closed or full'))
    }
    this.pendingBindingOperations++
    const result = this.bindingTail.then(() => {
      if (this.closed) throw new Error('Binding operations are closed')
      return operation()
    })
    this.bindingTail = result.then(() => undefined, () => undefined)
    void result.then(() => { this.pendingBindingOperations-- }, () => { this.pendingBindingOperations-- })
    return result
  }

  /**
   * Stop accepting messages and wait for the owned admission queue, binding operations, and dispatcher to settle.
   * Settled task rejections belong to their callers and do not prevent shutdown storage close or lease release.
   * @returns Completion after owned work settles; child deadlines belong to their providers.
   */
  close(): Promise<void> {
    this.closed = true
    this.closing ??= Promise.allSettled([
      this.admissionTail,
      this.bindingTail,
      this.pumping,
    ]).then(() => {
      this.stagedDeliveryAttachments.clear()
    })
    return this.closing
  }
}

function groupAudienceDigest(audience: GroupMembershipObservation | undefined): string | undefined {
  if (!audience?.complete || audience.members.length === 0) return undefined
  return createHash('sha256').update(JSON.stringify([...new Set(audience.members)].sort())).digest('hex')
}

function routeCommandOf(prompt: string): 'refresh' | undefined {
  if (prompt === 'im-op:refresh' || prompt.startsWith('im-op:refresh\n')) return 'refresh'
  return undefined
}

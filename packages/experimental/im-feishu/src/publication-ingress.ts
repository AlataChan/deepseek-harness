/**
 * Tool-free `im-ingress` bridge for Stage 3 widened text publication.
 * Connects Feishu WebSocket card callbacks, live Feishu `listChatMembers` observations,
 * active `IngressStorage` operator bindings, and `uuid`-keyed outbound card/text sends
 * to the tenant runtime's `RuntimePublicationService` over authenticated Unix-socket IPC.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-ingress
 */

import { z } from 'zod'
import { FeishuOutboundError } from './feishu-outbound.ts'
import type { GroupMembershipObservation } from './group-audience.ts'
import type { TenantIpcClient } from './ipc.ts'
import { identifierFamilies, type IdentifierFamily } from './person-identity.ts'
import { parseAuthenticatedPublicationCardEvent } from './publication-card-adapter.ts'
import {
  parseStage3Command,
  type ActiveDmBinding,
  type PublicationAction,
  type PublicationActionResult,
} from './publication-protocol.ts'
import { IngressStorage, type IngressDeliveryRecord, type OperatorBindingRecord } from './storage.ts'
import {
  parseFeishuAppId,
  parseFeishuTenantId,
  parseTargetTenantId,
  type TargetTenantId,
} from './types.ts'

/** Validated opt-in Stage 3 publication bridge settings on `im-ingress`. */
export const ingressPublicationConfigSchema = z.object({
  targetTenantId: z.string().min(1),
  expectedAppId: z.string().min(1),
  expectedTenantId: z.string().min(1),
  memberIdType: z.enum(identifierFamilies).default('open_id'),
  locale: z.enum(['en', 'zh']).default('zh'),
  maxPendingCallbacks: z.number().int().positive().default(32),
  maxPromptsPerPoll: z.number().int().positive().default(8),
}).strict()

/** Raw Stage 3 ingress publication settings before default resolution. */
export type IngressPublicationRawConfig = z.input<typeof ingressPublicationConfigSchema>

/** Resolved Stage 3 ingress publication settings. */
export type IngressPublicationConfig = z.output<typeof ingressPublicationConfigSchema>

/** Minimal tenant IPC surface required by `PublicationIngressBridge`. */
export interface PublicationTenantClient {
  publicationAction(action: PublicationAction): Promise<PublicationActionResult>
}

/** Explicit dependencies for `PublicationIngressBridge`. */
export interface PublicationIngressBridgeDeps {
  readonly config: IngressPublicationConfig
  readonly storage: IngressStorage
  readonly getClient: (tenant: TargetTenantId) => Promise<Pick<TenantIpcClient, 'publicationAction'>>
  readonly listChatMembers: (request: {
    readonly chatId: string
    readonly memberIdType: IdentifierFamily
    readonly tenantId: string
  }) => Promise<GroupMembershipObservation>
  readonly sendInteractiveCard: (
    chatId: string,
    card: Readonly<Record<string, unknown>>,
    options?: { readonly uuid?: string | undefined },
  ) => Promise<{ readonly messageId: string }>
  readonly sendTextMessage: (request: {
    readonly chatId: string
    readonly text: string
    readonly uuid?: string | undefined
  }) => Promise<{ readonly messageId: string }>
}

const deniedToastCopy = {
  en: {
    denied: 'This publication approval action is unavailable or unauthorized.',
    ignored: 'This card action is not a publication approval.',
  },
  zh: {
    denied: '该发布审批操作已失效、被篡改或无权限。',
    ignored: '此卡片操作不属于文本发布审批。',
  },
} as const

/**
 * Ingress-side Stage 3 publication coordinator.
 * Runs independently of optional tool approvals (`config.interactions`).
 */
export class PublicationIngressBridge {
  private readonly config: IngressPublicationConfig
  private readonly targetTenantId: TargetTenantId
  private readonly storage: IngressStorage
  private readonly getClient: PublicationIngressBridgeDeps['getClient']
  private readonly listChatMembers: PublicationIngressBridgeDeps['listChatMembers']
  private readonly sendInteractiveCard: PublicationIngressBridgeDeps['sendInteractiveCard']
  private readonly sendTextMessage: PublicationIngressBridgeDeps['sendTextMessage']
  private startupReconciled = false
  private pumping: Promise<void> | undefined
  private readonly callbacks = new Set<Promise<{ readonly success: boolean; readonly toast: string }>>()
  private closed = false

  /**
   * @param deps - Validated config, ingress storage, IPC client provider, and Feishu HTTP methods.
   */
  constructor(deps: PublicationIngressBridgeDeps) {
    this.config = ingressPublicationConfigSchema.parse(deps.config)
    this.targetTenantId = parseTargetTenantId(this.config.targetTenantId)
    this.storage = deps.storage
    this.getClient = deps.getClient
    this.listChatMembers = deps.listChatMembers
    this.sendInteractiveCard = deps.sendInteractiveCard
    this.sendTextMessage = deps.sendTextMessage
  }

  /**
   * Snapshot active, non-revoked Feishu private DM bindings for this deployment's app, tenant, and target.
   *
   * @returns Active canonical `(personKey, chatId)` pairs.
   */
  collectActiveDmBindings(): readonly ActiveDmBinding[] {
    const result: ActiveDmBinding[] = []
    for (const binding of this.storage.listBindings()) {
      if (
        binding.provider !== 'feishu'
        || binding.revokedAt !== null
        || binding.appId !== this.config.expectedAppId
        || binding.tenantId !== this.config.expectedTenantId
        || binding.targetTenantId !== this.config.targetTenantId
      ) {
        continue
      }
      const family = binding.senderFamily ?? 'open_id'
      result.push({
        personKey: JSON.stringify(['feishu', binding.appId, binding.tenantId, family, binding.senderId]),
        chatId: binding.chatId,
      })
    }
    return result
  }

  /**
   * Execute an explicit Stage 3 host command (`im-op:publish`, `im-op:publish-file`,
   * `im-op:revoke`, `im-op:reconcile-publication`, `im-op:reconcile-prompt`) against the runtime
   * without opening an LLM session.
   *
   * @param record - Admitted ingress delivery record.
   * @param client - Connected tenant IPC client supporting `publicationAction`.
   * @returns Status and host reply text to enqueue in the originating conversation outbox.
   */
  async handleCommand(
    record: IngressDeliveryRecord,
    client: PublicationTenantClient,
  ): Promise<{ readonly status: 'completed' | 'failed'; readonly replyText: string }> {
    const command = parseStage3Command(record.prompt)
    if (!command) {
      return { status: 'failed', replyText: '无法识别的 Stage 3 命令。' }
    }
    const activeDmBindings = [...this.collectActiveDmBindings()]
    if (command.kind === 'publish' || command.kind === 'publish_file') {
      const destinationAudience = command.kind === 'publish' && command.destinationChatId !== ''
        ? await this.safeListChatMembers(command.destinationChatId)
        : undefined
      const response = await client.publicationAction({
        op: 'request',
        deliveryKey: record.deliveryKey,
        requestId: record.requestId,
        operatorId: record.operatorId,
        text: record.prompt,
        ...(destinationAudience !== undefined ? { destinationAudience } : {}),
        activeDmBindings,
      })
      if (response.op !== 'request') throw new Error('Unexpected publication request response')
      return { status: 'completed', replyText: response.replyText }
    }
    if (command.kind === 'revoke_participant') {
      const response = await client.publicationAction({
        op: 'revoke_participant',
        deliveryKey: record.deliveryKey,
        operatorId: record.operatorId,
        target: command.target,
      })
      if (response.op !== 'revoke_participant') throw new Error('Unexpected participant revocation response')
      return { status: 'completed', replyText: response.replyText }
    }
    if (command.kind === 'enroll_participant') {
      const response = await client.publicationAction({
        op: 'enroll_participant',
        deliveryKey: record.deliveryKey,
        operatorId: record.operatorId,
        target: command.target,
      })
      if (response.op !== 'enroll_participant') throw new Error('Unexpected participant enrollment response')
      return { status: 'completed', replyText: response.replyText }
    }
    if (command.kind === 'list_grants') {
      const response = await client.publicationAction({
        op: 'list_grants',
        deliveryKey: record.deliveryKey,
        operatorId: record.operatorId,
      })
      if (response.op !== 'list_grants') throw new Error('Unexpected grant inspection response')
      return { status: 'completed', replyText: response.replyText }
    }
    const response = await client.publicationAction({
      op: 'reconcile_uncertain',
      target: command.kind === 'reconcile_prompt' ? 'prompt' : 'delivery',
      deliveryKey: record.deliveryKey,
      operatorId: record.operatorId,
      publicationId: command.publicationId,
      outcome: command.outcome,
      reason: 'Operator command reconciliation',
      ...(command.messageId !== undefined ? { messageId: command.messageId } : {}),
      activeDmBindings,
    })
    if (response.op !== 'reconcile_uncertain') throw new Error('Unexpected publication reconciliation response')
    return { status: 'completed', replyText: response.replyText }
  }

  /**
   * Run one serialized pass: reconcile abandoned `in_flight` state once after ingress boot,
   * claim and send due approval prompt cards to verified manager private DMs, and recheck,
   * claim, and dispatch approved widened text publications with stable Feishu `uuid` keys.
   *
   * @returns Resolution after the current pass finishes.
   */
  pollPending(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Publication ingress bridge is closed'))
    this.pumping ??= this.poll().finally(() => { this.pumping = undefined })
    return this.pumping
  }

  /**
   * Authenticate and forward one raw Feishu `card.action.trigger` payload belonging to
   * Stage 3 widened text publication (`kind: 'stage3_text_publication_approval'`).
   *
   * @param rawEvent - Raw authenticated Feishu card callback payload.
   * @returns Success flag and localized toast copy for FeishuTransport.
   */
  handleRawCardAction(rawEvent: unknown): Promise<{ readonly success: boolean; readonly toast: string }> {
    const labels = deniedToastCopy[this.config.locale]
    if (this.closed || this.callbacks.size >= this.config.maxPendingCallbacks) {
      return Promise.resolve({ success: false, toast: labels.denied })
    }
    const operation = this.processCardAction(rawEvent)
    this.callbacks.add(operation)
    void operation.then(() => this.callbacks.delete(operation), () => this.callbacks.delete(operation))
    return operation
  }

  /**
   * Cascade an ingress operator-binding revocation to the tenant runtime so pending or queued
   * widened publications touching the revoked principal are durably suppressed immediately.
   *
   * @param binding - Revoked operator binding record.
   * @returns Resolution after notification (swallows transient tenant-offline errors because send-time recheck still blocks).
   */
  async notifyBindingRevoked(binding: OperatorBindingRecord): Promise<void> {
    if (
      this.closed
      || binding.provider !== 'feishu'
      || binding.appId !== this.config.expectedAppId
      || binding.tenantId !== this.config.expectedTenantId
      || binding.targetTenantId !== this.config.targetTenantId
    ) {
      return
    }
    const family = binding.senderFamily ?? 'open_id'
    const key = JSON.stringify(['feishu', binding.appId, binding.tenantId, family, binding.senderId])
    try {
      const client = await this.getClient(this.targetTenantId)
      await client.publicationAction({
        op: 'suppress_for_revoked_person',
        personKey: key,
        reason: 'Ingress operator binding revoked',
      })
    } catch (_error) {
      // Send-time activeDmBindings recheck still enforces revocation even if runtime is offline right now.
    }
  }

  /** Stop polling and drain active publication callbacks. */
  async close(): Promise<void> {
    this.closed = true
    await Promise.all([this.pumping, ...this.callbacks])
  }

  private async poll(): Promise<void> {
    const client = await this.getClient(this.targetTenantId)

    if (!this.startupReconciled) {
      await client.publicationAction({ op: 'reconcile_startup' })
      this.startupReconciled = true
    }

    // 1. Poll and dispatch pending approval prompt cards to verified manager private DMs.
    for (let count = 0; count < this.config.maxPromptsPerPoll; count += 1) {
      if (this.closed) return
      const activeDmBindings = [...this.collectActiveDmBindings()]
      const claimedRes = await client.publicationAction({
        op: 'poll_and_claim_prompt',
        activeDmBindings,
      })
      if (claimedRes.op !== 'poll_and_claim_prompt' || claimedRes.claimed === null) break
      const claimed = claimedRes.claimed
      try {
        const sent = await this.sendInteractiveCard(claimed.chatId, claimed.card, { uuid: claimed.idempotencyKey })
        await client.publicationAction({
          op: 'settle_prompt',
          publicationId: claimed.publicationId,
          attempt: claimed.attempt,
          outcome: 'sent',
          openMessageId: sent.messageId,
        })
      } catch (error) {
        if (error instanceof FeishuOutboundError) {
          await client.publicationAction({
            op: 'settle_prompt',
            publicationId: claimed.publicationId,
            attempt: claimed.attempt,
            outcome: 'definite_failure',
            retryable: error.code === 429,
            error: error.message,
          })
        } else {
          const message = error instanceof Error ? error.message : String(error)
          await client.publicationAction({
            op: 'settle_prompt',
            publicationId: claimed.publicationId,
            attempt: claimed.attempt,
            outcome: 'uncertain',
            error: message,
          })
        }
      }
    }

    // 2. Poll, recheck live destination membership, claim, and dispatch approved widened text publications.
    const readyRes = await client.publicationAction({ op: 'list_ready_dispatches' })
    if (readyRes.op !== 'list_ready_dispatches') return
    for (const item of readyRes.items) {
      if (this.closed) return
      const destinationAudience = await this.safeListChatMembers(item.destinationChatId)
      const activeDmBindings = [...this.collectActiveDmBindings()]
      const claimRes = await client.publicationAction({
        op: 'claim_dispatch',
        publicationId: item.publicationId,
        destinationAudience,
        activeDmBindings,
      })
      if (claimRes.op !== 'claim_dispatch' || claimRes.decision !== 'send') continue
      if (!claimRes.chatId || !claimRes.text || !claimRes.idempotencyKey || claimRes.attempt === undefined) continue
      try {
        const sent = await this.sendTextMessage({
          chatId: claimRes.chatId,
          text: claimRes.text,
          uuid: claimRes.idempotencyKey,
        })
        await client.publicationAction({
          op: 'settle_dispatch',
          publicationId: claimRes.publicationId,
          attempt: claimRes.attempt,
          outcome: 'sent',
          platformMessageId: sent.messageId,
        })
      } catch (error) {
        if (error instanceof FeishuOutboundError) {
          await client.publicationAction({
            op: 'settle_dispatch',
            publicationId: claimRes.publicationId,
            attempt: claimRes.attempt,
            outcome: 'definite_failure',
            retryable: error.code === 429,
            error: error.message,
          })
        } else {
          const message = error instanceof Error ? error.message : String(error)
          await client.publicationAction({
            op: 'settle_dispatch',
            publicationId: claimRes.publicationId,
            attempt: claimRes.attempt,
            outcome: 'uncertain',
            error: message,
          })
        }
      }
    }
  }

  private async processCardAction(rawEvent: unknown): Promise<{ readonly success: boolean; readonly toast: string }> {
    const labels = deniedToastCopy[this.config.locale]
    const parsed = parseAuthenticatedPublicationCardEvent(rawEvent, {
      expectedAppId: parseFeishuAppId(this.config.expectedAppId),
      expectedTenantId: parseFeishuTenantId(this.config.expectedTenantId),
    })
    if (!parsed.ok) {
      return {
        success: false,
        toast: parsed.code === 'not_publication_approval' ? labels.ignored : labels.denied,
      }
    }

    const event = parsed.event
    const activeBinding = this.storage.findActiveBinding(
      'feishu',
      event.appId,
      event.tenantId,
      event.chatId,
      event.senderId,
    )
    const bindingMatchesFamily = activeBinding !== undefined
      && activeBinding.targetTenantId === this.config.targetTenantId
      && (activeBinding.senderFamily === undefined || activeBinding.senderFamily === event.senderFamily)
    const chatKind: 'dm' | 'group' = bindingMatchesFamily ? 'dm' : 'group'
    const destinationAudience = event.actionValue.decision === 'approve'
      ? await this.safeListChatMembers(event.actionValue.destinationChatId)
      : undefined
    const activeDmBindings = [...this.collectActiveDmBindings()]
    try {
      const client = await this.getClient(this.targetTenantId)
      const res = await client.publicationAction({
        op: 'card_decision',
        callbackEventId: event.callbackEventId,
        appId: event.appId,
        tenantId: event.tenantId,
        chatId: event.chatId,
        chatKind,
        openMessageId: event.openMessageId,
        senderFamily: event.senderFamily,
        senderId: event.senderId,
        actionValue: event.actionValue,
        ...(destinationAudience !== undefined ? { destinationAudience } : {}),
        activeDmBindings,
      })
      if (res.op !== 'card_decision') return { success: false, toast: labels.denied }
      return { success: res.ok, toast: res.toast }
    } catch (_error) {
      return { success: false, toast: labels.denied }
    }
  }

  private async safeListChatMembers(chatId: string): Promise<GroupMembershipObservation> {
    try {
      return await this.listChatMembers({
        chatId,
        memberIdType: this.config.memberIdType,
        tenantId: this.config.expectedTenantId,
      })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return { complete: false, members: [], observedAt: new Date().toISOString() }
    }
  }
}

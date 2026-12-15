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
  /** Optional additional target tenant IDs managed by the same ingress process (cloud deployments). */
  readonly additionalTargetTenantIds?: readonly string[] | undefined
  /** Optional dynamic Feishu org tenant resolver per target tenant when not pinned statically. */
  readonly resolveExpectedTenantId?: ((targetTenantId: string) => string | undefined) | undefined
  /** Optional group-chat predicate preventing bound or static group chats from passing as DM bindings. */
  readonly isGroupChat?: ((appId: string, chatId: string) => boolean) | undefined
  /** Optional predicate skipping idle unactivated tenants during periodic publication polling. */
  readonly shouldPollTenant?: ((targetTenantId: string) => boolean) | undefined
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
  private readonly managedTenants: readonly TargetTenantId[]
  private readonly storage: IngressStorage
  private readonly getClient: PublicationIngressBridgeDeps['getClient']
  private readonly listChatMembers: PublicationIngressBridgeDeps['listChatMembers']
  private readonly sendInteractiveCard: PublicationIngressBridgeDeps['sendInteractiveCard']
  private readonly sendTextMessage: PublicationIngressBridgeDeps['sendTextMessage']
  private readonly resolveExpectedTenantIdFn: PublicationIngressBridgeDeps['resolveExpectedTenantId']
  private readonly isGroupChatFn: PublicationIngressBridgeDeps['isGroupChat']
  private readonly shouldPollTenantFn: PublicationIngressBridgeDeps['shouldPollTenant']
  private readonly startupReconciledTenants = new Set<string>()
  private pumping: Promise<void> | undefined
  private readonly callbacks = new Set<Promise<{ readonly success: boolean; readonly toast: string }>>()
  private closed = false
  private closing: Promise<void> | undefined

  /**
   * @param deps - Validated config, ingress storage, IPC client provider, and Feishu HTTP methods.
   */
  constructor(deps: PublicationIngressBridgeDeps) {
    this.config = ingressPublicationConfigSchema.parse(deps.config)
    const uniqueTenants = new Set<string>([this.config.targetTenantId, ...(deps.additionalTargetTenantIds ?? [])])
    this.managedTenants = Array.from(uniqueTenants, id => parseTargetTenantId(id))
    this.storage = deps.storage
    this.getClient = deps.getClient
    this.listChatMembers = deps.listChatMembers
    this.sendInteractiveCard = deps.sendInteractiveCard
    this.sendTextMessage = deps.sendTextMessage
    this.resolveExpectedTenantIdFn = deps.resolveExpectedTenantId
    this.isGroupChatFn = deps.isGroupChat
    this.shouldPollTenantFn = deps.shouldPollTenant
  }

  /**
   * Snapshot active, non-revoked Feishu private DM bindings for this deployment's app, tenant, and target.
   *
   * @param targetTenantId - Optional target tenant filter (defaults to primary configured tenant).
   * @returns Active canonical `(personKey, chatId)` pairs.
   */
  collectActiveDmBindings(targetTenantId: string = this.config.targetTenantId): readonly ActiveDmBinding[] {
    const expectedFeishuTenantId = this.expectedFeishuTenantFor(targetTenantId)
    const result: ActiveDmBinding[] = []
    for (const binding of this.storage.listBindings()) {
      if (
        binding.provider !== 'feishu'
        || binding.revokedAt !== null
        || binding.verifiedChatType === 'group'
        || binding.appId !== this.config.expectedAppId
        || binding.targetTenantId !== targetTenantId
        || (expectedFeishuTenantId !== undefined && binding.tenantId !== expectedFeishuTenantId)
        || this.isGroupChatFn?.(binding.appId, binding.chatId) === true
        || this.storage.hasObservedGroupChat(binding.provider, binding.appId, binding.tenantId, binding.chatId)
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
    const activeDmBindings = [...this.collectActiveDmBindings(record.targetTenantId)]
    if (command.kind === 'publish' || command.kind === 'publish_file') {
      const destinationAudience = command.kind === 'publish' && command.destinationChatId !== ''
        ? await this.safeListChatMembers(command.destinationChatId, record.targetTenantId)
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
      || !this.managedTenants.includes(parseTargetTenantId(binding.targetTenantId))
    ) {
      return
    }
    const expectedFeishuTenantId = this.expectedFeishuTenantFor(binding.targetTenantId)
    if (expectedFeishuTenantId !== undefined && binding.tenantId !== expectedFeishuTenantId) {
      return
    }
    const family = binding.senderFamily ?? 'open_id'
    const key = JSON.stringify(['feishu', binding.appId, binding.tenantId, family, binding.senderId])
    try {
      const client = await this.getClient(parseTargetTenantId(binding.targetTenantId))
      await client.publicationAction({
        op: 'suppress_for_revoked_person',
        personKey: key,
        reason: 'Ingress operator binding revoked',
      })
    } catch (_error) {
      // Send-time activeDmBindings recheck still enforces revocation even if runtime is offline right now.
    }
  }

  /**
   * Stop polling and wait for in-flight publication polling and card callbacks to settle.
   * Settled task rejections belong to their callers and do not prevent shutdown storage close or lease release.
   * @returns Completion after in-flight polling and callback work settles.
   */
  close(): Promise<void> {
    this.closed = true
    this.closing ??= Promise.allSettled([this.pumping, ...this.callbacks]).then(() => undefined)
    return this.closing
  }

  private async poll(): Promise<void> {
    const errors: unknown[] = []
    for (const targetTenant of this.managedTenants) {
      if (this.closed) return
      if (this.shouldPollTenantFn?.(targetTenant) === false) continue
      try {
        await this.pollTenant(targetTenant)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Publication polling failed across multiple tenants')
  }

  private async pollTenant(targetTenant: TargetTenantId): Promise<void> {
    const client = await this.getClient(targetTenant)

    if (!this.startupReconciledTenants.has(targetTenant)) {
      try {
        await client.publicationAction({ op: 'reconcile_startup' })
      } catch (error) {
        if (error instanceof Error && error.message.includes('publication is not configured')) return
        throw error
      }
      this.startupReconciledTenants.add(targetTenant)
    }

    // 1. Poll and dispatch pending approval prompt cards to verified manager private DMs.
    for (let count = 0; count < this.config.maxPromptsPerPoll; count += 1) {
      if (this.closed) return
      const activeDmBindings = [...this.collectActiveDmBindings(targetTenant)]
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
      const destinationAudience = await this.safeListChatMembers(item.destinationChatId, targetTenant)
      const activeDmBindings = [...this.collectActiveDmBindings(targetTenant)]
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
    const tenantCandidates = this.managedTenants
    let matchedTarget: TargetTenantId | undefined
    let parsedEvent: Extract<ReturnType<typeof parseAuthenticatedPublicationCardEvent>, { readonly ok: true }>['event'] | undefined
    let lastCode: string | undefined
    for (const candidateTenant of tenantCandidates) {
      const expectedFeishuTenantId = this.expectedFeishuTenantFor(candidateTenant)
      if (expectedFeishuTenantId === undefined) continue
      const parsed = parseAuthenticatedPublicationCardEvent(rawEvent, {
        expectedAppId: parseFeishuAppId(this.config.expectedAppId),
        expectedTenantId: parseFeishuTenantId(expectedFeishuTenantId),
      })
      if (parsed.ok) {
        matchedTarget = candidateTenant
        parsedEvent = parsed.event
        break
      }
      lastCode = parsed.code
    }
    if (!parsedEvent || !matchedTarget) {
      return {
        success: false,
        toast: lastCode === 'not_publication_approval' ? labels.ignored : labels.denied,
      }
    }

    const event = parsedEvent
    const activeBinding = this.storage.findActiveBinding(
      'feishu',
      event.appId,
      event.tenantId,
      event.chatId,
      event.senderId,
    )
    const bindingMatchesFamily = activeBinding !== undefined
      && activeBinding.targetTenantId === matchedTarget
      && activeBinding.verifiedChatType !== 'group'
      && this.isGroupChatFn?.(event.appId, event.chatId) !== true
      && !this.storage.hasObservedGroupChat('feishu', event.appId, event.tenantId, event.chatId)
      && (activeBinding.senderFamily === undefined || activeBinding.senderFamily === event.senderFamily)
    const chatKind: 'dm' | 'group' = bindingMatchesFamily ? 'dm' : 'group'
    const destinationAudience = event.actionValue.decision === 'approve'
      ? await this.safeListChatMembers(event.actionValue.destinationChatId, matchedTarget)
      : undefined
    const activeDmBindings = [...this.collectActiveDmBindings(matchedTarget)]
    try {
      const client = await this.getClient(matchedTarget)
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

  private expectedFeishuTenantFor(targetTenantId: string): string | undefined {
    const dynamic = this.resolveExpectedTenantIdFn?.(targetTenantId)
    if (dynamic !== undefined && dynamic.trim() !== '') return dynamic
    if (this.config.expectedTenantId !== '__dynamic__') return this.config.expectedTenantId
    const binding = this.storage.listBindings().find(
      row => row.provider === 'feishu' && row.appId === this.config.expectedAppId && row.targetTenantId === targetTenantId && row.revokedAt === null,
    )
    return binding?.tenantId
  }

  private async safeListChatMembers(
    chatId: string,
    targetTenantId: string = this.config.targetTenantId,
  ): Promise<GroupMembershipObservation> {
    const tenantId = this.expectedFeishuTenantFor(targetTenantId)
    if (tenantId === undefined) {
      return { complete: false, members: [], observedAt: new Date().toISOString() }
    }
    try {
      return await this.listChatMembers({
        chatId,
        memberIdType: this.config.memberIdType,
        tenantId,
      })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return { complete: false, members: [], observedAt: new Date().toISOString() }
    }
  }
}

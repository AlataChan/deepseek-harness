/** Durable card publication and callback routing through the active operator binding. */
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { TargetTenantId } from './types.ts'
import { parseTargetTenantId } from './types.ts'
import type { TenantIpcClient } from './ipc.ts'
import { OperatorBindingUnavailableError, type IngressService } from './ingress.ts'
import { isRecoverableWriterBusy } from './ipc.ts'
import { IngressStorage } from './storage.ts'
import { listInteractionsResponseSchema } from './interaction-protocol.ts'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import {
  approvalCard,
  questionCard,
  parseQuestionForm,
  redactApprovalSummary,
  settledApprovalCard,
  type ImCardLocale,
} from './interaction-cards.ts'
import type { CardCallbackResult } from './card-channel.ts'

const cardSchema = z.discriminatedUnion('kind', [
  listInteractionsResponseSchema.shape.approvals.element.extend({ kind: z.literal('approval') }),
  listInteractionsResponseSchema.shape.questions.element.extend({ kind: z.literal('question') }),
])
const publishedSchema = z.object({
  actionId: z.uuid(), deliveryKey: z.string().min(1), operatorId: z.string().min(1), targetTenantId: z.string().min(1),
  card: cardSchema, expiresAt: z.number(),
  publication: z.enum(['pending', 'in_flight', 'sent', 'failed', 'unknown']), messageId: z.string().nullable(),
  decision: z.enum(['pending', 'in_flight', 'accepted', 'rejected', 'unknown']),
}).strict()
type PublishedInteraction = z.infer<typeof publishedSchema>
/** Business records contain redacted card content and transport state, never callback tokens. */
export const publishedInteractionDomain = defineDomain({ name: 'im_published_interactions', version: 1,
  tables: { cards: domainTable<string, PublishedInteraction>(publishedSchema) } })
/** Surface-resolved retention, concurrency, byte bounds and locale. */
export const interactionIngressConfigSchema = z.object({
  maxRecords: z.number().int().positive(), maxPendingCallbacks: z.number().int().positive(),
  maxCardBytes: z.number().int().positive(), locale: z.enum(['en', 'zh']),
}).strict()
/** Card ingress limits. */
export type InteractionIngressConfig = z.infer<typeof interactionIngressConfigSchema>
/** Normalized identity must come from the authenticated SDK event, never card action values. */
export interface VerifiedInteractionCallback {
  readonly provider: 'feishu'
  readonly appId: string
  readonly tenantKey: string
  readonly chatId: string
  readonly operatorId: string
  readonly operatorIds?: {
    readonly open_id?: string
    readonly user_id?: string
    readonly union_id?: string
  }
  readonly openMessageId: string
  readonly actionTag: string
  readonly actionValue: Record<string, unknown>
  readonly actionName?: string | undefined
  readonly formValue?: Record<string, unknown> | undefined
}

class InteractionUnavailableError extends Error {}

const callbackCopy: Record<ImCardLocale, {
  readonly unavailable: string
  readonly unauthorized: string
  readonly expired: string
  readonly uncertain: string
  readonly allowed: string
  readonly rejected: string
  readonly reissued: string
  readonly answered: string
}> = {
  en: {
    unavailable: 'This card action is unavailable.',
    unauthorized: 'This action is unauthorized for the current binding.',
    expired: 'This approval card has expired or is no longer pending; no action was executed.',
    uncertain: 'Approval acknowledgement was lost; status is uncertain and will not auto-retry.',
    allowed: 'Approved once for this tool call.',
    rejected: 'Rejected. The tool call was not allowed.',
    reissued: 'Service restarted; this old card is expired and a fresh approval card was issued.',
    answered: 'Your answer was accepted.',
  },
  zh: {
    unavailable: '此卡片操作当前不可用。',
    unauthorized: '当前绑定无权执行此审批操作。',
    expired: '该审批卡已失效或已结束，未执行任何操作。',
    uncertain: '审批确认已丢失，状态不确定，不会自动重试。',
    allowed: '已批准本次操作（单次生效）。',
    rejected: '已拒绝本次操作。',
    reissued: '服务已重启，旧审批卡已失效，已为当前待审批调用重新发送新审批卡。',
    answered: '回答已受理。',
  },
}

/** Ingress owns publication; tenant runtime owns the live request and the eventual grant. */
export class InteractionIngress {
  private readonly cards: KvTable<string, PublishedInteraction>
  private readonly config: InteractionIngressConfig
  private pumping: Promise<void> | undefined
  private readonly callbacks = new Set<Promise<CardCallbackResult>>()
  private closed = false
  private closing: Promise<void> | undefined

  /**
   * @param domain - Exclusive ingress journal under the ingress writer lease.
   * @param config - Validated retention, callback, byte and locale limits.
   * @param storage - Ingress delivery/binding authority.
   * @param ingress - Serializes live binding administration and callback decisions.
   * @param client - Production-authenticated tenant client lookup.
   * @param publish - Official Feishu mutation returning the real accepted message ID.
   */
  constructor(domain: Domain<typeof publishedInteractionDomain>, config: InteractionIngressConfig,
    private readonly storage: IngressStorage, private readonly ingress: IngressService,
    private readonly client: (tenant: TargetTenantId) => Promise<Pick<TenantIpcClient, 'listInteractions' | 'answerInteraction'>>,
    private readonly publish: (chatId: string, card: Record<string, unknown>) => Promise<{ messageId: string }>) {
    this.cards = domain.table('cards')
    this.config = interactionIngressConfigSchema.parse(config)
  }

  /** Run one serialized publication and recovery pass. */
  pollPending(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Interaction ingress is closed'))
    this.pumping ??= this.poll().finally(() => { this.pumping = undefined })
    return this.pumping
  }

  private async poll(): Promise<void> {
    const deferred: unknown[] = []
    for (const delivery of this.storage.listDeliveries()) {
      if (this.closed) return
      const identity = parseIngressDeliveryKey(delivery.deliveryKey)
      if (identity.provider !== 'feishu' || !['in_flight', 'unknown'].includes(delivery.status)) continue
      try {
        await this.pollDelivery(delivery.deliveryKey, identity.chatId)
      } catch (error) {
        if (!isRecoverableWriterBusy(error)) throw error
        deferred.push(error)
      }
    }
    if (deferred.length === 1) {
      const busy = deferred[0]
      if (busy instanceof Error) throw busy
      throw new Error('Tenant writer is still draining')
    }
    if (deferred.length > 1) throw new AggregateError(deferred, 'Tenant writer is still draining')
  }

  private pollDelivery(deliveryKey: string, chatId: string): Promise<void> {
    return this.ingress.withAuthorizedBinding(deliveryKey, async (binding) => {
      const delivery = this.storage.listDeliveries().find(item => item.deliveryKey === deliveryKey)
      if (!delivery) return
      if (binding.operatorId !== delivery.operatorId || binding.targetTenantId !== delivery.targetTenantId) throw new Error('Interaction binding changed')
      const runtime = await this.client(parseTargetTenantId(binding.targetTenantId))
      const pending = await runtime.listInteractions(delivery.deliveryKey, binding.operatorId)
      const cards = [...pending.approvals.map(card => ({ ...card, kind: 'approval' as const })),
        ...pending.questions.map(card => ({ ...card, kind: 'question' as const }))]
      for (const card of cards) {
        if (this.closed || card.expiresAt <= Date.now()) continue
        await this.publishCardRecord(chatId, delivery.deliveryKey, binding.operatorId, binding.targetTenantId, card)
      }
    })
  }

  private async publishCardRecord(
    chatId: string,
    deliveryKey: string,
    operatorId: string,
    targetTenantId: string,
    card: PublishedInteraction['card'],
  ): Promise<void> {
    let record = this.cards.get(card.actionId)
    if (!record) {
      if (Array.from(this.cards.entries()).length >= this.config.maxRecords) throw new Error('Interaction journal retention exhausted')
      record = {
        actionId: card.actionId,
        deliveryKey,
        operatorId,
        targetTenantId,
        card,
        expiresAt: card.expiresAt,
        publication: 'pending',
        messageId: null,
        decision: 'pending',
      }
      await this.cards.put(card.actionId, record)
    }
    if (record.deliveryKey !== deliveryKey || record.operatorId !== operatorId
      || JSON.stringify(record.card) !== JSON.stringify(card)) throw new Error('Conflicting interaction identity')
    if (record.publication === 'in_flight') {
      await this.cards.update(record.actionId, current => ({ ...current, publication: 'unknown' }))
      return
    }
    if (record.publication !== 'pending') return
    const payload = card.kind === 'approval' ? approvalCard(card, this.config.locale) : questionCard(card, this.config.locale)
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > this.config.maxCardBytes) throw new Error('Interaction card exceeds byte limit')
    await this.cards.update(record.actionId, current => ({ ...current, publication: 'in_flight' }))
    try {
      this.assertOpen()
      const sent = await this.publish(chatId, payload)
      await this.cards.update(record.actionId, current => ({ ...current, publication: 'sent', messageId: sent.messageId }))
    } catch (error) {
      const failed = z.object({ status: z.literal('failed') }).safeParse(error).success
      await this.cards.update(record.actionId, current => ({ ...current, publication: failed ? 'failed' : 'unknown' }))
    }
  }

  /**
   * Route an authenticated callback through the current operator binding.
   * For stale/post-restart approval taps, never auto-grants; reconciles against the
   * exact current live pending call under the original authority and reissues a fresh
   * approval card only when an exact live call is currently pending.
   * @param action - SDK-authenticated event identity and explicit button/form values.
   * @returns Whether the tenant consumed one exact live request, plus localized toast and replacement card.
   */
  handleCardAction(action: VerifiedInteractionCallback): Promise<CardCallbackResult> {
    if (this.closed || this.callbacks.size >= this.config.maxPendingCallbacks) {
      return Promise.resolve({ success: false, toast: callbackCopy[this.config.locale].unavailable })
    }
    const operation = this.answer(action)
    this.callbacks.add(operation)
    void operation.then(() => this.callbacks.delete(operation), () => this.callbacks.delete(operation))
    return operation
  }

  private async answer(action: VerifiedInteractionCallback): Promise<CardCallbackResult> {
    const labels = callbackCopy[this.config.locale]
    if (action.actionTag !== 'button') return { success: false, toast: labels.unavailable }
    const approval = z.object({ actionId: z.uuid(), kind: z.literal('approval'), decision: z.enum(['allow', 'reject']) }).strict()
      .safeParse(action.actionValue)
    const questionId = action.actionName?.startsWith('question_') ? action.actionName.slice('question_'.length) : undefined
    const id = approval.success ? approval.data.actionId : questionId
    if (!id || !z.uuid().safeParse(id).success) return { success: false, toast: labels.unavailable }
    const record = this.cards.get(id)
    if (!record || record.publication !== 'sent' || record.messageId !== action.openMessageId) {
      return { success: false, toast: labels.unavailable }
    }
    if (record.decision !== 'pending' || record.expiresAt <= Date.now()) {
      return {
        success: false,
        toast: labels.expired,
        ...(record.card.kind === 'approval' ? { card: settledApprovalCard(record.card, this.config.locale, 'expired') } : {}),
      }
    }
    try {
      return await this.ingress.withAuthorizedBinding(record.deliveryKey, async (binding) => {
        if (this.closed) return { success: false, toast: labels.unavailable }
        const presented = { senderId: action.operatorId, ...(action.operatorIds ? { senderIds: action.operatorIds } : {}) }
        if (binding.provider !== action.provider || binding.appId !== action.appId || binding.tenantId !== action.tenantKey
          || binding.chatId !== action.chatId || !IngressStorage.senderMatches(binding, presented)
          || binding.operatorId !== record.operatorId || binding.targetTenantId !== record.targetTenantId) {
          return { success: false, toast: labels.unauthorized }
        }
        const response = record.card.kind === 'approval' && approval.success
          ? { kind: 'approval' as const, decision: approval.data.decision }
          : record.card.kind === 'question' && questionId === id
            ? this.questionResponse(record.card, action.formValue) : null
        if (!response) return { success: false, toast: labels.unavailable }
        await this.cards.update(id, (current) => {
          if (current.decision !== 'pending' || Date.now() >= current.expiresAt) throw new InteractionUnavailableError('Interaction was consumed or expired')
          return { ...current, decision: 'in_flight' }
        })
        let runtime: Pick<TenantIpcClient, 'listInteractions' | 'answerInteraction'>
        let result: { readonly accepted: boolean }
        try {
          runtime = await this.client(parseTargetTenantId(binding.targetTenantId))
          this.assertOpen()
          // Family authorization already selected the binding. The runtime actor is the sender stored on the delivery.
          const deliverySender = parseIngressDeliveryKey(record.deliveryKey).senderId
          result = await runtime.answerInteraction({
            deliveryKey: record.deliveryKey,
            operatorId: binding.operatorId,
            actionId: id,
            actor: {
              provider: action.provider,
              appId: action.appId,
              tenantId: action.tenantKey,
              chatId: action.chatId,
              senderId: deliverySender,
            },
            response,
          })
          await this.cards.update(id, current => ({ ...current, decision: result.accepted ? 'accepted' : 'rejected' }))
        } catch (_error) {
          // The remote decision may have committed; never retry it after uncertain acknowledgement.
          await this.cards.update(id, current => ({ ...current, decision: 'unknown' }))
          return { success: false, toast: labels.uncertain }
        }

        if (result.accepted) {
          if (record.card.kind === 'approval' && response.kind === 'approval') {
            const outcome = response.decision === 'allow' ? 'allowed' : 'rejected'
            return {
              success: true,
              toast: response.decision === 'allow' ? labels.allowed : labels.rejected,
              card: settledApprovalCard(record.card, this.config.locale, outcome),
            }
          }
          return { success: true, toast: labels.answered }
        }

        // Rejected by runtime (e.g., daemon restarted or call superseded). Never auto-grant.
        // Reconcile against the exact current live pending call under original authority and reissue if present.
        if (record.card.kind === 'approval') {
          const reissued = await this.reconcileAndReissueApproval(
            runtime, action.chatId, record, binding.operatorId, binding.targetTenantId,
          )
          return {
            success: false,
            toast: reissued ? labels.reissued : labels.expired,
            card: settledApprovalCard(record.card, this.config.locale, reissued ? 'reissued' : 'expired'),
          }
        }
        return { success: false, toast: labels.expired }
      })
    } catch (error) {
      if (error instanceof OperatorBindingUnavailableError || error instanceof InteractionUnavailableError) {
        return { success: false, toast: labels.expired }
      }
      throw error
    }
  }

  private async reconcileAndReissueApproval(
    runtime: Pick<TenantIpcClient, 'listInteractions' | 'answerInteraction'>,
    chatId: string,
    stale: PublishedInteraction,
    operatorId: string,
    targetTenantId: string,
  ): Promise<boolean> {
    const staleCard = stale.card
    if (staleCard.kind !== 'approval') return false
    // Exact reissue requires durable call, session, and receipt request identity.
    // Already-published cards lacking these fields fail closed as expired without speculative reissue.
    if (typeof staleCard.callId !== 'string' || staleCard.callId.length === 0
      || typeof staleCard.sessionId !== 'string' || staleCard.sessionId.length === 0
      || typeof staleCard.receiptRequestId !== 'string' || staleCard.receiptRequestId.length === 0) {
      return false
    }
    try {
      const live = await runtime.listInteractions(stale.deliveryKey, operatorId)
      const now = Date.now()
      const staleSummary = staleCard.summary === null ? null : redactApprovalSummary(staleCard.summary)
      const exactMatches = live.approvals.filter(candidate => candidate.actionId !== stale.actionId
        && candidate.callId === staleCard.callId
        && candidate.sessionId === staleCard.sessionId
        && candidate.receiptRequestId === staleCard.receiptRequestId
        && candidate.toolName === staleCard.toolName
        && (candidate.summary === null ? null : redactApprovalSummary(candidate.summary)) === staleSummary
        && candidate.canAllow === staleCard.canAllow
        && candidate.canAllow
        && candidate.expiresAt > now)
      if (exactMatches.length !== 1) return false
      const [exactMatch] = exactMatches
      if (!exactMatch) return false
      await this.publishCardRecord(chatId, stale.deliveryKey, operatorId, targetTenantId, {
        ...exactMatch,
        kind: 'approval',
      })
      return true
    } catch (_error) {
      // Best-effort reconciliation must never mask rejection of the stale pre-restart card.
      return false
    }
  }

  private questionResponse(card: Extract<PublishedInteraction['card'], { kind: 'question' }>, input: unknown) {
    try { return { kind: 'question' as const, answer: parseQuestionForm(card, input) } }
    catch (error) {
      // Malformed form fields are deterministic denials; no durable operation runs in this parser.
      if (error instanceof Error) return null
      throw error
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Interaction ingress is closed')
  }

  /**
   * Stop admission and wait for all owned publication polling and card callbacks to settle.
   * Settled task rejections belong to their callers and do not prevent shutdown storage close or lease release.
   * @returns Completion after in-flight polling and callback work settles.
   */
  close(): Promise<void> {
    this.closed = true
    this.closing ??= Promise.allSettled([this.pumping, ...this.callbacks]).then(() => undefined)
    return this.closing
  }
}

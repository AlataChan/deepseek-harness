/**
 * Durable-binding-backed headless Feishu CardChannel owner shared by `im-gateway` and `im-ingress`.
 * Never reads raw config rows directly; every channel lookup, outbound send, and card callback
 * revalidates persisted authority and fails closed when revoked or recipient-ambiguous.
 * @module @deepseek-ai/dsh-experimental-im-feishu/headless-card-channel
 */
import { randomUUID } from 'node:crypto'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  CardPublishRefusal,
  OwnedCardChannel,
  parseCardGeneration,
  type CardCallbackResult,
  type CardChannel,
  type CardConsumers,
  type NormalizedFeishuCardAction,
} from './card-channel.ts'
import { OperatorBindingUnavailableError, type IngressService } from './ingress.ts'
import type { IngressStorage, OperatorBindingRecord } from './storage.ts'

/** Deployment-resolved parameters for headless durable Feishu CardChannel ownership. */
export interface DurableHeadlessCardChannelOptions {
  /** Configured Feishu application ID owned by this transport. */
  readonly appId: string
  /** Configured target tenant IDs reachable from this ingress/gateway process. */
  readonly allowedTargetTenantIds: ReadonlySet<string>
  /** Canonical local workspace advertised to shared card consumers. */
  readonly workspace: string
  /** Outbound card byte ceiling enforced before platform dispatch. */
  readonly maxCardBytes: number
  /** Optional explicit durable binding key selecting one authorized recipient in multi-user setups. */
  readonly explicitBindingKey?: string | undefined
  /** Durable SQLite-backed ingress binding authority (post-reconciliation). */
  readonly storage: IngressStorage
  /** Ingress service serializing send and callback authority checks against concurrent revocations. */
  readonly ingress: IngressService
  /** Shared callback consumer registry (for example `session-question`). */
  readonly consumers: CardConsumers
  /** Feishu outbound card transport scoped to the verified chat ID. */
  readonly sendCard: (chatId: string, card: Readonly<Record<string, JsonValue>>) => Promise<{ messageId: string }>
}

interface ActiveChannelEntry {
  readonly bindingKey: string
  readonly binding: OperatorBindingRecord
  readonly channel: OwnedCardChannel
}

const REFUSED_CALLBACK: CardCallbackResult = { success: false, toast: '此操作已失效或没有权限。' }

function sameAuthorizedRecord(a: OperatorBindingRecord, b: OperatorBindingRecord): boolean {
  return a.bindingKey === b.bindingKey
    && a.provider === b.provider
    && a.appId === b.appId
    && a.tenantId === b.tenantId
    && a.chatId === b.chatId
    && a.senderId === b.senderId
    && (a.senderFamily ?? 'open_id') === (b.senderFamily ?? 'open_id')
    && a.operatorId === b.operatorId
    && a.targetTenantId === b.targetTenantId
}

/**
 * Owns the live `OwnedCardChannel` for headless Feishu deployments while enforcing durable
 * binding authority and unambiguous recipient scoping on every read, send, and callback.
 */
export class DurableHeadlessCardChannel {
  private closed = false
  private cached: ActiveChannelEntry | undefined
  private readonly retired = new Set<Promise<void>>()

  /**
   * @param options - Durable storage, serialized ingress authority, and transport hooks.
   */
  constructor(private readonly options: DurableHeadlessCardChannelOptions) {}

  private isEligible(binding: OperatorBindingRecord): boolean {
    return binding.provider === 'feishu'
      && binding.revokedAt === null
      && binding.appId === this.options.appId
      && this.options.allowedTargetTenantIds.has(binding.targetTenantId)
      && (binding.senderFamily ?? 'open_id') === 'open_id'
  }

  private resolveAuthorizedBinding(): OperatorBindingRecord | undefined {
    const active = this.options.storage.listBindings().filter(binding => this.isEligible(binding))
    if (this.options.explicitBindingKey !== undefined) {
      return active.find(binding => binding.bindingKey === this.options.explicitBindingKey)
    }
    // Without an explicit recipient binding key, refuse to guess when 0 or >1 recipients exist.
    return active.length === 1 ? active[0] : undefined
  }

  private retire(entry: ActiveChannelEntry): void {
    const closing = entry.channel.close().finally(() => { this.retired.delete(closing) })
    this.retired.add(closing)
  }

  private refresh(): ActiveChannelEntry | undefined {
    if (this.closed) return undefined
    const durable = this.resolveAuthorizedBinding()
    if (!durable) {
      if (this.cached) {
        this.retire(this.cached)
        this.cached = undefined
      }
      return undefined
    }
    if (this.cached && sameAuthorizedRecord(this.cached.binding, durable)) {
      return this.cached
    }
    if (this.cached) {
      this.retire(this.cached)
      this.cached = undefined
    }
    const frozenBinding: OperatorBindingRecord = { ...durable }
    const channel = new OwnedCardChannel(
      {
        appId: frozenBinding.appId,
        tenantId: frozenBinding.tenantId,
        chatId: frozenBinding.chatId,
        operatorId: frozenBinding.senderId,
        workspace: this.options.workspace,
        generation: parseCardGeneration(randomUUID()),
      },
      this.options.consumers,
      async (card) => {
        if (this.closed) throw new CardPublishRefusal('Card channel is closed')
        try {
          return await this.options.ingress.withAuthorizedBindingKey(frozenBinding.bindingKey, async (live) => {
            if (this.closed || !this.isEligible(live) || !sameAuthorizedRecord(live, frozenBinding)) {
              throw new CardPublishRefusal('Authorized durable Feishu binding is no longer valid')
            }
            const unambiguous = this.resolveAuthorizedBinding()
            if (!unambiguous || !sameAuthorizedRecord(unambiguous, frozenBinding)) {
              throw new CardPublishRefusal('Headless Feishu card recipient is ambiguous or unavailable')
            }
            return this.options.sendCard(live.chatId, card)
          })
        } catch (error) {
          if (error instanceof OperatorBindingUnavailableError) {
            throw new CardPublishRefusal('Authorized durable Feishu binding is revoked or unavailable', { cause: error })
          }
          throw error
        }
      },
      this.options.maxCardBytes,
    )
    this.cached = { bindingKey: frozenBinding.bindingKey, binding: frozenBinding, channel }
    return this.cached
  }

  /**
   * Read the currently authorized headless Feishu card channel, or `undefined` when closed,
   * revoked, or recipient-ambiguous.
   * @returns Live bounded card channel when unambiguously authorized, otherwise `undefined`.
   */
  cardChannel(): CardChannel | undefined {
    return this.refresh()?.channel
  }

  /**
   * Revalidate durable app, tenant, chat, person, and target authority before dispatching
   * a shared non-approval interactive card callback.
   * @param action - SDK-normalized Feishu card action.
   * @returns Consumer outcome, or a fail-closed refusal.
   */
  async handleCardAction(action: NormalizedFeishuCardAction): Promise<CardCallbackResult> {
    if (this.closed) return REFUSED_CALLBACK
    const entry = this.refresh()
    if (!entry) return REFUSED_CALLBACK
    try {
      return await this.options.ingress.withAuthorizedBindingKey(entry.bindingKey, async (live) => {
        if (this.closed || !this.isEligible(live) || !sameAuthorizedRecord(live, entry.binding)) {
          return REFUSED_CALLBACK
        }
        const unambiguous = this.resolveAuthorizedBinding()
        if (!unambiguous || !sameAuthorizedRecord(unambiguous, entry.binding)) {
          return REFUSED_CALLBACK
        }
        if (action.appId !== live.appId || action.tenantKey !== live.tenantId
          || action.chatId !== live.chatId || action.operatorId !== live.senderId) {
          return REFUSED_CALLBACK
        }
        return entry.channel.handleCardAction(action)
      })
    } catch (error) {
      if (error instanceof OperatorBindingUnavailableError) return REFUSED_CALLBACK
      throw error
    }
  }

  /** Close intake synchronously and drain the active and any previously retired channels. */
  async close(): Promise<void> {
    this.closed = true
    const pending: Promise<void>[] = [...this.retired]
    if (this.cached) {
      pending.push(this.cached.channel.close())
      this.cached = undefined
    }
    await Promise.allSettled(pending)
  }
}

/**
 * Canonical delivery identity carried from platform normalization through ingress and IPC.
 * A legacy six-field key stays valid. An eight-field key keeps one family. A ten-field key keeps every Feishu id.
 * @module @deepseek-ai/dsh-experimental-im-feishu/delivery-identity
 */
import { z } from 'zod'
import { identifierFamilies, type IdentifierFamily } from './person-identity.ts'

const providerSchema = z.enum(['feishu', 'dingtalk'])
const chatTypeSchema = z.enum(['p2p', 'group'])
const familySchema = z.enum(identifierFamilies)
const legacySchema = z.tuple([
  providerSchema, z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1),
])
const chatTypedSchema = z.tuple([
  providerSchema, z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1),
  chatTypeSchema,
])
const extendedSchema = z.tuple([
  providerSchema, z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1),
  familySchema, chatTypeSchema,
])
const identifiedSchema = z.tuple([
  providerSchema, z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1), z.string().min(1),
  chatTypeSchema, z.string(), z.string(), z.string(),
])

/** Authenticated Feishu identifiers present on one event. An empty field was absent. */
export interface FeishuSenderIds {
  readonly open_id?: string
  readonly user_id?: string
  readonly union_id?: string
}

/** Identity fields preserved from one authenticated platform event. */
export interface IngressDeliveryIdentity {
  readonly provider: 'feishu' | 'dingtalk'
  readonly appId: string
  readonly tenantId: string
  readonly chatId: string
  readonly senderId: string
  readonly eventId: string
  /** Present on an eight-field key. A ten-field key uses `senderIds` instead of one family. */
  readonly senderFamily?: IdentifierFamily
  /** Every non-empty Feishu id from the event. Route config selects one family from this set. */
  readonly senderIds?: FeishuSenderIds
  /** Present only when the event named a conversation type. */
  readonly chatType?: 'p2p' | 'group'
}

/**
 * Encode a delivery key. A family keeps the eight-field key. `senderIds` without a family keeps all three ids.
 * @param identity - Platform identity. Omitted family and ids keep the legacy six-field key.
 * @returns Canonical JSON tuple.
 */
export function encodeIngressDeliveryKey(identity: IngressDeliveryIdentity): string {
  const base = [identity.provider, identity.appId, identity.tenantId, identity.chatId, identity.senderId, identity.eventId]
  if (identity.senderFamily !== undefined) {
    if (identity.chatType === undefined) throw new TypeError('Delivery identity with a sender family requires its chat type')
    return JSON.stringify([...base, identity.senderFamily, identity.chatType])
  }
  if (identity.senderIds !== undefined) {
    const openId = identity.senderIds.open_id ?? ''
    const userId = identity.senderIds.user_id ?? ''
    const unionId = identity.senderIds.union_id ?? ''
    if (openId === '' && userId === '' && unionId === '') throw new TypeError('Delivery identity requires one authenticated identifier')
    if (identity.chatType === undefined) throw new TypeError('Delivery identity with sender identifiers requires its chat type')
    return JSON.stringify([...base, identity.chatType, openId, userId, unionId])
  }
  if (identity.chatType !== undefined) {
    return JSON.stringify([...base, identity.chatType])
  }
  return JSON.stringify(base)
}

function senderIdsFrom(openId: string, userId: string, unionId: string): FeishuSenderIds | undefined {
  const ids: { open_id?: string; user_id?: string; union_id?: string } = {}
  if (openId !== '') ids.open_id = openId
  if (userId !== '') ids.user_id = userId
  if (unionId !== '') ids.union_id = unionId
  if (ids.open_id === undefined && ids.user_id === undefined && ids.union_id === undefined) return undefined
  return ids
}

/**
 * Parse a stored or wire delivery key. Six fields remain valid for old rows and unbound routes.
 * @param raw - Canonical JSON tuple.
 * @returns The event identity. Family and chat type are absent on a legacy key.
 */
export function parseIngressDeliveryKey(raw: string): IngressDeliveryIdentity {
  const parsed: unknown = JSON.parse(raw)
  const identified = identifiedSchema.safeParse(parsed)
  if (identified.success) {
    const [provider, appId, tenantId, chatId, senderId, eventId, chatType, openId, userId, unionId] = identified.data
    const senderIds = senderIdsFrom(openId, userId, unionId)
    if (senderIds === undefined) throw new TypeError('Delivery identity requires one authenticated identifier')
    return { provider, appId, tenantId, chatId, senderId, eventId, chatType, senderIds }
  }
  const extended = extendedSchema.safeParse(parsed)
  if (extended.success) {
    const [provider, appId, tenantId, chatId, senderId, eventId, senderFamily, chatType] = extended.data
    return { provider, appId, tenantId, chatId, senderId, eventId, senderFamily, chatType, senderIds: { [senderFamily]: senderId } }
  }
  const chatTyped = chatTypedSchema.safeParse(parsed)
  if (chatTyped.success) {
    const [provider, appId, tenantId, chatId, senderId, eventId, chatType] = chatTyped.data
    return { provider, appId, tenantId, chatId, senderId, eventId, chatType }
  }
  const [provider, appId, tenantId, chatId, senderId, eventId] = legacySchema.parse(parsed)
  return { provider, appId, tenantId, chatId, senderId, eventId }
}

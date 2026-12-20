/** Visible conversation turns passed from authenticated ingress to the published runtime. */
import { z } from 'zod'
import type { IngressDeliveryIdentity } from './delivery-identity.ts'

/** A previously delivered exchange identified by its original inbound message. */
export const publishedConversationTurnSchema = z.object({
  deliveryKey: z.string().min(1),
  question: z.string(),
  reply: z.string(),
}).strict()

/** Text of an exchange that is eligible for the next published prompt. */
export type PublishedConversationTurn = z.infer<typeof publishedConversationTurnSchema>

/**
 * Match one group or one person's private conversation inside the same channel, app, and enterprise/tenant.
 * Supports both Feishu and DingTalk while strictly preventing cross-channel, cross-app, cross-enterprise,
 * or private-to-group crossover.
 *
 * @param current - Authenticated identity of the new delivery.
 * @param prior - Authenticated identity of a candidate history delivery.
 * @returns Whether the two messages belong to the exact same conversation audience.
 */
export function samePublishedConversation(current: IngressDeliveryIdentity, prior: IngressDeliveryIdentity): boolean {
  if (current.provider !== prior.provider || current.appId !== prior.appId
    || current.tenantId !== prior.tenantId || current.chatId !== prior.chatId || current.chatType !== prior.chatType) {
    return false
  }
  if (current.chatType === 'group') return true
  if (current.chatType !== 'p2p') return false
  if (current.provider === 'feishu') {
    const currentFamily = current.senderFamily ?? 'open_id'
    const priorFamily = prior.senderFamily ?? 'open_id'
    return currentFamily === priorFamily && current.senderId === prior.senderId
  }
  return current.senderId === prior.senderId
}

/** Match one Feishu group or one person's private conversation inside an app and tenant.
 * @param current - Authenticated identity of the new delivery.
 * @param prior - Authenticated identity of a candidate history delivery.
 * @returns Whether the two messages have the same conversation audience.
 */
export function samePublishedFeishuConversation(current: IngressDeliveryIdentity, prior: IngressDeliveryIdentity): boolean {
  if (current.provider !== 'feishu' || prior.provider !== 'feishu') return false
  return samePublishedConversation(current, prior)
}

const TOPIC_RESET_COMMANDS = new Set([
  '开启新话题',
  '开始新话题',
  '新话题',
  '/new',
  '/reset',
])

/** Detect an explicit request on any supported IM channel to reset conversation context.
 * @param prompt - Message text with any bound bot mention removed.
 * @returns Whether this message starts a new topic.
 */
export function isPublishedTopicReset(prompt: string): boolean {
  return TOPIC_RESET_COMMANDS.has(prompt.trim().toLowerCase())
}

/** Detect an explicit Feishu request to start with fresh conversation context.
 * @param prompt - Message text with the bound bot mention removed.
 * @returns Whether this message starts a new topic.
 */
export function isFeishuTopicReset(prompt: string): boolean {
  return isPublishedTopicReset(prompt)
}

const PERSONAL_RECALL_PATTERNS = [
  '还记得',
  '上次说的',
  '之前说过',
  '之前聊过',
  '历史记录',
  '查一下我之前',
  '回忆一下',
  'remember what we',
  'recall:',
] as const

/**
 * Detect whether a private DM prompt requests personal history recall.
 *
 * @param prompt - Inbound user prompt text.
 * @returns True when the prompt explicitly asks to recall prior authorized private conversation history.
 */
export function isPersonalRecallRequest(prompt: string): boolean {
  const normalized = prompt.trim().toLowerCase()
  return PERSONAL_RECALL_PATTERNS.some(pattern => normalized.includes(pattern))
}

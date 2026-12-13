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

/** Match one Feishu group or one person's private conversation inside an app and tenant.
 * @param current - Authenticated identity of the new delivery.
 * @param prior - Authenticated identity of a candidate history delivery.
 * @returns Whether the two messages have the same conversation audience.
 */
export function samePublishedFeishuConversation(current: IngressDeliveryIdentity, prior: IngressDeliveryIdentity): boolean {
  if (current.provider !== 'feishu' || prior.provider !== 'feishu' || current.appId !== prior.appId
    || current.tenantId !== prior.tenantId || current.chatId !== prior.chatId || current.chatType !== prior.chatType) {
    return false
  }
  if (current.chatType === 'group') return true
  if (current.chatType !== 'p2p') return false
  const currentFamily = current.senderFamily ?? 'open_id'
  const priorFamily = prior.senderFamily ?? 'open_id'
  return currentFamily === priorFamily && current.senderId === prior.senderId
}

/** Detect an explicit Feishu request to start with fresh conversation context.
 * @param prompt - Message text with the bound bot mention removed.
 * @returns Whether this message starts a new topic.
 */
export function isFeishuTopicReset(prompt: string): boolean {
  return prompt.trim() === '开启新话题'
}

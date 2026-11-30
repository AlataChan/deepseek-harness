/** Platform-specific senders consume persisted destinations and real transport acceptance. */
import type { DingTalkTransport } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import type { FeishuOutboundClient } from './feishu-outbound.ts'
import type { IngressDeliveryRecord } from './storage.ts'
import type { ImReplySender } from './ingress.ts'
import { parseIngressDeliveryKey } from './delivery-identity.ts'

class InvalidReplyDestination extends Error {
  readonly status = 'failed'
}

/** Feishu accepts only its stored private-chat destination and a real returned message ID. */
export class FeishuReplySender implements ImReplySender {
  /** @param client - Actual configured official platform sender. */
  constructor(private readonly client: Pick<FeishuOutboundClient, 'sendTextMessage'>) {}

  async sendReply(record: IngressDeliveryRecord): Promise<{ messageId: string }> {
    const identity = parseIngressDeliveryKey(record.deliveryKey)
    if (identity.provider !== 'feishu' || record.outboxReplyText === null) throw new InvalidReplyDestination('Invalid Feishu reply destination')
    const chatId = record.outboxDestinationChatId ?? identity.chatId
    if (!chatId) throw new InvalidReplyDestination('Invalid Feishu reply destination')
    const sent = await this.client.sendTextMessage({ chatId, text: record.outboxReplyText })
    return { messageId: sent.messageId }
  }
}

/** DingTalk session-webhook acceptance has no platform message ID; never fabricate one. */
export class DingTalkReplySender implements ImReplySender {
  /** @param client - Actual configured official session-webhook sender. */
  constructor(private readonly client: Pick<DingTalkTransport, 'sendSessionWebhookReply'>) {}

  async sendReply(record: IngressDeliveryRecord): Promise<{ messageId: null }> {
    const identity = parseIngressDeliveryKey(record.deliveryKey)
    if (identity.provider !== 'dingtalk' || !record.replyRoute || record.replyRoute.expiresAt <= Date.now()
      || record.outboxReplyText === null) throw new InvalidReplyDestination('Missing or expired DingTalk reply capability')
    await this.client.sendSessionWebhookReply(record.replyRoute.url, record.outboxReplyText)
    return { messageId: null }
  }
}

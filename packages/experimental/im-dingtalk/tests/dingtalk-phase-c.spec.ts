/**
 * Phase C DingTalk Stream transport, opt-in group normalization, and separately qualified
 * proactive OpenAPI adapter verification (synthetic local fixtures only).
 */

import { describe, expect, it, vi } from 'vitest'
import {
  DingTalkAmbiguousTimeoutError,
  DingTalkNormalizerError,
  DingTalkOutboundError,
  DingTalkProactiveClient,
  DingTalkTransport,
  EventAck,
  TOPIC_ROBOT,
  normalizeDingTalkMessage,
  type DWClientLike,
  type DingTalkCallbackAck,
  type DingTalkClientFactory,
  type DingTalkDownStream,
  type DingTalkTransportConfig,
  type HttpFetchFn,
  type IncomingImMessage,
  type IngressDurableAcceptor,
} from '../src/index.ts'

class MockDWClient implements DWClientLike {
  public readonly listeners = new Map<string, (res: DingTalkDownStream) => Promise<DingTalkCallbackAck>>()
  public readonly socketAcks: Array<{ messageId: string; result: Record<string, never> }> = []
  public connected = false

  registerCallbackListener(topic: string, listener: (res: DingTalkDownStream) => Promise<DingTalkCallbackAck>): this {
    this.listeners.set(topic, listener)
    return this
  }

  socketCallBackResponse(messageId: string, result: Record<string, never>): void {
    this.socketAcks.push({ messageId, result })
  }

  async connect(): Promise<void> {
    this.connected = true
  }

  async disconnect(): Promise<void> {
    this.connected = false
  }
}

const NOW_MS = 1_735_000_000_000

const BASE_CONFIG: DingTalkTransportConfig = {
  clientId: 'ding_phase_c_app',
  clientSecret: 'secret_phase_c_fake',
  expectedCorpId: 'corp_phase_c',
  maxMessageLength: 2000,
  maxMessageBytes: 4000,
  maxMessageAgeMs: 60_000,
  maxFutureSkewMs: 30_000,
  shutdownTimeoutMs: 5_000,
}

function makeGroupPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgId: 'msg_group_001',
    msgtype: 'text',
    text: { content: '请汇总本月河道巡查进展' },
    robotCode: BASE_CONFIG.clientId,
    senderId: '$:LWCP_v1:sender_alice',
    senderStaffId: 'staff_alice_001',
    senderCorpId: 'corp_phase_c',
    conversationId: 'cid_group_river_001',
    conversationType: '2',
    chatbotUserId: '$:LWCP_v1:bot_qinghe',
    isInAtList: true,
    atUsers: [{ dingtalkId: '$:LWCP_v1:bot_qinghe', staffId: 'bot_staff' }],
    createAt: NOW_MS - 1_000,
    sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc123',
    sessionWebhookExpiredTime: NOW_MS + 60_000,
    ...overrides,
  }
}

describe('Phase C DingTalk opt-in group normalization and strict tenant/expiry gates', () => {
  it('rejects group chats by default when allowGroupChat is false', () => {
    expect(() => normalizeDingTalkMessage(makeGroupPayload(), {
      expectedClientId: BASE_CONFIG.clientId,
      expectedCorpId: BASE_CONFIG.expectedCorpId,
      maxMessageLength: BASE_CONFIG.maxMessageLength,
      maxMessageBytes: BASE_CONFIG.maxMessageBytes,
      maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
      maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
      referenceTimeMs: NOW_MS,
    })).toThrow(DingTalkNormalizerError)

    try {
      normalizeDingTalkMessage(makeGroupPayload(), {
        expectedClientId: BASE_CONFIG.clientId,
        expectedCorpId: BASE_CONFIG.expectedCorpId,
        maxMessageLength: BASE_CONFIG.maxMessageLength,
        maxMessageBytes: BASE_CONFIG.maxMessageBytes,
        maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
        maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
        referenceTimeMs: NOW_MS,
      })
    } catch (error) {
      expect(error).toBeInstanceOf(DingTalkNormalizerError)
      expect((error as DingTalkNormalizerError).code).toBe('NON_P2P_CHAT')
    }
  })

  it('requires bot mention in opted-in group chats and normalizes group metadata cleanly', () => {
    try {
      normalizeDingTalkMessage(makeGroupPayload({ isInAtList: false, atUsers: [] }), {
        expectedClientId: BASE_CONFIG.clientId,
        expectedCorpId: BASE_CONFIG.expectedCorpId,
        maxMessageLength: BASE_CONFIG.maxMessageLength,
        maxMessageBytes: BASE_CONFIG.maxMessageBytes,
        maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
        maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
        referenceTimeMs: NOW_MS,
        allowGroupChat: true,
        requireBotMentionInGroup: true,
      })
      expect.unreachable('unmentioned group message must be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(DingTalkNormalizerError)
      expect((error as DingTalkNormalizerError).code).toBe('GROUP_NOT_MENTIONED')
    }

    const normalized = normalizeDingTalkMessage(makeGroupPayload(), {
      expectedClientId: BASE_CONFIG.clientId,
      expectedCorpId: BASE_CONFIG.expectedCorpId,
      maxMessageLength: BASE_CONFIG.maxMessageLength,
      maxMessageBytes: BASE_CONFIG.maxMessageBytes,
      maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
      maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
      referenceTimeMs: NOW_MS,
      allowGroupChat: true,
      requireBotMentionInGroup: true,
    })

    expect(normalized.chatType).toBe('group')
    expect(normalized.chatId).toBe('cid_group_river_001')
    expect(normalized.senderId).toBe('$:LWCP_v1:sender_alice')
    expect(normalized.senderStaffId).toBe('staff_alice_001')
    expect(normalized.chatbotUserId).toBe('$:LWCP_v1:bot_qinghe')
    expect(normalized.isInAtList).toBe(true)
    expect(normalized.atUserIds).toEqual(['$:LWCP_v1:bot_qinghe'])
  })

  it('rejects wrong corpId, missing clientId, and expired sessionWebhook even when allowGroupChat is enabled', () => {
    try {
      normalizeDingTalkMessage(makeGroupPayload({ senderCorpId: 'corp_intruder' }), {
        expectedClientId: BASE_CONFIG.clientId,
        expectedCorpId: BASE_CONFIG.expectedCorpId,
        maxMessageLength: BASE_CONFIG.maxMessageLength,
        maxMessageBytes: BASE_CONFIG.maxMessageBytes,
        maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
        maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
        referenceTimeMs: NOW_MS,
        allowGroupChat: true,
      })
      expect.unreachable('wrong corpId must be rejected')
    } catch (error) {
      expect((error as DingTalkNormalizerError).code).toBe('CORP_ID_MISMATCH')
    }

    try {
      normalizeDingTalkMessage(makeGroupPayload(), {
        expectedClientId: '',
        expectedCorpId: BASE_CONFIG.expectedCorpId,
        maxMessageLength: BASE_CONFIG.maxMessageLength,
        maxMessageBytes: BASE_CONFIG.maxMessageBytes,
        maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
        maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
        referenceTimeMs: NOW_MS,
        allowGroupChat: true,
      })
      expect.unreachable('missing expectedClientId must be rejected')
    } catch (error) {
      expect((error as DingTalkNormalizerError).code).toBe('CLIENT_ID_MISMATCH')
    }

    try {
      normalizeDingTalkMessage(makeGroupPayload({ sessionWebhookExpiredTime: NOW_MS - 10 }), {
        expectedClientId: BASE_CONFIG.clientId,
        expectedCorpId: BASE_CONFIG.expectedCorpId,
        maxMessageLength: BASE_CONFIG.maxMessageLength,
        maxMessageBytes: BASE_CONFIG.maxMessageBytes,
        maxMessageAgeMs: BASE_CONFIG.maxMessageAgeMs,
        maxFutureSkewMs: BASE_CONFIG.maxFutureSkewMs,
        referenceTimeMs: NOW_MS,
        allowGroupChat: true,
      })
      expect.unreachable('expired sessionWebhook must be rejected')
    } catch (error) {
      expect((error as DingTalkNormalizerError).code).toBe('MESSAGE_EXPIRED')
    }
  })
})

describe('Phase C DingTalkProactiveClient and transport proactive gate', () => {
  it('acquires OAuth2 token, sends proactive DM & group via api.dingtalk.com, and reports platform_accepted without claiming recipient receipt', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = []
    const fetchFn: HttpFetchFn = async (rawUrl, init) => {
      const url = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString()
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method: init?.method ?? 'GET', headers, body })
      if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
        return new Response(JSON.stringify({ accessToken: 'tok_synth_123', expireIn: 7200 }), { status: 200 })
      }
      if (url === 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend') {
        return new Response(JSON.stringify({ processQueryKey: 'pqk_dm_001' }), { status: 200 })
      }
      if (url === 'https://api.dingtalk.com/v1.0/robot/groupMessages/send') {
        return new Response(JSON.stringify({ processQueryKey: 'pqk_grp_001' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const client = new DingTalkProactiveClient({
      clientId: 'ding_phase_c_app',
      clientSecret: 'secret_phase_c_fake',
      robotCode: 'robot_qinghe_01',
      fetchFn,
      now: () => NOW_MS,
    })

    const dmRes = await client.sendPrivateMessage({
      userIds: ['staff_alice_001'],
      text: '本周巡查清单已生成',
    })
    expect(dmRes).toEqual({
      status: 'platform_accepted',
      processQueryKey: 'pqk_dm_001',
      receiptConfirmed: false,
    })

    const grpRes = await client.sendGroupMessage({
      openConversationId: 'cid_group_river_001',
      text: '清河项目周期摘要',
    })
    expect(grpRes).toEqual({
      status: 'platform_accepted',
      processQueryKey: 'pqk_grp_001',
      receiptConfirmed: false,
    })

    // Token cached across both proactive calls (1 token fetch + 2 sends)
    expect(calls).toHaveLength(3)
    expect(calls[1]?.headers['x-acs-dingtalk-access-token']).toBe('tok_synth_123')
    expect(calls[2]?.headers['x-acs-dingtalk-access-token']).toBe('tok_synth_123')
  })

  it('throws DingTalkAmbiguousTimeoutError on network timeout / 5xx and DingTalkOutboundError on 4xx without auto-replaying', async () => {
    let attempts = 0
    const timeoutFetch: HttpFetchFn = async (rawUrl) => {
      const url = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString()
      if (url.endsWith('/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok_x', expireIn: 7200 }), { status: 200 })
      }
      attempts += 1
      return new Response(JSON.stringify({ message: 'upstream timeout' }), { status: 503 })
    }

    const client = new DingTalkProactiveClient({
      clientId: 'ding_phase_c_app',
      clientSecret: 'secret_phase_c_fake',
      robotCode: 'robot_qinghe_01',
      fetchFn: timeoutFetch,
      now: () => NOW_MS,
    })

    await expect(client.sendPrivateMessage({ userIds: ['staff_alice_001'], text: 'hello' }))
      .rejects.toBeInstanceOf(DingTalkAmbiguousTimeoutError)
    // Must never auto-retry a potentially delivered send!
    expect(attempts).toBe(1)

    const badReqFetch: HttpFetchFn = async (rawUrl) => {
      const url = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString()
      if (url.endsWith('/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok_y', expireIn: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ message: 'missing scope' }), { status: 403 })
    }
    const client403 = new DingTalkProactiveClient({
      clientId: 'ding_phase_c_app',
      clientSecret: 'secret_phase_c_fake',
      robotCode: 'robot_qinghe_01',
      fetchFn: badReqFetch,
      now: () => NOW_MS,
    })
    await expect(client403.sendGroupMessage({ openConversationId: 'cid_grp', text: 'hello' }))
      .rejects.toBeInstanceOf(DingTalkOutboundError)
  })

  it('fails closed on DingTalkTransport proactive sends unless proactiveDeliveryEnabled is true and wires opt-in group intake', async () => {
    const mockClient = new MockDWClient()
    const factory: DingTalkClientFactory = { createDWClient: () => mockClient }
    const accepted: IncomingImMessage[] = []
    const acceptor: IngressDurableAcceptor = {
      handleIncomingMessage: vi.fn(async (msg: IncomingImMessage) => {
        accepted.push(msg)
        return { deliveryKey: `dk:${msg.messageId}`, requestId: `req:${msg.messageId}`, duplicate: false }
      }),
    }

    const defaultTransport = new DingTalkTransport(BASE_CONFIG, acceptor, {
      clientFactory: factory,
      referenceTimeMs: NOW_MS,
    })
    expect(defaultTransport.isProactiveQualified()).toBe(false)
    expect(defaultTransport.allowsGroupChat()).toBe(false)
    await expect(defaultTransport.sendProactivePrivateMessage(['staff_alice_001'], 'ping'))
      .rejects.toBeInstanceOf(DingTalkOutboundError)
    await expect(defaultTransport.sendProactiveGroupMessage('cid_group', 'ping'))
      .rejects.toBeInstanceOf(DingTalkOutboundError)
    await defaultTransport.close()

    const fetchFn: HttpFetchFn = async (rawUrl) => {
      const url = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString()
      if (url.endsWith('/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok_ok', expireIn: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ processQueryKey: 'pqk_ok_1' }), { status: 200 })
    }
    const optInClient = new MockDWClient()
    const optInTransport = new DingTalkTransport(
      {
        ...BASE_CONFIG,
        allowGroupChat: true,
        requireBotMentionInGroup: true,
        proactiveDeliveryEnabled: true,
        robotCode: 'robot_optin',
      },
      acceptor,
      {
        clientFactory: { createDWClient: () => optInClient },
        fetchFn,
        referenceTimeMs: NOW_MS,
      },
    )
    expect(optInTransport.isProactiveQualified()).toBe(true)
    expect(optInTransport.allowsGroupChat()).toBe(true)
    await optInTransport.start()

    const listener = optInClient.listeners.get(TOPIC_ROBOT)
    expect(listener).toBeDefined()
    const ack = await listener!({
      headers: { messageId: 'stream_msg_grp_1', topic: TOPIC_ROBOT },
      data: JSON.stringify(makeGroupPayload()),
    })
    expect(ack.status).toBe(EventAck.SUCCESS)
    expect(accepted).toHaveLength(1)
    expect(accepted[0]?.chatType).toBe('group')

    const proactiveResult = await optInTransport.sendProactivePrivateMessage(['staff_alice_001'], '定时摘要')
    expect(proactiveResult.status).toBe('platform_accepted')
    expect(proactiveResult.receiptConfirmed).toBe(false)
    await optInTransport.close()
  })
})

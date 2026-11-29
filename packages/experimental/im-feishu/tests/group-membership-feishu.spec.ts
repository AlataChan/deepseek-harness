/** Authoritative Feishu group membership lookup pagination and fail-closed verification. */
import { describe, expect, it } from 'vitest'
import { FeishuOutboundClient } from '../src/feishu-outbound.ts'
import { personKey } from '../src/person-identity.ts'

interface FakeResponse {
  readonly status: number
  readonly body: unknown
}

function makeClient(handler: (url: URL, init?: RequestInit) => Promise<FakeResponse> | FakeResponse): FeishuOutboundClient {
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.pathname.endsWith('/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok-1', expire: 3600 }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    const answer = await handler(url, init)
    return new Response(JSON.stringify(answer.body), {
      status: answer.status, headers: { 'Content-Type': 'application/json' },
    })
  }
  return new FeishuOutboundClient({ appId: 'app-1', appSecret: 'sec-1', fetchFn: fetcher })
}

describe('Feishu authoritative group membership lookup', () => {
  it.each([
    { botCount: '1', robotInChat: true, external: false, tenant: 'org-1', complete: true },
    { botCount: '2', robotInChat: true, external: false, tenant: 'org-1', complete: false },
    { botCount: undefined, robotInChat: true, external: false, tenant: 'org-1', complete: false },
    { botCount: '1', robotInChat: false, external: false, tenant: 'org-1', complete: false },
    { botCount: '1', robotInChat: true, external: true, tenant: 'org-1', complete: false },
    { botCount: '1', robotInChat: true, external: false, tenant: 'other', complete: false },
  ])('requires a verified sole pilot bot for Stage 3 (%j)', async ({ botCount, robotInChat, external, tenant, complete }) => {
    const client = makeClient((url) => {
      if (url.pathname.endsWith('/members')) {
        return { status: 200, body: { code: 0, msg: 'ok', data: { has_more: false, member_total: 1,
          items: [{ member_id: 'ou_owner', tenant_key: 'org-1' }] } } }
      }
      if (url.pathname.endsWith('/members/is_in_chat')) {
        return { status: 200, body: { code: 0, msg: 'ok', data: { is_in_chat: robotInChat } } }
      }
      expect(url.pathname).toBe('/open-apis/im/v1/chats/oc_pilot')
      return { status: 200, body: { code: 0, msg: 'ok', data: { bot_count: botCount, external, tenant_key: tenant } } }
    })
    const audience = await client.listChatMembers({ chatId: 'oc_pilot', memberIdType: 'open_id', tenantId: 'org-1', requireSoleAppBot: true })
    expect(audience.complete).toBe(complete)
  })

  it('paginates every member page and preserves foreign tenant keys', async () => {
    const seenTokens: (string | null)[] = []
    const client = makeClient((url) => {
      expect(url.pathname).toBe('/open-apis/im/v1/chats/oc_group_1/members')
      expect(url.searchParams.get('member_id_type')).toBe('open_id')
      const token = url.searchParams.get('page_token')
      seenTokens.push(token)
      if (token === null) {
        return {
          status: 200,
          body: {
            code: 0, msg: 'ok',
            data: {
              has_more: true, page_token: 'page-2', member_total: 3,
              items: [
                { member_id_type: 'open_id', member_id: 'ou_owner', tenant_key: 'org-1' },
                { member_id_type: 'open_id', member_id: 'ou_reader', tenant_key: 'org-1' },
              ],
            },
          },
        }
      }
      return {
        status: 200,
        body: {
          code: 0, msg: 'ok',
          data: {
            has_more: false, member_total: 3,
            items: [
              { member_id_type: 'open_id', member_id: 'ou_guest', tenant_key: 'org-foreign' },
            ],
          },
        },
      }
    })
    const result = await client.listChatMembers({
      chatId: 'oc_group_1', memberIdType: 'open_id', tenantId: 'org-1',
    })
    expect(seenTokens).toEqual([null, 'page-2'])
    expect(result.complete).toBe(true)
    expect(result.members).toEqual([
      personKey({ provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou_owner' }),
      personKey({ provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou_reader' }),
      personKey({ provider: 'feishu', appId: 'app-1', tenantId: 'org-foreign', family: 'open_id', value: 'ou_guest' }),
    ])
  })

  it('fails closed on missing page_token, cyclic token, total mismatch, id-type mismatch, or HTTP error', async () => {
    const missingToken = makeClient(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { has_more: true, items: [{ member_id_type: 'open_id', member_id: 'ou_1' }] } },
    }))
    expect((await missingToken.listChatMembers({ chatId: 'oc_1', memberIdType: 'open_id', tenantId: 'org-1' })).complete).toBe(false)

    const cyclic = makeClient(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { has_more: true, page_token: 'loop', items: [{ member_id_type: 'open_id', member_id: 'ou_1' }] } },
    }))
    expect((await cyclic.listChatMembers({ chatId: 'oc_1', memberIdType: 'open_id', tenantId: 'org-1' })).complete).toBe(false)

    const countMismatch = makeClient(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { has_more: false, member_total: 2, items: [{ member_id_type: 'open_id', member_id: 'ou_1' }] } },
    }))
    expect((await countMismatch.listChatMembers({ chatId: 'oc_1', memberIdType: 'open_id', tenantId: 'org-1' })).complete).toBe(false)

    const wrongIdType = makeClient(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { has_more: false, member_total: 1, items: [{ member_id_type: 'user_id', member_id: 'u_1' }] } },
    }))
    expect((await wrongIdType.listChatMembers({ chatId: 'oc_1', memberIdType: 'open_id', tenantId: 'org-1' })).complete).toBe(false)

    const httpFail = makeClient(() => ({ status: 500, body: { code: 999, msg: 'internal' } }))
    const failed = await httpFail.listChatMembers({ chatId: 'oc_1', memberIdType: 'open_id', tenantId: 'org-1' })
    expect(failed.complete).toBe(false)
    expect(failed.members).toEqual([])
  })
})

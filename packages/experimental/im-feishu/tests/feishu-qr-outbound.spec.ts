import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, chmod, mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createDesktopImPairingTransport,
  createDesktopImProbe,
  createDesktopImRuntime,
  FeishuAmbiguousTimeoutError,
  FeishuOutboundClient,
  FeishuOutboundError,
  toFeishuApiOrigin,
  type FeishuEventDispatcherLike,
  type HttpFetchFn,
  type IncomingImMessage,
} from '../src/desktop.ts'
import type { FeishuWSClientLike } from '../src/feishu-transport.ts'

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeTokenThenFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): HttpFetchFn {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 'tok_test', expire: 7200 })
    }
    return handler(url, init)
  }
}

describe('Feishu QR outbound probes, open_id welcome, and regional HTTPS origin mapping', () => {
  it('maps regional brand selectors to official HTTPS origins', () => {
    expect(toFeishuApiOrigin()).toBe('https://open.feishu.cn')
    expect(toFeishuApiOrigin('feishu')).toBe('https://open.feishu.cn')
    expect(toFeishuApiOrigin('lark')).toBe('https://open.larksuite.com')
  })

  it('sends open_id welcome text on Lark origin and parses optional chat_id and sender.tenant_key', async () => {
    const urls: string[] = []
    const client = new FeishuOutboundClient({
      appId: 'cli_lark',
      appSecret: 'sec_lark',
      domain: toFeishuApiOrigin('lark'),
      fetchFn: makeTokenThenFetch((url, init) => {
        urls.push(url)
        if (typeof init?.body !== 'string') throw new Error('Expected JSON string body')
        const parsed = JSON.parse(init.body) as Record<string, unknown>
        expect(parsed['receive_id']).toBe('ou_owner')
        expect(parsed['uuid']).toBe('qr-uuid-1')
        return jsonResponse({
          code: 0,
          msg: 'success',
          data: {
            message_id: 'om_welcome_1',
            chat_id: 'oc_dm_1',
            sender: { tenant_key: 'tenant_lark_1' },
          },
        })
      }),
    })

    const res = await client.sendTextToOpenId({
      openId: ' ou_owner ',
      text: 'Hello owner',
      uuid: 'qr-uuid-1',
    })
    expect(urls).toEqual(['https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=open_id'])
    expect(res).toEqual({
      messageId: 'om_welcome_1',
      status: 'sent',
      chatId: 'oc_dm_1',
      tenantKey: 'tenant_lark_1',
    })
  })

  it('handles sendTextToOpenId when optional chat_id/tenant_key are omitted and rejects empty inputs', async () => {
    const client = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() =>
        jsonResponse({ code: 0, msg: 'success', data: { message_id: 'om_welcome_2' } }),
      ),
    })

    const res = await client.sendTextToOpenId({ openId: 'ou_1', text: 'Hi' })
    expect(res).toEqual({ messageId: 'om_welcome_2', status: 'sent' })

    await expect(client.sendTextToOpenId({ openId: '   ', text: 'Hi' })).rejects.toThrow(FeishuOutboundError)
    await expect(client.sendTextToOpenId({ openId: 'ou_1', text: '   ' })).rejects.toThrow(FeishuOutboundError)
  })

  it('throws ambiguous timeout error on 500 during open_id welcome send', async () => {
    const client = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 500, msg: 'oops' }, 500, 'Server Error')),
    })
    await expect(client.sendTextToOpenId({ openId: 'ou_1', text: 'Hi' })).rejects.toThrow(FeishuAmbiguousTimeoutError)
  })

  it('queries GET /open-apis/bot/v3/info and handles optional fields and errors', async () => {
    const okClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch((url) => {
        expect(url).toBe('https://open.feishu.cn/open-apis/bot/v3/info')
        return jsonResponse({
          code: 0,
          msg: 'ok',
          bot: { app_name: 'Octopus Bot', open_id: 'ou_bot', activate_status: 2 },
        })
      }),
    })
    expect(await okClient.getBotInfo()).toEqual({
      appName: 'Octopus Bot',
      openId: 'ou_bot',
      activateStatus: 2,
    })

    const minimalClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 0 })),
    })
    expect(await minimalClient.getBotInfo()).toEqual({})

    const httpErrClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 403 }, 403, 'Forbidden')),
    })
    await expect(httpErrClient.getBotInfo()).rejects.toThrow(FeishuOutboundError)

    const badSchemaClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ not_code: true })),
    })
    await expect(badSchemaClient.getBotInfo()).rejects.toThrow(FeishuOutboundError)

    const apiErrClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 99991663 })),
    })
    await expect(apiErrClient.getBotInfo()).rejects.toThrow('unknown error')

    const apiErrWithMsgClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 99991663, msg: 'no permission' })),
    })
    await expect(apiErrWithMsgClient.getBotInfo()).rejects.toThrow('no permission')
  })

  it('queries GET /open-apis/application/v6/scopes, filters granted tenant scopes, and rejects errors', async () => {
    const okClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      domain: toFeishuApiOrigin('lark'),
      fetchFn: makeTokenThenFetch((url) => {
        expect(url).toBe('https://open.larksuite.com/open-apis/application/v6/scopes')
        return jsonResponse({
          code: 0,
          data: {
            scopes: [
              { scope_name: 'im:message:send_as_bot', grant_status: 1, scope_type: 'tenant' },
              { scope_name: 'im:message:send_as_bot', grant_status: '1' },
              { scope_name: 'im:message:update', grant_status: '1', scope_type: 'tenant' },
              { scope_name: 'im:message.group_msg', grant_status: 0, scope_type: 'tenant' },
              { scope_name: 'calendar:calendar:read', grant_status: 1, scope_type: 'user' },
            ],
          },
        })
      }),
    })
    expect(await okClient.listGrantedTenantScopes()).toEqual([
      'im:message:send_as_bot',
      'im:message:update',
    ])

    const emptyClient = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 0 })),
    })
    expect(await emptyClient.listGrantedTenantScopes()).toEqual([])

    const httpErr = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({}, 401, 'Unauthorized')),
    })
    await expect(httpErr.listGrantedTenantScopes()).rejects.toThrow(FeishuOutboundError)

    const schemaErr = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ bad: true })),
    })
    await expect(schemaErr.listGrantedTenantScopes()).rejects.toThrow(FeishuOutboundError)

    const codeErr = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 10003 })),
    })
    await expect(codeErr.listGrantedTenantScopes()).rejects.toThrow('unknown error')

    const codeErrMsg = new FeishuOutboundClient({
      appId: 'cli_app',
      appSecret: 'sec_app',
      fetchFn: makeTokenThenFetch(() => jsonResponse({ code: 10003, msg: 'denied' })),
    })
    await expect(codeErrMsg.listGrantedTenantScopes()).rejects.toThrow('denied')
  })

  it('forwards Lark HTTPS origin in probe/pairing and tracks hasVerifiedInbound only for admitted owner p2p DMs', async () => {
    const seenDomains: string[] = []
    let registeredHandlers: Record<string, (data: unknown) => Promise<unknown>> = {}
    const makeClientFactory = () => ({
      createWSClient(config: { readonly domain: string }): FeishuWSClientLike {
        seenDomains.push(config.domain)
        return {
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }
      },
      createEventDispatcher(): FeishuEventDispatcherLike {
        return {
          register(handlers) {
            registeredHandlers = { ...handlers }
            return this
          },
          invoke: async () => undefined,
        }
      },
    })

    const probe = createDesktopImProbe('feishu', 'cli_1', 'sec_1', 't_1', {
      feishu: { clientFactory: makeClientFactory() },
    }, 'lark')
    await probe.start()
    await probe.close()

    const captured: IncomingImMessage[] = []
    const pairing = createDesktopImPairingTransport('feishu', 'cli_1', 'sec_1', (event) => {
      captured.push(event)
    }, {
      feishu: { clientFactory: makeClientFactory() },
    }, 'lark')
    await pairing.start()
    await pairing.close()

    const root = await mkdtemp(join(tmpdir(), 'im-feishu-desktop-qr-'))
    const workspace = join(root, 'ws')
    const stateDir = join(root, 'state')
    try {
      await mkdir(workspace, { recursive: true })
      await chmod(workspace, 0o700)
      const canonicalWorkspace = await realpath(workspace)

      const ctx = new Context()
      const backends = new Map<string, unknown>()
      ctx.provide('storage', {
        backend: {
          register(name: string, backend: unknown) {
            backends.set(name, backend)
            return () => { backends.delete(name) }
          },
          get(name: string) { return backends.get(name) },
        },
      } as never)
      ctx.provide('agents', {} as never)
      ctx.provide('sessions', {} as never)
      ctx.provide('sessionPersistence', {} as never)
      ctx.provide('llm', {} as never)

      const nowMs = Date.now()
      const runtime = await createDesktopImRuntime(ctx, {
        provider: 'feishu',
        feishuDomain: 'lark',
        appId: 'cli_1',
        appSecret: 'sec_1',
        tenantId: 'tenant_1',
        chatId: 'oc_owner',
        senderId: 'ou_owner',
        cwd: canonicalWorkspace,
        modelSelection: { provider: 'mock', model: 'mock-1' },
        stateDirectory: stateDir,
        dispatchIntervalMs: 60_000,
        shutdownTimeoutMs: 1_000,
        maxReconciliationEvents: 10,
        ingress: {
          maxStoredDeliveries: 100,
          maxPendingAdmissions: 10,
          maxPromptBytes: 4096,
          maxReplyBytes: 4096,
          maxEventAgeMs: 300_000,
          maxFutureSkewMs: 30_000,
          maxOutboxAttempts: 1,
        },
      }, vi.fn(), {
        feishu: { clientFactory: makeClientFactory(), referenceTimeMs: nowMs },
      })

      await runtime.start()
      expect(seenDomains).toEqual([
        'https://open.larksuite.com',
        'https://open.larksuite.com',
        'https://open.larksuite.com',
      ])
      expect(runtime.hasVerifiedInbound?.()).toBe(false)

      const receive = registeredHandlers['im.message.receive_v1']
      expect(receive).toBeDefined()

      // Group message is rejected and must NOT mark inboundVerified.
      await receive!({
        event_id: 'evt_group_1',
        app_id: 'cli_1',
        tenant_key: 'tenant_1',
        create_time: String(nowMs),
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_g1',
          chat_id: 'oc_group',
          chat_type: 'group',
          message_type: 'text',
          create_time: String(nowMs),
          content: JSON.stringify({ text: 'hello group' }),
        },
      })
      expect(runtime.hasVerifiedInbound?.()).toBe(false)

      // Valid owner p2p message is admitted and flips hasVerifiedInbound to true.
      await receive!({
        event_id: 'evt_p2p_1',
        app_id: 'cli_1',
        tenant_key: 'tenant_1',
        create_time: String(nowMs),
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_p1',
          chat_id: 'oc_owner',
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(nowMs),
          content: JSON.stringify({ text: 'hello owner' }),
        },
      })
      expect(runtime.hasVerifiedInbound?.()).toBe(true)

      await runtime.close()
      expect(runtime.hasVerifiedInbound?.()).toBe(false)
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

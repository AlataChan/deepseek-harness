import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import Storage from '@deepseek-ai/dsh-storage'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import type { FeishuEventDispatcherLike } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { TOPIC_ROBOT, type DWClientLike, type DingTalkCallbackAck, type DingTalkDownStream } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import DesktopIm, { imSecretRef } from '../src/index.ts'
import type { ImChannel, ImSnapshot } from '../src/schema.ts'

class FixtureModel extends LlmAdapter {
  calls = 0

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Paired IM reply' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Paired IM reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FakeFeishuDispatcher implements FeishuEventDispatcherLike {
  handlers: Record<string, (data: unknown) => Promise<unknown>> = {}

  register(handlers: Record<string, (data: unknown) => Promise<unknown>>): this {
    Object.assign(this.handlers, handlers)
    return this
  }

  invoke(data: unknown): Promise<unknown> {
    const handler = this.handlers['im.message.receive_v1']
    if (!handler) throw new Error('Missing Feishu message handler')
    return handler(data)
  }
}

class FakeFeishuSocket {
  connected = false
  closedCount = 0
  failStart = false

  async start(): Promise<void> {
    if (this.failStart) throw new Error('Authorization: leaked-feishu-startup-token')
    this.connected = true
  }

  close(): void {
    this.connected = false
    this.closedCount += 1
  }

  getConnectionStatus() {
    return { state: this.connected ? ('connected' as const) : ('idle' as const) }
  }
}

class FakeDingTalkSocket implements DWClientLike {
  connected = false
  closedCount = 0
  failStart = false
  failDisconnect = false
  listener: ((frame: DingTalkDownStream) => Promise<DingTalkCallbackAck>) | undefined

  registerCallbackListener(
    _topic: string,
    listener: (frame: DingTalkDownStream) => Promise<DingTalkCallbackAck>,
  ): this {
    this.listener = listener
    return this
  }

  socketCallBackResponse(): void {}

  async connect(): Promise<void> {
    if (this.failStart) throw new Error('ClientSecret: leaked-dingtalk-startup-token')
    this.connected = true
  }

  disconnect(): void {
    if (this.failDisconnect) throw new Error('DingTalk pairing socket disconnect failed')
    this.connected = false
    this.closedCount += 1
  }

  async emitFrame(payload: {
    id: string
    conversationId: string
    conversationType?: '1' | '2'
    senderId: string
    senderCorpId: string
    text: string
    webhookUrl?: string
  }): Promise<DingTalkCallbackAck> {
    if (!this.listener) throw new Error('Missing DingTalk callback listener')
    return this.listener({
      headers: { messageId: payload.id, topic: TOPIC_ROBOT, contentType: 'application/json' },
      data: JSON.stringify({
        conversationId: payload.conversationId,
        conversationType: payload.conversationType ?? '1',
        chatbotUserId: 'ding-bot',
        msgId: payload.id,
        senderId: payload.senderId,
        senderCorpId: payload.senderCorpId,
        sessionWebhook: payload.webhookUrl ?? 'https://oapi.dingtalk.com/robot/sendBySession?session=secret-webhook-token',
        sessionWebhookExpiredTime: Date.now() + 3_600_000,
        createAt: Date.now(),
        msgtype: 'text',
        text: { content: payload.text },
      }),
    })
  }
}

function feishuFrame(payload: {
  id: string
  appId: string
  tenantKey: string
  chatId: string
  senderOpenId: string
  senderType?: 'user' | 'app'
  chatType?: 'p2p' | 'group'
  text: string
  nested?: boolean
}) {
  const sender = {
    sender_type: payload.senderType ?? 'user',
    sender_id: { open_id: payload.senderOpenId, user_id: 'uid_fallback', union_id: 'on_fallback' },
  }
  const message = {
    message_id: `om_${payload.id}`,
    chat_id: payload.chatId,
    chat_type: payload.chatType ?? 'p2p',
    message_type: 'text',
    content: JSON.stringify({ text: payload.text }),
  }
  if (payload.nested) {
    return {
      schema: '2.0',
      header: {
        event_id: payload.id,
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: payload.appId,
        tenant_key: payload.tenantKey,
      },
      event: { sender, message },
    }
  }
  return {
    event_id: payload.id,
    event_type: 'im.message.receive_v1',
    create_time: String(Date.now()),
    app_id: payload.appId,
    tenant_key: payload.tenantKey,
    sender,
    message,
  }
}

async function setupPairingHost(options: { pairingTimeoutMs?: number; failNextStart?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-im-pairing-e2e-')))
  const workspace = join(root, 'workspace')
  await import('node:fs/promises').then(fs => fs.mkdir(workspace, { recursive: true, mode: 0o700 }))
  const ctx = new Context()
  const model = new FixtureModel()
  const outboundSent: string[] = []
  const feishuSockets: FakeFeishuSocket[] = []
  const feishuDispatchers: FakeFeishuDispatcher[] = []
  const dingtalkSockets: FakeDingTalkSocket[] = []
  let failNextStart = options.failNextStart === true

  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(CredentialsLocal, { path: join(root, 'credentials.yaml') })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  ctx.llm.registerAdapter(['fixture'], model)

  const deployment = DesktopIm.Config({
    settingsDirectory: join(root, 'settings'),
    dispatchIntervalMs: 15,
    shutdownTimeoutMs: 5000,
    pairingTimeoutMs: options.pairingTimeoutMs ?? 30_000,
    maxReconciliationEvents: 1000,
    ingress: {
      maxStoredDeliveries: 100,
      maxPendingAdmissions: 10,
      maxPromptBytes: 32768,
      maxReplyBytes: 32768,
      maxEventAgeMs: 300000,
      maxFutureSkewMs: 30000,
      maxOutboxAttempts: 3,
    },
    participantRoom: {
      endpointUrl: '',
      caCertPath: '',
      serverCertSha256: '',
      clientCertPath: '',
      clientKeyPath: '',
      timeoutMs: 10000,
    },
  })

  const service = new DesktopIm(ctx, deployment, {
    transportDependencies: {
      feishu: {
        clientFactory: {
          createWSClient: () => {
            const socket = new FakeFeishuSocket()
            if (failNextStart) {
              socket.failStart = true
              failNextStart = false
            }
            feishuSockets.push(socket)
            return socket
          },
          createEventDispatcher: () => {
            const dispatcher = new FakeFeishuDispatcher()
            feishuDispatchers.push(dispatcher)
            return dispatcher
          },
        },
        fetchFn: async (url, init) => {
          if (String(url).includes('tenant_access_token')) {
            return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 3600 }))
          }
          if (typeof init?.body === 'string') outboundSent.push(init.body)
          return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_reply_1' } }))
        },
      },
      dingtalk: {
        clientFactory: {
          createDWClient: () => {
            const socket = new FakeDingTalkSocket()
            if (failNextStart) {
              socket.failStart = true
              failNextStart = false
            }
            dingtalkSockets.push(socket)
            return socket
          },
        },
        fetchFn: async (_url, init) => {
          if (typeof init?.body === 'string') outboundSent.push(init.body)
          return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }))
        },
      },
    },
  })
  void service

  const rpc = <T = ImSnapshot>(method: string, args: Record<string, unknown> = {}): Promise<T> =>
    ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

  return {
    root,
    workspace,
    ctx,
    model,
    outboundSent,
    feishuSockets,
    feishuDispatchers,
    dingtalkSockets,
    setFailNextStart(value: boolean) { failNextStart = value },
    rpc,
    async dispose() {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('local guided IM pairing through real normalizers and DesktopIm RPC gateway', () => {
  it.each(['feishu', 'dingtalk'] as const)(
    '%s pairs through real transport normalizers, filters invalid frames, enforces server-derived confirmation, and authorizes only the bound tuple after enable',
    async (channel: ImChannel) => {
      const h = await setupPairingHost()
      try {
        const appId = channel === 'feishu' ? 'cli_pair_app' : 'ding_pair_app'
        const secret = `secret-${channel}-value-999`
        const expectedChat = channel === 'feishu' ? 'oc_expected_dm' : 'cid_expected_dm'
        const tenantId = channel === 'feishu' ? 'tenant_feishu_1' : 'corp_ding_1'
        const senderId = channel === 'feishu' ? 'ou_human_1' : 'ding_sender_1'

        // 1. Start pairing WITH optional expectedChatId.
        const started = await h.rpc('beginPairing', {
          channel,
          input: { appId, secret, expectedChatId: expectedChat },
        })
        expect(started.pairing?.status).toBe('listening')
        expect(started.pairing?.expectedChatId).toBe(expectedChat)
        const code = started.pairing?.code ?? ''
        expect(code).toMatch(/^OCTOPUS-[A-Z2-9]{6}-[A-Z2-9]{6}-[A-Z2-9]{6}-[A-Z2-9]{6}$/)
        expect(JSON.stringify(started)).not.toContain(secret)
        expect(h.model.calls).toBe(0)
        expect(h.outboundSent).toHaveLength(0)

        const emit = async (opts: {
          id: string
          appId?: string
          tenantId?: string
          chatId?: string
          senderId?: string
          senderType?: 'user' | 'app'
          group?: boolean
          text: string
          nested?: boolean
        }) => {
          if (channel === 'feishu') {
            const dispatcher = h.feishuDispatchers.at(-1)!
            await dispatcher.invoke(feishuFrame({
              id: opts.id,
              appId: opts.appId ?? appId,
              tenantKey: opts.tenantId ?? tenantId,
              chatId: opts.chatId ?? expectedChat,
              senderOpenId: opts.senderId ?? senderId,
              senderType: opts.senderType ?? 'user',
              chatType: opts.group ? 'group' : 'p2p',
              text: opts.text,
              ...(opts.nested === undefined ? {} : { nested: opts.nested }),
            })).catch(() => undefined)
          } else {
            const socket = h.dingtalkSockets.at(-1)!
            await socket.emitFrame({
              id: opts.id,
              conversationId: opts.chatId ?? expectedChat,
              conversationType: opts.group ? '2' : '1',
              senderId: opts.senderId ?? senderId,
              senderCorpId: opts.tenantId ?? tenantId,
              text: opts.text,
            })
          }
        }

        // 2. Reject group chat, bot sender, mismatched appId, mismatched expectedChatId, ordinary message, and partial code.
        await emit({ id: 'grp-1', group: true, text: code })
        if (channel === 'feishu') {
          await emit({ id: 'bot-1', senderType: 'app', text: code })
          await emit({ id: 'wrong-app-1', appId: 'cli_foreign_app', text: code })
        }
        await emit({ id: 'wrong-chat-1', chatId: 'other-dm-chat', text: code })
        await emit({ id: 'ordinary-1', text: 'please run a local task right now' })
        await emit({ id: 'partial-1', text: `here is ${code}` })

        const stillListening = (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === channel)!
        expect(stillListening.pairing?.status).toBe('listening')
        expect(stillListening.pairing?.detected).toBeNull()
        expect(h.model.calls).toBe(0)
        expect(h.outboundSent).toHaveLength(0)

        // 3. Deliver exact matching private human DM -> single-use match, transient socket closes immediately, zero tasks/replies.
        await emit({ id: 'match-1', text: code, nested: true })
        const matched = (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === channel)!
        expect(matched.pairing).toMatchObject({
          attemptId: started.pairing?.attemptId,
          status: 'matched',
          code: null,
          detected: { appId, tenantId, chatId: expectedChat, senderId },
        })
        expect(JSON.stringify(matched)).not.toContain(secret)
        expect(JSON.stringify(matched)).not.toContain(code)
        expect(JSON.stringify(matched)).not.toContain('secret-webhook-token')
        expect(h.model.calls).toBe(0)
        expect(h.outboundSent).toHaveLength(0)

        await expect.poll(() =>
          channel === 'feishu' ? h.feishuSockets.at(-1)!.closedCount : h.dingtalkSockets.at(-1)!.closedCount,
        ).toBeGreaterThanOrEqual(1)

        // 4. Duplicate / replay DM cannot alter detected identity.
        await emit({ id: 'replay-1', senderId: 'stranger-after-match', text: code })
        const afterReplay = (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === channel)!
        expect(afterReplay.pairing?.detected?.senderId).toBe(senderId)

        // 5. Reject client-supplied identity fields on confirmPairing (strict schema) and mismatched attemptId.
        await expect(h.rpc('confirmPairing', {
          channel,
          input: {
            attemptId: started.pairing!.attemptId,
            cwd: h.workspace,
            provider: 'fixture',
            model: 'fixture-model',
            senderId: 'spoofed-sender',
          },
        })).rejects.toThrow()
        await expect(h.rpc('confirmPairing', {
          channel,
          input: {
            attemptId: '00000000-0000-4000-8000-000000000000',
            cwd: h.workspace,
            provider: 'fixture',
            model: 'fixture-model',
          },
        })).rejects.toThrow('stale')

        // 6. Confirm with workspace/provider/model -> saved OFF, server-derived identity, zero leaks on disk.
        const confirmed = await h.rpc('confirmPairing', {
          channel,
          input: {
            attemptId: started.pairing!.attemptId,
            cwd: h.workspace,
            provider: 'fixture',
            model: 'fixture-model',
          },
        })
        expect(confirmed.enabled).toBe(false)
        expect(confirmed.secretConfigured).toBe(true)
        expect(confirmed.pairing).toBeUndefined()
        expect(confirmed.config).toEqual({
          appId,
          tenantId,
          chatId: expectedChat,
          senderId,
          cwd: h.workspace,
          provider: 'fixture',
          model: 'fixture-model',
        })
        const disk = await readFile(join(h.root, 'settings', `${channel}.json`), 'utf8')
        expect(disk).not.toContain(secret)
        expect(disk).not.toContain(code)
        expect(disk).not.toContain('secret-webhook-token')

        // 7. Explicitly enable the saved binding and verify exact authorization:
        //    mismatching sender/chat/tenant DM produces zero tasks; matching DM runs real Agent & replies.
        const enabled = await h.rpc('setEnabled', { channel, enabled: true })
        expect(enabled.enabled).toBe(true)
        expect(enabled.phase).toBe('connected')

        // Active running channel refuses re-pairing until explicitly disabled.
        await expect(h.rpc('beginPairing', {
          channel,
          input: { appId, secret: '' },
        })).rejects.toThrow('Turn off IM')

        // Mismatching sender on live enabled channel -> zero model calls.
        await emit({ id: 'live-foreign-1', senderId: 'unauthorized-person', text: 'run task' })
        expect(h.model.calls).toBe(0)

        // Replay of the exact qualifying raw pairing event (and a fresh event carrying the reserved pairing code)
        // on the enabled local runtime MUST be retired with zero tasks and zero outbound replies!
        await emit({ id: 'match-1', text: code, nested: true })
        await emit({ id: 'live-pairing-replay-2', text: `  ${code}\n` })
        await new Promise((resolve) => { setTimeout(resolve, 80) })
        expect(h.model.calls).toBe(0)
        expect(h.outboundSent).toHaveLength(0)

        // Matching bound tuple with ordinary authorized text -> executes real task & sends reply!
        await emit({ id: 'live-auth-1', text: 'summarize status' })
        await expect.poll(() => h.model.calls, { timeout: 2000 }).toBe(1)
        await expect.poll(() => h.outboundSent.length, { timeout: 2000 }).toBe(1)
        expect(h.outboundSent[0]).toContain('Paired IM reply')

        // 8. Disable, then verify pairing WITHOUT expectedChatId (absent) and preserving existing config on cancel & startup failure.
        await h.rpc('setEnabled', { channel, enabled: false })
        h.setFailNextStart(true)
        await expect(h.rpc('beginPairing', {
          channel,
          input: { appId, secret: 'unused-failed-secret' },
        })).rejects.toThrow('IM pairing connection failed')
        const afterFail = (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === channel)!
        expect(afterFail.pairing?.status).toBe('failed')
        expect(afterFail.config?.senderId).toBe(senderId)
        expect(JSON.stringify(afterFail)).not.toContain('unused-failed-secret')
        expect(JSON.stringify(afterFail)).not.toContain('leaked-')

        // Pairing without expectedChatId succeeds on any human DM to the app, then cancelling preserves prior config.
        const openChatAttempt = await h.rpc('beginPairing', {
          channel,
          input: { appId, secret: '' },
        })
        expect(openChatAttempt.pairing?.expectedChatId).toBeNull()
        await emit({ id: 'open-chat-match', chatId: 'brand-new-dm-chat', text: openChatAttempt.pairing!.code! })
        const openMatched = (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === channel)!
        expect(openMatched.pairing?.status).toBe('matched')
        expect(openMatched.pairing?.detected?.chatId).toBe('brand-new-dm-chat')

        const cancelled = await h.rpc('cancelPairing', {
          channel,
          attemptId: openChatAttempt.pairing!.attemptId,
        })
        expect(cancelled.pairing?.status).toBe('cancelled')
        expect(cancelled.config?.chatId).toBe(expectedChat)
      } finally {
        await h.dispose()
      }
    },
  )

  it('expires an unmatched pairing challenge deterministically and closes its transient socket on timeout and Host shutdown', async () => {
    const h = await setupPairingHost({ pairingTimeoutMs: 120 })
    try {
      const started = await h.rpc('beginPairing', {
        channel: 'feishu',
        input: { appId: 'cli_timeout_app', secret: 'temp-timeout-secret' },
      })
      expect(started.pairing?.status).toBe('listening')
      await expect.poll(
        async () => (await h.rpc<ImSnapshot[]>('list')).find(row => row.channel === 'feishu')?.pairing?.status,
        { timeout: 1500 },
      ).toBe('expired')
      expect(h.feishuSockets.at(-1)!.closedCount).toBeGreaterThanOrEqual(1)

      // Start another attempt and dispose the Host immediately -> socket must close cleanly.
      const second = await h.rpc('beginPairing', {
        channel: 'dingtalk',
        input: { appId: 'ding_shutdown_app', secret: 'temp-shutdown-secret' },
      })
      expect(second.pairing?.status).toBe('listening')
      const dingSocket = h.dingtalkSockets.at(-1)!
      await h.ctx.fiber.dispose()
      expect(dingSocket.closedCount).toBeGreaterThanOrEqual(1)
    } finally {
      await h.dispose()
    }
  })

  it('resolves exact per-generation credentials through real CredentialsLocal across restart, manual save, same-app reuse, legacy compat, and missing-ref isolation', async () => {
    const h = await setupPairingHost()
    let restartedCtx: Context | undefined
    try {
      const settingsPath = join(h.root, 'settings', 'feishu.json')
      const credentialsPath = join(h.root, 'credentials.yaml')
      // 1. Seed legacy v1 channel secret + legacy feishu.json (no secretRef), then boot fresh Host.
      await h.ctx.credentials.set(imSecretRef('feishu'), 'legacy-feishu-secret')
      await writeFile(settingsPath, JSON.stringify({
        schemaVersion: 1,
        config: {
          appId: 'cli_legacy',
          tenantId: 'tenant_legacy',
          chatId: 'oc_legacy',
          senderId: 'ou_legacy',
          cwd: h.workspace,
          provider: 'fixture',
          model: 'fixture-model',
        },
        enabled: false,
        generation: '550e8400-e29b-41d4-a716-446655440000',
      }) + '\n')
      await h.ctx.fiber.dispose()

      const bootOnSameDisk = async () => {
        const ctx = new Context()
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(Storage)
        await ctx.plugin(JsonlSessionPersistence, { root: join(h.root, 'sessions') })
        await ctx.plugin(AgentLoop)
        await ctx.plugin(CredentialsLocal, { path: credentialsPath })
        await ctx.plugin(TypertRegistry)
        await ctx.plugin(TypertGatewayService)
        ctx.llm.registerAdapter(['fixture'], new FixtureModel())
        const dispatchers: FakeFeishuDispatcher[] = []
        const observedSecrets: string[] = []
        const deployment = DesktopIm.Config({
          settingsDirectory: join(h.root, 'settings'),
          dispatchIntervalMs: 15,
          shutdownTimeoutMs: 2000,
          pairingTimeoutMs: 60_000,
          maxReconciliationEvents: 64,
          ingress: {
            maxStoredDeliveries: 100,
            maxPendingAdmissions: 10,
            maxPromptBytes: 32768,
            maxReplyBytes: 32768,
            maxEventAgeMs: 300_000,
            maxFutureSkewMs: 30_000,
            maxOutboxAttempts: 2,
          },
          participantRoom: {
            endpointUrl: '',
            caCertPath: '',
            serverCertSha256: '',
            clientCertPath: '',
            clientKeyPath: '',
            timeoutMs: 2000,
          },
        })
        new DesktopIm(ctx, deployment, {
          transportDependencies: {
            feishu: {
              clientFactory: {
                createWSClient: (cfg) => {
                  observedSecrets.push(cfg.appSecret)
                  return new FakeFeishuSocket()
                },
                createEventDispatcher: () => {
                  const dispatcher = new FakeFeishuDispatcher()
                  dispatchers.push(dispatcher)
                  return dispatcher
                },
              },
            },
          },
        })
        const rpc = <T = ImSnapshot>(method: string, args: Record<string, unknown> = {}) =>
          ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>
        return { ctx, dispatchers, observedSecrets, rpc }
      }

      const firstBoot = await bootOnSameDisk()
      restartedCtx = firstBoot.ctx
      const legacyRows = await firstBoot.rpc<ImSnapshot[]>('list')
      expect(legacyRows.find(row => row.channel === 'feishu')?.secretConfigured).toBe(true)
      await firstBoot.rpc('test', { channel: 'feishu' })
      expect(firstBoot.observedSecrets.at(-1)).toBe('legacy-feishu-secret')

      // 2. Cross-app guided pairing to App B writes opaque secretRef in feishu.json and keeps legacy secret intact.
      const pairB = await firstBoot.rpc('beginPairing', {
        channel: 'feishu',
        input: { appId: 'cli_app_b', secret: 'secret-app-b' },
      })
      await firstBoot.dispatchers.at(-1)!.invoke(feishuFrame({
        id: 'pair-b-1',
        appId: 'cli_app_b',
        tenantKey: 'tenant_b',
        chatId: 'oc_b',
        senderOpenId: 'ou_b',
        text: pairB.pairing!.code!,
      }))
      const savedB = await firstBoot.rpc('confirmPairing', {
        channel: 'feishu',
        input: {
          attemptId: pairB.pairing!.attemptId,
          cwd: h.workspace,
          provider: 'fixture',
          model: 'fixture-model',
        },
      })
      expect(savedB.config?.appId).toBe('cli_app_b')
      expect(savedB.secretConfigured).toBe(true)
      const diskText = await readFile(settingsPath, 'utf8')
      expect(diskText).not.toContain('secret-app-b')
      const diskJson = JSON.parse(diskText) as { secretRef?: string }
      expect(diskJson.secretRef).toMatch(/^desktop-im\/feishu-/)
      // Legacy credential ref was never overwritten.
      expect((await firstBoot.ctx.credentials.resolve(imSecretRef('feishu')))?.value).toBe('legacy-feishu-secret')

      // 3. Manual save with blank secret + same-app blank-secret pairing + enable + cold restart all resolve App B's exact ref.
      await firstBoot.rpc('save', {
        channel: 'feishu',
        config: savedB.config,
        secret: '',
      })
      const sameAppPair = await firstBoot.rpc('beginPairing', {
        channel: 'feishu',
        input: { appId: 'cli_app_b', secret: '' },
      })
      expect(sameAppPair.pairing?.status).toBe('listening')
      await firstBoot.rpc('cancelPairing', { channel: 'feishu', attemptId: sameAppPair.pairing!.attemptId })
      await firstBoot.rpc('setEnabled', { channel: 'feishu', enabled: true })
      await firstBoot.ctx.fiber.dispose()

      const secondBoot = await bootOnSameDisk()
      restartedCtx = secondBoot.ctx
      const restartedRow = (await secondBoot.rpc<ImSnapshot[]>('list')).find(row => row.channel === 'feishu')!
      expect(restartedRow.config?.appId).toBe('cli_app_b')
      expect(restartedRow.enabled).toBe(true)
      expect(restartedRow.phase).toBe('connected')
      expect(restartedRow.secretConfigured).toBe(true)
      expect(secondBoot.observedSecrets).toEqual(['secret-app-b'])

      // 4. Delete App B's exact record while legacy OCTOPUS_IM_FEISHU_APP_SECRET still exists -> fails closed (no legacy fallback!).
      await secondBoot.rpc('setEnabled', { channel: 'feishu', enabled: false })
      await secondBoot.ctx.credentials.deleteRecord(parseCredentialKey(diskJson.secretRef!))
      const afterDelete = (await secondBoot.rpc<ImSnapshot[]>('list')).find(row => row.channel === 'feishu')!
      expect(afterDelete.secretConfigured).toBe(false)
      await expect(secondBoot.rpc('setEnabled', { channel: 'feishu', enabled: true })).rejects.toThrow('not configured')
      await expect(secondBoot.rpc('test', { channel: 'feishu' })).rejects.toThrow('not configured')
      await expect(secondBoot.rpc('beginPairing', {
        channel: 'feishu',
        input: { appId: 'cli_app_b', secret: '' },
      })).rejects.toThrow('Enter the app secret')
    } finally {
      await restartedCtx?.fiber.dispose().catch(() => undefined)
      await h.dispose()
    }
  })

  it('retains ownership.sqlite when pairing socket teardown fails during Host disposal so a replacement Host cannot start a duplicate transport', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-im-unconfirmed-close-')))
    const settingsDirectory = join(root, 'settings')
    const mountHost = async (failDisconnect: boolean) => {
      const ctx = new Context()
      const dingtalkSockets: FakeDingTalkSocket[] = []
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(CredentialsLocal, { path: join(root, 'credentials.yaml'), watch: false })
      await ctx.plugin(TypertRegistry)
      await ctx.plugin(TypertGatewayService, {})
      const service = new DesktopIm(ctx, DesktopIm.Config({ settingsDirectory }), {
        transportDependencies: {
          dingtalk: {
            clientFactory: {
              createDWClient: () => {
                const socket = new FakeDingTalkSocket()
                socket.failDisconnect = failDisconnect
                dingtalkSockets.push(socket)
                return socket
              },
            },
          },
        },
      })
      return { ctx, service, dingtalkSockets }
    }

    let firstHost: Awaited<ReturnType<typeof mountHost>> | undefined
    let replacementHost: Awaited<ReturnType<typeof mountHost>> | undefined
    try {
      firstHost = await mountHost(true)
      const started = await firstHost.service.beginPairing('dingtalk', {
        appId: 'ding_unconfirmed_app',
        secret: 'secret-unconfirmed-1',
      })
      expect(started.pairing?.status).toBe('listening')
      expect(firstHost.dingtalkSockets).toHaveLength(1)
      expect(firstHost.dingtalkSockets[0]!.connected).toBe(true)

      await firstHost.ctx.fiber.dispose().catch(() => undefined)
      expect(firstHost.dingtalkSockets[0]!.connected).toBe(true)
      expect(firstHost.dingtalkSockets[0]!.closedCount).toBe(0)
      await expect(firstHost.service.list()).rejects.toMatchObject({ code: 'desktopIm/closed' })
      firstHost = undefined

      replacementHost = await mountHost(false)
      await expect(replacementHost.service.list()).rejects.toMatchObject({ code: 'desktopIm/ownership-busy' })
      await expect(replacementHost.service.beginPairing('dingtalk', {
        appId: 'ding_unconfirmed_app',
        secret: 'secret-unconfirmed-1',
      })).rejects.toMatchObject({ code: 'desktopIm/ownership-busy' })
      expect(replacementHost.dingtalkSockets).toHaveLength(0)
    } finally {
      await replacementHost?.ctx.fiber.dispose().catch(() => undefined)
      await firstHost?.ctx.fiber.dispose().catch(() => undefined)
      // Unconfirmed teardown intentionally retains ownership.sqlite until process exit; ignore EBUSY on Windows.
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('releases ownership.sqlite on clean Host disposal so a replacement Host reacquires ownership and pairs normally', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-im-clean-close-')))
    const settingsDirectory = join(root, 'settings')
    const mountHost = async () => {
      const ctx = new Context()
      const dingtalkSockets: FakeDingTalkSocket[] = []
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(CredentialsLocal, { path: join(root, 'credentials.yaml'), watch: false })
      await ctx.plugin(TypertRegistry)
      await ctx.plugin(TypertGatewayService, {})
      const service = new DesktopIm(ctx, DesktopIm.Config({ settingsDirectory }), {
        transportDependencies: {
          dingtalk: {
            clientFactory: {
              createDWClient: () => {
                const socket = new FakeDingTalkSocket()
                dingtalkSockets.push(socket)
                return socket
              },
            },
          },
        },
      })
      return { ctx, service, dingtalkSockets }
    }

    let firstHost: Awaited<ReturnType<typeof mountHost>> | undefined
    let replacementHost: Awaited<ReturnType<typeof mountHost>> | undefined
    try {
      firstHost = await mountHost()
      const firstPair = await firstHost.service.beginPairing('dingtalk', {
        appId: 'ding_clean_app',
        secret: 'secret-clean-1',
      })
      expect(firstPair.pairing?.status).toBe('listening')
      expect(firstHost.dingtalkSockets).toHaveLength(1)
      expect(firstHost.dingtalkSockets[0]!.connected).toBe(true)

      await firstHost.ctx.fiber.dispose()
      expect(firstHost.dingtalkSockets[0]!.connected).toBe(false)
      expect(firstHost.dingtalkSockets[0]!.closedCount).toBe(1)
      firstHost = undefined

      replacementHost = await mountHost()
      await expect(replacementHost.service.list()).resolves.toHaveLength(2)
      const secondPair = await replacementHost.service.beginPairing('dingtalk', {
        appId: 'ding_clean_app',
        secret: 'secret-clean-1',
      })
      expect(secondPair.pairing?.status).toBe('listening')
      expect(replacementHost.dingtalkSockets).toHaveLength(1)
      expect(replacementHost.dingtalkSockets[0]!.connected).toBe(true)

      await replacementHost.ctx.fiber.dispose()
      expect(replacementHost.dingtalkSockets[0]!.connected).toBe(false)
      expect(replacementHost.dingtalkSockets[0]!.closedCount).toBe(1)
      replacementHost = undefined
    } finally {
      await replacementHost?.ctx.fiber.dispose().catch(() => undefined)
      await firstHost?.ctx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  })
})

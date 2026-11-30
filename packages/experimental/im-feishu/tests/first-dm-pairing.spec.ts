/**
 * End-to-end tests for authenticated first-DM self-service pairing and bounded
 * owner/admin access request approval through real `im-runtime` + `im-gateway`
 * (`IngressService` + `FeishuTransport` card callbacks + `TaskAuthority` + `GroupDmRouter`).
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
} from '@deepseek-ai/dsh-experimental-agent-flow'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import * as gatewayPlugin from '../src/gateway-plugin.ts'
import { encodeOperatorBindingKey } from '../src/storage.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import type { FeishuTransportDependencies } from '../src/feishu-transport.ts'
import type { IncomingImMessage } from '../src/types.ts'
import {
  parseAccessRequestCommand,
  parseOwnerAccessDecisionCommand,
  type SelfServicePairingService,
} from '../src/first-dm-pairing.ts'
import { personKey } from '../src/person-identity.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

const APP_ID = 'app-qinghe-pair'
const TENANT_ID = 'org-qinghe-pair'
const TARGET_TENANT_ID = 'tenant-qinghe-pair'
const OPERATOR_ID = 'op-qinghe-pair'
const GROUP_CHAT_ID = 'oc_group_qinghe_pair'
const BOT_OPEN_ID = 'ou_bot_qinghe_pair'
const ALICE_DM_CHAT_ID = 'oc_dm_alice_pair'
const BOB_DM_CHAT_ID = 'oc_dm_bob_pair'
const BOB_OTHER_DM_CHAT_ID = 'oc_dm_bob_pair_alt'
const CHARLIE_DM_CHAT_ID = 'oc_dm_charlie_pair'
const DAVE_DM_CHAT_ID = 'oc_dm_dave_pair'
const EVE_DM_CHAT_ID = 'oc_dm_eve_pair'
const ASSISTANT_ID = 'assistant-qinghe-pair'
const PROJECT_SECRET_TOKEN = 'SECRET_PROJECT_CANARY_98213'

const ALICE = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_alice_owner',
}

const BOB = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_bob_reader',
}

const CHARLIE = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_charlie_outsider',
}

const DAVE = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_dave_outsider',
}

const EVE = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_eve_outsider',
}

interface RecordedTextSend {
  readonly chatId: string
  readonly text: string
  readonly messageId: string
}

interface RecordedCardSend {
  readonly chatId: string
  readonly card: Readonly<Record<string, JsonValue>>
  readonly messageId: string
}

interface PairingHarness {
  readonly ctx: Context
  readonly root: string
  readonly runtimeDir: string
  readonly ingressDir: string
  readonly sourceDir: string
  readonly publishDir: string
  readonly sessionsDir: string
  readonly llmCalls: GenerateOptions[]
  readonly sentTexts: RecordedTextSend[]
  readonly sentCards: RecordedCardSend[]
  readonly verifiedP2pChats: Map<string, string>
  readonly injectCardAction: (raw: unknown) => Promise<unknown>
  readonly pairingService: () => SelfServicePairingService
  readonly dispose: () => Promise<void>
}

class CountingMockLlmAdapter extends LlmAdapter {
  readonly name = 'mock-pair-llm'
  readonly calls: GenerateOptions[] = []

  constructor(private readonly responseText: string) {
    super()
  }

  supportsModel(): boolean {
    return true
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.responseText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.responseText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function prepareFixtureWorkspace(): Promise<{
  readonly root: string
  readonly runtimeDir: string
  readonly ingressDir: string
  readonly sourceDir: string
  readonly publishDir: string
  readonly sessionsDir: string
  readonly analysisJson: string
}> {
  const rawRoot = await mkdtemp(join(tmpdir(), 'dsh-first-dm-pair-'))
  const root = await realpath(rawRoot)
  tempDirs.push(root)
  const runtimeDir = join(root, 'runtime-state')
  const ingressDir = join(root, 'ingress-state')
  const sourceDir = join(root, 'project-source')
  const publishDir = join(root, 'project-publish')
  const sessionsDir = join(root, 'sessions')
  await Promise.all([
    mkdir(runtimeDir, { recursive: true, mode: 0o700 }),
    mkdir(ingressDir, { recursive: true, mode: 0o700 }),
    mkdir(sourceDir, { recursive: true }),
    mkdir(publishDir, { recursive: true }),
    mkdir(sessionsDir, { recursive: true }),
  ])
  await chmod(runtimeDir, 0o700)
  await chmod(ingressDir, 0o700)
  const guidelines = `# 清河项目制度\n内部项目编号：${PROJECT_SECRET_TOKEN}\n须提交完整项目申报书与预算明细。\n`
  const report = `# 项目进展\n已备齐项目申报书与预算明细表。\n内部标记：${PROJECT_SECRET_TOKEN}\n`
  await writeFile(join(sourceDir, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(sourceDir, 'report.md'), report, 'utf8')
  const guidelinesSha = createHash('sha256').update(guidelines).digest('hex')
  const reportSha = createHash('sha256').update(report).digest('hex')
  const analysisJson = JSON.stringify({
    summary: `PRIVATE_PAIRING_FLOW_SUMMARY(${PROJECT_SECRET_TOKEN})：申报材料核对完成。`,
    items: [
      {
        id: 'C-1',
        requirement: '须提交完整项目申报书与预算明细',
        status: 'present',
        notes: '仅私聊可见的详细核对结论',
        citations: [
          { path: 'guidelines.md', quote: '须提交完整项目申报书与预算明细。', sha256: guidelinesSha },
          { path: 'report.md', quote: '已备齐项目申报书与预算明细表。', sha256: reportSha },
        ],
      },
    ],
    missingMaterials: [],
  })
  return { root, runtimeDir, ingressDir, sourceDir, publishDir, sessionsDir, analysisJson }
}

async function bootSingleDaemon(
  dirs: Awaited<ReturnType<typeof prepareFixtureWorkspace>>,
  options: {
    readonly operatorIds?: readonly string[]
    readonly accessRequestTtlMs?: number
    readonly selfServicePairing?: boolean
    readonly verifiedP2pChats?: Map<string, string>
    readonly publishInitialSnapshot?: boolean
  } = {},
): Promise<PairingHarness> {
  const ctx = new Context()
  const llmAdapter = new CountingMockLlmAdapter(dirs.analysisJson)
  const sentTexts: RecordedTextSend[] = []
  const sentCards: RecordedCardSend[] = []
  const verifiedP2pChats = options.verifiedP2pChats ?? new Map<string, string>([
    [ALICE_DM_CHAT_ID, ALICE.value],
    [BOB_DM_CHAT_ID, BOB.value],
    [BOB_OTHER_DM_CHAT_ID, BOB.value],
    [CHARLIE_DM_CHAT_ID, CHARLIE.value],
    [DAVE_DM_CHAT_ID, DAVE.value],
    [EVE_DM_CHAT_ID, EVE.value],
  ])
  let cardHandler: ((data: unknown) => Promise<unknown>) | undefined
  let msgSeq = 0

  const feishuDeps: FeishuTransportDependencies = {
    clientFactory: {
      createWSClient: () => ({
        start: async ({ eventDispatcher }) => {
          const dispatcher = eventDispatcher as { __handlers?: Record<string, (data: unknown) => Promise<unknown>> }
          cardHandler = dispatcher.__handlers?.['card.action.trigger']
        },
        close: () => undefined,
        getConnectionStatus: () => ({ state: 'connected' }),
      }),
      createEventDispatcher: () => {
        const handlersMap: Record<string, (data: unknown) => Promise<unknown>> = {}
        const dispatcher = {
          __handlers: handlersMap,
          register(handlers: Record<string, (data: unknown) => Promise<unknown>>) {
            Object.assign(handlersMap, handlers)
            return dispatcher
          },
          invoke: async () => undefined,
        }
        return dispatcher
      },
    },
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-mock', expire: 7200 }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/') && url.includes('/members')) {
        const chatMatch = /\/im\/v1\/chats\/([^/?]+)\/members/.exec(url)
        const chatId = chatMatch?.[1] ? decodeURIComponent(chatMatch[1]) : ''
        if (chatId === GROUP_CHAT_ID) {
          return new Response(JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              items: [
                { member_id: ALICE.value, member_id_type: 'open_id', tenant_key: TENANT_ID },
                { member_id: BOB.value, member_id_type: 'open_id', tenant_key: TENANT_ID },
                { member_id: CHARLIE.value, member_id_type: 'open_id', tenant_key: TENANT_ID },
                { member_id: DAVE.value, member_id_type: 'open_id', tenant_key: TENANT_ID },
                { member_id: EVE.value, member_id_type: 'open_id', tenant_key: TENANT_ID },
              ],
              has_more: false,
              member_total: 5,
            },
          }), { status: 200 })
        }
        const memberId = verifiedP2pChats.get(chatId)
        if (memberId !== undefined) {
          return new Response(JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              items: [{ member_id: memberId, member_id_type: 'open_id', tenant_key: TENANT_ID }],
              has_more: false,
              member_total: 1,
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { items: [], has_more: false, member_total: 0 } }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/')) {
        const chatMatch = /\/im\/v1\/chats\/([^/?]+)/.exec(url)
        const chatId = chatMatch?.[1] ? decodeURIComponent(chatMatch[1]) : ''
        if (verifiedP2pChats.has(chatId)) {
          return new Response(JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { chat_mode: 'p2p', tenant_key: TENANT_ID },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { chat_mode: 'group', tenant_key: TENANT_ID },
        }), { status: 200 })
      }
      if (url.includes('/im/v1/messages')) {
        msgSeq += 1
        const messageId = `om_mock_${msgSeq}`
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const parsed = JSON.parse(rawBody) as {
          receive_id?: string
          msg_type?: string
          content?: string
        }
        if (parsed.msg_type === 'interactive' && parsed.content !== undefined) {
          sentCards.push({
            chatId: parsed.receive_id ?? '',
            card: JSON.parse(parsed.content) as Readonly<Record<string, JsonValue>>,
            messageId,
          })
        } else if (parsed.content !== undefined) {
          const content = JSON.parse(parsed.content) as { text?: string }
          sentTexts.push({
            chatId: parsed.receive_id ?? '',
            text: content.text ?? '',
            messageId,
          })
        }
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 404, msg: `unhandled url ${url}` }), { status: 404 })
    },
  }

  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: dirs.sessionsDir, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  ctx.llm.registerAdapter(['fixture'], llmAdapter)
  const assistantConversations = new Map<string, string>()
  ctx.provide('assistants' as string, {
    getProfile: async (id: string) => (id === ASSISTANT_ID ? { id, name: 'Qinghe' } : undefined),
    getConversationBySession: async (sessionId: string) => (
      assistantConversations.get(sessionId) !== undefined ? { sessionId } : undefined
    ),
    createConversation: async (profileId: string, sessionId: string) => {
      assistantConversations.set(sessionId, profileId)
    },
  } as never)

  const operatorIds = options.operatorIds ?? [OPERATOR_ID]
  const primaryOperator = operatorIds[0] ?? OPERATOR_ID

  await ctx.plugin(runtimePlugin, {
    tenantId: TARGET_TENANT_ID,
    operatorIds: [...operatorIds],
    stateDirectory: dirs.runtimeDir,
    cwd: dirs.root,
    inProcess: true,
    shutdownTimeoutMs: 5000,
    modelSelection: { provider: 'fixture', model: 'fixture' },
    assistant: {
      assistantId: ASSISTANT_ID,
      chatId: ALICE_DM_CHAT_ID,
      projectCode: 'qinghe',
      person: ALICE,
    },
    project: {
      projectCode: 'qinghe',
      sourcePath: dirs.sourceDir,
      publishRoot: dirs.publishDir,
      owners: [ALICE],
      readers: [BOB],
      guidelinesFile: 'guidelines.md',
    },
    checklistFlow: {
      enabled: true,
      executor: 'agent',
    },
    groupToDm: {
      enabled: true,
      groupChatId: GROUP_CHAT_ID,
      target: {
        kind: 'flow',
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
      },
      privateBindings: [
        {
          person: ALICE,
          dmChatId: ALICE_DM_CHAT_ID,
        },
      ],
      unpairedPolicy: 'pairing_guidance',
      groupStatusNotice: true,
      selfServicePairing: options.selfServicePairing ?? true,
      accessRequestTtlMs: options.accessRequestTtlMs ?? 86_400_000,
    },
  })

  const shouldRefresh = options.publishInitialSnapshot ?? true
  if (shouldRefresh) {
    const refreshAck = await ctx.imRuntime.handleRouteCommand({
      id: randomUUID(),
      type: 'route_command',
      deliveryKey: encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: ALICE_DM_CHAT_ID,
        chatType: 'p2p',
        senderId: ALICE.value,
        senderIds: { open_id: ALICE.value },
        eventId: `evt_refresh_${randomUUID()}`,
      }),
      requestId: randomUUID(),
      operatorId: primaryOperator,
      command: 'refresh',
    })
    expect(refreshAck.status).toBe('completed')
  }

  ctx.provide('appExit', () => undefined)
  ctx.provide('appReady', { onReady: () => () => undefined })
  ctx.provide('imGatewayExternalFixture', { feishu: feishuDeps })

  await ctx.plugin(gatewayPlugin, {
    gatewayId: 'gw-pair-test',
    targetTenantId: TARGET_TENANT_ID,
    ingressStateDirectory: dirs.ingressDir,
    dispatchIntervalMs: 50,
    shutdownTimeoutMs: 5000,
    operatorBindingsJson: JSON.stringify([
      {
        bindingKey: encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, ALICE_DM_CHAT_ID, ALICE.value),
        operatorId: primaryOperator,
        targetTenantId: TARGET_TENANT_ID,
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: ALICE_DM_CHAT_ID,
        senderId: ALICE.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        authorizedAt: '2026-11-29T00:00:00.000Z',
        revokedAt: null,
      },
    ]),
    channel: {
      kind: 'feishu',
      appId: APP_ID,
      appSecret: 'mock-secret-not-for-output',
      projectGroup: {
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: GROUP_CHAT_ID,
        botOpenId: BOT_OPEN_ID,
        operatorId: primaryOperator,
        targetTenantId: TARGET_TENANT_ID,
        memberIdType: 'open_id',
      },
    },
  })

  return {
    ctx,
    root: dirs.root,
    runtimeDir: dirs.runtimeDir,
    ingressDir: dirs.ingressDir,
    sourceDir: dirs.sourceDir,
    publishDir: dirs.publishDir,
    sessionsDir: dirs.sessionsDir,
    llmCalls: llmAdapter.calls,
    sentTexts,
    sentCards,
    verifiedP2pChats,
    injectCardAction: async (raw) => {
      if (!cardHandler) throw new Error('Card handler not registered')
      return cardHandler(raw)
    },
    pairingService: () => {
      const svc = ctx.imRuntime.getSelfServicePairing()
      if (!svc) throw new Error('SelfServicePairingService is not mounted')
      return svc
    },
    dispose: async () => {
      await ctx.fiber.dispose()
    },
  }
}

function makeDmEvent(params: {
  readonly senderId: string
  readonly chatId: string
  readonly text: string
  readonly eventId?: string
  readonly appId?: string
  readonly tenantId?: string
  readonly createTime?: number
}): IncomingImMessage {
  return {
    provider: 'feishu',
    appId: params.appId ?? APP_ID,
    tenantId: params.tenantId ?? TENANT_ID,
    chatId: params.chatId,
    chatType: 'p2p',
    senderId: params.senderId,
    senderFamily: 'open_id',
    senderIds: { open_id: params.senderId },
    eventId: params.eventId ?? `evt_dm_${randomUUID()}`,
    messageId: `om_in_dm_${randomUUID()}`,
    text: params.text,
    createTime: params.createTime ?? Date.now(),
  }
}

function makeGroupMentionEvent(params: {
  readonly senderId: string
  readonly text: string
  readonly eventId?: string
}): IncomingImMessage {
  return {
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId: GROUP_CHAT_ID,
    chatType: 'group',
    senderId: params.senderId,
    senderFamily: 'open_id',
    senderIds: { open_id: params.senderId },
    eventId: params.eventId ?? `evt_grp_${randomUUID()}`,
    messageId: `om_in_grp_${randomUUID()}`,
    text: `@_user_1 ${params.text}`,
    mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID, name: '小绿鲸' }],
    createTime: Date.now(),
  }
}

function makeCardCallbackRaw(params: {
  readonly openId: string
  readonly chatId: string
  readonly requestId: string
  readonly decision: 'approve' | 'deny'
  readonly appId?: string
  readonly tenantKey?: string
}): unknown {
  return {
    header: {
      app_id: params.appId ?? APP_ID,
      tenant_key: params.tenantKey ?? TENANT_ID,
      token: 'tok-card-callback',
    },
    event: {
      operator: {
        open_id: params.openId,
        tenant_key: params.tenantKey ?? TENANT_ID,
      },
      context: {
        open_chat_id: params.chatId,
        open_message_id: `om_card_${randomUUID()}`,
      },
      action: {
        tag: 'button',
        value: {
          kind: 'access_request',
          requestId: params.requestId,
          decision: params.decision,
        },
      },
    },
  }
}

async function pumpUntilIdle(harness: PairingHarness, maxRounds = 12): Promise<void> {
  for (let i = 0; i < maxRounds; i += 1) {
    await harness.ctx.imIngress.dispatchPending()
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('command parsers', () => {
  it('parses bounded access-request and owner decision commands strictly', () => {
    expect(parseAccessRequestCommand('申请访问')).toBe(true)
    expect(parseAccessRequestCommand('  申请权限！ ')).toBe(true)
    expect(parseAccessRequestCommand('/request-access')).toBe(true)
    expect(parseAccessRequestCommand('你好，我想申请访问一下项目')).toBe(false)

    expect(parseOwnerAccessDecisionCommand('审批通过 ar_1234abcd')).toEqual({
      decision: 'approve',
      requestId: 'ar_1234abcd',
    })
    expect(parseOwnerAccessDecisionCommand('审批拒绝 ar_1234abcd')).toEqual({
      decision: 'deny',
      requestId: 'ar_1234abcd',
    })
    expect(parseOwnerAccessDecisionCommand('/approve-access ar_9999')).toEqual({
      decision: 'approve',
      requestId: 'ar_9999',
    })
    expect(parseOwnerAccessDecisionCommand('/deny-access ar_9999')).toEqual({
      decision: 'deny',
      requestId: 'ar_9999',
    })
    expect(parseOwnerAccessDecisionCommand('请帮我审批通过')).toBeUndefined()
  })
})

describe('first-DM self-service pairing and owner access approval', () => {
  it('keeps existing manually paired users working while pairing granted readers on first DM without running the model, and reuses the binding across group tasks and restarts', async () => {
    const dirs = await prepareFixtureWorkspace()
    const h1 = await bootSingleDaemon(dirs)
    try {
      // 1. Existing manually paired owner (Alice) still runs group @mention -> private DM normally.
      await h1.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: ALICE.value,
        text: '请核对清河项目材料',
      }))
      await pumpUntilIdle(h1)
      expect(h1.sentTexts.some(m => m.chatId === ALICE_DM_CHAT_ID)).toBe(true)
      const llmAfterAlice = h1.llmCalls.length
      expect(llmAfterAlice).toBeGreaterThan(0)

      // 2. Granted reader Bob has NO pre-configured operator binding or GroupDmRouter row.
      // First DM pairs ONLY — zero additional model calls!
      const bobFirstEventId = 'evt_bob_first_dm_1'
      const pairAck = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '你好，绑定一下私聊',
        eventId: bobFirstEventId,
      }))
      expect(pairAck.duplicate).toBe(false)
      await pumpUntilIdle(h1)
      expect(h1.llmCalls.length).toBe(llmAfterAlice)
      const bobConfirm = h1.sentTexts.filter(m => m.chatId === BOB_DM_CHAT_ID)
      expect(bobConfirm).toHaveLength(1)
      expect(bobConfirm[0]?.text).toContain('自动配对')
      expect(bobConfirm[0]?.text).toContain('未触发模型执行')

      // Replaying the exact same first-DM event is a duplicate no-op (no double reply, no model call).
      const replayAck = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '你好，绑定一下私聊',
        eventId: bobFirstEventId,
      }))
      expect(replayAck.duplicate).toBe(true)
      expect(h1.sentTexts.filter(m => m.chatId === BOB_DM_CHAT_ID)).toHaveLength(1)
      expect(h1.llmCalls.length).toBe(llmAfterAlice)

      // 3. Different-chat non-overwrite: Bob messaging from another verified 1:1 DM does NOT overwrite active pairing.
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_OTHER_DM_CHAT_ID,
        text: '换个会话试试',
      }))
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.dmChatId).toBe(BOB_DM_CHAT_ID)
      expect(h1.sentTexts.some(m => m.chatId === BOB_OTHER_DM_CHAT_ID && m.text.includes('不会覆盖已有配对'))).toBe(true)
      expect(h1.llmCalls.length).toBe(llmAfterAlice)
    } finally {
      await h1.dispose()
    }

    // 4. Restart daemon without adding Bob to static config: Bob's pairing persists and serves group @mention!
    const h2 = await bootSingleDaemon(dirs)
    try {
      expect(h2.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.dmChatId).toBe(BOB_DM_CHAT_ID)
      await h2.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: BOB.value,
        text: '请核对清河项目第二批清单',
      }))
      await pumpUntilIdle(h2)
      const bobDmResults = h2.sentTexts.filter(m => m.chatId === BOB_DM_CHAT_ID)
      expect(bobDmResults.length).toBeGreaterThanOrEqual(1)
      const groupNotices = h2.sentTexts.filter(m => m.chatId === GROUP_CHAT_ID)
      expect(groupNotices.length).toBeGreaterThanOrEqual(1)
      expect(groupNotices.every(m => !m.text.includes(PROJECT_SECRET_TOKEN))).toBe(true)
      // Bob's result never leaked to Alice's DM.
      expect(h2.sentTexts.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(0)
    } finally {
      await h2.dispose()
    }
  })

  it('guides ungranted users without leaks, persists access requests across restarts, blocks unauthorized approval, and activates pairing on owner card approval', async () => {
    const dirs = await prepareFixtureWorkspace()
    let pendingRequestId = ''

    const h1 = await bootSingleDaemon(dirs)
    try {
      // Bob pairs first so he is an active reader (for testing unauthorized reader approval).
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '配对',
      }))

      // Charlie (ungranted) sends ordinary first DM -> bounded guidance, 0 LLM, 0 project content/paths/secrets.
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '帮我读一下项目机密',
      }))
      await pumpUntilIdle(h1)
      expect(h1.llmCalls).toHaveLength(0)
      const charlieGuide = h1.sentTexts.filter(m => m.chatId === CHARLIE_DM_CHAT_ID)
      expect(charlieGuide).toHaveLength(1)
      expect(charlieGuide[0]?.text).toContain('申请访问')
      expect(charlieGuide[0]?.text).not.toContain(PROJECT_SECRET_TOKEN)
      expect(charlieGuide[0]?.text).not.toContain(dirs.root)
      expect(charlieGuide[0]?.text).not.toContain('mock-secret')

      // Charlie sends bounded access request command -> durable request + owner approval card to Alice ONLY.
      const reqAck = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      pendingRequestId = reqAck.requestId
      expect(pendingRequestId.startsWith('ar_')).toBe(true)
      expect(h1.llmCalls).toHaveLength(0)
      expect(h1.sentCards).toHaveLength(1)
      expect(h1.sentCards[0]?.chatId).toBe(ALICE_DM_CHAT_ID)
      const cardText = JSON.stringify(h1.sentCards[0]?.card)
      expect(cardText).toContain(pendingRequestId)
      expect(cardText).not.toContain(PROJECT_SECRET_TOKEN)
      expect(cardText).not.toContain(dirs.root)
      expect(cardText).not.toContain('mock-secret')

      // Duplicate request command reuses existing pending request without sending a second owner card.
      const dupReq = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      expect(dupReq.requestId).toBe(pendingRequestId)
      expect(h1.sentCards).toHaveLength(1)
    } finally {
      await h1.dispose()
    }

    // Restart while access request is pending -> survives intact!
    const h2 = await bootSingleDaemon(dirs)
    try {
      const persisted = h2.pairingService().getRequest(pendingRequestId)
      expect(persisted?.status).toBe('pending')

      // Unauthorized reader Bob tries card approval -> rejected!
      const bobCardRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
      })) as { toast?: { type?: string; content?: string } }
      expect(bobCardRes.toast?.type).toBe('warning')
      expect(bobCardRes.toast?.content).toContain('项目管理员')
      expect(h2.pairingService().getRequest(pendingRequestId)?.status).toBe('pending')

      // Unauthorized reader Bob tries DM text command approval -> rejected, 0 LLM calls!
      await h2.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: `审批通过 ${pendingRequestId}`,
      }))
      expect(h2.pairingService().getRequest(pendingRequestId)?.status).toBe('pending')
      expect(h2.llmCalls).toHaveLength(0)

      // Requester Charlie tries self-approval via card -> rejected!
      const charlieSelfRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
      })) as { toast?: { type?: string } }
      expect(charlieSelfRes.toast?.type).toBe('warning')
      expect(h2.pairingService().getRequest(pendingRequestId)?.status).toBe('pending')

      // Owner Alice card callback from a GROUP chat -> rejected!
      const groupCardRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: GROUP_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
      })) as { toast?: { type?: string } }
      expect(groupCardRes.toast?.type).toBe('warning')
      expect(h2.pairingService().getRequest(pendingRequestId)?.status).toBe('pending')

      // Forged tenant card callback -> rejected!
      const wrongTenantRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
        tenantKey: 'org-forged-other',
      })) as { toast?: { type?: string } }
      expect(wrongTenantRes.toast?.type).toBe('warning')
      expect(h2.pairingService().getRequest(pendingRequestId)?.status).toBe('pending')

      // Authorized owner Alice approves via interactive card in her verified 1:1 DM!
      const approveRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
      })) as { toast?: { type?: string; content?: string }; card?: { data?: unknown } }
      expect(approveRes.toast?.type).toBe('info')
      expect(approveRes.card?.data).toBeDefined()
      const approved = h2.pairingService().getRequest(pendingRequestId)
      expect(approved?.status).toBe('approved')
      expect(approved?.decidedByPersonKey).toBe(personKey(ALICE))
      expect(approved?.decisionChannel).toBe('card')
      expect(h2.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('已获项目管理员通过'))).toBe(true)

      // Idempotent repeat click by Alice does not duplicate notifications or re-run approval.
      const charlieCountBefore = h2.sentTexts.filter(m => m.chatId === CHARLIE_DM_CHAT_ID).length
      const repeatRes = await h2.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: pendingRequestId,
        decision: 'approve',
      })) as { toast?: { type?: string; content?: string } }
      expect(repeatRes.toast?.type).toBe('info')
      expect(repeatRes.toast?.content).toContain('无需重复处理')
      expect(h2.sentTexts.filter(m => m.chatId === CHARLIE_DM_CHAT_ID)).toHaveLength(charlieCountBefore)

      // Charlie now sends a group @mention -> executes and delivers ONLY to Charlie's verified 1:1 DM!
      const bobCountBefore = h2.sentTexts.filter(m => m.chatId === BOB_DM_CHAT_ID).length
      const aliceCountBefore = h2.sentTexts.filter(m => m.chatId === ALICE_DM_CHAT_ID).length
      await h2.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value,
        text: '请核对清河项目材料',
      }))
      await pumpUntilIdle(h2)
      expect(h2.llmCalls.length).toBeGreaterThan(0)
      const charlieAfterGroup = h2.sentTexts.filter(m => m.chatId === CHARLIE_DM_CHAT_ID)
      expect(charlieAfterGroup.length).toBeGreaterThan(charlieCountBefore)
      expect(charlieAfterGroup.some(m => m.text.includes('PRIVATE_PAIRING_FLOW_SUMMARY'))).toBe(true)
      expect(h2.sentTexts.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(aliceCountBefore)
      expect(h2.sentTexts.filter(m => m.chatId === BOB_DM_CHAT_ID)).toHaveLength(bobCountBefore)
    } finally {
      await h2.dispose()
    }
  })

  it('supports owner DM text denial and approval fallback without executing the model', async () => {
    const dirs = await prepareFixtureWorkspace()
    const h = await bootSingleDaemon(dirs)
    try {
      // Dave requests access -> owner Alice denies via DM text command.
      const daveReq = await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        text: `审批拒绝 ${daveReq.requestId}`,
      }))
      await pumpUntilIdle(h)
      expect(h.llmCalls).toHaveLength(0)
      const daveRecord = h.pairingService().getRequest(daveReq.requestId)
      expect(daveRecord?.status).toBe('denied')
      expect(daveRecord?.decisionChannel).toBe('dm_command')
      expect(h.ctx.imRuntime.getGroupDmRouter()?.getBinding(DAVE)).toBeUndefined()
      expect(h.sentTexts.some(m => m.chatId === DAVE_DM_CHAT_ID && m.text.includes('未获通过'))).toBe(true)

      // Eve requests access -> owner Alice approves via DM text command.
      const eveReq = await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: EVE.value,
        chatId: EVE_DM_CHAT_ID,
        text: '/request-access',
      }))
      await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        text: `审批通过 ${eveReq.requestId}`,
      }))
      await pumpUntilIdle(h)
      expect(h.llmCalls).toHaveLength(0)
      const eveRecord = h.pairingService().getRequest(eveReq.requestId)
      expect(eveRecord?.status).toBe('approved')
      expect(eveRecord?.decisionChannel).toBe('dm_command')
      expect(h.ctx.imRuntime.getGroupDmRouter()?.getBinding(EVE)?.dmChatId).toBe(EVE_DM_CHAT_ID)
    } finally {
      await h.dispose()
    }
  })

  it('never silently reactivates a revoked pairing on new DM, replay, config boot, or operator change', async () => {
    const dirs = await prepareFixtureWorkspace()
    const bobFirstEventId = 'evt_bob_initial_pair'
    const bobBindingKey = encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, BOB_DM_CHAT_ID, BOB.value)

    const h1 = await bootSingleDaemon(dirs)
    try {
      // Bob pairs on first DM.
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '首次配对',
        eventId: bobFirstEventId,
      }))
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('active')

      // Admin revokes Bob's pairing through IngressService.revokeBinding (syncs GroupDmRouter too).
      await h1.ctx.imIngress.revokeBinding(bobBindingKey)
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')

      // New DM from Bob on the same chat -> refused, zero reactivation, zero model calls.
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '再发一条试试重新配对',
      }))
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')
      expect(h1.llmCalls).toHaveLength(0)

      // Replay of Bob's initial first-DM event -> deduped no-op, zero reactivation!
      const replay = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '首次配对',
        eventId: bobFirstEventId,
      }))
      expect(replay.duplicate).toBe(true)
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')

      // New DM from Bob on a DIFFERENT verified 1:1 DM chat -> STILL refused, zero reactivation!
      await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_OTHER_DM_CHAT_ID,
        text: '换个私聊绕过撤销',
      }))
      expect(h1.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')
      expect(h1.llmCalls).toHaveLength(0)
    } finally {
      await h1.dispose()
    }

    // Restart with operator change (config boot + rotated operatorIds) -> MUST STAY REVOKED!
    const h2 = await bootSingleDaemon(dirs, {
      operatorIds: ['op-qinghe-rotated', OPERATOR_ID],
    })
    try {
      expect(h2.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')
      await h2.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '重启换操作员后再发私聊',
      }))
      await pumpUntilIdle(h2)
      expect(h2.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)?.status).toBe('revoked')
      expect(h2.llmCalls).toHaveLength(0)
    } finally {
      await h2.dispose()
    }
  })

  it('rejects expired, future-skewed, cross-tenant, group-shaped, and TTL-expired access requests without model execution', async () => {
    const dirs = await prepareFixtureWorkspace()
    const h = await bootSingleDaemon(dirs, { accessRequestTtlMs: 40 })
    try {
      // Stale / expired inbound DM rejected before pairing.
      await expect(h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '过期事件',
        createTime: Date.now() - 10 * 60 * 1000,
      }))).rejects.toThrow('Message outside admission time window')

      // Future-skewed inbound DM rejected before pairing.
      await expect(h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '未来事件',
        createTime: Date.now() + 10 * 60 * 1000,
      }))).rejects.toThrow('Message outside admission time window')

      // Cross-tenant / wrong-app unbound DM rejected cleanly (not handled by pairing).
      await expect(h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '跨租户伪造',
        tenantId: 'org-other-tenant',
      }))).rejects.toThrow('No active operator binding for this message')

      // Forged group chat masquerading as p2p (not in verifiedP2pChats -> chat_mode: 'group') fails closed!
      await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: 'oc_forged_group_as_p2p',
        text: '假装私聊的群',
      }))
      expect(h.ctx.imRuntime.getGroupDmRouter()?.getBinding(BOB)).toBeUndefined()

      // Expired pending access request cannot be approved after TTL elapses.
      const req = await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      await new Promise(resolve => setTimeout(resolve, 80))
      const expiredCardRes = await h.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: req.requestId,
        decision: 'approve',
      })) as { toast?: { type?: string; content?: string } }
      expect(expiredCardRes.toast?.type).toBe('warning')
      expect(expiredCardRes.toast?.content).toContain('已过期')
      expect(h.pairingService().getRequest(req.requestId)?.status).toBe('expired')
      expect(h.ctx.imRuntime.getGroupDmRouter()?.getBinding(CHARLIE)).toBeUndefined()
      expect(h.llmCalls).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })
})

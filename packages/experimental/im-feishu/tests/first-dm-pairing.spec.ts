/**
 * End-to-end tests for authenticated first-DM self-service pairing and bounded
 * owner/admin access request approval through real `im-runtime` + `im-gateway`
 * (`IngressService` + `FeishuTransport` card callbacks + `TaskAuthority` + `GroupDmRouter`).
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  type FirstDmPairingGatewayDeps,
  type SelfServicePairingService,
} from '../src/first-dm-pairing.ts'
import type { DispatchTarget } from '../src/dispatch-target.ts'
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
    readonly projectCode?: string
    readonly groupChatId?: string
    readonly target?: DispatchTarget
    readonly owners?: readonly (typeof ALICE)[]
    readonly extraOperatorBindings?: readonly Record<string, unknown>[]
    readonly beforeVerifyPrivateDm?: (chatId: string) => Promise<void>
    readonly onPairingApprovalStep?: FirstDmPairingGatewayDeps['onApprovalStepPersisted']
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
        if (options.beforeVerifyPrivateDm !== undefined) {
          await options.beforeVerifyPrivateDm(chatId)
        }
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

  const projectCode = options.projectCode ?? 'qinghe'
  const groupChatId = options.groupChatId ?? GROUP_CHAT_ID
  const target: DispatchTarget = options.target ?? {
    kind: 'flow',
    workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
    workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
  }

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
      projectCode,
      person: ALICE,
    },
    project: {
      projectCode,
      sourcePath: dirs.sourceDir,
      publishRoot: dirs.publishDir,
      owners: [...(options.owners ?? [ALICE])],
      readers: [BOB],
      guidelinesFile: 'guidelines.md',
    },
    checklistFlow: {
      enabled: true,
      executor: 'agent',
    },
    groupToDm: {
      enabled: true,
      groupChatId,
      target,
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
  ctx.provide('imGatewayExternalFixture', {
    feishu: feishuDeps,
    ...(options.onPairingApprovalStep !== undefined ? { onPairingApprovalStep: options.onPairingApprovalStep } : {}),
  })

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
      ...(options.extraOperatorBindings ?? []),
    ]),
    channel: {
      kind: 'feishu',
      appId: APP_ID,
      appSecret: 'mock-secret-not-for-output',
      projectGroup: {
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: groupChatId,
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

function listNonTerminalDeliveries(ingressDir: string): Array<{
  readonly deliveryKey: string
  readonly status: string
  readonly outboxStatus: string
}> {
  const db = new DatabaseSync(join(ingressDir, 'ingress.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT value FROM "u_im_ingress_deliveries"').all() as Array<{ value: string }>
    return rows
      .map(row => JSON.parse(row.value) as {
        readonly deliveryKey: string
        readonly status: string
        readonly outboxStatus: string
      })
      .filter(record => (
        record.status === 'received'
        || record.status === 'in_flight'
        || record.status === 'unknown'
        || (record.status === 'completed' && (record.outboxStatus === 'pending' || record.outboxStatus === 'in_flight'))
      ))
  } finally {
    db.close()
  }
}

async function pumpUntilIdle(
  harness: PairingHarness,
  options: {
    readonly until?: (() => boolean) | undefined
    readonly label?: string | undefined
    readonly timeoutMs?: number | undefined
  } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000)
  for (;;) {
    await harness.ctx.imIngress.dispatchPending()
    const active = listNonTerminalDeliveries(harness.ingressDir)
    const predicateSatisfied = options.until === undefined || options.until()
    if (active.length === 0 && predicateSatisfied) {
      return
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${options.label ?? 'ingress deliveries to settle'} `
        + `(active=${JSON.stringify(active)}, predicateSatisfied=${String(predicateSatisfied)})`,
      )
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function readProjectGrantRow(runtimeDir: string, projectCode: string): {
  readonly projectCode: string
  readonly owners: readonly string[]
  readonly readers: readonly string[]
  readonly revokedReaders: readonly string[]
} | undefined {
  const db = new DatabaseSync(join(runtimeDir, 'tenant-runtime.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM "u_im_tenant_task_grants" WHERE key = ?').get(projectCode) as
      | { value: string }
      | undefined
    return row === undefined ? undefined : JSON.parse(row.value) as {
      readonly projectCode: string
      readonly owners: readonly string[]
      readonly readers: readonly string[]
      readonly revokedReaders: readonly string[]
    }
  } finally {
    db.close()
  }
}

function updateProjectGrantRow(
  runtimeDir: string,
  projectCode: string,
  mutate: (current: {
    projectCode: string
    owners: string[]
    readers: string[]
    revokedReaders: string[]
  }) => void,
): void {
  const db = new DatabaseSync(join(runtimeDir, 'tenant-runtime.sqlite'))
  try {
    const row = db.prepare('SELECT value FROM "u_im_tenant_task_grants" WHERE key = ?').get(projectCode) as
      | { value: string }
      | undefined
    if (!row) throw new Error(`Missing grant row for ${projectCode}`)
    const parsed = JSON.parse(row.value) as {
      projectCode: string
      owners: string[]
      readers: string[]
      revokedReaders: string[]
    }
    mutate(parsed)
    db.prepare('UPDATE "u_im_tenant_task_grants" SET value = ? WHERE key = ?').run(JSON.stringify(parsed), projectCode)
  } finally {
    db.close()
  }
}

function readIngressBindings(ingressDir: string): Array<{
  readonly bindingKey: string
  readonly senderId: string
  readonly chatId: string
  readonly revokedAt: string | null
}> {
  const db = new DatabaseSync(join(ingressDir, 'ingress.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT value FROM "u_im_ingress_operators"').all() as Array<{ value: string }>
    return rows.map(row => JSON.parse(row.value) as {
      readonly bindingKey: string
      readonly senderId: string
      readonly chatId: string
      readonly revokedAt: string | null
    })
  } finally {
    db.close()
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

  it('prevents revocation and rotation races while verifyPrivateDmChat is pending during both first-DM pairing and owner approval', async () => {
    const dirs = await prepareFixtureWorkspace()
    let gateChatId: string | undefined
    let enteredVerify!: () => void
    let releaseVerify!: () => void
    let enteredPromise = Promise.resolve()
    let verifyGate = Promise.resolve()

    const armVerifyGate = (chatId: string): void => {
      gateChatId = chatId
      enteredPromise = new Promise<void>((resolve) => { enteredVerify = resolve })
      verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve })
    }

    const h = await bootSingleDaemon(dirs, {
      beforeVerifyPrivateDm: async (chatId) => {
        if (chatId === gateChatId) {
          gateChatId = undefined
          enteredVerify()
          await verifyGate
        }
      },
    })
    try {
      // Case A: First-DM granted pairing races with concurrent revocation while verifyPrivateDmChat is pending.
      // Pre-seed Bob with an active group binding on BOB_DM_CHAT_ID, pause verify on BOB_DM_CHAT_ID, revoke during pause.
      const router = h.ctx.imRuntime.getGroupDmRouter()
      if (!router) throw new Error('Expected GroupDmRouter')
      await router.upsertBinding({ person: BOB, dmChatId: BOB_DM_CHAT_ID })

      armVerifyGate(BOB_DM_CHAT_ID)
      const bobPairPromise = h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '竞态撤销测试',
      }))
      await enteredPromise
      // Revoke Bob's binding while verifyPrivateDmChat is paused!
      await router.revokeBinding(BOB)
      releaseVerify()
      await bobPairPromise

      expect(router.getBinding(BOB)?.status).toBe('revoked')
      // Ingress operator binding must NOT have been created for Bob.
      expect(readIngressBindings(dirs.ingressDir).some(row => row.senderId === BOB.value && row.revokedAt === null)).toBe(false)
      expect(h.llmCalls).toHaveLength(0)

      // Case B: Owner approval of Charlie races with concurrent revocation during verifyPrivateDmChat.
      const charlieReq = await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      // Pause verifyPrivateDmChat on CHARLIE_DM_CHAT_ID when Alice approves.
      armVerifyGate(CHARLIE_DM_CHAT_ID)
      const approveRevokeRace = h.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: charlieReq.requestId,
        decision: 'approve',
      })) as Promise<{ toast?: { type?: string; content?: string }; card?: unknown }>
      await enteredPromise
      // Administratively bind then revoke Charlie while approval verification is paused!
      await router.upsertBinding({ person: CHARLIE, dmChatId: CHARLIE_DM_CHAT_ID })
      await router.revokeBinding(CHARLIE)
      releaseVerify()
      const approveRevokeRes = await approveRevokeRace

      expect(approveRevokeRes.toast?.type).toBe('warning')
      expect(approveRevokeRes.card).toBeUndefined()
      expect(router.getBinding(CHARLIE)?.status).toBe('revoked')
      expect(h.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(CHARLIE)).toBe(false)
      expect(readIngressBindings(dirs.ingressDir).some(row => row.senderId === CHARLIE.value && row.revokedAt === null)).toBe(false)
      expect(h.pairingService().getRequest(charlieReq.requestId)?.status).not.toBe('approved')
      expect(h.llmCalls).toHaveLength(0)

      // Case C: Owner approval of Dave races with concurrent binding rotation to another DM chat during verifyPrivateDmChat.
      const daveReq = await h.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      armVerifyGate(DAVE_DM_CHAT_ID)
      const approveRotateRace = h.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: daveReq.requestId,
        decision: 'approve',
      })) as Promise<{ toast?: { type?: string; content?: string }; card?: unknown }>
      await enteredPromise
      // Rotate Dave to an active binding on a different DM chat while verification is paused!
      await router.upsertBinding({ person: DAVE, dmChatId: 'oc_dm_dave_rotated' })
      releaseVerify()
      const approveRotateRes = await approveRotateRace

      expect(approveRotateRes.toast?.type).toBe('warning')
      expect(approveRotateRes.card).toBeUndefined()
      expect(router.getBinding(DAVE)?.dmChatId).toBe('oc_dm_dave_rotated')
      expect(h.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(DAVE)).toBe(false)
      expect(readIngressBindings(dirs.ingressDir).some(row => row.senderId === DAVE.value && row.chatId === DAVE_DM_CHAT_ID)).toBe(false)
      expect(h.pairingService().getRequest(daveReq.requestId)?.status).not.toBe('approved')
      expect(h.llmCalls).toHaveLength(0)

      // Direct atomic checks on GroupDmRouter.activateSelfServiceBinding and IngressService.activatePairedBinding:
      expect((await router.activateSelfServiceBinding({ person: CHARLIE, dmChatId: CHARLIE_DM_CHAT_ID })).outcome).toBe('revoked')
      expect((await router.activateSelfServiceBinding({ person: DAVE, dmChatId: DAVE_DM_CHAT_ID })).outcome).toBe('conflict')
      expect(await h.ctx.imGateway.ingress.activatePairedBinding({
        bindingKey: encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, 'oc_dm_alice_other', ALICE.value),
        operatorId: OPERATOR_ID,
        targetTenantId: TARGET_TENANT_ID,
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: 'oc_dm_alice_other',
        senderId: ALICE.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        authorizedAt: '2026-11-29T00:00:00.000Z',
        revokedAt: null,
      })).toBe('conflict')
    } finally {
      await h.dispose()
    }
  })

  it('binds approval requests to exact (projectCode, groupChatId, targetKey) scope and fails closed on reconfiguration or legacy unscoped rows', async () => {
    const dirs = await prepareFixtureWorkspace()
    let pendingProjectReqId = ''
    let pendingTargetReqId = ''
    const legacyReqId = 'ar_legacy_unscoped_001'

    // 1. Create two pending requests in Project A (`qinghe`) + target `flow:qinghe_checklist_v1@1`.
    const h1 = await bootSingleDaemon(dirs, { projectCode: 'qinghe' })
    try {
      const r1 = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      pendingProjectReqId = r1.requestId
      const r2 = await h1.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      pendingTargetReqId = r2.requestId

      const stored = h1.pairingService().getRequest(pendingProjectReqId)
      expect(stored?.projectCode).toBe('qinghe')
      expect(stored?.groupChatId).toBe(GROUP_CHAT_ID)
    } finally {
      await h1.dispose()
    }

    // Seed a legacy unscoped row (missing projectCode and groupChatId) directly in tenant-runtime.sqlite.
    const db = new DatabaseSync(join(dirs.runtimeDir, 'tenant-runtime.sqlite'))
    try {
      const legacyRecord = {
        requestId: legacyReqId,
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        requesterPersonKey: personKey(EVE),
        requesterFamily: 'open_id',
        requesterSenderId: EVE.value,
        dmChatId: EVE_DM_CHAT_ID,
        targetKey: `flow:${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`,
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        decidedAt: null,
        decidedByPersonKey: null,
        decisionChannel: null,
        decisionNote: null,
        notifiedOwnerChats: [ALICE_DM_CHAT_ID],
      }
      db.prepare('INSERT INTO "u_im_first_dm_pairing_access_requests" (key, value) VALUES (?, ?)')
        .run(legacyReqId, JSON.stringify(legacyRecord))
    } finally {
      db.close()
    }

    // 2. Restart in the SAME scope -> legacy unscoped row MUST fail closed (never approved/granted/paired!).
    type CardActionResponse = {
      toast?: { type?: string }
      card?: { type?: string; data?: { header?: { title?: { content?: string }; template?: string } } }
    }
    const hLegacy = await bootSingleDaemon(dirs, { projectCode: 'qinghe' })
    try {
      const legacyRes = await hLegacy.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: legacyReqId,
        decision: 'approve',
      })) as CardActionResponse
      expect(legacyRes.toast?.type).toBe('warning')
      expect(legacyRes.card?.data?.header?.title?.content).toContain('已过期')
      expect(legacyRes.card?.data?.header?.title?.content).not.toContain('已通过')
      expect(legacyRes.card?.data?.header?.template).toBe('grey')
      expect(hLegacy.pairingService().getRequest(legacyReqId)?.status).toBe('expired')
      expect(hLegacy.pairingService().getRequest(legacyReqId)?.decisionNote).toBe('legacy_unscoped_rejected')
      expect(hLegacy.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(EVE)).toBe(false)
      expect(hLegacy.ctx.imRuntime.getGroupDmRouter()?.getBinding(EVE)).toBeUndefined()
      expect(hLegacy.llmCalls).toHaveLength(0)
    } finally {
      await hLegacy.dispose()
    }

    // 3. Restart with changed `projectCode` (same Feishu appId/tenantId) -> pending request from `qinghe` MUST fail closed!
    const hProjectChanged = await bootSingleDaemon(dirs, { projectCode: 'qinghe-v2', publishInitialSnapshot: false })
    try {
      const cardRes = await hProjectChanged.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: pendingProjectReqId,
        decision: 'approve',
      })) as CardActionResponse
      expect(cardRes.toast?.type).toBe('warning')
      expect(cardRes.card?.data?.header?.title?.content).toContain('已过期')
      expect(cardRes.card?.data?.header?.title?.content).not.toContain('已通过')
      expect(cardRes.card?.data?.header?.template).toBe('grey')
      expect(hProjectChanged.pairingService().getRequest(pendingProjectReqId)?.status).toBe('expired')
      expect(hProjectChanged.pairingService().getRequest(pendingProjectReqId)?.decisionNote).toBe('scope_mismatch')
      expect(hProjectChanged.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(CHARLIE)).toBe(false)
      expect(hProjectChanged.ctx.imRuntime.getGroupDmRouter()?.getBinding(CHARLIE)).toBeUndefined()
      expect(readIngressBindings(dirs.ingressDir).some(row => row.senderId === CHARLIE.value)).toBe(false)
      expect(hProjectChanged.llmCalls).toHaveLength(0)
    } finally {
      await hProjectChanged.dispose()
    }

    // 4. Restart with original `projectCode` (`qinghe`) but changed `target` (`agent` instead of `flow`) -> MUST fail closed!
    const hTargetChanged = await bootSingleDaemon(dirs, {
      projectCode: 'qinghe',
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
    })
    try {
      const cardRes = await hTargetChanged.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: pendingTargetReqId,
        decision: 'approve',
      })) as CardActionResponse
      expect(cardRes.toast?.type).toBe('warning')
      expect(cardRes.card?.data?.header?.title?.content).toContain('已过期')
      expect(cardRes.card?.data?.header?.title?.content).not.toContain('已通过')
      expect(cardRes.card?.data?.header?.template).toBe('grey')
      expect(hTargetChanged.pairingService().getRequest(pendingTargetReqId)?.status).toBe('expired')
      expect(hTargetChanged.pairingService().getRequest(pendingTargetReqId)?.decisionNote).toBe('scope_mismatch')
      expect(hTargetChanged.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(DAVE)).toBe(false)
      expect(hTargetChanged.ctx.imRuntime.getGroupDmRouter()?.getBinding(DAVE)).toBeUndefined()
      expect(readIngressBindings(dirs.ingressDir).some(row => row.senderId === DAVE.value)).toBe(false)
      expect(hTargetChanged.llmCalls).toHaveLength(0)
    } finally {
      await hTargetChanged.dispose()
    }
  })

  it('commits durable approving phase before side effects, blocks contradictory deny and incomplete execution, and reconciles forward idempotently on restart', async () => {
    const dirs = await prepareFixtureWorkspace()
    let requestId = ''

    // 1. Crash simulation right after `ingress_binding_applied` (before group binding, reader grant, and final `approved`).
    const hCrash = await bootSingleDaemon(dirs, {
      onPairingApprovalStep: (step) => {
        if (step === 'ingress_binding_applied') {
          throw new Error('SIMULATED_PARTIAL_WRITE_CRASH_AFTER_INGRESS_BINDING')
        }
      },
    })
    try {
      const req = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      requestId = req.requestId

      // Trigger owner card approval; crashes immediately after persisting `approving` + `ingressBindingApplied: true`.
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_PARTIAL_WRITE_CRASH_AFTER_INGRESS_BINDING')

      // Durable state reflects partial two-phase commit: `approving`, ingress applied, group & grant NOT applied!
      const partial = hCrash.pairingService().getRequest(requestId)
      expect(partial?.status).toBe('approving')
      expect(partial?.decidedByPersonKey).toBe(personKey(ALICE))
      expect(partial?.ingressBindingApplied).toBe(true)
      expect(partial?.groupBindingApplied).toBe(false)
      expect(partial?.grantApplied).toBe(false)
      expect(hCrash.pairingService().hasIncompleteEnrollment([CHARLIE])).toBe(true)

      // Incomplete enrollment MUST suppress execution (both DM and group @mention) with 0 LLM calls!
      await expect(hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '趁未完成偷偷提问',
      }))).rejects.toThrow('incomplete')
      await hCrash.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value,
        text: '趁未完成在群里触发',
      }))
      await pumpUntilIdle(hCrash)
      expect(hCrash.llmCalls).toHaveLength(0)

      // Contradictory `deny` MUST be refused once `approving` is durably committed!
      const denyCardRes = await hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId,
        decision: 'deny',
      })) as { toast?: { type?: string; content?: string }; card?: unknown }
      expect(denyCardRes.toast?.type).toBe('warning')
      expect(denyCardRes.toast?.content).toContain('不能再拒绝')
      expect(denyCardRes.card).toBeUndefined()
      expect(hCrash.pairingService().getRequest(requestId)?.status).toBe('approving')
    } finally {
      await hCrash.dispose()
    }

    // 2. Restart daemon cleanly: startup reconciliation runs BEFORE transport accepts events
    // and idempotently completes `approving` -> `approved` (group binding + reader grant + notice).
    const hRecovered = await bootSingleDaemon(dirs)
    try {
      const settled = hRecovered.pairingService().getRequest(requestId)
      expect(settled?.status).toBe('approved')
      expect(settled?.decisionNote).toBe('owner_approved_reconciled')
      expect(settled?.decidedByPersonKey).toBe(personKey(ALICE))
      expect(settled?.ingressBindingApplied).toBe(true)
      expect(settled?.groupBindingApplied).toBe(true)
      expect(settled?.grantApplied).toBe(true)
      expect(hRecovered.pairingService().hasIncompleteEnrollment([CHARLIE])).toBe(false)
      expect(hRecovered.ctx.imRuntime.getGroupDmRouter()?.getBinding(CHARLIE)?.dmChatId).toBe(CHARLIE_DM_CHAT_ID)
      expect(hRecovered.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(CHARLIE)).toBe(true)
      expect(hRecovered.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('已获项目管理员通过'))).toBe(true)

      // Post-reconciliation Charlie group @mention executes cleanly and delivers ONLY to Charlie's DM!
      await hRecovered.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value,
        text: '恢复后请核对清河项目材料',
      }))
      await pumpUntilIdle(hRecovered)
      expect(hRecovered.llmCalls.length).toBeGreaterThan(0)
      expect(hRecovered.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('申报材料核对完成'))).toBe(true)
      expect(hRecovered.sentTexts.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(0)
    } finally {
      await hRecovered.dispose()
    }
  })

  it('suppresses execution even when crash occurs after grant_applied before final approved commit, then reconciles on restart', async () => {
    const dirs = await prepareFixtureWorkspace()
    let requestId = ''

    const hCrash = await bootSingleDaemon(dirs, {
      onPairingApprovalStep: (step) => {
        if (step === 'grant_applied') {
          throw new Error('SIMULATED_CRASH_AFTER_GRANT_BEFORE_FINAL_APPROVED')
        }
      },
    })
    try {
      const req = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      requestId = req.requestId

      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_AFTER_GRANT_BEFORE_FINAL_APPROVED')

      const partial = hCrash.pairingService().getRequest(requestId)
      expect(partial?.status).toBe('approving')
      expect(partial?.ingressBindingApplied).toBe(true)
      expect(partial?.groupBindingApplied).toBe(true)
      expect(partial?.grantApplied).toBe(true)
      expect(hCrash.pairingService().hasIncompleteEnrollment([DAVE])).toBe(true)

      // Even though grantApplied=true, execution MUST stay suppressed while status === 'approving'!
      await expect(hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '未提交前尝试执行',
      }))).rejects.toThrow('incomplete')
      await hCrash.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: DAVE.value,
        text: '未提交前尝试群触发',
      }))
      await pumpUntilIdle(hCrash)
      expect(hCrash.llmCalls).toHaveLength(0)
    } finally {
      await hCrash.dispose()
    }

    const hRecovered = await bootSingleDaemon(dirs)
    try {
      const settled = hRecovered.pairingService().getRequest(requestId)
      expect(settled?.status).toBe('approved')
      expect(settled?.decisionNote).toBe('owner_approved_reconciled')
      expect(hRecovered.pairingService().hasIncompleteEnrollment([DAVE])).toBe(false)
      expect(hRecovered.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(DAVE)).toBe(true)
    } finally {
      await hRecovered.dispose()
    }
  })

  it('compensates owned grant and bindings on owner loss after crash BOTH before and after grantApplied is recorded, blocking DM/group/schedule admission while preserving independent grants and revocations', async () => {
    const dirs = await prepareFixtureWorkspace()
    let preRecordReqId = ''
    let postRecordReqId = ''

    // Seed Eve with an independent prior revocation tombstone in `revokedReaders` so we verify
    // compensation restores prior revocations instead of erasing them, while Bob stays an independent reader.
    const hSetup = await bootSingleDaemon(dirs)
    await hSetup.dispose()
    updateProjectGrantRow(dirs.runtimeDir, 'qinghe', (row) => {
      row.revokedReaders.push(personKey(EVE))
    })

    // In one daemon session before restart:
    // - Bob pairs independently as static reader.
    // - Charlie crashes AFTER enrollReader wrote to SQLite and BEFORE grantApplied=true was persisted.
    // - Eve crashes AFTER grantApplied=true WAS persisted and BEFORE status='approved'.
    const hCrash = await bootSingleDaemon(dirs, {
      publishInitialSnapshot: false,
      onPairingApprovalStep: (step, record) => {
        if (step === 'grant_written_unrecorded' && record.requesterSenderId === CHARLIE.value) {
          throw new Error('SIMULATED_CRASH_BEFORE_GRANT_APPLIED_RECORDED')
        }
        if (step === 'grant_applied' && record.requesterSenderId === EVE.value) {
          throw new Error('SIMULATED_CRASH_AFTER_GRANT_APPLIED_RECORDED')
        }
      },
    })
    try {
      await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: BOB.value,
        chatId: BOB_DM_CHAT_ID,
        text: '独立配对',
      }))

      const r1 = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      preRecordReqId = r1.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: preRecordReqId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_BEFORE_GRANT_APPLIED_RECORDED')

      const r2 = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: EVE.value,
        chatId: EVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      postRecordReqId = r2.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: postRecordReqId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_AFTER_GRANT_APPLIED_RECORDED')

      // Confirm BOTH Charlie (grantApplied=false!) and Eve (grantApplied=true!) actually have reader grants
      // and active bindings in SQLite at the crash boundary!
      expect(hCrash.pairingService().getRequest(preRecordReqId)?.status).toBe('approving')
      expect(hCrash.pairingService().getRequest(preRecordReqId)?.grantApplied).toBe(false)
      expect(hCrash.pairingService().getRequest(postRecordReqId)?.status).toBe('approving')
      expect(hCrash.pairingService().getRequest(postRecordReqId)?.grantApplied).toBe(true)
      const grantBeforeRestart = readProjectGrantRow(dirs.runtimeDir, 'qinghe')
      expect(grantBeforeRestart?.readers).toContain(personKey(CHARLIE))
      expect(grantBeforeRestart?.readers).toContain(personKey(EVE))
      expect(grantBeforeRestart?.revokedReaders).not.toContain(personKey(EVE))
    } finally {
      await hCrash.dispose()
    }

    // Before restart, Alice loses ownership (replaced by an independent owner)!
    updateProjectGrantRow(dirs.runtimeDir, 'qinghe', (row) => {
      row.owners = [personKey({
        provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_new_owner_replacement',
      })]
    })

    // Restart daemon: startup reconciliation MUST compensate BOTH Charlie's unrecorded grant and Eve's recorded grant,
    // delete both unconfirmed bindings, preserve Bob's independent grant/binding, and restore Eve's revokedReaders tombstone!
    const hAfterOwnerLoss = await bootSingleDaemon(dirs, { publishInitialSnapshot: false })
    try {
      const charlieRec = hAfterOwnerLoss.pairingService().getRequest(preRecordReqId)
      const eveRec = hAfterOwnerLoss.pairingService().getRequest(postRecordReqId)
      expect(charlieRec?.status).toBe('expired')
      expect(charlieRec?.decisionNote).toBe('reconcile_owner_revoked')
      expect(charlieRec?.uncompensatedEffects).toBe(false)
      expect(eveRec?.status).toBe('expired')
      expect(eveRec?.decisionNote).toBe('reconcile_owner_revoked')
      expect(eveRec?.uncompensatedEffects).toBe(false)

      // Durable grants: Charlie & Eve removed from readers, Eve restored to revokedReaders, Bob preserved!
      const grantAfter = readProjectGrantRow(dirs.runtimeDir, 'qinghe')
      expect(grantAfter?.readers).not.toContain(personKey(CHARLIE))
      expect(grantAfter?.readers).not.toContain(personKey(EVE))
      expect(grantAfter?.readers).toContain(personKey(BOB))
      expect(grantAfter?.revokedReaders).toContain(personKey(EVE))

      // Durable bindings: Charlie & Eve deleted from both GroupDmRouter and ingress; Bob preserved!
      const router = hAfterOwnerLoss.ctx.imRuntime.getGroupDmRouter()
      expect(router?.getBinding(CHARLIE)).toBeUndefined()
      expect(router?.getBinding(EVE)).toBeUndefined()
      expect(router?.getBinding(BOB)?.status).toBe('active')
      const ingressRows = readIngressBindings(dirs.ingressDir)
      expect(ingressRows.some(row => row.senderId === CHARLIE.value && row.revokedAt === null)).toBe(false)
      expect(ingressRows.some(row => row.senderId === EVE.value && row.revokedAt === null)).toBe(false)
      expect(ingressRows.some(row => row.senderId === BOB.value && row.revokedAt === null)).toBe(true)

      // Actual schedule admission MUST fail closed for BOTH Charlie and Eve, while Bob still passes!
      const schedExec = hAfterOwnerLoss.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID])
      expect(schedExec.checkPersonGrant(CHARLIE)).toBe(false)
      expect(schedExec.checkPersonGrant(EVE)).toBe(false)
      expect(schedExec.checkPersonGrant(BOB)).toBe(true)

      // Actual DM admission MUST fail closed (guidance only, 0 LLM calls) for BOTH Charlie and Eve!
      await hAfterOwnerLoss.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '测试绕过私聊执行',
      }))
      await hAfterOwnerLoss.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: EVE.value,
        chatId: EVE_DM_CHAT_ID,
        text: '测试绕过私聊执行',
      }))
      await pumpUntilIdle(hAfterOwnerLoss)
      expect(hAfterOwnerLoss.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('申请访问'))).toBe(true)
      expect(hAfterOwnerLoss.sentTexts.some(m => m.chatId === EVE_DM_CHAT_ID && m.text.includes('申请访问'))).toBe(true)

      // Actual Group @mention admission MUST fail closed (0 LLM calls) for BOTH Charlie and Eve!
      await hAfterOwnerLoss.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value,
        text: '测试绕过群聊执行',
      }))
      await hAfterOwnerLoss.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: EVE.value,
        text: '测试绕过群聊执行',
      }))
      await pumpUntilIdle(hAfterOwnerLoss)
      expect(hAfterOwnerLoss.llmCalls).toHaveLength(0)

      // Independent reader Bob STILL works cleanly on group @mention!
      await hAfterOwnerLoss.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: BOB.value,
        text: '独立读者正常工作',
      }))
      await pumpUntilIdle(hAfterOwnerLoss)
      expect(hAfterOwnerLoss.llmCalls.length).toBeGreaterThan(0)
      expect(hAfterOwnerLoss.sentTexts.some(m => m.chatId === BOB_DM_CHAT_ID)).toBe(true)
      expect(hAfterOwnerLoss.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('申报材料核对完成'))).toBe(false)
      expect(hAfterOwnerLoss.sentTexts.some(m => m.chatId === EVE_DM_CHAT_ID && m.text.includes('申报材料核对完成'))).toBe(false)
    } finally {
      await hAfterOwnerLoss.dispose()
    }
  })

  it('compensates stranded bindings and grants when scope changes after groupBindingApplied or grant write, and fences uncompensated legacy failures across DM/group/schedule admission', async () => {
    const dirs = await prepareFixtureWorkspace()
    let groupStepReqId = ''
    let grantStepReqId = ''

    const hCrash = await bootSingleDaemon(dirs, {
      projectCode: 'qinghe',
      onPairingApprovalStep: (step, record) => {
        if (step === 'group_binding_applied' && record.requesterSenderId === CHARLIE.value) {
          throw new Error('SIMULATED_CRASH_AFTER_GROUP_BINDING_APPLIED')
        }
        if (step === 'grant_written_unrecorded' && record.requesterSenderId === DAVE.value) {
          throw new Error('SIMULATED_CRASH_AFTER_GRANT_BEFORE_RECORD')
        }
      },
    })
    try {
      const r1 = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      groupStepReqId = r1.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: groupStepReqId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_AFTER_GROUP_BINDING_APPLIED')

      const r2 = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value,
        chatId: DAVE_DM_CHAT_ID,
        text: '申请访问',
      }))
      grantStepReqId = r2.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId: grantStepReqId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_AFTER_GRANT_BEFORE_RECORD')

      expect(hCrash.ctx.imRuntime.getGroupDmRouter()?.getBinding(CHARLIE)?.status).toBe('active')
      expect(hCrash.ctx.imRuntime.getGroupDmRouter()?.getBinding(DAVE)?.status).toBe('active')
      expect(readProjectGrantRow(dirs.runtimeDir, 'qinghe')?.readers).toContain(personKey(DAVE))
    } finally {
      await hCrash.dispose()
    }

    // Also seed a legacy unscoped `approving` row for Eve (no projectCode, grantApplied=true) PLUS a grant row
    // so we prove uncompensated failure keeps `uncompensatedEffects=true` and fences ALL admission!
    const legacyUncompReqId = 'ar_legacy_uncomp_approving'
    updateProjectGrantRow(dirs.runtimeDir, 'qinghe', (row) => {
      row.readers.push(personKey(EVE))
    })
    const db = new DatabaseSync(join(dirs.runtimeDir, 'tenant-runtime.sqlite'))
    try {
      db.prepare('INSERT INTO "u_im_first_dm_pairing_access_requests" (key, value) VALUES (?, ?)')
        .run(legacyUncompReqId, JSON.stringify({
          requestId: legacyUncompReqId,
          provider: 'feishu',
          appId: APP_ID,
          tenantId: TENANT_ID,
          requesterPersonKey: personKey(EVE),
          requesterFamily: 'open_id',
          requesterSenderId: EVE.value,
          dmChatId: EVE_DM_CHAT_ID,
          targetKey: `flow:${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`,
          status: 'approving',
          requestedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          decidedAt: new Date().toISOString(),
          decidedByPersonKey: personKey(ALICE),
          decisionChannel: 'card',
          decisionNote: 'owner_approving',
          ingressBindingApplied: true,
          groupBindingApplied: true,
          grantApplied: true,
          notifiedOwnerChats: [ALICE_DM_CHAT_ID],
        }))
    } finally {
      db.close()
    }

    // Restart with changed projectCode (`qinghe-v2`): startup reconciliation compensates Charlie & Dave,
    // and keeps legacy unscoped Eve fenced (`uncompensatedEffects=true`)!
    const hReconfig = await bootSingleDaemon(dirs, { projectCode: 'qinghe-v2', publishInitialSnapshot: false })
    try {
      expect(hReconfig.pairingService().getRequest(groupStepReqId)?.status).toBe('expired')
      expect(hReconfig.pairingService().getRequest(groupStepReqId)?.decisionNote).toBe('reconcile_scope_mismatch')
      expect(hReconfig.pairingService().getRequest(grantStepReqId)?.status).toBe('expired')
      expect(hReconfig.pairingService().getRequest(grantStepReqId)?.decisionNote).toBe('reconcile_scope_mismatch')

      const legacyEveRec = hReconfig.pairingService().getRequest(legacyUncompReqId)
      expect(legacyEveRec?.status).toBe('expired')
      expect(legacyEveRec?.uncompensatedEffects).toBe(true)
      expect(hReconfig.pairingService().hasIncompleteEnrollment([EVE])).toBe(true)

      // Zero stranded active group/ingress bindings for Charlie or Dave!
      const router = hReconfig.ctx.imRuntime.getGroupDmRouter()
      expect(router?.getBinding(CHARLIE)).toBeUndefined()
      expect(router?.getBinding(DAVE)).toBeUndefined()
      const ingressRows = readIngressBindings(dirs.ingressDir)
      expect(ingressRows.some(row => row.senderId === CHARLIE.value && row.revokedAt === null)).toBe(false)
      expect(ingressRows.some(row => row.senderId === DAVE.value && row.revokedAt === null)).toBe(false)

      // Dave's unrecorded grant in original `qinghe` was ALSO rolled back cleanly!
      expect(readProjectGrantRow(dirs.runtimeDir, 'qinghe')?.readers).not.toContain(personKey(DAVE))
      expect(readProjectGrantRow(dirs.runtimeDir, 'qinghe-v2')?.readers).not.toContain(personKey(DAVE))

      // Actual DM, group @mention, and schedule admission fail closed for Charlie, Dave, AND fenced legacy Eve!
      const schedExec = hReconfig.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID])
      expect(schedExec.checkPersonGrant(CHARLIE)).toBe(false)
      expect(schedExec.checkPersonGrant(DAVE)).toBe(false)
      expect(schedExec.checkPersonGrant(EVE)).toBe(false)

      for (const [person, dmChatId] of [
        [CHARLIE, CHARLIE_DM_CHAT_ID],
        [DAVE, DAVE_DM_CHAT_ID],
        [EVE, EVE_DM_CHAT_ID],
      ] as const) {
        await hReconfig.ctx.imIngress.handleIncomingMessage(makeDmEvent({
          senderId: person.value,
          chatId: dmChatId,
          text: '变更作用域后尝试私聊执行',
        }))
        await hReconfig.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
          senderId: person.value,
          text: '变更作用域后尝试群聊执行',
        }))
      }
      await pumpUntilIdle(hReconfig)
      expect(hReconfig.llmCalls).toHaveLength(0)
    } finally {
      await hReconfig.dispose()
    }

    // Even if switched BACK to original `qinghe`, Dave has NO stranded grant and fenced Eve is STILL blocked across DM/group/schedule!
    const hBack = await bootSingleDaemon(dirs, { projectCode: 'qinghe', publishInitialSnapshot: false })
    try {
      const schedExec = hBack.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID])
      expect(schedExec.checkPersonGrant(CHARLIE)).toBe(false)
      expect(schedExec.checkPersonGrant(DAVE)).toBe(false)
      expect(schedExec.checkPersonGrant(EVE)).toBe(false)
      await hBack.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: EVE.value,
        text: '切回原项目尝试绕过围栏',
      }))
      await pumpUntilIdle(hBack)
      expect(hBack.llmCalls).toHaveLength(0)
    } finally {
      await hBack.dispose()
    }
  })

  it('still completes safe forward recovery idempotently when crash occurs after enrollReader before grantApplied is recorded and approving owner remains current', async () => {
    const dirs = await prepareFixtureWorkspace()
    let requestId = ''

    const hCrash = await bootSingleDaemon(dirs, {
      onPairingApprovalStep: (step) => {
        if (step === 'grant_written_unrecorded') {
          throw new Error('SIMULATED_CRASH_AFTER_ENROLL_WITH_CURRENT_OWNER')
        }
      },
    })
    try {
      const req = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value,
        chatId: CHARLIE_DM_CHAT_ID,
        text: '申请访问',
      }))
      requestId = req.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value,
        chatId: ALICE_DM_CHAT_ID,
        requestId,
        decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_AFTER_ENROLL_WITH_CURRENT_OWNER')

      expect(hCrash.pairingService().getRequest(requestId)?.status).toBe('approving')
      expect(hCrash.pairingService().getRequest(requestId)?.grantApplied).toBe(false)
      expect(readProjectGrantRow(dirs.runtimeDir, 'qinghe')?.readers).toContain(personKey(CHARLIE))
    } finally {
      await hCrash.dispose()
    }

    // Restart with Alice STILL current owner and unchanged scope -> forward recovery succeeds!
    const hRecovered = await bootSingleDaemon(dirs, { publishInitialSnapshot: false })
    try {
      const settled = hRecovered.pairingService().getRequest(requestId)
      expect(settled?.status).toBe('approved')
      expect(settled?.decisionNote).toBe('owner_approved_reconciled')
      expect(settled?.grantApplied).toBe(true)
      expect(settled?.uncompensatedEffects).toBe(false)
      expect(hRecovered.pairingService().hasIncompleteEnrollment([CHARLIE])).toBe(false)
      expect(hRecovered.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID]).checkPersonGrant(CHARLIE)).toBe(true)

      await hRecovered.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value,
        text: '当前管理员安全前向恢复后执行',
      }))
      await pumpUntilIdle(hRecovered)
      expect(hRecovered.llmCalls.length).toBeGreaterThan(0)
      expect(hRecovered.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('申报材料核对完成'))).toBe(true)
    } finally {
      await hRecovered.dispose()
    }
  })

  it('preserves interleaved independent dynamic enrollment and same-chat binding replacement for the SAME requester while compensating truly claimed effects', async () => {
    const dirs = await prepareFixtureWorkspace()
    const OWNER2 = {
      provider: 'feishu' as const,
      appId: APP_ID,
      tenantId: TENANT_ID,
      family: 'open_id' as const,
      value: 'ou_owner2_independent',
    }
    let charlieReqId = ''
    let daveReqId = ''
    let eveReqId = ''

    const hCrash = await bootSingleDaemon(dirs, {
      owners: [ALICE, OWNER2],
      onPairingApprovalStep: (step, record) => {
        if (step === 'group_binding_applied' && record.requesterSenderId === CHARLIE.value) {
          throw new Error('SIMULATED_CRASH_CHARLIE_GROUP_APPLIED')
        }
        if (step === 'grant_written_unrecorded' && record.requesterSenderId === DAVE.value) {
          throw new Error('SIMULATED_CRASH_DAVE_GRANT_UNRECORDED')
        }
        if (step === 'grant_written_unrecorded' && record.requesterSenderId === EVE.value) {
          throw new Error('SIMULATED_CRASH_EVE_GRANT_UNRECORDED')
        }
      },
    })
    try {
      // 1. Charlie crashes at group_binding_applied (before ar_charlie calls enrollReader).
      const rCharlie = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: CHARLIE.value, chatId: CHARLIE_DM_CHAT_ID, text: '申请访问',
      }))
      charlieReqId = rCharlie.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value, chatId: ALICE_DM_CHAT_ID, requestId: charlieReqId, decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_CHARLIE_GROUP_APPLIED')

      // 2. Dave crashes at grant_written_unrecorded (ar_dave wrote grant with claimId=daveReqId).
      const rDave = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: DAVE.value, chatId: DAVE_DM_CHAT_ID, text: '申请访问',
      }))
      daveReqId = rDave.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value, chatId: ALICE_DM_CHAT_ID, requestId: daveReqId, decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_DAVE_GRANT_UNRECORDED')

      // 3. Eve crashes at grant_written_unrecorded with NO independent override (truly owned by eveReqId).
      const rEve = await hCrash.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: EVE.value, chatId: EVE_DM_CHAT_ID, text: '申请访问',
      }))
      eveReqId = rEve.requestId
      await expect(hCrash.injectCardAction(makeCardCallbackRaw({
        openId: ALICE.value, chatId: ALICE_DM_CHAT_ID, requestId: eveReqId, decision: 'approve',
      }))).rejects.toThrow('SIMULATED_CRASH_EVE_GRANT_UNRECORDED')

      // Interleave independent exposed-authority mutations for the SAME people while requests are still `approving`:
      // (a) Independent same-chat group binding replacement for Charlie via GroupDmRouter.upsertBinding!
      const router = hCrash.ctx.imRuntime.getGroupDmRouter()
      if (!router) throw new Error('Expected GroupDmRouter')
      const replacedGroupBinding = await router.upsertBinding({
        person: CHARLIE,
        dmChatId: CHARLIE_DM_CHAT_ID,
      })
      expect(replacedGroupBinding.enrollmentClaimId).toBeUndefined()
    } finally {
      await hCrash.dispose()
    }

    // (b) Interleave independent dynamic enrollment for SAME requester Charlie (after snapshot!)
    //     and independent dynamic re-affirmation for SAME requester Dave (after ar_dave's enrollReader!),
    //     matching `publication-runtime.ts:959` calling `TaskAuthority.enrollReader(owner, target)` without a claimId,
    //     by using real TaskAuthority on the persisted SQLite domain before Alice loses ownership!
    const { DomainFacility } = await import('@deepseek-ai/dsh-storage-domain')
    const { SqliteStorageBackend } = await import('@deepseek-ai/dsh-storage-sqlite')
    const { TaskAuthority, taskDomainSpec } = await import('../src/task-authority.ts')
    const interleaveCtx = new Context()
    await interleaveCtx.plugin(Storage)
    const interleaveSqlite = new SqliteStorageBackend({ path: join(dirs.runtimeDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
    const unregister = interleaveCtx.storage.backend.register('sqlite:interleave-test', interleaveSqlite)
    try {
      const facility = new DomainFacility(interleaveCtx, { backend: 'sqlite:interleave-test', routes: {} })
      const authority = await TaskAuthority.open(
        await facility.open(taskDomainSpec),
        { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe', person: ALICE },
        {
          projectCode: 'qinghe',
          sourcePath: dirs.sourceDir,
          publishRoot: dirs.publishDir,
          owners: [ALICE, OWNER2],
          readers: [BOB],
          guidelinesFile: 'guidelines.md',
        },
      )
      // Independent owner OWNER2 enrolls Charlie (never enrolled by ar_charlie) AND independently affirms Dave!
      await authority.enrollReader(OWNER2, CHARLIE)
      await authority.enrollReader(OWNER2, DAVE)
      // OWNER2 revokes ALICE's ownership so all three approving requests (charlieReqId, daveReqId, eveReqId) MUST fail closed on restart!
      await authority.revokeMemberKey(OWNER2, personKey(ALICE))
    } finally {
      await interleaveSqlite.close()
      unregister()
      await interleaveCtx.fiber.dispose()
    }

    // Restart with Charlie also independently bound in static operatorBindings (same chat, same key):
    const hRecovered = await bootSingleDaemon(dirs, {
      owners: [OWNER2],
      publishInitialSnapshot: false,
      extraOperatorBindings: [
        {
          bindingKey: encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, CHARLIE_DM_CHAT_ID, CHARLIE.value),
          operatorId: OPERATOR_ID,
          targetTenantId: TARGET_TENANT_ID,
          provider: 'feishu',
          appId: APP_ID,
          tenantId: TENANT_ID,
          chatId: CHARLIE_DM_CHAT_ID,
          senderId: CHARLIE.value,
          senderFamily: 'open_id',
          verifiedChatType: 'p2p',
          authorizedAt: '2026-11-29T01:00:00.000Z',
          revokedAt: null,
        },
      ],
    })
    try {
      // All three interrupted requests failed closed (`expired`, `reconcile_owner_revoked`).
      expect(hRecovered.pairingService().getRequest(charlieReqId)?.status).toBe('expired')
      expect(hRecovered.pairingService().getRequest(daveReqId)?.status).toBe('expired')
      expect(hRecovered.pairingService().getRequest(eveReqId)?.status).toBe('expired')

      const grantAfter = readProjectGrantRow(dirs.runtimeDir, 'qinghe')
      // Charlie's independent dynamic grant SURVIVED!
      expect(grantAfter?.readers).toContain(personKey(CHARLIE))
      // Dave's independently affirmed dynamic grant SURVIVED!
      expect(grantAfter?.readers).toContain(personKey(DAVE))
      // Eve's truly claimed unconfirmed grant WAS COMPENSATED!
      expect(grantAfter?.readers).not.toContain(personKey(EVE))

      // Charlie's independently replaced same-chat group & ingress bindings SURVIVED!
      const router = hRecovered.ctx.imRuntime.getGroupDmRouter()
      expect(router?.getBinding(CHARLIE)?.status).toBe('active')
      expect(router?.getBinding(CHARLIE)?.dmChatId).toBe(CHARLIE_DM_CHAT_ID)
      expect(readIngressBindings(dirs.ingressDir).some(r => r.senderId === CHARLIE.value && r.revokedAt === null)).toBe(true)

      // Dave's and Eve's unreplaced pairing-claimed bindings WERE COMPENSATED!
      expect(router?.getBinding(DAVE)).toBeUndefined()
      expect(router?.getBinding(EVE)).toBeUndefined()
      expect(readIngressBindings(dirs.ingressDir).some(r => r.senderId === DAVE.value && r.revokedAt === null)).toBe(false)
      expect(readIngressBindings(dirs.ingressDir).some(r => r.senderId === EVE.value && r.revokedAt === null)).toBe(false)

      // Schedule admission: Charlie & Dave (independently authorized!) PASS; Eve (compensated) FAILS CLOSED!
      const schedExec = hRecovered.ctx.imRuntime.createScheduledTargetExecutor([GROUP_CHAT_ID])
      expect(schedExec.checkPersonGrant(CHARLIE)).toBe(true)
      expect(schedExec.checkPersonGrant(DAVE)).toBe(true)
      expect(schedExec.checkPersonGrant(EVE)).toBe(false)

      // Actual Eve DM & group @mention admission FAIL CLOSED (0 LLM calls)!
      await hRecovered.ctx.imIngress.handleIncomingMessage(makeDmEvent({
        senderId: EVE.value, chatId: EVE_DM_CHAT_ID, text: '补偿后尝试私聊',
      }))
      await hRecovered.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: EVE.value, text: '补偿后尝试群聊',
      }))
      await pumpUntilIdle(hRecovered)
      expect(hRecovered.llmCalls).toHaveLength(0)

      // Actual Charlie group @mention admission SUCCEEDS and delivers ONLY to Charlie's surviving DM binding!
      await hRecovered.ctx.imIngress.handleIncomingMessage(makeGroupMentionEvent({
        senderId: CHARLIE.value, text: '独立授权后正常群聊任务',
      }))
      await pumpUntilIdle(hRecovered)
      expect(hRecovered.llmCalls.length).toBeGreaterThan(0)
      expect(hRecovered.sentTexts.some(m => m.chatId === CHARLIE_DM_CHAT_ID && m.text.includes('申报材料核对完成'))).toBe(true)
    } finally {
      await hRecovered.dispose()
    }
  })

  it('prevents a concurrently queued pairing claim from stealing an independent grant and enforces owner checks inside serialized grant mutations', async () => {
    const dirs = await prepareFixtureWorkspace()
    const OWNER2 = {
      provider: 'feishu' as const,
      appId: APP_ID,
      tenantId: TENANT_ID,
      family: 'open_id' as const,
      value: 'ou_owner2_concurrent',
    }
    const { DomainFacility } = await import('@deepseek-ai/dsh-storage-domain')
    const { SqliteStorageBackend } = await import('@deepseek-ai/dsh-storage-sqlite')
    const { TaskAuthority, taskDomainSpec } = await import('../src/task-authority.ts')

    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(dirs.runtimeDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
    const unregister = ctx.storage.backend.register('sqlite:concurrent-grant-race', sqlite)
    try {
      const facility = new DomainFacility(ctx, { backend: 'sqlite:concurrent-grant-race', routes: {} })
      const domain = await facility.open(taskDomainSpec)
      const grantsTable = domain.table('grants')
      const authority = await TaskAuthority.open(
        domain,
        { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe', person: ALICE },
        {
          projectCode: 'qinghe',
          sourcePath: dirs.sourceDir,
          publishRoot: dirs.publishDir,
          owners: [ALICE, OWNER2],
          readers: [BOB],
          guidelinesFile: 'guidelines.md',
        },
      )

      // 1. Reverse-order concurrent race on TaskAuthority queue:
      //    independent enrollReader(OWNER2, CHARLIE) queues FIRST, pairing enrollReader(ALICE, CHARLIE, claimId)
      //    queues SECOND in the exact same tick before the first write commits!
      const [independentRes, pairingRes] = await Promise.all([
        authority.enrollReader(OWNER2, CHARLIE),
        authority.enrollReader(ALICE, CHARLIE, { claimId: 'ar_reverse_race_charlie' }),
      ])
      expect(independentRes.changed).toBe(true)
      expect(pairingRes.changed).toBe(false)
      expect(grantsTable.get('qinghe')?.readers).toContain(personKey(CHARLIE))
      expect(grantsTable.get('qinghe')?.readerEnrollmentClaims?.[personKey(CHARLIE)]).toBeUndefined()
      // Compensation with ar_reverse_race_charlie MUST NOT delete the independent grant!
      expect(await authority.rollbackEnrolledReader('qinghe', CHARLIE, { claimId: 'ar_reverse_race_charlie' })).toBe(false)
      expect(grantsTable.get('qinghe')?.readers).toContain(personKey(CHARLIE))

      // 2. Direct KvTable queued-mutator race (pairing reads old row BEFORE an independent KvTable.update commits!):
      const kvFirst = grantsTable.update('qinghe', current => ({
        ...current,
        readers: current.readers.includes(personKey(DAVE)) ? current.readers : [...current.readers, personKey(DAVE)],
      }))
      const kvSecond = authority.enrollReader(ALICE, DAVE, { claimId: 'ar_kv_race_dave' })
      const [, kvPairingRes] = await Promise.all([kvFirst, kvSecond])
      expect(kvPairingRes.changed).toBe(false)
      expect(grantsTable.get('qinghe')?.readers).toContain(personKey(DAVE))
      expect(grantsTable.get('qinghe')?.readerEnrollmentClaims?.[personKey(DAVE)]).toBeUndefined()
      expect(await authority.rollbackEnrolledReader('qinghe', DAVE, { claimId: 'ar_kv_race_dave' })).toBe(false)
      expect(grantsTable.get('qinghe')?.readers).toContain(personKey(DAVE))

      // 3. Concurrent owner revocation ahead of BOTH a new-reader enrollReader AND an already-reader claim-clear enrollReader:
      //    First create a genuinely claimed reader (FRANK) owned by ar_claimed_frank.
      const FRANK = {
        provider: 'feishu' as const, appId: APP_ID, tenantId: TENANT_ID, family: 'open_id' as const, value: 'ou_frank_claimed',
      }
      await authority.enrollReader(ALICE, FRANK, { claimId: 'ar_claimed_frank' })
      expect(grantsTable.get('qinghe')?.readerEnrollmentClaims?.[personKey(FRANK)]).toBe('ar_claimed_frank')

      // Queue OWNER2 revoking ALICE FIRST, then in the same tick ALICE tries to enroll EVE and clear FRANK's claim!
      const pRevokeAlice = authority.revokeMemberKey(OWNER2, personKey(ALICE))
      const pRevokedNewEnroll = authority.enrollReader(ALICE, EVE)
      const pRevokedClaimClear = authority.enrollReader(ALICE, FRANK)
      await expect(pRevokeAlice).resolves.toBe(true)
      await expect(pRevokedNewEnroll).rejects.toThrow('Only a current project owner can enroll participants')
      await expect(pRevokedClaimClear).rejects.toThrow('Only a current project owner can enroll participants')

      // EVE was NOT enrolled, and FRANK's claim was NOT cleared by the revoked owner!
      expect(grantsTable.get('qinghe')?.readers).not.toContain(personKey(EVE))
      expect(grantsTable.get('qinghe')?.readerEnrollmentClaims?.[personKey(FRANK)]).toBe('ar_claimed_frank')

      // Truly owned ar_claimed_frank still compensates cleanly!
      expect(await authority.rollbackEnrolledReader('qinghe', FRANK, { claimId: 'ar_claimed_frank' })).toBe(true)
      expect(grantsTable.get('qinghe')?.readers).not.toContain(personKey(FRANK))
    } finally {
      await sqlite.close()
      unregister()
      await ctx.fiber.dispose()
    }
  })
})

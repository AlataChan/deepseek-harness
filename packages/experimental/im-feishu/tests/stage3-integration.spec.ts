/**
 * End-to-end keyless Stage 3 integration suite over real Unix-socket IPC, real
 * FeishuTransport / IngressService / PublicationIngressBridge, real TenantRuntimeService /
 * TaskAuthority / TeamExecution / RuntimePublicationService, real AgentLoop, and SQLite.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { ClarificationStore, clarificationDomainSpec } from '../src/clarification-store.ts'
import { FeishuTransport, type FeishuEventDispatcherLike } from '../src/feishu-transport.ts'
import { IngressService } from '../src/ingress.ts'
import { TenantIpcClient, TenantIpcServer } from '../src/ipc.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import { linesFromEvents, recallExcerpt } from '../src/private-recall.ts'
import { isPublicationApprovalCardAction } from '../src/publication-card.ts'
import { PublicationIngressBridge } from '../src/publication-ingress.ts'
import { RuntimePublicationService } from '../src/publication-runtime.ts'
import { textPublicationDomainSpec } from '../src/publication-storage.ts'
import { FeishuReplySender } from '../src/reply-senders.ts'
import { TenantRuntimeService, type AgentSessionProvider } from '../src/runtime-service.ts'
import {
  encodeOperatorBindingKey,
  IngressStorage,
  TenantReceiptStorage,
  ingressDomainSpec,
  tenantReceiptDomainSpec,
  type OperatorBindingRecord,
} from '../src/storage.ts'
import { TaskAuthority, taskDomainSpec } from '../src/task-authority.ts'
import { decideTaskTool } from '../src/task-tool-gate.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import { parseOperatorId, parseTargetTenantId } from '../src/types.ts'

const APP_ID = 'cli_stage3_int_app'
const TENANT_ID = 'tenant_stage3_int_org'
const TARGET_TENANT = 'tenant-a'
const OPERATOR_ID = 'operator-feishu-a'
const BOT_OPEN_ID = 'ou_bot_stage3'
const PROJECT_CODE = 'qinghe'
const ORIGIN_GROUP_CHAT = 'oc_group_core'
const WIDER_GROUP_CHAT = 'oc_group_wider'
const MANAGER_DM_CHAT = 'oc_dm_manager'
const COLLAB_DM_CHAT = 'oc_dm_collab'
const READER_DM_CHAT = 'oc_dm_reader'

const MANAGER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_manager_a',
}
const COLLAB: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_collab_b',
}
const READER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_reader_c',
}

class DeterministicStage3Llm extends LlmAdapter {
  nextReply = 'Qinghe checklist v1 (guidelines.md): budget confirmed and ready.'

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    const reply = this.nextReply
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface RecordedFeishuPost {
  readonly receiveId: string
  readonly msgType: 'text' | 'interactive'
  readonly content: Record<string, unknown>
  readonly uuid?: string | undefined
  readonly messageId: string
}

function bindingRecord(chatId: string, senderId: string): OperatorBindingRecord {
  return {
    bindingKey: encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, chatId, senderId),
    operatorId: OPERATOR_ID,
    targetTenantId: TARGET_TENANT,
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId,
    senderId,
    senderFamily: 'open_id',
    authorizedAt: '2026-11-28T00:00:00.000Z',
    revokedAt: null,
  }
}

function extractButtonValue(card: Readonly<Record<string, unknown>>, decision: 'approve' | 'reject'): Record<string, unknown> {
  const body = card.body as { elements: Array<Record<string, unknown>> }
  for (const element of body.elements) {
    if (element.tag !== 'button') continue
    const behaviors = element.behaviors as Array<{ value: Record<string, unknown> }>
    const value = behaviors[0]?.value
    if (value?.decision === decision) return { ...value }
  }
  throw new Error(`Button ${decision} not found`)
}

function makeMessageEvent(input: {
  readonly eventId: string
  readonly messageId: string
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly senderId: string
  readonly text: string
  readonly mentions?: readonly { readonly key: string; readonly name: string; readonly id: { readonly open_id: string } }[]
}): Record<string, unknown> {
  return {
    schema: '2.0',
    header: {
      event_id: input.eventId,
      event_type: 'im.message.receive_v1',
      create_time: String(Date.now()),
      app_id: APP_ID,
      tenant_key: TENANT_ID,
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: input.senderId } },
      message: {
        message_id: input.messageId,
        chat_id: input.chatId,
        chat_type: input.chatType,
        message_type: 'text',
        content: JSON.stringify({ text: input.text }),
        ...(input.mentions ? { mentions: input.mentions } : {}),
      },
    },
  }
}

function makeCardEvent(input: {
  readonly eventId: string
  readonly openMessageId: string
  readonly chatId: string
  readonly operatorOpenId: string
  readonly actionValue: Record<string, unknown>
}): Record<string, unknown> {
  return {
    schema: '2.0',
    header: {
      event_id: input.eventId,
      event_type: 'card.action.trigger',
      app_id: APP_ID,
      tenant_key: TENANT_ID,
      token: 'tok_verified',
    },
    event: {
      operator: {
        operator_id: { open_id: input.operatorOpenId },
        tenant_key: TENANT_ID,
      },
      context: {
        open_message_id: input.openMessageId,
        open_chat_id: input.chatId,
      },
      action: {
        tag: 'button',
        value: input.actionValue,
      },
    },
  }
}

async function createStage3IntegrationHarness() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-stage3-int-'))
  const sourceDir = join(directory, 'source')
  const publishDir = join(directory, 'publish')
  const socketPath = join(directory, 'rpc.sock')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'guidelines.md'), '# Qinghe Guidelines\nConfirm budget and partner letter.\n', 'utf8')
  await writeFile(join(sourceDir, 'public.md'), '# Qinghe Public Project Data\n2026 submission checklist.\n', 'utf8')
  await writeFile(join(sourceDir, 'private-only.md'), 'owner-only confidential note\n', 'utf8')

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
  await ctx.plugin(JsonlSessionPersistence, { root: join(directory, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)

  const runtimeSqlite = new SqliteStorageBackend({ path: join(directory, 'runtime.sqlite'), journalMode: 'wal' })
  const ingressSqlite = new SqliteStorageBackend({ path: join(directory, 'ingress.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('runtime-sqlite', runtimeSqlite)
  ctx.storage.backend.register('ingress-sqlite', ingressSqlite)

  const runtimeFacility = new DomainFacility(ctx, { backend: 'runtime-sqlite', routes: {} })
  const ingressFacility = new DomainFacility(ctx, { backend: 'ingress-sqlite', routes: {} })
  const receipts = new TenantReceiptStorage(await runtimeFacility.open(tenantReceiptDomainSpec))
  const ingressStorage = new IngressStorage(await ingressFacility.open(ingressDomainSpec))

  for (const [chatId, senderId] of [
    [MANAGER_DM_CHAT, MANAGER.value],
    [COLLAB_DM_CHAT, COLLAB.value],
    [READER_DM_CHAT, READER.value],
  ] as const) {
    await ingressStorage.putBinding(bindingRecord(chatId, senderId))
  }

  const llm = new DeterministicStage3Llm()
  ctx.llm.registerAdapter(['fixture'], llm)
  const handles = new Map<string, AgentHandle>()
  const agentProvider: AgentSessionProvider = {
    async getOrCreateAgent(conversationKey, _operator, signal, reservedSessionId, executionCwd) {
      let handle = handles.get(conversationKey)
      if (!handle) {
        handle = await ctx.agents.create({
          sessionId: reservedSessionId ?? SessionId(randomUUID()),
          meta: { cwd: executionCwd ?? directory },
          agentOptions: { provider: 'fixture', model: 'fixture' },
          signal,
        })
        handles.set(conversationKey, handle)
      }
      return handle.agent
    },
    async readSessionLog(sessionId) {
      if (!await ctx.sessionPersistence.stat(sessionId)) return undefined
      const stored = await ctx.sessionPersistence.open(sessionId, 'read')
      try {
        return { id: sessionId, events: (await stored.read(0, 5000)).events }
      } finally {
        await stored.close()
      }
    },
    async flushSession(sessionId) {
      const session = ctx.sessions.get(sessionId)
      if (session) await ctx.sessions.flush(session)
    },
    async flushSessions() {
      for (const handle of handles.values()) {
        if (ctx.sessions.get(handle.agent.session.id)) await ctx.sessions.flush(handle.agent.session)
      }
    },
  }

  const share = {
    projectCode: PROJECT_CODE,
    sourcePath: sourceDir,
    publishRoot: publishDir,
    owners: [MANAGER],
    readers: [COLLAB, READER],
    guidelinesFile: 'guidelines.md',
    groupReadable: true,
  }
  const participantChats = [
    { personKey: personKey(COLLAB), chatId: COLLAB_DM_CHAT },
    { personKey: personKey(READER), chatId: READER_DM_CHAT },
  ]
  const taskDomain = await runtimeFacility.open(taskDomainSpec)
  const tasks = await TaskAuthority.open(
    taskDomain,
    { assistantId: 'assistant-a', chatId: MANAGER_DM_CHAT, projectCode: PROJECT_CODE, person: MANAGER },
    share,
    participantChats,
    { reconcileConfiguredGrants: true },
  )
  await tasks.execute({
    operation: 'refresh',
    deliveryKey: 'seed-refresh-1',
    requestId: randomUUID(),
    prompt: 'im-op:refresh',
    person: MANAGER,
    assistantId: 'assistant-a',
    projectCode: PROJECT_CODE,
    audienceChatId: MANAGER_DM_CHAT,
  })

  const route = { provider: 'fixture', model: 'fixture' }
  const teams = new TeamExecution(
    await runtimeFacility.open(teamDomainSpec),
    share,
    {
      workspaceId: 'workspace-a',
      groupChatId: ORIGIN_GROUP_CHAT,
      leadRoute: route,
      seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
      boundDm: { personKey: personKey(MANAGER), chatId: MANAGER_DM_CHAT },
      participantChats,
      audienceMode: 'ingress',
    },
    () => Promise.resolve(undefined),
    () => tasks.grantKeys(),
    () => tasks.currentSnapshot(),
    60_000,
  )

  const clarifications = new ClarificationStore(await runtimeFacility.open(clarificationDomainSpec))
  const pubService = new RuntimePublicationService({
    tenantId: parseTargetTenantId(TARGET_TENANT),
    domain: await runtimeFacility.open(textPublicationDomainSpec),
    config: {
      managers: [{
        personId: 'person-manager-a',
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        family: 'open_id',
        value: MANAGER.value,
        displayName: 'Manager A',
      }],
      managerDmChats: [{ personKey: personKey(MANAGER), chatId: MANAGER_DM_CHAT }],
      destinations: [{
        chatId: WIDER_GROUP_CHAT,
        chatKind: 'group',
        label: 'Qinghe Wider Group',
        sourceReadable: true,
      }],
      ownBotSenderId: BOT_OPEN_ID,
      audienceMaxAgeMs: 60_000,
      maxRecords: 64,
      maxPendingApprovals: 16,
      approvalTtlMs: 300_000,
      maxSummaryBytes: 8192,
      maxSendAttempts: 3,
      maxAuditEntries: 32,
      locale: 'zh',
      maxCardBytes: 20_000,
      maxElementTextChars: 8_000,
    },
    tasks,
    teams,
  })
  await pubService.reconcileStartup()

  const runtime = new TenantRuntimeService(
    {
      tenantId: parseTargetTenantId(TARGET_TENANT),
      operatorIds: [parseOperatorId(OPERATOR_ID)],
      shutdownTimeoutMs: 5000,
      maxActiveDeliveries: 2,
    },
    receipts,
    agentProvider,
    tasks,
    {
      clarifications,
      conversationDirectory: directory,
      clarificationTtlMs: 60_000,
      recall: (sessionIds, query) => recallExcerpt(sessionIds, query, async (sessionId) => {
        const log = await agentProvider.readSessionLog(SessionId(sessionId))
        return log ? linesFromEvents(log.events) : []
      }),
    },
    teams,
    {
      spawnSeats: async (_leadSessionId, seats) => seats.map(seat => ({ name: seat.name, sessionId: `seat-${randomUUID()}` })),
    },
    pubService,
  )

  const ipcServer = new TenantIpcServer(
    {
      expectedTenantId: TARGET_TENANT,
      expectedWorkspaceId: 'workspace-a',
      socketPath,
      releaseOnDisconnect: true,
    },
    undefined,
    runtime,
  )
  await ipcServer.listen()

  const ipcClient = new TenantIpcClient({
    socketPath,
    ingressId: 'stage3-test-ingress',
    targetTenantId: TARGET_TENANT,
    workspaceId: 'workspace-a',
  })
  await ipcClient.connect()

  // Synthetic Feishu HTTP/WS boundary state
  const state = {
    membersByChat: new Map<string, {
      readonly complete: boolean
      readonly items: readonly { readonly member_id_type: string; readonly member_id: string; readonly tenant_key: string }[]
    }>([
      [ORIGIN_GROUP_CHAT, {
        complete: true,
        items: [
          { member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: COLLAB.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: READER.value, tenant_key: TENANT_ID },
        ],
      }],
      [WIDER_GROUP_CHAT, {
        complete: true,
        items: [
          { member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: COLLAB.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: READER.value, tenant_key: TENANT_ID },
        ],
      }],
    ]),
    posts: [] as RecordedFeishuPost[],
    nextPostBehavior: null as null | ((payload: { receive_id: string; msg_type: string; uuid?: string }) => Promise<Response | 'throw-network'>),
  }

  let msgSeq = 0
  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok_stage3', expire: 7200 })
    }
    if (url.pathname.startsWith('/open-apis/im/v1/chats/') && url.pathname.endsWith('/members')) {
      const chatId = decodeURIComponent(url.pathname.slice('/open-apis/im/v1/chats/'.length, -'/members'.length))
      const spec = state.membersByChat.get(chatId)
      if (!spec) return Response.json({ code: 404, msg: 'chat not found' }, { status: 404 })
      return Response.json({
        code: 0,
        msg: 'ok',
        data: {
          items: spec.items,
          has_more: !spec.complete,
          member_total: spec.items.length,
        },
      })
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as {
        receive_id: string
        msg_type: 'text' | 'interactive'
        content: string
        uuid?: string
      }
      if (state.nextPostBehavior) {
        const override = await state.nextPostBehavior(body)
        if (override === 'throw-network') throw new Error('Simulated socket reset after request sent')
        return override
      }
      msgSeq += 1
      const messageId = `om_feishu_${msgSeq}`
      state.posts.push({
        receiveId: body.receive_id,
        msgType: body.msg_type,
        content: JSON.parse(body.content) as Record<string, unknown>,
        ...(body.uuid !== undefined ? { uuid: body.uuid } : {}),
        messageId,
      })
      return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } })
    }
    throw new Error(`Unexpected Feishu URL: ${url.toString()}`)
  }

  const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
  const fakeDispatcher: FeishuEventDispatcherLike = {
    register(map) {
      Object.assign(handlers, map)
      return this
    },
    invoke(data) {
      const payload = data as { header?: { event_type?: string } }
      const eventType = payload.header?.event_type ?? 'im.message.receive_v1'
      const fn = handlers[eventType]
      if (!fn) throw new Error(`No handler for ${eventType}`)
      return fn(data)
    },
  }

  const projectGroup = {
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId: ORIGIN_GROUP_CHAT,
    botOpenId: BOT_OPEN_ID,
    operatorId: OPERATOR_ID,
    targetTenantId: TARGET_TENANT,
    memberIdType: 'open_id' as const,
  }

  const refs: { ingress?: IngressService; pubBridge?: PublicationIngressBridge } = {}

  const transport = new FeishuTransport(
    {
      appId: APP_ID,
      appSecret: 'secret_stage3_test',
      projectGroup,
    },
    {
      handleIncomingMessage: (event) => {
        if (!refs.ingress) throw new Error('Ingress not initialized')
        return refs.ingress.handleIncomingMessage(event)
      },
    },
    {
      handleCardAction: (action, raw) => {
        if (isPublicationApprovalCardAction(action.actionValue)) {
          if (!refs.pubBridge) throw new Error('Publication bridge not initialized')
          return refs.pubBridge.handleRawCardAction(raw)
        }
        return Promise.resolve({ success: false, toast: 'Tool approvals are disabled in this deployment.' })
      },
    },
    {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => fakeDispatcher,
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
      },
    },
  )

  const makePubBridge = () => new PublicationIngressBridge({
    config: {
      targetTenantId: TARGET_TENANT,
      expectedAppId: APP_ID,
      expectedTenantId: TENANT_ID,
      memberIdType: 'open_id',
      locale: 'zh',
      maxPendingCallbacks: 32,
      maxPromptsPerPoll: 8,
    },
    storage: ingressStorage,
    getClient: async () => ipcClient,
    listChatMembers: req => transport.listChatMembers(req),
    sendInteractiveCard: (chatId, card, options) => transport.sendInteractiveCard(chatId, card, options),
    sendTextMessage: req => transport.sendTextMessage(req),
  })
  const pubBridge = makePubBridge()
  refs.pubBridge = pubBridge

  const ingress = new IngressService(
    {
      maxStoredDeliveries: 200,
      maxPendingAdmissions: 32,
      maxPromptBytes: 65_536,
      maxReplyBytes: 65_536,
      maxEventAgeMs: 300_000,
      maxFutureSkewMs: 60_000,
      maxOutboxAttempts: 5,
    },
    ingressStorage,
    { getClient: async () => ipcClient },
    new FeishuReplySender(transport),
    projectGroup,
    {
      fetchGroupMembers: routeCfg => transport.listChatMembers({
        chatId: routeCfg.chatId,
        memberIdType: routeCfg.memberIdType ?? 'open_id',
        tenantId: routeCfg.tenantId,
      }),
    },
    pubBridge,
  )
  refs.ingress = ingress

  await transport.start()

  const pumpUntil = async (predicate: () => boolean, label: string) => {
    await vi.waitFor(async () => {
      await ingress.dispatchPending()
      await pubBridge.pollPending()
      expect(predicate(), label).toBe(true)
    }, { timeout: 5000, interval: 25 })
  }

  const runCompletedGroupTask = async (eventSuffix: string, prompt: string, replyText: string) => {
    llm.nextReply = replyText
    const beforeCount = state.posts.length
    await transport.onIncomingMessageEvent(makeMessageEvent({
      eventId: `evt_group_${eventSuffix}`,
      messageId: `om_group_${eventSuffix}`,
      chatId: ORIGIN_GROUP_CHAT,
      chatType: 'group',
      senderId: COLLAB.value,
      text: `@_user_1 ${prompt}`,
      mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
    }))
    await pumpUntil(
      () => state.posts.slice(beforeCount).some(p => p.receiveId === ORIGIN_GROUP_CHAT && p.msgType === 'text'),
      `group task ${eventSuffix} reply`,
    )
    const completed = teams.listTasks().find(t => t.resultText === replyText && t.state === 'completed')
    if (!completed) throw new Error(`Expected completed team task for ${eventSuffix}`)
    return completed
  }

  const close = async () => {
    await transport.close().catch(() => undefined)
    await pubBridge.close().catch(() => undefined)
    await ingress.close().catch(() => undefined)
    await ipcClient.close().catch(() => undefined)
    await ipcServer.close().catch(() => undefined)
    await runtime.handleClientDisconnected().catch(() => undefined)
    for (const handle of handles.values()) await handle.dispose().catch(() => undefined)
    await ctx.fiber.dispose()
    await runtimeSqlite.close()
    await ingressSqlite.close()
    await rm(directory, { recursive: true, force: true })
  }

  return {
    directory,
    taskDomain,
    state,
    llm,
    tasks,
    teams,
    clarifications,
    pubService,
    ingressStorage,
    ingress,
    transport,
    ipcClient,
    pubBridge,
    makePubBridge,
    pumpUntil,
    runCompletedGroupTask,
    close,
  }
}

describe('Stage 3 multi-person runtime, ingress, and IPC integration', () => {
  it('completes widened text publication over real IPC with Card 2.0 manager approval, uuid idempotency, and replay/cross-group safety', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      const summary = '青禾申报清单 v1（guidelines.md）：预算表与合作函已核对，可扩大发布。'
      const task = await h.runCompletedGroupTask('pub_happy', '帮我看看青禾申报还缺什么', summary)

      // Collaborator requests widened publication to WIDER_GROUP_CHAT in the origin project group
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_pub_1',
        messageId: 'om_req_pub_1',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))

      // Wait until the Card 2.0 approval prompt is sent ONLY to Manager's verified private DM
      await h.pumpUntil(
        () => h.state.posts.some(p => p.msgType === 'interactive' && p.receiveId === MANAGER_DM_CHAT),
        'manager DM approval card',
      )
      const cardPost = h.state.posts.find(p => p.msgType === 'interactive')
      expect(cardPost).toBeDefined()
      if (!cardPost) throw new Error('expected approval card')
      expect(cardPost.receiveId).toBe(MANAGER_DM_CHAT)
      expect(cardPost.uuid).toMatch(/^prm_[0-9a-f]{40}$/)
      expect(JSON.stringify(cardPost.content)).toContain(summary)
      expect(cardPost.content).toMatchObject({ schema: '2.0', config: { enable_forward: false } })

      const approveValue = extractButtonValue(cardPost.content, 'approve')

      // 1. Disabled tool approvals fail closed with zero tool execution
      const toolApprovalRes = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_tool_disabled',
        openMessageId: cardPost.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: { kind: 'approval', actionId: randomUUID(), decision: 'allow' },
      }))
      expect(toolApprovalRes).toMatchObject({ toast: { type: 'warning' } })

      // 2. Non-manager (Collaborator) and cross-group replay are rejected with zero widened send
      const collabClick = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_collab_click',
        openMessageId: cardPost.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: COLLAB.value,
        actionValue: approveValue,
      }))
      expect(collabClick).toMatchObject({ toast: { type: 'warning' } })

      const crossGroupClick = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_cross_group_click',
        openMessageId: cardPost.messageId,
        chatId: WIDER_GROUP_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: approveValue,
      }))
      expect(crossGroupClick).toMatchObject({ toast: { type: 'warning' } })
      expect(h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT)).toHaveLength(0)

      // 3. Verified Manager approves in their private DM -> exact text published once with pub_* uuid
      const mgrApprove = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_mgr_approve_1',
        openMessageId: cardPost.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: approveValue,
      }))
      expect(mgrApprove).toMatchObject({ toast: { type: 'info' } })

      await h.pumpUntil(
        () => h.state.posts.some(p => p.receiveId === WIDER_GROUP_CHAT && p.msgType === 'text'),
        'widened group text publication',
      )
      const widenedPosts = h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT && p.msgType === 'text')
      expect(widenedPosts).toHaveLength(1)
      expect(widenedPosts[0]?.content).toEqual({ text: summary })
      expect(widenedPosts[0]?.uuid).toMatch(/^pub_[0-9a-f]{40}$/)

      // 4. Replaying the consumed callback fails closed with zero extra widened sends
      const replayRes = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_mgr_approve_1',
        openMessageId: cardPost.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: approveValue,
      }))
      expect(replayRes).toMatchObject({ toast: { type: 'warning' } })
      await h.pubBridge.pollPending()
      expect(h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT && p.msgType === 'text')).toHaveLength(1)
    } finally {
      await h.close()
    }
  })

  it('denies unsupported file widening, suppresses queued sends on outsider/incomplete/revocation, and blocks revoked manager DM cards', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      const task = await h.runCompletedGroupTask('sup_checks', '帮我看看青禾申报还缺什么', '青禾核对摘要 v1（guidelines.md）')

      // 1. File widening request always fails closed with zero publication record and zero approval card
      const beforePosts = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_file_deny',
        messageId: 'om_file_deny',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish-file ${task.taskId} ${WIDER_GROUP_CHAT} budget.pdf`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforePosts).some(p => p.receiveId === ORIGIN_GROUP_CHAT),
        'file widening denial reply',
      )
      expect(h.pubService.listPublications()).toHaveLength(0)
      expect(h.state.posts.filter(p => p.msgType === 'interactive')).toHaveLength(0)

      // 2. Approve widened text, then add ungranted outsider before send -> suppressed with zero widened send
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_outsider',
        messageId: 'om_req_outsider',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      await h.pumpUntil(
        () => h.state.posts.filter(p => p.msgType === 'interactive').length === 1,
        'outsider test card sent',
      )
      const card1 = h.state.posts.find(p => p.msgType === 'interactive')
      if (!card1) throw new Error('expected card1')
      await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_approve_outsider',
        openMessageId: card1.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: extractButtonValue(card1.content, 'approve'),
      }))
      h.state.membersByChat.set(WIDER_GROUP_CHAT, {
        complete: true,
        items: [
          { member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: COLLAB.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: 'ou_outsider_e', tenant_key: TENANT_ID },
        ],
      })
      await h.pubBridge.pollPending()
      expect(h.pubService.listPublications()[0]).toMatchObject({ state: 'suppressed', denialCode: 'audience_ungranted_member' })
      expect(h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT)).toHaveLength(0)

      // Restore clean membership for next check: incomplete pagination before send -> audience_incomplete
      h.state.membersByChat.set(WIDER_GROUP_CHAT, {
        complete: true,
        items: [
          { member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: COLLAB.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: READER.value, tenant_key: TENANT_ID },
        ],
      })
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_incomplete',
        messageId: 'om_req_incomplete',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      await h.pumpUntil(
        () => h.state.posts.filter(p => p.msgType === 'interactive').length === 2,
        'incomplete test card sent',
      )
      const card2 = h.state.posts.filter(p => p.msgType === 'interactive')[1]
      if (!card2) throw new Error('expected card2')
      await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_approve_incomplete',
        openMessageId: card2.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: extractButtonValue(card2.content, 'approve'),
      }))
      h.state.membersByChat.set(WIDER_GROUP_CHAT, {
        complete: false,
        items: [{ member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID }],
      })
      await h.pubBridge.pollPending()
      expect(h.pubService.listPublications().find(p => p.approvalChannel.openMessageId === card2.messageId))
        .toMatchObject({ state: 'suppressed', denialCode: 'audience_incomplete' })
      expect(h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT)).toHaveLength(0)

      // 3. Revoking Manager DM binding on ingress BEFORE prompt poll suppresses pending card with ZERO send
      h.state.membersByChat.set(WIDER_GROUP_CHAT, {
        complete: true,
        items: [
          { member_id_type: 'open_id', member_id: MANAGER.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: COLLAB.value, tenant_key: TENANT_ID },
          { member_id_type: 'open_id', member_id: READER.value, tenant_key: TENANT_ID },
        ],
      })
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_revoked_dm',
        messageId: 'om_req_revoked_dm',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      // Dispatch only the request command (do NOT poll approval cards yet)
      await h.ingress.dispatchPending()
      expect(h.pubService.listPublications().some(p => p.state === 'pending_approval')).toBe(true)
      const cardsBeforeRevoke = h.state.posts.filter(p => p.msgType === 'interactive').length
      // Revoke Manager's private DM binding on ingress -> cascades revokeAndSuppress, zero card sent
      await h.ingress.revokeBinding(encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, MANAGER_DM_CHAT, MANAGER.value))
      await h.pubBridge.pollPending()
      expect(h.state.posts.filter(p => p.msgType === 'interactive')).toHaveLength(cardsBeforeRevoke)
      expect(h.pubService.listPublications().every(p => p.state === 'suppressed')).toBe(true)
    } finally {
      await h.close()
    }
  })

  it('recovers 429 retry with identical uuid and holds uncertain send/prompt until explicit manager reconciliation', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      const summary = '青禾不确定性恢复摘要 v1（guidelines.md）'
      const task = await h.runCompletedGroupTask('uncertain_recovery', '帮我看看青禾申报还缺什么', summary)

      // Request widened publication and approve
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_retry',
        messageId: 'om_req_retry',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      await h.pumpUntil(() => h.state.posts.some(p => p.msgType === 'interactive'), 'retry card sent')
      const card = h.state.posts.find(p => p.msgType === 'interactive')
      if (!card) throw new Error('expected card')
      await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_approve_retry',
        openMessageId: card.messageId,
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: extractButtonValue(card.content, 'approve'),
      }))

      // Attempt 1 returns HTTP 429 -> retry_pending; Attempt 2 throws network reset -> uncertain!
      const seenUuids: string[] = []
      let widerAttempts = 0
      h.state.nextPostBehavior = async (body) => {
        if (body.receive_id !== WIDER_GROUP_CHAT) {
          return Response.json({ code: 0, msg: 'ok', data: { message_id: `om_aux_${Date.now()}` } })
        }
        widerAttempts += 1
        if (body.uuid) seenUuids.push(body.uuid)
        if (widerAttempts === 1) {
          return Response.json({ code: 99991400, msg: 'rate limited' }, { status: 429 })
        }
        return 'throw-network'
      }

      await h.pubBridge.pollPending()
      const pub = h.pubService.listPublications()[0]
      expect(pub?.state).toBe('retry_pending')

      await h.pubBridge.pollPending()
      expect(h.pubService.listPublications()[0]?.state).toBe('uncertain')
      expect(seenUuids).toHaveLength(2)
      expect(seenUuids[0]).toBe(seenUuids[1])

      // Subsequent polls NEVER auto-replay an uncertain delivery
      h.state.nextPostBehavior = null
      await h.pubBridge.pollPending()
      expect(h.state.posts.filter(p => p.receiveId === WIDER_GROUP_CHAT)).toHaveLength(0)

      // Manager explicitly reconciles via im-op:reconcile-publication confirmed_not_sent_retry -> retries with identical uuid
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_reconcile_pub',
        messageId: 'om_reconcile_pub',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:reconcile-publication ${pub?.publicationId ?? ''} confirmed_not_sent_retry`,
      }))
      await h.pumpUntil(
        () => h.state.posts.some(p => p.receiveId === WIDER_GROUP_CHAT && p.msgType === 'text'),
        'reconciled retry sent',
      )
      const sentPost = h.state.posts.find(p => p.receiveId === WIDER_GROUP_CHAT && p.msgType === 'text')
      expect(sentPost?.uuid).toBe(seenUuids[0])
      expect(h.pubService.listPublications()[0]?.state).toBe('sent')

      // Simulate abandoned in_flight approval prompt across ingress restart (runtime stays resident!)
      const task2 = await h.runCompletedGroupTask('prompt_crash', '帮我看看青禾申报还缺什么', '青禾审批卡崩溃恢复 v1')
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_req_prompt_crash',
        messageId: 'om_req_prompt_crash',
        chatId: ORIGIN_GROUP_CHAT,
        chatType: 'group',
        senderId: COLLAB.value,
        text: `@_user_1 im-op:publish ${task2.taskId} ${WIDER_GROUP_CHAT}`,
        mentions: [{ key: '@_user_1', name: '文书组', id: { open_id: BOT_OPEN_ID } }],
      }))
      await h.ingress.dispatchPending()
      // Claim prompt without settling (simulating ingress crash right after HTTP accept before settle_prompt)
      const claimed = await h.ipcClient.publicationAction({
        op: 'poll_and_claim_prompt',
        activeDmBindings: [...h.pubBridge.collectActiveDmBindings()],
      })
      expect(claimed.op === 'poll_and_claim_prompt' && claimed.claimed !== null).toBe(true)
      const crashedPubId = claimed.op === 'poll_and_claim_prompt' ? claimed.claimed?.publicationId : undefined
      expect(crashedPubId).toBeDefined()

      // Fresh PublicationIngressBridge boots (simulating ingress restart): reconciles in_flight -> uncertain, zero duplicate card
      const cardsBeforeRestart = h.state.posts.filter(p => p.msgType === 'interactive').length
      const restartedBridge = h.makePubBridge()
      await restartedBridge.pollPending()
      expect(h.state.posts.filter(p => p.msgType === 'interactive')).toHaveLength(cardsBeforeRestart)
      expect(h.pubService.listPublications().find(p => p.publicationId === crashedPubId)?.approvalChannel.promptState)
        .toBe('uncertain')
      await restartedBridge.close()
    } finally {
      await h.close()
    }
  })

  it('isolates multi-person private DM recall on the same assistant, rejects wrong-person clarifications, and revokes Room access cleanly', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      // 1. Manager A records a private DM exchange containing CANARY-DM-P1 with assistant-a
      h.llm.nextReply = '已记下：青禾内部截止日期是 2026-12-19（CANARY-DM-P1）。'
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_dm_a_1',
        messageId: 'om_dm_a_1',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: '请记一下青禾项目的内部提交时间定在 2026-12-19，标记 CANARY-DM-P1。',
      }))
      await h.pumpUntil(
        () => h.state.posts.some(p => p.receiveId === MANAGER_DM_CHAT && String(p.content.text).includes('CANARY-DM-P1')),
        'Manager A DM reply',
      )

      // 2. Collaborator B uses the EXACT SAME named assistant-a in Collaborator B's private DM
      h.llm.nextReply = '已记下你的个人记录（CANARY-DM-P2）。'
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_dm_b_1',
        messageId: 'om_dm_b_1',
        chatId: COLLAB_DM_CHAT,
        chatType: 'p2p',
        senderId: COLLAB.value,
        text: '这是我的个人备忘 CANARY-DM-P2。',
      }))
      await h.pumpUntil(
        () => h.state.posts.some(p => p.receiveId === COLLAB_DM_CHAT && String(p.content.text).includes('CANARY-DM-P2')),
        'Collaborator B DM reply',
      )

      // Collaborator B asks the same assistant for the deadline mentioned in Manager A's DM -> zero leakage!
      const beforeRecallB = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_dm_b_recall',
        messageId: 'om_dm_b_recall',
        chatId: COLLAB_DM_CHAT,
        chatType: 'p2p',
        senderId: COLLAB.value,
        text: '上次说的截止日期是什么时候？',
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRecallB).some(p => p.receiveId === COLLAB_DM_CHAT),
        'Collaborator B negative recall reply',
      )
      const bPost = h.state.posts.slice(beforeRecallB).find(p => p.receiveId === COLLAB_DM_CHAT)
      const bRecallText = typeof bPost?.content.text === 'string' ? bPost.content.text : ''
      expect(bRecallText).toContain('我没有在可读取的记录里找到答案')
      expect(bRecallText).not.toContain('CANARY-DM-P1')
      expect(bRecallText).not.toContain('2026-12-19')

      // Manager A asking the same question DOES recall CANARY-DM-P1
      const beforeRecallA = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_dm_a_recall',
        messageId: 'om_dm_a_recall',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: '上次说的截止日期是什么时候？',
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRecallA).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Manager A recall reply',
      )
      const aPost = h.state.posts.slice(beforeRecallA).find(p => p.receiveId === MANAGER_DM_CHAT)
      const aRecallText = typeof aPost?.content.text === 'string' ? aPost.content.text : ''
      expect(aRecallText).toContain('CANARY-DM-P1')

      // 3. Wrong-person clarification answer in group fails closed without mutating the pending question
      const groupTask = await h.runCompletedGroupTask('room_revoke', '帮我看看青禾申报还缺什么', '青禾群组结果 v1')
      const question = await h.clarifications.askFact({
        questionDeliveryKey: groupTask.deliveryKey,
        personKey: personKey(COLLAB),
        chatId: ORIGIN_GROUP_CHAT,
        senderId: COLLAB.value,
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        taskId: groupTask.taskId,
        sessionId: groupTask.leadSessionId,
        callId: 'call_stage3_clarify',
        questionText: '请确认项目联系人姓名',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      await expect(h.clarifications.accept({
        questionId: question.id,
        deliveryKey: 'evt_wrong_person_answer',
        personKey: personKey(READER),
        chatId: ORIGIN_GROUP_CHAT,
        senderId: READER.value,
        taskId: groupTask.taskId,
        answerText: '答复：我是无关同事',
        nextRequestId: randomUUID(),
        now: new Date().toISOString(),
      })).rejects.toThrow()
      expect(h.clarifications.pending(personKey(COLLAB), ORIGIN_GROUP_CHAT, new Date().toISOString())).toHaveLength(1)

      // 4. Reader C pairs Desktop Team Room, reads group task, then Owner revokes Reader C via im-op:revoke -> Room denied!
      const connectionId = randomUUID()
      const challenge = await h.teams.beginPairing(connectionId)
      const beforePair = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_reader_pair',
        messageId: 'om_reader_pair',
        chatId: READER_DM_CHAT,
        chatType: 'p2p',
        senderId: READER.value,
        text: `im-op:room ${challenge.code}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforePair).some(p => p.receiveId === READER_DM_CHAT),
        'Reader C room pairing confirmation',
      )
      const beforeRevokeRoom = await h.teams.readRoom(connectionId, groupTask.taskId)
      expect(beforeRevokeRoom.kind).toBe('ready')
      if (beforeRevokeRoom.kind === 'ready') {
        expect(beforeRevokeRoom.view.taskId).toBe(groupTask.taskId)
      }

      // Owner revokes Reader C via im-op:revoke -> grant removed immediately, Room read fails closed
      const beforeRevokeCmd = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_owner_revoke_c',
        messageId: 'om_owner_revoke_c',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:revoke ${READER.value}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRevokeCmd).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Owner revoke confirmation',
      )
      const afterRevokeRoom = await h.teams.readRoom(connectionId, groupTask.taskId)
      expect(afterRevokeRoom.kind).not.toBe('ready')
      expect(h.tasks.roleInProject(READER)).toBe('absent')
    } finally {
      await h.close()
    }
  })

  it('enforces child-agent (team-seat) file and tool confinement and denies tool approval callbacks when disabled by default', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      const task1 = await h.runCompletedGroupTask('confine_1', '帮我看看青禾申报一还缺什么', '公开申报核对完成')
      const task2 = await h.runCompletedGroupTask('confine_2', '帮我看看青禾申报二还缺什么', '项目简报完成')
      const siblingDraftFile = join(task2.draftPath, 'sibling-secret.md')
      await writeFile(siblingDraftFile, 'sibling draft content\n', 'utf8')
      const privateDmSessionFile = join(h.directory, 'sessions', 'private-dm-leak.jsonl')
      await writeFile(privateDmSessionFile, '{"canary":"CANARY-DM-P1"}\n', 'utf8')

      const task1Paths = {
        snapshotPath: task1.snapshotPath,
        draftPath: task1.draftPath,
        cwd: task1.draftPath,
        readableSnapshotFiles: ['guidelines.md', 'public.md'],
      }

      // Allowed for child seat: approved group snapshot file + own task draft write + bounded team coordination
      expect(await decideTaskTool(task1Paths, 'read', { file_path: join(task1.snapshotPath, 'public.md') }, 'team-seat'))
        .toEqual({ kind: 'allow' })
      expect(await decideTaskTool(task1Paths, 'write', { file_path: join(task1.draftPath, 'seat-notes.md') }, 'team-seat'))
        .toEqual({ kind: 'allow' })
      expect(await decideTaskTool(task1Paths, 'team_task_update', { taskId: '1', status: 'completed' }, 'team-seat'))
        .toEqual({ kind: 'allow' })

      // Denied fail-closed for child seat: private DM log, sibling task draft, unapproved private project file, ask_user_question, bash
      expect((await decideTaskTool(task1Paths, 'read', { file_path: privateDmSessionFile }, 'team-seat')).kind).toBe('deny')
      expect((await decideTaskTool(task1Paths, 'read', { file_path: siblingDraftFile }, 'team-seat')).kind).toBe('deny')
      expect((await decideTaskTool(task1Paths, 'read', { file_path: join(task1.snapshotPath, 'private-only.md') }, 'team-seat')).kind)
        .toBe('deny')
      expect((await decideTaskTool(task1Paths, 'ask_user_question', { questions: [] }, 'team-seat')).kind).toBe('deny')
      expect((await decideTaskTool(task1Paths, 'bash', { command: 'cat /etc/passwd' }, 'team-seat')).kind).toBe('deny')

      // Tool approval card callback fails closed when Stage 3 default keeps tool approvals OFF
      const toolApprovalCallback = await h.transport.onCardActionEvent(makeCardEvent({
        eventId: 'evt_tool_approval_disabled_2',
        openMessageId: 'om_tool_card',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER.value,
        actionValue: { kind: 'approval', actionId: randomUUID(), decision: 'allow' },
      }))
      expect(toolApprovalCallback).toMatchObject({ toast: { type: 'warning' } })
    } finally {
      await h.close()
    }
  })

  it('supports Stage 2->3 boot grant reconciliation and owner add/revoke/sole-owner-guard/restore with retained sessions and read-time checks', async () => {
    const h = await createStage3IntegrationHarness()
    try {
      const EXTRA: VerifiedPerson = {
        provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_extra_d',
      }

      // 1. Reader C creates a retained private DM exchange + pairs Desktop Room on a completed group task
      const groupTask = await h.runCompletedGroupTask('grant_cycle', '帮我看看青禾授权演练还缺什么', '青禾授权演练清单 v1')
      h.llm.nextReply = '已记下读者 C 的内部截止日期是 2026-12-22（CANARY-READER-C）。'
      const beforeReaderDm = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_reader_dm_1',
        messageId: 'om_reader_dm_1',
        chatId: READER_DM_CHAT,
        chatType: 'p2p',
        senderId: READER.value,
        text: '请记一下我的个人提交时间定在 2026-12-22，标记 CANARY-READER-C。',
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeReaderDm).some(p => p.receiveId === READER_DM_CHAT),
        'Reader C DM record',
      )

      const connectionId = randomUUID()
      const challenge = await h.teams.beginPairing(connectionId)
      const beforePair = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_reader_pair_cycle',
        messageId: 'om_reader_pair_cycle',
        chatId: READER_DM_CHAT,
        chatType: 'p2p',
        senderId: READER.value,
        text: `im-op:room ${challenge.code}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforePair).some(p => p.receiveId === READER_DM_CHAT),
        'Reader C room pair confirmation',
      )
      expect((await h.teams.readRoom(connectionId, groupTask.taskId)).kind).toBe('ready')

      // 2. Owner cannot revoke the sole project owner (either directly or via im-op:revoke)
      const beforeSoleGuard = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_sole_owner_guard',
        messageId: 'om_sole_owner_guard',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:revoke ${MANAGER.value}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeSoleGuard).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Sole owner protection reply',
      )
      const soleReply = h.state.posts.slice(beforeSoleGuard).find(p => p.receiveId === MANAGER_DM_CHAT)
      expect(String(soleReply?.content.text)).toContain('禁止撤销唯一项目 owner')
      expect(h.tasks.roleInProject(MANAGER)).toBe('owner')

      // 3. Non-owner and group-chat im-op:enroll / im-op:revoke are rejected fail-closed
      const groupEnrollRes = await h.ipcClient.publicationAction({
        op: 'enroll_participant',
        deliveryKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, ORIGIN_GROUP_CHAT, MANAGER.value, 'evt_grp_enroll', 'group', MANAGER.value, '', '']),
        operatorId: OPERATOR_ID,
        target: EXTRA.value,
      })
      expect(groupEnrollRes).toMatchObject({ op: 'enroll_participant', ok: false, code: 'owner_dm_required' })

      // 4. Owner enrolls a brand-new 4th participant (EXTRA) via im-op:enroll without touching SQLite
      const beforeEnroll = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_owner_enroll_d',
        messageId: 'om_owner_enroll_d',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:enroll ${EXTRA.value}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeEnroll).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Owner enroll EXTRA confirmation',
      )
      expect(h.tasks.roleInProject(EXTRA)).toBe('reader')

      // 5. Owner revokes Reader C -> immediate read-time denial across Room + DM recall while session stays retained!
      const beforeRevoke = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_revoke_reader_cycle',
        messageId: 'om_revoke_reader_cycle',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:revoke ${READER.value}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRevoke).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Owner revoke Reader C reply',
      )
      expect(h.tasks.roleInProject(READER)).toBe('absent')
      expect((await h.teams.readRoom(connectionId, groupTask.taskId)).kind).toBe('revoked')

      // Reader C tries to recall retained DM while revoked -> rejected immediately at read/admission time (0 DM reply sent!)
      const beforeRevokedRecall = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_revoked_reader_recall',
        messageId: 'om_revoked_reader_recall',
        chatId: READER_DM_CHAT,
        chatType: 'p2p',
        senderId: READER.value,
        text: '还记得上次说的个人备忘吗？',
      }))
      await h.pumpUntil(
        () => h.ingressStorage.listDeliveries().some(
          d => d.deliveryKey.includes('evt_revoked_reader_recall') && d.status === 'failed',
        ),
        'Revoked reader DM recall rejected at read/admission time',
      )
      expect(h.state.posts.slice(beforeRevokedRecall).filter(p => p.receiveId === READER_DM_CHAT)).toHaveLength(0)

      // 6. Boot reconciliation against existing durable grant row preserves owner-revoked Reader C while enrolling new config readers!
      const CONFIG_NEW: VerifiedPerson = {
        provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: 'ou_config_e',
      }
      const reopened = await TaskAuthority.open(
        h.taskDomain,
        h.tasks.route,
        {
          projectCode: PROJECT_CODE,
          sourcePath: join(h.directory, 'source'),
          publishRoot: join(h.directory, 'publish'),
          owners: [MANAGER],
          readers: [COLLAB, READER, CONFIG_NEW],
          guidelinesFile: 'guidelines.md',
          groupReadable: true,
        },
        [
          { personKey: personKey(COLLAB), chatId: COLLAB_DM_CHAT },
          { personKey: personKey(READER), chatId: READER_DM_CHAT },
        ],
        { reconcileConfiguredGrants: true },
      )
      expect(reopened.roleInProject(CONFIG_NEW)).toBe('reader')
      expect(reopened.roleInProject(READER)).toBe('absent')
      expect(reopened.roleInProject(MANAGER)).toBe('owner')

      // 7. Owner restores Reader C via im-op:restore -> retained Room & retained DM session recall immediately work again!
      const beforeRestore = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_restore_reader_cycle',
        messageId: 'om_restore_reader_cycle',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: `im-op:restore ${READER.value}`,
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRestore).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Owner restore Reader C reply',
      )
      expect(h.tasks.roleInProject(READER)).toBe('reader')
      expect((await h.teams.readRoom(connectionId, groupTask.taskId)).kind).toBe('ready')

      // Reader C recalls their retained DM session note -> succeeds without losing history!
      const beforeRestoredRecall = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_restored_reader_recall',
        messageId: 'om_restored_reader_recall',
        chatId: READER_DM_CHAT,
        chatType: 'p2p',
        senderId: READER.value,
        text: '还记得上次说的内部截止日期吗？',
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeRestoredRecall).some(p => p.receiveId === READER_DM_CHAT),
        'Restored reader DM recall succeeds',
      )
      const restoredPost = h.state.posts.slice(beforeRestoredRecall).find(p => p.receiveId === READER_DM_CHAT)
      expect(String(restoredPost?.content.text)).toContain('CANARY-READER-C')

      // 8. Owner inspects durable grant snapshot via im-op:grants
      const beforeGrants = h.state.posts.length
      await h.transport.onIncomingMessageEvent(makeMessageEvent({
        eventId: 'evt_owner_grants_list',
        messageId: 'om_owner_grants_list',
        chatId: MANAGER_DM_CHAT,
        chatType: 'p2p',
        senderId: MANAGER.value,
        text: 'im-op:grants',
      }))
      await h.pumpUntil(
        () => h.state.posts.slice(beforeGrants).some(p => p.receiveId === MANAGER_DM_CHAT),
        'Owner grants snapshot reply',
      )
      const grantsReply = h.state.posts.slice(beforeGrants).find(p => p.receiveId === MANAGER_DM_CHAT)
      expect(String(grantsReply?.content.text)).toContain(READER.value)
      expect(String(grantsReply?.content.text)).toContain(CONFIG_NEW.value)
    } finally {
      await h.close()
    }
  })
})

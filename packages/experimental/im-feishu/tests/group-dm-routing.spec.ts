/**
 * End-to-end tests for M4 Slice 1 opt-in group-to-requester private DM routing
 * with typed DispatchTarget (`agent | standing_team | flow`), fail-closed pre-send
 * re-verification (stale/rotated/revoked bindings, grant revocation, target/namespace
 * mismatch), duplicate suppression, bounded group-safe status notices, and crash/send-loss
 * uncertain holds without auto-replay.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
} from '@deepseek-ai/dsh-experimental-agent-flow'
import type {} from '@deepseek-ai/dsh-experimental-agent-flow/plugin'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { createInProcessTenantClient } from '../src/gateway-plugin.ts'
import { IngressService, type ImReplySender, type PrivateDmVerifier } from '../src/ingress.ts'
import { FeishuOutboundClient } from '../src/feishu-outbound.ts'
import { FeishuReplySender } from '../src/reply-senders.ts'
import {
  encodeOperatorBindingKey,
  IngressStorage,
  ingressDomainSpec,
  type OperatorBindingRecord,
} from '../src/storage.ts'
import {
  dispatchTargetKey,
  formatDispatchTargetLabel,
  type DispatchTarget,
  type GroupToDmRawConfig,
} from '../src/dispatch-target.ts'
import {
  GROUP_DM_DOMAIN_NAME,
  groupDmDomainSpec,
  GroupDmRouter,
} from '../src/group-dm-routing.ts'
import { encodeIngressDeliveryKey, parseIngressDeliveryKey } from '../src/delivery-identity.ts'
import { personKey } from '../src/person-identity.ts'
import type { IncomingImMessage } from '../src/types.ts'
import type { TenantRuntimeService } from '../src/runtime-service.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const APP_ID = 'app-qinghe-m4'
const TENANT_ID = 'org-qinghe-m4'
const TARGET_TENANT_ID = 'tenant-qinghe-m4'
const OPERATOR_ID = 'op-qinghe-m4'
const GROUP_CHAT_ID = 'oc_group_qinghe_m4'
const BOT_OPEN_ID = 'ou_bot_qinghe_m4'
const ALICE_DM_CHAT_ID = 'oc_dm_alice_m4'
const BOB_DM_CHAT_ID = 'oc_dm_bob_m4'
const ASSISTANT_ID = 'assistant-qinghe'

const ALICE = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_alice_m4',
}

const BOB = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_bob_m4',
}

const OUTSIDER = {
  provider: 'feishu' as const,
  appId: APP_ID,
  tenantId: TENANT_ID,
  family: 'open_id' as const,
  value: 'ou_outsider_m4',
}

function makeDmBinding(
  senderId: string,
  chatId: string,
  verifiedChatType: 'p2p' | 'group' | null = 'p2p',
): OperatorBindingRecord {
  return {
    bindingKey: encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, chatId, senderId),
    operatorId: OPERATOR_ID,
    targetTenantId: TARGET_TENANT_ID,
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId,
    senderId,
    senderFamily: 'open_id',
    ...(verifiedChatType !== null ? { verifiedChatType } : {}),
    authorizedAt: '2026-11-29T00:00:00.000Z',
    revokedAt: null,
  }
}

function makeGroupMessage(params: {
  readonly senderId: string
  readonly text: string
  readonly eventId?: string
  readonly chatId?: string
  readonly mentions?: IncomingImMessage['mentions']
}): IncomingImMessage {
  return {
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId: params.chatId ?? GROUP_CHAT_ID,
    chatType: 'group',
    senderId: params.senderId,
    senderFamily: 'open_id',
    senderIds: { open_id: params.senderId },
    eventId: params.eventId ?? `evt-${randomUUID()}`,
    messageId: `om_in_gdm_${randomUUID()}`,
    text: params.text,
    createTime: Date.now(),
    mentions: params.mentions ?? [{ key: '@_user_1', openId: BOT_OPEN_ID, name: '小绿鲸' }],
  }
}

async function createWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-m4-gdm-')))
  tempDirs.push(root)
  const runtimeStateDir = join(root, 'runtime-state')
  const ingressStateDir = join(root, 'ingress-state')
  const workspaceDir = join(root, 'workspace')
  const sessionsDir = join(root, 'sessions')
  const sourceDir = join(root, 'source')
  const publishDir = join(root, 'publish')
  for (const dir of [runtimeStateDir, ingressStateDir, workspaceDir, sessionsDir, sourceDir, publishDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  }
  const guidelines = '# 清禾生态申报指南\n- 须提交完整项目申报书与预算明细。\n'
  const proposal = '# 清禾申报材料\n已备齐项目申报书与预算明细表。\n'
  await writeFile(join(sourceDir, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(sourceDir, 'proposal.md'), proposal, 'utf8')
  const guidelinesSha = createHash('sha256').update(guidelines).digest('hex')
  const proposalSha = createHash('sha256').update(proposal).digest('hex')
  const analysisJson = JSON.stringify({
    summary: 'PRIVATE_FLOW_SECRET_SUMMARY：申报材料已逐条核对完成。',
    items: [
      {
        id: 'C-1',
        requirement: '须提交完整项目申报书与预算明细',
        status: 'present',
        notes: 'PRIVATE_FLOW_NOTE_ONLY_FOR_DM',
        citations: [
          { path: 'guidelines.md', quote: '须提交完整项目申报书与预算明细。', sha256: guidelinesSha },
          { path: 'proposal.md', quote: '已备齐项目申报书与预算明细表。', sha256: proposalSha },
        ],
      },
    ],
    missingMaterials: [],
  })
  return {
    root,
    runtimeStateDir,
    ingressStateDir,
    workspaceDir,
    sessionsDir,
    sourceDir,
    publishDir,
    guidelinesSha,
    proposalSha,
    analysisJson,
  }
}

function registerAssistantCatalog(ctx: Context): void {
  const conversations = new Map<string, string>()
  ctx.provide('assistants' as string, {
    getProfile: async (id: string) => id === ASSISTANT_ID ? { id, name: 'Qinghe' } : undefined,
    getConversationBySession: async (sessionId: string) => conversations.get(sessionId) ? { sessionId } : undefined,
    createConversation: async (profileId: string, sessionId: string) => {
      conversations.set(sessionId, profileId)
    },
  } as never)
}

function registerFakeTeamProvisioner(ctx: Context): void {
  ctx.provide('agentTeams' as string, {
    provisionReservedRoster: async (_lead: unknown, opts: {
      readonly seats: readonly { readonly name: string }[]
      readonly onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void>
    }) => {
      const spawned: { name: string; sessionId: string }[] = []
      for (const seat of opts.seats) {
        const entry = { name: seat.name, sessionId: randomUUID() }
        spawned.push(entry)
        await opts.onSeatSpawned?.(entry)
      }
      return spawned
    },
  } as never)
}

function createMockAdapter(replyText: string, onCall: () => void): LlmAdapter {
  class MockM4Adapter extends LlmAdapter {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      onCall()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: replyText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return new MockM4Adapter()
}

type SubmitResult = ReturnType<ReturnType<typeof createInProcessTenantClient>['submitDelivery']>

interface HarnessOptions {
  readonly target: DispatchTarget
  readonly replyText?: string | undefined
  readonly unpairedPolicy?: 'pairing_guidance' | 'refuse' | undefined
  readonly groupStatusNotice?: boolean | undefined
  readonly dmOperatorBindings?: readonly OperatorBindingRecord[] | undefined
  readonly privateBindings?: GroupToDmRawConfig['privateBindings'] | undefined
  readonly includeTeam?: boolean | undefined
  readonly privateDmVerifier?: PrivateDmVerifier | undefined
  readonly submitInterceptor?: (next: () => SubmitResult) => SubmitResult
  readonly settleResultInterceptor?: (
    params: Parameters<NonNullable<ReturnType<typeof createInProcessTenantClient>['settleResult']>>[0],
    next: () => ReturnType<NonNullable<ReturnType<typeof createInProcessTenantClient>['settleResult']>>,
  ) => ReturnType<NonNullable<ReturnType<typeof createInProcessTenantClient>['settleResult']>>
  readonly sendInterceptor?: (params: { readonly chatId: string; readonly text: string }) => Promise<{ readonly messageId: string }>
}

async function mountHarness(options: HarnessOptions) {
  const ws = await createWorkspace()
  let llmCalls = 0
  const sentMessages: { readonly chatId: string; readonly text: string; readonly messageId: string }[] = []
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  registerAssistantCatalog(ctx)
  if (options.includeTeam) registerFakeTeamProvisioner(ctx)

  const modelText = options.replyText ?? ws.analysisJson
  ctx.llm.registerAdapter(['fixture'], createMockAdapter(modelText, () => { llmCalls += 1 }))

  const route = { provider: 'fixture', model: 'fixture' }
  await ctx.plugin(runtimePlugin, {
    tenantId: TARGET_TENANT_ID,
    operatorIds: [OPERATOR_ID],
    stateDirectory: ws.runtimeStateDir,
    cwd: ws.workspaceDir,
    inProcess: true,
    shutdownTimeoutMs: 5000,
    maxActiveDeliveries: 2,
    modelSelection: route,
    assistant: {
      assistantId: ASSISTANT_ID,
      chatId: ALICE_DM_CHAT_ID,
      projectCode: 'qinghe-2026',
      person: ALICE,
    },
    project: {
      projectCode: 'qinghe-2026',
      sourcePath: ws.sourceDir,
      publishRoot: ws.publishDir,
      owners: [ALICE],
      readers: [BOB],
      guidelinesFile: 'guidelines.md',
    },
    ...(options.includeTeam ? {
      team: {
        workspaceId: ws.workspaceDir,
        groupChatId: GROUP_CHAT_ID,
        audienceSource: 'ingress' as const,
        leadRoute: route,
        seatRoutes: {
          archivist: route,
          drafter: route,
          'metric-checker': route,
          reviewer: route,
        },
        participantChats: [
          { personKey: personKey(BOB), chatId: BOB_DM_CHAT_ID },
        ],
      },
    } : {}),
    checklistFlow: {
      enabled: true,
      executor: 'agent',
    },
    groupToDm: {
      enabled: true,
      groupChatId: GROUP_CHAT_ID,
      target: options.target,
      privateBindings: options.privateBindings ?? [
        { person: ALICE, dmChatId: ALICE_DM_CHAT_ID },
      ],
      unpairedPolicy: options.unpairedPolicy ?? 'pairing_guidance',
      groupStatusNotice: options.groupStatusNotice ?? true,
    },
  })

  const runtime = ctx.get('imRuntime') as TenantRuntimeService
  // Publish initial snapshot via owner refresh command.
  const refreshKey = encodeIngressDeliveryKey({
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    chatId: ALICE_DM_CHAT_ID,
    chatType: 'p2p',
    senderId: ALICE.value,
    senderIds: { open_id: ALICE.value },
    eventId: 'evt-refresh',
  })
  const refreshAck = await runtime.handleRouteCommand({
    id: randomUUID(),
    type: 'route_command',
    deliveryKey: refreshKey,
    requestId: randomUUID(),
    operatorId: OPERATOR_ID,
    command: 'refresh',
  })
  expect(refreshAck.status).toBe('completed')

  // Mount independent ingress SQLite + IngressService with FeishuReplySender.
  const ingressSqlite = new SqliteStorageBackend({
    path: join(ws.ingressStateDir, 'ingress.sqlite'),
    journalMode: 'wal',
  })
  const ingressBackendKey = `sqlite:im-m4-ingress:${randomUUID()}`
  const unregisterIngress = ctx.storage.backend.register(ingressBackendKey, ingressSqlite)
  const ingressFacility = new DomainFacility(ctx, { backend: ingressBackendKey, routes: {} })
  const ingressStorage = new IngressStorage(await ingressFacility.open(ingressDomainSpec))
  for (const binding of options.dmOperatorBindings ?? [makeDmBinding(ALICE.value, ALICE_DM_CHAT_ID)]) {
    await ingressStorage.putBinding(binding)
  }

  let seq = 0
  const replySender: ImReplySender = new FeishuReplySender({
    sendTextMessage: async ({ chatId, text }) => {
      if (options.sendInterceptor) {
        const res = await options.sendInterceptor({ chatId, text })
        return { status: 'sent' as const, messageId: res.messageId }
      }
      seq += 1
      const messageId = `om_sent_${seq}`
      sentMessages.push({ chatId, text, messageId })
      return { status: 'sent' as const, messageId }
    },
  })

  const rawClient = createInProcessTenantClient(runtime)
  const inProcessClient = options.settleResultInterceptor
    ? {
      ...rawClient,
      settleResult: (params: Parameters<NonNullable<typeof rawClient.settleResult>>[0]) =>
        options.settleResultInterceptor!(params, () => rawClient.settleResult!(params)),
    }
    : rawClient
  const ingress = new IngressService(
    {
      maxStoredDeliveries: 100,
      maxPendingAdmissions: 16,
      maxPromptBytes: 65536,
      maxReplyBytes: 65536,
      maxEventAgeMs: 300_000,
      maxFutureSkewMs: 60_000,
      maxOutboxAttempts: 5,
    },
    ingressStorage,
    { getClient: async () => ({
      ...inProcessClient,
      submitDelivery: params => options.submitInterceptor
        ? options.submitInterceptor(() => inProcessClient.submitDelivery(params))
        : inProcessClient.submitDelivery(params),
    }) },
    replySender,
    {
      appId: APP_ID,
      tenantId: TENANT_ID,
      chatId: GROUP_CHAT_ID,
      botOpenId: BOT_OPEN_ID,
      operatorId: OPERATOR_ID,
      targetTenantId: TARGET_TENANT_ID,
    },
    undefined,
    undefined,
    options.privateDmVerifier,
  )

  async function settleIngress(maxPasses = 25): Promise<void> {
    for (let i = 0; i < maxPasses; i += 1) {
      await ingress.dispatchPending()
      const deliveries = ingressStorage.listDeliveries()
      const settled = deliveries.every(item =>
        (item.status === 'failed' || item.status === 'completed')
        && item.outboxStatus !== 'pending'
        && item.outboxStatus !== 'in_flight'
        && item.groupNotice?.state !== 'pending'
        && item.groupNotice?.state !== 'in_flight')
      if (settled) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  async function dispose(): Promise<void> {
    await ingress.close()
    await ingressSqlite.close()
    unregisterIngress()
    await ctx.fiber.dispose()
  }

  return {
    ws,
    ctx,
    runtime,
    ingress,
    ingressStorage,
    sentMessages,
    getLlmCalls: () => llmCalls,
    settleIngress,
    dispose,
  }
}

describe('M4 Slice 1: opt-in group-to-requester private DM delivery with typed DispatchTarget', () => {
  it('formats canonical DispatchTarget keys and group-safe labels for all 3 target kinds', () => {
    const agent: DispatchTarget = { kind: 'agent', assistantId: 'assistant-qinghe' }
    const team: DispatchTarget = { kind: 'standing_team', teamId: 'document', workspaceId: '/ws/qinghe' }
    const flow: DispatchTarget = { kind: 'flow', workflowId: QINGHE_CHECKLIST_WORKFLOW_ID, workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION }
    expect(dispatchTargetKey(agent)).toBe('agent:assistant-qinghe')
    expect(dispatchTargetKey(team)).toBe('standing_team:document:/ws/qinghe')
    expect(dispatchTargetKey(flow)).toBe(`flow:${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`)
    expect(formatDispatchTargetLabel(agent)).toContain('assistant-qinghe')
    expect(formatDispatchTargetLabel(team)).toContain('document')
    expect(formatDispatchTargetLabel(flow)).toContain(QINGHE_CHECKLIST_WORKFLOW_ID)
  })

  it('delivers a completed group task behind an older unknown request from the same sender', async () => {
    let submissions = 0
    const h = await mountHarness({
      target: {
        kind: 'flow',
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
      },
      async submitInterceptor(next) {
        submissions += 1
        if (submissions === 1) throw new Error('Tenant connection lost before receipt')
        return next()
      },
    })
    try {
      const stale = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请帮我核对申报清单',
        eventId: 'evt-group-unknown-before-receipt',
      }))
      await expect(h.ingress.dispatchPending()).rejects.toThrow('One or more tenant deliveries')
      expect(h.ingressStorage.getDelivery(stale.deliveryKey)?.status).toBe('unknown')

      const fresh = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请重新核对申报清单',
        eventId: 'evt-group-after-unknown',
      }))
      await vi.waitFor(async () => {
        await h.ingress.dispatchPending()
        expect(h.ingressStorage.getDelivery(fresh.deliveryKey)).toMatchObject({
          status: 'completed',
          outboxStatus: 'sent',
          outboxDestinationChatId: ALICE_DM_CHAT_ID,
          groupNotice: { state: 'sent', chatId: GROUP_CHAT_ID },
        })
      })

      expect(submissions).toBe(2)
      expect(h.getLlmCalls()).toBe(1)
      expect(h.ingressStorage.getDelivery(stale.deliveryKey)).toMatchObject({
        status: 'unknown', outboxAttempts: 0,
      })
      expect(h.sentMessages.filter(message => message.chatId === ALICE_DM_CHAT_ID)).toHaveLength(1)
      expect(h.sentMessages.filter(message => message.chatId === GROUP_CHAT_ID)).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  it('routes paired group @mention through DispatchTarget=flow to requester DM only, posts bounded group notice, and deduplicates duplicates', async () => {
    const h = await mountHarness({
      target: {
        kind: 'flow',
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
      },
    })
    try {
      const eventId = 'evt-group-flow-001'
      const first = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请帮我核对清禾申报清单',
        eventId,
      }))
      const dup = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请帮我核对清禾申报清单',
        eventId,
      }))
      expect(first.duplicate).toBe(false)
      expect(dup.duplicate).toBe(true)
      expect(dup.deliveryKey).toBe(first.deliveryKey)

      await h.settleIngress()

      expect(h.getLlmCalls()).toBe(1)
      const dmReplies = h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)
      const groupReplies = h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)
      expect(dmReplies).toHaveLength(1)
      expect(groupReplies).toHaveLength(1)

      // Detailed verified cited checklist goes ONLY to Alice's verified private DM.
      expect(dmReplies[0]?.text).toContain('PRIVATE_FLOW_SECRET_SUMMARY')
      expect(dmReplies[0]?.text).toContain('guidelines.md')
      expect(dmReplies[0]?.text).toContain('proposal.md')

      // Group gets ONLY bounded status metadata with ZERO private result body or notes.
      expect(groupReplies[0]?.text).toContain('详细结果已发送至发起人已验证私聊')
      expect(groupReplies[0]?.text).toContain(QINGHE_CHECKLIST_WORKFLOW_ID)
      expect(groupReplies[0]?.text).not.toContain('PRIVATE_FLOW_SECRET_SUMMARY')
      expect(groupReplies[0]?.text).not.toContain('PRIVATE_FLOW_NOTE_ONLY_FOR_DM')

      const delivery = h.ingressStorage.getDelivery(first.deliveryKey)
      expect(delivery?.outboxStatus).toBe('sent')
      expect(delivery?.outboxDestinationChatId).toBe(ALICE_DM_CHAT_ID)
      expect(delivery?.groupNotice?.state).toBe('sent')
      expect(delivery?.groupNotice?.chatId).toBe(GROUP_CHAT_ID)

      const dispatch = h.runtime.groupDmRouter?.getDispatch(first.deliveryKey)
      expect(dispatch?.dmSendStatus).toBe('sent')
      expect(dispatch?.groupNoticeStatus).toBe('sent')
      expect(dispatch?.target.kind).toBe('flow')
    } finally {
      await h.dispose()
    }
  })

  it('keeps allowlisted group and exact bot @mention enforcement intact (@all, chatter, other group ignored)', async () => {
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_AGENT_REPLY_ONLY_FOR_DM',
    })
    try {
      const chatter = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '大家今天下午三点开会',
        mentions: [],
      }))
      const atAll = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_all 请大家查收',
        mentions: [{ key: '@_all', openId: 'all', name: '所有人' }],
      }))
      await expect(h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        chatId: 'oc_other_unlisted_group',
        text: '@_user_1 请生成清单',
      }))).rejects.toThrow('No active operator binding')

      await h.settleIngress()
      expect(h.ingressStorage.getDelivery(chatter.deliveryKey)?.status).toBe('failed')
      expect(h.ingressStorage.getDelivery(atAll.deliveryKey)?.status).toBe('failed')
      expect(h.getLlmCalls()).toBe(0)
      expect(h.sentMessages).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })

  it('handles unpaired participant B with deterministic pairing guidance (0 LLM calls), then delivers to B DM after pairing', async () => {
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_AGENT_RESULT_FOR_BOB_ONLY',
      unpairedPolicy: 'pairing_guidance',
      dmOperatorBindings: [
        makeDmBinding(ALICE.value, ALICE_DM_CHAT_ID),
        makeDmBinding(BOB.value, BOB_DM_CHAT_ID),
      ],
    })
    try {
      // Bob has a project reader grant, but has NOT paired a verified private DM binding yet.
      const unpaired = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: BOB.value,
        text: '@_user_1 帮我整理申报材料要点',
      }))
      await h.settleIngress()

      expect(h.getLlmCalls()).toBe(0)
      expect(h.sentMessages.filter(m => m.chatId === BOB_DM_CHAT_ID)).toHaveLength(0)
      expect(h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(0)
      const groupGuidance = h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)
      expect(groupGuidance).toHaveLength(1)
      expect(groupGuidance[0]?.text).toContain('建立一对一私聊')
      expect(groupGuidance[0]?.text).not.toContain('PRIVATE_AGENT_RESULT_FOR_BOB_ONLY')
      expect(h.runtime.groupDmRouter?.getDispatch(unpaired.deliveryKey)?.mode).toBe('group_notice_only')

      // Now pair Bob's verified private DM binding dynamically and retry with a fresh group @mention.
      await h.runtime.groupDmRouter?.upsertBinding({ person: BOB, dmChatId: BOB_DM_CHAT_ID })
      const paired = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: BOB.value,
        text: '@_user_1 现在已绑定私聊，请整理申报材料要点',
      }))
      await h.settleIngress()

      expect(h.getLlmCalls()).toBe(1)
      const bobDms = h.sentMessages.filter(m => m.chatId === BOB_DM_CHAT_ID)
      expect(bobDms).toHaveLength(1)
      expect(bobDms[0]?.text).toContain('PRIVATE_AGENT_RESULT_FOR_BOB_ONLY')
      expect(h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(0)
      const groupNotices = h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)
      expect(groupNotices).toHaveLength(2)
      expect(groupNotices[1]?.text).toContain('详细结果已发送至发起人已验证私聊')
      expect(groupNotices[1]?.text).not.toContain('PRIVATE_AGENT_RESULT_FOR_BOB_ONLY')
      expect(h.ingressStorage.getDelivery(paired.deliveryKey)?.outboxDestinationChatId).toBe(BOB_DM_CHAT_ID)
    } finally {
      await h.dispose()
    }
  })

  it('refuses unpaired requester deterministically when unpairedPolicy is refuse and refuses outsider with no project grant', async () => {
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_RESULT_NEVER_SENT',
      unpairedPolicy: 'refuse',
    })
    try {
      const unpairedBob = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: BOB.value,
        text: '@_user_1 请生成清单',
      }))
      const outsider = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: OUTSIDER.value,
        text: '@_user_1 请生成清单',
      }))
      await h.settleIngress()

      expect(h.ingressStorage.getDelivery(unpairedBob.deliveryKey)?.status).toBe('failed')
      expect(h.ingressStorage.getDelivery(outsider.deliveryKey)?.status).toBe('failed')
      expect(h.getLlmCalls()).toBe(0)
      expect(h.sentMessages).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })

  it('routes paired group @mention through DispatchTarget=standing_team privately to requester DM only', async () => {
    const wsProbe = await createWorkspace()
    // Harness allocates its own workspace; configure standing_team target using a dedicated mount below.
    const h = await mountHarness({
      target: {
        kind: 'standing_team',
        teamId: 'document',
        workspaceId: wsProbe.workspaceDir, // replaced below by custom mount
      },
      includeTeam: true,
    }).catch(() => undefined)
    // Expect config validation to fail loud when workspaceId does not match team.workspaceId.
    expect(h).toBeUndefined()

    const ws = await createWorkspace()
    let llmCalls = 0
    const sentMessages: { readonly chatId: string; readonly text: string }[] = []
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      registerAssistantCatalog(ctx)
      registerFakeTeamProvisioner(ctx)
      for (const toolName of ['read', 'write', 'edit', 'ask_user_question']) {
        ctx.tools.register({
          name: toolName,
          description: `Stub ${toolName}`,
          parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object', properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
          execute: async () => ({}),
        })
      }
      ctx.llm.registerAdapter(['fixture'], createMockAdapter('PRIVATE_STANDING_TEAM_REPORT_DM_ONLY', () => { llmCalls += 1 }))

      const route = { provider: 'fixture', model: 'fixture' }
      await ctx.plugin(runtimePlugin, {
        tenantId: TARGET_TENANT_ID,
        operatorIds: [OPERATOR_ID],
        stateDirectory: ws.runtimeStateDir,
        cwd: ws.workspaceDir,
        inProcess: true,
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 2,
        modelSelection: route,
        assistant: { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe-2026', person: ALICE },
        project: {
          projectCode: 'qinghe-2026',
          sourcePath: ws.sourceDir,
          publishRoot: ws.publishDir,
          owners: [ALICE],
          readers: [BOB],
          guidelinesFile: 'guidelines.md',
          groupReadable: false,
        },
        team: {
          workspaceId: ws.workspaceDir,
          groupChatId: GROUP_CHAT_ID,
          audienceSource: 'ingress',
          leadRoute: route,
          seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
          participantChats: [{ personKey: personKey(BOB), chatId: BOB_DM_CHAT_ID }],
        },
        groupToDm: {
          enabled: true,
          groupChatId: GROUP_CHAT_ID,
          target: { kind: 'standing_team', teamId: 'document', workspaceId: ws.workspaceDir },
          privateBindings: [{ person: ALICE, dmChatId: ALICE_DM_CHAT_ID }],
          unpairedPolicy: 'pairing_guidance',
          groupStatusNotice: true,
        },
      })

      const runtime = ctx.get('imRuntime') as TenantRuntimeService
      const refreshKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        chatId: ALICE_DM_CHAT_ID,
        chatType: 'p2p',
        senderId: ALICE.value,
        senderIds: { open_id: ALICE.value },
        eventId: 'evt-refresh-team',
      })
      await runtime.handleRouteCommand({
        id: randomUUID(), type: 'route_command', deliveryKey: refreshKey,
        requestId: randomUUID(), operatorId: OPERATOR_ID, command: 'refresh',
      })

      const ingressSqlite = new SqliteStorageBackend({ path: join(ws.ingressStateDir, 'ingress.sqlite'), journalMode: 'wal' })
      const key = `sqlite:im-m4-team:${randomUUID()}`
      const unreg = ctx.storage.backend.register(key, ingressSqlite)
      const ingressStorage = new IngressStorage(await new DomainFacility(ctx, { backend: key, routes: {} }).open(ingressDomainSpec))
      await ingressStorage.putBinding(makeDmBinding(ALICE.value, ALICE_DM_CHAT_ID))

      let msgSeq = 0
      const ingress = new IngressService(
        {
          maxStoredDeliveries: 100, maxPendingAdmissions: 16, maxPromptBytes: 65536, maxReplyBytes: 65536,
          maxEventAgeMs: 300_000, maxFutureSkewMs: 60_000, maxOutboxAttempts: 5,
        },
        ingressStorage,
        { getClient: async () => createInProcessTenantClient(runtime) },
        new FeishuReplySender({
          sendTextMessage: async ({ chatId, text }) => {
            msgSeq += 1
            sentMessages.push({ chatId, text })
            return { status: 'sent' as const, messageId: `om_team_${msgSeq}` }
          },
        }),
        {
          appId: APP_ID, tenantId: TENANT_ID, chatId: GROUP_CHAT_ID, botOpenId: BOT_OPEN_ID,
          operatorId: OPERATOR_ID, targetTenantId: TARGET_TENANT_ID,
        },
      )

      const accepted = await ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请文书组整理项目摘要并私聊发我',
      }))
      for (let i = 0; i < 25; i += 1) {
        await ingress.dispatchPending()
        const rec = ingressStorage.getDelivery(accepted.deliveryKey)
        if (rec?.outboxStatus === 'sent' && rec.groupNotice?.state === 'sent') break
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      expect(llmCalls).toBe(1)
      const dm = sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)
      const grp = sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)
      expect(dm).toHaveLength(1)
      expect(dm[0]?.text).toContain('PRIVATE_STANDING_TEAM_REPORT_DM_ONLY')
      expect(grp).toHaveLength(1)
      expect(grp[0]?.text).toContain('常设团队 document')
      expect(grp[0]?.text).not.toContain('PRIVATE_STANDING_TEAM_REPORT_DM_ONLY')

      await ingress.close()
      await ingressSqlite.close()
      unreg()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('fails closed before DM send when binding becomes stale/rotated, runtime-revoked, or ingress-revoked', async () => {
    // Subcase 1: Stale/rotated DM binding (dmChatId rotated / revision bumped between admission and send)
    const hStale = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'SECRET_MUST_NOT_BE_SENT_ON_STALE_BINDING',
    })
    try {
      const accepted = await hStale.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      // Submit delivery via runtime directly so execution completes before ingress attempts sendReply.
      const delivery = hStale.ingressStorage.getDelivery(accepted.deliveryKey)!
      await hStale.runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: delivery.deliveryKey,
        requestId: delivery.requestId, operatorId: OPERATOR_ID, prompt: delivery.prompt, sessionId: null,
      })
      for (let i = 0; i < 20; i += 1) {
        const res = await hStale.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: delivery.deliveryKey })
        if (res.reconciliation.state === 'completed') break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      // Rotate Alice's DM binding to a different chatId before sendReply runs!
      await hStale.runtime.groupDmRouter?.upsertBinding({ person: ALICE, dmChatId: 'oc_dm_alice_rotated' })
      await hStale.settleIngress()

      expect(hStale.sentMessages).toHaveLength(0)
      expect(hStale.ingressStorage.getDelivery(accepted.deliveryKey)?.outboxStatus).toBe('failed')
      expect(hStale.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)?.dmSendStatus).toBe('suppressed')
    } finally {
      await hStale.dispose()
    }

    // Subcase 2: Runtime DM binding revoked before send
    const hRevoked = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'SECRET_MUST_NOT_BE_SENT_ON_REVOKE',
    })
    try {
      const accepted = await hRevoked.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      const delivery = hRevoked.ingressStorage.getDelivery(accepted.deliveryKey)!
      await hRevoked.runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: delivery.deliveryKey,
        requestId: delivery.requestId, operatorId: OPERATOR_ID, prompt: delivery.prompt, sessionId: null,
      })
      for (let i = 0; i < 20; i += 1) {
        const res = await hRevoked.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: delivery.deliveryKey })
        if (res.reconciliation.state === 'completed') break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      await hRevoked.runtime.groupDmRouter?.revokeBinding(ALICE)
      await hRevoked.settleIngress()

      expect(hRevoked.sentMessages).toHaveLength(0)
      expect(hRevoked.ingressStorage.getDelivery(accepted.deliveryKey)?.outboxStatus).toBe('failed')
      expect(hRevoked.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)?.dmSendStatus).toBe('suppressed')
    } finally {
      await hRevoked.dispose()
    }

    // Subcase 3: Ingress private DM OperatorBinding revoked before send (dual-layer check)
    const hIngressRevoked = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'SECRET_MUST_NOT_BE_SENT_ON_INGRESS_REVOKE',
    })
    try {
      const accepted = await hIngressRevoked.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      const delivery = hIngressRevoked.ingressStorage.getDelivery(accepted.deliveryKey)!
      await hIngressRevoked.runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: delivery.deliveryKey,
        requestId: delivery.requestId, operatorId: OPERATOR_ID, prompt: delivery.prompt, sessionId: null,
      })
      for (let i = 0; i < 20; i += 1) {
        const res = await hIngressRevoked.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: delivery.deliveryKey })
        if (res.reconciliation.state === 'completed') break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      await hIngressRevoked.ingress.revokeBinding(encodeOperatorBindingKey('feishu', APP_ID, TENANT_ID, ALICE_DM_CHAT_ID, ALICE.value))
      await hIngressRevoked.settleIngress()

      expect(hIngressRevoked.sentMessages).toHaveLength(0)
      expect(hIngressRevoked.ingressStorage.getDelivery(accepted.deliveryKey)?.outboxStatus).toBe('failed')
    } finally {
      await hIngressRevoked.dispose()
    }

    // Subcase 4: Owner project grant revoked between admission and send
    const hGrantRevoked = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'SECRET_MUST_NOT_BE_SENT_ON_GRANT_REVOKE',
    })
    try {
      const accepted = await hGrantRevoked.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      const delivery = hGrantRevoked.ingressStorage.getDelivery(accepted.deliveryKey)!
      await hGrantRevoked.runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: delivery.deliveryKey,
        requestId: delivery.requestId, operatorId: OPERATOR_ID, prompt: delivery.prompt, sessionId: null,
      })
      for (let i = 0; i < 20; i += 1) {
        const res = await hGrantRevoked.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: delivery.deliveryKey })
        if (res.reconciliation.state === 'completed') break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      const revokeKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: ALICE_DM_CHAT_ID,
        chatType: 'p2p', senderId: ALICE.value, senderIds: { open_id: ALICE.value }, eventId: 'evt-revoke-owner',
      })
      const revoked = await hGrantRevoked.runtime.handleRouteCommand({
        id: randomUUID(), type: 'route_command', deliveryKey: revokeKey,
        requestId: randomUUID(), operatorId: OPERATOR_ID, command: 'revoke',
      })
      expect(revoked.status).toBe('completed')
      await hGrantRevoked.settleIngress()

      expect(hGrantRevoked.sentMessages).toHaveLength(0)
      expect(hGrantRevoked.ingressStorage.getDelivery(accepted.deliveryKey)?.outboxStatus).toBe('failed')
      expect(hGrantRevoked.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)?.dmSendStatus).toBe('suppressed')
    } finally {
      await hGrantRevoked.dispose()
    }
  })

  it('holds ambiguous DM send loss in uncertain/unknown without auto-replay and withholds group status notice', async () => {
    let sendAttempts = 0
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_RESULT_AMBIGUOUS_SEND',
      sendInterceptor: async ({ chatId }) => {
        sendAttempts += 1
        if (chatId === ALICE_DM_CHAT_ID) {
          // Ambiguous transport timeout (no definite status: 'failed').
          throw new Error('ETIMEDOUT waiting for Feishu send acknowledgement')
        }
        return { messageId: `om_unexpected_${sendAttempts}` }
      },
    })
    try {
      const accepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      await h.settleIngress()
      // Run multiple extra dispatch passes to prove zero auto-replay!
      await h.ingress.dispatchPending()
      await h.ingress.dispatchPending()

      expect(sendAttempts).toBe(1)
      const record = h.ingressStorage.getDelivery(accepted.deliveryKey)
      expect(record?.outboxStatus).toBe('unknown')
      expect(record?.outboxDestinationChatId).toBe(ALICE_DM_CHAT_ID)
      // Group status notice MUST NOT be created or sent when DM confirmation is lost.
      expect(record?.groupNotice).toBeUndefined()

      const dispatch = h.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)
      expect(dispatch?.dmSendStatus).toBe('unknown')
      expect(dispatch?.groupNoticeStatus).toBe('suppressed')

      // Direct pre-send re-check must also report uncertain, never allow!
      const recheck = await h.runtime.handleAuthorizeResult({
        id: randomUUID(), type: 'authorize_result', deliveryKey: accepted.deliveryKey, sessionId: record?.sessionId ?? null,
      })
      expect(recheck.decision).toBe('uncertain')
    } finally {
      await h.dispose()
    }
  })

  it('holds ambiguous group status notice loss in uncertain without replaying already-confirmed private DM', async () => {
    let dmAttempts = 0
    let groupAttempts = 0
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_RESULT_DM_CONFIRMED_GROUP_LOST',
      sendInterceptor: async ({ chatId }) => {
        if (chatId === ALICE_DM_CHAT_ID) {
          dmAttempts += 1
          return { messageId: `om_dm_ok_${dmAttempts}` }
        }
        groupAttempts += 1
        throw new Error('ECONNRESET waiting for group notice ack')
      },
    })
    try {
      const accepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      await h.settleIngress()
      await h.ingress.dispatchPending()
      await h.ingress.dispatchPending()

      expect(dmAttempts).toBe(1)
      expect(groupAttempts).toBe(1)
      const record = h.ingressStorage.getDelivery(accepted.deliveryKey)
      expect(record?.outboxStatus).toBe('sent')
      expect(record?.groupNotice?.state).toBe('unknown')

      const dispatch = h.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)
      expect(dispatch?.dmSendStatus).toBe('sent')
      expect(dispatch?.groupNoticeStatus).toBe('unknown')
    } finally {
      await h.dispose()
    }
  })

  it('recovers crashed in_flight DM send into unknown without auto-replay on restart', async () => {
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_RESULT_CRASH_IN_FLIGHT',
    })
    try {
      const accepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请处理项目清单',
      }))
      const delivery = h.ingressStorage.getDelivery(accepted.deliveryKey)!
      await h.runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: delivery.deliveryKey,
        requestId: delivery.requestId, operatorId: OPERATOR_ID, prompt: delivery.prompt, sessionId: null,
      })
      let sessionId: string | null = null
      for (let i = 0; i < 20; i += 1) {
        const res = await h.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: delivery.deliveryKey })
        if (res.reconciliation.state === 'completed') {
          sessionId = res.reconciliation.sessionId
          break
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      // Simulate process crash right after recordOutboxAttempt persisted outboxStatus='in_flight'.
      await h.ingressStorage.completeWithReply(delivery.deliveryKey, sessionId!, 'PRIVATE_RESULT_CRASH_IN_FLIGHT', false)
      const completed = h.ingressStorage.getDelivery(delivery.deliveryKey)!
      await h.ingressStorage.recordOutboxAttempt(delivery.deliveryKey, completed.outboxVersion, ALICE_DM_CHAT_ID)

      // Next dispatch pass simulates restart recovery.
      await h.ingress.dispatchPending()
      await h.ingress.dispatchPending()

      expect(h.sentMessages).toHaveLength(0)
      expect(h.ingressStorage.getDelivery(delivery.deliveryKey)?.outboxStatus).toBe('unknown')
      expect(h.runtime.groupDmRouter?.getDispatch(delivery.deliveryKey)?.dmSendStatus).toBe('unknown')
    } finally {
      await h.dispose()
    }
  })

  it('enforces exact target allowlist and namespace checks inside GroupDmRouter', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-m4-router-')))
    tempDirs.push(root)
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'router.sqlite'), journalMode: 'wal' })
    const key = `sqlite:${GROUP_DM_DOMAIN_NAME}:${randomUUID()}`
    const unreg = ctx.storage.backend.register(key, sqlite)
    try {
      const domain = await new DomainFacility(ctx, { backend: key, routes: {} }).open(groupDmDomainSpec)
      const target: DispatchTarget = {
        kind: 'flow',
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
      }
      const router = await GroupDmRouter.open(
        domain,
        {
          enabled: true,
          groupChatId: GROUP_CHAT_ID,
          target,
          privateBindings: [
            { person: ALICE, dmChatId: ALICE_DM_CHAT_ID, allowedTargets: ['agent:assistant-qinghe'] },
          ],
          unpairedPolicy: 'refuse',
          groupStatusNotice: true,
          selfServicePairing: true,
          accessRequestTtlMs: 86_400_000,
        },
        { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID },
      )
      const deliveryKey = JSON.stringify(['feishu', APP_ID, TENANT_ID, GROUP_CHAT_ID, ALICE.value, 'evt-target-mismatch', 'open_id', 'group'])
      const identity = parseIngressDeliveryKey(deliveryKey)
      // Alice's binding only permits agent:assistant-qinghe, NOT flow:qinghe-application-checklist@1.0.0.
      const denied = await router.evaluateAdmission({
        deliveryKey,
        identity,
        person: ALICE,
        hasProjectGrant: true,
      })
      expect(denied.kind).toBe('refuse')
      if (denied.kind === 'refuse') {
        expect(denied.reason).toContain('does not authorize target')
      }

      // Cross-tenant binding attempt fails loud.
      await expect(router.upsertBinding({
        person: { ...ALICE, tenantId: 'org-other-tenant' },
        dmChatId: 'oc_dm_other',
      })).rejects.toThrow('namespace does not match')

      // Source group ID and observed external group IDs fail loud.
      await expect(router.upsertBinding({
        person: ALICE,
        dmChatId: GROUP_CHAT_ID,
      })).rejects.toThrow('group chat')
      await router.recordObservedGroupChat('oc_external_group_m4')
      await expect(router.upsertBinding({
        person: ALICE,
        dmChatId: 'oc_external_group_m4',
      })).rejects.toThrow('group chat')
    } finally {
      await sqlite.close()
      unreg()
      await ctx.fiber.dispose()
    }
  })

  it('rejects crossed-chat group-shaped config rows before any detailed send while preserving valid p2p pairing', async () => {
    const OTHER_GROUP_CHAT_ID = 'oc_other_group_misconfig'

    // 1. Source group configured as dmChatId fails loud on schema validation.
    expect(() => runtimePlugin.runtimePluginConfigSchema.parse({
      tenantId: TARGET_TENANT_ID,
      operatorIds: [OPERATOR_ID],
      stateDirectory: '/tmp/state',
      cwd: '/tmp/cwd',
      inProcess: true,
      assistant: { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe-2026', person: ALICE },
      project: { projectCode: 'qinghe-2026', sourcePath: '/tmp/src', publishRoot: '/tmp/pub', owners: [ALICE], readers: [BOB] },
      groupToDm: {
        enabled: true,
        groupChatId: GROUP_CHAT_ID,
        target: { kind: 'agent', assistantId: ASSISTANT_ID },
        privateBindings: [{ person: ALICE, dmChatId: GROUP_CHAT_ID }],
      },
    })).toThrow('must not equal the source groupChatId')

    // 2. Two matching group-shaped config rows (operatorBindings + groupToDm.privateBindings) for an external group:
    //    verified through production FeishuOutboundClient.verifyPrivateDmChat -> fails closed BEFORE any detailed send,
    //    while Alice's verified 1:1 p2p DM still succeeds.
    const outboundClient = new FeishuOutboundClient({
      appId: APP_ID,
      appSecret: 'synthetic-secret',
      fetchFn: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString())
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 })
        }
        if (url.pathname === `/open-apis/im/v1/chats/${OTHER_GROUP_CHAT_ID}`) {
          return Response.json({ code: 0, msg: 'ok', data: { chat_mode: 'group', tenant_key: TENANT_ID } })
        }
        if (url.pathname === `/open-apis/im/v1/chats/${OTHER_GROUP_CHAT_ID}/members`) {
          return Response.json({
            code: 0, msg: 'ok',
            data: { has_more: false, items: [{ member_id_type: 'open_id', member_id: BOB.value }] },
          })
        }
        if (url.pathname === `/open-apis/im/v1/chats/${ALICE_DM_CHAT_ID}`) {
          return Response.json({ code: 0, msg: 'ok', data: { chat_mode: 'p2p', tenant_key: TENANT_ID } })
        }
        if (url.pathname === `/open-apis/im/v1/chats/${ALICE_DM_CHAT_ID}/members`) {
          return Response.json({
            code: 0, msg: 'ok',
            data: { has_more: false, items: [{ member_id_type: 'open_id', member_id: ALICE.value }] },
          })
        }
        return Response.json({ code: 999, msg: 'unexpected' }, { status: 404 })
      },
    })

    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_SENSITIVE_BODY_NEVER_IN_OTHER_GROUP',
      dmOperatorBindings: [
        makeDmBinding(ALICE.value, ALICE_DM_CHAT_ID, null),
        // Misconfigured bare group-shaped operator binding for Bob in an external group!
        makeDmBinding(BOB.value, OTHER_GROUP_CHAT_ID, null),
      ],
      privateBindings: [
        { person: ALICE, dmChatId: ALICE_DM_CHAT_ID },
        // Second matching group-shaped config row pointing Bob's DM at OTHER_GROUP_CHAT_ID!
        { person: BOB, dmChatId: OTHER_GROUP_CHAT_ID },
      ],
      privateDmVerifier: {
        verifyPrivateDmChat: params => outboundClient.verifyPrivateDmChat(params),
      },
    })
    try {
      // Bob's group @mention resolves to OTHER_GROUP_CHAT_ID -> Feishu verifyPrivateDmChat sees chat_mode='group' -> DENIED!
      const bobAccepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: BOB.value,
        text: '@_user_1 请给我发私密结果',
      }))
      await h.settleIngress()

      expect(h.sentMessages.filter(m => m.chatId === OTHER_GROUP_CHAT_ID)).toHaveLength(0)
      expect(h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)
      const bobRec = h.ingressStorage.getDelivery(bobAccepted.deliveryKey)
      expect(bobRec?.outboxStatus).toBe('failed')
      expect(bobRec?.outboxError).toContain('group')

      // Alice's valid 1:1 p2p pairing still delivers privately and posts bounded group status.
      const aliceAccepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请给我发私密结果',
      }))
      await h.settleIngress()

      expect(h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(1)
      expect(h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(1)
      expect(h.ingressStorage.getDelivery(aliceAccepted.deliveryKey)?.outboxStatus).toBe('sent')
    } finally {
      await h.dispose()
    }

    // 3. Without provider verifier, bare unverified operator rows ALSO fail closed until a real inbound p2p message is observed.
    const hNoProvider = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_NO_PROVIDER_UNVERIFIED',
      dmOperatorBindings: [
        makeDmBinding(BOB.value, OTHER_GROUP_CHAT_ID, null),
      ],
      privateBindings: [
        { person: BOB, dmChatId: OTHER_GROUP_CHAT_ID },
      ],
    })
    try {
      const bobBare = await hNoProvider.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: BOB.value,
        text: '@_user_1 未验证私聊测试',
      }))
      await hNoProvider.settleIngress()
      expect(hNoProvider.sentMessages).toHaveLength(0)
      expect(hNoProvider.ingressStorage.getDelivery(bobBare.deliveryKey)?.outboxStatus).toBe('failed')
      expect(hNoProvider.ingressStorage.getDelivery(bobBare.deliveryKey)?.outboxError).toContain('verified 1:1 p2p')
    } finally {
      await hNoProvider.dispose()
    }
  })

  it('atomically persists bounded group notice on DM success and recovers after lost runtime settle ACK with exactly 1 DM and 1 notice', async () => {
    let settleCalls = 0
    let failFirstDmSettle = true
    const h = await mountHarness({
      target: { kind: 'agent', assistantId: ASSISTANT_ID },
      replyText: 'PRIVATE_RESULT_RECOVER_AFTER_SETTLE_LOSS',
      settleResultInterceptor: async (params, next) => {
        settleCalls += 1
        if (failFirstDmSettle && params.purpose !== 'group_notice' && params.outcome === 'confirmed') {
          failFirstDmSettle = false
          throw new Error('Simulated runtime disconnect after local DM outbox commit')
        }
        return next()
      },
    })
    try {
      const accepted = await h.ingress.handleIncomingMessage(makeGroupMessage({
        senderId: ALICE.value,
        text: '@_user_1 请生成清单并验证崩溃恢复',
      }))

      // Drive until DM send succeeds locally and first runtime settle fails.
      for (let i = 0; i < 20; i += 1) {
        await h.ingress.dispatchPending()
        const rec = h.ingressStorage.getDelivery(accepted.deliveryKey)
        if (rec?.outboxStatus === 'sent') break
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      // Immediately after failed runtime settle: DM is already sent once, dmSettleStatus='pending',
      // and bounded group notice intent is ALREADY durably persisted as 'pending' (not lost!).
      const afterCrash = h.ingressStorage.getDelivery(accepted.deliveryKey)
      expect(afterCrash?.outboxStatus).toBe('sent')
      expect(afterCrash?.dmSettleStatus).toBe('pending')
      expect(afterCrash?.groupNotice?.state).toBe('pending')
      expect(h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(1)
      expect(h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

      // Next dispatch pass simulates restart recovery: reconciles DM confirmation to runtime, then sends notice ONCE.
      await h.settleIngress()
      await h.ingress.dispatchPending()

      expect(settleCalls).toBeGreaterThanOrEqual(3)
      expect(h.sentMessages.filter(m => m.chatId === ALICE_DM_CHAT_ID)).toHaveLength(1)
      expect(h.sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(1)
      const finalRec = h.ingressStorage.getDelivery(accepted.deliveryKey)
      expect(finalRec?.outboxStatus).toBe('sent')
      expect(finalRec?.dmSettleStatus).toBe('confirmed')
      expect(finalRec?.groupNotice?.state).toBe('sent')
      const dispatch = h.runtime.groupDmRouter?.getDispatch(accepted.deliveryKey)
      expect(dispatch?.dmSendStatus).toBe('sent')
      expect(dispatch?.groupNoticeStatus).toBe('sent')
    } finally {
      await h.dispose()
    }
  })

  it('rejects unsupported standing_team teamId loudly in config validation and before admission', async () => {
    // 1. Config schema fails loud on unsupported teamId.
    const route = { provider: 'fixture', model: 'fixture' }
    expect(() => runtimePlugin.runtimePluginConfigSchema.parse({
      tenantId: TARGET_TENANT_ID,
      operatorIds: [OPERATOR_ID],
      stateDirectory: '/tmp/state',
      cwd: '/tmp/cwd',
      inProcess: true,
      assistant: { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe-2026', person: ALICE },
      project: { projectCode: 'qinghe-2026', sourcePath: '/tmp/src', publishRoot: '/tmp/pub', owners: [ALICE], readers: [BOB] },
      team: {
        workspaceId: '/tmp/cwd',
        groupChatId: GROUP_CHAT_ID,
        leadRoute: route,
        seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
      },
      groupToDm: {
        enabled: true,
        groupChatId: GROUP_CHAT_ID,
        target: { kind: 'standing_team', teamId: 'unsupported-roster', workspaceId: '/tmp/cwd' },
        privateBindings: [{ person: ALICE, dmChatId: ALICE_DM_CHAT_ID }],
      },
    })).toThrow('supported teamId')

    // 2. Runtime admission fails before reserving any team task when GroupDmRouter carries an unsupported teamId.
    const ws = await createWorkspace()
    let llmCalls = 0
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      registerAssistantCatalog(ctx)
      registerFakeTeamProvisioner(ctx)
      ctx.llm.registerAdapter(['fixture'], createMockAdapter('NEVER_CALLED', () => { llmCalls += 1 }))

      await ctx.plugin(runtimePlugin, {
        tenantId: TARGET_TENANT_ID,
        operatorIds: [OPERATOR_ID],
        stateDirectory: ws.runtimeStateDir,
        cwd: ws.workspaceDir,
        inProcess: true,
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 1,
        modelSelection: route,
        assistant: { assistantId: ASSISTANT_ID, chatId: ALICE_DM_CHAT_ID, projectCode: 'qinghe-2026', person: ALICE },
        project: {
          projectCode: 'qinghe-2026', sourcePath: ws.sourceDir, publishRoot: ws.publishDir,
          owners: [ALICE], readers: [BOB], guidelinesFile: 'guidelines.md',
        },
        team: {
          workspaceId: ws.workspaceDir, groupChatId: GROUP_CHAT_ID, audienceSource: 'ingress',
          leadRoute: route,
          seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
        },
        groupToDm: {
          enabled: true,
          groupChatId: GROUP_CHAT_ID,
          target: { kind: 'standing_team', teamId: 'document', workspaceId: ws.workspaceDir },
          privateBindings: [{ person: ALICE, dmChatId: ALICE_DM_CHAT_ID }],
        },
      })
      const runtime = ctx.get('imRuntime') as TenantRuntimeService
      const router = runtime.groupDmRouter!
      // Inject an unsupported standing_team target directly on the router config to verify runtime pre-admission check.
      Object.assign(router.config, {
        target: { kind: 'standing_team', teamId: 'rogue-team', workspaceId: ws.workspaceDir },
      })
      await router.upsertBinding({
        person: ALICE,
        dmChatId: ALICE_DM_CHAT_ID,
        allowedTargets: [`standing_team:rogue-team:${ws.workspaceDir}`],
      })
      const deliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: GROUP_CHAT_ID,
        chatType: 'group', senderId: ALICE.value, senderIds: { open_id: ALICE.value }, eventId: 'evt-unsupported-team',
      })
      await expect(runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey,
        requestId: randomUUID(), operatorId: OPERATOR_ID, prompt: '请文书组处理', sessionId: null,
      })).rejects.toThrow("Unsupported group-to-DM standing_team target 'rogue-team'")
      expect(llmCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

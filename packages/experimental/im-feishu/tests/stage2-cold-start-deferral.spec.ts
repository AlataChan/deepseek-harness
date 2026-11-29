/**
 * Keyless end-to-end regressions for Stage 2 cold-start provisioning, initial standby
 * settlement suppression, retryable pre-receipt busy deferral, and post-admission child settlement.
 */
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-experimental-tool-agent-team'
import { TestSessionQuery } from '../../agent-team/tests/test-session-query.ts'
import { IngressService } from '../src/ingress.ts'
import { runIngressDispatchPass } from '../src/ingress-plugin.ts'
import { IpcNotAdmittedError, TenantIpcClient, isNotAdmitted } from '../src/ipc.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { IngressStorage, ingressDomainSpec } from '../src/storage.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'

const owner: VerifiedPerson = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou_owner',
}
const route = { provider: 'mock', model: 'mock-flash' }

interface RecordedCall {
  readonly sessionId: string | undefined
  readonly kind: 'seat-standby' | 'seat-work' | 'lead-spurious-settlement' | 'lead-real'
  readonly seatName?: string
  readonly toolStep: number
  readonly userText: string
}

class ColdStartStage2Adapter extends LlmAdapter {
  readonly calls: RecordedCall[] = []
  readonly drafterStandbyStarted = Promise.withResolvers<undefined>()
  private readonly drafterGate = Promise.withResolvers<undefined>()
  private readonly textGates = new Map<string, Promise<void>>()
  private readonly holdDrafterStandby: boolean
  private readonly delegateToArchivist: boolean

  constructor(options: { readonly holdDrafterStandby: boolean; readonly delegateToArchivist: boolean }) {
    super()
    this.holdDrafterStandby = options.holdDrafterStandby
    this.delegateToArchivist = options.delegateToArchivist
  }

  releaseDrafterStandby(): void {
    this.drafterGate.resolve(undefined)
  }

  holdWhen(needle: string, gate: Promise<void>): void {
    this.textGates.set(needle, gate)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const userText = options.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
      .join('\n')
    const toolResults = options.messages.filter(m => m.role === 'tool')
    const isStandby = userText.includes('常驻队友') && userText.includes('等主控派活再开工')
    const seatMatch = /机器名 ([a-z-]+)/.exec(userText)
    const isRealUserPrompt = userText.includes('帮我看看青禾申报还缺什么')
    const isSeatWork = userText.includes('post-admission:archivist-check')
    const hasSubagentSettled = userText.includes('Background subagent ')
    const kind: RecordedCall['kind'] = isSeatWork
      ? 'seat-work'
      : isStandby
        ? 'seat-standby'
        : isRealUserPrompt
          ? 'lead-real'
          : hasSubagentSettled
            ? 'lead-spurious-settlement'
            : 'lead-real'

    this.calls.push({
      sessionId: options.sessionId,
      kind,
      ...(seatMatch?.[1] !== undefined ? { seatName: seatMatch[1] } : {}),
      toolStep: toolResults.length,
      userText,
    })

    if (kind === 'seat-standby' && seatMatch?.[1] === 'drafter' && this.holdDrafterStandby) {
      this.drafterStandbyStarted.resolve(undefined)
      await this.drafterGate.promise
    } else if (kind === 'seat-standby') {
      await delay(15)
    }
    for (const [needle, gate] of this.textGates) {
      if (userText.includes(needle)) await gate
    }

    if (kind === 'lead-real' && this.delegateToArchivist && toolResults.length === 0) {
      const encoded = JSON.stringify({ target: 'archivist', message: 'post-admission:archivist-check' })
      const callId = ToolCallId('call_send_archivist')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'send_message', argumentsDelta: encoded }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'send_message', arguments: encoded } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (kind === 'lead-real' && this.delegateToArchivist && toolResults.length === 1) {
      const encoded = JSON.stringify({ timeout_ms: 15_000 })
      const callId = ToolCallId('call_wait_archivist')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'wait_agent', argumentsDelta: encoded }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'wait_agent', arguments: encoded } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const reply = kind === 'lead-real'
      ? `COLD_START_OK delegated=${String(this.delegateToArchivist)}`
      : kind === 'seat-work'
        ? 'ARCHIVIST_WORK_DONE'
        : '已就位，等待派活。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function bootRealColdStartStack(options: {
  readonly provisionWaitMs?: number
  readonly holdDrafterStandby: boolean
  readonly delegateToArchivist: boolean
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-stage2-cold-start-')))
  const stateDir = join(root, 'state')
  const ingressStateDir = join(root, 'ingress-state')
  const sessionsDir = join(root, 'sessions')
  const sourceDir = join(root, 'source')
  const publishDir = join(root, 'publish')
  const workspaceDir = join(root, 'workspace')
  for (const dir of [stateDir, ingressStateDir, sessionsDir, sourceDir, publishDir, workspaceDir]) {
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o700)
  }
  await writeFile(join(sourceDir, 'guidelines.md'), 'synthetic guidelines v1\n', 'utf8')
  await writeFile(join(sourceDir, 'checklist.txt'), 'missing: 项目时间表\n', 'utf8')

  const tenantCtx = new Context()
  await mountAgentLoopTestDependencies(tenantCtx)
  await tenantCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
  await tenantCtx.plugin(TestSessionQuery)
  await tenantCtx.plugin(AgentLoop, { agents: [] })
  await tenantCtx.plugin(SubagentService)
  await tenantCtx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await tenantCtx.plugin(SubagentFork, { providerName: 'fork' })
  await tenantCtx.plugin(TeamService, { institutionCatalogPath: join(root, 'institution-squads.json') })
  await tenantCtx.plugin(ToolAgentTeam, { freshProvider: 'spawn', forkProvider: 'fork' })
  await tenantCtx.plugin(Storage)
  await tenantCtx.plugin(UserApproval)
  await tenantCtx.plugin(UserQuestion)
  await tenantCtx.plugin(ToolAskUser, { mode: 'timed', timeout: 30, useConfiguredTimeout: true })

  for (const name of ['read', 'write', 'edit']) {
    tenantCtx.tools.register(defineTool({
      name,
      description: `stub ${name}`,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: () => Promise.resolve('ok'),
    }))
  }

  const adapter = new ColdStartStage2Adapter({
    holdDrafterStandby: options.holdDrafterStandby,
    delegateToArchivist: options.delegateToArchivist,
  })
  tenantCtx.llm.registerAdapter(['mock'], adapter)

  const conversations = new Map<string, { readonly profileId: string }>()
  tenantCtx.provide('assistants' as never, {
    getProfile: () => Promise.resolve({}),
    getConversationBySession: (sessionId: string) => Promise.resolve(conversations.get(sessionId)),
    createConversation: (profileId: string, rootSessionId: string) => {
      conversations.set(rootSessionId, { profileId })
      return Promise.resolve({ profileId, rootSessionId })
    },
  } as never)

  const socketPath = join(stateDir, 'tenant.sock')
  await tenantCtx.plugin(runtimePlugin, {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    operatorIds: ['operator-a'],
    stateDirectory: stateDir,
    cwd: workspaceDir,
    socketPath,
    resident: true,
    shutdownTimeoutMs: 5000,
    requestTimeoutMs: 15_000,
    maxActiveDeliveries: 1,
    modelSelection: route,
    assistant: { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner },
    project: {
      projectCode: 'project-a', sourcePath: sourceDir, publishRoot: publishDir,
      owners: [owner], readers: [], guidelinesFile: 'guidelines.md',
      groupReadable: true, groupReadableFiles: ['guidelines.md', 'checklist.txt'],
    },
    team: {
      workspaceId: 'workspace-a', groupChatId: 'oc_group', audienceSource: 'ingress',
      audienceMaxAgeMs: 60_000,
      ...(options.provisionWaitMs !== undefined ? { provisionWaitMs: options.provisionWaitMs } : {}),
      providerRequestLimit: 1, maxRateLimitRetries: 1, rateLimitRetryDelayMs: 10,
      leadRoute: route,
      seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
      participantChats: [],
    },
  })

  // Publish v1 snapshot before group tasks.
  const refreshAck = await tenantCtx.imRuntime.handleRouteCommand({
    id: 'refresh-1', type: 'route_command',
    deliveryKey: encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'oc_dm', senderId: 'ou_owner',
      eventId: 'evt-refresh-1', chatType: 'p2p', senderIds: { open_id: 'ou_owner' },
    }),
    requestId: randomUUID(), operatorId: 'operator-a', command: 'refresh',
  })
  expect(refreshAck.status).toBe('completed')

  const ingressCtx = new Context()
  await ingressCtx.plugin(Storage)
  const ingressSqlite = new SqliteStorageBackend({ path: join(ingressStateDir, 'ingress.sqlite'), journalMode: 'wal' })
  ingressCtx.storage.backend.register('sqlite:ingress-cold', ingressSqlite)
  const ingressFacility = new DomainFacility(ingressCtx, { backend: 'sqlite:ingress-cold', routes: {} })
  const ingressStorage = new IngressStorage(await ingressFacility.open(ingressDomainSpec))

  let ipcClient: TenantIpcClient | undefined
  const sentReplies: Array<{ readonly deliveryKey: string; readonly text: string }> = []
  const ingress = new IngressService(
    {
      maxStoredDeliveries: 100, maxPendingAdmissions: 16, maxPromptBytes: 65_536, maxReplyBytes: 65_536,
      maxEventAgeMs: 300_000, maxFutureSkewMs: 60_000, maxOutboxAttempts: 5,
    },
    ingressStorage,
    {
      async getClient(targetTenantId) {
        if (ipcClient?.isConnected()) return ipcClient
        const client = new TenantIpcClient({
          socketPath, ingressId: 'im-ingress-cold-test', targetTenantId, workspaceId: 'workspace-a',
        })
        await client.connect()
        ipcClient = client
        return client
      },
    },
    {
      async sendReply(record) {
        sentReplies.push({ deliveryKey: record.deliveryKey, text: record.outboxReplyText ?? '' })
        return { messageId: `om_${sentReplies.length}` }
      },
    },
    {
      appId: 'app-1', tenantId: 'org-1', chatId: 'oc_group', botOpenId: 'ou_bot',
      operatorId: 'operator-a', targetTenantId: 'tenant-a', memberIdType: 'open_id',
    },
    {
      fetchGroupMembers: () => Promise.resolve({
        complete: true, members: [personKey(owner)], observedAt: new Date().toISOString(),
      }),
    },
  )

  cleanups.push(async () => {
    adapter.releaseDrafterStandby()
    await ingress.close().catch(() => undefined)
    await ipcClient?.close().catch(() => undefined)
    await ingressCtx.fiber.dispose().catch(() => undefined)
    await ingressSqlite.close().catch(() => undefined)
    await tenantCtx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })

  return { tenantCtx, adapter, ingress, ingressStorage, sentReplies }
}

describe.skipIf(process.platform === 'win32')('Stage 2 cold-start provisioning and ingress busy deferral', () => {
  it('provisions four real standing seats with zero pre-admission Lead turns/asks and preserves normal post-admission child settlement', async () => {
    const fx = await bootRealColdStartStack({
      holdDrafterStandby: false,
      delegateToArchivist: true,
    })

    const accepted = await fx.ingress.handleIncomingMessage({
      provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'oc_group', chatType: 'group',
      senderId: 'ou_owner', senderFamily: 'open_id', senderIds: { open_id: 'ou_owner' },
      eventId: 'evt-cold-1', messageId: 'om-cold-1', createTime: Date.now(),
      text: '@_user_1 帮我看看青禾申报还缺什么',
      mentions: [{ key: '@_user_1', openId: 'ou_bot' }],
    })

    const deferredErrors: unknown[] = []
    await vi.waitFor(async () => {
      await runIngressDispatchPass(() => fx.ingress.dispatchPending(), undefined, (err) => { deferredErrors.push(err) })
      expect(fx.sentReplies).toHaveLength(1)
    }, { timeout: 15_000, interval: 40 })

    expect(deferredErrors).toHaveLength(0)
    expect(fx.sentReplies[0]?.text).toContain('COLD_START_OK delegated=true')

    const finalDelivery = fx.ingressStorage.getDelivery(accepted.deliveryKey)
    expect(finalDelivery).toMatchObject({
      status: 'completed',
      requestId: accepted.requestId,
      outboxStatus: 'sent',
    })
    const leadSessionId = finalDelivery!.sessionId!
    const leadAgent = fx.tenantCtx.agents.get(SessionId(leadSessionId))
    expect(leadAgent).toBeDefined()

    // All 4 canonical standing seats were provisioned through the real provisionReservedRoster path.
    const members = fx.tenantCtx.agentTeams.listMembers(leadAgent!)
    expect(members.filter(m => m.role === 'teammate').map(m => m.name)).toEqual([
      'archivist', 'drafter', 'metric-checker', 'reviewer',
    ])

    // Zero spurious pre-admission Lead turns or ask_user_question tool calls occurred.
    expect(fx.adapter.calls.filter(c => c.kind === 'lead-spurious-settlement')).toHaveLength(0)
    const leadEvents = leadAgent!.session.snapshotEvents()
    const leadUserMessages = leadEvents.filter(e => e.type === 'user/message')
    expect(JSON.stringify(leadUserMessages[0])).toContain('帮我看看青禾申报还缺什么')
    expect(JSON.stringify(leadUserMessages[0])).not.toContain('Background subagent')
    const askToolCalls = leadEvents.filter(e => e.type === 'tool/call' && e.data.name === 'ask_user_question')
    expect(askToolCalls).toHaveLength(0)

    // Normal post-admission child delegation ran on archivist and delivered its post-admission settlement notice to Lead!
    expect(fx.adapter.calls.filter(c => c.kind === 'seat-work')).toHaveLength(1)
    expect(leadUserMessages.slice(1).some(e => JSON.stringify(e).includes('Background subagent'))).toBe(true)
  })

  it('defers deliberately slow standby provisioning across multiple passes without crashing and completes once with the same receipt/session', async () => {
    const fx = await bootRealColdStartStack({
      provisionWaitMs: 250,
      holdDrafterStandby: true,
      delegateToArchivist: false,
    })

    const accepted = await fx.ingress.handleIncomingMessage({
      provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'oc_group', chatType: 'group',
      senderId: 'ou_owner', senderFamily: 'open_id', senderIds: { open_id: 'ou_owner' },
      eventId: 'evt-defer-1', messageId: 'om-defer-1', createTime: Date.now(),
      text: '@_user_1 帮我看看青禾申报还缺什么',
      mentions: [{ key: '@_user_1', openId: 'ou_bot' }],
    })

    // Pass 1: all 4 seats spawn, drafter stays held past provisionWaitMs -> typed IpcNotAdmittedError -> deferred without throwing!
    const pass1Errors: unknown[] = []
    const pass1Deferred = await runIngressDispatchPass(
      () => fx.ingress.dispatchPending(),
      undefined,
      (err) => { pass1Errors.push(err) },
    )
    expect(pass1Deferred).toBe(true)
    expect(pass1Errors).toHaveLength(1)
    expect(isNotAdmitted(pass1Errors[0])).toBe(true)

    // Other 3 seats already finished standby, yet Lead had ZERO spurious turns and ZERO receipts exist.
    await fx.adapter.drafterStandbyStarted.promise
    const afterPass1 = fx.ingressStorage.getDelivery(accepted.deliveryKey)
    expect(afterPass1).toMatchObject({ status: 'received', requestId: accepted.requestId, sessionId: null })
    expect(fx.sentReplies).toHaveLength(0)
    expect(fx.adapter.calls.filter(c => c.kind === 'lead-spurious-settlement')).toHaveLength(0)
    expect(fx.adapter.calls.filter(c => c.kind === 'lead-real')).toHaveLength(0)

    const initialDeliveryCheck = await fx.tenantCtx.imRuntime.handleGetDelivery({
      id: 'check-reserved', type: 'get_delivery', deliveryKey: accepted.deliveryKey,
    })
    expect(initialDeliveryCheck.reconciliation.state).toBe('reserved')
    const reservedLeadId = initialDeliveryCheck.reconciliation.state === 'reserved'
      ? initialDeliveryCheck.reconciliation.sessionId
      : ''
    expect(reservedLeadId).toBeTruthy()
    const leadAgent = fx.tenantCtx.agents.get(SessionId(reservedLeadId))
    expect(leadAgent).toBeDefined()
    const initialSeatIds = fx.tenantCtx.agentTeams.listMembers(leadAgent!)
      .filter(m => m.role === 'teammate')
      .map(m => ({ name: m.name, id: m.id }))
    expect(initialSeatIds).toHaveLength(4)

    // Pass 2 & Pass 3 while drafter is STILL held busy (and provisionStep is already 'ready'): still deferred cleanly!
    for (let pass = 0; pass < 2; pass += 1) {
      const retryErrors: unknown[] = []
      const deferred = await runIngressDispatchPass(
        () => fx.ingress.dispatchPending(),
        undefined,
        (err) => { retryErrors.push(err) },
      )
      expect(deferred).toBe(true)
      expect(retryErrors).toHaveLength(1)
      expect(isNotAdmitted(retryErrors[0])).toBe(true)
    }
    expect(fx.sentReplies).toHaveLength(0)

    // Release drafter -> next passes admit the exact same delivery/requestId/Lead/seats and send exactly once!
    fx.adapter.releaseDrafterStandby()
    await vi.waitFor(async () => {
      await runIngressDispatchPass(() => fx.ingress.dispatchPending(), undefined)
      expect(fx.sentReplies).toHaveLength(1)
    }, { timeout: 15_000, interval: 40 })

    const finalDelivery = fx.ingressStorage.getDelivery(accepted.deliveryKey)
    expect(finalDelivery).toMatchObject({
      status: 'completed',
      requestId: accepted.requestId,
      sessionId: reservedLeadId,
      outboxStatus: 'sent',
    })
    expect(fx.sentReplies[0]?.text).toContain('COLD_START_OK')

    // Exact same 4 seats were reused with zero duplicate spawns and zero pre-admission Lead turns!
    const finalSeatIds = fx.tenantCtx.agentTeams.listMembers(leadAgent!)
      .filter(m => m.role === 'teammate')
      .map(m => ({ name: m.name, id: m.id }))
    expect(finalSeatIds).toEqual(initialSeatIds)
    expect(fx.adapter.calls.filter(c => c.kind === 'lead-spurious-settlement')).toHaveLength(0)
    expect(fx.adapter.calls.filter(c => c.kind === 'lead-real')).toHaveLength(1)
  })

  it('returns retryable IpcNotAdmittedError when an unowned Lead is busy and fails fast on unowned ask_user_question', async () => {
    const fx = await bootRealColdStartStack({
      provisionWaitMs: 250,
      holdDrafterStandby: true,
      delegateToArchivist: false,
    })

    // Reserve a team task first (drafter held so no receipt is created yet).
    const key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'oc_group', senderId: 'ou_owner',
      eventId: 'evt-unowned-1', chatType: 'group', senderIds: { open_id: 'ou_owner' },
    })
    const reqId = randomUUID()
    const cleanAudience = { complete: true, members: [personKey(owner)], observedAt: new Date().toISOString() }
    await expect(fx.tenantCtx.imRuntime.handleSubmitDelivery({
      id: randomUUID(), type: 'submit_delivery', deliveryKey: key, requestId: reqId,
      operatorId: 'operator-a', prompt: '帮我看看青禾申报还缺什么', sessionId: null,
      groupAudience: cleanAudience,
    })).rejects.toBeInstanceOf(IpcNotAdmittedError)

    const reserved = await fx.tenantCtx.imRuntime.handleGetDelivery({
      id: 'get-unowned', type: 'get_delivery', deliveryKey: key,
    })
    expect(reserved.reconciliation.state).toBe('reserved')
    const leadId = reserved.reconciliation.state === 'reserved' ? reserved.reconciliation.sessionId : ''
    const leadAgent = fx.tenantCtx.agents.get(SessionId(leadId))!

    // Unowned Lead calling ask_user_question must fail immediately with BAD_QUESTION instead of hanging 30s!
    const started = Date.now()
    await expect(fx.tenantCtx.userQuestions.askTimed({
      agent: leadAgent,
      questions: [{ id: 'q1', question: 'unowned question?' }],
    }, ToolCallId('tc-unowned'), 30_000)).rejects.toSatisfy(
      (err: unknown) => err instanceof UserQuestionError && err.code === 'BAD_QUESTION',
    )
    expect(Date.now() - started).toBeLessThan(2000)

    // Release drafter so seats are idle, then manually make the unowned Lead busy -> submit returns IpcNotAdmittedError!
    fx.adapter.releaseDrafterStandby()
    await vi.waitFor(() => {
      const members = fx.tenantCtx.agentTeams.listMembers(leadAgent)
      expect(members.filter(m => m.role === 'teammate' && m.status === 'running')).toHaveLength(0)
    })
    const leadGate = Promise.withResolvers<undefined>()
    fx.adapter.holdWhen('external unowned turn', leadGate.promise)
    leadAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'external unowned turn' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(leadAgent.status).toBe('running') })

    try {
      await expect(fx.tenantCtx.imRuntime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: key, requestId: reqId,
        operatorId: 'operator-a', prompt: '帮我看看青禾申报还缺什么', sessionId: null,
        groupAudience: cleanAudience,
      })).rejects.toBeInstanceOf(IpcNotAdmittedError)
    } finally {
      leadGate.resolve(undefined)
      await leadAgent.whenIdle()
    }
  })
})

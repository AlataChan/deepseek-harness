/** Keyless regressions for Stage 2 review fixes (FIX-1, FIX-2, FIX-5). */
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import { bindFactQuestions } from '../src/fact-question.ts'
import { IpcAdmissionRejectedError, type SubmitDeliveryRequest } from '../src/ipc.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import { ClarificationStore, clarificationDomainSpec } from '../src/clarification-store.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { TaskAuthority, taskDomainSpec } from '../src/task-authority.ts'
import { TEAM_LEAD_PILOT_TOOLS } from '../src/task-tool-gate.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import type { GroupAudienceSnapshot, GroupMembershipObservation } from '../src/group-audience.ts'
import { createServiceFixture } from './service-fixture.ts'

const owner: VerifiedPerson = {
  provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'open_id', value: 'ou_owner',
}
const reader: VerifiedPerson = { ...owner, value: 'ou_reader' }
const route = { provider: 'fixture', model: 'fixture' }

function deliveryKey(chatId: string, sender: string, eventId: string, chatType: 'p2p' | 'group'): string {
  return encodeIngressDeliveryKey({
    provider: 'feishu', appId: 'app', tenantId: 'tenant-a', chatId, senderId: sender, eventId,
    chatType, senderIds: { open_id: sender },
  })
}

function submitReq(key: string, prompt: string, groupAudience?: GroupMembershipObservation): SubmitDeliveryRequest {
  return {
    id: randomUUID(), type: 'submit_delivery', deliveryKey: key, requestId: randomUUID(),
    operatorId: 'operator-a', prompt, sessionId: null,
    ...(groupAudience !== undefined ? { groupAudience } : {}),
  }
}

class TextReplyAdapter extends LlmAdapter {
  calls = 0
  constructor(private readonly reply = 'team completed reply') { super() }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Stage 2 review fixes', () => {
  it('FIX-1: recovers a cold restart after partial Lead+2-seat provisioning by resuming the exact Lead and spawning only missing seats', async () => {
    const baseDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-fix1-cold-')))
    const stateDir = join(baseDir, 'state')
    const sessionsDir = join(baseDir, 'sessions')
    const sourceDir = join(baseDir, 'source')
    const publishDir = join(baseDir, 'publish')
    const workspaceDir = join(baseDir, 'workspace')
    await mkdir(stateDir, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(sourceDir, { recursive: true })
    await mkdir(publishDir, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    await writeFile(join(sourceDir, 'guidelines.md'), 'public guidelines v1\n', 'utf8')

    const observedAt = new Date().toISOString()
    const cleanAudience: GroupMembershipObservation = {
      complete: true, observedAt, members: [personKey(owner), personKey(reader)],
    }

    const runtimeConfig = {
      tenantId: 'tenant-a',
      operatorIds: ['operator-a'],
      stateDirectory: stateDir,
      cwd: workspaceDir,
      socketPath: join(stateDir, 'runtime.sock'),
      shutdownTimeoutMs: 5000,
      maxActiveDeliveries: 1,
      modelSelection: route,
      assistant: {
        assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner,
      },
      project: {
        projectCode: 'project-a', sourcePath: sourceDir, publishRoot: publishDir,
        owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md', groupReadable: true,
      },
      team: {
        workspaceId: 'ws-document', groupChatId: 'oc_group', audienceSource: 'ingress' as const,
        audienceMaxAgeMs: 60_000, providerRequestLimit: 1, maxRateLimitRetries: 1, rateLimitRetryDelayMs: 10,
        leadRoute: route,
        seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
        participantChats: [{ personKey: personKey(reader), chatId: 'oc_reader' }],
      },
    }

    const key = deliveryKey('oc_group', 'ou_owner', 'evt-cold-partial', 'group')
    const req = submitReq(key, '帮我看看青禾申报还缺什么', cleanAudience)
    const spawnedBatches: string[][] = []
    let persistedLeadId = ''
    const persistedFirstSeats: Record<string, string> = {}

    const mountBoot = async (failAfterTwo: boolean) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(UserApproval)
      await ctx.plugin(UserQuestion)
      const adapter = new TextReplyAdapter('cold recovery complete')
      ctx.llm.registerAdapter(['fixture'], adapter)
      for (const toolName of TEAM_LEAD_PILOT_TOOLS) {
        ctx.tools.register(defineTool({
          name: toolName,
          description: `stub ${toolName}`,
          parameters: {},
          output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
          execute: () => Promise.resolve('ok'),
        }))
      }
      const conversations = new Map<string, { readonly profileId: string }>()
      ctx.provide('assistants' as never, {
        getProfile: () => Promise.resolve({}),
        getConversationBySession: (sessionId: string) => Promise.resolve(conversations.get(sessionId)),
        createConversation: (profileId: string, rootSessionId: string) => {
          conversations.set(rootSessionId, { profileId })
          return Promise.resolve({ profileId, rootSessionId })
        },
      } as never)
      const seatMembersByLead = new Map<string, Array<{ id: string; name: string; status: string }>>()
      ctx.provide('agentTeams' as never, {
        async provisionReservedRoster(
          lead: { id: string; session: { id: string; header: { cwd?: string } } },
          options: {
            readonly squadId: string
            readonly seats: readonly { readonly name: string; readonly provider: string; readonly model: string }[]
            readonly onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => void | Promise<void>
          },
        ) {
          // Cold restart MUST resume the reserved Lead into ctx.agents BEFORE spawnSeats runs.
          expect(ctx.agents.get(SessionId(lead.id))).toBeDefined()
          spawnedBatches.push(options.seats.map(s => s.name))
          const created: Array<{ name: string; sessionId: string }> = []
          const members = seatMembersByLead.get(lead.id) ?? []
          seatMembersByLead.set(lead.id, members)
          for (const seat of options.seats) {
            const handle = await ctx.agents.create({
              sessionId: SessionId(randomUUID()),
              meta: { cwd: lead.session.header.cwd ?? workspaceDir, parentSession: SessionId(lead.id) },
              agentOptions: { provider: seat.provider, model: seat.model },
            })
            const spawned = { name: seat.name, sessionId: handle.agent.session.id }
            created.push(spawned)
            members.push({ id: spawned.sessionId, name: seat.name, status: 'inactive' })
            await options.onSeatSpawned?.(spawned)
            if (failAfterTwo && created.length === 2) {
              throw new Error('simulated cold crash after 2 seats')
            }
          }
          return created
        },
        listMembers(lead: { id: string }) {
          return seatMembersByLead.get(lead.id) ?? []
        },
      } as never)
      await ctx.plugin(runtimePlugin, runtimeConfig)
      return { ctx, adapter }
    }

    try {
      // Boot 1: publish snapshot v1, then crash mid-provisioning after Lead + 2 seats persist.
      const boot1 = await mountBoot(true)
      try {
        const refreshAck = await boot1.ctx.imRuntime.handleRouteCommand({
          id: 'refresh-1', type: 'route_command',
          deliveryKey: deliveryKey('oc_dm', 'ou_owner', 'evt-refresh', 'p2p'),
          requestId: randomUUID(), operatorId: 'operator-a', command: 'refresh',
        })
        expect(refreshAck.status).toBe('completed')

        await expect(boot1.ctx.imRuntime.handleSubmitDelivery(req)).rejects.toThrow(/simulated cold crash after 2 seats/)
        const duringCrash = await boot1.ctx.imRuntime.handleGetDelivery({
          id: 'get-crash', type: 'get_delivery', deliveryKey: key,
        })
        expect(duringCrash.reconciliation.state).toBe('reserved')
        const roomStore = await boot1.ctx.imRuntime.handleSubmitDelivery({
          ...submitReq(deliveryKey('oc_group', 'ou_owner', 'evt-status-probe', 'group'), '状态', cleanAudience),
        })
        expect(roomStore.status).toBe('admitted')
        await vi.waitFor(async () => {
          const st = await boot1.ctx.imRuntime.handleGetDelivery({
            id: 'get-st', type: 'get_delivery', deliveryKey: deliveryKey('oc_group', 'ou_owner', 'evt-status-probe', 'group'),
          })
          expect(st.reconciliation.state).toBe('completed')
        })
        // Extract persisted lead id & first two seats directly from the Lead's session header.
        const leadAgents = boot1.ctx.agents.list().filter(a => a.session.header.parentSession === undefined)
        const teamLead = leadAgents.find(a => a.session.header.cwd?.includes('draft'))
        expect(teamLead).toBeDefined()
        persistedLeadId = teamLead!.session.id
        const childAgents = boot1.ctx.agents.list().filter(a => a.session.header.parentSession === persistedLeadId)
        expect(childAgents).toHaveLength(2)
        persistedFirstSeats.archivist = childAgents[0]!.session.id
        persistedFirstSeats.drafter = childAgents[1]!.session.id
      } finally {
        await boot1.ctx.fiber.dispose()
      }

      // Boot 2 (cold restart — ctx.agents starts completely empty!): re-submit exact same delivery.
      const boot2 = await mountBoot(false)
      try {
        expect(boot2.ctx.agents.list()).toHaveLength(0)
        const recovered = await boot2.ctx.imRuntime.handleSubmitDelivery({ ...req, id: randomUUID() })
        expect(recovered.sessionId).toBe(persistedLeadId)
        expect(recovered.status).toBe('admitted')
        await vi.waitFor(async () => {
          const done = await boot2.ctx.imRuntime.handleGetDelivery({
            id: 'get-recovered', type: 'get_delivery', deliveryKey: key,
          })
          expect(done.reconciliation).toMatchObject({
            state: 'completed', sessionId: persistedLeadId, resultText: 'cold recovery complete',
          })
        })
        expect(spawnedBatches).toEqual([
          ['archivist', 'drafter', 'metric-checker', 'reviewer'],
          ['metric-checker', 'reviewer'],
        ])
        expect(boot2.adapter.calls).toBe(1)
      } finally {
        await boot2.ctx.fiber.dispose()
      }
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })

  it('FIX-2: settles promotion-time rejected queued task to done and promotes Task 3 cleanly, plus pre-receipt cancel', async () => {
    const observedAt = new Date().toISOString()
    let audience: GroupAudienceSnapshot = {
      complete: true, sourceReadable: true, observedAt, members: [personKey(owner), personKey(reader)],
    }
    let teams!: TeamExecution
    let authority!: TaskAuthority
    let readerGranted = true
    const fx = await createServiceFixture(true, 'native', async ({ facility, directory }) => {
      const source = join(directory, 'source')
      const publish = join(directory, 'publish')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'guidelines.md'), 'synthetic guidelines\n', 'utf8')
      const share = {
        projectCode: 'project-a', sourcePath: source, publishRoot: publish,
        owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
      }
      const assistant = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }
      authority = await TaskAuthority.open(await facility.open(taskDomainSpec), assistant, share)
      await authority.execute({
        operation: 'refresh', deliveryKey: 'refresh-1', requestId: 'refresh-1', prompt: 'im-op:refresh',
        person: owner, assistantId: assistant.assistantId, projectCode: share.projectCode, audienceChatId: assistant.chatId,
      })
      teams = new TeamExecution(await facility.open(teamDomainSpec), share, {
        workspaceId: 'ws-document', groupChatId: 'oc_group', leadRoute: route,
        seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
        boundDm: { personKey: personKey(owner), chatId: 'oc_dm' },
        participantChats: [{ personKey: personKey(reader), chatId: 'oc_reader' }],
      }, async () => audience,
      () => authority.grantKeys().filter(k => readerGranted || k !== personKey(reader)),
      () => authority.currentSnapshot(), 60_000)
      return {
        tasks: authority,
        routes: {
          clarifications: new ClarificationStore(await facility.open(clarificationDomainSpec)),
          conversationDirectory: directory, clarificationTtlMs: 60_000, recall: async () => undefined,
        },
        teams,
        teamHooks: { async spawnSeats(_lead, seats) { return seats.map(s => ({ name: s.name, sessionId: `seat-${s.name}` })) } },
      }
    })

    try {
      // Task 1 (owner) holds the single active slot; Task 2 (reader) and Task 3 (owner) queue behind it.
      const k1 = deliveryKey('oc_group', 'ou_owner', 'evt-q1', 'group')
      const k2 = deliveryKey('oc_group', 'ou_reader', 'evt-q2', 'group')
      const k3 = deliveryKey('oc_group', 'ou_owner', 'evt-q3', 'group')
      const req1 = submitReq(k1, '帮我看看任务一还缺什么')
      const req2 = submitReq(k2, '帮我看看任务二还缺什么')
      const req3 = submitReq(k3, '帮我看看任务三还缺什么')

      await fx.runtime.handleSubmitDelivery(req1)
      await vi.waitFor(() => { expect(fx.adapter.calls).toBe(1) })
      await fx.runtime.handleSubmitDelivery(req2)
      await fx.runtime.handleSubmitDelivery(req3)
      expect(teams.byDelivery(k1)?.queue).toBe('running')
      expect(teams.byDelivery(k2)?.queue).toBe('queued')
      expect(teams.byDelivery(k3)?.queue).toBe('queued')

      // Revoke reader's grant BEFORE Task 2 promotes, leaving owner (Task 3) authorized.
      readerGranted = false
      audience = { complete: true, sourceReadable: true, observedAt: new Date().toISOString(), members: [personKey(owner)] }

      // Cancel Task 1 -> Task 2 promotes to running.
      await fx.runtime.handleCancelDelivery({ id: 'cancel-1', type: 'cancel_delivery', deliveryKey: k1 })
      expect(teams.byDelivery(k2)?.queue).toBe('running')

      // Promotion-time re-submit of Task 2 is rejected -> MUST settle Task 2 to done/cancelled AND promote Task 3!
      await expect(fx.runtime.handleSubmitDelivery({ ...req2, id: randomUUID() }))
        .rejects.toBeInstanceOf(IpcAdmissionRejectedError)
      expect(teams.byDelivery(k2)).toMatchObject({ queue: 'done', state: 'cancelled' })
      expect(await fx.runtime.handleGetDelivery({ id: 'get-2', type: 'get_delivery', deliveryKey: k2 }))
        .toMatchObject({ reconciliation: { state: 'cancelled', requestId: req2.requestId } })
      expect(teams.byDelivery(k3)?.queue).toBe('running')

      // Task 3 now admits and runs cleanly!
      const admitted3 = await fx.runtime.handleSubmitDelivery({ ...req3, id: randomUUID() })
      expect(admitted3.status).toBe('admitted')
      await vi.waitFor(() => { expect(fx.adapter.calls).toBe(2) })

      // Also verify pre-receipt cancel of a queued task releases it to cancelled/done without wedging Task 5.
      const k4 = deliveryKey('oc_group', 'ou_owner', 'evt-q4', 'group')
      const k5 = deliveryKey('oc_group', 'ou_owner', 'evt-q5', 'group')
      const req4 = submitReq(k4, '帮我看看任务四还缺什么')
      const req5 = submitReq(k5, '帮我看看任务五还缺什么')
      await fx.runtime.handleSubmitDelivery(req4)
      await fx.runtime.handleSubmitDelivery(req5)
      expect(teams.byDelivery(k4)?.queue).toBe('queued')
      expect(teams.byDelivery(k5)?.queue).toBe('queued')

      const cancel4 = await fx.runtime.handleCancelDelivery({ id: 'cancel-4', type: 'cancel_delivery', deliveryKey: k4 })
      expect(cancel4.status).toBe('cancelled')
      expect(teams.byDelivery(k4)).toMatchObject({ queue: 'done', state: 'cancelled' })
      expect(await fx.runtime.handleGetDelivery({ id: 'get-4', type: 'get_delivery', deliveryKey: k4 }))
        .toMatchObject({ reconciliation: { state: 'cancelled', requestId: req4.requestId } })

      await fx.runtime.handleCancelDelivery({ id: 'cancel-3', type: 'cancel_delivery', deliveryKey: k3 })
      expect(teams.byDelivery(k5)?.queue).toBe('running')
      await fx.runtime.handleCancelDelivery({ id: 'cancel-5', type: 'cancel_delivery', deliveryKey: k5 })
      expect(teams.byDelivery(k5)).toMatchObject({ queue: 'done', state: 'cancelled' })
    } finally {
      await fx.close()
    }
  })

  it('FIX-5a: rejects Lead ask_user_question while a child seat is active and allows it once seats settle', async () => {
    const observedAt = new Date().toISOString()
    const audience: GroupAudienceSnapshot = {
      complete: true, sourceReadable: true, observedAt, members: [personKey(owner), personKey(reader)],
    }
    let teams!: TeamExecution
    let authority!: TaskAuthority
    let clarifications!: ClarificationStore
    const fx = await createServiceFixture(false, 'native', async ({ facility, directory }) => {
      const source = join(directory, 'source')
      const publish = join(directory, 'publish')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'guidelines.md'), 'synthetic guidelines\n', 'utf8')
      const share = {
        projectCode: 'project-a', sourcePath: source, publishRoot: publish,
        owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
      }
      const assistant = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }
      authority = await TaskAuthority.open(await facility.open(taskDomainSpec), assistant, share)
      await authority.execute({
        operation: 'refresh', deliveryKey: 'refresh-1', requestId: 'refresh-1', prompt: 'im-op:refresh',
        person: owner, assistantId: assistant.assistantId, projectCode: share.projectCode, audienceChatId: assistant.chatId,
      })
      clarifications = new ClarificationStore(await facility.open(clarificationDomainSpec))
      teams = new TeamExecution(await facility.open(teamDomainSpec), share, {
        workspaceId: 'ws-document', groupChatId: 'oc_group', leadRoute: route,
        seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
        boundDm: { personKey: personKey(owner), chatId: 'oc_dm' },
        participantChats: [{ personKey: personKey(reader), chatId: 'oc_reader' }],
      }, async () => audience, () => authority.grantKeys(), () => authority.currentSnapshot(), 60_000)
      return {
        tasks: authority,
        routes: { clarifications, conversationDirectory: directory, clarificationTtlMs: 60_000, recall: async () => undefined },
        teams,
        teamHooks: { async spawnSeats(_lead, seats) { return seats.map(s => ({ name: s.name, sessionId: `seat-${s.name}` })) } },
      }
    })

    try {
      await fx.ctx.plugin(UserQuestion)
      let seatStatus: 'running' | 'inactive' = 'running'
      fx.ctx.provide('agentTeams' as never, {
        listMembers: () => [{ id: 'seat-archivist', name: 'archivist', role: 'teammate', status: seatStatus }],
      } as never)

      const key = deliveryKey('oc_group', 'ou_owner', 'evt-ask-guard', 'group')
      const reqId = randomUUID()
      const reserved = await teams.reserve({
        deliveryKey: key, requestId: reqId, person: owner, audience: 'group',
        audienceChatId: 'oc_group', prompt: '帮我看看申报清单还缺什么',
        groupAudience: { complete: true, observedAt, members: [personKey(owner), personKey(reader)] },
      })
      const leadHandle = await fx.ctx.agents.create({
        sessionId: SessionId(reserved.task.leadSessionId),
        meta: { cwd: reserved.task.draftPath },
        agentOptions: route,
      })
      try {
        bindFactQuestions(fx.ctx, authority, clarifications, 60_000, () => ({
          deliveryKey: key, operatorId: 'operator-a', sessionId: reserved.task.leadSessionId,
          requestId: reqId, status: 'admitted', createdAt: observedAt, updatedAt: observedAt,
          resultText: null, error: null,
        }), teams)

        // While seat is running, ask_user_question MUST be rejected and task must NOT transition to waiting.
        await expect(fx.ctx.userQuestions.askTimed({
          agent: leadHandle.agent,
          questions: [{ id: 'q1', question: '项目截止日期是哪天？' }],
        }, ToolCallId('tc-1'), 5_000)).rejects.toSatisfy(
          (error: unknown) => error instanceof UserQuestionError && error.code === 'BAD_QUESTION',
        )
        expect(teams.byDelivery(key)?.state).not.toBe('waiting')

        // Once the seat settles to inactive, Lead may ask one free-text clarification and transition to waiting.
        seatStatus = 'inactive'
        const timed = await fx.ctx.userQuestions.askTimed({
          agent: leadHandle.agent,
          questions: [{ id: 'q2', question: '项目截止日期是哪天？' }],
        }, ToolCallId('tc-2'), 5_000)
        expect(timed).toEqual({ pending: true, callId: ToolCallId('tc-2') })
        expect(teams.byDelivery(key)?.state).toBe('waiting')
        expect(clarifications.pending(personKey(owner), 'oc_group', new Date().toISOString())).toHaveLength(1)
      } finally {
        await leadHandle.dispose()
      }
    } finally {
      await fx.close()
    }
  })

  it('FIX-5b: waits for team seats to settle before committing completion delivery and promoting Task 2', async () => {
    const observedAt = new Date().toISOString()
    const audience: GroupAudienceSnapshot = {
      complete: true, sourceReadable: true, observedAt, members: [personKey(owner), personKey(reader)],
    }
    let teams!: TeamExecution
    const seatGate = Promise.withResolvers<undefined>()
    const waitingReached = Promise.withResolvers<undefined>()
    let waitCalls = 0
    const fx = await createServiceFixture(false, 'native', async ({ facility, directory }) => {
      const source = join(directory, 'source')
      const publish = join(directory, 'publish')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'guidelines.md'), 'synthetic guidelines\n', 'utf8')
      const share = {
        projectCode: 'project-a', sourcePath: source, publishRoot: publish,
        owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
      }
      const assistant = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }
      const authority = await TaskAuthority.open(await facility.open(taskDomainSpec), assistant, share)
      await authority.execute({
        operation: 'refresh', deliveryKey: 'refresh-1', requestId: 'refresh-1', prompt: 'im-op:refresh',
        person: owner, assistantId: assistant.assistantId, projectCode: share.projectCode, audienceChatId: assistant.chatId,
      })
      teams = new TeamExecution(await facility.open(teamDomainSpec), share, {
        workspaceId: 'ws-document', groupChatId: 'oc_group', leadRoute: route,
        seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
        boundDm: { personKey: personKey(owner), chatId: 'oc_dm' },
        participantChats: [{ personKey: personKey(reader), chatId: 'oc_reader' }],
      }, async () => audience, () => authority.grantKeys(), () => authority.currentSnapshot(), 60_000)
      return {
        tasks: authority,
        routes: {
          clarifications: new ClarificationStore(await facility.open(clarificationDomainSpec)),
          conversationDirectory: directory, clarificationTtlMs: 60_000, recall: async () => undefined,
        },
        teams,
        teamHooks: {
          async spawnSeats(_lead, seats) { return seats.map(s => ({ name: s.name, sessionId: `seat-${s.name}` })) },
          async waitForSeatsSettled() {
            waitCalls += 1
            if (waitCalls === 1) {
              waitingReached.resolve(undefined)
              await seatGate.promise
            }
          },
        },
      }
    })

    try {
      const k1 = deliveryKey('oc_group', 'ou_owner', 'evt-seat-wait-1', 'group')
      const k2 = deliveryKey('oc_group', 'ou_owner', 'evt-seat-wait-2', 'group')
      const req1 = submitReq(k1, '帮我看看甲材料还缺什么')
      const req2 = submitReq(k2, '帮我看看乙材料还缺什么')

      await fx.runtime.handleSubmitDelivery(req1)
      await waitingReached.promise
      // Queue Task 2 while Lead has finished its initial turn but child seats are still settling.
      await fx.runtime.handleSubmitDelivery(req2)
      expect(teams.byDelivery(k1)?.queue).toBe('running')
      expect(teams.byDelivery(k2)?.queue).toBe('queued')
      const beforeSettle = await fx.runtime.handleGetDelivery({ id: 'get-before', type: 'get_delivery', deliveryKey: k1 })
      expect(beforeSettle.reconciliation.state).toBe('admitted')

      // Release seat settlement -> Task 1 commits completion AND promotes Task 2!
      seatGate.resolve(undefined)
      await vi.waitFor(async () => {
        const done = await fx.runtime.handleGetDelivery({ id: 'get-after', type: 'get_delivery', deliveryKey: k1 })
        expect(done.reconciliation).toMatchObject({ state: 'completed', resultText: 'public final reply' })
      })
      expect(teams.byDelivery(k1)?.queue).toBe('done')
      expect(teams.byDelivery(k2)?.queue).toBe('running')
      await fx.runtime.handleCancelDelivery({ id: 'cancel-2', type: 'cancel_delivery', deliveryKey: k2 })
    } finally {
      seatGate.resolve(undefined)
      await fx.close()
    }
  })
})

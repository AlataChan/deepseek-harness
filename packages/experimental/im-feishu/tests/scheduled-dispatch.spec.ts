/**
 * Unit and integration tests for recurring `@deepseek-ai/dsh-schedule` dispatches
 * bound to typed `DispatchTarget` (`Agent | StandingTeam | Flow`) in `im-feishu`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ScheduleService, { ScheduleId } from '@deepseek-ai/dsh-schedule'
import { QINGHE_CHECKLIST_WORKFLOW_ID, QINGHE_CHECKLIST_WORKFLOW_VERSION } from '@deepseek-ai/dsh-experimental-agent-flow'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { FeishuOutboundError } from '../src/feishu-outbound.ts'
import { runtimePluginConfigSchema } from '../src/runtime-plugin.ts'
import {
  encodeScheduledOccurrenceKey,
  ScheduledDispatchController,
  scheduledDispatchDomainSpec,
  scheduledDispatchesConfigSchema,
  type ScheduledOutboundRequest,
  type ScheduledOutboundSink,
  type ScheduledTargetExecutor,
} from '../src/scheduled-dispatch.ts'
import type { VerifiedPerson } from '../src/person-identity.ts'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_test_app',
  tenantId: 'tenant_test',
  family: 'open_id',
  value: 'ou_alice_001',
}

const BOB: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_test_app',
  tenantId: 'tenant_test',
  family: 'open_id',
  value: 'ou_bob_002',
}

async function createScheduleEnv(pool = new MemoryMediaPool()) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(pool)
  ctx.effect(() => ctx.storage.backend.register('mem', backend))
  ctx.effect(() => async () => { await backend.close() })
  const facility = new DomainFacility(ctx, { backend: 'mem' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  ctx.provide('sessionController', {
    resolveAgent: vi.fn(async () => { throw new Error('unexpected session resolution') }),
    create: vi.fn(async () => { throw new Error('unexpected session creation') }),
  } as never)
  ctx.on('session/flush', async () => {})
  ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
  await ctx.plugin(ScheduleService, {})
  return {
    ctx,
    pool,
    facility,
    schedule: ctx.schedule,
    dispose: () => ctx.fiber.dispose(),
  }
}

describe('scheduledDispatches config validation and opt-in defaults', () => {
  const baseRuntime = {
    tenantId: 'tenant-a',
    operatorIds: ['op-1'],
    stateDirectory: '/tmp/state',
    cwd: '/tmp/work',
    inProcess: true,
    assistant: {
      assistantId: 'qinghe-assistant',
      chatId: 'oc_dm_alice',
      projectCode: 'qinghe',
      person: ALICE,
    },
    project: {
      projectCode: 'qinghe',
      sourcePath: '/tmp/source',
      publishRoot: '/tmp/publish',
      owners: [ALICE],
      readers: [BOB],
    },
  }

  it('keeps scheduledDispatches opt-in by default and validates target/group/operator invariants loudly', () => {
    const defaultParsed = runtimePluginConfigSchema.parse(baseRuntime)
    expect(defaultParsed.scheduledDispatches).toBeUndefined()

    expect(() => runtimePluginConfigSchema.parse({
      ...baseRuntime,
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'bad-agent',
          title: 'Wrong agent',
          prompt: 'Check',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'other-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        }],
      },
    })).toThrow(/Scheduled dispatch targets must match/)

    expect(() => runtimePluginConfigSchema.parse({
      ...baseRuntime,
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'bad-flow',
          title: 'Flow without checklistFlow',
          prompt: 'Run checklist',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'flow', workflowId: QINGHE_CHECKLIST_WORKFLOW_ID, workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        }],
      },
    })).toThrow(/Scheduled dispatch targets must match/)

    expect(() => runtimePluginConfigSchema.parse({
      ...baseRuntime,
      team: {
        workspaceId: 'ws-doc',
        groupChatId: 'oc_group_shared',
        leadRoute: { provider: 'deepseek', model: 'deepseek-chat' },
        seatRoutes: {
          archivist: { provider: 'deepseek', model: 'deepseek-chat' },
          drafter: { provider: 'deepseek', model: 'deepseek-chat' },
          'metric-checker': { provider: 'deepseek', model: 'deepseek-chat' },
          reviewer: { provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'bad-standing-team',
          title: 'Unsupported standing team',
          prompt: 'Draft',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'standing_team', teamId: 'unsupported-squad', workspaceId: 'ws-doc' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        }],
      },
    })).toThrow(/configured standing team \(document, case, comms\)/)

    expect(() => runtimePluginConfigSchema.parse({
      ...baseRuntime,
      team: {
        workspaceId: 'ws-doc',
        groupChatId: 'oc_group_shared',
        leadRoute: { provider: 'deepseek', model: 'deepseek-chat' },
        seatRoutes: {
          archivist: { provider: 'deepseek', model: 'deepseek-chat' },
          drafter: { provider: 'deepseek', model: 'deepseek-chat' },
          'metric-checker': { provider: 'deepseek', model: 'deepseek-chat' },
          reviewer: { provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'group-collision',
          title: 'Group chat collision',
          prompt: 'Check',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_group_shared',
        }],
      },
    })).toThrow(/must not equal a configured group chat ID/)

    expect(() => runtimePluginConfigSchema.parse({
      ...baseRuntime,
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'bad-operator',
          title: 'Bad operator',
          prompt: 'Check',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
          operatorId: 'unlisted-op',
        }],
      },
    })).toThrow(/operatorId must appear in runtime operatorIds/)

    expect(() => scheduledDispatchesConfigSchema.parse({
      enabled: true,
      rules: [
        {
          dispatchId: 'dup',
          title: 'One',
          prompt: 'A',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        },
        {
          dispatchId: 'dup',
          title: 'Two',
          prompt: 'B',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        },
      ],
    })).toThrow(/dispatchId values must be unique/)
  })
})

describe('ScheduledDispatchController end-to-end with real ScheduleService', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reconciles recurring tasks across restarts, executes typed targets once, pins snapshots, and sends verified 1:1 DMs', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T08:00:00.000Z'))
    const pool = new MemoryMediaPool()
    const env1 = await createScheduleEnv(pool)
    const executedCalls: { targetKind: string; snapshotVersion: string; occurrenceKey: string }[] = []
    const sentRequests: ScheduledOutboundRequest[] = []

    const config = scheduledDispatchesConfigSchema.parse({
      enabled: true,
      privateBindings: [
        { person: ALICE, dmChatId: 'oc_dm_alice' },
        { person: BOB, dmChatId: 'oc_dm_bob' },
      ],
      rules: [
        {
          dispatchId: 'qinghe-flow-every',
          title: 'Qinghe Flow Digest',
          prompt: 'Generate Qinghe checklist',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'flow', workflowId: QINGHE_CHECKLIST_WORKFLOW_ID, workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        },
        {
          dispatchId: 'bob-agent-every',
          title: 'Bob Agent Check',
          prompt: 'Summarize missing files',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: BOB,
          dmChatId: 'oc_dm_bob',
        },
      ],
    })

    const executor: ScheduledTargetExecutor = {
      checkPersonGrant: () => true,
      currentSnapshotVersion: () => 'v20261130-01',
      isObservedGroupChat: () => false,
      executeTarget: async (input) => {
        executedCalls.push({
          targetKind: input.target.kind,
          snapshotVersion: input.snapshotVersion,
          occurrenceKey: input.occurrenceKey,
        })
        return {
          taskId: `task-${executedCalls.length}`,
          sessionId: `session-sched-${executedCalls.length}`,
          replyText: `Checklist result for ${input.target.kind}`,
          snapshotVersion: input.snapshotVersion,
        }
      },
    }

    const sink: ScheduledOutboundSink = {
      verifyPrivateDmChat: async ({ chatId }) => ({ verified: true, reason: `verified ${chatId}` }),
      sendPrivateDm: async (req) => {
        sentRequests.push(req)
        return { messageId: `om_sched_${sentRequests.length}` }
      },
    }

    try {
      const domain1 = await env1.facility.open(scheduledDispatchDomainSpec)
      const controller1 = await ScheduledDispatchController.open({
        domain: domain1,
        config,
        scheduleService: env1.schedule,
        executor,
        defaultOperatorId: 'op-1',
      })
      const firstFlowScheduleId = controller1.getBinding('qinghe-flow-every')?.scheduleId
      expect(firstFlowScheduleId).toBeDefined()

      // Advance past first tick BEFORE sink attaches: nothing executes or sends prematurely.
      await vi.advanceTimersByTimeAsync(61_000)
      expect(executedCalls).toHaveLength(0)
      expect(sentRequests).toHaveLength(0)

      // Attaching outbound sink wakes overdue recurring occurrences immediately.
      const detach = controller1.attachOutboundSink(sink)
      await vi.advanceTimersByTimeAsync(0)
      expect(executedCalls).toHaveLength(2)
      expect(executedCalls.map(item => item.targetKind).sort()).toEqual(['agent', 'flow'])
      expect(sentRequests).toHaveLength(2)
      expect(sentRequests.every(req => req.text.includes('快照版本：v20261130-01'))).toBe(true)

      const occKey = encodeScheduledOccurrenceKey('qinghe-flow-every', '2026-11-30T08:01:00.000Z', false)
      const stored = controller1.getOccurrence(occKey)
      expect(stored?.status).toBe('sent')
      expect(stored?.sentMessageId).toBeDefined()
      expect(stored?.snapshotVersion).toBe('v20261130-01')

      // Duplicate fire for the exact same occurrence key is a strict idempotent no-op.
      const dupReceipt = await controller1.handleOccurrence({
        scheduleId: ScheduleId(firstFlowScheduleId!),
        dispatcherId: controller1.dispatcherId,
        record: {
          id: ScheduleId(firstFlowScheduleId!),
          kind: 'every',
          title: 'Qinghe Flow Digest',
          prompt: 'Generate Qinghe checklist',
          everySeconds: 60,
          scheduledAt: '2026-11-30T08:01:00.000Z',
        },
        occurrenceAt: '2026-11-30T08:01:00.000Z',
        manual: false,
      })
      expect(dupReceipt.outcome).toBe('delivered')
      expect(dupReceipt.outcome === 'delivered' ? dupReceipt.messageId : undefined).toBe(stored?.messageId)
      expect(executedCalls).toHaveLength(2)
      expect(sentRequests).toHaveLength(2)

      // Real ScheduleService read/history APIs confirm genuine delivery receipt.
      const flowHistory = await env1.schedule.history({ id: ScheduleId(firstFlowScheduleId!), limit: 10 })
      expect('records' in flowHistory && flowHistory.records).toHaveLength(1)
      expect('records' in flowHistory && flowHistory.records[0]?.messageId).toBe(stored?.sentMessageId)
      const flowView = await env1.schedule.view({ id: ScheduleId(firstFlowScheduleId!) })
      expect('lastDispatchAttempt' in flowView && flowView.lastDispatchAttempt?.outcome).toBe('delivered')

      detach()
      await env1.dispose()

      // Restart onto the SAME persistent pool: must reuse the exact ScheduleIds (no duplicate tasks!).
      const env2 = await createScheduleEnv(pool)
      try {
        const domain2 = await env2.facility.open(scheduledDispatchDomainSpec)
        const controller2 = await ScheduledDispatchController.open({
          domain: domain2,
          config,
          scheduleService: env2.schedule,
          executor,
          defaultOperatorId: 'op-1',
        })
        expect(controller2.getBinding('qinghe-flow-every')?.scheduleId).toBe(firstFlowScheduleId)
        expect((await env2.schedule.catalog())).toHaveLength(2)
        expect(controller2.getOccurrence(occKey)?.status).toBe('sent')
        controller2.detachOutboundSink()
      } finally {
        await env2.dispose()
      }
    } finally {
      await env1.dispose().catch(() => undefined)
    }
  })

  it('enforces fire-time and pre-send recipient/grant/binding/1:1-p2p authority checks and holds uncertain sends without auto-replay', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T09:00:00.000Z'))
    const env = await createScheduleEnv()
    try {
      let grantAllowed = true
      let dmVerifierOk = true
      let sendBehavior: 'ok' | 'ambiguous_drop' | 'non_retryable' = 'ok'
      let revokeDuringExecution = false
      let executions = 0
      let sends = 0

      const config = scheduledDispatchesConfigSchema.parse({
        enabled: true,
        privateBindings: [
          { person: ALICE, dmChatId: 'oc_dm_alice' },
        ],
        rules: [{
          dispatchId: 'alice-auth-rule',
          title: 'Alice Auth Rule',
          prompt: 'Check Qinghe',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        }],
      })

      const controllerRef: { current?: ScheduledDispatchController } = {}
      const executor: ScheduledTargetExecutor = {
        checkPersonGrant: () => grantAllowed,
        currentSnapshotVersion: () => 'v20261130-02',
        isObservedGroupChat: () => false,
        executeTarget: async () => {
          executions += 1
          if (revokeDuringExecution) {
            await controllerRef.current?.revokePrivateBinding(ALICE)
          }
          return {
            taskId: `task-${executions}`,
            sessionId: `session-${executions}`,
            replyText: 'Sensitive checklist content',
            snapshotVersion: 'v20261130-02',
          }
        },
      }

      const sink: ScheduledOutboundSink = {
        verifyPrivateDmChat: async () => (
          dmVerifierOk
            ? { verified: true, reason: 'verified p2p' }
            : { verified: false, reason: 'chat_mode is group, not p2p' }
        ),
        sendPrivateDm: async () => {
          sends += 1
          if (sendBehavior === 'ambiguous_drop') {
            throw new Error('socket hang up after request write')
          }
          if (sendBehavior === 'non_retryable') {
            throw new FeishuOutboundError('invalid chat_id', 400)
          }
          return { messageId: `om_ok_${sends}` }
        },
      }

      const domain = await env.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain,
        config,
        scheduleService: env.schedule,
        executor,
        defaultOperatorId: 'op-1',
      })
      controllerRef.current = controller
      const detach = controller.attachOutboundSink(sink)
      const scheduleId = ScheduleId(controller.getBinding('alice-auth-rule')!.scheduleId)

      // 1. Fire-time grant revocation suppresses before execution (0 executions, 0 sends).
      grantAllowed = false
      await vi.advanceTimersByTimeAsync(60_000)
      const occ1 = controller.getOccurrence(encodeScheduledOccurrenceKey('alice-auth-rule', '2026-11-30T09:01:00.000Z', false))
      expect(occ1?.status).toBe('suppressed')
      expect(occ1?.reason).toMatch(/Project grant/)
      expect(executions).toBe(0)
      expect(sends).toBe(0)

      // 2. Live 1:1 p2p check rejecting a group-shaped chat suppresses pre-send (0 sends).
      grantAllowed = true
      dmVerifierOk = false
      await vi.advanceTimersByTimeAsync(60_000)
      const occ2 = controller.getOccurrence(encodeScheduledOccurrenceKey('alice-auth-rule', '2026-11-30T09:02:00.000Z', false))
      expect(occ2?.status).toBe('suppressed')
      expect(occ2?.reason).toMatch(/chat_mode is group/)
      expect(executions).toBe(1)
      expect(sends).toBe(0)

      // 3. Ambiguous send-loss holds durably in `uncertain` and NEVER auto-replays on duplicate fire!
      dmVerifierOk = true
      sendBehavior = 'ambiguous_drop'
      await vi.advanceTimersByTimeAsync(60_000)
      const occ3Key = encodeScheduledOccurrenceKey('alice-auth-rule', '2026-11-30T09:03:00.000Z', false)
      const occ3 = controller.getOccurrence(occ3Key)
      expect(occ3?.status).toBe('uncertain')
      expect(occ3?.reason).toBe('send_in_flight')
      expect(sends).toBe(1)

      // Re-invoking the exact same occurrence key after restart/retry MUST hold with 0 auto-replay!
      sendBehavior = 'ok'
      await controller.handleOccurrence({
        scheduleId,
        dispatcherId: controller.dispatcherId,
        record: {
          id: scheduleId,
          kind: 'every',
          title: 'Alice Auth Rule',
          prompt: 'Check Qinghe',
          everySeconds: 60,
          scheduledAt: '2026-11-30T09:03:00.000Z',
        },
        occurrenceAt: '2026-11-30T09:03:00.000Z',
        manual: false,
      })
      expect(controller.getOccurrence(occ3Key)?.status).toBe('uncertain')
      expect(sends).toBe(1)

      // 4. Non-retryable outbound rejection records `failed` and never auto-replays.
      sendBehavior = 'non_retryable'
      await vi.advanceTimersByTimeAsync(60_000)
      const occ4 = controller.getOccurrence(encodeScheduledOccurrenceKey('alice-auth-rule', '2026-11-30T09:04:00.000Z', false))
      expect(occ4?.status).toBe('failed')
      expect(sends).toBe(2)

      // 5. Explicit DM binding revocation mid-execution suppresses before send (0 sends).
      sendBehavior = 'ok'
      revokeDuringExecution = true
      await vi.advanceTimersByTimeAsync(60_000)
      const occ5 = controller.getOccurrence(encodeScheduledOccurrenceKey('alice-auth-rule', '2026-11-30T09:05:00.000Z', false))
      expect(occ5?.status).toBe('suppressed')
      expect(occ5?.reason).toMatch(/revoked/)
      expect(sends).toBe(2)

      // Real ScheduleService read & history APIs must show ZERO false delivery entries across suppressed/uncertain/failed!
      const historyAfterNonDeliveries = await env.schedule.history({ id: scheduleId, limit: 20 })
      expect('records' in historyAfterNonDeliveries && historyAfterNonDeliveries.records).toEqual([])
      const viewAfterNonDeliveries = await env.schedule.view({ id: scheduleId })
      expect('lastDelivery' in viewAfterNonDeliveries).toBe(false)
      expect('lastDispatchAttempt' in viewAfterNonDeliveries && viewAfterNonDeliveries.lastDispatchAttempt?.outcome).toBe('suppressed')

      detach()
    } finally {
      await env.dispose()
    }
  })

  it('fences resumed executed occurrences against cross-recipient rule replacement with identical binding revision, while allowing future occurrences for the new recipient', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T10:00:00.000Z'))
    const pool = new MemoryMediaPool()
    const sentRequests: ScheduledOutboundRequest[] = []
    let executions = 0

    const executor: ScheduledTargetExecutor = {
      checkPersonGrant: () => true,
      currentSnapshotVersion: () => 'v20261130-cross',
      isObservedGroupChat: () => false,
      executeTarget: async (input) => {
        executions += 1
        return {
          taskId: `task-cross-${executions}`,
          sessionId: `session-cross-${executions}`,
          replyText: input.person.value === ALICE.value
            ? 'ALICE_CONFIDENTIAL_RESULT_NEVER_FOR_BOB'
            : 'BOB_LEGITIMATE_FUTURE_RESULT',
          snapshotVersion: input.snapshotVersion,
        }
      },
    }

    const aliceConfig = scheduledDispatchesConfigSchema.parse({
      enabled: true,
      privateBindings: [
        { person: ALICE, dmChatId: 'oc_dm_alice' },
        { person: BOB, dmChatId: 'oc_dm_bob' },
      ],
      rules: [{
        dispatchId: 'shared-digest',
        title: 'Shared Digest',
        prompt: 'Summarize Alice report',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'agent', assistantId: 'qinghe-assistant' },
        recipient: ALICE,
        dmChatId: 'oc_dm_alice',
      }],
    })

    const bobConfig = scheduledDispatchesConfigSchema.parse({
      enabled: true,
      privateBindings: [
        { person: ALICE, dmChatId: 'oc_dm_alice' },
        { person: BOB, dmChatId: 'oc_dm_bob' },
      ],
      rules: [{
        dispatchId: 'shared-digest',
        title: 'Shared Digest',
        prompt: 'Summarize Bob report',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'agent', assistantId: 'qinghe-assistant' },
        recipient: BOB,
        dmChatId: 'oc_dm_bob',
      }],
    })

    // Boot 1: Alice executes occurrence 10:01:00.000Z, then crashes before outbound send (leaving status='executed').
    const env1 = await createScheduleEnv(pool)
    let scheduleId: ReturnType<typeof ScheduleId>
    try {
      const domain1 = await env1.facility.open(scheduledDispatchDomainSpec)
      const controller1 = await ScheduledDispatchController.open({
        domain: domain1,
        config: aliceConfig,
        scheduleService: env1.schedule,
        executor,
        defaultOperatorId: 'op-1',
      })
      scheduleId = ScheduleId(controller1.getBinding('shared-digest')!.scheduleId)
      const occ1Key = encodeScheduledOccurrenceKey('shared-digest', '2026-11-30T10:01:00.000Z', false)
      // Trigger handleOccurrence with no sink attached -> executes and persists status='executed', then throws before send.
      await expect(controller1.handleOccurrence({
        scheduleId,
        dispatcherId: controller1.dispatcherId,
        record: {
          id: scheduleId,
          kind: 'every',
          title: 'Shared Digest',
          prompt: 'Summarize Alice report',
          everySeconds: 60,
          scheduledAt: '2026-11-30T10:01:00.000Z',
        },
        occurrenceAt: '2026-11-30T10:01:00.000Z',
        manual: false,
      })).rejects.toThrow(/outbound sink is not attached/)
      const persistedExecuted = controller1.getOccurrence(occ1Key)
      expect(persistedExecuted?.status).toBe('executed')
      expect(persistedExecuted?.pinnedBindingRevision).toBe(1)
      expect(persistedExecuted?.resultText).toBe('ALICE_CONFIDENTIAL_RESULT_NEVER_FOR_BOB')
      expect(executions).toBe(1)
    } finally {
      await env1.dispose()
    }

    // Boot 2: Restart onto SAME pool with rule replaced in-place to valid recipient Bob (also revision=1!).
    const env2 = await createScheduleEnv(pool)
    try {
      const domain2 = await env2.facility.open(scheduledDispatchDomainSpec)
      const controller2 = await ScheduledDispatchController.open({
        domain: domain2,
        config: bobConfig,
        scheduleService: env2.schedule,
        executor,
        defaultOperatorId: 'op-1',
      })
      const sink: ScheduledOutboundSink = {
        verifyPrivateDmChat: async () => ({ verified: true, reason: 'verified p2p' }),
        sendPrivateDm: async (req) => {
          sentRequests.push(req)
          return { messageId: `om_cross_${sentRequests.length}` }
        },
      }
      const detach = controller2.attachOutboundSink(sink)

      // Advance past 10:01:00.000Z so ScheduleService drives the interrupted occurrence against replaced rule B:
      // MUST suppress the incompatible resumed Alice occurrence with ZERO sends of Alice's resultText!
      await vi.advanceTimersByTimeAsync(61_000)
      const occ1Key = encodeScheduledOccurrenceKey('shared-digest', '2026-11-30T10:01:00.000Z', false)
      expect(controller2.getOccurrence(occ1Key)?.status).toBe('suppressed')
      expect(sentRequests).toHaveLength(0)
      expect(executions).toBe(1)
      const histAfterSuppressed = await env2.schedule.history({ id: scheduleId, limit: 10 })
      expect('records' in histAfterSuppressed && histAfterSuppressed.records).toEqual([])
      const viewAfterSuppressed = await env2.schedule.view({ id: scheduleId })
      expect('lastDispatchAttempt' in viewAfterSuppressed && viewAfterSuppressed.lastDispatchAttempt?.outcome).toBe('suppressed')

      // Next future occurrence (10:02:00.000Z) legitimately admits, executes, and delivers ONLY to Bob!
      await vi.advanceTimersByTimeAsync(60_000)
      expect(executions).toBe(2)
      expect(sentRequests).toHaveLength(1)
      expect(sentRequests[0]?.chatId).toBe('oc_dm_bob')
      expect(sentRequests[0]?.text).toContain('BOB_LEGITIMATE_FUTURE_RESULT')
      expect(sentRequests[0]?.text).not.toContain('ALICE_CONFIDENTIAL_RESULT_NEVER_FOR_BOB')

      const histAfterBob = await env2.schedule.history({ id: scheduleId, limit: 10 })
      expect('records' in histAfterBob && histAfterBob.records).toHaveLength(1)
      expect('records' in histAfterBob && histAfterBob.records[0]?.messageId).toBe('om_cross_1')
      detach()
    } finally {
      await env2.dispose()
    }
  })

  it('rechecks live grant and binding immediately after async Feishu verification before claiming send', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T11:00:00.000Z'))
    const env = await createScheduleEnv()
    try {
      let grantAllowed = true
      let sends = 0

      const config = scheduledDispatchesConfigSchema.parse({
        enabled: true,
        privateBindings: [{ person: ALICE, dmChatId: 'oc_dm_alice' }],
        rules: [{
          dispatchId: 'post-verify-race',
          title: 'Post-Verify Race',
          prompt: 'Check Qinghe',
          timing: { kind: 'every', every_seconds: 60 },
          target: { kind: 'agent', assistantId: 'qinghe-assistant' },
          recipient: ALICE,
          dmChatId: 'oc_dm_alice',
        }],
      })

      const executor: ScheduledTargetExecutor = {
        checkPersonGrant: () => grantAllowed,
        currentSnapshotVersion: () => 'v20261130-race',
        isObservedGroupChat: () => false,
        executeTarget: async () => ({
          taskId: 'task-race-1',
          sessionId: 'session-race-1',
          replyText: 'PRIVATE_RACE_RESULT',
          snapshotVersion: 'v20261130-race',
        }),
      }

      const sink: ScheduledOutboundSink = {
        verifyPrivateDmChat: async () => {
          // Revoke Alice's project grant WHILE the async Feishu verification HTTP call is in flight!
          grantAllowed = false
          return { verified: true, reason: 'verified p2p' }
        },
        sendPrivateDm: async () => {
          sends += 1
          return { messageId: 'om_should_never_send' }
        },
      }

      const domain = await env.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain,
        config,
        scheduleService: env.schedule,
        executor,
        defaultOperatorId: 'op-1',
      })
      const detach = controller.attachOutboundSink(sink)
      const scheduleId = ScheduleId(controller.getBinding('post-verify-race')!.scheduleId)

      await vi.advanceTimersByTimeAsync(60_000)
      const occKey = encodeScheduledOccurrenceKey('post-verify-race', '2026-11-30T11:01:00.000Z', false)
      expect(controller.getOccurrence(occKey)?.status).toBe('suppressed')
      expect(sends).toBe(0)

      const history = await env.schedule.history({ id: scheduleId, limit: 10 })
      expect('records' in history && history.records).toEqual([])
      const view = await env.schedule.view({ id: scheduleId })
      expect('lastDelivery' in view).toBe(false)
      expect('lastDispatchAttempt' in view && view.lastDispatchAttempt?.outcome).toBe('suppressed')
      detach()
    } finally {
      await env.dispose()
    }
  })
})

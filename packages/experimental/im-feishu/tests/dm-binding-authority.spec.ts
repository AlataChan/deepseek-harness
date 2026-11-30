import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SchedulePlugin, {
  ScheduleId,
  type ScheduleOccurrenceDispatchContext,
  type ScheduleService,
} from '@deepseek-ai/dsh-schedule'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import {
  PrivateDmBindingAuthority,
  PrivateDmBindingConflictError,
  encodePrivateDmBindingKey,
} from '../src/dm-binding-authority.ts'
import { dispatchTargetKey, groupToDmConfigSchema } from '../src/dispatch-target.ts'
import { GroupDmRouter, groupDmDomainSpec } from '../src/group-dm-routing.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import {
  ScheduledDispatchController,
  encodeScheduledOccurrenceKey,
  scheduledDispatchDomainSpec,
  scheduledDispatchesConfigSchema,
  type ScheduledOutboundSink,
  type ScheduledTargetExecutor,
} from '../src/scheduled-dispatch.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const NAMESPACE = {
  provider: 'feishu' as const,
  appId: 'cli_auth_owner',
  tenantId: 'tenant_auth_owner',
}

const ALICE: VerifiedPerson = { ...NAMESPACE, family: 'open_id', value: 'ou_alice_auth' }
const BOB: VerifiedPerson = { ...NAMESPACE, family: 'open_id', value: 'ou_bob_auth' }
const ALICE_DM = 'oc_dm_alice_auth'
const ALICE_DM_ALT = 'oc_dm_alice_alt'
const BOB_DM = 'oc_dm_bob_auth'
const GROUP_CHAT = 'oc_group_auth'
const AGENT_TARGET = { kind: 'agent' as const, assistantId: 'assistant-a' }
const FLOW_TARGET = { kind: 'flow' as const, workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' }

async function openHarness(dbPath: string): Promise<{
  readonly ctx: Context
  readonly facility: DomainFacility
  readonly scheduleService: ScheduleService
  readonly cleanup: () => Promise<void>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
  ctx.effect(() => ctx.storage.backend.register('sqlite:dm-auth-test', sqlite))
  ctx.effect(() => async () => { await sqlite.close() })
  const facility = new DomainFacility(ctx, { backend: 'sqlite:dm-auth-test', routes: {} })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => {
      await facility.closeAll()
      unmount()
    }
  })
  ctx.provide('sessionController', {
    resolveAgent: vi.fn(async () => { throw new Error('unexpected session resolution') }),
    create: vi.fn(async () => { throw new Error('unexpected session creation') }),
  } as never)
  ctx.on('session/flush', async () => {})
  ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
  await ctx.plugin(SchedulePlugin, {})
  const scheduleService = ctx.get('schedule')
  if (!scheduleService) throw new Error('ScheduleService failed to mount')
  return {
    ctx,
    facility,
    scheduleService,
    cleanup: async () => {
      await ctx.fiber.dispose()
    },
  }
}

function makeExecutor(options: {
  readonly grantAllowed?: (person: VerifiedPerson) => boolean
  readonly onExecute?: () => void
  readonly replyText?: string
} = {}): ScheduledTargetExecutor {
  return {
    checkPersonGrant: person => options.grantAllowed?.(person) ?? true,
    currentSnapshotVersion: () => 'v1',
    isObservedGroupChat: chatId => chatId === GROUP_CHAT,
    executeTarget: async (input) => {
      options.onExecute?.()
      return {
        taskId: 'task-auth-1',
        sessionId: 'sess-auth-1',
        replyText: options.replyText ?? `REPLY:${input.occurrenceKey}`,
        snapshotVersion: input.snapshotVersion,
      }
    },
  }
}

function makeSink(options: {
  readonly onSend?: (chatId: string, text: string) => Promise<{ readonly messageId: string }>
} = {}): { readonly sink: ScheduledOutboundSink; readonly sends: Array<{ readonly chatId: string; readonly text: string }> } {
  const sends: Array<{ readonly chatId: string; readonly text: string }> = []
  const sink: ScheduledOutboundSink = {
    verifyPrivateDmChat: async () => ({ verified: true as const, reason: 'verified p2p' }),
    sendPrivateDm: async (input) => {
      if (options.onSend) {
        const res = await options.onSend(input.chatId, input.text)
        sends.push({ chatId: input.chatId, text: input.text })
        return res
      }
      sends.push({ chatId: input.chatId, text: input.text })
      return { messageId: `om_sched_${sends.length}` }
    },
  }
  return { sink, sends }
}

function makeOccurrenceContext(
  controller: ScheduledDispatchController,
  scheduleId: string,
  occurrenceAt: string,
): ScheduleOccurrenceDispatchContext {
  const id = ScheduleId(scheduleId)
  return {
    scheduleId: id,
    dispatcherId: controller.dispatcherId,
    record: {
      id,
      kind: 'every',
      title: 'Daily Alice',
      prompt: 'Check',
      everySeconds: 3600,
      scheduledAt: occurrenceAt,
    },
    occurrenceAt,
    manual: false,
  }
}

describe('Single authoritative DM binding owner across group-to-DM and scheduled dispatches', () => {
  it('supports schedule-only standalone deployments, preserves durable revocations across restart, one-send, and uncertain hold', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dm-auth-sched-only-')))
    tempDirs.push(root)
    const dbPath = join(root, 'state.sqlite')
    const schedConfig = scheduledDispatchesConfigSchema.parse({
      enabled: true,
      rules: [{
        dispatchId: 'daily-alice',
        title: 'Daily Alice digest',
        target: AGENT_TARGET,
        recipient: ALICE,
        dmChatId: ALICE_DM,
        prompt: 'Daily check',
        timing: { kind: 'every', every_seconds: 3600 },
      }],
      privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
    })

    // Boot 1: standalone schedule-only delivers once and deduplicates replay
    let execCount = 0
    const h1 = await openHarness(dbPath)
    let scheduleId = ''
    try {
      const domain = await h1.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain,
        config: schedConfig,
        scheduleService: h1.scheduleService,
        executor: makeExecutor({ onExecute: () => { execCount += 1 } }),
        defaultOperatorId: 'op-1',
        expectedNamespace: NAMESPACE,
      })
      const { sink, sends } = makeSink()
      controller.attachOutboundSink(sink)
      scheduleId = controller.getBinding('daily-alice')!.scheduleId

      const first = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T01:00:00.000Z'),
      )
      expect(first).toMatchObject({ outcome: 'delivered' })
      expect(execCount).toBe(1)
      expect(sends).toHaveLength(1)

      // Replay of same occurrence is strictly one-send (0 extra execs, 0 extra sends)
      const replay = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T01:00:00.000Z'),
      )
      expect(replay).toMatchObject({ outcome: 'delivered' })
      expect(execCount).toBe(1)
      expect(sends).toHaveLength(1)

      // Ambiguous transport error mid-send holds in `uncertain`
      const uncertainSink = makeSink({
        onSend: async () => { throw new Error('ECONNRESET ambiguous send') },
      })
      controller.attachOutboundSink(uncertainSink.sink)
      const held = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T02:00:00.000Z'),
      )
      expect(held).toMatchObject({ outcome: 'uncertain' })
      expect(execCount).toBe(2)

      // Revoke Alice's binding durably
      const revoked = await controller.revokePrivateBinding(ALICE)
      expect(revoked?.status).toBe('revoked')
      expect(revoked?.revision).toBe(2)
      expect(controller.activeDmChatFor(ALICE)).toBeUndefined()
    } finally {
      await h1.cleanup()
    }

    // Boot 2: restart with SAME config -> uncertain stays held (0 auto-replay) AND revoked binding stays revoked!
    const h2 = await openHarness(dbPath)
    try {
      const domain = await h2.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain,
        config: schedConfig,
        scheduleService: h2.scheduleService,
        executor: makeExecutor({ onExecute: () => { execCount += 1 } }),
        defaultOperatorId: 'op-1',
        expectedNamespace: NAMESPACE,
      })
      const { sink, sends } = makeSink()
      controller.attachOutboundSink(sink)

      // Uncertain occurrence still held across restart (0 auto-replay)
      const stillHeld = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T02:00:00.000Z'),
      )
      expect(stillHeld).toMatchObject({ outcome: 'uncertain' })
      expect(execCount).toBe(2)
      expect(sends).toHaveLength(0)

      // Durably revoked binding was NOT silently reactivated on boot -> new occurrence suppressed with 0 execs
      expect(controller.activeDmChatFor(ALICE)).toBeUndefined()
      const suppressed = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T03:00:00.000Z'),
      )
      expect(suppressed).toMatchObject({ outcome: 'suppressed' })
      expect(execCount).toBe(2)
      expect(sends).toHaveLength(0)
    } finally {
      await h2.cleanup()
    }
  })

  it('uses one authoritative binding owner when both routes are enabled and migrates preexisting legacy scheduled dm_bindings', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dm-auth-both-')))
    tempDirs.push(root)
    const dbPath = join(root, 'state.sqlite')
    const groupConfig = groupToDmConfigSchema.parse({
      enabled: true,
      groupChatId: GROUP_CHAT,
      target: FLOW_TARGET,
      privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
    })
    const schedConfig = scheduledDispatchesConfigSchema.parse({
      enabled: true,
      rules: [{
        dispatchId: 'daily-alice',
        title: 'Daily Alice',
        target: AGENT_TARGET,
        recipient: ALICE,
        dmChatId: ALICE_DM,
        prompt: 'Check',
        timing: { kind: 'every', every_seconds: 3600 },
      }, {
        dispatchId: 'daily-bob',
        title: 'Daily Bob',
        target: AGENT_TARGET,
        recipient: BOB,
        dmChatId: BOB_DM,
        prompt: 'Check Bob',
        timing: { kind: 'every', every_seconds: 3600 },
      }],
      privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
    })

    // Seed a preexisting standalone scheduled binding for Bob in legacy `im_scheduled_dispatch.dm_bindings`
    const seed = await openHarness(dbPath)
    try {
      const schedDomain = await seed.facility.open(scheduledDispatchDomainSpec)
      const bobKey = encodePrivateDmBindingKey(BOB)
      await schedDomain.table('dm_bindings').put(bobKey, {
        bindingKey: bobKey,
        provider: 'feishu',
        appId: BOB.appId,
        tenantId: BOB.tenantId,
        personKey: personKey(BOB),
        dmChatId: BOB_DM,
        allowedTargets: [dispatchTargetKey(AGENT_TARGET)],
        revision: 3,
        status: 'active',
        updatedAt: '2026-11-29T00:00:00.000Z',
      })
    } finally {
      await seed.cleanup()
    }

    // Boot 1 with BOTH routes sharing ONE authoritative PrivateDmBindingAuthority
    const h1 = await openHarness(dbPath)
    let aliceRevBoot1 = 0
    try {
      const groupDomain = await h1.facility.open(groupDmDomainSpec)
      const schedDomain = await h1.facility.open(scheduledDispatchDomainSpec)
      const groupRouter = await GroupDmRouter.open(groupDomain, groupConfig, NAMESPACE, undefined, {
        skipBindingReconciliation: true,
      })
      const authority = groupRouter.bindingAuthority
      const migrated = await authority.importLegacyBindings(schedDomain.table('dm_bindings'))
      expect(migrated).toBe(1)
      // Legacy duplicate row was retired after migration
      expect([...schedDomain.table('dm_bindings').entries()]).toHaveLength(0)

      await authority.reconcileBindingSources([
        { sourceLabel: 'Group-to-DM', entries: groupConfig.privateBindings, defaultTargets: [dispatchTargetKey(FLOW_TARGET)] },
        { sourceLabel: 'Scheduled dispatches', entries: schedConfig.privateBindings, defaultTargets: [dispatchTargetKey(AGENT_TARGET)] },
      ])
      const schedController = await ScheduledDispatchController.open({
        domain: schedDomain,
        config: schedConfig,
        scheduleService: h1.scheduleService,
        executor: makeExecutor(),
        defaultOperatorId: 'op-1',
        bindingAuthority: authority,
        skipBindingReconciliation: true,
      })

      expect(schedController.bindingAuthority).toBe(groupRouter.bindingAuthority)
      // Alice has merged targets from BOTH routes in ONE authoritative row at revision 1
      const aliceBinding = authority.getBinding(ALICE)!
      expect(aliceBinding.allowedTargets).toEqual([dispatchTargetKey(AGENT_TARGET), dispatchTargetKey(FLOW_TARGET)].sort())
      expect(aliceBinding.revision).toBe(1)
      aliceRevBoot1 = aliceBinding.revision

      // Bob's preexisting standalone durable binding (revision 3) was preserved intact
      expect(authority.getBinding(BOB)).toMatchObject({ dmChatId: BOB_DM, revision: 3, status: 'active' })
      expect(groupRouter.activeDmChatFor(BOB)).toBe(BOB_DM)
      expect(schedController.activeDmChatFor(BOB)).toBe(BOB_DM)

      // Revoking Bob via scheduledController immediately revokes for groupRouter too (ONE owner!)
      const revokedBob = await schedController.revokePrivateBinding(BOB)
      expect(revokedBob).toMatchObject({ status: 'revoked', revision: 4 })
      expect(groupRouter.activeDmChatFor(BOB)).toBeUndefined()
      expect(groupRouter.getBinding(BOB)?.revision).toBe(4)
    } finally {
      await h1.cleanup()
    }

    // Boot 2 with unchanged config -> ZERO spurious revision bump for Alice, Bob remains revoked
    const h2 = await openHarness(dbPath)
    try {
      const groupDomain = await h2.facility.open(groupDmDomainSpec)
      const schedDomain = await h2.facility.open(scheduledDispatchDomainSpec)
      const groupRouter = await GroupDmRouter.open(groupDomain, groupConfig, NAMESPACE, undefined, {
        skipBindingReconciliation: true,
      })
      await groupRouter.bindingAuthority.importLegacyBindings(schedDomain.table('dm_bindings'))
      await groupRouter.bindingAuthority.reconcileBindingSources([
        { sourceLabel: 'Group-to-DM', entries: groupConfig.privateBindings, defaultTargets: [dispatchTargetKey(FLOW_TARGET)] },
        { sourceLabel: 'Scheduled dispatches', entries: schedConfig.privateBindings, defaultTargets: [dispatchTargetKey(AGENT_TARGET)] },
      ])
      expect(groupRouter.getBinding(ALICE)?.revision).toBe(aliceRevBoot1)
      expect(groupRouter.getBinding(BOB)).toMatchObject({ status: 'revoked', revision: 4 })
    } finally {
      await h2.cleanup()
    }
  })

  it('fails closed on conflicting configured or preexisting durable bindings instead of silently preferring group binding', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dm-auth-conflict-')))
    tempDirs.push(root)
    const dbPath = join(root, 'state.sqlite')
    const h = await openHarness(dbPath)
    try {
      const groupDomain = await h.facility.open(groupDmDomainSpec)
      const schedDomain = await h.facility.open(scheduledDispatchDomainSpec)
      const authority = new PrivateDmBindingAuthority(groupDomain.table('bindings'), NAMESPACE)

      // 1. Conflicting dmChatId between groupToDm and scheduledDispatches config -> fail closed!
      await expect(authority.reconcileBindingSources([
        {
          sourceLabel: 'Group-to-DM',
          entries: [{ person: ALICE, dmChatId: ALICE_DM }],
          defaultTargets: [dispatchTargetKey(FLOW_TARGET)],
        },
        {
          sourceLabel: 'Scheduled dispatches',
          entries: [{ person: ALICE, dmChatId: ALICE_DM_ALT }],
          defaultTargets: [dispatchTargetKey(AGENT_TARGET)],
        },
      ])).rejects.toThrow(PrivateDmBindingConflictError)

      // 2. Conflicting status (active vs revoked) between sources -> fail closed!
      await expect(authority.reconcileBindingSources([
        {
          sourceLabel: 'Group-to-DM',
          entries: [{ person: ALICE, dmChatId: ALICE_DM }],
          defaultTargets: [dispatchTargetKey(FLOW_TARGET)],
        },
        {
          sourceLabel: 'Scheduled dispatches',
          entries: [{ person: ALICE, dmChatId: ALICE_DM, revokedAt: '2026-11-29T00:00:00.000Z' }],
          defaultTargets: [dispatchTargetKey(AGENT_TARGET)],
        },
      ])).rejects.toThrow(PrivateDmBindingConflictError)

      // 3. Conflicting preexisting durable rows across im_group_dm_routing.bindings and im_scheduled_dispatch.dm_bindings -> fail closed!
      const aliceKey = encodePrivateDmBindingKey(ALICE)
      await groupDomain.table('bindings').put(aliceKey, {
        bindingKey: aliceKey,
        provider: 'feishu',
        appId: ALICE.appId,
        tenantId: ALICE.tenantId,
        personKey: personKey(ALICE),
        dmChatId: ALICE_DM,
        allowedTargets: [dispatchTargetKey(FLOW_TARGET)],
        revision: 2,
        status: 'active',
        updatedAt: '2026-11-29T00:00:00.000Z',
      })
      await schedDomain.table('dm_bindings').put(aliceKey, {
        bindingKey: aliceKey,
        provider: 'feishu',
        appId: ALICE.appId,
        tenantId: ALICE.tenantId,
        personKey: personKey(ALICE),
        dmChatId: ALICE_DM_ALT,
        allowedTargets: [dispatchTargetKey(AGENT_TARGET)],
        revision: 1,
        status: 'active',
        updatedAt: '2026-11-29T00:00:00.000Z',
      })
      await expect(authority.importLegacyBindings(schedDomain.table('dm_bindings'))).rejects.toThrow(PrivateDmBindingConflictError)

      // 4. Conflicting preexisting durable status (group active vs legacy scheduled revoked) -> fail closed!
      await schedDomain.table('dm_bindings').put(aliceKey, {
        bindingKey: aliceKey,
        provider: 'feishu',
        appId: ALICE.appId,
        tenantId: ALICE.tenantId,
        personKey: personKey(ALICE),
        dmChatId: ALICE_DM,
        allowedTargets: [dispatchTargetKey(AGENT_TARGET)],
        revision: 3,
        status: 'revoked',
        updatedAt: '2026-11-29T01:00:00.000Z',
      })
      await expect(authority.importLegacyBindings(schedDomain.table('dm_bindings'))).rejects.toThrow(PrivateDmBindingConflictError)
    } finally {
      await h.cleanup()
    }
  })

  it('suppresses interrupted occurrence after restart when authoritative binding revision or recipient changes', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dm-auth-restart-drift-')))
    tempDirs.push(root)
    const dbPath = join(root, 'state.sqlite')
    const occurrenceAt = '2026-11-30T05:00:00.000Z'
    const occurrenceKey = encodeScheduledOccurrenceKey('daily-alice', occurrenceAt, false)
    let scheduleId = ''

    // Boot 1: establish binding at revision 1 and simulate an executed-but-unsent occurrence pinned at revision 1
    const h1 = await openHarness(dbPath)
    try {
      const schedDomain = await h1.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain: schedDomain,
        config: scheduledDispatchesConfigSchema.parse({
          enabled: true,
          rules: [{
            dispatchId: 'daily-alice',
            title: 'Daily Alice',
            target: AGENT_TARGET,
            recipient: ALICE,
            dmChatId: ALICE_DM,
            prompt: 'Check',
            timing: { kind: 'every', every_seconds: 3600 },
          }],
          privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
        }),
        scheduleService: h1.scheduleService,
        executor: makeExecutor(),
        defaultOperatorId: 'op-1',
        expectedNamespace: NAMESPACE,
      })
      scheduleId = controller.getBinding('daily-alice')!.scheduleId
      const matchingDeliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: ALICE.appId,
        tenantId: ALICE.tenantId,
        chatType: 'p2p',
        chatId: ALICE_DM,
        senderId: ALICE.value,
        eventId: occurrenceKey,
        senderIds: { [ALICE.family]: ALICE.value },
      })
      await schedDomain.table('occurrences').put(occurrenceKey, {
        occurrenceKey,
        dispatchId: 'daily-alice',
        scheduleId,
        occurrenceAt,
        deliveryKey: matchingDeliveryKey,
        target: AGENT_TARGET,
        targetKey: dispatchTargetKey(AGENT_TARGET),
        recipientPersonKey: personKey(ALICE),
        dmChatId: ALICE_DM,
        pinnedBindingRevision: 1,
        snapshotVersion: 'v1',
        taskId: 'task-1',
        sessionId: 'sess-1',
        messageId: null,
        status: 'executed',
        resultText: 'PRIVATE_RESULT_AT_REV_1',
        sentMessageId: null,
        reason: null,
        createdAt: '2026-11-30T05:00:00.000Z',
        updatedAt: '2026-11-30T05:00:01.000Z',
      })
      // Rotate Alice's binding revision via the authoritative owner (same dmChatId, bumped revision 2)
      await controller.bindingAuthority.administrativeUpsertBinding({
        person: ALICE,
        dmChatId: ALICE_DM,
        allowedTargets: [dispatchTargetKey(AGENT_TARGET)],
      })
      expect(controller.bindingAuthority.getBinding(ALICE)?.revision).toBe(2)
    } finally {
      await h1.cleanup()
    }

    // Boot 2: restart -> recovery sees revision drift (pinned 1 vs live 2) and suppresses with 0 sends!
    const h2 = await openHarness(dbPath)
    try {
      const schedDomain = await h2.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain: schedDomain,
        config: scheduledDispatchesConfigSchema.parse({
          enabled: true,
          rules: [{
            dispatchId: 'daily-alice',
            title: 'Daily Alice',
            target: AGENT_TARGET,
            recipient: ALICE,
            dmChatId: ALICE_DM,
            prompt: 'Check',
            timing: { kind: 'every', every_seconds: 3600 },
          }],
          privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
        }),
        scheduleService: h2.scheduleService,
        executor: makeExecutor(),
        defaultOperatorId: 'op-1',
        expectedNamespace: NAMESPACE,
      })
      const { sink, sends } = makeSink()
      controller.attachOutboundSink(sink)
      const result = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, occurrenceAt),
      )
      expect(result).toMatchObject({ outcome: 'suppressed' })
      expect(result.outcome === 'suppressed' ? result.reason : '').toMatch(/revision changed/i)
      expect(sends).toHaveLength(0)

      // Also verify recipient swap after restart suppresses an executed occurrence pinned to Alice
      const swapAt = '2026-11-30T06:00:00.000Z'
      const swapKey = encodeScheduledOccurrenceKey('daily-alice', swapAt, false)
      await schedDomain.table('occurrences').put(swapKey, {
        occurrenceKey: swapKey,
        dispatchId: 'daily-alice',
        scheduleId,
        occurrenceAt: swapAt,
        deliveryKey: 'del-swap-alice',
        target: AGENT_TARGET,
        targetKey: dispatchTargetKey(AGENT_TARGET),
        recipientPersonKey: personKey(ALICE),
        dmChatId: ALICE_DM,
        pinnedBindingRevision: 2,
        snapshotVersion: 'v1',
        taskId: 'task-swap',
        sessionId: 'sess-swap',
        messageId: null,
        status: 'executed',
        resultText: 'ALICE_PRIVATE_CONTENT',
        sentMessageId: null,
        reason: null,
        createdAt: '2026-11-30T06:00:00.000Z',
        updatedAt: '2026-11-30T06:00:01.000Z',
      })
    } finally {
      await h2.cleanup()
    }

    // Boot 3: swap daily-alice recipient to Bob -> interrupted Alice occurrence suppressed with 0 sends!
    const h3 = await openHarness(dbPath)
    try {
      const schedDomain = await h3.facility.open(scheduledDispatchDomainSpec)
      const controller = await ScheduledDispatchController.open({
        domain: schedDomain,
        config: scheduledDispatchesConfigSchema.parse({
          enabled: true,
          rules: [{
            dispatchId: 'daily-alice',
            title: 'Daily Alice',
            target: AGENT_TARGET,
            recipient: BOB,
            dmChatId: BOB_DM,
            prompt: 'Check',
            timing: { kind: 'every', every_seconds: 3600 },
          }],
          privateBindings: [{ person: BOB, dmChatId: BOB_DM }],
        }),
        scheduleService: h3.scheduleService,
        executor: makeExecutor(),
        defaultOperatorId: 'op-1',
        expectedNamespace: NAMESPACE,
      })
      const { sink, sends } = makeSink()
      controller.attachOutboundSink(sink)
      const swapped = await controller.handleOccurrence(
        makeOccurrenceContext(controller, scheduleId, '2026-11-30T06:00:00.000Z'),
      )
      expect(swapped).toMatchObject({ outcome: 'suppressed' })
      expect(sends).toHaveLength(0)
    } finally {
      await h3.cleanup()
    }
  })

  it('supports group-only deployments cleanly via GroupDmRouter authoritative binding owner', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dm-auth-group-only-')))
    tempDirs.push(root)
    const dbPath = join(root, 'state.sqlite')
    const h = await openHarness(dbPath)
    try {
      const groupDomain = await h.facility.open(groupDmDomainSpec)
      const router = await GroupDmRouter.open(
        groupDomain,
        groupToDmConfigSchema.parse({
          enabled: true,
          groupChatId: GROUP_CHAT,
          target: FLOW_TARGET,
          privateBindings: [{ person: ALICE, dmChatId: ALICE_DM }],
        }),
        NAMESPACE,
      )
      expect(router.activeDmChatFor(ALICE)).toBe(ALICE_DM)
      expect(router.getBinding(ALICE)?.revision).toBe(1)
      expect(await router.revokeBinding(ALICE)).toBe(true)
      expect(router.activeDmChatFor(ALICE)).toBeUndefined()
      expect(router.getBinding(ALICE)).toMatchObject({ status: 'revoked', revision: 2 })
    } finally {
      await h.cleanup()
    }
  })
})

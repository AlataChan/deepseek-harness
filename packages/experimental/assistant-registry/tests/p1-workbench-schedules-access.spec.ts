import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionPersistenceJsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ScheduleService from '../../../schedule/schedule/src/index.ts'
import type { ScheduleId } from '../../../schedule/schedule/src/types.ts'
import { TestSessionQuery } from './harness.ts'
import {
  AssistantCatalog,
  AssistantProfileId,
  AssistantService,
  EMPLOYEE_SCHEDULE_DISPATCHER_ID,
  resolveEmployeeScheduleTiming,
  scheduleOccurrenceKey,
  type EmployeeScheduleDispatchContext,
} from '../src/index.ts'

describe('AI Employee P1 Workbench, Durable Schedules, and Verifiable Access', () => {
  let tmpDir: string
  let storageDir: string
  let lockPath: string
  let disposers: Array<() => Promise<void> | void>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-p1-wb-'))
    storageDir = join(tmpDir, 'storages')
    lockPath = join(storageDir, 'assistants.lock')
    disposers = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    for (const dispose of disposers.reverse()) {
      await dispose()
    }
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function createFullStack(options?: {
    withSchedule?: boolean
    serviceConfig?: ConstructorParameters<typeof AssistantService>[1]
  }) {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceJsonl, { root: join(tmpDir, 'sessions') })
    await ctx.plugin(TestSessionQuery)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: storageDir })
    await ctx.plugin(StorageDomain, { backend: 'json' })

    const followupMock = vi.fn()
    const createdSessions = new Map<SessionId, ReturnType<typeof ctx.sessions.create>>()
    const resolveAgentMock = vi.fn(async (sessionId: SessionId) => {
      const session = createdSessions.get(sessionId) ?? ctx.sessions.get(sessionId)
      if (!session) throw new Error(`Unknown session ${sessionId}`)
      const fakeAgent = {
        id: session.id,
        session,
        options: {},
        status: 'idle' as const,
        followup: (message: Parameters<typeof session.append>[1]) => {
          followupMock(sessionId, message)
          session.append('user/message', message as never, { surfaceOp: 'append' })
        },
      }
      return { agent: fakeAgent as never }
    })

    const sessionController = {
      resolveAgent: resolveAgentMock,
      create: vi.fn(async (_req?: { cwd?: string }) => {
        const session = ctx.sessions.create()
        createdSessions.set(session.id, session)
        return { sessionId: session.id }
      }),
      list: vi.fn(async () => ({
        items: [...createdSessions.values()].map(session => ({
          agentAvailable: false,
          sessionId: session.id,
          updatedAt: Date.now(),
          running: false,
          blank: session.ownEvents().length === 0,
          displayTitle: `Session ${session.id}`,
        })),
      })),
      resume: vi.fn(async () => {
        throw new Error('Cold-safe workbench must never resume dormant sessions')
      }),
    }

    ctx.provide('sessionController', sessionController as never)

    let schedule: ScheduleService | undefined
    if (options?.withSchedule) {
      await ctx.plugin(ScheduleService, {})
      schedule = ctx.get('schedule')
    }

    const service = new AssistantService(ctx, {
      lockPath,
      autoOpen: true,
      ...options?.serviceConfig,
    })
    await service.initCatalog({ lockPath })
    disposers.push(async () => {
      await service.dispose()
      await ctx.fiber.dispose()
    })

    return {
      ctx,
      service,
      schedule,
      sessionController,
      followupMock,
      resolveAgentMock,
      createdSessions,
    }
  }

  describe('P1a · Cold-safe employee activity and confirmations', () => {
    it('isolates two employees with identical names, separates durable clarifications from live tool approvals, and never wakes cold agents', async () => {
      const stack = await createFullStack()
      const { ctx, service, sessionController } = stack

      const empA = await service.createProfile({ name: '林溪', responsibility: '项目周报' })
      const empB = await service.createProfile({ name: '林溪', responsibility: '财务核对' })

      const sessA1 = ctx.sessions.create()
      const sessA2 = ctx.sessions.create()
      const sessB1 = ctx.sessions.create()
      stack.createdSessions.set(sessA1.id, sessA1)
      stack.createdSessions.set(sessA2.id, sessA2)
      stack.createdSessions.set(sessB1.id, sessB1)

      await service.createConversation(empA.id, { rootSessionId: sessA1.id, title: 'A 的待确认会话' })
      await service.createConversation(empA.id, { rootSessionId: sessA2.id, title: 'A 的成果会话' })
      await service.createConversation(empB.id, { rootSessionId: sessB1.id, title: 'B 的独立会话' })

      // Append a completed assistant message in A2 so it surfaces under recent results.
      sessA2.append('assistant/message', {
        message: {
          id: 'm-a2' as never,
          role: 'assistant',
          content: [{ type: 'text', text: '本周项目A三项里程碑已全部按期完成。' }],
          createdAt: Date.now(),
        },
      } as never, { surfaceOp: 'append' })

      // Provide durable session-decisions service with one active clarification on A1 and one on B1, plus a resolved one.
      let a1Resolved = false
      ctx.provide('sessionDecisions', {
        status: async () => ({ available: true }),
        catalog: async (sid: SessionId) => {
          if (sid === sessA1.id) {
            return [
              {
                decisionId: 'dec-a1-open',
                sessionId: sessA1.id,
                question: '是否包含试运行阶段数据？',
                choices: ['包含', '排除'],
                createdAtUtc: '2026-12-23T01:00:00.000Z',
                expiresAtUtc: '2026-12-30T01:00:00.000Z',
                lifecycle: a1Resolved ? 'answered' : 'open',
                answerIndex: a1Resolved ? '0' : 'none',
                suspended: false,
              },
              {
                decisionId: 'dec-a1-expired',
                sessionId: sessA1.id,
                question: '已过期问题',
                choices: ['是'],
                createdAtUtc: '2026-12-01T01:00:00.000Z',
                expiresAtUtc: '2026-12-02T01:00:00.000Z',
                lifecycle: 'expired',
                answerIndex: 'none',
                suspended: false,
              },
            ]
          }
          if (sid === sessB1.id) {
            return [{
              decisionId: 'dec-b1-open',
              sessionId: sessB1.id,
              question: '核对哪一季度发票？',
              choices: ['Q3', 'Q4'],
              createdAtUtc: '2026-12-23T02:00:00.000Z',
              expiresAtUtc: '2026-12-30T02:00:00.000Z',
              lifecycle: 'open',
              answerIndex: 'none',
              suspended: false,
            }]
          }
          return []
        },
      } as never)

      // Spy on AgentRegistry.prototype.get while guaranteeing zero cold wakeups on sessionController.resolveAgent/resume.
      const getAgentSpy = vi.spyOn(AgentRegistry.prototype, 'get').mockImplementation((sid: SessionId) => {
        if (sid === sessA1.id) {
          return {
            session: sessA1,
            status: 'running',
            tools: { list: () => [{ name: 'read_file' }, { name: 'write_file' }] },
          } as never
        }
        return undefined
      })

      // Emit a live in-memory tool approval on A1 via the passive waterfall observer (stays pending until settled).
      let settleApproval!: () => void
      const approvalCtx = ctx as {
        waterfall(
          event: string,
          payload: Record<string, unknown>,
          next: () => Promise<void>,
        ): Promise<void>
      }
      const approvalPromise = approvalCtx.waterfall('approval/request', {
        agent: { id: sessA1.id },
        toolName: 'shell_exec',
        callId: 'call-live-1',
        reason: '执行导出脚本',
      }, () => new Promise<void>((resolve) => {
        settleApproval = resolve
      }))

      // Let the waterfall observer register the live approval.
      await Promise.resolve()

      const wbA = await service.getEmployeeWorkbench(empA.id)
      const wbB = await service.getEmployeeWorkbench(empB.id)

      // Zero cold agent activations or session resumptions!
      expect(stack.resolveAgentMock).not.toHaveBeenCalled()
      expect(sessionController.resume).not.toHaveBeenCalled()

      // Same-named employees see strictly distinct confirmations, tasks, and results.
      expect(wbA.pendingConfirmations.map(item => `${item.kind}:${item.id}`)).toEqual([
        'clarification:dec-a1-open',
        `tool_approval:${sessA1.id}:call-live-1`,
      ])
      expect(wbB.pendingConfirmations.map(item => `${item.kind}:${item.id}`)).toEqual([
        'clarification:dec-b1-open',
      ])
      expect(wbA.activeTasks.map(t => t.sessionId)).toEqual([sessA1.id])
      expect(wbA.recentResults.map(r => r.sessionId)).toContain(sessA2.id)
      expect(wbB.recentResults.map(r => r.sessionId)).not.toContain(sessA2.id)

      // Resolving the clarification and settling the live approval removes both on next refresh.
      a1Resolved = true
      settleApproval()
      await approvalPromise

      const wbAAfter = await service.getEmployeeWorkbench(empA.id)
      expect(wbAAfter.pendingConfirmations).toEqual([])
      getAgentSpy.mockRestore()
    })
  })

  describe('P1b · Durable schedules, preview, real ScheduleService dispatch, and crash recovery', () => {
    it('previews time zone, next run, execution location, and destination without persisting', async () => {
      const { service } = await createFullStack({ withSchedule: true })
      const emp = await service.createProfile({ name: '林溪', responsibility: '每周汇总' })

      const preview = await service.previewEmployeeSchedule({
        profileId: emp.id,
        title: '周五周报',
        prompt: '整理项目周报',
        timing: { kind: 'weekly', weekdays: [5], time: '09:30', timeZone: 'Asia/Shanghai' },
        workspacePath: '/work/qinghe',
        destinationKind: 'new_once',
      })

      expect(preview.timeZone).toBe('Asia/Shanghai')
      expect(preview.nextRunAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
      expect(preview.executionLocation).toEqual({ kind: 'local_desktop', workspacePath: '/work/qinghe' })
      expect(preview.destination).toMatchObject({ kind: 'new_once', employeeId: emp.id, employeeName: '林溪' })
      expect(service.listScheduleBindingsSync(emp.id)).toHaveLength(0)

      // Also validate at and daily deterministic math.
      const oneShot = resolveEmployeeScheduleTiming(
        { kind: 'at', at: '2026-12-25T14:00:00.000Z' },
        Date.parse('2026-12-24T00:00:00.000Z'),
      )
      expect(oneShot.nextRunAt).toBe('2026-12-25T14:00:00.000Z')
      expect(oneShot.wireTiming.kind).toBe('at')

      const daily = resolveEmployeeScheduleTiming(
        { kind: 'daily', time: '08:00', timeZone: 'UTC' },
        Date.parse('2026-12-24T10:00:00.000Z'),
      )
      expect(daily.nextRunAt).toBe('2026-12-25T08:00:00.000Z')
      expect(daily.wireTiming.kind).toBe('daily')

      const afterRes = resolveEmployeeScheduleTiming(
        { kind: 'after', afterSeconds: 120 },
        Date.parse('2026-12-24T10:00:00.000Z'),
      )
      expect(afterRes.nextRunAt).toBe('2026-12-24T10:02:00.000Z')
      const everyRes = resolveEmployeeScheduleTiming(
        { kind: 'every', everySeconds: 300 },
        Date.parse('2026-12-24T10:00:00.000Z'),
      )
      expect(everyRes.nextRunAt).toBe('2026-12-24T10:05:00.000Z')
      const cronRes = resolveEmployeeScheduleTiming(
        { kind: 'cron', expression: '30 9 * * 1-5', timeZone: 'UTC' },
        Date.parse('2026-12-24T09:00:00.000Z'),
      )
      expect(cronRes.nextRunAt).toBe('2026-12-24T09:30:00.000Z')
      expect(() => resolveEmployeeScheduleTiming({ kind: 'cron', expression: 'bad', timeZone: 'UTC' })).toThrow(/5 fields/u)

      await expect(service.previewEmployeeSchedule({
        profileId: emp.id,
        title: 'Bad TZ',
        prompt: 'Check',
        timing: { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' },
        destinationKind: 'new_once',
      })).rejects.toThrow(/Invalid IANA time zone/u)
    })

    it('creates, pauses, resumes, deletes, and dispatches through real ScheduleService while leaving unbound schedules untouched', async () => {
      const stack = await createFullStack({ withSchedule: true })
      const { ctx, service, schedule } = stack
      expect(schedule).toBeDefined()

      const emp = await service.createProfile({ name: '林溪', responsibility: '周报汇总' })
      const targetSession = ctx.sessions.create()
      stack.createdSessions.set(targetSession.id, targetSession)
      await service.createConversation(emp.id, { rootSessionId: targetSession.id, title: '林溪日常会话' })

      // Create an unbound schedule directly in ScheduleService — must remain untouched by employee workbench.
      const unbound = await schedule!.create({
        title: 'Standalone reminder',
        prompt: 'Unbound prompt',
        timing: { kind: 'daily', daily: { time: '10:00:00', time_zone: 'UTC' } },
        target: { kind: 'new' },
      })

      // Create an employee-bound schedule via AssistantService.
      const created = await service.createEmployeeSchedule({
        profileId: emp.id,
        title: '每日进展汇总',
        prompt: '汇总当日项目进展',
        timing: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
        workspacePath: '/work/qinghe',
        destinationKind: 'session',
        targetSessionId: targetSession.id,
      })

      const catalogEntries = await schedule!.catalog()
      expect(catalogEntries.find(e => e.id === created.scheduleId)?.dispatcherId).toBe(EMPLOYEE_SCHEDULE_DISPATCHER_ID)
      expect(catalogEntries.find(e => e.id === unbound.id)?.dispatcherId).toBeUndefined()

      // Workbench shows ONLY the employee-bound schedule, not the unbound schedule.
      const wb = await service.getEmployeeWorkbench(emp.id)
      expect(wb.schedules.map(s => s.scheduleId)).toEqual([created.scheduleId])

      // Pause and resume round-trip through real ScheduleService.
      const paused = await service.setEmployeeScheduleActive(emp.id, created.scheduleId, false, created.updatedAt)
      expect(paused.status).toBe('paused')
      const resumed = await service.setEmployeeScheduleActive(emp.id, created.scheduleId, true, paused.updatedAt)
      expect(resumed.status).toBe('active')

      // Trigger manual run through real ScheduleService -> invokes registered 'assistants.employee' dispatcher!
      const manualResult = await schedule!.run({ id: created.scheduleId as ScheduleId })
      expect('lastDelivery' in manualResult && manualResult.lastDelivery?.targetSessionId).toBe(targetSession.id)

      const userMessages = targetSession.ownEvents().filter(e => e.type === 'user/message')
      expect(userMessages).toHaveLength(1)
      const firstBlock = userMessages[0]?.data.content[0]
      expect(firstBlock?.type === 'text' ? firstBlock.text : '').toContain('汇总当日项目进展')

      // Deleting with stale updatedAt after a run rejects with schedule conflict; fresh updatedAt deletes cleanly.
      await expect(service.deleteEmployeeSchedule(emp.id, created.scheduleId, resumed.updatedAt)).rejects.toThrow(/Schedule conflict/u)
      const freshUpdatedAt = 'updatedAt' in manualResult ? manualResult.updatedAt : undefined
      await service.deleteEmployeeSchedule(emp.id, created.scheduleId, freshUpdatedAt)
      expect(service.getScheduleBindingSync(created.scheduleId)).toBeUndefined()
      const afterDelete = await schedule!.catalog()
      expect(afterDelete.some(e => e.id === created.scheduleId)).toBe(false)
      expect(afterDelete.some(e => e.id === unbound.id)).toBe(true)
    })

    it('suppresses duplicate (scheduleId, occurrenceAt) triggers, enforces suspend/revoked/archived/deleted guards, and reconciles crashes without blind replay', async () => {
      const stack = await createFullStack({ withSchedule: true })
      const { ctx, service } = stack
      const emp = await service.createProfile({ name: '林溪', responsibility: '自动巡检' })
      const targetSession = ctx.sessions.create()
      stack.createdSessions.set(targetSession.id, targetSession)
      await service.createConversation(emp.id, { rootSessionId: targetSession.id, title: '巡检会话' })

      const sched = await service.createEmployeeSchedule({
        profileId: emp.id,
        title: '巡检',
        prompt: '执行例行巡检',
        timing: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
        workspacePath: '/work/allowed',
        destinationKind: 'session',
        targetSessionId: targetSession.id,
      })

      const makeContext = (occurrenceAt: string, scheduleId = sched.scheduleId): EmployeeScheduleDispatchContext => ({
        scheduleId,
        dispatcherId: EMPLOYEE_SCHEDULE_DISPATCHER_ID,
        record: {
          id: scheduleId,
          kind: 'daily',
          title: '巡检',
          prompt: '执行例行巡检',
          scheduledAt: occurrenceAt,
        },
        occurrenceAt,
        manual: false,
      })

      // 1. Unbound schedule is rejected cleanly without side effects.
      const unboundRes = await service.dispatchScheduledOccurrence(makeContext('2026-12-24T09:00:00.000Z', 'sched-unbound'))
      expect(unboundRes).toMatchObject({ outcome: 'suppressed', reason: 'unbound_schedule_blocked', nextStatus: 'paused' })

      // 2. Normal delivery succeeds once; duplicate trigger for same (scheduleId, occurrenceAt) is suppressed.
      const first = await service.dispatchScheduledOccurrence(makeContext('2026-12-24T09:00:00.000Z'))
      expect(first.outcome).toBe('delivered')
      const dup = await service.dispatchScheduledOccurrence(makeContext('2026-12-24T09:00:00.000Z'))
      expect(dup).toMatchObject({ outcome: 'suppressed', reason: 'duplicate_occurrence_suppressed' })
      expect(targetSession.ownEvents().filter(e => e.type === 'user/message')).toHaveLength(1)

      // 3. Suspension toggle suppresses new dispatch without deleting schedule or pending decisions.
      await service.setScheduleDispatchSuspended(true)
      const suspendedRes = await service.dispatchScheduledOccurrence(makeContext('2026-12-25T09:00:00.000Z'))
      expect(suspendedRes).toMatchObject({ outcome: 'suppressed', reason: 'dispatch_suspended' })
      expect(service.getScheduleBindingSync(sched.scheduleId)).toBeDefined()
      expect((await service.getEmployeeWorkbench(emp.id)).dispatchSuspended).toBe(true)
      await service.setScheduleDispatchSuspended(false)

      // 4. Crash after message persisted before settlement -> reconciles to 'delivered' on recovery and does NOT re-send!
      const occDeliveredCrash = '2026-12-26T09:00:00.000Z'
      await expect(service.dispatchScheduledOccurrence(
        makeContext(occDeliveredCrash),
        undefined,
        (stage) => {
          if (stage === 'after-message-persisted-before-settle') throw new Error('SIMULATED_CRASH:after_persist')
        },
      )).rejects.toThrow('SIMULATED_CRASH:after_persist')

      const rawClaim = service.getScheduleOccurrenceClaimSync(scheduleOccurrenceKey(sched.scheduleId, occDeliveredCrash))
      expect(rawClaim?.state).toBe('claimed')

      // Simulate restart/reconciliation.
      service.workbench.markCatalogReloaded()
      await service.reconcileScheduleOccurrences()
      const reconciledDelivered = service.getScheduleOccurrenceClaimSync(
        scheduleOccurrenceKey(sched.scheduleId, occDeliveredCrash),
      )
      expect(reconciledDelivered?.state).toBe('delivered')
      expect(reconciledDelivered?.reason).toBe('reconciled_from_durable_session')

      // Subsequent dispatch for the same occurrence reports the already-landed receipt once without appending a second message!
      const countBeforeRetry = targetSession.ownEvents().filter(e => e.type === 'user/message').length
      const reportedReceipt = await service.dispatchScheduledOccurrence(makeContext(occDeliveredCrash))
      expect(reportedReceipt.outcome).toBe('delivered')
      expect(targetSession.ownEvents().filter(e => e.type === 'user/message')).toHaveLength(countBeforeRetry)

      // 5. Crash after claim BEFORE message persisted -> reconciles to 'uncertain' without blind replay!
      const occUncertainCrash = '2026-12-27T09:00:00.000Z'
      await expect(service.dispatchScheduledOccurrence(
        makeContext(occUncertainCrash),
        undefined,
        (stage) => {
          if (stage === 'after-occurrence-claim') throw new Error('SIMULATED_CRASH:after_claim')
        },
      )).rejects.toThrow('SIMULATED_CRASH:after_claim')

      service.workbench.markCatalogReloaded()
      await service.reconcileScheduleOccurrences()
      const reconciledUncertain = service.getScheduleOccurrenceClaimSync(
        scheduleOccurrenceKey(sched.scheduleId, occUncertainCrash),
      )
      expect(reconciledUncertain?.state).toBe('uncertain')
      const retryUncertain = await service.dispatchScheduledOccurrence(makeContext(occUncertainCrash))
      expect(retryUncertain).toMatchObject({ outcome: 'uncertain' })
      expect(targetSession.ownEvents().filter(e => e.type === 'user/message')).toHaveLength(countBeforeRetry)

      // 5b. Crash on external-channel schedule after local message persisted STILL marks 'uncertain' (external delivery unprovable).
      const extSched = await service.createEmployeeSchedule({
        profileId: emp.id,
        title: '外部群播报',
        prompt: '同步外部群',
        timing: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
        workspacePath: '/work/allowed',
        destinationKind: 'session',
        targetSessionId: targetSession.id,
        externalDeliveryChannel: 'feishu',
      })
      const occExtCrash = '2026-12-27T11:00:00.000Z'
      await expect(service.dispatchScheduledOccurrence(
        makeContext(occExtCrash, extSched.scheduleId),
        undefined,
        (stage) => {
          if (stage === 'after-message-persisted-before-settle') throw new Error('SIMULATED_CRASH:after_ext_persist')
        },
      )).rejects.toThrow('SIMULATED_CRASH:after_ext_persist')
      service.workbench.markCatalogReloaded()
      await service.reconcileScheduleOccurrences()
      expect(service.getScheduleOccurrenceClaimSync(scheduleOccurrenceKey(extSched.scheduleId, occExtCrash))?.state).toBe('uncertain')

      // 6. Revoked workspace access suppresses dispatch and returns nextStatus: 'paused'.
      service.isWorkspacePathAuthorized = () => false
      const revokedRes = await service.dispatchScheduledOccurrence(makeContext('2026-12-28T09:00:00.000Z'))
      expect(revokedRes).toMatchObject({ outcome: 'suppressed', reason: 'workspace_access_revoked', nextStatus: 'paused' })
      service.isWorkspacePathAuthorized = undefined

      // 7. Archived employee suppresses dispatch and returns nextStatus: 'paused'.
      await service.archiveProfile(emp.id)
      const archivedRes = await service.dispatchScheduledOccurrence(makeContext('2026-12-29T09:00:00.000Z'))
      expect(archivedRes).toMatchObject({ outcome: 'suppressed', reason: 'employee_archived', nextStatus: 'paused' })

      // 8. Deleted employee suppresses dispatch and returns nextStatus: 'ended'.
      await service.unarchiveProfile(emp.id)
      const latest = (await service.getProfile(emp.id))!
      await service.deleteProfile(emp.id, latest.revision)
      const deletedRes = await service.dispatchScheduledOccurrence(makeContext('2026-12-30T09:00:00.000Z'))
      expect(deletedRes).toMatchObject({ outcome: 'suppressed', reason: 'employee_permanently_deleted', nextStatus: 'ended' })
    })

    it('opens pre-P1 version 1 assistants.json catalogs without schedule tables cleanly', async () => {
      mkdirSync(storageDir, { recursive: true })
      const preP1Catalog = {
        unit: { name: 'assistants', version: 1 },
        global: null,
        tables: {
          profiles: {
            'asst-legacy': {
              id: 'asst-legacy',
              name: '旧版员工',
              responsibility: '历史兼容验证',
              revision: 1,
              createdAt: 100,
              updatedAt: 100,
            },
          },
          conversations: {},
          teams: {},
          seats: {},
          adoptions: {},
          operations: {},
          memory: {},
        },
      }
      writeFileSync(join(storageDir, 'assistants.json'), JSON.stringify(preP1Catalog), 'utf8')

      const ctx = new Context()
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: storageDir })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      const catalog = await AssistantCatalog.open(ctx, { lockPath })
      disposers.push(async () => {
        await catalog.close()
        await ctx.fiber.dispose()
      })

      expect(catalog.getProfile(AssistantProfileId('asst-legacy'))?.name).toBe('旧版员工')
      expect(catalog.listScheduleBindings()).toEqual([])
      expect(catalog.listScheduleOccurrenceClaims()).toEqual([])
    })
  })

  describe('P1c · Verifiable access and messaging channel states', () => {
    it('distinguishes pre-launch policy vs bound-session skills and separates Feishu, DingTalk, and deferred WeChat', async () => {
      const stack = await createFullStack({
        serviceConfig: {
          deploymentAllowedPaths: ['/work/qinghe'],
          deploymentAllowedTools: ['read_file', 'write_file'],
          deploymentAllowTerminal: false,
          deploymentAllowSubagents: true,
        },
      })
      const { ctx, service } = stack
      const emp = await service.createProfile({ name: '林溪', responsibility: '渠道核对' })

      // Local single-user Feishu & DingTalk are connected, but NEITHER is explicitly routed to emp!
      let cloudEmployees: Array<{ employeeId: string; name: string }> = []
      let revokedEmployeeIds: string[] = []
      const feishuQualified = true
      let dingtalkQualified = false

      ctx.provide('desktopIm', {
        list: async () => [
          { channel: 'feishu', enabled: true, phase: 'running', secretConfigured: true },
          { channel: 'dingtalk', enabled: true, phase: 'running', secretConfigured: true },
        ],
        getCloudOrgConnectionStatus: async () => ({ connected: cloudEmployees.length > 0 }),
        listSharedEmployees: async () => ({ employees: cloudEmployees }),
        getCloudCapabilityStatus: async () => ({ revokedEmployeeIds }),
        getCloudPhaseCReadiness: async () => ({ feishuQualified, dingtalkQualified }),
      } as never)

      // Pre-launch: no bound session yet -> skillsState is pre_launch_unverified (never claiming .agents/skills).
      const wbPre = await service.getEmployeeWorkbench(emp.id)
      expect(wbPre.access.workspaceSessionBound).toBe(false)
      expect(wbPre.access.skillsState).toBe('pre_launch_unverified')
      expect(wbPre.access.sessionSkills).toEqual([])
      expect(wbPre.access.effectiveAllowedPaths).toEqual(['/work/qinghe'])
      expect(wbPre.access.allowTerminal).toBe(false)

      // Single-user local connection alone grants NO employee routing or authorization.
      const feishuPre = wbPre.access.channels.find(c => c.channel === 'feishu')!
      const dingtalkPre = wbPre.access.channels.find(c => c.channel === 'dingtalk')!
      const wechatPre = wbPre.access.channels.find(c => c.channel === 'wechat')!
      expect(feishuPre).toMatchObject({ status: 'connected_not_routed', connected: true, routed: false, authorized: false })
      expect(dingtalkPre).toMatchObject({ status: 'connected_not_routed', connected: true, routed: false, authorized: false })
      expect(wechatPre).toMatchObject({ status: 'deferred', connected: false, routed: false, authorized: false })

      // Publish cloud employee on Feishu only (DingTalk unqualified) -> Feishu authorized, DingTalk still connected_not_routed.
      cloudEmployees = [{ employeeId: emp.id, name: emp.name }]
      const wbFeishuOnly = await service.getEmployeeWorkbench(emp.id)
      expect(wbFeishuOnly.access.channels.find(c => c.channel === 'feishu')).toMatchObject({
        status: 'authorized',
        connected: true,
        routed: true,
        authorized: true,
        routeOrigin: 'cloud_employee',
      })
      expect(wbFeishuOnly.access.channels.find(c => c.channel === 'dingtalk')).toMatchObject({
        status: 'connected_not_routed',
        connected: true,
        routed: false,
        authorized: false,
      })

      // Enable DingTalk qualification + revoke employee -> both routed, neither authorized.
      dingtalkQualified = true
      revokedEmployeeIds = [emp.id]
      const wbRevoked = await service.getEmployeeWorkbench(emp.id)
      expect(wbRevoked.access.channels.find(c => c.channel === 'feishu')).toMatchObject({
        status: 'routed',
        connected: true,
        routed: true,
        authorized: false,
      })
      expect(wbRevoked.access.channels.find(c => c.channel === 'dingtalk')).toMatchObject({
        status: 'routed',
        connected: true,
        routed: true,
        authorized: false,
      })

      // Post-launch: bind a workspace session + live agent + sessionSkillCatalog -> verified tools and skills!
      const sess = ctx.sessions.create()
      stack.createdSessions.set(sess.id, sess)
      await service.createConversation(emp.id, { rootSessionId: sess.id })
      ctx.provide('sessionSkillCatalog', {
        list: async () => ({
          skills: [{ name: 'ask-data', description: 'Table query' }, { name: 'weekly-brief', description: 'Brief' }],
        }),
      } as never)
      const getAgentSpy = vi.spyOn(AgentRegistry.prototype, 'get').mockImplementation((sid: SessionId) => {
        if (sid === sess.id) {
          return {
            session: sess,
            status: 'idle',
            tools: { list: () => [{ name: 'read_file' }, { name: 'write_file' }] },
          } as never
        }
        return undefined
      })

      const wbPost = await service.getEmployeeWorkbench(emp.id)
      expect(wbPost.access.workspaceSessionBound).toBe(true)
      expect(wbPost.access.skillsState).toBe('ready')
      expect(wbPost.access.sessionTools).toEqual(['read_file', 'write_file'])
      expect(wbPost.access.sessionSkills.map(s => s.name)).toEqual(['ask-data', 'weekly-brief'])
      getAgentSpy.mockRestore()
    })
  })
})

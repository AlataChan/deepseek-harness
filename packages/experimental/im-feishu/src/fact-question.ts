/**
 * Host answerer for one missing fact on a running checklist.
 * The question is durable before the tool returns, and the turn ends while it waits.
 * @module @deepseek-ai/dsh-experimental-im-feishu/fact-question
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { UserQuestionError, type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import { TaskAdmissionError } from './person-identity.ts'
import type { ClarificationStore } from './clarification-store.ts'
import type { TaskAuthority } from './task-authority.ts'
import type { TeamExecution, TeamTaskRecord } from './team-execution.ts'
import type { TenantReceiptRecord } from './storage.ts'

/**
 * Accept a timed question from a running private checklist or team Lead, store it, and end the wait.
 * Other requests (including child seats) are delegated or denied by the tool gate.
 * @param ctx - Runtime context that already provides user questions.
 * @param tasks - Task authority for the bound private route.
 * @param clarifications - Durable question store.
 * @param ttlMs - Question lifetime.
 * @param ownerOf - Exact live agent that owns the current delivery.
 * @param teams - Optional standing-team execution store for Lead clarifications.
 * @returns Nothing. The listener stays until the context disposes it.
 */
export function bindFactQuestions(
  ctx: Context,
  tasks: TaskAuthority,
  clarifications: ClarificationStore,
  ttlMs: number,
  ownerOf: (agent: Agent) => TenantReceiptRecord | undefined,
  teams?: TeamExecution,
): void {
  ctx.on('user-questions/request', async (request, next) => {
    if (request.wait?.timed !== true || request.agent === undefined) return next()
    const receipt = ownerOf(request.agent)
    if (!receipt) {
      const sessionId = request.agent.session.id
      if (tasks.taskForSession(sessionId) !== undefined || teams?.bySession(sessionId) !== undefined) {
        throw new UserQuestionError('Cannot ask the user before a delivery is admitted', 'BAD_QUESTION')
      }
      return next()
    }
    const task = tasks.taskForSession(request.agent.session.id)
    if (task && tasks.accessAllowed(task)) {
      return storeFact(request, task.taskId, task.sessionId, task.personKey, task.audienceChatId, receipt.deliveryKey,
        clarifications, () => tasks.markWaiting(task.sessionId), ttlMs)
    }
    const team = teams?.bySession(request.agent.session.id)
    if (team && teams && team.leadSessionId === request.agent.session.id && (await teams.recheck(team)).ok) {
      if (hasActiveTeammates(ctx, request.agent, team)) {
        throw new UserQuestionError('Wait for all teammates to settle before asking the requester a question', 'BAD_QUESTION')
      }
      return storeFact(request, team.taskId, team.leadSessionId, team.personKey, team.audienceChatId, receipt.deliveryKey,
        clarifications, () => teams.markWaiting(team.leadSessionId), ttlMs)
    }
    return next()
  })
  ctx.on('user-questions/timed-pending', async (pending, next) => {
    const receipt = ownerOf(pending.agent)
    if (!receipt) return next()
    const task = tasks.taskForSession(pending.agent.session.id)
    if (task && receipt.sessionId === task.sessionId && tasks.accessAllowed(task)) {
      const question = clarifications.pendingFactForTurn({
        callId: pending.callId, sessionId: task.sessionId, deliveryKey: receipt.deliveryKey,
        now: new Date().toISOString(),
      })
      if (question && question.taskId === task.taskId && question.personKey === task.personKey) {
        return { concludeTurn: true }
      }
      return next()
    }
    const team = teams?.bySession(pending.agent.session.id)
    if (team && teams && team.leadSessionId === pending.agent.session.id
      && receipt.sessionId === team.leadSessionId && (await teams.recheck(team)).ok) {
      const question = clarifications.pendingFactForTurn({
        callId: pending.callId, sessionId: team.leadSessionId, deliveryKey: receipt.deliveryKey,
        now: new Date().toISOString(),
      })
      if (question && question.taskId === team.taskId && question.personKey === team.personKey) {
        return { concludeTurn: true }
      }
    }
    return next()
  })
}

async function storeFact(
  request: AskUserQuestionRequest,
  taskId: string,
  sessionId: string,
  personKey: string,
  chatId: string,
  deliveryKey: string,
  clarifications: ClarificationStore,
  markWaiting: () => Promise<void>,
  ttlMs: number,
): Promise<never> {
  const questions = request.questions
  const question = questions.length === 1 ? questions[0] : undefined
  const callId = request.wait?.callId
  if (!question || callId === undefined) {
    throw new UserQuestionError('One missing fact can be asked at a time', 'BAD_QUESTION')
  }
  const identity = parseIngressDeliveryKey(deliveryKey)
  try {
    await clarifications.askFact({
      questionDeliveryKey: deliveryKey,
      personKey,
      chatId,
      senderId: identity.senderId,
      provider: identity.provider,
      appId: identity.appId,
      tenantId: identity.tenantId,
      taskId,
      sessionId,
      callId,
      questionText: question.question,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    })
  } catch (error) {
    if (error instanceof TaskAdmissionError) throw new UserQuestionError(error.message, 'BAD_QUESTION')
    throw error
  }
  // The question row and the waiting task are durable before the tool returns and before any reply is sent.
  await markWaiting()
  throw new UserQuestionError('The question is waiting for the authorized person', 'ASK_TIMED_OUT')
}

interface TeamMemberLister {
  listMembers(caller: Agent): readonly {
    readonly role: 'lead' | 'teammate'
    readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
  }[]
}

function isTeamMemberLister(value: unknown): value is TeamMemberLister {
  return typeof value === 'object' && value !== null && 'listMembers' in value && typeof value.listMembers === 'function'
}

function hasActiveTeammates(ctx: Context, lead: Agent, team: TeamTaskRecord): boolean {
  const teamService: unknown = ctx.get('agentTeams')
  if (isTeamMemberLister(teamService)) {
    try {
      const members = teamService.listMembers(lead)
      if (members.some(member => member.role === 'teammate'
        && (member.status === 'running' || member.status === 'provisioning'))) {
        return true
      }
    } catch {
      // Unregistered team membership still falls through to live agent status checks below.
    }
  }
  const agents = ctx.get('agents')
  if (agents) {
    for (const seatId of Object.values(team.seatSessions)) {
      if (seatId === undefined) continue
      const seat = agents.get(SessionId(seatId))
      if (seat !== undefined && seat.status !== 'idle') return true
    }
    for (const candidate of agents.list()) {
      if (candidate.session.header.parentSession === team.leadSessionId && candidate.status !== 'idle') return true
    }
  }
  return false
}

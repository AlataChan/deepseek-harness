/** Desktop room loader. Only host-owned connection auth is used; never sends person, operator, cookie, or session ids. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {
  ParticipantBoardTaskView,
  ParticipantInteractionView,
  ParticipantRoomLoader,
  ParticipantRoomSnapshot,
  ParticipantSeatView,
  ParticipantTaskChoice,
} from './ParticipantRoom.tsx'

interface RoomChallenge {
  readonly connectionId: string
  readonly code: string
  readonly expiresAt: string
}

type LeadStatus = 'running' | 'inactive' | 'provisioning' | 'failed'
type SeatStatus = LeadStatus | 'unprovisioned'
type QueueStatus = 'queued' | 'running' | 'done'
type SendStatus = 'none' | 'pending' | 'sent' | 'unknown' | 'suppressed'

interface RoomReady {
  readonly kind: 'ready'
  readonly tasks: readonly ParticipantTaskChoice[]
  readonly view: {
    readonly taskId: string
    readonly title: string
    readonly projectCode?: string
    readonly snapshotVersion?: string
    readonly state: string
    readonly queue?: QueueStatus
    readonly sendStatus?: SendStatus
    readonly resultText: string | null
    readonly lead: {
      readonly model: string
      readonly sessionId: string
      readonly status?: LeadStatus
    }
    readonly seats: readonly ParticipantSeatView[]
    readonly boardTasks?: readonly ParticipantBoardTaskView[]
    readonly interactions?: readonly ParticipantInteractionView[]
  }
}

type RoomBody =
  | RoomReady
  | { readonly kind: 'empty' }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'unpaired' }
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'pairing'; readonly connectionId?: string; readonly code: string; readonly expiresAt: string }

interface NamedParticipantRoomRemote {
  begin(): Promise<unknown>
  read(connectionId: string, taskId?: string): Promise<unknown>
}

interface RoomRpc {
  rpc: {
    call(route: '/api', method: string, body: { args: Readonly<Record<string, string>> }): Promise<unknown>
  }
}

/**
 * Build the loader used by the shipped Team panel.
 * A missing room transport fails closed. The current session is not a person credential.
 * When backed by `DesktopIm`, the Host persists the connection id and bearer credential across restarts.
 * @param ctx - Client context. The room remote or desktop connection is resolved on each read.
 * @returns Loader that reads the authorized participant room without client-supplied person identity.
 */
export function createParticipantRoomLoader(ctx: ClientContext): ParticipantRoomLoader {
  let challenge: RoomChallenge | undefined
  return {
    async read(taskId?: string): Promise<ParticipantRoomSnapshot> {
      const named = namedRoom(ctx)
      if (named) {
        try {
          if (!challenge) {
            const started = accepted(await named.begin(), parseChallenge)
            if (!started) return { kind: 'denied' }
            challenge = started
          }
          const body = accepted(await named.read(challenge.connectionId, taskId), parseRoomBody)
          if (!body) return { kind: 'denied' }
          return toSnapshot(body, challenge)
        } catch (error) {
          if (!(error instanceof Error)) throw error
          return { kind: 'denied' }
        }
      }
      const connection = desktopRpc(ctx)
      if (!connection) return { kind: 'denied' }
      try {
        const args: Record<string, string> = taskId === undefined ? {} : { taskId }
        const body = accepted(await connection.rpc.call('/api', 'desktopIm/readParticipantRoom', { args }), parseRoomBody)
        if (!body) return { kind: 'denied' }
        if (body.kind === 'unpaired') {
          const started = accepted(await connection.rpc.call('/api', 'desktopIm/beginParticipantRoom', { args: {} }), parseChallenge)
          if (!started) return { kind: 'denied' }
          return { kind: 'pairing', code: started.code, expiresAt: started.expiresAt }
        }
        return toSnapshot(body, undefined)
      } catch (error) {
        if (!(error instanceof Error)) throw error
        return { kind: 'denied' }
      }
    },
  }
}

function desktopRpc(ctx: ClientContext): RoomRpc | undefined {
  const connection = (ctx.get as (name: string) => unknown)('connection')
  return isRoomRpc(connection) ? connection : undefined
}

function namedRoom(ctx: ClientContext): NamedParticipantRoomRemote | undefined {
  const remote = ctx.remote as { imParticipantRoom?: NamedParticipantRoomRemote }
  const room = remote.imParticipantRoom
  if (!room || typeof room.begin !== 'function' || typeof room.read !== 'function') return undefined
  return room
}

function isRoomRpc(value: unknown): value is RoomRpc {
  return typeof value === 'object' && value !== null && 'rpc' in value
    && typeof value.rpc === 'object' && value.rpc !== null && 'call' in value.rpc
    && typeof value.rpc.call === 'function'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseChallenge(value: unknown): RoomChallenge | undefined {
  if (!isRecord(value)
    || typeof value.connectionId !== 'string'
    || typeof value.code !== 'string'
    || typeof value.expiresAt !== 'string') {
    return undefined
  }
  return { connectionId: value.connectionId, code: value.code, expiresAt: value.expiresAt }
}

function accepted<T>(result: unknown, parser: (value: unknown) => T | undefined): T | undefined {
  if (!isRecord(result) || result.ok !== true || !('value' in result)) return undefined
  return parser(result.value)
}

function parseLeadStatus(value: unknown): LeadStatus | undefined {
  return value === 'running' || value === 'inactive' || value === 'provisioning' || value === 'failed'
    ? value
    : undefined
}

function parseSeatStatus(value: unknown): SeatStatus | undefined {
  return value === 'unprovisioned' ? value : parseLeadStatus(value)
}

function parseQueueStatus(value: unknown): QueueStatus | undefined {
  return value === 'queued' || value === 'running' || value === 'done' ? value : undefined
}

function parseSendStatus(value: unknown): SendStatus | undefined {
  return value === 'none' || value === 'pending' || value === 'sent' || value === 'unknown' || value === 'suppressed'
    ? value
    : undefined
}

function parseTaskChoice(value: unknown): ParticipantTaskChoice | undefined {
  if (!isRecord(value) || typeof value.taskId !== 'string' || typeof value.title !== 'string') return undefined
  return {
    taskId: value.taskId,
    title: value.title,
    ...(typeof value.projectCode === 'string' ? { projectCode: value.projectCode } : {}),
  }
}

function parseSeat(value: unknown): ParticipantSeatView | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.model !== 'string') return undefined
  if (value.sessionId !== null && typeof value.sessionId !== 'string') return undefined
  const status = parseSeatStatus(value.status)
  let result: ParticipantSeatView['result']
  if (isRecord(value.result) && (value.result.outcome === 'completed' || value.result.outcome === 'failed')) {
    result = {
      outcome: value.result.outcome,
      ...(typeof value.result.summary === 'string' ? { summary: value.result.summary } : {}),
    }
  }
  return {
    name: value.name,
    model: value.model,
    sessionId: value.sessionId,
    ...(status !== undefined ? { status } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(result !== undefined ? { result } : {}),
  }
}

function parseBoardTask(value: unknown): ParticipantBoardTaskView | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.subject !== 'string') return undefined
  if (value.status !== 'pending' && value.status !== 'in_progress' && value.status !== 'completed') return undefined
  return {
    id: value.id,
    subject: value.subject,
    status: value.status,
    ...(typeof value.ownerName === 'string' ? { ownerName: value.ownerName } : {}),
  }
}

function parseInteraction(value: unknown): ParticipantInteractionView | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.from !== 'string' || typeof value.to !== 'string') {
    return undefined
  }
  if (value.kind !== 'message' && value.kind !== 'task-dep') return undefined
  return { id: value.id, from: value.from, to: value.to, kind: value.kind }
}

function parseRoomBody(value: unknown): RoomBody | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'empty' || value.kind === 'revoked' || value.kind === 'denied' || value.kind === 'unpaired' || value.kind === 'unconfigured') {
    return { kind: value.kind }
  }
  if (value.kind === 'pairing') {
    if (typeof value.code !== 'string' || typeof value.expiresAt !== 'string') return undefined
    return {
      kind: 'pairing',
      ...(typeof value.connectionId === 'string' ? { connectionId: value.connectionId } : {}),
      code: value.code,
      expiresAt: value.expiresAt,
    }
  }
  if (value.kind !== 'ready' || !Array.isArray(value.tasks) || !isRecord(value.view)) return undefined
  const tasks: ParticipantTaskChoice[] = []
  for (const item of value.tasks) {
    const parsed = parseTaskChoice(item)
    if (!parsed) return undefined
    tasks.push(parsed)
  }
  const view = value.view
  if (typeof view.taskId !== 'string' || typeof view.title !== 'string' || typeof view.state !== 'string') return undefined
  if (view.resultText !== null && typeof view.resultText !== 'string') return undefined
  if (!isRecord(view.lead) || typeof view.lead.model !== 'string' || typeof view.lead.sessionId !== 'string') return undefined
  if (!Array.isArray(view.seats)) return undefined
  const seats: ParticipantSeatView[] = []
  for (const seat of view.seats) {
    const parsed = parseSeat(seat)
    if (!parsed) return undefined
    seats.push(parsed)
  }
  const boardTasks: ParticipantBoardTaskView[] = []
  if (Array.isArray(view.boardTasks)) {
    for (const row of view.boardTasks) {
      const parsed = parseBoardTask(row)
      if (parsed) boardTasks.push(parsed)
    }
  }
  const interactions: ParticipantInteractionView[] = []
  if (Array.isArray(view.interactions)) {
    for (const edge of view.interactions) {
      const parsed = parseInteraction(edge)
      if (parsed) interactions.push(parsed)
    }
  }
  const leadStatus = parseLeadStatus(view.lead.status)
  const queue = parseQueueStatus(view.queue)
  const sendStatus = parseSendStatus(view.sendStatus)
  return {
    kind: 'ready',
    tasks,
    view: {
      taskId: view.taskId,
      title: view.title,
      ...(typeof view.projectCode === 'string' ? { projectCode: view.projectCode } : {}),
      ...(typeof view.snapshotVersion === 'string' ? { snapshotVersion: view.snapshotVersion } : {}),
      state: view.state,
      ...(queue !== undefined ? { queue } : {}),
      ...(sendStatus !== undefined ? { sendStatus } : {}),
      resultText: view.resultText,
      lead: {
        model: view.lead.model,
        sessionId: view.lead.sessionId,
        ...(leadStatus !== undefined ? { status: leadStatus } : {}),
      },
      seats,
      boardTasks,
      interactions,
    },
  }
}

function toSnapshot(body: RoomBody, challenge: RoomChallenge | undefined): ParticipantRoomSnapshot {
  if (body.kind === 'unpaired') {
    if (!challenge) return { kind: 'denied' }
    return { kind: 'pairing', code: challenge.code, expiresAt: challenge.expiresAt }
  }
  if (body.kind === 'pairing') {
    return { kind: 'pairing', code: body.code, expiresAt: body.expiresAt }
  }
  if (body.kind !== 'ready') return body
  return {
    kind: 'ready',
    tasks: body.tasks,
    selectedId: body.view.taskId,
    title: body.view.title,
    ...(body.view.projectCode !== undefined ? { projectCode: body.view.projectCode } : {}),
    ...(body.view.snapshotVersion !== undefined ? { snapshotVersion: body.view.snapshotVersion } : {}),
    state: body.view.state,
    ...(body.view.queue !== undefined ? { queue: body.view.queue } : {}),
    ...(body.view.sendStatus !== undefined ? { sendStatus: body.view.sendStatus } : {}),
    resultText: body.view.resultText,
    lead: body.view.lead,
    seats: body.view.seats,
    ...(body.view.boardTasks !== undefined ? { boardTasks: body.view.boardTasks } : {}),
    ...(body.view.interactions !== undefined ? { interactions: body.view.interactions } : {}),
  }
}

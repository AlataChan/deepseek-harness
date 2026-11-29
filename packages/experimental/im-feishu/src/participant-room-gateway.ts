/** Host room adapter. The client never supplies a person, operator, or session. */
import { randomUUID } from 'node:crypto'
import type { ParticipantRoomPort, ParticipantRoomRead } from './participant-room-port.ts'
import type { ParticipantRoomView } from './team-execution.ts'

interface RoomStore {
  beginPairing(connectionId: string): Promise<{ readonly code: string; readonly expiresAt: string; readonly connectionToken?: string }>
  readRoom(connectionId: string, taskId?: string): Promise<
    | { readonly kind: 'ready'; readonly tasks: readonly { readonly taskId: string; readonly title: string; readonly projectCode: string }[]; readonly view: ParticipantRoomView }
    | { readonly kind: 'empty' | 'revoked' | 'denied' | 'unpaired' }
  >
}

/**
 * Open the in-process room port over one team execution store.
 * @param teams - Runtime that owns pairing and task visibility.
 * @returns A port whose begin call mints the connection id.
 */
export function openParticipantRoom(teams: RoomStore): ParticipantRoomPort {
  return {
    async begin() {
      const connectionId = randomUUID()
      const started = await teams.beginPairing(connectionId)
      return { connectionId, code: started.code, expiresAt: started.expiresAt }
    },
    async read(connectionId, taskId): Promise<ParticipantRoomRead> {
      const body = await teams.readRoom(connectionId, taskId)
      if (body.kind !== 'ready') return { kind: body.kind }
      return {
        kind: 'ready',
        tasks: body.tasks.map(task => ({ taskId: task.taskId, title: task.title, projectCode: task.projectCode })),
        view: {
          taskId: body.view.taskId,
          title: body.view.title,
          projectCode: body.view.projectCode,
          snapshotVersion: body.view.snapshotVersion,
          state: body.view.state,
          queue: body.view.queue,
          sendStatus: body.view.sendStatus,
          resultText: body.view.resultText,
          lead: {
            sessionId: body.view.lead.sessionId,
            provider: body.view.lead.provider,
            model: body.view.lead.model,
            status: body.view.lead.status,
          },
          seats: body.view.seats.map(seat => ({
            name: seat.name,
            provider: seat.provider,
            model: seat.model,
            sessionId: seat.sessionId,
            status: seat.status,
            ...(seat.description !== undefined ? { description: seat.description } : {}),
            ...(seat.result !== undefined ? { result: seat.result } : {}),
          })),
          boardTasks: body.view.boardTasks.map(item => ({
            id: item.id,
            subject: item.subject,
            status: item.status,
            ...(item.ownerName !== undefined ? { ownerName: item.ownerName } : {}),
          })),
          interactions: body.view.interactions.map(edge => ({
            id: edge.id,
            from: edge.from,
            to: edge.to,
            kind: edge.kind,
          })),
        },
      }
    },
  }
}

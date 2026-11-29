/** Read-only room for a person who confirmed this desktop. The host supplies the grant check. */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { TeamInteractionEdge, TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-experimental-agent-team/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { TeamTopology, teamRoomCopy, type TeamRoomMember, type TeamRoomView } from './TeamTopology.tsx'
import { NS, type TeamKey } from './locales.ts'

/** One task title the confirmed person is allowed to select. */
export interface ParticipantTaskChoice {
  readonly taskId: string
  readonly title: string
  readonly projectCode?: string
}

/** Seat shown in the room. A missing session has not been provisioned. */
export interface ParticipantSeatView {
  readonly name: string
  readonly model: string
  readonly sessionId: string | null
  readonly status?: 'running' | 'inactive' | 'provisioning' | 'failed' | 'unprovisioned'
  readonly description?: string
  readonly result?: {
    readonly outcome: 'completed' | 'failed'
    readonly summary?: string
  }
}

/** One shared task projected from the Lead's real Team session log. */
export interface ParticipantBoardTaskView {
  readonly id: string
  readonly subject: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly ownerName?: string
}

/** One handoff edge projected from the Lead's real Team session log. */
export interface ParticipantInteractionView {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly kind: 'message' | 'task-dep'
}

/** Host projection. A denial or unconfigured state carries no task body. */
export type ParticipantRoomSnapshot =
  | {
    readonly kind: 'ready'
    readonly tasks: readonly ParticipantTaskChoice[]
    readonly selectedId: string
    readonly title: string
    readonly projectCode?: string
    readonly snapshotVersion?: string
    readonly state: string
    readonly queue?: 'queued' | 'running' | 'done'
    readonly sendStatus?: 'none' | 'pending' | 'sent' | 'unknown' | 'suppressed'
    readonly resultText: string | null
    readonly lead: {
      readonly model: string
      readonly sessionId: string
      readonly status?: 'running' | 'inactive' | 'provisioning' | 'failed'
    }
    readonly seats: readonly ParticipantSeatView[]
    readonly boardTasks?: readonly ParticipantBoardTaskView[]
    readonly interactions?: readonly ParticipantInteractionView[]
  }
  | { readonly kind: 'empty' }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'pairing'; readonly code: string; readonly expiresAt: string }

/** Reads the host room. The connection, not a client-supplied person, is the credential. */
export interface ParticipantRoomLoader {
  read(taskId?: string): Promise<ParticipantRoomSnapshot>
}

interface ParticipantRoomProps {
  readonly loader: ParticipantRoomLoader
  readonly t: PropsLocale<typeof NS>['t']
}

const ROOM_PAIR_COMMAND = 'im-op:room'

function queueKey(queue: 'queued' | 'running' | 'done'): TeamKey {
  switch (queue) {
    case 'queued': return 'participant.queue.queued'
    case 'running': return 'participant.queue.running'
    case 'done': return 'participant.queue.done'
  }
}

function resultOutcomeKey(outcome: 'completed' | 'failed'): TeamKey {
  return outcome === 'completed' ? 'result.completed' : 'result.failed'
}

/**
 * Show the tasks, Lead, seats, board progress, and delivered result for the confirmed person.
 * Switching and refresh ask the host again. A revoked or unrelated read clears the body.
 * Unconfigured local desktop sessions render nothing.
 * @param props - Host loader and locale function.
 * @returns The read-only room, null when unconfigured, or a denial with no task body.
 */
export function ParticipantRoom({ loader, t }: ParticipantRoomProps) {
  const [snapshot, setSnapshot] = useState<ParticipantRoomSnapshot | undefined>(undefined)
  const generationRef = useRef(0)
  const mountedRef = useRef(true)
  const refresh = useCallback((taskId?: string) => {
    const generation = ++generationRef.current
    void loader.read(taskId).then(
      (next) => {
        if (mountedRef.current && generationRef.current === generation) setSnapshot(next)
      },
      () => {
        if (mountedRef.current && generationRef.current === generation) setSnapshot({ kind: 'denied' })
      },
    )
  }, [loader])
  useEffect(() => {
    mountedRef.current = true
    refresh()
    return () => {
      mountedRef.current = false
      generationRef.current += 1
    }
  }, [refresh])
  if (snapshot === undefined || snapshot.kind === 'unconfigured') return null
  return (
    <section aria-label={t('participant.title')} data-participant-room>
      <div>
        <h3>{t('participant.title')}</h3>
        <small>{t('participant.readonly')}</small>
        <button type="button" onClick={() => { refresh(snapshot.kind === 'ready' ? snapshot.selectedId : undefined) }}>
          {t('participant.refresh')}
        </button>
      </div>
      {snapshot.kind === 'empty' ? <p>{t('participant.empty')}</p>
        : snapshot.kind === 'revoked' ? <p>{t('participant.revoked')}</p>
          : snapshot.kind === 'denied' ? <p>{t('participant.denied')}</p>
            : snapshot.kind === 'pairing' ? (
              <>
                <p>{t('participant.pairing')}</p>
                <code>{`${ROOM_PAIR_COMMAND} ${snapshot.code}`}</code>
              </>
            )
              : (
                <>
                  <ul>
                    {snapshot.tasks.map(task => (
                      <li key={task.taskId}>
                        <button type="button" aria-pressed={task.taskId === snapshot.selectedId} onClick={() => { refresh(task.taskId) }}>
                          {task.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div data-participant-meta>
                    {snapshot.queue !== undefined ? <span>{t(queueKey(snapshot.queue))}</span> : null}
                    {snapshot.snapshotVersion !== undefined ? (
                      <span>{t('participant.snapshot')}: {snapshot.snapshotVersion}</span>
                    ) : null}
                  </div>
                  <TeamTopology view={roomView(snapshot)} copy={teamRoomCopy(t)} />
                  {snapshot.seats.some(seat => seat.result !== undefined) ? (
                    <ul data-participant-seat-results>
                      {snapshot.seats.map(({ name, result }) => result === undefined ? null : (
                        <li key={name}>
                          <strong>{name}</strong>
                          {' '}
                          <span>{t(resultOutcomeKey(result.outcome))}</span>
                          {result.summary !== undefined ? <span>: {result.summary}</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {snapshot.resultText !== null ? (
                    <p data-participant-result>{t('participant.result')}{snapshot.resultText}</p>
                  ) : null}
                </>
              )}
    </section>
  )
}

function roomView(snapshot: Extract<ParticipantRoomSnapshot, { kind: 'ready' }>): TeamRoomView<string> {
  const fallbackStatus = snapshot.state === 'completed' ? 'completed' : snapshot.state === 'running' ? 'in_progress' : 'pending'
  const leadStatus: TeamRoomMember<string>['status'] = snapshot.lead.status
    ?? (fallbackStatus === 'in_progress' ? 'running' : 'inactive')
  const tasks: TeamTaskView[] = (snapshot.boardTasks && snapshot.boardTasks.length > 0)
    ? snapshot.boardTasks.map(task => ({
      id: task.id as TeamTaskId,
      revision: 1,
      subject: task.subject,
      description: '',
      status: task.status,
      ...(task.ownerName !== undefined ? { ownerName: task.ownerName } : {}),
      blockedBy: [],
      writeScopes: [],
      ready: task.status !== 'pending',
      writeScopeWarnings: [],
    }))
    : [{
      id: snapshot.selectedId as TeamTaskId,
      revision: 1,
      subject: snapshot.title,
      description: '',
      status: fallbackStatus,
      blockedBy: [],
      writeScopes: [],
      ready: fallbackStatus !== 'pending',
      writeScopeWarnings: [],
    }]
  const interactions: TeamInteractionEdge[] = (snapshot.interactions ?? []).map(edge => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
  }))
  return {
    key: snapshot.selectedId,
    members: [
      { id: 'lead', name: 'lead', role: 'lead', model: snapshot.lead.model, status: leadStatus },
      ...snapshot.seats.map(seat => ({
        id: seat.name,
        name: seat.name,
        role: 'teammate' as const,
        model: seat.model,
        ...(seat.description !== undefined ? { description: seat.description } : {}),
        status: seat.status ?? (seat.sessionId === null ? 'unprovisioned' as const : 'inactive' as const),
      })),
    ],
    tasks,
    interactions,
  }
}

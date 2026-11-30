/** Saved standing-team roster and existing collaboration observations. */
import { useEffect, useState, type ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  TeamAvatar, useTeamRoomSeats, type TeamActionInjected, type TeamRoomView, type TeamRoomMember,
} from '@deepseek-ai/dsh-experimental-client-ui-agent-team/client'
import type { AssistantProfile, AssistantProfileId, TeamDefinition, TeamDefinitionId, TeamSeat, TeamSeatId } from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import type { AssistantLocaleKey } from './locales.ts'
import { EntityAvatar } from './EntityAvatar.tsx'
import css from './StandingTeamDock.module.css'

/** Read-only Agent Team projection already provided by the collaboration plugin. */
export type StandingTeamLiveView = Extract<Awaited<ReturnType<TeamActionInjected['load']>>, { ok: true }>['value']

type RoomIdentity = SessionId | AssistantProfileId | TeamSeatId | TeamDefinitionId

/** Saved and observed members share actual roster identities rather than invented Session IDs. */
export type StandingTeamRoomView = TeamRoomView<RoomIdentity>

/** Saved roster and optional observation actions; no execution or provisioning capability. */
export interface StandingTeamDockProps {
  readonly open: boolean
  readonly team: TeamDefinition
  readonly seats: readonly TeamSeat[]
  readonly profiles: readonly AssistantProfile[]
  /** Shared room renderer supplied by the collaboration plugin; receives the projected roster and its shared seat order. */
  readonly renderRoom?: ((view: StandingTeamRoomView, seatIds: readonly string[]) => ReactNode) | undefined
  readonly onClose: () => void
  readonly onViewActivityLog?: ((seat: TeamSeat) => void) | undefined
  readonly loadLiveView?: ((sessionId: SessionId) => Promise<StandingTeamLiveView | undefined>) | undefined
  readonly t: (key: AssistantLocaleKey) => string
}

function useStandingActivity(active: boolean, team: TeamDefinition, loadLiveView: StandingTeamDockProps['loadLiveView']) {
  const [view, setView] = useState<StandingTeamLiveView | undefined>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setView(undefined)
    setFailed(false)
    if (!active || !team.leadSessionId || !loadLiveView) {
      setLoading(false)
      return
    }
    let alive = true
    let pending = false
    const sessionId = team.leadSessionId
    const refresh = async () => {
      if (pending) return
      pending = true
      try {
        const next = await loadLiveView(sessionId)
        if (alive) {
          setView(next)
          setFailed(false)
        }
      } catch {
        if (alive) setFailed(true)
      } finally {
        pending = false
        if (alive) setLoading(false)
      }
    }
    setLoading(true)
    void refresh()
    const timer = window.setInterval(() => {
      void refresh()
    }, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [active, team.id, team.leadSessionId, loadLiveView])

  return { view, failed, loading }
}

/**
 * Display saved members immediately and observe an existing coordinator only while open.
 * @param props - saved team roster, localized copy and optional read-only loader.
 * @returns a shared modal that never provisions seats or submits prompts.
 */
export function StandingTeamDock({
  open, team, seats, profiles, onClose, onViewActivityLog, loadLiveView, renderRoom, t,
}: StandingTeamDockProps) {
  const { view, failed, loading } = useStandingActivity(open, team, loadLiveView)

  const members = seats.filter(seat => seat.retiredAt === undefined)
  const coordinatorSeat = members.find(seat => seat.role === 'coordinator')
  const coordinatorProfile = profiles.find(profile => profile.id === team.coordinatorProfileId)
  const showCoordinatorProfile = coordinatorSeat === undefined && coordinatorProfile !== undefined
  const membersBySession = new Map(view?.members.map(member => [member.id, member]))
  const room = open && renderRoom !== undefined ? standingRoom(team, seats, profiles, view) : null
  const seatIds = useTeamRoomSeats(room)
  const avatar = (id: RoomIdentity, name: string, profileAvatar?: string): ReactNode => {
    const member = room?.members.find(member => member.id === id)
    return member === undefined ? <EntityAvatar name={name} identity={id} avatar={profileAvatar} small />
      : <TeamAvatar member={member} slot={seatIds.indexOf(member.id)} className={css.roomAvatar ?? ''} />
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`${t('dockTitle')} · ${team.name}`}
      closeLabel={t('dockClose')}
      description={t('dockStandingHint')}
      className={css.dialog ?? ''}
      contentClassName={css.content ?? ''}
    >
      <section className={css.body} data-testid="standing-team-dock">
        <div className={css.teamIdentity}>
          <EntityAvatar name={team.name} identity={team.id} avatar={team.avatar} team small />
          <p className={css.hint}>{t('dockReadOnlyHint')}</p>
        </div>
        {failed && (
          <p role="alert" className={css.hint}>
            {t('dockLoadFailed')}
          </p>
        )}
        {members.length === 0 && !showCoordinatorProfile && <p className={css.hint}>{t('dockNoMembers')}</p>}
        {room !== null && renderRoom?.(room, seatIds)}
        <details open={!renderRoom}>
          <summary>{t('seats')}</summary>
          <ul className={css.roster}>
            {showCoordinatorProfile && (
              <li className={css.member} data-testid="standing-coordinator-profile">
                <div className={css.memberHeading}>
                  {avatar(coordinatorProfile.id, coordinatorProfile.name, coordinatorProfile.avatar)}
                  <strong>{coordinatorProfile.name}</strong>
                  <span className={css.badge}>{t('coordinator')}</span>
                </div>
                <p className={css.duty}>{coordinatorProfile.responsibility}</p>
                <div className={css.memberMeta}>
                  <span>{team.leadSessionId ? t('dockReady') : t('dockUnprovisioned')}</span>
                  <span>
                    {coordinatorProfile.defaultModel
                      ? `${coordinatorProfile.defaultModel.provider} / ${coordinatorProfile.defaultModel.model}`
                      : t('inheritProfileModel')}
                  </span>
                </div>
              </li>
            )}
            {members.map((seat) => {
              const profile = profiles.find(candidate => candidate.id === seat.profileId)
              const sessionId = seat.activeInstanceId ?? (seat.role === 'coordinator' ? team.leadSessionId : undefined)
              const live = sessionId ? membersBySession.get(sessionId) : undefined
              const coordRoute = coordinatorSeat?.modelOverride ?? coordinatorProfile?.defaultModel
              const route = seat.routeMode === 'follow_coordinator'
                ? coordRoute
                : (seat.modelOverride ?? profile?.defaultModel)
              const nextText = live?.nextRoute
                ? `${live.nextRoute.provider} / ${live.nextRoute.model}`
                : seat.routeMode === 'follow_coordinator'
                  ? (route ? `${route.provider} / ${route.model} (${t('followCoordinatorModel')})` : t('followCoordinatorModel'))
                  : route
                    ? `${route.provider} / ${route.model}`
                    : t('inheritProfileModel')
              const actualText = live?.lastActualRoute
                ? `${live.lastActualRoute.provider} / ${live.lastActualRoute.model}`
                : t('routeUnknown')
              return (
                <li key={seat.id} className={css.member} data-testid={`standing-member-${seat.id}`}>
                  <div className={css.memberHeading}>
                    {avatar(seat.role === 'coordinator' ? coordinatorProfile?.id ?? seat.id : seat.id,
                      profile?.name ?? seat.title ?? seat.name, profile?.avatar)}
                    <strong>{profile?.name ?? seat.title ?? seat.name}</strong>
                    <span className={css.badge}>{seat.role === 'coordinator' ? t('coordinator') : seat.name}</span>
                  </div>
                  <p className={css.duty}>{seat.duty}</p>
                  <div className={css.memberMeta}>
                    <span>
                      {live?.execution?.phase === 'failed'
                        ? t('executionFailed')
                        : live?.status === 'running'
                          ? t('statusActive')
                          : sessionId
                            ? t('dockReady')
                            : t('dockUnprovisioned')}
                    </span>
                    <span>{t('nextRouteLabel')}: {nextText} · {t('actualRouteLabel')}: {actualText}</span>
                  </div>
                  {live?.execution?.error !== undefined && (
                    <p role="alert" className={css.duty}>
                      {live.execution.error.status !== undefined ? `${live.execution.error.status} ` : ''}
                      {live.execution.error.code ? `${live.execution.error.code}: ` : ''}
                      {live.execution.error.message}
                    </p>
                  )}
                  {seat.activeInstanceId && onViewActivityLog && (
                    <button
                      type="button"
                      className={css.action}
                      onClick={() => {
                        onViewActivityLog(seat)
                      }}
                    >
                      {t('dockOpenSession')}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </details>
        {team.leadSessionId && loadLiveView && (
          <section className={css.observations} aria-busy={loading}>
            <h3>{t('dockInteractions')}</h3>
            {view?.interactions.length ? (
              <ul>
                {view.interactions.map(edge => (
                  <li key={edge.id}>
                    {edge.from} → {edge.to}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={css.hint}>{t('dockLiveUnavailable')}</p>
            )}
            <h3>{t('tabTasks')}</h3>
            {view?.tasks.length ? (
              <ul>
                {view.tasks.map(task => (
                  <li key={task.id}>
                    {task.subject}
                    {task.ownerName ? ` · ${task.ownerName}` : ''}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={css.hint}>{t('emptyTasks')}</p>
            )}
          </section>
        )}
      </section>
    </Modal>
  )
}

/** Project saved seats and optional observations without provisioning any runtime member. */
function standingRoom(
  team: TeamDefinition,
  seats: readonly TeamSeat[],
  profiles: readonly AssistantProfile[],
  live: StandingTeamLiveView | undefined,
): StandingTeamRoomView {
  const observed = new Map(live?.members.map(member => [member.id, member]))
  const consumed = new Set<SessionId>()
  const members: TeamRoomMember<RoomIdentity>[] = []
  const coordinator = profiles.find(profile => profile.id === team.coordinatorProfileId)
  const active = seats.filter(seat => seat.retiredAt === undefined)
  const coordinatorSeat = active.find(seat => seat.role === 'coordinator')
  const add = (id: RoomIdentity, name: string, role: 'lead' | 'teammate', description: string,
    sessionId: SessionId | undefined, model: string | undefined, profile?: AssistantProfile): void => {
    const runtime = sessionId === undefined ? undefined : observed.get(sessionId)
    if (sessionId !== undefined) consumed.add(sessionId)
    const route = runtime?.model ?? model
    const appearance = profile === undefined ? runtime?.appearance
      : { id: profile.id, ...(profile.avatar === undefined ? {} : { avatar: profile.avatar }) }
    members.push({
      id, name: runtime?.name ?? name, role,
      description: runtime?.description ?? description,
      status: runtime?.status ?? (sessionId === undefined ? 'unprovisioned' : 'unobserved'),
      ...(route === undefined ? {} : { model: route }),
      ...(appearance === undefined ? {} : { appearance }),
    })
  }
  if (coordinator !== undefined) {
    const route = coordinatorSeat?.modelOverride ?? coordinator.defaultModel
    add(coordinator.id, coordinator.name, 'lead', coordinatorSeat?.duty ?? coordinator.responsibility,
      team.leadSessionId, route === undefined ? undefined : `${route.provider} / ${route.model}`, coordinator)
  }
  for (const seat of active) {
    if (seat.role === 'coordinator') continue
    const profile = profiles.find(candidate => candidate.id === seat.profileId)
    const route = seat.modelOverride ?? profile?.defaultModel
    add(seat.id, seat.name, 'teammate', seat.duty, seat.activeInstanceId,
      route === undefined ? undefined : `${route.provider} / ${route.model}`, profile)
  }
  const historical = new Set(seats.flatMap(seat => seat.runtimeInstances))
  for (const member of live?.members ?? []) {
    if (!consumed.has(member.id) && !historical.has(member.id)) members.push(member)
  }
  return { key: team.id, members, tasks: live?.tasks ?? [], interactions: live?.interactions ?? [] }
}

/**
 * Show saved tasks or completed teammate output without starting a team session.
 * @param props - existing team, read-only loader, selected projection and localized copy.
 * @returns observed tasks or worker summaries, with explicit unavailable/error states.
 */
export function StandingTeamActivity({
  team,
  loadLiveView,
  kind,
  t,
}: Pick<StandingTeamDockProps, 'team' | 'loadLiveView' | 't'> & { readonly kind: 'tasks' | 'deliverables' }) {
  const { view, failed, loading } = useStandingActivity(true, team, loadLiveView)
  const outputs = view?.members.filter(member => member.execution?.phase !== 'failed' && member.result?.outcome === 'completed' && member.result.summary) ?? []
  const failures = view?.members.filter(member => member.execution?.phase === 'failed' || member.result?.outcome === 'failed') ?? []
  return (
    <section className={css.body} aria-busy={loading}>
      {failed && <p role="alert">{t('dockLoadFailed')}</p>}
      {failures.length > 0 && (
        <ul className={css.roster}>
          {failures.map(member => (
            <li key={`err-${member.id}`} className={css.member} role="alert">
              <strong>{member.name}</strong>
              <p className={css.duty}>
                {member.execution?.error
                  ? `${member.execution.error.status !== undefined ? `${member.execution.error.status} ` : ''}${member.execution.error.code ? `${member.execution.error.code}: ` : ''}${member.execution.error.message}`
                  : (member.result?.summary ?? t('executionFailed'))}
              </p>
            </li>
          ))}
        </ul>
      )}
      {!team.leadSessionId ? (
        <p className={css.hint}>{t('dockUnprovisioned')}</p>
      ) : !loadLiveView || !view ? (
        <p className={css.hint}>{loading ? t('dockStandingHint') : t('dockLiveUnavailable')}</p>
      ) : kind === 'tasks' ? (
        view.tasks.length > 0 ? (
          <ul className={css.roster}>
            {view.tasks.map(task => (
              <li key={task.id} className={css.member}>
                <strong>{task.subject}</strong>
                {task.description && <p className={css.duty}>{task.description}</p>}
                {task.ownerName && <span className={css.hint}>{task.ownerName}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className={css.hint}>{t('emptyTasks')}</p>
        )
      ) : outputs.length > 0 ? (
        <ul className={css.roster}>
          {outputs.map(member => (
            <li key={member.id} className={css.member}>
              <strong>{member.name}</strong>
              <p className={css.duty}>{member.result?.summary}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className={css.hint}>{t('emptyDeliverables')}</p>
      )}
    </section>
  )
}

/** Team Room seats and handoffs projected from the real roster and task board. */

import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import type {
  TeamInteractionEdge,
  TeamMemberView as TeamRosterMember,
  TeamTaskView,
} from '@deepseek-ai/dsh-experimental-agent-team/client'
import { IconCheckOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { TeamAvatar } from './TeamAvatar.tsx'
import {
  ROOM_BACKGROUND_URL, ROOM_COASTAL_EMPTY_URL, ROOM_DAYLIGHT_URL, ROOM_NIGHT_URL, ROOM_TABLE_URL, ROOM_WHALE_URL,
} from './team-room-art.ts'
import { useTeamRoomSeats } from './team-room-seats.ts'
import { NS, teamMemberLabel, type TeamKey } from './locales.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './TeamAction.module.css'

const TOPOLOGY_PREF_KEY = 'dsh.client.agent-team.topology'
const MOTION_PREF_KEY = 'dsh.client.agent-team.reduceMotion'
const THEME_PREF_KEY = 'dsh.client.agent-team.roomTheme'
const roomThemes = { coastal: ROOM_COASTAL_EMPTY_URL, daylight: ROOM_DAYLIGHT_URL, night: ROOM_NIGHT_URL }
type RoomTheme = keyof typeof roomThemes

function resetRoomPointer(stage: HTMLDivElement): void {
  stage.style.removeProperty('--room-pointer-x')
  stage.style.removeProperty('--room-pointer-y')
}
const themes = Object.keys(roomThemes) as RoomTheme[]

function isRoomTheme(value: unknown): value is RoomTheme {
  return value === 'coastal' || value === 'daylight' || value === 'night'
}

function readRoomTheme(): RoomTheme {
  try {
    const value = localStorage.getItem(THEME_PREF_KEY)
    if (isRoomTheme(value)) return value
  } catch (error) {
    // Locked-down embeds may prevent access to local preferences.
    void error
  }
  return 'coastal'
}

function readTopologyPref(): boolean {
  try {
    const raw = sessionStorage.getItem(TOPOLOGY_PREF_KEY)
    if (raw === '0') return false
    if (raw === '1') return true
  } catch {
    /* sessionStorage may be unavailable in locked-down embeds */
  }
  return true
}

function writeTopologyPref(enabled: boolean): void {
  try {
    sessionStorage.setItem(TOPOLOGY_PREF_KEY, enabled ? '1' : '0')
  } catch {
    /* ignore quota / privacy mode */
  }
}

function readReduceMotion(): boolean {
  try {
    return localStorage.getItem(MOTION_PREF_KEY) === '1'
  } catch {
    return false
  }
}

function writeReduceMotion(enabled: boolean): void {
  try {
    localStorage.setItem(MOTION_PREF_KEY, enabled ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function memberStatusKey(status: TeamRoomMember<string>['status']): TeamKey {
  switch (status) {
    case 'running': return 'memberStatus.running'
    case 'inactive': return 'memberStatus.inactive'
    case 'provisioning': return 'memberStatus.provisioning'
    case 'failed': return 'memberStatus.failed'
    case 'unprovisioned': return 'memberStatus.unprovisioned'
    case 'unobserved': return 'memberStatus.unobserved'
  }
}

function statusDot(status: TeamRoomMember<string>['status']): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  switch (status) {
    case 'running': return 'ongoing'
    case 'provisioning': return 'warning'
    case 'failed': return 'error'
    case 'inactive':
    case 'unprovisioned':
    case 'unobserved':
      return 'idle'
  }
}

/** One real runtime member or saved roster entry; its owner supplies the durable rendering identity. */
export interface TeamRoomMember<Id extends string> extends Pick<TeamRosterMember, 'name' | 'role' | 'institutionSeat' | 'description' | 'model' | 'appearance' | 'nextRoute' | 'lastActualRoute' | 'execution' | 'result'> {
  readonly id: Id
  readonly status: TeamRosterMember['status'] | 'unprovisioned' | 'unobserved'
}

/** Read-only room data; planned seats carry no fabricated Session identity or execution state. */
export interface TeamRoomView<Id extends string> {
  readonly key?: Id
  readonly members: readonly TeamRoomMember<Id>[]
  readonly tasks: readonly TeamTaskView[]
  readonly interactions: readonly TeamInteractionEdge[]
}

/** Locale-backed labels used by the topology strip. */
export interface TeamTopologyCopy {
  title: string
  settledTitle: string
  settledHint: string
  hint: string
  show: string
  hide: string
  empty: string
  edgeMessage: string
  edgeTask: string
  motionReduce: string
  motionFull: string
  memberStatus: (key: TeamKey) => string
  memberLabel?: (member: TeamRoomMember<string>) => string
  nextRoute: string
  lastActualRoute: string
  unknownRoute: string
  leadRole: string
  workerRole: string
  activityTitle: string
  progress: (done: number, total: number) => string
  themeTitle: string
  themeLabel: (theme: RoomTheme) => string
  details: string
  tasks: string
  noTasks: string
}

export interface TeamTopologyProps<Id extends string = string> {
  view: TeamRoomView<Id>
  copy: TeamTopologyCopy
  /** Incremented when the Team panel opens so the map is revealed and scrolled into view. */
  revealKey?: number
  /** Shared seat order when a roster is rendered beside this room. */
  seatIds?: readonly string[]
}

/**
 * Display observed members or saved seats without starting sessions or fetching Host state.
 * Seats retain their member IDs across refreshes and panel reopening in the same browser session.
 * Mount only while the Team panel is open; no second Host API or background polling.
 * @param props - Read-only room data, locale-owned labels and optional reveal request.
 * @returns Themed roster, selected member details, task progress, and recent handoffs.
 */
export function TeamTopology<Id extends string>({ view, copy, revealKey = 0, seatIds: sharedSeats }: TeamTopologyProps<Id>) {
  const memberLabel = (member: TeamRoomMember<Id>): string => copy.memberLabel?.(member) ?? member.name
  const [theme, setTheme] = useState(readRoomTheme)
  const [selection, setSelection] = useState<{ teamKey: string; memberId: Id; focused: boolean }>()
  const detailId = useId()
  const coastalFrame = useRef<HTMLDivElement>(null)
  const [enabled, setEnabled] = useState(readTopologyPref)
  const [reduceMotion, setReduceMotion] = useState(readReduceMotion)
  const [recentCompletions, setRecentCompletions] = useState<ReadonlySet<string>>(() => new Set())
  const previousTasks = useRef({ teamKey: '', rows: new Map<string, TeamTaskView>() })
  const completionTimer = useRef<number | undefined>(undefined)
  const [flashIds, setFlashIds] = useState<ReadonlySet<string>>(() => new Set())
  const prevEdges = useRef<ReadonlySet<string>>(new Set(view.interactions.map(edge => edge.id)))
  const flashTimer = useRef<number | undefined>(undefined)
  const markerId = useId().replaceAll(':', '')

  useEffect(() => {
    if (revealKey === 0) return
    setEnabled(true)
    writeTopologyPref(true)
  }, [revealKey])

  useEffect(() => () => { window.clearTimeout(flashTimer.current) }, [])

  useEffect(() => {
    const nextEdgeIds = new Set(view.interactions.map(edge => edge.id))
    const appeared = [...nextEdgeIds].filter(id => !prevEdges.current.has(id))
    prevEdges.current = nextEdgeIds
    if (reduceMotion) {
      window.clearTimeout(flashTimer.current)
      setFlashIds(new Set())
      return
    }
    if (appeared.length === 0) return
    window.clearTimeout(flashTimer.current)
    setFlashIds(new Set(appeared))
    flashTimer.current = window.setTimeout(() => { setFlashIds(new Set()) }, 2600)
  }, [view.interactions, reduceMotion])

  const toggle = (): void => {
    setEnabled((current) => {
      const next = !current
      writeTopologyPref(next)
      return next
    })
  }

  const toggleMotion = (): void => {
    setReduceMotion((current) => {
      const next = !current
      writeReduceMotion(next)
      return next
    })
  }

  const selectTheme = (value: string): void => {
    if (!isRoomTheme(value)) return
    setTheme(value)
    try {
      localStorage.setItem(THEME_PREF_KEY, value)
    } catch (error) {
      // Keep the current theme for this render when persistence is unavailable.
      void error
    }
  }

  const teamKey = view.key ?? view.members.find(member => member.role === 'lead')?.id ?? view.members[0]?.id ?? ''
  useEffect(() => () => { window.clearTimeout(completionTimer.current) }, [])
  useEffect(() => {
    const previous = previousTasks.current
    previousTasks.current = { teamKey, rows: new Map(view.tasks.map(task => [task.id, task])) }
    if (previous.teamKey !== teamKey || reduceMotion || !enabled || theme !== 'coastal') {
      window.clearTimeout(completionTimer.current)
      setRecentCompletions(current => current.size === 0 ? current : new Set())
      return
    }
    const finished = view.tasks.flatMap((task) => {
      const prior = previous.rows.get(task.id)
      return task.ownerName !== undefined && task.status === 'completed'
        && (prior?.status === 'pending' || prior?.status === 'in_progress') ? [task.ownerName] : []
    })
    if (finished.length === 0) return
    window.clearTimeout(completionTimer.current)
    setRecentCompletions(new Set(finished))
    completionTimer.current = window.setTimeout(() => { setRecentCompletions(new Set()) }, 2200)
  }, [enabled, reduceMotion, teamKey, theme, view.tasks])

  const ownSeats = useTeamRoomSeats(sharedSeats === undefined ? view : null)
  const seatIds = sharedSeats ?? ownSeats
  const membersById = new Map<string, TeamRoomMember<Id>>(view.members.map(member => [member.id, member]))
  const mainTable = Math.floor(seatIds.findIndex(id => membersById.has(id)) / 5)
  const seats = seatIds.flatMap((id, slot) => {
    const member = membersById.get(id)
    const table = Math.floor(slot / 5)
    return member === undefined ? [] : [{ member, slot, table, ...seatPosition(slot, table === mainTable) }]
  })
  const tables = [...new Set(seats.map(seat => seat.table))]
  const stageHeight = 750 * Math.max(1, tables.length)
  const stageY = (table: number, y: number): number => (tables.indexOf(table) + y) * 750
  const positions = new Map(seats.map(seat => [seat.member.name, {
    x: seat.x * 1000, y: stageY(seat.table, seat.y + (seat.member.role === 'lead' ? 0.025 : 0.09)),
  }]))
  const selected = (selection?.teamKey === teamKey ? membersById.get(selection.memberId) : undefined)
    ?? seats[0]?.member
  const selectedSeat = seats.find(seat => seat.member.id === selected?.id)
  const selectedSlot = selectedSeat?.slot ?? 0
  const focusedSeat = selection?.teamKey === teamKey && selection.focused
    && selectedSeat?.member.id === selection.memberId && selectedSeat.table === tables[0]
    ? selectedSeat : undefined
  const coastalDepth = theme === 'coastal' && !reduceMotion

  const moveRoomPointer = (event: PointerEvent<HTMLDivElement>): void => {
    const frame = coastalFrame.current
    if (frame === null || event.pointerType === 'touch') return
    const { left, top, width, height } = frame.getBoundingClientRect()
    const x = (event.clientX - left) / width
    const y = (event.clientY - top) / height
    const stage = event.currentTarget
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
      stage.style.setProperty('--room-pointer-x', String(x * 2 - 1))
      stage.style.setProperty('--room-pointer-y', String(y * 2 - 1))
    } else {
      resetRoomPointer(stage)
    }
  }
  const recentInteractions = view.interactions.filter(edge => positions.has(edge.from) && positions.has(edge.to)).slice(-3)

  const tasks = view.tasks.filter(task => task.status !== 'deleted')
  const selectedTasks = tasks.filter(task => task.ownerName === selected?.name && task.status !== 'completed')
  const processing = new Set(tasks.filter(task => task.status === 'in_progress').map(task => task.ownerName))
  const finished = new Set(tasks.filter(task => task.status === 'completed').map(task => task.ownerName))
  const completed = tasks.filter(task => task.status === 'completed').length
  const settled = tasks.length > 0 && completed === tasks.length && view.members.length > 0
    && view.members.every(member => member.status === 'inactive')

  return (
    <section className={css.topology} aria-label={copy.title} data-reduce-motion={reduceMotion}>
      <div className={css.topologyHeader}>
        <h3>{copy.title}</h3>
        <button type="button" className={css.smallButton} onClick={toggleMotion} aria-pressed={reduceMotion}>
          {reduceMotion ? copy.motionFull : copy.motionReduce}
        </button>
        <button type="button" className={css.smallButton} onClick={toggle}>
          {enabled ? copy.hide : copy.show}
        </button>
      </div>
      {!enabled ? null : (
        <>
          <div className={css.roomToolbar}>
            <p className={css.topologyHint}>{copy.hint}</p>
            <label className={css.roomTheme}>{copy.themeTitle}
              <select value={theme} onChange={(event) => { selectTheme(event.target.value) }}>
                {themes.map(value => <option key={value} value={value}>{copy.themeLabel(value)}</option>)}
              </select>
            </label>
          </div>
          {seats.length === 0 ? (
            <p className={css.topologyEmpty}>{copy.empty}</p>
          ) : (
            <div className={css.topologyCanvas} data-room-theme={theme}>
              <div className={css.roomLayout}>
                <div className={css.topologyScene} data-team-room style={{ aspectRatio: 1000 / stageHeight }}
                  data-room-depth={coastalDepth ? 'coastal' : undefined}
                  onPointerMove={coastalDepth ? moveRoomPointer : undefined}
                  onPointerLeave={(event) => { resetRoomPointer(event.currentTarget) }}
                >
                  {tables.map((table, index) => (
                    <div key={table} className={css.roomEnvironment}
                      ref={index === 0 ? coastalFrame : null}
                      style={{ top: `${index * 750 / stageHeight * 100}%`, height: `${750 / stageHeight * 100}%` }}
                      aria-hidden="true">
                      <div className={css.roomScenery}
                        data-room-scenery={index === 0 ? 'main' : undefined}
                        data-room-focused={index === 0 && focusedSeat !== undefined ? '' : undefined}
                        style={index === 0 && focusedSeat !== undefined
                          ? { transformOrigin: `${focusedSeat.x * 100}% ${focusedSeat.y * 100}%` }
                          : undefined}
                      >
                        <img className={css.roomBackground} data-room-table={table}
                          src={index === 0 ? roomThemes[theme] : ROOM_BACKGROUND_URL} alt="" />
                        {index === 0 && theme === 'coastal' && <img src={ROOM_WHALE_URL} className={css.roomMascot} alt="" />}
                        {index > 0 && <img className={css.roomTable} src={ROOM_TABLE_URL} alt="" />}
                      </div>
                    </div>
                  ))}
                  <svg className={css.topologySvg} viewBox={`0 0 1000 ${stageHeight}`} preserveAspectRatio="none" aria-hidden>
                    <defs>
                      <marker id={`${markerId}-message`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                        <path d="M 0 0 L 8 4 L 0 8 Z" className={css.topologyMessageArrow} />
                      </marker>
                      <marker id={`${markerId}-task`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                        <path d="M 0 0 L 8 4 L 0 8 Z" className={css.topologyTaskArrow} />
                      </marker>
                    </defs>
                    {recentInteractions.map((edge, lane) => renderEdge(edge, positions, flashIds.has(edge.id), lane, markerId))}
                  </svg>
                  {seats.map(({ member, slot, table, x, y }) => {
                    const label = memberLabel(member)
                    const completing = recentCompletions.has(member.name) && finished.has(member.name)
                    const active = member.status === 'running' || (member.status === 'inactive' && processing.has(member.name))
                    const roomStatus = completing ? 'completed' : active ? 'working' : finished.has(member.name) ? 'completed' : undefined
                    return (
                      <button
                        key={member.id}
                        type="button"
                        className={`${css.topologyNode}${member.status === 'running' ? ` ${css.topologyNodeActive}` : ''}`}
                        data-room-seat
                        data-member-id={member.id}
                        data-seat-index={slot}
                        data-seat-position={slot % 5}
                        data-room-plane={table === tables[0] ? (slot % 5 >= 3 ? 'front' : 'back') : undefined}
                        data-room-focused={member.id === focusedSeat?.member.id ? '' : undefined}
                        data-status={member.status}
                        data-role={member.role}
                        aria-pressed={member.id === selected?.id}
                        aria-controls={detailId}
                        aria-label={`${label} · ${copy.memberStatus(memberStatusKey(member.status))}`}
                        aria-description={theme === 'coastal' && roomStatus !== undefined
                          ? copy.memberStatus(roomStatus === 'working' ? 'roomWorkInProgress' : 'roomTaskCompleted') : undefined}
                        style={{ left: `${x * 100}%`, top: `${stageY(table, y) / stageHeight * 100}%` }}
                        onClick={() => {
                          setSelection(current => ({
                            teamKey,
                            memberId: member.id,
                            focused: coastalDepth && !(current?.teamKey === teamKey && current.memberId === member.id && current.focused),
                          }))
                        }}
                      >
                        <TeamAvatar member={member} slot={slot} seated
                          towardTable={table === mainTable} />
                        {theme === 'coastal' && roomStatus !== undefined && (
                          <span aria-hidden="true" className={css.roomActivity} data-room-activity={roomStatus}
                            data-room-recent={completing && roomStatus === 'completed' ? '' : undefined}>
                            {roomStatus === 'completed' ? <IconCheckOutlineRegular size={13} /> : <StateDot state="ongoing" />}
                          </span>
                        )}
                        <span className={css.roomNameplate} title={label}>
                          <StateDot state={statusDot(member.status)} />
                          <span>{label}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
                {selected !== undefined && (
                  <aside id={detailId} className={css.roomDetails} aria-label={copy.details} data-room-details>
                    <header className={css.roomDetailsHeader}>
                      <TeamAvatar member={selected} slot={selectedSlot} />
                      <div>
                        <strong>{memberLabel(selected)}</strong>
                        {memberLabel(selected) !== copy.leadRole && (
                          <small>{selected.role === 'lead' ? copy.leadRole : copy.workerRole}</small>
                        )}
                        <span className={css.topologyMemberState}>{copy.memberStatus(memberStatusKey(selected.status))}</span>
                      </div>
                    </header>
                    {selected.description !== undefined && <p>{selected.description}</p>}
                    {selected.nextRoute !== undefined || selected.lastActualRoute !== undefined ? (
                      <>
                        <small>
                          {copy.nextRoute}: {selected.nextRoute === undefined
                            ? copy.unknownRoute
                            : `${selected.nextRoute.provider}/${selected.nextRoute.model}`}
                        </small>
                        <small>
                          {copy.lastActualRoute}: {selected.lastActualRoute === undefined
                            ? copy.unknownRoute
                            : `${selected.lastActualRoute.provider}/${selected.lastActualRoute.model}`}
                        </small>
                      </>
                    ) : selected.model === undefined ? null : <small>{selected.model}</small>}
                    {selected.execution?.error !== undefined && (
                      <small className={css.diagnostic}>
                        {selected.execution.error.status !== undefined ? `${selected.execution.error.status} ` : ''}
                        {selected.execution.error.code ? `${selected.execution.error.code}: ` : ''}
                        {selected.execution.error.message}
                      </small>
                    )}
                    <div className={css.roomMemberTasks}>
                      <strong>{copy.tasks}</strong>
                      {selectedTasks.length === 0
                        ? <small>{copy.noTasks}</small>
                        : <ul>{selectedTasks.map(task => <li key={task.id}>{task.subject}</li>)}</ul>}
                    </div>
                  </aside>
                )}
              </div>
              {tasks.length > 0 && (
                <div className={css.topologyProgress}>
                  <span>{copy.progress(completed, tasks.length)}</span>
                  <progress max={tasks.length} value={completed} aria-label={copy.progress(completed, tasks.length)} />
                </div>
              )}
              {recentInteractions.length > 0 && (
                <div className={css.topologyFeed} aria-label={copy.activityTitle}>
                  <span className={css.topologyFeedTitle}>{copy.activityTitle}</span>
                  {recentInteractions.map((edge) => {
                    const source = view.members.find(member => member.name === edge.from)
                    const target = view.members.find(member => member.name === edge.to)
                    return (
                      <div key={edge.id} className={flashIds.has(edge.id) ? css.topologyFeedActive : undefined}>
                        <span className={css.topologyFeedPair}>
                          {source !== undefined && <TeamAvatar member={source} slot={seatIds.indexOf(source.id)} />}
                          <span>{source === undefined ? edge.from : memberLabel(source)}</span><span aria-hidden>→</span>
                          {target !== undefined && <TeamAvatar member={target} slot={seatIds.indexOf(target.id)} />}
                          <span>{target === undefined ? edge.to : memberLabel(target)}</span>
                        </span>
                        <span>{edge.kind === 'message' ? copy.edgeMessage : copy.edgeTask}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {settled && <div className={css.teamSettled}>
        <StateDot state="done" appearance="step" size={24} />
        <span className={css.teamSettledText}><strong>{copy.settledTitle}</strong><small>{copy.settledHint}</small></span>
        <span className={css.teamSettledCount}>{completed} / {tasks.length}</span>
      </div>}
    </section>
  )
}

function renderEdge(
  edge: TeamInteractionEdge,
  positions: ReadonlyMap<string, { x: number; y: number }>,
  flash: boolean,
  lane: number,
  markerId: string,
): ReactNode {
  const from = positions.get(edge.from)
  const to = positions.get(edge.to)
  if (from === undefined || to === undefined) return null
  const bend = Math.max(from.y, to.y) + 45 + lane * 16
  const path = `M ${from.x} ${from.y} C ${from.x} ${bend} ${to.x} ${bend} ${to.x} ${to.y}`
  return (
    <g key={edge.id} className={flash ? css.topologyEdgeFlash : undefined} data-edge-kind={edge.kind}>
      <path
        d={path}
        markerEnd={`url(#${markerId}-${edge.kind === 'message' ? 'message' : 'task'})`}
        className={edge.kind === 'message' ? css.topologyEdgeMessage : css.topologyEdgeTask}
      />
      {flash && edge.kind === 'message' && (
        <circle r={5.5} className={css.topologyDot}>
          <animateMotion dur="1.25s" repeatCount="2" path={path} />
        </circle>
      )}
    </g>
  )
}

/** Each additional group gets its own table rather than shrinking portraits and text. */
function seatPosition(slot: number, atMainTable: boolean): { x: number; y: number } {
  const position = slot % 5
  if (position === 0) return atMainTable ? { x: 0.435, y: 0.40 } : { x: 0.54, y: 0.42 }
  const left = position % 2 === 1
  if (atMainTable && position <= 2) return left ? { x: 0.14, y: 0.62 } : { x: 0.895, y: 0.43 }
  return position <= 2 ? { x: left ? 0.23 : 0.79, y: left ? 0.59 : 0.48 }
    : { x: left ? 0.38 : 0.68, y: 0.79 }
}

/**
 * Bind the shared room's copy to the Agent Teams dictionary for any entry point.
 * @param t - Locale-owned Agent Teams translator.
 * @returns Labels and formatters consumed by the room renderer.
 */
export function teamRoomCopy(t: PropsLocale<typeof NS>['t']): TeamTopologyCopy {
  return {
    title: t('topology'), settledTitle: t('teamCompletedTitle'), settledHint: t('teamIdleHint'),
    hint: t('topologyHint'), show: t('topologyShow'), hide: t('topologyHide'), empty: t('topologyEmpty'),
    edgeMessage: t('topologyEdgeMessage'), edgeTask: t('topologyEdgeTask'),
    motionReduce: t('motionReduce'), motionFull: t('motionFull'), memberStatus: key => t(key),
    memberLabel: member => teamMemberLabel(member, t),
    nextRoute: t('squadNextRoute'), lastActualRoute: t('squadActualRoute'), unknownRoute: t('squadRouteUnknown'),
    leadRole: t('topologyLead'), workerRole: t('topologyWorker'), activityTitle: t('topologyActivity'),
    themeTitle: t('roomTheme'), themeLabel: theme => t(theme === 'coastal' ? 'roomCoastal' : theme === 'daylight' ? 'roomDaylight' : 'roomNight'),
    details: t('roomMemberDetails'), tasks: t('roomMemberTasks'), noTasks: t('roomMemberNoTasks'),
    progress: (done, total) => t('topologyProgress', { done, total }),
  }
}

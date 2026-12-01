/**
 * Hero row of the institution-standing squads below the capability strip.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  EnsureInstitutionSquadResult,
  InstitutionSeatView,
  InstitutionSquadId,
  InstitutionSquadRosterMember,
  InstitutionSquadView,
  OpenInstitutionSquadRequest,
  OpenInstitutionSquadResult,
  StartInstitutionTaskRequest,
  TeamRouteInfo,
  UpdateInstitutionSeatRequest,
} from '@deepseek-ai/dsh-experimental-agent-team/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { TeamAvatar } from './TeamAvatar.tsx'
import { resolveTeamRoomSeats } from './team-room-seats.ts'
import { NS, teamMemberLabel, type TeamKey } from './locales.ts'
import css from './InstitutionSquads.module.css'

/** Versioned `localStorage` key storing whether the standing-squads row is collapsed. */
export const SQUADS_FOLDED_KEY = 'dsh.agent-team.squads-folded.v1'

/** Minimal storage face needed to persist the squads fold preference. */
export type SquadFoldStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Generated Remote result consumed by the squad row. */
export type InstitutionRemoteResult<T> = RemoteResult<T>

/** Business actions injected by the browser plugin. */
export interface InstitutionSquadsInjected {
  list: (workspaceId?: WorkspaceId) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
  startTask: (request: StartInstitutionTaskRequest) => Promise<InstitutionRemoteResult<EnsureInstitutionSquadResult>>
  openSquad?: (request: OpenInstitutionSquadRequest) => Promise<InstitutionRemoteResult<OpenInstitutionSquadResult>>
  updateSeat: (request: UpdateInstitutionSeatRequest) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
  models: () => Promise<InstitutionRemoteResult<ModelCatalog>>
  openSession: (sessionId: SessionId) => void
  /** Optional storage override for deterministic fold-state testing. */
  storage?: SquadFoldStorage | undefined
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Cards contributed to the hero agent-team section. */
    'conversation.hero.agentTeam.card': {
      kind: 'list'
      scope: 'root'
    }
  }
}

/** Full props of the Hero institution-squad row. */
export type InstitutionSquadsProps =
  PropsRuntime<'conversation.hero.agentTeam'>
  & InstitutionSquadsInjected
  & PropsLocale<typeof NS>
  & Partial<PropsRenderSlots<'conversation.hero.agentTeam.card'>>

function defaultFoldStorage(): SquadFoldStorage | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage
  } catch (error: unknown) {
    // Accessing window.localStorage can throw under strict browser privacy policies.
    void error
    return undefined
  }
}

/**
 * Read and validate the persisted standing-squads fold preference.
 * Only `'1'` collapses the row; absent, `'0'`, or malformed values stay expanded.
 * @param storage - optional `Storage` handle (defaults to `window.localStorage`).
 * @returns `true` when folded, otherwise `false`.
 */
export function readSquadsFolded(storage?: SquadFoldStorage): boolean {
  const target = storage ?? defaultFoldStorage()
  if (target === undefined) return false
  try {
    return target.getItem(SQUADS_FOLDED_KEY) === '1'
  } catch (error: unknown) {
    // Denied preference storage falls back to expanded by default.
    void error
    return false
  }
}

/**
 * Persist the standing-squads fold preference to browser storage.
 * @param folded - whether the squads cards grid is collapsed.
 * @param storage - optional `Storage` handle.
 */
export function writeSquadsFolded(folded: boolean, storage?: SquadFoldStorage): void {
  const target = storage ?? defaultFoldStorage()
  if (target === undefined) return
  try {
    target.setItem(SQUADS_FOLDED_KEY, folded ? '1' : '0')
  } catch (error: unknown) {
    // Keep the current window usable when storage quota or privacy mode refuses writes.
    void error
  }
}

/**
 * First grapheme of a squad name for the letter avatar.
 * @param displayName - localized squad title.
 * @returns one grapheme, or `?` when the name is empty.
 */
export function squadInitial(displayName: string): string {
  const trimmed = displayName.trim()
  if (trimmed === '') return '?'
  /* v8 ignore start -- Node 22 and jsdom ship Intl.Segmenter */
  if (typeof Intl === 'undefined' || !('Segmenter' in Intl)) {
    return trimmed.charAt(0)
  }
  /* v8 ignore stop */
  const first = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(trimmed)][0]
  /* v8 ignore next -- Segmenter yields a grapheme for every non-empty string */
  return first?.segment ?? '?'
}

function squadTitleKey(id: InstitutionSquadId): TeamKey {
  switch (id) {
    case 'document': return 'squad.document'
    case 'case': return 'squad.case'
    case 'comms': return 'squad.comms'
  }
}

function seatTitleKey(name: string): TeamKey {
  return `seat.${name}` as TeamKey
}

function seatSelectValue(seat: InstitutionSeatView): string {
  if (seat.mode === 'follow_coordinator') return ''
  if (seat.provider !== undefined && seat.model !== undefined) {
    return `${seat.provider}:${seat.model}`
  }
  return ''
}

function formatRouteText(route: TeamRouteInfo | undefined, unknownText: string): string {
  if (route === undefined) return unknownText
  const effort = route.reasoningEffort !== undefined && route.reasoningEffort !== ''
    ? ` (${route.reasoningEffort})`
    : ''
  return `${route.provider} / ${route.model}${effort}`
}

/**
 * Parse a seat `<select>` value into an optional provider/model route.
 * @param value - `provider:model`, a bare model id, or empty to follow the Lead.
 * @returns fields to send on `updateInstitutionSeat`.
 */
export function parseRoute(value: string): { provider?: string; model?: string } {
  if (value === '') return {}
  const cut = value.indexOf(':')
  if (cut <= 0) return { model: value }
  return { provider: value.slice(0, cut), model: value.slice(cut + 1) }
}

function failureText(error: { readonly message: string; readonly code: string }): string {
  return `${error.message} (${error.code})`
}

interface SquadPortraitEntry {
  readonly key: string
  readonly seatName: string
  readonly title: string
  readonly slot: number
  readonly member: Pick<InstitutionSquadRosterMember, 'id' | 'role' | 'appearance'>
}

function resolveSquadPortraits(
  row: InstitutionSquadView,
  t: InstitutionSquadsProps['t'],
): readonly SquadPortraitEntry[] {
  const active = row.activeRoster
  if (active !== undefined) {
    const activeTeammates = active.filter(member => member.role === 'teammate')
    if (activeTeammates.length === 0) return []
    const hasLead = active.some(member => member.role === 'lead')
    const roomMembers: readonly { readonly id: string; readonly role: 'lead' | 'teammate' }[] = hasLead
      ? active
      : [{ id: row.leadSessionId ?? `${row.id}:lead`, role: 'lead' }, ...active]
    const teamKey = row.leadSessionId ?? row.adoptedTeamId ?? row.id
    const seatIds = resolveTeamRoomSeats({ key: teamKey, members: roomMembers })
    const byId = new Map(activeTeammates.map(member => [member.id, member]))
    return seatIds.flatMap((id, slot) => {
      const member = byId.get(id)
      if (member === undefined) return []
      return [{
        key: member.id,
        seatName: member.name,
        title: teamMemberLabel(member, t),
        slot,
        member,
      }]
    })
  }
  return row.seats.map((seat, seatIndex) => ({
    key: seat.name,
    seatName: seat.name,
    title: t(seatTitleKey(seat.name)),
    slot: seatIndex + 1,
    member: { id: `${row.id}:${seat.name}`, role: 'teammate' as const },
  }))
}

/**
 * Render the institution standing squads below the Hero capability strip with
 * persisted fold state, seat-ordered character portraits, and live room entry.
 * @param props - locale, remotes, optional storage, and the Hero workspace id.
 * @returns the standing-squads section.
 */
export function InstitutionSquads({
  t, workspaceId, sessionId, list, startTask, openSquad, updateSeat, models, openSession, storage, renderSlot,
}: InstitutionSquadsProps) {
  const cardsId = useId()
  const [rows, setRows] = useState<InstitutionSquadView[]>([])
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<{ squadId: InstitutionSquadId; action: 'dispatch' | 'enter' } | null>(null)
  const [resettingSquad, setResettingSquad] = useState<InstitutionSquadId | null>(null)
  const [openSeats, setOpenSeats] = useState<InstitutionSquadId | null>(null)
  const [folded, setFolded] = useState<boolean>(() => readSquadsFolded(storage))
  const foldedRef = useRef<boolean>(folded)
  foldedRef.current = folded
  const busyRef = useRef(false)

  useEffect(() => {
    const next = readSquadsFolded(storage)
    foldedRef.current = next
    setFolded(next)
  }, [storage])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = (event: StorageEvent): void => {
      if (event.key === SQUADS_FOLDED_KEY || event.key === null) {
        const next = readSquadsFolded(storage)
        foldedRef.current = next
        setFolded(next)
      }
    }
    window.addEventListener('storage', sync)
    return () => { window.removeEventListener('storage', sync) }
  }, [storage])

  const reload = useCallback(async () => {
    const [listed, modelResult] = await Promise.all([list(workspaceId), models()])
    if (!listed.ok) {
      setError(failureText(listed.error))
      return
    }
    setRows(listed.value)
    setError(null)
    if (modelResult.ok) setCatalog(modelResult.value)
  }, [list, models, workspaceId])

  useEffect(() => {
    void reload()
  }, [reload])

  const toggleFolded = (): void => {
    const next = !foldedRef.current
    foldedRef.current = next
    setFolded(next)
    writeSquadsFolded(next, storage)
  }

  const dispatch = async (row: InstitutionSquadView): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy({ squadId: row.id, action: 'dispatch' })
    setError(null)
    try {
      const started = await startTask({
        squadId: row.id,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(sessionId === undefined ? {} : { sourceSessionId: sessionId }),
      })
      if (!started.ok) {
        setError(failureText(started.error))
        if (
          started.error.message.includes('TEAM_ROUTE_UNAVAILABLE')
          || started.error.message.includes('Unavailable seat route')
        ) {
          setOpenSeats(row.id)
        }
        return
      }
      openSession(started.value.sessionId)
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      if (message.includes('TEAM_ROUTE_UNAVAILABLE') || message.includes('Unavailable seat route')) {
        setOpenSeats(row.id)
      }
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const enterRoom = async (row: InstitutionSquadView): Promise<void> => {
    if (busyRef.current || openSquad === undefined) return
    busyRef.current = true
    setBusy({ squadId: row.id, action: 'enter' })
    setError(null)
    try {
      const opened = await openSquad({
        squadId: row.id,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      })
      if (!opened.ok) {
        setError(failureText(opened.error))
        return
      }
      openSession(opened.value.sessionId)
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const changeSeat = async (
    squadId: InstitutionSquadId,
    name: string,
    value: string,
  ): Promise<void> => {
    const route = parseRoute(value)
    const result = await updateSeat({
      squadId,
      name,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...value === '' ? { mode: 'follow_coordinator' as const } : {},
      ...route.provider === undefined ? {} : { provider: route.provider },
      ...route.model === undefined ? {} : { model: route.model },
    })
    if (!result.ok) {
      setError(failureText(result.error))
      return
    }
    setError(null)
    setRows(result.value)
  }

  const resetSquadToFollow = async (row: InstitutionSquadView): Promise<void> => {
    if (resettingSquad !== null || busyRef.current) return
    const targets = row.seats.filter(seat => seatSelectValue(seat) !== '' || seat.legacyRouteOverride === true)
    if (targets.length === 0) return
    setResettingSquad(row.id)
    setError(null)
    let latestRows: InstitutionSquadView[] | null = null
    try {
      for (const seat of targets) {
        const result = await updateSeat({
          squadId: row.id,
          name: seat.name,
          mode: 'follow_coordinator',
          ...(workspaceId === undefined ? {} : { workspaceId }),
        })
        if (!result.ok) {
          if (latestRows !== null) setRows(latestRows)
          setError(failureText(result.error))
          return
        }
        latestRows = result.value
      }
      if (latestRows !== null) setRows(latestRows)
    } catch (caught: unknown) {
      if (latestRows !== null) setRows(latestRows)
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setResettingSquad(null)
    }
  }

  const headingText = rows.length > 0
    ? t('squadsTitleCount').replace('{count}', String(rows.length))
    : t('squadsTitle')

  return (
    <section
      className={css.row}
      aria-label={t('squadsTitle')}
      data-squads-folded={folded ? 'true' : 'false'}
    >
      <div className={css.heading}>
        <div className={css.headingBar}>
          <h2 className={css.title}>{headingText}</h2>
          <button
            type="button"
            className={css.foldToggle}
            aria-expanded={!folded}
            aria-controls={cardsId}
            data-squads-fold-toggle=""
            onClick={toggleFolded}
          >
            {folded ? t('squadsExpand') : t('squadsFold')}
          </button>
        </div>
        {!folded && <p className={css.hint}>{t('squadsHint')}</p>}
      </div>
      {error !== null && <p className={css.error} role="alert">{error}</p>}
      {!folded && (
        <div id={cardsId} className={css.cards}>
          {rows.map((row) => {
            const title = t(squadTitleKey(row.id))
            const expanded = openSeats === row.id
            const dispatching = busy?.squadId === row.id && busy.action === 'dispatch'
            const entering = busy?.squadId === row.id && busy.action === 'enter'
            const canEnterRoom = openSquad !== undefined && (row.established || row.leadSessionId !== undefined)
            const catalogOptionKeys = new Set(
              (catalog?.groups ?? []).flatMap(group => group.models.map(model => `${group.id}:${model.id}`)),
            )
            const portraits = resolveSquadPortraits(row, t)
            return (
              <article key={row.id} className={css.card} data-squad-card={row.id}>
                <button
                  type="button"
                  className={css.identity}
                  aria-label={title}
                  disabled={busy !== null}
                  onClick={() => { void dispatch(row) }}
                >
                  <span className={css.identityText}>
                    <span className={css.name}>{title}</span>
                    <span className={css.meta}>
                      <span>{t('squadSeatCount').replace('{count}', String(portraits.length))}</span>
                    </span>
                  </span>
                </button>
                {portraits.length > 0 && (
                  <div className={css.seatAvatars} data-squad-roster={row.id}>
                    {portraits.map(entry => (
                      <span
                        key={entry.key}
                        className={css.seatAvatarWrap}
                        title={entry.title}
                        data-squad-seat={entry.seatName}
                      >
                        <TeamAvatar
                          member={entry.member}
                          slot={entry.slot}
                          className={css.seatAvatar}
                        />
                      </span>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  className={css.toggle}
                  aria-expanded={expanded}
                  onClick={() => {
                    setOpenSeats(current => current === row.id ? null : row.id)
                  }}
                >
                  {t('squadSeats')}
                </button>
                {expanded && (() => {
                  const overriddenSeats = row.seats.filter(seat =>
                    seatSelectValue(seat) !== '' || seat.legacyRouteOverride === true)
                  const hasLegacy = row.seats.some(seat => seat.legacyRouteOverride === true)
                  const hasUnavailable = row.seats.some(seat => (
                    seat.mode !== 'follow_coordinator'
                    && seat.provider !== undefined
                    && seat.model !== undefined
                    && !catalogOptionKeys.has(`${seat.provider}:${seat.model}`)
                  ))
                  const recoveryHint = hasUnavailable
                    ? t('squadUnavailableHint')
                    : hasLegacy
                      ? t('squadLegacyRouteHint')
                      : null
                  return (
                    <>
                      {overriddenSeats.length > 0 && (
                        <div className={css.seatRecoveryBar} data-squad-recovery={row.id}>
                          {recoveryHint !== null && <p className={css.hint}>{recoveryHint}</p>}
                          <button
                            type="button"
                            className={css.resetAll}
                            data-squad-reset-follow={row.id}
                            disabled={busy !== null || resettingSquad !== null}
                            onClick={() => { void resetSquadToFollow(row) }}
                          >
                            {resettingSquad === row.id ? t('squadResetting') : t('squadResetAllFollow')}
                          </button>
                        </div>
                      )}
                      <ul className={css.seats}>
                        {row.seats.map((seat) => {
                          const currentVal = seatSelectValue(seat)
                          const hasSavedRoute = seat.provider !== undefined && seat.model !== undefined
                          const routeKey = hasSavedRoute ? `${seat.provider}:${seat.model}` : undefined
                          const savedMissing = routeKey !== undefined && !catalogOptionKeys.has(routeKey)
                          const canResetSeat = currentVal !== '' || seat.legacyRouteOverride === true
                          return (
                            <li key={seat.name} className={css.seat}>
                              <span className={css.seatName}>
                                <code>{seat.name}</code>
                                <span>{t(seatTitleKey(seat.name))}</span>
                                {seat.legacyRouteOverride === true && (
                                  <span className={css.seatBadge}>{t('squadLegacyRouteBadge')}</span>
                                )}
                              </span>
                              <label className={css.seatModel}>
                                {t('model')}
                                <select
                                  value={currentVal}
                                  disabled={busy !== null || resettingSquad !== null}
                                  onChange={(event) => { void changeSeat(row.id, seat.name, event.target.value) }}
                                >
                                  <option value="">{t('squadFollowLead')}</option>
                                  {(catalog?.groups ?? []).flatMap(group => group.models.map(model => (
                                    <option key={`${group.id}:${model.id}`} value={`${group.id}:${model.id}`}>
                                      {group.name} / {model.name}
                                    </option>
                                  )))}
                                  {savedMissing && (
                                    <option value={routeKey}>
                                      {seat.provider} / {seat.model} ({t('squadUnavailableRoute')})
                                    </option>
                                  )}
                                </select>
                              </label>
                              {canResetSeat && (
                                <button
                                  type="button"
                                  className={css.seatReset}
                                  data-seat-reset-follow={seat.name}
                                  disabled={busy !== null || resettingSquad !== null}
                                  onClick={() => { void changeSeat(row.id, seat.name, '') }}
                                >
                                  {t('squadResetSeatFollow')}
                                </button>
                              )}
                              {(seat.nextRoute !== undefined || seat.lastActualRoute !== undefined || seat.catalogRoute !== undefined) && (
                                <small className={css.hint}>
                                  {t('squadNextRoute')}: {formatRouteText(seat.nextRoute, t('squadRouteUnknown'))}
                                  {' · '}
                                  {t('squadActualRoute')}: {formatRouteText(seat.lastActualRoute, t('squadRouteUnknown'))}
                                  {seat.catalogRoute !== undefined && (
                                    <>
                                      {' · '}
                                      {t('squadCatalogRoute')}: {formatRouteText(seat.catalogRoute, t('squadRouteUnknown'))}
                                    </>
                                  )}
                                </small>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    </>
                  )
                })()}
                <div className={css.actions}>
                  {canEnterRoom && (
                    <button
                      type="button"
                      className={css.enterRoom}
                      data-squad-enter={row.id}
                      disabled={busy !== null}
                      onClick={() => { void enterRoom(row) }}
                    >
                      {entering ? t('squadEnteringRoom') : t('squadEnterRoom')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={css.dispatch}
                    data-squad-dispatch={row.id}
                    disabled={busy !== null}
                    onClick={() => { void dispatch(row) }}
                  >
                    {dispatching ? t('squadDispatching') : t('squadDispatch')}
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
      {renderSlot?.('conversation.hero.agentTeam.card', {})}
    </section>
  )
}

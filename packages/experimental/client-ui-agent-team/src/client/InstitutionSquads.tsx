/**
 * Hero row of the three institution-standing squads.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  EnsureInstitutionSquadResult,
  InstitutionSeatView,
  InstitutionSquadId,
  InstitutionSquadView,
  StartInstitutionTaskRequest,
  TeamRouteInfo,
  UpdateInstitutionSeatRequest,
} from '@deepseek-ai/dsh-experimental-agent-team/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { NS, type TeamKey } from './locales.ts'
import css from './InstitutionSquads.module.css'

/** Generated Remote result consumed by the squad row. */
export type InstitutionRemoteResult<T> = RemoteResult<T>

/** Business actions injected by the browser plugin. */
export interface InstitutionSquadsInjected {
  list: (workspaceId?: WorkspaceId) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
  startTask: (request: StartInstitutionTaskRequest) => Promise<InstitutionRemoteResult<EnsureInstitutionSquadResult>>
  updateSeat: (request: UpdateInstitutionSeatRequest) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
  models: () => Promise<InstitutionRemoteResult<ModelCatalog>>
  openSession: (sessionId: SessionId) => void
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

const HUE = [css.hue0, css.hue1, css.hue2] as const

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
  return '__unset__'
}

function formatRouteText(route: TeamRouteInfo | undefined, unknownText: string): string {
  if (route === undefined) return unknownText
  return `${route.provider} / ${route.model}`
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

/**
 * Render the three standing squads on the blank-session Hero.
 * @param props - locale, remotes, and the Hero workspace id.
 * @returns the squad row.
 */
export function InstitutionSquads({
  t, workspaceId, list, startTask, updateSeat, models, openSession, renderSlot,
}: InstitutionSquadsProps) {
  const [rows, setRows] = useState<InstitutionSquadView[]>([])
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<InstitutionSquadId | null>(null)
  const [openSeats, setOpenSeats] = useState<InstitutionSquadId | null>(null)
  const busyRef = useRef(false)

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

  const dispatch = async (row: InstitutionSquadView): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(row.id)
    setError(null)
    try {
      const started = await startTask({
        squadId: row.id,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      })
      if (!started.ok) {
        setError(failureText(started.error))
        return
      }
      openSession(started.value.sessionId)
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
    if (value === '__unset__') return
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
    setRows(result.value)
  }

  return (
    <section className={css.row} aria-label={t('squadsTitle')}>
      <div className={css.heading}>
        <h2 className={css.title}>{t('squadsTitle')}</h2>
        <p className={css.hint}>{t('squadsHint')}</p>
      </div>
      {error !== null && <p className={css.error} role="alert">{error}</p>}
      <div className={css.cards}>
        {rows.map((row, index) => {
          const title = t(squadTitleKey(row.id))
          const hue = HUE[index % HUE.length]
          const expanded = openSeats === row.id
          const dispatching = busy === row.id
          const catalogOptionKeys = new Set(
            (catalog?.groups ?? []).flatMap(group => group.models.map(model => `${group.id}:${model.id}`)),
          )
          return (
            <article key={row.id} className={css.card}>
              <button
                type="button"
                className={css.identity}
                aria-label={title}
                disabled={busy !== null}
                onClick={() => { void dispatch(row) }}
              >
                <span className={`${css.avatar} ${hue}`} aria-hidden>{squadInitial(title)}</span>
                <span className={css.identityText}>
                  <span className={css.name}>{title}</span>
                  <span className={css.meta}>
                    <span>{t('squadSeatCount').replace('{count}', String(row.seats.length))}</span>
                  </span>
                </span>
              </button>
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
              {expanded && (
                <ul className={css.seats}>
                  {row.seats.map((seat) => {
                    const currentVal = seatSelectValue(seat)
                    const hasSavedRoute = seat.provider !== undefined && seat.model !== undefined
                    const routeKey = hasSavedRoute ? `${seat.provider}:${seat.model}` : undefined
                    const savedMissing = routeKey !== undefined && !catalogOptionKeys.has(routeKey)
                    return (
                      <li key={seat.name} className={css.seat}>
                        <span className={css.seatName}>
                          <code>{seat.name}</code>
                          <span>{t(seatTitleKey(seat.name))}</span>
                        </span>
                        <label className={css.seatModel}>
                          {t('model')}
                          <select
                            value={currentVal}
                            onChange={(event) => { void changeSeat(row.id, seat.name, event.target.value) }}
                          >
                            {currentVal === '__unset__' && (
                              <option value="__unset__">{t('squadRouteUnset')}</option>
                            )}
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
              )}
              <button
                type="button"
                className={css.dispatch}
                disabled={busy !== null}
                onClick={() => { void dispatch(row) }}
              >
                {dispatching ? t('squadDispatching') : t('squadDispatch')}
              </button>
            </article>
          )
        })}
      </div>
      {renderSlot?.('conversation.hero.agentTeam.card', {})}
    </section>
  )
}

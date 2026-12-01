/** Compact identity selector mounted on the Session composer dock. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AssistantProfile, AssistantProfileId, TeamDefinition, TeamDefinitionId } from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { EntityAvatar } from './EntityAvatar.tsx'
import { NS } from './locales.ts'
import css from './AssistantComposerSelector.module.css'

/** Identity loaded from the current Host Session, independently of the open selection menu. */
export interface ComposerIdentity {
  readonly profile?: AssistantProfile | undefined
  readonly team?: TeamDefinition | undefined
}

/** Operations injected into the Session composer identity selector. */
export interface AssistantComposerSelectorInjected {
  readonly sessionId?: SessionId | undefined
  readonly sessionState: {
    subscribe: (listener: () => void) => () => void
    getSnapshot: () => { blank: boolean; running: boolean } | undefined
  }
  readonly changes: { subscribe: (listener: () => void) => () => void; getSnapshot: () => number }
  readonly loadProfiles: () => Promise<readonly AssistantProfile[]>
  readonly loadTeams: () => Promise<readonly TeamDefinition[]>
  readonly loadIdentity: (sessionId: SessionId) => Promise<ComposerIdentity>
  readonly onStartChat: (profileId: AssistantProfileId) => Promise<void>
  readonly onOpenTeam: (teamId: TeamDefinitionId) => void
  readonly onUseOrdinary: (sessionId: SessionId) => Promise<void>
  readonly onManage: () => void
}

/**
 * Show conversation mode pills (`普通对话 | AI员工 | 常设团队`) on the composer dock
 * and surface the selected responder only when an assistant or standing team is active.
 * @param props - Host readers, selection operations, Session state, and localized copy.
 * @returns the compact composer mode bar.
 */
export function AssistantComposerSelector({ sessionId, sessionState, changes, loadProfiles, loadTeams,
  loadIdentity, onStartChat, onOpenTeam, onUseOrdinary, onManage, t }:
  AssistantComposerSelectorInjected & PropsLocale<typeof NS>) {
  const state = useSyncExternalStore(sessionState.subscribe, sessionState.getSnapshot)
  const revision = useSyncExternalStore(changes.subscribe, changes.getSnapshot)
  const pending = useRef(false)
  const [profiles, setProfiles] = useState<readonly AssistantProfile[]>([])
  const [teams, setTeams] = useState<readonly TeamDefinition[]>([])
  const [identity, setIdentity] = useState<{ sessionId: SessionId; value: ComposerIdentity }>()
  const [menu, setMenu] = useState<'assistant' | 'team'>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const lifetime = new AbortController()
    setReadFailed(false)
    setIdentity(undefined)
    setMenu(undefined)
    const fail = () => { if (!lifetime.signal.aborted) setReadFailed(true) }
    void loadProfiles().then((items) => {
      if (!lifetime.signal.aborted) setProfiles(items.filter(item => item.archivedAt === undefined && item.deletedAt === undefined))
    }).catch(fail)
    void loadTeams().then((items) => {
      if (!lifetime.signal.aborted) setTeams(items.filter(item => item.archivedAt === undefined && item.deletedAt === undefined))
    }).catch(fail)
    if (sessionId) void loadIdentity(sessionId).then((value) => {
      if (!lifetime.signal.aborted) setIdentity({ sessionId, value })
    }).catch(fail)
    return () => { lifetime.abort() }
  }, [loadProfiles, loadTeams, loadIdentity, sessionId, revision, reload])
  const current = identity?.sessionId === sessionId ? identity?.value : undefined
  const entity = current?.team ?? current?.profile
  const kind = current?.team ? 'team' : current?.profile ? 'assistant' : 'ordinary'
  const identityReady = !sessionId || identity?.sessionId === sessionId
  const locked = busy || state?.running === true || !identityReady
  const run = (action: () => Promise<void> | void) => {
    if (locked || pending.current) return
    pending.current = true
    setBusy(true)
    setFailed(false)
    setMenu(undefined)
    void Promise.resolve().then(action).catch(() => { setFailed(true) }).finally(() => { pending.current = false; setBusy(false) })
  }
  const choose = (category: 'assistant' | 'team', id: string) => {
    if (id === 'manage') { setMenu(undefined); onManage(); return }
    if (category === 'assistant') {
      const profile = profiles.find(item => item.id === id)
      if (profile) run(() => onStartChat(profile.id))
    } else {
      const team = teams.find(item => item.id === id)
      if (team) run(() => { onOpenTeam(team.id) })
    }
  }
  return (
    <section className={css.selector} data-assistant-selector="" aria-label={t('selectorLabel')}>
      <div className={css.bar}>
        <div className={css.modes} role="group" aria-label={t('selectorLabel')}>
          <button
            type="button"
            className={css.mode}
            aria-pressed={identityReady && kind === 'ordinary'}
            disabled={locked}
            onClick={() => { if (sessionId && entity) run(() => onUseOrdinary(sessionId)); else setMenu(undefined) }}
          >
            {t('selectorOrdinary')}
          </button>
          {(['assistant', 'team'] as const).map(category => (
            <Menu
              key={category}
              open={menu === category}
              portal
              side="top"
              autoFocus
              dense
              selectedId={kind === category ? entity?.id : undefined}
              onClose={() => { setMenu(undefined) }}
              onSelect={(id) => { choose(category, id) }}
              items={(category === 'assistant' ? profiles : teams).map(item => ({
                id: item.id,
                label: item.name,
                disabled: locked,
                icon: <EntityAvatar name={item.name} identity={item.id} avatar={item.avatar} team={category === 'team'} small />,
              }))}
              footer={[{ id: 'manage', label: t('selectorManage') }]}
              anchor={(
                <button
                  type="button"
                  className={css.mode}
                  aria-pressed={kind === category}
                  disabled={locked}
                  aria-haspopup="menu"
                  aria-expanded={menu === category}
                  onClick={() => { setMenu(menu === category ? undefined : category) }}
                >
                  {t(category === 'assistant' ? 'selectorAssistants' : 'selectorTeams')}
                </button>
              )}
            />
          ))}
        </div>
        {(entity !== undefined || !identityReady) && (
          <div className={css.identity}>
            {entity && <EntityAvatar name={entity.name} identity={entity.id} avatar={entity.avatar} team={kind === 'team'} />}
            <span className={css.identityText}>
              <span className={css.name} data-testid="selector-current-name">
                {entity?.name ?? t('selectorCheckingIdentity')}
              </span>
              {entity && (
                <span className={css.secondary}>
                  {entity.deletedAt !== undefined ? t('entityDeleted') : t('selectorCurrentResponder')}
                </span>
              )}
            </span>
            {entity && sessionId && (
              <button
                type="button"
                className={css.textButton}
                disabled={locked}
                onClick={() => { run(() => onUseOrdinary(sessionId)) }}
              >
                {t(state?.blank && !current?.team ? 'clearAssistantSelection' : 'startOrdinaryConversation')}
              </button>
            )}
          </div>
        )}
      </div>
      {(failed || readFailed) && (
        <div className={css.error} role="alert">
          {t('operationFailed')}
          {readFailed && (
            <button type="button" className={css.textButton} onClick={() => { setReload(value => value + 1) }}>
              {t('selectorRetry')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

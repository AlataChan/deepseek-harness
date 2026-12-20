/**
 * Right-rail Project Configuration drawer (Instructions, Connectors, Standing
 * Teams, Skills, Schedules).
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/RightConfigRail
 */

import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { ProjectBundle, ProjectMentionKind } from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../remote-types.ts'
import css from './ProjectWorkbench.module.css'

/** Active tab inside the right-rail Project Configuration panel. */
export type ConfigRailTab = 'instructions' | 'connectors' | 'teams' | 'skills' | 'schedules'

/** Props accepted by {@link RightConfigRail}. */
export interface RightConfigRailProps {
  readonly overview: ProjectWorkspaceOverview
  readonly t: TranslateNS<'desktop-project-workspace'>
  readonly activeTab: ConfigRailTab
  readonly busy: boolean
  readonly onSelectTab: (tab: ConfigRailTab) => void
  readonly onSaveBundle: (patch: {
    readonly instructions?: string
    readonly standingTeamId?: string | null
    readonly skillNames?: readonly string[]
    readonly credentialRefs?: readonly {
      readonly kind: 'ref' | 'key'
      readonly identifier: string
      readonly label?: string
      readonly confirmLocalUser?: boolean
    }[]
  }) => Promise<boolean>
  readonly onConfirmCredential: (input: {
    readonly kind: 'ref' | 'key'
    readonly identifier: string
    readonly label?: string
  }) => Promise<boolean>
  readonly onInsertMention: (kind: ProjectMentionKind, target: string) => void
}

function existingRefsToPayload(bundle: ProjectBundle) {
  return bundle.credentialRefs.map(item => ({
    kind: item.kind,
    identifier: item.identifier,
    ...item.label === undefined ? {} : { label: item.label },
  }))
}

/**
 * Render the five-tab Project Configuration rail for one selected workspace.
 * @param props - Current overview, localized translator, and save callbacks.
 * @returns Right-rail configuration drawer element.
 */
export function RightConfigRail({
  overview,
  t,
  activeTab,
  busy,
  onSelectTab,
  onSaveBundle,
  onConfirmCredential,
  onInsertMention,
}: RightConfigRailProps) {
  const { bundle } = overview
  const [instructions, setInstructions] = useState(bundle.instructions)
  const [standingTeamId, setStandingTeamId] = useState<string>(bundle.standingTeamId ?? '')
  const [selectedSkills, setSelectedSkills] = useState<readonly string[]>(bundle.skillNames)
  const [instructionsDirty, setInstructionsDirty] = useState(false)
  const [teamDirty, setTeamDirty] = useState(false)
  const [skillsDirty, setSkillsDirty] = useState(false)
  const [credKind, setCredKind] = useState<'ref' | 'key'>('ref')
  const [credIdentifier, setCredIdentifier] = useState('')
  const [credLabel, setCredLabel] = useState('')
  const [credConfirmed, setCredConfirmed] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [savedBanner, setSavedBanner] = useState(false)
  const prevWorkspaceIdRef = useRef(bundle.workspaceId)

  useEffect(() => {
    if (prevWorkspaceIdRef.current !== bundle.workspaceId) {
      prevWorkspaceIdRef.current = bundle.workspaceId
      setInstructions(bundle.instructions)
      setStandingTeamId(bundle.standingTeamId ?? '')
      setSelectedSkills(bundle.skillNames)
      setInstructionsDirty(false)
      setTeamDirty(false)
      setSkillsDirty(false)
      setCredIdentifier('')
      setCredLabel('')
      setCredConfirmed(false)
      setLocalError(null)
      setSavedBanner(false)
      return
    }
    if (!instructionsDirty) setInstructions(bundle.instructions)
    if (!teamDirty) setStandingTeamId(bundle.standingTeamId ?? '')
    if (!skillsDirty) setSelectedSkills(bundle.skillNames)
  }, [
    bundle.workspaceId,
    bundle.revision,
    bundle.instructions,
    bundle.standingTeamId,
    bundle.skillNames,
    instructionsDirty,
    teamDirty,
    skillsDirty,
  ])

  const handleSaveInstructions = async () => {
    setLocalError(null)
    setSavedBanner(false)
    const ok = await onSaveBundle({ instructions })
    if (ok) {
      setInstructionsDirty(false)
      setSavedBanner(true)
    }
  }

  const handleSaveTeam = async () => {
    setLocalError(null)
    setSavedBanner(false)
    const ok = await onSaveBundle({
      standingTeamId: standingTeamId.trim().length > 0 ? standingTeamId : null,
    })
    if (ok) {
      setTeamDirty(false)
      setSavedBanner(true)
    }
  }

  const handleToggleSkill = (name: string) => {
    setSavedBanner(false)
    setSkillsDirty(true)
    setSelectedSkills(prev => prev.includes(name) ? prev.filter(item => item !== name) : [...prev, name])
  }

  const handleSaveSkills = async () => {
    setLocalError(null)
    setSavedBanner(false)
    const ok = await onSaveBundle({ skillNames: selectedSkills })
    if (ok) {
      setSkillsDirty(false)
      setSavedBanner(true)
    }
  }

  const handleAddConnector = async () => {
    setSavedBanner(false)
    const trimmed = credIdentifier.trim()
    if (!credConfirmed) {
      setLocalError(t('rail.connectorConfirmRequired'))
      return
    }
    setLocalError(null)
    const confirmed = await onConfirmCredential({
      kind: credKind,
      identifier: trimmed,
      ...credLabel.trim().length > 0 ? { label: credLabel.trim() } : {},
    })
    if (!confirmed) return
    const nextRefs = [
      ...existingRefsToPayload(bundle).filter(item => !(item.kind === credKind && item.identifier === trimmed)),
      {
        kind: credKind,
        identifier: trimmed,
        ...credLabel.trim().length > 0 ? { label: credLabel.trim() } : {},
        confirmLocalUser: true,
      },
    ]
    const saved = await onSaveBundle({ credentialRefs: nextRefs })
    if (saved) {
      setCredIdentifier('')
      setCredLabel('')
      setCredConfirmed(false)
      setSavedBanner(true)
    }
  }

  const handleRemoveConnector = async (kind: 'ref' | 'key', identifier: string) => {
    setLocalError(null)
    setSavedBanner(false)
    const nextRefs = existingRefsToPayload(bundle).filter(
      item => !(item.kind === kind && item.identifier === identifier),
    )
    const saved = await onSaveBundle({ credentialRefs: nextRefs })
    if (saved) setSavedBanner(true)
  }

  const tabs: readonly { readonly id: ConfigRailTab; readonly label: string }[] = [
    { id: 'instructions', label: t('rail.tabInstructions') },
    { id: 'connectors', label: t('rail.tabConnectors') },
    { id: 'teams', label: t('rail.tabTeams') },
    { id: 'skills', label: t('rail.tabSkills') },
    { id: 'schedules', label: t('rail.tabSchedules') },
  ]

  return (
    <aside id="project-config-rail" className={css.rail} aria-label={t('rail.title')} data-testid="project-config-rail">
      <div className={css.railHeader}>
        <h3 className={css.railTitle}>{t('rail.title')}</h3>
      </div>
      <div className={css.railTabs} role="tablist" aria-label={t('rail.title')}>
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={clsx(css.railTab, activeTab === tab.id && css.railTabActive)}
            onClick={() => {
              setSavedBanner(false)
              setLocalError(null)
              onSelectTab(tab.id)
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div className={css.railBody}>
        {localError !== null && (
          <div className={css.noticeError} role="alert">{localError}</div>
        )}
        {savedBanner && (
          <div className={css.noticeSuccess} role="status">{t('rail.saved')}</div>
        )}

        {activeTab === 'instructions' && (
          <>
            <p className={css.muted}>{t('rail.instructionsHint')}</p>
            <textarea
              className={css.textarea}
              rows={8}
              value={instructions}
              placeholder={t('rail.instructionsPlaceholder')}
              aria-label={t('rail.tabInstructions')}
              onChange={(event) => {
                setSavedBanner(false)
                setInstructionsDirty(true)
                setInstructions(event.target.value)
              }}
            />
            <div className={css.row}>
              <button
                type="button"
                className={clsx(css.btn, css.btnPrimary)}
                disabled={busy}
                onClick={() => { void handleSaveInstructions() }}
              >
                {t('rail.save')}
              </button>
            </div>
          </>
        )}

        {activeTab === 'connectors' && (
          <>
            <p className={css.muted}>{t('rail.connectorsHint')}</p>
            <div className={css.list}>
              {bundle.credentialRefs.length === 0 ? (
                <div className={css.muted}>{t('rail.connectorsEmpty')}</div>
              ) : (
                bundle.credentialRefs.map(item => (
                  <div key={`${item.kind}:${item.identifier}`} className={css.listItem}>
                    <div>
                      <span className={css.badge}>
                        {item.kind === 'ref' ? t('rail.connectorKindRef') : t('rail.connectorKindKey')}
                      </span>{' '}
                      <span>{item.label ?? item.identifier}</span>
                      <div className={css.muted}>{item.identifier}</div>
                    </div>
                    <button
                      type="button"
                      className={clsx(css.btn, css.btnDanger)}
                      disabled={busy}
                      onClick={() => { void handleRemoveConnector(item.kind, item.identifier) }}
                    >
                      {t('rail.connectorRemove')}
                    </button>
                  </div>
                ))
              )}
            </div>
            <select
              className={css.select}
              value={credKind}
              aria-label={t('rail.tabConnectors')}
              onChange={(event) => { setCredKind(event.target.value === 'key' ? 'key' : 'ref') }}
            >
              <option value="ref">{t('rail.connectorKindRef')}</option>
              <option value="key">{t('rail.connectorKindKey')}</option>
            </select>
            <input
              type="text"
              className={css.input}
              value={credIdentifier}
              placeholder={t('rail.connectorIdPlaceholder')}
              onChange={(event) => { setCredIdentifier(event.target.value) }}
            />
            <input
              type="text"
              className={css.input}
              value={credLabel}
              placeholder={t('rail.connectorLabelPlaceholder')}
              onChange={(event) => { setCredLabel(event.target.value) }}
            />
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                checked={credConfirmed}
                onChange={(event) => {
                  setLocalError(null)
                  setCredConfirmed(event.target.checked)
                }}
              />
              <span>{t('rail.connectorConfirm')}</span>
            </label>
            <div className={css.row}>
              <button
                type="button"
                className={clsx(css.btn, css.btnPrimary)}
                disabled={busy || credIdentifier.trim().length === 0}
                onClick={() => { void handleAddConnector() }}
              >
                {t('rail.connectorAdd')}
              </button>
            </div>
          </>
        )}

        {activeTab === 'teams' && (
          <>
            <p className={css.muted}>{t('rail.teamsHint')}</p>
            <select
              className={css.select}
              value={standingTeamId}
              aria-label={t('rail.tabTeams')}
              onChange={(event) => {
                setSavedBanner(false)
                setTeamDirty(true)
                setStandingTeamId(event.target.value)
              }}
            >
              <option value="">{t('rail.teamNone')}</option>
              {overview.availableTeams.map(team => (
                <option key={team.id} value={team.id}>{team.name}</option>
              ))}
            </select>
            <div className={css.row}>
              <button
                type="button"
                className={clsx(css.btn, css.btnPrimary)}
                disabled={busy}
                onClick={() => { void handleSaveTeam() }}
              >
                {t('rail.save')}
              </button>
            </div>
            <div className={css.list}>
              {overview.availableTeams.map(team => (
                <div key={team.id} className={css.listItem}>
                  <div>
                    <div>{team.name}</div>
                    <div className={css.muted}>{team.description}</div>
                  </div>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => { onInsertMention('expert', team.id) }}
                  >
                    {t('rail.teamInsert')}
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {activeTab === 'skills' && (
          <>
            <p className={css.muted}>{t('rail.skillsHint')}</p>
            {overview.availableSkills.length === 0 ? (
              <div className={css.muted}>{t('rail.skillsEmpty')}</div>
            ) : (
              <div className={css.list}>
                {overview.availableSkills.map(skill => (
                  <div key={skill.name} className={css.listItem}>
                    <label className={css.checkboxLabel}>
                      <input
                        type="checkbox"
                        checked={selectedSkills.includes(skill.name)}
                        onChange={() => { handleToggleSkill(skill.name) }}
                      />
                      <span>{skill.name}</span>
                    </label>
                    <button
                      type="button"
                      className={css.btn}
                      onClick={() => { onInsertMention('skill', skill.name) }}
                    >
                      {t('rail.skillInsert')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className={css.row}>
              <button
                type="button"
                className={clsx(css.btn, css.btnPrimary)}
                disabled={busy}
                onClick={() => { void handleSaveSkills() }}
              >
                {t('rail.save')}
              </button>
            </div>
          </>
        )}

        {activeTab === 'schedules' && (
          <div className={css.section}>
            <div className={css.badge}>{t('rail.schedulesOfflineTitle')}</div>
            <p className={css.muted}>{t('rail.schedulesOfflineBody')}</p>
          </div>
        )}
      </div>
    </aside>
  )
}

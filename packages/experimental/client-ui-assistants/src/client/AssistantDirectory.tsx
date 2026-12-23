import { AvatarPicker, EntityAvatar, DEFAULT_AVATAR } from './EntityAvatar.tsx'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  AssistantModelSelection,
  AssistantProfile,
  AssistantProfileId,
  CreateEmployeeScheduleRequest,
  EmployeeScheduleItemView,
  EmployeeSchedulePreview,
  EmployeeWorkbenchSnapshot,
  InstitutionSquadInspection,
  ListMemoryOptions,
  MemoryEntry,
  MemoryEntryId,
  MemoryScope,
  PreviewEmployeeScheduleRequest,
  ResolveEmployeeOrgHandoffShareResult,
  TeamDefinition,
  TeamDefinitionId,
  TeamSeat,
  TeamSeatId,
  UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssistantModelOption, LoadModelsOptions, ModelCatalogStatus } from './models.ts'
import { parseModelRoute } from './models.ts'
import { ModelSelect } from './ModelSelect.tsx'
import { EMPLOYEE_TEMPLATES, resolveEmployeeTemplatePrefill, type EmployeeTemplateId } from './employee-templates.ts'
import { NS } from './locales.ts'
import { AssistantDetailDrawer } from './AssistantDetailDrawer.tsx'
import { TeamCreationModal, type CreateTeamPayload } from './TeamCreationModal.tsx'
import { TeamView, type TeamViewProps } from './TeamView.tsx'
import type { SaveTeamUpdatesPayload, TeamSeatUpdatePatch } from './TeamEditorModal.tsx'
import css from './AssistantDirectory.module.css'

/** Injected operations for Assistant Directory. */
export interface AssistantDirectoryInjected {
  renderRoom?: TeamViewProps['renderRoom']
  teamRequest?: {
    subscribe: (listener: () => void) => () => void
    getSnapshot: () => { teamId: TeamDefinitionId; seq: number } | undefined
    clear: () => void
  } | undefined
  loadProfiles: () => Promise<readonly AssistantProfile[]>
  loadProfile?: ((id: AssistantProfileId) => Promise<AssistantProfile | undefined>) | undefined
  loadTeams: () => Promise<readonly TeamDefinition[]>
  getCachedProfiles?: (() => readonly AssistantProfile[] | undefined) | undefined
  getCachedTeams?: (() => readonly TeamDefinition[] | undefined) | undefined
  loadSeats: (teamId: TeamDefinitionId) => Promise<readonly TeamSeat[]>
  loadModels: (signal?: AbortSignal, options?: LoadModelsOptions) => Promise<readonly AssistantModelOption[]>
  loadInstitutionInspections?: (() => Promise<readonly InstitutionSquadInspection[]>) | undefined
  onAdoptSquad?: ((squadId: 'document' | 'case' | 'comms') => Promise<void>) | undefined
  onRepairSquad?: ((squadId: 'document' | 'case' | 'comms') => Promise<void>) | undefined
  onCreateProfile: (data: {
    name: string
    responsibility: string
    instructions?: string | undefined
    avatar?: string | undefined
    defaultModel?: AssistantModelSelection | undefined
  }) => Promise<AssistantProfile | void>
  onStartChat: (profileId: AssistantProfileId) => Promise<void>
  onDeleteProfile?: ((id: AssistantProfileId, revision: number) => Promise<void>) | undefined
  onDeleteTeam?: ((id: TeamDefinitionId, revision: number) => Promise<void>) | undefined
  onArchiveTeam?: ((id: TeamDefinitionId) => Promise<void>) | undefined
  onUnarchiveProfile?: ((id: AssistantProfileId) => Promise<void>) | undefined
  onArchiveProfile: (profileId: AssistantProfileId) => Promise<void>
  onUpdateProfile: (
    id: AssistantProfileId,
    options: UpdateAssistantProfileOptions,
    expectedRevision?: number,
  ) => Promise<AssistantProfile | undefined>
  onCreateTeam?: ((payload: CreateTeamPayload) => Promise<void> | void) | undefined
  onSaveTeam?: ((teamId: TeamDefinitionId, expectedRevision: number, updates: SaveTeamUpdatesPayload) => Promise<void> | void) | undefined
  onUpdateSeat?: ((seatId: TeamSeatId, patch: TeamSeatUpdatePatch) => Promise<void> | void) | undefined
  loadLiveView?: ((teamId: TeamDefinitionId) => Promise<import('./StandingTeamDock.tsx').StandingTeamLiveView | undefined>) | undefined
  discussionOps?: import('./TeamDiscussion.tsx').TeamDiscussionOps | undefined
  onOpenDock?: (() => void) | undefined
  onViewActivityLog?: ((seat: TeamSeat, leadSessionId?: TeamDefinition['leadSessionId']) => void) | undefined
  loadMemories?: ((scope: MemoryScope, options?: ListMemoryOptions) => Promise<readonly MemoryEntry[]>) | undefined
  onSaveMemory?: ((scope: MemoryScope, text: string) => Promise<void>) | undefined
  onUpdateMemory?: ((id: MemoryEntryId, text: string, expectedRevision: number) => Promise<void>) | undefined
  onRemoveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onArchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onUnarchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onPromoteMemory?: ((id: MemoryEntryId, targetProfileId: AssistantProfileId) => Promise<void>) | undefined
  loadWorkbench?: ((profileId: AssistantProfileId) => Promise<EmployeeWorkbenchSnapshot>) | undefined
  onPreviewSchedule?: ((request: PreviewEmployeeScheduleRequest) => Promise<EmployeeSchedulePreview>) | undefined
  onCreateSchedule?: ((request: CreateEmployeeScheduleRequest) => Promise<EmployeeScheduleItemView>) | undefined
  onSetScheduleActive?:
    | ((
      profileId: AssistantProfileId,
      scheduleId: string,
      active: boolean,
      expectedUpdatedAt?: string | null,
    ) => Promise<EmployeeScheduleItemView>)
    | undefined
  onDeleteSchedule?:
    | ((profileId: AssistantProfileId, scheduleId: string, expectedUpdatedAt?: string | null) => Promise<void>)
    | undefined
  onOpenSession?: ((sessionId: SessionId) => void) | undefined
  onResolveOrgHandoffShare?:
    | ((
      handoffId: string,
      choice: 'share' | 'withhold',
      callerOrganizationId: string,
    ) => Promise<ResolveEmployeeOrgHandoffShareResult>)
    | undefined
}

const noTeamRequest = { subscribe: (_listener: () => void) => () => {}, getSnapshot: () => undefined }

/** Component props for Assistant Directory. */
export type AssistantDirectoryProps =
  PropsRuntime<'main'>
  & Partial<PropsRenderSlots<'assistants.directory.actions' | 'assistants.detail.actions' | 'assistants.team.header.actions'>>
  & AssistantDirectoryInjected
  & PropsLocale<typeof NS>

/**
 * Assistant Directory main panel component. The directory owns its fetched
 * profiles, teams, seats, and model catalog; every mutation refetches through
 * the same state so the mounted panel re-renders without remounting.
 * @param props - injected loaders/operations and localization.
 * @returns rendered assistant directory panel.
 */
export function AssistantDirectory({
  t,
  renderSlot,
  teamRequest,
  loadProfiles,
  loadProfile,
  loadTeams,
  getCachedProfiles,
  getCachedTeams,
  loadSeats,
  loadModels,
  loadInstitutionInspections,
  onAdoptSquad,
  onRepairSquad,
  onCreateProfile,
  onStartChat,
  onArchiveProfile,
  onDeleteProfile,
  onDeleteTeam,
  onArchiveTeam,
  onUnarchiveProfile,
  onUpdateProfile,
  onCreateTeam,
  onSaveTeam,
  onUpdateSeat,
  loadLiveView,
  renderRoom,
  discussionOps,
  onOpenDock,
  onViewActivityLog,
  loadMemories,
  onSaveMemory,
  onUpdateMemory,
  onRemoveMemory,
  onArchiveMemory,
  onUnarchiveMemory,
  onPromoteMemory,
  loadWorkbench,
  onPreviewSchedule,
  onCreateSchedule,
  onSetScheduleActive,
  onDeleteSchedule,
  onOpenSession,
  onResolveOrgHandoffShare,
}: AssistantDirectoryProps) {
  const requestedTeam = useSyncExternalStore((teamRequest ?? noTeamRequest).subscribe, (teamRequest ?? noTeamRequest).getSnapshot)
  useEffect(() => {
    if (requestedTeam) {
      setSelectedTeamId(requestedTeam.teamId)
      teamRequest?.clear()
    }
  }, [requestedTeam, teamRequest])
  const [showArchived, setShowArchived] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ kind: 'profile'; value: AssistantProfile } | { kind: 'team'; value: TeamDefinition }>()
  const initialCachedProfiles = getCachedProfiles?.()
  const [profiles, setProfiles] = useState<readonly AssistantProfile[]>(() => initialCachedProfiles ?? [])
  const [profilesVerified, setProfilesVerified] = useState(false)
  const [teams, setTeams] = useState<readonly TeamDefinition[]>(() => getCachedTeams?.() ?? [])
  const [seatsByTeam, setSeatsByTeam] = useState<ReadonlyMap<TeamDefinitionId, readonly TeamSeat[]>>(new Map())
  const [inspections, setInspections] = useState<readonly InstitutionSquadInspection[]>([])
  const [models, setModels] = useState<readonly AssistantModelOption[]>([])
  const [modelsStatus, setModelsStatus] = useState<ModelCatalogStatus>('loading')
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [showTeamModal, setShowTeamModal] = useState(false)
  const [selectedTeamId, setSelectedTeamId] = useState<TeamDefinitionId | null>(null)
  const [detailProfileId, setDetailProfileId] = useState<AssistantProfileId | null>(null)
  const [createTemplate, setCreateTemplate] = useState<EmployeeTemplateId>('blank')
  const [avatar, setAvatar] = useState(DEFAULT_AVATAR)
  const [name, setName] = useState('')
  const [responsibility, setResponsibility] = useState('')
  const [instructions, setInstructions] = useState('')
  const [instructionsExpanded, setInstructionsExpanded] = useState(false)
  const [createModelKey, setCreateModelKey] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const [profilesLoading, setProfilesLoading] = useState(true)
  const [profilesError, setProfilesError] = useState('')
  const [teamsError, setTeamsError] = useState('')
  const [modelsError, setModelsError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [actionFailed, setActionFailed] = useState(false)
  const pendingActions = useRef(new Set<string>())
  const runAction = async (key: string, action: () => Promise<void>) => {
    if (pendingActions.current.has(key)) return
    pendingActions.current.add(key)
    setActionFailed(false)
    try { await action() } catch { setActionFailed(true) }
    finally { pendingActions.current.delete(key) }
  }
  const refreshGeneration = useRef(0)
  const modelsGeneration = useRef(0)
  const activeModelRequest = useRef<{ controller: AbortController; fresh: boolean } | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      modelsGeneration.current++
      activeModelRequest.current?.controller.abort()
      activeModelRequest.current = null
    }
  }, [])

  const refreshModels = useCallback((options?: LoadModelsOptions) => {
    const fresh = options?.fresh === true
    if (!fresh && activeModelRequest.current?.fresh) return
    activeModelRequest.current?.controller.abort()
    const controller = new AbortController()
    const request = { controller, fresh }
    activeModelRequest.current = request
    const generation = ++modelsGeneration.current
    setModelsStatus('loading')
    setModelsError('')
    void (async () => {
      try {
        const nextModels = await loadModels(controller.signal, options)
        if (mounted.current && !controller.signal.aborted && generation === modelsGeneration.current) {
          setModels(nextModels)
          setModelsStatus('ready')
        }
      } catch (error) {
        if (mounted.current && !controller.signal.aborted && generation === modelsGeneration.current) {
          setModels([])
          setModelsStatus('error')
          setModelsError(String(error instanceof Error ? error.message : error))
        }
      } finally {
        if (activeModelRequest.current === request) activeModelRequest.current = null
      }
    })()
  }, [loadModels])

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current
    const modelGenAtStart = modelsGeneration.current
    setProfilesLoading(true)
    setProfilesError('')
    setTeamsError('')
    // Queue profiles first so primary directory rows lead transport and Host scheduling.
    const profilesRequest = loadProfiles()
    const readTeams = async () => {
      try {
        const nextTeams = await loadTeams()
        if (generation !== refreshGeneration.current) return
        setTeams(nextTeams)
        const seatLists = await Promise.allSettled(nextTeams.map(team => loadSeats(team.id)))
        if (generation !== refreshGeneration.current) return
        setSeatsByTeam(new Map(nextTeams.map((team, index) => {
          const result = seatLists[index]
          return [team.id, result?.status === 'fulfilled' ? result.value : []]
        })))
        if (seatLists.some(result => result.status === 'rejected')) setTeamsError('seats')
      } catch (error) {
        if (generation === refreshGeneration.current) setTeamsError(String(error instanceof Error ? error.message : error))
      }
    }
    const readInspections = async () => {
      if (!loadInstitutionInspections) return
      try {
        const nextInspections = await loadInstitutionInspections()
        if (generation === refreshGeneration.current) setInspections(nextInspections)
      } catch {
        // Institution inspection is an optional enrichment; failures leave base teams and profiles intact.
      }
    }
    void readTeams()
    try {
      const nextProfiles = await profilesRequest
      if (generation === refreshGeneration.current) {
        setProfiles(nextProfiles)
        setProfilesVerified(true)
      }
    } catch (error) {
      if (generation === refreshGeneration.current) {
        setProfilesVerified(false)
        setProfilesError(String(error instanceof Error ? error.message : error))
      }
    } finally {
      if (generation === refreshGeneration.current) {
        setProfilesLoading(false)
        // Defer secondary disk-scanning inspection and model catalog until profiles settle.
        void readInspections()
        if (modelsGeneration.current === modelGenAtStart) refreshModels()
      }
    }
  }, [loadInstitutionInspections, loadProfiles, loadSeats, loadTeams, refreshModels])

  useEffect(() => {
    void refresh()
    return () => { refreshGeneration.current++ }
  }, [refresh])

  useEffect(() => {
    if (detailProfileId === null && selectedTeamId === null) return
    refreshModels({ fresh: true })
    return () => {
      modelsGeneration.current++
      activeModelRequest.current?.controller.abort()
      activeModelRequest.current = null
    }
  }, [detailProfileId, refreshModels, selectedTeamId])

  const resetCreateForm = () => {
    setCreateTemplate('blank')
    setAvatar(DEFAULT_AVATAR)
    setName('')
    setResponsibility('')
    setInstructions('')
    setInstructionsExpanded(false)
    setCreateModelKey('')
    setSaveError('')
    setShowCreateForm(false)
  }

  const selectCreateTemplate = (templateId: EmployeeTemplateId) => {
    setCreateTemplate(templateId)
    const prefill = resolveEmployeeTemplatePrefill(templateId, t)
    setResponsibility(prefill.responsibility)
    setInstructions(prefill.instructions)
    setInstructionsExpanded(prefill.instructions.length > 0)
    setSaveError('')
  }

  const handleCreate = async () => {
    const trimmedName = name.trim()
    const trimmedResp = responsibility.trim()
    if (!trimmedName || !trimmedResp) {
      setSaveError(t('requiredNameAndResponsibility'))
      return
    }
    if (submittingRef.current || submitting) return
    let defaultModel: AssistantModelSelection | undefined
    if (createModelKey !== '') {
      const parsed = parseModelRoute(createModelKey)
      if (!parsed || !models.some(m => m.provider === parsed.provider && m.id === parsed.model)) {
        setSaveError(t('invalidModelSelection'))
        return
      }
      defaultModel = parsed
    }
    submittingRef.current = true
    setSubmitting(true)
    setSaveError('')
    try {
      const created = await onCreateProfile({
        name: trimmedName,
        responsibility: trimmedResp,
        ...avatar !== DEFAULT_AVATAR ? { avatar } : {},
        ...instructions.trim() ? { instructions: instructions.trim() } : {},
        ...defaultModel !== undefined ? { defaultModel } : {},
      })
      resetCreateForm()
      if (created) {
        setProfiles(prev => (prev.some(item => item.id === created.id)
          ? prev.map(item => (item.id === created.id ? created : item))
          : [...prev, created]))
        setDetailProfileId(created.id)
      }
      await refresh()
    } catch (error) {
      setSaveError(String(error instanceof Error ? error.message : error))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const activeProfiles = profiles.filter(p => p.deletedAt === undefined && (showArchived || !p.archivedAt))
  const selectedTeam = teams.find(t => t.id === selectedTeamId)
  const detailProfile = profiles.find(p => p.id === detailProfileId)

  const handleUpdateProfile = async (
    id: AssistantProfileId,
    options: UpdateAssistantProfileOptions,
    expectedRevision?: number,
  ): Promise<AssistantProfile | undefined> => {
    const updated = await onUpdateProfile(id, options, expectedRevision)
    await refresh()
    return updated
  }

  const handleArchive = async (profileId: AssistantProfileId) => {
    await onArchiveProfile(profileId)
    await refresh()
  }

  const requestDelete = (target: NonNullable<typeof deleteTarget>) => {
    setDeleteError('')
    setDeleteTarget(target)
  }
  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      if (deleteTarget.kind === 'profile') {
        if (!onDeleteProfile) throw new Error('Deletion unavailable')
        await onDeleteProfile(deleteTarget.value.id, deleteTarget.value.revision)
        if (detailProfileId === deleteTarget.value.id) setDetailProfileId(null)
      } else {
        if (!onDeleteTeam) throw new Error('Deletion unavailable')
        await onDeleteTeam(deleteTarget.value.id, deleteTarget.value.revision)
        if (selectedTeamId === deleteTarget.value.id) setSelectedTeamId(null)
      }
      setDeleteTarget(undefined)
      await refresh()
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      setDeleteError(t(/referenced/i.test(message) ? 'deleteReferenced'
        : /running|active.*round|stop.*task/i.test(message) ? 'deleteBusy'
          : /revision/i.test(message) ? 'deleteConflict' : 'operationFailed'))
    } finally { setDeleting(false) }
  }

  return (
    <div className={css.container}>
      <Modal open={deleteTarget !== undefined} title={t('deleteEntityTitle')} closeLabel={t('cancel')}
        onClose={() => { if (!deleting) setDeleteTarget(undefined) }}>
        <p>{deleteTarget?.value.name}</p>
        <p>{t('deleteEntityHint')}</p>
        {deleteError && <p role="alert">{deleteError}</p>}
        <div className={css.cardActions}>
          <button type="button" className={css.secondaryButton} disabled={deleting}
            onClick={() => { setDeleteTarget(undefined) }}>{t('cancel')}</button>
          <button type="button" data-testid="confirm-entity-delete" className={css.secondaryButton} disabled={deleting}
            onClick={() => { void confirmDelete() }}>{t('deletePermanently')}</button>
        </div>
      </Modal>
      <label><input type="checkbox" checked={showArchived} onChange={(event) => { setShowArchived(event.target.checked) }} />{t('showArchived')}</label>
      <header className={css.header}>
        <div className={css.titleGroup}>
          <h1 className={css.title}>{t('panel')}</h1>
          <p className={css.hint}>{t('panelHint')}</p>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          {renderSlot?.('assistants.directory.actions', {})}
          {onCreateTeam && (
            <button
              type="button"
              className={css.secondaryButton}
              onClick={() => { setShowTeamModal(true) }}
            >
              {t('newTeam')}
            </button>
          )}
          <button
            type="button"
            className={css.primaryButton}
            onClick={() => {
              if (showCreateForm) {
                resetCreateForm()
              } else {
                setShowCreateForm(true)
              }
            }}
          >
            {t('newAssistant')}
          </button>
        </div>
      </header>

      {profilesError && (
        <p role="alert">
          {t('profilesLoadFailed')}: {profilesError}{' '}
          <button
            type="button"
            className={css.secondaryButton}
            disabled={profilesLoading}
            onClick={() => { void refresh() }}
          >
            {t('selectorRetry')}
          </button>
        </p>
      )}
      {teamsError && <p role="alert">{t('teamsLoadFailed')}: {teamsError}</p>}
      {modelsError && (
        <p role="alert">
          {modelsError === t('modelsLoadFailed') ? t('modelsLoadFailed') : `${t('modelsLoadFailed')}: ${modelsError}`}
        </p>
      )}
      {actionFailed && <p role="alert">{t('operationFailed')}</p>}
      {saveError && <p role="alert">{t('saveFailed')}: {saveError}</p>}

      {showCreateForm && (
        <form
          className={css.formCard}
          data-testid="create-assistant-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleCreate()
          }}
        >
          <div className={css.inputField}>
            <span className={css.templateGroupLabel}>{t('employeeTemplateLabel')}</span>
            <div className={css.templateGrid} role="group" aria-label={t('employeeTemplateLabel')}>
              {EMPLOYEE_TEMPLATES.map(template => (
                <button
                  key={template.id}
                  type="button"
                  data-testid={`employee-template-${template.id}`}
                  aria-pressed={createTemplate === template.id}
                  className={createTemplate === template.id ? css.templateButtonActive : css.templateButton}
                  disabled={submitting}
                  onClick={() => { selectCreateTemplate(template.id) }}
                >
                  {t(template.labelKey)}
                </button>
              ))}
            </div>
          </div>
          <div className={css.inputField}>
            <label htmlFor="asst-name">{t('name')}</label>
            <input
              id="asst-name"
              type="text"
              value={name}
              onChange={(e) => { setName(e.target.value) }}
              required
            />
          </div>
          <AvatarPicker name={name} value={avatar} onChange={setAvatar} disabled={submitting} t={t} />
          <div className={css.inputField}>
            <label htmlFor="asst-resp">{t('responsibility')}</label>
            <input
              id="asst-resp"
              type="text"
              value={responsibility}
              onChange={(e) => { setResponsibility(e.target.value) }}
              required
            />
          </div>
          <div className={css.inputField}>
            <label htmlFor="asst-model">{t('defaultModel')}</label>
            <ModelSelect
              className={css.select}
              testId="create-profile-model-select"
              options={models}
              catalogStatus={modelsStatus}
              value={createModelKey}
              onChange={setCreateModelKey}
              t={t}
              unsetLabel={t('createDefaultModelFollowApp')}
              keepUnset
            />
            <span className={css.fieldHint}>{t('createDefaultModelHint')}</span>
          </div>
          <div className={css.inputField}>
            <button
              type="button"
              className={css.secondaryButton}
              data-testid="toggle-create-instructions"
              aria-expanded={instructionsExpanded}
              onClick={() => { setInstructionsExpanded(prev => !prev) }}
            >
              {t(instructionsExpanded ? 'collapseInstructions' : 'expandInstructions')}
            </button>
            {instructionsExpanded && (
              <>
                <label htmlFor="asst-inst">{t('instructions')}</label>
                <textarea
                  id="asst-inst"
                  rows={3}
                  value={instructions}
                  onChange={(e) => { setInstructions(e.target.value) }}
                />
              </>
            )}
          </div>
          <div className={css.formActions}>
            <button
              type="button"
              className={css.secondaryButton}
              onClick={resetCreateForm}
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              className={css.primaryButton}
              disabled={submitting || !name.trim() || !responsibility.trim()}
            >
              {t('save')}
            </button>
          </div>
        </form>
      )}

      {!selectedTeamId && (activeProfiles.length > 0 ? (
        <div className={css.grid}>
          {activeProfiles.map(profile => (
            <article
              key={profile.id}
              className={css.card}
              onClick={() => { setDetailProfileId(profile.id) }}
            >
              <div className={css.cardHeader}>
                <EntityAvatar name={profile.name} identity={profile.id} avatar={profile.avatar} />
                <div className={css.cardMeta}>
                  <span className={css.cardName}>{profile.name}</span>
                  {profile.archivedAt !== undefined && <span className={css.cardBadge}>{t('archivedEntity')}</span>}
                  {profile.responsibility && (
                    <span className={css.cardBadge}>{profile.responsibility}</span>
                  )}
                </div>
              </div>

              {profile.instructions && (
                <p className={css.cardInstructions}>{profile.instructions}</p>
              )}

              <footer className={css.cardActions} onClick={(event) => { event.stopPropagation() }}>
                <button
                  type="button"
                  disabled={profile.archivedAt !== undefined}
                  className={css.primaryButton}
                  onClick={() => { void runAction(`chat:${profile.id}`, () => onStartChat(profile.id)) }}
                >
                  {t('startChat')}
                </button>
                <div className={css.cardActionsRight}>
                  <button
                    type="button"
                    className={css.secondaryButton}
                    onClick={() => { setDetailProfileId(profile.id) }}
                  >
                    {t('details')}
                  </button>
                  <button
                    type="button"
                    className={css.secondaryButton}
                    disabled={profile.archivedAt !== undefined && !onUnarchiveProfile}
                    onClick={() => { void runAction(`archive:${profile.id}`, async () => {
                      if (profile.archivedAt !== undefined && onUnarchiveProfile) { await onUnarchiveProfile(profile.id); await refresh() }
                      else await handleArchive(profile.id)
                    }) }}
                  >
                    {t(profile.archivedAt !== undefined ? 'unarchiveAssistant' : 'archiveAssistant')}
                  </button>
                  {onDeleteProfile && <button type="button" className={css.secondaryButton}
                    data-testid={`delete-profile-${profile.id}`}
                    onClick={() => { requestDelete({ kind: 'profile', value: profile }) }}>{t('deletePermanently')}</button>}
                </div>
              </footer>
            </article>
          ))}
        </div>
      ) : profilesLoading ? (
        <p>{t('loadingProfiles')}</p>
      ) : !profilesError && profilesVerified ? (
        <div className={css.emptyState}>{t('empty')}</div>
      ) : null)}

      {selectedTeam && (
        <div style={{ marginTop: '24px' }}>
          <button
            type="button"
            className={css.secondaryButton}
            onClick={() => { setSelectedTeamId(null) }}
            style={{ marginBottom: '12px' }}
          >
            {t('cancel')}
          </button>
          <TeamView
            t={t}
            team={selectedTeam}
            seats={seatsByTeam.get(selectedTeam.id) ?? []}
            profiles={profiles}
            models={models}
            modelsStatus={modelsStatus}
            onRefreshModels={() => { refreshModels({ fresh: true }) }}
            renderRoom={renderRoom}
            onSaveTeam={async (updates) => { await onSaveTeam?.(selectedTeam.id, selectedTeam.revision, updates); await refresh() }}
            onUpdateSeat={onUpdateSeat}
            discussionOps={discussionOps}
            onTeamChanged={refresh}
            onOpenDock={onOpenDock}
            onViewActivityLog={seat => onViewActivityLog?.(seat, selectedTeam.leadSessionId)}
            loadLiveView={loadLiveView ? () => loadLiveView(selectedTeam.id) : undefined}
            onOpenPrivateChat={(profileId) => { void runAction(`chat:${profileId}`, () => onStartChat(profileId)) }}
            loadMemories={loadMemories}
            onSaveMemory={onSaveMemory}
            onUpdateMemory={onUpdateMemory}
            onRemoveMemory={onRemoveMemory}
            onArchiveMemory={onArchiveMemory}
            onUnarchiveMemory={onUnarchiveMemory}
            onPromoteMemory={onPromoteMemory ? id => onPromoteMemory(id, selectedTeam.coordinatorProfileId) : undefined}
            renderHeaderActions={renderSlot
              ? () => renderSlot('assistants.team.header.actions', {
                teamId: selectedTeam.id,
                teamName: selectedTeam.name,
                revision: selectedTeam.revision,
                templateId: selectedTeam.templateOrigin,
                sharedWorkspaceId: selectedTeam.sharedWorkspaceId,
              })
              : undefined}
          />
        </div>
      )}

      {teams.length > 0 && !selectedTeamId && (
        <div style={{ marginTop: '24px' }}>
          <h2 style={{ fontSize: '16px', fontWeight: 500, marginBottom: '12px' }}>{t('teamTemplates')}</h2>
          <div className={css.grid}>
            {teams.filter(team => team.deletedAt === undefined && (showArchived || !team.archivedAt)).map((team) => {
              const inspection = inspections.find(i => i.adoptedTeamId === team.id)
              const owner = inspection?.leadWorkspaceTitle ?? inspection?.leadWorkspacePath
              const needsRepair = inspection?.classification === 'repair_needed' || inspection?.classification === 'partial_adoption'
              return (
                <article key={team.id} className={css.card}>
                  <div className={css.cardHeader}>
                    <EntityAvatar name={team.name} identity={team.id} avatar={team.avatar} team />
                    <div className={css.cardMeta}>
                      <span className={css.cardName}>{team.name}</span>
                      {team.archivedAt !== undefined && <span className={css.cardBadge}>{t('archivedEntity')}</span>}
                      {inspection?.classification === 'adopted' && (
                        <span className={css.cardBadge}>{t('adoptedBadge')}</span>
                      )}
                      {needsRepair && <span className={css.cardBadge}>{t('repairNeededBadge')}</span>}
                      {owner !== undefined && (
                        <span className={css.cardBadge}>{t('workspaceOwnerLabel')}: {owner}</span>
                      )}
                      {team.description && <span className={css.cardBadge}>{team.description}</span>}
                    </div>
                  </div>
                  <footer className={css.cardActions}>
                    {!needsRepair && (
                      <button
                        type="button"
                        className={css.primaryButton}
                        onClick={() => { setSelectedTeamId(team.id) }}
                      >
                        {t('details')}
                      </button>
                    )}
                    {needsRepair && onRepairSquad && (
                      <button
                        type="button"
                        className={css.primaryButton}
                        data-testid={`repair-squad-${inspection.squadId}`}
                        onClick={() => { void runAction(`repair:${inspection.squadId}`, async () => { await onRepairSquad(inspection.squadId); await refresh() }) }}
                      >
                        {t('repairAdoption')}
                      </button>
                    )}
                    {onArchiveTeam && !team.archivedAt && <button type="button" className={css.secondaryButton}
                      onClick={() => { void runAction(`archive-team:${team.id}`, async () => { await onArchiveTeam(team.id); await refresh() }) }}>{t('archiveTeam')}</button>}
                    {onDeleteTeam && <button type="button" className={css.secondaryButton} data-testid={`delete-team-${team.id}`}
                      onClick={() => { requestDelete({ kind: 'team', value: team }) }}>{t('deletePermanently')}</button>}
                  </footer>
                </article>
              )
            })}
          </div>
        </div>
      )}

      {!selectedTeamId && inspections.some((insp) => {
        const renderedInTeams = insp.adoptedTeamId !== undefined
          && teams.some(team => team.deletedAt === undefined && team.id === insp.adoptedTeamId)
        return !renderedInTeams
      }) && (
        <div style={{ marginTop: '24px' }}>
          <h2 style={{ fontSize: '16px', fontWeight: 500, marginBottom: '12px' }}>{t('standingSquadsTitle')}</h2>
          <div className={css.grid}>
            {inspections.filter((insp) => {
              const renderedInTeams = insp.adoptedTeamId !== undefined
                && teams.some(team => team.deletedAt === undefined && team.id === insp.adoptedTeamId)
              return !renderedInTeams
            }).map((insp) => {
              const owner = insp.leadWorkspaceTitle ?? insp.leadWorkspacePath
              return (
                <article key={`squad-${insp.squadId}`} className={css.card} data-testid={`institution-squad-${insp.squadId}`}>
                  <div className={css.cardHeader}>
                    <EntityAvatar name={insp.displayName} identity={insp.squadId} team />
                    <div className={css.cardMeta}>
                      <span className={css.cardName}>{insp.displayName}</span>
                      <span className={css.cardBadge}>
                        {insp.classification === 'repair_needed' || insp.classification === 'partial_adoption'
                          ? t('repairNeededBadge')
                          : insp.classification === 'adoptable'
                            ? t('adoptableBadge')
                            : t('unprovisionedBadge')}
                      </span>
                      {owner !== undefined && (
                        <span className={css.cardBadge}>{t('workspaceOwnerLabel')}: {owner}</span>
                      )}
                    </div>
                  </div>
                  {insp.seats.length > 0 && insp.classification !== 'unprovisioned' && (
                    <ul style={{ fontSize: '12px', margin: '6px 0', paddingLeft: '16px' }}>
                      {insp.seats.map((s) => {
                        const resolvedNext = s.effectiveRoute ?? s.descriptorRoute
                        const nextText = resolvedNext
                          ? `${resolvedNext.provider}/${resolvedNext.model}`
                          : t('routeUnknown')
                        const actualText = s.lastActualRoute
                          ? `${s.lastActualRoute.provider}/${s.lastActualRoute.model}`
                          : t('routeUnknown')
                        return (
                          <li key={s.name}>
                            {s.title} ({s.name}) · {t('nextRouteLabel')}: {nextText} · {t('actualRouteLabel')}: {actualText}
                            {s.pendingCatalogDiffers && s.catalogRoute !== undefined
                              ? ` · ${t('legacyCatalogRouteLabel')}: ${s.catalogRoute.provider}/${s.catalogRoute.model}`
                              : ''}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                  <footer className={css.cardActions}>
                    {(insp.classification === 'adoptable') && onAdoptSquad && (
                      <button
                        type="button"
                        className={css.primaryButton}
                        data-testid={`adopt-squad-${insp.squadId}`}
                        onClick={() => { void runAction(`adopt:${insp.squadId}`, async () => { await onAdoptSquad(insp.squadId); await refresh() }) }}
                      >
                        {t('adoptSquad')}
                      </button>
                    )}
                    {(insp.classification === 'repair_needed' || insp.classification === 'partial_adoption') && onRepairSquad && (
                      <button
                        type="button"
                        className={css.primaryButton}
                        data-testid={`repair-squad-${insp.squadId}`}
                        onClick={() => { void runAction(`repair:${insp.squadId}`, async () => { await onRepairSquad(insp.squadId); await refresh() }) }}
                      >
                        {t('repairAdoption')}
                      </button>
                    )}
                    {insp.classification === 'unprovisioned' && onCreateTeam && (
                      <button
                        type="button"
                        className={css.secondaryButton}
                        data-testid={`create-template-${insp.squadId}`}
                        onClick={() => { setShowTeamModal(true) }}
                      >
                        {t('createFromTemplate')}
                      </button>
                    )}
                  </footer>
                </article>
              )
            })}
          </div>
        </div>
      )}

      {onCreateTeam && showTeamModal && (
        <TeamCreationModal
          t={t}
          isOpen={showTeamModal}
          profiles={profiles.filter(profile => profile.archivedAt === undefined)}
          onClose={() => { setShowTeamModal(false) }}
          onCreateTeam={async (payload) => {
            await onCreateTeam(payload)
            setShowTeamModal(false)
            await refresh()
          }}
        />
      )}

      {detailProfile && (
        <AssistantDetailDrawer
          key={detailProfile.id}
          variant="directory"
          isOpen={detailProfileId !== null}
          onClose={() => { setDetailProfileId(null) }}
          profile={detailProfile}
          availableModels={models}
          modelsStatus={modelsStatus}
          onRetryModels={() => { refreshModels({ fresh: true }) }}
          onStartChat={id => runAction(`chat:${id}`, () => onStartChat(id))}
          onUpdateProfile={handleUpdateProfile}
          loadProfile={loadProfile}
          onProfileSynced={(latest) => {
            setProfiles(prev => prev.map(item => (item.id === latest.id ? latest : item)))
          }}
          loadMemories={loadMemories}
          onSaveMemory={onSaveMemory}
          onUpdateMemory={onUpdateMemory}
          onRemoveMemory={onRemoveMemory}
          onArchiveMemory={onArchiveMemory}
          onUnarchiveMemory={onUnarchiveMemory}
          loadWorkbench={loadWorkbench}
          onPreviewSchedule={onPreviewSchedule}
          onCreateSchedule={onCreateSchedule}
          onSetScheduleActive={onSetScheduleActive}
          onDeleteSchedule={onDeleteSchedule}
          onOpenSession={onOpenSession}
          onResolveOrgHandoffShare={onResolveOrgHandoffShare}
          renderActions={renderSlot
            ? () => renderSlot('assistants.detail.actions', {
              profileId: detailProfile.id,
              profileName: detailProfile.name,
              revision: detailProfile.revision,
            })
            : undefined}
          t={t}
        />
      )}
    </div>
  )
}

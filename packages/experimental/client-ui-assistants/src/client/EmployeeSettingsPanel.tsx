/**
 * Shared employee settings body reused by both the directory settings surface and chat details drawer.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  AssistantConversation,
  AssistantProfile,
  AssistantProfileId,
  CreateEmployeeScheduleRequest,
  EmployeeScheduleItemView,
  EmployeeSchedulePreview,
  EmployeeWorkbenchSnapshot,
  ListMemoryOptions,
  MemoryEntry,
  MemoryEntryId,
  MemoryScope,
  PreviewEmployeeScheduleRequest,
  ResolveEmployeeOrgHandoffShareResult,
  REVISION_CONFLICT_CODE,
  UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { AvatarPicker, DEFAULT_AVATAR, EntityAvatar } from './EntityAvatar.tsx'
import { EmployeeWorkbenchPanel } from './EmployeeWorkbenchPanel.tsx'
import { MemoryPanel } from './MemoryPanel.tsx'
import { ModelSelect } from './ModelSelect.tsx'
import type { AssistantLocaleKey } from './locales.ts'
import type { AssistantModelOption, ModelCatalogStatus } from './models.ts'
import { modelRouteValue, parseModelRoute } from './models.ts'
import css from './AssistantDetailDrawer.module.css'

/** Entry layout variant determining which entry-specific actions and sections appear. */
export type EmployeeSettingsVariant = 'directory' | 'chat'

/** Properties of the shared employee settings component. */
export interface EmployeeSettingsPanelProps {
  /** Entry surface controlling top CTA and conversation-override layout. */
  variant: EmployeeSettingsVariant
  /** Currently displayed employee profile. */
  profile: AssistantProfile
  /** Bound conversation when opened from a chat session header. */
  conversation?: AssistantConversation | undefined
  /** Served model options for default-model and conversation-override pickers. */
  availableModels?: readonly AssistantModelOption[] | undefined
  /** Catalog freshness state for model pickers. */
  modelsStatus?: ModelCatalogStatus | undefined
  /** Retry callback when model catalog loading fails. */
  onRetryModels?: (() => void) | undefined
  /** Directory primary CTA to launch a conversation with this employee. */
  onStartChat?: ((profileId: AssistantProfileId) => Promise<void> | void) | undefined
  /** Set a conversation-scoped model override. */
  onSetModelOverride?: ((model: ModelSelection) => Promise<void>) | undefined
  /** Clear the conversation-scoped model override to inherit the employee default. */
  onClearModelOverride?: (() => Promise<void>) | undefined
  /** Save changed profile fields guarded by expectedRevision. */
  onUpdateProfile?:
    | ((
      id: AssistantProfileId,
      options: UpdateAssistantProfileOptions,
      expectedRevision?: number,
    ) => Promise<AssistantProfile | undefined | void>)
    | undefined
  /** Fetch the latest saved profile snapshot on revision conflict. */
  loadProfile?: ((id: AssistantProfileId) => Promise<AssistantProfile | undefined>) | undefined
  /** Notify parent when conflict reconciliation adopts a newer saved snapshot. */
  onProfileSynced?: ((profile: AssistantProfile) => void) | undefined
  /** Load employee-scoped memories. */
  loadMemories?: ((scope: MemoryScope, options?: ListMemoryOptions) => Promise<readonly MemoryEntry[]>) | undefined
  /** Save a new employee-scoped memory. */
  onSaveMemory?: ((scope: MemoryScope, text: string) => Promise<void>) | undefined
  /** Update an existing employee-scoped memory. */
  onUpdateMemory?: ((id: MemoryEntryId, text: string, expectedRevision: number) => Promise<void>) | undefined
  /** Remove an employee-scoped memory. */
  onRemoveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  /** Archive an employee-scoped memory. */
  onArchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  /** Unarchive an employee-scoped memory. */
  onUnarchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  /** Optional cross-plugin action slot rendered for this employee in the directory. */
  renderActions?: (() => ReactNode) | undefined
  /** Cold-safe loader returning this employee's workbench snapshot. */
  loadWorkbench?: ((profileId: AssistantProfileId) => Promise<EmployeeWorkbenchSnapshot>) | undefined
  /** Preview a proposed employee schedule before saving. */
  onPreviewSchedule?: ((request: PreviewEmployeeScheduleRequest) => Promise<EmployeeSchedulePreview>) | undefined
  /** Create a durable employee-bound schedule. */
  onCreateSchedule?: ((request: CreateEmployeeScheduleRequest) => Promise<EmployeeScheduleItemView>) | undefined
  /** Pause or resume an employee-bound schedule. */
  onSetScheduleActive?:
    | ((
      profileId: AssistantProfileId,
      scheduleId: string,
      active: boolean,
      expectedUpdatedAt?: string | null,
    ) => Promise<EmployeeScheduleItemView>)
    | undefined
  /** Delete an employee-bound schedule. */
  onDeleteSchedule?:
    | ((profileId: AssistantProfileId, scheduleId: string, expectedUpdatedAt?: string | null) => Promise<void>)
    | undefined
  /** Open a bound session directly from the workbench. */
  onOpenSession?: ((sessionId: SessionId) => void) | undefined
  /** Resolve an explicit result-sharing choice for one completed organization handoff. */
  onResolveOrgHandoffShare?:
    | ((
      handoffId: string,
      choice: 'share' | 'withhold',
      callerOrganizationId: string,
    ) => Promise<ResolveEmployeeOrgHandoffShareResult>)
    | undefined
  /** Initial active tab (defaults to `settings`). */
  initialTab?: 'settings' | 'workbench' | undefined
  /** Assistants namespace translator. */
  t: (key: AssistantLocaleKey) => string
}

const REVISION_CONFLICT_WIRE_CODE: typeof REVISION_CONFLICT_CODE = 'assistants/revision-conflict'

function isRevisionConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === REVISION_CONFLICT_WIRE_CODE
}

type ConflictState =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'stale'; readonly latest: AssistantProfile; readonly pendingPatch: UpdateAssistantProfileOptions }

interface RoleEditingBaseline {
  readonly revision: number
  readonly name: string
  readonly responsibility: string
  readonly instructions: string | undefined
}

function formatModelLabel(
  model: AssistantProfile['defaultModel'],
  availableModels: readonly AssistantModelOption[],
  modelsStatus: ModelCatalogStatus,
  t: (key: AssistantLocaleKey) => string,
): string {
  if (!model) return t('defaultModelUnset')
  const available = availableModels.some(item => item.provider === model.provider && item.id === model.model)
  const label = `${model.provider} / ${model.model}`
  if (!available && modelsStatus === 'ready') return `${label} ${t('modelUnavailable')}`
  return label
}

/**
 * Shared employee settings view with grouped sections, revision-checked partial saves,
 * conflict reconciliation, and optional conversation-only model override.
 * @param props - profile, optional conversation, handlers, and translator.
 * @returns grouped employee settings content.
 */
export function EmployeeSettingsPanel({
  variant,
  profile,
  conversation,
  availableModels = [],
  modelsStatus = 'ready',
  onRetryModels,
  onStartChat,
  onSetModelOverride,
  onClearModelOverride,
  onUpdateProfile,
  loadProfile,
  onProfileSynced,
  loadMemories,
  onSaveMemory,
  onUpdateMemory,
  onRemoveMemory,
  onArchiveMemory,
  onUnarchiveMemory,
  renderActions,
  loadWorkbench,
  onPreviewSchedule,
  onCreateSchedule,
  onSetScheduleActive,
  onDeleteSchedule,
  onOpenSession,
  onResolveOrgHandoffShare,
  initialTab = 'settings',
  t,
}: EmployeeSettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<'settings' | 'workbench'>(initialTab)
  const [syncedProfile, setSyncedProfile] = useState<AssistantProfile>(profile)
  const effectiveProfile = syncedProfile.id === profile.id && syncedProfile.revision >= profile.revision
    ? syncedProfile
    : profile

  const [selectedModelKey, setSelectedModelKey] = useState(() => modelRouteValue(conversation?.modelOverride))
  const [profileModelKey, setProfileModelKey] = useState(() => modelRouteValue(effectiveProfile.defaultModel))

  const [roleEditorOpen, setRoleEditorOpen] = useState(false)
  const [draftName, setDraftName] = useState(effectiveProfile.name)
  const [draftResponsibility, setDraftResponsibility] = useState(effectiveProfile.responsibility)
  const [draftInstructions, setDraftInstructions] = useState(effectiveProfile.instructions ?? '')
  const [roleSaving, setRoleSaving] = useState(false)
  const [roleError, setRoleError] = useState<AssistantLocaleKey | null>(null)
  const roleBaselineRef = useRef<RoleEditingBaseline>({
    revision: effectiveProfile.revision,
    name: effectiveProfile.name,
    responsibility: effectiveProfile.responsibility,
    instructions: effectiveProfile.instructions,
  })

  const [avatarSaving, setAvatarSaving] = useState(false)
  const [modelError, setModelError] = useState<AssistantLocaleKey | null>(null)
  const [conflictState, setConflictState] = useState<ConflictState | null>(null)
  const [reconciling, setReconciling] = useState(false)

  const [memories, setMemories] = useState<readonly MemoryEntry[]>([])
  const [memoryLoadFailed, setMemoryLoadFailed] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(true)
  const [workLocationOpen, setWorkLocationOpen] = useState(false)

  const avatarBusy = useRef(false)
  const modelBusy = useRef(false)
  const roleBusy = useRef(false)
  const mounted = useRef(true)
  const activeProfileIdRef = useRef(profile.id)
  const requestSeqRef = useRef(0)
  const memorySeqRef = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      requestSeqRef.current++
      memorySeqRef.current++
    }
  }, [])

  // Reset per-employee draft and discard late responses whenever the displayed employee changes.
  useEffect(() => {
    if (activeProfileIdRef.current !== profile.id) {
      activeProfileIdRef.current = profile.id
      requestSeqRef.current++
      setSyncedProfile(profile)
      setRoleEditorOpen(false)
      setDraftName(profile.name)
      setDraftResponsibility(profile.responsibility)
      setDraftInstructions(profile.instructions ?? '')
      roleBaselineRef.current = {
        revision: profile.revision,
        name: profile.name,
        responsibility: profile.responsibility,
        instructions: profile.instructions,
      }
      setRoleError(null)
      setModelError(null)
      setConflictState(null)
      setReconciling(false)
      setProfileModelKey(modelRouteValue(profile.defaultModel))
      return
    }
    if (profile.revision >= syncedProfile.revision) {
      setSyncedProfile(profile)
      if (!roleEditorOpen && conflictState === null) {
        setDraftName(profile.name)
        setDraftResponsibility(profile.responsibility)
        setDraftInstructions(profile.instructions ?? '')
        roleBaselineRef.current = {
          revision: profile.revision,
          name: profile.name,
          responsibility: profile.responsibility,
          instructions: profile.instructions,
        }
      }
    }
  }, [profile, syncedProfile.revision, roleEditorOpen, conflictState])

  useEffect(() => {
    setSelectedModelKey(modelRouteValue(conversation?.modelOverride))
  }, [conversation?.modelOverride?.provider, conversation?.modelOverride?.model])

  useEffect(() => {
    setProfileModelKey(modelRouteValue(effectiveProfile.defaultModel))
  }, [effectiveProfile.defaultModel?.provider, effectiveProfile.defaultModel?.model])

  const isCurrentRequest = (targetProfileId: AssistantProfileId, seq: number): boolean =>
    mounted.current && activeProfileIdRef.current === targetProfileId && requestSeqRef.current === seq

  const refreshMemories = useCallback(async () => {
    if (!loadMemories) return
    const targetId = profile.id
    const seq = ++memorySeqRef.current
    try {
      const mems = await loadMemories({ kind: 'profile', profileId: targetId }, { includeArchived: true })
      if (mounted.current && activeProfileIdRef.current === targetId && seq === memorySeqRef.current) {
        setMemories(mems)
        setMemoryLoadFailed(false)
      }
    } catch (_error) {
      if (mounted.current && activeProfileIdRef.current === targetId && seq === memorySeqRef.current) {
        setMemoryLoadFailed(true)
      }
    }
  }, [loadMemories, profile.id])

  useEffect(() => {
    void refreshMemories()
  }, [refreshMemories])

  const handleRevisionConflict = async (
    targetId: AssistantProfileId,
    seq: number,
    pendingPatch: UpdateAssistantProfileOptions,
  ) => {
    if (!loadProfile) {
      if (isCurrentRequest(targetId, seq)) setModelError('deleteConflict')
      return
    }
    try {
      const latest = await loadProfile(targetId)
      if (!isCurrentRequest(targetId, seq)) return
      if (!latest || latest.deletedAt !== undefined) {
        setConflictState({ kind: 'deleted' })
        return
      }
      setConflictState({ kind: 'stale', latest, pendingPatch })
    } catch (_fetchError) {
      if (isCurrentRequest(targetId, seq)) setModelError('deleteConflict')
    }
  }

  const commitProfilePatch = async (
    patch: UpdateAssistantProfileOptions,
    expectedRevision: number,
  ): Promise<AssistantProfile | 'conflict' | 'error'> => {
    if (!onUpdateProfile) return 'error'
    const targetId = effectiveProfile.id
    const seq = ++requestSeqRef.current
    try {
      const updated = await onUpdateProfile(targetId, patch, expectedRevision)
      if (!isCurrentRequest(targetId, seq)) return 'error'
      if (updated) {
        setSyncedProfile(updated)
        onProfileSynced?.(updated)
        return updated
      }
      const nextInstructions = patch.instructions !== undefined
        ? (patch.instructions.trim() || undefined)
        : effectiveProfile.instructions
      const { instructions: _prevInst, ...baseProfile } = effectiveProfile
      const optimistic: AssistantProfile = {
        ...baseProfile,
        name: patch.name ?? effectiveProfile.name,
        responsibility: patch.responsibility ?? effectiveProfile.responsibility,
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel } : {}),
        ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
        ...(nextInstructions !== undefined ? { instructions: nextInstructions } : {}),
        revision: effectiveProfile.revision + 1,
      }
      setSyncedProfile(optimistic)
      return optimistic
    } catch (error) {
      if (!isCurrentRequest(targetId, seq)) return 'error'
      if (isRevisionConflict(error)) {
        await handleRevisionConflict(targetId, seq, patch)
        return 'conflict'
      }
      return 'error'
    }
  }

  const openRoleEditor = () => {
    roleBaselineRef.current = {
      revision: effectiveProfile.revision,
      name: effectiveProfile.name,
      responsibility: effectiveProfile.responsibility,
      instructions: effectiveProfile.instructions,
    }
    setDraftName(effectiveProfile.name)
    setDraftResponsibility(effectiveProfile.responsibility)
    setDraftInstructions(effectiveProfile.instructions ?? '')
    setRoleError(null)
    setRoleEditorOpen(true)
  }

  const buildRoleDiffPatch = (base: Pick<AssistantProfile, 'name' | 'responsibility' | 'instructions'>): UpdateAssistantProfileOptions => {
    const trimmedName = draftName.trim()
    const trimmedResp = draftResponsibility.trim()
    const trimmedInst = draftInstructions.trim()
    const normalizedInst = trimmedInst || undefined
    return {
      ...(trimmedName !== base.name ? { name: trimmedName } : {}),
      ...(trimmedResp !== base.responsibility ? { responsibility: trimmedResp } : {}),
      ...(normalizedInst !== base.instructions ? { instructions: trimmedInst } : {}),
    }
  }

  const saveRoleEdits = async () => {
    if (!onUpdateProfile || roleBusy.current) return
    const trimmedName = draftName.trim()
    const trimmedResp = draftResponsibility.trim()
    if (!trimmedName || !trimmedResp) {
      setRoleError('requiredNameAndResponsibility')
      return
    }
    const base = roleBaselineRef.current
    const patch = buildRoleDiffPatch(base)
    if (Object.keys(patch).length === 0) {
      setRoleError(null)
      setRoleEditorOpen(false)
      return
    }
    roleBusy.current = true
    setRoleSaving(true)
    setRoleError(null)
    setModelError(null)
    try {
      const outcome = await commitProfilePatch(patch, base.revision)
      if (!mounted.current || activeProfileIdRef.current !== effectiveProfile.id) return
      if (outcome === 'conflict') return
      if (outcome === 'error') {
        setRoleError('operationFailed')
        return
      }
      roleBaselineRef.current = {
        revision: outcome.revision,
        name: outcome.name,
        responsibility: outcome.responsibility,
        instructions: outcome.instructions,
      }
      setDraftName(outcome.name)
      setDraftResponsibility(outcome.responsibility)
      setDraftInstructions(outcome.instructions ?? '')
      setConflictState(null)
      setRoleEditorOpen(false)
    } finally {
      roleBusy.current = false
      if (mounted.current) setRoleSaving(false)
    }
  }

  const saveAvatar = async (value: string) => {
    if (!onUpdateProfile || avatarBusy.current || value === effectiveProfile.avatar) return
    avatarBusy.current = true
    setAvatarSaving(true)
    setModelError(null)
    try {
      const outcome = await commitProfilePatch({ avatar: value }, effectiveProfile.revision)
      if (mounted.current && outcome === 'error') setModelError('operationFailed')
    } finally {
      avatarBusy.current = false
      if (mounted.current) setAvatarSaving(false)
    }
  }

  const validSelection = (value: string) => {
    const selection = parseModelRoute(value)
    if (!selection || !availableModels.some(model => model.provider === selection.provider && model.id === selection.model)) {
      setModelError('invalidModelSelection')
      return undefined
    }
    return selection
  }

  const handleProfileModelChange = async (value: string) => {
    if (!onUpdateProfile || modelBusy.current) return
    const selection = validSelection(value)
    if (!selection) return
    modelBusy.current = true
    setModelError(null)
    try {
      const outcome = await commitProfilePatch({ defaultModel: selection }, effectiveProfile.revision)
      if (!mounted.current || activeProfileIdRef.current !== effectiveProfile.id) return
      if (outcome === 'error') {
        setModelError('operationFailed')
      } else if (outcome !== 'conflict') {
        setProfileModelKey(value)
        setConflictState(null)
      }
    } finally {
      modelBusy.current = false
    }
  }

  const handleConversationModelChange = async (value: string) => {
    if (modelBusy.current) return
    const selection = value === '' ? undefined : validSelection(value)
    if (value !== '' && !selection) return
    if ((value === '' && !onClearModelOverride) || (selection && !onSetModelOverride)) return
    modelBusy.current = true
    setModelError(null)
    try {
      if (selection) await onSetModelOverride?.(selection)
      else await onClearModelOverride?.()
      if (mounted.current) setSelectedModelKey(value)
    } catch (_error) {
      if (mounted.current) setModelError('operationFailed')
    } finally {
      modelBusy.current = false
    }
  }

  const applyLatestConflictSnapshot = () => {
    if (conflictState?.kind !== 'stale') return
    const latest = conflictState.latest
    setSyncedProfile(latest)
    onProfileSynced?.(latest)
    setDraftName(latest.name)
    setDraftResponsibility(latest.responsibility)
    setDraftInstructions(latest.instructions ?? '')
    roleBaselineRef.current = {
      revision: latest.revision,
      name: latest.name,
      responsibility: latest.responsibility,
      instructions: latest.instructions,
    }
    setProfileModelKey(modelRouteValue(latest.defaultModel))
    setConflictState(null)
    setRoleError(null)
    setModelError(null)
  }

  const overwriteWithDraft = async () => {
    if (conflictState?.kind !== 'stale' || !onUpdateProfile || reconciling) return
    const { latest, pendingPatch } = conflictState
    let overwritePatch: UpdateAssistantProfileOptions
    if (roleEditorOpen) {
      const trimmedName = draftName.trim()
      const trimmedResp = draftResponsibility.trim()
      if (!trimmedName || !trimmedResp) {
        setRoleError('requiredNameAndResponsibility')
        return
      }
      overwritePatch = {
        ...pendingPatch,
        ...buildRoleDiffPatch(latest),
      }
    } else {
      overwritePatch = pendingPatch
    }
    if (Object.keys(overwritePatch).length === 0) {
      applyLatestConflictSnapshot()
      setRoleEditorOpen(false)
      return
    }
    setReconciling(true)
    setRoleError(null)
    setModelError(null)
    try {
      const outcome = await commitProfilePatch(overwritePatch, latest.revision)
      if (!mounted.current || activeProfileIdRef.current !== effectiveProfile.id) return
      if (outcome === 'conflict') return
      if (outcome === 'error') {
        setModelError('operationFailed')
        return
      }
      roleBaselineRef.current = {
        revision: outcome.revision,
        name: outcome.name,
        responsibility: outcome.responsibility,
        instructions: outcome.instructions,
      }
      setDraftName(outcome.name)
      setDraftResponsibility(outcome.responsibility)
      setDraftInstructions(outcome.instructions ?? '')
      setProfileModelKey(modelRouteValue(outcome.defaultModel))
      setConflictState(null)
      setRoleEditorOpen(false)
    } finally {
      if (mounted.current) setReconciling(false)
    }
  }

  const activeMemoriesCount = memories.filter(item => item.removedAt === undefined && item.archivedAt === undefined).length
  const defaultModelSummary = formatModelLabel(effectiveProfile.defaultModel, availableModels, modelsStatus, t)
  const showModelStatusBar = (onUpdateProfile !== undefined || (conversation !== undefined && onSetModelOverride !== undefined))
    && modelsStatus !== 'ready'

  return (
    <div className={css.content} data-settings-variant={variant}>
      <section className={css.heroCard}>
        <div className={css.heroTop}>
          <EntityAvatar name={effectiveProfile.name} identity={effectiveProfile.id} avatar={effectiveProfile.avatar} />
          <div className={css.heroIdentity}>
            <div className={css.heroNameRow}>
              <h3 className={css.heroName}>{effectiveProfile.name}</h3>
              {effectiveProfile.archivedAt !== undefined && (
                <span className={css.badge}>{t('archivedEntity')}</span>
              )}
            </div>
            {effectiveProfile.responsibility && (
              <p className={css.heroResponsibility}>{effectiveProfile.responsibility}</p>
            )}
          </div>
          {variant === 'directory' && onStartChat && (
            <button
              type="button"
              className={css.primaryButton}
              data-testid="employee-settings-start-chat"
              disabled={effectiveProfile.archivedAt !== undefined}
              onClick={() => { void onStartChat(effectiveProfile.id) }}
            >
              {t('startChat')}
            </button>
          )}
        </div>
        {onUpdateProfile && (
          <AvatarPicker
            name={effectiveProfile.name}
            identity={effectiveProfile.id}
            value={effectiveProfile.avatar ?? DEFAULT_AVATAR}
            disabled={avatarSaving || conflictState?.kind === 'deleted'}
            onChange={(value) => { void saveAvatar(value) }}
            t={t}
          />
        )}
        {renderActions && (
          <div className={css.actionsSlot} data-testid="assistant-detail-actions-slot">
            {renderActions()}
          </div>
        )}
      </section>

      {loadWorkbench && (
        <div className={css.tabBar} role="tablist" aria-label={t('drawerTitle')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'settings'}
            data-testid="employee-tab-settings"
            className={activeTab === 'settings' ? css.tabButtonActive : css.tabButton}
            onClick={() => { setActiveTab('settings') }}
          >
            {t('tabEmployeeSettings')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'workbench'}
            data-testid="employee-tab-workbench"
            className={activeTab === 'workbench' ? css.tabButtonActive : css.tabButton}
            onClick={() => { setActiveTab('workbench') }}
          >
            {t('tabEmployeeWorkbench')}
          </button>
        </div>
      )}

      {loadWorkbench && activeTab === 'workbench' ? (
        <EmployeeWorkbenchPanel
          key={effectiveProfile.id}
          profileId={effectiveProfile.id}
          loadWorkbench={loadWorkbench}
          onPreviewSchedule={onPreviewSchedule}
          onCreateSchedule={onCreateSchedule}
          onSetScheduleActive={onSetScheduleActive}
          onDeleteSchedule={onDeleteSchedule}
          onOpenSession={onOpenSession}
          onResolveOrgHandoffShare={onResolveOrgHandoffShare}
          t={t}
        />
      ) : (
        <>
          {conflictState?.kind === 'deleted' && (
            <div className={css.conflictBox} role="alert" data-testid="profile-conflict-deleted">
              <p className={css.conflictMessage}>{t('profileDeletedConflictAlert')}</p>
            </div>
          )}

          {conflictState?.kind === 'stale' && (
            <div className={css.conflictBox} role="alert" data-testid="profile-conflict-stale">
              <p className={css.conflictMessage}>
                {t('profileConflictAlert').replace('{revision}', String(conflictState.latest.revision))}
              </p>
              <div className={css.conflictLatest}>
                <span className={css.conflictLatestTitle}>{t('profileConflictLatestValues')}</span>
                <p className={css.conflictLatestLine}>{t('name')}: {conflictState.latest.name}</p>
                <p className={css.conflictLatestLine}>{t('responsibility')}: {conflictState.latest.responsibility}</p>
                {conflictState.latest.instructions && (
                  <p className={css.conflictLatestLine}>{t('instructions')}: {conflictState.latest.instructions}</p>
                )}
                <p className={css.conflictLatestLine}>
                  {t('defaultModel')}: {formatModelLabel(conflictState.latest.defaultModel, availableModels, modelsStatus, t)}
                </p>
              </div>
              <div className={css.conflictActions}>
                <button
                  type="button"
                  className={css.secondaryButton}
                  data-testid="conflict-use-latest"
                  disabled={reconciling}
                  onClick={applyLatestConflictSnapshot}
                >
                  {t('profileConflictUseLatest')}
                </button>
                <button
                  type="button"
                  className={css.primaryButton}
                  data-testid="conflict-overwrite"
                  disabled={reconciling}
                  onClick={() => { void overwriteWithDraft() }}
                >
                  {t('profileConflictOverwrite')}
                </button>
              </div>
            </div>
          )}

          {modelError && <div className={css.alert} role="alert">{t(modelError)}</div>}
          {memoryLoadFailed && <div className={css.alert} role="alert">{t('memoriesLoadFailed')}</div>}

          {showModelStatusBar && (
            <div className={css.statusRow}>
              <span className={css.statusText}>
                {modelsStatus === 'loading' ? t('selectorLoading') : t('modelsLoadFailed')}
              </span>
              {modelsStatus === 'error' && onRetryModels && (
                <button
                  type="button"
                  className={css.secondaryButton}
                  data-testid="retry-models-button"
                  onClick={onRetryModels}
                >
                  {t('selectorRetry')}
                </button>
              )}
            </div>
          )}

          <div className={css.settingsGroups}>
            <section className={css.groupRow} data-testid="settings-group-role">
              <div className={css.groupRowHeader}>
                <div className={css.groupRowMeta}>
                  <span className={css.groupTitle}>{t('sectionRoleAndInstructions')}</span>
                  <span className={css.groupSummary}>
                    {`${effectiveProfile.name} · ${t('memoryRevisionLabel')} ${effectiveProfile.revision}`}
                  </span>
                </div>
                {onUpdateProfile && (
                  <button
                    type="button"
                    className={css.secondaryButton}
                    data-testid="edit-role-section-button"
                    onClick={() => {
                      if (roleEditorOpen) {
                        setRoleEditorOpen(false)
                        setRoleError(null)
                      } else {
                        openRoleEditor()
                      }
                    }}
                  >
                    {t(roleEditorOpen ? 'collapseSection' : 'editSection')}
                  </button>
                )}
              </div>

              {!roleEditorOpen ? (
                <div className={css.groupBody}>
                  <p className={css.text}>{effectiveProfile.instructions || t('instructionsUnset')}</p>
                </div>
              ) : (
                <form
                  className={css.editorForm}
                  onSubmit={(event) => {
                    event.preventDefault()
                    void saveRoleEdits()
                  }}
                >
                  {roleError && <div className={css.alert} role="alert">{t(roleError)}</div>}
                  <label className={css.field}>
                    <span className={css.label}>{t('name')}</span>
                    <input
                      className={css.input}
                      data-testid="settings-edit-name"
                      type="text"
                      value={draftName}
                      onChange={(event) => { setDraftName(event.target.value) }}
                      disabled={roleSaving}
                    />
                  </label>
                  <label className={css.field}>
                    <span className={css.label}>{t('responsibility')}</span>
                    <input
                      className={css.input}
                      data-testid="settings-edit-responsibility"
                      type="text"
                      value={draftResponsibility}
                      onChange={(event) => { setDraftResponsibility(event.target.value) }}
                      disabled={roleSaving}
                    />
                  </label>
                  <label className={css.field}>
                    <span className={css.label}>{t('instructions')}</span>
                    <textarea
                      className={css.textarea}
                      data-testid="settings-edit-instructions"
                      rows={4}
                      value={draftInstructions}
                      onChange={(event) => { setDraftInstructions(event.target.value) }}
                      disabled={roleSaving}
                    />
                  </label>
                  <div className={css.editorActions}>
                    <button
                      type="button"
                      className={css.secondaryButton}
                      data-testid="settings-cancel-role"
                      disabled={roleSaving}
                      onClick={() => {
                        setRoleEditorOpen(false)
                        setRoleError(null)
                      }}
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="submit"
                      className={css.primaryButton}
                      data-testid="settings-save-role"
                      disabled={roleSaving || conflictState?.kind === 'deleted'}
                    >
                      {t('save')}
                    </button>
                  </div>
                </form>
              )}
            </section>

            {(effectiveProfile.defaultModel !== undefined || onUpdateProfile !== undefined) && (
              <section className={css.groupRow} data-testid="settings-group-model">
                <div className={css.groupRowHeader}>
                  <div className={css.groupRowMeta}>
                    <span className={css.groupTitle}>{t('sectionDefaultModel')}</span>
                    <span className={css.groupSummary}>{defaultModelSummary}</span>
                  </div>
                </div>
                <div className={css.groupBody}>
                  {onUpdateProfile ? (
                    <ModelSelect
                      className={css.select}
                      testId="profile-model-select"
                      options={availableModels}
                      catalogStatus={modelsStatus}
                      value={profileModelKey}
                      onChange={(value) => { void handleProfileModelChange(value) }}
                      t={t}
                      unsetLabel={t('defaultModelUnset')}
                    />
                  ) : (
                    effectiveProfile.defaultModel && (
                      <p className={css.text}>{defaultModelSummary}</p>
                    )
                  )}
                </div>
              </section>
            )}

            {conversation && onSetModelOverride && (
              <section className={css.conversationGroup} data-testid="conversation-only-section">
                <div className={css.groupHeader}>
                  <span className={css.groupTitle}>{t('sectionConversationOnly')}</span>
                  <span className={css.groupHint}>{t('conversationOnlyHint')}</span>
                </div>
                <div className={css.section}>
                  <span className={css.label}>{t('conversationModel')}</span>
                  <ModelSelect
                    className={css.select}
                    testId="conversation-model-select"
                    options={availableModels}
                    catalogStatus={modelsStatus}
                    value={selectedModelKey}
                    onChange={(value) => { void handleConversationModelChange(value) }}
                    t={t}
                    unsetLabel={t('inheritProfileModel')}
                    keepUnset
                  />
                </div>
              </section>
            )}

            {loadMemories && (
              <section className={css.groupRow} data-testid="settings-group-memory">
                <div className={css.groupRowHeader}>
                  <div className={css.groupRowMeta}>
                    <span className={css.groupTitle}>{t('sectionEmployeeMemory')}</span>
                    <span className={css.groupSummary}>
                      {t('memoryCountSummary').replace('{count}', String(activeMemoriesCount))}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={css.secondaryButton}
                    data-testid="toggle-memory-section-button"
                    onClick={() => { setMemoryOpen(prev => !prev) }}
                  >
                    {t(memoryOpen ? 'collapseSection' : 'editSection')}
                  </button>
                </div>
                {memoryOpen && (
                  <div className={css.groupBody}>
                    <MemoryPanel
                      scope={{ kind: 'profile', profileId: effectiveProfile.id }}
                      memories={memories}
                      onSaveMemory={
                        onSaveMemory
                          ? async (text) => {
                            await onSaveMemory({ kind: 'profile', profileId: effectiveProfile.id }, text)
                            await refreshMemories()
                          }
                          : undefined
                      }
                      onUpdateMemory={
                        onUpdateMemory
                          ? async (id, text, rev) => {
                            await onUpdateMemory(id, text, rev)
                            await refreshMemories()
                          }
                          : undefined
                      }
                      onRemoveMemory={
                        onRemoveMemory
                          ? async (id, rev) => {
                            await onRemoveMemory(id, rev)
                            await refreshMemories()
                          }
                          : undefined
                      }
                      onArchiveMemory={
                        onArchiveMemory
                          ? async (id, rev) => {
                            await onArchiveMemory(id, rev)
                            await refreshMemories()
                          }
                          : undefined
                      }
                      onUnarchiveMemory={
                        onUnarchiveMemory
                          ? async (id, rev) => {
                            await onUnarchiveMemory(id, rev)
                            await refreshMemories()
                          }
                          : undefined
                      }
                      t={t}
                    />
                  </div>
                )}
              </section>
            )}

            <section className={css.groupRow} data-testid="settings-group-work-location">
              <div className={css.groupRowHeader}>
                <div className={css.groupRowMeta}>
                  <span className={css.groupTitle}>{t('sectionWorkLocation')}</span>
                  <span className={css.groupSummary}>{t('workLocationSummary')}</span>
                </div>
                <button
                  type="button"
                  className={css.secondaryButton}
                  data-testid="toggle-work-location-button"
                  onClick={() => { setWorkLocationOpen(prev => !prev) }}
                >
                  {t(workLocationOpen ? 'collapseSection' : 'details')}
                </button>
              </div>
              {workLocationOpen && (
                <div className={css.groupBody}>
                  <p className={css.text}>{t('workLocationDetail')}</p>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}

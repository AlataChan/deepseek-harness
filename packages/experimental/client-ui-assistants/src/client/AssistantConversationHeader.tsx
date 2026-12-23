import { EntityAvatar } from './EntityAvatar.tsx'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {
  AssistantConversation,
  AssistantConversationId,
  AssistantModelSelection,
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
  UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssistantModelOption, LoadModelsOptions, ModelCatalogStatus } from './models.ts'
import { NS } from './locales.ts'
import { AssistantDetailDrawer } from './AssistantDetailDrawer.tsx'
import css from './AssistantConversationHeader.module.css'

/** Injected operations for Assistant Conversation Header. */
export interface AssistantConversationHeaderInjected {
  sessionId: SessionId
  loadConversation: (sessionId: SessionId) => Promise<AssistantConversation | undefined>
  loadProfile: (profileId: AssistantProfileId) => Promise<AssistantProfile | undefined>
  loadModels: (signal?: AbortSignal, options?: LoadModelsOptions) => Promise<readonly AssistantModelOption[]>
  bindingChanges?: { subscribe: (listener: () => void) => () => void; getSnapshot: () => number } | undefined
  onStartNewTopic?: ((profileId: AssistantProfileId) => Promise<void>) | undefined
  onSetModelOverride?:
    ((id: AssistantConversationId, model: AssistantModelSelection) => Promise<AssistantConversation | undefined>) | undefined
  onClearModelOverride?: ((id: AssistantConversationId) => Promise<AssistantConversation | undefined>) | undefined
  onUpdateProfile?:
    ((id: AssistantProfileId, options: UpdateAssistantProfileOptions, expectedRevision?: number) => Promise<AssistantProfile | undefined>)
    | undefined
  loadMemories?: ((scope: MemoryScope, options?: ListMemoryOptions) => Promise<readonly MemoryEntry[]>) | undefined
  onSaveMemory?: ((scope: MemoryScope, text: string) => Promise<void>) | undefined
  onUpdateMemory?: ((id: MemoryEntryId, text: string, expectedRevision: number) => Promise<void>) | undefined
  onRemoveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onArchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onUnarchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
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

/** Component props for AssistantConversationHeader. */
export type AssistantConversationHeaderProps = PropsRuntime<'conversation.session.header.actions'> &
  AssistantConversationHeaderInjected &
  PropsLocale<typeof NS>

const noBindingChanges = { subscribe: (_listener: () => void) => () => {}, getSnapshot: () => 0 }

/**
 * Header actions for assistant-bound sessions: role badge, new topic, details drawer.
 * The header loads its own conversation, profile, and model catalog through
 * the injected loaders, so a cold-resumed session shows its profile once the
 * loader resolves.
 * @param props - session identity, loaders, and action callbacks.
 * @returns rendered header actions or null when unbound.
 */
export function AssistantConversationHeader({
  t,
  sessionId,
  loadConversation,
  loadProfile,
  loadModels,
  bindingChanges,
  onStartNewTopic,
  onSetModelOverride,
  onClearModelOverride,
  onUpdateProfile,
  loadMemories,
  onSaveMemory,
  onUpdateMemory,
  onRemoveMemory,
  onArchiveMemory,
  onUnarchiveMemory,
  loadWorkbench,
  onPreviewSchedule,
  onCreateSchedule,
  onSetScheduleActive,
  onDeleteSchedule,
  onOpenSession,
  onResolveOrgHandoffShare,
}: AssistantConversationHeaderProps) {
  const changes = bindingChanges ?? noBindingChanges
  const bindingRevision = useSyncExternalStore(changes.subscribe, changes.getSnapshot)
  const generation = useRef(0)
  const lastSessionIdRef = useRef<SessionId>(sessionId)
  const modelsGeneration = useRef(0)
  const activeModelAbort = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  const [conversation, setConversation] = useState<AssistantConversation | undefined>(undefined)
  const [profile, setProfile] = useState<AssistantProfile | undefined>(undefined)
  const [models, setModels] = useState<readonly AssistantModelOption[]>([])
  const [modelsStatus, setModelsStatus] = useState<ModelCatalogStatus>('loading')
  const [actionFailed, setActionFailed] = useState(false)
  const [modelsFailed, setModelsFailed] = useState(false)
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)

  useEffect(() => {
    const lifetime = new AbortController()
    const isCurrent = () => !lifetime.signal.aborted
    const sessionChanged = lastSessionIdRef.current !== sessionId
    generation.current++
    if (sessionChanged) {
      lastSessionIdRef.current = sessionId
      setProfile(undefined)
      setConversation(undefined)
      setIsDrawerOpen(false)
    }
    setActionFailed(false)
    void (async () => {
      const loadedConversation = await loadConversation(sessionId)
      if (!isCurrent()) return
      setConversation(loadedConversation)
      if (!loadedConversation) {
        setProfile(undefined)
        return
      }
      const loadedProfile = await loadProfile(loadedConversation.profileId)
      if (isCurrent()) setProfile(loadedProfile)
    })().catch(() => {
      if (isCurrent()) setActionFailed(true)
    })
    return () => {
      lifetime.abort()
      generation.current++
    }
  }, [loadConversation, loadProfile, sessionId, bindingRevision])

  const refreshModels = useCallback((options?: LoadModelsOptions) => {
    activeModelAbort.current?.abort()
    const controller = new AbortController()
    activeModelAbort.current = controller
    const requestGeneration = ++modelsGeneration.current
    setModelsStatus('loading')
    setModelsFailed(false)
    void loadModels(controller.signal, options)
      .then((next) => {
        if (mounted.current && !controller.signal.aborted && requestGeneration === modelsGeneration.current) {
          setModels(next)
          setModelsStatus('ready')
        }
      })
      .catch(() => {
        if (mounted.current && !controller.signal.aborted && requestGeneration === modelsGeneration.current) {
          setModels([])
          setModelsStatus('error')
          setModelsFailed(true)
        }
      })
      .finally(() => {
        if (activeModelAbort.current === controller) activeModelAbort.current = null
      })
  }, [loadModels])

  useEffect(() => {
    mounted.current = true
    refreshModels()
    return () => {
      mounted.current = false
      modelsGeneration.current++
      activeModelAbort.current?.abort()
      activeModelAbort.current = null
    }
  }, [refreshModels])

  useEffect(() => {
    if (!isDrawerOpen) return
    refreshModels({ fresh: true })
    return () => {
      modelsGeneration.current++
      activeModelAbort.current?.abort()
      activeModelAbort.current = null
    }
  }, [isDrawerOpen, refreshModels])

  if (!profile) return (actionFailed || modelsFailed) ? <p role="alert">{t('operationFailed')}</p> : null

  const handleSetModelOverride = async (model: ModelSelection) => {
    if (!conversation || !onSetModelOverride) return
    const request = generation.current
    const updated = await onSetModelOverride(conversation.id, model)
    if (updated && request === generation.current) setConversation(updated)
  }

  const handleClearModelOverride = async () => {
    if (!conversation || !onClearModelOverride) return
    const request = generation.current
    const updated = await onClearModelOverride(conversation.id)
    if (updated && request === generation.current) setConversation(updated)
  }

  const handleUpdateProfile = async (
    id: AssistantProfileId,
    options: UpdateAssistantProfileOptions,
    expectedRevision?: number,
  ): Promise<AssistantProfile | undefined> => {
    if (!onUpdateProfile) return undefined
    const request = generation.current
    const updated = await onUpdateProfile(id, options, expectedRevision)
    if (updated && request === generation.current) setProfile(updated)
    return updated
  }

  return (
    <div className={css.container}>
      {(actionFailed || modelsFailed) && <p role="alert">{t('operationFailed')}</p>}
      <span className={css.badge}>
        <EntityAvatar name={profile.name} avatar={profile.avatar} small />
        {profile.name}
      </span>

      {onStartNewTopic && (
        <button
          type="button"
          className={css.actionButton}
          onClick={() => {
            void onStartNewTopic(profile.id).catch(() => {
              setActionFailed(true)
            })
          }}
        >
          {t('newTopic')}
        </button>
      )}

      <button
        type="button"
        className={css.actionButton}
        onClick={() => {
          setIsDrawerOpen(true)
        }}
      >
        {t('details')}
      </button>

      <AssistantDetailDrawer
        variant="chat"
        isOpen={isDrawerOpen}
        onClose={() => {
          setIsDrawerOpen(false)
        }}
        profile={profile}
        conversation={conversation}
        availableModels={models}
        modelsStatus={modelsStatus}
        onRetryModels={() => { refreshModels({ fresh: true }) }}
        onSetModelOverride={onSetModelOverride ? handleSetModelOverride : undefined}
        onClearModelOverride={onClearModelOverride ? handleClearModelOverride : undefined}
        onUpdateProfile={onUpdateProfile ? handleUpdateProfile : undefined}
        loadProfile={loadProfile}
        onProfileSynced={(latest) => { setProfile(latest) }}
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
        t={t}
      />
    </div>
  )
}

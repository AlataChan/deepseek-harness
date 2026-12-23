import { type ReactNode, useEffect } from 'react'
import { isBehindModal } from '@deepseek-ai/dsh-client-ui-primitives'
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
  UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry'
import type { AssistantModelOption, ModelCatalogStatus } from './models.ts'
import type { AssistantLocaleKey } from './locales.ts'
import { EmployeeSettingsPanel, type EmployeeSettingsVariant } from './EmployeeSettingsPanel.tsx'
import css from './AssistantDetailDrawer.module.css'

/** Injected properties for the assistant detail drawer and directory settings sheet. */
export interface AssistantDetailDrawerProps {
  isOpen: boolean
  onClose: () => void
  /** Entry layout variant; defaults to `chat` when a conversation is provided, otherwise `directory`. */
  variant?: EmployeeSettingsVariant | undefined
  profile: AssistantProfile
  conversation?: AssistantConversation | undefined
  availableModels?: readonly AssistantModelOption[] | undefined
  modelsStatus?: ModelCatalogStatus | undefined
  onRetryModels?: (() => void) | undefined
  onStartChat?: ((profileId: AssistantProfileId) => Promise<void> | void) | undefined
  onSetModelOverride?: ((model: ModelSelection) => Promise<void>) | undefined
  onClearModelOverride?: (() => Promise<void>) | undefined
  onUpdateProfile?:
    | ((
      id: AssistantProfileId,
      options: UpdateAssistantProfileOptions,
      expectedRevision?: number,
    ) => Promise<AssistantProfile | undefined | void>)
    | undefined
  loadProfile?: ((id: AssistantProfileId) => Promise<AssistantProfile | undefined>) | undefined
  onProfileSynced?: ((profile: AssistantProfile) => void) | undefined
  loadMemories?: ((scope: MemoryScope, options?: ListMemoryOptions) => Promise<readonly MemoryEntry[]>) | undefined
  onSaveMemory?: ((scope: MemoryScope, text: string) => Promise<void>) | undefined
  onUpdateMemory?: ((id: MemoryEntryId, text: string, expectedRevision: number) => Promise<void>) | undefined
  onRemoveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onArchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  onUnarchiveMemory?: ((id: MemoryEntryId, expectedRevision: number) => Promise<void>) | undefined
  /** Optional cross-plugin action slot content rendered for this employee profile. */
  renderActions?: (() => ReactNode) | undefined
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
  initialTab?: 'settings' | 'workbench' | undefined
  t: (key: AssistantLocaleKey) => string
}

/**
 * Overlay container hosting {@link EmployeeSettingsPanel} with entry-specific width,
 * Escape/backdrop dismissal (IME-safe), back navigation, and platform titlebar clearance.
 * @param props - profile, optional conversation, and entry handlers.
 * @returns rendered dialog surface or null when closed.
 */
export function AssistantDetailDrawer(props: AssistantDetailDrawerProps) {
  const { isOpen, onClose, variant: explicitVariant, profile, conversation, t } = props
  const variant: EmployeeSettingsVariant = explicitVariant ?? (conversation ? 'chat' : 'directory')

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (event.isComposing) return
      if (isBehindModal(event.target instanceof HTMLElement ? event.target : null)) return
      if (document.querySelector('[data-shortcut-modal]')) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [isOpen, onClose])

  if (!isOpen) return null

  return (
    <div className={css.overlay} onClick={onClose} role="dialog" aria-modal="true">
      <div
        className={variant === 'directory' ? css.directorySheet : css.drawer}
        onClick={(event) => { event.stopPropagation() }}
      >
        <header className={css.header}>
          <div className={css.headerLeft}>
            {variant === 'directory' && (
              <button
                type="button"
                className={css.backButton}
                data-testid="directory-settings-back"
                onClick={onClose}
              >
                {t('backToDirectory')}
              </button>
            )}
            <h2 className={css.title}>{t('drawerTitle')}</h2>
          </div>
          <button
            type="button"
            className={css.closeButton}
            onClick={onClose}
            aria-label={t('cancel')}
          >
            ✕
          </button>
        </header>

        <EmployeeSettingsPanel
          key={`${profile.id}:${conversation?.id ?? ''}`}
          variant={variant}
          profile={profile}
          conversation={conversation}
          availableModels={props.availableModels}
          modelsStatus={props.modelsStatus}
          onRetryModels={props.onRetryModels}
          onStartChat={props.onStartChat}
          onSetModelOverride={props.onSetModelOverride}
          onClearModelOverride={props.onClearModelOverride}
          onUpdateProfile={props.onUpdateProfile}
          loadProfile={props.loadProfile}
          onProfileSynced={props.onProfileSynced}
          loadMemories={props.loadMemories}
          onSaveMemory={props.onSaveMemory}
          onUpdateMemory={props.onUpdateMemory}
          onRemoveMemory={props.onRemoveMemory}
          onArchiveMemory={props.onArchiveMemory}
          onUnarchiveMemory={props.onUnarchiveMemory}
          renderActions={props.renderActions}
          loadWorkbench={props.loadWorkbench}
          onPreviewSchedule={props.onPreviewSchedule}
          onCreateSchedule={props.onCreateSchedule}
          onSetScheduleActive={props.onSetScheduleActive}
          onDeleteSchedule={props.onDeleteSchedule}
          onOpenSession={props.onOpenSession
            ? (targetSessionId) => {
              onClose()
              props.onOpenSession?.(targetSessionId)
            }
            : undefined}
          onResolveOrgHandoffShare={props.onResolveOrgHandoffShare}
          initialTab={props.initialTab}
          t={t}
        />
      </div>
    </div>
  )
}

/** Workspace selection and assistant binding for one new conversation. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { AssistantProfileId } from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import type { AssistantClientOps } from './mount.ts'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

/** Workspace choice awaiting confirmation before any Session is created. */
export interface AssistantWorkspaceRequest {
  readonly profileId: AssistantProfileId
  readonly busy: boolean
}

/** Launch origin controlling workspace confirmation and blank-session reuse. */
export type AssistantLaunchSource = 'composer' | 'directory' | 'new-topic'

/** Options for launching or binding an assistant conversation. */
export interface AssistantLaunchOptions {
  readonly newTopic?: boolean | undefined
  readonly source?: AssistantLaunchSource | undefined
}

/** Structural read-only snapshot of live composer input state inspected before directory reuse. */
interface LiveComposerInputSnapshot {
  readonly draft?: unknown
  readonly attachmentIds?: unknown
  readonly occurrences?: unknown
  readonly queue?: unknown
  readonly phase?: unknown
  readonly claim?: unknown
}

/** Optional conversation input service surface inspected without taking a hard dependency. */
interface ConversationInputInspector {
  readonly input?: {
    readonly for?: (actx: Context) => {
      readonly state?: {
        readonly getSnapshot?: () => LiveComposerInputSnapshot | undefined
      }
    }
  }
}

/** Creates workspace-owned Sessions and binds their assistant before navigation. */
export class AssistantConversationLauncher {
  private request: AssistantWorkspaceRequest | null = null
  private resolveChoice: ((workspace: WorkspaceView | undefined) => void) | undefined
  private readonly listeners = new Set<() => void>()
  private active: Promise<void> | undefined
  private activeProfile: AssistantProfileId | undefined
  private activeNewTopic = false
  private activeSource: AssistantLaunchSource = 'composer'
  private disposed = false
  private revision = 0

  /**
   * @param ctx - Client services.
   * @param ops - assistant operations.
   */
  constructor(private readonly ctx: Context, private readonly ops: AssistantClientOps) {}

  /**
   * Read the workspace confirmation state.
   * @returns the pending workspace choice, if any.
   */
  readonly getSnapshot = (): AssistantWorkspaceRequest | null => this.request
  /**
   * Read the binding invalidation counter.
   * @returns the number of completed assistant bindings in this Client.
   */
  readonly getBindingRevision = (): number => this.revision
  /**
   * Observe workspace choices and completed bindings.
   * @param listener - change callback.
   * @returns callback disposer.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Confirm or cancel the pending workspace choice.
   * @param workspace - selected Workspace; absent cancels without creating a Session.
   */
  choose(workspace?: WorkspaceView): void {
    if (!this.resolveChoice) return
    const resolve = this.resolveChoice
    this.resolveChoice = undefined
    this.request = this.request && workspace ? { ...this.request, busy: true } : null
    this.notify()
    resolve(workspace)
  }

  /**
   * Bind a pristine selected Session, or create a fresh Session in the chosen Workspace.
   * Repeated clicks share this operation; another assistant cannot replace a pending selection.
   * @param profileId - selected assistant.
   * @param newTopicOrOptions - force a fresh Session or provide explicit launch source options.
   * @returns completion after binding and navigation, or workspace-choice cancellation.
   */
  start(profileId: AssistantProfileId, newTopicOrOptions: boolean | AssistantLaunchOptions = false): Promise<void> {
    const newTopic = typeof newTopicOrOptions === 'boolean'
      ? newTopicOrOptions
      : newTopicOrOptions.newTopic === true || newTopicOrOptions.source === 'new-topic'
    const source: AssistantLaunchSource = typeof newTopicOrOptions === 'boolean'
      ? (newTopic ? 'new-topic' : 'composer')
      : (newTopicOrOptions.source ?? (newTopic ? 'new-topic' : 'composer'))

    if (this.disposed) return Promise.reject(new Error('Assistant navigation disposed'))
    if (this.active) {
      return this.activeProfile === profileId && this.activeNewTopic === newTopic && this.activeSource === source
        ? this.active
        : Promise.reject(new Error('Another assistant selection is pending'))
    }
    this.activeProfile = profileId
    this.activeNewTopic = newTopic
    this.activeSource = source
    const navigation = this.ctx.layout.beginNavigation()
    const cancel = () => { this.choose() }
    navigation.addEventListener('abort', cancel, { once: true })
    this.active = this.launch(profileId, newTopic, source, navigation).finally(() => {
      navigation.removeEventListener('abort', cancel)
      this.active = undefined
      this.activeProfile = undefined
      this.request = null
      this.notify()
    })
    return this.active
  }

  /**
   * Cancel a blank Session's assistant binding or open a fresh ordinary Session beside its history.
   * @param sessionId - Session whose current assistant the user is leaving.
   * @returns completion after durable unbinding or navigation to an ordinary Session.
   */
  useOrdinary(sessionId: SessionId): Promise<void> {
    if (this.disposed || this.active) return Promise.reject(new Error('Assistant navigation unavailable'))
    const navigation = this.ctx.layout.beginNavigation()
    this.active = (async () => {
      const sessions = this.ctx.reflect.get('sessions') as ISessions
      const row = sessions.list.getSnapshot().byId[sessionId]
      const registry = this.ctx.workspaces.list.getSnapshot()
      if (!row || row.running || registry.phase !== 'ready') throw new Error('Stop the running task first')
      const workspace = registry.items.find(item => item.sessionIds.includes(sessionId))
      if (!workspace) throw new Error('Session workspace is unavailable')
      const team = row.blank ? await this.ops.getTeamBySession?.(sessionId) : undefined
      if (row.blank && !team) {
        if (!this.ops.clearConversationBinding) throw new Error('Assistant unbinding unavailable')
        await this.ops.clearConversationBinding(sessionId)
        this.revision++
        this.notify()
        if (this.isCurrent(navigation)) this.ctx.uiWorkspace.openSession(sessionId)
      } else {
        const ordinaryId = await sessions.create({ workspaceId: workspace.workspaceId })
        if (this.isCurrent(navigation)) this.ctx.uiWorkspace.openSession(ordinaryId)
      }
    })().finally(() => { this.active = undefined; this.notify() })
    return this.active
  }

  /** Cancel a pending choice and suppress navigation after plugin disposal. */
  dispose(): void {
    this.disposed = true
    this.choose()
    this.listeners.clear()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener() }
      catch (error) { console.error('Assistant navigation subscriber failed:', error) }
    }
  }

  private isCurrent(navigation: AbortSignal): boolean {
    return !this.disposed && !navigation.aborted
  }

  /**
   * Verify that a blank session holds neither persisted draft content (text, references, quotes)
   * nor live composer text, references, quotes, queued messages, or runtime-only attachments.
   * Returns false whenever state is non-empty OR cannot be verified.
   */
  private isSessionDraftAndAttachmentsVerifiedEmpty(sessionId: SessionId, sessions: ISessions): boolean {
    if (typeof localStorage === 'undefined') return false
    try {
      const raw = localStorage.getItem(`dsh.conversation.${sessionId}`)
      if (raw !== null) {
        const stored: unknown = JSON.parse(raw)
        if (typeof stored !== 'object' || stored === null) return false
        if ('draft' in stored) {
          const draft = (stored as { draft?: unknown }).draft
          if (draft === undefined || draft === null || draft === '') {
            // Persisted draft is explicitly empty.
          } else if (typeof draft === 'string') {
            if (draft.length > 0) return false
          } else if (typeof draft === 'object') {
            const record = draft as { text?: unknown; references?: unknown; quotes?: unknown }
            if (typeof record.text !== 'string' || record.text.length > 0) return false
            if (record.references !== undefined && (!Array.isArray(record.references) || record.references.length > 0)) {
              return false
            }
            if (record.quotes !== undefined && (!Array.isArray(record.quotes) || record.quotes.length > 0)) {
              return false
            }
          } else {
            return false
          }
        }
      }
    } catch (_storageError) {
      // Unreadable or malformed storage leaves persisted draft state unverified.
      return false
    }

    const sessionBindingLookup = (sessions as { binding?: (id: SessionId) => { ctx: Context } | undefined }).binding
    const conversationService = (this.ctx as { get?: (name: string) => unknown }).get?.('conversation') as
      | ConversationInputInspector
      | undefined
    if (typeof sessionBindingLookup !== 'function' || typeof conversationService?.input?.for !== 'function') {
      return false
    }

    const binding = sessionBindingLookup.call(sessions, sessionId)
    if (binding !== undefined) {
      try {
        const snap = conversationService.input.for(binding.ctx).state?.getSnapshot?.()
        if (!snap) return false
        if (typeof snap.draft !== 'string' || snap.draft.length > 0) return false
        if (!Array.isArray(snap.attachmentIds) || snap.attachmentIds.length > 0) return false
        if (!Array.isArray(snap.occurrences) || snap.occurrences.length > 0) return false
        if (!Array.isArray(snap.queue) || snap.queue.length > 0) return false
        if (snap.phase !== 'plain' || snap.claim !== undefined) return false
      } catch (_liveInputError) {
        // If the live input shell cannot be queried cleanly, treat state as unverified.
        return false
      }
    }
    return true
  }

  private async launch(
    profileId: AssistantProfileId,
    newTopic: boolean,
    source: AssistantLaunchSource,
    navigation: AbortSignal,
  ): Promise<void> {
    const createConversation = newTopic ? this.ops.startNewTopic : this.ops.createConversation
    if (!createConversation || !this.ops.getConversationBySession) throw new Error('Assistant binding unavailable')
    // This browser service differs from the Host Session registry sharing its name.
    const sessions = this.ctx.reflect.get('sessions') as ISessions
    const workspaces = this.ctx.workspaces
    const snapshot = sessions.list.getSnapshot()
    const selected = snapshot.ids.map(id => snapshot.byId[id]).find(row => (row?.retainedBy.mainView ?? 0) > 0)
    const registry = workspaces.list.getSnapshot()
    if (registry.phase !== 'ready' || snapshot.phase !== 'ready') throw new Error('Workspace list not ready')

    let workspace = source === 'directory'
      ? undefined
      : (selected && registry.items.find(item => item.sessionIds.includes(selected.id)))
    if (!workspace) {
      workspace = await new Promise<WorkspaceView | undefined>((resolve) => {
        this.resolveChoice = resolve
        this.request = { profileId, busy: false }
        this.notify()
      })
    }
    if (!workspace || !this.isCurrent(navigation)) return

    let sessionId = !newTopic && selected?.blank && !selected.running && !selected.parentId
      && workspace.sessionIds.includes(selected.id)
      ? selected.id
      : undefined
    if (sessionId !== undefined && source === 'directory' && !this.isSessionDraftAndAttachmentsVerifiedEmpty(sessionId, sessions)) {
      sessionId = undefined
    }
    if (sessionId !== undefined) {
      const [existing, existingTeam] = await Promise.all([
        this.ops.getConversationBySession(sessionId),
        this.ops.getTeamBySession?.(sessionId),
      ])
      const latest = sessions.list.getSnapshot().byId[sessionId]
      const stillVerifiedEmpty = source !== 'directory' || this.isSessionDraftAndAttachmentsVerifiedEmpty(sessionId, sessions)
      if (
        !latest?.blank ||
        latest.running ||
        latest.parentId ||
        !stillVerifiedEmpty ||
        existingTeam !== undefined ||
        (existing && existing.profileId !== profileId)
      ) {
        sessionId = undefined
      } else if (existing && !newTopic) {
        if (this.isCurrent(navigation)) this.ctx.uiWorkspace.openSession(sessionId)
        return
      }
    }
    if (newTopic) sessionId = undefined
    if (!this.isCurrent(navigation)) return
    sessionId ??= await sessions.create({ workspaceId: workspace.workspaceId })
    if (!this.isCurrent(navigation)) return
    const conversation = await createConversation(profileId, { rootSessionId: sessionId })
    if (conversation.rootSessionId !== sessionId || conversation.profileId !== profileId) {
      throw new Error('Assistant binding does not match the selected Session')
    }
    this.revision++
    this.notify()
    if (this.isCurrent(navigation)) this.ctx.uiWorkspace.openSession(sessionId)
  }
}

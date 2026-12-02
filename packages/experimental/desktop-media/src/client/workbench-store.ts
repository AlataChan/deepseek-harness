/**
 * Shared client state for the single-window Video Workbench, entry points, and Works badge.
 * @module @deepseek-ai/dsh-experimental-desktop-media/client/workbench-store
 */

import type { VideoProjectSource } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Authorized cached draft preview identity stored per project for return reacquisition. */
export interface ProjectPreviewIdentity {
  readonly artifactId: string
  readonly version: string
  readonly subtitleMode: 'burn-in' | 'external-srt'
  readonly stale?: boolean | undefined
}

/** Pending approval prompt displayed in the workbench overlay/approvals tab. */
export interface LiveApprovalPrompt {
  readonly callId: string
  readonly questions: readonly {
    readonly id: string
    readonly question: string
    readonly detail?: string | undefined
    readonly options?: readonly { readonly label: string; readonly description?: string | undefined }[] | undefined
  }[]
}

/** Per-project UI return state preserved across entry switches and source panel toggles. */
export interface ProjectEditorViewState {
  readonly selectedShotId?: string | undefined
  readonly previewPositionSeconds?: number | undefined
  readonly sourceOpen?: boolean | undefined
  readonly activeAspect?: 'landscape' | 'portrait' | undefined
  readonly activeTab?: 'timeline' | 'assets' | 'voice' | 'approvals' | 'export' | 'tools' | undefined
  readonly cachedPreview?: ProjectPreviewIdentity | undefined
  readonly overlay?: 'audition' | 'generation' | null | undefined
  readonly auditionVoiceId?: string | undefined
  readonly auditionText?: string | undefined
  readonly auditionAudioId?: string | undefined
  readonly generationMode?: 'still' | 'video' | 'speech' | undefined
  readonly generationProvider?: 'minimax' | 'seedance' | undefined
  readonly generationPrompt?: string | undefined
}

/** Pending project launch preset when opening the workbench. */
export interface WorkbenchLaunchIntent {
  readonly projectId?: string | undefined
  readonly mode?: 'home' | 'topic' | 'import' | undefined
  readonly returnSessionId?: SessionId | undefined
  readonly source?: VideoProjectSource | undefined
}

/** Ambient Works indicator summary surfaced while the workbench is closed. */
export interface WorkbenchActivitySummary {
  readonly activeJobs: number
  readonly pendingApprovals: number
}

/** Snapshot exposed by {@link WorkbenchStore}. */
export interface WorkbenchSnapshot {
  readonly openIntentVersion: number
  readonly selectedProjectId?: string | undefined
  readonly mode: 'home' | 'topic' | 'import'
  readonly returnSessionId?: SessionId | undefined
  readonly viewByProject: Readonly<Record<string, ProjectEditorViewState>>
  readonly activity: WorkbenchActivitySummary
}

interface LiveQuestionEntry {
  readonly prompt: LiveApprovalPrompt
  readonly resolve: (answers: readonly { readonly id: string; readonly selected: string[] }[]) => void
  readonly cancel: () => void
}

/** Reactive external store shared across desktop-media UI entry points. */
export class WorkbenchStore {
  private listeners = new Set<() => void>()
  private liveQuestionEntries = new Map<string, Map<string, LiveQuestionEntry>>()
  private snapshot: WorkbenchSnapshot = {
    openIntentVersion: 0,
    mode: 'home',
    viewByProject: {},
    activity: { activeJobs: 0, pendingApprovals: 0 },
  }

  /**
   * Read the current immutable workbench snapshot.
   * @returns current state snapshot.
   */
  getSnapshot = (): WorkbenchSnapshot => this.snapshot

  /**
   * Subscribe to workbench snapshot updates.
   * @param listener - callback invoked on state changes.
   * @returns unsubscribe disposer.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Navigate the store to a project or creation start view.
   * @param intent - target project, start mode, and optional return conversation.
   */
  open = (intent: WorkbenchLaunchIntent = {}): void => {
    this.snapshot = {
      ...this.snapshot,
      openIntentVersion: this.snapshot.openIntentVersion + 1,
      selectedProjectId: intent.projectId,
      mode: intent.mode ?? (intent.projectId === undefined ? 'home' : this.snapshot.mode),
      ...(intent.returnSessionId === undefined
        ? {}
        : { returnSessionId: intent.returnSessionId }),
    }
    this.emit()
  }

  /**
   * Select a project in the workbench without incrementing launch version unless changed.
   * @param projectId - target project identifier or undefined to return to start view.
   */
  selectProject = (projectId: string | undefined): void => {
    if (this.snapshot.selectedProjectId === projectId) return
    this.snapshot = {
      ...this.snapshot,
      selectedProjectId: projectId,
      mode: 'home',
    }
    this.emit()
  }

  /**
   * Record per-project shot, preview position, or panel state for lossless round-trip restoration.
   * @param projectId - project whose UI state changed.
   * @param partial - fields to merge for that project.
   */
  updateProjectView = (projectId: string, partial: Partial<ProjectEditorViewState>): void => {
    const prev = this.snapshot.viewByProject[projectId] ?? {}
    const next: ProjectEditorViewState = {
      ...prev,
      ...partial,
    }
    if (
      prev.selectedShotId === next.selectedShotId
      && prev.previewPositionSeconds === next.previewPositionSeconds
      && prev.sourceOpen === next.sourceOpen
      && prev.activeAspect === next.activeAspect
      && prev.activeTab === next.activeTab
      && prev.overlay === next.overlay
      && prev.auditionVoiceId === next.auditionVoiceId
      && prev.auditionText === next.auditionText
      && prev.auditionAudioId === next.auditionAudioId
      && prev.generationMode === next.generationMode
      && prev.generationProvider === next.generationProvider
      && prev.generationPrompt === next.generationPrompt
      && prev.cachedPreview?.artifactId === next.cachedPreview?.artifactId
      && prev.cachedPreview?.version === next.cachedPreview?.version
      && prev.cachedPreview?.subtitleMode === next.cachedPreview?.subtitleMode
      && prev.cachedPreview?.stale === next.cachedPreview?.stale
    ) {
      return
    }
    this.snapshot = {
      ...this.snapshot,
      viewByProject: {
        ...this.snapshot.viewByProject,
        [projectId]: next,
      },
    }
    this.emit()
  }

  /**
   * Update background job and pending approval counts surfaced on the Works trigger.
   * @param activity - active job and approval counts.
   */
  setActivity = (activity: WorkbenchActivitySummary): void => {
    if (
      this.snapshot.activity.activeJobs === activity.activeJobs
      && this.snapshot.activity.pendingApprovals === activity.pendingApprovals
    ) {
      return
    }
    this.snapshot = {
      ...this.snapshot,
      activity,
    }
    this.emit()
  }

  /**
   * List pending waterfall user-question prompts currently queued for a session.
   * @param sessionId - backing session identifier.
   * @returns active live waterfall prompts.
   */
  liveQuestionsFor = (sessionId: SessionId): readonly LiveApprovalPrompt[] => {
    const byCall = this.liveQuestionEntries.get(sessionId)
    if (byCall === undefined || byCall.size === 0) return []
    return Array.from(byCall.values(), entry => entry.prompt)
  }

  /**
   * Register a live waterfall user-question request for a backing session until answered or aborted.
   * @param sessionId - backing session identifier.
   * @param prompt - call identifier and prompt items.
   * @param resolve - resolver invoked with user-selected answers.
   * @param cancel - resolver invoked when dismissed without selecting answers.
   * @returns disposer removing the pending prompt on abort/completion.
   */
  registerLiveQuestion = (
    sessionId: SessionId,
    prompt: LiveApprovalPrompt,
    resolve: (answers: readonly { readonly id: string; readonly selected: string[] }[]) => void,
    cancel: () => void,
  ): (() => void) => {
    let byCall = this.liveQuestionEntries.get(sessionId)
    if (byCall === undefined) {
      byCall = new Map<string, LiveQuestionEntry>()
      this.liveQuestionEntries.set(sessionId, byCall)
    }
    byCall.set(prompt.callId, { prompt, resolve, cancel })
    this.emit()
    return () => {
      const current = this.liveQuestionEntries.get(sessionId)
      if (current?.delete(prompt.callId)) {
        if (current.size === 0) this.liveQuestionEntries.delete(sessionId)
        this.emit()
      }
    }
  }

  /**
   * Resolve a live waterfall question held for a backing session.
   * @param sessionId - backing session identifier.
   * @param callId - target tool call identifier.
   * @param answers - selected answers keyed by question id.
   * @returns true if a matching live waterfall prompt existed and was resolved.
   */
  resolveLiveQuestion = (
    sessionId: SessionId,
    callId: string,
    answers: readonly { readonly id: string; readonly selected: readonly string[] }[],
  ): boolean => {
    const byCall = this.liveQuestionEntries.get(sessionId)
    const entry = byCall?.get(callId)
    if (byCall === undefined || entry === undefined) return false
    byCall.delete(callId)
    if (byCall.size === 0) this.liveQuestionEntries.delete(sessionId)
    this.emit()
    entry.resolve(answers.map(item => ({ id: item.id, selected: [...item.selected] })))
    return true
  }

  /**
   * Cancel all pending live waterfall questions held in this store on teardown.
   */
  cancelAllLiveQuestions = (): void => {
    if (this.liveQuestionEntries.size === 0) return
    const entries = Array.from(this.liveQuestionEntries.values()).flatMap(byCall => Array.from(byCall.values()))
    this.liveQuestionEntries.clear()
    this.emit()
    for (const entry of entries) {
      entry.cancel()
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

/**
 * Create an isolated workbench store instance.
 * @returns new workbench store.
 */
export function createWorkbenchStore(): WorkbenchStore {
  return new WorkbenchStore()
}

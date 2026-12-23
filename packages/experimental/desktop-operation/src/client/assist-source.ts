/**
 * Strictly lazy client store for Octopus Desktop Assistance UI.
 * Performs ZERO startup RPC probes and starts ZERO background timers on boot;
 * real-app probes run strictly when the user opens real-app setup or clicks refresh.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/assist-source
 */

import { useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AssistClientRecoveryCheckRequest,
  AssistClientRecoveryCheckValue,
  AssistClientRecoveryReadRequest,
  AssistClientRecoveryReadValue,
  AssistClientRecoverySummary,
  DesktopAssistPrepareQuickAppResult,
  DesktopAssistPrivacyPane,
  DesktopAssistPttShortcut,
  DesktopAssistQuickAppTarget,
  DesktopAssistSetupSnapshot,
  DesktopAssistSimpleActionResult,
  DesktopAssistStartTaskInput,
  DesktopAssistStartTaskResult,
  DesktopAssistTranscribeAudioInput,
  DesktopAssistTranscribeAudioResult,
  DesktopAssistVoiceStatus,
} from '../assist-remote-types.ts'

/** Typed client view of the Host `desktopAssist` Typert Remote namespace. */
export interface DesktopAssistRemoteClient {
  readonly getSetupSnapshot: (
    input: { readonly probeApps: boolean },
  ) => Promise<RemoteResult<DesktopAssistSetupSnapshot>>
  readonly highlightWindow: (
    input: { readonly pid: number; readonly windowId: number; readonly durationMs?: number },
  ) => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly openPrivacySettings: (
    input: { readonly pane: DesktopAssistPrivacyPane },
  ) => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly revealResponsibleApp: () => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly prepareQuickApp: (
    input: { readonly target: DesktopAssistQuickAppTarget },
  ) => Promise<RemoteResult<DesktopAssistPrepareQuickAppResult>>
  readonly startTask: (
    input: DesktopAssistStartTaskInput,
  ) => Promise<RemoteResult<DesktopAssistStartTaskResult>>
  readonly stopActiveTask: () => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly getVoiceStatus?: () => Promise<RemoteResult<DesktopAssistVoiceStatus>>
  readonly prepareVoiceModel?: (
    input: { readonly downloadSource?: string | undefined },
  ) => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly cancelVoicePreparation?: () => Promise<RemoteResult<DesktopAssistSimpleActionResult>>
  readonly transcribeSetupAudio?: (
    input: DesktopAssistTranscribeAudioInput,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<DesktopAssistTranscribeAudioResult>>
}

/** Optional subset of `ctx.remote.session` used for read-only recovery inspection. */
export interface DesktopAssistSessionRecoveryClient {
  readonly readRecoveryActions?: (
    request: AssistClientRecoveryReadRequest,
  ) => Promise<RemoteResult<AssistClientRecoveryReadValue>>
  readonly runRecoveryCheck?: (
    request: AssistClientRecoveryCheckRequest,
  ) => Promise<RemoteResult<AssistClientRecoveryCheckValue>>
}

/** Active tab inside the shared Desktop Assistance modal. */
export type DesktopAssistModalTab = 'practice' | 'real' | 'recovery'

/** Observable snapshot held by {@link AssistSource}. */
export interface DesktopAssistUiState {
  modalOpen: boolean
  activeTab: DesktopAssistModalTab
  snapshot: DesktopAssistSetupSnapshot | null
  loading: boolean
  preparingApp: DesktopAssistQuickAppTarget | null
  starting: boolean
  stopping: boolean
  error: string | null
  orphanedRecoveryStatus: 'idle' | 'loading' | 'ok' | 'unavailable'
  orphanedRecoveryActions: readonly AssistClientRecoverySummary[]
  voiceStatus: DesktopAssistVoiceStatus | null
  voiceActionPending: boolean
  voiceTranscribing: boolean
  pttShortcut: DesktopAssistPttShortcut
}

/** Controller shared across Home entry, Composer trigger, Modal, and Tool cards. */
export interface AssistSource {
  readonly getSnapshot: () => DesktopAssistUiState
  readonly subscribe: (listener: () => void) => () => void
  readonly openModal: (initialTab?: DesktopAssistModalTab) => void
  readonly closeModal: () => void
  readonly setActiveTab: (tab: DesktopAssistModalTab) => void
  readonly refreshSetup: (probeApps?: boolean) => Promise<DesktopAssistSetupSnapshot | null>
  readonly refreshVoiceStatus: () => Promise<DesktopAssistVoiceStatus | null>
  readonly prepareVoiceModel: (downloadSource?: string) => Promise<DesktopAssistSimpleActionResult>
  readonly cancelVoicePreparation: () => Promise<DesktopAssistSimpleActionResult>
  readonly transcribeSetupAudio: (
    audioBase64: string,
    language?: string,
    signal?: AbortSignal,
  ) => Promise<DesktopAssistTranscribeAudioResult>
  readonly setPttShortcut: (shortcut: DesktopAssistPttShortcut) => void
  readonly prepareQuickApp: (target: DesktopAssistQuickAppTarget) => Promise<DesktopAssistPrepareQuickAppResult>
  readonly highlightWindow: (pid: number, windowId: number) => Promise<DesktopAssistSimpleActionResult>
  readonly openPrivacySettings: (pane: DesktopAssistPrivacyPane) => Promise<DesktopAssistSimpleActionResult>
  readonly revealResponsibleApp: () => Promise<DesktopAssistSimpleActionResult>
  readonly startTask: (input: DesktopAssistStartTaskInput) => Promise<DesktopAssistStartTaskResult>
  readonly stopActiveTask: () => Promise<DesktopAssistSimpleActionResult>
  readonly refreshOrphanedRecovery: () => Promise<void>
  readonly readSessionRecoveryActions: (
    sessionId: string,
  ) => Promise<readonly AssistClientRecoverySummary[] | null>
  readonly runRecoveryCheck: (
    sessionId: string,
    actionId: string,
  ) => Promise<AssistClientRecoveryCheckValue>
  readonly dispose: () => void
}

const INITIAL_STATE: DesktopAssistUiState = {
  modalOpen: false,
  activeTab: 'practice',
  snapshot: null,
  loading: false,
  preparingApp: null,
  starting: false,
  stopping: false,
  error: null,
  orphanedRecoveryStatus: 'idle',
  orphanedRecoveryActions: [],
  voiceStatus: null,
  voiceActionPending: false,
  voiceTranscribing: false,
  pttShortcut: 'none',
}

function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the strictly lazy Desktop Assistance client store.
 * Runs zero probes and zero intervals upon creation.
 * @param remote - Mounted `desktopAssist` Remote namespace (optional in unit tests).
 * @param sessionRecovery - Optional `remote.session` recovery client.
 * @returns Shared {@link AssistSource} controller.
 */
export function createAssistSource(
  remote?: DesktopAssistRemoteClient,
  sessionRecovery?: DesktopAssistSessionRecoveryClient,
): AssistSource {
  const store = createSnapshotStore<DesktopAssistUiState>(INITIAL_STATE)
  let disposed = false
  const isDisposed = (): boolean => disposed
  let refreshSeq = 0

  const setState = (patch: Partial<DesktopAssistUiState>): void => {
    if (isDisposed()) return
    store.update((draft) => {
      Object.assign(draft, patch)
    })
  }

  const refreshSetup = async (probeApps = true): Promise<DesktopAssistSetupSnapshot | null> => {
    if (isDisposed() || remote === undefined) return null
    const seq = ++refreshSeq
    setState({ loading: true, error: null })
    try {
      const res = await remote.getSetupSnapshot({ probeApps })
      if (isDisposed() || seq !== refreshSeq) return null
      if (!res.ok) {
        setState({ loading: false, error: res.error.message })
        return null
      }
      const prevSnap = store.getSnapshot().snapshot
      const mergedSnapshot: DesktopAssistSetupSnapshot = !probeApps
        && prevSnap !== null
        && res.value.permissions === undefined
        ? {
          ...res.value,
          ...(prevSnap.permissions === undefined ? {} : { permissions: prevSnap.permissions }),
          runningApps: prevSnap.runningApps,
        }
        : res.value
      setState({ loading: false, snapshot: mergedSnapshot, error: null })
      return mergedSnapshot
    } catch (error: unknown) {
      if (!isDisposed() && seq === refreshSeq) {
        setState({ loading: false, error: formatErrorDetail(error) })
      }
      return null
    }
  }

  const refreshOrphanedRecovery = async (): Promise<void> => {
    if (isDisposed()) return
    if (sessionRecovery?.readRecoveryActions === undefined) {
      setState({ orphanedRecoveryStatus: 'unavailable', orphanedRecoveryActions: [] })
      return
    }
    setState({ orphanedRecoveryStatus: 'loading' })
    try {
      const res = await sessionRecovery.readRecoveryActions({ kind: 'orphaned' })
      if (isDisposed()) return
      if (!res.ok || res.value.status !== 'ok') {
        setState({ orphanedRecoveryStatus: 'unavailable', orphanedRecoveryActions: [] })
        return
      }
      setState({
        orphanedRecoveryStatus: 'ok',
        orphanedRecoveryActions: res.value.actions,
      })
    } catch {
      if (!isDisposed()) {
        setState({ orphanedRecoveryStatus: 'unavailable', orphanedRecoveryActions: [] })
      }
    }
  }

  const setActiveTab = (tab: DesktopAssistModalTab): void => {
    setState({ activeTab: tab, error: null })
    if (tab === 'real') {
      void refreshSetup(true)
      void refreshVoiceStatus()
    } else if (tab === 'recovery') {
      void refreshOrphanedRecovery()
    }
  }

  const openModal = (initialTab?: DesktopAssistModalTab): void => {
    const nextTab = initialTab ?? store.getSnapshot().activeTab
    setState({ modalOpen: true, activeTab: nextTab, error: null })
    if (nextTab === 'real') {
      void refreshSetup(true)
      void refreshVoiceStatus()
    } else if (nextTab === 'recovery') {
      void refreshOrphanedRecovery()
    }
  }

  const closeModal = (): void => {
    setState({ modalOpen: false, error: null })
  }

  const refreshVoiceStatus = async (): Promise<DesktopAssistVoiceStatus | null> => {
    if (isDisposed() || remote?.getVoiceStatus === undefined) return null
    try {
      const res = await remote.getVoiceStatus()
      if (isDisposed() || !res.ok) return null
      setState({ voiceStatus: res.value })
      return res.value
    } catch {
      return null
    }
  }

  const prepareVoiceModel = async (downloadSource?: string): Promise<DesktopAssistSimpleActionResult> => {
    if (remote?.prepareVoiceModel === undefined) return { ok: false, detail: 'remote_unavailable' }
    setState({ voiceActionPending: true, error: null })
    try {
      const res = await remote.prepareVoiceModel(
        downloadSource === undefined ? {} : { downloadSource },
      )
      setState({ voiceActionPending: false })
      if (!res.ok) {
        setState({ error: res.error.message })
        return { ok: false, detail: res.error.message }
      }
      if (res.value.ok) {
        void refreshVoiceStatus()
      }
      return res.value
    } catch (error: unknown) {
      const msg = formatErrorDetail(error)
      setState({ voiceActionPending: false, error: msg })
      return { ok: false, detail: msg }
    }
  }

  const cancelVoicePreparation = async (): Promise<DesktopAssistSimpleActionResult> => {
    if (remote?.cancelVoicePreparation === undefined) return { ok: false, detail: 'remote_unavailable' }
    setState({ voiceActionPending: true })
    try {
      const res = await remote.cancelVoicePreparation()
      setState({ voiceActionPending: false })
      void refreshVoiceStatus()
      return res.ok ? res.value : { ok: false, detail: res.error.message }
    } catch (error: unknown) {
      setState({ voiceActionPending: false })
      return { ok: false, detail: formatErrorDetail(error) }
    }
  }

  const transcribeSetupAudio = async (
    audioBase64: string,
    language?: string,
    signal?: AbortSignal,
  ): Promise<DesktopAssistTranscribeAudioResult> => {
    if (remote?.transcribeSetupAudio === undefined) {
      return { ok: false, code: 'UNAVAILABLE', reason: 'Voice transcription remote unavailable' }
    }
    setState({ voiceTranscribing: true, error: null })
    try {
      const res = await remote.transcribeSetupAudio(
        language === undefined ? { audioBase64 } : { audioBase64, language },
        signal,
      )
      setState({ voiceTranscribing: false })
      if (!res.ok) {
        return { ok: false, code: res.error.code, reason: res.error.message }
      }
      return res.value
    } catch (error: unknown) {
      setState({ voiceTranscribing: false })
      return { ok: false, code: 'TRANSCRIPTION_FAILED', reason: formatErrorDetail(error) }
    }
  }

  const setPttShortcut = (shortcut: DesktopAssistPttShortcut): void => {
    setState({ pttShortcut: shortcut })
  }

  const highlightWindow = async (pid: number, windowId: number): Promise<DesktopAssistSimpleActionResult> => {
    if (remote === undefined) return { ok: false, detail: 'remote_unavailable' }
    try {
      const res = await remote.highlightWindow({ pid, windowId, durationMs: 900 })
      return res.ok ? res.value : { ok: false, detail: res.error.message }
    } catch (error: unknown) {
      return { ok: false, detail: formatErrorDetail(error) }
    }
  }

  const openPrivacySettings = async (pane: DesktopAssistPrivacyPane): Promise<DesktopAssistSimpleActionResult> => {
    if (remote === undefined) return { ok: false, detail: 'remote_unavailable' }
    try {
      const res = await remote.openPrivacySettings({ pane })
      return res.ok ? res.value : { ok: false, detail: res.error.message }
    } catch (error: unknown) {
      return { ok: false, detail: formatErrorDetail(error) }
    }
  }

  const revealResponsibleApp = async (): Promise<DesktopAssistSimpleActionResult> => {
    if (remote === undefined) return { ok: false, detail: 'remote_unavailable' }
    try {
      const res = await remote.revealResponsibleApp()
      return res.ok ? res.value : { ok: false, detail: res.error.message }
    } catch (error: unknown) {
      return { ok: false, detail: formatErrorDetail(error) }
    }
  }

  const prepareQuickApp = async (
    target: DesktopAssistQuickAppTarget,
  ): Promise<DesktopAssistPrepareQuickAppResult> => {
    if (remote === undefined) {
      return { ok: false, reason: 'Desktop assistance remote unavailable' }
    }
    setState({ preparingApp: target, error: null })
    try {
      const res = await remote.prepareQuickApp({ target })
      if (!res.ok) {
        setState({ preparingApp: null, error: res.error.message })
        return { ok: false, reason: res.error.message }
      }
      setState({ preparingApp: null, error: res.value.ok ? null : (res.value.reason ?? null) })
      if (res.value.ok) {
        await refreshSetup(true)
      }
      return res.value
    } catch (error: unknown) {
      const msg = formatErrorDetail(error)
      setState({ preparingApp: null, error: msg })
      return { ok: false, reason: msg }
    }
  }

  const startTask = async (input: DesktopAssistStartTaskInput): Promise<DesktopAssistStartTaskResult> => {
    if (remote === undefined) return { ok: false, code: 'UNAVAILABLE', reason: 'Desktop assistance remote unavailable' }
    setState({ starting: true, error: null })
    try {
      const res = await remote.startTask(input)
      if (!res.ok) {
        setState({ starting: false, error: res.error.message })
        return { ok: false, code: res.error.code, reason: res.error.message }
      }
      setState({ starting: false, error: res.value.ok ? null : (res.value.reason ?? null) })
      if (res.value.ok) {
        void refreshSetup(false)
      }
      return res.value
    } catch (error: unknown) {
      const msg = formatErrorDetail(error)
      setState({ starting: false, error: msg })
      return { ok: false, code: 'LAUNCH_FAILED', reason: msg }
    }
  }

  const stopActiveTask = async (): Promise<DesktopAssistSimpleActionResult> => {
    if (remote === undefined) return { ok: false, detail: 'remote_unavailable' }
    setState({ stopping: true, error: null })
    try {
      const res = await remote.stopActiveTask()
      setState({ stopping: false })
      void refreshSetup(false)
      return res.ok ? res.value : { ok: false, detail: res.error.message }
    } catch (error: unknown) {
      setState({ stopping: false })
      return { ok: false, detail: formatErrorDetail(error) }
    }
  }

  const readSessionRecoveryActions = async (
    sessionId: string,
  ): Promise<readonly AssistClientRecoverySummary[] | null> => {
    if (sessionRecovery?.readRecoveryActions === undefined || sessionId.trim().length === 0) {
      return null
    }
    try {
      const res = await sessionRecovery.readRecoveryActions({ kind: 'session', sessionId })
      if (!res.ok || res.value.status !== 'ok') return null
      return res.value.actions
    } catch {
      return null
    }
  }

  const runRecoveryCheck = async (
    sessionId: string,
    actionId: string,
  ): Promise<AssistClientRecoveryCheckValue> => {
    if (sessionRecovery?.runRecoveryCheck === undefined) {
      return { status: 'unavailable' }
    }
    try {
      const res = await sessionRecovery.runRecoveryCheck({ sessionId, actionId })
      return res.ok ? res.value : { status: 'unavailable' }
    } catch {
      return { status: 'unavailable' }
    }
  }

  return {
    getSnapshot: () => store.getSnapshot(),
    subscribe: listener => store.subscribe(listener),
    openModal,
    closeModal,
    setActiveTab,
    refreshSetup,
    refreshVoiceStatus,
    prepareVoiceModel,
    cancelVoicePreparation,
    transcribeSetupAudio,
    setPttShortcut,
    prepareQuickApp,
    highlightWindow,
    openPrivacySettings,
    revealResponsibleApp,
    startTask,
    stopActiveTask,
    refreshOrphanedRecovery,
    readSessionRecoveryActions,
    runRecoveryCheck,
    dispose: () => {
      disposed = true
    },
  }
}

/**
 * Subscribe a React component to a slice of {@link AssistSource}.
 * @param source - Shared desktop assistance store.
 * @param selector - Slice selector.
 * @returns Selected state slice.
 */
export function useAssistSource<T>(
  source: AssistSource,
  selector: (snap: DesktopAssistUiState) => T,
): T {
  return useSyncExternalStore(
    source.subscribe,
    () => selector(source.getSnapshot()),
    /* v8 ignore next -- SSR server snapshot fallback */
    () => selector(source.getSnapshot()),
  )
}

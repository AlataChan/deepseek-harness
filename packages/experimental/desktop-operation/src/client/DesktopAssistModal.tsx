/**
 * Shared `shell.overlay` portal modal for Octopus Desktop Assistance:
 * - Zero-permission interactive two-window Practice Form (Guide me & Do it for me + Take over/Resume/Stop)
 * - Real Local App Setup (non-prompting permission guide with draggable `.app` chip + directional arrow +
 *   `CDHash` hint, running-app & starting-window picker with zero-pixel window preview, mode & text-only
 *   preparation, and native macOS confirmation launch handoff)
 * - Active task return/stop banner
 * - Orphaned unresolved field local recovery checks
 *
 * Preserves the active conversation, composer draft, and model choice intact on open/cancel.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/DesktopAssistModal
 */

import { useEffect, useId, useRef, useState, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCloseOutlineRegular,
  IconInspectOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconSettingsOutlineRegular,
  IconShieldOutlineRegular,
  IconStopFillRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  AssistClientRecoveryCheckValue,
  DesktopAssistPrivacyPane,
  DesktopAssistPttShortcut,
  DesktopAssistQuickAppTarget,
  DesktopAssistRunningAppCandidate,
  DesktopAssistVoicePhase,
  DesktopAssistWindowCandidate,
} from '../assist-remote-types.ts'
import { useAssistSource, type AssistSource } from './assist-source.ts'
import {
  AssistVoiceRecordError,
  createAssistVoiceRecorder,
  type AssistVoiceRecorder,
} from './assist-voice-audio.ts'
import { NS, type DesktopAssistKey } from './locales.ts'
import css from './DesktopAssistModal.module.css'

/** Injected controller callbacks for {@link DesktopAssistModal}. */
export interface DesktopAssistModalInjected {
  readonly source: AssistSource
  readonly readComposerDraft: () => string
  readonly getUiLocale: () => 'en' | 'zh'
  readonly onOpenSessionHistory?: (sessionId: string) => void
  readonly createVoiceRecorder?: () => AssistVoiceRecorder
}

/** Combined props for {@link DesktopAssistModal}. */
export type DesktopAssistModalProps = DesktopAssistModalInjected & PropsLocale<typeof NS>

type PracticeMode = 'guide' | 'edit'
type PracticeEditPhase = 'idle' | 'running' | 'paused' | 'stopped' | 'done'

function isHowToRequest(text: string): boolean {
  const lower = text.trim().toLowerCase()
  return lower.startsWith('how ')
    || lower.startsWith('how to ')
    || lower.includes('教我')
    || lower.includes('怎么')
    || lower.includes('如何')
}

function hasQuickAppIntent(text: string): boolean {
  const lower = text.trim().toLowerCase()
  return lower.includes('记事本')
    || lower.includes('文本编辑')
    || lower.includes('textedit')
    || lower.includes('notepad')
    || lower.includes('备忘录')
    || lower.includes('apple notes')
}

function formatWindowLabel(
  win: DesktopAssistWindowCandidate,
  titlesSuppressed: boolean,
  t: (key: DesktopAssistKey, params?: Record<string, string>) => string,
): string {
  const trimmed = win.title.trim()
  if (!titlesSuppressed && trimmed.length > 0) {
    return trimmed
  }
  return t('picker.windowFallback', {
    order: String(win.order + 1),
    width: String(Math.round(win.bounds.width)),
    height: String(Math.round(win.bounds.height)),
  })
}

function formatRecoveryCheckOutcome(
  result: AssistClientRecoveryCheckValue,
  t: (key: DesktopAssistKey) => string,
): string {
  if (result.status === 'checked') {
    return result.empty ? t('recovery.resultEmpty') : t('recovery.resultNonEmpty')
  }
  if (result.status === 'cancelled') return t('recovery.resultCancelled')
  if (result.status === 'manual-inspection') return t('recovery.resultManual')
  return t('recovery.unavailable')
}

/**
 * Render the body-portaled Octopus Desktop Assistance dialog when open.
 * @param props - Shared store, composer draft reader, locale getter, and translator.
 * @returns Portal dialog or `null` when closed.
 */
function isActiveVoicePrepPhase(phase: DesktopAssistVoicePhase | undefined): boolean {
  return phase === 'checking'
    || phase === 'downloading'
    || phase === 'loading'
    || phase === 'waking'
    || phase === 'cancelling'
}

export function DesktopAssistModal({
  source,
  readComposerDraft,
  getUiLocale,
  onOpenSessionHistory,
  createVoiceRecorder = createAssistVoiceRecorder,
  t,
}: DesktopAssistModalProps) {
  const state = useAssistSource(source, snap => snap)
  const headingId = useId()
  const deptInputId = useId()
  const notesInputId = useId()
  const contactInputId = useId()
  const taskInputId = useId()
  const shortcutSelectId = useId()

  /* Practice two-window state (100% local, zero permissions, zero helper, zero model). */
  const [practiceMode, setPracticeMode] = useState<PracticeMode>('guide')
  const [practiceDept, setPracticeDept] = useState('')
  const [practiceNotes, setPracticeNotes] = useState('')
  const [practiceContact, setPracticeContact] = useState('')
  const [guideStep, setGuideStep] = useState<1 | 2 | 3>(1)
  const [guideConfirmPending, setGuideConfirmPending] = useState(false)
  const [editPhase, setEditPhase] = useState<PracticeEditPhase>('idle')
  const [editStepIdx, setEditStepIdx] = useState<0 | 1 | 2>(0)
  const editTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  /* Real-app setup state (draft seeded once on open, never mutates composer draft). */
  const [selectedPid, setSelectedPid] = useState<number | null>(null)
  const [selectedWindowId, setSelectedWindowId] = useState<number | null>(null)
  const [selectedMode, setSelectedMode] = useState<'guide' | 'edit'>('guide')
  const [taskText, setTaskText] = useState('')
  const [preferTextOnly, setPreferTextOnly] = useState(true)
  const [previewingWindowId, setPreviewingWindowId] = useState<number | null>(null)
  const [previewMessage, setPreviewMessage] = useState<string | null>(null)
  const [requestingMic, setRequestingMic] = useState(false)
  const [launchNotice, setLaunchNotice] = useState<{ readonly ok: boolean; readonly text: string } | null>(null)
  const [checkingRecoveryId, setCheckingRecoveryId] = useState<string | null>(null)
  const [recoveryResults, setRecoveryResults] = useState<Readonly<Record<string, AssistClientRecoveryCheckValue>>>({})
  const [voiceRecording, setVoiceRecording] = useState(false)
  const [voiceNotice, setVoiceNotice] = useState<{
    readonly kind: 'error' | 'permission'
    readonly text: string
  } | null>(null)
  const recorderRef = useRef<AssistVoiceRecorder | null>(null)
  const recordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recordMaxSecRef = useRef<number>(60)

  const clearEditTimer = (): void => {
    if (editTimerRef.current !== null) {
      clearTimeout(editTimerRef.current)
      editTimerRef.current = null
    }
  }

  const clearRecordTimer = (): void => {
    if (recordTimerRef.current !== null) {
      clearTimeout(recordTimerRef.current)
      recordTimerRef.current = null
    }
  }

  const cancelActiveVoiceRecording = (): void => {
    clearRecordTimer()
    const active = recorderRef.current
    recorderRef.current = null
    setVoiceRecording(false)
    if (active !== null) {
      void active.cancel().catch(() => undefined)
    }
  }

  useEffect(() => {
    if (!state.modalOpen) {
      clearEditTimer()
      cancelActiveVoiceRecording()
      return undefined
    }
    const draft = readComposerDraft().trim()
    setTaskText(prev => (prev.length > 0 ? prev : draft))
    setLaunchNotice(null)
    setPreviewMessage(null)
    setVoiceNotice(null)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        source.closeModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      clearEditTimer()
      cancelActiveVoiceRecording()
    }
  }, [source, state.modalOpen, readComposerDraft])

  /* Default mode selection when snapshot arrives: Do it for me for action prompts when enabled,
     Guide me for how-to prompts or when only guidance is enabled. */
  useEffect(() => {
    const snap = state.snapshot
    if (snap === null) return
    if (snap.editEnabled && !isHowToRequest(taskText)) {
      setSelectedMode('edit')
    } else if (snap.guideEnabled) {
      setSelectedMode('guide')
    }
    if (snap.runningApps.length > 0) {
      const stillPresent = snap.runningApps.find(a => a.pid === selectedPid)
      const chosen = stillPresent ?? snap.runningApps[0]
      if (chosen !== undefined && chosen.pid !== selectedPid) {
        setSelectedPid(chosen.pid)
        /* v8 ignore next -- running apps grouped by probe always carry at least one window */
        setSelectedWindowId(chosen.windows[0]?.windowId ?? null)
      }
    }
  }, [state.snapshot, selectedPid, taskText])

  /* Poll local SenseVoice preparation status strictly while open on Real tab and preparing. */
  useEffect(() => {
    if (!state.modalOpen || state.activeTab !== 'real' || !isActiveVoicePrepPhase(state.voiceStatus?.phase)) {
      return undefined
    }
    const timer = setInterval(() => {
      void source.refreshVoiceStatus()
    }, 600)
    return () => { clearInterval(timer) }
  }, [source, state.modalOpen, state.activeTab, state.voiceStatus?.phase])

  /* Poll active run status while modal is open on Real tab and a run is active. */
  useEffect(() => {
    if (!state.modalOpen || state.activeTab !== 'real' || state.snapshot?.activeRun === undefined) {
      return undefined
    }
    const timer = setInterval(() => {
      void source.refreshSetup(false)
    }, 1_500)
    return () => { clearInterval(timer) }
  }, [source, state.modalOpen, state.activeTab, state.snapshot?.activeRun])

  /* Simulated background fill progression in Practice Do it for me mode. */
  useEffect(() => {
    clearEditTimer()
    if (!state.modalOpen || practiceMode !== 'edit' || editPhase !== 'running') {
      return undefined
    }
    if (editStepIdx === 0) {
      editTimerRef.current = setTimeout(() => {
        setPracticeDept(prev => (prev.trim().length > 0 ? prev : t('practice.sampleDeptValue')))
        setEditStepIdx(1)
      }, 320)
    } else {
      editTimerRef.current = setTimeout(() => {
        setPracticeContact(prev => (prev.trim().length > 0 ? prev : t('practice.sampleContactValue')))
        setEditStepIdx(2)
        setEditPhase('done')
      }, 380)
    }
    return () => { clearEditTimer() }
  }, [state.modalOpen, practiceMode, editPhase, editStepIdx, t])

  if (!state.modalOpen || typeof document === 'undefined') return null

  const snapshot = state.snapshot
  const selectedApp: DesktopAssistRunningAppCandidate | undefined = snapshot?.runningApps.find(
    a => a.pid === selectedPid,
  )

  const resetPractice = (): void => {
    clearEditTimer()
    setPracticeDept('')
    setPracticeNotes('')
    setPracticeContact('')
    setGuideStep(1)
    setGuideConfirmPending(false)
    setEditPhase('idle')
    setEditStepIdx(0)
  }

  const handlePracticeFieldTouch = (): void => {
    if (practiceMode === 'edit' && editPhase === 'running') {
      clearEditTimer()
      setEditPhase('paused')
    }
  }

  const handlePracticeGuideNext = (): void => {
    if (guideStep === 1) {
      if (practiceDept.trim().length === 0 && !guideConfirmPending) {
        setGuideConfirmPending(true)
        return
      }
      setGuideConfirmPending(false)
      setGuideStep(2)
    } else {
      if (practiceContact.trim().length === 0 && !guideConfirmPending) {
        setGuideConfirmPending(true)
        return
      }
      setGuideConfirmPending(false)
      setGuideStep(3)
    }
  }

  const handlePracticeBarPrimary = (): void => {
    if (practiceMode === 'guide') {
      handlePracticeGuideNext()
      return
    }
    if (editPhase === 'paused') {
      setEditPhase('running')
    } else if (editPhase === 'running') {
      clearEditTimer()
      setEditPhase('paused')
    } else {
      setEditStepIdx(0)
      setEditPhase('running')
    }
  }

  const handlePracticeStop = (): void => {
    clearEditTimer()
    if (practiceMode === 'guide') {
      setGuideStep(1)
      setGuideConfirmPending(false)
    } else {
      setEditPhase('stopped')
    }
  }

  const practiceBarStatus = (): string => {
    if (practiceMode === 'guide') {
      if (guideConfirmPending) return t('practice.barDoneWithStep')
      if (guideStep === 1) return t('practice.barGuideStep1')
      if (guideStep === 2) return t('practice.barGuideStep2')
      return t('practice.barGuideDone')
    }
    if (editPhase === 'paused') return t('practice.barInControl')
    if (editPhase === 'running') return t('practice.barEditRunning')
    if (editPhase === 'stopped') return t('practice.barEditStopped')
    if (editPhase === 'done') return t('practice.barEditDone')
    return t('practice.modeEdit')
  }

  const practicePrimaryLabel = (): string => {
    if (practiceMode === 'guide') return t('practice.barNext')
    if (editPhase === 'paused') return t('practice.barResume')
    if (editPhase === 'running') return t('practice.barTakeOver')
    return t('practice.startEdit')
  }

  const handleDragAppBundle = (event: DragEvent<HTMLDivElement>): void => {
    const bundlePath = snapshot?.responsibleBuild.appBundlePath
    /* v8 ignore next -- draggable attribute is only enabled when appBundlePath is present */
    if (bundlePath === undefined || bundlePath.length === 0) return
    const fileUrl = `file://${encodeURI(bundlePath)}`
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('text/uri-list', fileUrl)
    event.dataTransfer.setData('text/plain', bundlePath)
  }

  const handlePreviewWindow = async (pid: number, windowId: number): Promise<void> => {
    setPreviewingWindowId(windowId)
    setPreviewMessage(null)
    try {
      const res = await source.highlightWindow(pid, windowId)
      if (!res.ok) {
        setPreviewMessage(t('picker.previewFailed'))
      }
    } finally {
      setPreviewingWindowId(null)
    }
  }

  const handleOpenSettings = async (pane: DesktopAssistPrivacyPane): Promise<void> => {
    if (pane === 'microphone') {
      setRequestingMic(true)
      try {
        await source.openPrivacySettings(pane)
        await source.refreshSetup(true)
      } finally {
        setRequestingMic(false)
      }
      return
    }
    void source.openPrivacySettings(pane)
  }

  const handlePrepareQuickApp = async (target: DesktopAssistQuickAppTarget): Promise<void> => {
    setLaunchNotice(null)
    const res = await source.prepareQuickApp(target)
    if (res.ok && res.pid !== undefined) {
      setSelectedPid(res.pid)
      setSelectedWindowId(res.windowId ?? null)
    } else if (!res.ok) {
      setLaunchNotice({ ok: false, text: res.reason ?? t('recovery.unavailable') })
    }
  }

  const handleStopVoiceRecording = async (): Promise<void> => {
    clearRecordTimer()
    const active = recorderRef.current
    recorderRef.current = null
    setVoiceRecording(false)
    /* v8 ignore next -- guard against duplicate stop while recorder is already cleared */
    if (active === null) return
    const maxSec = recordMaxSecRef.current
    try {
      const audioBase64 = await active.stop(maxSec)
      const res = await source.transcribeSetupAudio(audioBase64, getUiLocale())
      if (!res.ok) {
        setVoiceNotice({ kind: 'error', text: t('voice.recordFailed', { detail: res.reason ?? res.code ?? '' }) })
        return
      }
      const spoken = (res.text ?? '').trim()
      if (spoken.length === 0) {
        setVoiceNotice({ kind: 'error', text: t('voice.emptyTranscript') })
        return
      }
      setVoiceNotice(null)
      setTaskText(prev => (prev.trim().length > 0 ? `${prev.trim()} ${spoken}` : spoken))
    } catch (error: unknown) {
      if (error instanceof AssistVoiceRecordError && error.kind === 'empty') {
        setVoiceNotice({ kind: 'error', text: t('voice.emptyTranscript') })
      } else {
        const detail = error instanceof Error ? error.message : String(error)
        setVoiceNotice({ kind: 'error', text: t('voice.recordFailed', { detail }) })
      }
    }
  }

  const handleStartVoiceRecording = async (maxDurationMs: number): Promise<void> => {
    setVoiceNotice(null)
    recordMaxSecRef.current = Math.max(1, Math.round(maxDurationMs / 1_000))
    const recorder = createVoiceRecorder()
    recorderRef.current = recorder
    try {
      await recorder.start((err) => {
        if (recorderRef.current !== recorder) return
        clearRecordTimer()
        recorderRef.current = null
        setVoiceRecording(false)
        setVoiceNotice({ kind: 'error', text: t('voice.recordFailed', { detail: err.kind }) })
      })
      setVoiceRecording(true)
      recordTimerRef.current = setTimeout(() => {
        void handleStopVoiceRecording()
      }, maxDurationMs)
    } catch (error: unknown) {
      recorderRef.current = null
      setVoiceRecording(false)
      if (error instanceof AssistVoiceRecordError && error.kind === 'permission') {
        setVoiceNotice({ kind: 'permission', text: t('voice.micDeniedNotice') })
      } else if (error instanceof AssistVoiceRecordError && (error.kind === 'unavailable' || error.kind === 'insecure')) {
        setVoiceNotice({ kind: 'error', text: t('voice.micUnavailableNotice') })
      } else {
        const detail = error instanceof Error ? error.message : String(error)
        setVoiceNotice({ kind: 'error', text: t('voice.recordFailed', { detail }) })
      }
    }
  }

  const handleStartRealTask = async (): Promise<void> => {
    setLaunchNotice(null)
    const trimmed = taskText.trim()
    if (trimmed.length === 0) {
      setLaunchNotice({ ok: false, text: t('prepare.needTaskError') })
      return
    }
    const autoIntent = hasQuickAppIntent(trimmed)
    /* v8 ignore next 4 -- start button is disabled whenever selectedApp is undefined and task has no quick-app intent */
    if (selectedApp === undefined && !autoIntent) {
      setLaunchNotice({ ok: false, text: t('prepare.needTargetError') })
      return
    }
    const res = await source.startTask({
      mode: selectedMode,
      taskText: trimmed,
      targetPid: selectedApp?.pid ?? 0,
      targetBundleId: selectedApp?.bundleId ?? '',
      targetSigningTeam: selectedApp?.signingTeam ?? '',
      targetVersion: selectedApp?.version ?? '',
      appDisplayName: selectedApp?.appName ?? '',
      ...(selectedWindowId === null ? {} : { startingWindowId: selectedWindowId }),
      preferTextOnly,
      locale: getUiLocale(),
      ...(state.voiceStatus?.globalPttHotkeyEnabled === true ? { pttShortcut: state.pttShortcut } : {}),
    })
    if (res.ok) {
      setLaunchNotice({ ok: true, text: t('prepare.startedSuccess') })
    } else {
      setLaunchNotice({ ok: false, text: res.reason ?? res.code ?? t('recovery.unavailable') })
    }
  }

  const handleRunOrphanedCheck = async (sessionId: string, actionId: string): Promise<void> => {
    setCheckingRecoveryId(actionId)
    try {
      const res = await source.runRecoveryCheck(sessionId, actionId)
      setRecoveryResults(prev => ({ ...prev, [actionId]: res }))
    } finally {
      setCheckingRecoveryId(null)
    }
  }

  const activeRun = snapshot?.activeRun
  const activeRunSessionId = activeRun?.sessionId
  const completedRun = activeRun === undefined ? snapshot?.lastCompletedRun : undefined
  const completedRunSessionId = completedRun?.sessionId
  const anyRealModeEnabled = snapshot !== null && (snapshot.guideEnabled || snapshot.editEnabled)
  const canLaunchSelectedMode = snapshot !== null && (
    selectedMode === 'edit' ? snapshot.canLaunchEdit : snapshot.canLaunchGuide
  )
  const quickAppIntentMatched = hasQuickAppIntent(taskText)
  const perms = snapshot?.permissions
  const missingAnyRequiredPerm = perms !== undefined && (!perms.accessibility || !perms.inputMonitoring)
  const activeVoiceStatus = state.voiceStatus?.voiceInputEnabled === true ? state.voiceStatus : null

  const boolPermStatus = (granted: boolean | undefined): 'granted' | 'missing' | 'unknown' => (
    granted === true ? 'granted' : granted === false ? 'missing' : 'unknown'
  )

  const permissionRow = (
    pane: DesktopAssistPrivacyPane,
    titleKey: DesktopAssistKey,
    descKey: DesktopAssistKey,
    status: 'granted' | 'missing' | 'prompt-on-use' | 'unknown',
  ) => {
    const isMicRequestButton = pane === 'microphone' && status === 'prompt-on-use'
    const dotState = (pane === 'microphone' && requestingMic) || (status === 'unknown' && state.loading)
      ? 'ongoing'
      : status === 'granted'
        ? 'done'
        : status === 'missing'
          ? 'error'
          : status === 'prompt-on-use'
            ? 'warning'
            : 'idle'
    return (
      <div className={css.permRow} data-assist-perm-row={pane}>
        <div className={css.permMeta}>
          <span className={css.permNameRow}>
            <StateDot state={dotState} />
            <span>{t(titleKey)}</span>
            <span className={css.note}>
              {status === 'granted'
                ? t('perms.granted')
                : status === 'missing'
                  ? t('perms.missing')
                  : status === 'prompt-on-use'
                    ? t('perms.promptOnUse')
                    : t('perms.unknown')}
            </span>
          </span>
          <p className={css.note}>{t(descKey)}</p>
        </div>
        <button
          type="button"
          className={css.pillBtn}
          disabled={isMicRequestButton && requestingMic}
          onClick={() => { void handleOpenSettings(pane) }}
        >
          <IconSettingsOutlineRegular size={13} />
          <span>
            {isMicRequestButton
              ? (requestingMic ? t('perms.requestingMicAccess') : t('perms.requestMicAccess'))
              : t('perms.openSettings')}
          </span>
        </button>
      </div>
    )
  }

  return createPortal(
    <div
      className={css.backdrop}
      data-desktop-assist-modal=""
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) source.closeModal()
      }}
    >
      <div
        className={css.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <div className={css.header}>
          <div className={css.titleGroup}>
            <div className={css.titleRow}>
              <IconInspectOutlineRegular size={16} />
              <h2 id={headingId} className={css.title}>{t('modal.title')}</h2>
            </div>
            <p className={css.subtitle}>{t('modal.subtitle')}</p>
          </div>
          <button
            type="button"
            className={css.closeButton}
            aria-label={t('modal.close')}
            onClick={() => { source.closeModal() }}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>

        <div className={css.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={state.activeTab === 'practice'}
            className={css.tabBtn}
            data-active={state.activeTab === 'practice' ? 'true' : 'false'}
            data-assist-tab="practice"
            onClick={() => { source.setActiveTab('practice') }}
          >
            {t('modal.tab.practice')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={state.activeTab === 'real'}
            className={css.tabBtn}
            data-active={state.activeTab === 'real' ? 'true' : 'false'}
            data-assist-tab="real"
            onClick={() => { source.setActiveTab('real') }}
          >
            {t('modal.tab.real')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={state.activeTab === 'recovery'}
            className={css.tabBtn}
            data-active={state.activeTab === 'recovery' ? 'true' : 'false'}
            data-assist-tab="recovery"
            onClick={() => { source.setActiveTab('recovery') }}
          >
            {t('modal.tab.recovery')}
          </button>
        </div>

        <div className={css.content}>
          {activeRun !== undefined && (
            <div className={css.activeBanner} data-assist-active-banner="">
              <div className={css.permMeta}>
                <span className={css.permNameRow}>
                  <StateDot state={activeRun.status === 'paused' ? 'ongoing' : 'done'} />
                  <span>{t('active.bannerTitle')} · {activeRun.appDisplayName}</span>
                </span>
                <p className={css.note}>
                  {activeRun.status === 'awaiting-confirm'
                    ? t('active.statusAwaiting')
                    : activeRun.status === 'paused'
                      ? t('active.statusPaused')
                      : t('active.statusRunning')}
                  {activeRun.lastGuidance !== undefined ? ` · ${activeRun.lastGuidance}` : ''}
                </p>
              </div>
              <div className={css.rowActions}>
                {activeRunSessionId !== undefined && onOpenSessionHistory !== undefined && (
                  <button
                    type="button"
                    className={css.pillBtn}
                    onClick={() => {
                      onOpenSessionHistory(activeRunSessionId)
                      source.closeModal()
                    }}
                  >
                    {t('active.openHistory')}
                  </button>
                )}
                <button
                  type="button"
                  className={`${css.pillBtn} ${css.pillBtnDanger}`}
                  disabled={state.stopping}
                  onClick={() => { void source.stopActiveTask() }}
                >
                  <IconStopFillRegular size={12} />
                  <span>{state.stopping ? t('active.stopping') : t('active.stopButton')}</span>
                </button>
              </div>
            </div>
          )}

          {completedRun !== undefined && (
            <div className={css.activeBanner} data-assist-completed-banner="">
              <div className={css.permMeta}>
                <span className={css.permNameRow}>
                  <StateDot state={completedRun.error === undefined ? 'done' : 'error'} />
                  <span>{t('completed.bannerTitle')} · {completedRun.appDisplayName}</span>
                </span>
                <p className={css.note}>
                  {t('completed.verifiedEdits', { count: String(completedRun.verifiedEdits) })}
                  {completedRun.summary.length > 0 ? ` · ${completedRun.summary}` : ''}
                  {completedRun.error !== undefined ? ` · ${completedRun.error}` : ''}
                </p>
              </div>
              {completedRunSessionId !== undefined && onOpenSessionHistory !== undefined && (
                <div className={css.rowActions}>
                  <button
                    type="button"
                    className={css.pillBtn}
                    data-assist-open-completed-session=""
                    onClick={() => {
                      onOpenSessionHistory(completedRunSessionId)
                      source.closeModal()
                    }}
                  >
                    {t('completed.openSession')}
                  </button>
                </div>
              )}
            </div>
          )}

          {state.activeTab === 'practice' && (
            <>
              <div className={css.card} data-assist-practice-panel="">
                <p className={css.note}>{t('practice.banner')}</p>
                <div className={css.cardHeader}>
                  <div className={css.modeSegment}>
                    <button
                      type="button"
                      className={css.modeOption}
                      data-selected={practiceMode === 'guide' ? 'true' : 'false'}
                      data-practice-mode="guide"
                      onClick={() => {
                        clearEditTimer()
                        setPracticeMode('guide')
                        setEditPhase('idle')
                        setGuideStep(1)
                        setGuideConfirmPending(false)
                      }}
                    >
                      {t('practice.modeGuide')}
                    </button>
                    <button
                      type="button"
                      className={css.modeOption}
                      data-selected={practiceMode === 'edit' ? 'true' : 'false'}
                      data-practice-mode="edit"
                      onClick={() => {
                        setPracticeMode('edit')
                        setGuideConfirmPending(false)
                        setEditPhase('idle')
                        setEditStepIdx(0)
                      }}
                    >
                      {t('practice.modeEdit')}
                    </button>
                  </div>
                  <button
                    type="button"
                    className={css.pillBtn}
                    onClick={resetPractice}
                  >
                    <IconRefreshOutlineRegular size={13} />
                    <span>{t('practice.reset')}</span>
                  </button>
                </div>

                <div className={css.practiceGrid}>
                  <div className={css.practiceWindow} data-practice-window="1">
                    <div className={css.practiceWindowTitle}>{t('practice.win1Title')}</div>
                    <div
                      className={
                        practiceMode === 'guide' && guideStep === 1
                          ? `${css.fieldGroup} ${css.fieldHighlighted}`
                          : css.fieldGroup
                      }
                    >
                      {practiceMode === 'guide' && guideStep === 1 && (
                        <span className={css.highlightPill} data-practice-highlight="step1">
                          {t('practice.pillStep1')}
                        </span>
                      )}
                      <label htmlFor={deptInputId} className={css.label}>{t('practice.fieldDeptLabel')}</label>
                      <input
                        id={deptInputId}
                        type="text"
                        className={css.input}
                        value={practiceDept}
                        placeholder={t('practice.fieldDeptPlaceholder')}
                        onFocus={handlePracticeFieldTouch}
                        onChange={(e) => {
                          handlePracticeFieldTouch()
                          setGuideConfirmPending(false)
                          setPracticeDept(e.target.value)
                        }}
                      />
                    </div>
                    <div className={css.fieldGroup}>
                      <label htmlFor={notesInputId} className={css.label}>{t('practice.fieldNotesLabel')}</label>
                      <input
                        id={notesInputId}
                        type="text"
                        className={css.input}
                        value={practiceNotes}
                        placeholder={t('practice.fieldNotesPlaceholder')}
                        onFocus={handlePracticeFieldTouch}
                        onChange={(e) => {
                          handlePracticeFieldTouch()
                          setPracticeNotes(e.target.value)
                        }}
                      />
                    </div>
                  </div>

                  <div className={css.practiceWindow} data-practice-window="2">
                    <div className={css.practiceWindowTitle}>{t('practice.win2Title')}</div>
                    <div
                      className={
                        practiceMode === 'guide' && guideStep === 2
                          ? `${css.fieldGroup} ${css.fieldHighlighted}`
                          : css.fieldGroup
                      }
                    >
                      {practiceMode === 'guide' && guideStep === 2 && (
                        <span className={css.highlightPill} data-practice-highlight="step2">
                          {t('practice.pillStep2')}
                        </span>
                      )}
                      <label htmlFor={contactInputId} className={css.label}>{t('practice.fieldContactLabel')}</label>
                      <input
                        id={contactInputId}
                        type="text"
                        className={css.input}
                        value={practiceContact}
                        placeholder={t('practice.fieldContactPlaceholder')}
                        onFocus={handlePracticeFieldTouch}
                        onChange={(e) => {
                          handlePracticeFieldTouch()
                          setGuideConfirmPending(false)
                          setPracticeContact(e.target.value)
                        }}
                      />
                    </div>
                    <button type="button" className={css.pillBtn} disabled>
                      <IconShieldOutlineRegular size={13} />
                      <span>{t('practice.highImpactButton')}</span>
                    </button>
                  </div>
                </div>

                <div className={css.practiceBar} data-practice-bar="">
                  <div className={css.permMeta}>
                    <span className={css.sectionTitle}>{t('practice.barAppName')}</span>
                    <p className={css.note} data-practice-status="">{practiceBarStatus()}</p>
                  </div>
                  <div className={css.rowActions}>
                    <button
                      type="button"
                      className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                      data-practice-primary=""
                      disabled={practiceMode === 'guide' && guideStep === 3}
                      onClick={handlePracticeBarPrimary}
                    >
                      <IconPlayOutlineRegular size={12} />
                      <span>{practicePrimaryLabel()}</span>
                    </button>
                    <button
                      type="button"
                      className={`${css.pillBtn} ${css.pillBtnDanger}`}
                      data-practice-stop=""
                      onClick={handlePracticeStop}
                    >
                      <IconStopFillRegular size={12} />
                      <span>{t('practice.barStop')}</span>
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {state.activeTab === 'real' && (
            <>
              {snapshot !== null && !snapshot.platformSupported && (
                <div className={`${css.card} ${css.warnCard}`}>
                  <h3 className={css.sectionTitle}>{t('real.unsupportedTitle')}</h3>
                  <p className={css.note}>{t('real.unsupportedBody')}</p>
                </div>
              )}

              {snapshot !== null && snapshot.platformSupported && !anyRealModeEnabled && (
                <div className={`${css.card} ${css.warnCard}`} data-assist-sealed-notice="">
                  <div className={css.cardHeader}>
                    <h3 className={css.sectionTitle}>{t('real.sealedNoticeTitle')}</h3>
                    <button
                      type="button"
                      className={css.pillBtn}
                      onClick={() => { source.setActiveTab('practice') }}
                    >
                      {t('real.tryPracticeButton')}
                    </button>
                  </div>
                  <p className={css.note}>{t('real.sealedNoticeBody')}</p>
                </div>
              )}

              <div className={css.card} data-assist-permissions-card="">
                <div className={css.cardHeader}>
                  <h3 className={css.sectionTitle}>{t('perms.title')}</h3>
                  <button
                    type="button"
                    className={css.pillBtn}
                    disabled={state.loading}
                    onClick={() => { void source.refreshSetup(true) }}
                  >
                    <IconRefreshOutlineRegular size={13} />
                    <span>{state.loading ? t('real.checking') : t('perms.checkAgain')}</span>
                  </button>
                </div>

                {permissionRow('accessibility', 'perms.accessibility', 'perms.accessibilityDesc', boolPermStatus(perms?.accessibility))}
                {permissionRow('input-monitoring', 'perms.inputMonitoring', 'perms.inputMonitoringDesc', boolPermStatus(perms?.inputMonitoring))}
                {permissionRow('screen-recording', 'perms.screenRecording', 'perms.screenRecordingDesc', boolPermStatus(perms?.screenRecording))}
                {(perms?.microphone !== undefined || state.voiceStatus?.voiceInputEnabled === true) && permissionRow(
                  'microphone',
                  'perms.microphone',
                  'perms.microphoneDesc',
                  perms?.microphone === 'authorized'
                    ? 'granted'
                    : perms?.microphone === 'denied' || perms?.microphone === 'restricted'
                      ? 'missing'
                      : perms?.microphone === 'not-determined'
                        ? 'prompt-on-use'
                        : 'unknown',
                )}

                {(missingAnyRequiredPerm || snapshot?.responsibleBuild.sealedBundleDetected === true) && (
                  <div className={css.dragBox} data-assist-drag-guide="">
                    <div
                      className={css.dragChip}
                      draggable={snapshot?.responsibleBuild.appBundlePath !== undefined}
                      onDragStart={handleDragAppBundle}
                    >
                      <IconShieldOutlineRegular size={14} />
                      <span>{t('perms.dragChipLabel')}</span>
                    </div>
                    <span className={css.dragArrow} aria-hidden="true">
                      <IconRightUpOutlineRegular size={15} />
                    </span>
                    <div className={css.permMeta}>
                      <span className={css.sectionTitle}>{t('perms.dragTitle')}</span>
                      <p className={css.note}>{t('perms.dragHint')}</p>
                      {snapshot?.responsibleBuild.signingMode === 'internal-adhoc' && (
                        <p className={css.note}>{t('perms.staleGrantHint')}</p>
                      )}
                      {snapshot?.responsibleBuild.cdHash !== undefined && (
                        <span className={css.monoCode}>
                          {t('perms.cdHashLabel')}: {snapshot.responsibleBuild.cdHash}
                        </span>
                      )}
                    </div>
                    {snapshot?.responsibleBuild.sealedBundleDetected === true && (
                      <button
                        type="button"
                        className={css.pillBtn}
                        onClick={() => { void source.revealResponsibleApp() }}
                      >
                        {t('perms.revealInFinder')}
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className={css.card} data-assist-picker-card="">
                <div className={css.cardHeader}>
                  <h3 className={css.sectionTitle}>{t('picker.title')}</h3>
                  <div className={css.rowActions}>
                    {anyRealModeEnabled && snapshot.platformSupported && (
                      <>
                        <button
                          type="button"
                          className={css.pillBtn}
                          data-assist-quick-app="textedit-new"
                          disabled={state.preparingApp !== null || state.loading}
                          onClick={() => { void handlePrepareQuickApp('textedit-new') }}
                        >
                          <span>
                            {state.preparingApp === 'textedit-new'
                              ? t('picker.preparing')
                              : t('picker.quickNewTextEdit')}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={css.pillBtn}
                          data-assist-quick-app="notes"
                          disabled={state.preparingApp !== null || state.loading}
                          onClick={() => { void handlePrepareQuickApp('notes') }}
                        >
                          <span>
                            {state.preparingApp === 'notes'
                              ? t('picker.preparing')
                              : t('picker.quickOpenNotes')}
                          </span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={css.pillBtn}
                      disabled={state.loading || state.preparingApp !== null}
                      onClick={() => { void source.refreshSetup(true) }}
                    >
                      <IconRefreshOutlineRegular size={13} />
                      <span>{state.loading ? t('real.checking') : t('real.refreshApps')}</span>
                    </button>
                  </div>
                </div>

                {perms !== undefined && !perms.screenRecording && (
                  <p className={css.note}>{t('picker.titlesSuppressedNotice')}</p>
                )}

                {snapshot === null || snapshot.runningApps.length === 0 ? (
                  <p className={css.note}>{t('picker.empty')}</p>
                ) : (
                  <div className={css.appList}>
                    {snapshot.runningApps.map((app) => {
                      const isSel = app.pid === selectedPid
                      const firstWin = app.windows[0]
                      const activeWindowId = selectedWindowId ?? firstWin?.windowId
                      return (
                        <div
                          key={app.pid}
                          className={css.appRow}
                          data-selected={isSel ? 'true' : 'false'}
                          data-assist-app-pid={String(app.pid)}
                        >
                          <button
                            type="button"
                            className={css.pillBtn}
                            onClick={() => {
                              setSelectedPid(app.pid)
                              setSelectedWindowId(firstWin?.windowId ?? null)
                            }}
                          >
                            <span>{app.appName}</span>
                          </button>
                          {isSel && firstWin !== undefined && activeWindowId !== undefined && (
                            <div className={css.rowActions}>
                              <select
                                className={css.select}
                                aria-label={t('picker.title')}
                                value={String(activeWindowId)}
                                onChange={(e) => { setSelectedWindowId(Number(e.target.value)) }}
                              >
                                {app.windows.map(win => (
                                  <option key={win.windowId} value={String(win.windowId)}>
                                    {formatWindowLabel(win, app.titlesSuppressed, t)}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className={css.pillBtn}
                                disabled={previewingWindowId !== null}
                                onClick={() => {
                                  void handlePreviewWindow(app.pid, activeWindowId)
                                }}
                              >
                                {previewingWindowId !== null ? t('picker.previewing') : t('picker.previewWindow')}
                              </button>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {selectedApp?.ambiguousTitles === true && (
                  <p className={css.note}>{t('picker.ambiguousNotice')}</p>
                )}
                {previewMessage !== null && <p className={css.errorNote}>{previewMessage}</p>}
              </div>

              <div className={css.card} data-assist-prepare-card="">
                <h3 className={css.sectionTitle}>{t('prepare.title')}</h3>
                <div className={css.modeSegment}>
                  <button
                    type="button"
                    className={css.modeOption}
                    data-selected={selectedMode === 'guide' ? 'true' : 'false'}
                    disabled={snapshot?.guideEnabled !== true}
                    onClick={() => { setSelectedMode('guide') }}
                  >
                    {t('prepare.modeGuide')}
                    {snapshot?.guideEnabled !== true ? ` · ${t('prepare.modeUnavailable')}` : ''}
                  </button>
                  <button
                    type="button"
                    className={css.modeOption}
                    data-selected={selectedMode === 'edit' ? 'true' : 'false'}
                    disabled={snapshot?.editEnabled !== true}
                    onClick={() => { setSelectedMode('edit') }}
                  >
                    {t('prepare.modeEdit')}
                    {snapshot?.editEnabled !== true ? ` · ${t('prepare.modeUnavailable')}` : ''}
                  </button>
                </div>

                <label htmlFor={taskInputId} className={css.label}>{t('prepare.taskLabel')}</label>
                {activeVoiceStatus !== null && (
                  <div className={css.voiceBox} data-assist-voice-panel="">
                    <span className={css.sectionTitle}>{t('voice.sectionTitle')}</span>
                    {(activeVoiceStatus.phase === 'unprepared'
                      || activeVoiceStatus.phase === 'cancelled'
                      || activeVoiceStatus.phase === 'failed') && (
                      <>
                        <p className={css.note}>{t('voice.unpreparedHint')}</p>
                        {activeVoiceStatus.phase === 'failed' && activeVoiceStatus.errorMessage !== undefined && (
                          <p className={css.errorNote}>
                            {t('voice.failedHint', { detail: activeVoiceStatus.errorMessage })}
                          </p>
                        )}
                        <div className={css.rowActions}>
                          {activeVoiceStatus.downloadSources.includes('https://hf-mirror.com') && (
                            <button
                              type="button"
                              className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                              data-assist-voice-prepare="hf-mirror"
                              disabled={state.voiceActionPending}
                              onClick={() => { void source.prepareVoiceModel('https://hf-mirror.com') }}
                            >
                              {t('voice.prepareMirrorButton')}
                            </button>
                          )}
                          {activeVoiceStatus.downloadSources.includes('https://huggingface.co') && (
                            <button
                              type="button"
                              className={css.pillBtn}
                              data-assist-voice-prepare="huggingface"
                              disabled={state.voiceActionPending}
                              onClick={() => { void source.prepareVoiceModel('https://huggingface.co') }}
                            >
                              {t('voice.prepareOfficialButton')}
                            </button>
                          )}
                          {activeVoiceStatus.downloadSources.length === 0 && (
                            <button
                              type="button"
                              className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                              data-assist-voice-prepare="default"
                              disabled={state.voiceActionPending}
                              onClick={() => { void source.prepareVoiceModel() }}
                            >
                              {t('voice.prepareDefaultButton')}
                            </button>
                          )}
                        </div>
                      </>
                    )}

                    {isActiveVoicePrepPhase(activeVoiceStatus.phase) && (
                      <div className={css.rowActions} data-assist-voice-progress="">
                        <span className={css.note}>
                          {activeVoiceStatus.phase === 'downloading'
                            && activeVoiceStatus.activeResource !== undefined
                            && activeVoiceStatus.completedBytes !== undefined
                            ? t('voice.downloadingProgress', {
                              resource: activeVoiceStatus.activeResource,
                              mb: (activeVoiceStatus.completedBytes / (1024 * 1024)).toFixed(1),
                            })
                            : t('voice.preparingStatus')}
                        </span>
                        <button
                          type="button"
                          className={css.pillBtn}
                          data-assist-voice-cancel-prepare=""
                          disabled={state.voiceActionPending || activeVoiceStatus.phase === 'cancelling'}
                          onClick={() => { void source.cancelVoicePreparation() }}
                        >
                          {t('voice.cancelPrepareButton')}
                        </button>
                      </div>
                    )}

                    {(activeVoiceStatus.phase === 'standby' || activeVoiceStatus.phase === 'ready') && (
                      <div className={css.rowActions} data-assist-voice-ready="">
                        {!voiceRecording ? (
                          <button
                            type="button"
                            className={css.pillBtn}
                            data-assist-voice-record=""
                            disabled={state.voiceTranscribing}
                            onClick={() => {
                              void handleStartVoiceRecording(activeVoiceStatus.maxPttDurationMs)
                            }}
                          >
                            {state.voiceTranscribing ? t('voice.transcribingStatus') : t('voice.recordButton')}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                              data-assist-voice-stop-record=""
                              onClick={() => { void handleStopVoiceRecording() }}
                            >
                              {t('voice.stopRecordButton')}
                            </button>
                            <button
                              type="button"
                              className={css.pillBtn}
                              data-assist-voice-cancel-record=""
                              onClick={() => { cancelActiveVoiceRecording() }}
                            >
                              {t('voice.cancelRecordButton')}
                            </button>
                            <span className={css.note}>{t('voice.recordingStatus')}</span>
                          </>
                        )}
                      </div>
                    )}

                    {voiceNotice !== null && (
                      <div className={css.rowActions} data-assist-voice-notice="">
                        <p className={css.errorNote}>{voiceNotice.text}</p>
                        {voiceNotice.kind === 'permission' && (
                          <button
                            type="button"
                            className={css.pillBtn}
                            data-assist-voice-mic-settings=""
                            onClick={() => { void handleOpenSettings('microphone') }}
                          >
                            {t('voice.openMicSettings')}
                          </button>
                        )}
                      </div>
                    )}

                    {activeVoiceStatus.globalPttHotkeyEnabled && (
                      <div className={css.voiceShortcutRow} data-assist-voice-shortcut="">
                        <label htmlFor={shortcutSelectId} className={css.label}>
                          {t('voice.shortcutLabel')}
                        </label>
                        <select
                          id={shortcutSelectId}
                          className={css.select}
                          value={state.pttShortcut}
                          onChange={(e) => {
                            source.setPttShortcut(e.target.value as DesktopAssistPttShortcut)
                          }}
                        >
                          <option value="none">{t('voice.shortcutNone')}</option>
                          <option value="Ctrl+Alt+Space">{t('voice.shortcutCtrlAltSpace')}</option>
                          <option value="Shift+Alt+Space">{t('voice.shortcutShiftAltSpace')}</option>
                          <option value="Alt+Space">{t('voice.shortcutAltSpace')}</option>
                        </select>
                        <p className={css.note}>{t('voice.shortcutHint')}</p>
                      </div>
                    )}
                  </div>
                )}
                <textarea
                  id={taskInputId}
                  className={css.textarea}
                  value={taskText}
                  placeholder={t('prepare.taskPlaceholder')}
                  onChange={(e) => { setTaskText(e.target.value) }}
                />

                <label className={css.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={preferTextOnly}
                    onChange={(e) => { setPreferTextOnly(e.target.checked) }}
                  />
                  <span>{t('prepare.textOnlyToggle')}</span>
                </label>

                <p className={css.note}>
                  {t('prepare.routeLabel')}:{' '}
                  {snapshot?.approvedRoutes[0] !== undefined
                    ? `${snapshot.approvedRoutes[0].providerId} / ${snapshot.approvedRoutes[0].modelId}`
                    : t('prepare.routeNone')}
                </p>

                <p className={css.note}>{t('prepare.draftPreservedHint')}</p>

                {state.error !== null && (launchNotice === null || launchNotice.ok || launchNotice.text !== state.error) && (
                  <p className={css.errorNote}>{state.error}</p>
                )}
                {launchNotice !== null && (
                  <p className={launchNotice.ok ? css.successNote : css.errorNote}>
                    {launchNotice.text}
                  </p>
                )}

                <div className={css.rowActions}>
                  <button
                    type="button"
                    className={`${css.pillBtn} ${css.pillBtnPrimary}`}
                    data-assist-start-button=""
                    disabled={!canLaunchSelectedMode || state.starting || (selectedApp === undefined && !quickAppIntentMatched)}
                    onClick={() => { void handleStartRealTask() }}
                  >
                    <IconPlayOutlineRegular size={12} />
                    <span>{state.starting ? t('prepare.starting') : t('prepare.startButton')}</span>
                  </button>
                </div>
              </div>
            </>
          )}

          {state.activeTab === 'recovery' && (
            <div className={css.card} data-assist-recovery-panel="">
              <div className={css.cardHeader}>
                <h3 className={css.sectionTitle}>{t('recovery.title')}</h3>
                <button
                  type="button"
                  className={css.pillBtn}
                  disabled={state.orphanedRecoveryStatus === 'loading'}
                  onClick={() => { void source.refreshOrphanedRecovery() }}
                >
                  <IconRefreshOutlineRegular size={13} />
                  <span>{t('recovery.refresh')}</span>
                </button>
              </div>
              <p className={css.note}>{t('recovery.subtitle')}</p>
              {state.orphanedRecoveryStatus === 'unavailable' && (
                <p className={css.note}>{t('recovery.unavailable')}</p>
              )}
              {state.orphanedRecoveryStatus === 'ok' && state.orphanedRecoveryActions.length === 0 && (
                <p className={css.note}>{t('recovery.empty')}</p>
              )}
              {state.orphanedRecoveryActions.map((item) => {
                const checkRes = recoveryResults[item.actionId]
                return (
                  <div key={item.actionId} className={css.permRow} data-assist-recovery-row={item.actionId}>
                    <div className={css.permMeta}>
                      <span className={css.sectionTitle}>{item.fieldLabel}</span>
                      <span className={css.monoCode}>{item.actionId}</span>
                      {checkRes !== undefined && (
                        <p className={css.note}>{formatRecoveryCheckOutcome(checkRes, t)}</p>
                      )}
                    </div>
                    {item.recoveryEligible && (
                      <button
                        type="button"
                        className={css.pillBtn}
                        disabled={checkingRecoveryId === item.actionId}
                        onClick={() => { void handleRunOrphanedCheck(item.sessionId, item.actionId) }}
                      >
                        {checkingRecoveryId === item.actionId ? t('recovery.checking') : t('recovery.checkButton')}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * Unified single main-window Video Workbench page (`main` slot).
 * @module @deepseek-ai/dsh-experimental-desktop-media/client/WorkbenchPage
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react'
import { createPortal } from 'react-dom'
import type {
  SessionVideoProjectResult,
  VideoCaptionCue,
  VideoCaptionStyle,
  VideoProject,
  VideoProjectGenerationRecord,
  VideoProjectRecipe,
  VideoProjectShot,
  VideoProjectShotInput,
  VideoProjectTracks,
  VideoShotCrop,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { buildCaptionsFromShotsAndNarration, parseSrtToCaptionCues } from '../caption-utils.ts'
import { NS } from './locales.ts'
import type { MediaRuntimeRow, MediaSessionRemotes, MediaVoiceRow, MediaWorkRow } from './remotes.ts'
import { projectRemoteOf } from './remotes.ts'
import { RecipeEditor } from './RecipeEditor.tsx'
import { encodeMediaBytes } from './VoicePicker.tsx'
import { setWorksOpen } from './works-state.ts'
import type { ProjectEditorViewState, WorkbenchStore } from './workbench-store.ts'
import css from './WorkbenchPage.module.css'

/** Pending approval item projected for the project's owning backing session. */
export interface PendingApprovalQuestion {
  readonly callId: string
  readonly questions: readonly {
    readonly id: string
    readonly question: string
    readonly detail?: string | undefined
    readonly options?: readonly { readonly label: string; readonly description?: string | undefined }[] | undefined
  }[]
}

/** Host & sibling services injected into the workbench page. */
export interface WorkbenchPageInjected {
  readonly store: WorkbenchStore
  readonly remotes: MediaSessionRemotes
  readonly openSession?: (sessionId: SessionId) => void
  readonly closeWorkbench?: (returnSessionId?: SessionId) => void
  readonly pendingQuestionsForSession?: (sessionId: SessionId) => readonly PendingApprovalQuestion[]
  readonly subscribeApprovals?: (sessionId: SessionId, listener: () => void) => () => void
  readonly answerApprovalQuestion?: (
    sessionId: SessionId,
    callId: string,
    answers: readonly { readonly id: string; readonly selected: readonly string[] }[],
  ) => Promise<boolean>
}

/** Complete props of {@link WorkbenchPage}. */
export type WorkbenchPageProps =
  PropsRuntime<'main'>
  & WorkbenchPageInjected
  & PropsLocale<typeof NS>

type EditorTab = NonNullable<ProjectEditorViewState['activeTab']>

const NARROW_MAX_WIDTH = 959
const DEFAULT_CROP: VideoShotCrop = { focalX: 0.5, focalY: 0.5, zoom: 1 }

function isPictureAsset(work: MediaWorkRow): boolean {
  return work.kind === 'video'
    || work.kind === 'composed'
    || (work.kind === 'import' && /\.(?:mov|mp4|png|jpe?g|webp)$/iu.test(work.name))
}

function isAudioAsset(work: MediaWorkRow): boolean {
  return work.kind === 'speech' || /\.(?:wav|mp3|m4a)$/iu.test(work.name)
}

function isCaptionsAsset(work: MediaWorkRow): boolean {
  return /\.srt$/iu.test(work.name)
}

function mintClientUuid(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function currentEditorHead(project: VideoProject): {
  title: string
  script: string | undefined
  targetDurationSeconds: number | undefined
  shots: readonly VideoProjectShot[]
  tracks: VideoProjectTracks | undefined
  recipe: VideoProjectRecipe | undefined
  selectedShotId: string | undefined
  previewPositionSeconds: number | undefined
} {
  if (project.draft !== undefined) {
    return {
      title: project.draft.title,
      script: project.draft.script,
      targetDurationSeconds: project.draft.targetDurationSeconds,
      shots: project.draft.shots,
      tracks: project.draft.tracks,
      recipe: project.draft.recipe,
      selectedShotId: project.draft.selectedShotId,
      previewPositionSeconds: project.draft.previewPositionSeconds,
    }
  }
  const latest = project.revisions[0]
  return {
    title: latest?.title ?? '',
    script: latest?.script,
    targetDurationSeconds: latest?.targetDurationSeconds,
    shots: latest?.shots ?? [],
    tracks: latest?.tracks,
    recipe: latest?.recipe,
    selectedShotId: latest?.shots[0]?.shotId,
    previewPositionSeconds: 0,
  }
}

function serializeShotInputs(shots: readonly VideoProjectShot[]): VideoProjectShotInput[] {
  return shots.map(s => ({
    shotId: s.shotId,
    ...(s.artifactId === undefined ? {} : { artifactId: s.artifactId }),
    ...(s.label === undefined ? {} : { label: s.label }),
    ...(s.copy === undefined ? {} : { copy: s.copy }),
    ...(s.durationSeconds === undefined ? {} : { durationSeconds: s.durationSeconds }),
    ...(s.visualSource === undefined ? {} : { visualSource: s.visualSource }),
    ...(s.visualPrompt === undefined ? {} : { visualPrompt: s.visualPrompt }),
    ...(s.framing === undefined ? {} : { framing: s.framing }),
  }))
}

function estimateGenerationCostYuan(mode: 'still' | 'video' | 'speech'): string {
  if (mode === 'still') return '0.03'
  if (mode === 'speech') return '0.01'
  return '2.50'
}

function readBytesAsBase64(file: File): Promise<string> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then(buf => encodeMediaBytes(new Uint8Array(buf)))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (result instanceof ArrayBuffer) {
        resolve(encodeMediaBytes(new Uint8Array(result)))
      } else {
        reject(new Error('Failed to read file bytes'))
      }
    }
    reader.onerror = () => { reject(reader.error ?? new Error('File read error')) }
    reader.readAsArrayBuffer(file)
  })
}

async function fetchChunkedPreviewUrl(
  projectRemote: NonNullable<MediaSessionRemotes['videoProject']>,
  params: {
    readonly workspaceId?: string
    readonly projectId: string
    readonly artifactId: string
    readonly expectedVersion?: string
    readonly lease?: boolean
  },
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly version: string; readonly dispose: () => void }> {
  const parts: Uint8Array[] = []
  let offset = 0
  let total = Number.POSITIVE_INFINITY
  let chunkVersion: string | undefined
  while (offset < total) {
    const firstChunkVersion = offset === 0 ? params.expectedVersion : chunkVersion
    const res = await projectRemote({
      ...(params.workspaceId === undefined ? {} : { workspaceId: params.workspaceId }),
      operation: {
        kind: 'preview',
        artifactId: params.artifactId,
        projectId: params.projectId,
        offset,
        ...(firstChunkVersion === undefined ? {} : { version: firstChunkVersion }),
        ...(offset === 0 && params.lease === true ? { lease: true } : {}),
      },
    }, signal)
    if (!res.ok || res.value.kind !== 'preview') {
      throw new Error(res.ok ? 'Preview read returned unexpected payload' : res.error.message)
    }
    total = res.value.size
    chunkVersion = res.value.version
    const binary = atob(res.value.bytes)
    const chunk = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) chunk[i] = binary.charCodeAt(i)
    if (chunk.length === 0) break
    parts.push(chunk)
    offset += chunk.length
  }
  const blobParts = parts.map(part => Uint8Array.from(part).buffer)
  const blob = new Blob(blobParts, { type: 'video/mp4' })
  const url = URL.createObjectURL(blob)
  return {
    url,
    version: chunkVersion ?? '',
    dispose: () => {
      URL.revokeObjectURL(url)
    },
  }
}

async function fetchChunkedAudioUrl(
  projectRemote: NonNullable<MediaSessionRemotes['videoProject']>,
  params: {
    readonly workspaceId?: string
    readonly projectId: string
    readonly artifactId: string
  },
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly dispose: () => void }> {
  const parts: Uint8Array[] = []
  let offset = 0
  let total = Number.POSITIVE_INFINITY
  let mimeType = 'audio/mpeg'
  while (offset < total) {
    const res = await projectRemote({
      ...(params.workspaceId === undefined ? {} : { workspaceId: params.workspaceId }),
      operation: {
        kind: 'readAudio',
        artifactId: params.artifactId,
        projectId: params.projectId,
        offset,
      },
    }, signal)
    if (!res.ok || res.value.kind !== 'readAudio') {
      throw new Error(res.ok ? 'Audio read returned unexpected payload' : res.error.message)
    }
    total = res.value.size
    mimeType = res.value.mimeType
    const binary = atob(res.value.bytes)
    const chunk = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) chunk[i] = binary.charCodeAt(i)
    if (chunk.length === 0) break
    parts.push(chunk)
    offset += chunk.length
  }
  const blob = new Blob(parts.map(part => Uint8Array.from(part).buffer), { type: mimeType })
  const url = URL.createObjectURL(blob)
  return {
    url,
    dispose: () => {
      URL.revokeObjectURL(url)
    },
  }
}

/**
 * Unified single-window Video Workbench rendered in the `main` shell slot.
 * @param props - injected stores, remotes, navigation callbacks, and locale translator.
 * @returns the workbench editor view or disabled fallback view.
 */
export function WorkbenchPage({
  store,
  remotes,
  openSession,
  closeWorkbench,
  pendingQuestionsForSession,
  subscribeApprovals,
  answerApprovalQuestion,
  t,
}: WorkbenchPageProps) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const projectRemote = useMemo(() => projectRemoteOf(remotes), [remotes])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const importFileRef = useRef<HTMLInputElement | null>(null)
  const shotImportTargetRef = useRef<string | undefined>(undefined)
  const shotImportFileRef = useRef<HTMLInputElement | null>(null)
  const srtCueImportRef = useRef<HTMLInputElement | null>(null)
  const startImportRef = useRef<HTMLInputElement | null>(null)
  const srtTextCacheRef = useRef<Map<string, string>>(new Map())

  const [containerWidth, setContainerWidth] = useState(0)
  const isNarrow = containerWidth > 0 && containerWidth <= NARROW_MAX_WIDTH

  const [runtime, setRuntime] = useState<MediaRuntimeRow | undefined>()
  const [recentProjects, setRecentProjects] = useState<readonly VideoProject[]>([])
  const [project, setProject] = useState<VideoProject | undefined>()
  const [assets, setAssets] = useState<readonly MediaWorkRow[]>([])
  const [voices, setVoices] = useState<readonly MediaVoiceRow[]>([])
  const [recipeCatalog, setRecipeCatalog] = useState<Extract<SessionVideoProjectResult, { kind: 'recipeOptions' }> | undefined>()
  const [budgetInfo, setBudgetInfo] = useState<string | undefined>()
  const [sessionBudget, setSessionBudget] = useState<{ calls: number; yuan: number; maxCalls: number; maxYuan: number } | undefined>()

  // Draft fields controlled cleanly per open project
  const [title, setTitle] = useState('')
  const [script, setScript] = useState('')
  const [targetDurationSeconds, setTargetDurationSeconds] = useState<number | undefined>()
  const [shots, setShots] = useState<readonly VideoProjectShot[]>([])
  const [tracks, setTracks] = useState<VideoProjectTracks | undefined>()
  const [recipe, setRecipe] = useState<VideoProjectRecipe | undefined>()
  const [selectedShotId, setSelectedShotId] = useState<string | undefined>()
  const [aspect, setAspect] = useState<'landscape' | 'portrait'>('landscape')
  const [selectedRevision, setSelectedRevision] = useState<number | undefined>()
  const [, setApprovalRevision] = useState(0)
  const [sourceOpen, setSourceOpen] = useState(true)
  const [activeTab, setActiveTab] = useState<EditorTab>('timeline')
  const [dirty, setDirty] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | undefined>()
  const [sourceNotice, setSourceNotice] = useState<string | undefined>()
  const [exitPromptOpen, setExitPromptOpen] = useState(false)

  // Start page topic fields
  const [topicTitle, setTopicTitle] = useState('')
  const [topicCopy, setTopicCopy] = useState('')
  const [topicDuration, setTopicDuration] = useState(15)
  const [topicLayout, setTopicLayout] = useState<'landscape' | 'portrait'>('landscape')
  const [busyAction, setBusyAction] = useState<string | undefined>()

  // Topic draft, shot generation, audition & approval overlays
  const [generations, setGenerations] = useState<readonly VideoProjectGenerationRecord[]>([])
  const [settlingApprovalCallIds, setSettlingApprovalCallIds] = useState<readonly string[]>([])
  const settlingApprovalCallIdsRef = useRef<readonly string[]>([])
  settlingApprovalCallIdsRef.current = settlingApprovalCallIds
  const [topicDraftStatus, setTopicDraftStatus] = useState<'idle' | 'running' | 'completed' | 'model-missing' | 'failed'>('idle')
  const [topicDraftError, setTopicDraftError] = useState<string | undefined>()
  const [overlay, setOverlay] = useState<'audition' | 'generation' | null>(null)
  const [auditionAudioId, setAuditionAudioId] = useState('')
  const [auditionVoiceId, setAuditionVoiceId] = useState('')
  const [auditionText, setAuditionText] = useState('')
  const [auditionAudioUrl, setAuditionAudioUrl] = useState<string | undefined>()
  const auditionAudioCleanupRef = useRef<(() => void) | undefined>(undefined)
  const [genMode, setGenMode] = useState<'still' | 'video' | 'speech'>('still')
  const [genProvider, setGenProvider] = useState<'minimax' | 'seedance'>('minimax')
  const [genPrompt, setGenPrompt] = useState('')
  const [dragAssetId, setDragAssetId] = useState<string | undefined>()

  // Preview state + cancellation + lease cleanup
  const [previewStatus, setPreviewStatus] = useState<'idle' | 'rendering' | 'ready' | 'stale' | 'missing' | 'cancelled'>('idle')
  const [previewUrl, setPreviewUrl] = useState<string | undefined>()
  const [previewSubtitleMode, setPreviewSubtitleMode] = useState<'burn-in' | 'external-srt' | undefined>()
  const previewAbortRef = useRef<AbortController | undefined>(undefined)
  const previewGenRef = useRef(0)
  const previewUrlRef = useRef<string | undefined>(undefined)
  const pendingRestoreTimeRef = useRef<number | undefined>(undefined)
  const previewLeaseRef = useRef<{ workspaceId?: string; projectId: string; version: string; dispose: () => void } | undefined>(undefined)
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const projectRef = useRef<VideoProject | undefined>(undefined)
  projectRef.current = project
  const titleRef = useRef('')
  titleRef.current = title
  const scriptRef = useRef('')
  scriptRef.current = script
  const targetDurationRef = useRef<number | undefined>(undefined)
  targetDurationRef.current = targetDurationSeconds
  const shotsRef = useRef<readonly VideoProjectShot[]>([])
  shotsRef.current = shots
  const tracksRef = useRef<VideoProjectTracks | undefined>(undefined)
  tracksRef.current = tracks
  const recipeRef = useRef<VideoProjectRecipe | undefined>(undefined)
  recipeRef.current = recipe
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const topicDraftStatusRef = useRef<'idle' | 'running' | 'completed' | 'model-missing' | 'failed'>('idle')
  topicDraftStatusRef.current = topicDraftStatus

  const releaseAuditionAudio = useCallback(() => {
    auditionAudioCleanupRef.current?.()
    auditionAudioCleanupRef.current = undefined
    setAuditionAudioUrl(undefined)
  }, [])

  interface QueuedDraftPayload {
    readonly projectId: string
    readonly workspaceId?: string
    readonly baseRevision: number
    readonly fallbackTitle: string
    readonly title: string
    readonly script?: string | undefined
    readonly targetDurationSeconds?: number | undefined
    readonly shots: readonly VideoProjectShot[]
    readonly tracks?: VideoProjectTracks | undefined
    readonly recipe?: VideoProjectRecipe | undefined
    readonly selectedShotId?: string | undefined
    readonly previewPositionSeconds?: number | undefined
  }
  const draftEpochRef = useRef(0)
  const pendingDraftRef = useRef<QueuedDraftPayload | undefined>(undefined)
  const autosaveAbortRef = useRef<AbortController | undefined>(undefined)
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve())
  const unmountedRef = useRef(false)

  const workbenchDisabled = runtime?.workbenchEnabled === false

  // Observe container CSS width for 959/960 responsive layout switching.
  useEffect(() => {
    const el = rootRef.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const updateWidth = (width: number) => {
      setContainerWidth(width)
      if (width > 0 && width <= NARROW_MAX_WIDTH) {
        setSourceOpen(false)
      }
    }
    updateWidth(el.getBoundingClientRect().width)
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? 0
      updateWidth(nextWidth)
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [])

  const releaseActivePreview = useCallback((notifyHost = true) => {
    const lease = previewLeaseRef.current
    previewLeaseRef.current = undefined
    if (lease !== undefined) {
      lease.dispose()
      if (notifyHost && projectRemote !== undefined && lease.version !== '') {
        void projectRemote({
          ...(lease.workspaceId === undefined ? {} : { workspaceId: lease.workspaceId }),
          operation: { kind: 'releasePreview', projectId: lease.projectId, version: lease.version },
        }).catch(() => undefined)
      }
    }
    previewUrlRef.current = undefined
    setPreviewUrl(undefined)
  }, [projectRemote])

  const loadRuntimeAndProjects = useCallback(async (signal?: AbortSignal) => {
    const rt = await remotes.mediaRuntimeStatus(signal)
    if (rt.ok && !signal?.aborted) setRuntime(rt.value)
    if (projectRemote === undefined) return
    const listed = await projectRemote({ operation: { kind: 'listAll' } }, signal)
    if (listed.ok && listed.value.kind === 'listAll' && !signal?.aborted) {
      setRecentProjects(listed.value.projects)
      const activeJobs = listed.value.projects.filter(item => item.activeJob !== undefined).length
      const pendingApprovals = listed.value.projects.reduce(
        (sum, item) => sum + (item.pendingApprovalCount ?? 0),
        0,
      )
      store.setActivity({ activeJobs, pendingApprovals })
    }
  }, [projectRemote, remotes, store])

  useEffect(() => {
    const ac = new AbortController()
    void loadRuntimeAndProjects(ac.signal)
    if (projectRemote !== undefined) {
      void projectRemote({ operation: { kind: 'recipeOptions' } }, ac.signal).then((res) => {
        if (res.ok && res.value.kind === 'recipeOptions' && !ac.signal.aborted) {
          setRecipeCatalog(res.value)
        }
      })
    }
    void remotes.listMediaVoices(ac.signal).then((res) => {
      if (res.ok && !ac.signal.aborted) setVoices(res.value)
    })
    return () => {
      ac.abort()
    }
  }, [loadRuntimeAndProjects, remotes, snap.openIntentVersion])

  const enqueueWrite = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = writeQueueRef.current.then(task, task)
    writeQueueRef.current = run.then(() => undefined, () => undefined)
    return run
  }, [])

  const cancelPendingAutosave = useCallback(() => {
    if (autosaveTimerRef.current !== undefined) {
      clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = undefined
    }
    pendingDraftRef.current = undefined
    draftEpochRef.current += 1
    autosaveAbortRef.current?.abort()
    autosaveAbortRef.current = undefined
  }, [])

  const persistDraftPayload = useCallback(async (
    payload: QueuedDraftPayload,
    expectedEpoch: number,
  ): Promise<boolean> => {
    if (projectRemote === undefined || workbenchDisabled) return false
    if (draftEpochRef.current !== expectedEpoch) return false
    const ac = new AbortController()
    autosaveAbortRef.current = ac
    try {
      const res = await projectRemote({
        ...(payload.workspaceId === undefined ? {} : { workspaceId: payload.workspaceId }),
        operation: {
          kind: 'saveDraft',
          projectId: payload.projectId,
          baseRevision: payload.baseRevision,
          title: payload.title.trim() || payload.fallbackTitle,
          ...(payload.script === undefined ? {} : { script: payload.script }),
          ...(payload.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: payload.targetDurationSeconds }),
          shots: serializeShotInputs(payload.shots),
          ...(payload.tracks === undefined ? {} : { tracks: payload.tracks }),
          ...(payload.recipe === undefined ? {} : { recipe: payload.recipe }),
          ...(payload.selectedShotId === undefined ? {} : { selectedShotId: payload.selectedShotId }),
          ...(payload.previewPositionSeconds === undefined ? {} : { previewPositionSeconds: payload.previewPositionSeconds }),
        },
      }, ac.signal)
      if (draftEpochRef.current !== expectedEpoch || unmountedRef.current) return res.ok
      if (res.ok && res.value.kind === 'saveDraft') {
        if (projectRef.current?.projectId === payload.projectId) {
          setProject(res.value.project)
          setDirty(true)
          setStatusNotice(t('workbench.autosaved'))
        }
        return true
      }
      if (!res.ok) setStatusNotice(res.error.message || t('projects.failed'))
      return false
    } catch {
      if (draftEpochRef.current === expectedEpoch && !unmountedRef.current) {
        setStatusNotice(t('projects.failed'))
      }
      return false
    } finally {
      if (autosaveAbortRef.current === ac) autosaveAbortRef.current = undefined
    }
  }, [projectRemote, t, workbenchDisabled])

  const flushPendingAutosave = useCallback(async (): Promise<boolean> => {
    if (autosaveTimerRef.current !== undefined) {
      clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = undefined
    }
    const payload = pendingDraftRef.current
    pendingDraftRef.current = undefined
    const epoch = draftEpochRef.current
    return await enqueueWrite(async () => (
      payload === undefined ? true : await persistDraftPayload(payload, epoch)
    ))
  }, [enqueueWrite, persistDraftPayload])

  const invalidatePreviewOnRenderEdit = useCallback((targetProjectId?: string) => {
    const pid = targetProjectId ?? projectRef.current?.projectId
    const wasRendering = previewAbortRef.current !== undefined
    previewGenRef.current += 1
    previewAbortRef.current?.abort()
    previewAbortRef.current = undefined
    if (wasRendering && pid !== undefined && projectRemote !== undefined) {
      const wsId = projectRef.current?.workspaceId
      void projectRemote({
        ...(wsId === undefined ? {} : { workspaceId: wsId }),
        operation: { kind: 'cancelPreview', projectId: pid },
      }).catch(() => undefined)
    }
    const existingCached = pid === undefined ? undefined : store.getSnapshot().viewByProject[pid]?.cachedPreview
    if (previewUrlRef.current !== undefined || existingCached !== undefined) {
      setPreviewStatus('stale')
      if (pid !== undefined && existingCached !== undefined) {
        store.updateProjectView(pid, { cachedPreview: { ...existingCached, stale: true } })
      }
    } else if (wasRendering) {
      setPreviewStatus('idle')
    }
  }, [projectRemote, store])

  // Load selected project + workspace works + saved view state + reacquire authorized cached preview
  useEffect(() => {
    const selectedId = snap.selectedProjectId
    previewGenRef.current += 1
    previewAbortRef.current?.abort()
    previewAbortRef.current = undefined
    cancelPendingAutosave()
    releaseActivePreview()
    pendingRestoreTimeRef.current = undefined
    setPreviewStatus('idle')
    setSourceNotice(undefined)
    setStatusNotice(undefined)
    releaseAuditionAudio()
    setGenerations([])
    setSettlingApprovalCallIds([])
    setTopicDraftStatus('idle')
    setTopicDraftError(undefined)
    if (selectedId === undefined || projectRemote === undefined) {
      setProject(undefined)
      setScript('')
      setTargetDurationSeconds(undefined)
      setOverlay(null)
      return
    }
    let cancelled = false
    const isCancelled = (): boolean => cancelled
    const ac = new AbortController()
    const loadGen = previewGenRef.current
    void (async () => {
      const got = await projectRemote({ operation: { kind: 'get', projectId: selectedId } }, ac.signal)
      if (isCancelled()) return
      if (!got.ok || got.value.kind !== 'get') {
        if (!got.ok) setStatusNotice(got.error.message || t('projects.failed'))
        return
      }
      const loaded = got.value.project
      setProject(loaded)
      const head = currentEditorHead(loaded)
      const remembered = store.getSnapshot().viewByProject[selectedId]
      const initialAspect = head.tracks?.layout === 'portrait'
        ? 'portrait'
        : head.tracks?.layout === 'landscape'
          ? 'landscape'
          : (remembered?.activeAspect ?? 'landscape')
      setTitle(head.title)
      setScript(head.script ?? '')
      setTargetDurationSeconds(head.targetDurationSeconds)
      setShots(head.shots)
      setTracks(head.tracks)
      setRecipe(head.recipe)
      setSelectedRevision(loaded.revisions[0]?.revision)
      setAspect(initialAspect)
      setSelectedShotId(remembered?.selectedShotId ?? head.selectedShotId ?? head.shots[0]?.shotId)
      setOverlay(remembered?.overlay ?? null)
      setAuditionAudioId(remembered?.auditionAudioId ?? head.tracks?.narration?.[0]?.artifactId ?? '')
      setAuditionVoiceId(remembered?.auditionVoiceId ?? '')
      setAuditionText(remembered?.auditionText ?? '')
      setGenMode(remembered?.generationMode ?? 'still')
      setGenProvider(remembered?.generationProvider ?? 'minimax')
      setGenPrompt(remembered?.generationPrompt ?? '')
      if (remembered?.sourceOpen !== undefined) setSourceOpen(remembered.sourceOpen)
      if (remembered?.activeTab !== undefined) setActiveTab(remembered.activeTab)
      setDirty(loaded.draft !== undefined)

      if (loaded.workspaceId !== undefined) {
        const works = await remotes.listMediaWorks({ workspaceId: loaded.workspaceId }, ac.signal)
        if (works.ok && !isCancelled()) setAssets(works.value)
        const budget = await projectRemote({
          workspaceId: loaded.workspaceId,
          operation: { kind: 'budget', projectId: loaded.projectId },
        }, ac.signal)
        if (budget.ok && budget.value.kind === 'budget' && !isCancelled()) {
          setSessionBudget(budget.value.session)
          setBudgetInfo(t('projects.assetSpend', {
            calls: budget.value.project.calls,
            yuan: budget.value.project.yuan.toFixed(2),
          }))
        }
      }
      const statusRes = await projectRemote({
        ...(loaded.workspaceId === undefined ? {} : { workspaceId: loaded.workspaceId }),
        operation: { kind: 'generationStatus', projectId: loaded.projectId },
      }, ac.signal)
      if (statusRes.ok && statusRes.value.kind === 'generationStatus' && !isCancelled()) {
        setGenerations(statusRes.value.generations)
        setTopicDraftStatus(statusRes.value.topicDraftStatus)
        setTopicDraftError(statusRes.value.topicDraftError)
        setSessionBudget(statusRes.value.budget)
      }
      if (isCancelled()) return
      const restorePos = remembered?.previewPositionSeconds ?? head.previewPositionSeconds ?? 0
      pendingRestoreTimeRef.current = restorePos > 0 ? restorePos : undefined

      const cached = remembered?.cachedPreview
      if (cached !== undefined) {
        try {
          const fetched = await fetchChunkedPreviewUrl(projectRemote, {
            ...(loaded.workspaceId === undefined ? {} : { workspaceId: loaded.workspaceId }),
            projectId: loaded.projectId,
            artifactId: cached.artifactId,
            expectedVersion: cached.version,
            lease: true,
          }, ac.signal)
          if (isCancelled() || previewGenRef.current !== loadGen) {
            fetched.dispose()
            void projectRemote({
              ...(loaded.workspaceId === undefined ? {} : { workspaceId: loaded.workspaceId }),
              operation: { kind: 'releasePreview', projectId: loaded.projectId, version: cached.version },
            }).catch(() => undefined)
            return
          }
          previewLeaseRef.current = {
            ...(loaded.workspaceId === undefined ? {} : { workspaceId: loaded.workspaceId }),
            projectId: loaded.projectId,
            version: cached.version,
            dispose: fetched.dispose,
          }
          setPreviewSubtitleMode(cached.subtitleMode)
          previewUrlRef.current = fetched.url
          setPreviewUrl(fetched.url)
          setPreviewStatus(cached.stale ? 'stale' : 'ready')
          if (videoRef.current !== null && videoRef.current.readyState >= 1 && pendingRestoreTimeRef.current !== undefined) {
            videoRef.current.currentTime = pendingRestoreTimeRef.current
            pendingRestoreTimeRef.current = undefined
          }
        } catch {
          if (!isCancelled() && previewGenRef.current === loadGen) {
            previewUrlRef.current = undefined
            setPreviewUrl(undefined)
            setPreviewStatus('missing')
          }
        }
      }
    })()
    return () => {
      cancelled = true
      ac.abort()
    }
  }, [cancelPendingAutosave, projectRemote, releaseActivePreview, remotes, snap.selectedProjectId, store, t])

  const unmountHandlersRef = useRef({
    enqueueWrite,
    persistDraftPayload,
    releaseActivePreview,
  })
  unmountHandlersRef.current = {
    enqueueWrite,
    persistDraftPayload,
    releaseActivePreview,
  }

  useEffect(() => {
    const sid = project?.backingSessionId
    if (sid === undefined || subscribeApprovals === undefined) return
    return subscribeApprovals(sid, () => {
      setApprovalRevision(count => count + 1)
    })
  }, [project?.backingSessionId, subscribeApprovals])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      previewGenRef.current += 1
      previewAbortRef.current?.abort()
      releaseAuditionAudio()
      unmountHandlersRef.current.releaseActivePreview()
      if (autosaveTimerRef.current !== undefined) {
        clearTimeout(autosaveTimerRef.current)
        autosaveTimerRef.current = undefined
      }
      const dangling = pendingDraftRef.current
      const epoch = draftEpochRef.current
      pendingDraftRef.current = undefined
      if (dangling !== undefined) {
        void unmountHandlersRef.current.enqueueWrite(
          () => unmountHandlersRef.current.persistDraftPayload(dangling, epoch),
        )
      }
    }
  }, [releaseAuditionAudio])

  const activeProjectId = project?.projectId
  const activeWorkspaceId = project?.workspaceId
  const hasActiveGeneration = topicDraftStatus === 'running'
    || settlingApprovalCallIds.length > 0
    || generations.some(item => item.stage === 'approved' || item.stage === 'submitted' || item.stage === 'running')

  useEffect(() => {
    if (activeProjectId === undefined || projectRemote === undefined || !hasActiveGeneration) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const ac = new AbortController()
    const isStale = (): boolean => (
      cancelled
      || ac.signal.aborted
      || unmountedRef.current
      || projectRef.current?.projectId !== activeProjectId
    )

    const waitNextPoll = (): Promise<void> => new Promise((resolve) => {
      if (isStale()) {
        resolve()
        return
      }
      const onAbort = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        resolve()
      }
      ac.signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        timer = undefined
        ac.signal.removeEventListener('abort', onAbort)
        resolve()
      }, 1200)
    })

    const pollLoop = async (): Promise<void> => {
      while (!isStale()) {
        await waitNextPoll()
        if (isStale()) return

        const wasDrafting = topicDraftStatusRef.current === 'running'
        const statusRes = await projectRemote({
          ...(activeWorkspaceId === undefined ? {} : { workspaceId: activeWorkspaceId }),
          operation: { kind: 'generationStatus', projectId: activeProjectId },
        }, ac.signal)
        if (isStale()) return
        if (!statusRes.ok || statusRes.value.kind !== 'generationStatus') continue

        const nextTopicStatus = statusRes.value.topicDraftStatus
        const nextTopicError = statusRes.value.topicDraftError
        const nextGenerations = statusRes.value.generations
        const nextBudget = statusRes.value.budget

        if (wasDrafting && nextTopicStatus === 'completed') {
          const got = await projectRemote({
            ...(activeWorkspaceId === undefined ? {} : { workspaceId: activeWorkspaceId }),
            operation: { kind: 'get', projectId: activeProjectId },
          }, ac.signal)
          if (isStale()) return
          if (got.ok && got.value.kind === 'get') {
            const fetchedProject = got.value.project
            const hasUnsaved = dirtyRef.current
              || pendingDraftRef.current !== undefined
              || autosaveTimerRef.current !== undefined
              || autosaveAbortRef.current !== undefined
              || fetchedProject.draftConflict === true
            if (hasUnsaved) {
              if (pendingDraftRef.current !== undefined || autosaveTimerRef.current !== undefined) {
                void flushPendingAutosave()
              }
              const fallbackBase = projectRef.current?.draft?.baseRevision
                ?? projectRef.current?.revisions[0]?.revision
                ?? 0
              const latestRevision = fetchedProject.revisions[0]?.revision ?? 0
              const conflictProject: VideoProject = fetchedProject.draftConflict === true || latestRevision === fallbackBase
                ? fetchedProject
                : {
                  ...fetchedProject,
                  draftConflict: true,
                  ...(fetchedProject.draft !== undefined ? {} : {
                    draft: {
                      baseRevision: fallbackBase,
                      updatedAt: new Date().toISOString(),
                      title: titleRef.current.trim() || fetchedProject.revisions[0]?.title || t('workbench.untitled'),
                      ...(scriptRef.current.trim() === '' ? {} : { script: scriptRef.current.trim() }),
                      ...(targetDurationRef.current === undefined ? {} : { targetDurationSeconds: targetDurationRef.current }),
                      shots: shotsRef.current,
                      ...(tracksRef.current === undefined ? {} : { tracks: tracksRef.current }),
                      ...(recipeRef.current === undefined ? {} : { recipe: recipeRef.current }),
                    },
                  }),
                }
              setProject(conflictProject)
              setDirty(true)
              setStatusNotice(t('workbench.conflictTitle'))
            } else {
              const head = currentEditorHead(fetchedProject)
              setProject(fetchedProject)
              setTitle(head.title)
              setScript(head.script ?? '')
              setTargetDurationSeconds(head.targetDurationSeconds)
              setShots(head.shots)
              setTracks(head.tracks)
              setRecipe(head.recipe)
              setSelectedRevision(fetchedProject.revisions[0]?.revision)
              if (head.tracks?.layout === 'portrait' || head.tracks?.layout === 'landscape') {
                setAspect(head.tracks.layout)
              }
              setSelectedShotId(head.selectedShotId ?? head.shots[0]?.shotId)
              setDirty(fetchedProject.draft !== undefined)
              setStatusNotice(t('workbench.draftTopicCompleted'))
            }
          }
        } else if (wasDrafting && nextTopicStatus === 'model-missing') {
          setStatusNotice(t('workbench.draftTopicModelMissing'))
        } else if (wasDrafting && nextTopicStatus === 'failed') {
          setStatusNotice(nextTopicError ?? t('workbench.draftTopicFailed'))
        }

        if (activeWorkspaceId !== undefined && nextGenerations.some(item => item.stage === 'downloaded')) {
          const works = await remotes.listMediaWorks({ workspaceId: activeWorkspaceId }, ac.signal)
          if (isStale()) return
          if (works.ok) setAssets(works.value)
        }

        const stillProposedCallIds = new Set(
          nextGenerations.filter(item => item.stage === 'proposed').map(item => `media-gen-${item.requestId}`),
        )
        setSettlingApprovalCallIds(prev => prev.filter(callId => stillProposedCallIds.has(callId)))
        setGenerations(nextGenerations)
        setTopicDraftStatus(nextTopicStatus)
        setTopicDraftError(nextTopicError)
        setSessionBudget(nextBudget)

        const stillSettling = settlingApprovalCallIdsRef.current.some(callId => stillProposedCallIds.has(callId))
        const stillActive = nextTopicStatus === 'running'
          || stillSettling
          || nextGenerations.some(item => item.stage === 'approved' || item.stage === 'submitted' || item.stage === 'running')
        if (!stillActive) return
      }
    }

    void pollLoop()
    return () => {
      cancelled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      ac.abort()
    }
  }, [activeProjectId, activeWorkspaceId, flushPendingAutosave, hasActiveGeneration, projectRemote, remotes, t])

  const scheduleAutosave = useCallback((
    nextTitle: string,
    nextShots: readonly VideoProjectShot[],
    nextTracks: VideoProjectTracks | undefined,
    nextRecipe: VideoProjectRecipe | undefined,
    nextSelectedShot: string | undefined,
    options: {
      readonly affectsRender?: boolean
      readonly script?: string
      readonly targetDurationSeconds?: number
    } = {},
  ) => {
    const activeProject = projectRef.current
    if (activeProject === undefined || workbenchDisabled) return
    setDirty(true)
    if (options.affectsRender !== false) {
      invalidatePreviewOnRenderEdit(activeProject.projectId)
    }
    const nextScript = options.script !== undefined ? options.script : scriptRef.current
    const nextDuration = options.targetDurationSeconds !== undefined ? options.targetDurationSeconds : targetDurationRef.current
    const payload: QueuedDraftPayload = {
      projectId: activeProject.projectId,
      ...(activeProject.workspaceId === undefined ? {} : { workspaceId: activeProject.workspaceId }),
      baseRevision: activeProject.draft?.baseRevision ?? activeProject.revisions[0]?.revision ?? 0,
      fallbackTitle: activeProject.revisions[0]?.title ?? t('workbench.untitled'),
      title: nextTitle,
      ...(nextScript.trim() === '' ? {} : { script: nextScript.trim() }),
      ...(nextDuration === undefined ? {} : { targetDurationSeconds: nextDuration }),
      shots: nextShots,
      ...(nextTracks === undefined ? {} : { tracks: nextTracks }),
      ...(nextRecipe === undefined ? {} : { recipe: nextRecipe }),
      ...(nextSelectedShot === undefined ? {} : { selectedShotId: nextSelectedShot }),
      ...(videoRef.current === null ? {} : { previewPositionSeconds: videoRef.current.currentTime }),
    }
    pendingDraftRef.current = payload
    const epoch = draftEpochRef.current
    if (autosaveTimerRef.current !== undefined) clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = undefined
      if (draftEpochRef.current !== epoch || pendingDraftRef.current === undefined) return
      const currentPayload = pendingDraftRef.current
      pendingDraftRef.current = undefined
      void enqueueWrite(() => persistDraftPayload(currentPayload, epoch))
    }, 350)
  }, [enqueueWrite, invalidatePreviewOnRenderEdit, persistDraftPayload, t, workbenchDisabled])

  const openOverlay = (nextOverlay: 'audition' | 'generation' | null) => {
    setOverlay(nextOverlay)
    if (nextOverlay === 'audition' && auditionText === '') {
      const initial = (selectedShot?.copy ?? script).trim()
      if (initial !== '') {
        setAuditionText(initial)
        if (project !== undefined) store.updateProjectView(project.projectId, { overlay: nextOverlay, auditionText: initial })
        return
      }
    }
    if (nextOverlay === 'generation' && genPrompt === '') {
      const initial = (selectedShot?.visualPrompt ?? selectedShot?.copy ?? script).trim()
      if (initial !== '') {
        setGenPrompt(initial)
        if (project !== undefined) store.updateProjectView(project.projectId, { overlay: nextOverlay, generationPrompt: initial })
        return
      }
    }
    if (project !== undefined) {
      store.updateProjectView(project.projectId, { overlay: nextOverlay })
    }
  }

  const refreshGenerationsState = async (targetProject: VideoProject) => {
    if (projectRemote === undefined) return
    const res = await projectRemote({
      ...(targetProject.workspaceId === undefined ? {} : { workspaceId: targetProject.workspaceId }),
      operation: { kind: 'generationStatus', projectId: targetProject.projectId },
    })
    if (res.ok && res.value.kind === 'generationStatus' && projectRef.current?.projectId === targetProject.projectId) {
      const stillProposedCallIds = new Set(
        res.value.generations.filter(item => item.stage === 'proposed').map(item => `media-gen-${item.requestId}`),
      )
      setSettlingApprovalCallIds(prev => prev.filter(callId => stillProposedCallIds.has(callId)))
      setGenerations(res.value.generations)
      setTopicDraftStatus(res.value.topicDraftStatus)
      setTopicDraftError(res.value.topicDraftError)
      setSessionBudget(res.value.budget)
    }
  }

  const handleDraftTopic = async (
    targetProject: VideoProject,
    params: {
      readonly topic: string
      readonly targetDurationSeconds: number
      readonly layout: 'landscape' | 'portrait'
      readonly expectedRevision: number
      readonly notes?: string | undefined
    },
  ) => {
    if (projectRemote === undefined || workbenchDisabled) return
    setTopicDraftError(undefined)
    const res = await projectRemote({
      ...(targetProject.workspaceId === undefined ? {} : { workspaceId: targetProject.workspaceId }),
      operation: {
        kind: 'draftTopic',
        projectId: targetProject.projectId,
        topic: params.topic,
        targetDurationSeconds: params.targetDurationSeconds,
        layout: params.layout,
        expectedRevision: params.expectedRevision,
        ...(params.notes === undefined || params.notes.trim() === '' ? {} : { notes: params.notes.trim() }),
      },
    })
    if (!res.ok) {
      setTopicDraftStatus('failed')
      setStatusNotice(res.error.message || t('workbench.draftTopicFailed'))
      return
    }
    if (res.value.kind !== 'draftTopic') return
    if (res.value.status === 'model-missing') {
      setTopicDraftStatus('model-missing')
      setStatusNotice(res.value.message ?? t('workbench.draftTopicModelMissing'))
      return
    }
    setTopicDraftStatus('running')
    setStatusNotice(t('workbench.draftTopicRunning'))
  }

  const handleCreateTopicProject = async () => {
    if (projectRemote === undefined || workbenchDisabled) return
    setBusyAction('create-topic')
    setStatusNotice(undefined)
    const createRequestId = `topic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const titleValue = topicTitle.trim() || t('workbench.untitled')
    const notesValue = topicCopy.trim()
    const safeDuration = Number.isFinite(topicDuration) && topicDuration >= 1 ? topicDuration : 15
    const res = await projectRemote({
      operation: {
        kind: 'create',
        createRequestId,
        title: titleValue,
        ...(notesValue === '' ? {} : { script: notesValue }),
        targetDurationSeconds: safeDuration,
        shots: [],
        tracks: { layout: topicLayout },
        ...(notesValue === '' ? {} : { source: { copy: notesValue } }),
      },
    })
    setBusyAction(undefined)
    if (!res.ok || res.value.kind !== 'create') {
      setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
      return
    }
    const createdProject = res.value.project
    setTopicTitle('')
    setTopicCopy('')
    store.open({ projectId: createdProject.projectId })
    void loadRuntimeAndProjects()
    void handleDraftTopic(createdProject, {
      topic: titleValue,
      targetDurationSeconds: safeDuration,
      layout: topicLayout,
      expectedRevision: createdProject.revisions[0]?.revision ?? 1,
      notes: notesValue,
    })
  }

  const handleStartImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined || projectRemote === undefined || workbenchDisabled) return
    setBusyAction('create-import')
    const createRequestId = `import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const baseName = file.name.replace(/\.[^.]+$/u, '') || t('workbench.untitled')
    const created = await projectRemote({
      operation: { kind: 'create', createRequestId, title: baseName, shots: [] },
    })
    if (!created.ok || created.value.kind !== 'create') {
      setBusyAction(undefined)
      setStatusNotice(created.ok ? t('projects.failed') : created.error.message || t('projects.failed'))
      return
    }
    const proj = created.value.project
    const sessionId = proj.backingSessionId ?? snap.returnSessionId
    if (sessionId === undefined) {
      setBusyAction(undefined)
      setStatusNotice(t('works.importFailed'))
      return
    }
    const bytes = await readBytesAsBase64(file)
    const imported = await remotes.importMediaBytes({
      filename: file.name,
      bytes,
      sessionId,
      ...(proj.workspaceId === undefined ? {} : { workspaceId: proj.workspaceId }),
    })
    if (!imported.ok) {
      setBusyAction(undefined)
      setStatusNotice(imported.error.message || t('works.importFailed'))
      return
    }
    const drafted = await projectRemote({
      ...(proj.workspaceId === undefined ? {} : { workspaceId: proj.workspaceId }),
      operation: {
        kind: 'saveDraft',
        projectId: proj.projectId,
        baseRevision: proj.revisions[0]?.revision ?? 1,
        title: proj.revisions[0]?.title ?? baseName,
        shots: [{ artifactId: imported.value.artifactId }],
      },
    })
    setBusyAction(undefined)
    if (drafted.ok && drafted.value.kind === 'saveDraft') {
      store.open({ projectId: drafted.value.project.projectId })
      void loadRuntimeAndProjects()
    }
  }

  const handleImportProjectAsset = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined || project === undefined || workbenchDisabled) return
    const sessionId = project.backingSessionId ?? project.source?.sessionId ?? snap.returnSessionId
    if (sessionId === undefined) {
      setStatusNotice(t('works.importFailed'))
      return
    }
    setBusyAction('import-asset')
    try {
      const bytes = await readBytesAsBase64(file)
      const imported = await remotes.importMediaBytes({
        filename: file.name,
        bytes,
        sessionId,
        ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      })
      if (!imported.ok) {
        setStatusNotice(imported.error.message || t('works.importFailed'))
        return
      }
      setAssets(prev => [imported.value, ...prev.filter(item => item.artifactId !== imported.value.artifactId)])
      const lower = file.name.toLowerCase()
      if (lower.endsWith('.srt') && typeof file.text === 'function') {
        const text = await file.text()
        srtTextCacheRef.current.set(imported.value.artifactId, text)
      }
      if (lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp')) {
        const targetShotId = shotImportTargetRef.current
        shotImportTargetRef.current = undefined
        if (targetShotId !== undefined && shots.some(s => s.shotId === targetShotId)) {
          const nextShots = shots.map(item => (
            item.shotId === targetShotId
              ? { ...item, artifactId: imported.value.artifactId, visualSource: 'local' as const }
              : item
          ))
          setShots(nextShots)
          setSelectedShotId(targetShotId)
          scheduleAutosave(title, nextShots, tracks, recipe, targetShotId)
        } else {
          const nextShot: VideoProjectShot = {
            shotId: mintClientUuid(),
            artifactId: imported.value.artifactId,
            visualSource: 'local',
          }
          const nextShots = [...shots, nextShot]
          setShots(nextShots)
          setSelectedShotId(nextShot.shotId)
          scheduleAutosave(title, nextShots, tracks, recipe, nextShot.shotId)
        }
      } else {
        shotImportTargetRef.current = undefined
      }
    } finally {
      setBusyAction(undefined)
    }
  }

  const handleAssignAssetToShot = (shotId: string, artifactId: string, visualSource: VideoProjectShot['visualSource'] = 'local') => {
    const nextShots = shots.map(item => (
      item.shotId === shotId ? { ...item, artifactId, visualSource } : item
    ))
    setShots(nextShots)
    setSelectedShotId(shotId)
    scheduleAutosave(title, nextShots, tracks, recipe, shotId)
  }

  const handleAuditionPlay = async (artifactId: string) => {
    if (project === undefined || projectRemote === undefined || artifactId === '') return
    setAuditionAudioId(artifactId)
    store.updateProjectView(project.projectId, { auditionAudioId: artifactId })
    releaseAuditionAudio()
    setBusyAction('read-audio')
    const ac = new AbortController()
    try {
      const loaded = await fetchChunkedAudioUrl(projectRemote, {
        ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
        projectId: project.projectId,
        artifactId,
      }, ac.signal)
      auditionAudioCleanupRef.current = loaded.dispose
      setAuditionAudioUrl(loaded.url)
    } catch {
      setStatusNotice(t('workbench.auditionPlayError'))
    } finally {
      setBusyAction(undefined)
    }
  }

  const handleProposeGeneration = async (params: {
    readonly shotId?: string
    readonly mode: 'still' | 'video' | 'speech'
    readonly prompt: string
    readonly provider?: 'minimax' | 'seedance'
    readonly voiceId?: string
  }) => {
    if (project === undefined || projectRemote === undefined || workbenchDisabled) return
    if (params.prompt.trim() === '') return
    setBusyAction('propose-generation')
    setStatusNotice(undefined)
    const ratio = aspect === 'portrait' ? '9:16' : '16:9'
    const targetShot = params.shotId === undefined ? undefined : shots.find(s => s.shotId === params.shotId)
    const res = await projectRemote({
      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      operation: {
        kind: 'proposeGeneration',
        projectId: project.projectId,
        createRequestId: `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        ...(params.shotId === undefined ? {} : { shotId: params.shotId }),
        mode: params.mode,
        prompt: params.prompt.trim(),
        ...(params.mode === 'video' ? { provider: params.provider ?? 'minimax', ratio, duration: Math.min(15, Math.max(5, Math.round(targetShot?.durationSeconds ?? 5))) } : {}),
        ...(params.mode === 'still' ? { ratio } : {}),
        ...(params.mode === 'speech' && params.voiceId !== undefined && params.voiceId !== '' ? { voiceId: params.voiceId } : {}),
      },
    })
    setBusyAction(undefined)
    if (!res.ok || res.value.kind !== 'proposeGeneration') {
      setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
      return
    }
    const createdRecord = res.value.record
    setSessionBudget(res.value.budget)
    setGenerations(prev => [createdRecord, ...prev.filter(item => item.requestId !== createdRecord.requestId)])
    openOverlay('generation')
  }

  const handleCancelGeneration = async (requestId: string) => {
    if (project === undefined || projectRemote === undefined) return
    setBusyAction(`cancel-${requestId}`)
    const res = await projectRemote({
      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      operation: {
        kind: 'cancelGeneration',
        projectId: project.projectId,
        requestId,
      },
    })
    setBusyAction(undefined)
    if (!res.ok || res.value.kind !== 'cancelGeneration') {
      setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
      return
    }
    const updated = res.value.record
    setGenerations(prev => prev.map(item => (item.requestId === updated.requestId ? updated : item)))
    void refreshGenerationsState(project)
  }

  const handleApplyGeneratedAsset = (record: VideoProjectGenerationRecord) => {
    if (record.artifactId === undefined) return
    if (record.mode === 'speech') {
      const nextNarration = [
        ...narration,
        {
          artifactId: record.artifactId,
          startsAtSeconds: 0,
          ...(record.shotId === undefined ? {} : { shotId: record.shotId }),
          label: record.label,
          ...(record.durationSeconds === undefined ? {} : { durationSeconds: record.durationSeconds }),
        },
      ]
      editTracks({ ...tracks, narration: nextNarration })
      setAuditionAudioId(record.artifactId)
      return
    }
    if (record.shotId !== undefined && shots.some(s => s.shotId === record.shotId)) {
      handleAssignAssetToShot(
        record.shotId,
        record.artifactId,
        record.mode === 'still' ? 'generate-still' : 'generate-video',
      )
    }
  }

  const handleGenerateCaptionsFromNarration = () => {
    const durationById: Record<string, number> = {}
    for (const asset of assets) {
      if (asset.durationSeconds !== undefined) durationById[asset.artifactId] = asset.durationSeconds
    }
    const cues = buildCaptionsFromShotsAndNarration(shots, narration, durationById, script)
    editTracks({
      ...tracks,
      captions: cues,
      captionSource: 'editable',
    })
  }

  const handleLoadSrtIntoEditable = (srtText: string) => {
    const parsed = parseSrtToCaptionCues(srtText)
    editTracks({
      ...tracks,
      captions: parsed,
      captionSource: 'editable',
    })
  }

  const handleSaveFormalRevision = async (overrideExpectedRevision?: number): Promise<boolean> => {
    const activeProject = project
    if (activeProject === undefined || projectRemote === undefined || workbenchDisabled) return false
    cancelPendingAutosave()
    setBusyAction('save')
    setStatusNotice(undefined)
    const latestRevision = activeProject.revisions[0]?.revision ?? 0
    const expected = overrideExpectedRevision ?? activeProject.draft?.baseRevision ?? latestRevision
    const res = await enqueueWrite(async () => await projectRemote({
      ...(activeProject.workspaceId === undefined ? {} : { workspaceId: activeProject.workspaceId }),
      ...(activeProject.backingSessionId === undefined ? {} : { sessionId: activeProject.backingSessionId }),
      operation: {
        kind: 'save',
        projectId: activeProject.projectId,
        expectedRevision: expected,
        clearDraft: true,
        title: title.trim() || activeProject.revisions[0]?.title || t('workbench.untitled'),
        ...(script.trim() === '' ? {} : { script: script.trim() }),
        ...(targetDurationSeconds === undefined ? {} : { targetDurationSeconds }),
        shots: serializeShotInputs(shots),
        ...(tracks === undefined ? {} : { tracks }),
        ...(recipe === undefined ? {} : { recipe }),
      },
    }))
    setBusyAction(undefined)
    if (!res.ok || res.value.kind !== 'save') {
      const code = !res.ok && typeof res.error.details === 'object' && 'code' in res.error.details
        ? res.error.details.code
        : undefined
      if (code === 'project-conflict') {
        const refreshed = await projectRemote({ operation: { kind: 'get', projectId: activeProject.projectId } })
        if (refreshed.ok && refreshed.value.kind === 'get') setProject(refreshed.value.project)
        setStatusNotice(t('projects.conflict'))
        return false
      }
      setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
      return false
    }
    setProject(res.value.project)
    setSelectedRevision(res.value.project.revisions[0]?.revision)
    setDirty(false)
    setStatusNotice(t('projects.saved'))
    void loadRuntimeAndProjects()
    return true
  }

  const handleDiscardDraft = async () => {
    const activeProject = project
    if (activeProject === undefined || projectRemote === undefined || workbenchDisabled) return
    cancelPendingAutosave()
    const res = await enqueueWrite(async () => await projectRemote({
      ...(activeProject.workspaceId === undefined ? {} : { workspaceId: activeProject.workspaceId }),
      operation: { kind: 'discardDraft', projectId: activeProject.projectId },
    }))
    if (res.ok && res.value.kind === 'discardDraft') {
      setProject(res.value.project)
      const head = currentEditorHead(res.value.project)
      setTitle(head.title)
      setScript(head.script ?? '')
      setTargetDurationSeconds(head.targetDurationSeconds)
      setShots(head.shots)
      setTracks(head.tracks)
      setRecipe(head.recipe)
      setSelectedShotId(head.selectedShotId)
      setDirty(false)
      invalidatePreviewOnRenderEdit(res.value.project.projectId)
    }
  }

  const handleRenderPreview = async (scope: 'full' | 'shot') => {
    const activeProject = project
    if (activeProject === undefined || projectRemote === undefined || workbenchDisabled) return
    if (scope === 'shot' && selectedShotId === undefined) return
    previewAbortRef.current?.abort()
    const ac = new AbortController()
    previewAbortRef.current = ac
    const gen = ++previewGenRef.current
    const targetProjectId = activeProject.projectId
    const targetWorkspaceId = activeProject.workspaceId
    setPreviewStatus('rendering')
    setStatusNotice(undefined)
    try {
      const res = await projectRemote({
        ...(targetWorkspaceId === undefined ? {} : { workspaceId: targetWorkspaceId }),
        operation: {
          kind: 'renderPreview',
          projectId: targetProjectId,
          scope,
          ...(scope === 'shot' && selectedShotId !== undefined ? { shotId: selectedShotId } : {}),
          title: title.trim() || t('preview.title'),
          ...(script.trim() === '' ? {} : { script: script.trim() }),
          ...(targetDurationSeconds === undefined ? {} : { targetDurationSeconds }),
          shots: serializeShotInputs(shots),
          ...(tracks === undefined ? {} : { tracks: { ...tracks, layout: aspect } }),
          ...(recipe === undefined ? {} : { recipe }),
        },
      }, ac.signal)
      if (!res.ok || res.value.kind !== 'renderPreview') {
        if (previewGenRef.current === gen && !ac.signal.aborted) {
          setPreviewStatus(previewUrlRef.current !== undefined ? 'stale' : 'idle')
          setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
        }
        return
      }
      const renderedVersion = res.value.version
      const renderedArtifactId = res.value.artifactId
      const renderedSubtitleMode = res.value.subtitleMode
      const isFencedRender = (): boolean => (
        previewGenRef.current !== gen || projectRef.current?.projectId !== targetProjectId
      )
      if (isFencedRender()) {
        void projectRemote({
          ...(targetWorkspaceId === undefined ? {} : { workspaceId: targetWorkspaceId }),
          operation: { kind: 'releasePreview', projectId: targetProjectId, version: renderedVersion },
        }).catch(() => undefined)
        return
      }
      const fetched = await fetchChunkedPreviewUrl(projectRemote, {
        ...(targetWorkspaceId === undefined ? {} : { workspaceId: targetWorkspaceId }),
        projectId: targetProjectId,
        artifactId: renderedArtifactId,
        expectedVersion: renderedVersion,
      }, ac.signal)
      if (isFencedRender()) {
        fetched.dispose()
        void projectRemote({
          ...(targetWorkspaceId === undefined ? {} : { workspaceId: targetWorkspaceId }),
          operation: { kind: 'releasePreview', projectId: targetProjectId, version: renderedVersion },
        }).catch(() => undefined)
        return
      }
      if (previewAbortRef.current === ac) previewAbortRef.current = undefined
      releaseActivePreview()
      previewLeaseRef.current = {
        ...(targetWorkspaceId === undefined ? {} : { workspaceId: targetWorkspaceId }),
        projectId: targetProjectId,
        version: renderedVersion,
        dispose: fetched.dispose,
      }
      setPreviewSubtitleMode(renderedSubtitleMode)
      previewUrlRef.current = fetched.url
      setPreviewUrl(fetched.url)
      setPreviewStatus('ready')
      store.updateProjectView(targetProjectId, {
        cachedPreview: {
          artifactId: renderedArtifactId,
          version: renderedVersion,
          subtitleMode: renderedSubtitleMode,
          stale: false,
        },
      })
    } catch {
      if (previewAbortRef.current === ac) previewAbortRef.current = undefined
      if (previewGenRef.current === gen) {
        setPreviewStatus(ac.signal.aborted ? 'cancelled' : previewUrlRef.current !== undefined ? 'stale' : 'idle')
      }
    }
  }

  const handleCancelPreview = async () => {
    if (project === undefined || projectRemote === undefined) return
    previewGenRef.current += 1
    previewAbortRef.current?.abort()
    previewAbortRef.current = undefined
    setPreviewStatus('cancelled')
    await projectRemote({
      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      operation: { kind: 'cancelPreview', projectId: project.projectId },
    })
  }

  const handleSelectProject = async (nextProjectId: string | undefined) => {
    if (pendingDraftRef.current !== undefined || autosaveTimerRef.current !== undefined) {
      const ok = await flushPendingAutosave()
      if (!ok) {
        setStatusNotice(t('projects.failed'))
        return
      }
    } else {
      await enqueueWrite(() => Promise.resolve())
    }
    store.selectProject(nextProjectId)
  }

  const handleOpenSourceConversation = async () => {
    if (project === undefined || projectRemote === undefined) return
    setSourceNotice(undefined)
    const flushed = await flushPendingAutosave()
    if (!flushed) {
      setSourceNotice(t('projects.failed'))
      return
    }
    const res = await projectRemote({
      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      operation: { kind: 'openSource', projectId: project.projectId },
    })
    if (!res.ok || res.value.kind !== 'openSource') {
      const code = !res.ok && typeof res.error.details === 'object' && 'code' in res.error.details
        ? res.error.details.code
        : undefined
      setSourceNotice(code === 'workspace-mismatch' ? t('workbench.sourceForbidden') : t('workbench.sourceMissing'))
      return
    }
    openSession?.(res.value.sessionId)
  }

  const handleExportProject = async () => {
    if (project === undefined || projectRemote === undefined || workbenchDisabled) return
    const targetRev = selectedRevision ?? project.revisions[0]?.revision
    if (targetRev === undefined) return
    setBusyAction('export')
    const res = await projectRemote({
      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
      ...(project.backingSessionId === undefined ? {} : { sessionId: project.backingSessionId }),
      operation: { kind: 'export', projectId: project.projectId, revision: targetRev },
    })
    setBusyAction(undefined)
    if (!res.ok || res.value.kind !== 'export') {
      setStatusNotice(res.ok ? t('projects.failed') : res.error.message || t('projects.failed'))
      return
    }
    setStatusNotice(t('projects.exported'))
    void loadRuntimeAndProjects()
  }

  const handleRuntimeOp = async (kind: 'runtimeInstall' | 'runtimeDetect' | 'runtimeCancel') => {
    if (projectRemote === undefined) return
    if (workbenchDisabled && kind !== 'runtimeCancel') return
    setBusyAction(kind)
    const res = await projectRemote({ operation: { kind } })
    setBusyAction(undefined)
    if (!res.ok) {
      setStatusNotice(res.error.message || t('projects.failed'))
      await loadRuntimeAndProjects()
      return
    }
    if (res.value.kind === 'runtimeInstall' || res.value.kind === 'runtimeDetect' || res.value.kind === 'runtimeCancel') {
      setRuntime(res.value.status)
    }
  }

  const audioAssets = assets.filter(isAudioAsset)
  const captionsAssets = assets.filter(isCaptionsAsset)
  const narration = tracks?.narration ?? []
  const editTracks = (nextTracks: VideoProjectTracks): void => {
    setTracks(nextTracks)
    if (nextTracks.layout === 'landscape' || nextTracks.layout === 'portrait') {
      setAspect(nextTracks.layout)
    }
    scheduleAutosave(title, shots, nextTracks, recipe, selectedShotId)
  }

  const handleRestoreRevision = (revisionNumber: number): void => {
    if (project === undefined) return
    const target = project.revisions.find(item => item.revision === revisionNumber)
    if (target === undefined) return
    setSelectedRevision(target.revision)
    setTitle(target.title)
    setScript(target.script ?? '')
    setTargetDurationSeconds(target.targetDurationSeconds)
    setShots(target.shots)
    setTracks(target.tracks)
    setRecipe(target.recipe)
    const nextAspect = target.tracks?.layout === 'portrait' ? 'portrait' : 'landscape'
    setAspect(nextAspect)
    const firstShotId = target.shots[0]?.shotId
    setSelectedShotId(firstShotId)
    scheduleAutosave(target.title, target.shots, target.tracks, target.recipe, firstShotId, {
      script: target.script ?? '',
      ...(target.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: target.targetDurationSeconds }),
    })
  }

  const selectedShot = shots.find(item => item.shotId === selectedShotId) ?? shots[0]
  const activeCrop = selectedShot?.framing?.[aspect] ?? DEFAULT_CROP
  const updateSelectedShotCrop = (partial: Partial<VideoShotCrop>) => {
    if (selectedShot === undefined) return
    const updatedCrop: VideoShotCrop = { ...activeCrop, ...partial }
    const nextShots = shots.map(shot => shot.shotId === selectedShot.shotId
      ? {
        ...shot,
        framing: {
          ...shot.framing,
          [aspect]: updatedCrop,
        },
      }
      : shot)
    setShots(nextShots)
    scheduleAutosave(title, nextShots, tracks, recipe, selectedShot.shotId)
  }

  const handleAspectChange = (nextAspect: 'landscape' | 'portrait') => {
    setAspect(nextAspect)
    const nextTracks: VideoProjectTracks = { ...tracks, layout: nextAspect }
    setTracks(nextTracks)
    if (project !== undefined) {
      store.updateProjectView(project.projectId, { activeAspect: nextAspect })
      scheduleAutosave(title, shots, nextTracks, recipe, selectedShotId)
    }
  }

  const toggleSourceOpen = () => {
    const next = !sourceOpen
    setSourceOpen(next)
    if (project !== undefined) {
      store.updateProjectView(project.projectId, { sourceOpen: next })
    }
  }

  const selectShot = (shotId: string) => {
    setSelectedShotId(shotId)
    if (project !== undefined) {
      store.updateProjectView(project.projectId, { selectedShotId: shotId })
    }
  }

  const pendingQuestions = project?.backingSessionId !== undefined && pendingQuestionsForSession !== undefined
    ? pendingQuestionsForSession(project.backingSessionId)
    : []

  const workspaceClass = isNarrow
    ? css.workspaceNarrow
    : sourceOpen
      ? css.workspaceWide
      : css.workspaceWideNoSource

  const captionCues = tracks?.captions ?? []
  const captionStyle: VideoCaptionStyle = tracks?.captionStyle ?? {}
  const stageLabelKey = (stage: VideoProjectGenerationRecord['stage']): Parameters<typeof t>[0] => {
    switch (stage) {
      case 'proposed': return 'workbench.genStage.proposed'
      case 'approved': return 'workbench.genStage.approved'
      case 'submitted': return 'workbench.genStage.submitted'
      case 'running': return 'workbench.genStage.running'
      case 'downloaded': return 'workbench.genStage.downloaded'
      case 'composed': return 'workbench.genStage.composed'
      case 'failed': return 'workbench.genStage.failed'
      case 'stopped': return 'workbench.genStage.stopped'
      case 'pending-recovery': return 'workbench.genStage.pending-recovery'
    }
  }
  const renderPendingQuestions = () => (
    pendingQuestions.map(question => (
      <div key={question.callId} className={css.shotRow} data-pending-question-call={question.callId}>
        {question.questions.map(item => (
          <div key={item.id}>
            <p>{item.question}</p>
            {item.detail === undefined ? null : <p>{item.detail}</p>}
            <div className={css.rowActions}>
              {(item.options ?? [{ label: t('workbench.approve') }]).map(option => (
                <button
                  key={option.label}
                  type="button"
                  className={css.btnPrimary}
                  disabled={busyAction !== undefined}
                  onClick={() => {
                    void (async () => {
                      const activeProject = projectRef.current
                      if (activeProject?.backingSessionId === undefined || answerApprovalQuestion === undefined) return
                      setBusyAction(`answer-${question.callId}`)
                      try {
                        const accepted = await answerApprovalQuestion(
                          activeProject.backingSessionId,
                          question.callId,
                          [{ id: item.id, selected: [option.label] }],
                        )
                        if (!accepted) {
                          setStatusNotice(t('projects.failed'))
                          return
                        }
                        if (question.callId.startsWith('media-gen-')) {
                          setSettlingApprovalCallIds(prev => (
                            prev.includes(question.callId) ? prev : [...prev, question.callId]
                          ))
                        }
                        void refreshGenerationsState(activeProject)
                      } catch (error: unknown) {
                        setStatusNotice(error instanceof Error ? error.message : t('projects.failed'))
                      } finally {
                        setBusyAction(undefined)
                      }
                    })()
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    ))
  )

  const renderGenerationRequests = () => (
    generations.length === 0 ? null : (
      <ul className={css.projectList}>
        {generations.map(record => (
          <li key={record.requestId} className={css.shotRow}>
            <div className={css.rowActions}>
              <strong>{record.label}</strong>
              <span className={css.badge} data-generation-stage={record.stage}>
                {t(stageLabelKey(record.stage))}
              </span>
              <span className={css.badge}>¥{record.estimatedYuan.toFixed(2)}</span>
            </div>
            <p>{record.prompt}</p>
            {record.failure === undefined ? null : <p role="alert">{record.failure}</p>}
            <div className={css.rowActions}>
              {record.stage === 'proposed' ? (
                <button
                  type="button"
                  className={css.btn}
                  disabled={busyAction !== undefined}
                  onClick={() => { void handleCancelGeneration(record.requestId) }}
                >
                  {t('workbench.genRejectProposal')}
                </button>
              ) : null}
              {record.stage === 'approved' || record.stage === 'submitted' || record.stage === 'running' || record.stage === 'pending-recovery' ? (
                <button
                  type="button"
                  className={css.btn}
                  disabled={busyAction !== undefined}
                  onClick={() => { void handleCancelGeneration(record.requestId) }}
                >
                  {t('workbench.genCancelTask')}
                </button>
              ) : null}
              {record.stage === 'failed' || record.stage === 'stopped' ? (
                <button
                  type="button"
                  className={css.btn}
                  disabled={busyAction !== undefined}
                  onClick={() => {
                    void handleProposeGeneration({
                      ...(record.shotId === undefined ? {} : { shotId: record.shotId }),
                      mode: record.mode,
                      prompt: record.prompt,
                      ...(record.provider === undefined ? {} : { provider: record.provider }),
                      ...(record.voiceId === undefined ? {} : { voiceId: record.voiceId }),
                    })
                  }}
                >
                  {t('workbench.genRetryTask')}
                </button>
              ) : null}
              {(record.stage === 'downloaded' || record.stage === 'composed') && record.artifactId !== undefined ? (
                <button
                  type="button"
                  className={css.btnPrimary}
                  onClick={() => { handleApplyGeneratedAsset(record) }}
                >
                  {t('workbench.genApplyShot')}
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    )
  )

  if (workbenchDisabled) {
    return (
      <div ref={rootRef} className={css.root} data-workbench-layout={isNarrow ? 'narrow' : 'wide'}>
        <header className={css.header}>
          <div className={css.headerGroup}>
            <h2>{t('workbench.title')}</h2>
          </div>
          {closeWorkbench === undefined ? null : (
            <button type="button" className={css.btn} onClick={() => { closeWorkbench(snap.returnSessionId) }}>
              {t('workbench.backToChat')}
            </button>
          )}
        </header>
        <section className={css.disabledBox} role="status">
          <strong>{t('workbench.disabledTitle')}</strong>
          <p>{t('workbench.disabledBody')}</p>
          <div className={css.rowActions}>
            <button type="button" className={css.btnPrimary} onClick={() => { setWorksOpen(true) }}>
              {t('workbench.openWorks')}
            </button>
          </div>
        </section>
      </div>
    )
  }

  // Always mount the player at a consistent non-source container path when a project is open
  // so toggling the collapsible Project Source panel never unmounts the HTMLVideoElement instance.
  return (
    <div ref={rootRef} className={css.root} data-workbench-layout={isNarrow ? 'narrow' : 'wide'}>
      <header className={css.header}>
        <div className={css.headerGroup}>
          <h2>{t('workbench.title')}</h2>
          {project === undefined ? null : (
            <>
              <input
                type="text"
                className={css.titleInput}
                aria-label={t('projects.name')}
                value={title}
                onChange={(event) => {
                  const nextTitle = event.target.value
                  setTitle(nextTitle)
                  scheduleAutosave(nextTitle, shots, tracks, recipe, selectedShotId, { affectsRender: false })
                }}
              />
              {dirty ? <span className={css.badge}>{t('workbench.draftBadge')}</span> : null}
              <span className={css.badge}>{t('workbench.revisionsCount', { count: project.revisions.length })}</span>
            </>
          )}
        </div>
        <div className={css.headerGroup}>
          {project !== undefined ? (
            <>
              <button type="button" className={css.btn} aria-expanded={sourceOpen} onClick={toggleSourceOpen}>
                {t('workbench.sourceToggle')}
              </button>
              <button
                type="button"
                className={css.btnPrimary}
                disabled={busyAction !== undefined}
                onClick={() => { void handleSaveFormalRevision() }}
              >
                {t('workbench.saveRevision')}
              </button>
              {dirty ? (
                <button
                  type="button"
                  className={css.btn}
                  disabled={busyAction !== undefined}
                  onClick={() => { void handleDiscardDraft() }}
                >
                  {t('workbench.discardDraft')}
                </button>
              ) : null}
              <button
                type="button"
                className={css.btn}
                disabled={busyAction !== undefined || project.revisions.length === 0}
                onClick={() => { void handleExportProject() }}
              >
                {t('projects.export')}
              </button>
              <button type="button" className={css.btn} onClick={() => { void handleSelectProject(undefined) }}>
                {t('projects.new')}
              </button>
            </>
          ) : null}
          {closeWorkbench === undefined ? null : (
            <button
              type="button"
              className={css.btn}
              onClick={() => {
                if (project !== undefined && dirty) {
                  setExitPromptOpen(true)
                  return
                }
                closeWorkbench(snap.returnSessionId)
              }}
            >
              {t('workbench.backToChat')}
            </button>
          )}
        </div>
      </header>

      {statusNotice === undefined ? null : (
        <p className={css.banner} role="status">{statusNotice}</p>
      )}

      {project === undefined ? (
        <div className={css.startShell}>
          <div className={css.startGrid}>
            <section className={css.startPrimary}>
              <div className={css.sectionHead}>
                <h3 className={css.sectionTitle}>{t('workbench.homeTitle')}</h3>
                <p className={css.sectionDesc}>{t('workbench.homeSubtitle')}</p>
              </div>
              <div className={css.field}>
                <label className={css.fieldTitle}>{t('workbench.homeTopicTitle')}</label>
                <input
                  type="text"
                  placeholder={t('workbench.topicPlaceholder')}
                  value={topicTitle}
                  onChange={(event) => { setTopicTitle(event.target.value) }}
                />
                <textarea
                  rows={3}
                  placeholder={t('workbench.scriptPlaceholder')}
                  value={topicCopy}
                  onChange={(event) => { setTopicCopy(event.target.value) }}
                />
                <div className={css.inlineFields}>
                  <label className={css.inlineField}>
                    <span className={css.inlineLabel}>{t('workbench.targetDuration')}</span>
                    <input
                      type="number"
                      min={5}
                      max={120}
                      step={1}
                      value={topicDuration}
                      onChange={(event) => {
                        const val = event.target.valueAsNumber
                        if (Number.isFinite(val) && val >= 1) setTopicDuration(val)
                      }}
                    />
                  </label>
                  <label className={css.inlineField}>
                    <span className={css.inlineLabel}>{t('workbench.targetLayout')}</span>
                    <select
                      aria-label={t('workbench.targetLayout')}
                      value={topicLayout}
                      onChange={(event) => {
                        setTopicLayout(event.target.value === 'portrait' ? 'portrait' : 'landscape')
                      }}
                    >
                      <option value="landscape">{t('projects.landscape')}</option>
                      <option value="portrait">{t('projects.portrait')}</option>
                    </select>
                  </label>
                </div>
                <div className={css.actionBar}>
                  <button
                    type="button"
                    className={css.btnPrimary}
                    disabled={busyAction !== undefined}
                    onClick={() => { void handleCreateTopicProject() }}
                  >
                    {t('workbench.createFromTopic')}
                  </button>
                </div>
              </div>
              <div className={css.importZone}>
                <div className={css.importCopy}>
                  <label className={css.fieldTitle}>{t('workbench.homeImportTitle')}</label>
                  <p className={css.sectionDesc}>{t('workbench.homeImportDesc')}</p>
                </div>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busyAction !== undefined}
                  onClick={() => { startImportRef.current?.click() }}
                >
                  {t('workbench.createFromImport')}
                </button>
                <input
                  ref={startImportRef}
                  type="file"
                  accept=".mp4,.mov,.png,.jpg,.jpeg,.webp"
                  hidden
                  aria-label={t('workbench.createFromImport')}
                  onChange={(event) => { void handleStartImportFile(event) }}
                />
              </div>
            </section>

            <section className={css.startSecondary}>
              <div className={css.sectionHeadRow}>
                <h3 className={css.sectionTitle}>{t('workbench.recentProjects')}</h3>
                <span className={css.countTag}>{String(recentProjects.length)}</span>
              </div>
              {recentProjects.length === 0 ? (
                <p className={css.emptyState}>{t('workbench.noRecentProjects')}</p>
              ) : (
                <ul className={css.projectList}>
                  {recentProjects.map((item) => {
                    const head = currentEditorHead(item)
                    return (
                      <li key={item.projectId} className={css.projectRow}>
                        <div className={css.projectRowMain}>
                          <strong className={css.projectName}>{head.title || item.projectId}</strong>
                          <div className={css.projectMeta}>
                            {item.draft !== undefined ? <span className={css.badge}>{t('workbench.draftBadge')}</span> : null}
                            {item.activeJob === undefined ? null : (
                              <span className={css.badge}>
                                {t(item.activeJob.kind === 'preview' ? 'works.jobPreview' : 'works.jobExport')}
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className={css.btn}
                          onClick={() => { store.open({ projectId: item.projectId }) }}
                        >
                          {t('workbench.continueProject')}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>
      ) : (
        <>
          {project.draftConflict ? (
            <section className={css.conflictBox} role="alert">
              <strong>{t('workbench.conflictTitle')}</strong>
              <p>
                {t('workbench.conflictBody', {
                  latest: project.revisions[0]?.revision ?? 0,
                  base: project.draft?.baseRevision ?? 0,
                })}
              </p>
              <div className={css.rowActions}>
                <button
                  type="button"
                  className={css.btnPrimary}
                  onClick={() => { void handleSaveFormalRevision(project.revisions[0]?.revision ?? 0) }}
                >
                  {t('workbench.conflictReapply')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => {
                    void (async () => {
                      if (projectRemote === undefined) return
                      const flushed = await flushPendingAutosave()
                      if (!flushed) return
                      const copied = await projectRemote({
                        ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
                        operation: {
                          kind: 'duplicate',
                          projectId: project.projectId,
                          createRequestId: `conflict-dup-${Date.now()}`,
                          fromDraft: true,
                        },
                      })
                      if (copied.ok && copied.value.kind === 'duplicate') {
                        store.open({ projectId: copied.value.project.projectId })
                      }
                    })()
                  }}
                >
                  {t('workbench.conflictSaveCopy')}
                </button>
                <button type="button" className={css.btn} onClick={() => { void handleDiscardDraft() }}>
                  {t('workbench.conflictDiscard')}
                </button>
              </div>
            </section>
          ) : null}

          {project.sessionStatus === 'verified-legacy' || project.sessionStatus === 'unverified' ? (
            <div className={css.banner}>
              <span>{t('workbench.legacyBanner')}</span>
              <button
                type="button"
                className={css.btn}
                onClick={() => {
                  void (async () => {
                    if (projectRemote === undefined) return
                    const copied = await projectRemote({
                      ...(project.workspaceId === undefined ? {} : { workspaceId: project.workspaceId }),
                      operation: {
                        kind: 'duplicate',
                        projectId: project.projectId,
                        createRequestId: `legacy-dup-${Date.now()}`,
                      },
                    })
                    if (copied.ok && copied.value.kind === 'duplicate') {
                      setStatusNotice(t('workbench.duplicateDone'))
                      store.open({ projectId: copied.value.project.projectId })
                    }
                  })()
                }}
              >
                {t('workbench.duplicateProject')}
              </button>
            </div>
          ) : null}

          <div className={`${css.workspace} ${workspaceClass}`}>
            {sourceOpen ? (
              <aside
                className={`${css.panel} ${isNarrow ? css.compactSource : ''}`}
                data-workbench-source="open"
                aria-label={t('workbench.sourceTitle')}
              >
                <div className={css.rowActions}>
                  <strong>{t('workbench.sourceTitle')}</strong>
                  {project.source?.sessionId === undefined ? null : (
                    <button
                      type="button"
                      className={css.btn}
                      onClick={() => { void handleOpenSourceConversation() }}
                    >
                      {t('workbench.returnSource')}
                    </button>
                  )}
                </div>
                {sourceNotice === undefined ? null : <p role="alert">{sourceNotice}</p>}
                {project.sourceAccessible === false ? (
                  <p role="status">{t('workbench.sourceForbidden')}</p>
                ) : project.source === undefined ? (
                  <p>{t('workbench.sourceEmpty')}</p>
                ) : (
                  <>
                    {project.source.copy === undefined ? null : (
                      <div>
                        <strong>{t('workbench.sourceCopy')}</strong>
                        <p>{project.source.copy}</p>
                      </div>
                    )}
                    {project.source.shots === undefined || project.source.shots.length === 0 ? null : (
                      <div>
                        <strong>{t('workbench.sourceShots')}</strong>
                        <ul className={css.shotList}>
                          {project.source.shots.map((shot, idx) => (
                            <li key={idx}>
                              {shot.label}
                              {shot.durationSeconds === undefined ? '' : ` · ${t('works.durationSeconds', { seconds: shot.durationSeconds })}`}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {project.source.assetRefs === undefined || project.source.assetRefs.length === 0 ? null : (
                      <div>
                        <strong>{t('workbench.sourceAssets')}</strong>
                        <ul className={css.shotList}>
                          {project.source.assetRefs.map(ref => (
                            <li key={ref.artifactId}>{ref.name} ({ref.kind})</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </aside>
            ) : null}

            <section className={`${css.panel} ${css.playerBox}`}>
              <video
                ref={videoRef}
                data-workbench-player="true"
                className={css.video}
                controls
                src={previewUrl}
                onLoadedMetadata={(event) => {
                  const pendingTime = pendingRestoreTimeRef.current
                  if (pendingTime !== undefined && pendingTime > 0) {
                    event.currentTarget.currentTime = pendingTime
                    pendingRestoreTimeRef.current = undefined
                  }
                }}
                onTimeUpdate={(event) => {
                  const pos = event.currentTarget.currentTime
                  store.updateProjectView(project.projectId, { previewPositionSeconds: pos })
                }}
              />
              <div className={css.rowActions}>
                <button
                  type="button"
                  className={css.btnPrimary}
                  disabled={previewStatus === 'rendering'}
                  onClick={() => { void handleRenderPreview('full') }}
                >
                  {previewStatus === 'stale' || previewStatus === 'missing'
                    ? t('workbench.previewRegenerate')
                    : t('workbench.previewDraft')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={previewStatus === 'rendering' || selectedShot === undefined}
                  onClick={() => { void handleRenderPreview('shot') }}
                >
                  {t('workbench.previewShot')}
                </button>
                {previewStatus === 'rendering' ? (
                  <button type="button" className={css.btn} onClick={() => { void handleCancelPreview() }}>
                    {t('workbench.cancelPreview')}
                  </button>
                ) : null}
                <span className={css.badge} data-preview-status={previewStatus}>
                  {previewStatus === 'rendering'
                    ? t('workbench.previewRendering')
                    : previewStatus === 'cancelled'
                      ? t('workbench.previewCancelled')
                      : previewStatus === 'stale'
                        ? t('workbench.previewStale')
                        : previewStatus === 'missing'
                          ? t('workbench.previewMissing')
                          : previewUrl === undefined
                            ? t('workbench.previewIdle')
                            : previewSubtitleMode === 'burn-in'
                              ? t('workbench.subtitleBurnIn')
                              : t('workbench.subtitleExternalSrt')}
                </span>
              </div>
              <div className={css.rowActions}>
                <button
                  type="button"
                  className={css.tabBtn}
                  data-active={aspect === 'landscape' || undefined}
                  onClick={() => { handleAspectChange('landscape') }}
                >
                  {t('projects.landscape')}
                </button>
                <button
                  type="button"
                  className={css.tabBtn}
                  data-active={aspect === 'portrait' || undefined}
                  onClick={() => { handleAspectChange('portrait') }}
                >
                  {t('projects.portrait')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => { openOverlay('audition') }}
                >
                  {t('workbench.auditionBtn')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => { openOverlay('generation') }}
                >
                  {t('workbench.genOverlayBtn')}
                </button>
                {sessionBudget === undefined ? null : (
                  <span className={css.badge}>
                    {t('projects.sessionBudget', {
                      calls: sessionBudget.calls,
                      maxCalls: sessionBudget.maxCalls,
                      yuan: sessionBudget.yuan.toFixed(2),
                      maxYuan: sessionBudget.maxYuan.toFixed(2),
                    })}
                  </span>
                )}
              </div>
              <div className={css.field}>
                <div className={css.rowActions}>
                  <label htmlFor="workbench-script-input">{t('workbench.scriptLabel')}</label>
                  <button
                    type="button"
                    className={css.btn}
                    disabled={topicDraftStatus === 'running'}
                    onClick={() => {
                      void handleDraftTopic(project, {
                        topic: title.trim() || t('workbench.untitled'),
                        targetDurationSeconds: targetDurationSeconds ?? 15,
                        layout: aspect,
                        expectedRevision: project.revisions[0]?.revision ?? 0,
                        notes: script,
                      })
                    }}
                  >
                    {t('workbench.draftTopicBtn')}
                  </button>
                  {topicDraftStatus === 'idle' ? null : (
                    <span className={css.badge} data-topic-draft-status={topicDraftStatus}>
                      {topicDraftStatus === 'running'
                        ? t('workbench.draftTopicRunning')
                        : topicDraftStatus === 'completed'
                          ? t('workbench.draftTopicCompleted')
                          : topicDraftStatus === 'model-missing'
                            ? t('workbench.draftTopicModelMissing')
                            : (topicDraftError ?? t('workbench.draftTopicFailed'))}
                    </span>
                  )}
                </div>
                <textarea
                  id="workbench-script-input"
                  aria-label={t('workbench.scriptLabel')}
                  rows={2}
                  placeholder={t('workbench.scriptPlaceholder')}
                  value={script}
                  onChange={(event) => {
                    const nextScript = event.target.value
                    setScript(nextScript)
                    scheduleAutosave(title, shots, tracks, recipe, selectedShotId, {
                      affectsRender: false,
                      script: nextScript,
                    })
                  }}
                />
              </div>
              <input
                ref={shotImportFileRef}
                type="file"
                accept=".mp4,.mov,.png,.jpg,.jpeg,.webp"
                hidden
                aria-label={t('workbench.importForShot')}
                onChange={(event) => { void handleImportProjectAsset(event) }}
              />
              <input
                ref={srtCueImportRef}
                type="file"
                accept=".srt"
                hidden
                aria-label={t('workbench.captionLoadFromSrt')}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file === undefined || typeof file.text !== 'function') return
                  void file.text().then((text) => {
                    handleLoadSrtIntoEditable(text)
                  })
                }}
              />
            </section>

            <section className={css.panel}>
              <nav className={css.tabs} aria-label={t('workbench.title')}>
                {([
                  ['timeline', t('workbench.tabTimeline')],
                  ['assets', t('workbench.tabAssets')],
                  ['voice', t('workbench.tabVoice')],
                  [
                    'approvals',
                    t('workbench.tabApprovals', {
                      count: (() => {
                        const pendingCallIds = new Set(pendingQuestions.map(q => q.callId))
                        const unbackedProposed = generations.filter(
                          item => item.stage === 'proposed' && !pendingCallIds.has(`media-gen-${item.requestId}`),
                        ).length
                        return pendingQuestions.length + unbackedProposed
                      })(),
                    }),
                  ],
                  ['export', t('workbench.tabExport')],
                  ['tools', t('workbench.tabTools')],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={css.tabBtn}
                    data-active={activeTab === key || undefined}
                    onClick={() => {
                      setActiveTab(key)
                      store.updateProjectView(project.projectId, { activeTab: key })
                    }}
                  >
                    {label}
                  </button>
                ))}
              </nav>

              {activeTab === 'timeline' ? (
                <>
                  <div className={css.rowActions}>
                    <button
                      type="button"
                      className={css.btn}
                      onClick={() => {
                        const nextShot: VideoProjectShot = {
                          shotId: mintClientUuid(),
                          label: t('workbench.defaultShotLabel', { index: shots.length + 1 }),
                          durationSeconds: 4,
                          visualSource: 'missing',
                        }
                        const nextShots = [...shots, nextShot]
                        setShots(nextShots)
                        setSelectedShotId(nextShot.shotId)
                        scheduleAutosave(title, nextShots, tracks, recipe, nextShot.shotId, { affectsRender: false })
                      }}
                    >
                      {t('workbench.addPlaceholderShot')}
                    </button>
                  </div>
                  <ul className={css.shotList}>
                    {shots.map((shot, index) => {
                      const assetName = shot.artifactId === undefined
                        ? (shot.label ?? t('workbench.shotMissingAsset'))
                        : (assets.find(a => a.artifactId === shot.artifactId)?.name ?? shot.label ?? shot.artifactId)
                      const isMissing = shot.artifactId === undefined || shot.artifactId === ''
                      return (
                        <li
                          key={shot.shotId}
                          className={css.shotRow}
                          data-selected={shot.shotId === selectedShot?.shotId || undefined}
                          onDragOver={(event) => {
                            if (dragAssetId !== undefined) event.preventDefault()
                          }}
                          onDrop={(event) => {
                            const transferred = dragAssetId ?? event.dataTransfer?.getData('text/plain')
                            if (transferred !== undefined && transferred !== '') {
                              event.preventDefault()
                              handleAssignAssetToShot(shot.shotId, transferred, 'local')
                              setDragAssetId(undefined)
                            }
                          }}
                        >
                          <div className={css.rowActions}>
                            <button type="button" className={css.btn} onClick={() => { selectShot(shot.shotId) }}>
                              {assetName}
                            </button>
                            <span className={css.badge}>
                              {isMissing
                                ? t('workbench.shotMissingAsset')
                                : shot.visualSource === 'generate-still'
                                  ? t('workbench.shotVisualStill')
                                  : shot.visualSource === 'generate-video'
                                    ? t('workbench.shotVisualVideo')
                                    : t('workbench.shotVisualLocal')}
                            </span>
                            <label>
                              {t('projects.seconds')}
                              <input
                                type="number"
                                min={0.2}
                                max={120}
                                step={0.1}
                                value={shot.durationSeconds ?? ''}
                                onChange={(event) => {
                                  const seconds = event.target.valueAsNumber
                                  const next = shots.map((item, at) => {
                                    if (at !== index) return item
                                    const { durationSeconds: _prev, ...rest } = item
                                    return Number.isFinite(seconds) && seconds >= 0.2 ? { ...rest, durationSeconds: seconds } : rest
                                  })
                                  setShots(next)
                                  scheduleAutosave(title, next, tracks, recipe, selectedShotId)
                                }}
                              />
                            </label>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={index === 0}
                              onClick={() => {
                                const currentShot = shots[index]
                                const prevShot = shots[index - 1]
                                if (currentShot === undefined || prevShot === undefined) return
                                const next = [...shots]
                                next.splice(index - 1, 2, currentShot, prevShot)
                                setShots(next)
                                scheduleAutosave(title, next, tracks, recipe, selectedShotId)
                              }}
                            >
                              {t('projects.up')}
                            </button>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={index >= shots.length - 1}
                              onClick={() => {
                                const currentShot = shots[index]
                                const nextShot = shots[index + 1]
                                if (currentShot === undefined || nextShot === undefined) return
                                const next = [...shots]
                                next.splice(index, 2, nextShot, currentShot)
                                setShots(next)
                                scheduleAutosave(title, next, tracks, recipe, selectedShotId)
                              }}
                            >
                              {t('projects.down')}
                            </button>
                            <button
                              type="button"
                              className={css.btn}
                              onClick={() => {
                                const next = shots.filter(item => item.shotId !== shot.shotId)
                                setShots(next)
                                scheduleAutosave(title, next, tracks, recipe, next[0]?.shotId)
                              }}
                            >
                              {t('projects.remove')}
                            </button>
                          </div>
                          <div className={css.rowActions}>
                            <input
                              type="text"
                              aria-label={`${t('workbench.shotLabelPlaceholder')} ${index + 1}`}
                              placeholder={t('workbench.shotLabelPlaceholder')}
                              value={shot.label ?? ''}
                              onChange={(event) => {
                                const value = event.target.value
                                const next = shots.map((item, at) => (at === index ? { ...item, label: value } : item))
                                setShots(next)
                                scheduleAutosave(title, next, tracks, recipe, selectedShotId, { affectsRender: false })
                              }}
                            />
                            <input
                              type="text"
                              aria-label={`${t('workbench.shotCopyPlaceholder')} ${index + 1}`}
                              placeholder={t('workbench.shotCopyPlaceholder')}
                              value={shot.copy ?? ''}
                              onChange={(event) => {
                                const value = event.target.value
                                const next = shots.map((item, at) => (at === index ? { ...item, copy: value } : item))
                                setShots(next)
                                scheduleAutosave(title, next, tracks, recipe, selectedShotId, { affectsRender: false })
                              }}
                            />
                          </div>
                          {isMissing ? (
                            <div className={css.banner} role="note">
                              <span>{t('workbench.missingGuidance')}</span>
                              <div className={css.rowActions}>
                                <button
                                  type="button"
                                  className={css.btn}
                                  onClick={() => {
                                    shotImportTargetRef.current = shot.shotId
                                    shotImportFileRef.current?.click()
                                  }}
                                >
                                  {t('workbench.importForShot')}
                                </button>
                                <button
                                  type="button"
                                  className={css.btnPrimary}
                                  onClick={() => {
                                    setSelectedShotId(shot.shotId)
                                    setGenPrompt(shot.visualPrompt ?? shot.copy ?? shot.label ?? '')
                                    openOverlay('generation')
                                  }}
                                >
                                  {t('workbench.requestShotGen')}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className={css.rowActions}>
                              <button
                                type="button"
                                className={css.btn}
                                onClick={() => {
                                  shotImportTargetRef.current = shot.shotId
                                  shotImportFileRef.current?.click()
                                }}
                              >
                                {t('workbench.substituteForShot')}
                              </button>
                              <button
                                type="button"
                                className={css.btn}
                                onClick={() => {
                                  setSelectedShotId(shot.shotId)
                                  setGenPrompt(shot.visualPrompt ?? shot.copy ?? shot.label ?? '')
                                  openOverlay('generation')
                                }}
                              >
                                {t('workbench.requestShotGen')}
                              </button>
                            </div>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                  {selectedShot === undefined ? null : (
                    <div className={css.field}>
                      <strong>{t(aspect === 'portrait' ? 'workbench.aspectPortrait' : 'workbench.aspectLandscape')}</strong>
                      <label>
                        {t('workbench.focalX', { percent: Math.round(activeCrop.focalX * 100) })}
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={activeCrop.focalX}
                          onChange={(event) => { updateSelectedShotCrop({ focalX: Number(event.target.value) }) }}
                        />
                      </label>
                      <label>
                        {t('workbench.focalY', { percent: Math.round(activeCrop.focalY * 100) })}
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={activeCrop.focalY}
                          onChange={(event) => { updateSelectedShotCrop({ focalY: Number(event.target.value) }) }}
                        />
                      </label>
                      <label>
                        {t('workbench.zoom', { zoom: activeCrop.zoom.toFixed(1) })}
                        <input
                          type="range"
                          min={1}
                          max={3}
                          step={0.1}
                          value={activeCrop.zoom}
                          onChange={(event) => { updateSelectedShotCrop({ zoom: Number(event.target.value) }) }}
                        />
                      </label>
                      <button
                        type="button"
                        className={css.btn}
                        onClick={() => { updateSelectedShotCrop(DEFAULT_CROP) }}
                      >
                        {t('workbench.resetCrop')}
                      </button>
                    </div>
                  )}
                  {recipe !== undefined && recipeCatalog !== undefined ? (
                    <RecipeEditor
                      recipe={recipe}
                      catalog={recipeCatalog}
                      screenshots={assets}
                      onEdit={(nextRecipe) => {
                        setRecipe(nextRecipe)
                        scheduleAutosave(title, shots, tracks, nextRecipe, selectedShotId)
                      }}
                      t={t}
                    />
                  ) : null}
                </>
              ) : null}

              {activeTab === 'assets' ? (
                <div className={css.field}>
                  <button
                    type="button"
                    className={css.btnPrimary}
                    disabled={busyAction !== undefined}
                    onClick={() => { importFileRef.current?.click() }}
                  >
                    {t('projects.import')}
                  </button>
                  <p className={css.dropHint}>{t('workbench.dropToAssignHint')}</p>
                  <input
                    ref={importFileRef}
                    type="file"
                    accept=".mp4,.mov,.png,.jpg,.jpeg,.webp,.mp3,.m4a,.wav,.srt"
                    hidden
                    aria-label={t('projects.import')}
                    onChange={(event) => { void handleImportProjectAsset(event) }}
                  />
                  <ul className={css.projectList}>
                    {assets.map(asset => (
                      <li
                        key={asset.artifactId}
                        className={css.rowActions}
                        draggable={isPictureAsset(asset)}
                        onDragStart={(event) => {
                          setDragAssetId(asset.artifactId)
                          event.dataTransfer?.setData('text/plain', asset.artifactId)
                        }}
                        onDragEnd={() => { setDragAssetId(undefined) }}
                      >
                        <span>{asset.name}</span>
                        {isPictureAsset(asset) ? (
                          <>
                            <button
                              type="button"
                              className={css.btn}
                              onClick={() => {
                                const nextShot: VideoProjectShot = { shotId: mintClientUuid(), artifactId: asset.artifactId, visualSource: 'local' }
                                const nextShots = [...shots, nextShot]
                                setShots(nextShots)
                                setSelectedShotId(nextShot.shotId)
                                scheduleAutosave(title, nextShots, tracks, recipe, nextShot.shotId)
                              }}
                            >
                              {t('projects.add')}
                            </button>
                            {selectedShot === undefined ? null : (
                              <button
                                type="button"
                                className={css.btn}
                                onClick={() => { handleAssignAssetToShot(selectedShot.shotId, asset.artifactId, 'local') }}
                              >
                                {t('workbench.assignToShot')}
                              </button>
                            )}
                          </>
                        ) : (
                          <span className={css.badge}>
                            {isAudioAsset(asset) ? t('card.speech') : isCaptionsAsset(asset) ? t('projects.captions') : asset.kind}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {activeTab === 'voice' ? (
                <div className={css.field}>
                  <label>
                    {t('projects.music')}
                    <select
                      aria-label={t('projects.music')}
                      value={tracks?.musicId ?? ''}
                      onChange={(event) => {
                        const { musicId: _prev, ...rest } = tracks ?? {}
                        editTracks(event.target.value === '' ? rest : { ...rest, musicId: event.target.value })
                      }}
                    >
                      <option value="">{t('projects.noTrack')}</option>
                      {audioAssets.map(asset => (
                        <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('projects.captions')}
                    <select
                      aria-label={t('projects.captions')}
                      value={tracks?.subtitlesId ?? ''}
                      onChange={(event) => {
                        const { subtitlesId: _prev, ...rest } = tracks ?? {}
                        editTracks(event.target.value === '' ? rest : { ...rest, subtitlesId: event.target.value })
                      }}
                    >
                      <option value="">{t('projects.noTrack')}</option>
                      {captionsAssets.map(asset => (
                        <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('projects.narration')}
                    <select
                      aria-label={t('projects.narration')}
                      value=""
                      disabled={audioAssets.length === 0 || narration.length >= 16}
                      onChange={(event) => {
                        if (event.target.value === '') return
                        editTracks({
                          ...tracks,
                          narration: [...narration, { artifactId: event.target.value, startsAtSeconds: 0 }],
                        })
                      }}
                    >
                      <option value="" disabled>{t('projects.addNarration')}</option>
                      {audioAssets.map(asset => (
                        <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>
                      ))}
                    </select>
                  </label>
                  {narration.map((entry, index) => (
                    <div className={css.rowActions} key={`${index}:${entry.artifactId}`}>
                      <span>{audioAssets.find(asset => asset.artifactId === entry.artifactId)?.name ?? entry.artifactId}</span>
                      <label>
                        {t('projects.offset')}
                        <input
                          type="number"
                          min={0}
                          max={480}
                          step={0.1}
                          value={entry.startsAtSeconds}
                          onChange={(event) => {
                            const startsAtSeconds = event.target.valueAsNumber
                            if (!Number.isFinite(startsAtSeconds) || startsAtSeconds < 0) return
                            editTracks({
                              ...tracks,
                              narration: narration.map((item, at) => (at === index ? { ...item, startsAtSeconds } : item)),
                            })
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        className={css.btn}
                        onClick={() => {
                          editTracks({
                            ...tracks,
                            narration: narration.filter((_, at) => at !== index),
                          })
                        }}
                      >
                        {t('projects.remove')}
                      </button>
                    </div>
                  ))}
                  {voices.length === 0 ? null : (
                    <ul className={css.projectList}>
                      {voices.map(voice => (
                        <li key={voice.voiceId}>{voice.label}</li>
                      ))}
                    </ul>
                  )}
                  <div className={css.rowActions}>
                    <button type="button" className={css.btn} onClick={() => { openOverlay('audition') }}>
                      {t('workbench.auditionBtn')}
                    </button>
                  </div>
                  <div className={css.banner}>
                    <strong>{t('workbench.captionEditorTitle')}</strong>
                    <div className={css.rowActions}>
                      <button
                        type="button"
                        className={css.tabBtn}
                        data-active={(tracks?.captionSource ?? (captionCues.length > 0 ? 'editable' : 'srt')) === 'editable' || undefined}
                        onClick={() => { editTracks({ ...tracks, captionSource: 'editable' }) }}
                      >
                        {t('workbench.captionSourceEditable')}
                      </button>
                      <button
                        type="button"
                        className={css.tabBtn}
                        data-active={tracks?.captionSource === 'srt' || undefined}
                        onClick={() => { editTracks({ ...tracks, captionSource: 'srt' }) }}
                      >
                        {t('workbench.captionSourceSrt')}
                      </button>
                      <button type="button" className={css.btn} onClick={handleGenerateCaptionsFromNarration}>
                        {t('workbench.captionAutoGenerate')}
                      </button>
                      <button
                        type="button"
                        className={css.btn}
                        onClick={() => {
                          const cachedSrt = tracks?.subtitlesId === undefined ? undefined : srtTextCacheRef.current.get(tracks.subtitlesId)
                          if (cachedSrt !== undefined) {
                            handleLoadSrtIntoEditable(cachedSrt)
                            return
                          }
                          srtCueImportRef.current?.click()
                        }}
                      >
                        {t('workbench.captionLoadFromSrt')}
                      </button>
                      <button
                        type="button"
                        className={css.btn}
                        onClick={() => {
                          const lastEnd = captionCues[captionCues.length - 1]?.endSeconds ?? 0
                          const nextCue: VideoCaptionCue = {
                            cueId: `cue-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            startSeconds: Number(lastEnd.toFixed(2)),
                            endSeconds: Number((lastEnd + 2.5).toFixed(2)),
                            text: selectedShot?.copy ?? script.trim(),
                          }
                          editTracks({ ...tracks, captions: [...captionCues, nextCue], captionSource: 'editable' })
                        }}
                      >
                        {t('workbench.captionAddCue')}
                      </button>
                    </div>
                    <div className={css.rowActions}>
                      <label>
                        {t('workbench.captionStyleSize')}
                        <select
                          aria-label={t('workbench.captionStyleSize')}
                          value={captionStyle.size ?? 'medium'}
                          onChange={(event) => {
                            const size = event.target.value as NonNullable<VideoCaptionStyle['size']>
                            editTracks({ ...tracks, captionStyle: { ...captionStyle, size } })
                          }}
                        >
                          <option value="small">{t('workbench.captionSizeSmall')}</option>
                          <option value="medium">{t('workbench.captionSizeMedium')}</option>
                          <option value="large">{t('workbench.captionSizeLarge')}</option>
                        </select>
                      </label>
                      <label>
                        {t('workbench.captionStylePos')}
                        <select
                          aria-label={t('workbench.captionStylePos')}
                          value={captionStyle.position ?? 'bottom'}
                          onChange={(event) => {
                            const position = event.target.value as NonNullable<VideoCaptionStyle['position']>
                            editTracks({ ...tracks, captionStyle: { ...captionStyle, position } })
                          }}
                        >
                          <option value="bottom">{t('workbench.captionPosBottom')}</option>
                          <option value="center">{t('workbench.captionPosCenter')}</option>
                          <option value="top">{t('workbench.captionPosTop')}</option>
                        </select>
                      </label>
                      <label>
                        {t('workbench.captionStyleBg')}
                        <select
                          aria-label={t('workbench.captionStyleBg')}
                          value={captionStyle.background ?? 'none'}
                          onChange={(event) => {
                            const background = event.target.value as NonNullable<VideoCaptionStyle['background']>
                            editTracks({ ...tracks, captionStyle: { ...captionStyle, background } })
                          }}
                        >
                          <option value="none">{t('workbench.captionBgNone')}</option>
                          <option value="dark">{t('workbench.captionBgDark')}</option>
                          <option value="light">{t('workbench.captionBgLight')}</option>
                        </select>
                      </label>
                    </div>
                    {captionCues.length === 0 ? (
                      <p>{t('workbench.captionEmpty')}</p>
                    ) : (
                      <ul className={css.shotList}>
                        {captionCues.map((cue, cueIndex) => (
                          <li key={cue.cueId} className={css.rowActions}>
                            <input
                              type="number"
                              aria-label={`${t('workbench.captionStart')} ${cueIndex + 1}`}
                              min={0}
                              step={0.1}
                              value={cue.startSeconds}
                              onChange={(event) => {
                                const val = event.target.valueAsNumber
                                if (!Number.isFinite(val) || val < 0) return
                                editTracks({
                                  ...tracks,
                                  captions: captionCues.map((item, at) => (at === cueIndex ? { ...item, startSeconds: val } : item)),
                                })
                              }}
                            />
                            <input
                              type="number"
                              aria-label={`${t('workbench.captionEnd')} ${cueIndex + 1}`}
                              min={0.1}
                              step={0.1}
                              value={cue.endSeconds}
                              onChange={(event) => {
                                const val = event.target.valueAsNumber
                                if (!Number.isFinite(val) || val <= cue.startSeconds) return
                                editTracks({
                                  ...tracks,
                                  captions: captionCues.map((item, at) => (at === cueIndex ? { ...item, endSeconds: val } : item)),
                                })
                              }}
                            />
                            <input
                              type="text"
                              aria-label={`${t('workbench.captionText')} ${cueIndex + 1}`}
                              value={cue.text}
                              onChange={(event) => {
                                const text = event.target.value
                                editTracks({
                                  ...tracks,
                                  captions: captionCues.map((item, at) => (at === cueIndex ? { ...item, text } : item)),
                                })
                              }}
                            />
                            <button
                              type="button"
                              className={css.btn}
                              onClick={() => {
                                editTracks({
                                  ...tracks,
                                  captions: captionCues.filter((_, at) => at !== cueIndex),
                                })
                              }}
                            >
                              {t('projects.remove')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : null}

              {activeTab === 'approvals' ? (
                <div className={css.field}>
                  {pendingQuestions.length === 0 && generations.length === 0 ? (
                    <p>{t('workbench.noApprovals')}</p>
                  ) : (
                    <>
                      {renderPendingQuestions()}
                      {renderGenerationRequests()}
                    </>
                  )}
                </div>
              ) : null}

              {activeTab === 'export' ? (
                <div className={css.field}>
                  {budgetInfo === undefined ? null : <p>{budgetInfo}</p>}
                  {project.revisions.length === 0 ? null : (
                    <div className={css.rowActions}>
                      <label>
                        {t('projects.version')}
                        <select
                          aria-label={t('projects.version')}
                          value={selectedRevision ?? ''}
                          onChange={(event) => {
                            const revNum = Number(event.target.value)
                            if (Number.isFinite(revNum)) setSelectedRevision(revNum)
                          }}
                        >
                          {project.revisions.map(revItem => (
                            <option key={revItem.revision} value={revItem.revision}>
                              {t('workbench.revisionOption', { revision: revItem.revision, title: revItem.title })}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className={css.btn}
                        disabled={selectedRevision === undefined}
                        onClick={() => {
                          if (selectedRevision !== undefined) handleRestoreRevision(selectedRevision)
                        }}
                      >
                        {t('workbench.restoreRevision')}
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className={css.btnPrimary}
                    disabled={busyAction !== undefined || project.revisions.length === 0}
                    onClick={() => { void handleExportProject() }}
                  >
                    {t('projects.export')}
                  </button>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => {
                      void (async () => {
                        if (projectRemote === undefined) return
                        const nextArchived = !(project.archived === true)
                        const res = await projectRemote({
                          operation: { kind: 'archive', projectId: project.projectId, archived: nextArchived },
                        })
                        if (res.ok && res.value.kind === 'archive') {
                          setProject(res.value.project)
                        }
                      })()
                    }}
                  >
                    {t(project.archived ? 'workbench.restoreProject' : 'workbench.archiveProject')}
                  </button>
                </div>
              ) : null}

              {activeTab === 'tools' ? (
                <div className={css.field}>
                  <strong>{t('runtime.title')}</strong>
                  {runtime?.ready ? (
                    <p>
                      {t(
                        runtime.subtitleMode === 'burn-in' ? 'runtime.readyBurnIn' : 'runtime.readyExternalSrt',
                        { source: runtime.source ?? 'user' },
                      )}
                    </p>
                  ) : (
                    <p>{t('runtime.missing')}</p>
                  )}
                  {runtime?.installState === 'installing' ? <p>{t('runtime.installing')}</p> : null}
                  {runtime?.installState === 'cancelled' ? <p>{t('runtime.cancelled')}</p> : null}
                  {runtime?.installError === undefined ? null : <p role="alert">{runtime.installError}</p>}
                  {runtime?.distributionConfigured === false && !runtime.ready ? (
                    <p>{t('runtime.unconfigured')}</p>
                  ) : null}
                  <div className={css.rowActions}>
                    {runtime?.installState === 'installing' ? (
                      <button
                        type="button"
                        className={css.btn}
                        onClick={() => { void handleRuntimeOp('runtimeCancel') }}
                      >
                        {t('runtime.cancelInstall')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={css.btnPrimary}
                        disabled={busyAction !== undefined}
                        onClick={() => { void handleRuntimeOp('runtimeInstall') }}
                      >
                        {t(runtime?.installState === 'failed' || runtime?.installState === 'cancelled'
                          ? 'runtime.retryInstall'
                          : 'runtime.installBtn')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.btn}
                      disabled={busyAction !== undefined}
                      onClick={() => { void handleRuntimeOp('runtimeDetect') }}
                    >
                      {t('runtime.detectBtn')}
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
          </div>
        </>
      )}

      {overlay === 'audition' && project !== undefined && typeof document !== 'undefined'
        ? createPortal(
          <div className={css.overlayBackdrop} role="presentation">
            <section className={css.dialog} role="dialog" aria-label={t('workbench.auditionTitle')}>
              <div className={css.rowActions}>
                <h3>{t('workbench.auditionTitle')}</h3>
                <button type="button" className={css.btn} onClick={() => { openOverlay(null) }}>
                  {t('workbench.closeOverlay')}
                </button>
              </div>
              <div className={css.field}>
                <label>
                  {t('workbench.auditionSelectAudio')}
                  <div className={css.rowActions}>
                    <select
                      aria-label={t('workbench.auditionSelectAudio')}
                      value={auditionAudioId}
                      onChange={(event) => {
                        const nextAudio = event.target.value
                        setAuditionAudioId(nextAudio)
                        store.updateProjectView(project.projectId, { auditionAudioId: nextAudio })
                      }}
                    >
                      <option value="">{t('projects.noTrack')}</option>
                      {audioAssets.map(asset => (
                        <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={css.btn}
                      disabled={auditionAudioId === '' || busyAction !== undefined}
                      onClick={() => { void handleAuditionPlay(auditionAudioId) }}
                    >
                      {t('workbench.auditionPlay')}
                    </button>
                  </div>
                </label>
                {audioAssets.length === 0 ? <p>{t('workbench.auditionNoAudio')}</p> : null}
                {auditionAudioUrl === undefined ? null : (
                  <audio className={css.audio} controls src={auditionAudioUrl} />
                )}
                <label>
                  {t('workbench.auditionVoiceLabel')}
                  <select
                    aria-label={t('workbench.auditionVoiceLabel')}
                    value={auditionVoiceId}
                    onChange={(event) => {
                      const nextVoice = event.target.value
                      setAuditionVoiceId(nextVoice)
                      store.updateProjectView(project.projectId, { auditionVoiceId: nextVoice })
                    }}
                  >
                    <option value="">{voices[0]?.label ?? t('projects.noTrack')}</option>
                    {voices.map(voice => (
                      <option key={voice.voiceId} value={voice.voiceId}>{voice.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('workbench.auditionTextLabel')}
                  <textarea
                    rows={3}
                    aria-label={t('workbench.auditionTextLabel')}
                    value={auditionText}
                    onChange={(event) => {
                      const nextText = event.target.value
                      setAuditionText(nextText)
                      store.updateProjectView(project.projectId, { auditionText: nextText })
                    }}
                  />
                </label>
                <span>{t('workbench.genEstimatedCost', { yuan: estimateGenerationCostYuan('speech') })}</span>
                <button
                  type="button"
                  className={css.btnPrimary}
                  disabled={auditionText.trim() === '' || busyAction !== undefined}
                  onClick={() => {
                    void handleProposeGeneration({
                      ...(selectedShot === undefined ? {} : { shotId: selectedShot.shotId }),
                      mode: 'speech',
                      prompt: auditionText,
                      ...(auditionVoiceId !== '' ? { voiceId: auditionVoiceId } : voices[0] === undefined ? {} : { voiceId: voices[0].voiceId }),
                    })
                  }}
                >
                  {t('workbench.auditionSubmitTts')}
                </button>
              </div>
            </section>
          </div>,
          document.body,
        )
        : null}

      {overlay === 'generation' && project !== undefined && typeof document !== 'undefined'
        ? createPortal(
          <div className={css.overlayBackdrop} role="presentation">
            <section className={css.dialog} role="dialog" aria-label={t('workbench.genOverlayTitle')}>
              <div className={css.rowActions}>
                <h3>{t('workbench.genOverlayTitle')}</h3>
                <button type="button" className={css.btn} onClick={() => { openOverlay(null) }}>
                  {t('workbench.closeOverlay')}
                </button>
              </div>
              {sessionBudget === undefined ? null : (
                <p>
                  {t('projects.sessionBudget', {
                    calls: sessionBudget.calls,
                    maxCalls: sessionBudget.maxCalls,
                    yuan: sessionBudget.yuan.toFixed(2),
                    maxYuan: sessionBudget.maxYuan.toFixed(2),
                  })}
                </p>
              )}
              <div className={css.field}>
                <label>
                  {t('workbench.genTargetShot')}
                  <select
                    aria-label={t('workbench.genTargetShot')}
                    value={selectedShot?.shotId ?? ''}
                    onChange={(event) => { selectShot(event.target.value) }}
                  >
                    <option value="">{t('projects.noTrack')}</option>
                    {shots.map((shot, idx) => (
                      <option key={shot.shotId} value={shot.shotId}>
                        {shot.label ?? `#${idx + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
                <div className={css.rowActions}>
                  <button
                    type="button"
                    className={css.tabBtn}
                    data-active={genMode === 'still' || undefined}
                    onClick={() => {
                      setGenMode('still')
                      store.updateProjectView(project.projectId, { generationMode: 'still' })
                    }}
                  >
                    {t('workbench.genModeStill')}
                  </button>
                  <button
                    type="button"
                    className={css.tabBtn}
                    data-active={(genMode === 'video' && genProvider === 'minimax') || undefined}
                    onClick={() => {
                      setGenMode('video')
                      setGenProvider('minimax')
                      store.updateProjectView(project.projectId, { generationMode: 'video', generationProvider: 'minimax' })
                    }}
                  >
                    {t('workbench.genModeVideoMinimax')}
                  </button>
                  <button
                    type="button"
                    className={css.tabBtn}
                    data-active={(genMode === 'video' && genProvider === 'seedance') || undefined}
                    onClick={() => {
                      setGenMode('video')
                      setGenProvider('seedance')
                      store.updateProjectView(project.projectId, { generationMode: 'video', generationProvider: 'seedance' })
                    }}
                  >
                    {t('workbench.genModeVideoSeedance')}
                  </button>
                </div>
                <label>
                  {t('workbench.genPromptLabel')}
                  <textarea
                    rows={3}
                    aria-label={t('workbench.genPromptLabel')}
                    placeholder={t('workbench.shotPromptPlaceholder')}
                    value={genPrompt}
                    onChange={(event) => {
                      const nextPrompt = event.target.value
                      setGenPrompt(nextPrompt)
                      store.updateProjectView(project.projectId, { generationPrompt: nextPrompt })
                    }}
                  />
                </label>
                <span>{t('workbench.genEstimatedCost', { yuan: estimateGenerationCostYuan(genMode) })}</span>
                <button
                  type="button"
                  className={css.btnPrimary}
                  disabled={genPrompt.trim() === '' || busyAction !== undefined}
                  onClick={() => {
                    void handleProposeGeneration({
                      ...(selectedShot === undefined ? {} : { shotId: selectedShot.shotId }),
                      mode: genMode,
                      prompt: genPrompt,
                      ...(genMode === 'video' ? { provider: genProvider } : {}),
                    })
                  }}
                >
                  {t('workbench.genSubmitProposal')}
                </button>
              </div>
              {pendingQuestions.length > 0 ? (
                <div className={css.field}>
                  {renderPendingQuestions()}
                </div>
              ) : null}
              {generations.length > 0 ? (
                <div className={css.field}>
                  <strong>{t('workbench.genRequestsTitle')}</strong>
                  {renderGenerationRequests()}
                </div>
              ) : null}
            </section>
          </div>,
          document.body,
        )
        : null}

      {exitPromptOpen && typeof document !== 'undefined'
        ? createPortal(
          <div className={css.overlayBackdrop} role="presentation">
            <section className={css.dialog} role="dialog" aria-label={t('workbench.exitPromptTitle')}>
              <h3>{t('workbench.exitPromptTitle')}</h3>
              <p>{t('workbench.exitPromptBody')}</p>
              <div className={css.rowActions}>
                <button
                  type="button"
                  className={css.btnPrimary}
                  onClick={() => {
                    void (async () => {
                      const saved = await handleSaveFormalRevision()
                      if (saved) {
                        setExitPromptOpen(false)
                        closeWorkbench?.(snap.returnSessionId)
                      }
                    })()
                  }}
                >
                  {t('workbench.exitSave')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => {
                    void (async () => {
                      await handleDiscardDraft()
                      setExitPromptOpen(false)
                      closeWorkbench?.(snap.returnSessionId)
                    })()
                  }}
                >
                  {t('workbench.exitDiscard')}
                </button>
                <button type="button" className={css.btn} onClick={() => { setExitPromptOpen(false) }}>
                  {t('workbench.exitStay')}
                </button>
              </div>
            </section>
          </div>,
          document.body,
        )
        : null}
    </div>
  )
}

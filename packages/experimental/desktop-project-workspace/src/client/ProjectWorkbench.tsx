/**
 * Four-view Desktop Project Space (Activity, Plan, Tasks, Assets) with right
 * configuration rail and persistent cross-view `@` composer.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/ProjectWorkbench
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import clsx from 'clsx'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CloudJoinedProjectsResult,
  ProjectMentionKind,
  ProjectPlanCard,
  ProjectPlanPriority,
  ProjectPlanStatus,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../remote-types.ts'
import {
  cloudProjectPanelId,
  type CloudProjectDiscoverySnapshot,
  type CloudProjectDiscoveryStore,
  type SharedCloudSessionStore,
} from './cloud-discovery-store.ts'
import {
  buildCloudProjectScopeKey,
  CloudProjectPanel,
  createEmptyCloudProjectDraft,
  isCloudAuthOrDisconnectError,
  type CloudProjectDraftState,
  type CloudProjectSessionStore,
  type CloudRetrySlot,
} from './CloudProjectPanel.tsx'
import {
  filterActiveVisibleGrants,
  formatGrantExpiryLabel,
  useGrantClock,
} from './grant-expiry.ts'
import {
  PersistentComposer,
  formatLocalizedMentionToken,
  formatWorkspaceFileAssetTarget,
} from './PersistentComposer.tsx'
import { RightConfigRail, type ConfigRailTab } from './RightConfigRail.tsx'
import { ProjectWorkbenchRpcError, type ProjectWorkbenchOps } from './rpc-client.ts'
import css from './ProjectWorkbench.module.css'

/** One of the four primary Project Space views. */
export type ProjectSpaceView = 'activity' | 'plan' | 'tasks' | 'assets'

/** Host services and callbacks injected into {@link ProjectWorkbench}. */
export interface ProjectWorkbenchInjected {
  readonly hooks: {
    readonly projectWorkspaces: HostObservable<WorkspaceSnapshot>
    readonly activeLocale: HostObservable<string>
  }
  readonly ops: ProjectWorkbenchOps
  readonly onAddLocalFolder: () => Promise<string | null>
  readonly onPickDownloadDir?: () => Promise<string | null>
  readonly onOpenSession: (sessionId: string) => void
  readonly initialCloudProjectCode?: string | undefined
  readonly initialLocalWorkspaceId?: string | undefined
  readonly cloudDiscoveryStore?: CloudProjectDiscoveryStore | undefined
  readonly sharedCloudSessionStore?: SharedCloudSessionStore | undefined
  readonly onSelectSidebarPanel?: ((panelId: MainPanelId) => boolean) | undefined
  readonly onSelectLocalWorkspace?: ((workspaceId: string) => void) | undefined
  readonly showOverlayToast?: ((text: string) => boolean) | undefined
  readonly activeAssignmentPollMs?: number | undefined
  readonly projectSyncFreshnessMs?: number | undefined
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const EMPTY_DISCOVERY_SNAPSHOT: CloudProjectDiscoverySnapshot = { discovery: null, error: null }
const EMPTY_CLOUD_DRAFTS: Readonly<Record<string, CloudProjectDraftState>> = {}
const GET_EMPTY_DISCOVERY_SNAPSHOT = (): CloudProjectDiscoverySnapshot => EMPTY_DISCOVERY_SNAPSHOT
const GET_EMPTY_CLOUD_DRAFTS = (): Readonly<Record<string, CloudProjectDraftState>> => EMPTY_CLOUD_DRAFTS
const PROJECT_SPACE_BASE_PANEL_ID = 'project-workspace' as MainPanelId

/** Complete props received by {@link ProjectWorkbench} from the `main` slot. */
export type ProjectWorkbenchProps = PropsRuntime<'main'>
  & InjectFace<ProjectWorkbenchInjected>
  & PropsLocale<'desktop-project-workspace'>

const PLAN_STATUSES: readonly ProjectPlanStatus[] = ['todo', 'in_progress', 'review', 'done']
const PLAN_PRIORITIES: readonly ProjectPlanPriority[] = ['low', 'medium', 'high']

function statusKey(status: ProjectPlanStatus) {
  switch (status) {
    case 'todo': return 'plan.status.todo' as const
    case 'in_progress': return 'plan.status.in_progress' as const
    case 'review': return 'plan.status.review' as const
    case 'done': return 'plan.status.done' as const
  }
}

function formatGrantCapabilities(
  capabilities: readonly ('filesystem' | 'command')[],
  t: ProjectWorkbenchProps['t'],
): string {
  return capabilities
    .map(cap => (cap === 'filesystem' ? t('tasks.grantCapFs') : t('tasks.grantCapCmd')))
    .join(' / ')
}

function priorityKey(priority: ProjectPlanPriority) {
  switch (priority) {
    case 'low': return 'plan.priority.low' as const
    case 'medium': return 'plan.priority.medium' as const
    case 'high': return 'plan.priority.high' as const
  }
}

interface WorkspaceComposerState {
  readonly draft: string
  readonly isPrivate: boolean
  readonly targetSessionId: string
  readonly lastSubmittedSessionId: string | null
}

const EMPTY_COMPOSER_STATE: WorkspaceComposerState = {
  draft: '',
  isPrivate: true,
  targetSessionId: '',
  lastSubmittedSessionId: null,
}

/**
 * Render the offline-first four-view Project Space workbench.
 * @param props - Framework slot runtime, workspace snapshot hook, localized copy, and RPC ops.
 * @returns Project Space panel element.
 */
export function ProjectWorkbench(props: ProjectWorkbenchProps) {
  const {
    t,
    ops,
    onAddLocalFolder,
    onPickDownloadDir,
    onOpenSession,
    initialCloudProjectCode,
    initialLocalWorkspaceId,
    cloudDiscoveryStore,
    sharedCloudSessionStore,
    onSelectSidebarPanel,
    onSelectLocalWorkspace,
    showOverlayToast,
    activeAssignmentPollMs,
    projectSyncFreshnessMs,
  } = props
  const locale = props.useActiveLocale(value => value)
  const workspaceSnapshot = props.useProjectWorkspaces(state => state)
  const workspaces = workspaceSnapshot.items

  const subscribeDiscovery = useCallback((listener: () => void) => (
    cloudDiscoveryStore !== undefined ? cloudDiscoveryStore.observable.subscribe(listener) : NOOP_SUBSCRIBE()
  ), [cloudDiscoveryStore])
  const getDiscoverySnapshot = useCallback(() => (
    cloudDiscoveryStore !== undefined ? cloudDiscoveryStore.observable.getSnapshot() : GET_EMPTY_DISCOVERY_SNAPSHOT()
  ), [cloudDiscoveryStore])
  const subscribeCloudDrafts = useCallback((listener: () => void) => (
    sharedCloudSessionStore !== undefined ? sharedCloudSessionStore.observable.subscribe(listener) : NOOP_SUBSCRIBE()
  ), [sharedCloudSessionStore])
  const getCloudDraftsSnapshot = useCallback(() => (
    sharedCloudSessionStore !== undefined ? sharedCloudSessionStore.observable.getSnapshot() : GET_EMPTY_CLOUD_DRAFTS()
  ), [sharedCloudSessionStore])

  const externalDiscoverySnapshot = useSyncExternalStore(subscribeDiscovery, getDiscoverySnapshot)
  const externalCloudDrafts = useSyncExternalStore(subscribeCloudDrafts, getCloudDraftsSnapshot)

  const [localCloudDiscovery, setLocalCloudDiscovery] = useState<CloudJoinedProjectsResult | null>(null)
  const cloudDiscovery = cloudDiscoveryStore !== undefined
    ? externalDiscoverySnapshot.discovery
    : localCloudDiscovery
  const [selectedCloudProjectCode, setSelectedCloudProjectCode] = useState<string | null>(
    () => initialCloudProjectCode ?? null,
  )
  const [cloudReloadNonce, setCloudReloadNonce] = useState(0)
  const [localCloudDraftsByScope, setLocalCloudDraftsByScope] = useState<Readonly<Record<string, CloudProjectDraftState>>>({})
  const localAllowedCloudScopesRef = useRef<ReadonlySet<string> | null>(null)
  const localCloudRetrySlotsRef = useRef<Record<string, CloudRetrySlot>>({})
  const cloudDraftsByScope = sharedCloudSessionStore !== undefined
    ? externalCloudDrafts
    : localCloudDraftsByScope
  const cloudRetrySlotsRef = sharedCloudSessionStore !== undefined
    ? sharedCloudSessionStore.retrySlotsRef
    : localCloudRetrySlotsRef
  const workbenchMountedRef = useRef(true)
  const tRef = useRef(t)
  tRef.current = t
  const cloudDiscoverySeqRef = useRef(0)
  const cloudDiscoveryControllerRef = useRef<AbortController | null>(null)
  const workspacesLengthRef = useRef(workspaces.length)
  workspacesLengthRef.current = workspaces.length
  const cloudDiscoveryRef = useRef(cloudDiscovery)
  cloudDiscoveryRef.current = cloudDiscovery
  const selectedCloudProjectCodeRef = useRef(selectedCloudProjectCode)
  selectedCloudProjectCodeRef.current = selectedCloudProjectCode

  useEffect(() => {
    workbenchMountedRef.current = true
    return () => {
      workbenchMountedRef.current = false
      cloudDiscoverySeqRef.current += 1
      cloudDiscoveryControllerRef.current?.abort()
      cloudDiscoveryControllerRef.current = null
    }
  }, [])

  const joinedCloudProjects = useMemo(
    () => (cloudDiscovery?.enrolled ? cloudDiscovery.projects : []),
    [cloudDiscovery],
  )
  const activeCloudSummary = useMemo(
    () => (selectedCloudProjectCode !== null
      ? (joinedCloudProjects.find(p => p.projectCode === selectedCloudProjectCode) ?? null)
      : null),
    [joinedCloudProjects, selectedCloudProjectCode],
  )
  const activeCloudScopeKey = selectedCloudProjectCode !== null
    ? buildCloudProjectScopeKey(activeCloudSummary?.tenantId, cloudDiscovery?.memberId, selectedCloudProjectCode)
    : null
  const activeCloudScopeKeyRef = useRef(activeCloudScopeKey)
  activeCloudScopeKeyRef.current = activeCloudScopeKey
  const isCloudMode = selectedCloudProjectCode !== null && ops.cloud !== undefined

  const setLocalCloudDraftForScope = useCallback((
    scopeKey: string,
    defaultProjectCode: string,
    updater: (prev: CloudProjectDraftState) => CloudProjectDraftState,
  ) => {
    if (!workbenchMountedRef.current) return
    const allowedScopes = localAllowedCloudScopesRef.current
    if (allowedScopes !== null && !allowedScopes.has(scopeKey)) return
    setLocalCloudDraftsByScope((prev) => {
      const existing = Object.prototype.hasOwnProperty.call(prev, scopeKey) ? prev[scopeKey] : undefined
      const prevDraft = existing ?? createEmptyCloudProjectDraft(defaultProjectCode)
      const nextDraft = updater(prevDraft)
      if (nextDraft === prevDraft) return prev
      return {
        ...prev,
        [scopeKey]: nextDraft,
      }
    })
  }, [])
  const setCloudDraftForScope = sharedCloudSessionStore?.setDraftForScope ?? setLocalCloudDraftForScope

  const cloudSessionStore = useMemo<CloudProjectSessionStore>(() => ({
    draftsByScope: cloudDraftsByScope,
    setDraftForScope: setCloudDraftForScope,
    retrySlotsRef: cloudRetrySlotsRef,
  }), [cloudDraftsByScope, setCloudDraftForScope, cloudRetrySlotsRef])

  const pruneCloudSessionStore = useCallback((allowedScopes: ReadonlySet<string>): void => {
    if (sharedCloudSessionStore !== undefined) {
      sharedCloudSessionStore.prune(allowedScopes)
      return
    }
    const nextAllowed = new Set(allowedScopes)
    localAllowedCloudScopesRef.current = nextAllowed
    setLocalCloudDraftsByScope((prev) => {
      let changed = false
      const next: Record<string, CloudProjectDraftState> = {}
      for (const [key, value] of Object.entries(prev)) {
        if (nextAllowed.has(key)) {
          next[key] = value
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    const slots = localCloudRetrySlotsRef.current
    for (const [slotKey, entry] of Object.entries(slots)) {
      if (!nextAllowed.has(entry.scopeKey)) {
        Reflect.deleteProperty(slots, slotKey)
      }
    }
  }, [sharedCloudSessionStore])

  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [revisionConflict, setRevisionConflict] = useState(false)

  const reconcileCloudSelection = useCallback((
    res: CloudJoinedProjectsResult,
    fallbackError?: string,
  ): void => {
    const prevCode = selectedCloudProjectCodeRef.current
    if (res.enrolled && res.projects.length > 0) {
      if (prevCode !== null) {
        if (!res.projects.some(p => p.projectCode === prevCode)) {
          const fallbackCode = workspacesLengthRef.current === 0 ? (res.projects[0]?.projectCode ?? null) : null
          setSelectedCloudProjectCode(fallbackCode)
          if (fallbackError !== undefined && fallbackCode === null) {
            setErrorBanner(tRef.current('error.generic', { message: fallbackError }))
          }
        }
      } else if (initialCloudProjectCode === undefined && workspacesLengthRef.current === 0) {
        setSelectedCloudProjectCode(res.projects[0]?.projectCode ?? null)
      }
    } else {
      const wasInCloud = prevCode !== null
      setSelectedCloudProjectCode(null)
      if (wasInCloud && fallbackError !== undefined) {
        setErrorBanner(tRef.current('error.generic', { message: fallbackError }))
      }
    }
  }, [initialCloudProjectCode])

  const refreshCloudDiscovery = useCallback(async (options?: {
    readonly silent?: boolean
    readonly fallbackError?: string
  }): Promise<CloudJoinedProjectsResult | null> => {
    if (cloudDiscoveryStore !== undefined) {
      const wasInCloud = selectedCloudProjectCodeRef.current !== null
      const res = await cloudDiscoveryStore.refresh(options)
      if (!workbenchMountedRef.current) return null
      if (res !== null) {
        reconcileCloudSelection(res, options?.fallbackError)
      } else {
        const snap = cloudDiscoveryStore.observable.getSnapshot()
        if (snap.error !== null && snap.error.isAuthOrDisconnect && wasInCloud) {
          setSelectedCloudProjectCode(null)
          if (!options?.silent) {
            setErrorBanner(tRef.current('error.generic', { message: snap.error.message }))
          }
        }
      }
      return res
    }
    const cloudOps = ops.cloud
    if (cloudOps === undefined) return null
    const controller = new AbortController()
    cloudDiscoveryControllerRef.current?.abort()
    cloudDiscoveryControllerRef.current = controller
    const seq = ++cloudDiscoverySeqRef.current
    try {
      const res = await cloudOps.listJoinedProjects(controller.signal)
      if (!workbenchMountedRef.current || controller.signal.aborted || cloudDiscoverySeqRef.current !== seq) {
        return null
      }
      const allowedScopes = new Set<string>(
        res.enrolled
          ? res.projects.map(p => buildCloudProjectScopeKey(p.tenantId, res.memberId, p.projectCode))
          : [],
      )
      pruneCloudSessionStore(allowedScopes)
      setLocalCloudDiscovery(res)
      reconcileCloudSelection(res, options?.fallbackError)
      return res
    } catch (error: unknown) {
      if (!workbenchMountedRef.current || controller.signal.aborted || cloudDiscoverySeqRef.current !== seq) {
        return null
      }
      if (isCloudAuthOrDisconnectError(error) && cloudDiscoveryRef.current?.enrolled) {
        pruneCloudSessionStore(new Set())
        setLocalCloudDiscovery({ enrolled: false, organizationName: null, memberId: null, projects: [] })
        const wasInCloud = selectedCloudProjectCodeRef.current !== null
        setSelectedCloudProjectCode(null)
        if (!options?.silent && wasInCloud) {
          const message = error instanceof Error ? error.message : String(error)
          setErrorBanner(tRef.current('error.generic', { message }))
        }
      }
      return null
    } finally {
      if (cloudDiscoveryControllerRef.current === controller) {
        cloudDiscoveryControllerRef.current = null
      }
    }
  }, [cloudDiscoveryStore, ops.cloud, pruneCloudSessionStore, reconcileCloudSelection])

  useEffect(() => {
    if (cloudDiscoveryStore !== undefined || ops.cloud === undefined) return
    void refreshCloudDiscovery({ silent: true })
  }, [cloudDiscoveryStore, ops.cloud, refreshCloudDiscovery])

  useEffect(() => {
    if (cloudDiscoveryStore === undefined || externalDiscoverySnapshot.discovery === null) return
    reconcileCloudSelection(
      externalDiscoverySnapshot.discovery,
      externalDiscoverySnapshot.error?.isAuthOrDisconnect ? externalDiscoverySnapshot.error.message : undefined,
    )
  }, [cloudDiscoveryStore, externalDiscoverySnapshot, reconcileCloudSelection])

  useEffect(() => {
    if (
      initialCloudProjectCode === undefined
      && workspaces.length === 0
      && selectedCloudProjectCode === null
      && joinedCloudProjects.length > 0
    ) {
      setSelectedCloudProjectCode(joinedCloudProjects[0]?.projectCode ?? null)
    }
  }, [initialCloudProjectCode, workspaces.length, selectedCloudProjectCode, joinedCloudProjects])

  const handleCloudReload = useCallback(async () => {
    const beforeKey = activeCloudScopeKeyRef.current
    const res = await refreshCloudDiscovery({ silent: false })
    if (!workbenchMountedRef.current) return
    if (activeCloudScopeKeyRef.current === beforeKey && beforeKey !== null && res?.enrolled !== false) {
      setCloudReloadNonce(n => n + 1)
    }
  }, [refreshCloudDiscovery])

  const handleCloudAuthOrTenantDrift = useCallback((code: string, message: string) => {
    const viewingOrigin = workbenchMountedRef.current && selectedCloudProjectCodeRef.current === code
    void refreshCloudDiscovery({
      silent: !viewingOrigin,
      ...(viewingOrigin ? { fallbackError: message } : {}),
    })
  }, [refreshCloudDiscovery])

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(() => (
    initialLocalWorkspaceId !== undefined && workspaces.some(item => item.workspaceId === initialLocalWorkspaceId)
      ? initialLocalWorkspaceId
      : (workspaces[0]?.workspaceId ?? '')
  ))
  const activeWorkspaceRef = useRef<string>(selectedWorkspaceId)
  activeWorkspaceRef.current = selectedWorkspaceId
  const loadSeqRef = useRef<number>(0)

  const [overview, setOverview] = useState<ProjectWorkspaceOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [activeView, setActiveView] = useState<ProjectSpaceView>('plan')
  const [planLayout, setPlanLayout] = useState<'table' | 'kanban'>('table')
  const [audience, setAudience] = useState<'local-owner' | 'shared'>('local-owner')
  const [railOpen, setRailOpen] = useState(true)
  const [railTab, setRailTab] = useState<ConfigRailTab>('instructions')
  const [composerGrantsOpen, setComposerGrantsOpen] = useState(false)
  const emptyGrants = useMemo(() => [] as const, [])
  const grantClockNow = useGrantClock(
    overview?.activeGrants ?? emptyGrants,
    activeView === 'tasks' || composerGrantsOpen,
  )

  // Persistent composer state stays mounted across all four views AND is
  // strictly partitioned by WorkspaceId so workspace switches never leak drafts
  // or target sessions across projects.
  const [composerByWorkspace, setComposerByWorkspace] = useState<Record<string, WorkspaceComposerState>>({})
  const currentComposer = composerByWorkspace[selectedWorkspaceId] ?? EMPTY_COMPOSER_STATE
  const [sending, setSending] = useState(false)

  const updateCurrentComposer = useCallback((
    workspaceId: string,
    updater: (prev: WorkspaceComposerState) => WorkspaceComposerState,
  ) => {
    setComposerByWorkspace(prev => ({
      ...prev,
      [workspaceId]: updater(prev[workspaceId] ?? EMPTY_COMPOSER_STATE),
    }))
  }, [])

  // Plan card form & export state (cleared on workspace switch).
  const [newCardTitle, setNewCardTitle] = useState('')
  const [newCardDescription, setNewCardDescription] = useState('')
  const [newCardStatus, setNewCardStatus] = useState<ProjectPlanStatus>('todo')
  const [newCardPriority, setNewCardPriority] = useState<ProjectPlanPriority>('medium')
  const [newCardPrivate, setNewCardPrivate] = useState(false)
  const [exportStatusBanner, setExportStatusBanner] = useState<'exported' | 'reconciled' | 'conflict' | null>(null)

  // Assets library selector state.
  const [selectedLibraryToAdd, setSelectedLibraryToAdd] = useState('')

  // Tasks expiring confined scoped grant form state.
  const [grantScope, setGrantScope] = useState<'workspace' | 'task'>('workspace')
  const [grantSessionId, setGrantSessionId] = useState('')
  const [grantCapFs, setGrantCapFs] = useState(true)
  const [grantCapCmd, setGrantCapCmd] = useState(false)
  const [grantTtlMinutes, setGrantTtlMinutes] = useState('15')

  // Error and revision-conflict notices live above so cloud discovery can surface disconnect notices cleanly.

  const resetTransientWorkspaceState = useCallback(() => {
    setNewCardTitle('')
    setNewCardDescription('')
    setNewCardStatus('todo')
    setNewCardPriority('medium')
    setNewCardPrivate(false)
    setExportStatusBanner(null)
    setSelectedLibraryToAdd('')
    setGrantScope('workspace')
    setGrantSessionId('')
    setComposerGrantsOpen(false)
    setErrorBanner(null)
    setRevisionConflict(false)
  }, [])

  useEffect(() => {
    if (workspaces.length === 0) {
      setSelectedWorkspaceId('')
      setOverview(null)
      resetTransientWorkspaceState()
      return
    }
    if (!workspaces.some(item => item.workspaceId === selectedWorkspaceId)) {
      const firstWs = workspaces[0] as WorkspaceView
      resetTransientWorkspaceState()
      setOverview(null)
      setSelectedWorkspaceId(firstWs.workspaceId)
    }
  }, [workspaces, selectedWorkspaceId, resetTransientWorkspaceState])

  const loadOverview = useCallback(async (workspaceId: string, signal?: AbortSignal) => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setErrorBanner(null)
    setRevisionConflict(false)
    try {
      const next = await ops.getOverview(workspaceId, signal)
      // Reject stale async results if the user switched workspaces or triggered a newer reload.
      if (signal?.aborted || activeWorkspaceRef.current !== workspaceId || loadSeqRef.current !== seq) {
        return
      }
      setOverview(next)
      const ownedIds = new Set<string>(next.sessions.map(item => String(item.sessionId)))
      updateCurrentComposer(workspaceId, prev => (
        prev.targetSessionId.length > 0 && !ownedIds.has(prev.targetSessionId)
          ? { ...prev, targetSessionId: '' }
          : prev
      ))
      setGrantSessionId(prev => (prev.length > 0 && !ownedIds.has(prev) ? '' : prev))
    } catch (error: unknown) {
      if (signal?.aborted || activeWorkspaceRef.current !== workspaceId || loadSeqRef.current !== seq) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      if (!signal?.aborted && activeWorkspaceRef.current === workspaceId && loadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [ops, t, updateCurrentComposer])

  useEffect(() => {
    if (selectedWorkspaceId.length === 0 || selectedCloudProjectCode !== null) return
    const controller = new AbortController()
    void loadOverview(selectedWorkspaceId, controller.signal)
    return () => { controller.abort() }
  }, [selectedWorkspaceId, selectedCloudProjectCode, loadOverview])

  const handleError = useCallback((workspaceId: string, error: unknown) => {
    if (activeWorkspaceRef.current !== workspaceId) return
    if (error instanceof ProjectWorkbenchRpcError && error.projectCode === 'REVISION_CONFLICT') {
      setRevisionConflict(true)
      setErrorBanner(null)
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    setErrorBanner(t('error.generic', { message }))
  }, [t])

  const insertMention = useCallback((kind: ProjectMentionKind, target: string) => {
    const wsId = activeWorkspaceRef.current
    const token = formatLocalizedMentionToken(kind, target, locale)
    updateCurrentComposer(wsId, prev => ({
      ...prev,
      draft: prev.draft.trim().length === 0 ? `${token} ` : `${prev.draft.trimEnd()} ${token} `,
    }))
  }, [locale, updateCurrentComposer])

  const handleAddFolder = async () => {
    const originWs = activeWorkspaceRef.current
    setErrorBanner(null)
    try {
      const createdId = await onAddLocalFolder()
      if (!workbenchMountedRef.current) return
      if (createdId !== null) {
        onSelectLocalWorkspace?.(createdId)
        if (initialCloudProjectCode !== undefined && onSelectSidebarPanel?.(PROJECT_SPACE_BASE_PANEL_ID)) {
          return
        }
        setSelectedCloudProjectCode(null)
        resetTransientWorkspaceState()
        setOverview(null)
        setSelectedWorkspaceId(createdId)
      }
    } catch (error: unknown) {
      if (!workbenchMountedRef.current) return
      handleError(originWs, error)
    }
  }

  const runWorkspaceOp = async (
    cur: ProjectWorkspaceOverview,
    work: (wsId: string) => Promise<{ readonly reload: boolean; readonly onCommit?: () => void }>,
  ): Promise<boolean> => {
    const wsId = cur.bundle.workspaceId
    setBusy(true)
    setErrorBanner(null)
    setRevisionConflict(false)
    try {
      const outcome = await work(wsId)
      if (activeWorkspaceRef.current !== wsId) return false
      outcome.onCommit?.()
      if (outcome.reload) await loadOverview(wsId)
      return true
    } catch (error: unknown) {
      handleError(wsId, error)
      return false
    } finally {
      if (activeWorkspaceRef.current === wsId) setBusy(false)
    }
  }

  const handleSaveBundle = (
    cur: ProjectWorkspaceOverview,
    patch: {
      readonly instructions?: string
      readonly knowledgeLibraryIds?: readonly string[]
      readonly standingTeamId?: string | null
      readonly skillNames?: readonly string[]
      readonly credentialRefs?: readonly {
        readonly kind: 'ref' | 'key'
        readonly identifier: string
        readonly label?: string
        readonly confirmLocalUser?: boolean
      }[]
      readonly planExportEnabled?: boolean
    },
  ): Promise<boolean> => runWorkspaceOp(cur, async (wsId) => {
    await ops.updateBundle({
      workspaceId: wsId,
      expectedRevision: cur.bundle.revision,
      ...patch,
    })
    return { reload: true }
  })

  const handleConfirmCredential = (
    cur: ProjectWorkspaceOverview,
    input: {
      readonly kind: 'ref' | 'key'
      readonly identifier: string
      readonly label?: string
    },
  ): Promise<boolean> => runWorkspaceOp(cur, async (wsId) => {
    await ops.confirmCredentialBinding({
      workspaceId: wsId,
      ...input,
    })
    return { reload: false }
  })

  const handleCreateCard = (cur: ProjectWorkspaceOverview) => runWorkspaceOp(cur, async (wsId) => {
    await ops.createPlanCard({
      workspaceId: wsId,
      expectedRevision: cur.plan.boardRevision,
      title: newCardTitle.trim(),
      description: newCardDescription.trim(),
      status: newCardStatus,
      priority: newCardPriority,
      isPrivate: newCardPrivate,
    })
    return {
      reload: true,
      onCommit: () => {
        setNewCardTitle('')
        setNewCardDescription('')
        setNewCardPrivate(false)
      },
    }
  })

  const handleMoveCard = (cur: ProjectWorkspaceOverview, card: ProjectPlanCard, status: ProjectPlanStatus) => {
    if (card.status === status) return Promise.resolve(false)
    return runWorkspaceOp(cur, async (wsId) => {
      await ops.movePlanCard({
        workspaceId: wsId,
        cardId: card.cardId,
        expectedRevision: cur.plan.boardRevision,
        status,
      })
      return { reload: true }
    })
  }

  const handleToggleCardPrivacy = (cur: ProjectWorkspaceOverview, card: ProjectPlanCard) =>
    runWorkspaceOp(cur, async (wsId) => {
      await ops.updatePlanCard({
        workspaceId: wsId,
        cardId: card.cardId,
        expectedRevision: card.revision,
        isPrivate: !card.isPrivate,
      })
      return { reload: true }
    })

  const handleDeleteCard = (cur: ProjectWorkspaceOverview, card: ProjectPlanCard) =>
    runWorkspaceOp(cur, async (wsId) => {
      await ops.deletePlanCard({
        workspaceId: wsId,
        cardId: card.cardId,
        expectedRevision: cur.plan.boardRevision,
      })
      return { reload: true }
    })

  const handleExportMarkdown = (cur: ProjectWorkspaceOverview, mode: 'safe' | 'reconcile' | 'overwrite') =>
    runWorkspaceOp(cur, async (wsId) => {
      const result = await ops.exportPlanMarkdown({ workspaceId: wsId, mode })
      if (result.status === 'external-edit-detected') {
        return { reload: false, onCommit: () => { setExportStatusBanner('conflict') } }
      }
      const nextStatus = result.status
      return { reload: true, onCommit: () => { setExportStatusBanner(nextStatus) } }
    })

  const handleBindLibrary = async (cur: ProjectWorkspaceOverview) => {
    const ok = await handleSaveBundle(cur, {
      knowledgeLibraryIds: [...cur.bundle.knowledgeLibraryIds, selectedLibraryToAdd],
    })
    if (ok) setSelectedLibraryToAdd('')
  }

  const handleMoveLibrary = (cur: ProjectWorkspaceOverview, index: number, delta: -1 | 1) => {
    const next = [...cur.bundle.knowledgeLibraryIds]
    const [moved] = next.splice(index, 1)
    next.splice(index + delta, 0, moved as string)
    return handleSaveBundle(cur, { knowledgeLibraryIds: next })
  }

  const handleDetachLibrary = (cur: ProjectWorkspaceOverview, libraryId: string) =>
    handleSaveBundle(cur, {
      knowledgeLibraryIds: cur.bundle.knowledgeLibraryIds.filter(id => id !== libraryId),
    })

  const issueConfinedGrant = (
    cur: ProjectWorkspaceOverview,
    input: {
      readonly scope: 'task' | 'workspace'
      readonly sessionId?: string
      readonly capabilities: readonly ('filesystem' | 'command')[]
      readonly ttlMs: number
    },
  ) => runWorkspaceOp(cur, async (wsId) => {
    await ops.grantScopedPermission({
      scope: input.scope,
      workspaceId: wsId,
      ...input.sessionId === undefined ? {} : { sessionId: input.sessionId },
      mode: 'workspace-write',
      capabilities: input.capabilities,
      ttlMs: input.ttlMs,
    })
    return { reload: true }
  })

  const handleGrantPermission = async (cur: ProjectWorkspaceOverview) => {
    const capabilities: ('filesystem' | 'command')[] = []
    if (grantCapFs) capabilities.push('filesystem')
    if (grantCapCmd) capabilities.push('command')
    const minutes = Number(grantTtlMinutes)
    if (!Number.isFinite(minutes) || minutes <= 0) return
    await issueConfinedGrant(cur, {
      scope: grantScope,
      ...grantScope === 'task' ? { sessionId: grantSessionId } : {},
      capabilities,
      ttlMs: Math.round(minutes * 60_000),
    })
  }

  const handleRevokeGrant = (cur: ProjectWorkspaceOverview, grantId: string) =>
    runWorkspaceOp(cur, async () => {
      await ops.revokeScopedPermission(grantId)
      return { reload: true }
    })

  const handleEnterCollaboration = (cur: ProjectWorkspaceOverview, sessionId: string) => {
    const transitionOp = ops.transitionSessionToCollaboration
    if (transitionOp === undefined) return Promise.resolve(false)
    return runWorkspaceOp(cur, async (wsId) => {
      await transitionOp({
        workspaceId: wsId,
        sessionId,
        targetMode: 'collaborative',
        reason: 'User transitioned private local session into collaboration',
      })
      return { reload: true }
    })
  }

  const handleSubmitComposer = async (cur: ProjectWorkspaceOverview) => {
    const wsId = cur.bundle.workspaceId
    const promptToSend = currentComposer.draft
    const sessionTarget = currentComposer.targetSessionId
    const isPrivateTask = audience === 'shared' ? false : currentComposer.isPrivate
    setSending(true)
    setErrorBanner(null)
    try {
      const result = await ops.submitComposer({
        workspaceId: wsId,
        ...sessionTarget.length > 0 ? { sessionId: sessionTarget } : { isPrivate: isPrivateTask },
        prompt: promptToSend,
      })
      if (activeWorkspaceRef.current !== wsId) return
      if (!result.dispatched) {
        setErrorBanner(t('composer.notDispatched'))
        return
      }
      updateCurrentComposer(wsId, prev => ({
        ...prev,
        draft: '',
        lastSubmittedSessionId: result.sessionId,
      }))
      await loadOverview(wsId)
    } catch (error: unknown) {
      handleError(wsId, error)
    } finally {
      if (activeWorkspaceRef.current === wsId) setSending(false)
    }
  }

  const visibleActivity = overview === null
    ? []
    : audience === 'shared' ? overview.sharedActivity : overview.activity
  const visiblePlan = overview === null
    ? null
    : audience === 'shared' ? overview.sharedPlan : overview.plan
  const visibleSessions = overview === null
    ? []
    : audience === 'shared' ? overview.sharedSessions : overview.sessions

  const unboundLibraries = overview === null
    ? []
    : overview.availableLibraries.filter(lib => !overview.bundle.knowledgeLibraryIds.includes(lib.id))

  const navItems: readonly { readonly id: ProjectSpaceView; readonly label: string }[] = [
    { id: 'activity', label: t('nav.activity') },
    { id: 'plan', label: t('nav.plan') },
    { id: 'tasks', label: t('nav.tasks') },
    { id: 'assets', label: t('nav.assets') },
  ]

  return (
    <div className={css.root} data-testid="project-workbench">
      <header className={css.header} data-window-drag>
        <div className={css.headerLeft}>
          <select
            className={css.workspaceSelect}
            aria-label={t('workspaceLabel')}
            value={selectedCloudProjectCode !== null ? `cloud:${selectedCloudProjectCode}` : selectedWorkspaceId}
            onChange={(event) => {
              const nextVal = event.target.value
              if (nextVal.startsWith('cloud:')) {
                const code = nextVal.slice('cloud:'.length)
                setErrorBanner(null)
                if (onSelectSidebarPanel?.(cloudProjectPanelId(code))) {
                  return
                }
                setSelectedCloudProjectCode(code)
                return
              }
              onSelectLocalWorkspace?.(nextVal)
              if (initialCloudProjectCode !== undefined && onSelectSidebarPanel?.(PROJECT_SPACE_BASE_PANEL_ID)) {
                return
              }
              setSelectedCloudProjectCode(null)
              if (nextVal === selectedWorkspaceId) return
              resetTransientWorkspaceState()
              setOverview(null)
              setSending(false)
              setBusy(false)
              setSelectedWorkspaceId(nextVal)
            }}
          >
            {joinedCloudProjects.length > 0 ? (
              <>
                <optgroup label={t('cloud.groupCloudProjects')}>
                  {joinedCloudProjects.map(proj => (
                    <option key={`cloud:${proj.tenantId}:${proj.projectCode}`} value={`cloud:${proj.projectCode}`}>
                      {proj.organizationName} / {proj.projectCode}
                    </option>
                  ))}
                </optgroup>
                {workspaces.length > 0 && (
                  <optgroup label={t('cloud.groupLocalFolders')}>
                    {workspaces.map(ws => (
                      <option key={ws.workspaceId} value={ws.workspaceId}>{ws.title}</option>
                    ))}
                  </optgroup>
                )}
              </>
            ) : (
              workspaces.map(ws => (
                <option key={ws.workspaceId} value={ws.workspaceId}>{ws.title}</option>
              ))
            )}
          </select>
          <button
            type="button"
            className={css.btn}
            onClick={() => { void handleAddFolder() }}
          >
            {t('addFolder')}
          </button>
          <span className={css.offlineBadge}>{isCloudMode ? t('cloud.badge') : t('offlineBadge')}</span>
        </div>
        <div className={css.headerRight}>
          {isCloudMode ? (
            <button
              type="button"
              className={css.btn}
              data-testid="cloud-project-reload"
              onClick={() => { void handleCloudReload() }}
            >
              {t('reload')}
            </button>
          ) : selectedWorkspaceId.length > 0 && (
            <button
              type="button"
              className={css.btn}
              disabled={loading}
              onClick={() => { void loadOverview(selectedWorkspaceId) }}
            >
              {t('reload')}
            </button>
          )}
          <button
            type="button"
            className={css.btn}
            aria-expanded={railOpen}
            aria-controls="project-config-rail"
            data-testid="toggle-config-rail"
            onClick={() => { setRailOpen(open => !open) }}
          >
            {railOpen ? t('closeConfigRail') : t('toggleConfigRail')}
          </button>
        </div>
      </header>

      {isCloudMode ? (
        <>
          <nav className={css.navBar} role="tablist" aria-label={t('panelTitle')}>
            {navItems.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={activeView === item.id}
                className={clsx(css.navTab, activeView === item.id && css.navTabActive)}
                onClick={() => { setActiveView(item.id) }}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <CloudProjectPanel
            projectCode={selectedCloudProjectCode}
            tenantId={activeCloudSummary?.tenantId}
            memberId={cloudDiscovery?.memberId ?? undefined}
            joinedProjects={joinedCloudProjects}
            localWorkspaces={workspaces}
            activeView={activeView}
            railOpen={railOpen}
            reloadNonce={cloudReloadNonce}
            sessionStore={cloudSessionStore}
            onAuthOrTenantDrift={handleCloudAuthOrTenantDrift}
            onRequestReload={handleCloudReload}
            t={t}
            ops={ops}
            cloudOps={ops.cloud}
            onOpenSession={onOpenSession}
            onPickDownloadDir={onPickDownloadDir}
            showOverlayToast={showOverlayToast}
            activeAssignmentPollMs={activeAssignmentPollMs}
            projectSyncFreshnessMs={projectSyncFreshnessMs}
          />
        </>
      ) : workspaces.length === 0 ? (
        <div className={css.emptyState}>
          {errorBanner !== null && (
            <div className={css.noticeError} role="alert">
              <span>{errorBanner}</span>
            </div>
          )}
          <h2 className={css.sectionTitle}>{t('noWorkspacesTitle')}</h2>
          <p className={css.muted}>{t('noWorkspacesBody')}</p>
          <button
            type="button"
            className={clsx(css.btn, css.btnPrimary)}
            onClick={() => { void handleAddFolder() }}
          >
            {t('addFolder')}
          </button>
        </div>
      ) : (
        <>
          <nav className={css.navBar} role="tablist" aria-label={t('panelTitle')}>
            {navItems.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={activeView === item.id}
                className={clsx(css.navTab, activeView === item.id && css.navTabActive)}
                onClick={() => { setActiveView(item.id) }}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className={css.body}>
            <main className={css.mainPane}>
              {revisionConflict && (
                <div className={css.noticeWarn} role="alert" data-testid="project-revision-conflict">
                  <span>{t('plan.revisionConflict')}</span>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => { void loadOverview(selectedWorkspaceId) }}
                  >
                    {t('reload')}
                  </button>
                </div>
              )}

              {errorBanner !== null && (
                <div className={css.noticeError} role="alert">
                  <span>{errorBanner}</span>
                </div>
              )}

              {loading && overview === null ? (
                <div className={css.muted}>{t('loading')}</div>
              ) : overview !== null && (
                <>
                  {activeView === 'activity' && (
                    <section className={css.section} data-testid="project-view-activity">
                      <div className={css.sectionHeader}>
                        <h3 className={css.sectionTitle}>{t('nav.activity')}</h3>
                        <div className={css.row}>
                          <button
                            type="button"
                            className={clsx(css.btn, audience === 'local-owner' && css.btnPrimary)}
                            onClick={() => { setAudience('local-owner') }}
                          >
                            {t('audience.local')}
                          </button>
                          <button
                            type="button"
                            className={clsx(css.btn, audience === 'shared' && css.btnPrimary)}
                            onClick={() => { setAudience('shared') }}
                          >
                            {t('audience.shared')}
                          </button>
                        </div>
                      </div>
                      {audience === 'shared' && (
                        <div className={css.muted}>{t('audience.sharedNotice')}</div>
                      )}
                      {visibleActivity.length === 0 ? (
                        <div className={css.muted}>{t('activity.empty')}</div>
                      ) : (
                        <div className={css.list}>
                          {visibleActivity.map(entry => (
                            <div key={entry.activityId} className={css.listItem}>
                              <div>
                                <div>{entry.summary}</div>
                                <div className={css.muted}>{new Date(entry.createdAt).toLocaleString()}</div>
                              </div>
                              <div className={css.row}>
                                <span className={css.badge}>{entry.kind}</span>
                                {entry.isPrivate && (
                                  <span className={clsx(css.badge, css.badgePrivate)}>
                                    {t('activity.privateBadge')}
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {activeView === 'plan' && visiblePlan !== null && (
                    <section className={css.section} data-testid="project-view-plan">
                      <div className={css.sectionHeader}>
                        <div className={css.row}>
                          <h3 className={css.sectionTitle}>{t('nav.plan')}</h3>
                          <button
                            type="button"
                            className={clsx(css.btn, planLayout === 'table' && css.btnPrimary)}
                            onClick={() => { setPlanLayout('table') }}
                          >
                            {t('plan.viewTable')}
                          </button>
                          <button
                            type="button"
                            className={clsx(css.btn, planLayout === 'kanban' && css.btnPrimary)}
                            onClick={() => { setPlanLayout('kanban') }}
                          >
                            {t('plan.viewKanban')}
                          </button>
                        </div>
                        <div className={css.row}>
                          <button
                            type="button"
                            className={clsx(css.btn, audience === 'local-owner' && css.btnPrimary)}
                            onClick={() => { setAudience('local-owner') }}
                          >
                            {t('audience.local')}
                          </button>
                          <button
                            type="button"
                            className={clsx(css.btn, audience === 'shared' && css.btnPrimary)}
                            onClick={() => { setAudience('shared') }}
                          >
                            {t('audience.shared')}
                          </button>
                        </div>
                      </div>

                      {audience === 'shared' && (
                        <div className={css.muted}>{t('audience.sharedNotice')}</div>
                      )}

                      <div className={css.row}>
                        <label className={css.checkboxLabel}>
                          <input
                            type="checkbox"
                            checked={overview.bundle.planExportEnabled}
                            disabled={busy}
                            onChange={(event) => {
                              setExportStatusBanner(null)
                              void handleSaveBundle(overview, { planExportEnabled: event.target.checked })
                            }}
                          />
                          <span>{t('plan.exportToggle')}</span>
                        </label>
                        {overview.bundle.planExportEnabled && (
                          <button
                            type="button"
                            className={css.btn}
                            disabled={busy}
                            onClick={() => { void handleExportMarkdown(overview, 'safe') }}
                          >
                            {t('plan.exportRun')}
                          </button>
                        )}
                      </div>

                      {exportStatusBanner === 'exported' && (
                        <div className={css.noticeSuccess} role="status">{t('plan.exportWritten')}</div>
                      )}
                      {exportStatusBanner === 'reconciled' && (
                        <div className={css.noticeSuccess} role="status">{t('plan.exportReconciled')}</div>
                      )}
                      {exportStatusBanner === 'conflict' && (
                        <div className={css.noticeWarn} role="alert" data-testid="project-export-conflict">
                          <span>{t('plan.exportConflict')}</span>
                          <div className={css.row}>
                            <button
                              type="button"
                              className={clsx(css.btn, css.btnPrimary)}
                              disabled={busy}
                              onClick={() => { void handleExportMarkdown(overview, 'reconcile') }}
                            >
                              {t('plan.exportReconcile')}
                            </button>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={busy}
                              onClick={() => { void handleExportMarkdown(overview, 'overwrite') }}
                            >
                              {t('plan.exportOverwrite')}
                            </button>
                          </div>
                        </div>
                      )}

                      <div className={css.row}>
                        <input
                          type="text"
                          className={css.input}
                          style={{ flex: '1 1 200px' }}
                          value={newCardTitle}
                          placeholder={t('plan.newCardTitle')}
                          onChange={(event) => { setNewCardTitle(event.target.value) }}
                        />
                        <input
                          type="text"
                          className={css.input}
                          style={{ flex: '1 1 180px' }}
                          value={newCardDescription}
                          placeholder={t('plan.newCardDesc')}
                          onChange={(event) => { setNewCardDescription(event.target.value) }}
                        />
                        <select
                          className={css.select}
                          style={{ width: 'auto' }}
                          value={newCardStatus}
                          aria-label={t('plan.colStatus')}
                          onChange={(event) => { setNewCardStatus(event.target.value as ProjectPlanStatus) }}
                        >
                          {PLAN_STATUSES.map(status => (
                            <option key={status} value={status}>{t(statusKey(status))}</option>
                          ))}
                        </select>
                        <select
                          className={css.select}
                          style={{ width: 'auto' }}
                          value={newCardPriority}
                          aria-label={t('plan.colPriority')}
                          onChange={(event) => { setNewCardPriority(event.target.value as ProjectPlanPriority) }}
                        >
                          {PLAN_PRIORITIES.map(priority => (
                            <option key={priority} value={priority}>{t(priorityKey(priority))}</option>
                          ))}
                        </select>
                        <label className={css.checkboxLabel}>
                          <input
                            type="checkbox"
                            checked={newCardPrivate}
                            onChange={(event) => { setNewCardPrivate(event.target.checked) }}
                          />
                          <span>{t('plan.privateToggle')}</span>
                        </label>
                        <button
                          type="button"
                          className={clsx(css.btn, css.btnPrimary)}
                          disabled={busy || newCardTitle.trim().length === 0}
                          onClick={() => { void handleCreateCard(overview) }}
                        >
                          {t('plan.addCard')}
                        </button>
                      </div>

                      {visiblePlan.cards.length === 0 ? (
                        <div className={css.muted}>{t('plan.empty')}</div>
                      ) : planLayout === 'table' ? (
                        <div className={css.tableWrap}>
                          <table className={css.table} data-testid="project-plan-table">
                            <thead>
                              <tr>
                                <th>{t('plan.colTitle')}</th>
                                <th>{t('plan.colStatus')}</th>
                                <th>{t('plan.colPriority')}</th>
                                <th>{t('plan.colVisibility')}</th>
                                <th>{t('plan.colActions')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {visiblePlan.cards.map(card => (
                                <tr key={card.cardId}>
                                  <td>
                                    <div>{card.title}</div>
                                    {card.description.length > 0 && (
                                      <div className={css.muted}>{card.description}</div>
                                    )}
                                  </td>
                                  <td>
                                    <select
                                      className={css.select}
                                      value={card.status}
                                      disabled={busy}
                                      aria-label={card.title}
                                      onChange={(event) => {
                                        void handleMoveCard(overview, card, event.target.value as ProjectPlanStatus)
                                      }}
                                    >
                                      {PLAN_STATUSES.map(status => (
                                        <option key={status} value={status}>{t(statusKey(status))}</option>
                                      ))}
                                    </select>
                                  </td>
                                  <td>{t(priorityKey(card.priority))}</td>
                                  <td>
                                    <span className={clsx(css.badge, card.isPrivate && css.badgePrivate)}>
                                      {card.isPrivate ? t('plan.visibilityLocal') : t('plan.visibilityShared')}
                                    </span>
                                  </td>
                                  <td>
                                    <div className={css.row}>
                                      <button
                                        type="button"
                                        className={css.btn}
                                        onClick={() => { insertMention('todo', card.cardId) }}
                                      >
                                        {t('plan.insertMention')}
                                      </button>
                                      <button
                                        type="button"
                                        className={css.btn}
                                        disabled={busy}
                                        onClick={() => { void handleToggleCardPrivacy(overview, card) }}
                                      >
                                        {t('plan.togglePrivacy')}
                                      </button>
                                      <button
                                        type="button"
                                        className={clsx(css.btn, css.btnDanger)}
                                        disabled={busy}
                                        onClick={() => { void handleDeleteCard(overview, card) }}
                                      >
                                        {t('plan.deleteCard')}
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className={css.kanbanGrid} data-testid="project-plan-kanban">
                          {PLAN_STATUSES.map((status) => {
                            const columnCards = visiblePlan.cards.filter(card => card.status === status)
                            return (
                              <div key={status} className={css.kanbanColumn} data-status={status}>
                                <div className={css.kanbanHeader}>
                                  <span>{t(statusKey(status))}</span>
                                  <span>{columnCards.length}</span>
                                </div>
                                {columnCards.map(card => (
                                  <div key={card.cardId} className={css.kanbanCard}>
                                    <div>{card.title}</div>
                                    {card.description.length > 0 && (
                                      <div className={css.muted}>{card.description}</div>
                                    )}
                                    <div className={css.row}>
                                      <span className={css.badge}>{t(priorityKey(card.priority))}</span>
                                      {card.isPrivate && (
                                        <span className={clsx(css.badge, css.badgePrivate)}>
                                          {t('plan.privateBadge')}
                                        </span>
                                      )}
                                    </div>
                                    <div className={css.row}>
                                      <select
                                        className={css.select}
                                        value={card.status}
                                        disabled={busy}
                                        aria-label={card.title}
                                        onChange={(event) => {
                                          void handleMoveCard(overview, card, event.target.value as ProjectPlanStatus)
                                        }}
                                      >
                                        {PLAN_STATUSES.map(nextStatus => (
                                          <option key={nextStatus} value={nextStatus}>
                                            {t(statusKey(nextStatus))}
                                          </option>
                                        ))}
                                      </select>
                                      <button
                                        type="button"
                                        className={css.btn}
                                        onClick={() => { insertMention('todo', card.cardId) }}
                                      >
                                        {t('plan.insertMention')}
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>
                  )}

                  {activeView === 'tasks' && (
                    <>
                      <section className={css.section} data-testid="project-view-tasks">
                        <div className={css.sectionHeader}>
                          <h3 className={css.sectionTitle}>{t('tasks.sessionsHeading')}</h3>
                          <div className={css.row}>
                            <button
                              type="button"
                              className={clsx(css.btn, audience === 'local-owner' && css.btnPrimary)}
                              onClick={() => { setAudience('local-owner') }}
                            >
                              {t('audience.local')}
                            </button>
                            <button
                              type="button"
                              className={clsx(css.btn, audience === 'shared' && css.btnPrimary)}
                              onClick={() => { setAudience('shared') }}
                            >
                              {t('audience.shared')}
                            </button>
                          </div>
                        </div>
                        {visibleSessions.length === 0 ? (
                          <div className={css.muted}>{t('tasks.sessionsEmpty')}</div>
                        ) : (
                          <div className={css.list}>
                            {visibleSessions.map((session) => {
                              const credStatus = overview.sessionCredentialStatuses?.[session.sessionId]
                              const isCollabRestricted = credStatus?.transitionedToCollaboration === true
                              return (
                                <div key={session.sessionId} className={css.listItem}>
                                  <div>
                                    <div>{session.title}</div>
                                    <div className={css.row}>
                                      <span className={css.badge}>
                                        {session.bundleRevision === null
                                          ? t('tasks.unboundBadge')
                                          : t('tasks.bundleRev', { rev: String(session.bundleRevision) })}
                                      </span>
                                      <span className={clsx(css.badge, session.isPrivate && css.badgePrivate)}>
                                        {session.isPrivate ? t('tasks.privateBadge') : t('tasks.sharedBadge')}
                                      </span>
                                      {isCollabRestricted && (
                                        <span
                                          className={clsx(css.badge, css.badgePrivate)}
                                          data-testid={`session-collab-restricted-${session.sessionId}`}
                                        >
                                          {t('tasks.collaborativeRestrictedBadge')}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                  <div className={css.row}>
                                    {audience === 'local-owner'
                                      && session.isPrivate
                                      && !isCollabRestricted
                                      && ops.transitionSessionToCollaboration !== undefined && (
                                      <button
                                        type="button"
                                        className={css.btn}
                                        data-testid={`session-enter-collaboration-${session.sessionId}`}
                                        disabled={busy}
                                        onClick={() => { void handleEnterCollaboration(overview, session.sessionId) }}
                                      >
                                        {t('tasks.enterCollaboration')}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className={css.btn}
                                      onClick={() => { onOpenSession(session.sessionId) }}
                                    >
                                      {t('tasks.openSession')}
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </section>

                      <section className={css.section} data-testid="project-scoped-grants">
                        <h3 className={css.sectionTitle}>{t('tasks.grantsHeading')}</h3>
                        <p className={css.muted}>{t('tasks.grantsSubtitle')}</p>
                        <div className={css.row}>
                          <select
                            className={css.select}
                            style={{ width: 'auto' }}
                            value={grantScope}
                            aria-label={t('tasks.grantScope')}
                            onChange={(event) => {
                              setGrantScope(event.target.value === 'task' ? 'task' : 'workspace')
                            }}
                          >
                            <option value="workspace">{t('tasks.grantScopeWorkspace')}</option>
                            <option value="task">{t('tasks.grantScopeTask')}</option>
                          </select>
                          {grantScope === 'task' && (
                            <select
                              className={css.select}
                              style={{ width: 'auto' }}
                              value={
                                audience === 'shared'
                                && grantSessionId.length > 0
                                && !visibleSessions.some(s => s.sessionId === grantSessionId)
                                  ? '__hidden_private__'
                                  : grantSessionId
                              }
                              aria-label={t('tasks.grantSession')}
                              onChange={(event) => { setGrantSessionId(event.target.value) }}
                            >
                              <option value="">{t('tasks.grantSession')}</option>
                              {audience === 'shared'
                                && grantSessionId.length > 0
                                && !visibleSessions.some(s => s.sessionId === grantSessionId) && (
                                <option value="__hidden_private__" disabled>{t('composer.hiddenPrivateTarget')}</option>
                              )}
                              {visibleSessions.map(session => (
                                <option key={session.sessionId} value={session.sessionId}>
                                  {session.title}
                                </option>
                              ))}
                            </select>
                          )}
                          <span className={css.badge}>{t('tasks.grantModeWrite')}</span>
                          <label className={css.checkboxLabel}>
                            <input
                              type="checkbox"
                              checked={grantCapFs}
                              onChange={(event) => { setGrantCapFs(event.target.checked) }}
                            />
                            <span>{t('tasks.grantCapFs')}</span>
                          </label>
                          <label className={css.checkboxLabel}>
                            <input
                              type="checkbox"
                              checked={grantCapCmd}
                              onChange={(event) => { setGrantCapCmd(event.target.checked) }}
                            />
                            <span>{t('tasks.grantCapCmd')}</span>
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={1440}
                            className={css.input}
                            style={{ width: '90px' }}
                            value={grantTtlMinutes}
                            aria-label={t('tasks.grantTtl')}
                            onChange={(event) => { setGrantTtlMinutes(event.target.value) }}
                          />
                          <button
                            type="button"
                            className={clsx(css.btn, css.btnPrimary)}
                            disabled={
                              busy
                              || (!grantCapFs && !grantCapCmd)
                              || (grantScope === 'task' && (grantSessionId.length === 0 || !visibleSessions.some(s => s.sessionId === grantSessionId)))
                            }
                            onClick={() => { void handleGrantPermission(overview) }}
                          >
                            {t('tasks.grantSubmit')}
                          </button>
                        </div>

                        {(() => {
                          const visibleSessionIds = new Set(visibleSessions.map(session => session.sessionId))
                          const visibleGrants = filterActiveVisibleGrants(overview.activeGrants, {
                            now: grantClockNow,
                            audience,
                            visibleSessionIds,
                          })
                          return visibleGrants.length === 0 ? (
                            <div className={css.muted}>{t('tasks.grantsEmpty')}</div>
                          ) : (
                            <div className={css.list}>
                              {visibleGrants.map((grant) => {
                                const grantSession = grant.sessionId === undefined
                                  ? undefined
                                  : visibleSessions.find(s => s.sessionId === grant.sessionId)
                                return (
                                  <div key={grant.grantId} className={css.listItem}>
                                    <div className={css.row}>
                                      <span className={css.badge}>
                                        {grant.scope === 'workspace' ? t('tasks.grantScopeWorkspace') : t('tasks.grantScopeTask')}
                                      </span>
                                      {grant.scope === 'task' && grant.sessionId !== undefined && (
                                        <span className={css.badge}>
                                          {grantSession?.title ?? grant.sessionId}
                                        </span>
                                      )}
                                      <span className={css.badge}>
                                        {t('tasks.grantModeWrite')}
                                      </span>
                                      <span className={css.muted}>
                                        {formatGrantCapabilities(grant.capabilities, t)}
                                      </span>
                                      <span className={css.muted}>
                                        {formatGrantExpiryLabel(grant.expiresAt, grantClockNow, locale, t)}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      className={clsx(css.btn, css.btnDanger)}
                                      disabled={busy}
                                      onClick={() => { void handleRevokeGrant(overview, grant.grantId) }}
                                    >
                                      {t('tasks.grantRevoke')}
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          )
                        })()}
                      </section>
                    </>
                  )}

                  {activeView === 'assets' && (
                    <>
                      <section className={css.section} data-testid="project-view-assets">
                        <h3 className={css.sectionTitle}>{t('assets.librariesHeading')}</h3>
                        <div className={css.row}>
                          <select
                            className={css.select}
                            style={{ flex: '1 1 220px' }}
                            value={selectedLibraryToAdd}
                            aria-label={t('assets.librariesHeading')}
                            onChange={(event) => { setSelectedLibraryToAdd(event.target.value) }}
                          >
                            <option value="">{t('assets.librarySelectPlaceholder')}</option>
                            {unboundLibraries.map(lib => (
                              <option key={lib.id} value={lib.id}>{lib.displayName}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className={clsx(css.btn, css.btnPrimary)}
                            disabled={busy || selectedLibraryToAdd.length === 0}
                            onClick={() => { void handleBindLibrary(overview) }}
                          >
                            {t('assets.libraryBind')}
                          </button>
                        </div>
                        {overview.bundle.knowledgeLibraryIds.length === 0 ? (
                          <div className={css.muted}>{t('assets.librariesEmpty')}</div>
                        ) : (
                          <div className={css.list}>
                            {overview.bundle.knowledgeLibraryIds.map((libraryId, index) => {
                              const lib = overview.availableLibraries.find(item => item.id === libraryId)
                              return (
                                <div key={libraryId} className={css.listItem}>
                                  <div className={css.row}>
                                    <span className={clsx(css.badge, index === 0 && css.badgePrimary)}>
                                      {index === 0
                                        ? t('assets.libraryPrimary')
                                        : t('assets.libraryOrder', { index: String(index + 1) })}
                                    </span>
                                    <span>{lib?.displayName ?? libraryId}</span>
                                  </div>
                                  <div className={css.row}>
                                    <button
                                      type="button"
                                      className={css.btn}
                                      disabled={busy || index === 0}
                                      onClick={() => { void handleMoveLibrary(overview, index, -1) }}
                                    >
                                      {t('assets.libraryMoveUp')}
                                    </button>
                                    <button
                                      type="button"
                                      className={css.btn}
                                      disabled={busy || index === overview.bundle.knowledgeLibraryIds.length - 1}
                                      onClick={() => { void handleMoveLibrary(overview, index, 1) }}
                                    >
                                      {t('assets.libraryMoveDown')}
                                    </button>
                                    <button
                                      type="button"
                                      className={css.btn}
                                      onClick={() => { insertMention('asset', `kb:${libraryId}`) }}
                                    >
                                      {t('assets.libraryMention')}
                                    </button>
                                    <button
                                      type="button"
                                      className={clsx(css.btn, css.btnDanger)}
                                      disabled={busy}
                                      onClick={() => { void handleDetachLibrary(overview, libraryId) }}
                                    >
                                      {t('assets.libraryDetach')}
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </section>

                      <section className={css.section}>
                        <h3 className={css.sectionTitle}>{t('assets.filesHeading')}</h3>
                        {overview.workspaceFiles.length === 0 ? (
                          <div className={css.muted}>{t('assets.filesEmpty')}</div>
                        ) : (
                          <div className={css.list}>
                            {overview.workspaceFiles.map(file => (
                              <div key={file.relativePath} className={css.listItem}>
                                <span>{file.relativePath}</span>
                                {file.kind === 'file' && (
                                  <button
                                    type="button"
                                    className={css.btn}
                                    onClick={() => { insertMention('asset', formatWorkspaceFileAssetTarget(file.relativePath)) }}
                                  >
                                    {t('assets.fileMention')}
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </section>
                    </>
                  )}
                </>
              )}
            </main>

            {railOpen && overview !== null && (
              <RightConfigRail
                key={selectedWorkspaceId}
                overview={overview}
                t={t}
                activeTab={railTab}
                busy={busy}
                onSelectTab={setRailTab}
                onSaveBundle={patch => handleSaveBundle(overview, patch)}
                onConfirmCredential={input => handleConfirmCredential(overview, input)}
                onInsertMention={insertMention}
              />
            )}
          </div>

          {overview !== null && (
            <PersistentComposer
              key={selectedWorkspaceId}
              overview={overview}
              audience={audience}
              locale={locale}
              t={t}
              now={grantClockNow}
              grantsOpen={composerGrantsOpen}
              onGrantsOpenChange={setComposerGrantsOpen}
              draft={currentComposer.draft}
              isPrivate={currentComposer.isPrivate}
              targetSessionId={currentComposer.targetSessionId}
              sending={sending}
              busy={busy}
              lastSessionId={currentComposer.lastSubmittedSessionId}
              onDraftChange={(value) => {
                updateCurrentComposer(selectedWorkspaceId, prev => ({ ...prev, draft: value }))
              }}
              onPrivateChange={(value) => {
                updateCurrentComposer(selectedWorkspaceId, prev => ({ ...prev, isPrivate: value }))
              }}
              onTargetSessionChange={(sessionId) => {
                updateCurrentComposer(selectedWorkspaceId, prev => ({ ...prev, targetSessionId: sessionId }))
              }}
              onSubmit={() => handleSubmitComposer(overview)}
              onOpenSession={onOpenSession}
              onQuickGrant={async (input) => { await issueConfinedGrant(overview, input) }}
              onRevokeGrant={async (grantId) => { await handleRevokeGrant(overview, grantId) }}
            />
          )}
        </>
      )}
    </div>
  )
}

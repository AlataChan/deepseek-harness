/**
 * Browser client entry for `@deepseek-ai/dsh-experimental-desktop-project-workspace`.
 * Registers the `project-workspace` sidebar panel entry, dynamic direct sidebar
 * entries for joined Cloud Projects, and lazy `main` workbenches without opening
 * any Home modal or changing initial Conversation landing state.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle, ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { CloudProjectSummary } from '@deepseek-ai/dsh-experimental-project-workspace/client'
import {
  cloudProjectPanelId,
  createCloudProjectDiscoveryStore,
  createSharedCloudSessionStore,
  formatCloudProjectSidebarLabel,
  parseCloudProjectPanelId,
} from './cloud-discovery-store.ts'
import { en, NS, zh, type ProjectWorkspaceKey } from './locales.ts'
import { createProjectOverlayToastController } from './overlay-toast.tsx'
import { CloudProjectPanelIcon, ProjectPanelIcon } from './ProjectPanelIcon.tsx'
import { ProjectWorkbench, type ProjectWorkbenchInjected } from './ProjectWorkbench.tsx'
import { createProjectWorkbenchOps, type ProjectWorkbenchOps } from './rpc-client.ts'

export { en, NS, zh, type ProjectWorkspaceKey } from './locales.ts'
export { CloudProjectPanelIcon, ProjectPanelIcon } from './ProjectPanelIcon.tsx'
export {
  CLOUD_PROJECT_PANEL_PREFIX,
  cloudProjectPanelId,
  createCloudProjectDiscoveryStore,
  createSharedCloudSessionStore,
  formatCloudProjectSidebarLabel,
  parseCloudProjectPanelId,
  type CloudProjectDiscoverySnapshot,
  type CloudProjectDiscoveryStore,
  type CreateCloudProjectDiscoveryStoreOptions,
  type SharedCloudSessionStore,
} from './cloud-discovery-store.ts'
export {
  createProjectOverlayToastController,
  ProjectWorkspaceOverlayToast,
  type ProjectOverlayToastController,
  type ProjectOverlayToastInjected,
  type ProjectOverlayToastState,
  type ProjectWorkspaceOverlayToastProps,
} from './overlay-toast.tsx'
export {
  PersistentComposer,
  formatLocalizedMentionToken,
  formatWorkspaceFileAssetTarget,
  type MentionSuggestion,
  type PersistentComposerProps,
} from './PersistentComposer.tsx'
export { RightConfigRail, type ConfigRailTab, type RightConfigRailProps } from './RightConfigRail.tsx'
export {
  CloudProjectSchedulesRail,
  type CloudProjectSchedulesRailProps,
  type ProjectScheduleNativeBroker,
} from './CloudProjectSchedulesRail.tsx'
export {
  buildCloudProjectScopeKey,
  CloudProjectPanel,
  createEmptyCloudProjectDraft,
  isCloudAuthOrDisconnectError,
  type CloudProjectDraftState,
  type CloudProjectPanelProps,
  type CloudProjectSessionStore,
  type CloudProjectView,
  type CloudRetrySlot,
} from './CloudProjectPanel.tsx'
export {
  ProjectWorkbench,
  type ProjectSpaceView,
  type ProjectWorkbenchInjected,
  type ProjectWorkbenchProps,
} from './ProjectWorkbench.tsx'
export {
  createProjectWorkbenchOps,
  ProjectWorkbenchRpcError,
  type CloudProjectWorkbenchOps,
  type ProjectWorkbenchOps,
} from './rpc-client.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Desktop Project Space workbench copy. */
    'desktop-project-workspace': ProjectWorkspaceKey
  }
}

/** Main panel and sidebar panellist identity for the Desktop Project Space. */
export const PROJECT_WORKSPACE_PANEL_ID = 'project-workspace' as MainPanelId

/** Window CustomEvent dispatched by Settings when cloud enrollment or release state changes. */
export const CLOUD_ENROLLMENT_CHANGED_EVENT = 'dsh:cloud-enrollment-changed'

/** Required browser services for the Project Space panel. */
export const inject = ['slots', 'locale', 'connection', 'workspaces', 'uiWorkspace']

/** Client runtime configuration for the Desktop Project Space plugin. */
export interface Config {
  /** Minimum interval in milliseconds between window-focus cloud discovery refreshes. */
  readonly discoveryFocusCooldownMs?: number
  /** Polling interval in milliseconds for active cloud assignments while Tasks view is open. */
  readonly activeAssignmentPollMs?: number
  /** Configured bounded freshness window in milliseconds for reconciling an open cloud project panel. */
  readonly projectSyncFreshnessMs?: number
}

/** Validated client runtime configuration schema. */
export const Config: z<Config> = z.object({
  discoveryFocusCooldownMs: z.natural().default(3000),
  activeAssignmentPollMs: z.natural().default(2500),
  projectSyncFreshnessMs: z.natural().min(500).max(60000).default(5000),
})

/** Optional configuration and RPC overrides used when mounting the Project Space in isolated UI tests. */
export interface MountProjectWorkspaceOptions extends Config {
  readonly ops?: ProjectWorkbenchOps
}

interface DynamicCloudSlotEntry {
  readonly signature: string
  readonly dispose: () => void
}

const BASE_CLOUD_PANEL_ORDER = 15.01
const CLOUD_PANEL_ORDER_STEP = 0.001

/**
 * Register the Project Space locale dictionaries, sidebar panel button,
 * reactive direct sidebar entries for joined Cloud Projects, and lazy `main`
 * panel occupants. Leaves Home (`activePanelId === null`) untouched and opens
 * zero modals or `shell.overlay` entries on startup.
 * @param ctx - Client plugin context.
 * @param options - Optional configuration and RPC overrides for tests.
 */
export function apply(ctx: ClientContext, options?: MountProjectWorkspaceOptions): void {
  const resolvedConfig = Config({
    ...(options?.discoveryFocusCooldownMs !== undefined
      ? { discoveryFocusCooldownMs: options.discoveryFocusCooldownMs }
      : {}),
    ...(options?.activeAssignmentPollMs !== undefined
      ? { activeAssignmentPollMs: options.activeAssignmentPollMs }
      : {}),
    ...(options?.projectSyncFreshnessMs !== undefined
      ? { projectSyncFreshnessMs: options.projectSyncFreshnessMs }
      : {}),
  })
  const discoveryFocusCooldownMs = resolvedConfig.discoveryFocusCooldownMs ?? 3000
  const activeAssignmentPollMs = resolvedConfig.activeAssignmentPollMs ?? 2500
  const projectSyncFreshnessMs = resolvedConfig.projectSyncFreshnessMs ?? 5000

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'desktop-project-workspace: dictionaries')
  const t = ctx.locale.bind(NS)
  const connection = ctx.get('connection') as ConnectionHandle
  const workspaces = ctx.get('workspaces') as IWorkspaces
  const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspace
  const ops = options?.ops ?? createProjectWorkbenchOps(connection)

  const activeLocale = {
    getSnapshot: () => ctx.locale.getLocale().active,
    subscribe: (listener: () => void) => ctx.on('locale/change', () => { listener() }),
  }

  const sharedCloudSessionStore = createSharedCloudSessionStore()
  const cloudDiscoveryStore = createCloudProjectDiscoveryStore({
    cloudOps: ops.cloud,
    onAllowedScopesChange: (allowedScopes) => {
      sharedCloudSessionStore.prune(allowedScopes)
    },
  })
  const overlayToast = createProjectOverlayToastController(ctx)
  let lastSelectedLocalWorkspaceId: string | undefined

  const getLayout = (): ILayout | undefined => ctx.get('layout')

  const selectSidebarPanel = (panelId: MainPanelId): boolean => {
    const layout = getLayout()
    if (layout === undefined) return false
    if (!ctx.slots.entries('main').some(entry => entry.options.key === panelId)) return false
    if (layout.panelInfo.getSnapshot().activePanelId === panelId) return true
    layout.selectPanel(panelId)
    return true
  }

  const buildWorkbenchInjected = (initialCloudProjectCode?: string): ProjectWorkbenchInjected => ({
    hooks: {
      projectWorkspaces: workspaces.list,
      activeLocale,
    },
    ops,
    onAddLocalFolder: async () => {
      const picked = await uiWorkspace.pickDirectory()
      if (picked === null) return null
      const created = await workspaces.create({ path: picked })
      return created.workspaceId
    },
    onPickDownloadDir: () => uiWorkspace.pickDirectory(),
    onOpenSession: (sessionId) => {
      uiWorkspace.openSession(SessionId(sessionId))
    },
    initialCloudProjectCode,
    initialLocalWorkspaceId: initialCloudProjectCode === undefined ? lastSelectedLocalWorkspaceId : undefined,
    cloudDiscoveryStore,
    sharedCloudSessionStore,
    onSelectSidebarPanel: selectSidebarPanel,
    onSelectLocalWorkspace: (workspaceId) => {
      lastSelectedLocalWorkspaceId = workspaceId
    },
    showOverlayToast: overlayToast.show,
    activeAssignmentPollMs,
    projectSyncFreshnessMs,
  })

  let mainDeclared = false
  let sidebarDeclared = false
  const mainCloudEntries = new Map<string, DynamicCloudSlotEntry>()
  const sidebarCloudEntries = new Map<string, DynamicCloudSlotEntry>()

  const disposeEntryMap = (map: Map<string, DynamicCloudSlotEntry>): void => {
    for (const entry of map.values()) {
      entry.dispose()
    }
    map.clear()
  }

  const syncCloudProjectSlots = (): void => {
    const discovery = cloudDiscoveryStore.observable.getSnapshot().discovery
    const desired = new Map<string, {
      readonly project: CloudProjectSummary
      readonly order: number
      readonly mainSignature: string
      readonly sidebarSignature: string
    }>()
    if (discovery?.enrolled) {
      let index = 0
      for (const project of discovery.projects) {
        if (desired.has(project.projectCode)) continue
        const order = BASE_CLOUD_PANEL_ORDER + index * CLOUD_PANEL_ORDER_STEP
        const mainSignature = `${project.tenantId}\u0000${discovery.memberId ?? ''}\u0000${project.projectCode}`
        const sidebarSignature = `${project.tenantId}\u0000${discovery.memberId ?? ''}\u0000${project.organizationName}\u0000${project.projectCode}\u0000${String(order)}`
        desired.set(project.projectCode, { project, order, mainSignature, sidebarSignature })
        index += 1
      }
    }

    const layout = getLayout()
    const activePanelId = layout?.panelInfo.getSnapshot().activePanelId ?? null

    // Remove obsolete or label/order-changed sidebar rows before main panels.
    for (const [projectCode, existing] of [...sidebarCloudEntries.entries()]) {
      const next = desired.get(projectCode)
      if (!sidebarDeclared || next === undefined || next.sidebarSignature !== existing.signature) {
        sidebarCloudEntries.delete(projectCode)
        existing.dispose()
      }
    }
    for (const [projectCode, existing] of [...mainCloudEntries.entries()]) {
      const next = desired.get(projectCode)
      if (!mainDeclared || next === undefined || next.mainSignature !== existing.signature) {
        if (layout !== undefined && activePanelId === cloudProjectPanelId(projectCode)) {
          layout.selectPanel(null)
        }
        mainCloudEntries.delete(projectCode)
        existing.dispose()
      }
    }

    // Register matching main panels before exposing clickable sidebar rows.
    if (mainDeclared) {
      for (const [projectCode, next] of desired.entries()) {
        if (mainCloudEntries.has(projectCode)) continue
        const panelId = cloudProjectPanelId(projectCode)
        const dispose = ctx.slots.register({
          name: 'main',
          key: panelId,
          locale: NS,
          inject: () => buildWorkbenchInjected(projectCode),
        }, ProjectWorkbench)
        mainCloudEntries.set(projectCode, { signature: next.mainSignature, dispose })
      }
    }
    if (sidebarDeclared) {
      for (const [projectCode, next] of desired.entries()) {
        if (sidebarCloudEntries.has(projectCode)) continue
        const panelId = cloudProjectPanelId(projectCode)
        const label = formatCloudProjectSidebarLabel(next.project)
        const dispose = ctx.slots.register({
          name: 'sidebar.panellist',
          id: panelId,
          order: next.order,
          locale: NS,
          label: () => label,
        }, CloudProjectPanelIcon)
        sidebarCloudEntries.set(projectCode, { signature: next.sidebarSignature, dispose })
      }
    }
  }

  ctx.slots.inject('main', () => {
    const disposeBase = ctx.slots.register({
      name: 'main',
      key: PROJECT_WORKSPACE_PANEL_ID,
      locale: NS,
      inject: () => buildWorkbenchInjected(),
    }, ProjectWorkbench)
    mainDeclared = true
    syncCloudProjectSlots()

    let disposeLayoutWatch: (() => void) | undefined
    const layout = getLayout()
    if (layout !== undefined && ops.cloud !== undefined) {
      let prevPanelId = layout.panelInfo.getSnapshot().activePanelId
      disposeLayoutWatch = layout.panelInfo.subscribe(() => {
        const nextPanelId = layout.panelInfo.getSnapshot().activePanelId
        if (nextPanelId === prevPanelId) return
        const previousPanelId = prevPanelId
        prevPanelId = nextPanelId
        if (
          previousPanelId === ('settings' as MainPanelId)
          || nextPanelId === null
          || nextPanelId === PROJECT_WORKSPACE_PANEL_ID
          || parseCloudProjectPanelId(nextPanelId) !== null
        ) {
          void cloudDiscoveryStore.refresh({ silent: true })
        }
      })
    }

    return () => {
      disposeLayoutWatch?.()
      mainDeclared = false
      disposeEntryMap(mainCloudEntries)
      disposeBase()
    }
  })

  ctx.slots.inject('sidebar.panellist', () => {
    const disposeBase = ctx.slots.register({
      name: 'sidebar.panellist',
      id: PROJECT_WORKSPACE_PANEL_ID,
      order: 15,
      locale: NS,
      label: () => t('panelTitle'),
    }, ProjectPanelIcon)
    sidebarDeclared = true
    syncCloudProjectSlots()
    return () => {
      sidebarDeclared = false
      disposeEntryMap(sidebarCloudEntries)
      disposeBase()
    }
  })

  ctx.effect(() => {
    const unsubscribeDiscovery = cloudDiscoveryStore.observable.subscribe(syncCloudProjectSlots)
    syncCloudProjectSlots()

    let unsubscribeConn: (() => void) | undefined
    let removeFocusListeners: (() => void) | undefined
    if (ops.cloud !== undefined) {
      void cloudDiscoveryStore.refresh({ silent: true })

      const stateSource = (connection as { readonly state?: ConnectionHandle['state'] }).state
      if (stateSource !== undefined && typeof stateSource.subscribe === 'function') {
        let lastConnState: ConnectionState | undefined = stateSource.getSnapshot()
        unsubscribeConn = stateSource.subscribe(() => {
          const nextState = stateSource.getSnapshot()
          const wasConnected = lastConnState === 'connected'
          lastConnState = nextState
          if (nextState === 'connected' && !wasConnected) {
            void cloudDiscoveryStore.refresh({ silent: true })
          }
        })
      }

      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        let lastFocusRefreshAt = 0
        const refreshOnReturn = (): void => {
          if (document.visibilityState === 'hidden') return
          const now = Date.now()
          if (discoveryFocusCooldownMs > 0 && now - lastFocusRefreshAt < discoveryFocusCooldownMs) {
            return
          }
          lastFocusRefreshAt = now
          void cloudDiscoveryStore.refresh({ silent: true })
        }
        const refreshOnEnrollmentChange = (): void => {
          void cloudDiscoveryStore.refresh({ silent: true })
        }
        window.addEventListener('focus', refreshOnReturn)
        window.addEventListener(CLOUD_ENROLLMENT_CHANGED_EVENT, refreshOnEnrollmentChange)
        document.addEventListener('visibilitychange', refreshOnReturn)
        removeFocusListeners = () => {
          window.removeEventListener('focus', refreshOnReturn)
          window.removeEventListener(CLOUD_ENROLLMENT_CHANGED_EVENT, refreshOnEnrollmentChange)
          document.removeEventListener('visibilitychange', refreshOnReturn)
        }
      }
    }

    return () => {
      removeFocusListeners?.()
      unsubscribeConn?.()
      unsubscribeDiscovery()
      disposeEntryMap(sidebarCloudEntries)
      disposeEntryMap(mainCloudEntries)
      overlayToast.dispose()
      cloudDiscoveryStore.dispose()
      sharedCloudSessionStore.dispose()
    }
  }, 'desktop-project-workspace: cloud discovery & lifecycle')
}

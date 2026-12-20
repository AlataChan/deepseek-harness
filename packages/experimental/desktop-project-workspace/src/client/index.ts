/**
 * Browser client entry for `@deepseek-ai/dsh-experimental-desktop-project-workspace`.
 * Registers the `project-workspace` sidebar panel entry and lazy `main`
 * workbench without opening any Home modal or changing initial Conversation
 * landing state.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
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
import { en, NS, zh, type ProjectWorkspaceKey } from './locales.ts'
import { ProjectPanelIcon } from './ProjectPanelIcon.tsx'
import { ProjectWorkbench, type ProjectWorkbenchInjected } from './ProjectWorkbench.tsx'
import { createProjectWorkbenchOps, type ProjectWorkbenchOps } from './rpc-client.ts'

export { en, NS, zh, type ProjectWorkspaceKey } from './locales.ts'
export { ProjectPanelIcon } from './ProjectPanelIcon.tsx'
export {
  PersistentComposer,
  formatLocalizedMentionToken,
  formatWorkspaceFileAssetTarget,
  type MentionSuggestion,
  type PersistentComposerProps,
} from './PersistentComposer.tsx'
export { RightConfigRail, type ConfigRailTab, type RightConfigRailProps } from './RightConfigRail.tsx'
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

/** Required browser services for the Project Space panel. */
export const inject = ['slots', 'locale', 'connection', 'workspaces', 'uiWorkspace']

/** Optional overrides used when mounting the Project Space in isolated UI tests. */
export interface MountProjectWorkspaceOptions {
  readonly ops?: ProjectWorkbenchOps
}

/**
 * Register the Project Space locale dictionaries, sidebar panel button, and
 * lazy `main` panel occupant. Leaves Home (`activePanelId === null`) untouched
 * and opens zero modals on startup.
 * @param ctx - Client plugin context.
 * @param options - Optional RPC overrides for tests.
 */
export function apply(ctx: ClientContext, options?: MountProjectWorkspaceOptions): void {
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

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PROJECT_WORKSPACE_PANEL_ID,
    locale: NS,
    inject: (): ProjectWorkbenchInjected => ({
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
    }),
  }, ProjectWorkbench))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PROJECT_WORKSPACE_PANEL_ID,
    order: 15,
    locale: NS,
    label: () => t('panelTitle'),
  }, ProjectPanelIcon))
}

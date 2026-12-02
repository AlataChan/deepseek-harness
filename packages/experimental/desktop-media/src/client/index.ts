/**
 * Browser half of conversation media creation: shortcuts, cards, Works, and the MiniMax key.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
// Type-only: Models footer slot declared by the official Models section.
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
// Type-only: the fork-owned capabilities-menu slot and its row owner props.
import type {} from '@deepseek-ai/dsh-experimental-desktop-ask-data/client'
import type { UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-user-questions/remote'
import { CreationShortcuts, type CreationShortcutsInjected, type MediaCreationAction } from './CreationShortcuts.tsx'
import { MediaCard, type MediaCardInjected } from './MediaCard.tsx'
import { MinimaxKeyCard, mediaCredentialsOf } from './MinimaxKeyCard.tsx'
import { WorkbenchPage, type WorkbenchPageInjected } from './WorkbenchPage.tsx'
import { createWorkbenchStore } from './workbench-store.ts'
import { WorksButton, type WorksButtonInjected } from './WorksButton.tsx'
import { WorksPanel, type ListedSession, type WorksPanelInjected } from './WorksPanel.tsx'
import { en, NS, zh, type MediaKey } from './locales.ts'
import type { ArkSettingsRemotes, MediaSessionRemotes } from './remotes.ts'

/** Main panel identifier reserved for the unified Video Workbench. */
export const VIDEO_WORKBENCH_PANEL_ID = 'video-workbench' as MainPanelId

export type { MediaKey } from './locales.ts'
export type {
  MediaSessionRemotes,
  MediaWorkRow,
  MediaVoiceRow,
  MediaRuntimeRow,
  MediaCredentialsRemotes,
  MediaCredentialInfo,
} from './remotes.ts'
export type { MinimaxKeyCardInjected, MinimaxKeyCardProps } from './MinimaxKeyCard.tsx'
export type { MediaCardModel, MediaRowState } from './card-model.ts'
export { mediaCardModel, firstLine, resultText } from './card-model.ts'
export { encodeMediaBytes } from './VoicePicker.tsx'
export { setWorksOpen, worksOpen, subscribeWorks } from './works-state.ts'
export { createWorkbenchStore, WorkbenchStore } from './workbench-store.ts'
export { WorkbenchPage } from './WorkbenchPage.tsx'
export { CreationShortcuts, fileFromPicker, type MediaCreationAction } from './CreationShortcuts.tsx'
export { importedCloneDraft, isCloneAudioName, readCloneFile } from './VoicePicker.tsx'
export { WorksButton } from './WorksButton.tsx'
export { WorksPanel } from './WorksPanel.tsx'
export { VoicePicker } from './VoicePicker.tsx'
export { MediaCard } from './MediaCard.tsx'
export {
  MinimaxKeyCard,
  MINIMAX_API_KEY_NAME,
  mediaCredentialsOf,
} from './MinimaxKeyCard.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Desktop media overlay copy. */
    'desktop-media': MediaKey
  }
}

const TOOLS = [
  'media_create_video',
  'media_synthesize_speech',
  'media_clone_voice',
  'media_compose',
  'media_create_image',
  'media_save_video_project',
] as const

/** Required browser services. */
export const inject = ['slots', 'remote', 'remote.session', 'locale']

/**
 * Session remotes used by the media overlay.
 * @param ctx - client context with a Session Remote.
 * @returns duck-typed media remotes.
 */
export function mediaRemotesOf(ctx: ClientContext): MediaSessionRemotes {
  return ctx.remote.session
}

/**
 * Save As uses the native OS chooser only. Browse occupants expose listDirectory.
 * @param ctx - client context.
 * @returns pickDirectory when the native chooser is present.
 */
export function nativePickDirectory(
  ctx: ClientContext,
): (() => Promise<string | null>) | undefined {
  const workspace = ctx.get('uiWorkspace') as { pickDirectory?: () => Promise<string | null> } | undefined
  if (workspace?.pickDirectory === undefined) return undefined
  let occupants: readonly { inject?: () => Record<string, unknown> | undefined }[] = []
  try {
    occupants = (ctx.get('slots') as
      | { entries: (name: string) => typeof occupants }
      | undefined)?.entries('sidebar.workspaces.directoryFlow') ?? []
  } catch (error: unknown) {
    // SlotRegistry throws when the hole was never declared; hide Save As.
    void error
  }
  let native = false
  for (const row of occupants) {
    const injected = row.inject === undefined ? undefined : row.inject()
    if (injected === undefined) continue
    if (Object.hasOwn(injected, 'listDirectory')) return undefined
    if (Object.hasOwn(injected, 'pick')) native = true
  }
  if (!native) return undefined
  const pickDirectory = workspace.pickDirectory
  return () => pickDirectory()
}

/**
 * Register dictionaries, shortcuts, cards, Works button, and overlay.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'desktop-media: dictionaries')
  const store = createWorkbenchStore()
  const selectWorkbenchPanel = (): void => {
    const layout = ctx.get('layout') as { selectPanel?: (id: MainPanelId | null) => void } | undefined
    layout?.selectPanel?.(VIDEO_WORKBENCH_PANEL_ID)
  }
  const openWorkbench = (options: { projectId?: string; returnSessionId?: SessionId } = {}): void => {
    store.open(options)
    selectWorkbenchPanel()
  }
  const closeWorkbench = (returnSessionId?: SessionId): void => {
    const layout = ctx.get('layout') as { selectPanel?: (id: MainPanelId | null) => void } | undefined
    layout?.selectPanel?.(null)
    if (returnSessionId !== undefined) {
      const workspace = ctx.get('uiWorkspace') as { openSession?: (id: SessionId) => void } | undefined
      workspace?.openSession?.(returnSessionId)
    }
  }

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: VIDEO_WORKBENCH_PANEL_ID,
    locale: NS,
    inject: (): WorkbenchPageInjected => {
      const workspace = ctx.get('uiWorkspace') as { openSession?: (id: SessionId) => void } | undefined
      const sessions = ctx.get('sessions') as {
        binding?: (sessionId: SessionId) => {
          readonly session: {
            readonly projections: {
              readonly faceOf: (key: 'userQuestions') => {
                readonly getSnapshot: () => UserQuestionProjectionView | undefined
                readonly subscribe: (listener: () => void) => () => void
              }
            }
          }
        } | undefined
        list?: {
          readonly subscribe: (listener: () => void) => () => void
        }
      } | undefined
      const projectedQuestions = (sid: SessionId) =>
        sessions?.binding?.(sid)?.session.projections.faceOf('userQuestions').getSnapshot()?.active ?? []
      const pendingQuestions = (sid: SessionId) => {
        const projected = projectedQuestions(sid)
        const live = store.liveQuestionsFor(sid)
        if (live.length === 0) return projected
        const seen = new Set<string>(projected.map(row => row.callId))
        return [...projected, ...live.filter(row => !seen.has(row.callId))]
      }
      const userQuestionsRemote = () => ctx.get('remote.userQuestions') as typeof ctx.remote.userQuestions | undefined
      return {
        store,
        remotes: mediaRemotesOf(ctx),
        openSession: (targetSessionId) => {
          closeWorkbench(targetSessionId)
          workspace?.openSession?.(targetSessionId)
        },
        closeWorkbench,
        pendingQuestionsForSession: sid => pendingQuestions(sid),
        subscribeApprovals: (sid, listener) => {
          const liveSessions = ctx.get('sessions') as typeof sessions
          let stopProjection: (() => void) | undefined
          const attach = (): void => {
            stopProjection?.()
            stopProjection = liveSessions?.binding?.(sid)?.session.projections.faceOf('userQuestions').subscribe(listener)
          }
          attach()
          const stopList = liveSessions?.list?.subscribe(() => {
            attach()
            listener()
          })
          const stopStore = store.subscribe(listener)
          return () => {
            stopStore()
            stopList?.()
            stopProjection?.()
          }
        },
        answerApprovalQuestion: async (sid, callId, answers) => {
          if (store.resolveLiveQuestion(sid, callId, answers)) return true
          const remote = userQuestionsRemote()
          const match = projectedQuestions(sid).find(row => row.callId === callId)
          if (remote === undefined || match === undefined) return false
          const res = await remote.answer(sid, match.callId, {
            answers: answers.map(item => ({ id: item.id, selected: [...item.selected] })),
          })
          return res.ok && res.value
        },
      }
    },
  }, WorkbenchPage))

  if (typeof ctx.remote.$on === 'function') {
    ctx.effect(() => {
      const stopListener = ctx.remote.$on('user-questions/request', function (request, next) {
        const scopeSessions = ctx.get('sessions') as { scopeOf?: (owner: ClientContext) => SessionId | undefined } | undefined
        const sid = scopeSessions?.scopeOf?.(this)
        const waitCallId = request.wait?.callId
        const isMediaProposal = waitCallId !== undefined && waitCallId.startsWith('media-gen-')
        if (sid === undefined || (!sid.startsWith('video-proj-') && !isMediaProposal)) return next()
        const callId = waitCallId ?? `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        return new Promise((resolve, reject) => {
          let settled = false
          let cleanup: () => void = () => {}
          const abortError = (): Error => {
            const err = new Error('User question was aborted')
            err.name = 'AbortError'
            return err
          }
          const onAbort = (): void => {
            if (settled) return
            settled = true
            cleanup()
            reject(abortError())
          }
          if (request.signal?.aborted) {
            settled = true
            reject(abortError())
            return
          }
          const finish = (answers: readonly { readonly id: string; readonly selected: string[] }[]) => {
            if (settled) return
            settled = true
            request.signal?.removeEventListener('abort', onAbort)
            cleanup()
            resolve({ answers: answers.map(item => ({ id: item.id, selected: [...item.selected] })) })
          }
          cleanup = store.registerLiveQuestion(
            sid,
            { callId, questions: request.questions },
            finish,
            () => { finish([]) },
          )
          request.signal?.addEventListener('abort', onAbort, { once: true })
        })
      })
      return () => {
        stopListener()
        store.cancelAllLiveQuestions()
      }
    }, 'desktop-media: backing session question handler')
  }

  // The creation rows ride the fork-owned 专业能力 menu slot. Subscribe to the
  // declaration (the working knowledge-row shape) instead of registering
  // eagerly: the menu owner may apply after this entry.
  ctx.inject(['conversation', 'sessions', 'uiWorkspace'], (scope) => {
    const workspaceIdFor = (sessionId: SessionId | undefined): string | undefined => {
      if (sessionId === undefined) return undefined
      const sessions = scope.get('sessions') as {
        list?: { getSnapshot: () => { byId: Record<string, ListedSession> } }
      } | undefined
      return sessions?.list?.getSnapshot().byId[sessionId]?.workspaceId
    }
    const t = scope.locale.bind(NS)
    const injectRows = (action: MediaCreationAction) => (sessionId: SessionId | undefined): CreationShortcutsInjected => {
      const workspaceId = workspaceIdFor(sessionId)
      return {
        remotes: mediaRemotesOf(ctx),
        credentials: mediaCredentialsOf(ctx),
        action,
        openWorkbench: () => {
          openWorkbench(sessionId === undefined ? {} : { returnSessionId: sessionId })
        },
        ...sessionId === undefined ? {} : { sessionId },
        ...workspaceId === undefined ? {} : { workspaceId },
      }
    }
    return scope.slots.inject('conversation.hero.capabilities.item', function* () {
      yield scope.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-media.video',
        order: 30,
        label: () => t('shortcut.video'),
        locale: NS,
        inject: injectRows('video'),
      }, CreationShortcuts)
      yield scope.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-media.workbench',
        order: 31,
        label: () => t('shortcut.workbench'),
        locale: NS,
        inject: injectRows('workbench'),
      }, CreationShortcuts)
      yield scope.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-media.speech',
        order: 32,
        label: () => t('shortcut.speech'),
        locale: NS,
        inject: injectRows('speech'),
      }, CreationShortcuts)
      yield scope.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-media.clone',
        order: 33,
        label: () => t('shortcut.clone'),
        locale: NS,
        inject: injectRows('clone'),
      }, CreationShortcuts)
    })
  })
  for (const key of TOOLS) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key,
      locale: NS,
      inject: (): MediaCardInjected => {
        const state = ctx.get('sessions') as {
          list: { getSnapshot: () => { current?: string; byId: Record<string, ListedSession> } }
        } | undefined
        const snapshot = state?.list.getSnapshot()
        const current = snapshot?.current === undefined ? undefined : snapshot.byId[snapshot.current]
        return {
          remotes: mediaRemotesOf(ctx),
          sessionId: current?.id ?? '',
          openProject: (projectId) => {
            openWorkbench({
              projectId,
              ...(current?.id === undefined ? {} : { returnSessionId: SessionId(current.id) }),
            })
          },
          ...current?.workspaceId === undefined ? {} : { workspaceId: current.workspaceId },
        }
      },
    }, MediaCard))
  }
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'desktop-media-works',
    order: 20,
    locale: NS,
    inject: (): WorksButtonInjected => ({ store }),
  }, WorksButton))
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'desktop-media-minimax-key',
    order: 10,
    locale: NS,
    inject: () => ({ credentials: mediaCredentialsOf(ctx) }),
  }, MinimaxKeyCard))
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'desktop-media-ark-key',
    order: 11,
    locale: NS,
    inject: () => {
      const settings = ctx.get('remote.settings') as ArkSettingsRemotes | undefined
      return { credentials: mediaCredentialsOf(ctx), provider: 'seedance' as const, ...settings && { settings } }
    },
  }, MinimaxKeyCard))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'desktop-media-works-panel',
    order: 20,
    locale: NS,
    inject: (): WorksPanelInjected => {
      const sessions = ctx.get('sessions')
      const workspace = ctx.get('uiWorkspace') as { openSession?: (id: SessionId) => void } | undefined
      const workspaces = ctx.get('workspaces') as {
        list?: { getSnapshot: () => {
          items: readonly { workspaceId: string; sessionIds: readonly string[] }[]
        } }
      } | undefined
      const pickDirectory = nativePickDirectory(ctx)
      const currentSnap = sessions?.list.getSnapshot()
      const currentMain = currentSnap === undefined
        ? undefined
        : Object.values(currentSnap.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
      const currentReturn = currentMain === undefined ? undefined : SessionId(currentMain)
      return {
        remotes: mediaRemotesOf(ctx),
        sessionsById: {},
        store,
        openProject: (projectId) => {
          openWorkbench({
            projectId,
            ...(currentReturn === undefined ? {} : { returnSessionId: currentReturn }),
          })
        },
        openWorkbench: () => {
          openWorkbench(currentReturn === undefined ? {} : { returnSessionId: currentReturn })
        },
        ...sessions === undefined ? {} : { sessionFeed: sessions.list },
        workspaceForSession: id => workspaces?.list?.getSnapshot().items.find(row => row.sessionIds.includes(id))?.workspaceId,
        openSession: (sessionId) => { workspace?.openSession?.(SessionId(sessionId)) },
        ...pickDirectory === undefined ? {} : { pickDirectory },
        copyText: text => navigator.clipboard.writeText(text),
      }
    },
  }, WorksPanel))
}

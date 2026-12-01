/**
 * Browser registration for `@deepseek-ai/dsh-experimental-desktop-browser`:
 * mounts the generated `desktopBrowser` Remote contribution and registers the
 * Hero capability menu item, active composer toolbar button, portal dialog overlay,
 * and keyed `tool.call.toolview` cards for all six `browser_*` tools.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/mount
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { BROWSER_OPERATION_PRESET_ID, BROWSER_OPERATION_TOOLS } from '../types.ts'
import { BrowserOperationCard } from './BrowserOperationCard.tsx'
import { BrowserCapabilitiesRow, BrowserComposerButton } from './BrowserOperationEntries.tsx'
import { BrowserOperationModal } from './BrowserOperationModal.tsx'
import { createBrowserSource, type DesktopBrowserRemote } from './browser-source.ts'
import { en, NS, zh } from './locales.ts'
import { launchBrowserTask } from './session-launch.ts'

/** Required client services before mounting the Remote namespace. */
export const inject = ['remote', 'remote.session', 'slots', 'locale'] as const

function readRemoteNamespace(ctx: ClientContext): DesktopBrowserRemote | undefined {
  const remote = ctx.remote as { readonly desktopBrowser?: DesktopBrowserRemote }
  return remote.desktopBrowser
}

function isMainSessionBrowserPreset(ctx: ClientContext): boolean {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return false
  const snap = sessions.list.getSnapshot()
  for (const id of snap.ids) {
    const row = snap.byId[id]
    if (row !== undefined && (row.retainedBy.mainView ?? 0) > 0) {
      return row.projectionValues?.agentPreset === BROWSER_OPERATION_PRESET_ID
    }
  }
  return false
}

/**
 * Track live composer `InputActions` across simultaneously mounted entries
 * (pinned Hero card, overflow portal row, active composer trigger). Releasing
 * one entry removes only its own registration and preserves any remaining owner.
 * @returns owner-scoped bind/current/clear controller.
 */
export function createInputActionsRegistry(): {
  readonly bind: (actions: InputActions | undefined) => () => void
  readonly current: () => InputActions | undefined
  readonly clear: () => void
} {
  const owners = new Map<symbol, InputActions>()
  return {
    bind(actions) {
      if (actions === undefined) return () => {}
      const token = Symbol('desktop-browser-input-actions')
      owners.set(token, actions)
      return () => {
        owners.delete(token)
      }
    },
    current() {
      let latest: InputActions | undefined
      for (const actions of owners.values()) latest = actions
      return latest
    },
    clear() {
      owners.clear()
    },
  }
}

/**
 * Register the Web Operation UI slots on `ctx`.
 * @param ctx - Browser Cordis client context.
 * @param remote - Mounted `desktopBrowser` Remote namespace (or resolved from `ctx.remote`).
 * @returns Cleanup disposer unwinding dictionaries, store polling, and every slot registration.
 */
export function registerUi(ctx: ClientContext, remote?: DesktopBrowserRemote): () => void {
  const source = createBrowserSource(remote ?? readRemoteNamespace(ctx))
  const inputActions = createInputActionsRegistry()
  const disposeLocale = ctx.locale.register(NS, { zh, en })
  const allocated: Array<() => void> = [
    () => { inputActions.clear() },
    () => { source.dispose() },
    disposeLocale,
  ]

  const bindInputActions = (actions: InputActions | undefined): (() => void) => inputActions.bind(actions)

  try {
    const t = ctx.locale.bind(NS)
    allocated.push(ctx.slots.inject('conversation.hero.capabilities.item', () =>
      ctx.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-browser-entry',
        order: 40,
        label: () => t('entry.label'),
        locale: NS,
        inject: () => ({
          source,
          bindInputActions,
          isActiveBrowserPreset: () => isMainSessionBrowserPreset(ctx),
        }),
      }, BrowserCapabilitiesRow)))

    allocated.push(ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register({
        name: 'conversation.input.left',
        id: 'desktop-browser-composer',
        order: 35,
        locale: NS,
        inject: () => ({
          source,
          bindInputActions,
          isActiveBrowserPreset: () => isMainSessionBrowserPreset(ctx),
        }),
      }, BrowserComposerButton)))

    allocated.push(ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({
        name: 'shell.overlay',
        id: 'desktop-browser-modal',
        order: 35,
        locale: NS,
        inject: () => ({
          source,
          onSubmitPrompt: (promptText: string) => launchBrowserTask(ctx, promptText, inputActions.current()),
        }),
      }, BrowserOperationModal)))

    allocated.push(ctx.slots.inject('tool.call.toolview', function* () {
      for (const toolName of BROWSER_OPERATION_TOOLS) {
        yield ctx.slots.register({
          name: 'tool.call.toolview',
          key: toolName,
          locale: NS,
          inject: () => ({ source }),
        }, BrowserOperationCard)
      }
    }))

    return () => {
      for (const dispose of allocated.slice().reverse()) {
        try {
          dispose()
        } catch (error) {
          void error
        }
      }
    }
  } catch (error) {
    for (const dispose of allocated.slice().reverse()) {
      try {
        dispose()
      } catch (rollbackError) {
        void rollbackError
      }
    }
    throw error
  }
}

/**
 * Mount the generated `desktopBrowser` Remote contribution (when provided) and register all UI seats.
 * @param ctx - Browser Cordis client context.
 * @param contribution - Optional generated Typert Remote contribution artifact.
 * @returns Async cleanup disposer tearing down UI seats and unmounting the Remote namespace.
 */
export async function mountDesktopBrowserUi(
  ctx: ClientContext,
  contribution?: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  if (contribution && 'package' in contribution && 'descriptors' in contribution) {
    const remote = ctx.get('remote')
    if (remote === undefined) {
      throw new Error('desktop-browser client requires the remote service to mount its namespace')
    }
    const disposeRemote = await remote.$mount(contribution)
    const ui = ctx.inject(['remote', 'remote.desktopBrowser', 'remote.session', 'slots', 'locale'], (child) => {
      const dispose = registerUi(child, readRemoteNamespace(child))
      return () => { dispose() }
    })
    try {
      await ui.await()
    } catch (error) {
      await ui.dispose()
      await disposeRemote()
      throw error
    }
    return async () => {
      await ui.dispose()
      await disposeRemote()
    }
  }
  const dispose = registerUi(ctx)
  return () => {
    dispose()
    return Promise.resolve()
  }
}

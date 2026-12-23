/**
 * Browser registration for `@deepseek-ai/dsh-experimental-desktop-operation`:
 * mounts the generated `desktopAssist` Remote contribution and registers the
 * Hero capability card/row (`conversation.hero.capabilities.item`), active
 * composer button (`conversation.input.left`), shared setup/practice portal
 * dialog (`shell.overlay`), and keyed `tool.call.toolview` cards for
 * `observe_app`, `point_to_control`, `propose_edit`, and `perform_ui_action`.
 *
 * Performs ZERO startup probes or permission prompts at boot.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/mount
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
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { DESKTOP_ASSIST_TOOL_WIRE_NAMES } from '../assist-remote-types.ts'
import {
  createAssistSource,
  type DesktopAssistRemoteClient,
  type DesktopAssistSessionRecoveryClient,
} from './assist-source.ts'
import { DesktopAssistCapabilitiesRow, DesktopAssistComposerButton } from './DesktopAssistEntries.tsx'
import { DesktopAssistModal } from './DesktopAssistModal.tsx'
import { DesktopAssistToolCard } from './DesktopAssistToolCard.tsx'
import { en, NS, zh } from './locales.ts'

/** Required client services before mounting the Remote namespace and UI slots. */
export const inject = ['remote', 'remote.session', 'slots', 'locale'] as const

function readAssistRemote(ctx: ClientContext): DesktopAssistRemoteClient | undefined {
  const remote = ctx.get('remote') as { readonly desktopAssist?: DesktopAssistRemoteClient } | undefined
  return remote?.desktopAssist
}

function readSessionRecoveryRemote(ctx: ClientContext): DesktopAssistSessionRecoveryClient | undefined {
  const remote = ctx.get('remote') as { readonly session?: DesktopAssistSessionRecoveryClient } | undefined
  return remote?.session
}

function openWorkspaceSession(ctx: ClientContext, sessionId: string): void {
  const nav: unknown = Reflect.apply(ctx.get, ctx, ['workspaceNavigation'])
  if (typeof nav === 'object' && nav !== null && 'openSession' in nav) {
    const openFn = Reflect.get(nav, 'openSession')
    if (typeof openFn === 'function') {
      Reflect.apply(openFn, nav, [sessionId])
    }
  }
}

function getMainViewSessionRow(ctx: ClientContext): { readonly id: string; readonly agentPreset?: string } | undefined {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return undefined
  const snap = sessions.list.getSnapshot()
  for (const id of snap.ids) {
    const row = snap.byId[id]
    if (row !== undefined && (row.retainedBy.mainView ?? 0) > 0) {
      return {
        id,
        ...(typeof row.projectionValues?.agentPreset === 'string'
          ? { agentPreset: row.projectionValues.agentPreset }
          : {}),
      }
    }
  }
  return undefined
}

/**
 * Track live composer `InputActions` across simultaneously mounted entries
 * (Hero capability card, overflow menu row, active composer button) so
 * unmounting a transient menu item never drops the live composer reference.
 * @returns Owner-scoped bind/current/clear controller.
 */
export function createAssistInputActionsRegistry(): {
  readonly bind: (actions: InputActions | undefined, readDraft?: () => string) => () => void
  readonly current: () => InputActions | undefined
  readonly readDraft: () => string
  readonly clear: () => void
} {
  const owners = new Map<symbol, { readonly actions?: InputActions; readonly readDraft?: () => string }>()
  return {
    bind(actions, readDraft) {
      if (actions === undefined && readDraft === undefined) return () => {}
      const token = Symbol('desktop-assist-input-actions')
      owners.set(token, {
        ...(actions === undefined ? {} : { actions }),
        ...(readDraft === undefined ? {} : { readDraft }),
      })
      return () => {
        owners.delete(token)
      }
    },
    current() {
      let latest: InputActions | undefined
      for (const entry of owners.values()) {
        if (entry.actions !== undefined) latest = entry.actions
      }
      return latest
    },
    readDraft() {
      let latest = ''
      for (const entry of owners.values()) {
        if (entry.readDraft !== undefined) {
          latest = entry.readDraft()
        }
      }
      return latest
    },
    clear() {
      owners.clear()
    },
  }
}

/**
 * Register all Desktop Assistance UI slots on `ctx` without triggering any startup probe.
 * @param ctx - Browser Cordis client context.
 * @param remote - Optional pre-resolved `desktopAssist` Remote namespace.
 * @returns Cleanup disposer unwinding locale, store, and slot registrations.
 */
export function registerAssistUi(
  ctx: ClientContext,
  remote?: DesktopAssistRemoteClient,
): () => void {
  const source = createAssistSource(
    remote ?? readAssistRemote(ctx),
    readSessionRecoveryRemote(ctx),
  )
  const inputActions = createAssistInputActionsRegistry()
  const disposeLocale = ctx.locale.register(NS, { zh, en })
  const allocated: Array<() => void> = [
    () => { inputActions.clear() },
    () => { source.dispose() },
    disposeLocale,
  ]

  const bindInputActions = (
    actions: InputActions | undefined,
    readDraft?: () => string,
  ): (() => void) => inputActions.bind(actions, readDraft)

  try {
    const t = ctx.locale.bind(NS)

    allocated.push(ctx.slots.inject('conversation.hero.capabilities.item', () =>
      ctx.slots.register({
        name: 'conversation.hero.capabilities.item',
        id: 'desktop-assist-entry',
        order: 45,
        label: () => t('entry.label'),
        locale: NS,
        inject: () => ({
          source,
          bindInputActions,
          isViewingAssistHistory: () => getMainViewSessionRow(ctx)?.agentPreset === 'desktop-assist',
        }),
      }, DesktopAssistCapabilitiesRow)))

    allocated.push(ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register({
        name: 'conversation.input.left',
        id: 'desktop-assist-composer',
        order: 45,
        locale: NS,
        inject: () => ({
          source,
          bindInputActions,
          isViewingAssistHistory: () => getMainViewSessionRow(ctx)?.agentPreset === 'desktop-assist',
        }),
      }, DesktopAssistComposerButton)))

    allocated.push(ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({
        name: 'shell.overlay',
        id: 'desktop-assist-modal',
        order: 45,
        locale: NS,
        inject: () => ({
          source,
          readComposerDraft: () => inputActions.readDraft(),
          getUiLocale: () => (ctx.locale.getSnapshot().active.startsWith('en') ? 'en' : 'zh'),
          onOpenSessionHistory: (sessionId: string) => { openWorkspaceSession(ctx, sessionId) },
        }),
      }, DesktopAssistModal)))

    allocated.push(ctx.slots.inject('tool.call.toolview', function* () {
      for (const toolName of DESKTOP_ASSIST_TOOL_WIRE_NAMES) {
        yield ctx.slots.register({
          name: 'tool.call.toolview',
          key: toolName,
          locale: NS,
          inject: () => ({
            source,
            getActiveSessionId: () => getMainViewSessionRow(ctx)?.id,
          }),
        }, DesktopAssistToolCard)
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
 * Mount the generated `desktopAssist` Remote contribution (when provided) and register all UI slots.
 * @param ctx - Browser Cordis client context.
 * @param contribution - Optional generated Typert Remote contribution artifact.
 * @returns Async cleanup disposer tearing down UI seats and unmounting the Remote namespace.
 */
export async function mountDesktopAssistUi(
  ctx: ClientContext,
  contribution?: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  if (contribution && 'package' in contribution && 'descriptors' in contribution) {
    const remote = ctx.get('remote')
    if (remote === undefined) {
      throw new Error('desktop-operation client requires the remote service to mount desktopAssist')
    }
    const disposeRemote = await remote.$mount(contribution)
    const ui = ctx.inject(['remote', 'remote.desktopAssist', 'remote.session', 'slots', 'locale'], (child) => {
      const dispose = registerAssistUi(child, readAssistRemote(child))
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
  const dispose = registerAssistUi(ctx)
  return () => {
    dispose()
    return Promise.resolve()
  }
}

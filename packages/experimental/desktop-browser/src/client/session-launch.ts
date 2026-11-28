/**
 * Launch or switch a session into the `browser-operation` preset while preserving
 * workspace ownership and custom model selections, and never mutating restricted presets.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/session-launch
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-agent-preset/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {
  ModelSelection,
  SessionRequestId,
  SessionSelectModelRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { BROWSER_OPERATION_PRESET_ID } from '../types.ts'
import type { DesktopBrowserKey } from './locales.ts'

/** Minimal session summary fields read during browser-task session routing. */
interface ListedSessionSummary {
  readonly id: string
  readonly blank?: boolean
  readonly retainedBy?: Readonly<Record<string, number | undefined>>
  readonly projectionValues?: {
    readonly agentPreset?: unknown
    readonly modelSelection?: unknown
  }
}

/** Minimal workspace item fields read during browser-task session routing. */
interface ListedWorkspaceItem {
  readonly workspaceId: WorkspaceId
  readonly sessionIds: readonly SessionId[]
}

/** Subset of `ui-agent-preset` seat methods needed for blank-session preset selection. */
interface AgentPresetSeatLike {
  select(id: string): Promise<string | undefined>
}

/** Subset of `remote.session` RPCs used when starting a fresh `browser-operation` session. */
interface SessionRemoteLike {
  create(request: {
    readonly workspaceId?: WorkspaceId
    readonly agentPreset?: string
  }): Promise<RemoteResult<{ readonly sessionId: SessionId }>>
  selectModel(request: SessionSelectModelRequest): Promise<RemoteResult<unknown>>
  prompt(request: {
    readonly requestId: SessionRequestId
    readonly sessionId: SessionId
    readonly mode: 'queue' | 'steer'
    readonly content: readonly [{ readonly type: 'text'; readonly text: string }]
  }): Promise<RemoteResult<unknown>>
}

/** Result of attempting to submit a browser task from the Web Operation panel. */
export type LaunchBrowserTaskResult =
  | { readonly ok: true; readonly sessionId: SessionId; readonly createdNewSession: boolean }
  | { readonly ok: false; readonly reasonKey: DesktopBrowserKey; readonly detail?: string | undefined }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readCustomModelSelection(session: ListedSessionSummary | undefined): ModelSelection | undefined {
  const projected = session?.projectionValues?.modelSelection
  if (!isRecord(projected) || !isRecord(projected.next)) return undefined
  const { provider, model, reasoningEffort } = projected.next
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  return {
    provider,
    model,
    ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
  }
}

function currentMainSession(ctx: ClientContext): ListedSessionSummary | undefined {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return undefined
  const snap = sessions.list.getSnapshot()
  for (const id of snap.ids) {
    const row = snap.byId[id]
    if (row !== undefined && (row.retainedBy.mainView ?? 0) > 0) {
      return row
    }
  }
  return undefined
}

function workspaceForSession(ctx: ClientContext, sessionId: string | undefined): WorkspaceId | undefined {
  const workspaces = ctx.get('uiWorkspace')
  void workspaces
  const workspaceService = ctx.get('workspaces') as
    | { list: { getSnapshot(): { items: readonly ListedWorkspaceItem[] } } }
    | undefined
  if (workspaceService === undefined || sessionId === undefined) return undefined
  const items = workspaceService.list.getSnapshot().items
  const owner = items.find(item => item.sessionIds.includes(SessionId(sessionId)))
  return owner?.workspaceId
}

function resolveModelToPreserve(ctx: ClientContext, session: ListedSessionSummary): ModelSelection | undefined {
  const projected = readCustomModelSelection(session)
  if (projected !== undefined) return projected
  const modelDirectories = ctx.get('modelDirectories') as
    | { directoryFor(id: SessionId): { store: { getSnapshot(): { current: ModelSelection | null } } } }
    | undefined
  if (modelDirectories === undefined) return undefined
  try {
    const dir = modelDirectories.directoryFor(SessionId(session.id))
    const selected = dir.store.getSnapshot().current
    // Only return current selection if the session actually carried a custom projection;
    // directoryFor().current falls back to the host default when unset.
    return selected !== null && session.projectionValues?.modelSelection !== undefined ? selected : undefined
  } catch (error) {
    // Missing scope binding during tear-down/handoff falls back cleanly to host default.
    void error
    return undefined
  }
}

const DEFAULT_REUSABLE_PRESETS = new Set<string>(['standard', BROWSER_OPERATION_PRESET_ID])

/**
 * Submit a structured prompt into an eligible `browser-operation` session:
 * - No connected session/workspace: refuses cleanly with `notice.workspaceRequired`.
 * - Current session is blank and mutable: selects `browser-operation` (preserving model), sets draft, submits.
 * - Current session is active or uses a non-browser preset (`minimal`, `ptc`, `data-agent`, etc.):
 *   creates a new `browser-operation` session in the same workspace, preserves custom model if set,
 *   opens it in the main view, and sends the structured prompt without touching restricted presets.
 * @param ctx - Client Cordis context.
 * @param promptText - Assembled task prompt text.
 * @param activeInputActions - Optional composer input actions for the currently mounted session.
 * @returns Launch outcome identifying the target session or localized error reason.
 */
export async function launchBrowserTask(
  ctx: ClientContext,
  promptText: string,
  activeInputActions?: InputActions,
): Promise<LaunchBrowserTaskResult> {
  const current = currentMainSession(ctx)
  if (current === undefined) {
    return { ok: false, reasonKey: 'notice.workspaceRequired' }
  }

  const currentPreset = typeof current.projectionValues?.agentPreset === 'string'
    ? current.projectionValues.agentPreset
    : undefined
  const sessionRemote = ctx.remote.session as SessionRemoteLike
  const workspaceNavigation = ctx.get('uiWorkspace')
  const customModel = resolveModelToPreserve(ctx, current)

  const canReuseBlank = current.blank === true
    && (currentPreset === undefined || DEFAULT_REUSABLE_PRESETS.has(currentPreset))

  if (canReuseBlank) {
    if (currentPreset !== BROWSER_OPERATION_PRESET_ID) {
      const seat = ctx.get('agentPresetSeat') as AgentPresetSeatLike | undefined
      if (seat === undefined) {
        return {
          ok: false,
          reasonKey: 'notice.presetUnavailable',
          detail: 'agentPresetSeat unavailable',
        }
      }
      const refusal = await seat.select(BROWSER_OPERATION_PRESET_ID)
      if (refusal !== undefined) {
        return {
          ok: false,
          reasonKey: 'notice.presetUnavailable',
          detail: refusal,
        }
      }
    }

    const sessionId = SessionId(current.id)
    if (activeInputActions !== undefined) {
      activeInputActions.setDraft(promptText)
      activeInputActions.submit()
      return { ok: true, sessionId, createdNewSession: false }
    }

    const sent = await sessionRemote.prompt({
      sessionId,
      requestId: randomUUID() as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: promptText }],
    })
    if (!sent.ok) {
      return { ok: false, reasonKey: 'notice.launchFailed', detail: sent.error.message }
    }
    return { ok: true, sessionId, createdNewSession: false }
  }

  const workspaceId = workspaceForSession(ctx, current.id)
  const created = await sessionRemote.create({
    ...(workspaceId === undefined ? {} : { workspaceId }),
    agentPreset: BROWSER_OPERATION_PRESET_ID,
  })
  if (!created.ok) {
    return { ok: false, reasonKey: 'notice.launchFailed', detail: created.error.message }
  }

  const nextId = created.value.sessionId
  if (customModel !== undefined) {
    const modelRes = await sessionRemote.selectModel({
      sessionId: nextId,
      provider: customModel.provider,
      model: customModel.model,
      ...(customModel.reasoningEffort === undefined ? {} : { reasoningEffort: customModel.reasoningEffort }),
    })
    if (!modelRes.ok) {
      return { ok: false, reasonKey: 'notice.launchFailed', detail: modelRes.error.message }
    }
  }

  workspaceNavigation?.openSession(nextId)

  const promptRes = await sessionRemote.prompt({
    sessionId: nextId,
    requestId: randomUUID() as SessionRequestId,
    mode: 'queue',
    content: [{ type: 'text', text: promptText }],
  })
  if (!promptRes.ok) {
    return { ok: false, reasonKey: 'notice.launchFailed', detail: promptRes.error.message }
  }

  return { ok: true, sessionId: nextId, createdNewSession: true }
}

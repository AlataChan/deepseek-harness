/** Source-safe Agent Teams browser registration and Remote mount lifecycle. */

import type {
  EnsureInstitutionSquadResult,
  OpenInstitutionSquadRequest,
  OpenInstitutionSquadResult,
  StartInstitutionTaskRequest,
  InstitutionSquadView,
  TeamMemberView as TeamRosterMember,
  TeamView,
  UpdateInstitutionSeatRequest,
} from '@deepseek-ai/dsh-experimental-agent-team/client'
import type {} from '@deepseek-ai/dsh-experimental-agent-team/remote'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  TeamAction, type TeamActionInjected, type TeamActionResult, type TeamTaskActionResult,
} from './TeamAction.tsx'
import {
  InstitutionSquads, type InstitutionRemoteResult, type InstitutionSquadsInjected,
} from './InstitutionSquads.tsx'
import { en, NS, zh, type TeamKey } from './locales.ts'
import { createParticipantRoomLoader } from './participant-room-loader.ts'

type AgentTeamClientContext = Omit<ClientContext, 'sessions'> & { readonly sessions: ISessions }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Agent Teams roster and task-board copy. */
    'agent-team': TeamKey
  }
}

/** Required browser services for RPC, navigation, slots, and localized copy. */
export const inject = ['sessions', 'remote', 'remote.session', 'slots', 'locale', 'uiWorkspace']

function registerUi(ctx: ClientContext): void {
  const clientCtx = ctx as unknown as AgentTeamClientContext
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-ui-agent-team: dictionaries')
  const sessions = clientCtx.sessions
  const leadSessionId = (sessionId: SessionId): SessionId => {
    const address = sessions.subagentAddress(sessionId)
    return address?.parentSessionId ?? sessionId
  }

  const actions: TeamActionInjected = {
    async load(sessionId): Promise<TeamActionResult<TeamView>> {
      return await ctx.remote.agentTeams.view(leadSessionId(sessionId))
    },
    async createTask(sessionId, input): Promise<TeamTaskActionResult> {
      return await ctx.remote.agentTeams.createTask(leadSessionId(sessionId), input)
    },
    async updateTask(sessionId, input) {
      const { owner, ...rest } = input
      return await ctx.remote.agentTeams.updateTask(leadSessionId(sessionId), {
        ...rest,
        ...owner === undefined ? {} : { owner },
      })
    },
    async openTeammate(sessionId: SessionId, member: TeamRosterMember): Promise<void> {
      if (member.role !== 'teammate') return
      const parentSessionId = leadSessionId(sessionId)
      await sessions.refreshProjections(parentSessionId)
      if ((sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView ?? 0) === 0) return
      ctx.uiWorkspace.openSession({ parentSessionId, childSessionId: member.id, mode: 'continuable' })
    },
    async readHtmlPreview(sessionId, path) {
      return await ctx.remote.agentTeams.readHtmlPreview(leadSessionId(sessionId), { path })
    },
    async openWorkspacePath(path) {
      return await ctx.remote.session.openWorkspacePath({ path })
    },
    participantRoom: createParticipantRoomLoader(ctx),
  }

  ctx.slots.inject(
    'conversation.session.header.actions',
    () => ctx.slots.register({
      name: 'conversation.session.header.actions',
      id: 'agent-team',
      order: 10,
      locale: NS,
      inject: () => actions,
    }, TeamAction),
  )

  type InstitutionTeamsRemote = {
    listInstitutionSquads: () => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
    listInstitutionSquadsForWorkspace?: (
      request?: { readonly workspaceId?: string },
    ) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
    openInstitutionSquad?: (
      request: OpenInstitutionSquadRequest,
    ) => Promise<InstitutionRemoteResult<OpenInstitutionSquadResult>>
    updateInstitutionSeat: (
      request: UpdateInstitutionSeatRequest,
    ) => Promise<InstitutionRemoteResult<InstitutionSquadView[]>>
    startInstitutionTask: (request: StartInstitutionTaskRequest) => Promise<InstitutionRemoteResult<EnsureInstitutionSquadResult>>
  }
  type SessionCatalogRemote = {
    modelCatalog: () => Promise<InstitutionRemoteResult<ModelCatalog>>
  }
  const teams = ctx.remote.agentTeams as InstitutionTeamsRemote
  const sessionRemote = ctx.remote.session as SessionCatalogRemote
  const openInstitutionSquad = teams.openInstitutionSquad
  const squads: InstitutionSquadsInjected = {
    list: workspaceId =>
      workspaceId !== undefined && teams.listInstitutionSquadsForWorkspace
        ? teams.listInstitutionSquadsForWorkspace({ workspaceId })
        : teams.listInstitutionSquads(),
    startTask: request => teams.startInstitutionTask(request),
    ...(openInstitutionSquad === undefined
      ? {}
      : { openSquad: request => openInstitutionSquad(request) }),
    updateSeat: request => teams.updateInstitutionSeat(request),
    models: () => sessionRemote.modelCatalog(),
    openSession: (sessionId) => { ctx.uiWorkspace.openSession(sessionId) },
  }
  ctx.slots.inject(
    'conversation.hero.agentTeam',
    () => ctx.slots.register({
      name: 'conversation.hero.agentTeam',
      locale: NS,
      inject: () => squads,
      children: {
        'conversation.hero.agentTeam.card': { kind: 'list', scope: 'root' },
      },
    }, InstitutionSquads),
  )
}

/**
 * Mount one generated Team Remote contribution, then register its browser UI.
 * @param ctx - Client Context carrying navigation, locale, slot, and Remote services.
 * @param contribution - generated Team descriptors selected by the browser entry.
 * @returns disposer for both the UI registrations and Remote namespace.
 */
export async function mountAgentTeamUi(
  ctx: ClientContext,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['sessions', 'remote.agentTeams', 'slots', 'locale'], registerUi)
  try {
    await ui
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

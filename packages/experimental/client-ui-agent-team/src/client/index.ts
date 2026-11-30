/** Browser entry binding the generated Team Remote artifact to its Client UI. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { mountAgentTeamUi } from './mount.ts'

export { inject } from './mount.ts'
export { TeamAction } from './TeamAction.tsx'
export { ParticipantRoom } from './ParticipantRoom.tsx'
export { createParticipantRoomLoader } from './participant-room-loader.ts'
export { TeamAvatar, resolveRoomCharacter, roomCharacterIds, roomCharacterPortrait } from './TeamAvatar.tsx'
export { useTeamRoomSeats } from './team-room-seats.ts'
export { TeamTopology, teamRoomCopy } from './TeamTopology.tsx'
export {
  SQUADS_FOLDED_KEY, readSquadsFolded, writeSquadsFolded,
} from './InstitutionSquads.tsx'
export type { TeamTopologyCopy, TeamTopologyProps, TeamRoomView, TeamRoomMember } from './TeamTopology.tsx'
export type { TeamActionInjected, TeamActionProps, TeamActionResult } from './TeamAction.tsx'
export type {
  ParticipantBoardTaskView,
  ParticipantInteractionView,
  ParticipantRoomLoader,
  ParticipantRoomSnapshot,
  ParticipantSeatView,
  ParticipantTaskChoice,
} from './ParticipantRoom.tsx'
export type {
  InstitutionSquadsInjected, InstitutionSquadsProps, SquadFoldStorage,
} from './InstitutionSquads.tsx'
export type { TeamKey } from './locales.ts'

/**
 * Mount the generated Team Remote contribution and its browser UI.
 * Kept free of static `/remote` artifact imports so source-plane component imports
 * (`TeamAvatar`, `TeamTopology`) work on an unbuilt tree; built `lib/client.js`
 * statically inlines the Remote contribution via `./entry.ts`.
 * @param ctx - browser Cordis context.
 * @returns async cleanup disposer for both UI slots and the Remote namespace.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const remoteSpecifier = ['@deepseek-ai/dsh-experimental-agent-team', 'remote'].join('/')
  const mod = await import(/* @vite-ignore */ remoteSpecifier) as { readonly default: TypertRemoteContribution }
  return await mountAgentTeamUi(ctx, mod.default)
}

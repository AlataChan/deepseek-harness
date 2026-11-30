/** Browser entry binding the generated Team Remote artifact to its Client UI. */

import agentTeamsRemote from '@deepseek-ai/dsh-experimental-agent-team/remote'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { mountAgentTeamUi } from './mount.ts'

export { inject } from './mount.ts'
export { TeamAction } from './TeamAction.tsx'
export { ParticipantRoom } from './ParticipantRoom.tsx'
export { createParticipantRoomLoader } from './participant-room-loader.ts'
export { TeamAvatar, resolveRoomCharacter, roomCharacterIds, roomCharacterPortrait } from './TeamAvatar.tsx'
export { useTeamRoomSeats } from './team-room-seats.ts'
export { TeamTopology, teamRoomCopy } from './TeamTopology.tsx'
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
export type { InstitutionSquadsInjected, InstitutionSquadsProps } from './InstitutionSquads.tsx'
export type { TeamKey } from './locales.ts'

/** Mount the generated Team Remote contribution and its browser UI. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountAgentTeamUi(ctx, agentTeamsRemote)
}

/** Built browser bundle entry binding the generated Team Remote artifact to its Client UI. */

import agentTeamsRemote from '@deepseek-ai/dsh-experimental-agent-team/remote'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { mountAgentTeamUi } from './mount.ts'

export {
  inject,
  TeamAction,
  ParticipantRoom,
  createParticipantRoomLoader,
  TeamAvatar,
  resolveRoomCharacter,
  roomCharacterIds,
  roomCharacterPortrait,
  useTeamRoomSeats,
  TeamTopology,
  teamRoomCopy,
  SQUADS_FOLDED_KEY,
  readSquadsFolded,
  writeSquadsFolded,
} from './index.ts'
export type {
  TeamTopologyCopy,
  TeamTopologyProps,
  TeamRoomView,
  TeamRoomMember,
  TeamActionInjected,
  TeamActionProps,
  TeamActionResult,
  ParticipantBoardTaskView,
  ParticipantInteractionView,
  ParticipantRoomLoader,
  ParticipantRoomSnapshot,
  ParticipantSeatView,
  ParticipantTaskChoice,
  InstitutionSquadsInjected,
  InstitutionSquadsProps,
  SquadFoldStorage,
  TeamKey,
} from './index.ts'

/**
 * Mount the generated Team Remote contribution and its browser UI.
 * @param ctx - browser Cordis context.
 * @returns async cleanup disposer for both UI slots and the Remote namespace.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountAgentTeamUi(ctx, agentTeamsRemote)
}

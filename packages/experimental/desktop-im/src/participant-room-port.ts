/**
 * Desktop-side view of the room port. The Linux runtime owns the implementation.
 * This module only checks that a connected port exists. It does not invent task data.
 */
import {
  isParticipantRoomPort,
  type ParticipantRoomPort,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'

export { isParticipantRoomPort, type ParticipantRoomPort }

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present when this process can reach the standing-team room directly. */
    imParticipantRoom?: ParticipantRoomPort
  }
}

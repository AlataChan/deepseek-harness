/** Shared portrait and seat artwork for people shown across Team and assistant views. */
import type { TeamMemberView } from '@deepseek-ai/dsh-experimental-agent-team/client'
import * as art from './team-room-art.ts'
import css from './TeamAction.module.css'

/** Preset identifiers selectable in the assistant avatar picker. */
export const roomCharacterIds = ['curl', 'bob', 'suit', 'glasses', 'hat', 'host'] as const
type Character = typeof roomCharacterIds[number]

const people = {
  curl: { portrait: art.ROOM_PORTRAIT_CURL_URL, seated: art.ROOM_SEATED_CURL_URL,
    side: art.ROOM_ROUNDTABLE_CURL_URL, rear: art.ROOM_REAR_CURL_URL },
  bob: { portrait: art.ROOM_PORTRAIT_BOB_URL, seated: art.ROOM_SEATED_BOB_URL,
    side: art.ROOM_ROUNDTABLE_BOB_URL, rear: art.ROOM_REAR_BOB_URL },
  suit: { portrait: art.ROOM_PORTRAIT_SUIT_URL, seated: art.ROOM_SEATED_SUIT_URL,
    side: art.ROOM_SIDE_SUIT_URL, rear: art.ROOM_ROUNDTABLE_SUIT_URL },
  glasses: { portrait: art.ROOM_PORTRAIT_GLASSES_URL, seated: art.ROOM_SEATED_GLASSES_URL,
    side: art.ROOM_SIDE_GLASSES_URL, rear: art.ROOM_ROUNDTABLE_GLASSES_URL },
  hat: { portrait: art.ROOM_PORTRAIT_HAT_URL, seated: art.ROOM_SEATED_HAT_URL,
    side: art.ROOM_SIDE_HAT_URL, rear: art.ROOM_REAR_HAT_URL },
  host: { portrait: art.ROOM_PORTRAIT_HOST_URL, seated: art.ROOM_SEATED_HOST_URL,
    side: art.ROOM_SIDE_HOST_URL, rear: art.ROOM_REAR_HOST_URL },
}

const legacy = new Map<string, Character>([
  ['sea-whale', 'host'], ['sea-seal', 'bob'], ['sea-seal-apricot', 'curl'], ['sea-jelly', 'bob'], ['sea-crab', 'curl'],
  ['bot-sprout', 'suit'], ['bot-coral', 'glasses'], ['bot-bunny', 'suit'], ['bot-wink', 'glasses'], ['bot-reader', 'glasses'],
])

/**
 * Resolve a saved portrait and a stable automatic choice for one assistant.
 * @param avatar - saved character preset or automatic choice.
 * @param identity - enduring profile identity, or preview name before creation.
 * @returns the character used in both compact and seated presentations.
 */
export function resolveRoomCharacter(avatar: string | undefined, identity: string): Character {
  const key = avatar?.startsWith('character:') ? avatar.slice('character:'.length) : ''
  const explicit = roomCharacterIds.find(id => id === key) ?? legacy.get(key)
  if (explicit !== undefined) return explicit
  let hash = 0
  for (const char of identity.normalize('NFC')) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  return roomCharacterIds[hash % roomCharacterIds.length] ?? 'host'
}

/**
 * Get the shared portrait artwork for one known character.
 * @param character - resolved local character identifier.
 * @returns bundled WebP portrait URL.
 */
export function roomCharacterPortrait(character: Character): string {
  return people[character].portrait
}

/** Render a member's resolved character in the view required by this seat.
 * @param props - member profile, seat position, and display surface.
 * @returns decorative bundled artwork beside the member's visible name.
 */
export function TeamAvatar({ member, slot, seated = false, towardTable = false, className }: {
  member: Pick<TeamMemberView, 'role' | 'appearance'> & { readonly id: string }
  slot: number
  seated?: boolean
  towardTable?: boolean
  className?: string | undefined
}) {
  const index = (Math.max(0, slot) + roomCharacterIds.length - 1) % roomCharacterIds.length
  const character = member.appearance
    ? resolveRoomCharacter(member.appearance.avatar, member.appearance.id)
    : member.role === 'lead' ? 'host' : roomCharacterIds[index] ?? 'curl'
  const images = people[character]
  const position = slot % 5
  const roundtable = seated && towardTable && member.role !== 'lead'
  const coordinator = seated && towardTable && member.role === 'lead'
  const rear = position >= 3
  const mirror = roundtable && (position === 2 || position === 4)
  const ordinary = seated && member.role === 'teammate' ? images.seated : images.portrait
  const coordinatorArt = character === 'host' ? art.ROOM_HOST_COORDINATOR_FIGURE_URL : images.seated
  const src = roundtable ? rear ? images.rear : images.side : coordinator ? coordinatorArt : ordinary
  return <img
    className={className ?? (seated ? css.roomWorker : css.avatar)}
    src={src}
    alt=""
    draggable={false}
    data-room-character={character}
    data-room-pose={roundtable ? 'roundtable' : coordinator ? 'coordinator' : undefined}
    data-room-mirror={mirror ? '' : undefined}
    data-portrait-member-id={member.id}
  />
}

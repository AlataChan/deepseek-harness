/** Stable positions shared by the Team Room and its member lists. */
import { useEffect, useRef } from 'react'

type RoomRoster = {
  readonly key?: string
  readonly members: readonly { readonly id: string; readonly role: 'lead' | 'teammate' }[]
}

function readSeatIds(teamKey: string): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(`dsh.client.agent-team.seats:${teamKey}`) ?? '[]')
    if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string')) return []
    const occupied = ids.filter(id => id !== '')
    return new Set(occupied).size === occupied.length ? ids : []
  } catch (error) {
    // Storage can be unavailable or contain an invalid preference.
    void error
    return []
  }
}

function assignSeats(members: RoomRoster['members'], previous: readonly string[]): string[] {
  const live = new Set(members.map(member => member.id))
  const ids = previous.map(id => live.has(id) ? id : '')
  const lead = members.find(member => member.role === 'lead')
  if (lead !== undefined && ids[0] !== lead.id) {
    const displaced = ids[0]
    const oldLead = ids.indexOf(lead.id)
    if (oldLead >= 0) ids[oldLead] = ''
    ids[0] = lead.id
    if (displaced !== undefined && displaced !== '') ids.push(displaced)
  }
  for (const member of members) {
    if (ids.includes(member.id)) continue
    const vacancy = ids.indexOf('')
    if (vacancy < 0) ids.push(member.id)
    else ids[vacancy] = member.id
  }
  return ids
}

/**
 * Compute stable Team Room seat IDs from the current roster and any previously
 * persisted browser-session seat assignment without mutating storage.
 * @param roster - team identity and active roster.
 * @returns member IDs by seat index, with empty strings for vacancies.
 */
export function resolveTeamRoomSeats(roster: RoomRoster): readonly string[] {
  const teamKey = roster.key ?? roster.members.find(member => member.role === 'lead')?.id ?? roster.members[0]?.id ?? ''
  return assignSeats(roster.members, teamKey === '' ? [] : readSeatIds(teamKey))
}

/** Keep surviving members at their existing seats and reuse vacancies for new members.
 * @param roster - team identity and roster, or null while the room is closed.
 * @returns member IDs by seat index, with empty strings for vacancies.
 */
export function useTeamRoomSeats(roster: RoomRoster | null): readonly string[] {
  const cache = useRef<{ key: string; ids: readonly string[] }>({ key: '', ids: [] })
  const teamKey = roster?.key ?? roster?.members.find(member => member.role === 'lead')?.id ?? roster?.members[0]?.id ?? ''
  const previous = cache.current.key === teamKey ? cache.current.ids : readSeatIds(teamKey)
  const ids = roster === null ? previous : assignSeats(roster.members, previous)
  useEffect(() => {
    if (roster === null || teamKey === '') return
    cache.current = { key: teamKey, ids }
    try {
      sessionStorage.setItem(`dsh.client.agent-team.seats:${teamKey}`, JSON.stringify(ids))
    } catch (error) {
      // Keep the in-memory seat assignment when storage is unavailable.
      void error
    }
  }, [ids, roster, teamKey])
  return ids
}

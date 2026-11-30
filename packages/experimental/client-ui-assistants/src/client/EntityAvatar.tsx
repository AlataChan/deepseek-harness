/** Local avatars shared by assistant and standing-team surfaces. */
import {
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
  IconDeliverDocRegular,
  IconThinkOutlineRegular,
  IconSparkleRegular,
  IconGlobeOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useId } from 'react'
import type { AssistantLocaleKey } from './locales.ts'
import {
  resolveRoomCharacter, roomCharacterIds, roomCharacterPortrait,
} from '@deepseek-ai/dsh-experimental-client-ui-agent-team/client'
import css from './EntityAvatar.module.css'

/** Special value that leaves a personal portrait assigned to the profile's stable identity. */
export const DEFAULT_AVATAR = 'character:auto'
/** Default badge for team definitions. */
export const DEFAULT_TEAM_AVATAR = 'icon:team'

const labels = {
  curl: 'avatarPortraitCurl', bob: 'avatarPortraitBob', suit: 'avatarPortraitSuit',
  glasses: 'avatarPortraitGlasses', hat: 'avatarPortraitHat', host: 'avatarPortraitHost',
} as const satisfies Record<typeof roomCharacterIds[number], AssistantLocaleKey>

const legacyPresets = [
  { id: 'person', localeKey: 'avatarPerson', Icon: IconUserOutlineRegular },
  { id: 'team', localeKey: 'avatarTeam', Icon: IconUsersOutlineRegular },
  { id: 'document', localeKey: 'avatarDocument', Icon: IconDeliverDocRegular },
  { id: 'idea', localeKey: 'avatarIdea', Icon: IconThinkOutlineRegular },
  { id: 'sparkles', localeKey: 'avatarSparkles', Icon: IconSparkleRegular },
  { id: 'globe', localeKey: 'avatarGlobe', Icon: IconGlobeOutlineRegular },
] as const

function teamBadgeCharacters(seed: number) {
  const choices = [...roomCharacterIds]
  return Array.from({ length: 5 }, () => {
    const index = seed % choices.length
    seed = Math.floor(seed / choices.length)
    return choices.splice(index, 1)[0] ?? 'host'
  })
}

/** Avatar display fields and a stable identity for automatic portraits. */
export interface EntityAvatarProps {
  name: string
  avatar?: string | undefined
  identity?: string | undefined
  team?: boolean | undefined
  small?: boolean | undefined
}

/**
 * Render a local character, historical icon, or grapheme-safe initials without external requests.
 * @param props - Name and persisted preset selection.
 * @returns Decorative avatar; the adjacent entity name supplies its accessible label.
 */
export function EntityAvatar({ name, avatar, identity = name, team, small }: EntityAvatarProps) {
  const words = name.trim().split(/\s+/u).filter(Boolean)
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const glyphs = (text: string) => Array.from(segmenter.segment(text), part => part.segment)
  const initials = (
    words.length > 1 ? `${glyphs(words[0] ?? '')[0] ?? ''}${glyphs(words.at(-1) ?? '')[0] ?? ''}` : glyphs(name.trim()).slice(0, 2).join('')
  ).toLocaleUpperCase()
  let hash = 0
  for (const char of identity.normalize('NFC')) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  const resolvedAvatar = team && (avatar === undefined || avatar.startsWith('character:')) ? DEFAULT_TEAM_AVATAR : avatar
  const character = !team && (resolvedAvatar === undefined || resolvedAvatar.startsWith('character:'))
    ? resolveRoomCharacter(resolvedAvatar, identity) : undefined
  const preset = legacyPresets.find(item => resolvedAvatar === `icon:${item.id}`)
  const Icon = preset?.Icon
  const teamBadge = team && resolvedAvatar === DEFAULT_TEAM_AVATAR
  const faces = teamBadge ? teamBadgeCharacters(hash) : []
  const color = (teamBadge ? hash >>> 12 : hash) % 6
  const classes = [css.avatar, css[`color${color}`], character && css.character, teamBadge && css.teamBadge, small && css.small]
  return (
    <span
      aria-hidden="true"
      className={classes.filter(Boolean).join(' ')}
      data-team-badge={teamBadge ? 'orbit' : undefined}
      data-avatar={character ? `character:${character}` : preset ? `icon:${preset.id}` : 'initials'}
    >
      {teamBadge ? faces.map((face, index) => (
        <img key={face} src={roomCharacterPortrait(face)} data-badge-face={face}
          data-badge-position={index === 0 ? 'center' : 'outer'} alt="" />
      ))
        : character ? <img src={roomCharacterPortrait(character)} data-character={character} alt="" />
          : Icon ? <Icon /> : initials || <IconUserOutlineRegular />}
    </span>
  )
}

/** Avatar selector fields shared by creation and editing forms. */
export interface AvatarPickerProps extends EntityAvatarProps {
  t: (key: AssistantLocaleKey) => string
  value: string
  onChange: (value: string) => void
  disabled?: boolean | undefined
}

/**
 * Select a person or team badge, retaining initials and saved icons.
 * @param props - Current selection, preview name, locale and change callback.
 * @returns Accessible radio controls that do not submit their enclosing form.
 */
export function AvatarPicker({ name, identity = name, team, value, onChange, disabled, t }: AvatarPickerProps) {
  const groupId = useId()
  const legacy = legacyPresets.find(item => value === `icon:${item.id}` && (!team || item.id !== 'team'))
  const selected = team && value.startsWith('character:') ? DEFAULT_TEAM_AVATAR
    : !team && value.startsWith('character:') && value !== DEFAULT_AVATAR
      ? `character:${resolveRoomCharacter(value, identity)}` : value
  const choice = (selection: string, label: AssistantLocaleKey) => (
    <label className={css.choice} key={selection}>
      <input
        type="radio"
        name={groupId}
        checked={selected === selection}
        onChange={() => {
          onChange(selection)
        }}
      />
      <EntityAvatar name={name} identity={identity} avatar={selection} team={team} />
      <span>{t(label)}</span>
    </label>
  )
  return (
    <fieldset className={css.picker} disabled={disabled}>
      <legend>{t('avatar')}</legend>
      {!team && (
        <div className={css.series} role="group" aria-label={t('avatarPeople')}>
          <div className={css.options}>{roomCharacterIds.map(id => choice(`character:${id}`, labels[id]))}</div>
        </div>
      )}
      <div className={css.otherOptions}>
        {team ? choice(DEFAULT_TEAM_AVATAR, 'avatarTeamPortraits') : choice(DEFAULT_AVATAR, 'avatarAutomatic')}
        {choice('', 'avatarInitials')}
        {legacy && choice(`icon:${legacy.id}`, 'avatarSavedIcon')}
      </div>
    </fieldset>
  )
}

/**
 * Hero capability strip above the composer: renders up to four user-pinnable
 * capability cards and a floating More capabilities popover (`<Menu portal align="end">`)
 * backed by validated `localStorage` persistence. Contributed actions arrive through
 * the fork-owned `conversation.hero.capabilities.item` slot and render individually
 * via `renderSlot(..., { only: id })`.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  IconChevronDownOutlineRegular,
  IconDeliverDocRegular,
  IconPinOutlineRegular,
  Menu,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import css from './CapabilitiesMenu.module.css'

/** The fork-owned item slot the strip enumerates and renders capability entries from. */
export const CAPABILITIES_ITEM_SLOT = 'conversation.hero.capabilities.item'

/** Versioned `localStorage` key persisting the user's pinned capability entry IDs. */
export const CAPABILITY_PINS_KEY = 'dsh.hero.capability-pins.v1'

/** Maximum number of capability cards pinned below the Hero composer. */
export const MAX_PINNED_CAPABILITIES = 4

/** Seeded default pinned capability IDs when storage is absent or invalid. */
export const DEFAULT_CAPABILITY_PINS = [
  'desktop-ask-data.data',
  'desktop-ask-knowledge',
  'desktop-media.video',
  'commerce-mode.ngo',
] as const

/** Minimal storage face needed to persist pinned capability IDs. */
export type CapabilityPinStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Registered capability item metadata enumerated from `entriesOfSlot`. */
export interface CapabilityEntryMeta {
  /** Stable slot entry id used for pinning and `renderSlot(..., { only })`. */
  readonly id: string
  /** Localized display label resolved via `resolveSlotLabel`. */
  readonly label: string
}

/** Owner props handed to every contributed capability entry. */
export interface CapabilitiesItemOwnerProps {
  /** Close the overflow menu before the entry acts (no-op on pinned cards). */
  readonly close: () => void
  /** Presentation surface: pinned card below the composer or row inside the overflow menu. */
  readonly presentation: 'card' | 'row'
  /** True while the Hero composer cannot send yet (cold start or missing workspace). */
  readonly inert: boolean
  /** Open the shared Hero Workspace picker when an action requires a bound workspace. */
  readonly onRequestWorkspace: () => void
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** One contributed action inside the Hero capability strip and More menu. */
    'conversation.hero.capabilities.item': {
      kind: 'list'
      scope: 'session-maybe'
      owner: CapabilitiesItemOwnerProps
    }
  }
}

/**
 * Parse and validate persisted capability pin IDs from browser storage.
 * Falls back to {@link DEFAULT_CAPABILITY_PINS} when storage is unavailable,
 * absent, malformed JSON, or not an array.
 * @param storage - optional `Storage` handle (defaults to `window.localStorage` when available).
 * @returns deduplicated non-empty string IDs capped at {@link MAX_PINNED_CAPABILITIES}.
 */
export function readCapabilityPins(storage?: CapabilityPinStorage): readonly string[] {
  const target = storage ?? defaultStorage()
  if (target === undefined) return [...DEFAULT_CAPABILITY_PINS]
  let raw: string | null
  try {
    raw = target.getItem(CAPABILITY_PINS_KEY)
  } catch (error: unknown) {
    // Privacy-hardened browsers can deny localStorage access; fall back to defaults.
    void error
    return [...DEFAULT_CAPABILITY_PINS]
  }
  if (raw === null) return [...DEFAULT_CAPABILITY_PINS]
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    // Corrupted JSON falls back cleanly to the seeded default pins.
    void error
    return [...DEFAULT_CAPABILITY_PINS]
  }
  if (!Array.isArray(parsed)) return [...DEFAULT_CAPABILITY_PINS]
  const seen = new Set<string>()
  const valid: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    valid.push(trimmed)
    if (valid.length >= MAX_PINNED_CAPABILITIES) break
  }
  return valid
}

function normalizeCapabilityPins(ids: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const id of ids) {
    const trimmed = id.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
    if (normalized.length >= MAX_PINNED_CAPABILITIES) break
  }
  return normalized
}

/**
 * Persist validated capability pin IDs to browser storage.
 * @param ids - ordered pin IDs to normalize and save.
 * @param storage - optional `Storage` handle.
 */
export function writeCapabilityPins(ids: readonly string[], storage?: CapabilityPinStorage): void {
  const target = storage ?? defaultStorage()
  if (target === undefined) return
  const normalized = normalizeCapabilityPins(ids)
  try {
    target.setItem(CAPABILITY_PINS_KEY, JSON.stringify(normalized))
  } catch (error: unknown) {
    // Keep the current window usable when storage quota or privacy mode refuses writes.
    void error
  }
}

/**
 * Resolve visible pinned entry IDs against currently registered capability entries,
 * skipping unknown or temporarily absent IDs without mutating stored preferences.
 * @param pinnedIds - stored user pin IDs in priority order.
 * @param entries - currently registered capability items.
 * @returns visible pinned IDs capped at {@link MAX_PINNED_CAPABILITIES}.
 */
export function resolvePinnedCapabilities(
  pinnedIds: readonly string[],
  entries: readonly CapabilityEntryMeta[],
): readonly string[] {
  const known = new Set(entries.map(entry => entry.id))
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of pinnedIds) {
    if (!known.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_PINNED_CAPABILITIES) break
  }
  return out
}

/**
 * Compute the next stored capability pin list after toggling one live entry.
 * Unpinning removes only `id`, keeping temporarily absent or unknown IDs intact.
 * Pinning appends `id` when fewer than {@link MAX_PINNED_CAPABILITIES} IDs are stored;
 * if all four stored positions are already claimed while a visible slot is free, it
 * explicitly evicts the oldest unavailable ID so disabled or unknown entries never
 * deadlock pinning live capabilities.
 * @param current - stored user pin IDs in priority order.
 * @param id - live capability entry ID being toggled.
 * @param entries - currently registered capability items.
 * @returns deduplicated stored pin IDs capped at {@link MAX_PINNED_CAPABILITIES}.
 */
export function toggleCapabilityPin(
  current: readonly string[],
  id: string,
  entries: readonly CapabilityEntryMeta[],
): readonly string[] {
  const known = new Set(entries.map(entry => entry.id))
  const normalized = normalizeCapabilityPins(current)
  if (normalized.includes(id)) {
    return normalized.filter(item => item !== id)
  }
  if (!known.has(id)) return normalized
  if (resolvePinnedCapabilities(normalized, entries).length >= MAX_PINNED_CAPABILITIES) {
    return normalized
  }
  if (normalized.length < MAX_PINNED_CAPABILITIES) {
    return [...normalized, id]
  }
  const dropIndex = normalized.findIndex(item => !known.has(item))
  if (dropIndex < 0) return normalized
  return [
    ...normalized.slice(0, dropIndex),
    ...normalized.slice(dropIndex + 1),
    id,
  ]
}

function defaultStorage(): CapabilityPinStorage | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage
  } catch (error: unknown) {
    // Accessing window.localStorage can throw under strict browser privacy policies.
    void error
    return undefined
  }
}

const NOOP_CLOSE = (): void => {}

/** Dependencies injected into {@link CapabilityStrip} by `desktop-ask-data`. */
export interface CapabilityStripInjected {
  /** Live list of registered capability entries enumerated from `entriesOfSlot`. */
  readonly entries: ObservableSnapshot<readonly CapabilityEntryMeta[]>
  /** Optional storage override for deterministic unit testing. */
  readonly storage?: CapabilityPinStorage | undefined
}

/** Full props of the Hero capability strip below the composer. */
export type CapabilityStripProps =
  PropsRuntime<'conversation.hero.belowComposer'>
  & InjectFace<CapabilityStripInjected>
  & PropsRenderSlots<typeof CAPABILITIES_ITEM_SLOT>
  & PropsLocale<'desktop-ask-data'>

/**
 * Render up to four user-pinned capability cards below the Hero composer plus
 * a floating `更多能力` popover with pin toggles.
 * @param props - owner inert/workspace state, live entries snapshot, slot renderer, and locale.
 * @returns the capability strip, or `null` when no capabilities are registered.
 */
export function CapabilityStrip({
  inert, onRequestWorkspace, entries: entriesSource, storage, renderSlot, t,
}: CapabilityStripProps) {
  const entries = useSyncExternalStore(entriesSource.subscribe, entriesSource.getSnapshot)
  const [moreOpen, setMoreOpen] = useState(false)
  const [pinnedIds, setPinnedIds] = useState<readonly string[]>(() => readCapabilityPins(storage))
  const pinnedRef = useRef<readonly string[]>(pinnedIds)
  pinnedRef.current = pinnedIds

  useEffect(() => {
    const loaded = readCapabilityPins(storage)
    pinnedRef.current = loaded
    setPinnedIds(loaded)
  }, [storage])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = (event: StorageEvent): void => {
      if (event.key === CAPABILITY_PINS_KEY || event.key === null) {
        const loaded = readCapabilityPins(storage)
        pinnedRef.current = loaded
        setPinnedIds(loaded)
      }
    }
    window.addEventListener('storage', sync)
    return () => { window.removeEventListener('storage', sync) }
  }, [storage])

  if (entries.length === 0) return null

  const visiblePinnedIds = resolvePinnedCapabilities(pinnedIds, entries)
  const visiblePinnedSet = new Set(visiblePinnedIds)
  const atLimit = visiblePinnedIds.length >= MAX_PINNED_CAPABILITIES
  const closeMore = (): void => { setMoreOpen(false) }

  const togglePin = (id: string): void => {
    const current = pinnedRef.current
    const next = toggleCapabilityPin(current, id, entries)
    if (next.length === current.length && next.every((item, index) => item === current[index])) {
      return
    }
    pinnedRef.current = next
    setPinnedIds(next)
    writeCapabilityPins(next, storage)
  }

  return (
    <section
      className={css.strip}
      data-capability-strip=""
      aria-label={t('capabilities.title')}
    >
      <div className={css.header}>
        <span className={css.heading}>{t('capabilities.title')}</span>
        <Menu
          open={moreOpen}
          onClose={closeMore}
          align="end"
          portal
          items={[
            {
              type: 'label',
              id: 'pin-count',
              text: t('capabilities.pinCount', {
                count: String(visiblePinnedIds.length),
                max: String(MAX_PINNED_CAPABILITIES),
              }),
            },
          ]}
          anchor={(
            <button
              type="button"
              className={css.moreButton}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              data-capability-more=""
              onClick={() => { setMoreOpen(value => !value) }}
            >
              <span>{t('capabilities.more')}</span>
              <IconChevronDownOutlineRegular className={css.chevron} />
            </button>
          )}
        >
          {entries.map((entry) => {
            const pinned = visiblePinnedSet.has(entry.id)
            const pinDisabled = !pinned && atLimit
            const pinLabel = pinned
              ? t('capabilities.unpin', { name: entry.label })
              : t('capabilities.pin', { name: entry.label })
            return (
              <div key={entry.id} className={css.menuRow} data-capability-menu-row={entry.id}>
                <div className={css.menuAction}>
                  {renderSlot(CAPABILITIES_ITEM_SLOT, {
                    close: closeMore,
                    presentation: 'row',
                    inert,
                    onRequestWorkspace,
                  }, { only: entry.id })}
                </div>
                <button
                  type="button"
                  className={css.pinButton}
                  aria-pressed={pinned}
                  aria-label={pinLabel}
                  title={pinDisabled
                    ? t('capabilities.pinLimit', { max: String(MAX_PINNED_CAPABILITIES) })
                    : pinLabel}
                  disabled={pinDisabled}
                  data-capability-pin={entry.id}
                  onClick={(event) => {
                    event.stopPropagation()
                    togglePin(entry.id)
                  }}
                >
                  <IconPinOutlineRegular size={14} />
                </button>
              </div>
            )
          })}
        </Menu>
      </div>
      {visiblePinnedIds.length > 0 && (
        <div className={css.grid} data-capability-grid="">
          {visiblePinnedIds.map(id => (
            <div key={id} className={css.cardCell} data-capability-card={id}>
              {renderSlot(CAPABILITIES_ITEM_SLOT, {
                close: NOOP_CLOSE,
                presentation: 'card',
                inert,
                onRequestWorkspace,
              }, { only: id })}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** Actions injected into the ask-data capability item. */
export interface AskDataCapabilityItemInjected {
  /** Open or close the ask-data data-source gate. */
  readonly openData: () => void
}

/** Full props of the `desktop-ask-data.data` capability item. */
export type AskDataCapabilityItemProps =
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<AskDataCapabilityItemInjected>
  & PropsLocale<'desktop-ask-data'>

/**
 * Render the 问数据 entry as either a pinned card or an overflow menu row.
 * @param props - owner presentation/close callbacks, gate opener, and locale.
 * @returns the capability card or menu row.
 */
export function AskDataCapabilityItem({
  close, presentation, openData, t,
}: AskDataCapabilityItemProps) {
  const act = (): void => {
    close()
    openData()
  }
  if (presentation === 'card') {
    return (
      <button
        type="button"
        data-capability-card-button=""
        data-capability-id="desktop-ask-data.data"
        onClick={act}
      >
        <span data-capability-card-head="">
          <IconDeliverDocRegular size={15} />
          <span data-capability-card-title="">{t('chip')}</span>
        </span>
        <span data-capability-card-hint="">{t('capabilities.dataHint')}</span>
      </button>
    )
  }
  return (
    <MenuItemButton icon={<IconDeliverDocRegular size={14} />} onSelect={act}>
      {t('chip')}
    </MenuItemButton>
  )
}

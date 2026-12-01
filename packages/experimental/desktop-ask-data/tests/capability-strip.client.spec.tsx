// @vitest-environment jsdom
/**
 * CapabilityStrip & OctopusHeroHeadline tests: workspace-bound headline copy,
 * seeded 4-card pins, validated `dsh.hero.capability-pins.v1` persistence,
 * malformed/unknown/absent ID handling, 4-card cap, floating More popover, and
 * `inert` / `onRequestWorkspace` forwarding.
 */

import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  AskDataCapabilityItem,
  CAPABILITY_PINS_KEY,
  CapabilityStrip,
  DEFAULT_CAPABILITY_PINS,
  MAX_PINNED_CAPABILITIES,
  OctopusHeroHeadline,
  readCapabilityPins,
  resolvePinnedCapabilities,
  toggleCapabilityPin,
  writeCapabilityPins,
  type AskDataCapabilityItemProps,
  type CapabilitiesItemOwnerProps,
  type CapabilityEntryMeta,
  type CapabilityStripProps,
} from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const ALL_ENTRIES: readonly CapabilityEntryMeta[] = [
  { id: 'desktop-ask-data.data', label: '问数据' },
  { id: 'desktop-ask-knowledge', label: '问知识' },
  { id: 'desktop-media.video', label: '做视频' },
  { id: 'desktop-media.speech', label: '做配音' },
  { id: 'desktop-media.clone', label: '克隆声音' },
  { id: 'desktop-speech-transcribe', label: '录音转文字' },
  { id: 'desktop-browser-entry', label: '网页操作' },
  { id: 'commerce-mode.ngo', label: '公益项目助手' },
  { id: 'commerce-mode.commerce', label: '电商助手' },
]

function makeStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
  }
}

function mountStrip(options: {
  entries?: readonly CapabilityEntryMeta[]
  storage?: ReturnType<typeof makeStorage>
  inert?: boolean
  strictMode?: boolean
  onRequestWorkspace?: () => void
  onSelectEntry?: (id: string, owner: CapabilitiesItemOwnerProps) => void
} = {}) {
  const entries = options.entries ?? ALL_ENTRIES
  const entriesStore = createSnapshotStore<readonly CapabilityEntryMeta[]>(entries)
  const storage = options.storage ?? makeStorage()
  const onRequestWorkspace = options.onRequestWorkspace ?? vi.fn()
  const onSelectEntry = options.onSelectEntry ?? vi.fn()
  const renderSlot = ((
    _slot: string,
    owner: CapabilitiesItemOwnerProps,
    opts?: { only?: string },
  ) => {
    const id = opts?.only
    if (id === undefined) return null
    const meta = entriesStore.getSnapshot().find(item => item.id === id)
    if (meta === undefined) return null
    if (owner.presentation === 'card') {
      return (
        <button
          type="button"
          data-capability-card-button=""
          data-capability-id={id}
          onClick={() => {
            onSelectEntry(id, owner)
            if (owner.inert) owner.onRequestWorkspace()
          }}
        >
          <span data-capability-card-title="">{meta.label}</span>
        </button>
      )
    }
    return (
      <MenuItemButton
        onSelect={() => {
          owner.close()
          onSelectEntry(id, owner)
          if (owner.inert) owner.onRequestWorkspace()
        }}
      >
        {meta.label}
      </MenuItemButton>
    )
  }) as CapabilityStripProps['renderSlot']

  const element = (
    <CapabilityStrip
      {...({
        inert: options.inert ?? false,
        onRequestWorkspace,
        entries: entriesStore,
        storage,
        renderSlot,
        t: makeTranslate(zh),
      } as CapabilityStripProps)}
    />
  )
  const view = render(options.strictMode ? <StrictMode>{element}</StrictMode> : element)
  return { view, storage, entriesStore, onRequestWorkspace, onSelectEntry }
}

describe('OctopusHeroHeadline', () => {
  it('shows workspace guidance when unbound and prompt headline when bound', () => {
    const t = makeTranslate(zh)
    const unbound = render(<OctopusHeroHeadline t={t} workspaceBound={false} />)
    expect(unbound.container.textContent).toBe('先选工作文件夹，再提问')
    unbound.unmount()

    const bound = render(<OctopusHeroHeadline t={t} workspaceBound />)
    expect(bound.container.textContent).toBe('今天想推进哪项工作？')
  })
})

describe('capability pin storage validation', () => {
  it('falls back to default 4 seeded pins on absent, malformed, non-array, or denied storage', () => {
    expect(readCapabilityPins(makeStorage())).toEqual([...DEFAULT_CAPABILITY_PINS])
    expect(readCapabilityPins(makeStorage({ [CAPABILITY_PINS_KEY]: '{broken-json' }))).toEqual([...DEFAULT_CAPABILITY_PINS])
    expect(readCapabilityPins(makeStorage({ [CAPABILITY_PINS_KEY]: '{"not":"array"}' }))).toEqual([...DEFAULT_CAPABILITY_PINS])
    const denied = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    }
    expect(readCapabilityPins(denied)).toEqual([...DEFAULT_CAPABILITY_PINS])
    expect(() => { writeCapabilityPins(['a'], denied) }).not.toThrow()
  })

  it('deduplicates, strips blanks/non-strings, caps at 4, and skips unknown or absent IDs', () => {
    const storage = makeStorage({
      [CAPABILITY_PINS_KEY]: JSON.stringify([
        'desktop-ask-data.data',
        '',
        123,
        'desktop-ask-data.data',
        'unknown.plugin',
        'desktop-browser-entry',
        'desktop-media.speech',
        'commerce-mode.commerce',
        'desktop-media.clone',
      ]),
    })
    const parsed = readCapabilityPins(storage)
    expect(parsed).toEqual([
      'desktop-ask-data.data',
      'unknown.plugin',
      'desktop-browser-entry',
      'desktop-media.speech',
    ])
    expect(parsed).toHaveLength(MAX_PINNED_CAPABILITIES)
    expect(resolvePinnedCapabilities(parsed, ALL_ENTRIES)).toEqual([
      'desktop-ask-data.data',
      'desktop-browser-entry',
      'desktop-media.speech',
    ])
  })
})

describe('CapabilityStrip', () => {
  it('renders the 4 seeded pinned cards by default and persists unpin + pin across remount', () => {
    const storage = makeStorage()
    const first = mountStrip({ storage })
    const initialCards = Array.from(first.view.container.querySelectorAll('[data-capability-card]'))
      .map(node => node.getAttribute('data-capability-card'))
    expect(initialCards).toEqual([...DEFAULT_CAPABILITY_PINS])

    // Open the floating More capabilities popover.
    const more = screen.getByRole('button', { name: '更多能力' })
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')

    // At 4-card cap, unpinned entries cannot be pinned until one is unpinned.
    const browserPin = screen.getByRole('button', { name: '置顶 网页操作' })
    expect(browserPin.getAttribute('aria-pressed')).toBe('false')
    expect((browserPin as HTMLButtonElement).disabled).toBe(true)

    // Unpin 做视频, then pin 网页操作.
    const videoUnpin = screen.getByRole('button', { name: '取消置顶 做视频' })
    expect(videoUnpin.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(videoUnpin)
    expect((browserPin as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(browserPin)

    expect(JSON.parse(storage.map.get(CAPABILITY_PINS_KEY) ?? '[]')).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])

    // Remount reads persisted pins from storage.
    first.view.unmount()
    const second = mountStrip({ storage })
    const reloadedCards = Array.from(second.view.container.querySelectorAll('[data-capability-card]'))
      .map(node => node.getAttribute('data-capability-card'))
    expect(reloadedCards).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])
  })

  it('preserves a temporarily absent overlay pin across unpin, toggle with room, reload, and re-registration', () => {
    const storage = makeStorage()
    const withoutNgo = ALL_ENTRIES.filter(entry => entry.id !== 'commerce-mode.ngo')
    const first = mountStrip({ entries: withoutNgo, storage })

    const readCards = (container: HTMLElement): (string | null)[] =>
      Array.from(container.querySelectorAll('[data-capability-card]'))
        .map(node => node.getAttribute('data-capability-card'))

    // While commerce-mode.ngo is temporarily disabled, 3 live cards show.
    expect(readCards(first.view.container)).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'desktop-media.video',
    ])

    // Unpin 做视频: stored list keeps commerce-mode.ngo intact (3 stored pins, room for 1 more).
    fireEvent.click(screen.getByRole('button', { name: '更多能力' }))
    fireEvent.click(screen.getByRole('button', { name: '取消置顶 做视频' }))
    expect(JSON.parse(storage.map.get(CAPABILITY_PINS_KEY) ?? '[]')).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
    ])

    // Pin 网页操作 while storage has room (3 -> 4): commerce-mode.ngo is still preserved!
    fireEvent.click(screen.getByRole('button', { name: '置顶 网页操作' }))
    expect(JSON.parse(storage.map.get(CAPABILITY_PINS_KEY) ?? '[]')).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])

    // Reload while overlay is still absent, then re-register commerce-mode.ngo live.
    first.view.unmount()
    const second = mountStrip({ entries: withoutNgo, storage })
    expect(readCards(second.view.container)).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'desktop-browser-entry',
    ])

    act(() => { second.entriesStore.set(ALL_ENTRIES) })
    expect(readCards(second.view.container)).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])
  })

  it('explicitly evicts only the oldest unavailable ID when all four stored slots are claimed and writes storage once under StrictMode', () => {
    const map = new Map<string, string>([
      [CAPABILITY_PINS_KEY, JSON.stringify([
        'desktop-ask-data.data',
        'unknown.stale-overlay',
        'desktop-ask-knowledge',
        'commerce-mode.ngo',
      ])],
    ])
    const setItem = vi.fn((key: string, value: string) => { map.set(key, value) })
    const storage = {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem,
    }
    const withoutNgo = ALL_ENTRIES.filter(entry => entry.id !== 'commerce-mode.ngo')
    // 2 live pins + 2 absent pins (all 4 stored positions claimed).
    expect(toggleCapabilityPin(
      ['desktop-ask-data.data', 'unknown.stale-overlay', 'desktop-ask-knowledge', 'commerce-mode.ngo'],
      'desktop-browser-entry',
      withoutNgo,
    )).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])

    const mounted = mountStrip({ entries: withoutNgo, storage, strictMode: true })
    fireEvent.click(screen.getByRole('button', { name: '更多能力' }))
    fireEvent.click(screen.getByRole('button', { name: '置顶 网页操作' }))

    // StrictMode must not double-write localStorage; oldest unavailable ID is evicted while second absent ID stays.
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(JSON.parse(map.get(CAPABILITY_PINS_KEY) ?? '[]')).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])
    act(() => { mounted.entriesStore.set(ALL_ENTRIES) })
    expect(Array.from(mounted.view.container.querySelectorAll('[data-capability-card]'))
      .map(node => node.getAttribute('data-capability-card'))).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])
  })

  it('forwards inert and onRequestWorkspace cleanly and closes More menu on row selection', () => {
    const onRequestWorkspace = vi.fn()
    const onSelectEntry = vi.fn()
    mountStrip({ inert: true, onRequestWorkspace, onSelectEntry })

    // Clicking a pinned card while inert forwards onRequestWorkspace.
    fireEvent.click(screen.getByRole('button', { name: '做视频' }))
    expect(onRequestWorkspace).toHaveBeenCalledTimes(1)

    // Selecting a row from More menu closes the popover first.
    const more = screen.getByRole('button', { name: '更多能力' })
    fireEvent.click(more)
    fireEvent.click(screen.getByRole('menuitem', { name: '网页操作' }))
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(onSelectEntry).toHaveBeenCalledWith('desktop-browser-entry', expect.objectContaining({
      presentation: 'row',
      inert: true,
    }))
  })

  it('renders AskDataCapabilityItem in both card and row presentations', () => {
    const openData = vi.fn()
    const close = vi.fn()
    const t = makeTranslate(zh)
    const card = render(
      <AskDataCapabilityItem
        {...({
          openData,
          close,
          presentation: 'card',
          inert: false,
          onRequestWorkspace: vi.fn(),
          t,
        } as AskDataCapabilityItemProps)}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /问数据/ }))
    expect(openData).toHaveBeenCalledTimes(1)
    card.unmount()

    render(
      <AskDataCapabilityItem
        {...({
          openData,
          close,
          presentation: 'row',
          inert: false,
          onRequestWorkspace: vi.fn(),
          t,
        } as AskDataCapabilityItemProps)}
      />,
    )
    fireEvent.click(screen.getByRole('menuitem', { name: '问数据' }))
    expect(close).toHaveBeenCalledTimes(2)
    expect(openData).toHaveBeenCalledTimes(2)
  })
})

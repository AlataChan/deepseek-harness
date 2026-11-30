/** Commerce browser plugin: dictionaries, tool cards, and specialist capability entries with source gate. */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { resolveSlotLabel, type PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { CommerceChangeRow } from '../../src/client/CommerceChangeRow.tsx'
import {
  SpecialistCapabilityItem,
  SpecialistFallbackMenu,
  type SpecialistCapabilityInjected,
  type SpecialistFallbackInjected,
} from '../../src/client/CommerceChip.tsx'
import { CommercePage, type CommercePageProps } from '../../src/client/CommercePage.tsx'
import { apply, inject } from '../../src/client/index.ts'
import { en, zh } from '../../src/client/locales.ts'

interface ListedSession {
  id: string
  blank?: boolean
  retainedBy?: Record<string, number | undefined>
  projectionValues?: { agentPreset?: string; commerceBinding?: unknown }
}

type GateInjected = Omit<CommercePageProps, 't'>

async function bench(initial?: {
  current?: string
  byId?: Record<string, ListedSession>
  declareCapabilitiesSlot?: boolean
}) {
  const ctx = new Context()
  const slots = new SlotRegistry(ctx)
  const children: Record<string, { kind: string; scope: string }> = {
    'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    'conversation.hero.belowComposer': { kind: 'single', scope: 'session-maybe' },
    'conversation.commerce.gate': { kind: 'single', scope: 'root' },
  }
  if (initial?.declareCapabilitiesSlot !== false) {
    children['conversation.hero.capabilities.item'] = { kind: 'list', scope: 'session-maybe' }
  }
  slots.register({
    name: 'root',
    children,
  } as never, () => null)
  const locale = new LocaleRuntime(ctx)
  const registrations: { namespace: string; dictionaries: unknown }[] = []
  let disposed = 0
  const origRegister = locale.register.bind(locale)
  vi.spyOn(locale, 'register').mockImplementation(((namespace: string, dictionaries: Record<string, Record<string, string>>) => {
    registrations.push({ namespace, dictionaries })
    const off = Reflect.apply(origRegister, locale, [namespace, dictionaries]) as () => void
    return () => {
      disposed += 1
      off()
    }
  }) as typeof locale.register)
  ctx.provide('locale', locale)
  const remotes = {
    listCommerceSources: vi.fn(async () => ({ ok: true as const, value: [] })),
    listCommercePlatforms: vi.fn(async () => ({ ok: true as const, value: ['sample'] })),
    importCommerceSpreadsheet: vi.fn(async () => ({ ok: true as const, value: {} })),
    importCommerceSample: vi.fn(async () => ({ ok: true as const, value: {} })),
    commitCommerce: vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-new' } })),
  }
  ctx.provide('remote', { session: remotes } as never)
  ctx.provide('remote.session', remotes)
  const state = { current: initial?.current, byId: initial?.byId ?? {} }
  let listener: (() => void) | undefined
  const open = vi.fn()
  ctx.provide('sessions', {
    list: {
      getSnapshot: () => ({
        byId: Object.fromEntries(Object.entries(state.byId).map(([id, row]) => [
          id,
          id === state.current ? { ...row, retainedBy: { ...row.retainedBy, mainView: 1 } } : row,
        ])),
      }),
      subscribe: (fn: () => void) => {
        listener = fn
        return () => { listener = undefined }
      },
    },
    open,
  })
  ctx.provide('uiWorkspace', { openSession: open })
  ctx.provide('conversation', {})
  const seat = { stage: vi.fn(), select: vi.fn(async () => undefined as string | undefined), clearStage: vi.fn() }
  ctx.provide('agentPresetSeat', seat)
  const fiber = ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'uiWorkspace', 'agentPresetSeat'], apply })
  await fiber.await()
  return {
    ctx, slots, localeRuntime: locale, locale: { registrations, get disposed() { return disposed } }, seat, open, remotes, state, fiber,
    emit: () => { listener?.() },
  }
}

function capabilityInjected(slots: SlotRegistry, id: 'commerce-mode.ngo' | 'commerce-mode.commerce'): SpecialistCapabilityInjected {
  const entry = slots.entries('conversation.hero.capabilities.item').find(row => row.options.id === id)
  if (entry?.inject === undefined) throw new Error(`missing capability entry ${id}`)
  const result = entry.inject(undefined as never)
  const action = result['action']
  const open = result['open']
  if ((action !== 'ngo' && action !== 'commerce') || typeof open !== 'function') {
    throw new Error(`unexpected injected props for ${id}`)
  }
  return { action, open: open as () => void }
}

function gate(slots: SlotRegistry): GateInjected {
  return (slots.entries('conversation.commerce.gate')[0]!.inject as unknown as () => GateInjected)()
}

describe('commerce-mode client apply', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'remote', 'remote.session', 'locale'])
  })

  it('registers the dictionaries, one card per change tool, and split capability items', async () => {
    const b = await bench()
    const entries = b.slots.entries('tool.call.toolview')
    expect(entries.map(entry => entry.options.key)).toEqual([
      'commerce_stage_listing_update',
      'commerce_stage_price_change',
      'commerce_stage_promotion',
      'commerce_stage_restock',
      'commerce_stage_campaign',
      'commerce_discard_change',
      'commerce_export_changes',
    ])
    expect(entries.every(entry => entry.locale === 'commerce-mode' && entry.component === CommerceChangeRow)).toBe(true)
    expect(b.locale.registrations).toEqual([{ namespace: 'commerce-mode', dictionaries: { zh, en } }])
    const capEntries = b.slots.entries('conversation.hero.capabilities.item')
    expect(capEntries.map(row => row.options.id)).toEqual(['commerce-mode.ngo', 'commerce-mode.commerce'])
    expect(capEntries.every(row => row.component === SpecialistCapabilityItem)).toBe(true)
    expect(capEntries.map(row => resolveSlotLabel(row.options.label))).toEqual([en['chip.ngo'], en.chip])
    b.localeRuntime.setLocale('zh')
    expect(capEntries.map(row => resolveSlotLabel(row.options.label))).toEqual([zh['chip.ngo'], zh.chip])
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(0)
  })

  it('opens the gate from commerce-mode.commerce with the preset staged, and closes it on commit', async () => {
    const b = await bench()
    const commerce = capabilityInjected(b.slots, 'commerce-mode.commerce')
    expect(commerce.action).toBe('commerce')
    commerce.open()
    expect(b.seat.stage).toHaveBeenCalledWith('commerce', { hold: true })
    const entry = b.slots.entries('conversation.commerce.gate')[0]
    expect(entry?.component).toBe(CommercePage)

    const injected = gate(b.slots)
    await injected.listSources()
    await injected.listPlatforms()
    await injected.importSample()
    await injected.commit({ sourceId: 'src-1' })
    expect(b.remotes.listCommerceSources).toHaveBeenCalledOnce()
    expect(b.remotes.listCommercePlatforms).toHaveBeenCalledOnce()
    expect(b.remotes.importCommerceSample).toHaveBeenCalledOnce()
    expect(b.remotes.commitCommerce).toHaveBeenCalledWith({ sourceId: 'src-1' }, undefined)

    injected.onCommitted('s-new')
    expect(b.seat.clearStage).toHaveBeenCalled()
    expect(b.open).toHaveBeenCalledWith('s-new')
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(0)
  })

  it('selects env-ngo-project-assistant from commerce-mode.ngo', async () => {
    const b = await bench()
    const ngo = capabilityInjected(b.slots, 'commerce-mode.ngo')
    expect(ngo.action).toBe('ngo')
    ngo.open()
    expect(b.seat.clearStage).toHaveBeenCalled()
    expect(b.seat.select).toHaveBeenCalledWith('env-ngo-project-assistant')
  })

  it('restores the previous preset when the gate is cancelled', async () => {
    const b = await bench({ current: 's-1', byId: { 's-1': { id: 's-1', blank: true, projectionValues: { agentPreset: 'standard' } } } })
    b.emit()
    capabilityInjected(b.slots, 'commerce-mode.commerce').open()
    await gate(b.slots).cancel()
    expect(b.seat.select).toHaveBeenCalledWith('standard')
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(0)
  })

  it('reopens the gate for a blank commerce session with no bound source', async () => {
    const b = await bench({
      current: 's-2',
      byId: { 's-2': { id: 's-2', blank: true, projectionValues: { agentPreset: 'commerce' } } },
    })
    b.emit()
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(1)
    expect(gate(b.slots).currentBlankSessionId).toBe('s-2')

    b.state.byId['s-2'] = {
      id: 's-2', blank: true, projectionValues: { agentPreset: 'commerce', commerceBinding: { sourceId: 'src-1' } },
    }
    expect(gate(b.slots).currentBlankSessionId).toBeUndefined()
  })

  it('activates the belowComposer specialist fallback independently without Ask Data, and yields to a higher-precedence strip', async () => {
    const b = await bench({
      declareCapabilitiesSlot: false,
      current: 's-1',
      byId: { 's-1': { id: 's-1', blank: true, projectionValues: { agentPreset: 'standard' } } },
    })
    b.emit()

    // Independent mode: conversation.hero.capabilities.item is undeclared; fallback wins belowComposer.
    expect(b.slots.entries('conversation.hero.capabilities.item')).toHaveLength(0)
    const winnersBefore = b.slots.entriesOfSlot('conversation.hero.belowComposer')
    expect(winnersBefore).toHaveLength(1)
    expect(winnersBefore[0]?.component).toBe(SpecialistFallbackMenu)
    expect(winnersBefore[0]?.options.priority).toBe(100)

    const rawInjected = winnersBefore[0]?.inject?.(undefined as never)
    const openCommerce = rawInjected?.['openCommerce']
    const openNgo = rawInjected?.['openNgo']
    if (typeof openCommerce !== 'function' || typeof openNgo !== 'function') {
      throw new Error('missing specialist fallback openers')
    }
    const injected: SpecialistFallbackInjected = {
      openCommerce: openCommerce as () => void,
      openNgo: openNgo as () => void,
    }
    injected.openCommerce()
    expect(b.seat.stage).toHaveBeenCalledWith('commerce', { hold: true })
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(1)
    await gate(b.slots).cancel()
    expect(b.seat.select).toHaveBeenCalledWith('standard')
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(0)

    injected.openNgo()
    expect(b.seat.select).toHaveBeenCalledWith('env-ngo-project-assistant')

    // Live enable of Ask Data's priority-0 strip shadows the fallback and mounts child items.
    const MockStrip = (_props: PropsRenderSlots<'conversation.hero.capabilities.item'>) => null
    const unmountStrip = b.slots.register({
      name: 'conversation.hero.belowComposer',
      children: { 'conversation.hero.capabilities.item': { kind: 'list', scope: 'session-maybe' } },
    }, MockStrip)
    expect(b.slots.entriesOfSlot('conversation.hero.belowComposer').map(entry => entry.component)).toEqual([MockStrip])
    expect(b.slots.entries('conversation.hero.capabilities.item').map(entry => entry.options.id))
      .toEqual(['commerce-mode.ngo', 'commerce-mode.commerce'])

    // Live disable of Ask Data restores SpecialistFallbackMenu immediately.
    unmountStrip()
    expect(b.slots.entriesOfSlot('conversation.hero.belowComposer').map(entry => entry.component))
      .toEqual([SpecialistFallbackMenu])
    expect(b.slots.entries('conversation.hero.capabilities.item')).toHaveLength(0)
  })

  it('removes every registration when the plugin is disposed', async () => {
    const b = await bench()
    capabilityInjected(b.slots, 'commerce-mode.commerce').open()
    await b.fiber.dispose()
    expect(b.slots.entries('tool.call.toolview')).toHaveLength(0)
    expect(b.slots.entries('conversation.hero.belowComposer')).toHaveLength(0)
    expect(b.slots.entries('conversation.hero.capabilities.item')).toHaveLength(0)
    expect(b.slots.entries('conversation.commerce.gate')).toHaveLength(0)
    expect(b.locale.disposed).toBe(1)
  })
})

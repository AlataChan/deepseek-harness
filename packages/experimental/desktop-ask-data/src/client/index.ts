/**
 * Browser half of 问数据: hero chip plus a root-scope data-source gate.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-host-ask-data/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-agent-preset/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  AskDataCapabilityItem,
  CAPABILITIES_ITEM_SLOT,
  CapabilityStrip,
  type AskDataCapabilityItemInjected,
  type CapabilityEntryMeta,
  type CapabilityStripInjected,
} from './CapabilitiesMenu.tsx'
import { DataSourcePage } from './DataSourcePage.tsx'
import { OctopusBrandName } from './OctopusBrandName.tsx'
import { OctopusHeroHeadline } from './OctopusHeroHeadline.tsx'
import { BrandSettingsRow, BrandSettingsToast } from './BrandSettingsRow.tsx'
import { createBrandPreference } from './brand-preference.ts'
import type { BrandSettings } from '../brand-settings.ts'
import { OctopusMark } from './OctopusMark.tsx'
import { WorkspaceFolderRow } from './WorkspaceFolderRow.tsx'
import type { DataSourcePageRemotes, ListedPreview } from './DataSourcePage.tsx'
import './chrome.css'
import { en, zh, type AskDataKey } from './locales.ts'

export type { AskDataChipInjected, AskDataChipProps } from './AskDataChip.tsx'
export type {
  AskDataCapabilityItemInjected,
  AskDataCapabilityItemProps,
  CapabilitiesItemOwnerProps,
  CapabilityEntryMeta,
  CapabilityPinStorage,
  CapabilityStripInjected,
  CapabilityStripProps,
} from './CapabilitiesMenu.tsx'
export {
  AskDataCapabilityItem,
  CAPABILITIES_ITEM_SLOT,
  CAPABILITY_PINS_KEY,
  CapabilityStrip,
  DEFAULT_CAPABILITY_PINS,
  MAX_PINNED_CAPABILITIES,
  readCapabilityPins,
  resolvePinnedCapabilities,
  toggleCapabilityPin,
  writeCapabilityPins,
} from './CapabilitiesMenu.tsx'
export type { DataSourcePageProps, ListedPreview, ListedSource } from './DataSourcePage.tsx'
export type { OctopusMarkProps } from './OctopusMark.tsx'
export { OctopusMark } from './OctopusMark.tsx'
export { OctopusBrandName } from './OctopusBrandName.tsx'
export type { OctopusHeroHeadlineProps } from './OctopusHeroHeadline.tsx'
export { OctopusHeroHeadline } from './OctopusHeroHeadline.tsx'
export type { WorkspaceFolderRowProps } from './WorkspaceFolderRow.tsx'
export { WorkspaceFolderRow } from './WorkspaceFolderRow.tsx'
export type { AskDataKey } from './locales.ts'
export { encodeAskDataBytes, readFileBytes } from './bytes.ts'
export {
  ASK_DATA_TEMPLATE_CSV, ASK_DATA_TEMPLATE_FILENAME, offerAskDataTemplate,
  type AskDataTemplateOffer,
} from './template.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Ask-data overlay copy. */
    'desktop-ask-data': AskDataKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'desktop-ask-data'

/** Conversation-scoped seat used to hold/apply the data-agent preset. */
interface AgentPresetSeatFace {
  stage(id: string, opts?: { hold?: boolean; introduce?: boolean }): void
  select(id: string): Promise<string | undefined>
  clearStage(): void
}

/** One row from `sessions.list` as read by the ask-data occupant. */
interface ListedSession {
  id: string
  blank?: boolean
  retainedBy?: Record<string, number | undefined>
  projectionValues?: {
    agentPreset?: string
    askDataBinding?: unknown
  }
}

/**
 * Whether this session would otherwise auto-open the data-source page.
 * @param session - current list row.
 * @returns true for a blank unbound data-agent session.
 */
function isUnboundBlankDataAgent(session: ListedSession | undefined): session is ListedSession {
  if (session?.blank !== true) return false
  if (session.projectionValues?.agentPreset !== 'data-agent') return false
  return boundSourceId(session) === undefined
}

/**
 * Source id already bound on this list row, if any.
 * @param session - current list row.
 * @returns the bound source id, or undefined when unbound.
 */
function boundSourceId(session: ListedSession | undefined): string | undefined {
  const binding = session?.projectionValues?.askDataBinding
  if (typeof binding !== 'object' || binding === null) return undefined
  if (!('sourceId' in binding)) return undefined
  const { sourceId } = binding
  return typeof sourceId === 'string' ? sourceId : undefined
}

/**
 * Whether commit may reuse this Session instead of creating one.
 * @param session - current list row.
 * @returns true for a blank Session with no ask-data bind.
 */
function isReusableBlankSession(session: ListedSession | undefined): session is ListedSession {
  if (session?.blank !== true) return false
  return boundSourceId(session) === undefined
}

/** Services required by the ask-data occupant. */
export const inject = ['slots', 'remote', 'remote.session', 'locale']

/**
 * Register the 问数据 chip, sidebar mark, headline, and workspace-folder
 * settings row. The gate occupant is registered only while open.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'desktop-ask-data: dictionaries')
  ctx.inject(['configForms'], (scope) => {
    const preference = createBrandPreference(scope.configForms.get<BrandSettings>('desktop-ask-data'))
    scope.effect(() => () => { preference.dispose() })
    scope.slots.inject('sidebar.brand.mark', () => scope.slots.register({
      name: 'sidebar.brand.mark', inject: () => ({ preference }),
    }, OctopusMark))
    scope.slots.inject('settings.general.item', () => scope.slots.register({
      name: 'settings.general.item', id: 'desktop-brand-mark', order: 12, locale: NS,
      inject: () => ({ preference }),
    }, BrandSettingsRow))
    scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: 'desktop-brand-notice', locale: NS,
      inject: () => ({ preference }),
    }, BrandSettingsToast))
  })
  ctx.slots.inject('sidebar.brand.name', () =>
    ctx.slots.register({ name: 'sidebar.brand.name', locale: NS }, OctopusBrandName))
  ctx.slots.inject('conversation.hero.headline', () =>
    ctx.slots.register({ name: 'conversation.hero.headline', locale: NS }, OctopusHeroHeadline))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'desktop-workspace-folder',
    order: 5,
    locale: NS,
  }, WorkspaceFolderRow))
  ctx.inject(['conversation', 'sessions', 'uiWorkspace', 'agentPresetSeat'], (scope: ClientContext) => {
    const seat = scope.get('agentPresetSeat') as AgentPresetSeatFace
    let gateDispose: (() => void) | undefined
    let previousPreset = 'standard'
    let lastNonAskPreset = 'standard'
    const advancedEscapeIds = new Set<string>()

    const currentSession = (): ListedSession | undefined => {
      const state = scope.sessions.list.getSnapshot() as {
        byId: Record<string, ListedSession>
      }
      return Object.values(state.byId).find(row => (row.retainedBy?.mainView ?? 0) > 0)
    }

    const remotes = (): DataSourcePageRemotes => {
      const session = scope.remote.session as unknown as {
        listAskDataSources: (signal?: AbortSignal) => ReturnType<DataSourcePageRemotes['listSources']>
        importAskDataSpreadsheet: DataSourcePageRemotes['importSpreadsheet']
        importAskDataSample: DataSourcePageRemotes['importSample']
        previewAskDataSource?: DataSourcePageRemotes['previewSource']
        commitAskData: DataSourcePageRemotes['commit']
        create: (request: { workspaceId?: string; agentPreset?: string }) => ReturnType<DataSourcePageRemotes['createAdvanced']>
      }
      const previewAskDataSource = session.previewAskDataSource
      return {
        listSources: signal => session.listAskDataSources(signal),
        importSpreadsheet: (request, signal) => session.importAskDataSpreadsheet(request, signal),
        importSample: signal => session.importAskDataSample(signal),
        ...previewAskDataSource === undefined
          ? {}
          : { previewSource: (request, signal) => previewAskDataSource(request, signal) },
        commit: (request, signal) => session.commitAskData(request, signal),
        createAdvanced: (request) => {
          const current = currentSession()
          if (isUnboundBlankDataAgent(current)) {
            return Promise.resolve({ ok: true, value: { sessionId: current.id } })
          }
          return session.create({
            ...request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId },
            agentPreset: 'data-agent',
          })
        },
      }
    }

    const closeGate = (): void => {
      gateDispose?.()
      gateDispose = undefined
    }

    /**
     * Leave the gate from the panel close control, its cancel button, or the
     * chip. A refused preset revert still leaves: the ask-data chip's own seat
     * reports that refusal, and a gate nobody can close is worse than a session
     * that stays staged as data-agent.
     */
    const leaveGate = async (): Promise<void> => {
      await seat.select(previousPreset)
      seat.clearStage()
      closeGate()
    }

    const registerGate = (): void => {
      gateDispose = scope.slots.register({
        name: 'conversation.askData.gate',
        locale: NS,
        inject: (): DataSourcePageRemotes & {
          cancel: () => Promise<void>
          onCommitted: (sessionId: string) => void
          onAdvanced: (sessionId: string) => void
          currentBlankSessionId?: string
          currentBound?: { sessionId: string; sourceId: string }
          workspaceId?: string
        } => {
          const current = currentSession()
          const boundId = boundSourceId(current)
          return {
            ...remotes(),
            ...isReusableBlankSession(current) ? { currentBlankSessionId: current.id } : {},
            ...current !== undefined && boundId !== undefined
              ? { currentBound: { sessionId: current.id, sourceId: boundId } }
              : {},
            cancel: leaveGate,
            onCommitted: (sessionId) => {
              seat.clearStage()
              closeGate()
              scope.uiWorkspace.openSession(SessionId(sessionId))
            },
            onAdvanced: (sessionId) => {
              advancedEscapeIds.add(sessionId)
              seat.clearStage()
              closeGate()
              scope.uiWorkspace.openSession(SessionId(sessionId))
            },
          }
        },
      }, DataSourcePage)
    }

    const toggleFromChip = (): void => {
      if (gateDispose !== undefined) {
        void leaveGate()
        return
      }
      previousPreset = lastNonAskPreset
      seat.stage('data-agent', { hold: true })
      registerGate()
    }

    const stopList = scope.sessions.list.subscribe(() => {
      const session = currentSession()
      const preset = session?.projectionValues?.agentPreset
      if (typeof preset === 'string' && preset !== 'data-agent') lastNonAskPreset = preset
      if (
        isUnboundBlankDataAgent(session)
        && gateDispose === undefined
        && !advancedEscapeIds.has(session.id)
      ) {
        previousPreset = lastNonAskPreset
        registerGate()
      }
    })

    const t = scope.locale.bind(NS)
    const readEntries = (): readonly CapabilityEntryMeta[] => {
      const items: CapabilityEntryMeta[] = []
      for (const entry of scope.slots.entriesOfSlot(CAPABILITIES_ITEM_SLOT)) {
        const id = entry.options.id
        if (id === undefined) continue
        items.push({
          id,
          label: resolveSlotLabel(entry.options.label) ?? id,
        })
      }
      return items
    }
    const capabilityEntries = createSnapshotStore<readonly CapabilityEntryMeta[]>([])
    const refreshEntries = (): void => {
      const next = readEntries()
      const current = capabilityEntries.getSnapshot()
      const unchanged = current.length === next.length
        && current.every((item, index) => {
          const candidate = next.at(index)
          return candidate !== undefined && item.id === candidate.id && item.label === candidate.label
        })
      if (!unchanged) capabilityEntries.set(next)
    }

    const strip = scope.slots.register({
      name: 'conversation.hero.belowComposer',
      locale: NS,
      children: { 'conversation.hero.capabilities.item': { kind: 'list', scope: 'session-maybe' } },
      inject: (): CapabilityStripInjected => ({ entries: capabilityEntries }),
    }, CapabilityStrip)
    const stopCapabilitySlot = scope.slots.subscribe(CAPABILITIES_ITEM_SLOT, refreshEntries)
    const stopCapabilityLocale = scope.locale.subscribe(refreshEntries)
    const dataItem = scope.slots.register({
      name: 'conversation.hero.capabilities.item',
      id: 'desktop-ask-data.data',
      order: 10,
      label: () => t('chip'),
      locale: NS,
      inject: (): AskDataCapabilityItemInjected => ({ openData: toggleFromChip }),
    }, AskDataCapabilityItem)
    refreshEntries()

    return () => {
      stopList()
      stopCapabilityLocale()
      stopCapabilitySlot()
      dataItem()
      closeGate()
      strip()
    }
  })
}

export type { ListedPreview as AskDataListedPreview }

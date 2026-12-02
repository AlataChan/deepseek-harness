/** Client apply registers dictionaries, shortcuts, cards, and Works. */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PendingUserQuestion } from '@deepseek-ai/dsh-user-questions/types'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  apply,
  inject,
  MediaCard,
  mediaCredentialsOf,
  mediaRemotesOf,
  MinimaxKeyCard,
  MINIMAX_API_KEY_NAME,
  nativePickDirectory,
  VIDEO_WORKBENCH_PANEL_ID,
  WorksButton,
} from '../src/client/index.ts'
import type { MediaCardInjected } from '../src/client/MediaCard.tsx'
import type { WorkbenchPageInjected } from '../src/client/WorkbenchPage.tsx'
import type { WorksPanelInjected } from '../src/client/WorksPanel.tsx'
import { en, zh } from '../src/client/locales.ts'

interface ListedSession {
  id: string
  workspaceId?: string
}

async function bench(options: {
  current?: string
  byId?: Record<string, ListedSession>
  sessions?: boolean
  pickDirectory?: () => Promise<string | null>
  declareSlots?: boolean
  credentials?: { describe: () => Promise<unknown>; set: () => Promise<unknown> }
} = {}) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('locale', new LocaleRuntime(ctx))
  const remotes = {
    listMediaWorks: vi.fn(async () => ({ ok: true as const, value: [] })),
    mediaRuntimeStatus: vi.fn(async () => ({ ok: true as const, value: { ready: true, guidance: '' } })),
    openMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
    revealMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
    copyMediaWorkPath: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/a.mp4' } })),
    listMediaVoices: vi.fn(async () => ({ ok: true as const, value: [] })),
    importMediaBytes: vi.fn(async () => ({ ok: true as const, value: { artifactId: 'a_1' } })),
    saveMediaWorkAs: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/out.mp4' } })),
  }
  // Remote namespaces are separate services (`remote.<name>`); the optional
  // credentials namespace is mounted only when the composition carries it.
  ctx.provide('remote', { session: remotes } as never)
  ctx.provide('remote.session', remotes)
  if (options.credentials !== undefined) ctx.provide('remote.credentials', options.credentials as never)
  ctx.provide('conversation', {})
  const state = {
    current: options.current,
    byId: Object.fromEntries(Object.values(options.byId ?? {}).map(row => [row.id, {
      ...row, id: SessionId(row.id), displayTitle: row.id, running: false, blank: false, updatedAt: 0,
      retainedBy: row.id === options.current ? { mainView: 1 } : {},
    }])),
    ids: Object.keys(options.byId ?? {}).map(SessionId),
    phase: 'ready',
    projectionsBySession: {},
  } satisfies SessionListState & { current?: string | undefined }
  const open = vi.fn()
  if (options.sessions !== false) {
    ctx.provide('sessions', {
      list: { getSnapshot: () => state, subscribe: () => () => {} },
    })
  }
  ctx.provide('workspaces', { list: { getSnapshot: () => ({
    items: Object.values(options.byId ?? {}).flatMap(row => row.workspaceId === undefined
      ? [] : [{ workspaceId: row.workspaceId, sessionIds: [row.id] }]),
  }) } })
  if (options.pickDirectory !== undefined) {
    ctx.provide('uiWorkspace', { pickDirectory: options.pickDirectory, openSession: open })
  } else {
    ctx.provide('uiWorkspace', { openSession: open })
  }
  const slots = ctx.get('slots') as SlotRegistry
  const declareSlots = () => slots.register({
    name: 'root',
    children: {
      'conversation.hero.capabilities.item': { kind: 'list', scope: 'session-maybe' },
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      'sidebar.footer.action': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'main': { kind: 'keyed', scope: 'root' },
      'sidebar.workspaces.directoryFlow': { kind: 'list', scope: 'root' },
      'settings.models.footer': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)
  if (options.declareSlots !== false) declareSlots()
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, declareSlots, remotes, open, state, dispose: () => fiber.dispose() }
}

describe('desktop-media client apply', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'remote', 'remote.session', 'locale'])
  })

  it('registers the dock entries when the slot declaration arrives after apply', async () => {
    const b = await bench({ declareSlots: false })
    expect(b.slots.entries('conversation.hero.capabilities.item')).toHaveLength(0)
    b.declareSlots()
    expect(b.slots.entries('conversation.hero.capabilities.item').map(row => row.options.id))
      .toEqual(['desktop-media.video', 'desktop-media.workbench', 'desktop-media.speech', 'desktop-media.clone'])
    await b.dispose()
  })

  it('registers dictionaries, shortcuts, keyed cards, and Works', async () => {
    const b = await bench({
      current: 's-1',
      byId: { 's-1': { id: 's-1', workspaceId: 'w-1' } },
      pickDirectory: async () => '/tmp',
    })
    expect(b.slots.entries('conversation.hero.capabilities.item').map(row => row.options.id))
      .toEqual(['desktop-media.video', 'desktop-media.workbench', 'desktop-media.speech', 'desktop-media.clone'])
    const videoEntry = b.slots.entries('conversation.hero.capabilities.item')
      .find(row => row.options.id === 'desktop-media.video')
    const workbenchEntry = b.slots.entries('conversation.hero.capabilities.item')
      .find(row => row.options.id === 'desktop-media.workbench')
    expect(videoEntry?.component).toBeDefined()
    expect(videoEntry?.options.label).toBeDefined()
    expect(workbenchEntry?.component).toBeDefined()
    expect(workbenchEntry?.options.label).toBeDefined()
    const shortcuts = (videoEntry!.inject as (
      sessionId: string,
    ) => { remotes: object; sessionId: string; workspaceId?: string; action?: string })('s-1')
    expect(shortcuts.remotes).toBe(b.remotes)
    expect(shortcuts.sessionId).toBe('s-1')
    expect(shortcuts.workspaceId).toBe('w-1')
    expect(shortcuts.action).toBe('video')
    const wbShortcuts = (workbenchEntry!.inject as (
      sessionId: string,
    ) => { action?: string; openWorkbench?: () => void })('s-1')
    expect(wbShortcuts.action).toBe('workbench')
    expect(typeof wbShortcuts.openWorkbench).toBe('function')
    expect(b.slots.entries('sidebar.footer.action')[0]?.component).toBe(WorksButton)
    expect(b.slots.entries('settings.models.footer')[0]?.component).toBe(MinimaxKeyCard)
    expect(b.slots.entries('shell.overlay').map(row => row.options.id)).toEqual([
      'desktop-media-works-panel',
    ])
    expect(b.slots.entries('tool.call.toolview').map(row => row.options.key)).toEqual([
      'media_create_video',
      'media_synthesize_speech',
      'media_clone_voice',
      'media_compose',
      'media_create_image',
      'media_save_video_project',
    ])
    expect(b.slots.entries('tool.call.toolview').every(row => row.component === MediaCard)).toBe(true)
    expect(mediaRemotesOf(b.ctx)).toBe(b.remotes)
    const card = (b.slots.entries('tool.call.toolview')[0]!.inject as unknown as () => MediaCardInjected)()
    expect(card.sessionId).toBe('s-1')
    expect(card.workspaceId).toBe('w-1')
    expect(card.remotes).toBe(b.remotes)
    const panel = (b.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    expect(panel.sessionFeed?.getSnapshot().byId[SessionId('s-1')]?.retainedBy.mainView).toBe(1)
    expect(panel.workspaceForSession?.('s-1')).toBe('w-1')
    panel.openSession('s-1')
    expect(b.open).toHaveBeenCalled()
    await panel.pickDirectory?.()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    })
    await panel.copyText?.('path')
    expect(writeText).toHaveBeenCalledWith('path')
    expect(zh['works.button']).toBe('作品')
    expect(en['works.button']).toBe('Works')
    expect(zh['settings.title']).toBe('MiniMax')
    expect(MINIMAX_API_KEY_NAME).toBe('MINIMAX_API_KEY')
    expect(mediaCredentialsOf(b.ctx)).toBeUndefined()
    const footer = (b.slots.entries('settings.models.footer')[0]!.inject as unknown as () => {
      credentials?: unknown
    })()
    expect(footer.credentials).toBeUndefined()
    await b.dispose()
  })

  it('passes credentials remotes into the Models footer card', async () => {
    const credentials = {
      describe: vi.fn(async () => ({ ok: true as const, value: {} })),
      set: vi.fn(async () => ({ ok: true as const, value: undefined })),
    }
    const b = await bench({ credentials })
    expect(mediaCredentialsOf(b.ctx)).toBe(credentials)
    const footer = (b.slots.entries('settings.models.footer')[0]!.inject as unknown as () => {
      credentials?: typeof credentials
    })()
    expect(footer.credentials).toBe(credentials)
    await b.dispose()
  })

  it('omits session and Save As when those services are absent', async () => {
    const b = await bench({ sessions: false })
    const card = (b.slots.entries('tool.call.toolview')[0]!.inject as unknown as () => MediaCardInjected)()
    expect(card.sessionId).toBe('')
    expect(card.workspaceId).toBeUndefined()
    const panel = (b.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    expect(panel.sessionFeed).toBeUndefined()
    expect(panel.pickDirectory).toBeUndefined()
    panel.openSession('s-1')
    await b.dispose()
  })

  it('injects a current session without a workspace', async () => {
    const b = await bench({
      current: 's-2',
      byId: { 's-2': { id: 's-2' } },
    })
    const card = (b.slots.entries('tool.call.toolview')[0]!.inject as unknown as () => MediaCardInjected)()
    expect(card.sessionId).toBe('s-2')
    expect(card.workspaceId).toBeUndefined()
    const panel = (b.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    expect(panel.sessionFeed?.getSnapshot().byId[SessionId('s-2')]?.retainedBy.mainView).toBe(1)
    expect(panel.workspaceForSession?.('s-2')).toBeUndefined()
    await b.dispose()
  })

  it('treats an unknown current id as no current session', async () => {
    const b = await bench({ current: 'missing', byId: {} })
    const card = (b.slots.entries('tool.call.toolview')[0]!.inject as unknown as () => MediaCardInjected)()
    expect(card.sessionId).toBe('')
    const panel = (b.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    expect(panel.sessionFeed?.getSnapshot().byId).toEqual({})
    await b.dispose()
  })

  it('passes native pickDirectory into Works and hides browse', async () => {
    const pick = vi.fn(async () => '/tmp')
    const native = await bench({
      current: 's-1',
      byId: { 's-1': { id: 's-1' } },
      pickDirectory: pick,
    })
    native.slots.register({
      name: 'sidebar.workspaces.directoryFlow',
      id: 'desktop-media-test-native',
      inject: () => ({ pick }),
    } as never, () => null)
    const nativePanel = (native.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    await nativePanel.pickDirectory?.()
    expect(pick).toHaveBeenCalled()
    await native.dispose()

    const browse = await bench({ pickDirectory: pick })
    browse.slots.register({
      name: 'sidebar.workspaces.directoryFlow',
      id: 'desktop-media-test-browse',
      inject: () => ({ listDirectory: async () => [] }),
    } as never, () => null)
    const browsePanel = (browse.slots.entries('shell.overlay')[0]!.inject as unknown as () => WorksPanelInjected)()
    expect(browsePanel.pickDirectory).toBeUndefined()
    await browse.dispose()
  })
})

describe('mediaCredentialsOf', () => {
  it('requires both describe and set on the remote.credentials service', () => {
    const withService = (service: unknown) => ({ get: (name: string) => name === 'remote.credentials' ? service : undefined }) as never
    expect(mediaCredentialsOf(withService(undefined))).toBeUndefined()
    expect(mediaCredentialsOf(withService({}))).toBeUndefined()
    expect(mediaCredentialsOf(withService({ describe: async () => ({}) }))).toBeUndefined()
    expect(mediaCredentialsOf(withService({ set: async () => ({}) }))).toBeUndefined()
  })
})

describe('nativePickDirectory', () => {
  const pick = async () => '/tmp'

  function fake(options: {
    pickDirectory?: () => Promise<string | null>
    slots?: { entries: (name: string) => readonly { inject?: () => Record<string, unknown> | undefined }[] }
  }): Context {
    return {
      get(name: string) {
        if (name === 'uiWorkspace') {
          return options.pickDirectory === undefined ? undefined : { pickDirectory: options.pickDirectory }
        }
        if (name === 'slots') return options.slots
        return undefined
      },
    } as Context
  }

  it('hides Save As unless a native directory-flow occupant is present', async () => {
    expect(nativePickDirectory(fake({}))).toBeUndefined()
    expect(nativePickDirectory(fake({ pickDirectory: pick }))).toBeUndefined()
    expect(nativePickDirectory(fake({
      pickDirectory: pick,
      slots: { entries: () => { throw new Error('no hole') } },
    }))).toBeUndefined()
    expect(nativePickDirectory(fake({
      pickDirectory: pick,
      slots: { entries: () => [{}, { inject: () => undefined }, { inject: () => ({}) }] },
    }))).toBeUndefined()
    expect(nativePickDirectory(fake({
      pickDirectory: pick,
      slots: { entries: () => [{ inject: () => ({ listDirectory: async () => [] }) }] },
    }))).toBeUndefined()
    const native = nativePickDirectory(fake({
      pickDirectory: pick,
      slots: { entries: () => [{ inject: () => ({ pick }) }] },
    }))
    await expect(native?.()).resolves.toBe('/tmp')
  })
})

describe('workbench approval plumbing through shipped apply route', () => {
  it('subscribes to real userQuestions projection updates and calls canonical 3-arg remote.userQuestions.answer', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.provide('locale', new LocaleRuntime(ctx))
    const remotes = {
      listMediaWorks: vi.fn(async () => ({ ok: true as const, value: [] })),
      mediaRuntimeStatus: vi.fn(async () => ({ ok: true as const, value: { ready: true, guidance: '' } })),
      openMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
      revealMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
      copyMediaWorkPath: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/a.mp4' } })),
      listMediaVoices: vi.fn(async () => ({ ok: true as const, value: [] })),
      importMediaBytes: vi.fn(async () => ({ ok: true as const, value: { artifactId: 'a_1' } })),
      saveMediaWorkAs: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/out.mp4' } })),
    }
    const backingSid = SessionId('video-proj-backing')
    const callId = ToolCallId('call-live-1')
    const answerSpy = vi.fn(async (
      _sid: SessionId,
      _callId: ToolCallId,
      _answer: { answers: { id: string; selected: string[] }[] },
    ) => ({ ok: true as const, value: true }))
    ctx.provide('remote', { session: remotes } as never)
    ctx.provide('remote.session', remotes)
    ctx.provide('remote.userQuestions', { answer: answerSpy } as never)

    let activeQuestions: PendingUserQuestion[] = [
      {
        callId,
        state: 'continued',
        questions: [{ id: 'q1', question: 'Confirm paid render?', options: [{ label: 'Confirm' }] }],
      },
    ]
    const projectionListeners = new Set<() => void>()
    const listListeners = new Set<() => void>()
    ctx.provide('sessions', {
      list: {
        getSnapshot: () => ({ current: undefined, byId: {}, ids: [], phase: 'ready', projectionsBySession: {} }),
        subscribe: (cb: () => void) => { listListeners.add(cb); return () => { listListeners.delete(cb) } },
      },
      binding: (sid: SessionId) => (sid === backingSid
        ? {
          session: {
            projections: {
              faceOf: (key: string) => (key === 'userQuestions'
                ? {
                  getSnapshot: () => ({ active: activeQuestions, settled: [] }),
                  subscribe: (cb: () => void) => {
                    projectionListeners.add(cb)
                    return () => { projectionListeners.delete(cb) }
                  },
                }
                : undefined),
            },
          },
        }
        : undefined),
    } as never)

    const slots = ctx.get('slots') as SlotRegistry
    slots.register({
      name: 'root',
      children: {
        'conversation.hero.capabilities.item': { kind: 'list', scope: 'session-maybe' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'settings.models.footer': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const mainEntry = slots.entries('main').find(row => row.options.key === VIDEO_WORKBENCH_PANEL_ID)
    expect(mainEntry).toBeDefined()
    const injected = mainEntry!.inject!() as WorkbenchPageInjected & Record<string, unknown>
    expect(injected.pendingQuestionsForSession?.(backingSid)).toHaveLength(1)

    const liveUpdates = vi.fn()
    const stopSub = injected.subscribeApprovals?.(backingSid, liveUpdates)
    activeQuestions = [
      ...activeQuestions,
      { callId: ToolCallId('call-live-2'), state: 'continued', questions: [{ id: 'q2', question: 'Confirm voice?' }] },
    ]
    for (const cb of projectionListeners) cb()
    expect(liveUpdates).toHaveBeenCalledTimes(1)
    expect(injected.pendingQuestionsForSession?.(backingSid)).toHaveLength(2)

    const ok = await injected.answerApprovalQuestion?.(backingSid, callId, [{ id: 'q1', selected: ['Confirm'] }])
    expect(ok).toBe(true)
    expect(answerSpy).toHaveBeenCalledWith(backingSid, callId, { answers: [{ id: 'q1', selected: ['Confirm'] }] })
    stopSub?.()
    await fiber.dispose()
  })

  it('routes media-gen waterfall questions to WorkbenchStore and rejects on signal abort without delegating', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.provide('locale', new LocaleRuntime(ctx))
    const remotes = {
      listMediaWorks: vi.fn(async () => ({ ok: true as const, value: [] })),
      mediaRuntimeStatus: vi.fn(async () => ({ ok: true as const, value: { ready: true, guidance: '' } })),
      openMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
      revealMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
      copyMediaWorkPath: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/a.mp4' } })),
      listMediaVoices: vi.fn(async () => ({ ok: true as const, value: [] })),
      importMediaBytes: vi.fn(async () => ({ ok: true as const, value: { artifactId: 'a_1' } })),
      saveMediaWorkAs: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/out.mp4' } })),
    }
    const legacySid = SessionId('legacy-session-1')
    let registeredListener: ((this: unknown, req: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    ctx.provide('remote', {
      session: remotes,
      $on: (_event: string, listener: typeof registeredListener) => {
        registeredListener = listener
        return () => { registeredListener = undefined }
      },
    } as never)
    ctx.provide('remote.session', remotes)
    ctx.provide('sessions', {
      scopeOf: () => legacySid,
      list: { getSnapshot: () => ({ current: undefined, byId: {}, ids: [], phase: 'ready', projectionsBySession: {} }), subscribe: () => () => {} },
    } as never)
    const slots = ctx.get('slots') as SlotRegistry
    slots.register({
      name: 'root',
      children: {
        'conversation.hero.capabilities.item': { kind: 'list', scope: 'session-maybe' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'settings.models.footer': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const mainEntry = slots.entries('main').find(row => row.options.key === VIDEO_WORKBENCH_PANEL_ID)!
    const injected = mainEntry.inject!() as WorkbenchPageInjected & Record<string, unknown>

    const nextFn = vi.fn(async () => ({ answers: [{ id: 'fallback', selected: [] }] }))
    const ac = new AbortController()
    const pendingPromise = registeredListener!.call({}, {
      wait: { callId: 'media-gen-r_1' },
      signal: ac.signal,
      questions: [{ id: 'media-gen:r_1:ph', question: 'Confirm?', options: [{ label: '确认' }] }],
    }, nextFn)
    expect(injected.pendingQuestionsForSession?.(legacySid)).toHaveLength(1)
    ac.abort()
    await expect(pendingPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(nextFn).not.toHaveBeenCalled()
    expect(injected.pendingQuestionsForSession?.(legacySid)).toHaveLength(0)

    const ac2 = new AbortController()
    const pending2 = registeredListener!.call({}, {
      wait: { callId: 'media-gen-r_2' },
      signal: ac2.signal,
      questions: [{ id: 'media-gen:r_2:ph', question: 'Confirm 2?', options: [{ label: '确认' }] }],
    }, nextFn)
    await expect(injected.answerApprovalQuestion?.(legacySid, 'media-gen-r_2', [{ id: 'media-gen:r_2:ph', selected: ['确认'] }])).resolves.toBe(true)
    await expect(pending2).resolves.toEqual({ answers: [{ id: 'media-gen:r_2:ph', selected: ['确认'] }] })
    await fiber.dispose()
  })
})

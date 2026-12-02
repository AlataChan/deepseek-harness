/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { VideoProject } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { en, zh } from '../src/client/locales.ts'
import type { MediaCardProps } from '../src/client/MediaCard.tsx'
import { MediaCard } from '../src/client/MediaCard.tsx'
import type { MediaSessionRemotes } from '../src/client/remotes.ts'
import { WorkbenchPage, type WorkbenchPageProps } from '../src/client/WorkbenchPage.tsx'
import { createWorkbenchStore } from '../src/client/workbench-store.ts'
import { setWorksOpen, worksOpen } from '../src/client/works-state.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

const usePanelInfo: WorkbenchPageProps['usePanelInfo'] = select => select({ activePanelId: null })

const t: TranslateNS<'desktop-media'> = (key, params) => {
  const template = key in zh ? zh[key as keyof typeof zh] : key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match)
}

type ResizeCb = (entries: ReadonlyArray<{ contentRect: { width: number; height: number } }>) => void
let lastObserverCallback: ResizeCb | undefined

beforeEach(() => {
  lastObserverCallback = undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeCb) {
      lastObserverCallback = cb
    }
    observe(): void {}
    disconnect(): void {}
  })
  if (URL.createObjectURL === undefined) {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:preview-1') })
  }
  if (URL.revokeObjectURL === undefined) {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
  }
})

afterEach(() => {
  setWorksOpen(false)
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    projectId: '11111111-1111-4111-8111-111111111111',
    workspaceId: 'ws-default',
    workspaceTitle: '视频创作工作区',
    backingSessionId: SessionId('video-proj-11111111-1111-4111-8111-111111111111'),
    sessionStatus: 'dedicated',
    source: {
      sessionId: SessionId('s-origin'),
      copy: '原始脚本文案',
      shots: [{ label: '开场镜头', durationSeconds: 4 }],
      assetRefs: [{ artifactId: 'a_shot1', name: 'clip1.mp4', kind: 'video' }],
    },
    sourceAccessible: true,
    revisions: [
      {
        revision: 1,
        title: '测试工程',
        shots: [{ shotId: 's_1', artifactId: 'a_shot1', durationSeconds: 4 }],
        tracks: { layout: 'landscape' },
      },
    ],
    ...overrides,
  }
}

function makeRemotes(overrides: Partial<MediaSessionRemotes> = {}): MediaSessionRemotes {
  return {
    listMediaWorks: vi.fn(async () => ({
      ok: true as const,
      value: [{
        artifactId: 'a_shot1',
        requestId: 'r_1',
        kind: 'import' as const,
        name: 'clip1.mp4',
        sessionId: 's-origin',
        workspaceId: 'ws-default',
        createdAt: '2026-11-26T00:00:00.000Z',
      }],
    })),
    mediaRuntimeStatus: vi.fn(async () => ({
      ok: true as const,
      value: {
        ready: true,
        guidance: '',
        source: 'user' as const,
        subtitleMode: 'external-srt' as const,
        distributionConfigured: false,
      },
    })),
    openMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
    revealMediaWork: vi.fn(async () => ({ ok: true as const, value: { requested: true as const } })),
    copyMediaWorkPath: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/a.mp4' } })),
    listMediaVoices: vi.fn(async () => ({ ok: true as const, value: [] })),
    importMediaBytes: vi.fn(async () => ({
      ok: true as const,
      value: {
        artifactId: 'a_new',
        requestId: 'r_new',
        kind: 'import' as const,
        name: 'added.mp4',
        sessionId: 's-1',
        workspaceId: 'ws-default',
        createdAt: '2026-11-26T00:00:00.000Z',
      },
    })),
    saveMediaWorkAs: vi.fn(async () => ({ ok: true as const, value: { path: '/tmp/out.mp4' } })),
    videoProject: vi.fn(async (req) => {
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [] } }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    }),
    ...overrides,
  }
}

describe('WorkbenchPage & MediaCard convergence', () => {
  it('enforces exact zh/en dictionary parity', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('creates a project from Home without an active conversation or workspace', async () => {
    const store = createWorkbenchStore()
    const createdProj = makeProject({
      projectId: '22222222-2222-4222-8222-222222222222',
      revisions: [{ revision: 1, title: '春季纪实', shots: [] }],
    })
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'create') return { ok: true as const, value: { kind: 'create' as const, project: createdProj } }
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: createdProj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [createdProj] } }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const view = render(
      <WorkbenchPage {...({
        store,
        remotes: makeRemotes({
          listMediaWorks: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                artifactId: 'a_shot1',
                requestId: 'r_1',
                kind: 'import' as const,
                name: 'clip1.mp4',
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
              {
                artifactId: 'a_narr',
                requestId: 'r_2',
                kind: 'speech' as const,
                name: 'narr.mp3',
                durationSeconds: 3.5,
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
            ],
          })),
          videoProject,
        }),
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    fireEvent.change(view.getByPlaceholderText(zh['workbench.topicPlaceholder']), { target: { value: '春季纪实' } })
    fireEvent.change(view.getByPlaceholderText(zh['workbench.scriptPlaceholder']), { target: { value: '旁白初稿' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.createFromTopic'] }))

    await waitFor(() => {
      expect(store.getSnapshot().selectedProjectId).toBe(createdProj.projectId)
      expect(view.getByDisplayValue('春季纪实')).toBeTruthy()
    })
    expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ kind: 'create', title: '春季纪实', source: { copy: '旁白初稿' } }),
    }))
  })

  it('preserves player DOM instance across source collapse, switches layout at 959/960 CSS px, and restores view state', async () => {
    const store = createWorkbenchStore()
    const proj = makeProject({
      draft: {
        baseRevision: 1,
        updatedAt: '2026-11-26T00:00:00.000Z',
        title: '草稿恢复标题',
        shots: [{ shotId: 's_1', artifactId: 'a_shot1' }],
        selectedShotId: 's_1',
        previewPositionSeconds: 2.5,
      },
    })
    store.open({ projectId: proj.projectId, returnSessionId: SessionId('s-origin') })
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'openSource') {
        return {
          ok: false as const,
          error: new RemoteError('session/media-failed', 'gone', { code: 'source-unavailable' }),
        }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const closeWorkbench = vi.fn()
    const view = render(
      <WorkbenchPage {...({
        store,
        remotes: makeRemotes({ videoProject }),
        closeWorkbench,
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(view.getByDisplayValue('草稿恢复标题')).toBeTruthy()
    })
    const playerBefore = view.baseElement.querySelector('[data-workbench-player="true"]') as HTMLVideoElement
    expect(playerBefore).toBeTruthy()
    expect(view.baseElement.querySelector('[data-workbench-source="open"]')).toBeTruthy()

    // Toggle source collapse: exact same HTMLVideoElement node preserved
    fireEvent.click(view.getByRole('button', { name: zh['workbench.sourceToggle'] }))
    expect(view.baseElement.querySelector('[data-workbench-source="open"]')).toBeNull()
    const playerAfter = view.baseElement.querySelector('[data-workbench-player="true"]')
    expect(playerAfter).toBe(playerBefore)

    // Responsive 959 vs 960 CSS px breakpoint
    act(() => {
      lastObserverCallback?.([{ contentRect: { width: 959, height: 700 } }])
    })
    expect(view.baseElement.querySelector('[data-workbench-layout="narrow"]')).toBeTruthy()
    act(() => {
      lastObserverCallback?.([{ contentRect: { width: 960, height: 700 } }])
    })
    expect(view.baseElement.querySelector('[data-workbench-layout="wide"]')).toBeTruthy()

    // Reopen source and test unavailable source error handling
    fireEvent.click(view.getByRole('button', { name: zh['workbench.sourceToggle'] }))
    fireEvent.click(view.getByRole('button', { name: zh['workbench.returnSource'] }))
    await waitFor(() => {
      expect(view.getByText(zh['workbench.sourceMissing'])).toBeTruthy()
    })

    // Unsaved draft exit confirmation dialog
    fireEvent.click(view.getByRole('button', { name: zh['workbench.backToChat'] }))
    expect(view.getByRole('dialog', { name: zh['workbench.exitPromptTitle'] })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['workbench.exitStay'] }))
    expect(closeWorkbench).not.toHaveBeenCalled()
  })

  it('keeps landscape & portrait crop independent, cancels preview cleanly, and handles draftConflict recovery', async () => {
    const store = createWorkbenchStore()
    const proj = makeProject({
      draft: {
        baseRevision: 1,
        updatedAt: '2026-11-26T00:00:00.000Z',
        title: '冲突草稿',
        shots: [{ shotId: 's_1', artifactId: 'a_shot1' }],
      },
      draftConflict: true,
      revisions: [
        { revision: 2, title: '远端新版', shots: [{ shotId: 's_1', artifactId: 'a_shot1' }] },
        { revision: 1, title: '初始版', shots: [{ shotId: 's_1', artifactId: 'a_shot1' }] },
      ],
    })
    store.open({ projectId: proj.projectId })
    let rejectPreview: ((err: Error) => void) | undefined
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req, signal?: AbortSignal) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'renderPreview') {
        return await new Promise((_resolve, reject) => {
          rejectPreview = reject
          signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
        })
      }
      if (req.operation.kind === 'cancelPreview') return { ok: true as const, value: { kind: 'cancelPreview' as const, cancelled: true } }
      if (req.operation.kind === 'save') {
        return { ok: true as const, value: { kind: 'save' as const, project: makeProject() } }
      }
      if (req.operation.kind === 'saveDraft') {
        return { ok: true as const, value: { kind: 'saveDraft' as const, project: proj } }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const view = render(
      <WorkbenchPage {...({
        store,
        remotes: makeRemotes({
          listMediaWorks: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                artifactId: 'a_shot1',
                requestId: 'r_1',
                kind: 'import' as const,
                name: 'clip1.mp4',
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
              {
                artifactId: 'a_narr',
                requestId: 'r_2',
                kind: 'speech' as const,
                name: 'narr.mp3',
                durationSeconds: 3.5,
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
            ],
          })),
          videoProject,
        }),
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(view.getByText(zh['workbench.conflictTitle'])).toBeTruthy()
    })
    // Adjust landscape focalX, switch to portrait, adjust separately without clobbering landscape
    const slidersLandscape = view.getAllByRole('slider')
    fireEvent.change(slidersLandscape[0]!, { target: { value: '0.2' } })
    fireEvent.click(view.getByRole('button', { name: zh['projects.portrait'] }))
    const slidersPortrait = view.getAllByRole('slider')
    fireEvent.change(slidersPortrait[0]!, { target: { value: '0.8' } })
    fireEvent.click(view.getByRole('button', { name: zh['projects.landscape'] }))
    expect((view.getAllByRole('slider')[0] as HTMLInputElement).value).toBe('0.2')

    // Start preview render and cancel
    fireEvent.click(view.getByRole('button', { name: zh['workbench.previewDraft'] }))
    await waitFor(() => {
      expect(view.getByRole('button', { name: zh['workbench.cancelPreview'] })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.cancelPreview'] }))
    rejectPreview?.(new Error('Aborted'))
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: { kind: 'cancelPreview', projectId: proj.projectId },
      }))
    })

    // Conflict recovery reapply saves cleanly onto latest revision (v2)
    fireEvent.click(view.getByRole('button', { name: zh['workbench.conflictReapply'] }))
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: expect.objectContaining({ kind: 'save', expectedRevision: 2, clearDraft: true }),
      }))
    })
  })

  it('reacquires authorized cached preview across route unmount/remount, restores currentTime on loadedmetadata, and handles missing cache', async () => {
    let urlCounter = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:reacq-${++urlCounter}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const store = createWorkbenchStore()
    const proj = makeProject()
    store.open({ projectId: proj.projectId })
    const previewVersion = 'a'.repeat(64)
    const previewArtifact = 'b'.repeat(64)
    let cacheAvailable = true
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'renderPreview') {
        return {
          ok: true as const,
          value: {
            kind: 'renderPreview' as const,
            artifactId: previewArtifact,
            version: previewVersion,
            size: 3,
            subtitleMode: 'burn-in' as const,
            durationSeconds: 4,
            cached: false,
            token: 1,
          },
        }
      }
      if (req.operation.kind === 'preview') {
        if (!cacheAvailable) {
          return { ok: false as const, error: new RemoteError('session/media-failed', 'missing', { code: 'preview-unavailable' }) }
        }
        return {
          ok: true as const,
          value: { kind: 'preview' as const, size: 3, version: 'chunkv1', bytes: btoa('mp4') },
        }
      }
      if (req.operation.kind === 'releasePreview') {
        return { ok: true as const, value: { kind: 'releasePreview' as const, released: true } }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const firstView = render(
      <WorkbenchPage {...({ store, remotes: makeRemotes({ videoProject }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    await waitFor(() => { expect(firstView.getByDisplayValue('测试工程')).toBeTruthy() })
    fireEvent.click(firstView.getByRole('button', { name: zh['workbench.previewDraft'] }))
    const firstPlayer = await waitFor(() => {
      const el = firstView.baseElement.querySelector('[data-workbench-player="true"]') as HTMLVideoElement
      expect(el.getAttribute('src')).toBe('blob:reacq-1')
      return el
    })
    firstPlayer.currentTime = 4.25
    fireEvent.timeUpdate(firstPlayer)
    firstView.unmount()

    expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
      operation: { kind: 'releasePreview', projectId: proj.projectId, version: previewVersion },
    }))

    // Remount onto same store: reacquires authorized preview + lease and waits for loadedmetadata to set currentTime
    const secondView = render(
      <WorkbenchPage {...({ store, remotes: makeRemotes({ videoProject }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    const secondPlayer = await waitFor(() => {
      const el = secondView.baseElement.querySelector('[data-workbench-player="true"]') as HTMLVideoElement
      expect(el.getAttribute('src')).toBe('blob:reacq-2')
      return el
    })
    expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
      operation: {
        kind: 'preview',
        artifactId: previewArtifact,
        projectId: proj.projectId,
        offset: 0,
        version: previewVersion,
        lease: true,
      },
    }), expect.any(AbortSignal))
    expect(secondPlayer.currentTime).toBe(0)
    fireEvent.loadedMetadata(secondPlayer)
    expect(secondPlayer.currentTime).toBe(4.25)
    secondView.unmount()

    // Remount when preview cache was evicted: visibly marks missing and offers regenerate button
    cacheAvailable = false
    const thirdView = render(
      <WorkbenchPage {...({ store, remotes: makeRemotes({ videoProject }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(thirdView.getByText(zh['workbench.previewMissing'])).toBeTruthy()
      expect(thirdView.getByRole('button', { name: zh['workbench.previewRegenerate'] })).toBeTruthy()
    })
  })

  it('invalidates running render and slow chunk fetch on crop edit, preserves playable preview marked stale, and fences late completion', async () => {
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:stale-${++urlSeq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const store = createWorkbenchStore()
    const proj = makeProject()
    store.open({ projectId: proj.projectId })
    let renderCalls = 0
    let resolveSlowRender: ((res: { ok: true; value: { kind: 'renderPreview'; artifactId: string; version: string; size: number; subtitleMode: 'burn-in'; durationSeconds: number; cached: false; token: number } }) => void) | undefined
    let resolveSlowChunk: ((res: { ok: true; value: { kind: 'preview'; size: number; version: string; bytes: string } }) => void) | undefined
    let slowChunkMode = false
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'renderPreview') {
        renderCalls += 1
        if (renderCalls === 1) {
          return {
            ok: true as const,
            value: { kind: 'renderPreview' as const, artifactId: 'c'.repeat(64), version: 'd'.repeat(64), size: 3, subtitleMode: 'external-srt' as const, durationSeconds: 4, cached: false, token: 1 },
          }
        }
        if (slowChunkMode) {
          return {
            ok: true as const,
            value: { kind: 'renderPreview' as const, artifactId: 'e'.repeat(64), version: 'f'.repeat(64), size: 3, subtitleMode: 'external-srt' as const, durationSeconds: 4, cached: false, token: 3 },
          }
        }
        return await new Promise((resolve) => { resolveSlowRender = resolve })
      }
      if (req.operation.kind === 'preview') {
        if (slowChunkMode) {
          return await new Promise((resolve) => { resolveSlowChunk = resolve })
        }
        return { ok: true as const, value: { kind: 'preview' as const, size: 3, version: 'cv1', bytes: btoa('mp4') } }
      }
      if (req.operation.kind === 'cancelPreview') return { ok: true as const, value: { kind: 'cancelPreview' as const, cancelled: true } }
      if (req.operation.kind === 'releasePreview') return { ok: true as const, value: { kind: 'releasePreview' as const, released: true } }
      if (req.operation.kind === 'saveDraft') return { ok: true as const, value: { kind: 'saveDraft' as const, project: proj } }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const view = render(
      <WorkbenchPage {...({ store, remotes: makeRemotes({ videoProject }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    await waitFor(() => { expect(view.getByDisplayValue('测试工程')).toBeTruthy() })
    // Establish initial playable preview
    fireEvent.click(view.getByRole('button', { name: zh['workbench.previewDraft'] }))
    await waitFor(() => {
      expect(view.baseElement.querySelector('[data-workbench-player="true"]')?.getAttribute('src')).toBe('blob:stale-1')
    })

    // Start slow render #2 then immediately edit crop: aborts + sends cancelPreview + preserves playable URL marked stale
    fireEvent.click(view.getByRole('button', { name: zh['workbench.previewDraft'] }))
    await waitFor(() => { expect(resolveSlowRender).toBeDefined() })
    fireEvent.change(view.getAllByRole('slider')[0]!, { target: { value: '0.35' } })
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: { kind: 'cancelPreview', projectId: proj.projectId },
      }))
    })
    expect(view.baseElement.querySelector('[data-workbench-player="true"]')?.getAttribute('src')).toBe('blob:stale-1')
    expect(view.getByText(zh['workbench.previewStale'])).toBeTruthy()
    expect(view.getByRole('button', { name: zh['workbench.previewRegenerate'] })).toBeTruthy()

    // Late render #2 response is fenced and never replaces blob:stale-1
    await act(async () => {
      resolveSlowRender?.({
        ok: true,
        value: { kind: 'renderPreview', artifactId: '0'.repeat(64), version: '1'.repeat(64), size: 3, subtitleMode: 'burn-in', durationSeconds: 4, cached: false, token: 2 },
      })
    })
    expect(view.baseElement.querySelector('[data-workbench-player="true"]')?.getAttribute('src')).toBe('blob:stale-1')

    // Start render #3 with slow chunk fetch, switch aspect before chunk finishes: late chunk is fenced and disposed
    slowChunkMode = true
    fireEvent.click(view.getByRole('button', { name: zh['workbench.previewRegenerate'] }))
    await waitFor(() => { expect(resolveSlowChunk).toBeDefined() })
    fireEvent.click(view.getByRole('button', { name: zh['projects.portrait'] }))
    await act(async () => {
      resolveSlowChunk?.({
        ok: true,
        value: { kind: 'preview', size: 3, version: 'cv-late', bytes: btoa('new') },
      })
    })
    expect(view.baseElement.querySelector('[data-workbench-player="true"]')?.getAttribute('src')).toBe('blob:stale-1')
    expect(revokeSpy).toHaveBeenCalledWith('blob:stale-2')
  })

  it('redacts unauthorized source safely while preserving inline topic copy, flushes before leaving to source, and serializes save/discard against pending debounce', async () => {
    // 1. Revoked source stays editable & shows forbidden notice; inline topic copy works without sessionId
    const revokedProj = makeProject({
      source: undefined,
      sourceAccessible: false,
    })
    const topicProj = makeProject({
      source: { copy: '纯本地主题旁白文案' },
    })
    delete (topicProj as { sourceAccessible?: boolean }).sourceAccessible
    let activeProj = revokedProj
    const store1 = createWorkbenchStore()
    store1.open({ projectId: revokedProj.projectId })
    const revokedRemote = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: activeProj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [activeProj] } }
      if (req.operation.kind === 'save') return { ok: true as const, value: { kind: 'save' as const, project: { ...activeProj, revisions: [{ ...activeProj.revisions[0]!, title: req.operation.title, revision: 2 }] } } }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const vRevoked = render(
      <WorkbenchPage {...({ store: store1,
        remotes: makeRemotes({ videoProject: revokedRemote }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(vRevoked.getByText(zh['workbench.sourceForbidden'])).toBeTruthy()
      expect(vRevoked.queryByRole('button', { name: zh['workbench.returnSource'] })).toBeNull()
    })
    fireEvent.click(vRevoked.getByRole('button', { name: zh['workbench.saveRevision'] }))
    await waitFor(() => { expect(vRevoked.getByText(zh['projects.saved'])).toBeTruthy() })
    vRevoked.unmount()

    activeProj = topicProj
    const storeTopic = createWorkbenchStore()
    storeTopic.open({ projectId: topicProj.projectId })
    const vTopic = render(
      <WorkbenchPage {...({ store: storeTopic,
        remotes: makeRemotes({ videoProject: revokedRemote }), usePanelInfo, t } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(vTopic.getByText('纯本地主题旁白文案')).toBeTruthy()
      expect(vTopic.queryByRole('button', { name: zh['workbench.returnSource'] })).toBeNull()
    })
    vTopic.unmount()

    // 2. Pending debounce flush on source navigation (with failure handling + reopen) and save/discard serialization
    vi.useFakeTimers()
    try {
      const baseProj = makeProject()
      let currentHostProj = baseProj
      const ops: string[] = []
      let failNextDraft = true
      let releaseSlowDraft: (() => void) | undefined
      let blockNextDraft = false
      const openSession = vi.fn()
      const store2 = createWorkbenchStore()
      store2.open({ projectId: baseProj.projectId })
      const raceRemote = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
        ops.push(req.operation.kind)
        if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: currentHostProj } }
        if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [currentHostProj] } }
        if (req.operation.kind === 'saveDraft') {
          if (failNextDraft) {
            failNextDraft = false
            return { ok: false as const, error: new RemoteError('session/media-failed', 'disk full', { code: 'task-failed' }) }
          }
          if (blockNextDraft) {
            blockNextDraft = false
            await new Promise<void>((resolve) => { releaseSlowDraft = resolve })
          }
          currentHostProj = {
            ...currentHostProj,
            draft: {
              baseRevision: req.operation.baseRevision,
              updatedAt: '2026-11-26T00:00:01.000Z',
              title: req.operation.title,
              shots: currentHostProj.revisions[0]!.shots,
            },
          }
          return { ok: true as const, value: { kind: 'saveDraft' as const, project: currentHostProj } }
        }
        if (req.operation.kind === 'openSource') {
          return { ok: true as const, value: { kind: 'openSource' as const, sessionId: SessionId('s-origin'), workspaceId: 'ws-default' } }
        }
        if (req.operation.kind === 'save') {
          const { draft: _d, ...rest } = currentHostProj
          currentHostProj = {
            ...rest,
            revisions: [{
              revision: req.operation.expectedRevision + 1,
              title: req.operation.title,
              shots: rest.revisions[0]!.shots,
            }, ...rest.revisions],
          }
          return { ok: true as const, value: { kind: 'save' as const, project: currentHostProj } }
        }
        if (req.operation.kind === 'discardDraft') {
          const { draft: _d, ...rest } = currentHostProj
          currentHostProj = rest
          return { ok: true as const, value: { kind: 'discardDraft' as const, project: currentHostProj } }
        }
        return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
      })
      const view = render(
        <WorkbenchPage {...({ store: store2,
          remotes: makeRemotes({ videoProject: raceRemote }), openSession, usePanelInfo, t } as WorkbenchPageProps)} />,
      )
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(view.getByDisplayValue('测试工程')).toBeTruthy()

      // Edit title and immediately return to source (<350ms): when flush fails, stays put; second try flushes draft before openSource
      fireEvent.change(view.getByLabelText(zh['projects.name']), { target: { value: '未落地草稿标题' } })
      await act(async () => {
        fireEvent.click(view.getByRole('button', { name: zh['workbench.returnSource'] }))
        await Promise.resolve(); await Promise.resolve()
      })
      expect(openSession).not.toHaveBeenCalled()
      expect(view.getByText('disk full')).toBeTruthy()

      fireEvent.change(view.getByLabelText(zh['projects.name']), { target: { value: '待返回草稿标题' } })
      await act(async () => {
        fireEvent.click(view.getByRole('button', { name: zh['workbench.returnSource'] }))
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(openSession).toHaveBeenCalledWith(SessionId('s-origin'))
      expect(currentHostProj.draft?.title).toBe('待返回草稿标题')
      view.unmount()

      // Reopen preserves flushed draft, and formal save cancels pending + in-flight saveDraft cleanly
      const reopenView = render(
        <WorkbenchPage {...({ store: store2,
          remotes: makeRemotes({ videoProject: raceRemote }), openSession, usePanelInfo, t } as WorkbenchPageProps)} />,
      )
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(reopenView.getByDisplayValue('待返回草稿标题')).toBeTruthy()

      // Trigger in-flight saveDraft via 350ms timer, then immediately save formal revision while saveDraft is blocked
      blockNextDraft = true
      fireEvent.change(reopenView.getByLabelText(zh['projects.name']), { target: { value: '最终正式版' } })
      await act(async () => { vi.advanceTimersByTime(360); await Promise.resolve() })
      ops.length = 0
      fireEvent.click(reopenView.getByRole('button', { name: zh['workbench.saveRevision'] }))
      await act(async () => {
        releaseSlowDraft?.()
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      vi.advanceTimersByTime(500)
      await act(async () => { await Promise.resolve() })
      expect(ops).toEqual(['save', 'listAll'])
      expect(currentHostProj.draft).toBeUndefined()
      expect(currentHostProj.revisions[0]?.title).toBe('最终正式版')

      // Discard race: edit (<350ms) then discard immediately does not recreate draft after timer elapses
      fireEvent.change(reopenView.getByLabelText(zh['projects.name']), { target: { value: '丢弃前改动' } })
      ops.length = 0
      await act(async () => {
        fireEvent.click(reopenView.getByRole('button', { name: zh['workbench.discardDraft'] }))
        await Promise.resolve(); await Promise.resolve()
      })
      vi.advanceTimersByTime(500)
      await act(async () => { await Promise.resolve() })
      expect(ops).toEqual(['discardDraft'])
      expect(currentHostProj.draft).toBeUndefined()
      expect(reopenView.getByDisplayValue('最终正式版')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports runtime setup, cancel, retry, approvals, and workbenchEnabled: false disabled routing', async () => {
    const store = createWorkbenchStore()
    const proj = makeProject()
    store.open({ projectId: proj.projectId })
    const answerApprovalQuestion = vi.fn(async () => true)
    const videoProject = vi.fn(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'runtimeDetect') {
        return {
          ok: true as const,
          value: {
            kind: 'runtimeDetect' as const,
            detected: true,
            status: { ready: true, homeDisplay: '$DSH_HOME/media', guidance: '', source: 'user' as const, subtitleMode: 'burn-in' as const },
          },
        }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const view = render(
      <WorkbenchPage {...({
        store,
        remotes: makeRemotes({
          mediaRuntimeStatus: vi.fn(async () => ({
            ok: true as const,
            value: { ready: false, guidance: 'install', distributionConfigured: false },
          })),
          videoProject,
        }),
        pendingQuestionsForSession: () => [{
          callId: 'call-1',
          questions: [{ id: 'q-1', question: '确认生成付费视频（¥1.00）？', options: [{ label: '确认' }, { label: '取消' }] }],
        }],
        answerApprovalQuestion,
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(view.getByDisplayValue('测试工程')).toBeTruthy()
    })
    // Approvals overlay resolves backing session ask_user_question
    fireEvent.click(view.getByRole('button', { name: '待审批 (1)' }))
    fireEvent.click(view.getByRole('button', { name: '确认' }))
    await waitFor(() => {
      expect(answerApprovalQuestion).toHaveBeenCalledWith(proj.backingSessionId, 'call-1', [{ id: 'q-1', selected: ['确认'] }])
    })
    // Video tools tab shows unconfigured hosted URL guidance & supports Homebrew detection
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabTools'] }))
    expect(view.getByText(zh['runtime.unconfigured'])).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['runtime.detectBtn'] }))
    await waitFor(() => {
      expect(view.getByText(/烧录字幕与独立字幕/)).toBeTruthy()
    })
    view.unmount()

    // Disabled mode routes cleanly to Works and MediaCard disables editing
    const disabledRemotes = makeRemotes({
      mediaRuntimeStatus: vi.fn(async () => ({
        ok: true as const,
        value: { ready: true, guidance: '', workbenchEnabled: false },
      })),
    })
    const disabledView = render(
      <WorkbenchPage {...({
        store,
        remotes: disabledRemotes,
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    await waitFor(() => {
      expect(disabledView.getByText(zh['workbench.disabledTitle'])).toBeTruthy()
    })
    fireEvent.click(disabledView.getByRole('button', { name: zh['workbench.openWorks'] }))
    expect(worksOpen()).toBe(true)
    disabledView.unmount()

    setWorksOpen(false)
    const openProject = vi.fn()
    const card = render(
      <MediaCard {...({
        toolName: 'media_save_video_project',
        block: {
          kind: 'tool-result',
          isError: false,
          content: [{ type: 'text', text: `saved video project ${proj.projectId} revision 1` }],
          meta: { kind: 'project', projectId: proj.projectId, revision: 1, title: '会话片单' },
        } as never,
        remotes: disabledRemotes,
        sessionId: SessionId('s-1'),
        openProject,
        t,
      } as MediaCardProps)} />,
    )
    fireEvent.click(card.getByRole('button'))
    await waitFor(() => {
      expect(card.getByText(zh['workbench.disabledBody'])).toBeTruthy()
    })
    expect(openProject).not.toHaveBeenCalled()
  })

  it('gates assets by media kind, supports music/SRT/timed narration tracks, historical revision restore/export, and live approval updates', async () => {
    const store = createWorkbenchStore()
    const proj = makeProject({
      revisions: [
        {
          revision: 2,
          title: '第二版标题',
          shots: [{ shotId: 's_2', artifactId: 'a_shot1', durationSeconds: 5 }],
          tracks: { layout: 'landscape' },
        },
        {
          revision: 1,
          title: '初版标题',
          shots: [{ shotId: 's_1', artifactId: 'a_shot1', durationSeconds: 3 }],
          tracks: { layout: 'portrait', musicId: 'a_bgm' },
        },
      ],
    })
    store.open({ projectId: proj.projectId })
    let questionsList = [{
      callId: 'call-1',
      questions: [{ id: 'q-1', question: '旧审批？', options: [{ label: '同意' }] }],
    }]
    let notifyApprovals: (() => void) | undefined
    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'get') return { ok: true as const, value: { kind: 'get' as const, project: proj } }
      if (req.operation.kind === 'listAll') return { ok: true as const, value: { kind: 'listAll' as const, projects: [proj] } }
      if (req.operation.kind === 'saveDraft') return { ok: true as const, value: { kind: 'saveDraft' as const, project: proj } }
      if (req.operation.kind === 'export') {
        return {
          ok: true as const,
          value: {
            kind: 'export' as const,
            work: {
              artifactId: 'a_out', requestId: 'r_out', kind: 'composed' as const, name: 'out.mp4', sessionId: 's-1', createdAt: '2026-11-26T00:00:00.000Z',
            },
          },
        }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })
    const remotes = makeRemotes({
      videoProject,
      listMediaWorks: vi.fn(async () => ({
        ok: true as const,
        value: [
          { artifactId: 'a_shot1', requestId: 'r1', kind: 'import' as const, name: 'clip1.mp4', sessionId: 's', workspaceId: 'ws-default', createdAt: '2026-11-26T00:00:00.000Z' },
          { artifactId: 'a_bgm', requestId: 'r2', kind: 'speech' as const, name: '配乐.mp3', sessionId: 's', workspaceId: 'ws-default', createdAt: '2026-11-26T00:00:00.000Z' },
          { artifactId: 'a_narr', requestId: 'r3', kind: 'import' as const, name: '旁白.wav', sessionId: 's', workspaceId: 'ws-default', createdAt: '2026-11-26T00:00:00.000Z' },
          { artifactId: 'a_srt', requestId: 'r4', kind: 'import' as const, name: '字幕.srt', sessionId: 's', workspaceId: 'ws-default', createdAt: '2026-11-26T00:00:00.000Z' },
        ],
      })),
    })
    const view = render(
      <WorkbenchPage {...({
        store,
        remotes,
        pendingQuestionsForSession: () => questionsList,
        subscribeApprovals: (_sid, cb) => {
          notifyApprovals = cb
          return () => { notifyApprovals = undefined }
        },
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )
    await waitFor(() => { expect(view.getByDisplayValue('第二版标题')).toBeTruthy() })

    // Live approval count updates via subscribeApprovals callback
    expect(view.getByRole('button', { name: '待审批 (1)' })).toBeTruthy()
    act(() => {
      questionsList = [
        ...questionsList,
        { callId: 'call-2', questions: [{ id: 'q-2', question: '新审批？', options: [{ label: '确认' }] }] },
      ]
      notifyApprovals?.()
    })
    expect(view.getByRole('button', { name: '待审批 (2)' })).toBeTruthy()

    // Assets tab gates "add as shot" exclusively to video/image assets (never audio or SRT)
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabAssets'] }))
    expect(view.getAllByRole('button', { name: zh['projects.add'] })).toHaveLength(1)

    // Voice & music tab edits musicId, subtitlesId, and timed narration offset
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabVoice'] }))
    fireEvent.change(view.getByLabelText(zh['projects.music']), { target: { value: 'a_bgm' } })
    fireEvent.change(view.getByLabelText(zh['projects.captions']), { target: { value: 'a_srt' } })
    fireEvent.change(view.getByLabelText(zh['projects.narration']), { target: { value: 'a_narr' } })
    fireEvent.change(view.getByLabelText(zh['projects.offset']), { target: { value: '1.5' } })

    // Export tab selects historical v1 revision, restores it onto editor, or exports selected revision
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabExport'] }))
    fireEvent.change(view.getByLabelText(zh['projects.version']), { target: { value: '1' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.restoreRevision'] }))
    expect(view.getByDisplayValue('初版标题')).toBeTruthy()
    fireEvent.click(view.getAllByRole('button', { name: zh['projects.export'] })[0]!)
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: { kind: 'export', projectId: proj.projectId, revision: 1 },
      }))
    })
  })

  it('supports Phase B topic drafting (with model-missing fallback), missing-asset guidance, local substitution, auditions, editable captions, and cost approvals', async () => {
    const store = createWorkbenchStore()
    let modelMissingFirst = true
    let serverProject = makeProject({
      projectId: '33333333-3333-4333-8333-333333333333',
      revisions: [{
        revision: 1,
        title: '海岸保护',
        script: '海草床守护蓝色海岸。',
        targetDurationSeconds: 15,
        shots: [{ shotId: 's_miss', label: '空镜占位', copy: '清晨海风拂过滩涂。', durationSeconds: 5, visualSource: 'missing' }],
      }],
    })
    const generationsList: Array<{
      requestId: string
      createRequestId: string
      projectId: string
      shotId?: string
      mode: 'still' | 'video' | 'speech'
      stage: 'proposed' | 'approved' | 'submitted' | 'running' | 'downloaded' | 'composed' | 'failed' | 'stopped' | 'pending-recovery'
      label: string
      prompt: string
      provider?: 'minimax' | 'seedance'
      promptHash: string
      inputHashes: readonly string[]
      estimatedYuan: number
      artifactId?: string
      createdAt: string
    }> = []

    const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req) => {
      if (req.operation.kind === 'create') {
        return { ok: true as const, value: { kind: 'create' as const, project: serverProject } }
      }
      if (req.operation.kind === 'get') {
        return { ok: true as const, value: { kind: 'get' as const, project: serverProject } }
      }
      if (req.operation.kind === 'listAll') {
        return { ok: true as const, value: { kind: 'listAll' as const, projects: [serverProject] } }
      }
      if (req.operation.kind === 'draftTopic') {
        if (modelMissingFirst) {
          modelMissingFirst = false
          return {
            ok: true as const,
            value: {
              kind: 'draftTopic' as const,
              status: 'model-missing' as const,
              project: serverProject,
              message: zh['workbench.draftTopicModelMissing'],
            },
          }
        }
        return { ok: true as const, value: { kind: 'draftTopic' as const, status: 'started' as const, project: serverProject } }
      }
      if (req.operation.kind === 'readAudio') {
        return {
          ok: true as const,
          value: { kind: 'readAudio' as const, size: 4, mimeType: 'audio/mpeg', bytes: btoa('MP3!') },
        }
      }
      if (req.operation.kind === 'proposeGeneration') {
        const est = req.operation.mode === 'still' ? 0.025 : req.operation.mode === 'speech' ? 0.01 : 2.5
        const rec = {
          requestId: `gen_${generationsList.length + 1}`,
          createRequestId: req.operation.createRequestId,
          projectId: req.operation.projectId,
          ...(req.operation.shotId === undefined ? {} : { shotId: req.operation.shotId }),
          mode: req.operation.mode,
          stage: 'proposed' as const,
          label: `生成-${req.operation.mode}`,
          prompt: req.operation.prompt,
          ...(req.operation.provider === undefined ? {} : { provider: req.operation.provider }),
          promptHash: `ph_${generationsList.length + 1}`,
          inputHashes: [],
          estimatedYuan: est,
          createdAt: '2026-11-27T00:00:00.000Z',
        }
        generationsList.unshift(rec)
        pendingQuestionList = [{
          callId: `media-gen-${rec.requestId}`,
          questions: [{
            id: `media-gen:${rec.requestId}:${rec.promptHash}`,
            question: `确认付费生成（¥${est.toFixed(2)}）？`,
            detail: `${rec.prompt} · ¥${est.toFixed(2)}`,
            options: [{ label: '确认' }, { label: '取消' }],
          }],
        }]
        notifyApprovals?.()
        return {
          ok: true as const,
          value: {
            kind: 'proposeGeneration' as const,
            record: rec,
            budget: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 },
          },
        }
      }
      if (req.operation.kind === 'confirmGeneration') {
        throw new Error('confirmGeneration must not be called from WorkbenchPage')
      }
      if (req.operation.kind === 'cancelGeneration') {
        const cancelRequestId = req.operation.requestId
        const target = generationsList.find(item => item.requestId === cancelRequestId)!
        target.stage = 'stopped'
        pendingQuestionList = pendingQuestionList.filter(q => q.callId !== `media-gen-${target.requestId}`)
        notifyApprovals?.()
        return { ok: true as const, value: { kind: 'cancelGeneration' as const, record: { ...target } } }
      }
      if (req.operation.kind === 'generationStatus') {
        return {
          ok: true as const,
          value: {
            kind: 'generationStatus' as const,
            generations: generationsList.map(item => ({ ...item })),
            topicDraftStatus: 'idle' as const,
            budget: { calls: generationsList.filter(i => i.stage !== 'proposed' && i.stage !== 'stopped').length, yuan: 0, maxCalls: 8, maxYuan: 40 },
          },
        }
      }
      if (req.operation.kind === 'saveDraft') {
        serverProject = {
          ...serverProject,
          draft: {
            baseRevision: req.operation.baseRevision,
            updatedAt: '2026-11-27T00:00:00.000Z',
            title: req.operation.title,
            script: req.operation.script,
            targetDurationSeconds: req.operation.targetDurationSeconds,
            shots: req.operation.shots.map((s, idx) => ({ ...s, shotId: s.shotId ?? `s_${idx}` })),
            tracks: req.operation.tracks,
          },
        }
        return { ok: true as const, value: { kind: 'saveDraft' as const, project: serverProject } }
      }
      return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
    })

    let pendingQuestionList: Array<{
      callId: string
      questions: readonly { id: string; question: string; detail?: string; options?: readonly { label: string }[] }[]
    }> = []
    let notifyApprovals: (() => void) | undefined
    const answerApprovalQuestion = vi.fn(async (
      _sid: SessionId,
      callId: string,
      answers: readonly { id: string; selected: readonly string[] }[],
    ) => {
      const reqId = callId.replace(/^media-gen-/u, '')
      const target = generationsList.find(item => item.requestId === reqId)
      if (target !== undefined) {
        target.stage = answers[0]?.selected[0] === '确认' ? 'running' : 'stopped'
      }
      pendingQuestionList = pendingQuestionList.filter(q => q.callId !== callId)
      notifyApprovals?.()
      return true
    })

    const view = render(
      <WorkbenchPage {...({
        store,
        remotes: makeRemotes({
          listMediaWorks: vi.fn(async () => ({
            ok: true as const,
            value: [
              {
                artifactId: 'a_shot1',
                requestId: 'r_1',
                kind: 'import' as const,
                name: 'clip1.mp4',
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
              {
                artifactId: 'a_narr',
                requestId: 'r_2',
                kind: 'speech' as const,
                name: 'narr.mp3',
                durationSeconds: 3.5,
                sessionId: 's-origin',
                workspaceId: 'ws-default',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
            ],
          })),
          videoProject,
        }),
        pendingQuestionsForSession: () => pendingQuestionList,
        subscribeApprovals: (_sid, cb) => {
          notifyApprovals = cb
          return () => { notifyApprovals = undefined }
        },
        answerApprovalQuestion,
        usePanelInfo,
        t,
      } as WorkbenchPageProps)} />,
    )

    // Topic start inputs trigger create + draftTopic with model-missing fallback notice
    fireEvent.change(view.getByPlaceholderText(zh['workbench.topicPlaceholder']), { target: { value: '海岸保护' } })
    fireEvent.change(view.getByLabelText(zh['workbench.targetDuration']), { target: { value: '20' } })
    fireEvent.change(view.getByLabelText(zh['workbench.targetLayout']), { target: { value: 'portrait' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.createFromTopic'] }))

    await waitFor(() => {
      expect(view.getByDisplayValue('海岸保护')).toBeTruthy()
      expect(view.getAllByText(zh['workbench.draftTopicModelMissing']).length).toBeGreaterThanOrEqual(1)
    })
    expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ kind: 'draftTopic', topic: '海岸保护', targetDurationSeconds: 20, layout: 'portrait' }),
    }))

    // Missing-asset guidance appears on placeholder shot; manual AI draft trigger dispatches second draftTopic
    expect(view.getByText(zh['workbench.missingGuidance'])).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['workbench.draftTopicBtn'] }))
    await waitFor(() => {
      expect(view.getAllByText(zh['workbench.draftTopicRunning']).length).toBeGreaterThanOrEqual(1)
    })

    // Assets tab assigns local visual asset directly to the placeholder shot without dropping copy
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabAssets'] }))
    fireEvent.click(view.getByRole('button', { name: zh['workbench.assignToShot'] }))
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabTimeline'] }))
    await waitFor(() => {
      expect(view.queryByText(zh['workbench.missingGuidance'])).toBeNull()
    })

    // Voice & Captions tab: auto-generate cues from narration, adjust caption style preset, open Audition overlay
    fireEvent.click(view.getByRole('button', { name: zh['workbench.tabVoice'] }))
    fireEvent.change(view.getByLabelText(zh['projects.narration']), { target: { value: 'a_narr' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.captionAutoGenerate'] }))
    expect(view.getByDisplayValue('清晨海风拂过滩涂。')).toBeTruthy()
    fireEvent.change(view.getByLabelText(zh['workbench.captionStyleBg']), { target: { value: 'dark' } })

    // Open Voice Audition overlay, play existing audio via readAudio, close & reopen preserving typed TTS copy
    fireEvent.click(view.getAllByRole('button', { name: zh['workbench.auditionBtn'] })[0]!)
    fireEvent.change(view.getByLabelText(zh['workbench.auditionSelectAudio']), { target: { value: 'a_narr' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.auditionPlay'] }))
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: expect.objectContaining({ kind: 'readAudio', artifactId: 'a_narr' }),
      }), expect.any(AbortSignal))
    })
    fireEvent.change(view.getByLabelText(zh['workbench.auditionTextLabel']), { target: { value: '试听一段新旁白' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.closeOverlay'] }))
    fireEvent.click(view.getAllByRole('button', { name: zh['workbench.auditionBtn'] })[0]!)
    expect(view.getByDisplayValue('试听一段新旁白')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['workbench.closeOverlay'] }))

    // Shot Generation & Cost Approval overlay: no direct approve button; real userQuestions prompt drives reject & approve -> cancel
    fireEvent.click(view.getByRole('button', { name: zh['workbench.genOverlayBtn'] }))
    fireEvent.change(view.getByLabelText(zh['workbench.genPromptLabel']), { target: { value: '日出时分的海草滩涂' } })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.genSubmitProposal'] }))
    await waitFor(() => {
      expect(view.getByRole('button', { name: zh['workbench.genRejectProposal'] })).toBeTruthy()
      expect(view.getByText('确认付费生成（¥0.03）？')).toBeTruthy()
    })
    expect(view.queryByText(/批准并扣费执行/)).toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['workbench.genRejectProposal'] }))
    await waitFor(() => {
      expect(view.getByText(zh['workbench.genStage.stopped'])).toBeTruthy()
    })

    fireEvent.click(view.getByRole('button', { name: zh['workbench.genModeVideoSeedance'] }))
    fireEvent.click(view.getByRole('button', { name: zh['workbench.genSubmitProposal'] }))
    await waitFor(() => {
      expect(view.getByText('确认付费生成（¥2.50）？')).toBeTruthy()
    })
    expect(view.queryByText(/批准并扣费执行/)).toBeNull()
    fireEvent.click(view.getByRole('button', { name: '确认' }))
    await waitFor(() => {
      expect(answerApprovalQuestion).toHaveBeenCalledWith(
        serverProject.backingSessionId,
        'media-gen-gen_2',
        [{ id: 'media-gen:gen_2:ph_2', selected: ['确认'] }],
      )
      expect(view.getByRole('button', { name: zh['workbench.genCancelTask'] })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: zh['workbench.genCancelTask'] }))
    await waitFor(() => {
      expect(videoProject).toHaveBeenCalledWith(expect.objectContaining({
        operation: expect.objectContaining({ kind: 'cancelGeneration', requestId: 'gen_2' }),
      }))
    })
  })

  it('polls non-overlapping through running then completion, scopes reads across project navigation, and preserves unsaved edits via conflict UI', async () => {
    vi.useFakeTimers()
    try {
      const store = createWorkbenchStore()
      const projectA = makeProject({
        projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        revisions: [{
          revision: 1,
          title: '项目A初版',
          script: '初版脚本',
          shots: [{ shotId: 's_a1', artifactId: 'a_shot1', durationSeconds: 4 }],
        }],
      })
      const projectACompleted = makeProject({
        projectId: projectA.projectId,
        revisions: [
          {
            revision: 2,
            title: '项目A智能成稿',
            script: 'Agent 完成后的最新脚本文案',
            shots: [{ shotId: 's_a2', label: 'AI 镜头', copy: '自动分镜', durationSeconds: 6, visualSource: 'missing' }],
          },
          projectA.revisions[0]!,
        ],
      })
      const projectB = makeProject({
        projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        revisions: [{
          revision: 1,
          title: '项目B保留',
          script: 'B 脚本',
          shots: [{ shotId: 's_b1', artifactId: 'a_shot1', durationSeconds: 5 }],
        }],
      })

      let currentA = projectA
      let statusPollCount = 0
      let getAAborted = false
      let releaseDelayedGetA: (() => void) | undefined
      let delayNextGetA = false

      const videoProject = vi.fn<NonNullable<MediaSessionRemotes['videoProject']>>(async (req, signal) => {
        if (req.operation.kind === 'listAll') {
          return { ok: true as const, value: { kind: 'listAll' as const, projects: [currentA, projectB] } }
        }
        if (req.operation.kind === 'budget') {
          return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
        }
        if (req.operation.kind === 'draftTopic') {
          return { ok: true as const, value: { kind: 'draftTopic' as const, status: 'started' as const, project: currentA } }
        }
        if (req.operation.kind === 'generationStatus') {
          statusPollCount += 1
          if (statusPollCount === 1) {
            return {
              ok: true as const,
              value: {
                kind: 'generationStatus' as const,
                generations: [],
                topicDraftStatus: 'running' as const,
                budget: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 },
              },
            }
          }
          currentA = projectACompleted
          return {
            ok: true as const,
            value: {
              kind: 'generationStatus' as const,
              generations: [],
              topicDraftStatus: 'completed' as const,
              budget: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 },
            },
          }
        }
        if (req.operation.kind === 'get') {
          if (req.operation.projectId === projectB.projectId) {
            return { ok: true as const, value: { kind: 'get' as const, project: projectB } }
          }
          if (delayNextGetA) {
            delayNextGetA = false
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => {
                getAAborted = true
                resolve()
              }, { once: true })
              releaseDelayedGetA = resolve
            })
          }
          return { ok: true as const, value: { kind: 'get' as const, project: currentA } }
        }
        if (req.operation.kind === 'saveDraft') {
          currentA = {
            ...currentA,
            draftConflict: currentA.revisions[0]!.revision !== req.operation.baseRevision,
            draft: {
              baseRevision: req.operation.baseRevision,
              updatedAt: '2026-11-27T00:00:00.000Z',
              title: req.operation.title,
              script: req.operation.script,
              shots: req.operation.shots.map((s, idx) => ({ ...s, shotId: s.shotId ?? `s_${idx}` })),
            },
          }
          return { ok: true as const, value: { kind: 'saveDraft' as const, project: currentA } }
        }
        return { ok: true as const, value: { kind: 'budget' as const, session: { calls: 0, yuan: 0, maxCalls: 8, maxYuan: 40 }, project: { calls: 0, yuan: 0, unavailableSources: 0 } } }
      })

      store.open({ projectId: projectA.projectId })
      const view = render(
        <WorkbenchPage {...({
          store,
          remotes: makeRemotes({ videoProject }),
          usePanelInfo,
          t,
        } as WorkbenchPageProps)} />,
      )
      await act(async () => {
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(view.getByDisplayValue('项目A初版')).toBeTruthy()

      // Start AI topic draft -> Poll 1 returns 'running', Poll 2 returns 'completed' and fetches completed revision without self-aborting
      statusPollCount = 0
      fireEvent.click(view.getByRole('button', { name: zh['workbench.draftTopicBtn'] }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(view.getAllByText(zh['workbench.draftTopicRunning']).length).toBeGreaterThanOrEqual(1)

      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(statusPollCount).toBe(1)
      expect(view.getAllByText(zh['workbench.draftTopicRunning']).length).toBeGreaterThanOrEqual(1)

      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(statusPollCount).toBe(2)
      expect(view.getByDisplayValue('项目A智能成稿')).toBeTruthy()
      expect(view.getByDisplayValue('Agent 完成后的最新脚本文案')).toBeTruthy()

      // Second run: user has unsaved local edits while AI completes -> preserve unsaved edits and raise conflict UI
      currentA = projectA
      statusPollCount = 0
      fireEvent.click(view.getByRole('button', { name: zh['workbench.draftTopicBtn'] }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      fireEvent.change(view.getByLabelText(zh['workbench.scriptLabel']), { target: { value: '用户未保存的手工脚本' } })
      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(view.getByDisplayValue('用户未保存的手工脚本')).toBeTruthy()
      expect(view.getByText(zh['workbench.conflictTitle'])).toBeTruthy()

      // Third run: navigation away to Project B mid-read aborts Project A's get and never overwrites Project B
      currentA = projectA
      statusPollCount = 0
      delayNextGetA = true
      fireEvent.click(view.getByRole('button', { name: zh['workbench.draftTopicBtn'] }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      await act(async () => {
        vi.advanceTimersByTime(1250)
        await Promise.resolve(); await Promise.resolve()
      })
      await act(async () => {
        store.selectProject(projectB.projectId)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      })
      expect(getAAborted).toBe(true)
      releaseDelayedGetA?.()
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(view.getByDisplayValue('项目B保留')).toBeTruthy()
      expect(view.queryByDisplayValue('项目A智能成稿')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

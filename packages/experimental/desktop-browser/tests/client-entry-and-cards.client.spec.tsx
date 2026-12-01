// @vitest-environment jsdom
/**
 * Client verification for `@deepseek-ai/dsh-experimental-desktop-browser`:
 * Hero 专业能力 entry, active composer trigger, task templates + local boundaries,
 * cold/blank/active/restricted session routing with custom model preservation,
 * first-use preparation/cancellation/retry states, unsupported platform banner,
 * and `BrowserOperationCard` tool views + inline `NEED_SETUP` recovery.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { InputActions, MessageImageLoader } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BrowserOperationCard,
  type BrowserOperationCardProps,
} from '../src/client/BrowserOperationCard.tsx'
import {
  BrowserCapabilitiesRow,
  BrowserComposerButton,
  type BrowserCapabilitiesRowProps,
  type BrowserComposerButtonProps,
} from '../src/client/BrowserOperationEntries.tsx'
import { BrowserOperationModal } from '../src/client/BrowserOperationModal.tsx'
import { createBrowserSource, type DesktopBrowserRemote } from '../src/client/browser-source.ts'
import { en, zh } from '../src/client/locales.ts'
import { registerUi } from '../src/client/mount.ts'
import { launchBrowserTask } from '../src/client/session-launch.ts'
import type { DesktopBrowserActionResult, DesktopBrowserStatus } from '../src/types.ts'

afterEach(() => {
  cleanup()
})

const tZh = makeTranslate(zh)
const tEn = makeTranslate(en)

function makeStatus(overrides: Partial<DesktopBrowserStatus> = {}): DesktopBrowserStatus {
  return {
    supportedPlatform: true,
    platform: 'darwin',
    arch: 'arm64',
    presetAvailable: true,
    presetId: 'browser-operation',
    stage: 'not_ready',
    dependencyReady: false,
    browserReady: true,
    providerConflict: false,
    activeSessions: 0,
    downloadedBytes: 0,
    message: 'Needs setup',
    ...overrides,
  }
}

function makeFakeContext(options: {
  sessions?: Array<{
    id: string
    blank?: boolean
    mainView?: boolean
    agentPreset?: string
    modelSelection?: { next?: { provider: string; model: string; reasoningEffort?: string } }
  }>
  workspaces?: Array<{ workspaceId: WorkspaceId; sessionIds: SessionId[] }>
  presetSelect?: (id: string) => Promise<string | undefined>
  createdSessionId?: SessionId
} = {}) {
  const createdRequests: unknown[] = []
  const modelRequests: unknown[] = []
  const promptRequests: unknown[] = []
  const openedSessions: SessionId[] = []
  const presetSelections: string[] = []

  const listState = {
    ids: (options.sessions ?? []).map(s => SessionId(s.id)),
    byId: Object.fromEntries((options.sessions ?? []).map(s => [
      s.id,
      {
        id: s.id,
        blank: s.blank ?? false,
        retainedBy: s.mainView ? { mainView: 1 } : {},
        projectionValues: {
          ...(s.agentPreset === undefined ? {} : { agentPreset: s.agentPreset }),
          ...(s.modelSelection === undefined ? {} : { modelSelection: s.modelSelection }),
        },
      },
    ])),
  }

  const fakeCtx: Pick<ClientContext, 'remote' | 'get'> = {
    remote: {
      session: {
        create: vi.fn(async (req: unknown) => {
          createdRequests.push(req)
          return {
            ok: true as const,
            value: { sessionId: options.createdSessionId ?? SessionId('new-browser-session') },
          }
        }),
        selectModel: vi.fn(async (req: unknown) => {
          modelRequests.push(req)
          return { ok: true as const, value: {} }
        }),
        prompt: vi.fn(async (req: unknown) => {
          promptRequests.push(req)
          return { ok: true as const, value: { accepted: true } }
        }),
      },
    },
    get(key: string) {
      if (key === 'sessions') {
        return { list: { getSnapshot: () => listState } }
      }
      if (key === 'workspaces') {
        return {
          list: {
            getSnapshot: () => ({ items: options.workspaces ?? [] }),
          },
        }
      }
      if (key === 'uiWorkspace') {
        return {
          openSession: (id: SessionId) => { openedSessions.push(id) },
        }
      }
      if (key === 'agentPresetSeat') {
        return {
          select: async (id: string) => {
            presetSelections.push(id)
            return options.presetSelect ? await options.presetSelect(id) : undefined
          },
        }
      }
      return undefined
    },
  } as never

  return {
    ctx: fakeCtx as ClientContext,
    createdRequests,
    modelRequests,
    promptRequests,
    openedSessions,
    presetSelections,
  }
}

describe('desktop-browser client UI, session routing, preparation states, and tool cards', () => {
  it('routes Hero and Composer entries, validates cold start, preserves drafts, and launches both templates cleanly', async () => {
    const status = makeStatus({ stage: 'ready', dependencyReady: true })
    const remote: DesktopBrowserRemote = {
      getStatus: vi.fn(async () => ({ ok: true as const, value: status })),
      prepare: vi.fn(async () => ({ ok: true as const, value: { ok: true, status } })),
      cancelPrepare: vi.fn(async () => ({ ok: true as const, value: { ok: true, status } })),
    }
    const source = createBrowserSource(remote)
    const closeMenu = vi.fn()
    const bindInput = vi.fn()

    let allowLaunch = false
    const coldCtx = makeFakeContext({ sessions: [] })
    const activeCtx = makeFakeContext({
      sessions: [{
        id: 'blank-1',
        blank: true,
        mainView: true,
        agentPreset: 'standard',
      }],
    })
    const setDraftSpy = vi.fn()
    const submitActionSpy = vi.fn()
    const mockActions: InputActions = {
      setDraft: setDraftSpy,
      submit: submitActionSpy,
      insertQuote: vi.fn(() => true),
      removeAttachment: vi.fn(),
      addFiles: vi.fn(),
      focus: vi.fn(),
    } as never

    const submitSpy = vi.fn(async (prompt: string) => {
      return await launchBrowserTask(allowLaunch ? activeCtx.ctx : coldCtx.ctx, prompt, mockActions)
    })

    const heroRowProps = {
      close: closeMenu,
      source,
      bindInputActions: bindInput,
      isActiveBrowserPreset: () => false,
      inputActions: mockActions,
      t: tZh,
    } as BrowserCapabilitiesRowProps
    const composerBtnProps = {
      source,
      bindInputActions: bindInput,
      isActiveBrowserPreset: () => false,
      inputActions: mockActions,
      t: tZh,
    } as BrowserComposerButtonProps

    render(
      <>
        <BrowserCapabilitiesRow {...heroRowProps} />
        <BrowserComposerButton {...composerBtnProps} />
        <BrowserOperationModal source={source} onSubmitPrompt={submitSpy} t={tZh} />
      </>,
    )

    // Both hero item and composer toolbar button expose localized "网页操作".
    const heroBtn = screen.getAllByText('网页操作')[0]!
    fireEvent.click(heroBtn)
    expect(closeMenu).toHaveBeenCalledTimes(1)

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy()
    })

    // Fill Public Info Collection template while workspace is missing (cold start).
    fireEvent.change(screen.getByLabelText('调研主题'), { target: { value: '2026 环保资助公告' } })
    fireEvent.change(screen.getByLabelText('目标网址（可选，每行一个）'), { target: { value: 'https://www.lwpa.org.cn/' } })
    fireEvent.click(screen.getByText('开始任务'))

    // Cold start fails loudly and keeps form inputs intact.
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('请先在左侧选择或连接一个工作文件夹')
    })
    expect(screen.getByLabelText<HTMLInputElement>('调研主题').value).toBe('2026 环保资助公告')

    // Now simulate workspace connected and submit Public Info Collection.
    allowLaunch = true
    fireEvent.click(screen.getByText('开始任务'))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(activeCtx.presetSelections).toEqual(['browser-operation'])
    expect(setDraftSpy).toHaveBeenCalledWith(expect.stringContaining('优先使用 web_search / web_fetch'))
    expect(setDraftSpy).toHaveBeenCalledWith(expect.stringContaining('https://www.lwpa.org.cn/'))
    expect(submitActionSpy).toHaveBeenCalledTimes(1)

    // Open again via active composer button and test Local Draft template + Escape dismiss.
    fireEvent.click(screen.getByRole('button', { name: '网页操作' }))
    await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })

    fireEvent.click(screen.getByRole('tab', { name: /准备申报草稿/ }))
    expect(screen.getByText(/严禁点击页面按钮、登录账号、上传附件/)).toBeTruthy()
    expect(screen.getByText(/普通 GET 打开网页仍可能产生服务端访问记录/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('项目 / 申报名称'), { target: { value: '湿地监测项目申报草稿' } })
    fireEvent.change(screen.getByLabelText('申报说明网址（公开页面，可选）'), { target: { value: 'https://www.lwpa.org.cn/' } })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('opens a new browser-operation session from active or restricted sessions while preserving workspace and custom model', async () => {
    const wsId = 'ws-1' as WorkspaceId
    const newId = SessionId('created-browser-sess')
    const harness = makeFakeContext({
      createdSessionId: newId,
      sessions: [{
        id: 'minimal-active',
        blank: false,
        mainView: true,
        agentPreset: 'minimal',
        modelSelection: {
          next: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
        },
      }],
      workspaces: [{
        workspaceId: wsId,
        sessionIds: [SessionId('minimal-active')],
      }],
    })

    const result = await launchBrowserTask(harness.ctx, 'Local draft prompt')
    expect(result).toEqual({ ok: true, sessionId: newId, createdNewSession: true })
    expect(harness.presetSelections).toEqual([])
    expect(harness.createdRequests).toEqual([{ workspaceId: wsId, agentPreset: 'browser-operation' }])
    expect(harness.modelRequests).toEqual([{
      sessionId: newId,
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    }])
    expect(harness.openedSessions).toEqual([newId])
    expect(harness.promptRequests).toHaveLength(1)
  })

  it('renders preparation transitions (未准备 -> 准备中 -> 已取消 -> 重试 -> 可用) and unsupported gate', async () => {
    let current = makeStatus({ stage: 'not_ready', dependencyReady: false })
    const prepareDeferred = Promise.withResolvers<RemoteResult<DesktopBrowserActionResult>>()

    let prepareAttempts = 0
    const remote: DesktopBrowserRemote = {
      getStatus: vi.fn(async () => ({ ok: true as const, value: current })),
      prepare: vi.fn(async () => {
        prepareAttempts += 1
        if (prepareAttempts === 1) {
          current = makeStatus({ stage: 'preparing', downloadedBytes: 1_048_576, totalBytes: 2_097_152 })
          return await prepareDeferred.promise
        }
        current = makeStatus({ stage: 'ready', dependencyReady: true, browserReady: true })
        return { ok: true as const, value: { ok: true, status: current } }
      }),
      cancelPrepare: vi.fn(async () => {
        current = makeStatus({ stage: 'canceled', dependencyReady: false, downloadedBytes: 0 })
        const outcome: DesktopBrowserActionResult = { ok: false, status: current, error: 'canceled' }
        prepareDeferred.resolve({ ok: true as const, value: outcome })
        return { ok: true as const, value: outcome }
      }),
    }
    const source = createBrowserSource(remote)

    render(
      <BrowserOperationModal
        source={source}
        onSubmitPrompt={async () => ({ ok: true, sessionId: SessionId('s1'), createdNewSession: false })}
        t={tZh}
      />,
    )

    act(() => { source.openModal() })
    await waitFor(() => { expect(screen.getByText('未准备')).toBeTruthy() })

    // Start explicit preparation -> shows Preparing + Cancel.
    fireEvent.click(screen.getByRole('button', { name: '准备依赖' }))
    await waitFor(() => { expect(screen.getByRole('button', { name: '取消准备' })).toBeTruthy() })

    // Cancel -> transitions cleanly to 已取消 + 重试准备.
    fireEvent.click(screen.getByRole('button', { name: '取消准备' }))
    await waitFor(() => { expect(screen.getByText('已取消')).toBeTruthy() })
    expect(screen.getByRole('button', { name: '重试准备' })).toBeTruthy()

    // Retry succeeds -> transitions to 可用.
    fireEvent.click(screen.getByRole('button', { name: '重试准备' }))
    await waitFor(() => { expect(screen.getByText('可用')).toBeTruthy() })

    // Verify unsupported platform disables preparation and submission honestly.
    cleanup()
    const winStatus = makeStatus({
      supportedPlatform: false,
      platform: 'win32',
      arch: 'x64',
      presetAvailable: false,
      stage: 'unsupported',
      code: 'UNSUPPORTED_PLATFORM',
    })
    const winSource = createBrowserSource({
      getStatus: vi.fn(async () => ({ ok: true as const, value: winStatus })),
      prepare: vi.fn(async () => ({ ok: true as const, value: { ok: false, status: winStatus } })),
      cancelPrepare: vi.fn(async () => ({ ok: true as const, value: { ok: false, status: winStatus } })),
    })
    render(
      <BrowserOperationModal
        source={winSource}
        onSubmitPrompt={async () => ({ ok: false, reasonKey: 'notice.unsupportedPlatform' })}
        t={tEn}
      />,
    )
    act(() => { winSource.openModal() })
    await waitFor(() => { expect(screen.getByText('Unsupported')).toBeTruthy() })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start task' }).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Prepare runtime' })).toBeNull()
  })

  it('renders BrowserOperationCard with inline NEED_SETUP prepare action and screenshot attachment preview', async () => {
    let status = makeStatus({ stage: 'not_ready', dependencyReady: false })
    const remote: DesktopBrowserRemote = {
      getStatus: vi.fn(async () => ({ ok: true as const, value: status })),
      prepare: vi.fn(async () => {
        status = makeStatus({ stage: 'ready', dependencyReady: true, browserReady: true })
        return { ok: true as const, value: { ok: true, status } }
      }),
      cancelPrepare: vi.fn(async () => ({ ok: true as const, value: { ok: true, status } })),
    }
    const source = createBrowserSource(remote)
    const noopOpen = () => {}
    const loadImage = Object.assign(
      vi.fn(async () => 'blob:shot-preview'),
      { revoke: vi.fn() },
    ) as MessageImageLoader

    const needSetupBlock: ToolResultNode = {
      kind: 'tool-result',
      seq: 1,
      time: 0,
      callId: 'call-1',
      name: 'browser_navigate',
      args: PartialArguments.fromObject({ url: 'https://www.lwpa.org.cn/' }),
      call: { name: 'browser_navigate', argsRaw: '{"url":"https://www.lwpa.org.cn/"}' },
      callTime: 0,
      content: [{ type: 'text', text: 'NEED_SETUP: Pinned agent-browser binary missing' }],
      isError: true,
      meta: { kind: 'navigate', ok: false, code: 'NEED_SETUP', url: 'https://www.lwpa.org.cn/' },
      subCalls: [],
    }

    const needSetupProps = {
      phase: 'result' as const,
      block: needSetupBlock,
      callId: 'call-1',
      toolName: 'browser_navigate',
      useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => {} }),
      openFile: noopOpen,
      loadImage,
      source,
      t: tZh,
    } as BrowserOperationCardProps
    render(<BrowserOperationCard {...needSetupProps} />)

    expect(screen.getByText('打开网页')).toBeTruthy()
    expect(screen.getByText('只读隔离')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '准备依赖' }))

    await waitFor(() => {
      expect(screen.getByText(/准备就绪后，发送“继续执行刚才的网页操作”/)).toBeTruthy()
    })

    // Verify screenshot block renders via authorized loadImage URL.
    const shotAttachment: ImageAttachmentRef = {
      attachmentId: AttachmentId('sha256:abc'),
      mediaType: 'image/png',
      bytes: 120,
      width: 100,
      height: 80,
    }

    const readShotBlock: ToolResultNode = {
      kind: 'tool-result',
      seq: 2,
      time: 0,
      callId: 'call-2',
      name: 'browser_read',
      args: PartialArguments.fromObject({ mode: 'screenshot' }),
      call: { name: 'browser_read', argsRaw: '{"mode":"screenshot"}' },
      callTime: 0,
      content: [
        { type: 'text', text: 'Captured browser screenshot' },
        { type: 'image', attachment: shotAttachment },
      ],
      isError: false,
      meta: { kind: 'screenshot', ok: true, attachmentId: 'sha256:abc', url: 'https://www.lwpa.org.cn/' },
      subCalls: [],
    }

    const readShotProps = {
      phase: 'result' as const,
      block: readShotBlock,
      callId: 'call-2',
      toolName: 'browser_read',
      useDisclosure: () => ({ expanded: true, setExpanded: () => {}, toggle: () => {} }),
      openFile: noopOpen,
      loadImage,
      source,
      t: tZh,
    } as BrowserOperationCardProps
    render(<BrowserOperationCard {...readShotProps} />)

    await waitFor(() => {
      const img = screen.getByAltText('只读网页截图预览') as HTMLImageElement
      expect(img.src).toBe('blob:shot-preview')
    })
  })

  it('preserves composer inputActions ownership across simultaneous card, portal row, and composer button mount/unmount', async () => {
    const status = makeStatus({ stage: 'ready', dependencyReady: true })
    const remote: DesktopBrowserRemote = {
      getStatus: vi.fn(async () => ({ ok: true as const, value: status })),
      prepare: vi.fn(async () => ({ ok: true as const, value: { ok: true, status } })),
      cancelPrepare: vi.fn(async () => ({ ok: true as const, value: { ok: true, status } })),
    }
    const harness = makeFakeContext({
      sessions: [{
        id: 'blank-owner-1',
        blank: true,
        mainView: true,
        agentPreset: 'standard',
      }],
    })

    const registrations = new Map<string, {
      inject: () => Record<string, unknown>
      component: unknown
    }>()
    const fakeCtx = Object.assign(harness.ctx, {
      locale: {
        register: () => () => {},
        bind: () => tZh,
      },
      slots: {
        inject: (_slot: string, factory: () => unknown) => {
          const produced = factory()
          if (produced && typeof produced === 'object' && Symbol.iterator in produced) {
            for (const item of produced as Iterable<() => void>) void item
          }
          return () => {}
        },
        register: (meta: { id?: string; key?: string; inject: () => Record<string, unknown> }, component: unknown) => {
          registrations.set(meta.id ?? meta.key ?? 'unknown', { inject: meta.inject, component })
          return () => {}
        },
      },
    }) as ClientContext

    const dispose = registerUi(fakeCtx, remote)
    const heroInjected = registrations.get('desktop-browser-entry')!.inject() as Pick<
      BrowserCapabilitiesRowProps,
      'source' | 'bindInputActions' | 'isActiveBrowserPreset'
    >
    const composerInjected = registrations.get('desktop-browser-composer')!.inject() as Pick<
      BrowserComposerButtonProps,
      'source' | 'bindInputActions' | 'isActiveBrowserPreset'
    >
    const modalInjected = registrations.get('desktop-browser-modal')!.inject() as {
      readonly onSubmitPrompt: (promptText: string) => Promise<unknown>
    }

    const cardSetDraft = vi.fn()
    const cardSubmit = vi.fn()
    const cardActions: InputActions = {
      setDraft: cardSetDraft,
      submit: cardSubmit,
      insertQuote: vi.fn(() => true),
      removeAttachment: vi.fn(),
      addFiles: vi.fn(),
      focus: vi.fn(),
    } as never

    const composerSetDraft = vi.fn()
    const composerSubmit = vi.fn()
    const composerActions: InputActions = {
      setDraft: composerSetDraft,
      submit: composerSubmit,
      insertQuote: vi.fn(() => true),
      removeAttachment: vi.fn(),
      addFiles: vi.fn(),
      focus: vi.fn(),
    } as never

    // 1. Mount pinned card + simultaneous portal menu row; unmounting the portal row must NOT clear card's actions.
    function Harness({
      showCard,
      showPortalRow,
      portalActions,
      showComposer,
    }: {
      showCard: boolean
      showPortalRow: boolean
      portalActions: InputActions | undefined
      showComposer: boolean
    }) {
      return (
        <>
          {showCard && (
            <BrowserCapabilitiesRow
              {...({
                ...heroInjected,
                close: () => {},
                presentation: 'card',
                inert: false,
                onRequestWorkspace: () => {},
                inputActions: cardActions,
                t: tZh,
              } as BrowserCapabilitiesRowProps)}
            />
          )}
          {showPortalRow && (
            <BrowserCapabilitiesRow
              {...({
                ...heroInjected,
                close: () => {},
                presentation: 'row',
                inert: false,
                onRequestWorkspace: () => {},
                inputActions: portalActions,
                t: tZh,
              } as BrowserCapabilitiesRowProps)}
            />
          )}
          {showComposer && (
            <BrowserComposerButton
              {...({
                ...composerInjected,
                inputActions: composerActions,
                t: tZh,
              } as BrowserComposerButtonProps)}
            />
          )}
        </>
      )
    }

    const rendered = render(
      <Harness showCard showPortalRow portalActions={cardActions} showComposer={false} />,
    )

    // Close the overflow menu (unmount portal row) while pinned card remains mounted.
    rendered.rerender(
      <Harness showCard showPortalRow={false} portalActions={cardActions} showComposer={false} />,
    )
    await modalInjected.onSubmitPrompt('After portal unmount')
    expect(cardSetDraft).toHaveBeenCalledWith('After portal unmount')
    expect(cardSubmit).toHaveBeenCalledTimes(1)

    // Mounting and unmounting a portal row with undefined inputActions also preserves card ownership.
    rendered.rerender(
      <Harness showCard showPortalRow portalActions={undefined} showComposer={false} />,
    )
    rendered.rerender(
      <Harness showCard showPortalRow={false} portalActions={undefined} showComposer={false} />,
    )
    await modalInjected.onSubmitPrompt('After undefined portal unmount')
    expect(cardSetDraft).toHaveBeenLastCalledWith('After undefined portal unmount')
    expect(cardSubmit).toHaveBeenCalledTimes(2)

    // Mount composer button, then unmount card: ownership stays live on composerActions.
    rendered.rerender(
      <Harness showCard showPortalRow={false} portalActions={undefined} showComposer />,
    )
    rendered.rerender(
      <Harness showCard={false} showPortalRow={false} portalActions={undefined} showComposer />,
    )
    await modalInjected.onSubmitPrompt('From surviving composer button')
    expect(composerSetDraft).toHaveBeenCalledWith('From surviving composer button')
    expect(composerSubmit).toHaveBeenCalledTimes(1)

    // Unmount all entries: falls back to direct remote prompt (does not invoke unmounted inputActions).
    rendered.rerender(
      <Harness showCard={false} showPortalRow={false} portalActions={undefined} showComposer={false} />,
    )
    await modalInjected.onSubmitPrompt('No mounted entries')
    expect(cardSubmit).toHaveBeenCalledTimes(2)
    expect(composerSubmit).toHaveBeenCalledTimes(1)
    expect(harness.promptRequests).toHaveLength(1)

    dispose()
  })
})

// @vitest-environment jsdom
/**
 * Client verification for `@deepseek-ai/dsh-experimental-desktop-operation`:
 * - Zero startup probes on `apply()` / `registerAssistUi()`
 * - Home 专业能力 card/row + active composer trigger preserving draft & conversation
 * - Interactive zero-permission two-window Practice Form (Guide me & Do it for me + Take over/Resume/Stop)
 * - Lazy Real Local App Setup (sealed policy notice, 3 permission rows + draggable `.app` chip +
 *   System Settings links + Finder reveal + `CDHash`, running-app picker + zero-pixel window preview,
 *   mode/text-only preparation + native start handoff, active-run banner + stop)
 * - Orphaned field recovery tab & keyed `DesktopAssistToolCard` views (`observe_app`, `point_to_control`, `propose_edit`)
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { InputActions, MessageImageLoader } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { RemoteError, type RemoteResult, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AssistClientRecoveryCheckValue,
  AssistClientRecoveryOutcome,
  AssistClientRecoveryReadValue,
  DesktopAssistPrepareQuickAppResult,
  DesktopAssistQuickAppTarget,
  DesktopAssistSetupSnapshot,
  DesktopAssistSimpleActionResult,
  DesktopAssistStartTaskResult,
} from '../src/assist-remote-types.ts'
import {
  apply,
  createAssistInputActionsRegistry,
  createAssistSource,
  DesktopAssistCapabilitiesRow,
  DesktopAssistComposerButton,
  DesktopAssistModal,
  DesktopAssistToolCard,
  en,
  inject,
  mountDesktopAssistUi,
  NS,
  registerAssistUi,
  zh,
  type AssistSource,
  type DesktopAssistCapabilitiesRowProps,
  type DesktopAssistComposerButtonProps,
  type DesktopAssistRemoteClient,
  type DesktopAssistSessionRecoveryClient,
  type DesktopAssistToolCardProps,
} from '../src/client/index.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const tZh = makeTranslate(zh)
const tEn = makeTranslate(en)

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

function fail<T>(message: string): RemoteResult<T> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

function disclosure(expanded: boolean) {
  return { expanded, setExpanded: () => {}, toggle: () => {} }
}

function TestToolCard(props: {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName: string
  readonly block: unknown
  readonly useDisclosure: () => { expanded: boolean; setExpanded: () => void; toggle: () => void }
  readonly loadImage: MessageImageLoader
  readonly source: AssistSource
  readonly getActiveSessionId: () => string | undefined
  readonly t: typeof tEn
}) {
  const fullProps = { callId: 'call-1', openFile: () => {}, ...props } as never as DesktopAssistToolCardProps
  return <DesktopAssistToolCard {...fullProps} />
}

function makeSnapshot(overrides: Partial<DesktopAssistSetupSnapshot> = {}): DesktopAssistSetupSnapshot {
  return {
    platformSupported: true,
    platform: 'darwin',
    arch: 'arm64',
    guideEnabled: false,
    editEnabled: false,
    imageAssistEnabled: false,
    canLaunchGuide: false,
    canLaunchEdit: false,
    approvedRoutes: [
      {
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
      },
    ],
    permissions: {
      accessibility: true,
      inputMonitoring: false,
      screenRecording: false,
    },
    responsibleBuild: {
      sealedBundleDetected: true,
      appBundlePath: '/Applications/octopus_DSH.app',
      signingMode: 'internal-adhoc',
      cdHash: '0123456789abcdef',
    },
    runningApps: [
      {
        pid: 4242,
        appName: 'TextEdit',
        bundleId: 'com.apple.TextEdit',
        signingTeam: 'apple',
        version: '1.19',
        titlesSuppressed: true,
        ambiguousTitles: true,
        windows: [
          { windowId: 101, title: '', order: 0, bounds: { x: 100, y: 100, width: 640, height: 420 } },
          { windowId: 102, title: '', order: 1, bounds: { x: 200, y: 140, width: 520, height: 340 } },
        ],
      },
    ],
    blockers: [],
    ...overrides,
  }
}

function makeRemote(overrides: Partial<DesktopAssistRemoteClient> = {}): {
  readonly remote: DesktopAssistRemoteClient
  readonly calls: {
    getSetupSnapshot: Array<{ probeApps: boolean }>
    highlightWindow: Array<{ pid: number; windowId: number; durationMs?: number }>
    openPrivacySettings: string[]
    revealCount: number
    prepareQuickApp: DesktopAssistQuickAppTarget[]
    startTask: unknown[]
    stopCount: number
  }
} {
  const calls = {
    getSetupSnapshot: [] as Array<{ probeApps: boolean }>,
    highlightWindow: [] as Array<{ pid: number; windowId: number; durationMs?: number }>,
    openPrivacySettings: [] as string[],
    revealCount: 0,
    prepareQuickApp: [] as DesktopAssistQuickAppTarget[],
    startTask: [] as unknown[],
    stopCount: 0,
  }
  const remote: DesktopAssistRemoteClient = {
    async getSetupSnapshot(input) {
      calls.getSetupSnapshot.push(input)
      return ok(makeSnapshot())
    },
    async highlightWindow(input) {
      calls.highlightWindow.push(input)
      return ok<DesktopAssistSimpleActionResult>({ ok: true, detail: 'highlighted' })
    },
    async openPrivacySettings(input) {
      calls.openPrivacySettings.push(input.pane)
      return ok<DesktopAssistSimpleActionResult>({ ok: true, detail: input.pane })
    },
    async revealResponsibleApp() {
      calls.revealCount += 1
      return ok<DesktopAssistSimpleActionResult>({ ok: true, detail: '/Applications/octopus_DSH.app' })
    },
    async prepareQuickApp(input) {
      calls.prepareQuickApp.push(input.target)
      return ok<DesktopAssistPrepareQuickAppResult>({
        ok: true,
        pid: 4242,
        bundleId: input.target === 'textedit-new' ? 'com.apple.TextEdit' : 'com.apple.Notes',
        appName: input.target === 'textedit-new' ? 'TextEdit' : 'Notes',
        signingTeam: 'apple',
        version: '1.20',
        windowId: 101,
      })
    },
    async startTask(input) {
      calls.startTask.push(input)
      return ok<DesktopAssistStartTaskResult>({ ok: true, runId: 'run-1', sessionId: 'sess-1' })
    },
    async stopActiveTask() {
      calls.stopCount += 1
      return ok<DesktopAssistSimpleActionResult>({ ok: true, detail: 'stopped' })
    },
    ...overrides,
  }
  return { remote, calls }
}

function makeRecoveryClient(overrides: Partial<DesktopAssistSessionRecoveryClient> = {}): DesktopAssistSessionRecoveryClient {
  return {
    async readRecoveryActions(req) {
      const value: AssistClientRecoveryReadValue = {
        status: 'ok',
        actions: [
          {
            sessionId: req.kind === 'session' ? req.sessionId : 'sess-orphaned',
            actionId: 'act-1',
            fieldLabel: 'Department',
            outcome: 'unresolved',
            recoveryEligible: true,
          },
        ],
      }
      return ok(value)
    },
    async runRecoveryCheck() {
      const value: AssistClientRecoveryCheckValue = { status: 'checked', empty: false }
      return ok(value)
    },
    ...overrides,
  }
}

describe('desktop-operation client entries, practice modal, real setup, and tool cards', () => {
  it('exports client inject services and keeps en/zh locale keys in exact parity', () => {
    expect(inject).toEqual(['remote', 'remote.session', 'slots', 'locale'])
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(NS).toBe('desktop-assist')
    expect(typeof apply).toBe('function')
  })

  it('performs zero startup probes on registerAssistUi and registers all 4 UI slots', async () => {
    const { remote, calls } = makeRemote()
    const registeredSlots: string[] = []
    const sessions = {
      list: {
        getSnapshot: () => ({
          ids: ['s-bg', 's-1'],
          byId: {
            's-bg': { id: 's-bg', retainedBy: {} },
            's-1': { id: 's-1', retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'desktop-assist' } },
          },
        }),
      },
    }
    const injectedCallbacks: Array<Record<string, unknown>> = []
    const slots = {
      inject: (_name: string, fn: () => unknown) => {
        const res = fn()
        if (res && typeof (res as Generator)[Symbol.iterator] === 'function') {
          for (const item of res as Iterable<() => void>) void item
        }
        return () => {}
      },
      register: (opts: { name: string; id?: string; key?: string; label?: () => string; inject?: () => Record<string, unknown> }) => {
        registeredSlots.push(`${opts.name}:${opts.id ?? opts.key ?? ''}`)
        opts.label?.()
        const injected = opts.inject?.()
        if (injected !== undefined) injectedCallbacks.push(injected)
        return () => {}
      },
    }
    const locale = {
      register: () => () => {},
      bind: () => (k: string) => k,
      getSnapshot: () => ({ active: 'zh-CN' }),
    }
    const openedSessions: string[] = []
    const baseCtx = {
      get(key: string) {
        if (key === 'remote') return { desktopAssist: remote, session: makeRecoveryClient(), $mount: async () => async () => {} }
        if (key === 'sessions') return sessions
        if (key === 'workspaceNavigation') return { openSession: (id: string) => { openedSessions.push(id) } }
        return undefined
      },
      slots,
      locale,
      inject(_deps: string[], fn: (child: unknown) => () => void) {
        const dispose = fn(fakeCtx)
        return { await: async () => {}, dispose: async () => { dispose() } }
      },
    }
    const fakeCtx = baseCtx as never as ClientContext

    const dispose = registerAssistUi(fakeCtx, remote)
    expect(calls.getSetupSnapshot).toHaveLength(0)
    for (const cb of injectedCallbacks) {
      if (typeof cb.isViewingAssistHistory === 'function') {
        expect((cb.isViewingAssistHistory as () => boolean)()).toBe(true)
      }
      if (typeof cb.getActiveSessionId === 'function') {
        expect((cb.getActiveSessionId as () => string | undefined)()).toBe('s-1')
      }
      if (typeof cb.onOpenSessionHistory === 'function') {
        ;(cb.onOpenSessionHistory as (id: string) => void)('s-1')
      }
    }
    expect(openedSessions).toEqual(['s-1'])
    /* Also cover sessions list with no mainView row and non-string agentPreset. */
    const sessionsPlain = {
      list: {
        getSnapshot: () => ({
          ids: ['s-plain'],
          byId: { 's-plain': { id: 's-plain', retainedBy: { mainView: 1 }, projectionValues: {} } },
        }),
      },
    }
    const plainCtx = {
      ...baseCtx,
      get: (k: string) => (k === 'sessions' ? sessionsPlain : baseCtx.get(k)),
    } as never as ClientContext
    const dPlain2 = registerAssistUi(plainCtx, remote)
    const lastEntry = injectedCallbacks.at(-5)
    if (typeof lastEntry?.isViewingAssistHistory === 'function') {
      expect((lastEntry.isViewingAssistHistory as () => boolean)()).toBe(false)
    }
    dPlain2()

    const sessionsEmpty = {
      list: { getSnapshot: () => ({ ids: ['s-idle'], byId: { 's-idle': { id: 's-idle', retainedBy: {} } } }) },
    }
    const emptyCtx = {
      ...baseCtx,
      get: (k: string) => (
        k === 'sessions'
          ? sessionsEmpty
          : (k === 'workspaceNavigation' ? { openSession: null } : baseCtx.get(k))
      ),
    } as never as ClientContext
    const dEmpty = registerAssistUi(emptyCtx, remote)
    const lastModalCb = injectedCallbacks.at(-4)
    if (typeof lastModalCb?.onOpenSessionHistory === 'function') {
      ;(lastModalCb.onOpenSessionHistory as (id: string) => void)('s-idle')
    }
    const lastCard = injectedCallbacks.at(-1)
    if (typeof lastCard?.getActiveSessionId === 'function') {
      expect((lastCard.getActiveSessionId as () => string | undefined)()).toBeUndefined()
    }
    dEmpty()

    expect(registeredSlots.slice(0, 6)).toEqual([
      'conversation.hero.capabilities.item:desktop-assist-entry',
      'conversation.input.left:desktop-assist-composer',
      'shell.overlay:desktop-assist-modal',
      'tool.call.toolview:observe_app',
      'tool.call.toolview:point_to_control',
      'tool.call.toolview:propose_edit',
    ])
    dispose()

    const contribution = { package: '@deepseek-ai/dsh-experimental-desktop-operation', descriptors: [] } as never as TypertRemoteContribution
    const disposeMount = await mountDesktopAssistUi(fakeCtx, contribution)
    expect(calls.getSetupSnapshot).toHaveLength(0)
    await disposeMount()

    const reg = createAssistInputActionsRegistry()
    const fakeActions = { setDraft: vi.fn() } as never as InputActions
    const r1 = reg.bind(undefined)
    r1()
    const r2 = reg.bind(fakeActions)
    expect(reg.current()).toBe(fakeActions)
    r2()
    expect(reg.current()).toBeUndefined()
    reg.clear()
  })

  it('renders Home capability card, overflow row, and composer button and opens Practice modal', () => {
    const { remote, calls } = makeRemote()
    const source = createAssistSource(remote, makeRecoveryClient())
    const closeSpy = vi.fn()
    const bindSpy = vi.fn(() => () => {})

    const cardProps = {
      close: closeSpy,
      presentation: 'card',
      source,
      bindInputActions: bindSpy,
      isViewingAssistHistory: () => false,
      t: tZh,
    } as never as DesktopAssistCapabilitiesRowProps
    const rowProps = {
      close: closeSpy,
      presentation: 'row',
      source,
      bindInputActions: bindSpy,
      isViewingAssistHistory: () => false,
      t: tZh,
    } as never as DesktopAssistCapabilitiesRowProps
    const composerProps = {
      source,
      bindInputActions: bindSpy,
      isViewingAssistHistory: () => true,
      t: tZh,
    } as never as DesktopAssistComposerButtonProps

    const { rerender } = render(<DesktopAssistCapabilitiesRow {...cardProps} />)
    fireEvent.click(screen.getByRole('button'))
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot().modalOpen).toBe(true)
    expect(calls.getSetupSnapshot).toHaveLength(0)

    source.closeModal()
    rerender(<DesktopAssistCapabilitiesRow {...rowProps} />)
    fireEvent.click(screen.getByRole('menuitem'))
    expect(source.getSnapshot().modalOpen).toBe(true)

    source.closeModal()
    render(<DesktopAssistComposerButton {...composerProps} />)
    const composerBtn = screen.getByLabelText(zh['entry.label'])
    expect(composerBtn.getAttribute('data-active')).toBe('true')
    fireEvent.click(composerBtn)
    expect(source.getSnapshot().modalOpen).toBe(true)
  })

  it('runs zero-permission two-window Practice Form for Guide me and Do it for me takeover/resume/stop', async () => {
    vi.useFakeTimers()
    const { remote, calls } = makeRemote()
    const source = createAssistSource(remote, makeRecoveryClient())
    source.openModal('practice')

    render(
      <DesktopAssistModal
        source={source}
        readComposerDraft={() => ''}
        getUiLocale={() => 'zh'}
        t={tZh}
      />,
    )

    expect(calls.getSetupSnapshot).toHaveLength(0)
    expect(screen.getByText(zh['practice.pillStep1'])).toBeTruthy()

    /* Clicking Next while Department is empty asks "Done with this step?" first. */
    const primaryBtn = document.querySelector('[data-practice-primary]') as HTMLButtonElement
    fireEvent.click(primaryBtn)
    expect(screen.getByText(zh['practice.barDoneWithStep'])).toBeTruthy()

    /* Second click advances to Window 2 Contact highlight. */
    fireEvent.click(primaryBtn)
    expect(screen.getByText(zh['practice.pillStep2'])).toBeTruthy()

    /* Fill Contact and click Next to complete Guide me. */
    const contactInput = screen.getByLabelText(zh['practice.fieldContactLabel']) as HTMLInputElement
    fireEvent.change(contactInput, { target: { value: '林青' } })
    fireEvent.click(primaryBtn)
    expect(screen.getByText(zh['practice.barGuideDone'])).toBeTruthy()

    /* Switch to Do it for me, run simulated background fill, trigger user takeover on focus/edit, resume, and stop. */
    fireEvent.click(document.querySelector('[data-practice-mode="edit"]') as HTMLButtonElement)
    fireEvent.click(screen.getByText(zh['practice.reset']))
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    expect(screen.getByText(zh['practice.barEditRunning'])).toBeTruthy()

    /* Typing in Department triggers immediate Take over ("你已接管控制"). */
    const deptInput = screen.getByLabelText(zh['practice.fieldDeptLabel']) as HTMLInputElement
    fireEvent.focus(deptInput)
    expect(screen.getByText(zh['practice.barInControl'])).toBeTruthy()

    /* Resume completes remaining background fill across both windows (step 0 -> step 1 -> done). */
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByText(zh['practice.barEditDone'])).toBeTruthy()

    /* Stop resets demo cleanly. */
    fireEvent.click(document.querySelector('[data-practice-stop]') as HTMLButtonElement)
    expect(screen.getByText(zh['practice.barEditStopped'])).toBeTruthy()
    expect(calls.getSetupSnapshot).toHaveLength(0)
  })

  it('probes lazily on Real App Setup tab, supports permission drag/settings, window preview, launch, active banner, and recovery', async () => {
    const enabledSnap = makeSnapshot({
      guideEnabled: true,
      editEnabled: true,
      canLaunchGuide: true,
      canLaunchEdit: true,
      activeRun: {
        runId: 'run-live',
        mode: 'edit',
        appDisplayName: 'TextEdit',
        targetPid: 4242,
        status: 'paused',
        lastGuidance: 'Waiting for user',
        sessionId: 'sess-live',
      },
    })
    const { remote, calls } = makeRemote({
      async getSetupSnapshot(input) {
        calls.getSetupSnapshot.push(input)
        return ok(enabledSnap)
      },
    })
    const onOpenHistory = vi.fn()
    const source = createAssistSource(remote, makeRecoveryClient())
    source.openModal('practice')

    render(
      <DesktopAssistModal
        source={source}
        readComposerDraft={() => 'Fill the two draft windows'}
        getUiLocale={() => 'en'}
        onOpenSessionHistory={onOpenHistory}
        t={tEn}
      />,
    )

    fireEvent.click(document.querySelector('[data-assist-tab="real"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(calls.getSetupSnapshot).toEqual([{ probeApps: true }])
    })

    /* Active run banner renders with Stop + Open history + Check again + Refresh apps + mode buttons. */
    expect(document.querySelector('[data-assist-active-banner]')).toBeTruthy()
    fireEvent.click(screen.getByText(en['active.stopButton']))
    await waitFor(() => { expect(calls.stopCount).toBe(1) })
    fireEvent.click(screen.getByText(en['perms.checkAgain']))
    await waitFor(() => { expect(screen.getByText(en['real.refreshApps'])).toBeTruthy() })
    fireEvent.click(screen.getByText(en['real.refreshApps']))
    await waitFor(() => { expect(screen.getByText(en['real.refreshApps'])).toBeTruthy() })
    fireEvent.click(screen.getByText(en['prepare.modeGuide']))
    fireEvent.click(screen.getByText(en['prepare.modeEdit']))
    /* Non-Escape key does not close modal. */
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(source.getSnapshot().modalOpen).toBe(true)

    /* Permission rows + Open Settings + draggable app chip + Reveal in Finder + CDHash. */
    expect(screen.getByText(/0123456789abcdef/)).toBeTruthy()
    const openBtns = screen.getAllByText(en['perms.openSettings'])
    fireEvent.click(openBtns[0]!)
    expect(calls.openPrivacySettings).toContain('accessibility')

    const dragChip = screen.getByText(en['perms.dragChipLabel']).closest('[draggable]') as HTMLDivElement
    const setData = vi.fn()
    fireEvent.dragStart(dragChip, { dataTransfer: { effectAllowed: '', setData } })
    expect(setData).toHaveBeenCalledWith('text/uri-list', 'file:///Applications/octopus_DSH.app')

    fireEvent.click(screen.getByText(en['perms.revealInFinder']))
    await waitFor(() => { expect(calls.revealCount).toBe(1) })

    /* Preview window triggers zero-pixel helper outline. */
    fireEvent.click(screen.getByText(en['picker.previewWindow']))
    await waitFor(() => {
      expect(calls.highlightWindow).toEqual([{ pid: 4242, windowId: 101, durationMs: 900 }])
    })

    /* Start task calls desktopAssist.startTask with prepared parameters. */
    fireEvent.click(document.querySelector('[data-assist-start-button]') as HTMLButtonElement)
    await waitFor(() => {
      expect(calls.startTask).toHaveLength(1)
    })
    expect(screen.getByText(en['prepare.startedSuccess'])).toBeTruthy()

    /* Switch to Recovery tab and invoke local field check. */
    fireEvent.click(document.querySelector('[data-assist-tab="recovery"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(screen.getByText('Department')).toBeTruthy()
    })
    fireEvent.click(screen.getByText(en['recovery.checkButton']))
    await waitFor(() => {
      expect(screen.getByText(en['recovery.resultNonEmpty'])).toBeTruthy()
    })

    /* Pressing Escape closes modal cleanly. */
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(source.getSnapshot().modalOpen).toBe(false)
  })

  it('renders DesktopAssistToolCard for observe_app, point_to_control, and all 6 propose_edit outcomes with recovery check', async () => {
    const { remote } = makeRemote()
    const source = createAssistSource(remote, makeRecoveryClient())
    const loadImage: MessageImageLoader = vi.fn(async () => 'blob:masked-crop')
    const attachment: ImageAttachmentRef = {
      attachmentId: AttachmentId('sha256:att1'),
      mediaType: 'image/png',
      bytes: 120,
      width: 100,
      height: 80,
    }

    const resultBlock = (text: string, withImage = false, isError = false): ToolResultNode => ({
      id: 'node-1',
      callId: 'call-1',
      name: 'propose_edit',
      args: { controlTitle: 'Department', instruction: 'Fill Dept' },
      isError,
      content: withImage
        ? [{ type: 'text', text }, { type: 'image', attachment }]
        : [{ type: 'text', text }],
    } as never)

    const { rerender } = render(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={resultBlock('{"ok":true,"windows":2}', true)}
        useDisclosure={() => disclosure(true)}
        loadImage={loadImage}
        source={source}
        getActiveSessionId={() => 'sess-1'}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByAltText(en['tool.maskedImageAlt']).getAttribute('src')).toBe('blob:masked-crop')
    })

    rerender(
      <TestToolCard
        phase="result"
        toolName="point_to_control"
        block={resultBlock('{"ok":true,"fallbackToText":true,"detail":"Tight space"}')}
        useDisclosure={() => disclosure(false)}
        loadImage={loadImage}
        source={source}
        getActiveSessionId={() => 'sess-1'}
        t={tEn}
      />,
    )
    expect(screen.getByText(en['tool.fallbackText'])).toBeTruthy()

    /* Test propose_edit with durable recovery reconciliation & inline check button. */
    rerender(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={resultBlock('{"ok":false,"actionId":"act-1","outcome":"unresolved"}', false, true)}
        useDisclosure={() => disclosure(true)}
        loadImage={loadImage}
        source={source}
        getActiveSessionId={() => 'sess-1'}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText(en['recovery.checkButton'])).toBeTruthy()
    })
    fireEvent.click(screen.getByText(en['recovery.checkButton']))
    await waitFor(() => {
      expect(screen.getByText(en['recovery.resultNonEmpty'])).toBeTruthy()
    })

    /* Verify remaining durable outcome badge mappings. */
    const outcomes: ReadonlyArray<[AssistClientRecoveryOutcome, string]> = [
      ['verified', en['tool.outcome.verified']],
      ['verified-cancelled', en['tool.outcome.verifiedCancelled']],
      ['verified-unavailable', en['tool.outcome.verifiedUnavailable']],
      ['not-submitted', en['tool.outcome.notSubmitted']],
      ['rejected', en['tool.outcome.rejected']],
    ]
    for (const [outcome, expectedLabel] of outcomes) {
      rerender(
        <TestToolCard
          phase="result"
          toolName="propose_edit"
          block={resultBlock(JSON.stringify({ ok: outcome.startsWith('verified'), outcome }))}
          useDisclosure={() => disclosure(false)}
          loadImage={loadImage}
          source={createAssistSource(remote)}
          getActiveSessionId={() => undefined}
          t={tEn}
        />,
      )
      expect(screen.getByText(expectedLabel)).toBeTruthy()
    }
  })

  it('covers assist-source error/dispose/fallback paths, mount rollback/apply, and composer activeRun tooltip', async () => {
    const failRemote: DesktopAssistRemoteClient = {
      async getSetupSnapshot() {
        return fail('probe failed')
      },
      async highlightWindow() {
        return fail('hl failed')
      },
      async openPrivacySettings() {
        return fail('open failed')
      },
      async revealResponsibleApp() {
        return fail('reveal failed')
      },
      async prepareQuickApp() {
        return fail('prep failed')
      },
      async startTask() {
        return fail('start failed')
      },
      async stopActiveTask() {
        return fail('stop failed')
      },
    }
    const failRecovery: DesktopAssistSessionRecoveryClient = {
      async readRecoveryActions() {
        return fail('rec failed')
      },
      async runRecoveryCheck() {
        return fail('check failed')
      },
    }
    const failSource = createAssistSource(failRemote, failRecovery)
    expect(await failSource.refreshSetup(true)).toBeNull()
    expect(failSource.getSnapshot().error).toBe('probe failed')
    expect((await failSource.prepareQuickApp('textedit-new')).ok).toBe(false)
    expect((await failSource.highlightWindow(1, 2)).ok).toBe(false)
    expect((await failSource.openPrivacySettings('accessibility')).ok).toBe(false)
    expect((await failSource.revealResponsibleApp()).ok).toBe(false)
    expect((await failSource.startTask({
      mode: 'guide',
      taskText: 'x',
      targetPid: 2,
      targetBundleId: 'b',
      targetSigningTeam: 't',
      targetVersion: '1',
      appDisplayName: 'App',
      preferTextOnly: true,
      locale: 'en',
    })).ok).toBe(false)
    expect((await failSource.stopActiveTask()).ok).toBe(false)
    await failSource.refreshOrphanedRecovery()
    expect(failSource.getSnapshot().orphanedRecoveryStatus).toBe('unavailable')
    expect(await failSource.readSessionRecoveryActions('s1')).toBeNull()
    expect(await failSource.runRecoveryCheck('s1', 'a1')).toEqual({ status: 'unavailable' })

    const throwRemote: DesktopAssistRemoteClient = {
      async getSetupSnapshot() { throw new Error('boom-get') },
      async highlightWindow() { throw new Error('boom-hl') },
      async openPrivacySettings() { throw 'boom-open' },
      async revealResponsibleApp() { throw 'boom-reveal' },
      async prepareQuickApp() { throw new Error('boom-prep') },
      async startTask() { throw new Error('boom-start') },
      async stopActiveTask() { throw 'boom-stop' },
    }
    const throwRecovery: DesktopAssistSessionRecoveryClient = {
      async readRecoveryActions() { throw new Error('boom-rec') },
      async runRecoveryCheck() { throw new Error('boom-check') },
    }
    const throwSource = createAssistSource(throwRemote, throwRecovery)
    expect(await throwSource.refreshSetup()).toBeNull()
    expect((await throwSource.prepareQuickApp('notes')).reason).toBe('boom-prep')
    expect((await throwSource.highlightWindow(1, 2)).detail).toBe('boom-hl')
    expect((await throwSource.openPrivacySettings('accessibility')).detail).toBe('boom-open')
    expect((await throwSource.revealResponsibleApp()).detail).toBe('boom-reveal')
    expect((await throwSource.startTask({
      mode: 'guide',
      taskText: 'x',
      targetPid: 2,
      targetBundleId: 'b',
      targetSigningTeam: 't',
      targetVersion: '1',
      appDisplayName: 'App',
      preferTextOnly: true,
      locale: 'en',
    })).reason).toBe('boom-start')
    expect((await throwSource.stopActiveTask()).detail).toBe('boom-stop')
    await throwSource.refreshOrphanedRecovery()
    expect(await throwSource.readSessionRecoveryActions('s1')).toBeNull()
    expect(await throwSource.runRecoveryCheck('s1', 'a1')).toEqual({ status: 'unavailable' })

    /* Missing remote / disposed source paths. */
    const noRemoteSource = createAssistSource(undefined, undefined)
    expect(await noRemoteSource.refreshSetup()).toBeNull()
    expect((await noRemoteSource.prepareQuickApp('notes')).ok).toBe(false)
    expect((await noRemoteSource.highlightWindow(1, 2)).ok).toBe(false)
    expect((await noRemoteSource.openPrivacySettings('accessibility')).ok).toBe(false)
    expect((await noRemoteSource.revealResponsibleApp()).ok).toBe(false)
    expect((await noRemoteSource.startTask({
      mode: 'guide',
      taskText: 'x',
      targetPid: 2,
      targetBundleId: 'b',
      targetSigningTeam: 't',
      targetVersion: '1',
      appDisplayName: 'App',
      preferTextOnly: true,
      locale: 'en',
    })).ok).toBe(false)
    expect((await noRemoteSource.stopActiveTask()).ok).toBe(false)
    await noRemoteSource.refreshOrphanedRecovery()
    expect(await noRemoteSource.readSessionRecoveryActions('')).toBeNull()
    expect(await noRemoteSource.runRecoveryCheck('s1', 'a1')).toEqual({ status: 'unavailable' })

    /* Overlapping refresh sequence and disposal while in flight. */
    let resolveFirst!: (val: RemoteResult<DesktopAssistSetupSnapshot>) => void
    const slowRemote = makeRemote({
      getSetupSnapshot: () => new Promise<RemoteResult<DesktopAssistSetupSnapshot>>((r) => { resolveFirst = r }),
    }).remote
    const slowSource = createAssistSource(slowRemote)
    const p1 = slowSource.refreshSetup(true)
    slowSource.dispose()
    resolveFirst(ok(makeSnapshot()))
    expect(await p1).toBeNull()
    slowSource.openModal('real')
    await slowSource.refreshOrphanedRecovery()

    /* Mount error rollback, missing remote error, non-contribution fallback, and apply() wrapper. */
    const slotsOk = {
      inject: (_n: string, fn: () => unknown) => {
        const res = fn()
        if (res && typeof (res as Generator)[Symbol.iterator] === 'function') {
          for (const item of res as Iterable<() => void>) void item
        }
        return () => { throw new Error('dispose-ignore') }
      },
      register: (opts: { inject?: () => Record<string, unknown> }) => {
        const injected = opts.inject?.()
        if (injected !== undefined) {
          if (typeof injected.isViewingAssistHistory === 'function') (injected.isViewingAssistHistory as () => void)()
          if (typeof injected.readComposerDraft === 'function') (injected.readComposerDraft as () => void)()
          if (typeof injected.getUiLocale === 'function') (injected.getUiLocale as () => void)()
          if (typeof injected.getActiveSessionId === 'function') (injected.getActiveSessionId as () => void)()
          if (typeof injected.onOpenSessionHistory === 'function') (injected.onOpenSessionHistory as (id: string) => void)('s-none')
          if (typeof injected.bindInputActions === 'function') {
            const rel = (injected.bindInputActions as (a: undefined) => () => void)(undefined)
            rel()
          }
        }
        return () => {}
      },
    }
    const ctxNoRemote = {
      get: () => undefined,
      slots: slotsOk,
      locale: { register: () => () => {}, bind: () => (k: string) => k, getSnapshot: () => ({ active: 'en-US' }) },
    } as never as ClientContext
    const dPlain = await mountDesktopAssistUi(ctxNoRemote)
    await dPlain()
    const fakeContrib = { package: 'p', descriptors: [] } as never as TypertRemoteContribution
    await expect(mountDesktopAssistUi(ctxNoRemote, fakeContrib)).rejects.toThrow(/requires the remote service/)

    /* Mount ui.await() failure rollback & registerAssistUi throw rollback. */
    const failAwaitCtx = {
      get: (k: string) => (k === 'remote' ? { $mount: async () => async () => {} } : undefined),
      inject: () => ({ await: async () => { throw new Error('ui-fail') }, dispose: async () => {} }),
    } as never as ClientContext
    await expect(mountDesktopAssistUi(failAwaitCtx, fakeContrib)).rejects.toThrow('ui-fail')

    const throwRegisterCtx = {
      get: () => undefined,
      slots: {
        inject: () => { throw new Error('slot-fail') },
        register: () => () => {},
      },
      locale: { register: () => () => { throw new Error('rollback-ignore') }, bind: () => (k: string) => k },
    } as never as ClientContext
    expect(() => registerAssistUi(throwRegisterCtx)).toThrow('slot-fail')

    /* Exercise apply() entrypoint and composer active-run tooltip. */
    const applyCtx = {
      get: (k: string) => (k === 'remote' ? { $mount: async () => async () => {}, desktopAssist: makeRemote().remote } : undefined),
      slots: slotsOk,
      locale: { register: () => () => {}, bind: () => (k: string) => k, getSnapshot: () => ({ active: 'zh-CN' }) },
      inject: (_d: string[], fn: (c: unknown) => () => void) => {
        const d = fn(applyCtx)
        return { await: async () => {}, dispose: async () => { d() } }
      },
    } as never as ClientContext
    const dApply = await apply(applyCtx)
    await dApply()

    const activeSrc = createAssistSource(makeRemote({
      getSetupSnapshot: async () => ok(makeSnapshot({
        activeRun: {
          runId: 'r-act',
          mode: 'guide',
          appDisplayName: 'Notes',
          targetPid: 99,
          status: 'running',
        },
      })),
    }).remote)
    const activeComposerProps = {
      source: activeSrc,
      bindInputActions: () => undefined,
      isViewingAssistHistory: () => false,
      t: tEn,
    } as never as DesktopAssistComposerButtonProps
    const { rerender: rerenderComposer } = render(<DesktopAssistComposerButton {...activeComposerProps} />)
    expect(screen.getByLabelText(en['entry.label']).getAttribute('data-active')).toBe('false')
    await activeSrc.refreshSetup(false)
    rerenderComposer(<DesktopAssistComposerButton {...activeComposerProps} />)
    expect(screen.getByLabelText(en['entry.label']).getAttribute('data-active')).toBe('true')
    activeSrc.openModal('recovery')
    /* Trigger catch and resolve paths after disposal on refreshSetup / refreshOrphanedRecovery. */
    let rejectRec!: (err: Error) => void
    let rejectSetup!: (err: Error) => void
    let resolveRec!: (val: RemoteResult<AssistClientRecoveryReadValue>) => void
    const lateFailSrc = createAssistSource(
      makeRemote({ getSetupSnapshot: () => new Promise((_, rej) => { rejectSetup = rej }) }).remote,
      makeRecoveryClient({ readRecoveryActions: () => new Promise((_, rej) => { rejectRec = rej }) }),
    )
    const pSetup = lateFailSrc.refreshSetup(true)
    const pRec = lateFailSrc.refreshOrphanedRecovery()
    lateFailSrc.dispose()
    rejectSetup(new Error('late-setup'))
    rejectRec(new Error('late-rec'))
    expect(await pSetup).toBeNull()
    await pRec

    const lateResolveRecSrc = createAssistSource(
      makeRemote().remote,
      makeRecoveryClient({ readRecoveryActions: () => new Promise((res) => { resolveRec = res }) }),
    )
    const pRec2 = lateResolveRecSrc.refreshOrphanedRecovery()
    lateResolveRecSrc.dispose()
    resolveRec(ok({ status: 'ok', actions: [] }))
    await pRec2
  })

  it('covers remaining Modal and ToolCard branches (unsupported, sealed notice, practice notes/buttons, preview fail, start fail, recovery outcomes)', async () => {
    const snap = makeSnapshot({
      platformSupported: false,
      guideEnabled: false,
      editEnabled: false,
      approvedRoutes: [],
      runningApps: [],
      permissions: undefined,
      responsibleBuild: { sealedBundleDetected: false, signingMode: 'unverified' },
      activeRun: {
        runId: 'r-wait',
        mode: 'guide',
        appDisplayName: 'AppX',
        targetPid: 88,
        status: 'awaiting-confirm',
        sessionId: 'sess-w',
      },
    })
    const { remote } = makeRemote({
      getSetupSnapshot: async () => ok(snap),
      highlightWindow: async () => ok({ ok: false, detail: 'no' }),
      startTask: async () => ok({ ok: false, code: 'POLICY_DISABLED', reason: 'sealed off' }),
    })
    const onOpenHistory = vi.fn()
    const source = createAssistSource(remote, makeRecoveryClient({
      readRecoveryActions: async () => ok({ status: 'ok', actions: [] }),
    }))
    source.openModal('real')

    const { rerender } = render(
      <DesktopAssistModal
        source={source}
        readComposerDraft={() => ''}
        getUiLocale={() => 'zh'}
        onOpenSessionHistory={onOpenHistory}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText(en['real.unsupportedTitle'])).toBeTruthy()
    })
    fireEvent.click(screen.getByText(en['active.openHistory']))
    expect(onOpenHistory).toHaveBeenCalledWith('sess-w')
    expect(source.getSnapshot().modalOpen).toBe(false)

    /* Sealed default-off notice, try-practice switch, window selector, preview failure, start validation/refusal. */
    const twoAppSnap = makeSnapshot({
      guideEnabled: true,
      editEnabled: false,
      canLaunchGuide: true,
      canLaunchEdit: false,
      runningApps: [
        {
          pid: 1001,
          appName: 'AppOne',
          bundleId: 'dev.one',
          signingTeam: 'adhoc',
          version: '1.0',
          titlesSuppressed: false,
          ambiguousTitles: false,
          windows: [
            { windowId: 11, title: 'Main Draft', order: 0, bounds: { x: 0, y: 0, width: 500, height: 400 } },
            { windowId: 12, title: 'Second Draft', order: 1, bounds: { x: 0, y: 0, width: 500, height: 400 } },
          ],
        },
        {
          pid: 1002,
          appName: 'AppTwo',
          bundleId: 'dev.two',
          signingTeam: 'adhoc',
          version: '1.0',
          titlesSuppressed: false,
          ambiguousTitles: false,
          windows: [
            { windowId: 21, title: 'Other', order: 0, bounds: { x: 0, y: 0, width: 500, height: 400 } },
          ],
        },
      ],
    })
    const src2 = createAssistSource(makeRemote({
      getSetupSnapshot: async () => ok(twoAppSnap),
      highlightWindow: async () => ok({ ok: false, detail: 'gone' }),
      startTask: async () => ok({ ok: false, code: 'POLICY_DISABLED' }),
    }).remote, makeRecoveryClient({
      readRecoveryActions: async () => ok({
        status: 'ok',
        actions: [
          { sessionId: 's1', actionId: 'a-empty', fieldLabel: 'F1', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: 's1', actionId: 'a-cancel', fieldLabel: 'F2', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: 's1', actionId: 'a-manual', fieldLabel: 'F3', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: 's1', actionId: 'a-unavail', fieldLabel: 'F4', outcome: 'unresolved', recoveryEligible: true },
        ],
      }),
      runRecoveryCheck: async (req) => {
        if (req.actionId === 'a-empty') return ok({ status: 'checked', empty: true })
        if (req.actionId === 'a-cancel') return ok({ status: 'cancelled' })
        if (req.actionId === 'a-manual') return ok({ status: 'manual-inspection' })
        return ok({ status: 'unavailable' })
      },
    }))
    src2.openModal('real')
    rerender(
      <DesktopAssistModal
        source={src2}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('AppOne')).toBeTruthy()
    })
    fireEvent.click(screen.getByText('AppTwo'))
    fireEvent.click(screen.getByText('AppOne'))
    const selectEl = screen.getByLabelText(en['picker.title']) as HTMLSelectElement
    fireEvent.change(selectEl, { target: { value: '12' } })
    fireEvent.click(screen.getByText(en['picker.previewWindow']))
    await waitFor(() => {
      expect(screen.getByText(en['picker.previewFailed'])).toBeTruthy()
    })

    /* Empty task shows validation message; filled task triggers refused startTask. */
    fireEvent.click(document.querySelector('[data-assist-start-button]') as HTMLButtonElement)
    expect(screen.getByText(en['prepare.needTaskError'])).toBeTruthy()
    const taskBox = screen.getByLabelText(en['prepare.taskLabel']) as HTMLTextAreaElement
    fireEvent.change(taskBox, { target: { value: 'how to fill this form' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(document.querySelector('[data-assist-start-button]') as HTMLButtonElement)
    await waitFor(() => {
      expect(screen.getByText('POLICY_DISABLED')).toBeTruthy()
    })

    /* Switch to Practice tab, exercise notes input, Guide stop, Edit Take Over button, and close button. */
    fireEvent.click(document.querySelector('[data-assist-tab="practice"]') as HTMLButtonElement)
    fireEvent.change(screen.getByLabelText(en['practice.fieldDeptLabel']), { target: { value: 'Env' } })
    fireEvent.change(screen.getByLabelText(en['practice.fieldNotesLabel']), { target: { value: 'Memo' } })
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-stop]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-mode="edit"]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    expect(screen.getByText(en['practice.barInControl'])).toBeTruthy()
    fireEvent.click(document.querySelector('[data-practice-mode="guide"]') as HTMLButtonElement)

    /* Recovery tab exercises all 4 check outcomes + refresh. */
    fireEvent.click(document.querySelector('[data-assist-tab="recovery"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(screen.getAllByText(en['recovery.checkButton'])).toHaveLength(4)
    })
    for (const btn of screen.getAllByText(en['recovery.checkButton'])) {
      fireEvent.click(btn)
    }
    await waitFor(() => {
      expect(screen.getByText(en['recovery.resultEmpty'])).toBeTruthy()
      expect(screen.getByText(en['recovery.resultCancelled'])).toBeTruthy()
      expect(screen.getByText(en['recovery.resultManual'])).toBeTruthy()
      expect(screen.getByText(en['recovery.unavailable'])).toBeTruthy()
    })
    fireEvent.click(screen.getByText(en['recovery.refresh']))
    fireEvent.mouseDown(document.querySelector('[data-desktop-assist-modal]') as HTMLDivElement)
    expect(src2.getSnapshot().modalOpen).toBe(false)

    /* Sealed default-off notice + Try practice button + ToolCard preparing/error/string-content branches. */
    const sealedSrc = createAssistSource(makeRemote().remote)
    sealedSrc.openModal('real')
    rerender(
      <DesktopAssistModal
        source={sealedSrc}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-assist-sealed-notice]')).toBeTruthy()
    })
    fireEvent.click(screen.getByText(en['real.tryPracticeButton']))
    expect(sealedSrc.getSnapshot().activeTab).toBe('practice')
    fireEvent.click(screen.getByLabelText(en['modal.close']))
    expect(sealedSrc.getSnapshot().modalOpen).toBe(false)

    /* ToolCard: preparing phase, args.text() getter, loadImage rejection, string content, and non-JSON error. */
    const failLoadImage: MessageImageLoader = vi.fn(async () => { throw new Error('img-fail') })
    const { rerender: rerenderCard } = render(
      <TestToolCard
        phase="preparing"
        toolName="unknown_tool"
        block={{
          id: 'p1',
          callId: 'c1',
          name: 'unknown_tool',
          args: { text: (k: string) => (k === 'instruction' ? 'Step text' : '') },
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={sealedSrc}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )
    expect(screen.getAllByText(en['tool.running']).length).toBeGreaterThanOrEqual(1)

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={{
          id: 'p2',
          callId: 'c2',
          name: 'propose_edit',
          args: { controlIdentifier: 'cid-1' },
          isError: true,
          content: 'plain text failure',
        }}
        useDisclosure={() => disclosure(true)}
        loadImage={failLoadImage}
        source={sealedSrc}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )
    expect(screen.getByText('plain text failure')).toBeTruthy()

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={{
          id: 'p3',
          callId: 'c3',
          name: 'observe_app',
          args: {},
          isError: false,
          content: [{ type: 'image', attachment: { attachmentId: AttachmentId('sha256:att-fail'), mediaType: 'image/png', bytes: 80, width: 40, height: 40 } }],
        }}
        useDisclosure={() => disclosure(true)}
        loadImage={failLoadImage}
        source={sealedSrc}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(failLoadImage).toHaveBeenCalled()
    })

    /* ToolCard: fieldLabel-matched recovery, invalid JSON, non-record args, and all check outcomes. */
    const recCardSrc = createAssistSource(makeRemote().remote, makeRecoveryClient({
      readRecoveryActions: async () => ok({
        status: 'ok',
        actions: [
          { sessionId: 's-card', actionId: 'a-card', fieldLabel: 'Contact', outcome: 'unresolved', recoveryEligible: true },
        ],
      }),
      runRecoveryCheck: vi.fn()
        .mockResolvedValueOnce(ok({ status: 'checked', empty: true }))
        .mockResolvedValueOnce(ok({ status: 'cancelled' }))
        .mockResolvedValueOnce(ok({ status: 'manual-inspection' }))
        .mockResolvedValueOnce(ok({ status: 'unavailable' })),
    }))
    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={{
          id: 'p4',
          callId: 'c4',
          name: 'propose_edit',
          args: { staticLabel: 'Contact' },
          isError: false,
          content: '{bad-json',
        }}
        useDisclosure={() => disclosure(true)}
        loadImage={failLoadImage}
        source={recCardSrc}
        getActiveSessionId={() => 's-card'}
        t={tEn}
      />,
    )
    await waitFor(() => { expect(screen.getByText(en['recovery.checkButton'])).toBeTruthy() })
    for (const expected of [
      en['recovery.resultEmpty'],
      en['recovery.resultCancelled'],
      en['recovery.resultManual'],
      en['recovery.unavailable'],
    ]) {
      fireEvent.click(screen.getByText(en['recovery.checkButton']))
      await waitFor(() => { expect(screen.getByText(expected)).toBeTruthy() })
    }

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={{
          id: 'p5',
          callId: 'c5',
          name: 'propose_edit',
          args: 'not-a-record',
          isError: false,
          content: [{ type: 'text', text: '{"ok":true}' }],
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={createAssistSource(makeRemote().remote, makeRecoveryClient({
          readRecoveryActions: async () => ok({ status: 'unavailable' }),
        }))}
        getActiveSessionId={() => 's-none'}
        t={tEn}
      />,
    )
    expect(screen.getByText(en['tool.outcome.verified'])).toBeTruthy()

    /* Practice pre-filled fields in Do it for me mode + clicking inside dialog keeps modal open. */
    vi.useFakeTimers()
    const prefillSrc = createAssistSource(makeRemote({
      getSetupSnapshot: async () => fail('net err'),
    }).remote)
    prefillSrc.openModal('practice')
    rerender(
      <DesktopAssistModal
        source={prefillSrc}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    fireEvent.mouseDown(screen.getByRole('dialog'))
    expect(prefillSrc.getSnapshot().modalOpen).toBe(true)
    fireEvent.change(screen.getByLabelText(en['practice.fieldDeptLabel']), { target: { value: 'PreDept' } })
    fireEvent.change(screen.getByLabelText(en['practice.fieldContactLabel']), { target: { value: 'PreContact' } })
    fireEvent.click(document.querySelector('[data-practice-mode="edit"]') as HTMLButtonElement)
    fireEvent.click(document.querySelector('[data-practice-primary]') as HTMLButtonElement)
    await act(async () => { vi.advanceTimersByTime(400) })
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(screen.getByLabelText<HTMLInputElement>(en['practice.fieldDeptLabel']).value).toBe('PreDept')
    expect(screen.getByLabelText<HTMLInputElement>(en['practice.fieldContactLabel']).value).toBe('PreContact')
    vi.useRealTimers()

    /* Real tab error banner, running status banner, empty/unavailable recovery tab, and startTask with empty error fields. */
    const errModalSrc = createAssistSource(makeRemote({
      getSetupSnapshot: async () => ok(makeSnapshot({
        guideEnabled: true,
        canLaunchGuide: true,
        activeRun: { runId: 'r-run', mode: 'guide', appDisplayName: 'AppR', targetPid: 4242, status: 'running' },
        runningApps: [
          { pid: 4242, appName: 'AppEmpty', bundleId: 'dev.e', signingTeam: 'adhoc', version: '1', titlesSuppressed: true, ambiguousTitles: false, windows: [] },
          { pid: 4243, appName: 'AppValid', bundleId: 'dev.v', signingTeam: 'adhoc', version: '1', titlesSuppressed: false, ambiguousTitles: false, windows: [{ windowId: 77, title: 'Win', order: 0, bounds: { x: 0, y: 0, width: 400, height: 300 } }] },
        ],
      })),
      startTask: async () => ok({ ok: false }),
    }).remote, makeRecoveryClient({
      readRecoveryActions: async () => ok({ status: 'ok', actions: [] }),
    }))
    errModalSrc.openModal('real')
    rerender(
      <DesktopAssistModal
        source={errModalSrc}
        readComposerDraft={() => 'Task text'}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await waitFor(() => { expect(screen.getByText('AppEmpty')).toBeTruthy() })
    expect(screen.getByText(en['active.statusRunning'])).toBeTruthy()
    fireEvent.click(screen.getByText('AppEmpty'))
    fireEvent.click(screen.getByText('AppValid'))
    fireEvent.click(document.querySelector('[data-assist-start-button]') as HTMLButtonElement)
    await waitFor(() => { expect(screen.getByText(en['recovery.unavailable'])).toBeTruthy() })
    fireEvent.click(document.querySelector('[data-assist-tab="recovery"]') as HTMLButtonElement)
    await waitFor(() => { expect(screen.getByText(en['recovery.empty'])).toBeTruthy() })

    const unavailRecSrc = createAssistSource(makeRemote({
      getSetupSnapshot: async () => fail('snapshot error'),
    }).remote, undefined)
    unavailRecSrc.openModal('real')
    rerender(
      <DesktopAssistModal
        source={unavailRecSrc}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await waitFor(() => { expect(screen.getByText('snapshot error')).toBeTruthy() })
    fireEvent.click(document.querySelector('[data-assist-tab="recovery"]') as HTMLButtonElement)
    await waitFor(() => { expect(screen.getByText(en['recovery.unavailable'])).toBeTruthy() })

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={{
          id: 'p6',
          callId: 'c6',
          name: 'propose_edit',
          args: { text: (k: string) => (k === 'instruction' ? 'Click Save' : '') },
          isError: false,
          content: '{"ok":false,"detail":"Custom detail"}',
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="propose_edit"
        block={{
          id: 'p7',
          callId: 'c7',
          name: 'propose_edit',
          args: { text: () => '   ' },
          isError: true,
          content: '{"ok":false}',
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={{
          id: 'p8',
          callId: 'c8',
          name: 'observe_app',
          args: {},
          isError: false,
          content: '[]',
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )

    rerenderCard(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={{
          id: 'p9',
          callId: 'c9',
          name: 'observe_app',
          args: {},
          isError: false,
          content: 12345,
        }}
        useDisclosure={() => disclosure(false)}
        loadImage={failLoadImage}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )

    /* Unmount races during pending loadImage resolve and reject settle cleanly. */
    let resolveImg!: (url: string) => void
    let rejectImg!: (err: Error) => void
    const pendingImgBlock = {
      id: 'p10',
      callId: 'c10',
      name: 'observe_app',
      args: {},
      isError: false,
      content: [{ type: 'image', attachment: { attachmentId: AttachmentId('sha256:att-race'), mediaType: 'image/png', bytes: 80, width: 40, height: 40 } }],
    } as never
    const u1 = render(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={pendingImgBlock}
        useDisclosure={() => disclosure(true)}
        loadImage={() => new Promise<string>((r) => { resolveImg = r })}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )
    u1.unmount()
    resolveImg('blob:late')
    const u2 = render(
      <TestToolCard
        phase="result"
        toolName="observe_app"
        block={pendingImgBlock}
        useDisclosure={() => disclosure(true)}
        loadImage={() => new Promise<string>((_, rej) => { rejectImg = rej })}
        source={createAssistSource(makeRemote().remote)}
        getActiveSessionId={() => undefined}
        t={tEn}
      />,
    )
    u2.unmount()
    rejectImg(new Error('late-img-err'))
    await Promise.resolve()
  })

  it('preserves runningApps and permissions across refreshSetup(false), supports quick-prepare buttons, activeRun polling, auto-intent start, and completedRun banner', async () => {
    /* 1. Regression check: refreshSetup(false) merges prior permissions/runningApps when probe was omitted,
       and startTask refusal does NOT wipe out the running-apps list. */
    let statusPollCount = 0
    const { remote: mergeRemote, calls: mergeCalls } = makeRemote({
      async getSetupSnapshot(input) {
        mergeCalls.getSetupSnapshot.push(input)
        if (!input.probeApps) {
          statusPollCount += 1
          return ok(makeSnapshot({
            guideEnabled: true,
            editEnabled: true,
            canLaunchGuide: true,
            canLaunchEdit: true,
            permissions: undefined,
            runningApps: [],
            activeRun: statusPollCount === 1
              ? { runId: 'r-poll', mode: 'edit', appDisplayName: 'TextEdit', targetPid: 4242, status: 'running' }
              : undefined,
            lastCompletedRun: statusPollCount >= 2
              ? {
                runId: 'r-poll',
                sessionId: 'sess-done',
                appDisplayName: 'TextEdit',
                mode: 'edit',
                outcome: 'completed',
                verifiedEdits: 1,
                summary: 'Wrote greeting',
              }
              : undefined,
          }))
        }
        return ok(makeSnapshot({
          guideEnabled: true,
          editEnabled: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
        }))
      },
      async startTask(input) {
        mergeCalls.startTask.push(input)
        return ok({ ok: false, code: 'POLICY_DISABLED', reason: 'refused without wiping apps' })
      },
    })
    const mergeSource = createAssistSource(mergeRemote)
    await mergeSource.refreshSetup(true)
    expect(mergeSource.getSnapshot().snapshot?.runningApps).toHaveLength(1)
    expect(mergeSource.getSnapshot().snapshot?.permissions?.accessibility).toBe(true)

    /* Start refusal keeps runningApps and does NOT trigger refreshSetup(false). */
    const refused = await mergeSource.startTask({
      mode: 'edit',
      taskText: 'hello',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(refused.ok).toBe(false)
    expect(mergeSource.getSnapshot().snapshot?.runningApps).toHaveLength(1)
    expect(mergeCalls.getSetupSnapshot).toHaveLength(1)

    /* Non-probe refreshSetup(false) keeps prior permissions and runningApps intact. */
    await mergeSource.refreshSetup(false)
    expect(mergeSource.getSnapshot().snapshot?.runningApps).toHaveLength(1)
    expect(mergeSource.getSnapshot().snapshot?.permissions?.accessibility).toBe(true)
    expect(mergeSource.getSnapshot().snapshot?.activeRun?.runId).toBe('r-poll')

    /* Also cover refreshSetup(false) when prior snapshot itself had permissions: undefined. */
    const noPermSrc = createAssistSource(makeRemote({
      getSetupSnapshot: async () => ok(makeSnapshot({ permissions: undefined, runningApps: [] })),
    }).remote)
    await noPermSrc.refreshSetup(true)
    await noPermSrc.refreshSetup(false)
    expect(noPermSrc.getSnapshot().snapshot?.permissions).toBeUndefined()

    /* 2. Quick-prepare buttons, auto-intent start on empty app list, activeRun 1.5s polling, and completedRun banner. */
    const onOpenCompleted = vi.fn()
    let prepAttempt = 0
    const { remote: quickRemote, calls: quickCalls } = makeRemote({
      async getSetupSnapshot(input) {
        quickCalls.getSetupSnapshot.push(input)
        return ok(makeSnapshot({
          guideEnabled: true,
          editEnabled: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
          runningApps: [],
          lastCompletedRun: {
            runId: 'r-done',
            sessionId: 'sess-completed',
            appDisplayName: 'TextEdit',
            mode: 'edit',
            outcome: 'completed',
            verifiedEdits: 1,
            summary: 'Wrote text',
            error: 'minor note',
          },
        }))
      },
      async prepareQuickApp(input) {
        quickCalls.prepareQuickApp.push(input.target)
        prepAttempt += 1
        if (prepAttempt === 1) {
          return ok({
            ok: true,
            pid: 9001,
            bundleId: 'com.apple.TextEdit',
            appName: 'TextEdit',
            signingTeam: 'apple',
            version: '1.20',
          })
        }
        if (prepAttempt === 2) {
          return ok({ ok: true })
        }
        if (prepAttempt === 3) {
          return ok({ ok: false, reason: 'notes unavailable' })
        }
        return ok({ ok: false })
      },
    })
    const quickSource = createAssistSource(quickRemote)
    quickSource.openModal('real')
    const { rerender } = render(
      <DesktopAssistModal
        source={quickSource}
        readComposerDraft={() => ''}
        getUiLocale={() => 'zh'}
        onOpenSessionHistory={onOpenCompleted}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-assist-quick-app="textedit-new"]')).toBeTruthy()
    })

    /* Even with runningApps: [] and selectedWindowId === null, typing a Notepad/TextEdit task enables Start and calls startTask. */
    const taskInput = screen.getByLabelText(en['prepare.taskLabel']) as HTMLTextAreaElement
    fireEvent.change(taskInput, { target: { value: '打开记事本，新建一个文档，写入我今天非常的开心' } })
    const startBtn = document.querySelector('[data-assist-start-button]') as HTMLButtonElement
    expect(startBtn.disabled).toBe(false)
    fireEvent.click(startBtn)
    await waitFor(() => {
      expect(quickCalls.startTask).toHaveLength(1)
    })

    /* Click quick-prepare TextEdit (succeeds with undefined windowId, then ok without pid) and Notes (fails with & without reason). */
    fireEvent.click(document.querySelector('[data-assist-quick-app="textedit-new"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(quickCalls.prepareQuickApp).toEqual(['textedit-new'])
    })
    fireEvent.click(document.querySelector('[data-assist-quick-app="textedit-new"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(quickCalls.prepareQuickApp).toHaveLength(2)
    })
    fireEvent.click(document.querySelector('[data-assist-quick-app="notes"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(screen.getByText('notes unavailable')).toBeTruthy()
    })
    fireEvent.click(document.querySelector('[data-assist-quick-app="notes"]') as HTMLButtonElement)
    await waitFor(() => {
      expect(screen.getByText(en['recovery.unavailable'])).toBeTruthy()
    })

    /* Completed run banner renders (both with error+summary and clean empty summary) and opens session history. */
    expect(document.querySelector('[data-assist-completed-banner]')).toBeTruthy()
    fireEvent.click(document.querySelector('[data-assist-open-completed-session]') as HTMLButtonElement)
    expect(onOpenCompleted).toHaveBeenCalledWith('sess-completed')
    expect(quickSource.getSnapshot().modalOpen).toBe(false)

    const cleanDoneSource = createAssistSource(makeRemote({
      getSetupSnapshot: async () => ok(makeSnapshot({
        guideEnabled: true,
        canLaunchGuide: true,
        lastCompletedRun: {
          runId: 'r-clean',
          appDisplayName: 'Notes',
          mode: 'guide',
          outcome: 'completed',
          verifiedEdits: 0,
          summary: '',
        },
      })),
    }).remote)
    cleanDoneSource.openModal('real')
    rerender(
      <DesktopAssistModal
        source={cleanDoneSource}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-assist-completed-banner]')).toBeTruthy()
    })

    /* Active run polling interval fires refreshSetup(false) every 1500ms while open. */
    vi.useFakeTimers()
    const pollCalls: Array<{ probeApps: boolean }> = []
    const pollSource = createAssistSource(makeRemote({
      async getSetupSnapshot(input) {
        pollCalls.push(input)
        return ok(makeSnapshot({
          guideEnabled: true,
          editEnabled: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
          activeRun: { runId: 'r-active', mode: 'edit', appDisplayName: 'TextEdit', targetPid: 4242, status: 'running' },
        }))
      },
    }).remote)
    pollSource.openModal('real')
    await act(async () => { await Promise.resolve() })
    rerender(
      <DesktopAssistModal
        source={pollSource}
        readComposerDraft={() => ''}
        getUiLocale={() => 'en'}
        t={tEn}
      />,
    )
    await act(async () => {
      vi.advanceTimersByTime(1_600)
    })
    expect(pollCalls.some(c => c.probeApps === false)).toBe(true)
    vi.useRealTimers()
  })
})

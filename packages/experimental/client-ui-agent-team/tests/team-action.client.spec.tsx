// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {} from '@deepseek-ai/dsh-client-ui-trajectory/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TeamTaskId, TeamTaskView as TeamTask, TeamView,
} from '@deepseek-ai/dsh-experimental-agent-team/client'
import { chatSnapshot, conversationSnapshot, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import {
  TeamAction, type TeamActionInjected, type TeamActionProps, type TeamActionResult,
  type TeamTaskActionResult,
} from '../src/client/TeamAction.tsx'
import type { ChatConversationViewNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationViewSnapshotMap } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '../src/client/mount.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const scrollIntoView = vi.fn()

beforeEach(() => {
  scrollIntoView.mockClear()
  Element.prototype.scrollIntoView = scrollIntoView
})

const SESSION = 'lead' as SessionId
const TASK_1 = 'task-1' as TeamTaskId
const TASK_2 = 'task-2' as TeamTaskId
const task: TeamTask = {
  id: TASK_1,
  revision: 1,
  subject: 'Implement runtime',
  description: 'Build the Team runtime',
  status: 'in_progress',
  ownerName: 'lead',
  blockedBy: [],
  writeScopes: ['src'],
  ready: false,
  writeScopeWarnings: ['write scopes overlap with task-2'],
}
const view: TeamView = {
  members: [
    { id: SESSION, name: 'lead', role: 'lead', status: 'inactive', model: 'model-a', diagnostics: [] },
    {
      id: 'worker-id' as SessionId,
      name: 'worker',
      role: 'teammate',
      status: 'inactive',
      model: 'model-a',
      diagnostics: [],
    },
  ],
  tasks: [task],
  interactions: [],
}

function taskSuccess(value: TeamTask): TeamTaskActionResult {
  return { ok: true, value: { ok: true, value } }
}

function taskConflict(message: string): TeamTaskActionResult {
  return {
    ok: true,
    value: { ok: false, error: { code: 'team-task-conflict', message } },
  }
}

function taskRejected(message: string): TeamTaskActionResult {
  return {
    ok: true,
    value: { ok: false, error: { code: 'team-rejected', message } },
  }
}

function remoteFailure(message: string): TeamActionResult<never> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

function chatWithArchifyPath(path: string): ChatSnapshot {
  const empty = chatSnapshot()
  const node: ChatConversationViewNode = {
    target: 'chat',
    anchorSeq: 0,
    location: { kind: 'session' },
    visibility: 'visible',
    key: 'assistant-1',
    id: 'assistant-1',
    kind: 'assistant',
    data: {
      blocks: [{ kind: 'text', text: `done\nARCHIFY_HTML_PATH: ${path}` }],
    },
  }
  return chatSnapshot({
    order: ['assistant-1'],
    nodes: {
      ...empty.nodes,
      get: key => key === 'assistant-1' ? node : undefined,
      values: () => [node],
    },
  })
}

function props(
  actions: TeamActionInjected,
  sessionId: SessionId = SESSION,
  options: { chat?: ChatSnapshot } = {},
): TeamActionProps {
  const views: Partial<ConversationViewSnapshotMap> = options.chat === undefined ? {} : { chat: options.chat }
  const conversation = conversationSnapshot({
    views: {
      get: target => views[target],
      grouped: () => undefined,
    },
  })
  return {
    sessionId,
    useSessions: () => { throw new Error('Session list is not used by this fixture') },
    useSessionStatus: () => { throw new Error('Session status is not used by this fixture') },
    useSessionRetainInfo: () => { throw new Error('Retain info is not used by this fixture') },
    usePanelInfo: () => { throw new Error('Panel info is not used by this fixture') },
    useWorkspaces: () => { throw new Error('Workspaces are not used by this fixture') },
    useTrajectory: () => { throw new Error('Trajectory is not used by this fixture') },
    useResource: () => { throw new Error('Resources are not used by this fixture') },
    useSession: () => { throw new Error('Session state is not used by TeamAction') },
    useProjection: () => { throw new Error('Projections are not used by TeamAction') },
    useInput: select => select({ draft: '', attachmentIds: [], draftRev: 0, phase: 'plain', occurrences: [], queue: [] }),
    useChat: () => { throw new Error('Chat hook is not used by TeamAction') },
    ...actions,
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => false, insertQuote: () => false,
      persistDraft: () => {},
      setDraft: vi.fn(),
      addAttachments: () => false,
      removeAttachment: () => {},
      pruneAttachments: () => {},
      submit: () => {},
    },
    useConversation: select => select(conversation),
    t: makeTranslate(zh, commonZh),
  }
}

function actions(overrides: Partial<TeamActionInjected> = {}): TeamActionInjected {
  return {
    load: () => Promise.resolve({ ok: true, value: view }),
    createTask: () => Promise.resolve(taskSuccess({ ...task, id: TASK_2, subject: 'New task' })),
    updateTask: () => Promise.resolve({
      ok: true,
      value: { ok: true, value: { ...task, revision: 2 } },
    }),
    openTeammate: () => Promise.resolve(),
    readHtmlPreview: () => Promise.resolve({
      ok: true,
      value: { path: '/proj/notes/team.html', html: '<!doctype html><title>t</title>' },
    }),
    openWorkspacePath: () => Promise.resolve({ ok: true, value: { opened: true as const } }),
    ...overrides,
  }
}

describe('TeamAction', () => {
  it('ignores a stale Team load after the conversation switches sessions', async () => {
    const nextSession = 'next-lead' as SessionId
    const firstLoad = Promise.withResolvers<{ ok: true; value: TeamView }>()
    const nextView: TeamView = {
      ...view,
      members: [{ id: nextSession, name: 'lead', role: 'lead', status: 'inactive', diagnostics: [] }],
      tasks: [{ ...task, id: 'task-next' as TeamTaskId, subject: 'Next session task' }],
    }
    const load = vi.fn((sessionId: SessionId) => sessionId === SESSION
      ? firstLoad.promise
      : Promise.resolve({ ok: true as const, value: nextView }))
    const injected = actions({ load })
    const rendered = render(<TeamAction {...props(injected)} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await waitFor(() => { expect(load).toHaveBeenCalledWith(SESSION) })

    rendered.rerender(<TeamAction {...props(injected, nextSession)} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await within(await screen.findByRole('region', { name: zh.tasks })).findByText('Next session task')).toBeTruthy()
    firstLoad.resolve({ ok: true, value: view })
    await Promise.resolve()

    await waitFor(() => {
      expect(within(screen.getByRole('region', { name: zh.tasks })).getByText('Next session task')).toBeTruthy()
      expect(screen.queryByText('Implement runtime')).toBeNull()
    })
  })

  it('loads roster/task diagnostics on open and navigates a healthy teammate', async () => {
    const openTeammate = vi.fn(() => Promise.resolve())
    render(<TeamAction {...props(actions({ openTeammate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    const worker = await within(await screen.findByRole('region', { name: zh.roster })).findByRole('button', { name: /worker/u })
    expect(screen.getByText(zh['role.lead'])).toBeTruthy()
    expect(screen.getByText(zh['role.teammate'])).toBeTruthy()
    expect(screen.getByText(zh.howToUse)).toBeTruthy()
    expect(screen.getByText(zh.templatesTitle)).toBeTruthy()
    expect(screen.queryByText(zh.rosterHint)).toBeNull()
    expect(screen.getByText('write scopes overlap with task-2')).toBeTruthy()
    fireEvent.click(worker)
    await waitFor(() => { expect(openTeammate).toHaveBeenCalledWith(SESSION, view.members[1]) })
  })

  it('fills a starter prompt into the composer without submitting', async () => {
    const setDraft = vi.fn()
    const injected = actions()
    render(<TeamAction {...{
      ...props(injected),
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        insertText: () => false, insertQuote: () => false,
        persistDraft: () => {},
        setDraft,
        addAttachments: () => false,
        removeAttachment: () => {},
        pruneAttachments: () => {},
        submit: () => {},
      },
    }} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText(zh.templatesTitle)).toBeTruthy()
    expect(screen.getByText(zh.topology)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['template.document.label'] }))
    expect(setDraft).toHaveBeenCalledWith(zh['template.document.body'])
    expect(zh['template.document.body']).toMatch(/name=archivist/)
    expect(zh['template.document.body']).toMatch(/资料员/)
    expect(zh['template.document.body']).toMatch(/全程用中文回复和思考/)
    expect(zh['template.case.body']).toMatch(/不要向用户追问每个工种的文件路径/)
    expect(en['template.case.body']).toMatch(/Reply and think in Chinese/)
    expect(en['template.case.body']).toMatch(/Do not ask the user for a per-seat file path/)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('dialog').hasAttribute('data-team-dock')).toBe(true)
  })

  it('preserves existing non-empty draft and does not overwrite or submit when starter template is clicked', async () => {
    const setDraft = vi.fn()
    const submit = vi.fn()
    render(<TeamAction {...{
      ...props(actions()),
      useInput: ((selector: (s: { draft: string }) => unknown) => selector({ draft: 'existing draft' })) as never,
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        insertText: () => false, insertQuote: () => false,
        persistDraft: () => {},
        setDraft,
        submit,
        addAttachments: () => false,
        removeAttachment: () => {},
        pruneAttachments: () => {},
      },
    }} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText(zh.templatesTitle)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['template.document.label'] }))
    expect(setDraft).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('closes on Escape unless event is composing or pinned', async () => {
    render(<TeamAction {...props(actions())} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByRole('dialog')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(screen.queryByRole('dialog')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('portals the dock and backdrop onto document.body so the transcript cannot paint over them', async () => {
    const rendered = render(<TeamAction {...props(actions())} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))

    const dock = await screen.findByRole('dialog')
    expect(dock.parentElement).toBe(document.body)
    expect(rendered.container.querySelector('[data-team-dock]')).toBeNull()
    expect(document.querySelector('[data-team-dock-backdrop]')?.parentElement).toBe(document.body)
  })

  it('shows an Archify CTA after all shared tasks complete and fills the prompt', async () => {
    const setDraft = vi.fn()
    const submit = vi.fn()
    const settled: TeamView = {
      ...view,
      tasks: [{ ...task, status: 'completed' }],
    }
    const load = vi.fn(() => Promise.resolve({ ok: true as const, value: settled }))
    render(<TeamAction {...{
      ...props(actions({ load })),
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        insertText: () => false, insertQuote: () => false,
        persistDraft: () => {},
        setDraft,
        addAttachments: () => false,
        removeAttachment: () => {},
        pruneAttachments: () => {},
        submit,
      },
    }} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText(zh.archifyCtaTitle)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.archifyCtaAction }))
    expect(setDraft).toHaveBeenCalledWith(zh['archify.prompt'])
    expect(submit).toHaveBeenCalled()
    expect(screen.queryByText(zh.archifyCtaTitle)).toBeNull()
    expect(screen.getByRole('tab', { name: zh.tabSummary, selected: true })).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh.archifySummaryTitle })).toBeTruthy()
  })

  it('loads an Archify HTML preview into the summary tab iframe', async () => {
    const readHtmlPreview = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: { path: '/proj/out.html', html: '<!doctype html><html><body>diagram</body></html>' },
    }))
    const createObjectURL = vi.fn(() => 'blob:team-archify')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    render(<TeamAction {...props(actions({ readHtmlPreview }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    fireEvent.click(await screen.findByRole('tab', { name: zh.tabSummary }))
    const input = await screen.findByPlaceholderText(zh.archifyPathPlaceholder)
    fireEvent.change(input, { target: { value: 'ARCHIFY_HTML_PATH: notes/out.html' } })
    fireEvent.click(screen.getByRole('button', { name: zh.archifyLoadPreview }))
    await waitFor(() => {
      expect(readHtmlPreview).toHaveBeenCalledWith(SESSION, 'notes/out.html')
    })
    expect(screen.getByTitle(zh.archifySummaryTitle)).toBeTruthy()
    expect(createObjectURL).toHaveBeenCalled()
  })

  it('autofills ARCHIFY_HTML_PATH from chat and loads the summary preview', async () => {
    const readHtmlPreview = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: {
        path: '/Users/apple/self-evol-lab/team-pipeline.html',
        html: '<!doctype html><html><body>auto</body></html>',
      },
    }))
    const createObjectURL = vi.fn(() => 'blob:team-archify-auto')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    const path = '/Users/apple/self-evol-lab/team-pipeline.html'
    render(<TeamAction {...props(actions({ readHtmlPreview }), SESSION, { chat: chatWithArchifyPath(path) })} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    fireEvent.click(await screen.findByRole('tab', { name: zh.tabSummary }))
    await waitFor(() => {
      expect(readHtmlPreview).toHaveBeenCalledWith(SESSION, path)
    })
    const input = screen.getByPlaceholderText(zh.archifyPathPlaceholder) as HTMLInputElement
    expect(input.value).toBe(path)
    expect(screen.getByTitle(zh.archifySummaryTitle)).toBeTruthy()
    expect(createObjectURL).toHaveBeenCalled()
  })

  it('soft-refreshes TeamView while the dock stays open', async () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval')
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval')
    const load = vi.fn(() => Promise.resolve({ ok: true as const, value: view }))
    render(<TeamAction {...props(actions({ load }))} />)
    await waitFor(() => { expect(load).toHaveBeenCalled() })
    fireEvent.click(screen.getByRole('button', { name: /团队协作/u }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    const dockTick = setIntervalSpy.mock.calls.find(call => call[1] === 1500)
    expect(dockTick).toBeDefined()
    const openCount = load.mock.calls.length
    ;(dockTick![0])()
    await waitFor(() => { expect(load.mock.calls.length).toBeGreaterThan(openCount) })
    fireEvent.click(screen.getByRole('button', { name: zh.close }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(clearIntervalSpy).toHaveBeenCalled()
  })

  it('preserves the dock scroll position across polling and manual refreshes', async () => {
    const interval = vi.spyOn(window, 'setInterval')
    const load = vi.fn(async () => ({ ok: true as const, value: { ...view } }))
    render(<TeamAction {...props(actions({ load }))} />)
    await waitFor(() => { expect(load).toHaveBeenCalled() })
    fireEvent.click(screen.getByRole('button', { name: /团队协作/u }))
    await screen.findByRole('dialog')
    await waitFor(() => { expect(scrollIntoView).toHaveBeenCalledTimes(1) })
    const tick = interval.mock.calls.find(call => call[1] === 1500)?.[0]
    if (typeof tick !== 'function') throw new Error('Missing Team refresh interval')
    for (let index = 0; index < 3; index++) {
      const count = load.mock.calls.length
      tick()
      await waitFor(() => { expect(load.mock.calls.length).toBeGreaterThan(count) })
    }
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(load.mock.calls.length).toBeGreaterThan(4) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: zh.close }))
    fireEvent.click(screen.getByRole('button', { name: /团队协作/u }))
    await waitFor(() => { expect(scrollIntoView).toHaveBeenCalledTimes(2) })
  })

  it('toggles the collaboration topology without a second Host load', async () => {
    const load = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: {
        ...view,
        interactions: [{
          id: 'message:m1',
          from: 'lead',
          to: 'worker',
          kind: 'message' as const,
        }],
      },
    }))
    render(<TeamAction {...props(actions({ load }))} />)
    await waitFor(() => { expect(load).toHaveBeenCalled() })
    const prefetchCount = load.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: /团队协作/u }))
    expect(await screen.findByText(zh.topology)).toBeTruthy()
    expect(screen.getAllByText(zh.topologyEdgeMessage)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.topologyHide }))
    expect(screen.queryByText(zh.topologyEdgeMessage)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.topologyShow }))
    expect(screen.getAllByText(zh.topologyEdgeMessage)).toBeTruthy()
    expect(load.mock.calls.length).toBeGreaterThan(prefetchCount)
  })

  it('prefetches a header badge and reveals topology above the roster on open', async () => {
    const load = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: {
        ...view,
        members: [
          view.members[0]!,
          { ...view.members[1]!, status: 'running' as const },
        ],
      },
    }))
    render(<TeamAction {...props(actions({ load }))} />)
    expect(await screen.findByText('1/1')).toBeTruthy()
    expect(screen.getByRole('button', { name: /1\/1 名队友运行中/u })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /团队协作/u }))
    const topology = await screen.findByText(zh.topology)
    const roster = screen.getByText(zh.roster)
    expect(topology.compareDocumentPosition(roster) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('explains durable teammates when the roster has only the lead', async () => {
    const leadOnly: TeamView = {
      members: [{ id: SESSION, name: 'lead', role: 'lead', status: 'inactive', diagnostics: [] }],
      tasks: [],
      interactions: [],
    }
    render(<TeamAction {...props(actions({
      load: () => Promise.resolve({ ok: true, value: leadOnly }),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText(zh.rosterHint)).toBeTruthy()
    expect(screen.getByText(zh.empty)).toBeTruthy()
  })

  it('shows a localized result badge and truncated summary tooltip', async () => {
    const longSummary = `${'y'.repeat(120)}tail`
    const withResult: TeamView = {
      ...view,
      members: [
        view.members[0]!,
        {
          ...view.members[1]!,
          result: { outcome: 'completed', summary: longSummary },
        },
      ],
    }
    render(<TeamAction {...props(actions({
      load: () => Promise.resolve({ ok: true, value: withResult }),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText(zh['result.completed'])).toBeTruthy()
    const summary = screen.getByTitle(longSummary)
    expect(summary.textContent).toHaveLength(100)
    expect(summary.textContent).toBe(`${'y'.repeat(97)}...`)
  })

  it('keeps only the newest overlapping refresh for one session', async () => {
    const older = Promise.withResolvers<TeamActionResult<TeamView>>()
    const newer = Promise.withResolvers<TeamActionResult<TeamView>>()
    const newestView = {
      ...view,
      tasks: [{ ...task, id: 'newest-task' as TeamTaskId, subject: 'Newest task' }],
    }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => newer.promise)
    render(<TeamAction {...props(actions({ load }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')

    const refresh = screen.getByRole('button', { name: zh.refresh })
    fireEvent.click(refresh)
    fireEvent.click(refresh)
    newer.resolve({ ok: true, value: newestView })
    expect(await screen.findAllByText('Newest task')).toBeTruthy()
    older.resolve({ ok: true, value: view })
    await Promise.resolve()

    expect(screen.getAllByText('Newest task')).toBeTruthy()
    expect(screen.queryByText('Implement runtime')).toBeNull()
  })

  it('keeps a successful task mutation newer than an in-flight refresh', async () => {
    const stale = Promise.withResolvers<TeamActionResult<TeamView>>()
    const completedView = { ...view, tasks: [{ ...task, revision: 2, status: 'completed' as const }] }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce({ ok: true, value: completedView })
    const updateTask = vi.fn(() => Promise.resolve(
      taskSuccess({ ...task, revision: 2, status: 'completed' }),
    ))
    render(<TeamAction {...props(actions({ load, updateTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')

    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    expect(await screen.findByRole('button', { name: /重开/u })).toBeTruthy()

    stale.resolve({ ok: true, value: view })
    await Promise.resolve()
    expect(screen.getByRole('button', { name: /重开/u })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /完成/u })).toBeNull()
  })

  it('keeps a created task newer than an in-flight refresh', async () => {
    const stale = Promise.withResolvers<TeamActionResult<TeamView>>()
    const createdTask = { ...task, id: TASK_2, subject: 'New task' }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [...view.tasks, createdTask] } })
    render(<TeamAction {...props(actions({
      load,
      createTask: () => Promise.resolve(taskSuccess(createdTask)),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')

    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'New task' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Details' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await within(screen.getByRole('region', { name: zh.tasks })).findByText('New task')).toBeTruthy()

    stale.resolve({ ok: true, value: view })
    await Promise.resolve()
    expect(within(screen.getByRole('region', { name: zh.tasks })).getByText('New task')).toBeTruthy()
  })

  it('keeps task and create failures newer than an in-flight refresh', async () => {
    const staleTask = Promise.withResolvers<TeamActionResult<TeamView>>()
    const taskLoad = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => staleTask.promise)
    const first = render(<TeamAction {...props(actions({
      load: taskLoad,
      updateTask: () => Promise.resolve(taskRejected('task rejected')),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    expect(await screen.findByText('task rejected (team-rejected)')).toBeTruthy()
    staleTask.resolve({ ok: true, value: view })
    await Promise.resolve()
    expect(screen.getByText('task rejected (team-rejected)')).toBeTruthy()
    first.unmount()

    const staleCreate = Promise.withResolvers<TeamActionResult<TeamView>>()
    const createLoad = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => staleCreate.promise)
    render(<TeamAction {...props(actions({
      load: createLoad,
      createTask: () => Promise.resolve(taskRejected('create rejected')),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Rejected task' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Rejected details' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('create rejected (team-rejected)')).toBeTruthy()
    staleCreate.resolve({ ok: true, value: view })
    await Promise.resolve()
    expect(screen.getByText('create rejected (team-rejected)')).toBeTruthy()
  })

  it('tracks simultaneous create and task mutations independently', async () => {
    const create = Promise.withResolvers<TeamTaskActionResult>()
    const createdTask = { ...task, id: TASK_2, subject: 'Concurrent task' }
    const completedTask = { ...task, revision: 2, status: 'completed' as const }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [completedTask] } })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [completedTask, createdTask] } })
    const createTask = vi.fn(() => create.promise)
    render(<TeamAction {...props(actions({ load, createTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Concurrent task' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Concurrent details' } })
    const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存' })
    fireEvent.click(save)
    await waitFor(() => { expect(save.disabled).toBe(true) })

    const complete = screen.getByRole<HTMLButtonElement>('button', { name: /完成/u })
    expect(complete.disabled).toBe(false)
    fireEvent.click(complete)
    expect(await screen.findByRole('button', { name: /重开/u })).toBeTruthy()
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(createTask).toHaveBeenCalledTimes(1)

    create.resolve(taskSuccess(createdTask))
    expect(await screen.findAllByText('Concurrent task')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })

  it('reloads derived fields for every task after a mutation', async () => {
    const related = {
      ...task,
      id: TASK_2,
      subject: 'Related task',
      writeScopeWarnings: ['old warning'],
    }
    const completed = { ...task, revision: 2, status: 'completed' as const }
    const refreshed = {
      ...view,
      tasks: [completed, { ...related, writeScopeWarnings: ['derived warning refreshed'] }],
    }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [task, related] } })
      .mockResolvedValueOnce({ ok: true, value: refreshed })
    render(<TeamAction {...props(actions({
      load,
      updateTask: () => Promise.resolve(taskSuccess(completed)),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findByText('old warning')
    fireEvent.click(screen.getAllByRole('button', { name: /完成/u })[0]!)

    expect(await screen.findByText('derived warning refreshed')).toBeTruthy()
    expect(screen.queryByText('old warning')).toBeNull()
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('creates a task from normalized blocker and write-scope lists', async () => {
    const createTask = vi.fn(actions().createTask)
    render(<TeamAction {...props(actions({ createTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: ' New task ' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: ' Details ' } })
    fireEvent.change(screen.getByPlaceholderText(/依赖任务/u), { target: { value: 'task-1, task-1' } })
    fireEvent.change(screen.getByPlaceholderText(/写入范围/u), { target: { value: 'src/a, src/b' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(createTask).toHaveBeenCalledWith(SESSION, {
        subject: 'New task',
        description: 'Details',
        blockedBy: ['task-1'],
        writeScopes: ['src/a', 'src/b'],
      })
    })
  })

  it('assigns, edits, completes, reopens, and deletes with contiguous CAS revisions', async () => {
    let current = { ...task }
    const updateTask: TeamActionInjected['updateTask'] = vi.fn((
      _sessionId: SessionId,
      input: Parameters<TeamActionInjected['updateTask']>[1],
    ) => {
      const revision = current.revision + 1
      switch (input.action) {
        case 'reassign':
          current = {
            ...current,
            revision,
            status: 'in_progress',
            ownerName: input.owner ?? 'lead',
          }
          break
        case 'edit':
          current = {
            ...current,
            revision,
            subject: input.subject ?? current.subject,
            description: input.description ?? current.description,
            writeScopes: input.writeScopes ?? current.writeScopes,
          }
          break
        case 'set_dependencies':
          current = { ...current, revision, blockedBy: input.blockedBy ?? [] }
          break
        case 'complete':
          current = { ...current, revision, status: 'completed' }
          break
        case 'reopen': {
          const { ownerName: _ownerName, ...unowned } = current
          current = { ...unowned, revision, status: 'pending', ready: true }
          break
        }
        case 'delete':
          current = { ...current, revision, status: 'deleted' }
          break
        default:
          throw new Error(`unexpected action ${input.action}`)
      }
      return Promise.resolve(taskSuccess(current))
    })
    const load = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: { ...view, tasks: current.status === 'deleted' ? [] : [current] },
    }))
    render(<TeamAction {...props(actions({ load, updateTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')

    fireEvent.change(screen.getByRole('combobox', { name: zh.owner }), { target: { value: 'worker' } })
    await waitFor(() => {
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: zh.owner }).value).toBe('worker')
      expect(current).toMatchObject({ revision: 2, ownerName: 'worker' })
    })

    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Updated runtime' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Updated details' } })
    fireEvent.change(screen.getByPlaceholderText(/依赖任务/u), { target: { value: 'task-0' } })
    fireEvent.change(screen.getByPlaceholderText(/写入范围/u), { target: { value: 'src/runtime' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('Updated runtime')).toBeTruthy()
    expect(current).toMatchObject({
      revision: 4,
      description: 'Updated details',
      blockedBy: ['task-0'],
      writeScopes: ['src/runtime'],
    })

    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    fireEvent.click(await screen.findByRole('button', { name: /重开/u }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /重开/u })).toBeNull()
      expect(current).toMatchObject({ revision: 6, status: 'pending' })
    })
    fireEvent.click(screen.getByRole('button', { name: /删除/u }))
    await waitFor(() => { expect(screen.queryByText('Updated runtime')).toBeNull() })

    expect(vi.mocked(updateTask).mock.calls.map(([, input]) => [input.action, input.expectedRevision]))
      .toEqual([
        ['reassign', 1],
        ['edit', 2],
        ['set_dependencies', 3],
        ['complete', 4],
        ['reopen', 5],
        ['delete', 6],
      ])
  })

  it('reloads and warns instead of retrying a stale task mutation', async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [{ ...task, revision: 2 }] } })
    const updateTask = vi.fn(() => Promise.resolve(taskConflict('stale')))
    render(<TeamAction {...props(actions({ load, updateTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    expect(await screen.findByText(zh.conflict)).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(3)
    expect(updateTask).toHaveBeenCalledTimes(1)
  })

  it('keeps reload failures visible after task and dependency conflicts', async () => {
    const taskLoad = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce(remoteFailure('task reload failed'))
    const first = render(<TeamAction {...props(actions({
      load: taskLoad,
      updateTask: () => Promise.resolve(taskConflict('stale task')),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    expect(await screen.findByText('task reload failed (gateway/internal)')).toBeTruthy()
    expect(screen.queryByText(zh.conflict)).toBeNull()
    first.unmount()

    const dependencyLoad = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [{ ...task, revision: 2, subject: 'Edited' }] } })
      .mockResolvedValueOnce(remoteFailure('dependency reload failed'))
    const dependencyUpdate = vi.fn()
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Edited' }))
      .mockResolvedValueOnce(taskConflict('stale dependency'))
    render(<TeamAction {...props(actions({ load: dependencyLoad, updateTask: dependencyUpdate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Edited' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('dependency reload failed (gateway/internal)')).toBeTruthy()
    expect(screen.queryByText(zh.conflict)).toBeNull()
  })

  it('renders roster/task state variants and contains navigation, refresh, and close actions', async () => {
    const { ownerName: _ownerName, ...unownedTask } = task
    const richView: TeamView = {
      ...view,
      members: [
        view.members[0]!,
        { ...view.members[1]!, status: 'running' },
        {
          id: 'failed-id' as SessionId,
          name: 'failed-worker',
          role: 'teammate',
          status: 'failed',
          diagnostics: ['provider failed'],
        },
        {
          id: 'provisioning-id' as SessionId,
          name: 'provisioning-worker',
          role: 'teammate',
          status: 'provisioning',
          diagnostics: [],
        },
      ],
      tasks: [
        { ...unownedTask, id: 'ready-task' as TeamTaskId, status: 'pending', ready: true },
        { ...unownedTask, id: 'blocked-task' as TeamTaskId, status: 'pending', ready: false },
        { ...task, id: 'completed-task' as TeamTaskId, status: 'completed' },
      ],
    }
    const load = vi.fn(() => Promise.resolve({ ok: true as const, value: richView }))
    const openTeammate = vi.fn(() => Promise.reject(new Error('navigation failed')))
    render(<TeamAction {...props(actions({ load, openTeammate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText('provider failed')).toBeTruthy()
    expect(screen.getByText(zh.ready)).toBeTruthy()
    expect(screen.getByText(zh.blocked)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: zh.roster })).getByRole<HTMLButtonElement>('button', { name: /failed-worker/u }).disabled).toBe(true)
    expect(within(screen.getByRole('region', { name: zh.roster })).getByRole<HTMLButtonElement>('button', { name: /provisioning-worker/u }).disabled).toBe(true)

    fireEvent.click(within(screen.getByRole('region', { name: zh.roster })).getByRole('button', { name: /^worker\b/u }))
    expect(await screen.findByText('Error: navigation failed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(3) })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: zh.close }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows load and create failures and ignores a create result after a session switch', async () => {
    const failedLoad = actions({
      load: () => Promise.resolve(remoteFailure('load failed')),
    })
    const first = render(<TeamAction {...props(failedLoad)} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    expect(await screen.findByText('load failed (gateway/internal)')).toBeTruthy()
    first.unmount()

    const createTask = vi.fn(() => Promise.resolve(remoteFailure('create failed')))
    const second = render(<TeamAction {...props(actions({ createTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Task' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Description' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('create failed (gateway/internal)')).toBeTruthy()
    second.unmount()

    const pending = Promise.withResolvers<TeamTaskActionResult>()
    const third = render(<TeamAction {...props(actions({ createTask: () => pending.promise }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Late task' } })
    fireEvent.change(screen.getByPlaceholderText('任务描述'), { target: { value: 'Late description' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    third.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    pending.resolve(taskSuccess({ ...task, id: 'late-task' as TeamTaskId }))
    await Promise.resolve()
    expect(screen.queryByText('Late task')).toBeNull()
  })

  it('contains stale-session and ordinary task failures without retrying', async () => {
    const pending = Promise.withResolvers<TeamTaskActionResult>()
    const rendered = render(<TeamAction {...props(actions({ updateTask: () => pending.promise }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    rendered.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    pending.resolve(taskSuccess({ ...task, revision: 2, status: 'completed' }))
    await Promise.resolve()
    expect(screen.queryByText('Implement runtime')).toBeNull()
    rendered.unmount()

    render(<TeamAction {...props(actions({
      updateTask: () => Promise.resolve(taskRejected('update failed')),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    expect(await screen.findByText('update failed (team-rejected)')).toBeTruthy()
  })

  it('does not publish a task conflict after its reload switches sessions', async () => {
    const reload = Promise.withResolvers<TeamActionResult<TeamView>>()
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => reload.promise)
    const rendered = render(<TeamAction {...props(actions({
      load,
      updateTask: () => Promise.resolve(taskConflict('stale task')),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })

    rendered.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    reload.resolve({ ok: true, value: view })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByText(zh.conflict)).toBeNull()
  })

  it('does not settle a successful task after its reload switches sessions', async () => {
    const reload = Promise.withResolvers<TeamActionResult<TeamView>>()
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockImplementationOnce(() => reload.promise)
    const rendered = render(<TeamAction {...props(actions({
      load,
      updateTask: () => Promise.resolve(taskSuccess({ ...task, revision: 2, status: 'completed' })),
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /完成/u }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })

    rendered.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    reload.resolve({ ok: true, value: { ...view, tasks: [{ ...task, revision: 2, status: 'completed' }] } })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByText('Implement runtime')).toBeNull()
  })

  it('contains edit and dependency failures and supports form cancellation and unassignment', async () => {
    const { ownerName: _ownerName, ...unownedTask } = task
    const updateTask = vi.fn()
      .mockResolvedValueOnce(remoteFailure('edit failed'))
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Saved edit' }))
      .mockResolvedValueOnce(taskRejected('dependency failed'))
      .mockResolvedValueOnce(taskSuccess({ ...unownedTask, revision: 2 }))
    render(<TeamAction {...props(actions({ updateTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')

    fireEvent.click(screen.getByRole('button', { name: /新建任务/u }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByPlaceholderText('任务标题')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('edit failed (gateway/internal)')).toBeTruthy()

    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Saved edit' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('dependency failed (team-rejected)')).toBeTruthy()
    expect(updateTask.mock.calls[2]?.[1]).toMatchObject({
      action: 'set_dependencies',
      expectedRevision: 2,
      blockedBy: ['task-2'],
    })

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.change(screen.getByRole('combobox', { name: zh.owner }), { target: { value: '' } })
    await waitFor(() => {
      expect(updateTask).toHaveBeenLastCalledWith(SESSION, expect.objectContaining({
        action: 'reassign',
      }))
      expect(updateTask.mock.calls.at(-1)?.[1]).not.toHaveProperty('owner')
    })
  })

  it('shows a Remote carrier failure from the dependency mutation', async () => {
    const updateTask = vi.fn()
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Edited' }))
      .mockResolvedValueOnce(remoteFailure('dependency transport failed'))
    render(<TeamAction {...props(actions({ updateTask }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Edited' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('dependency transport failed (gateway/internal)')).toBeTruthy()
  })

  it('skips the dependency mutation when an edit keeps the same blockers', async () => {
    const blockedTask: TeamTask = { ...task, blockedBy: ['task-0' as TeamTaskId] }
    const updateTask = vi.fn().mockResolvedValue(
      taskSuccess({ ...blockedTask, revision: 2, subject: 'Same dependencies' }),
    )
    render(<TeamAction {...props(actions({
      load: () => Promise.resolve({ ok: true, value: { ...view, tasks: [blockedTask] } }),
      updateTask,
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Same dependencies' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => { expect(screen.queryByRole('button', { name: '保存' })).toBeNull() })
    expect(updateTask).toHaveBeenCalledTimes(1)
    expect(updateTask).toHaveBeenCalledWith(SESSION, expect.objectContaining({ action: 'edit' }))
  })

  it('reloads a dependency conflict and ignores dependency settlement after a session switch', async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [{ ...task, revision: 2, subject: 'Conflict edit' }] } })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [{ ...task, revision: 3 }] } })
    const conflictUpdate = vi.fn()
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Conflict edit' }))
      .mockResolvedValueOnce(taskConflict('stale dependency'))
    const first = render(<TeamAction {...props(actions({ load, updateTask: conflictUpdate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Conflict edit' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText(zh.conflict)).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(4)
    first.unmount()

    const dependencyReload = Promise.withResolvers<TeamActionResult<TeamView>>()
    const dependencyLoad = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: view }) // silent prefetch
      .mockResolvedValueOnce({ ok: true, value: view })
      .mockResolvedValueOnce({ ok: true, value: { ...view, tasks: [{ ...task, revision: 2, subject: 'Late edit' }] } })
      .mockImplementationOnce(() => dependencyReload.promise)
    const staleUpdate = vi.fn()
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Late edit' }))
      .mockResolvedValueOnce(taskConflict('stale dependency'))
    const second = render(<TeamAction {...props(actions({ load: dependencyLoad, updateTask: staleUpdate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Late edit' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(dependencyLoad).toHaveBeenCalledTimes(4) })
    second.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    dependencyReload.resolve({ ok: true, value: { ...view, tasks: [{ ...task, revision: 3 }] } })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByText(zh.conflict)).toBeNull()
    second.unmount()

    const dependency = Promise.withResolvers<TeamTaskActionResult>()
    const lateUpdate = vi.fn()
      .mockResolvedValueOnce(taskSuccess({ ...task, revision: 2, subject: 'Late edit' }))
      .mockImplementationOnce(() => dependency.promise)
    const third = render(<TeamAction {...props(actions({ updateTask: lateUpdate }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await screen.findAllByText('Implement runtime')
    fireEvent.click(screen.getByRole('button', { name: /编辑/u }))
    fireEvent.change(screen.getByPlaceholderText('任务标题'), { target: { value: 'Late edit' } })
    fireEvent.change(screen.getByPlaceholderText(zh.blockers), { target: { value: 'task-2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(lateUpdate).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消' }).disabled).toBe(true)
    third.rerender(<TeamAction {...props(actions(), 'next-session' as SessionId)} />)
    dependency.resolve(taskSuccess({ ...task, revision: 3, subject: 'Late dependency' }))
    await Promise.resolve()
    expect(screen.queryByText('Late dependency')).toBeNull()
  })

  it('shows separate nextRoute and lastActualRoute with turn-scoped 429 failure in TeamAction ops roster', async () => {
    const failedView: TeamView = {
      ...view,
      members: [
        view.members[0]!,
        {
          id: 'worker-id' as SessionId,
          name: 'worker',
          role: 'teammate',
          status: 'inactive',
          nextRoute: { provider: 'newprov', model: 'healthy', source: 'seat' },
          lastActualRoute: { provider: 'oldprov', model: 'throttled', source: 'request-header' },
          execution: {
            phase: 'failed',
            turn: 2,
            error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' },
          },
          result: {
            outcome: 'failed',
            code: 'RATE_LIMIT',
            status: 429,
            summary: '429 RATE_LIMIT: Too many requests',
          },
          diagnostics: ['429 RATE_LIMIT: Too many requests'],
        },
      ],
    }
    render(<TeamAction {...props(actions({ load: () => Promise.resolve({ ok: true, value: failedView }) }))} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.trigger) }))
    await waitFor(() => { expect(screen.getAllByText('worker').length).toBeGreaterThan(0) })
    const toggle = screen.queryByRole('button', { name: zh.opsExpand })
    if (toggle) fireEvent.click(toggle)
    expect(screen.getByText(/本轮失败/)).toBeTruthy()
    expect(screen.getByText(/下轮路线: newprov\/healthy/)).toBeTruthy()
    expect(screen.getByText(/上次实发: oldprov\/throttled/)).toBeTruthy()
    expect(screen.getAllByText(/429 RATE_LIMIT: Too many requests/).length).toBeGreaterThan(0)
  })
})

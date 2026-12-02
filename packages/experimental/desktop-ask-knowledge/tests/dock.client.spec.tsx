/** @vitest-environment jsdom */
/** AskKnowledgeDock: hung library name, picked documents, change, and clear actions. */

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { AskKnowledgeDock, type AskKnowledgeSelection } from '../src/client/AskKnowledgeDock.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const t = (key: keyof typeof zh, params?: Record<string, unknown>) =>
  zh[key].replace(/\{(\w+)\}/g, (match, name: string) =>
    (params ?? {})[name] === undefined ? match : String((params ?? {})[name]))

function dockProps(
  projection: unknown,
  selection: AskKnowledgeSelection,
  openPicker: () => void,
  detach: (id: SessionId) => Promise<boolean> = async () => true,
) {
  return {
    sessionId: SessionId('s1'),
    openPicker,
    detach,
    t,
    useProjection: () => projection,
    useAskKnowledgeSelection: (
      selector: (state: AskKnowledgeSelection) => unknown,
    ) => selector(selection),
  } as Partial<Parameters<typeof AskKnowledgeDock>[0]> as Parameters<typeof AskKnowledgeDock>[0]
}

describe('ask-knowledge dock', () => {
  it('shows the hung library and the picked document, then reopens the picker', () => {
    const openPicker = vi.fn()
    const view = render(
      <AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, { s1: ['raw/制度.md'] }, openPicker)} />,
    )
    expect(view.getByText('问知识')).toBeTruthy()
    expect(view.getByText('制度库')).toBeTruthy()
    expect(view.getByText('已选：制度')).toBeTruthy()
    view.getByRole('button', { name: '更换' }).click()
    expect(openPicker).toHaveBeenCalledTimes(1)
  })

  it('shows several picked documents as a head plus a count', () => {
    const view = render(
      <AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, { s1: ['raw/a.md', 'raw/b.md'] }, vi.fn())} />,
    )
    expect(view.getByText('已选：a 等 1 篇')).toBeTruthy()
  })

  it('renders nothing while unbound', () => {
    const view = render(<AskKnowledgeDock {...dockProps(null, {}, vi.fn())} />)
    expect(view.container.textContent).toBe('')
  })

  it('clears the dock session binding and follows the Host projection', async () => {
    let resolveDetach!: (value: boolean) => void
    const detach = vi.fn(() => new Promise<boolean>((resolve) => { resolveDetach = resolve }))
    const view = render(
      <AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, {}, vi.fn(), detach)} />,
    )
    fireEvent.click(view.getByRole('button', { name: '取消选择' }))
    expect(detach).toHaveBeenCalledWith(SessionId('s1'))
    expect(view.getByRole('button', { name: '取消选择' }).hasAttribute('disabled')).toBe(true)
    expect(view.getByRole('button', { name: '更换' }).hasAttribute('disabled')).toBe(true)
    expect(view.getByText('制度库')).toBeTruthy()
    resolveDetach(true)
    await waitFor(() => {
      expect(view.getByRole('button', { name: '取消选择' }).hasAttribute('disabled')).toBe(false)
    })
    view.rerender(<AskKnowledgeDock {...dockProps(null, {}, vi.fn(), detach)} />)
    expect(view.queryByText('制度库')).toBeNull()
  })

  it('keeps the library and allows a retry when the Host rejects detach', async () => {
    const detach = vi.fn(async () => false)
    const view = render(
      <AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, {}, vi.fn(), detach)} />,
    )
    fireEvent.click(view.getByRole('button', { name: '取消选择' }))
    expect((await view.findByRole('alert')).textContent).toContain('无法取消知识库选择')
    expect(view.getByText('制度库')).toBeTruthy()
    expect(view.getByRole('button', { name: '取消选择' }).hasAttribute('disabled')).toBe(false)
  })

  it('surfaces the same retry alert when detach throws a transport error', async () => {
    const openPicker = vi.fn()
    const detach = vi.fn(async () => { throw new Error('transport closed') })
    const view = render(
      <AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, {}, openPicker, detach)} />,
    )
    fireEvent.click(view.getByRole('button', { name: '取消选择' }))
    expect((await view.findByRole('alert')).textContent).toContain('无法取消知识库选择')
    expect(view.getByRole('button', { name: '取消选择' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(view.getByRole('button', { name: '更换' }))
    expect(openPicker).toHaveBeenCalledTimes(1)
    expect(view.queryByRole('alert')).toBeNull()
  })

  it('omits the document line without a picked selection', () => {
    const view = render(<AskKnowledgeDock {...dockProps({ libraryId: '1', displayName: '制度库' }, {}, vi.fn())} />)
    expect(view.getByText('制度库')).toBeTruthy()
    expect(view.queryByText(/已选/)).toBeNull()
  })

  it('shows original filenames instead of internal ids for modern selected documents', () => {
    const single = render(
      <AskKnowledgeDock
        {...dockProps(
          { libraryId: '1', displayName: '公益项目资料库' },
          { s1: [{ id: 'doc-0afa1679-6871-4a88-af2f-e1d9d86aa0f9', name: '捐赠人年度汇报模板.md' }] },
          vi.fn(),
        )}
      />,
    )
    expect(single.getByText('已选：捐赠人年度汇报模板.md')).toBeTruthy()
    expect(single.container.textContent).not.toContain('doc-0afa1679')
    single.unmount()

    const duplicates = render(
      <AskKnowledgeDock
        {...dockProps(
          { libraryId: '1', displayName: '公益项目资料库' },
          {
            s1: [
              { id: 'doc-dup-1', name: '季度复盘.md' },
              { id: 'doc-dup-2', name: '季度复盘.md' },
            ],
          },
          vi.fn(),
        )}
      />,
    )
    expect(duplicates.getByText('已选：季度复盘.md 等 1 篇')).toBeTruthy()
    expect(duplicates.container.textContent).not.toContain('doc-dup-')
  })
})

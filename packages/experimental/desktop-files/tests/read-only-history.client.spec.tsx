// @vitest-environment jsdom
/**
 * Desktop FileTree read-only history guards:
 * - explicit readOnly suppresses session.listEntries and never derives paths for openPath
 * - switching back to an ordinary session resumes normal workspace listing
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionListEntriesValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { FileTree } from '../src/client/FileTree.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const t = (key: keyof typeof zh) => zh[key]

function listState(summary: SessionSummary): SessionListState {
  return {
    ids: [summary.id],
    byId: { [summary.id]: summary },
    phase: 'ready',
    projectionsBySession: {},
  }
}

describe('FileTree read-only history suppression', () => {
  it('skips listEntries and openPath on read-only history even if cwd is present, and resumes on switch back', async () => {
    const listEntries = vi.fn(async (): Promise<RemoteResult<SessionListEntriesValue>> => ({
      ok: true,
      value: {
        path: '/proj/ordinary',
        root: '/proj/ordinary',
        entries: [{ name: 'index.ts', path: '/proj/ordinary/index.ts', kind: 'file', hidden: false, symlink: false }],
        truncated: false,
      },
    }))
    const openPath = vi.fn(async () => undefined)

    const readOnlySummary: SessionSummary = {
      id: 'assist-ro' as never,
      displayTitle: 'Training App',
      cwd: '/proj/malformed-ignored',
      readOnly: true,
      running: false,
      blank: false,
      updatedAt: 100,
      retainedBy: { mainView: 1 },
    }
    const ordinarySummary: SessionSummary = {
      id: 'ordinary-1' as never,
      displayTitle: 'Ordinary',
      cwd: '/proj/ordinary',
      running: false,
      blank: false,
      updatedAt: 200,
      retainedBy: { mainView: 1 },
    }

    let current = readOnlySummary
    const view = render(
      <FileTree
        wide
        expandSidebar={vi.fn()}
        selectFiles={vi.fn()}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(listState(current))}
        t={t}
      />,
    )

    expect(screen.getByText(zh['empty.session'])).toBeTruthy()
    expect(listEntries).not.toHaveBeenCalled()
    expect(openPath).not.toHaveBeenCalled()

    // Switch back to ordinary session -> listing resumes normally.
    current = ordinarySummary
    view.rerender(
      <FileTree
        wide
        expandSidebar={vi.fn()}
        selectFiles={vi.fn()}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(listState(current))}
        t={t}
      />,
    )

    await waitFor(() => { expect(screen.getByText('index.ts')).toBeTruthy() })
    expect(listEntries).toHaveBeenCalledTimes(1)
    expect(listEntries).toHaveBeenCalledWith('ordinary-1', undefined, expect.any(AbortSignal))
  })

  it('covers collapsed rail, toolbar refresh, hidden toggle, directory expand/collapse, file open, broken symlink, and error/empty/truncated states', async () => {
    const expandSidebar = vi.fn()
    const selectFiles = vi.fn()
    const openPath = vi.fn(async () => undefined)
    const ordinarySummary: SessionSummary = {
      id: 'ordinary-2' as never,
      displayTitle: 'Ordinary',
      cwd: '/proj/ordinary',
      running: false,
      blank: false,
      updatedAt: 200,
      retainedBy: { mainView: 1 },
    }
    const listEntries = vi.fn(async (_sid: unknown, sub?: string): Promise<RemoteResult<SessionListEntriesValue>> => {
      if (sub === '/proj/ordinary/sub') {
        return {
          ok: true,
          value: { path: '/proj/ordinary/sub', root: '/proj/ordinary', entries: [], truncated: false },
        }
      }
      return {
        ok: true,
        value: {
          path: '/proj/ordinary',
          root: '/proj/ordinary',
          truncated: true,
          entries: [
            { name: 'sub', path: '/proj/ordinary/sub', kind: 'directory', hidden: false, symlink: false },
            { name: '.env', path: '/proj/ordinary/.env', kind: 'file', hidden: true, symlink: false },
            { name: 'badlink', path: '/proj/ordinary/badlink', kind: 'broken-symlink', hidden: false, symlink: true },
            { name: 'readme.md', path: '/proj/ordinary/readme.md', kind: 'file', hidden: false, symlink: false },
          ],
        },
      }
    })

    // Session list with no mainView-retained row renders the empty state without calling listEntries.
    const noMainViewState: SessionListState = {
      ids: [ordinarySummary.id],
      byId: { [ordinarySummary.id]: { ...ordinarySummary, retainedBy: {} } },
      projectionsBySession: {},
      phase: 'ready',
    }
    const emptyView = render(
      <FileTree
        wide
        expandSidebar={expandSidebar}
        selectFiles={selectFiles}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(noMainViewState)}
        t={t}
      />,
    )
    expect(screen.getByText(zh['empty.session'])).toBeTruthy()
    expect(listEntries).not.toHaveBeenCalled()
    emptyView.unmount()

    // Collapsed rail button.
    const rail = render(
      <FileTree
        wide={false}
        expandSidebar={expandSidebar}
        selectFiles={selectFiles}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(listState(ordinarySummary))}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh['region.files'] }))
    expect(selectFiles).toHaveBeenCalledTimes(1)
    expect(expandSidebar).toHaveBeenCalledTimes(1)
    rail.unmount()

    // Wide interactive view: truncated notice, hidden toggle, file open, broken symlink no-op, expand/collapse, refresh.
    const view = render(
      <FileTree
        wide
        expandSidebar={expandSidebar}
        selectFiles={selectFiles}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(listState(ordinarySummary))}
        t={t}
      />,
    )
    await waitFor(() => { expect(screen.getByText('readme.md')).toBeTruthy() })
    expect(screen.getByText(zh.truncated)).toBeTruthy()
    expect(screen.queryByText('.env')).toBeNull()

    // Toggle hidden files visible.
    fireEvent.click(screen.getByRole('button', { name: zh['hidden.show'] }))
    expect(screen.getByText('.env')).toBeTruthy()

    // File click invokes openPath; broken symlink is a no-op.
    fireEvent.click(screen.getByText('readme.md'))
    expect(openPath).toHaveBeenCalledWith('/proj/ordinary/readme.md')
    fireEvent.click(screen.getByText('badlink'))
    expect(openPath).toHaveBeenCalledTimes(1)

    // Expand directory (loads empty directory), collapse it, then re-expand from cache without a second fetch.
    fireEvent.click(screen.getByText('sub'))
    await waitFor(() => { expect(screen.getByText(zh['empty.directory'])).toBeTruthy() })
    const callsAfterFirstExpand = listEntries.mock.calls.length
    fireEvent.click(screen.getByText('sub'))
    expect(screen.queryByText(zh['empty.directory'])).toBeNull()
    fireEvent.click(screen.getByText('sub'))
    expect(screen.getByText(zh['empty.directory'])).toBeTruthy()
    expect(listEntries).toHaveBeenCalledTimes(callsAfterFirstExpand)

    // Refresh button triggers reload with error states (`outside-root`, `unavailable`, `unreadable`, thrown rejection).
    listEntries.mockResolvedValueOnce({
      ok: false,
      error: { code: 'session/entries-outside-root', message: 'outside', details: {} } as never,
    })
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(screen.getByText(zh['error.outside'])).toBeTruthy() })

    listEntries.mockResolvedValueOnce({
      ok: false,
      error: { code: 'session/entries-unavailable', message: 'unavail', details: {} } as never,
    })
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(screen.getByText(zh['error.unavailable'])).toBeTruthy() })

    listEntries.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'session/entries-unreadable' }))
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(screen.getByText(zh['error.unreadable'])).toBeTruthy() })

    listEntries.mockRejectedValueOnce('plain-error')
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(screen.getByText(zh['error.unreadable'])).toBeTruthy() })

    // Stale/aborted response after unmount is ignored cleanly.
    const pending = Promise.withResolvers<RemoteResult<SessionListEntriesValue>>()
    listEntries.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    view.unmount()
    pending.resolve({ ok: false, error: { code: 'gateway/cancelled', message: 'aborted', details: {} } as never })
    await Promise.resolve()

    const pendingReject = Promise.withResolvers<RemoteResult<SessionListEntriesValue>>()
    listEntries.mockReturnValueOnce(pendingReject.promise)
    const view2 = render(
      <FileTree
        wide
        expandSidebar={expandSidebar}
        selectFiles={selectFiles}
        listEntries={listEntries}
        openPath={openPath}
        useSessions={selector => selector(listState(ordinarySummary))}
        t={t}
      />,
    )
    view2.unmount()
    pendingReject.reject(new Error('after-unmount'))
    await Promise.resolve()
  })
})

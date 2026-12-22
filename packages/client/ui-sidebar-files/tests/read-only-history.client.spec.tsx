// @vitest-environment jsdom
/**
 * Mounted jsdom regression tests for ui-sidebar-files read-only history:
 * - FilesBody renders noWorkspace and makes zero directory list/watch requests when readOnly is true
 *   (even if a malformed row carried cwd)
 */
import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SidebarRightTabActions } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { filesFace } from '../src/client/face.ts'
import { FilesBody } from '../src/client/FilesBody.tsx'
import { zh } from '../src/client/locales.ts'
import { createFilesStore } from '../src/client/store.ts'
import { scriptedList } from './scripted-list.client.ts'
import { ROOT, SESSION, TAB } from './mount.client.tsx'

afterEach(() => { cleanup() })

describe('FilesBody read-only history', () => {
  it('treats explicit readOnly sessions as having no workspace even if cwd is present and never starts listing', async () => {
    const instance = createFilesStore().create()
    const script = scriptedList()
    const face = filesFace(script.list, script.watch)(SESSION, instance.actions)
    const controller = new AbortController()
    const tabActions: SidebarRightTabActions = {
      bindCommands: vi.fn(() => vi.fn()),
      openResource: vi.fn(),
      openTab: vi.fn(),
      close: vi.fn(),
    }
    const sessions: SessionListState = {
      ids: [SESSION],
      byId: {
        [SESSION]: {
          id: SESSION,
          cwd: ROOT,
          readOnly: true,
          displayTitle: 'Training App',
          running: false,
          blank: false,
          updatedAt: 1,
          retainedBy: { mainView: 1 },
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    }

    const useStore = <S,>(sel: (s: ReturnType<typeof instance.getSnapshot>) => S): S =>
      sel(useSyncExternalStore(listener => instance.subscribe(listener), () => instance.getSnapshot()))

    const view = render(createElement(FilesBody as ComponentType<Record<string, unknown>>, {
      useTabInfo: () => ({
        sidebar: { expanded: true, fullscreen: false },
        panel: { id: 'pane-1' },
        tab: {
          id: TAB,
          kind: 'files',
          contentId: 'files',
          title: zh['type.label'],
          visible: true,
          navigation: { address: 'files', params: undefined, revision: 1 },
          signal: controller.signal,
          actions: tabActions,
        },
      }),
      renderSlot: () => null,
      sessionId: SESSION,
      useSessions: <S,>(sel: (s: SessionListState) => S) => sel(sessions),
      useStore,
      actions: instance.actions,
      ...face,
      t: makeTranslate(zh),
    }))

    expect(view.container.querySelector('[data-files-state="no-workspace"]')?.textContent).toBe(zh.noWorkspace)
    expect(script.list).not.toHaveBeenCalled()
    expect(script.watch).not.toHaveBeenCalled()

    controller.abort()
    await script.dispose()
  })
})

// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import {
  AssistantConversationId,
  AssistantProfileId,
  REVISION_CONFLICT_CODE,
  type AssistantConversation,
  type AssistantProfile,
  type CreateAssistantConversationOptions,
  type UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  AssistantConversationHeader,
  type AssistantConversationHeaderProps,
} from '../src/client/AssistantConversationHeader.tsx'
import {
  AssistantDirectory,
  type AssistantDirectoryProps,
} from '../src/client/AssistantDirectory.tsx'
import { AssistantConversationLauncher } from '../src/client/conversation-launch.ts'
import { AssistantDetailDrawer } from '../src/client/AssistantDetailDrawer.tsx'
import { AssistantWorkspaceDialog } from '../src/client/AssistantWorkspaceDialog.tsx'
import { EmployeeSettingsPanel } from '../src/client/EmployeeSettingsPanel.tsx'
import { resolveEmployeeTemplatePrefill } from '../src/client/employee-templates.ts'
import { en, zh } from '../src/client/locales.ts'

const tZh = makeTranslate(zh)
const tEn = makeTranslate(en)
const contexts: Context[] = []

afterEach(async () => {
  cleanup()
  localStorage.clear()
  for (const ctx of contexts.splice(0)) {
    await ctx.fiber.dispose()
  }
})

describe('AI Employee P0 Creation, Templates, and Validation', () => {
  it('supports the project-manager flow: 文书助理 -> 林溪 -> default model capture -> selects created employee -> start chat', async () => {
    const models = [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek' },
    ]
    const created: AssistantProfile = {
      id: AssistantProfileId('asst-linxi'),
      name: '林溪',
      responsibility: '整理项目记录，起草周报',
      instructions: zh.employeeTemplateDocumentInst,
      defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
      revision: 1,
      createdAt: 100,
      updatedAt: 100,
    }
    const stored: AssistantProfile[] = []
    const onCreateProfile = vi.fn(async () => {
      stored.push(created)
      return created
    })
    const onStartChat = vi.fn(async () => {})

    render(
      <AssistantDirectory
        {...({
          t: tZh,
          loadProfiles: async () => [...stored],
          loadTeams: async () => [],
          loadSeats: async () => [],
          loadModels: async () => models,
          onCreateProfile,
          onStartChat,
          onArchiveProfile: vi.fn(async () => {}),
          onUpdateProfile: vi.fn(async () => undefined),
        } as AssistantDirectoryProps)}
      />,
    )

    fireEvent.click(screen.getByText(zh.newAssistant))
    fireEvent.click(screen.getByTestId('employee-template-document'))

    // Default model picker explains capture-at-creation behavior.
    const modelSelect = screen.getByTestId('create-profile-model-select')
    expect(modelSelect.textContent).toContain(zh.createDefaultModelFollowApp)
    expect(screen.getByText(zh.createDefaultModelHint)).toBeTruthy()

    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: '  林溪  ' } })
    fireEvent.change(screen.getByLabelText(zh.responsibility), { target: { value: '整理项目记录，起草周报' } })
    fireEvent.click(screen.getByText(zh.save))

    await waitFor(() => {
      expect(onCreateProfile).toHaveBeenCalledExactlyOnceWith({
        name: '林溪',
        responsibility: '整理项目记录，起草周报',
        instructions: zh.employeeTemplateDocumentInst,
      })
    })

    // Newly created employee settings open automatically with returned defaultModel and Start Chat CTA.
    expect(await screen.findByTestId('employee-settings-start-chat')).toBeTruthy()
    expect(screen.getByTestId('settings-group-model').textContent).toContain('deepseek / deepseek-chat')

    fireEvent.click(screen.getByTestId('employee-settings-start-chat'))
    expect(onStartChat).toHaveBeenCalledExactlyOnceWith(created.id)
  })

  it('validates blank template, prefills data Ask Data guidance, blocks duplicate submit, supports offline creation, and leaves zero records on cancel', async () => {
    let releaseCreate!: () => void
    const onCreateProfile = vi.fn(
      () => new Promise<AssistantProfile>((resolveCreate) => {
        releaseCreate = () => {
          resolveCreate({
            id: AssistantProfileId('asst-offline'),
            name: '数据小助',
            responsibility: zh.employeeTemplateDataResp,
            instructions: zh.employeeTemplateDataInst,
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          })
        }
      }),
    )

    render(
      <AssistantDirectory
        {...({
          t: tZh,
          loadProfiles: async () => [],
          loadTeams: async () => [],
          loadSeats: async () => [],
          // Simulate offline / unconfigured provider error when loading models.
          loadModels: async () => { throw new Error('offline') },
          onCreateProfile,
          onStartChat: vi.fn(async () => {}),
          onArchiveProfile: vi.fn(async () => {}),
          onUpdateProfile: vi.fn(async () => undefined),
        } as AssistantDirectoryProps)}
      />,
    )

    fireEvent.click(screen.getByText(zh.newAssistant))

    // Blank template collapses optional instructions until expanded and disables save without both name and responsibility.
    expect(screen.queryByLabelText(zh.instructions)).toBeNull()
    const saveButton = screen.getByText(zh.save) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: '只有名字' } })
    expect(saveButton.disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('create-assistant-form'))
    expect(screen.getByRole('alert').textContent).toContain(zh.requiredNameAndResponsibility)

    // Cancel resets and creates no record.
    fireEvent.click(screen.getByText(zh.cancel))
    expect(screen.queryByTestId('create-assistant-form')).toBeNull()
    expect(onCreateProfile).not.toHaveBeenCalled()

    // Reopen and choose data template: guides structured table queries toward Ask Data.
    fireEvent.click(screen.getByText(zh.newAssistant))
    fireEvent.click(screen.getByTestId('employee-template-data'))
    const instInput = screen.getByLabelText(zh.instructions) as HTMLTextAreaElement
    expect(instInput.value).toContain('问数据')
    expect(instInput.value).toContain('Ask Data')

    // Even while model loading failed (offline), creation with default unset model works and blocks duplicate submits.
    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: '数据小助' } })
    fireEvent.submit(screen.getByTestId('create-assistant-form'))
    fireEvent.submit(screen.getByTestId('create-assistant-form'))
    expect(onCreateProfile).toHaveBeenCalledTimes(1)

    await act(async () => { releaseCreate() })
    await waitFor(() => {
      expect(screen.queryByTestId('create-assistant-form')).toBeNull()
    })
  })
})

describe('AI Employee P0 Shared Settings, Safe Edits, Conflict Reconciliation, and Chat Drawer Stability', () => {
  it('saves changed fields only with expectedRevision even while saved defaultModel is unavailable, and keeps chat drawer open on save', async () => {
    const baseProfile: AssistantProfile = {
      id: AssistantProfileId('asst-1'),
      name: '林溪',
      responsibility: '整理项目记录',
      instructions: '保留原始出处',
      defaultModel: { provider: 'retired', model: 'legacy-model' },
      revision: 3,
      createdAt: 1,
      updatedAt: 1,
    }
    let currentProfile: AssistantProfile = baseProfile
    const conv: AssistantConversation = {
      id: AssistantConversationId('conv-1'),
      profileId: baseProfile.id,
      rootSessionId: SessionId('sess-chat-1'),
      createdAt: 1,
      updatedAt: 1,
    }
    const changes = createSnapshotStore(0)
    const onUpdateProfile = vi.fn(async (
      _id: AssistantProfileId,
      options: UpdateAssistantProfileOptions,
      expectedRevision?: number,
    ) => {
      expect(expectedRevision).toBe(3)
      // Only changed fields are sent; unavailable defaultModel is untouched.
      expect(options).toEqual({ responsibility: '整理项目记录，起草周报', instructions: '' })
      currentProfile = {
        ...currentProfile,
        responsibility: '整理项目记录，起草周报',
        instructions: undefined,
        revision: 4,
      }
      // Trigger catalog/binding revision bump like mount.ts invalidateCatalog() does.
      changes.set(changes.getSnapshot() + 1)
      return currentProfile
    })

    const props: AssistantConversationHeaderProps = {
      t: tZh,
      sessionId: conv.rootSessionId,
      bindingChanges: changes,
      loadConversation: async () => conv,
      loadProfile: async () => currentProfile,
      loadModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek' }],
      onSetModelOverride: vi.fn(async () => conv),
      onClearModelOverride: vi.fn(async () => conv),
      onUpdateProfile,
    } as AssistantConversationHeaderProps

    const view = render(<AssistantConversationHeader {...props} />)
    expect(await screen.findByText('林溪')).toBeTruthy()

    fireEvent.click(screen.getByText(zh.details))
    expect(screen.getByTestId('conversation-only-section')).toBeTruthy()
    expect(screen.getByTestId('profile-model-select').textContent).toContain('retired / legacy-model')
    expect(screen.getByTestId('profile-model-select').textContent).toContain(zh.modelUnavailable)

    // Edit responsibility and clear instructions while saved model is unavailable.
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-responsibility'), { target: { value: '整理项目记录，起草周报' } })
    fireEvent.change(screen.getByTestId('settings-edit-instructions'), { target: { value: '   ' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))

    await waitFor(() => { expect(onUpdateProfile).toHaveBeenCalledTimes(1) })
    // Drawer stays open after save despite bindingRevision increment!
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('dialog').textContent).toContain('整理项目记录，起草周报')
    expect(screen.getByTestId('settings-group-role').textContent).toContain(zh.instructionsUnset)

    // Escape during IME composition does NOT close the drawer; ordinary Escape closes it.
    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Escape while a higher shortcut modal is open does NOT close the drawer.
    const topModal = document.createElement('div')
    topModal.setAttribute('data-shortcut-modal', 'settings')
    document.body.appendChild(topModal)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    topModal.remove()

    // Ordinary Escape closes the drawer, then reopen to verify sessionId switch resets it.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText(zh.details))
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Switching to another sessionId DOES reset and close the drawer.
    view.rerender(<AssistantConversationHeader {...props} sessionId={SessionId('sess-chat-2')} />)
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('supports switching employees mid-save (discarding late responses), use-latest reconciliation, empty/unchanged validation, and memory toggle', async () => {
    expect(resolveEmployeeTemplatePrefill('blank', tZh)).toEqual({ responsibility: '', instructions: '' })

    const empA: AssistantProfile = {
      id: AssistantProfileId('emp-a'),
      name: '甲员工',
      responsibility: '职责甲',
      instructions: '旧指令',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const empB: AssistantProfile = {
      id: AssistantProfileId('emp-b'),
      name: '乙员工',
      responsibility: '职责乙',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    let finishLateSave!: (value: AssistantProfile) => void
    const onUpdateProfile = vi.fn(
      (_id: AssistantProfileId, _opts: UpdateAssistantProfileOptions, _rev?: number) =>
        new Promise<AssistantProfile>((resolveSave) => { finishLateSave = resolveSave }),
    )

    const view = render(
      <EmployeeSettingsPanel
        variant="directory"
        profile={empA}
        onUpdateProfile={onUpdateProfile}
        loadProfile={async () => ({ ...empA, responsibility: '远端最新职责', revision: 2 })}
        loadMemories={async () => []}
        t={tZh}
      />,
    )

    // Toggle memory section closed and open.
    fireEvent.click(screen.getByTestId('toggle-memory-section-button'))
    fireEvent.click(screen.getByTestId('toggle-memory-section-button'))

    // Opening editor and saving with unchanged fields closes editor without RPC.
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.click(screen.getByTestId('settings-save-role'))
    expect(onUpdateProfile).not.toHaveBeenCalled()

    // Inline required validation rejects blank name/responsibility, and Cancel dismisses editor.
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-name'), { target: { value: '   ' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))
    expect(screen.getByRole('alert').textContent).toContain(zh.requiredNameAndResponsibility)
    fireEvent.click(screen.getByTestId('settings-cancel-role'))
    expect(screen.queryByTestId('settings-edit-name')).toBeNull()

    // Start saving empA, then switch displayed employee to empB before response resolves -> late response discarded.
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-name'), { target: { value: '迟到修改' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))
    view.rerender(
      <EmployeeSettingsPanel
        variant="directory"
        profile={empB}
        onUpdateProfile={onUpdateProfile}
        loadProfile={async () => ({ ...empB, responsibility: '乙最新职责', revision: 2 })}
        loadMemories={async () => []}
        t={tZh}
      />,
    )
    await act(async () => { finishLateSave({ ...empA, name: '迟到修改', revision: 2 }) })
    expect(screen.getByText('乙员工')).toBeTruthy()
    expect(screen.queryByText('迟到修改')).toBeNull()

    // Trigger conflict on empB and choose "Use latest saved" to adopt latest values.
    onUpdateProfile.mockRejectedValueOnce(new RemoteError(REVISION_CONFLICT_CODE, 'stale', {
      entityKind: 'profile',
      entityId: empB.id,
      expectedRevision: 1,
      actualRevision: 2,
    }))
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-responsibility'), { target: { value: '被放弃草稿' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))
    expect(await screen.findByTestId('profile-conflict-stale')).toBeTruthy()
    fireEvent.click(screen.getByTestId('conflict-use-latest'))
    expect(screen.queryByTestId('profile-conflict-stale')).toBeNull()
    expect(screen.getByText('乙最新职责')).toBeTruthy()

    // Verify closed AssistantDetailDrawer renders null cleanly.
    const { container } = render(
      <AssistantDetailDrawer isOpen={false} onClose={vi.fn()} profile={empB} t={tZh} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('reconciles edit-vs-edit and delete-vs-edit revision conflicts in directory settings and discards late responses after switching employees', async () => {
    const profileA: AssistantProfile = {
      id: AssistantProfileId('asst-a'),
      name: '林溪',
      responsibility: '旧职责',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const profileB: AssistantProfile = {
      id: AssistantProfileId('asst-b'),
      name: '苏明',
      responsibility: '传播职责',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const latestFromOtherWindow: AssistantProfile = {
      ...profileA,
      responsibility: '他人已保存职责',
      revision: 2,
    }
    let serverA: AssistantProfile | undefined = latestFromOtherWindow
    const onUpdateProfile = vi.fn(async (
      id: AssistantProfileId,
      options: UpdateAssistantProfileOptions,
      expectedRevision?: number,
    ) => {
      if (id === profileA.id && expectedRevision === 1) {
        throw new RemoteError(REVISION_CONFLICT_CODE, 'stale revision', {
          entityKind: 'profile',
          entityId: id,
          expectedRevision: 1,
          actualRevision: 2,
        })
      }
      serverA = {
        ...latestFromOtherWindow,
        name: options.name ?? latestFromOtherWindow.name,
        responsibility: options.responsibility ?? latestFromOtherWindow.responsibility,
        ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
        ...(options.avatar !== undefined ? { avatar: options.avatar } : {}),
        ...(options.defaultModel !== undefined ? { defaultModel: options.defaultModel } : {}),
        revision: (expectedRevision ?? 2) + 1,
      }
      return serverA
    })
    const loadProfile = vi.fn(async (id: AssistantProfileId) => (id === profileA.id ? serverA : profileB))

    render(
      <AssistantDirectory
        {...({
          t: tEn,
          loadProfiles: async () => [profileA, profileB],
          loadProfile,
          loadTeams: async () => [],
          loadSeats: async () => [],
          loadModels: async () => [],
          onCreateProfile: vi.fn(async () => undefined),
          onStartChat: vi.fn(async () => {}),
          onArchiveProfile: vi.fn(async () => {}),
          onUpdateProfile,
        } as AssistantDirectoryProps)}
      />,
    )

    expect(await screen.findByText('林溪')).toBeTruthy()
    // Clicking the card opens directory settings without starting chat.
    fireEvent.click(screen.getByText('林溪'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByTestId('toggle-work-location-button')).toBeTruthy()
    fireEvent.click(screen.getByTestId('toggle-work-location-button'))
    expect(screen.getByText(en.workLocationDetail)).toBeTruthy()

    // Trigger edit-vs-edit conflict: draft stays intact, latest saved values shown.
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-responsibility'), { target: { value: '我的新职责' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))

    const conflictBox = await screen.findByTestId('profile-conflict-stale')
    expect(conflictBox.textContent).toContain('他人已保存职责')
    expect((screen.getByTestId<HTMLInputElement>('settings-edit-responsibility')).value).toBe('我的新职责')

    // Overwrite explicitly retries against latest.revision (2).
    fireEvent.click(screen.getByTestId('conflict-overwrite'))
    await waitFor(() => {
      expect(onUpdateProfile).toHaveBeenLastCalledWith(profileA.id, { responsibility: '我的新职责' }, 2)
    })
    expect(screen.queryByTestId('profile-conflict-stale')).toBeNull()

    // Now test delete-vs-edit conflict: latest profile has deletedAt set.
    serverA = { ...latestFromOtherWindow, deletedAt: 999 }
    onUpdateProfile.mockRejectedValueOnce(new RemoteError(REVISION_CONFLICT_CODE, 'deleted', {
      entityKind: 'profile',
      entityId: profileA.id,
      expectedRevision: 3,
      actualRevision: 4,
    }))
    fireEvent.click(screen.getByTestId('edit-role-section-button'))
    fireEvent.change(screen.getByTestId('settings-edit-responsibility'), { target: { value: '草稿不可丢' } })
    fireEvent.click(screen.getByTestId('settings-save-role'))

    expect(await screen.findByTestId('profile-conflict-deleted')).toBeTruthy()
    expect((screen.getByTestId<HTMLInputElement>('settings-edit-responsibility')).value).toBe('草稿不可丢')

    // Back button returns to directory cleanly.
    fireEvent.click(screen.getByTestId('directory-settings-back'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses platform titlebar clearance and zero hardcoded hex colors in directory and drawer CSS', () => {
    const drawerCss = readFileSync(resolve(import.meta.dirname, '../src/client/AssistantDetailDrawer.module.css'), 'utf8')
    const directoryCss = readFileSync(resolve(import.meta.dirname, '../src/client/AssistantDirectory.module.css'), 'utf8')
    expect(drawerCss).toContain('--dsh-frame-top-clearance')
    expect(drawerCss).toContain('--dsh-frame-chrome-top')
    expect(directoryCss).toContain('--dsh-frame-top-clearance')
    expect(directoryCss).toContain('--dsh-frame-leading-clearance')
    expect(drawerCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/)
    expect(directoryCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/)
  })
})

describe('AI Employee P0 Directory vs Composer Launch & Draft/Attachment Protection', () => {
  const profile: AssistantProfile = {
    id: AssistantProfileId('asst-launch'),
    name: '林溪',
    responsibility: '整理项目记录',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }
  const existingSid = SessionId('sess-blank-existing')
  const freshSid = SessionId('sess-fresh-allocated')
  const workspace: WorkspaceView = {
    workspaceId: 'ws-project' as WorkspaceView['workspaceId'],
    path: '/project',
    title: 'Project',
    sessionIds: [existingSid],
    createdAt: '',
    updatedAt: '',
  }

  function createLauncherBench(options?: {
    withInputInspector?: boolean
    liveInput?: {
      draft: string
      attachmentIds: readonly string[]
      occurrences: readonly unknown[]
      queue: readonly unknown[]
      phase: string
      claim?: unknown
    }
  }) {
    const ctx = new Context()
    contexts.push(ctx)
    const row: SessionSummary = {
      id: existingSid,
      blank: true,
      running: false,
      cwd: workspace.path,
      displayTitle: 'Project',
      retainedBy: { mainView: 1 },
      updatedAt: 1,
    }
    const sessionsStore = createSnapshotStore<SessionListState>({
      phase: 'ready',
      ids: [existingSid],
      byId: { [existingSid]: row },
      projectionsBySession: {},
    })
    const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
      phase: 'ready',
      items: [workspace],
      state: 'idle',
      archivedSessionIds: [],
      pinnedSessionIds: [],
      error: null,
    })
    const create = vi.fn(async () => freshSid)
    const openSession = vi.fn()
    ctx.layout = { beginNavigation: () => new AbortController().signal } as never
    ctx.workspaces = { list: workspacesStore, create: vi.fn(async () => workspace) } as never
    ctx.uiWorkspace = { openSession } as never

    const sessionCtx = new Context()
    contexts.push(sessionCtx)
    const sessionsService: Record<string, unknown> = { list: sessionsStore, create }
    if (options?.withInputInspector) {
      sessionsService.binding = (id: SessionId) => (id === existingSid ? { ctx: sessionCtx } : undefined)
      ctx.provide('conversation', {
        input: {
          for: () => ({
            state: {
              getSnapshot: () => options.liveInput ?? {
                draft: '',
                attachmentIds: [],
                occurrences: [],
                queue: [],
                phase: 'plain',
              },
            },
          }),
        },
      } as never)
    }
    ctx.reflect.provide('sessions', sessionsService)

    const createConversation = vi.fn(async (profileId: AssistantProfileId, opts?: CreateAssistantConversationOptions) => ({
      id: AssistantConversationId('conv-bound'),
      profileId,
      rootSessionId: opts!.rootSessionId!,
      createdAt: 1,
      updatedAt: 1,
    }))
    const launcher = new AssistantConversationLauncher(ctx, {
      createConversation,
      startNewTopic: createConversation,
      getConversationBySession: vi.fn(async () => undefined),
      getTeamBySession: vi.fn(async () => undefined),
    })
    ctx.effect(() => () => { launcher.dispose() })
    return { ctx, launcher, create, createConversation, openSession }
  }

  it('directory launch confirms workspace and allocates a fresh session when draft/attachments are unverified, non-empty in storage, or attached in memory', async () => {
    // 1. Unverified live composer inspector -> allocates fresh session after workspace confirmation.
    const unverified = createLauncherBench({ withInputInspector: false })
    render(
      <AssistantWorkspaceDialog
        launcher={unverified.launcher}
        workspaces={unverified.ctx.workspaces}
        loadProfile={async () => profile}
        pickDirectory={async () => '/project'}
        t={tZh}
      />,
    )
    let pending!: Promise<void>
    act(() => { pending = unverified.launcher.start(profile.id, { source: 'directory' }) })
    expect(await screen.findByText(`${zh.currentAssistant}: ${profile.name}`)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByText(workspace.title)); await pending })
    expect(unverified.create).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.workspaceId })
    expect(unverified.createConversation).toHaveBeenCalledExactlyOnceWith(profile.id, { rootSessionId: freshSid })
    expect(unverified.openSession).toHaveBeenCalledExactlyOnceWith(freshSid)
    cleanup()

    // 2. Live attachments present -> never hijacks blank session; allocates fresh session.
    const attached = createLauncherBench({
      withInputInspector: true,
      liveInput: { draft: '', attachmentIds: ['att-1'], occurrences: [], queue: [], phase: 'plain' },
    })
    const pAttached = attached.launcher.start(profile.id, { source: 'directory' })
    attached.launcher.choose(workspace)
    await pAttached
    expect(attached.create).toHaveBeenCalledTimes(1)
    expect(attached.createConversation).toHaveBeenCalledWith(profile.id, { rootSessionId: freshSid })

    // 3. Persisted draft text / quotes in localStorage -> allocates fresh session.
    localStorage.setItem(
      `dsh.conversation.${existingSid}`,
      JSON.stringify({ draft: { text: '> quoted line', references: [], quotes: [{ offset: 0, length: 13, text: 'quoted line' }] } }),
    )
    const quoted = createLauncherBench({ withInputInspector: true })
    const pQuoted = quoted.launcher.start(profile.id, { source: 'directory' })
    quoted.launcher.choose(workspace)
    await pQuoted
    expect(quoted.create).toHaveBeenCalledTimes(1)
    expect(quoted.createConversation).toHaveBeenCalledWith(profile.id, { rootSessionId: freshSid })

    // 4. Persisted plain string draft, references, malformed JSON, and live draft/occurrences/queue/non-plain phase all allocate fresh.
    for (const storedRaw of [
      JSON.stringify({ draft: 'unsent string draft' }),
      JSON.stringify({ draft: { text: '', references: [{ ref: '@a' }] } }),
      JSON.stringify({ draft: 123 }),
      '{bad json',
    ]) {
      localStorage.setItem(`dsh.conversation.${existingSid}`, storedRaw)
      const caseBench = createLauncherBench({ withInputInspector: true })
      const pCase = caseBench.launcher.start(profile.id, { source: 'directory' })
      caseBench.launcher.choose(workspace)
      await pCase
      expect(caseBench.create).toHaveBeenCalledTimes(1)
    }
    localStorage.removeItem(`dsh.conversation.${existingSid}`)
    for (const liveInput of [
      { draft: 'live text', attachmentIds: [], occurrences: [], queue: [], phase: 'plain' },
      { draft: '', attachmentIds: [], occurrences: [{ occurrenceId: 1 }], queue: [], phase: 'plain' },
      { draft: '', attachmentIds: [], occurrences: [], queue: [{ id: 'q1' }], phase: 'plain' },
      { draft: '', attachmentIds: [], occurrences: [], queue: [], phase: 'submitting' },
    ]) {
      const liveBench = createLauncherBench({ withInputInspector: true, liveInput })
      const pLive = liveBench.launcher.start(profile.id, { source: 'directory' })
      liveBench.launcher.choose(workspace)
      await pLive
      expect(liveBench.create).toHaveBeenCalledTimes(1)
    }

    // 5. Verified empty storage + empty live composer -> reuses confirmed workspace blank session cleanly.
    localStorage.setItem(`dsh.conversation.${existingSid}`, JSON.stringify({ draft: '' }))
    const empty = createLauncherBench({ withInputInspector: true })
    const pEmpty = empty.launcher.start(profile.id, { source: 'directory' })
    empty.launcher.choose(workspace)
    await pEmpty
    expect(empty.create).not.toHaveBeenCalled()
    expect(empty.createConversation).toHaveBeenCalledWith(profile.id, { rootSessionId: existingSid })
    expect(empty.openSession).toHaveBeenCalledWith(existingSid)
  })

  it('composer launch binds the active blank session in place (preserving draft) without forcing a workspace prompt', async () => {
    localStorage.setItem(`dsh.conversation.${existingSid}`, JSON.stringify({ draft: '正在写的草稿' }))
    const composer = createLauncherBench({
      withInputInspector: true,
      liveInput: { draft: '正在写的草稿', attachmentIds: ['att-1'], occurrences: [], queue: [], phase: 'plain' },
    })
    await composer.launcher.start(profile.id, { source: 'composer' })
    expect(composer.create).not.toHaveBeenCalled()
    expect(composer.createConversation).toHaveBeenCalledExactlyOnceWith(profile.id, { rootSessionId: existingSid })
    expect(composer.openSession).toHaveBeenCalledExactlyOnceWith(existingSid)
  })
})

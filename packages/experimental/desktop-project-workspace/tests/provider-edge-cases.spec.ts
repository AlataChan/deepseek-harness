/**
 * Behavioral and negative-path host tests covering DesktopProjectWorkspaceProvider
 * and DesktopProjectWorkspaceRemote edge cases: asset path confinement, workspace
 * file listing, mention kinds, optional service fallbacks, subagent pending
 * inheritance, composer cold/live/session-only/compensation paths, and RPC mapping.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { ProjectWorkspaceError } from '@deepseek-ai/dsh-experimental-project-workspace'
import {
  AskKnowledgeLibraryId,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, type Session } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import WorkspaceRegistry, { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

let tempRoot: string
const contexts: Context[] = []

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-proj-edge-')))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  await rm(tempRoot, { recursive: true, force: true })
})

async function bootMinimalHost(options: {
  readonly projectsRoot?: string
  readonly maxMentionAssetBytes?: number
  readonly beforeProvider?: (ctx: Context) => void | Promise<void>
} = {}) {
  const dshHome = join(tempRoot, `home-${Math.random().toString(36).slice(2)}`)
  await mkdir(dshHome, { recursive: true })
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPromptService)
  await ctx.plugin(WorkspaceRegistry)
  if (options.beforeProvider !== undefined) {
    await options.beforeProvider(ctx)
  }
  await ctx.plugin(DesktopProjectWorkspaceProvider, {
    ...options.projectsRoot === undefined ? { projectsRoot: join(dshHome, 'projects') } : { projectsRoot: options.projectsRoot },
    ...options.maxMentionAssetBytes === undefined ? {} : { maxMentionAssetBytes: options.maxMentionAssetBytes },
  })
  return { ctx, dshHome, provider: ctx.projectWorkspaces as DesktopProjectWorkspaceProvider }
}

describe('DesktopProjectWorkspaceProvider edge & negative paths', () => {
  it('covers default projectsRoot, setClock, asset listing edge cases, and mention resolution failures/variants', async () => {
    const prevHome = process.env.DSH_HOME
    const dshHomeEnv = join(tempRoot, 'env-dsh-home')
    process.env.DSH_HOME = dshHomeEnv
    try {
      const { ctx, provider } = await bootMinimalHost({
        projectsRoot: '',
        beforeProvider: (c) => {
          c.provide('assistants', {
            listTeams: async () => [
              { id: 'custom-team', name: 'Custom Team', description: 'Desc' },
              { id: 'nodesc-team', name: 'No Desc Team' },
            ],
          } as never)
          c.provide('skills', {
            list: async () => [{ name: 'reg-skill', description: 'From registry' }],
            get: async (name: string) => {
              if (name === 'reg-skill') {
                return { name: 'reg-skill', description: 'From registry', content: 'Registry body' }
              }
              if (name === 'throw-skill') {
                throw new Error('registry boom')
              }
              return undefined
            },
          } as never)
        },
      })

      provider.setClock(() => 1_700_500_000_000)

      const wsDir = join(tempRoot, 'assets-ws')
      await mkdir(join(wsDir, '.git'), { recursive: true })
      await mkdir(join(wsDir, 'node_modules'), { recursive: true })
      await mkdir(join(wsDir, 'dir-a'), { recursive: true })
      await mkdir(join(wsDir, 'dir-b'), { recursive: true })
      await writeFile(join(wsDir, '.PROJECT_PLAN.abc.tmp'), 'tmp', 'utf8')
      await writeFile(join(wsDir, 'a.md'), 'alpha', 'utf8')
      await writeFile(join(wsDir, 'b.md'), 'beta', 'utf8')
      const outsideFile = join(tempRoot, 'outside.txt')
      await writeFile(outsideFile, 'secret', 'utf8')
      await symlink(outsideFile, join(wsDir, 'link.txt'))
      // Local .agents/skills entries: regular file, symlink, duplicate of reg-skill, and real local skill dir.
      const localSkills = join(wsDir, '.agents', 'skills')
      await mkdir(join(localSkills, 'reg-skill'), { recursive: true })
      await mkdir(join(localSkills, 'throw-skill'), { recursive: true })
      await writeFile(join(localSkills, 'throw-skill', 'SKILL.md'), 'Fallback skill body', 'utf8')
      await writeFile(join(localSkills, 'plain.txt'), 'not a dir', 'utf8')
      await symlink(join(localSkills, 'throw-skill'), join(localSkills, 'link-skill'))
      await mkdir(join(localSkills, 'sym-skill'), { recursive: true })
      await symlink(outsideFile, join(localSkills, 'sym-skill', 'SKILL.md'))

      // Create >80 files plus a Unix domain socket (on POSIX) to cover limit & non-file/dir skip.
      const sockPath = join(wsDir, 'test.sock')
      const srv = process.platform !== 'win32'
        ? await new Promise<ReturnType<typeof createServer>>((resolveSrv) => {
          const server = createServer()
          server.listen(sockPath, () => { resolveSrv(server) })
        })
        : undefined
      try {
        const ws = await ctx.workspaceRegistry.create(wsDir, 'Assets Project')
        // Small directory pass hits symlink skip, Unix socket non-file/non-dir skip, and directory/file sorting.
        const smallOverview = await provider.getOverview(ws.id)
        expect(smallOverview.workspaceFiles.some(f => f.name === '.git' || f.name === 'link.txt' || f.name === 'test.sock')).toBe(false)
        expect(smallOverview.workspaceFiles.some(f => f.kind === 'directory' && f.name === 'dir-a')).toBe(true)
        // Populate >80 files to hit the 80-item listing cap.
        for (let i = 0; i < 82; i += 1) {
          await writeFile(join(wsDir, `f-${String(i).padStart(2, '0')}.txt`), 'x', 'utf8')
        }
        const overview = await provider.getOverview(ws.id)
        expect(overview.workspaceFiles).toHaveLength(80)
        expect(overview.availableTeams.some(t => t.id === 'custom-team')).toBe(true)
        expect(overview.availableSkills.map(s => s.name)).toContain('reg-skill')
        expect(overview.availableSkills.map(s => s.name)).toContain('throw-skill')
        expect(overview.activeGrants).toEqual([])
      } finally {
        await new Promise<void>((resolveClose) => {
          if (srv === undefined) { resolveClose(); return }
          srv.close(() => { resolveClose() })
        })
      }

      const ws = ctx.workspaceRegistry.list()[0]
      expect(ws).toBeDefined()
      if (ws === undefined) return

      // listActivity and listProjectSessions default arguments.
      expect(await provider.listActivity({ workspaceId: ws.id })).toEqual([])
      expect(await provider.listActivity({ workspaceId: ws.id, audience: 'shared' })).toEqual([])
      expect(await provider.listProjectSessions({ workspaceId: ws.id })).toEqual([])

      // Create a card with assigneeLabel so @todo: mention includes Assignee line.
      const created = await provider.createPlanCard({
        workspaceId: ws.id,
        expectedRevision: 0,
        title: 'Assigned Card',
        assigneeKind: 'member',
        assigneeLabel: 'Alice',
      })

      // Mention resolution variants & explicitMentions dedupe/blank skip.
      const mentions = await provider.resolveMentions({
        workspaceId: ws.id,
        text: '@asset:a.md @todo:' + created.card.cardId + ' @expert:custom-team @skill:reg-skill @skill:throw-skill',
        explicitMentions: [
          { kind: 'asset', target: '   ' },
          { kind: 'asset', target: 'a.md' },
          { kind: 'expert', target: 'No Desc Team' },
        ],
      })
      expect(mentions.map(m => m.kind)).toEqual(['asset', 'todo', 'expert', 'skill', 'skill', 'expert'])
      expect(mentions[1]?.resolvedContent).toContain('Assignee: Alice')
      expect(mentions[3]?.resolvedContent).toContain('Skill: reg-skill — From registry')
      expect(mentions[4]?.resolvedContent).toContain('Skill: throw-skill\n\nFallback skill body')

      // Mention error branches: unsafe paths, symlinks, missing files/cards/experts/skills/kb.
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: '/etc/passwd' }],
      })).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: '../outside.txt' }],
      })).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: 'link.txt' }],
      })).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: 'missing.md' }],
      })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: 'kb:lib-1' }],
      })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'expert', target: 'unknown-expert' }],
      })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'skill', target: 'missing-skill' }],
      })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })
      await expect(provider.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'skill', target: 'sym-skill' }],
      })).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })

      // Scoped grant guards when permissionPresets is absent vs invalid mode.
      await expect(provider.grantScopedPermission({
        scope: 'workspace',
        workspaceId: ws.id,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 1000,
      })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      await provider.revokeScopedPermission('grant-noop')

      // Missing workspace folder returns empty workspaceFiles cleanly.
      await rm(wsDir, { recursive: true, force: true })
      const missingOverview = await provider.getOverview(ws.id)
      expect(missingOverview.workspaceFiles).toEqual([])
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })

  it('covers optional service failures, kb mentions, model selection fallbacks, and scoped grant mode guard', async () => {
    const libraries = [
      { id: AskKnowledgeLibraryId('lib-empty'), displayName: 'Empty Lib', deleting: false },
      { id: AskKnowledgeLibraryId('lib-full'), displayName: 'Full Lib', documentCount: 2, deleting: false },
      { id: AskKnowledgeLibraryId('lib-del'), displayName: 'Deleting Lib', deleting: true },
    ]
    let listModelsMode: 'models' | 'throw' | 'empty' = 'models'
    let listProvidersEmpty = false

    const { ctx, provider } = await bootMinimalHost({
      beforeProvider: async (c) => {
        await c.plugin(SandboxPolicyService)
        c.provide('assistants', {
          listTeams: async () => { throw new Error('assistants down') },
        } as never)
        c.provide('skills', {
          list: async () => { throw new Error('skills down') },
          get: async () => undefined,
        } as never)
        c.provide('askKnowledge', {
          listLibraries: async () => libraries,
          listLibraryDocuments: async ({ libraryId }: { libraryId: AskKnowledgeLibraryId }) =>
            libraryId === AskKnowledgeLibraryId('lib-full') ? ['doc-1.md'] : [],
          prepareAppend: async ({ libraryId }: { libraryId: AskKnowledgeLibraryId }) => ({
            binding: { libraryId, displayName: 'Full Lib' },
            finalize: async () => { throw new Error('finalize boom') },
          }),
        } as never)
        c.provide('permissionPresets', {
          listScopedPermissions: () => [{
            grantId: 'g-task',
            scope: 'task',
            mode: 'workspace-write',
            capabilities: ['filesystem'],
            workspaceId: WorkspaceId('ws-x'),
            sessionId: SessionId('s-1'),
            grantedAt: 1,
            expiresAt: 9999,
          }],
          grantScopedPermission: async (req: { workspaceId: WorkspaceId; sessionId?: SessionId }) => ({
            grantId: 'g-task-2',
            scope: 'task',
            mode: 'workspace-write',
            capabilities: ['command'],
            workspaceId: req.workspaceId,
            ...req.sessionId === undefined ? {} : { sessionId: req.sessionId },
            grantedAt: 2,
            expiresAt: 9999,
          }),
          revokeScopedPermission: async () => {},
        } as never)
        c.provide('llm', {
          listProviders: () => listProvidersEmpty ? [] : [{ id: 'prov-1' }],
          listModels: async () => {
            if (listModelsMode === 'throw') throw new Error('models boom')
            if (listModelsMode === 'empty') return []
            return [{ id: 'model-1' }]
          },
        } as never)
      },
    })

    const wsDir = join(tempRoot, 'kb-ws')
    await mkdir(wsDir, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(wsDir, 'KB Project')
    const s1 = ctx.sessions.prepare(SessionId('s-1'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(s1)
    await ws.attachSession(s1.id)
    const sGrant = ctx.sessions.prepare(SessionId('sess-g'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(sGrant)
    await ws.attachSession(sGrant.id)

    // Optional service failure fallbacks & deleting library filtering.
    const libs = await provider.listAvailableLibraries()
    expect(libs.map(l => l.id)).toEqual(['lib-empty', 'lib-full'])
    expect(libs[1]?.documentCount).toBe(2)
    expect((await provider.listAvailableTeams()).length).toBeGreaterThanOrEqual(3)
    expect(await provider.listAvailableSkills(wsDir)).toEqual([])
    expect(provider.listScopedGrantsForWorkspace(ws.id)[0]?.sessionId).toBe('s-1')
    expect(provider.listScopedGrantsForWorkspace(WorkspaceId('ws-unregistered'))).toEqual([])

    // Reject non-confined mode, missing sessionId, delegated subagent, archived, and detached sessions on grantScopedPermission.
    await expect(provider.grantScopedPermission({
      scope: 'workspace',
      workspaceId: ws.id,
      mode: 'danger-full-access' as 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 1000,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(provider.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 1000,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    const subLive = ctx.sessions.prepare(SessionId('sess-sub-live'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sGrant.id, delegationDepth: 1 },
    })
    ctx.sessions.enter(subLive)
    await expect(provider.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: subLive.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 1000,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(provider.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: SessionId('sess-unattached'),
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 1000,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await ctx.workspaceRegistry.archiveSession(s1.id)
    expect(provider.listScopedGrantsForWorkspace(ws.id)).toEqual([])
    await expect(provider.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: s1.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 1000,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await ctx.workspaceRegistry.unarchiveSession(s1.id)
    const taskGrant = await provider.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: sGrant.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 1000,
    })
    expect(taskGrant.sessionId).toBe('sess-g')

    // @asset:kb:<id> mentions: empty library, non-empty library, missing library.
    const kbMentions = await provider.resolveMentions({
      workspaceId: ws.id,
      text: '@asset:kb:lib-empty @asset:kb:lib-full',
    })
    expect(kbMentions[0]?.resolvedContent).toContain('(empty)')
    expect(kbMentions[1]?.resolvedContent).toContain('- doc-1.md')
    await expect(provider.resolveMentions({
      workspaceId: ws.id,
      text: '@asset:kb:missing-lib',
    })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })

    // Model selection fallbacks through agents.create + no-agent-factory fallback to session-only mode.
    const createCalls: unknown[] = []
    let createAgentMode: 'no-factory' | 'followup-fail' = 'no-factory'
    ctx.provide('agents', {
      get: () => undefined,
      create: async (opts: { sessionId: SessionId; meta: { cwd: string } }) => {
        createCalls.push(opts)
        if (createAgentMode === 'no-factory') {
          throw new Error('no agent factory registered')
        }
        const session = ctx.sessions.prepare(opts.sessionId, { meta: opts.meta })
        ctx.sessions.enter(session)
        return {
          agent: { session, followup: () => { throw new Error('followup boom') } },
          dispose: async () => { throw new Error('dispose boom') },
        }
      },
    } as never)

    // 1. llm.listModels returns model-1; prompt === '' falls back to session-only creation.
    await writeFile(join(wsDir, 'note.md'), 'hello', 'utf8')
    const r1 = await provider.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'note.md' }],
    })
    expect(r1.createdSession).toBe(true)
    expect(r1.dispatched).toBe(false)

    // 2. llm.listModels throws -> falls back to { provider: 'prov-1', model: 'prov-1' }.
    listModelsMode = 'throw'
    await provider.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'note.md' }],
    })

    // 3. llm.listProviders empty -> selection undefined.
    listProvidersEmpty = true
    await provider.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'note.md' }],
    })
    expect(createCalls).toHaveLength(3)

    // Update bundle with standingTeamId, unknown skill, approved credential, and library
    // to exercise buildImmutableSessionBinding + rollback failure handling.
    await provider.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      knowledgeLibraryIds: ['lib-full'],
      standingTeamId: 'document',
      skillNames: ['nonexistent-skill'],
      credentialRefs: [{ kind: 'ref', identifier: 'API_KEY', confirmLocalUser: true }],
    })

    // Force recordProjectSession failure by spying on workspace.attachSession -> exercises detachSessionOnly rollback!
    const origAttach = ws.attachSession.bind(ws)
    vi.spyOn(ws, 'attachSession').mockRejectedValueOnce(new Error('attach failed'))
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'note.md' }],
    })).rejects.toThrow('attach failed')
    vi.spyOn(ws, 'attachSession').mockImplementation(origAttach)

    // Force failure AFTER attachSession + attachOrderedLibraries + agent handle
    // to exercise rollbackKnowledgeLeases catch, detachSession catch, and handle.dispose catch.
    createAgentMode = 'followup-fail'
    vi.spyOn(ws, 'detachSession').mockRejectedValueOnce(new Error('detach boom'))
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      prompt: 'Trigger compensation catch paths',
    })).rejects.toThrow('followup boom')
  })

  it('covers submitComposer existing-session validation, cold controller errors, unbound existing session, and async auto-bind + subagent inheritance', async () => {
    let resolveTeamGate: (() => void) | undefined
    let throwTeamOnce = false
    let listLibrariesImpl: () => Promise<unknown[]> = async () => []
    let attachHook: ((req: { readonly libraryId: string; readonly sessionId: SessionId }) => Promise<void>) | undefined
    const { ctx, provider } = await bootMinimalHost({
      beforeProvider: async (c) => {
        await c.plugin(SandboxPolicyService)
        c.provide('assistants', {
          listTeams: async () => {
            if (throwTeamOnce) {
              throwTeamOnce = false
              throw 'non-error-team-failure'
            }
            if (resolveTeamGate !== undefined) {
              await new Promise<void>((r) => {
                const prev = resolveTeamGate
                resolveTeamGate = () => {
                  prev?.()
                  r()
                }
              })
            }
            return []
          },
        } as never)
        c.provide('askKnowledge', {
          listLibraries: () => listLibrariesImpl(),
          libraryStatus: async (req: { readonly libraryId: AskKnowledgeLibraryId }) => {
            await attachHook?.({ libraryId: req.libraryId, sessionId: SessionId('standalone-archived-during-attach') })
            const found = (await listLibrariesImpl() as Array<{ id: string; displayName: string }>)
              .find(item => item.id === req.libraryId)
            return {
              library: {
                id: req.libraryId,
                displayName: found?.displayName ?? 'Fallback Lib',
                createdAt: '',
                lastUsedAt: '',
                missing: false,
                deleting: false,
              },
              pendingAuditCount: 0,
            }
          },
        } as never)
      },
    })

    const wsDir = join(tempRoot, 'composer-ws')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'spec.md'), 'Spec body', 'utf8')
    const ws = await ctx.workspaceRegistry.create(wsDir, 'Composer Project')

    // Empty prompt with no explicit mentions rejects.
    await expect(provider.submitComposer({ workspaceId: ws.id, prompt: '   ' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // New session with prompt when agents service is absent rejects.
    await expect(provider.submitComposer({ workspaceId: ws.id, prompt: 'No agents' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Existing non-live session when sessionController is absent rejects.
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: SessionId('cold-missing'),
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Live subagent-owned session rejected on submitComposer.
    const subSession = ctx.sessions.prepare(SessionId('live-sub'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: SessionId('p-missing') },
    })
    ctx.sessions.enter(subSession)
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: subSession.id,
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Live unbound session attached to workspace: prompt with no agent & no controller rejects;
    // explicitMention-only (prompt === '') binds it on the fly and exercises rollback on append failure!
    const manualSession = ctx.sessions.prepare(SessionId('manual-live'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(manualSession)
    await ws.attachSession(manualSession.id)
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: manualSession.id,
      prompt: 'needs agent',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Failure during existing-session append rolls back attached leases cleanly.
    const appendSpy = vi.spyOn(manualSession, 'append').mockImplementationOnce(() => {
      throw new Error('append failed')
    })
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: manualSession.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'spec.md' }],
    })).rejects.toThrow('append failed')
    appendSpy.mockRestore()

    // Succeed binding manualSession with prompt === '' and explicit mention -> covers title fallback + mentions append + dispatched:false.
    const boundManual = await provider.submitComposer({
      workspaceId: ws.id,
      sessionId: manualSession.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'spec.md' }],
    })
    expect(boundManual.createdSession).toBe(false)
    expect(boundManual.dispatched).toBe(false)
    expect(boundManual.resolvedMentions).toHaveLength(1)

    // Unseeded child announced under a bound parent when askKnowledge is mounted
    // without an askKnowledgeBindings projection falls back to parentBinding.knowledgeLibraries,
    // and standalone child auto-bind failure logs a warning without throwing.
    const fbParent = ctx.sessions.prepare(SessionId('fallback-kb-parent'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(fbParent)
    fbParent.append('project/session-bound', {
      workspaceId: ws.id,
      projectTitle: ws.title,
      bundleRevision: 0,
      instructions: '',
      knowledgeLibraries: [{ libraryId: 'lib-fallback', displayName: 'Fallback Lib' }],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 1,
    })
    const fbChild = ctx.sessions.prepare(SessionId('fallback-kb-child'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: fbParent.id, delegationDepth: 1 },
    })
    ctx.sessions.enter(fbChild)
    ctx.sessions.announce(fbChild)
    await provider.listProjectSessions({ workspaceId: ws.id })
    expect(
      ctx.sessionProjections.snapshot(fbChild, ['projectSessionBinding']).values.projectSessionBinding?.knowledgeLibraries,
    ).toEqual([{ libraryId: 'lib-fallback', displayName: 'Fallback Lib' }])

    const origAppendDurable3 = ctx.sessions.appendDurable.bind(ctx.sessions)
    ctx.sessions.appendDurable = async (target, entries) => {
      if (target.id === SessionId('fallback-kb-child-fail')) {
        throw new Error('standalone child appendDurable boom')
      }
      return origAppendDurable3(target, entries)
    }
    const fbChildFail = ctx.sessions.prepare(SessionId('fallback-kb-child-fail'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: fbParent.id, delegationDepth: 1 },
    })
    ctx.sessions.enter(fbChildFail)
    ctx.sessions.announce(fbChildFail)
    await provider.listProjectSessions({ workspaceId: ws.id })

    // Standalone root auto-bind failure (attachWorkspace === false) rolls back SQLite cleanly,
    // and archiving a session during askKnowledge.attach rolls back leases without binding.
    const rootFail = ctx.sessions.prepare(SessionId('standalone-root-durable-fail'), { meta: { cwd: wsDir } })
    ctx.sessions.appendDurable = async (target, entries) => {
      if (target.id === rootFail.id) {
        throw new Error('standalone root appendDurable boom')
      }
      return origAppendDurable3(target, entries)
    }
    ctx.sessions.enter(rootFail)
    ctx.sessions.announce(rootFail)
    await provider.listProjectSessions({ workspaceId: ws.id })
    ctx.sessions.appendDurable = origAppendDurable3
    expect(
      ctx.sessionProjections.snapshot(rootFail, ['projectSessionBinding']).values.projectSessionBinding,
    ).toBeNull()

    const wsDirMidAttach = join(tempRoot, 'composer-ws-mid-attach')
    await mkdir(wsDirMidAttach, { recursive: true })
    const wsMidAttach = await ctx.workspaceRegistry.create(wsDirMidAttach, 'Mid-Attach Project')
    await provider.updateBundle({
      workspaceId: wsMidAttach.id,
      expectedRevision: 0,
      knowledgeLibraryIds: ['lib-mid-attach'],
    })
    listLibrariesImpl = async () => [{ id: 'lib-mid-attach', displayName: 'Mid Attach Lib' }]
    const midAttachSession = ctx.sessions.prepare(SessionId('standalone-archived-during-attach'), {
      meta: { cwd: wsDirMidAttach },
    })
    attachHook = async (req) => {
      if (req.sessionId === midAttachSession.id) {
        await ctx.workspaceRegistry.archiveSession(midAttachSession.id)
      }
    }
    ctx.sessions.enter(midAttachSession)
    ctx.sessions.announce(midAttachSession)
    await provider.listProjectSessions({ workspaceId: wsMidAttach.id })
    attachHook = undefined
    listLibrariesImpl = async () => []
    expect(
      ctx.sessionProjections.snapshot(midAttachSession, ['projectSessionBinding']).values.projectSessionBinding,
    ).toBeNull()

    expect(
      ctx.sessionProjections.snapshot(fbChildFail, ['projectSessionBinding']).values.projectSessionBinding,
    ).toBeNull()

    // Cold sessionController error paths: inspect throws Error/non-Error,
    // identity mismatch, and resolveAgent returns { error }.
    let inspectImpl: (id: SessionId) => Promise<unknown> = async () => { throw new Error('disk missing') }
    let resolveAgentImpl: (id: SessionId) => Promise<unknown> = async () => ({ error: { message: 'cannot resume' } })
    ctx.provide('sessionController', {
      inspect: (id: SessionId) => inspectImpl(id),
      resolveAgent: (id: SessionId) => resolveAgentImpl(id),
    } as never)

    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: SessionId('cold-err'),
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'disk missing' })

    inspectImpl = async () => { throw 'raw-string-error' }
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: SessionId('cold-str'),
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    inspectImpl = async () => ({ meta: { id: SessionId('wrong-id'), cwd: wsDir }, events: [] })
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: SessionId('cold-mismatch'),
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const coldGoodId = SessionId('cold-resolve-fail')
    const coldTmp = ctx.sessions.prepare(coldGoodId, { meta: { cwd: wsDir } })
    const detachColdTmp = ctx.sessions.enter(coldTmp)
    await ws.attachSession(coldGoodId)
    detachColdTmp()
    inspectImpl = async () => ({ meta: { id: coldGoodId, cwd: wsDir }, events: [] })
    await expect(provider.submitComposer({
      workspaceId: ws.id,
      sessionId: coldGoodId,
      prompt: 'hi',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'cannot resume' })

    // Live session with no agent + controller.resolveAgent returning valid agent binds & dispatches!
    const liveNoAgent = ctx.sessions.prepare(SessionId('live-no-agent'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(liveNoAgent)
    await ws.attachSession(liveNoAgent.id)
    const followupSpy = vi.fn()
    resolveAgentImpl = async () => ({ agent: { session: liveNoAgent, followup: followupSpy } })
    const longPrompt = 'A'.repeat(70)
    const resumedLive = await provider.submitComposer({
      workspaceId: ws.id,
      sessionId: liveNoAgent.id,
      prompt: longPrompt,
    })
    expect(resumedLive.dispatched).toBe(true)
    expect(followupSpy).toHaveBeenCalledTimes(1)

    // System prompt with no agent, unbound session, and async pendingAutoBind + subagent inheritance!
    expect((await ctx.systemPrompt.assemble({})).sections.map(s => s.text).join('\n')).not.toContain('Project Workspace Context')
    const unboundPromptSess = ctx.sessions.prepare(SessionId('unbound-prompt'))
    expect((await ctx.systemPrompt.assemble({ agent: { session: unboundPromptSess } as never })).sections.map(s => s.text).join('\n')).not.toContain('Project Workspace Context')

    // Trigger scheduleOrdinarySessionBind with seeded, no-cwd, missing-cwd, unregistered cwd, and unbound/missing-parent subagents.
    const seededSess = ctx.sessions.prepare(SessionId('seeded-sess'), {
      seed: [{ type: 'turn/start', seq: 0 as never, time: 1, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
      meta: {
        version: SESSION_FORMAT_VERSION,
        id: SessionId('seeded-sess'),
        createdAt: 1,
        cwd: wsDir,
        isSeeded: true,
        delegationDepth: 0,
      },
    })
    ctx.sessions.enter(seededSess)
    ctx.sessions.announce(seededSess)
    expect(ctx.sessionProjections.snapshot(seededSess, ['projectSessionBinding']).values.projectSessionBinding).toBeNull()
    expect(ctx.sandboxPolicy.activeScopedGrants(seededSess)).toEqual([])
    ctx.sessions.enter(unboundPromptSess)
    ctx.sessions.announce(unboundPromptSess)
    const missingCwdSess = ctx.sessions.prepare(SessionId('missing-cwd-sess'), {
      meta: { cwd: join(tempRoot, 'nonexistent-cwd-dir') },
    })
    ctx.sessions.enter(missingCwdSess)
    ctx.sessions.announce(missingCwdSess)
    const outsideSess = ctx.sessions.prepare(SessionId('outside-sess'), { meta: { cwd: tempRoot } })
    ctx.sessions.enter(outsideSess)
    ctx.sessions.announce(outsideSess)
    // Subagent whose parent is missing from ctx.sessions -> early return.
    ctx.sessions.announce(subSession)
    // Subagent whose live parent is unbound with no pendingAutoBinds -> early return.
    const childOfOutside = ctx.sessions.prepare(SessionId('child-of-outside'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: outsideSess.id },
    })
    ctx.sessions.enter(childOfOutside)
    ctx.sessions.announce(childOfOutside)
    // Skill mention lookup when ctx.skills service is absent falls through cleanly to local .agents/skills.
    await expect(provider.resolveMentions({
      workspaceId: ws.id,
      text: '@skill:absent-when-no-registry',
    })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })

    // Configure bundle with instructions + standingTeamId + credentials so ordinary session triggers async auto-bind.
    await provider.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'Async inherited rule',
      standingTeamId: 'document',
      credentialRefs: [{ kind: 'ref', identifier: 'LOCAL_REF', confirmLocalUser: true }],
    })

    // Hold async auto-bind open via resolveTeamGate so we test:
    // 1. Subagent inheriting from parent's pendingAutoBinds
    // 2. Second subagent pre-bound before parent finishes
    // 3. system-prompt/assemble waiting on awaitPendingAutoBind and pushing the bundle section!
    resolveTeamGate = () => {}
    const parentSess = ctx.sessions.prepare(SessionId('async-parent'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(parentSess)
    ctx.sessions.announce(parentSess)
    // While parent auto-bind is in flight, sandboxPolicy resolves the pending workspace binding without falling back to path lookup.
    expect(ctx.sandboxPolicy.activeScopedGrants(parentSess)).toEqual([])
    // Duplicate event hits pendingAutoBinds early return.
    ctx.emit('session/created', parentSess)

    const childWaiting = ctx.sessions.prepare(SessionId('async-child-wait'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: parentSess.id },
    })
    ctx.sessions.enter(childWaiting)
    ctx.sessions.announce(childWaiting)

    const childPrebound = ctx.sessions.prepare(SessionId('async-child-prebound'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: parentSess.id },
    })
    ctx.sessions.enter(childPrebound)
    ctx.sessions.announce(childPrebound)
    // Pre-bind childPrebound before parent resolves so inheritTask sees existing binding!
    childPrebound.append('project/session-bound', {
      workspaceId: ws.id,
      projectTitle: ws.title,
      bundleRevision: 1,
      instructions: 'Prebound',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 1,
    })

    const assemblePromise = ctx.systemPrompt.assemble({ agent: { session: parentSess } as never })
    // Release gate so async parent bind completes and both subagents & systemPrompt settle.
    resolveTeamGate()
    resolveTeamGate = undefined
    const assembled = await assemblePromise
    expect(assembled.sections.map(s => s.text).join('\n')).toContain('Async inherited rule')
    // Wait a tick for childWaiting inheritTask.
    await new Promise(r => setTimeout(r, 20))
    expect(ctx.sessionProjections.snapshot(childWaiting, ['projectSessionBinding']).values.projectSessionBinding?.workspaceId).toBe(ws.id)
    // Re-emitting session/created on already-bound parent -> hits bindingOf !== null early return.
    ctx.emit('session/created', parentSess)

    // Test async auto-bind catching Error and non-Error via ctx.logger.warn,
    // plus child whose parent async bind fails, plus raced bind during await.
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const errSess = ctx.sessions.prepare(SessionId('async-err'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(errSess)
    listLibrariesImpl = async () => {
      await new Promise(r => setTimeout(r, 10))
      throw new Error('ak boom')
    }
    ctx.sessions.announce(errSess)
    const childOfErr = ctx.sessions.prepare(SessionId('child-of-err'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: errSess.id },
    })
    ctx.sessions.enter(childOfErr)
    ctx.sessions.announce(childOfErr)
    await new Promise(r => setTimeout(r, 35))
    expect(warnSpy).toHaveBeenCalled()
    expect(ctx.sessionProjections.snapshot(childOfErr, ['projectSessionBinding']).values.projectSessionBinding).toBeNull()

    listLibrariesImpl = async () => { throw 'raw-ak-boom' }
    const errSess2 = ctx.sessions.prepare(SessionId('async-err-2'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(errSess2)
    ctx.sessions.announce(errSess2)
    await new Promise(r => setTimeout(r, 20))

    // Raced bind during async buildImmutableSessionBinding skips duplicate append.
    listLibrariesImpl = async () => {
      await new Promise(r => setTimeout(r, 10))
      return []
    }
    const racedSess = ctx.sessions.prepare(SessionId('async-raced'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(racedSess)
    ctx.sessions.announce(racedSess)
    racedSess.append('project/session-bound', {
      workspaceId: ws.id,
      projectTitle: ws.title,
      bundleRevision: 1,
      instructions: 'Raced manual bind',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 1,
    })
    await new Promise(r => setTimeout(r, 30))
    listLibrariesImpl = async () => []

    // Submit composer when agents is present and llm + agentDefaultModel are absent -> selection is undefined.
    ctx.provide('agents', {
      get: () => undefined,
      create: async () => { throw new Error('no agent factory registered') },
    } as never)
    const noLlmRes = await provider.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'spec.md' }],
    })
    expect(noLlmRes.createdSession).toBe(true)

    // Also test sync ordinary session with approved credentials & without standingTeamId/skills/libraries.
    await provider.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 1,
      standingTeamId: null,
    })
    const syncCredSess = ctx.sessions.prepare(SessionId('sync-cred-sess'), { meta: { cwd: wsDir } })
    ctx.sessions.enter(syncCredSess)
    ctx.sessions.announce(syncCredSess)
    await provider.listProjectSessions({ workspaceId: ws.id })
    expect(ctx.sessionProjections.snapshot(syncCredSess, ['projectSessionBinding']).values.projectSessionBinding?.approvedCredentialRefs).toHaveLength(1)
  })

  it('exercises every DesktopProjectWorkspaceRemote endpoint and INTERNAL error mapping', async () => {
    const { ctx, provider } = await bootMinimalHost({
      beforeProvider: (c) => {
        c.provide('permissionPresets', {
          listScopedPermissions: () => [],
          grantScopedPermission: async (req: { workspaceId: WorkspaceId; sessionId?: SessionId }) => ({
            grantId: 'g-rem',
            scope: req.sessionId === undefined ? 'workspace' : 'task',
            mode: 'workspace-write',
            capabilities: ['filesystem'],
            workspaceId: req.workspaceId,
            ...req.sessionId === undefined ? {} : { sessionId: req.sessionId },
            grantedAt: 10,
            expiresAt: 1000,
          }),
          revokeScopedPermission: async () => {},
        } as never)
      },
    })
    const wsDir = join(tempRoot, 'remote-ws')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'f.md'), 'file', 'utf8')
    const ws = await ctx.workspaceRegistry.create(wsDir, 'Remote Project')
    const remote = ctx.desktopProjectWorkspace

    // confirmCredentialBinding & exportSnapshot
    const conf = await remote.confirmCredentialBinding({ workspaceId: ws.id, kind: 'ref', identifier: 'REM_KEY', label: 'Rem' })
    expect(conf.identifier).toBe('REM_KEY')
    const snap = await remote.exportSnapshot({ workspaceId: ws.id })
    expect(snap.workspaceId).toBe(ws.id)

    // createPlanCard (with linkedSessionId), updatePlanCard (with null, string, undefined), movePlanCard, deletePlanCard
    const c1 = await remote.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Card Remote',
      linkedSessionId: 'sess-r1',
    })
    const u1 = await remote.updatePlanCard({
      workspaceId: ws.id,
      cardId: c1.card.cardId,
      expectedRevision: c1.card.revision,
      linkedSessionId: null,
    })
    const u2 = await remote.updatePlanCard({
      workspaceId: ws.id,
      cardId: c1.card.cardId,
      expectedRevision: u1.card.revision,
      linkedSessionId: 'sess-r2',
    })
    const u3 = await remote.updatePlanCard({
      workspaceId: ws.id,
      cardId: c1.card.cardId,
      expectedRevision: u2.card.revision,
      title: 'Card Remote v3',
    })
    const m1 = await remote.movePlanCard({
      workspaceId: ws.id,
      cardId: c1.card.cardId,
      expectedRevision: u3.boardRevision,
      status: 'in_progress',
    })
    const d1 = await remote.deletePlanCard({
      workspaceId: ws.id,
      cardId: c1.card.cardId,
      expectedRevision: m1.boardRevision,
    })
    expect(d1.boardRevision).toBeGreaterThan(0)

    // submitComposer (new + existing sessionId) & grantScopedPermission (with sessionId)
    const s1 = await remote.submitComposer({
      workspaceId: ws.id,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'f.md' }],
    })
    const s2 = await remote.submitComposer({
      workspaceId: ws.id,
      sessionId: s1.sessionId,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'f.md' }],
    })
    expect(s2.sessionId).toBe(s1.sessionId)
    const gTask = await remote.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: ws.id,
      sessionId: s1.sessionId,
      ttlMs: 60_000,
    })
    expect(gTask.sessionId).toBe(s1.sessionId)

    // mapProjectError: ProjectWorkspaceError without revision details, plain Error, and non-Error thrown value.
    await expect(remote.getOverview({ workspaceId: 'missing-ws' })).rejects.toBeInstanceOf(RemoteError)
    vi.spyOn(provider, 'exportSnapshot').mockRejectedValueOnce(new Error('unexpected failure'))
    await expect(remote.exportSnapshot({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'desktopProjectWorkspace/failed',
      message: 'unexpected failure',
      details: { code: 'INTERNAL' },
    })
    vi.spyOn(provider, 'exportSnapshot').mockRejectedValueOnce('string-boom')
    await expect(remote.exportSnapshot({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'desktopProjectWorkspace/failed',
      message: 'string-boom',
      details: { code: 'INTERNAL' },
    })

    // P3-NEW-1b: mapProjectError forwards expectedDigest and externalDigest on ProjectWorkspaceError.
    vi.spyOn(provider, 'exportPlanMarkdown').mockRejectedValueOnce(
      new ProjectWorkspaceError('EXTERNAL_EDIT_CONFLICT', 'external edit conflict', {
        expectedDigest: 'sha256:expected',
        externalDigest: 'sha256:external',
      }),
    )
    await expect(remote.exportPlanMarkdown({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'desktopProjectWorkspace/failed',
      details: {
        code: 'EXTERNAL_EDIT_CONFLICT',
        expectedDigest: 'sha256:expected',
        externalDigest: 'sha256:external',
      },
    })

    // mapProjectError preserves RemoteError details (e.g. CLOUD_NOT_ENROLLED) and coded bridge errors.
    await expect(remote.getCloudProjectOverview({ projectCode: 'proj-alpha' })).rejects.toMatchObject({
      code: 'desktopProjectWorkspace/failed',
      details: { code: 'CLOUD_NOT_ENROLLED' },
    })
    vi.spyOn(provider, 'exportSnapshot').mockRejectedValueOnce(
      Object.assign(new Error('not authorized for proj-alpha'), { code: 'PROJECT_NOT_AUTHORIZED' }),
    )
    await expect(remote.exportSnapshot({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'desktopProjectWorkspace/failed',
      message: 'not authorized for proj-alpha',
      details: { code: 'PROJECT_NOT_AUTHORIZED' },
    })
  })

  it('mounts agentPresets directly when sessionController is absent and binds seeded subagent_fork children to their parent workspace', async () => {
    const mountedPresets: string[] = []
    let capturedMeta: Record<string, unknown> | undefined
    const { ctx, provider } = await bootMinimalHost({
      beforeProvider: (c) => {
        c.provide('agentPresets', {
          resolve: async () => ({ id: 'standard' }),
          mount: async (_agentCtx: Context, id?: string) => {
            mountedPresets.push(id ?? 'missing')
          },
        } as never)
        c.provide('agents', {
          get: () => undefined,
          create: async (opts: {
            sessionId: SessionId
            meta?: Record<string, unknown>
            setup?: (agentCtx: Context, agent: unknown) => Promise<void>
          }) => {
            capturedMeta = opts.meta
            const session = c.sessions.prepare(opts.sessionId, { meta: opts.meta as never })
            const detach = c.sessions.enter(session)
            c.sessions.announce(session)
            const agent = { id: session.id, session, followup: () => {} }
            await opts.setup?.(c, agent)
            return { agent, dispose: async () => { detach() } }
          },
        } as never)
      },
    })

    const wsDir = join(tempRoot, 'direct-preset-ws')
    await mkdir(wsDir, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(wsDir, 'Direct Preset Project')

    // 1. Direct agents + agentPresets fallback without sessionController sets agentPreset and calls mount().
    const created = await provider.submitComposer({
      workspaceId: ws.id,
      prompt: 'Run with direct preset mount',
    })
    expect(created.createdSession).toBe(true)
    expect(capturedMeta?.agentPreset).toBe('standard')
    expect(mountedPresets).toEqual(['standard'])

    // 2. P3-NEW-1c: A seeded subagent_fork child (isSeeded === true + parentSession !== undefined)
    // still inherits its parent's exact project/session-bound projection.
    const parentSession = ctx.sessions.get(created.sessionId)
    expect(parentSession).toBeDefined()
    const forkedChild = ctx.sessions.prepare(SessionId('seeded-subagent-fork'), {
      seed: [{ type: 'turn/start', seq: 0 as never, time: 1, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
      meta: {
        version: SESSION_FORMAT_VERSION,
        id: SessionId('seeded-subagent-fork'),
        createdAt: 2,
        cwd: wsDir,
        isSeeded: true,
        origin: 'subagent',
        parentSession: created.sessionId,
        delegationDepth: 1,
      },
    })
    ctx.sessions.enter(forkedChild)
    ctx.sessions.announce(forkedChild)
    const childBinding = ctx.sessionProjections.snapshot(
      forkedChild,
      ['projectSessionBinding'],
    ).values.projectSessionBinding
    expect(childBinding?.workspaceId).toBe(ws.id)

    // 3. Standalone session/created skips archived sessions; auto-bind skips
    // committing when its workspace is deleted mid-flush; listProjectSessions
    // awaits pending auto-binds matching the requested workspace only.
    const wsDir2 = join(tempRoot, 'direct-preset-ws-2')
    await mkdir(wsDir2, { recursive: true })
    const ws2 = await ctx.workspaceRegistry.create(wsDir2, 'Second Direct Project')
    const archivedSeed = ctx.sessions.prepare(SessionId('archived-standalone'), { meta: { cwd: wsDir } })
    const detachArch = ctx.sessions.enter(archivedSeed)
    await ctx.workspaceRegistry.archiveSession(archivedSeed.id)
    detachArch()
    const reenteredArch = ctx.sessions.prepare(archivedSeed.id, { meta: { cwd: wsDir } })
    ctx.sessions.enter(reenteredArch)
    ctx.sessions.announce(reenteredArch)
    expect(ctx.sessionProjections.snapshot(reenteredArch, ['projectSessionBinding']).values.projectSessionBinding).toBeNull()

    let resolveFlushStarted!: () => void
    const flushStarted = new Promise<void>((resolve) => { resolveFlushStarted = resolve })
    let resolveReleaseFlush!: () => void
    const releaseFlush = new Promise<void>((resolve) => { resolveReleaseFlush = resolve })
    const deletedDuringBindId = SessionId('deleted-ws-during-bind')
    const offHold = ctx.on('session/flush', async (s) => {
      if (s.id === deletedDuringBindId) {
        resolveFlushStarted()
        await releaseFlush
      }
    })
    const dyingSess = ctx.sessions.prepare(deletedDuringBindId, { meta: { cwd: wsDir2 } })
    ctx.sessions.enter(dyingSess)
    ctx.sessions.announce(dyingSess)
    await flushStarted
    // Querying unrelated ws does not block on ws2's pending auto-bind.
    expect(await provider.listProjectSessions({ workspaceId: ws.id })).toEqual([
      expect.objectContaining({ sessionId: created.sessionId }),
    ])
    // Querying ws2 awaits its pending auto-bind; deleting ws2 mid-flush prevents commit!
    const listWs2Promise = provider.listProjectSessions({ workspaceId: ws2.id })
    await ctx.workspaceRegistry.delete(ws2.id)
    resolveReleaseFlush()
    offHold()
    await expect(listWs2Promise).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })

    // Deleting a workspace while appendDurable is in-flight prevents commitRegisteredSession from recording it.
    const wsDir3 = join(tempRoot, 'direct-preset-ws-3')
    await mkdir(wsDir3, { recursive: true })
    const ws3 = await ctx.workspaceRegistry.create(wsDir3, 'Third Direct Project')
    const deletedDuringCommitId = SessionId('deleted-ws-during-commit')
    const origAppendDurable5 = ctx.sessions.appendDurable.bind(ctx.sessions)
    ctx.sessions.appendDurable = async (target, entries) => {
      const committed = await origAppendDurable5(target, entries)
      if (target.id === deletedDuringCommitId) {
        await ctx.workspaceRegistry.delete(ws3.id)
      }
      return committed
    }
    const dyingCommitSess = ctx.sessions.prepare(deletedDuringCommitId, { meta: { cwd: wsDir3 } })
    ctx.sessions.enter(dyingCommitSess)
    ctx.sessions.announce(dyingCommitSess)
    await expect(provider.listProjectSessions({ workspaceId: ws3.id })).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    ctx.sessions.appendDurable = origAppendDurable5

    // A seeded child announced while its parent's auto-bind is still flushing waits for
    // the parent bind to settle and commits inherited project/session-bound durably.
    let resolveParentPending!: () => void
    const parentPendingStarted = new Promise<void>((resolve) => { resolveParentPending = resolve })
    let releaseParentPending!: () => void
    const parentPendingGate = new Promise<void>((resolve) => { releaseParentPending = resolve })
    const slowParentId = SessionId('slow-parent-for-seeded-child')
    const offSlowParent = ctx.on('session/flush', async (s) => {
      if (s.id === slowParentId) {
        resolveParentPending()
        await parentPendingGate
      }
    })
    const slowParent = ctx.sessions.prepare(slowParentId, { meta: { cwd: wsDir } })
    ctx.sessions.enter(slowParent)
    ctx.sessions.announce(slowParent)
    await parentPendingStarted
    const seededWaitingChild = ctx.sessions.prepare(SessionId('seeded-child-awaiting-parent'), {
      seed: [{ type: 'turn/start', seq: 0 as never, time: 1, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
      meta: {
        version: SESSION_FORMAT_VERSION,
        id: SessionId('seeded-child-awaiting-parent'),
        createdAt: 3,
        cwd: wsDir,
        isSeeded: true,
        parentSession: slowParentId,
      },
    })
    ctx.sessions.enter(seededWaitingChild)
    ctx.sessions.announce(seededWaitingChild)
    releaseParentPending()
    offSlowParent()
    await provider.listProjectSessions({ workspaceId: ws.id })
    expect(
      ctx.sessionProjections.snapshot(seededWaitingChild, ['projectSessionBinding']).values.projectSessionBinding?.workspaceId,
    ).toBe(ws.id)
  })

  it('covers adopted session inspection edge cases (cold read fallbacks, title folding, live/cold foreign bindings, deleted workspace dir, and delegated fork lineage)', async () => {
    const wsDir = join(tempRoot, 'adopted-edge-ws')
    const otherDir = join(tempRoot, 'adopted-edge-other')
    await mkdir(wsDir, { recursive: true })
    await mkdir(otherDir, { recursive: true })

    // 1. Live & cold edge cases with sessionPersistence mocked for open/close errors,
    // foreign bindings, delegated subagent headers, title folding, and equal createdAt sort tie-breaker.
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPromptService)
    const wsId = WorkspaceId('ws-adopted-edges')
    const foreignWsId = WorkspaceId('ws-foreign-adopted')
    const memberIds: SessionId[] = []
    const archivedIds: SessionId[] = []
    ctx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => id === wsId
        ? {
          id: wsId,
          title: 'Edge Project',
          path: wsDir,
          sessionIds: memberIds,
          attachSession: async (sid: SessionId) => { if (!memberIds.includes(sid)) memberIds.push(sid) },
          detachSession: async (sid: SessionId) => {
            const idx = memberIds.indexOf(sid)
            if (idx >= 0) memberIds.splice(idx, 1)
          },
        }
        : undefined,
      list: () => [{
        id: wsId,
        title: 'Edge Project',
        path: wsDir,
        sessionIds: memberIds,
        attachSession: async (sid: SessionId) => { if (!memberIds.includes(sid)) memberIds.push(sid) },
        detachSession: async (sid: SessionId) => {
          const idx = memberIds.indexOf(sid)
          if (idx >= 0) memberIds.splice(idx, 1)
        },
      }],
      archivedSessionIds: archivedIds,
    } as never)

    const coldMatchingBoundId = SessionId('cold-matching-bound')
    const coldForeignBoundId = SessionId('cold-foreign-bound')
    const coldDelegatedId = SessionId('cold-delegated')
    const coldWrongCwdId = SessionId('cold-wrong-cwd')
    const coldOpenFailId = SessionId('cold-open-fail')
    const coldCloseFailId = SessionId('cold-close-fail')
    const coldTieA = SessionId('cold-tie-a')
    const coldTieB = SessionId('cold-tie-b')
    const coldInvalidPayloadId = SessionId('cold-invalid-payload')

    ctx.provide('sessionPersistence', {
      open: async (id: SessionId) => {
        if (id === coldOpenFailId) throw new Error('READ_FAIL')
        if (id === coldDelegatedId) {
          return {
            header: { id, cwd: wsDir, origin: 'subagent', createdAt: 100 },
            read: async () => ({ events: [] }),
            close: async () => {},
          }
        }
        if (id === coldWrongCwdId) {
          return {
            header: { id, cwd: otherDir, createdAt: 100 },
            read: async () => ({ events: [] }),
            close: async () => {},
          }
        }
        if (id === coldMatchingBoundId) {
          return {
            header: { id, cwd: wsDir, createdAt: 100 },
            read: async () => ({
              events: [
                {
                  type: 'project/session-bound',
                  seq: 0,
                  time: 100,
                  data: {
                    workspaceId: wsId,
                    projectTitle: 'Edge Project',
                    isPrivate: false,
                    bundleRevision: 3,
                    boundAt: 500,
                  },
                },
              ],
            }),
            close: async () => {},
          }
        }
        if (id === coldForeignBoundId) {
          return {
            header: { id, cwd: wsDir, createdAt: 100 },
            read: async () => ({
              events: [
                {
                  type: 'project/session-bound',
                  seq: 0,
                  time: 100,
                  data: {
                    workspaceId: foreignWsId,
                    projectTitle: 'Foreign Project',
                    isPrivate: true,
                    bundleRevision: 1,
                    boundAt: 500,
                  },
                },
              ],
            }),
            close: async () => {},
          }
        }
        if (id === coldCloseFailId) {
          return {
            header: { id, cwd: wsDir, createdAt: 200 },
            read: async () => ({
              events: [
                { type: 'session/title', seq: 0, time: 200, data: { title: 'Duplicate Title' } },
                { type: 'session/title', seq: 1, time: 201, data: { title: 'Duplicate Title' } },
                { type: 'session/title', seq: 2, time: { bad: true } },
              ],
            }),
            close: async () => { throw new Error('CLOSE_FAIL') },
          }
        }
        if (id === coldInvalidPayloadId) {
          return {
            header: { id, cwd: wsDir, createdAt: 150 },
            read: async () => ({
              events: [
                {
                  type: 'user/message',
                  seq: 0,
                  time: 150,
                  data: {
                    role: 'user',
                    id: 'u1',
                    source: { kind: 'user' },
                    content: [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/a.png' } }, { type: 'text', text: '   ' }],
                  },
                },
                {
                  type: 'project/session-bound',
                  seq: 1,
                  time: 151,
                  data: { workspaceId: '' },
                },
              ],
            }),
            close: async () => {},
          }
        }
        return {
          header: { id, cwd: wsDir, createdAt: 300 },
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    } as never)

    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(tempRoot, 'adopted-edge-projects') })
    const provider = ctx.projectWorkspaces

    // Live sessions: delegated, wrong cwd, foreign binding, and matching binding.
    const liveDelegated = ctx.sessions.prepare(SessionId('live-delegated'), {
      meta: { id: SessionId('live-delegated'), cwd: wsDir, origin: 'subagent', createdAt: 10 },
    })
    ctx.sessions.enter(liveDelegated)
    const liveWrongCwd = ctx.sessions.prepare(SessionId('live-wrong-cwd'), {
      meta: { id: SessionId('live-wrong-cwd'), cwd: otherDir, createdAt: 11 },
    })
    ctx.sessions.enter(liveWrongCwd)
    const liveForeignBound = ctx.sessions.prepare(SessionId('live-foreign-bound'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 12,
        data: {
          workspaceId: foreignWsId,
          projectTitle: 'Foreign',
          bundleRevision: 1,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 12,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-foreign-bound'), cwd: wsDir, isSeeded: true, createdAt: 12 },
    })
    ctx.sessions.enter(liveForeignBound)
    const liveMatchingBound = ctx.sessions.prepare(SessionId('live-matching-bound'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 13,
        data: {
          workspaceId: wsId,
          projectTitle: 'Edge Project',
          bundleRevision: 2,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 400,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-matching-bound'), cwd: wsDir, isSeeded: true, createdAt: 13 },
    })
    ctx.sessions.enter(liveMatchingBound)
    liveMatchingBound.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Unflushed live prompt title' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    memberIds.push(
      liveDelegated.id,
      liveWrongCwd.id,
      liveForeignBound.id,
      liveMatchingBound.id,
      coldMatchingBoundId,
      coldForeignBoundId,
      coldDelegatedId,
      coldWrongCwdId,
      coldOpenFailId,
      coldCloseFailId,
      coldTieB,
      coldTieA,
      coldInvalidPayloadId,
    )

    const listed = await provider.listProjectSessions({ workspaceId: wsId })
    expect(listed.map(item => item.sessionId)).toEqual([
      coldMatchingBoundId,
      liveMatchingBound.id,
      coldTieA,
      coldTieB,
      coldCloseFailId,
      coldInvalidPayloadId,
    ])
    expect(listed.find(item => item.sessionId === coldMatchingBoundId)?.bundleRevision).toBe(3)
    expect(listed.find(item => item.sessionId === liveMatchingBound.id)?.bundleRevision).toBe(2)
    expect(listed.find(item => item.sessionId === liveMatchingBound.id)?.title).toBe('Unflushed live prompt title')
    expect(listed.find(item => item.sessionId === coldCloseFailId)?.title).toBe('Duplicate Title')
    expect(listed.find(item => item.sessionId === coldInvalidPayloadId)?.title).toBe('Edge Project')

    // Delegated subagent chain + cycle protection during seeded user fork on agent/created.
    const rootOwner = ctx.sessions.prepare(SessionId('fork-chain-root'), {
      meta: { id: SessionId('fork-chain-root'), cwd: wsDir, createdAt: 1 },
    })
    ctx.sessions.enter(rootOwner)
    memberIds.push(rootOwner.id)
    const middleSub = ctx.sessions.prepare(SessionId('fork-chain-sub'), {
      meta: { id: SessionId('fork-chain-sub'), cwd: wsDir, origin: 'subagent', parentSession: rootOwner.id, createdAt: 2 },
    })
    ctx.sessions.enter(middleSub)
    const forkFromSub = ctx.sessions.prepare(SessionId('fork-from-sub'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 3,
        data: {
          workspaceId: wsId,
          projectTitle: 'Edge Project',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 3,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-from-sub'), cwd: wsDir, isSeeded: true, parentSession: middleSub.id, createdAt: 3 },
    })
    ctx.sessions.enter(forkFromSub)
    await ctx.serial('agent/created', { agent: { session: forkFromSub } as never, source: 'startup' })
    expect((await provider.listProjectSessions({ workspaceId: wsId })).some(s => s.sessionId === forkFromSub.id)).toBe(false)
    memberIds.push(forkFromSub.id)
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsId,
      operation: 'put',
      value: { path: wsDir, title: 'Edge Project', sessionIds: [...memberIds] },
    })
    expect((await provider.listProjectSessions({ workspaceId: wsId })).some(s => s.sessionId === forkFromSub.id)).toBe(true)

    // Already-attached seeded fork during agent/created records synchronously.
    const preAttachedFork = ctx.sessions.prepare(SessionId('fork-pre-attached'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 4,
        data: {
          workspaceId: wsId,
          projectTitle: 'Edge Project',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 4,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-pre-attached'), cwd: wsDir, isSeeded: true, parentSession: rootOwner.id, createdAt: 4 },
    })
    ctx.sessions.enter(preAttachedFork)
    memberIds.push(preAttachedFork.id)
    await ctx.serial('agent/created', { agent: { session: preAttachedFork } as never, source: 'startup' })
    expect((await provider.listProjectSessions({ workspaceId: wsId })).some(s => s.sessionId === preAttachedFork.id)).toBe(true)

    const cyclicSub = ctx.sessions.prepare(SessionId('fork-cycle-sub'), {
      meta: { id: SessionId('fork-cycle-sub'), cwd: wsDir, origin: 'subagent', parentSession: SessionId('fork-cycle-sub'), createdAt: 4 },
    })
    ctx.sessions.enter(cyclicSub)
    const forkFromCycle = ctx.sessions.prepare(SessionId('fork-from-cycle'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 5,
        data: {
          workspaceId: wsId,
          projectTitle: 'Edge Project',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 5,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-from-cycle'), cwd: wsDir, isSeeded: true, parentSession: cyclicSub.id, createdAt: 5 },
    })
    ctx.sessions.enter(forkFromCycle)
    await ctx.serial('agent/created', { agent: { session: forkFromCycle } as never, source: 'startup' })

    // Seeded session inheriting project/session-bound without parentSession (e.g., compacted/imported root).
    const seededNoParent = ctx.sessions.prepare(SessionId('seeded-no-parent'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 6,
        data: {
          workspaceId: wsId,
          projectTitle: 'Edge Project',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 6,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('seeded-no-parent'), cwd: wsDir, isSeeded: true, createdAt: 6 },
    })
    ctx.sessions.enter(seededNoParent)
    await ctx.serial('agent/created', { agent: { session: seededNoParent } as never, source: 'startup' })

    // Deleting a workspace while appendDurable is in-flight during an attached agent/created triggers
    // tryRollbackProjectSession's deleted-workspace guard cleanly without writing back to SQLite.
    let workspacePresent = true
    const origGet = ctx.workspaceRegistry.get.bind(ctx.workspaceRegistry)
    ctx.workspaceRegistry.get = (id: WorkspaceId) => (workspacePresent ? origGet(id) : undefined)
    const origAppendForRollback = ctx.sessions.appendDurable.bind(ctx.sessions)
    const deletedDuringAgentCreate = ctx.sessions.prepare(SessionId('deleted-ws-agent-rollback'), {
      meta: { id: SessionId('deleted-ws-agent-rollback'), cwd: wsDir, createdAt: 7 },
    })
    ctx.sessions.enter(deletedDuringAgentCreate)
    ctx.sessions.appendDurable = async (target, entries) => {
      const committed = await origAppendForRollback(target, entries)
      if (target.id === deletedDuringAgentCreate.id) {
        workspacePresent = false
      }
      return committed
    }
    await ctx.serial('agent/created', { agent: { session: deletedDuringAgentCreate } as never, source: 'startup' })
    ctx.sessions.appendDurable = origAppendForRollback
    workspacePresent = true
    ctx.workspaceRegistry.get = origGet

    // Deleted workspace directory on disk -> collectAdoptedSessions returns [], leaving only SQLite-recorded bound sessions.
    await rm(wsDir, { recursive: true, force: true })
    expect((await provider.listProjectSessions({ workspaceId: wsId })).map(s => s.sessionId).sort()).toEqual([
      coldMatchingBoundId,
      liveMatchingBound.id,
      forkFromSub.id,
      preAttachedFork.id,
    ].sort())

    // 2. Fallback to sessionController.inspect when sessionPersistence is unmounted,
    // and clean empty result when neither is mounted.
    const wsDir2 = join(tempRoot, 'adopted-inspect-fallback')
    await mkdir(wsDir2, { recursive: true })
    for (const mountController of [true, false] as const) {
      const ctx2 = new Context()
      contexts.push(ctx2)
      await ctx2.plugin(SessionStore)
      await ctx2.plugin(SessionProjectionRegistry)
      await ctx2.plugin(SystemPromptService)
      const ws2Id = WorkspaceId(`ws-fallback-${String(mountController)}`)
      const okId = SessionId(`inspect-ok-${String(mountController)}`)
      const failId = SessionId(`inspect-fail-${String(mountController)}`)
      ctx2.provide('workspaceRegistry', {
        get: (id: WorkspaceId) => id === ws2Id
          ? { id: ws2Id, title: 'Fallback Project', path: wsDir2, sessionIds: [okId, failId] }
          : undefined,
        list: () => [{ id: ws2Id, title: 'Fallback Project', path: wsDir2, sessionIds: [okId, failId] }],
        archivedSessionIds: [],
      } as never)
      if (mountController) {
        ctx2.provide('sessionController', {
          inspect: async (id: SessionId) => {
            if (id === failId) throw new Error('INSPECT_FAIL')
            return { meta: { id, cwd: wsDir2, createdAt: 99 }, events: [] }
          },
        } as never)
      }
      await ctx2.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(tempRoot, `fallback-projects-${String(mountController)}`) })
      if (!mountController) {
        // Live blank session when neither sessionPersistence nor sessionController is mounted
        // falls back cleanly to the workspace title through the empty live title projection.
        const liveNoPersist = ctx2.sessions.prepare(okId, {
          meta: { id: okId, cwd: wsDir2, createdAt: 100 },
        })
        ctx2.sessions.enter(liveNoPersist)
      }
      const sessions = await ctx2.projectWorkspaces.listProjectSessions({ workspaceId: ws2Id })
      if (mountController) {
        expect(sessions).toEqual([expect.objectContaining({ sessionId: okId, bundleRevision: null, isPrivate: true })])
      } else {
        expect(sessions).toEqual([expect.objectContaining({ sessionId: okId, title: 'Fallback Project', bundleRevision: null, isPrivate: true })])
      }
    }
  })

  it('covers domain/changed guards, staged recovery disposal & missing cold logs, and duplicate library staging', { timeout: 15_000 }, async () => {
    const wsDirA = join(tempRoot, 'edge-domain-a')
    const wsDirB = join(tempRoot, 'edge-domain-b')
    const missingDir = join(tempRoot, 'edge-domain-missing')
    const projectsRoot = join(tempRoot, 'edge-domain-projects')
    await mkdir(wsDirA, { recursive: true })
    await mkdir(wsDirB, { recursive: true })

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPromptService)

    const wsAId = WorkspaceId('ws-domain-a')
    const wsBId = WorkspaceId('ws-domain-b')
    const wsMissingId = WorkspaceId('ws-domain-missing')
    const membersA: SessionId[] = []
    const membersB: SessionId[] = []
    const membersMissing: SessionId[] = []
    const archivedIds: SessionId[] = []

    const makeWs = (id: WorkspaceId, title: string, path: string, ids: SessionId[]) => ({
      id,
      title,
      path,
      sessionIds: ids,
      attachSession: async (sid: SessionId) => {
        if (!ids.includes(sid)) ids.push(sid)
      },
      detachSession: async (sid: SessionId) => {
        const idx = ids.indexOf(sid)
        if (idx >= 0) ids.splice(idx, 1)
      },
    })
    const wsA = makeWs(wsAId, 'Domain A', wsDirA, membersA)
    const wsB = makeWs(wsBId, 'Domain B', wsDirB, membersB)
    const wsMissing = makeWs(wsMissingId, 'Domain Missing', missingDir, membersMissing)

    ctx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => id === wsAId ? wsA : id === wsBId ? wsB : id === wsMissingId ? wsMissing : undefined,
      list: () => [wsA, wsB, wsMissing],
      archivedSessionIds: archivedIds,
    } as never)

    let releaseInspect!: () => void
    const inspectGate = new Promise<void>((resolve) => {
      releaseInspect = resolve
    })
    let markDisposeInspectEntered!: () => void
    const disposeInspectEntered = new Promise<void>((resolve) => {
      markDisposeInspectEntered = resolve
    })
    let releaseDisposeInspect!: () => void
    const disposeInspectGate = new Promise<void>((resolve) => {
      releaseDisposeInspect = resolve
    })
    let inspectedOnce = false
    const coldSlowId = SessionId('cold-slow-attach-1')
    const coldMissingId = SessionId('cold-missing-staged-1')
    const coldForeignStagedId = SessionId('cold-foreign-staged-1')
    const coldDisposeId = SessionId('cold-dispose-staged-1')

    ctx.provide('sessionController', {
      inspect: async (id: SessionId) => {
        if (id === coldSlowId) {
          inspectedOnce = true
          await inspectGate
          return { meta: { id, cwd: wsDirA, createdAt: 10 }, events: [] }
        }
        if (id === coldForeignStagedId) {
          return {
            meta: { id, cwd: wsDirB, createdAt: 11 },
            events: [{
              type: 'project/session-bound',
              seq: 0 as never,
              time: 11,
              data: { workspaceId: wsAId, isPrivate: true, bundleRevision: 0, boundAt: 11 },
            }],
          }
        }
        if (id === coldDisposeId) {
          markDisposeInspectEntered()
          await disposeInspectGate
          return { meta: { id, cwd: wsDirB, createdAt: 11 }, events: [] }
        }
        throw new RemoteError('session/not-found', `session "${id}" not found`, { sessionId: id })
      },
    } as never)

    const preparedIds: string[] = []
    ctx.provide('askKnowledge', {
      listLibraries: async () => [{ id: AskKnowledgeLibraryId('dup-lib-1'), displayName: 'Dup Library' }],
      prepareAppend: async ({ libraryId }: { libraryId: AskKnowledgeLibraryId }) => {
        preparedIds.push(libraryId)
        return {
          binding: { libraryId, displayName: 'Dup Library' },
          finalize: async () => {},
        }
      },
    } as never)

    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot })
    const provider = ctx.projectWorkspaces

    // Initialize wsA & wsB SQLite files.
    await provider.getBundle(wsAId)
    await provider.getBundle(wsBId)

    // 1. Malformed value and unknown workspace in domain/changed are ignored cleanly.
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { invalid: true },
    })
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: 'ws-unknown-999',
      operation: 'put',
      value: { title: 'Unknown', path: wsDirA, sessionIds: [] },
    })

    // 2. Archived pendingPostAttachFork is dropped cleanly on domain/changed,
    // and SQLite lock error in tryRecordAttachedSession leaves fork pending without throwing.
    const forkArchived = ctx.sessions.prepare(SessionId('fork-archived-before-attach'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 2,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Domain A',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 2,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-archived-before-attach'), cwd: wsDirA, isSeeded: true, createdAt: 2 },
    })
    ctx.sessions.enter(forkArchived)
    await ctx.serial('agent/created', { agent: { session: forkArchived } as never, source: 'startup' })
    archivedIds.push(forkArchived.id)
    membersA.push(forkArchived.id)
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { title: 'Domain A', path: wsDirA, sessionIds: [...membersA] },
    })

    const forkLocked = ctx.sessions.prepare(SessionId('fork-locked-attach'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 3,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Domain A',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: false,
          boundAt: 3,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-locked-attach'), cwd: wsDirA, isSeeded: true, createdAt: 3 },
    })
    ctx.sessions.enter(forkLocked)
    await ctx.serial('agent/created', { agent: { session: forkLocked } as never, source: 'startup' })
    const dbAPath = join(projectsRoot, `${wsAId}.sqlite`)
    const lockDbA = new DatabaseSync(dbAPath)
    lockDbA.exec('BEGIN IMMEDIATE')
    try {
      membersA.push(forkLocked.id)
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        key: wsAId,
        operation: 'put',
        value: { title: 'Domain A', path: wsDirA, sessionIds: [...membersA] },
      })
    } finally {
      lockDbA.exec('ROLLBACK')
      lockDbA.close()
    }
    // Retry domain/changed after lock releases -> records successfully!
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { title: 'Domain A', path: wsDirA, sessionIds: [...membersA] },
    })
    expect((await provider.listProjectSessions({ workspaceId: wsAId, audience: 'shared' })).some(
      s => s.sessionId === forkLocked.id,
    )).toBe(true)

    // 3. Duplicate cold post-attach registration, missing workspace path on cold attach,
    // and cross-workspace awaitPendingPostAttachRegistrations skipping wsA while checking wsB.
    membersMissing.push(SessionId('cold-missing-dir-1'))
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsMissingId,
      operation: 'put',
      value: { title: 'Domain Missing', path: missingDir, sessionIds: [...membersMissing] },
    })
    membersA.push(coldSlowId)
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { title: 'Domain A', path: wsDirA, sessionIds: [...membersA] },
    })
    // Detach + re-attach while coldSlowId is still pending hits pendingPostAttachRegistrations.has(sessionId).
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { title: 'Domain A', path: wsDirA, sessionIds: membersA.filter(id => id !== coldSlowId) },
    })
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsAId,
      operation: 'put',
      value: { title: 'Domain A', path: wsDirA, sessionIds: [...membersA] },
    })
    expect(inspectedOnce).toBe(true)
    // Calling listProjectSessions on wsB skips wsA's pending registration and resolves immediately!
    expect(await provider.listProjectSessions({ workspaceId: wsBId })).toEqual([])

    // 4. Duplicate libraryId in raw SQLite knowledge_library_ids_json is deduplicated in stageOrderedLibraries.
    const dupDb = new DatabaseSync(dbAPath)
    try {
      dupDb.exec('UPDATE project_bundle SET knowledge_library_ids_json = \'["dup-lib-1","dup-lib-1"]\' WHERE workspace_id = \'ws-domain-a\'')
    } finally {
      dupDb.close()
    }
    const submittedDup = await provider.submitComposer({
      workspaceId: wsAId,
      prompt: '',
      explicitMentions: [],
      title: 'Ignored',
    }).catch(() => undefined)
    expect(submittedDup).toBeUndefined()
    const dupSession = ctx.sessions.prepare(SessionId('dup-lib-session'), {
      meta: { id: SessionId('dup-lib-session'), cwd: wsDirA, createdAt: 20 },
    })
    ctx.sessions.enter(dupSession)
    await ctx.serial('agent/created', { agent: { session: dupSession } as never, source: 'startup' })
    expect(preparedIds).toEqual(['dup-lib-1'])

    // 5. Staged recovery on a missing cold session, foreign-bound cold session, and live committed session.
    const liveStagedCommitted = ctx.sessions.prepare(SessionId('live-staged-committed-1'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 21,
        data: {
          workspaceId: wsBId,
          projectTitle: 'Domain B',
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 21,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-staged-committed-1'), cwd: wsDirB, isSeeded: true, createdAt: 21 },
    })
    ctx.sessions.enter(liveStagedCommitted)
    membersB.push(liveStagedCommitted.id)
    const liveStagedUnbound = ctx.sessions.prepare(SessionId('live-staged-unbound-1'), {
      meta: { id: SessionId('live-staged-unbound-1'), cwd: wsDirB, createdAt: 21 },
    })
    ctx.sessions.enter(liveStagedUnbound)
    const dbBPath = join(projectsRoot, `${wsBId}.sqlite`)
    const stagedDbB = new DatabaseSync(dbBPath)
    try {
      stagedDbB.prepare(`
        INSERT INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(coldMissingId, wsBId, 'Missing Cold Session', 1, 0, 21, 0)
      stagedDbB.prepare(`
        INSERT INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(coldForeignStagedId, wsBId, 'Foreign Workspace Bound', 1, 0, 21, 0)
      stagedDbB.prepare(`
        INSERT INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(liveStagedCommitted.id, wsBId, 'Live Staged Committed', 1, 0, 21, 0)
      stagedDbB.prepare(`
        INSERT INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(liveStagedUnbound.id, wsBId, 'Live Staged Unbound', 1, 0, 21, 0)
    } finally {
      stagedDbB.close()
    }
    expect((await provider.listProjectSessions({ workspaceId: wsBId })).map(s => s.sessionId))
      .toEqual([liveStagedCommitted.id])

    // 6. Disposal mid-recovery + pending post-attach task awaits cleanly without touching closed SQLite.
    const stagedDbB2 = new DatabaseSync(dbBPath)
    try {
      stagedDbB2.prepare(`
        INSERT INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(coldDisposeId, wsBId, 'Disposed Mid Recovery', 1, 0, 22, 0)
    } finally {
      stagedDbB2.close()
    }
    const recoveryPromise = provider.listProjectSessions({ workspaceId: wsBId })
    await disposeInspectEntered
    const disposePromise = ctx.fiber.dispose()
    releaseDisposeInspect()
    releaseInspect()
    await disposePromise
    await recoveryPromise.catch(() => undefined)
    contexts.splice(contexts.indexOf(ctx), 1)
  })

  it('covers staged promotion/reconciliation defensive guards, schema errors, live history checks, mid-append invalidation, and standalone child KB sync failures', { timeout: 15_000 }, async () => {
    const wsDirA = join(tempRoot, 'guard-edge-a')
    const wsDirB = join(tempRoot, 'guard-edge-b')
    const projectsRoot = join(tempRoot, 'guard-edge-projects')
    await mkdir(wsDirA, { recursive: true })
    await mkdir(wsDirB, { recursive: true })
    await writeFile(join(wsDirA, 'note.md'), 'GUARD_NOTE', 'utf8')

    const wsAId = WorkspaceId('ws-guard-a')
    const wsBId = WorkspaceId('ws-guard-b')
    const membersA: SessionId[] = []
    const membersB: SessionId[] = []
    const archivedIds: SessionId[] = []
    let failDetachTarget: SessionId | undefined

    const makeWs = (id: WorkspaceId, title: string, path: string, members: SessionId[]) => ({
      id,
      title,
      path,
      get sessionIds() { return members },
      attachSession: async (sid: SessionId) => {
        if (!members.includes(sid)) members.push(sid)
      },
      detachSession: async (sid: SessionId) => {
        if (sid === failDetachTarget) throw new Error('DETACH_REFUSED')
        const idx = members.indexOf(sid)
        if (idx !== -1) members.splice(idx, 1)
      },
    })
    const wsMap = new Map<WorkspaceId, ReturnType<typeof makeWs>>([
      [wsAId, makeWs(wsAId, 'Guard A', wsDirA, membersA)],
      [wsBId, makeWs(wsBId, 'Guard B', wsDirB, membersB)],
    ])

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPromptService)

    const liveAgents = new Map<SessionId, { readonly id: SessionId; readonly session: Session; followup: () => void }>()
    ctx.provide('agents', {
      get: (sid: SessionId) => liveAgents.get(sid),
      create: async (opts: { readonly sessionId: SessionId; readonly meta?: { readonly cwd?: string } }) => {
        const s = ctx.sessions.prepare(
          opts.sessionId,
          opts.meta?.cwd === undefined ? {} : { meta: { cwd: opts.meta.cwd } },
        )
        const detach = ctx.sessions.enter(s)
        ctx.sessions.announce(s)
        const ag = { id: s.id, session: s, followup: () => {} }
        liveAgents.set(s.id, ag)
        return {
          agent: ag,
          dispose: async () => {
            liveAgents.delete(s.id)
            detach()
          },
        }
      },
    } as never)

    ctx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => wsMap.get(id),
      list: () => [...wsMap.values()],
      get archivedSessionIds() { return archivedIds },
    } as never)

    class ApiSessionNotFound extends Error {}
    const nonErrorThrowId = SessionId('cold-non-error-throw')
    const apiNotFoundId = SessionId('cold-api-not-found')
    const queryCodeNotFoundId = SessionId('cold-query-code-not-found')
    const coldForeignBoundStagedId = SessionId('cold-foreign-bound-staged')
    const coldBadDetachId = SessionId('cold-bad-detach-staged')
    const coldDeleteWsBeforePromoteId = SessionId('cold-delete-ws-before-promote')
    const wsDelId = WorkspaceId('ws-guard-del-promote')
    const wsDelDir = join(tempRoot, 'guard-edge-del-promote')
    await mkdir(wsDelDir, { recursive: true })
    const membersDel: SessionId[] = []
    wsMap.set(wsDelId, makeWs(wsDelId, 'Guard Del', wsDelDir, membersDel))
    ctx.provide('sessionController', {
      inspect: async (id: SessionId) => {
        if (id === nonErrorThrowId) throw 'raw-string-error'
        if (id === apiNotFoundId) throw new ApiSessionNotFound('gone')
        if (id === queryCodeNotFoundId) throw Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        if (id === coldDeleteWsBeforePromoteId) {
          wsMap.delete(wsDelId)
          return {
            meta: { id, cwd: wsDelDir, createdAt: 10 },
            events: [{
              type: 'project/session-bound',
              seq: 0,
              time: 10,
              data: {
                workspaceId: wsDelId,
                projectTitle: 'Guard Del',
                isPrivate: true,
                bundleRevision: 0,
                boundAt: 10,
              },
            }],
          }
        }
        if (id === coldForeignBoundStagedId) {
          return {
            meta: { id, cwd: wsDirA, createdAt: 10 },
            events: [{
              type: 'project/session-bound',
              seq: 0,
              time: 10,
              data: {
                workspaceId: wsBId,
                projectTitle: 'Guard B',
                isPrivate: true,
                bundleRevision: 0,
                boundAt: 10,
              },
            }],
          }
        }
        if (id === coldBadDetachId) throw new ApiSessionNotFound('uncommitted-draft')
        throw new ApiSessionNotFound('missing')
      },
      resolveAgent: async (id: SessionId) => ({ error: { message: `missing ${id}` } }),
    } as never)

    let failChildPrepareOnce = false
    let onChildPrepare: (() => void) | undefined
    const libAlpha = AskKnowledgeLibraryId('guard-lib-alpha')
    const libBeta = AskKnowledgeLibraryId('guard-lib-beta')
    ctx.provide('askKnowledge', {
      listLibraries: async () => [
        { id: libAlpha, displayName: 'Alpha' },
        { id: libBeta, displayName: 'Beta' },
      ],
      prepareAppend: async ({ libraryId }: { libraryId: AskKnowledgeLibraryId }) => {
        onChildPrepare?.()
        if (failChildPrepareOnce) {
          failChildPrepareOnce = false
          throw new Error('PREPARE_APPEND_BOOM')
        }
        return {
          binding: { libraryId, displayName: libraryId === libAlpha ? 'Alpha' : 'Beta' },
          finalize: async () => {},
        }
      },
    } as never)
    await ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
    await ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)

    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot })
    const provider = ctx.projectWorkspaces
    // Ensure both SQLite DBs exist.
    await provider.getBundle(wsAId)
    await provider.getBundle(wsBId)
    const dbAPath = join(projectsRoot, `${wsAId}.sqlite`)

    // 1. Live & cold staged edge cases:
    //    - nonErrorThrowId (unreadable string throw -> preserved),
    //    - apiNotFoundId & queryCodeNotFoundId (confirmed not-found -> deleted),
    //    - coldForeignBoundStagedId (cold bound to wsB -> uncommitted with history),
    //    - liveForeignStaged (live bound to wsB -> uncommitted with history),
    //    - liveWithHistory (live unbound with turn/start -> hasLiveConversationHistory true),
    //    - coldBadDetachId (uncommitted detachOnAbort=1 where detachSession throws -> staged row retained!).
    const liveForeignStaged = ctx.sessions.prepare(SessionId('live-foreign-staged'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 10,
        data: {
          workspaceId: wsBId,
          projectTitle: 'Guard B',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 10,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-foreign-staged'), cwd: wsDirA, isSeeded: true, createdAt: 10 },
    })
    ctx.sessions.enter(liveForeignStaged)

    const liveWithHistory = ctx.sessions.prepare(SessionId('live-with-history'), {
      meta: { id: SessionId('live-with-history'), cwd: wsDirA, createdAt: 11 },
    })
    ctx.sessions.enter(liveWithHistory)
    liveWithHistory.append('session/title', { title: 'Non-turn event first', messageSeqs: [], source: { kind: 'user' } })
    liveWithHistory.append('turn/start', { turn: 1 })
    membersA.push(coldBadDetachId)
    failDetachTarget = coldBadDetachId

    const plantA = new DatabaseSync(dbAPath)
    try {
      const ins = plantA.prepare(`
        INSERT OR REPLACE INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      ins.run(nonErrorThrowId, wsAId, 'NonErr', 1, 0, 1, 0)
      ins.run(apiNotFoundId, wsAId, 'ApiNF', 1, 0, 2, 0)
      ins.run(queryCodeNotFoundId, wsAId, 'QueryNF', 1, 0, 3, 0)
      ins.run(coldForeignBoundStagedId, wsAId, 'ColdForeign', 1, 0, 4, 1)
      ins.run(liveForeignStaged.id, wsAId, 'LiveForeign', 1, 0, 5, 1)
      ins.run(liveWithHistory.id, wsAId, 'LiveHistory', 1, 0, 6, 1)
      ins.run(coldBadDetachId, wsAId, 'BadDetach', 1, 0, 7, 1)
    } finally {
      plantA.close()
    }
    await provider.listProjectSessions({ workspaceId: wsAId })
    // Clean up retained rows before next sub-cases.
    failDetachTarget = undefined
    const cleanA = new DatabaseSync(dbAPath)
    try {
      cleanA.exec('DELETE FROM staged_project_sessions')
    } finally {
      cleanA.close()
    }
    membersA.splice(0)

    // 2. Submit already-bound session with mention -> archive mid-appendDurable hits reauthError with stagedSession=false!
    const alreadyBound = ctx.sessions.prepare(SessionId('already-bound-reauth'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 20,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 20,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('already-bound-reauth'), cwd: wsDirA, isSeeded: true, createdAt: 20 },
    })
    ctx.sessions.enter(alreadyBound)
    liveAgents.set(alreadyBound.id, { id: alreadyBound.id, session: alreadyBound, followup: () => {} })
    membersA.push(alreadyBound.id)
    const origAppend = ctx.sessions.appendDurable.bind(ctx.sessions)
    ctx.sessions.appendDurable = async (s, entries) => {
      const out = await origAppend(s, entries)
      if (s.id === alreadyBound.id) {
        archivedIds.push(alreadyBound.id)
      }
      return out
    }
    await expect(provider.submitComposer({
      workspaceId: wsAId,
      sessionId: alreadyBound.id,
      prompt: 'Check @asset:note.md',
    })).rejects.toThrow(/archived/)
    ctx.sessions.appendDurable = origAppend

    // 3. submitNewComposerSession: agent removed from ctx.agents mid-appendDurable -> throws agent inactive!
    //    Also trigger concurrent getOverview while activeStagedCommits has sessionId!
    let concurrentOverviewPromise: Promise<unknown> | undefined
    ctx.sessions.appendDurable = async (s, entries) => {
      const out = await origAppend(s, entries)
      concurrentOverviewPromise = provider.listProjectSessions({ workspaceId: wsAId })
      liveAgents.delete(s.id)
      return out
    }
    await expect(provider.submitComposer({
      workspaceId: wsAId,
      prompt: 'New session agent vanishes mid-append',
    })).rejects.toThrow(/no longer active/)
    await concurrentOverviewPromise
    ctx.sessions.appendDurable = origAppend

    // 4. domain/changed: locked live bound session + pendingPostAttachForks + cross-workspace listActiveProjectSessions
    //    + domain/changed operation='deleted' clearing pendingIndexPromotions & pendingPostAttachForks!
    const liveReattachBound = ctx.sessions.prepare(SessionId('live-reattach-locked'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 30,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: false,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 30,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-reattach-locked'), cwd: wsDirA, isSeeded: true, createdAt: 30 },
    })
    ctx.sessions.enter(liveReattachBound)
    liveReattachBound.append('session/title', {
      title: 'Explicit Live Reattach Title',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const pendingForkForDelete = ctx.sessions.prepare(SessionId('fork-pending-ws-delete'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 31,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 31,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-pending-ws-delete'), cwd: wsDirA, isSeeded: true, createdAt: 31 },
    })
    ctx.sessions.enter(pendingForkForDelete)
    await ctx.serial('agent/created', { agent: { session: pendingForkForDelete } as never, source: 'startup' })

    const lockA = new DatabaseSync(dbAPath)
    lockA.exec('BEGIN IMMEDIATE')
    try {
      membersA.push(liveReattachBound.id)
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        key: wsAId,
        operation: 'put',
        value: { title: 'Guard A', path: wsDirA, sessionIds: [...membersA] },
      })
      // Listing wsB while wsA has a pendingIndexPromotions entry covers the workspaceId mismatch branch!
      await provider.listProjectSessions({ workspaceId: wsBId })
    } finally {
      lockA.exec('ROLLBACK')
      lockA.close()
    }
    // Emit deleted for wsB (does not clear wsA entries) then deleted for wsA (clears wsA entries)!
    ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: wsBId, operation: 'deleted' })
    ctx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: wsAId, operation: 'deleted' })

    // 5. forkTask archives session mid-flush; commitOrdinaryBinding loses workspace mid-appendDurable (attached=true & staged=true);
    //    tryPromoteStagedProjectSession sees SCHEMA_INCOMPATIBLE; standalone session/created catches getBundle error!
    const forkArchivedMidFlush = ctx.sessions.prepare(SessionId('fork-archived-mid-flush'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 40,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 40,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-archived-mid-flush'), cwd: wsDirA, isSeeded: true, createdAt: 40 },
    })
    ctx.sessions.enter(forkArchivedMidFlush)
    const offArchiveFlush = ctx.on('session/flush', (s) => {
      if (s.id === forkArchivedMidFlush.id) archivedIds.push(forkArchivedMidFlush.id)
    })
    await ctx.serial('agent/created', { agent: { session: forkArchivedMidFlush } as never, source: 'startup' })
    offArchiveFlush()

    // commitOrdinaryBinding: archive right after appendDurable when attachWorkspace=true -> cleans staged & detaches!
    const ordLateArchive = ctx.sessions.prepare(SessionId('ord-late-archive'), {
      meta: { id: SessionId('ord-late-archive'), cwd: wsDirA, createdAt: 41 },
    })
    ctx.sessions.enter(ordLateArchive)
    ctx.sessions.appendDurable = async (s, entries) => {
      const out = await origAppend(s, entries)
      if (s.id === ordLateArchive.id) {
        archivedIds.push(ordLateArchive.id)
      }
      return out
    }
    await ctx.serial('agent/created', { agent: { session: ordLateArchive } as never, source: 'startup' })
    expect(membersA).not.toContain(ordLateArchive.id)
    ctx.sessions.appendDurable = origAppend

    // commitOrdinaryBinding: workspace deleted right after appendDurable -> tryDeleteStagedProjectSession early-returns!
    const wsTempId = WorkspaceId('ws-guard-temp')
    const wsTempDir = join(tempRoot, 'guard-edge-temp')
    await mkdir(wsTempDir, { recursive: true })
    const membersTemp: SessionId[] = []
    wsMap.set(wsTempId, makeWs(wsTempId, 'Guard Temp', wsTempDir, membersTemp))
    const ordWsVanished = ctx.sessions.prepare(SessionId('ord-ws-vanished'), {
      meta: { id: SessionId('ord-ws-vanished'), cwd: wsTempDir, createdAt: 42 },
    })
    ctx.sessions.enter(ordWsVanished)
    ctx.sessions.appendDurable = async (s, entries) => {
      const out = await origAppend(s, entries)
      if (s.id === ordWsVanished.id) wsMap.delete(wsTempId)
      return out
    }
    await ctx.serial('agent/created', { agent: { session: ordWsVanished } as never, source: 'startup' })
    ctx.sessions.appendDurable = origAppend

    // commitOrdinaryBinding: appendDurable fails AND detachSession fails -> marks failedComposerSessions and keeps staged row!
    const ordAttachFailDetach = ctx.sessions.prepare(SessionId('ord-attach-fail-detach'), {
      meta: { id: SessionId('ord-attach-fail-detach'), cwd: wsDirA, createdAt: 43 },
    })
    ctx.sessions.enter(ordAttachFailDetach)
    failDetachTarget = ordAttachFailDetach.id
    ctx.sessions.appendDurable = async (s, entries) => {
      if (s.id === ordAttachFailDetach.id) throw new Error('ORD_APPEND_BOOM')
      return origAppend(s, entries)
    }
    await expect(
      ctx.serial('agent/created', { agent: { session: ordAttachFailDetach } as never, source: 'startup' }),
    ).rejects.toThrow(/ORD_APPEND_BOOM/)
    failDetachTarget = undefined
    ctx.sessions.appendDurable = origAppend

    // 6. Delegated seeded child KB sync edge cases:
    //    - parent not live (skips cleanly),
    //    - standalone session/created where syncSeededChildAskKnowledge fails (logs warning, does not throw),
    //    - session detached mid-sync (after awaitPendingAutoBind and after stageOrderedLibraries),
    //    - child already converged during stageOrderedLibraries (entries.length === 0).
    const orphanDelegated = ctx.sessions.prepare(SessionId('seeded-sub-missing-parent'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 50,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 50,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: {
        version: SESSION_FORMAT_VERSION,
        id: SessionId('seeded-sub-missing-parent'),
        cwd: wsDirA,
        isSeeded: true,
        origin: 'subagent',
        parentSession: SessionId('nonexistent-parent'),
        createdAt: 50,
      },
    })
    ctx.sessions.enter(orphanDelegated)
    ctx.sessions.announce(orphanDelegated)

    const liveParentForSync = ctx.sessions.prepare(SessionId('live-parent-for-sync'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 51,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 51,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('live-parent-for-sync'), cwd: wsDirA, isSeeded: true, createdAt: 51 },
    })
    ctx.sessions.enter(liveParentForSync)
    liveParentForSync.append('ask-knowledge/binding-appended', {
      library: { libraryId: libAlpha, displayName: 'Alpha' },
      bindings: [{ libraryId: libAlpha, displayName: 'Alpha' }],
    })

    const makeSeededSub = (id: SessionId) => ctx.sessions.prepare(id, {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 52,
        data: {
          workspaceId: wsAId,
          projectTitle: 'Guard A',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 52,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: {
        version: SESSION_FORMAT_VERSION,
        id,
        cwd: wsDirA,
        isSeeded: true,
        origin: 'subagent',
        parentSession: liveParentForSync.id,
        createdAt: 52,
      },
    })

    // 6a. Standalone session/created where prepareAppend throws -> caught & warned without unhandled rejection!
    failChildPrepareOnce = true
    const subFailStandalone = makeSeededSub(SessionId('sub-sync-fail-standalone'))
    ctx.sessions.enter(subFailStandalone)
    ctx.sessions.announce(subFailStandalone)
    await provider.listProjectSessions({ workspaceId: wsAId })

    // 6b. Child detached during stageOrderedLibraries -> returns cleanly without appending!
    const subDetachedMidStage = makeSeededSub(SessionId('sub-sync-detached-mid-stage'))
    const detachSubMidStage = ctx.sessions.enter(subDetachedMidStage)
    onChildPrepare = () => { detachSubMidStage() }
    await ctx.serial('agent/created', { agent: { session: subDetachedMidStage } as never, source: 'startup' })
    onChildPrepare = undefined

    // 6c. Child already converges before lock (append Alpha during prepareAppend -> entries.length === 0)!
    const subConvergedMidStage = makeSeededSub(SessionId('sub-sync-converged-mid-stage'))
    ctx.sessions.enter(subConvergedMidStage)
    onChildPrepare = () => {
      subConvergedMidStage.append('ask-knowledge/binding-appended', {
        library: { libraryId: libAlpha, displayName: 'Alpha' },
        bindings: [{ libraryId: libAlpha, displayName: 'Alpha' }],
      })
    }
    await ctx.serial('agent/created', { agent: { session: subConvergedMidStage } as never, source: 'startup' })
    onChildPrepare = undefined

    // 6d. Child detached before sync finishes awaitPendingAutoBind (detach synchronously on session/created)!
    const subDetachedEarly = makeSeededSub(SessionId('sub-sync-detached-early'))
    const detachEarly = ctx.sessions.enter(subDetachedEarly)
    ctx.sessions.announce(subDetachedEarly)
    detachEarly()
    await provider.listProjectSessions({ workspaceId: wsAId })

    // 7. Standalone session/created on SCHEMA_INCOMPATIBLE DB catches and skips; tryPromoteStagedProjectSession
    //    rethrows SCHEMA_INCOMPATIBLE when a pre-attached seeded fork promotes onto an unopened v99 SQLite DB,
    //    and returns false cleanly when the workspace vanishes right before promotion!
    const wsSchemaId = WorkspaceId('ws-guard-schema')
    const wsSchemaDir = join(tempRoot, 'guard-edge-schema')
    await mkdir(wsSchemaDir, { recursive: true })
    const membersSchema: SessionId[] = []
    wsMap.set(wsSchemaId, makeWs(wsSchemaId, 'Guard Schema', wsSchemaDir, membersSchema))
    const dbSchemaPath = join(projectsRoot, `${wsSchemaId}.sqlite`)
    const futureSchemaDb = new DatabaseSync(dbSchemaPath)
    try {
      futureSchemaDb.exec('PRAGMA user_version = 99')
    } finally {
      futureSchemaDb.close()
    }

    const forkOnFutureSchema = ctx.sessions.prepare(SessionId('fork-on-future-schema'), {
      seed: [{
        type: 'project/session-bound',
        seq: 0 as never,
        time: 60,
        data: {
          workspaceId: wsSchemaId,
          projectTitle: 'Guard Schema',
          isPrivate: true,
          bundleRevision: 0,
          instructions: '',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          boundAt: 60,
        },
      }],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: SessionId('fork-on-future-schema'), cwd: wsSchemaDir, isSeeded: true, createdAt: 60 },
    })
    ctx.sessions.enter(forkOnFutureSchema)
    membersSchema.push(forkOnFutureSchema.id)
    await expect(
      ctx.serial('agent/created', { agent: { session: forkOnFutureSchema } as never, source: 'startup' }),
    ).rejects.toMatchObject({ code: 'SCHEMA_INCOMPATIBLE' })

    // Standalone session/created (propagateError=false) on SCHEMA_INCOMPATIBLE workspace logs warning & skips!
    const standaloneSchemaSkip = ctx.sessions.prepare(SessionId('standalone-schema-skip'), {
      meta: { id: SessionId('standalone-schema-skip'), cwd: wsSchemaDir, createdAt: 61 },
    })
    ctx.sessions.enter(standaloneSchemaSkip)
    ctx.sessions.announce(standaloneSchemaSkip)
    expect(ctx.sessionProjections.snapshot(standaloneSchemaSkip, ['projectSessionBinding']).values.projectSessionBinding).toBeNull()

    // Workspace vanishes during staged inspection right before tryPromoteStagedProjectSession runs -> returns false cleanly!
    await provider.getBundle(wsDelId)
    const dbDelPath = join(projectsRoot, `${wsDelId}.sqlite`)
    const plantDel = new DatabaseSync(dbDelPath)
    try {
      plantDel.prepare(`
        INSERT OR REPLACE INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(coldDeleteWsBeforePromoteId, wsDelId, 'Vanishing Ws', 1, 0, 70, 1)
    } finally {
      plantDel.close()
    }
    await expect(provider.listProjectSessions({ workspaceId: wsDelId })).resolves.toEqual([])
  })

  it('handles rename during async cold post-attach read, SQLite lock retry, mid-append rename, and shutdown quiescence cleanly', { timeout: 15_000 }, async () => {
    const wsDir = join(tempRoot, 'async-title-recovery-ws')
    const projectsRoot = join(tempRoot, 'async-title-recovery-projects')
    await mkdir(wsDir, { recursive: true })

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPromptService)

    const wsId = WorkspaceId('ws-async-title')
    const memberIds: SessionId[] = []
    const wsObj = {
      id: wsId,
      title: 'Async Workspace',
      path: wsDir,
      sessionIds: memberIds,
      attachSession: async (sid: SessionId) => {
        if (!memberIds.includes(sid)) memberIds.push(sid)
      },
      detachSession: async (sid: SessionId) => {
        const idx = memberIds.indexOf(sid)
        if (idx >= 0) memberIds.splice(idx, 1)
      },
    }
    ctx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => (id === wsId ? wsObj : undefined),
      list: () => [wsObj],
      archivedSessionIds: [],
    } as never)

    const coldRenameDuringReadId = SessionId('cold-rename-during-read')
    const coldLockDuringPostAttachId = SessionId('cold-lock-post-attach')
    const coldShutdownDuringReadId = SessionId('cold-shutdown-read')
    const coldUnreadableThenReconcileId = SessionId('cold-unreadable-reconcile')

    let unreadableFlag = true
    let releaseRenameRead!: () => void
    const renameReadGate = new Promise<void>((resolve) => { releaseRenameRead = resolve })
    let markRenameReadEntered!: () => void
    const renameReadEntered = new Promise<void>((resolve) => { markRenameReadEntered = resolve })

    let releaseShutdownRead!: () => void
    const shutdownReadGate = new Promise<void>((resolve) => { releaseShutdownRead = resolve })
    let markShutdownReadEntered!: () => void
    const shutdownReadEntered = new Promise<void>((resolve) => { markShutdownReadEntered = resolve })

    const boundEventFor = (time: number) => ({
      type: 'project/session-bound',
      seq: 0,
      time,
      data: {
        workspaceId: wsId,
        projectTitle: 'Async Workspace',
        isPrivate: false,
        bundleRevision: 0,
        instructions: '',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        boundAt: time,
      },
    })

    ctx.provide('sessionPersistence', {
      open: async (id: SessionId) => {
        if (id === coldRenameDuringReadId) {
          markRenameReadEntered()
          await renameReadGate
          return {
            header: { id, cwd: wsDir, createdAt: 10 },
            read: async () => ({
              events: [
                boundEventFor(10),
                {
                  type: 'user/message',
                  seq: 1,
                  time: 11,
                  data: createUserMessage({
                    content: [{ type: 'text', text: 'Old Async Cold Prompt' }],
                    source: { kind: 'user' },
                  }),
                },
              ],
            }),
            close: async () => {},
          }
        }
        if (id === coldLockDuringPostAttachId) {
          return {
            header: { id, cwd: wsDir, createdAt: 20 },
            read: async () => ({
              events: [
                boundEventFor(20),
                { type: 'session/title', seq: 1, time: 21, data: { title: 'Locked Cold Fork Title' } },
              ],
            }),
            close: async () => {},
          }
        }
        if (id === coldUnreadableThenReconcileId) {
          if (unreadableFlag) {
            throw Object.assign(new Error('EACCES: transient cold read failure'), { code: 'EACCES' })
          }
          return {
            header: { id, cwd: wsDir, createdAt: 25 },
            read: async () => ({
              events: [
                boundEventFor(25),
                { type: 'session/title', seq: 1, time: 26, data: { title: 'Recovered After Unreadable' } },
              ],
            }),
            close: async () => {},
          }
        }
        if (id === coldShutdownDuringReadId) {
          markShutdownReadEntered()
          await shutdownReadGate
          return {
            header: { id, cwd: wsDir, createdAt: 30 },
            read: async () => ({
              events: [
                boundEventFor(30),
                { type: 'session/title', seq: 1, time: 31, data: { title: 'Shutdown Race Title' } },
              ],
            }),
            close: async () => {},
          }
        }
        throw new RemoteError('session/not-found', `session "${id}" not found`, { sessionId: id })
      },
    } as never)

    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot })
    const provider = ctx.projectWorkspaces
    await provider.getBundle(wsId)
    const dbPath = join(projectsRoot, `${wsId}.sqlite`)

    // 1. Rename during async cold post-attach read wins over stale disk snapshot.
    memberIds.push(coldRenameDuringReadId)
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsId,
      operation: 'put',
      value: { title: 'Async Workspace', path: wsDir, sessionIds: [...memberIds] },
    })
    await renameReadEntered
    const liveRenamedMidRead = ctx.sessions.prepare(coldRenameDuringReadId, {
      seed: [boundEventFor(10) as never],
      inheritedEventCount: SessionLogOffset(1),
      meta: { version: SESSION_FORMAT_VERSION, id: coldRenameDuringReadId, cwd: wsDir, isSeeded: true, createdAt: 10 },
    })
    ctx.sessions.enter(liveRenamedMidRead)
    liveRenamedMidRead.append('session/title', {
      title: 'Renamed During Async Read',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    releaseRenameRead()
    const ov1 = await provider.listProjectSessions({ workspaceId: wsId, audience: 'shared' })
    expect(ov1.find(s => s.sessionId === coldRenameDuringReadId)?.title).toBe('Renamed During Async Read')
    const act1 = await provider.listActivity({ workspaceId: wsId, audience: 'shared' })
    expect(act1.find(a => a.entityId === coldRenameDuringReadId)?.summary).toBe(
      'Started project session "Renamed During Async Read"',
    )

    // 2. SQLite lock during scheduleColdPostAttachRegistration defers cleanly and removes from knownWorkspaceSessions;
    //    subsequent read promotes once without error or duplicate activity.
    let markLockWarned!: () => void
    const lockWarned = new Promise<void>((resolve) => { markLockWarned = resolve })
    const origWarn = ctx.logger.warn.bind(ctx.logger)
    ctx.logger.warn = ((...args: Parameters<typeof origWarn>) => {
      if (String(args[0]).includes(coldLockDuringPostAttachId)) {
        markLockWarned()
      }
      origWarn(...args)
    }) as typeof ctx.logger.warn
    const lockDb = new DatabaseSync(dbPath)
    lockDb.exec('BEGIN IMMEDIATE')
    try {
      memberIds.push(coldLockDuringPostAttachId)
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        key: wsId,
        operation: 'put',
        value: { title: 'Async Workspace', path: wsDir, sessionIds: [...memberIds] },
      })
      await lockWarned
    } finally {
      ctx.logger.warn = origWarn
      lockDb.exec('ROLLBACK')
      lockDb.close()
    }
    const ov2 = await provider.listProjectSessions({ workspaceId: wsId, audience: 'shared' })
    expect(ov2.find(s => s.sessionId === coldLockDuringPostAttachId)?.title).toBe('Locked Cold Fork Title')
    const act2 = await provider.listActivity({ workspaceId: wsId, audience: 'shared' })
    expect(act2.filter(a => a.kind === 'session_created' && a.entityId === coldLockDuringPostAttachId)).toHaveLength(1)

    // 3. Unreadable cold session in unrecordedActiveIds is deferred without writing fallback, then reconciled once readable.
    memberIds.push(coldUnreadableThenReconcileId)
    expect((await provider.listProjectSessions({ workspaceId: wsId, audience: 'shared' }))
      .some(s => s.sessionId === coldUnreadableThenReconcileId)).toBe(false)
    unreadableFlag = false
    const ov3 = await provider.listProjectSessions({ workspaceId: wsId, audience: 'shared' })
    expect(ov3.find(s => s.sessionId === coldUnreadableThenReconcileId)?.title).toBe('Recovered After Unreadable')

    // 4. Rename mid-appendDurable during submitExistingComposerSession (with post-append SQLite lock)
    //    succeeds without throwing after durable append and preserves the renamed title on deferred promotion.
    const midAppendRenameSess = ctx.sessions.prepare(SessionId('mid-append-rename-sess'), {
      meta: { id: SessionId('mid-append-rename-sess'), cwd: wsDir, createdAt: 40 },
    })
    ctx.sessions.enter(midAppendRenameSess)
    memberIds.push(midAppendRenameSess.id)
    const origAppend = ctx.sessions.appendDurable.bind(ctx.sessions)
    let holdLock: DatabaseSync | undefined
    ctx.sessions.appendDurable = async (target, entries) => {
      const res = await origAppend(target, entries)
      if (target.id === midAppendRenameSess.id) {
        target.append('session/title', {
          title: 'Renamed Mid-Append',
          messageSeqs: [],
          source: { kind: 'user' },
        })
        holdLock = new DatabaseSync(dbPath)
        holdLock.exec('BEGIN IMMEDIATE')
      }
      return res
    }
    try {
      const submitRes = await provider.submitComposer({
        workspaceId: wsId,
        sessionId: midAppendRenameSess.id,
        prompt: '',
        explicitMentions: [{ kind: 'expert', target: 'document' }],
      })
      expect(submitRes.sessionId).toBe(midAppendRenameSess.id)
    } finally {
      ctx.sessions.appendDurable = origAppend
      if (holdLock !== undefined) {
        holdLock.exec('ROLLBACK')
        holdLock.close()
      }
    }
    const ov4 = await provider.listProjectSessions({ workspaceId: wsId, audience: 'local-owner' })
    expect(ov4.find(s => s.sessionId === midAppendRenameSess.id)?.title).toBe('Renamed Mid-Append')

    // 5. Shutdown during an in-flight cold post-attach read reaches quiescence cleanly with zero writes.
    memberIds.push(coldShutdownDuringReadId)
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      key: wsId,
      operation: 'put',
      value: { title: 'Async Workspace', path: wsDir, sessionIds: [...memberIds] },
    })
    await shutdownReadEntered
    const disposePromise = ctx.fiber.dispose()
    releaseShutdownRead()
    await disposePromise
    contexts.splice(contexts.indexOf(ctx), 1)
    const checkDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect((checkDb.prepare('SELECT COUNT(*) AS n FROM project_sessions WHERE session_id = ?').get(coldShutdownDuringReadId) as { n: number }).n).toBe(0)
    } finally {
      checkDb.close()
    }
  })
})

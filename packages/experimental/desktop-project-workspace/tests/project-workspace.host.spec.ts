/**
 * End-to-end host tests for Desktop Project Workspace P0:
 * - Durable WorkspaceId resolution via real WorkspaceRegistry + SqliteStorageBackend
 * - Workspace removal preserves user files; re-adding yields fresh isolated WorkspaceId
 * - Transactional local SQLite Plan store shared by UI RPCs and model-facing tools
 * - Optimistic expectedRevision conflicts on bundle & cards
 * - Private card/session/link isolation across shared projections, snapshots, and export
 * - Explicit local credential confirmation guard & snapshot redaction
 * - Opt-in path-safe / symlink-safe PROJECT_PLAN.md export & external-edit reconciliation
 * - Session creation/inheritance, canonical zh/en @ mentions, ordered multi-library Ask Knowledge
 * - Real AgentLoop model request inspection + deterministic replay after source mutation/deletion
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController, { type SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import DeepSeekLlmApiExtensionRegistry from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import DesktopAskKnowledge from '@deepseek-ai/dsh-experimental-desktop-ask-knowledge'
import {
  ProjectWorkspaceError,
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import { createUserMessage, ToolCallId, type ContentBlock, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { buildForkSeed, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as SessionLogDeepseek from '@deepseek-ai/dsh-session-log-deepseek'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { startInProcessRun } from '@deepseek-ai/dsh-subagent-in-process-driver'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry, { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installFakeSidecar } from '../../desktop-ask-knowledge/tests/helpers/install-sidecar.ts'
import DesktopProjectWorkspaceProvider, { PROJECT_PLAN_FILENAME } from '../src/index.ts'
import { PROJECT_WORKSPACE_SCHEMA_VERSION } from '../src/sqlite-store.ts'

let sharedSidecarRoot: string
let tempRoot: string
const contexts: Context[] = []

beforeAll(async () => {
  sharedSidecarRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-proj-sidecar-')))
  await installFakeSidecar(sharedSidecarRoot)
}, 20_000)

afterAll(async () => {
  await rm(sharedSidecarRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-proj-ws-')))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  await rm(tempRoot, { recursive: true, force: true })
})

async function bootHost(options: {
  readonly dshHome?: string
  readonly llmRequests?: GenerateOptions[]
  readonly mountAskKnowledge?: boolean
  readonly mountAgentLoop?: boolean
  readonly mountSessionController?: boolean
  readonly mountPermissions?: boolean
  readonly mountProjectWorkspace?: boolean
  readonly workspaceRoot?: string
  readonly maxMentionAssetBytes?: number
  readonly defaultModel?: { readonly provider: string; readonly model: string }
} = {}) {
  const dshHome = options.dshHome ?? join(tempRoot, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(SkillRegistry)
  if (options.defaultModel !== undefined || options.mountSessionController) {
    const model = options.defaultModel ?? { provider: 'mock', model: 'mock' }
    await ctx.plugin(AgentDefaultModelConfig, {
      provider: model.provider,
      model: model.model,
    })
  }
  if (options.mountPermissions) {
    const root = options.workspaceRoot ?? dshHome
    await ctx.plugin(ApprovalService, { policy: 'never' })
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: root })
    await ctx.plugin(SandboxedFileSystem, { cwd: root })
    ctx.provide('shell', { sandboxMode: 'read-only' } as never)
    ctx.provide('sandbox', {
      confine: async (argv: readonly string[]) => ({
        argv: [...argv],
        enforcement: 'full' as const,
        denialSignatures: [],
        runnerFailureRules: [],
      }),
    } as never)
    await ctx.plugin(PermissionPresetService, {
      defaultPreset: 'read-only',
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'never' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
    })
  }
  if (options.mountAskKnowledge) {
    const knowledgeHome = join(dshHome, 'ask-knowledge')
    await ctx.plugin(DesktopAskKnowledge, {
      knowledgeHome,
      sidecarRuntimePath: sharedSidecarRoot,
    })
  }
  if (options.mountAgentLoop !== false) {
    await ctx.plugin(AgentLoop, { agents: [] })
  }
  const captured = options.llmRequests ?? []
  const adapter = new MockAdapter(
    Array.from({ length: 20 }, (_, idx) => (request: GenerateOptions) => {
      captured.push(request)
      return textResponse(`Acknowledged turn ${idx + 1}.`)
    }),
  )
  ctx.llm.registerAdapter(['mock'], adapter)
  if (options.mountSessionController) {
    await ctx.plugin(TypertRegistry)
    class TestSessionQuery extends SessionQueryEngine {
      override searchSessions(): Promise<never> {
        return Promise.reject(new Error('session search is not configured in this test'))
      }

      override searchEvents(): Promise<never> {
        return Promise.reject(new Error('event search is not configured in this test'))
      }
    }
    new TestSessionQuery(ctx)
    if (!options.mountPermissions) {
      await ctx.plugin(LocalFileSystem, { cwd: options.workspaceRoot ?? dshHome })
    }
    ctx.provide('attachments', {
      admitPromptContent: async (content: unknown) => content,
      imageLimits: {
        maxImageBytes: 1_048_576,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 4_194_304,
        maxImagePixels: 4_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png'],
      },
    } as never)
    ctx.provide('fileUploads', {
      registerAgentResolver: () => () => {},
      resolve: () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
      retirePrompt: () => {},
    } as never)
    await ctx.plugin(SessionController, { nativeOpen: false })
  }
  if (options.mountProjectWorkspace !== false) {
    await ctx.plugin(DesktopProjectWorkspaceProvider, {
      projectsRoot: join(dshHome, 'project-workspaces'),
      ...options.maxMentionAssetBytes === undefined ? {} : { maxMentionAssetBytes: options.maxMentionAssetBytes },
    })
  }
  return { ctx, dshHome, captured }
}

describe('DesktopProjectWorkspaceProvider — real host integration', { timeout: 25_000 }, () => {
  it('resolves WorkspaceId through WorkspaceRegistry, preserves user files on removal, and isolates re-added directories', async () => {
    const { ctx } = await bootHost()
    const folderA = join(tempRoot, 'project-a')
    await mkdir(folderA, { recursive: true })
    const userNotePath = join(folderA, 'notes.md')
    await writeFile(userNotePath, 'User authored local notes\n', 'utf8')

    // Reject unknown WorkspaceId loudly.
    await expect(ctx.projectWorkspaces.getBundle(WorkspaceId('ws-unregistered'))).rejects.toThrow(ProjectWorkspaceError)

    const ws1 = await ctx.workspaceRegistry.create(folderA, 'Project Alpha')
    const initial = await ctx.projectWorkspaces.getBundle(ws1.id)
    expect(initial.workspaceId).toBe(ws1.id)
    expect(initial.revision).toBe(0)

    await ctx.projectWorkspaces.confirmCredentialBinding({
      workspaceId: ws1.id,
      kind: 'ref',
      identifier: 'GITHUB_TOKEN',
      label: 'GitHub PAT',
    })
    await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws1.id,
      expectedRevision: 0,
      instructions: 'Always run targeted unit tests.',
      credentialRefs: [{ kind: 'ref', identifier: 'GITHUB_TOKEN', label: 'GitHub PAT' }],
    })
    await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws1.id,
      expectedRevision: 0,
      title: 'Alpha milestone',
    })

    // Remove workspace from registry: user files MUST stay intact.
    await ctx.workspaceRegistry.delete(ws1.id)
    expect(await readFile(userNotePath, 'utf8')).toBe('User authored local notes\n')
    await expect(ctx.projectWorkspaces.getBundle(ws1.id)).rejects.toThrow(/not registered/)

    // Re-adding the exact same directory yields a fresh WorkspaceId with zero leaked project state.
    const ws2 = await ctx.workspaceRegistry.create(folderA, 'Project Alpha Fresh')
    expect(ws2.id).not.toBe(ws1.id)
    const freshBundle = await ctx.projectWorkspaces.getBundle(ws2.id)
    expect(freshBundle.instructions).toBe('')
    expect(freshBundle.credentialRefs).toEqual([])
    const freshPlan = await ctx.projectWorkspaces.queryPlan({ workspaceId: ws2.id })
    expect(freshPlan.cards).toEqual([])
  })

  it('shares one transactional SQLite Plan store across UI RPCs and tools, enforces expectedRevision, and isolates private projections', async () => {
    const { ctx } = await bootHost()
    const folder = join(tempRoot, 'plan-shared-store')
    await mkdir(folder, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(folder, 'Plan Space')

    // Create a shared card via UI Remote RPC.
    const createdShared = await ctx.desktopProjectWorkspace.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Public roadmap task',
      description: 'Visible to everyone',
      status: 'todo',
      priority: 'high',
      isPrivate: false,
    })
    expect(createdShared.boardRevision).toBe(1)

    // Create a private card via UI Remote RPC.
    const createdPrivate = await ctx.desktopProjectWorkspace.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 1,
      title: 'Secret salary review',
      description: 'Private owner note',
      status: 'in_progress',
      priority: 'medium',
      isPrivate: true,
    })
    expect(createdPrivate.boardRevision).toBe(2)

    // Stale expectedRevision MUST fail with REVISION_CONFLICT without mutating DB.
    await expect(ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Should reject',
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })

    await expect(ctx.projectWorkspaces.movePlanCard({
      workspaceId: ws.id,
      cardId: createdShared.card.cardId,
      expectedRevision: 1,
      status: 'done',
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })

    // Model-facing tools operate on the exact same SQLite Plan store for active workspace sessions.
    const session = ctx.sessions.prepare(SessionId('plan-tool-session'), { meta: { cwd: folder } })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    await ws.attachSession(session.id)
    const fakeAgent = { session } as Agent
    const resultText = (blocks: readonly ContentBlock[]) =>
      blocks.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
    try {
      const queryResult = await ctx.tools.execute({
        callId: ToolCallId('call-query-local'),
        name: 'project_plan_query',
        arguments: { audience: 'local-owner' },
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(queryResult.isError).toBe(false)
      const parsedQuery = JSON.parse(resultText(queryResult.content)) as { boardRevision: number; cards: { title: string }[] }
      expect(parsedQuery.boardRevision).toBe(2)
      expect(new Set(parsedQuery.cards.map(c => c.title))).toEqual(new Set(['Public roadmap task', 'Secret salary review']))

      // Shared audience hides private card completely.
      const sharedToolQuery = await ctx.tools.execute({
        callId: ToolCallId('call-query-shared'),
        name: 'project_plan_query',
        arguments: { audience: 'shared' },
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      const parsedShared = JSON.parse(resultText(sharedToolQuery.content)) as { cards: { title: string }[] }
      expect(parsedShared.cards.map(c => c.title)).toEqual(['Public roadmap task'])

      // Tool mutation updates the same board seen by UI Remote RPC.
      const mutateResult = await ctx.tools.execute({
        callId: ToolCallId('call-mutate-move'),
        name: 'project_plan_mutate',
        arguments: {
          action: 'move',
          cardId: createdShared.card.cardId,
          expectedRevision: 2,
          status: 'review',
        },
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(mutateResult.isError).toBe(false)
      const overview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(overview.plan.boardRevision).toBe(3)
      expect(overview.plan.cards.find(c => c.cardId === createdShared.card.cardId)?.status).toBe('review')

      // Private titles never leak into sharedPlan, sharedActivity, or exportSnapshot.
      expect(JSON.stringify(overview.sharedPlan)).not.toContain('Secret salary review')
      expect(JSON.stringify(overview.sharedActivity)).not.toContain('Secret salary review')
      const snapshot = await ctx.projectWorkspaces.exportSnapshot(ws.id)
      expect(JSON.stringify(snapshot)).not.toContain('Secret salary review')
    } finally {
      detach()
    }
  })

  it('rejects unapproved credential refs and excludes credentials from project snapshots', async () => {
    const { ctx } = await bootHost()
    const folder = join(tempRoot, 'cred-project')
    await mkdir(folder, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(folder, 'Cred Space')

    // Unconfirmed local credential ref is rejected.
    await expect(ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      credentialRefs: [{ kind: 'ref', identifier: 'OPENAI_API_KEY' }],
    })).rejects.toMatchObject({ code: 'UNAPPROVED_CREDENTIAL' })

    // Invalid secret-like identifier is rejected.
    await expect(ctx.projectWorkspaces.confirmCredentialBinding({
      workspaceId: ws.id,
      kind: 'ref',
      identifier: 'bad identifier with spaces',
    })).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })

    // Explicit local confirmation permits storing the non-secret ref name.
    await ctx.projectWorkspaces.confirmCredentialBinding({
      workspaceId: ws.id,
      kind: 'key',
      identifier: 'github/release-bot',
      label: 'Release Bot Key',
    })
    const updated = await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'Release instructions',
      credentialRefs: [{ kind: 'key', identifier: 'github/release-bot', label: 'Release Bot Key' }],
    })
    expect(updated.credentialRefs).toHaveLength(1)
    expect(updated.credentialRefs[0]?.identifier).toBe('github/release-bot')

    // ProjectSnapshot strictly excludes credentials and permission grants.
    const snapshot = await ctx.projectWorkspaces.exportSnapshot(ws.id)
    expect(JSON.stringify(snapshot)).not.toContain('github/release-bot')
    expect('credentialRefs' in snapshot).toBe(false)
  })

  it('gates opt-in PROJECT_PLAN.md export, blocks symlinks, detects external edits, and reconciles transactionally', async () => {
    const { ctx } = await bootHost()
    const folder = join(tempRoot, 'export-project')
    const outsideFile = join(tempRoot, 'outside-secret.txt')
    await mkdir(folder, { recursive: true })
    await writeFile(outsideFile, 'DO NOT TOUCH\n', 'utf8')
    const ws = await ctx.workspaceRegistry.create(folder, 'Export Space')

    const shared = await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Ship P0 release',
      status: 'todo',
      priority: 'high',
    })
    await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 1,
      title: 'Private draft note',
      status: 'todo',
      priority: 'low',
      isPrivate: true,
    })

    // Disabled by default.
    await expect(ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'EXPORT_DISABLED',
    })

    // Enable export.
    await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      planExportEnabled: true,
    })

    // Symlink attack is rejected and outside target remains untouched.
    const planPath = join(folder, PROJECT_PLAN_FILENAME)
    await symlink(outsideFile, planPath)
    await expect(ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id })).rejects.toMatchObject({
      code: 'UNSAFE_EXPORT_PATH',
    })
    expect(await readFile(outsideFile, 'utf8')).toBe('DO NOT TOUCH\n')
    await unlink(planPath)

    // Clean export omits private cards and produces deterministic markdown.
    const firstExport = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id })
    expect(firstExport.status).toBe('exported')
    const exportedText = await readFile(planPath, 'utf8')
    expect(exportedText).toContain('Ship P0 release')
    expect(exportedText).not.toContain('Private draft note')

    const secondExport = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id })
    expect(secondExport.digest).toBe(firstExport.digest)

    // External edit is detected without clobbering user edits.
    const edited = exportedText.replace(/- \[ \] (\[[^\]]+\] )?Ship P0 release/, '- [x] $1Ship P0 release (verified)')
    expect(edited).not.toBe(exportedText)
    await writeFile(planPath, edited, 'utf8')
    const safeCheck = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id, mode: 'safe' })
    expect(safeCheck.status).toBe('external-edit-detected')
    expect(await readFile(planPath, 'utf8')).toBe(edited)

    // Reconcile merges external edits into SQLite while preserving private cards.
    const reconciled = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id, mode: 'reconcile' })
    expect(reconciled.status).toBe('reconciled')
    expect(reconciled.updatedCardIds).toContain(shared.card.cardId)

    const localBoard = await ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id, audience: 'local-owner' })
    const updatedCard = localBoard.cards.find(c => c.cardId === shared.card.cardId)
    expect(updatedCard?.title).toBe('Ship P0 release (verified)')
    expect(updatedCard?.status).toBe('done')
    expect(localBoard.cards.some(c => c.title === 'Private draft note')).toBe(true)
  })

  it('creates sessions with immutable bundle inheritance, canonical zh/en @ mentions, ordered Ask Knowledge attachment, and exact deterministic replay', async () => {
    const { ctx, captured } = await bootHost({ mountAskKnowledge: true })
    const folder = join(tempRoot, 'session-replay-project')
    await mkdir(join(folder, '.agents', 'skills', 'review-check'), { recursive: true })
    const briefPath = join(folder, 'brief.md')
    await writeFile(briefPath, 'Launch checklist: verify offline SQLite and Seatbelt.\n', 'utf8')
    const skillPath = join(folder, '.agents', 'skills', 'review-check', 'SKILL.md')
    await writeFile(skillPath, '# Review Check\nCheck every boundary condition and edge case.\n', 'utf8')

    const ws = await ctx.workspaceRegistry.create(folder, 'Replay Project')
    const libA = await ctx.askKnowledge.createLibrary({ displayName: 'Architecture Docs' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: 'Ops Runbooks' })

    const bundle = await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'IMMUTABLE_PROJECT_RULE: Keep offline-first invariants intact.',
      knowledgeLibraryIds: [libA.id, libB.id],
      skillNames: ['review-check'],
    })
    expect(bundle.knowledgeLibraryIds).toEqual([libA.id, libB.id])

    const card = await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Audit offline startup',
      description: 'Confirm zero cloud dependencies during boot.',
      status: 'in_progress',
      priority: 'high',
    })

    // Submit using Chinese mention aliases!
    const submitted = await ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      prompt: `请基于 @资产:brief.md 与 @待办:${card.card.cardId} 并遵循 @技能:review-check 制定检查步骤`,
      isPrivate: true,
    })
    expect(submitted.createdSession).toBe(true)
    expect(submitted.dispatched).toBe(true)
    expect(submitted.resolvedMentions.map(m => m.canonicalToken)).toEqual([
      '@asset:brief.md',
      `@todo:${card.card.cardId}`,
      '@skill:review-check',
    ])

    // Wait for AgentLoop to finish its mock turn and inspect the exact model request.
    const liveAgent = ctx.agents.get(submitted.sessionId)!
    if (liveAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const off = ctx.on('agent/status', ({ agent, status }) => {
          if (agent.session.id === liveAgent.session.id && status === 'idle') {
            off()
            resolve()
          }
        })
        if (liveAgent.status === 'idle') {
          off()
          resolve()
        }
      })
    }
    expect(captured.length).toBeGreaterThanOrEqual(1)
    const firstReq = captured[0]!
    const systemText = firstReq.system ?? ''
    const renderedAll = `${systemText}\n${JSON.stringify(firstReq.messages)}`
    expect(renderedAll).toContain('IMMUTABLE_PROJECT_RULE: Keep offline-first invariants intact.')
    expect(renderedAll).toContain('Check every boundary condition and edge case.')
    expect(renderedAll).toContain('Launch checklist: verify offline SQLite and Seatbelt.')
    expect(renderedAll).toContain('Confirm zero cloud dependencies during boot.')

    // Verify ordered multi-library Ask Knowledge attachment ran through real Ask Knowledge!
    const liveSession = ctx.sessions.get(submitted.sessionId)!
    const akSnap = ctx.sessionProjections.snapshot(liveSession, ['askKnowledgeBindings', 'askKnowledgeBinding']).values
    expect((akSnap.askKnowledgeBindings ?? []).map(b => b.libraryId)).toEqual([libA.id, libB.id])
    expect(akSnap.askKnowledgeBinding?.libraryId).toBe(libA.id)

    // English aliases resolve to the exact same canonical tokens.
    const enMentions = await ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: `Review @asset:brief.md @todo:${card.card.cardId} @skill:review-check`,
    })
    expect(enMentions.map(m => m.canonicalToken)).toEqual(submitted.resolvedMentions.map(m => m.canonicalToken))

    // Private session title must not leak into shared project sessions projection.
    const sharedSessions = await ctx.projectWorkspaces.listProjectSessions({
      workspaceId: ws.id,
      audience: 'shared',
    })
    expect(sharedSessions).toEqual([])
    const localSessions = await ctx.projectWorkspaces.listProjectSessions({
      workspaceId: ws.id,
      audience: 'local-owner',
    })
    expect(localSessions).toHaveLength(1)

    // NOW mutate the project bundle AND delete brief.md, SKILL.md, and the Plan card!
    await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: bundle.revision,
      instructions: 'MUTATED_LATER_INSTRUCTIONS_MUST_NOT_AFFECT_EXISTING_SESSION',
      knowledgeLibraryIds: [libB.id],
      skillNames: [],
    })
    await unlink(briefPath)
    await unlink(skillPath)
    await ctx.projectWorkspaces.deletePlanCard({
      workspaceId: ws.id,
      cardId: card.card.cardId,
      expectedRevision: card.boardRevision,
    })

    // Replay the durable session events into a fresh Session and verify 100% deterministic reconstruction!
    const snapshotEvents: readonly SessionEvent[] = liveSession.snapshotEvents()
    const replayed = ctx.sessions.prepare(SessionId('replayed-project-session'), { seed: snapshotEvents })
    const detachReplayed = ctx.sessions.enter(replayed)
    try {
      const replayedSnap = ctx.sessionProjections.snapshot(replayed, [
        projectSessionBindingProjectionDefinition.key,
        projectMentionsProjectionDefinition.key,
      ]).values
      const replayedBinding = replayedSnap.projectSessionBinding
      const replayedMentions = replayedSnap.projectMentions ?? []
      expect(replayedBinding?.instructions).toBe('IMMUTABLE_PROJECT_RULE: Keep offline-first invariants intact.')
      expect(replayedBinding?.instructions).not.toContain('MUTATED_LATER_INSTRUCTIONS')
      expect(replayedBinding?.skills[0]?.body).toContain('Check every boundary condition and edge case.')
      expect(replayedMentions.find(m => m.canonicalToken === '@asset:brief.md')?.resolvedContent).toContain(
        'Launch checklist: verify offline SQLite and Seatbelt.',
      )
      expect(replayedMentions.find(m => m.canonicalToken === `@todo:${card.card.cardId}`)?.resolvedContent).toContain(
        'Confirm zero cloud dependencies during boot.',
      )
      const replayedPrompt = await ctx.systemPrompt.assemble({
        agent: {
          session: replayed,
          options: { provider: 'mock', model: 'mock' },
        } as Agent,
      })
      const renderedSections = replayedPrompt.sections.map(s => s.text).join('\n')
      const renderedContexts = replayedPrompt.contexts.map(c => c.text).join('\n')
      expect(renderedSections).toContain('IMMUTABLE_PROJECT_RULE: Keep offline-first invariants intact.')
      expect(renderedSections).toContain('Check every boundary condition and edge case.')
      expect(renderedContexts).toContain('Launch checklist: verify offline SQLite and Seatbelt.')
      expect(renderedContexts).toContain('Confirm zero cloud dependencies during boot.')
    } finally {
      detachReplayed()
    }
  })

  it('auto-inherits project config on ordinary new sessions, uses genuine AgentDefaultModel, and verifies existing session membership before mentions or mutation', async () => {
    const { ctx, captured } = await bootHost({
      mountAskKnowledge: true,
      defaultModel: { provider: 'mock', model: 'configured-default-v1' },
    })
    const folderA = join(tempRoot, 'ordinary-a')
    const folderB = join(tempRoot, 'ordinary-b')
    await mkdir(join(folderA, '.agents', 'skills', 'ordinary-skill'), { recursive: true })
    await mkdir(folderB, { recursive: true })
    await writeFile(join(folderA, '.agents', 'skills', 'ordinary-skill', 'SKILL.md'), 'ORDINARY_SKILL_BODY\n', 'utf8')

    const wsA = await ctx.workspaceRegistry.create(folderA, 'Workspace A')
    const wsB = await ctx.workspaceRegistry.create(folderB, 'Workspace B')
    const lib1 = await ctx.askKnowledge.createLibrary({ displayName: 'Lib One' })
    const lib2 = await ctx.askKnowledge.createLibrary({ displayName: 'Lib Two' })

    await ctx.projectWorkspaces.updateBundle({
      workspaceId: wsA.id,
      expectedRevision: 0,
      instructions: 'ORDINARY_INHERITED_RULE: Applies to every new session in Workspace A.',
      knowledgeLibraryIds: [lib1.id, lib2.id],
      skillNames: ['ordinary-skill'],
    })

    // 1. Ordinary new session created directly via ctx.agents.create (NOT submitComposer) inherits project config automatically!
    const ordinaryHandle = await ctx.agents.create({
      sessionId: SessionId('ordinary-direct-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: folderA },
    })
    try {
      // Serial agent/created hook binds BEFORE create() resolves (zero race)!
      expect(ordinaryHandle.agent.session.snapshotEvents().some(e => e.type === 'project/session-bound')).toBe(true)
      const akSnapImmediate = ctx.sessionProjections.snapshot(ordinaryHandle.agent.session, ['askKnowledgeBindings']).values
      expect((akSnapImmediate.askKnowledgeBindings ?? []).map(b => b.libraryId)).toEqual([lib1.id, lib2.id])

      ordinaryHandle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Hello from an ordinary session' }],
        source: { kind: 'user' },
      }))
      await new Promise<void>((resolve) => {
        if (captured.length >= 1 && ordinaryHandle.agent.status === 'idle') {
          resolve()
          return
        }
        const off = ctx.on('agent/status', ({ agent, status }) => {
          if (agent.session.id === ordinaryHandle.agent.session.id && status === 'idle' && captured.length >= 1) {
            off()
            resolve()
          }
        })
      })
      expect(captured.length).toBeGreaterThanOrEqual(1)
      const renderedOrdinary = `${captured[0]!.system ?? ''}\n${JSON.stringify(captured[0]!.messages)}`
      expect(renderedOrdinary).toContain('ORDINARY_INHERITED_RULE: Applies to every new session in Workspace A.')
      expect(renderedOrdinary).toContain('ORDINARY_SKILL_BODY')
    } finally {
      await ordinaryHandle.dispose()
    }

    // 2. Composer uses genuine AgentDefaultModel selection (`configured-default-v1`)!
    const composed = await ctx.projectWorkspaces.submitComposer({
      workspaceId: wsA.id,
      prompt: 'Use configured default model',
    })
    const composedAgent = ctx.agents.get(composed.sessionId)!
    if (composedAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const off = ctx.on('agent/status', ({ agent, status }) => {
          if (agent.session.id === composedAgent.session.id && status === 'idle') {
            off()
            resolve()
          }
        })
        if (composedAgent.status === 'idle') {
          off()
          resolve()
        }
      })
    }
    expect(captured.some(req => req.model === 'configured-default-v1')).toBe(true)

    // 3. Targeting an existing session belonging to Workspace B MUST fail membership validation
    // BEFORE mention resolution (missing @asset must NOT trigger MENTION_TARGET_NOT_FOUND), mutation, or dispatch!
    const wsBSession = await ctx.agents.create({
      sessionId: SessionId('ws-b-foreign-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: folderB },
    })
    try {
      await wsB.attachSession(wsBSession.agent.session.id)
      const eventsBefore = wsBSession.agent.session.snapshotEvents().length
      const callsBefore = captured.length
      await expect(ctx.projectWorkspaces.submitComposer({
        workspaceId: wsA.id,
        sessionId: wsBSession.agent.session.id,
        prompt: 'Cross-workspace attempt with @asset:nonexistent-file.md',
      })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(wsBSession.agent.session.snapshotEvents().length).toBe(eventsBefore)
      expect(captured.length).toBe(callsBefore)

      // 4. Targeting an existing session attached to wsA whose immutable binding belongs to wsB MUST also reject BEFORE mentions/mutation!
      const seeded = ctx.sessions.prepare(SessionId('ws-a-seeded-mismatch'), {
        meta: { cwd: folderA },
      })
      seeded.append('project/session-bound', {
        workspaceId: wsB.id,
        projectTitle: 'Workspace B',
        bundleRevision: 1,
        instructions: 'Foreign binding',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: false,
        boundAt: 1_700_000_000_000,
      })
      const detachSeeded = ctx.sessions.enter(seeded)
      ctx.sessions.announce(seeded)
      try {
        await wsA.attachSession(seeded.id)
        const seededCountBefore = seeded.snapshotEvents().length
        await expect(ctx.projectWorkspaces.submitComposer({
          workspaceId: wsA.id,
          sessionId: seeded.id,
          prompt: 'Mismatched binding with @asset:nonexistent-file.md',
        })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
        expect(seeded.snapshotEvents().length).toBe(seededCountBefore)
      } finally {
        detachSeeded()
      }
    } finally {
      await wsBSession.dispose()
    }
  })

  it('compensates Ask Knowledge leases and workspace session attachment on setup failure and refuses dispatch when no agent factory is available', async () => {
    // Case A: Ask Knowledge attach fails mid-way -> rolls back first lease, detaches session, leaves zero orphaned sessions!
    const { ctx } = await bootHost({ mountAskKnowledge: true })
    const folder = join(tempRoot, 'rollback-project')
    await mkdir(folder, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(folder, 'Rollback Project')
    const validLib = await ctx.askKnowledge.createLibrary({ displayName: 'Valid Library' })

    await ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'Rollback test instructions',
      knowledgeLibraryIds: [validLib.id, 'lib-does-not-exist'],
    })

    const sessionsBefore = ctx.sessions.list().map(s => s.id)
    await expect(ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      prompt: 'This must roll back completely on missing 2nd library',
    })).rejects.toThrow()

    expect(ctx.workspaceRegistry.get(ws.id)?.sessionIds ?? []).toEqual([])
    expect(ctx.sessions.list().map(s => s.id)).toEqual(sessionsBefore)
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'local-owner' })).toEqual([])

    // Case B: No agent factory available -> fails loud instead of returning dispatched: false as success!
    const noAgentBoot = await bootHost({ mountAgentLoop: false })
    const folderNoAgent = join(tempRoot, 'no-agent-project')
    await mkdir(folderNoAgent, { recursive: true })
    const wsNoAgent = await noAgentBoot.ctx.workspaceRegistry.create(folderNoAgent, 'No Agent Project')
    await expect(noAgentBoot.ctx.projectWorkspaces.submitComposer({
      workspaceId: wsNoAgent.id,
      prompt: 'Cannot dispatch without an active agent factory',
    })).rejects.toThrow()
    expect(noAgentBoot.ctx.workspaceRegistry.get(wsNoAgent.id)?.sessionIds ?? []).toEqual([])
  })

  it('reconciles PROJECT_PLAN.md with transactional 3-way fencing, round-trips titles/blockquotes/cleared descriptions, and truncates UTF-8 @assets cleanly', async () => {
    const { ctx } = await bootHost({ maxMentionAssetBytes: 256 })
    const folder = join(tempRoot, 'reconcile-3way')
    await mkdir(folder, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(folder, 'Reconcile 3-Way')
    await ctx.projectWorkspaces.updateBundle({ workspaceId: ws.id, expectedRevision: 0, planExportEnabled: true })

    // 1. Non-overlapping concurrent edits: SQLite edits Card A, file edits Card B -> reconcile preserves BOTH!
    const cardA = await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Fix login (@urgent)',
      description: 'Line one\n\nLine three',
      assigneeKind: 'member',
      assigneeLabel: 'Alice',
    })
    const cardB = await ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 1,
      title: 'Second card',
      description: 'Remove me externally',
    })
    const planPath = join(folder, PROJECT_PLAN_FILENAME)
    await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id })
    const exportedText = await readFile(planPath, 'utf8')
    expect(exportedText).toContain('Fix login (@urgent)')
    expect(exportedText).toContain('  - Assignee: Alice')
    expect(exportedText).toContain('  > Line one\n  > \n  > Line three')

    // Edit Card A in SQLite while external editor changes Card B's title and deletes Card B's description!
    await ctx.projectWorkspaces.updatePlanCard({
      workspaceId: ws.id,
      cardId: cardA.card.cardId,
      expectedRevision: cardA.card.revision,
      title: 'Newer edit in UI (@urgent)',
    })
    const externallyEdited = exportedText
      .replace('Second card', 'External change')
      .replace('  > Remove me externally\n', '')
    await writeFile(planPath, externallyEdited, 'utf8')

    const merged = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id, mode: 'reconcile' })
    expect(merged.status).toBe('reconciled')
    const boardAfterMerge = await ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id })
    const mergedA = boardAfterMerge.cards.find(c => c.cardId === cardA.card.cardId)
    const mergedB = boardAfterMerge.cards.find(c => c.cardId === cardB.card.cardId)
    expect(mergedA?.title).toBe('Newer edit in UI (@urgent)')
    expect(mergedA?.description).toBe('Line one\n\nLine three')
    expect(mergedB?.title).toBe('External change')
    expect(mergedB?.description).toBe('')

    // 2. Overlapping concurrent edit on Card A -> fails atomically leaving BOTH SQLite and file untouched!
    const freshExport = await readFile(planPath, 'utf8')
    if (mergedA === undefined) throw new Error('expected mergedA')
    await ctx.projectWorkspaces.updatePlanCard({
      workspaceId: ws.id,
      cardId: cardA.card.cardId,
      expectedRevision: mergedA.revision,
      title: 'SQLite concurrent win',
    })
    const conflictingFile = freshExport.replace('Newer edit in UI (@urgent)', 'File concurrent clash')
    await writeFile(planPath, conflictingFile, 'utf8')
    await expect(ctx.projectWorkspaces.exportPlanMarkdown({
      workspaceId: ws.id,
      mode: 'reconcile',
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect((await ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id })).cards.find(c => c.cardId === cardA.card.cardId)?.title)
      .toBe('SQLite concurrent win')
    expect(await readFile(planPath, 'utf8')).toBe(conflictingFile)

    // 3. Malformed bullet line rejects with INVALID_INPUT leaving both SQLite and file untouched!
    const malformedFile = `${freshExport}\n- [ ] Unregistered bullet without metadata\n`
    await writeFile(planPath, malformedFile, 'utf8')
    await expect(ctx.projectWorkspaces.exportPlanMarkdown({
      workspaceId: ws.id,
      mode: 'reconcile',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(await readFile(planPath, 'utf8')).toBe(malformedFile)

    // 4. External card removal conflicts with REVISION_CONFLICT leaving both SQLite and file untouched!
    const removedCardFile = freshExport.replace(/^-\s+\[ \].*External change.*$/m, '')
    await writeFile(planPath, removedCardFile, 'utf8')
    await expect(ctx.projectWorkspaces.exportPlanMarkdown({
      workspaceId: ws.id,
      mode: 'reconcile',
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect(await readFile(planPath, 'utf8')).toBe(removedCardFile)

    // 5. Explicit overwrite regenerates cleanly from SQLite!
    const overwritten = await ctx.projectWorkspaces.exportPlanMarkdown({ workspaceId: ws.id, mode: 'overwrite' })
    expect(overwritten.status).toBe('exported')
    expect(await readFile(planPath, 'utf8')).toContain('SQLite concurrent win')

    // 6. Multibyte UTF-8 @asset truncation produces zero U+FFFD replacement characters!
    await writeFile(join(folder, 'cjk.txt'), '中'.repeat(120), 'utf8')
    const resolved = await ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: 'Inspect @asset:cjk.txt',
    })
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.resolvedContent).not.toContain('\uFFFD')
    expect(resolved[0]?.resolvedContent).toContain('[... truncated at 256 bytes]')
    expect(resolved[0]?.resolvedContent.startsWith('中'.repeat(85))).toBe(true)
  })

  it('enforces shared session privacy isolation, retroactive activity hiding, unverified link withholding, and authoritative deleted-workspace fail-closed behavior', async () => {
    const { ctx } = await bootHost()
    const folder = join(tempRoot, 'privacy-isolation')
    await mkdir(folder, { recursive: true })
    const ws = await ctx.workspaceRegistry.create(folder, 'Privacy Space')

    // 1. Ordinary session attached to workspace defaults private, appears in local sessions, and its link is withheld on shared cards!
    const ordinaryId = SessionId('ordinary-local-private')
    const ordinarySession = ctx.sessions.prepare(ordinaryId, { meta: { cwd: folder } })
    const detachOrdinary = ctx.sessions.enter(ordinarySession)
    ctx.sessions.announce(ordinarySession)
    try {
      await ws.attachSession(ordinaryId)
      const boundOrdinary = ctx.sessionProjections.snapshot(ordinarySession, ['projectSessionBinding']).values.projectSessionBinding
      expect(boundOrdinary?.workspaceId).toBe(ws.id)
      expect(boundOrdinary?.isPrivate).toBe(true)

      const unrecordedId = SessionId('unrecorded-external-sess')
      await ctx.projectWorkspaces.createPlanCard({
        workspaceId: ws.id,
        expectedRevision: 0,
        title: 'Shared card with private link',
        linkedSessionId: ordinaryId,
        isPrivate: false,
      })
      await ctx.projectWorkspaces.createPlanCard({
        workspaceId: ws.id,
        expectedRevision: 1,
        title: 'Shared card with unrecorded link',
        linkedSessionId: unrecordedId,
        isPrivate: false,
      })

      const sharedBoard = await ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id, audience: 'shared' })
      expect(sharedBoard.cards.every(card => card.linkedSessionId === undefined)).toBe(true)
      const localOverview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(localOverview.sessions.some(s => s.sessionId === ordinaryId && s.isPrivate)).toBe(true)
      expect(localOverview.sharedSessions.some(s => s.sessionId === ordinaryId)).toBe(false)

      // 2. Public card reclassified private (and later deleted) vanishes from sharedActivity while local-owner retains history!
      const sensitive = await ctx.projectWorkspaces.createPlanCard({
        workspaceId: ws.id,
        expectedRevision: 2,
        title: 'Sensitive Launch Title',
        isPrivate: false,
      })
      await ctx.projectWorkspaces.updatePlanCard({
        workspaceId: ws.id,
        cardId: sensitive.card.cardId,
        expectedRevision: sensitive.card.revision,
        isPrivate: true,
      })
      const ovAfterPrivate = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(JSON.stringify(ovAfterPrivate.sharedActivity)).not.toContain('Sensitive Launch Title')
      expect(JSON.stringify(ovAfterPrivate.sharedActivity)).not.toContain(sensitive.card.cardId)
      expect(JSON.stringify(ovAfterPrivate.activity)).toContain('Sensitive Launch Title')

      // 3. Explicitly shared session (isPrivate: false) CANNOT query/mutate/mention private cards!
      const sharedSubmitted = await ctx.projectWorkspaces.submitComposer({
        workspaceId: ws.id,
        prompt: 'Shared session turn',
        isPrivate: false,
      })
      const sharedAgent = ctx.agents.get(sharedSubmitted.sessionId)
      if (sharedAgent === undefined) throw new Error('expected sharedAgent')
      if (sharedAgent.status !== 'idle') {
        await new Promise<void>((resolve) => {
          const stop = ctx.on('agent/status', ({ agent, status }) => {
            if (agent.id === sharedAgent.id && status === 'idle') {
              stop()
              resolve()
            }
          })
        })
      }
      const queryRes = await ctx.tools.execute({
        callId: ToolCallId('shared-query-priv'),
        name: 'project_plan_query',
        arguments: { audience: 'local-owner' },
        agent: sharedAgent,
        signal: new AbortController().signal,
      })
      expect(queryRes.isError).toBe(false)
      const queryVal = queryRes.value as { audience: string; cards: Array<{ cardId: string }> }
      expect(queryVal.audience).toBe('shared')
      expect(queryVal.cards.some(c => c.cardId === sensitive.card.cardId)).toBe(false)

      const mutatePrivRes = await ctx.tools.execute({
        callId: ToolCallId('shared-mut-priv'),
        name: 'project_plan_mutate',
        arguments: {
          action: 'update',
          cardId: sensitive.card.cardId,
          expectedRevision: 2,
          title: 'Leaked',
        },
        agent: sharedAgent,
        signal: new AbortController().signal,
      })
      expect(mutatePrivRes.isError).toBe(true)

      const createPrivRes = await ctx.tools.execute({
        callId: ToolCallId('shared-create-priv'),
        name: 'project_plan_mutate',
        arguments: {
          action: 'create',
          expectedRevision: ovAfterPrivate.plan.boardRevision,
          title: 'Must fail',
          isPrivate: true,
        },
        agent: sharedAgent,
        signal: new AbortController().signal,
      })
      expect(createPrivRes.isError).toBe(true)

      await expect(ctx.projectWorkspaces.submitComposer({
        workspaceId: ws.id,
        sessionId: sharedSubmitted.sessionId,
        prompt: `Leak @todo:${sensitive.card.cardId}`,
      })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })

      // 4. Delete ws and re-add replacement at the EXACT SAME folder -> old bound session (even initially unconfigured!)
      // fails closed on project_plan_query/mutate/submitComposer with zero fallback to replacement workspace!
      const unconfiguredAgent = await ctx.agents.create({
        sessionId: SessionId('unconfigured-old-bound'),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: folder },
      })
      try {
        expect(await ctx.workspaceRegistry.delete(ws.id)).toBe(true)
        const replacement = await ctx.workspaceRegistry.create(folder, 'Replacement Space')
        await ctx.projectWorkspaces.createPlanCard({
          workspaceId: replacement.id,
          expectedRevision: 0,
          title: 'Replacement secret card',
        })
        const oldQuery = await ctx.tools.execute({
          callId: ToolCallId('old-bound-query'),
          name: 'project_plan_query',
          arguments: {},
          agent: unconfiguredAgent.agent,
          signal: new AbortController().signal,
        })
        expect(oldQuery.isError).toBe(true)
        expect(JSON.stringify(oldQuery.content)).not.toContain('Replacement secret card')

        await expect(ctx.projectWorkspaces.submitComposer({
          workspaceId: replacement.id,
          sessionId: unconfiguredAgent.agent.session.id,
          prompt: 'Must not attach to replacement',
        })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      } finally {
        await unconfiguredAgent.dispose()
      }
    } finally {
      detachOrdinary()
    }
  })

  it('continues a cold listed project task after Host restart via SessionController without eager activation, preserving pinned context and durable revocations', async () => {
    const dshHome = join(tempRoot, 'cold-restart-home')
    const folder = join(tempRoot, 'cold-restart-ws')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'ORIGINAL_NOTES_BEFORE_DELETE', 'utf8')

    // Boot 1: create workspace, configure instructions, create private card, submit turn 1, grant+revoke permission.
    const boot1Requests: GenerateOptions[] = []
    const boot1 = await bootHost({
      dshHome,
      workspaceRoot: folder,
      llmRequests: boot1Requests,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Cold Restart Project')
    const b1 = await boot1.ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'PINNED_BRIEF_V1',
    })
    const privCard = await boot1.ctx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'PRIVATE_CARD_COLD',
      isPrivate: true,
    })
    const first = await boot1.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      title: 'Cold Restart Task',
      isPrivate: true,
      prompt: `FIRST_TURN @资产:notes.md @待办:${privCard.card.cardId}`,
    })
    expect(first.dispatched).toBe(true)
    const firstAgent = boot1.ctx.agents.get(first.sessionId)
    if (firstAgent === undefined) throw new Error('expected firstAgent')
    if (firstAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = boot1.ctx.on('agent/status', ({ agent, status }) => {
          if (agent.id === firstAgent.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
    }
    expect(JSON.stringify(boot1Requests[0])).toContain('PINNED_BRIEF_V1')
    expect(JSON.stringify(boot1Requests[0])).toContain('ORIGINAL_NOTES_BEFORE_DELETE')
    expect(JSON.stringify(boot1Requests[0])).toContain('PRIVATE_CARD_COLD')

    // Issue and durably revoke a task grant before restart.
    const grant = await boot1.ctx.permissionPresets.grantScopedPermission({
      workspaceId: ws.id,
      scope: 'task',
      sessionId: first.sessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 600_000,
    })
    await boot1.ctx.permissionPresets.revokeScopedPermission(grant.grantId)

    // Mutate project bundle instructions & delete the original @asset file before restart.
    await boot1.ctx.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: b1.revision,
      instructions: 'CHANGED_BRIEF_V2',
    })
    await unlink(join(folder, 'notes.md'))

    // Simulate full companion restart by disposing Boot 1 completely.
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Boot 2 on the exact same $DSH_HOME!
    const boot2Requests: GenerateOptions[] = []
    const boot2 = await bootHost({
      dshHome,
      workspaceRoot: folder,
      llmRequests: boot2Requests,
      mountSessionController: true,
      mountPermissions: true,
    })

    // 1. Plain reads (getOverview, inspect) list the cold task and NEVER activate any agent or call the model!
    const coldOverview = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(coldOverview.sessions.some(s => s.sessionId === first.sessionId)).toBe(true)
    expect(coldOverview.sharedSessions.some(s => s.sessionId === first.sessionId)).toBe(false)
    expect(boot2.ctx.agents.get(first.sessionId)).toBeUndefined()
    expect(boot2Requests).toHaveLength(0)

    // 2. Pre-resume guards reject BEFORE activating the cold agent!
    await expect(boot2.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: SessionId('nonexistent-cold-session'),
      prompt: 'Must reject',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(boot2.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: first.sessionId,
      isPrivate: false,
      prompt: 'Contradicting visibility must reject before resume',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Detach membership temporarily -> cold follow-up rejects BEFORE resuming!
    const wsLive = boot2.ctx.workspaceRegistry.get(ws.id)
    if (wsLive === undefined) throw new Error('expected live ws')
    await wsLive.detachSession(first.sessionId)
    await expect(boot2.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: first.sessionId,
      isPrivate: true,
      prompt: 'Detached session must reject before resume',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(boot2.ctx.agents.get(first.sessionId)).toBeUndefined()
    await wsLive.attachSession(first.sessionId)

    // 3. Valid cold follow-up resumes the EXACT same task with pinned instructions, deleted @asset replay, and revoked grants!
    const resumedTurn = await boot2.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: first.sessionId,
      isPrivate: true,
      prompt: 'SECOND_COLD_TURN',
    })
    expect(resumedTurn.createdSession).toBe(false)
    expect(resumedTurn.dispatched).toBe(true)
    expect(resumedTurn.sessionId).toBe(first.sessionId)
    const resumedAgent = boot2.ctx.agents.get(first.sessionId)
    if (resumedAgent === undefined) throw new Error('expected resumedAgent')
    if (resumedAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = boot2.ctx.on('agent/status', ({ agent, status }) => {
          if (agent.id === resumedAgent.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
    }
    expect(boot2Requests).toHaveLength(1)
    const turn2Payload = JSON.stringify(boot2Requests[0])
    expect(turn2Payload).toContain('SECOND_COLD_TURN')
    expect(turn2Payload).toContain('PINNED_BRIEF_V1')
    expect(turn2Payload).toContain('ORIGINAL_NOTES_BEFORE_DELETE')
    expect(turn2Payload).not.toContain('CHANGED_BRIEF_V2')
    // Revoked grant stays revoked after cold continuation!
    expect(boot2.ctx.sandboxPolicy.resolve({ session: resumedAgent.session, capability: 'filesystem' }).mode).toBe('read-only')
  })

  it('mounts the default AgentPresetRegistry preset on project-created sessions with full tool parity, model routing, and cold-restart parity', async () => {
    const dshHome = join(tempRoot, 'preset-parity-home')
    const folder = join(tempRoot, 'preset-parity-ws')
    await mkdir(folder, { recursive: true })

    async function bootPresetHost(requests: GenerateOptions[]) {
      const ctx = new Context()
      contexts.push(ctx)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(Loader)
      // Scoped preset plugin contributing three preset-only tools and a prompt section.
      ctx.loader.builtins.standardPresetTools = {
        inject: ['tools', 'systemPrompt'],
        apply(child: Context) {
          for (const toolName of ['preset_read', 'preset_bash', 'preset_search']) {
            child.effect(() => child.tools.register({
              name: toolName,
              description: `Standard preset tool ${toolName}`,
              parameters: { type: 'object', properties: {}, additionalProperties: false },
              output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] },
              execute: async () => toolName,
            }))
          }
          child.effect(() => child.systemPrompt.section({
            name: 'preset:standard',
            order: 15,
            text: 'STANDARD_PRESET_MARKER',
          }))
        },
      }
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
      await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
      await ctx.plugin(WorkspaceRegistry)
      await ctx.plugin(SkillRegistry)
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-a' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
      await ctx.agentPresets.register({
        id: 'standard',
        name: 'Standard',
        plugins: [{ id: 'std-tools', name: 'cordis:standardPresetTools' }],
      })
      const adapter = new MockAdapter([
        (req) => { requests.push(req); return textResponse('ok-1') },
        (req) => { requests.push(req); return textResponse('ok-2') },
        (req) => { requests.push(req); return textResponse('ok-3') },
        (req) => { requests.push(req); return textResponse('ok-4') },
      ])
      adapter.listModels = async () => [
        { provider: 'mock', id: 'mock-a', name: 'Mock A' },
        { provider: 'mock', id: 'mock-b', name: 'Mock B' },
      ]
      ctx.llm.registerAdapter(['mock'], adapter)
      await ctx.plugin(TypertRegistry)
      class LocalSessionQuery extends SessionQueryEngine {
        override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
        override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
      }
      new LocalSessionQuery(ctx)
      await ctx.plugin(LocalFileSystem, { cwd: folder })
      ctx.provide('attachments', {
        admitPromptContent: async (content: unknown) => content,
        imageLimits: {
          maxImageBytes: 1_048_576,
          maxImagesPerMessage: 4,
          maxMessageImageBytes: 4_194_304,
          maxImagePixels: 4_000_000,
          maxImageDimension: 4096,
          mediaTypes: ['image/png'],
        },
      } as never)
      ctx.provide('fileUploads', {
        registerAgentResolver: () => () => {},
        resolve: () => undefined,
        bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
        retirePrompt: () => {},
      } as never)
      await ctx.plugin(SessionController, { nativeOpen: false })
      await ctx.plugin(DesktopProjectWorkspaceProvider, {
        projectsRoot: join(dshHome, 'project-workspaces'),
      })
      return ctx
    }

    const waitIdle = async (ctx: Context, sessionId: SessionId) => {
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) throw new Error(`missing agent for ${sessionId}`)
      if (agent.status === 'idle') return agent
      await new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: a, status }) => {
          if (a.id === agent.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
      return agent
    }

    const toolNamesOf = (req: GenerateOptions): string[] =>
      (req.tools ?? []).map(t => t.name).sort()

    // Boot 1: ordinary SessionController session vs project submitComposer session.
    const boot1Reqs: GenerateOptions[] = []
    const ctx1 = await bootPresetHost(boot1Reqs)
    const ws = await ctx1.workspaceRegistry.create(folder, 'Preset Parity Project')
    await ctx1.projectWorkspaces.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'PRESET_PARITY_BRIEF',
    })

    // 1. Ordinary session created via SessionController.create + prompt.
    const ordinaryId = SessionId('ordinary-preset-session')
    const createdOrdinary = await ctx1.sessionController.create({ sessionId: ordinaryId, cwd: folder })
    expect(createdOrdinary.sessionId).toBe(ordinaryId)
    await ctx1.sessionController.prompt(
      {
        sessionId: ordinaryId,
        requestId: 'req-ordinary-1' as SessionRequestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'ORDINARY_TURN' }],
      },
      new AbortController().signal,
    )
    await waitIdle(ctx1, ordinaryId)
    expect(boot1Reqs).toHaveLength(1)
    const ordinaryTools = toolNamesOf(boot1Reqs[0]!)
    expect(ordinaryTools).toContain('preset_read')
    expect(ordinaryTools).toContain('preset_bash')
    expect(ordinaryTools).toContain('preset_search')
    expect(ordinaryTools).toContain('project_plan_query')

    // 2. Project session created via submitComposer MUST have exact tool parity on Turn 1!
    const projectTurn1 = await ctx1.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      prompt: 'PROJECT_TURN_1',
      title: 'Preset Parity Task',
    })
    expect(projectTurn1.createdSession).toBe(true)
    expect(projectTurn1.dispatched).toBe(true)
    const projectAgent1 = await waitIdle(ctx1, projectTurn1.sessionId)
    expect(projectAgent1.session.header.agentPreset).toBe('standard')
    expect(boot1Reqs).toHaveLength(2)
    const projectTurn1Tools = toolNamesOf(boot1Reqs[1]!)
    expect(projectTurn1Tools).toEqual(ordinaryTools)
    expect(JSON.stringify(boot1Reqs[1])).toContain('STANDARD_PRESET_MARKER')
    expect(JSON.stringify(boot1Reqs[1])).toContain('PRESET_PARITY_BRIEF')

    // 3. Model routing via SessionController.selectModel works on the project-created session!
    await ctx1.sessionController.selectModel({
      sessionId: projectTurn1.sessionId,
      provider: 'mock',
      model: 'mock-b',
    })
    await ctx1.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: projectTurn1.sessionId,
      prompt: 'PROJECT_TURN_2_MODEL_B',
    })
    await waitIdle(ctx1, projectTurn1.sessionId)
    expect(boot1Reqs).toHaveLength(3)
    expect(boot1Reqs[2]!.model).toBe('mock-b')
    expect(toolNamesOf(boot1Reqs[2]!)).toEqual(ordinaryTools)

    // 4. Restart Host and continue cold -> exact same preset tool parity and model routing!
    await ctx1.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx1), 1)
    const boot2Reqs: GenerateOptions[] = []
    const ctx2 = await bootPresetHost(boot2Reqs)
    await ctx2.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      sessionId: projectTurn1.sessionId,
      prompt: 'PROJECT_TURN_3_AFTER_RESTART',
    })
    const projectAgent2 = await waitIdle(ctx2, projectTurn1.sessionId)
    expect(projectAgent2.session.header.agentPreset).toBe('standard')
    expect(boot2Reqs).toHaveLength(1)
    expect(boot2Reqs[0]!.model).toBe('mock-b')
    expect(toolNamesOf(boot2Reqs[0]!)).toEqual(ordinaryTools)
    expect(JSON.stringify(boot2Reqs[0])).toContain('STANDARD_PRESET_MARKER')
  })

  it('surfaces unexpired workspace and task grants across restart before any follow-up and allows cold task granting and revocation via real DesktopProjectWorkspaceRemote', async () => {
    const dshHome = join(tempRoot, 'cold-grants-remote-home')
    const folder = join(tempRoot, 'cold-grants-remote-ws')
    await mkdir(folder, { recursive: true })
    const now = 1_700_200_000_000

    // Boot 1: create project task, issue BOTH a task grant (filesystem) and workspace grant (command).
    const boot1Reqs: GenerateOptions[] = []
    const boot1 = await bootHost({
      dshHome,
      workspaceRoot: folder,
      llmRequests: boot1Reqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    boot1.ctx.sandboxPolicy.setClock(() => now)
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Cold Grants Remote Project')
    const submitted = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Cold Grant Task',
      isPrivate: true,
      prompt: 'FIRST_TURN_COLD_GRANT',
    })
    const a1 = boot1.ctx.agents.get(submitted.sessionId)
    if (a1 !== undefined && a1.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = boot1.ctx.on('agent/status', ({ agent, status }) => {
          if (agent.id === a1.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
    }

    const taskGrant = await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
      workspaceId: ws.id,
      scope: 'task',
      sessionId: submitted.sessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 600_000,
    })
    const wsGrant = await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
      workspaceId: ws.id,
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 600_000,
    })

    // Full Host restart on the exact same $DSH_HOME.
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    const boot2Reqs: GenerateOptions[] = []
    const boot2 = await bootHost({
      dshHome,
      workspaceRoot: folder,
      llmRequests: boot2Reqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    boot2.ctx.sandboxPolicy.setClock(() => now)

    // 1. BEFORE any follow-up: getOverview lists BOTH unexpired grants with ZERO model calls and ZERO agent activation!
    const preSendOverview = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(preSendOverview.activeGrants.map(g => g.grantId).sort()).toEqual([taskGrant.grantId, wsGrant.grantId].sort())
    expect(boot2.ctx.agents.get(submitted.sessionId)).toBeUndefined()
    expect(boot2Reqs).toHaveLength(0)

    // 2. Granting a NEW task permission on the cold listed task succeeds BEFORE any follow-up with ZERO model calls!
    const coldTaskGrant = await boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
      workspaceId: ws.id,
      scope: 'task',
      sessionId: submitted.sessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })
    expect(boot2.ctx.agents.get(submitted.sessionId)).toBeUndefined()
    expect(boot2Reqs).toHaveLength(0)

    // 3. Revoking the earlier task grant AND workspace grant while cold immediately removes them and prevents revival!
    await boot2.ctx.desktopProjectWorkspace.revokeScopedPermission({ grantId: taskGrant.grantId })
    await boot2.ctx.desktopProjectWorkspace.revokeScopedPermission({ grantId: wsGrant.grantId })
    const afterRevokeOverview = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterRevokeOverview.activeGrants.map(g => g.grantId)).toEqual([coldTaskGrant.grantId])
    expect(boot2Reqs).toHaveLength(0)

    // 4. Now send first follow-up -> resumes cold task: ONLY coldTaskGrant (filesystem) applies; revoked wsGrant (command) stays read-only!
    await boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: submitted.sessionId,
      isPrivate: true,
      prompt: 'FOLLOWUP_AFTER_COLD_GRANT',
    })
    const resumedAgent = boot2.ctx.agents.get(submitted.sessionId)
    if (resumedAgent === undefined) throw new Error('expected resumedAgent')
    if (resumedAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = boot2.ctx.on('agent/status', ({ agent, status }) => {
          if (agent.id === resumedAgent.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
    }
    expect(boot2Reqs).toHaveLength(1)
    expect(boot2.ctx.sandboxPolicy.resolve({ session: resumedAgent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(boot2.ctx.sandboxPolicy.resolve({ session: resumedAgent.session, capability: 'command' }).mode).toBe('read-only')
    const postSendOverview = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(postSendOverview.activeGrants.map(g => g.grantId)).toEqual([coldTaskGrant.grantId])

    // 5. Removing and re-adding the workspace at the same path immediately clears old grants before and after reload!
    await boot2.ctx.workspaceRegistry.delete(ws.id)
    const replacementWs = await boot2.ctx.workspaceRegistry.create(folder, 'Readded Folder')
    const readdedOverview = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: replacementWs.id })
    expect(readdedOverview.activeGrants).toEqual([])
    expect(boot2.ctx.sandboxPolicy.resolve({ session: resumedAgent.session, capability: 'filesystem' }).mode).toBe('read-only')
  })

  it('resolves all punctuated filenames and card titles end-to-end across localized zh and en mention serialization', async () => {
    const { ctx } = await bootHost()
    const folder = join(tempRoot, 'punct-assets-ws')
    await mkdir(folder, { recursive: true })
    const filenames = [
      '项目计划（初稿）.md',
      'report(v2).md',
      'notes[1].md',
      'data,2026.csv',
      'Goal "Alpha" 1.md',
      'read me.txt',
      'quarter;brief.md',
      '简报【春】.md',
    ]
    for (const filename of filenames) {
      await writeFile(join(folder, filename), `Body of ${filename}\n`, 'utf8')
    }
    const ws = await ctx.workspaceRegistry.create(folder, 'Punctuation Assets')
    const cardCreated = await ctx.desktopProjectWorkspace.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: '里程碑（一）',
    })

    const { formatLocalizedMentionToken, canonicalizeMentionToken, parseProjectMentions } = await import('@deepseek-ai/dsh-experimental-project-workspace')
    for (const locale of ['zh-CN', 'en-US'] as const) {
      for (const filename of filenames) {
        const inserted = formatLocalizedMentionToken('asset', filename, locale)
        const expectedCanonical = canonicalizeMentionToken('asset', filename)
        const parsed = parseProjectMentions(inserted)
        expect(parsed).toHaveLength(1)
        expect(parsed[0]?.target).toBe(filename)
        expect(parsed[0]?.canonicalToken).toBe(expectedCanonical)

        const resolved = await ctx.projectWorkspaces.resolveMentions({
          workspaceId: ws.id,
          text: locale === 'zh-CN' ? `请审阅${inserted}。` : `Please review (${inserted}), thanks.`,
          audience: 'local-owner',
        })
        expect(resolved).toHaveLength(1)
        expect(resolved[0]?.targetId).toBe(filename)
        expect(resolved[0]?.canonicalToken).toBe(expectedCanonical)
        expect(resolved[0]?.resolvedContent).toContain(`Body of ${filename}`)
      }

      const todoToken = formatLocalizedMentionToken('todo', cardCreated.card.title, locale)
      const todoResolved = await ctx.projectWorkspaces.resolveMentions({
        workspaceId: ws.id,
        text: `Check ${todoToken}`,
        audience: 'local-owner',
      })
      expect(todoResolved).toHaveLength(1)
      expect(todoResolved[0]?.targetId).toBe(cardCreated.card.cardId)
      expect(todoResolved[0]?.label).toBe('里程碑（一）')
    }
  })

  it('preserves exact POSIX file identity (outer spaces, literal backslash, kb: collision disambiguation), enforces containment, and replays exact bytes after mutation/deletion', async () => {
    const captured: GenerateOptions[] = []
    const { ctx } = await bootHost({ mountAskKnowledge: true, llmRequests: captured })
    const folder = join(tempRoot, 'exact-asset-identity-ws')
    const outsideFile = join(tempRoot, 'outside-secret.txt')
    await mkdir(join(folder, 'draft'), { recursive: true })
    await writeFile(outsideFile, 'OUTSIDE_SECRET', 'utf8')
    await writeFile(join(folder, 'overview.txt'), 'UNSELECTED_PLAIN_OVERVIEW', 'utf8')
    await writeFile(join(folder, 'draft', 'overview.txt'), 'UNSELECTED_NESTED_DRAFT_OVERVIEW', 'utf8')
    await symlink(outsideFile, join(folder, 'escape-link.txt'))

    // Create an Ask Knowledge library whose id collides with a workspace file named `kb:<id>`.
    const createdLib = await ctx.askKnowledge.createLibrary({
      displayName: 'Collision Library',
    })
    const collidingFilename = `kb:${createdLib.id}`

    const targetFiles = [
      { name: '  overview.txt', body: 'SELECTED_LEADING_SPACES' },
      { name: 'overview.txt ', body: 'SELECTED_TRAILING_SPACE' },
      { name: 'draft\\overview.txt', body: 'SELECTED_LITERAL_BACKSLASH' },
      { name: 'brief:one.txt', body: 'SELECTED_PLAIN_COLON' },
      { name: 'kb:overview.txt', body: 'SELECTED_KB_PREFIX_FILE' },
      { name: collidingFilename, body: 'SELECTED_KB_COLLIDING_FILE' },
      { name: 'kb:  draft\\item (1).txt ', body: 'SELECTED_KB_SPACES_BACKSLASH_PUNCT' },
      { name: '..notes.txt', body: 'SELECTED_LEADING_DOUBLE_DOT' },
      { name: 'report(v2).md', body: 'SELECTED_PARENS' },
      { name: 'notes[1].md', body: 'SELECTED_BRACKETS' },
      { name: 'Goal "Alpha" 1.md', body: 'SELECTED_QUOTES' },
      { name: '项目计划（初稿）.md', body: 'SELECTED_CJK_PARENS' },
    ]
    for (const file of targetFiles) {
      await writeFile(join(folder, file.name), file.body, 'utf8')
    }

    const ws = await ctx.workspaceRegistry.create(folder, 'Exact Asset Identity')
    const overview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const {
      formatLocalizedMentionToken,
      formatWorkspaceFileAssetTarget,
      canonicalizeMentionToken,
    } = await import('@deepseek-ai/dsh-experimental-project-workspace')

    for (const file of targetFiles) {
      expect(overview.workspaceFiles.find(item => item.relativePath === file.name)?.relativePath).toBe(file.name)
      const pickerTarget = formatWorkspaceFileAssetTarget(file.name)
      for (const mode of ['zh-CN', 'en-US', 'explicit'] as const) {
        const token = mode === 'explicit'
          ? canonicalizeMentionToken('asset', pickerTarget)
          : formatLocalizedMentionToken('asset', pickerTarget, mode)
        const resolved = await ctx.projectWorkspaces.resolveMentions({
          workspaceId: ws.id,
          ...(mode === 'explicit'
            ? { text: 'Inspect.', explicitMentions: [{ kind: 'asset' as const, target: pickerTarget }] }
            : { text: `Inspect ${token}` }),
          audience: 'local-owner',
        })
        expect(resolved).toHaveLength(1)
        expect(resolved[0]?.targetId).toBe(file.name)
        expect(resolved[0]?.label).toBe(file.name)
        expect(resolved[0]?.resolvedContent).toBe(file.body)
      }
    }

    // Selecting nested `draft/overview.txt` reads ONLY the nested file, never literal `draft\overview.txt`.
    const nestedResolved = await ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: 'Read @asset:draft/overview.txt',
      audience: 'local-owner',
    })
    expect(nestedResolved[0]?.targetId).toBe('draft/overview.txt')
    expect(nestedResolved[0]?.resolvedContent).toBe('UNSELECTED_NESTED_DRAFT_OVERVIEW')

    // Raw `@asset:kb:overview.txt` stays strictly library syntax and NEVER silently falls back to reading file `kb:overview.txt`.
    await expect(ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: 'Read @asset:kb:overview.txt',
      audience: 'local-owner',
    })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })

    // Legitimate `@asset:kb:<id>` still resolves the Ask Knowledge library even when file `kb:<id>` exists!
    const libOnly = await ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: `Read @资产:kb:${createdLib.id}`,
      audience: 'local-owner',
    })
    expect(libOnly).toHaveLength(1)
    expect(libOnly[0]?.targetId).toBe(createdLib.id)
    expect(libOnly[0]?.resolvedContent).toContain(`Knowledge Library: Collision Library (${createdLib.id})`)
    expect(libOnly[0]?.resolvedContent).not.toContain('SELECTED_KB_COLLIDING_FILE')

    // Containment and invalid path guards reject traversal, symlinks, directories, empty segments, and NUL bytes.
    for (const unsafe of ['../outside-secret.txt', 'draft/../overview.txt', '/etc/passwd', './', '.', 'draft//overview.txt', 'escape-link.txt', 'foo\0bar.txt']) {
      await expect(ctx.projectWorkspaces.resolveMentions({
        workspaceId: ws.id,
        text: '',
        explicitMentions: [{ kind: 'asset', target: unsafe }],
      })).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
    }
    await expect(ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: '',
      explicitMentions: [{ kind: 'asset', target: 'draft' }],
    })).rejects.toMatchObject({ code: 'MENTION_TARGET_NOT_FOUND' })

    // Submit real composer prompt referencing outer-space file, literal-backslash file, `kb:` file, AND colliding `kb:` library together!
    const prompt = [
      'Review',
      formatLocalizedMentionToken('asset', formatWorkspaceFileAssetTarget('  overview.txt'), 'zh-CN'),
      formatLocalizedMentionToken('asset', formatWorkspaceFileAssetTarget('overview.txt '), 'en-US'),
      formatLocalizedMentionToken('asset', formatWorkspaceFileAssetTarget('draft\\overview.txt'), 'zh-CN'),
      formatLocalizedMentionToken('asset', formatWorkspaceFileAssetTarget(collidingFilename), 'zh-CN'),
      formatLocalizedMentionToken('asset', `kb:${createdLib.id}`, 'en-US'),
    ].join(' ')
    const submitted = await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt,
      isPrivate: true,
    })
    expect(submitted.dispatched).toBe(true)
    expect(submitted.resolvedMentions.map(m => m.targetId)).toEqual([
      '  overview.txt',
      'overview.txt ',
      'draft\\overview.txt',
      collidingFilename,
      createdLib.id,
    ])
    const agent = ctx.agents.get(submitted.sessionId) as Agent
    const waitForIdle = async (subject: Agent) => {
      if (subject.status === 'idle') return
      await new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: target, status }) => {
          if (target.id === subject.id && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
    }
    await waitForIdle(agent)
    expect(captured).toHaveLength(1)
    const firstTurnText = JSON.stringify(captured[0])
    expect(firstTurnText).toContain('SELECTED_LEADING_SPACES')
    expect(firstTurnText).toContain('SELECTED_TRAILING_SPACE')
    expect(firstTurnText).toContain('SELECTED_LITERAL_BACKSLASH')
    expect(firstTurnText).toContain('SELECTED_KB_COLLIDING_FILE')
    expect(firstTurnText).toContain(`Knowledge Library: Collision Library (${createdLib.id})`)
    expect(firstTurnText).not.toContain('UNSELECTED_PLAIN_OVERVIEW')
    expect(firstTurnText).not.toContain('UNSELECTED_NESTED_DRAFT_OVERVIEW')

    // Mutate and delete the source workspace files; second turn + cold session log replay preserve the EXACT resolved bytes!
    await writeFile(join(folder, '  overview.txt'), 'MUTATED_AFTER_TURN_1', 'utf8')
    await unlink(join(folder, 'draft\\overview.txt'))
    await unlink(join(folder, collidingFilename))
    const savedEvents = agent.session.snapshotEvents()
    const replayedMentions = savedEvents.reduce(
      (state, event) => projectMentionsProjectionDefinition.apply(state, event),
      projectMentionsProjectionDefinition.init(),
    )
    expect(replayedMentions.map(m => [m.targetId, m.resolvedContent])).toEqual([
      ['  overview.txt', 'SELECTED_LEADING_SPACES'],
      ['overview.txt ', 'SELECTED_TRAILING_SPACE'],
      ['draft\\overview.txt', 'SELECTED_LITERAL_BACKSLASH'],
      [collidingFilename, 'SELECTED_KB_COLLIDING_FILE'],
      [createdLib.id, expect.stringContaining(`Knowledge Library: Collision Library (${createdLib.id})`)],
    ])
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue with prior context.' }], source: { kind: 'user' } }))
    await waitForIdle(agent)
    expect(captured).toHaveLength(2)
    const secondTurnText = JSON.stringify(captured[1])
    expect(secondTurnText).toContain('SELECTED_LEADING_SPACES')
    expect(secondTurnText).toContain('SELECTED_LITERAL_BACKSLASH')
    expect(secondTurnText).toContain('SELECTED_KB_COLLIDING_FILE')
    expect(secondTurnText).not.toContain('MUTATED_AFTER_TURN_1')
  })

  it('flushes submitComposer and auto-bind durably before SQLite commit, blocks model calls on flush failure, coordinates cold grant/resume, resolves Chinese prose punctuation, and accepts valid connector placeholder examples', async () => {
    const captured: GenerateOptions[] = []
    const { ctx } = await bootHost({ mountAskKnowledge: true, llmRequests: captured })
    const folder = join(tempRoot, 'durable-composer-ws')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'NOTES_BODY', 'utf8')
    await writeFile(join(folder, 'second.md'), 'SECOND_BODY', 'utf8')
    await writeFile(join(folder, 'a.md'), 'FILE_A_BODY', 'utf8')
    await writeFile(join(folder, 'b.md'), 'FILE_B_BODY', 'utf8')
    await writeFile(join(folder, '一、总则.md'), 'ZH_ENUM_BODY', 'utf8')
    await writeFile(join(folder, '阶段一：调研.md'), 'ZH_COLON_BODY', 'utf8')

    const ws = await ctx.workspaceRegistry.create(folder, 'Durable Composer WS')
    const lib = await ctx.askKnowledge.createLibrary({ displayName: 'Durability Lib' })
    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'Survive abrupt stop',
      knowledgeLibraryIds: [lib.id],
    })

    // 1. Both connector placeholder examples (`GITHUB_TOKEN` Ref and `github/pat` Key) pass Host validation and bundle binding.
    const confirmedRef = await ctx.desktopProjectWorkspace.confirmCredentialBinding({
      workspaceId: ws.id,
      kind: 'ref',
      identifier: 'GITHUB_TOKEN',
    })
    const confirmedKey = await ctx.desktopProjectWorkspace.confirmCredentialBinding({
      workspaceId: ws.id,
      kind: 'key',
      identifier: 'github/pat',
    })
    expect(confirmedRef.identifier).toBe('GITHUB_TOKEN')
    expect(confirmedKey.identifier).toBe('github/pat')
    const updatedWithCreds = await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 1,
      credentialRefs: [
        { kind: 'ref', identifier: 'GITHUB_TOKEN' },
        { kind: 'key', identifier: 'github/pat' },
      ],
    })
    expect(updatedWithCreds.credentialRefs.map(r => `${r.kind}:${r.identifier}`)).toEqual([
      'ref:GITHUB_TOKEN',
      'key:github/pat',
    ])

    // 2. Full-width Chinese prose punctuation boundaries & quoted Chinese punctuation filenames resolve end-to-end.
    const proseResolved = await ctx.projectWorkspaces.resolveMentions({
      workspaceId: ws.id,
      text: '请对比 @资产:a.md、@资产:b.md！参考 @资产:notes.md：以及 @资产:"一、总则.md"、@资产:"阶段一：调研.md"？',
      audience: 'local-owner',
    })
    expect(proseResolved.map(m => [m.targetId, m.resolvedContent])).toEqual([
      ['a.md', 'FILE_A_BODY'],
      ['b.md', 'FILE_B_BODY'],
      ['notes.md', 'NOTES_BODY'],
      ['一、总则.md', 'ZH_ENUM_BODY'],
      ['阶段一：调研.md', 'ZH_COLON_BODY'],
    ])

    // 3. New-session submitComposer flush failure: rejects cleanly with zero
    //    model calls, zero orphaned project_sessions, and no workspace attachment.
    let failNewFlush = true
    const offFailNew = ctx.on('session/flush', () => {
      if (failNewFlush) return Promise.reject(new Error('synthetic new-session flush fail'))
      return undefined
    })
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Must fail before model @资产:notes.md',
      isPrivate: true,
      title: 'Failed New Task',
    })).rejects.toThrow(/synthetic new-session flush fail/)
    offFailNew()
    failNewFlush = false
    expect(captured).toHaveLength(0)
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'local-owner' })).toEqual([])
    expect(ctx.workspaceRegistry.get(ws.id)?.sessionIds).toEqual([])

    // 4. Successful new-session submitComposer durably persists both
    //    project/session-bound and project/mentions before returning.
    const created = await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Turn 1 @资产:notes.md。',
      isPrivate: true,
      title: 'Durable Task',
    })
    // Read JSONL directly from disk right away (without closing write handles) to verify immediate durability!
    const readNew = await ctx.sessionPersistence.open(created.sessionId, 'read')
    const newDiskEvents = (await readNew.read(0)).events
    await readNew.close()
    expect(newDiskEvents.some(e => e.type === 'project/session-bound')).toBe(true)
    expect(newDiskEvents.some(e => e.type === 'project/mentions' && e.data.mentions.some(m => m.targetId === 'notes.md'))).toBe(true)
    const agent = ctx.agents.get(created.sessionId) as Agent
    if (agent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: a, status }) => {
          if (a.id === agent.id && status === 'idle') { stop(); resolve() }
        })
      })
    }
    expect(captured).toHaveLength(1)

    // 5a. Existing-session pre-append flush failure: rejects BEFORE appending mentions with ZERO extra model calls!
    let failFollowupFlush = true
    const offFailFollowup = ctx.on('session/flush', (s) => {
      if (s.id === created.sessionId && failFollowupFlush) {
        return Promise.reject(new Error('synthetic followup flush fail'))
      }
      return undefined
    })
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: created.sessionId,
      prompt: 'Followup fails pre-append flush @资产:second.md',
      isPrivate: true,
    })).rejects.toThrow(/synthetic followup flush fail/)
    offFailFollowup()
    failFollowupFlush = false
    expect(captured).toHaveLength(1)

    // 5b. Existing-session POST-append flush failure: fails on the 2nd flush call (after append),
    // rolls back `project/mentions` via `replace: true`, makes ZERO model calls, and ensures a later
    // retry WITHOUT mentions NEVER leaks `SECOND_BODY` into the model request or replay projection!
    let postAppendFlushCalls = 0
    const offPostAppendFail = ctx.on('session/flush', (s) => {
      if (s.id === created.sessionId) {
        postAppendFlushCalls++
        if (postAppendFlushCalls === 2) {
          return Promise.reject(new Error('synthetic post-append flush fail'))
        }
      }
      return undefined
    })
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: created.sessionId,
      prompt: 'Followup fails post-append flush @资产:second.md',
      isPrivate: true,
    })).rejects.toThrow(/synthetic post-append flush fail/)
    offPostAppendFail()
    // 1: pre-commit flush, 2: failed durability-barrier flush before atomic appendDurable.
    expect(postAppendFlushCalls).toBe(2)
    expect(captured).toHaveLength(1)

    // Rejected mention NEVER entered in-memory session history OR disk persistence!
    const liveEventsAfterFail = ctx.sessions.get(created.sessionId)!.snapshotEvents()
    expect(JSON.stringify(liveEventsAfterFail)).not.toContain('SECOND_BODY')
    expect(JSON.stringify(liveEventsAfterFail)).not.toContain('second.md')

    // Committed prior references remain intact on disk BEFORE any retry or graceful close!
    const readImmediateRollback = await ctx.sessionPersistence.open(created.sessionId, 'read')
    const immediateRollbackEvents = (await readImmediateRollback.read(0)).events
    await readImmediateRollback.close()
    expect(JSON.stringify(immediateRollbackEvents)).not.toContain('SECOND_BODY')
    expect(JSON.stringify(immediateRollbackEvents)).not.toContain('second.md')
    let immediateReplayed = projectMentionsProjectionDefinition.init()
    for (const ev of immediateRollbackEvents) {
      immediateReplayed = projectMentionsProjectionDefinition.apply(immediateReplayed, ev)
    }
    expect(immediateReplayed.map(m => m.targetId)).toEqual(['notes.md'])

    // Retry with a clean follow-up (no mentions): model must ONLY see Turn 1's NOTES_BODY, NEVER SECOND_BODY!
    await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: created.sessionId,
      prompt: 'Clean retry without failed mention',
      isPrivate: true,
    })
    if (agent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: a, status }) => {
          if (a.id === agent.id && status === 'idle') { stop(); resolve() }
        })
      })
    }
    expect(captured).toHaveLength(2)
    const retryPayload = JSON.stringify(captured[1])
    expect(retryPayload).toContain('NOTES_BODY')
    expect(retryPayload).not.toContain('SECOND_BODY')

    // Replaying disk events through projectMentionsProjectionDefinition ALSO preserves only notes.md!
    const readAfterRollback = await ctx.sessionPersistence.open(created.sessionId, 'read')
    const rollbackDiskEvents = (await readAfterRollback.read(0)).events
    await readAfterRollback.close()
    let replayedMentions = projectMentionsProjectionDefinition.init()
    for (const ev of rollbackDiskEvents) {
      replayedMentions = projectMentionsProjectionDefinition.apply(replayedMentions, ev)
    }
    expect(replayedMentions.map(m => m.targetId)).toEqual(['notes.md'])

    // 5c. Successful follow-up flushes project/mentions immediately before returning!
    await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: created.sessionId,
      prompt: 'Followup succeeds @资产:second.md！',
      isPrivate: true,
    })
    const readFollowup = await ctx.sessionPersistence.open(created.sessionId, 'read')
    const followupDiskEvents = (await readFollowup.read(0)).events
    await readFollowup.close()
    let finalReplayed = projectMentionsProjectionDefinition.init()
    for (const ev of followupDiskEvents) {
      finalReplayed = projectMentionsProjectionDefinition.apply(finalReplayed, ev)
    }
    expect(finalReplayed.map(m => m.targetId)).toEqual(['notes.md', 'second.md'])

    // 6. Existing unbound session lazy-bind flush failure rolls back knowledge leases, skips SQLite record, and makes ZERO model calls!
    const unboundId = SessionId('lazy-unbound-flush-fail')
    const unboundAgent = await ctx.agentLoop.create(unboundId, { provider: 'mock', model: 'mock' }, { cwd: folder })
    await ws.attachSession(unboundId)
    // Test a session without project/session-bound using an existing session
    // created before the workspace existed.
    const folder2 = join(tempRoot, 'lazy-unbound-ws2')
    await mkdir(folder2, { recursive: true })
    await writeFile(join(folder2, 'doc.md'), 'DOC2', 'utf8')
    const preSessId = SessionId('pre-ws-sess')
    const preAgent = await ctx.agentLoop.create(preSessId, { provider: 'mock', model: 'mock' }, { cwd: folder2 })
    const ws2 = await ctx.workspaceRegistry.create(folder2, 'Lazy Bind WS2')
    await ws2.attachSession(preSessId)
    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws2.id,
      expectedRevision: 0,
      instructions: 'Lazy bind rule',
      knowledgeLibraryIds: [lib.id],
    })
    const preCalls = captured.length
    const offLazyFail = ctx.on('session/flush', (s) => {
      if (s.id === preSessId) return Promise.reject(new Error('lazy bind flush boom'))
      return undefined
    })
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws2.id,
      sessionId: preSessId,
      prompt: 'Lazy bind @资产:doc.md',
      isPrivate: true,
    })).rejects.toThrow(/lazy bind flush boom/)
    offLazyFail()
    expect(captured).toHaveLength(preCalls)
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'local-owner' })).toEqual([
      expect.objectContaining({ sessionId: preSessId, isPrivate: true, bundleRevision: null }),
    ])
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'shared' })).toEqual([])
    expect(await ctx.projectWorkspaces.listActivity({ workspaceId: ws2.id })).toEqual([
      expect.objectContaining({ kind: 'bundle_updated' }),
    ])
    expect(preAgent.session.id).toBe(preSessId)
    expect(unboundAgent.session.id).toBe(unboundId)

    // Also cover lazy-bind POST-append flush failure (rolls back bound knowledge leases cleanly).
    let lazyPostCalls = 0
    const offLazyPostFail = ctx.on('session/flush', (s) => {
      if (s.id === preSessId) {
        lazyPostCalls++
        if (lazyPostCalls === 2) return Promise.reject(new Error('lazy post-append flush boom'))
      }
      return undefined
    })
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws2.id,
      sessionId: preSessId,
      prompt: 'Lazy bind post-append without mentions',
      isPrivate: true,
    })).rejects.toThrow(/lazy post-append flush boom/)
    offLazyPostFail()
    expect(lazyPostCalls).toBe(2)
    expect(captured).toHaveLength(preCalls)
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'local-owner' })).toEqual([
      expect.objectContaining({ sessionId: preSessId, isPrivate: true, bundleRevision: null }),
    ])
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'shared' })).toEqual([])

    // 7. Auto-bind flush failures (simple and async-metadata bundles) fail closed, roll back, and leave zero rows!
    const folder3 = join(tempRoot, 'autobind-flush-ws3')
    await mkdir(folder3, { recursive: true })
    const ws3 = await ctx.workspaceRegistry.create(folder3, 'AutoBind Simple WS3')
    const offSimpleFail = ctx.on('session/flush', (s) => {
      if (s.id === SessionId('ab-simple-fail')) return Promise.reject(new Error('autobind simple flush fail'))
      return undefined
    })
    await expect(
      ctx.agentLoop.create(SessionId('ab-simple-fail'), { provider: 'mock', model: 'mock' }, { cwd: folder3 }),
    ).rejects.toThrow(/autobind simple flush fail/)
    offSimpleFail()
    expect(ctx.agents.get(SessionId('ab-simple-fail'))).toBeUndefined()
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws3.id, audience: 'local-owner' })).toEqual([])

    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws3.id,
      expectedRevision: 0,
      knowledgeLibraryIds: [lib.id],
    })
    const offAsyncFail = ctx.on('session/flush', (s) => {
      if (s.id === SessionId('ab-async-fail')) return Promise.reject(new Error('autobind async flush fail'))
      return undefined
    })
    await expect(
      ctx.agentLoop.create(SessionId('ab-async-fail'), { provider: 'mock', model: 'mock' }, { cwd: folder3 }),
    ).rejects.toThrow(/autobind async flush fail/)
    offAsyncFail()
    expect(ctx.agents.get(SessionId('ab-async-fail'))).toBeUndefined()
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws3.id, audience: 'local-owner' })).toEqual([])
  })

  it('isolates overlapping follow-up commits across read-only disk EACCES, mixed flush failures, same-token rollback, concurrent queue/steer prompts, cold grant/resume, and mid-flush lifecycle changes', async () => {
    const waitIdle = async (c: Context, sid: SessionId): Promise<void> => {
      const agent = c.agents.get(sid)
      if (!agent || agent.status === 'idle') return
      await new Promise<void>((resolve) => {
        const off = c.on('agent/status', ({ agent: a, status }) => {
          if (a.id === agent.id && status === 'idle') {
            off()
            resolve()
          }
        })
      })
    }

    // 1. Overlapping submissions on read-only session log (real disk EACCES on POSIX non-root,
    // plus cross-platform persistent flush rejection for all platforms).
    for (const mode of ['serial-writable', 'overlapping-writable', 'overlapping-fault', 'overlapping-prompt-fault'] as const) {
      const home = join(tempRoot, `disk-${mode}-home`)
      const folder = join(tempRoot, `disk-${mode}-folder`)
      await mkdir(folder, { recursive: true })
      const liveReqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: liveReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const ws = await boot.ctx.workspaceRegistry.create(folder, `Disk ${mode}`)
      const { sessionId } = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Start disk isolation check',
      })
      await waitIdle(boot.ctx, sessionId)
      await boot.ctx.sessions.flush(boot.ctx.sessions.get(sessionId)!)
      liveReqs.length = 0

      const cardA = (await boot.ctx.desktopProjectWorkspace.createPlanCard({
        workspaceId: ws.id,
        title: 'ALPHA_CARD_TITLE',
        description: 'ALPHA_REJECTED_SECRET_41833',
        expectedRevision: 0,
      })).card
      const cardB = (await boot.ctx.desktopProjectWorkspace.createPlanCard({
        workspaceId: ws.id,
        title: 'BETA_CARD_TITLE',
        description: 'BETA_REJECTED_SECRET_37810',
        expectedRevision: 1,
      })).card

      const fault = mode.endsWith('-fault')
      const canUseChmodFault = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0
      let restoreFault: () => Promise<void> = async () => {}
      if (fault) {
        if (canUseChmodFault) {
          const sessionsDir = join(home, 'sessions')
          const entries = await readdir(sessionsDir, { recursive: true })
          const logRel = entries.find(item => item.endsWith('.jsonl') || item.endsWith('.jsonl.zstd'))
          expect(logRel).toBeDefined()
          const logFile = join(sessionsDir, logRel!)
          const prevMode = (await lstat(logFile)).mode & 0o777
          await chmod(logFile, 0o400)
          restoreFault = async () => { await chmod(logFile, prevMode) }
        } else {
          const off = boot.ctx.on('session/flush', (s) => {
            if (s.id === sessionId) return Promise.reject(new Error('EACCES: simulated read-only log'))
            return undefined
          })
          restoreFault = async () => { off() }
        }
      }

      const sendCard = (cardId: string) =>
        boot.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId,
          ...mode.includes('prompt')
            ? { prompt: `Read @todo:${cardId}` }
            : { prompt: '', explicitMentions: [{ kind: 'todo', target: cardId }] },
        })

      let settled: readonly PromiseSettledResult<unknown>[]
      try {
        settled = mode.startsWith('serial')
          ? [...(await Promise.allSettled([sendCard(cardA.cardId)])), ...(await Promise.allSettled([sendCard(cardB.cardId)]))]
          : await Promise.allSettled([sendCard(cardA.cardId), sendCard(cardB.cardId)])
      } finally {
        await restoreFault()
      }

      await waitIdle(boot.ctx, sessionId)
      expect(liveReqs).toHaveLength(0)
      for (const outcome of settled) {
        if (fault) {
          expect(outcome.status).toBe('rejected')
          if (outcome.status === 'rejected') {
            expect(String(outcome.reason)).toMatch(/EACCES/)
          }
        } else {
          expect(outcome.status).toBe('fulfilled')
        }
      }

      const nextAck = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Ordinary follow-up after disk test',
      })
      expect(nextAck.dispatched).toBe(true)
      await waitIdle(boot.ctx, sessionId)
      expect(liveReqs).toHaveLength(1)
      const liveText = JSON.stringify(liveReqs[0])
      expect(liveText.includes('ALPHA_REJECTED_SECRET_41833')).toBe(!fault)
      expect(liveText.includes('BETA_REJECTED_SECRET_37810')).toBe(!fault)

      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)

      const coldReqs: GenerateOptions[] = []
      const cold = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: coldReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const inspected = await cold.ctx.sessionController.inspect(sessionId)
      let folded = projectMentionsProjectionDefinition.init()
      for (const ev of inspected.events) {
        folded = projectMentionsProjectionDefinition.apply(folded, ev)
      }
      expect(folded.map(m => m.label)).toEqual(fault ? [] : ['ALPHA_CARD_TITLE', 'BETA_CARD_TITLE'])

      await cold.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Cold follow-up after restart',
      })
      await waitIdle(cold.ctx, sessionId)
      expect(coldReqs).toHaveLength(1)
      const coldText = JSON.stringify(coldReqs[0])
      expect(coldText.includes('ALPHA_REJECTED_SECRET_41833')).toBe(!fault)
      expect(coldText.includes('BETA_REJECTED_SECRET_37810')).toBe(!fault)
      await cold.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(cold.ctx), 1)
    }

    // 2. Mixed-success overlapping follow-ups (first fails post-append flush, second succeeds with prompt or explicit mention)
    // AND same-token overwrite rollback restoring exact prior content.
    for (const explicitSecond of [false, true] as const) {
      const home = join(tempRoot, `mixed-${String(explicitSecond)}-home`)
      const folder = join(tempRoot, `mixed-${String(explicitSecond)}-folder`)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'first.md'), 'FIRST_COMMITTED_V1', 'utf8')
      await writeFile(join(folder, 'second.md'), 'SECOND_REJECTED_CONTENT', 'utf8')
      await writeFile(join(folder, 'third.md'), 'THIRD_ACCEPTED_CONTENT', 'utf8')
      const liveReqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: liveReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const ws = await boot.ctx.workspaceRegistry.create(folder, `Mixed ${String(explicitSecond)}`)
      const { sessionId } = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Read @asset:first.md',
      })
      await waitIdle(boot.ctx, sessionId)
      await boot.ctx.sessions.flush(boot.ctx.sessions.get(sessionId)!)
      liveReqs.length = 0

      let flushCount = 0
      let resolveObserved!: () => void
      const observed = new Promise<void>((resolve) => { resolveObserved = resolve })
      let resolveRelease!: () => void
      const release = new Promise<void>((resolve) => { resolveRelease = resolve })
      const offFlush = boot.ctx.on('session/flush', async (s) => {
        if (s.id !== sessionId) return
        if (++flushCount === 2) {
          resolveObserved()
          await release
          throw new Error('MIXED_FIRST_FLUSH_FAILED')
        }
      })

      const firstOp = boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: '',
        explicitMentions: [{ kind: 'asset', target: 'second.md' }],
      })
      await observed
      const secondOp = boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        ...explicitSecond
          ? { prompt: '', explicitMentions: [{ kind: 'asset', target: 'third.md' }] }
          : { prompt: 'Read @asset:third.md' },
      })
      resolveRelease()
      const [firstRes, secondRes] = await Promise.allSettled([firstOp, secondOp])
      offFlush()
      expect(firstRes.status).toBe('rejected')
      expect(secondRes.status).toBe('fulfilled')
      await waitIdle(boot.ctx, sessionId)

      const checkFlags = (req: GenerateOptions) => {
        const serialized = JSON.stringify(req)
        return [
          serialized.includes('FIRST_COMMITTED_V1'),
          serialized.includes('SECOND_REJECTED_CONTENT'),
          serialized.includes('THIRD_ACCEPTED_CONTENT'),
        ]
      }
      if (!explicitSecond) {
        expect(liveReqs).toHaveLength(1)
        expect(checkFlags(liveReqs[0]!)).toEqual([true, false, true])
      } else {
        expect(liveReqs).toHaveLength(0)
      }

      // Same-token overwrite failure restores exact V1 content (never V2!).
      await writeFile(join(folder, 'first.md'), 'FIRST_REJECTED_V2', 'utf8')
      let overwriteFlushes = 0
      const offOverwrite = boot.ctx.on('session/flush', (s) => {
        if (s.id === sessionId && ++overwriteFlushes === 2) {
          return Promise.reject(new Error('OVERWRITE_FLUSH_FAIL'))
        }
        return undefined
      })
      await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: '',
        explicitMentions: [{ kind: 'asset', target: 'first.md' }],
      })).rejects.toThrow(/OVERWRITE_FLUSH_FAIL/)
      offOverwrite()

      liveReqs.length = 0
      await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Verify committed live mentions',
      })
      await waitIdle(boot.ctx, sessionId)
      expect(liveReqs).toHaveLength(1)
      expect(checkFlags(liveReqs[0]!)).toEqual([true, false, true])
      expect(JSON.stringify(liveReqs[0])).not.toContain('FIRST_REJECTED_V2')

      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)

      const coldReqs: GenerateOptions[] = []
      const cold = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: coldReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      await cold.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Verify committed cold mentions',
      })
      await waitIdle(cold.ctx, sessionId)
      expect(coldReqs).toHaveLength(1)
      expect(checkFlags(coldReqs[0]!)).toEqual([true, false, true])
      expect(JSON.stringify(coldReqs[0])).not.toContain('FIRST_REJECTED_V2')
      await cold.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(cold.ctx), 1)
    }

    // 3. Concurrent Conversation `sessionController.prompt` (mode: queue & steer) while a Project
    // composer mention save is pending flush: ordinary turns run without blocking on the pending save
    // AND never observe or log provisional uncommitted mentions into runtime-context or later requests.
    for (const scenario of [
      { mode: 'queue' as const, mustFail: true },
      { mode: 'steer' as const, mustFail: true },
      { mode: 'queue' as const, mustFail: false },
    ]) {
      const home = join(tempRoot, `conv-${scenario.mode}-${String(scenario.mustFail)}-home`)
      const folder = join(tempRoot, `conv-${scenario.mode}-${String(scenario.mustFail)}-folder`)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'first.md'), 'CONV_FIRST_ACCEPTED', 'utf8')
      await writeFile(join(folder, 'second.md'), 'CONV_PROVISIONAL_SECOND', 'utf8')
      const liveReqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: liveReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const ws = await boot.ctx.workspaceRegistry.create(folder, 'Conversation Overlap')
      const { sessionId } = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Read @asset:first.md',
      })
      await waitIdle(boot.ctx, sessionId)
      await boot.ctx.sessions.flush(boot.ctx.sessions.get(sessionId)!)
      liveReqs.length = 0

      let flushCalls = 0
      let resolveObserved!: () => void
      const observed = new Promise<void>((resolve) => { resolveObserved = resolve })
      let resolveRelease!: () => void
      const release = new Promise<void>((resolve) => { resolveRelease = resolve })
      const off = boot.ctx.on('session/flush', async (s) => {
        if (s.id !== sessionId) return
        if (++flushCalls === 2) {
          resolveObserved()
          await release
          if (scenario.mustFail) throw new Error('CONV_SECOND_DRAIN_FAILED')
        }
      })

      const pendingSave = boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: '',
        explicitMentions: [{ kind: 'asset', target: 'second.md' }],
      })
      await observed

      // Ordinary Conversation prompt runs to completion WHILE pendingSave is held mid-flush!
      const promptAck = await boot.ctx.sessionController.prompt(
        {
          sessionId,
          requestId: `conv-req-${scenario.mode}` as SessionRequestId,
          mode: scenario.mode,
          content: [{ type: 'text', text: 'Ordinary conversation prompt during save' }],
        },
        new AbortController().signal,
      )
      expect(promptAck.accepted).toBe(true)
      await waitIdle(boot.ctx, sessionId)
      expect(liveReqs).toHaveLength(1)
      const duringJson = JSON.stringify(liveReqs[0])
      expect(duringJson).toContain('CONV_FIRST_ACCEPTED')
      expect(duringJson).not.toContain('CONV_PROVISIONAL_SECOND')

      resolveRelease()
      const saveResult = await Promise.allSettled([pendingSave])
      off()
      expect(saveResult[0].status).toBe(scenario.mustFail ? 'rejected' : 'fulfilled')

      liveReqs.length = 0
      await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Follow-up after conversation overlap',
      })
      await waitIdle(boot.ctx, sessionId)
      expect(liveReqs).toHaveLength(1)
      const afterLiveJson = JSON.stringify(liveReqs[0])
      expect(afterLiveJson).toContain('CONV_FIRST_ACCEPTED')
      expect(afterLiveJson.includes('CONV_PROVISIONAL_SECOND')).toBe(!scenario.mustFail)

      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)

      const coldReqs: GenerateOptions[] = []
      const cold = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: coldReqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      await cold.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Cold follow-up after conversation overlap',
      })
      await waitIdle(cold.ctx, sessionId)
      expect(coldReqs).toHaveLength(1)
      const afterColdJson = JSON.stringify(coldReqs[0])
      expect(afterColdJson).toContain('CONV_FIRST_ACCEPTED')
      expect(afterColdJson.includes('CONV_PROVISIONAL_SECOND')).toBe(!scenario.mustFail)
      await cold.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(cold.ctx), 1)
    }

    // 4. Overlapping cold target follow-ups + concurrent cold task grant/resume interaction:
    // zero deadlocks, zero SessionAlreadyOwnedError, both mentions and projected permissions persist across restart.
    {
      const home = join(tempRoot, 'cold-overlap-grant-home')
      const folder = join(tempRoot, 'cold-overlap-grant-folder')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'a.md'), 'COLD_A_BODY', 'utf8')
      await writeFile(join(folder, 'b.md'), 'COLD_B_BODY', 'utf8')
      const boot1 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountPermissions: true,
      })
      const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Cold Grant Overlap')
      const { sessionId } = await boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Seed cold task',
      })
      await waitIdle(boot1.ctx, sessionId)
      await boot1.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot1.ctx), 1)

      const boot2Reqs: GenerateOptions[] = []
      const boot2 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: boot2Reqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const [grantRes, sendA, sendB] = await Promise.all([
        boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
          scope: 'task',
          workspaceId: ws.id,
          sessionId,
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 300_000,
        }),
        boot2.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId,
          prompt: '',
          explicitMentions: [{ kind: 'asset', target: 'a.md' }],
        }),
        boot2.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId,
          prompt: 'Continue cold with @asset:b.md',
        }),
      ])
      expect(grantRes.grantId).toMatch(/^grant-/)
      expect(sendA.sessionId).toBe(sessionId)
      expect(sendB.dispatched).toBe(true)
      await waitIdle(boot2.ctx, sessionId)
      expect(boot2.ctx.sandboxPolicy.resolve({
        session: boot2.ctx.sessions.get(sessionId)!,
        capability: 'filesystem',
      }).mode).toBe('workspace-write')
      await boot2.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot2.ctx), 1)

      const boot3Reqs: GenerateOptions[] = []
      const boot3 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: boot3Reqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      await boot3.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId,
        prompt: 'Post-restart verification',
      })
      await waitIdle(boot3.ctx, sessionId)
      expect(boot3Reqs).toHaveLength(1)
      expect(JSON.stringify(boot3Reqs[0])).toContain('COLD_A_BODY')
      expect(JSON.stringify(boot3Reqs[0])).toContain('COLD_B_BODY')
      expect(boot3.ctx.sandboxPolicy.resolve({
        session: boot3.ctx.sessions.get(sessionId)!,
        capability: 'filesystem',
      }).mode).toBe('workspace-write')
      await boot3.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot3.ctx), 1)
    }

    // 5. Mid-flush lazy-bind isolation (uncommitted binding hidden from concurrent systemPrompt + sandboxPolicy)
    // AND mid-flush agent disposal / session close refusing late dispatch with clean rollback!
    {
      const home = join(tempRoot, 'midflush-lifecycle-home')
      const folder = join(tempRoot, 'midflush-lifecycle-folder')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'doc.md'), 'MIDFLUSH_DOC', 'utf8')
      const reqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: reqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const preId = SessionId('pre-ws-uncommitted')
      const preAgent = await boot.ctx.agentLoop.create(preId, { provider: 'mock', model: 'mock' }, { cwd: folder })
      const ws = await boot.ctx.workspaceRegistry.create(folder, 'Midflush WS')
      await ws.attachSession(preId)
      await boot.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'UNCOMMITTED_LAZY_RULE',
      })

      let lazyCount = 0
      let resolveObservedLazy!: () => void
      const observedLazy = new Promise<void>((resolve) => { resolveObservedLazy = resolve })
      let resolveReleaseLazy!: () => void
      const releaseLazy = new Promise<void>((resolve) => { resolveReleaseLazy = resolve })
      const offLazy = boot.ctx.on('session/flush', async (s) => {
        if (s.id === preId && ++lazyCount === 2) {
          resolveObservedLazy()
          await releaseLazy
        }
      })
      const lazySubmit = boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: preId,
        prompt: '',
        explicitMentions: [{ kind: 'asset', target: 'doc.md' }],
      })
      await observedLazy
      // While tentative lazy project/session-bound is mid-flush, prompt assembly must NOT expose it!
      const midAssembly = await boot.ctx.systemPrompt.assemble({ agent: preAgent })
      expect(midAssembly.sections.map(s => s.text).join('\n')).not.toContain('UNCOMMITTED_LAZY_RULE')
      resolveReleaseLazy()
      await lazySubmit
      offLazy()

      // Mid-flush session close refuses late dispatch and leaves zero model calls.
      const { sessionId: closeTargetId } = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Seed close target',
      })
      await waitIdle(boot.ctx, closeTargetId)
      reqs.length = 0
      const closeTargetSession = boot.ctx.sessions.get(closeTargetId)!
      let closeFlushCount = 0
      const offCloseMidFlush = boot.ctx.on('session/flush', async (s) => {
        if (s.id === closeTargetId && ++closeFlushCount === 2) {
          // Simulate session leaving the live store while post-append flush is in flight.
          const origGet = boot.ctx.sessions.get.bind(boot.ctx.sessions)
          boot.ctx.sessions.get = (id: SessionId) => (id === closeTargetId ? undefined : origGet(id))
          setTimeout(() => { boot.ctx.sessions.get = origGet }, 50)
        }
      })
      await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: closeTargetId,
        prompt: 'Must not late-dispatch after session close @asset:doc.md',
      })).rejects.toThrow(/no longer live/)
      offCloseMidFlush()
      expect(reqs).toHaveLength(0)
      expect(closeTargetSession.id).toBe(closeTargetId)

      // Mid-flush agent replacement/disposal refuses late dispatch and rolls back tentative mention!
      await new Promise(resolve => setTimeout(resolve, 60))
      let agentSwapFlush = 0
      const origAgentsGet = boot.ctx.agents.get.bind(boot.ctx.agents)
      const offAgentSwap = boot.ctx.on('session/flush', (s) => {
        if (s.id === closeTargetId && ++agentSwapFlush === 2) {
          boot.ctx.agents.get = (id: SessionId) => (id === closeTargetId ? undefined : origAgentsGet(id))
        }
        return undefined
      })
      try {
        await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: closeTargetId,
          prompt: 'Must not late-dispatch after agent stops @asset:doc.md',
        })).rejects.toThrow(/agent is no longer active/)
      } finally {
        offAgentSwap()
        boot.ctx.agents.get = origAgentsGet
      }
      expect(reqs).toHaveLength(0)

      // Mid-flush agent stop on a prompt-only follow-up (no mentions) also refuses late dispatch.
      let promptOnlyAgentSwapFlush = 0
      const offPromptOnlyAgentSwap = boot.ctx.on('session/flush', (s) => {
        if (s.id === closeTargetId && ++promptOnlyAgentSwapFlush === 1) {
          boot.ctx.agents.get = (id: SessionId) => (id === closeTargetId ? undefined : origAgentsGet(id))
        }
        return undefined
      })
      try {
        await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: closeTargetId,
          prompt: 'Prompt-only must not late-dispatch after agent stops',
        })).rejects.toThrow(/agent is no longer active/)
      } finally {
        offPromptOnlyAgentSwap()
        boot.ctx.agents.get = origAgentsGet
      }
      expect(reqs).toHaveLength(0)
      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)
    }
  })

  const waitAgentIdle = async (c: Context, sid: SessionId): Promise<void> => {
    const target = c.agents.get(sid)
    if (!target || target.status === 'idle') return
    await new Promise<void>((resolve) => {
      const stop = c.on('agent/status', ({ agent: a, status }) => {
        if (a.id === target.id && status === 'idle') {
          stop()
          resolve()
        }
      })
    })
  }

  it('aligns ordinary sessionController.create({ cwd }) ownership with strict listing, warm/cold composer reuse, grants, and rejects detached, archived, or removed/re-added sessions without reassignment', async () => {

    const home = join(tempRoot, 'ordinary-ownership-home')
    const folder = join(tempRoot, 'ordinary-ownership-folder')
    const symlinkFolder = join(tempRoot, 'ordinary-ownership-link')
    await mkdir(folder, { recursive: true })
    await symlink(folder, symlinkFolder)
    await writeFile(join(folder, 'brief.md'), 'ORDINARY_OWNED_BRIEF', 'utf8')

    // 1. Both direct cwd and symlink cwd under a registered folder register verified membership,
    // inherit immutable bundle privately, appear in local overview (not shared), and accept warm/cold follow-ups + grants.
    const boot1Reqs: GenerateOptions[] = []
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      llmRequests: boot1Reqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws1 = await boot1.ctx.workspaceRegistry.create(folder, 'Ordinary Project')
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws1.id,
      expectedRevision: 0,
      instructions: 'ORDINARY_PROJECT_GUIDELINE',
    })

    const { sessionId: cwdSessionId } = await boot1.ctx.sessionController.create({ cwd: folder })
    const { sessionId: symlinkSessionId } = await boot1.ctx.sessionController.create({ cwd: symlinkFolder })

    expect(boot1.ctx.workspaceRegistry.get(ws1.id)!.sessionIds).toContain(cwdSessionId)
    expect(boot1.ctx.workspaceRegistry.get(ws1.id)!.sessionIds).toContain(symlinkSessionId)
    const ovLive = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(ovLive.sessions.some(s => s.sessionId === cwdSessionId && s.isPrivate)).toBe(true)
    expect(ovLive.sessions.some(s => s.sessionId === symlinkSessionId && s.isPrivate)).toBe(true)
    expect(ovLive.sharedSessions).toEqual([])

    // Warm Project Space follow-up succeeds on both cwd and symlink ordinary sessions!
    const warmCwd = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      prompt: 'Warm follow-up on cwd task @asset:brief.md',
    })
    expect(warmCwd.dispatched).toBe(true)
    await waitAgentIdle(boot1.ctx, cwdSessionId)
    expect(JSON.stringify(boot1Reqs[0])).toContain('ORDINARY_PROJECT_GUIDELINE')
    expect(JSON.stringify(boot1Reqs[0])).toContain('ORDINARY_OWNED_BRIEF')

    const warmLink = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: symlinkSessionId,
      prompt: 'Warm follow-up on symlink task',
    })
    expect(warmLink.dispatched).toBe(true)
    await waitAgentIdle(boot1.ctx, symlinkSessionId)

    // Task-scoped grant works on ordinary cwd session and persists across restart!
    const taskGrant = await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'task',
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })
    expect(taskGrant.sessionId).toBe(cwdSessionId)

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 2. Cold boot: listed, member, cold follow-up succeeds, and grant remains active!
    const boot2Reqs: GenerateOptions[] = []
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      llmRequests: boot2Reqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws1Cold = boot2.ctx.workspaceRegistry.get(ws1.id)!
    expect(ws1Cold.sessionIds).toContain(cwdSessionId)
    expect(ws1Cold.sessionIds).toContain(symlinkSessionId)
    const ovCold = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(ovCold.sessions.some(s => s.sessionId === cwdSessionId && s.isPrivate)).toBe(true)
    expect(ovCold.sessions.some(s => s.sessionId === symlinkSessionId && s.isPrivate)).toBe(true)

    const coldCwd = await boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      prompt: 'Cold follow-up on cwd task',
    })
    expect(coldCwd.dispatched).toBe(true)
    await waitAgentIdle(boot2.ctx, cwdSessionId)
    expect(boot2Reqs).toHaveLength(1)
    expect(boot2.ctx.sandboxPolicy.resolve({
      session: boot2.ctx.sessions.get(cwdSessionId)!,
      capability: 'filesystem',
    }).mode).toBe('workspace-write')

    // 3. Explicit detach: omitted from listing, rejected by composer, and never reattached on cold resume!
    await ws1Cold.detachSession(symlinkSessionId)
    expect(ws1Cold.sessionIds).not.toContain(symlinkSessionId)
    const afterDetachOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(afterDetachOv.sessions.some(s => s.sessionId === symlinkSessionId)).toBe(false)
    const afterDetachList = await boot2.ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws1.id })
    expect(afterDetachList.some(s => s.sessionId === symlinkSessionId)).toBe(false)
    await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: symlinkSessionId,
      prompt: 'Detached task must reject',
    })).rejects.toThrow(/does not belong to workspace/)

    // Resuming or adopting the detached session MUST NOT reattach it!
    const adoptedDetached = await boot2.ctx.sessionController.create({ sessionId: symlinkSessionId, cwd: symlinkFolder })
    expect(adoptedDetached.sessionId).toBe(symlinkSessionId)
    expect(ws1Cold.sessionIds).not.toContain(symlinkSessionId)
    const afterAdoptOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(afterAdoptOv.sessions.some(s => s.sessionId === symlinkSessionId)).toBe(false)

    // 4. Archive / unarchive: archived session is hidden and rejected (live & cold), then restored on unarchive!
    await boot2.ctx.workspaceRegistry.archiveSession(cwdSessionId)
    const afterArchiveOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(afterArchiveOv.sessions.some(s => s.sessionId === cwdSessionId)).toBe(false)
    await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      prompt: 'Archived live task must reject',
    })).rejects.toThrow(/archived/)

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const coldArchiveOv = await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(coldArchiveOv.sessions.some(s => s.sessionId === cwdSessionId)).toBe(false)
    await expect(boot3.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      prompt: 'Archived cold task must reject before resume',
    })).rejects.toThrow(/archived/)
    expect(boot3.ctx.agents.get(cwdSessionId)).toBeUndefined()

    await boot3.ctx.workspaceRegistry.unarchiveSession(cwdSessionId)
    const unarchivedOv = await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws1.id })
    expect(unarchivedOv.sessions.some(s => s.sessionId === cwdSessionId)).toBe(true)
    const afterUnarchive = await boot3.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws1.id,
      sessionId: cwdSessionId,
      prompt: 'Unarchived task works again',
    })
    expect(afterUnarchive.dispatched).toBe(true)
    await waitAgentIdle(boot3.ctx, cwdSessionId)

    // 5. Removed & re-added workspace: fresh WorkspaceId never inherits or reattaches old sessions even on resume;
    // brand-new ordinary session binds cleanly to the new WorkspaceId.
    await boot3.ctx.workspaceRegistry.delete(ws1.id)
    const ws2 = await boot3.ctx.workspaceRegistry.create(folder, 'Re-added Project')
    expect(ws2.id).not.toBe(ws1.id)
    expect(ws2.sessionIds).toEqual([])
    expect((await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws2.id })).sessions).toEqual([])
    await expect(boot3.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws2.id,
      sessionId: cwdSessionId,
      prompt: 'Old workspace task must reject on re-added workspace',
    })).rejects.toThrow(/immutably bound/)

    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)

    const boot4 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws2Cold = boot4.ctx.workspaceRegistry.get(ws2.id)!
    // Resuming old ws1 session on cold boot MUST NOT reassign it to ws2!
    const resumedOld = await boot4.ctx.sessionController.resolveAgent(cwdSessionId)
    expect('error' in resumedOld).toBe(false)
    expect(ws2Cold.sessionIds).not.toContain(cwdSessionId)
    expect((await boot4.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws2.id })).sessions).toEqual([])

    // Brand-new ordinary session created under ws2 joins ws2 cleanly!
    const { sessionId: ws2NewId } = await boot4.ctx.sessionController.create({ cwd: folder })
    expect(ws2Cold.sessionIds).toContain(ws2NewId)
    const ws2Ov = await boot4.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws2.id })
    expect(ws2Ov.sessions.map(s => s.sessionId)).toEqual([ws2NewId])
    const ws2Followup = await boot4.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws2.id,
      sessionId: ws2NewId,
      prompt: 'New session on re-added workspace works',
    })
    expect(ws2Followup.dispatched).toBe(true)
    await waitAgentIdle(boot4.ctx, ws2NewId)
  })

  it('converges ordinary auto-bind with deleted libraries and unwritable storage, lazy-bind failures, isolated spawned subagent KB inheritance, and live/cold user forks', async () => {
    // 1. Deleted Ask Knowledge library in bundle: ordinary session creation omits the missing library cleanly,
    // keeps legitimate libraries in exact order on both project/session-bound and askKnowledgeBindings, and succeeds.
    {
      const home = join(tempRoot, 'm4-deleted-kb-home')
      const folder = join(tempRoot, 'm4-deleted-kb-folder')
      await mkdir(folder, { recursive: true })
      const reqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: reqs,
        mountAskKnowledge: true,
        mountSessionController: true,
        mountPermissions: true,
      })
      const lib1 = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Healthy Lib 1' })
      const lib2 = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Deleted Lib 2' })
      const lib3 = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Concurrent Vanish 3' })
      const ws = await boot.ctx.workspaceRegistry.create(folder, 'Deleted KB WS')
      await boot.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'ORDINARY_KB_RULE',
        knowledgeLibraryIds: [lib1.id, lib2.id, lib3.id],
      })
      await boot.ctx.askKnowledge.removeLibrary({ libraryId: lib2.id })

      // Simulate lib3 vanishing AFTER listLibraries (between buildImmutableSessionBinding and stageOrderedLibraries).
      const origPrepareAppend = boot.ctx.askKnowledge.prepareAppend!.bind(boot.ctx.askKnowledge)
      let vanishLib3Once = true
      boot.ctx.askKnowledge.prepareAppend = async (args) => {
        if (vanishLib3Once && args.libraryId === lib3.id) {
          vanishLib3Once = false
          const missingErr = Object.assign(new Error('vanished concurrently'), { code: 'library-missing' })
          throw missingErr
        }
        return origPrepareAppend(args)
      }

      const ord = await boot.ctx.sessionController.create({ workspaceId: ws.id })
      boot.ctx.askKnowledge.prepareAppend = origPrepareAppend
      const ordSess = boot.ctx.sessions.get(ord.sessionId)!
      const snap = boot.ctx.sessionProjections.snapshot(ordSess, ['projectSessionBinding', 'askKnowledgeBindings']).values
      expect(snap.projectSessionBinding?.knowledgeLibraries).toEqual([
        { libraryId: lib1.id, displayName: 'Healthy Lib 1' },
      ])
      expect(snap.askKnowledgeBindings).toEqual([
        { libraryId: lib1.id, displayName: 'Healthy Lib 1' },
      ])
      const ov = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ov.sessions.some(s => s.sessionId === ord.sessionId)).toBe(true)

      // Unwritable sessions directory during ordinary sessionController.create fails closed with zero leaked sessions.
      const offFailCreate = boot.ctx.on('session/flush', () => Promise.reject(new Error('SYNTH_CREATE_DISK_FAIL')))
      const sessionsBefore = boot.ctx.sessions.list().map(s => s.id)
      await expect(boot.ctx.sessionController.create({ workspaceId: ws.id })).rejects.toThrow(/SYNTH_CREATE_DISK_FAIL/)
      offFailCreate()
      expect(boot.ctx.sessions.list().map(s => s.id)).toEqual(sessionsBefore)

      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)
    }

    // 2. Lazy-bind failure convergence: rejected flush leaves project/session-bound unpublished so unrelated prompts
    // never see uncommitted instructions, and retrying after heal attaches libraries and records project_sessions.
    {
      const home = join(tempRoot, 'm4-lazy-bind-home')
      const folder = join(tempRoot, 'm4-lazy-bind-folder')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'doc.md'), 'LAZY_BIND_DOC_777', 'utf8')
      const reqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: reqs,
        mountAskKnowledge: true,
        mountSessionController: true,
        mountPermissions: true,
      })
      const lib = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Lazy Recovery Lib' })
      const pre = await boot.ctx.sessionController.create({ cwd: folder })
      await boot.ctx.sessions.flush(boot.ctx.sessions.get(pre.sessionId)!)
      const ws = await boot.ctx.workspaceRegistry.create(folder, 'Lazy Recovery WS')
      await ws.attachSession(pre.sessionId)
      await boot.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'LAZY_UNCOMMITTED_RULE_777',
        knowledgeLibraryIds: [lib.id],
      })

      let lazyFlush = 0
      const offLazyFail = boot.ctx.on('session/flush', (s) => {
        if (s.id === pre.sessionId && ++lazyFlush === 2) {
          return Promise.reject(new Error('LAZY_FLUSH_REJECTED'))
        }
        return undefined
      })
      await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: pre.sessionId,
        prompt: 'Lazy bind fail @asset:doc.md',
      })).rejects.toThrow(/LAZY_FLUSH_REJECTED/)
      offLazyFail()

      // Unrelated Conversation prompt MUST NOT see uncommitted instructions or doc mention!
      await boot.ctx.sessionController.prompt({
        sessionId: pre.sessionId,
        requestId: 'lazy-unrelated' as SessionRequestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'Ordinary follow-up after failed lazy bind' }],
      }, new AbortController().signal)
      await waitAgentIdle(boot.ctx, pre.sessionId)
      expect(reqs).toHaveLength(1)
      expect(JSON.stringify(reqs[0])).not.toContain('LAZY_UNCOMMITTED_RULE_777')
      expect(JSON.stringify(reqs[0])).not.toContain('LAZY_BIND_DOC_777')

      // Retrying submitComposer after heal binds cleanly, attaches library, and records project_sessions!
      const retried = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: pre.sessionId,
        prompt: 'Retry lazy bind after heal',
      })
      expect(retried.dispatched).toBe(true)
      await waitAgentIdle(boot.ctx, pre.sessionId)
      const snap = boot.ctx.sessionProjections.snapshot(
        boot.ctx.sessions.get(pre.sessionId)!,
        ['projectSessionBinding', 'askKnowledgeBindings'],
      ).values
      expect(snap.projectSessionBinding?.knowledgeLibraries).toEqual([
        { libraryId: lib.id, displayName: 'Lazy Recovery Lib' },
      ])
      expect(snap.askKnowledgeBindings).toEqual([
        { libraryId: lib.id, displayName: 'Lazy Recovery Lib' },
      ])
      const ov = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ov.sessions.some(s => s.sessionId === pre.sessionId)).toBe(true)

      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)
    }

    // 3. True spawned in-process subagent inherits ordered Ask Knowledge libraries into its own isolated session,
    // succeeds with ask_knowledge_retrieve, keeps parent/child bindings isolated, and strips libraries when unmounted.
    {
      const home = join(tempRoot, 'm4-spawn-kb-home')
      const folder = join(tempRoot, 'm4-spawn-kb-folder')
      await mkdir(folder, { recursive: true })
      const reqs: GenerateOptions[] = []
      const boot = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: reqs,
        mountAskKnowledge: true,
        mountSessionController: true,
        mountPermissions: true,
      })
      const libA = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Spawn KB Alpha' })
      const libB = await boot.ctx.askKnowledge.createLibrary({ displayName: 'Spawn KB Beta' })
      const ws = await boot.ctx.workspaceRegistry.create(folder, 'Spawn KB WS')
      await boot.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'SPAWN_KB_POLICY',
        knowledgeLibraryIds: [libA.id, libB.id],
      })
      const parentRes = await boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Seed parent session',
      })
      await waitAgentIdle(boot.ctx, parentRes.sessionId)
      const parentAgent = boot.ctx.agents.get(parentRes.sessionId)!
      reqs.length = 0

      const childRun = await startInProcessRun({
        label: 'kb-child-worker',
        prompt: [{ type: 'text', text: 'Check inherited libraries' }],
        parent: parentAgent,
        signal: new AbortController().signal,
        descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'spawn', label: 'kb-child-worker' }),
      }, {})
      const childAgent = childRun.localAgent as Agent
      await childRun.result

      // Child prompt advertises both libraries AND child's own askKnowledgeBindings has both in order.
      expect(JSON.stringify(reqs[0])).toContain('Spawn KB Alpha')
      expect(JSON.stringify(reqs[0])).toContain('Spawn KB Beta')
      const childSnap = boot.ctx.sessionProjections.snapshot(
        childAgent.session,
        ['projectSessionBinding', 'askKnowledgeBindings'],
      ).values
      expect(childSnap.askKnowledgeBindings).toEqual([
        { libraryId: libA.id, displayName: 'Spawn KB Alpha' },
        { libraryId: libB.id, displayName: 'Spawn KB Beta' },
      ])
      expect(childSnap.projectSessionBinding?.knowledgeLibraries).toEqual([
        { libraryId: libA.id, displayName: 'Spawn KB Alpha' },
        { libraryId: libB.id, displayName: 'Spawn KB Beta' },
      ])

      // Mutating child's Ask Knowledge bindings MUST NOT mutate the parent's bindings!
      await boot.ctx.askKnowledge.detach({ sessionId: childAgent.session.id, libraryId: libB.id })
      expect(boot.ctx.sessionProjections.snapshot(childAgent.session, ['askKnowledgeBindings']).values.askKnowledgeBindings)
        .toEqual([{ libraryId: libA.id, displayName: 'Spawn KB Alpha' }])
      expect(boot.ctx.sessionProjections.snapshot(parentAgent.session, ['askKnowledgeBindings']).values.askKnowledgeBindings)
        .toEqual([
          { libraryId: libA.id, displayName: 'Spawn KB Alpha' },
          { libraryId: libB.id, displayName: 'Spawn KB Beta' },
        ])

      // Delegated child is never added to workspace.sessionIds or project_sessions, and composer rejects it!
      expect(boot.ctx.workspaceRegistry.get(ws.id)!.sessionIds).not.toContain(childAgent.session.id)
      const ov = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ov.sessions.some(s => s.sessionId === childAgent.session.id)).toBe(false)
      await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: childAgent.session.id,
        prompt: 'Must reject delegated child',
      })).rejects.toThrow(/subagent/)

      // Child appendDurable failure rolls back inherited child leases cleanly.
      const origAppendDurable = boot.ctx.sessions.appendDurable.bind(boot.ctx.sessions)
      let failChildDurableOnce = true
      boot.ctx.sessions.appendDurable = async (session, entries) => {
        if (failChildDurableOnce && session.header.origin === 'subagent') {
          failChildDurableOnce = false
          throw new Error('CHILD_DURABLE_FAIL')
        }
        return origAppendDurable(session, entries)
      }
      await expect(startInProcessRun({
        label: 'kb-child-fail',
        prompt: [{ type: 'text', text: 'Should fail cleanly' }],
        parent: parentAgent,
        signal: new AbortController().signal,
        descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'spawn', label: 'kb-child-fail' }),
      }, {})).rejects.toThrow(/CHILD_DURABLE_FAIL/)
      boot.ctx.sessions.appendDurable = origAppendDurable

      // Ordinary session auto-bind rolls back attached Ask Knowledge leases when appendDurable fails.
      let failOrdinaryDurableOnce = true
      boot.ctx.sessions.appendDurable = async (session, entries) => {
        if (failOrdinaryDurableOnce && session.header.parentSession === undefined) {
          failOrdinaryDurableOnce = false
          throw new Error('ORDINARY_DURABLE_FAIL')
        }
        return origAppendDurable(session, entries)
      }
      await expect(boot.ctx.sessionController.create({ cwd: folder })).rejects.toThrow(/ORDINARY_DURABLE_FAIL/)
      boot.ctx.sessions.appendDurable = origAppendDurable

      await childRun.dispose()
      await boot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot.ctx), 1)

      // When Ask Knowledge is unmounted, unseeded spawned child strips knowledgeLibraries so prompt never lies.
      const noAkHome = join(tempRoot, 'm4-spawn-no-ak-home')
      const noAkFolder = join(tempRoot, 'm4-spawn-no-ak-folder')
      await mkdir(noAkFolder, { recursive: true })
      const noAkBoot = await bootHost({
        dshHome: noAkHome,
        workspaceRoot: noAkFolder,
        mountAskKnowledge: false,
        mountSessionController: true,
      })
      const noAkWs = await noAkBoot.ctx.workspaceRegistry.create(noAkFolder, 'No AK WS')
      await noAkBoot.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: noAkWs.id,
        expectedRevision: 0,
        knowledgeLibraryIds: ['phantom-lib'],
      })
      const noAkParent = await noAkBoot.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: noAkWs.id,
        prompt: 'Seed no-AK parent',
      })
      await waitAgentIdle(noAkBoot.ctx, noAkParent.sessionId)
      const noAkOrdinary = await noAkBoot.ctx.sessionController.create({ cwd: noAkFolder })
      expect(
        noAkBoot.ctx.sessionProjections.snapshot(
          noAkBoot.ctx.sessions.get(noAkOrdinary.sessionId)!,
          ['projectSessionBinding'],
        ).values.projectSessionBinding?.workspaceId,
      ).toBe(noAkWs.id)
      const noAkRun = await startInProcessRun({
        label: 'no-ak-child',
        prompt: [{ type: 'text', text: 'No AK child' }],
        parent: noAkBoot.ctx.agents.get(noAkParent.sessionId)!,
        signal: new AbortController().signal,
        descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'spawn', label: 'no-ak-child' }),
      }, {})
      const noAkChild = noAkRun.localAgent as Agent
      await noAkRun.result
      const noAkBinding = noAkBoot.ctx.sessionProjections.snapshot(
        noAkChild.session,
        ['projectSessionBinding'],
      ).values.projectSessionBinding
      expect(noAkBinding?.knowledgeLibraries).toEqual([])
      await noAkRun.dispose()
      await noAkBoot.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(noAkBoot.ctx), 1)
    }

    // 4. Ordinary user forks (`sessionController.fork`) work in live & cold submitComposer and live & cold task grants,
    // appear in Project Space overview, and do not reattach to a replacement workspace after removal.
    {
      const home = join(tempRoot, 'm4-user-fork-home')
      const folder = join(tempRoot, 'm4-user-fork-folder')
      await mkdir(folder, { recursive: true })
      const boot1Reqs: GenerateOptions[] = []
      const boot1 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: boot1Reqs,
        mountSessionController: true,
        mountPermissions: true,
      })
      const ws = await boot1.ctx.workspaceRegistry.create(folder, 'User Fork WS')
      await boot1.ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'FORK_RULE_42',
      })
      const parent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Parent turn 1',
      })
      await waitAgentIdle(boot1.ctx, parent.sessionId)

      const forked = await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      const ov1 = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ov1.sessions.some(s => s.sessionId === forked.sessionId)).toBe(true)

      // Live composer and live task grant accept the user-forked session!
      const liveForkRes = await boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: forked.sessionId,
        prompt: 'Live follow-up on user fork',
      })
      expect(liveForkRes.dispatched).toBe(true)
      await waitAgentIdle(boot1.ctx, forked.sessionId)
      const liveGrant = await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId: ws.id,
        sessionId: forked.sessionId,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 300_000,
      })
      expect(liveGrant.sessionId).toBe(forked.sessionId)
      await boot1.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot1.ctx), 1)

      // Cold reboot: cold task grant AND cold composer submit both succeed on the user-forked session!
      const boot2 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountPermissions: true,
      })
      const coldGrant = await boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId: ws.id,
        sessionId: forked.sessionId,
        mode: 'workspace-write',
        capabilities: ['command'],
        ttlMs: 300_000,
      })
      expect(coldGrant.sessionId).toBe(forked.sessionId)
      const coldForkRes = await boot2.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: forked.sessionId,
        prompt: 'Cold follow-up on user fork',
      })
      expect(coldForkRes.dispatched).toBe(true)
      await waitAgentIdle(boot2.ctx, forked.sessionId)
      expect(boot2.ctx.sandboxPolicy.resolve({
        session: boot2.ctx.sessions.get(forked.sessionId)!,
        capability: 'command',
      }).mode).toBe('workspace-write')

      // Removing the workspace and re-adding the directory does NOT record a fork of the old session in the new workspace!
      await boot2.ctx.workspaceRegistry.delete(ws.id)
      const wsReplacement = await boot2.ctx.workspaceRegistry.create(folder, 'Replacement Fork WS')
      const forkOfRemoved = await boot2.ctx.sessionController.fork({ sessionId: forked.sessionId })
      expect((await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: wsReplacement.id })).sessions)
        .toEqual([])
      expect(wsReplacement.sessionIds).not.toContain(forkOfRemoved.sessionId)
      await boot2.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot2.ctx), 1)
    }
  })

  const findWorkspaceSqlitePath = async (home: string): Promise<string> => {
    const dir = join(home, 'project-workspaces')
    const files = (await readdir(dir)).filter(name => name.endsWith('.sqlite'))
    expect(files).toHaveLength(1)
    return join(dir, files[0]!)
  }

  it('prevents SQLite contention and write failures from exposing rejected binding/mentions on lazy, fresh, and ordinary creation while never holding a write lock across awaits', async () => {
    // 1. Real SQLite BEGIN IMMEDIATE contention on lazy first binding, fresh creation, and ordinary create.
    for (const kind of ['lazy-contention', 'fresh-contention'] as const) {
      const home = join(tempRoot, `sqlite-${kind}-home`)
      const folder = join(tempRoot, `sqlite-${kind}-folder`)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'notes.md'), 'ONLY_APPROVED_MATERIAL_SQLITE', 'utf8')
      const llmReqs: GenerateOptions[] = []
      const { ctx } = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        llmRequests: llmReqs,
        mountAskKnowledge: true,
        mountSessionController: true,
      })
      const lazy = kind === 'lazy-contention'
      const pre = lazy ? await ctx.sessionController.create({ cwd: folder }) : undefined
      if (pre !== undefined) await ctx.sessions.flush(ctx.sessions.get(pre.sessionId)!)
      const ws = await ctx.workspaceRegistry.create(folder, `SQLite ${kind}`)
      if (pre !== undefined) await ws.attachSession(pre.sessionId)
      const lib = await ctx.askKnowledge.createLibrary({ displayName: 'Contention Lib' })
      await ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'PROJECT_RULE_SQLITE',
        knowledgeLibraryIds: [lib.id],
      })
      const sqlitePath = await findWorkspaceSqlitePath(home)
      const externalDb = new DatabaseSync(sqlitePath)
      externalDb.exec('BEGIN IMMEDIATE')
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          ...pre !== undefined ? { sessionId: pre.sessionId } : {},
          prompt: 'Please use @asset:notes.md',
        })).rejects.toThrow(/database is locked/)
      } finally {
        externalDb.exec('ROLLBACK')
        externalDb.close()
      }

      // Zero model calls; fresh creation leaves zero listing/saved orphan,
      // while adopted pre-workspace lazy contention keeps only the unbound private task.
      expect(llmReqs).toHaveLength(0)
      const savedIds = (await ctx.sessionPersistence.list()).map(item => item.header.id)
      const overview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      if (!lazy) {
        expect(overview.sessions).toEqual([])
        expect(savedIds).toEqual([])
        // Retry after contention clears succeeds cleanly and lists the session.
        const freshRetry = await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          prompt: 'Fresh retry after lock release @asset:notes.md',
        })
        expect(freshRetry.dispatched).toBe(true)
        await waitAgentIdle(ctx, freshRetry.sessionId)
        expect((await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).sessions.some(
          s => s.sessionId === freshRetry.sessionId,
        )).toBe(true)
      } else {
        const sid = pre!.sessionId
        expect(overview.sessions).toEqual([
          expect.objectContaining({ sessionId: sid, isPrivate: true, bundleRevision: null }),
        ])
        expect(overview.sharedSessions).toEqual([])
        expect(overview.activity.some(a => a.entityId === sid && a.kind === 'session_created')).toBe(false)
        const inspected = await ctx.sessionController.inspect(sid)
        expect(JSON.stringify(inspected.events)).not.toContain('PROJECT_RULE_SQLITE')
        expect(JSON.stringify(inspected.events)).not.toContain('ONLY_APPROVED_MATERIAL_SQLITE')
        expect(ctx.sessionProjections.snapshot(ctx.sessions.get(sid)!, ['askKnowledgeBindings']).values.askKnowledgeBindings)
          .toEqual([])

        // Later ordinary prompt sees ZERO rejected instructions or mentions in model requests or dsh_session_log!
        await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
        await ctx.plugin(SessionLogDeepseek, { enabled: true })
        const ord = await ctx.sessionController.prompt({
          sessionId: sid,
          requestId: 'sqlite-ord-1' as SessionRequestId,
          mode: 'queue',
          content: [{ type: 'text', text: 'Ordinary follow-up after SQLite lock' }],
        }, new AbortController().signal)
        expect(ord.accepted).toBe(true)
        await waitAgentIdle(ctx, sid)
        expect(JSON.stringify(llmReqs)).not.toContain('PROJECT_RULE_SQLITE')
        expect(JSON.stringify(llmReqs)).not.toContain('ONLY_APPROVED_MATERIAL_SQLITE')
        const wire = await ctx.deepseekLlmApiExtensions.prepare({
          sessionId: sid,
          signal: new AbortController().signal,
          body: { messages: [{ role: 'user', content: 'continue' }] },
        })
        expect(JSON.stringify(wire.fields.dsh_session_log?.events ?? [])).not.toContain('PROJECT_RULE_SQLITE')
        expect(JSON.stringify(wire.fields.dsh_session_log?.events ?? [])).not.toContain('ONLY_APPROVED_MATERIAL_SQLITE')

        // Lazy retry after contention clears binds, lists, and dispatches cleanly!
        const retried = await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: sid,
          prompt: 'Retry after lock release',
        })
        expect(retried.dispatched).toBe(true)
        await waitAgentIdle(ctx, sid)
        expect((await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).sessions.some(
          s => s.sessionId === sid,
        )).toBe(true)
      }

      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)
    }
  })

  it('handles ordinary creation contention, read-only DB failure, non-blocking appendDurable, and compensating rollback', async () => {
    // 1. Equivalent DB write failure (read-only .sqlite file opened after restart) fails closed with zero JSONL leak, then retries cleanly.
    const roHome = join(tempRoot, 'sqlite-readonly-home')
    const roFolder = join(tempRoot, 'sqlite-readonly-folder')
    await mkdir(roFolder, { recursive: true })
    await writeFile(join(roFolder, 'notes.md'), 'READONLY_ASSET_99', 'utf8')
    const roBoot1 = await bootHost({ dshHome: roHome, workspaceRoot: roFolder, mountSessionController: true })
    const roPre = await roBoot1.ctx.sessionController.create({ cwd: roFolder })
    await roBoot1.ctx.sessions.flush(roBoot1.ctx.sessions.get(roPre.sessionId)!)
    const roWs = await roBoot1.ctx.workspaceRegistry.create(roFolder, 'Readonly SQLite WS')
    await roWs.attachSession(roPre.sessionId)
    await roBoot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: roWs.id,
      expectedRevision: 0,
      instructions: 'READONLY_RULE_99',
    })
    const roSqlitePath = await findWorkspaceSqlitePath(roHome)
    await roBoot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(roBoot1.ctx), 1)

    const roProjectsDir = join(roHome, 'project-workspaces')
    const roFiles = await readdir(roProjectsDir)
    for (const name of roFiles) {
      await chmod(join(roProjectsDir, name), 0o444)
    }
    await chmod(roProjectsDir, 0o555)
    const roBoot2 = await bootHost({ dshHome: roHome, workspaceRoot: roFolder, mountSessionController: true })
    try {
      await expect(roBoot2.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: roWs.id,
        sessionId: roPre.sessionId,
        prompt: 'Read-only DB @asset:notes.md',
      })).rejects.toThrow(/readonly|read-only|attempt to write|unable to open/i)
      expect(JSON.stringify((await roBoot2.ctx.sessionController.inspect(roPre.sessionId)).events))
        .not.toContain('READONLY_RULE_99')
      expect(JSON.stringify((await roBoot2.ctx.sessionController.inspect(roPre.sessionId)).events))
        .not.toContain('READONLY_ASSET_99')
    } finally {
      await chmod(roProjectsDir, 0o755)
      for (const name of roFiles) {
        await chmod(join(roProjectsDir, name), 0o644)
      }
      await roBoot2.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(roBoot2.ctx), 1)
    }
    const roBoot3 = await bootHost({ dshHome: roHome, workspaceRoot: roFolder, mountSessionController: true })
    const roRetry = await roBoot3.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: roWs.id,
      sessionId: roPre.sessionId,
      prompt: 'Retry after DB writable @asset:notes.md',
    })
    expect(roRetry.dispatched).toBe(true)
    await waitAgentIdle(roBoot3.ctx, roPre.sessionId)
    expect((await roBoot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: roWs.id })).sessions.some(
      s => s.sessionId === roPre.sessionId,
    )).toBe(true)
    expect(roSqlitePath).toContain('.sqlite')
    await roBoot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(roBoot3.ctx), 1)

    // 2. Non-blocking appendDurable (zero SQLite lock across await), hidden uncommitted rows,
    // ordinary create contention, compensating SQLite rollback, and archive mid-appendDurable.
    const home = join(tempRoot, 'sqlite-nonblocking-home')
    const folder = join(tempRoot, 'sqlite-nonblocking-folder')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'NONBLOCKING_ASSET_88', 'utf8')
    const { ctx } = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountAskKnowledge: true,
      mountSessionController: true,
    })
    const pre = await ctx.sessionController.create({ cwd: folder })
    await ctx.sessions.flush(ctx.sessions.get(pre.sessionId)!)
    const ws = await ctx.workspaceRegistry.create(folder, 'Nonblocking SQLite WS')
    await ws.attachSession(pre.sessionId)
    const lib = await ctx.askKnowledge.createLibrary({ displayName: 'Nonblocking Lib' })
    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'NONBLOCKING_RULE_88',
      knowledgeLibraryIds: [lib.id],
    })
    const sqlitePath = await findWorkspaceSqlitePath(home)

    // 2a. Ordinary sessionController.create({ cwd }) under SQLite contention fails closed and rolls back attachment + KB.
    const beforeWsMembers = [...ws.sessionIds]
    const lockDb2 = new DatabaseSync(sqlitePath)
    lockDb2.exec('BEGIN IMMEDIATE')
    try {
      await expect(ctx.sessionController.create({ cwd: folder })).rejects.toThrow(/database is locked/)
    } finally {
      lockDb2.exec('ROLLBACK')
      lockDb2.close()
    }
    expect(ws.sessionIds).toEqual(beforeWsMembers)

    // 2b. Pause appendDurable mid-flight on lazy binding: prove ZERO SQLite write lock is held
    // across awaited work AND uncommitted session/activity stay hidden until appendDurable resolves.
    const origAppendDurable = ctx.sessions.appendDurable.bind(ctx.sessions)
    let enteredAppend!: () => void
    const appendEntered = new Promise<void>((resolve) => { enteredAppend = resolve })
    let releaseAppend!: () => void
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve })
    let holdOnce = true
    ctx.sessions.appendDurable = async (session, entries) => {
      if (holdOnce && session.id === pre.sessionId) {
        holdOnce = false
        enteredAppend()
        await appendGate
      }
      return origAppendDurable(session, entries)
    }
    const inFlightLazy = ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: pre.sessionId,
      prompt: 'Paused during appendDurable @asset:notes.md',
    })
    await appendEntered

    // Independent SQLite connection acquires BEGIN IMMEDIATE immediately (zero lock held across await!),
    // and concurrent createPlanCard commits cleanly while appendDurable is paused!
    const probeDb = new DatabaseSync(sqlitePath)
    probeDb.exec('BEGIN IMMEDIATE')
    probeDb.exec('ROLLBACK')
    probeDb.close()
    const cardWhilePaused = await ctx.desktopProjectWorkspace.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 0,
      title: 'Concurrent Card During Append',
    })
    expect(cardWhilePaused.card.title).toBe('Concurrent Card During Append')

    // Uncommitted session and its paired session_created activity remain hidden while paused!
    const ovPaused = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovPaused.sessions.some(s => s.sessionId === pre.sessionId)).toBe(false)
    expect(ovPaused.activity.some(a => a.entityId === pre.sessionId)).toBe(false)
    expect((await ctx.projectWorkspaces.listActivity({ workspaceId: ws.id })).some(a => a.entityId === pre.sessionId)).toBe(false)

    releaseAppend()
    ctx.sessions.appendDurable = origAppendDurable
    const finishedLazy = await inFlightLazy
    expect(finishedLazy.dispatched).toBe(true)
    await waitAgentIdle(ctx, pre.sessionId)
    const ovDone = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovDone.sessions.some(s => s.sessionId === pre.sessionId)).toBe(true)
    expect(ovDone.activity.some(a => a.entityId === pre.sessionId)).toBe(true)

    // 2c. Downstream appendDurable failure after SQLite recordProjectSession rolls back project_sessions + activity,
    // and when secondary rollback also hits a SQLite lock, the primary appendDurable error still propagates cleanly.
    const pre2 = await ctx.sessionController.create({ cwd: folder })
    await ctx.sessions.flush(ctx.sessions.get(pre2.sessionId)!)
    ctx.sessions.appendDurable = async () => {
      throw new Error('DOWNSTREAM_APPEND_BOOM')
    }
    await expect(ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Fresh fails at appendDurable',
    })).rejects.toThrow(/DOWNSTREAM_APPEND_BOOM/)
    const afterFreshFail = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterFreshFail.sessions.map(s => s.sessionId).sort()).toEqual([pre.sessionId, pre2.sessionId].sort())

    // Secondary rollback failure under SQLite lock does NOT mask primary appendDurable error!
    let lockDuringRollback: DatabaseSync | undefined
    ctx.sessions.appendDurable = async () => {
      lockDuringRollback = new DatabaseSync(sqlitePath)
      lockDuringRollback.exec('BEGIN IMMEDIATE')
      throw new Error('PRIMARY_APPEND_ERROR')
    }
    try {
      await expect(ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        prompt: 'Fresh fails while rollback locked',
      })).rejects.toThrow(/PRIMARY_APPEND_ERROR/)
    } finally {
      lockDuringRollback?.exec('ROLLBACK')
      lockDuringRollback?.close()
      ctx.sessions.appendDurable = origAppendDurable
    }

    // 2d. Session archived mid-appendDurable during ordinary create rolls back SQLite + workspace attachment.
    ctx.sessions.appendDurable = async (session, entries) => {
      const committed = await origAppendDurable(session, entries)
      await ctx.workspaceRegistry.archiveSession(session.id)
      return committed
    }
    const archivedMidCreate = await ctx.sessionController.create({ cwd: folder })
    ctx.sessions.appendDurable = origAppendDurable
    expect((await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).sessions.some(
      s => s.sessionId === archivedMidCreate.sessionId,
    )).toBe(false)
    expect(ws.sessionIds).not.toContain(archivedMidCreate.sessionId)

    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)
  })

  it('surfaces adopted pre-workspace and pre-upgrade cold ordinary conversations cleanly without storage mutation, prevents false pre-attachment activity after crash, and retains historical activity for detached/archived committed sessions', async () => {
    const home = join(tempRoot, 'adopted-and-activity-home')
    const folder = join(tempRoot, 'adopted-and-activity-folder')
    const otherFolder = join(tempRoot, 'adopted-and-activity-other')
    await mkdir(folder, { recursive: true })
    await mkdir(otherFolder, { recursive: true })

    // 1. Create pre-workspace / pre-upgrade ordinary conversations BEFORE the workspace exists.
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const preTitle = await boot1.ctx.sessionController.create({ cwd: folder })
    const prePrompt = await boot1.ctx.sessionController.create({ cwd: folder })
    const preEmpty = await boot1.ctx.sessionController.create({ cwd: folder })
    const unattached = await boot1.ctx.sessionController.create({ cwd: folder })
    const wrongCwd = await boot1.ctx.sessionController.create({ cwd: otherFolder })

    // Give preTitle a legacy ask-knowledge event + explicit session/title + user prompt;
    // give prePrompt a >60-char prompt (no explicit title); leave preEmpty blank.
    const sTitle = boot1.ctx.sessions.get(preTitle.sessionId)!
    const titleUserEvt = sTitle.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '   ' }, { type: 'text', text: 'Ignored after explicit title' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const appendRaw = (
      target: { append(type: string, data: Record<string, unknown>): unknown },
      type: string,
      data: Record<string, unknown>,
    ): void => {
      target.append(type, data)
    }
    appendRaw(sTitle, 'session/title', {
      title: 'Pre-Upgrade Research Chat',
      messageSeqs: [titleUserEvt.seq],
      source: { kind: 'fallback' },
    })
    sTitle.append('ask-knowledge/bound', {
      libraryId: 'legacy-lib-1',
      displayName: 'Legacy Library',
    })
    sTitle.append('ask-knowledge/unbound', {
      libraryId: 'legacy-lib-1',
    })
    await boot1.ctx.sessions.flush(sTitle)

    const sPrompt = boot1.ctx.sessions.get(prePrompt.sessionId)!
    const longPrompt = 'Investigate adopted pre-workspace conversation history beyond sixty characters cleanly'
    sPrompt.append('user/message', createUserMessage({
      content: [{ type: 'text', text: longPrompt }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await boot1.ctx.sessions.flush(sPrompt)
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(preEmpty.sessionId)!)
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(unattached.sessionId)!)
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(wrongCwd.sessionId)!)

    // Register workspace AFTER those sessions already existed, then adopt only the three eligible ones
    // plus wrongCwd (which must still be excluded by canonical cwd mismatch).
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Adopted Workspace')
    await ws.attachSession(preTitle.sessionId)
    await ws.attachSession(prePrompt.sessionId)
    await ws.attachSession(preEmpty.sessionId)
    await expect(ws.attachSession(wrongCwd.sessionId)).rejects.toThrow(/cwd resolves/)

    // Live check before any Project composer submission:
    const liveOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(liveOv.sessions.map(s => s.sessionId).sort()).toEqual(
      [preTitle.sessionId, prePrompt.sessionId, preEmpty.sessionId].sort(),
    )
    expect(liveOv.sessions.find(s => s.sessionId === preTitle.sessionId)).toMatchObject({
      title: 'Pre-Upgrade Research Chat',
      isPrivate: true,
      bundleRevision: null,
    })
    expect(liveOv.sessions.find(s => s.sessionId === prePrompt.sessionId)).toMatchObject({
      title: `${longPrompt.slice(0, 57)}...`,
      isPrivate: true,
      bundleRevision: null,
    })
    expect(liveOv.sessions.find(s => s.sessionId === preEmpty.sessionId)).toMatchObject({
      title: 'Adopted Workspace',
      isPrivate: true,
      bundleRevision: null,
    })
    expect(liveOv.sharedSessions).toEqual([])
    expect(liveOv.activity).toEqual([])
    expect(liveOv.sharedActivity).toEqual([])

    // Verify ZERO SQLite project_sessions rows and ZERO project/session-bound events were written!
    const sqlitePath = await findWorkspaceSqlitePath(home)
    const countSqliteSessions = (): number => {
      const db = new DatabaseSync(sqlitePath)
      try {
        return (db.prepare('SELECT COUNT(*) AS n FROM project_sessions').get() as { n: number }).n
      } finally {
        db.close()
      }
    }
    expect(countSqliteSessions()).toBe(0)

    // Snapshot raw JSONL bytes before cold reboot + listing so we prove read-only listing causes ZERO file mutation.
    const sessionsDir = join(home, 'sessions')
    const jsonlFiles = (await readdir(sessionsDir)).filter(f => f.endsWith('.jsonl'))
    const beforeBytes = new Map<string, string>()
    for (const file of jsonlFiles) {
      beforeBytes.set(file, await readFile(join(sessionsDir, file), 'utf8'))
    }

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 2. Cold reboot: all adopted pre-upgrade conversations remain selectable without mutating JSONL or SQLite!
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!
    const coldOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(coldOv.sessions.map(s => s.sessionId).sort()).toEqual(
      [preTitle.sessionId, prePrompt.sessionId, preEmpty.sessionId].sort(),
    )
    expect(coldOv.sessions.find(s => s.sessionId === preTitle.sessionId)).toMatchObject({
      title: 'Pre-Upgrade Research Chat',
      isPrivate: true,
      bundleRevision: null,
    })
    expect(coldOv.sharedSessions).toEqual([])
    expect(countSqliteSessions()).toBe(0)
    for (const [file, content] of beforeBytes) {
      expect(await readFile(join(sessionsDir, file), 'utf8')).toBe(content)
    }

    // 3. Cold task grant succeeds before composer submit; detach/archive hide both session and grant;
    // reattach/unarchive restore them cleanly.
    const adoptedGrant = await boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: prePrompt.sessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })
    expect((await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).activeGrants.map(g => g.grantId))
      .toContain(adoptedGrant.grantId)

    await ws2.detachSession(prePrompt.sessionId)
    const afterDetach = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterDetach.sessions.some(s => s.sessionId === prePrompt.sessionId)).toBe(false)
    expect(afterDetach.activeGrants.some(g => g.grantId === adoptedGrant.grantId)).toBe(false)

    await ws2.attachSession(prePrompt.sessionId)
    const afterReattach = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterReattach.sessions.some(s => s.sessionId === prePrompt.sessionId)).toBe(true)
    expect(afterReattach.activeGrants.some(g => g.grantId === adoptedGrant.grantId)).toBe(true)

    await boot2.ctx.workspaceRegistry.archiveSession(prePrompt.sessionId)
    const afterArchive = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterArchive.sessions.some(s => s.sessionId === prePrompt.sessionId)).toBe(false)
    expect(afterArchive.activeGrants.some(g => g.grantId === adoptedGrant.grantId)).toBe(false)

    await boot2.ctx.workspaceRegistry.unarchiveSession(prePrompt.sessionId)
    expect((await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).sessions.some(
      s => s.sessionId === prePrompt.sessionId,
    )).toBe(true)

    // 4. Failed new composer registration whose detach compensation fails stays hidden (never impersonates adopted session),
    // AND an abrupt failure BEFORE workspace.attachSession writes ZERO session_created activity!
    const origAttach = ws2.attachSession.bind(ws2)
    ws2.attachSession = async () => {
      throw new Error('CRASH_BEFORE_ATTACH')
    }
    await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Never attached before crash',
      isPrivate: false,
    })).rejects.toThrow(/CRASH_BEFORE_ATTACH/)
    ws2.attachSession = origAttach

    const afterPreAttachFail = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterPreAttachFail.activity).toEqual([])
    expect(afterPreAttachFail.sharedActivity).toEqual([])
    expect(countSqliteSessions()).toBe(0)

    const origAppend = boot2.ctx.sessions.appendDurable.bind(boot2.ctx.sessions)
    const origDetach = ws2.detachSession.bind(ws2)
    boot2.ctx.sessions.appendDurable = async () => {
      throw new Error('APPEND_FAIL_WITH_STUCK_ATTACH')
    }
    ws2.detachSession = async () => {
      throw new Error('DETACH_COMPENSATION_FAIL')
    }
    await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Failed new registration',
    })).rejects.toThrow(/APPEND_FAIL_WITH_STUCK_ATTACH/)
    boot2.ctx.sessions.appendDurable = origAppend
    ws2.detachSession = origDetach

    const afterFailedNew = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterFailedNew.sessions.map(s => s.sessionId).sort()).toEqual(
      [preTitle.sessionId, prePrompt.sessionId, preEmpty.sessionId].sort(),
    )
    expect(afterFailedNew.activity).toEqual([])

    // 5. Committed shared project session retains its historical session_created activity
    // when later detached or archived (both live and after restart), while unattached and
    // forked-from-detached sessions write zero phantom rows.
    const committed = await boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Real committed shared task',
      isPrivate: false,
    })
    await waitAgentIdle(boot2.ctx, committed.sessionId)
    const beforeHistoryDetach = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(beforeHistoryDetach.activity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)
    expect(beforeHistoryDetach.sharedActivity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)

    // Forking committed session while detached must NOT record the fork in SQLite or workspace!
    await ws2.detachSession(committed.sessionId)
    const forkOfDetached = await boot2.ctx.sessionController.fork({ sessionId: committed.sessionId })
    expect(ws2.sessionIds).not.toContain(forkOfDetached.sessionId)

    const afterCommittedDetachLive = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterCommittedDetachLive.sessions.some(s => s.sessionId === committed.sessionId)).toBe(false)
    expect(afterCommittedDetachLive.sessions.some(s => s.sessionId === forkOfDetached.sessionId)).toBe(false)
    expect(afterCommittedDetachLive.activity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)
    expect(afterCommittedDetachLive.sharedActivity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)

    await boot2.ctx.workspaceRegistry.archiveSession(committed.sessionId)
    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const afterRestartHistory = await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterRestartHistory.sessions.some(s => s.sessionId === committed.sessionId)).toBe(false)
    expect(afterRestartHistory.activity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)
    expect(afterRestartHistory.sharedActivity.some(a => a.kind === 'session_created' && a.entityId === committed.sessionId)).toBe(true)
    expect(afterRestartHistory.activity.some(a => a.entityId === forkOfDetached.sessionId)).toBe(false)

    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)
  })

  it('refuses reclassifying adopted unbound private sessions to isPrivate=false (warm and cold) via Remote API while preserving intentional and existing shared tasks', async () => {
    const home = join(tempRoot, 'adopted-immut-home')
    const folder = join(tempRoot, 'adopted-immut-folder')
    await mkdir(folder, { recursive: true })
    const llmReqs: GenerateOptions[] = []
    const sig = new AbortController().signal

    // 1. Pre-workspace adopted conversations (warm + cold) with existing private history.
    const preBoot = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      llmRequests: llmReqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    const warmAdopted = await preBoot.ctx.sessionController.create({ cwd: folder })
    await preBoot.ctx.sessionController.prompt({
      sessionId: warmAdopted.sessionId,
      requestId: 'adopted-warm-init' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'PRIVATE_WARM_HISTORY_8801' }],
    }, sig)
    await waitAgentIdle(preBoot.ctx, warmAdopted.sessionId)

    const coldAdopted = await preBoot.ctx.sessionController.create({ cwd: folder })
    await preBoot.ctx.sessionController.prompt({
      sessionId: coldAdopted.sessionId,
      requestId: 'adopted-cold-init' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'PRIVATE_COLD_HISTORY_8802' }],
    }, sig)
    await waitAgentIdle(preBoot.ctx, coldAdopted.sessionId)

    const ws = await preBoot.ctx.workspaceRegistry.create(folder, 'Adopted Privacy Project')
    await ws.attachSession(warmAdopted.sessionId)
    await ws.attachSession(coldAdopted.sessionId)
    await preBoot.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'ADOPTED_PRIVACY_BRIEF',
    })
    await preBoot.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(preBoot.ctx), 1)

    // 2. Reboot: warm one adopted session, leave the other cold.
    llmReqs.length = 0
    const boot = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      llmRequests: llmReqs,
      mountSessionController: true,
      mountPermissions: true,
    })
    const resolvedWarm = await boot.ctx.sessionController.resolveAgent(warmAdopted.sessionId)
    expect('error' in resolvedWarm).toBe(false)
    expect(boot.ctx.sessions.get(coldAdopted.sessionId)).toBeUndefined()

    const beforeOv = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(beforeOv.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: warmAdopted.sessionId, isPrivate: true, bundleRevision: null }),
      expect.objectContaining({ sessionId: coldAdopted.sessionId, isPrivate: true, bundleRevision: null }),
    ]))
    expect(beforeOv.sharedSessions).toEqual([])
    expect(beforeOv.sharedActivity.filter(a => a.kind === 'session_created')).toEqual([])

    // Explicit isPrivate: false via Remote API MUST reject BEFORE mutation or model activity on BOTH warm and cold!
    await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: warmAdopted.sessionId,
      isPrivate: false,
      prompt: 'Attempt warm visibility flip',
    })).rejects.toThrow(/visibility is immutable/)
    await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: coldAdopted.sessionId,
      isPrivate: false,
      prompt: 'Attempt cold visibility flip',
    })).rejects.toThrow(/visibility is immutable/)

    expect(llmReqs).toHaveLength(0)
    // Cold session was NOT even activated on rejection.
    expect(boot.ctx.sessions.get(coldAdopted.sessionId)).toBeUndefined()
    const afterRefusalOv = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterRefusalOv.sharedSessions).toEqual([])
    expect(afterRefusalOv.sharedActivity.filter(a => a.kind === 'session_created')).toEqual([])
    expect(afterRefusalOv.activity.filter(a => a.kind === 'session_created')).toEqual([])

    // 3. Positive first use on warm (omitted isPrivate) and cold (explicit isPrivate: true) stays strictly private!
    const warmFirst = await boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: warmAdopted.sessionId,
      title: 'PRIVATE_WARM_TITLE_SECRET',
      prompt: 'First project prompt on warm adopted session',
    })
    expect(warmFirst.binding.isPrivate).toBe(true)
    expect(warmFirst.dispatched).toBe(true)
    await waitAgentIdle(boot.ctx, warmAdopted.sessionId)

    const coldFirst = await boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: coldAdopted.sessionId,
      isPrivate: true,
      title: 'PRIVATE_COLD_TITLE_SECRET',
      prompt: 'First project prompt on cold adopted session',
    })
    expect(coldFirst.binding.isPrivate).toBe(true)
    expect(coldFirst.dispatched).toBe(true)
    await waitAgentIdle(boot.ctx, coldAdopted.sessionId)

    const afterPrivateUse = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(afterPrivateUse.sharedSessions).toEqual([])
    expect(afterPrivateUse.sharedActivity.filter(a => a.kind === 'session_created')).toEqual([])
    const sharedSurfaceJson = JSON.stringify([
      afterPrivateUse.sharedSessions,
      afterPrivateUse.sharedPlan,
      afterPrivateUse.sharedActivity,
      await boot.ctx.desktopProjectWorkspace.exportSnapshot({ workspaceId: ws.id }),
    ])
    expect(sharedSurfaceJson).not.toContain('PRIVATE_WARM_TITLE_SECRET')
    expect(sharedSurfaceJson).not.toContain('PRIVATE_COLD_TITLE_SECRET')
    expect(sharedSurfaceJson).not.toContain(warmAdopted.sessionId)
    expect(sharedSurfaceJson).not.toContain(coldAdopted.sessionId)

    // 4. Intentional new shared task and follow-up on existing shared task keep working cleanly.
    const newShared = await boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Intentional Shared Task',
      isPrivate: false,
      prompt: 'Create intentional shared task',
    })
    expect(newShared.binding.isPrivate).toBe(false)
    await waitAgentIdle(boot.ctx, newShared.sessionId)

    const sharedFollowup = await boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: newShared.sessionId,
      prompt: 'Continue existing shared task',
    })
    expect(sharedFollowup.binding.isPrivate).toBe(false)
    await waitAgentIdle(boot.ctx, newShared.sessionId)

    await expect(boot.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: newShared.sessionId,
      isPrivate: true,
      prompt: 'Cannot flip shared back to private',
    })).rejects.toThrow(/visibility is immutable/)

    const finalOv = await boot.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(finalOv.sharedSessions.map(s => s.sessionId)).toEqual([newShared.sessionId])
    expect(finalOv.sharedActivity.some(a => a.entityId === newShared.sessionId)).toBe(true)

    await boot.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot.ctx), 1)
  })

  it('aligns cold and live user forks of direct and subagent parents (shared and private) across list, overview, restarts, and restored permissions', async () => {
    const home = join(tempRoot, 'subagent-fork-align-home')
    const folder = join(tempRoot, 'subagent-fork-align-folder')
    await mkdir(folder, { recursive: true })
    const sig = new AbortController().signal

    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Fork Alignment Project')
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'FORK_ALIGNMENT_RULE',
    })

    // Create one shared parent and one private parent, plus a parent-only task grant and workspace grant.
    const sharedParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Shared Parent',
      isPrivate: false,
      prompt: 'Shared parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, sharedParent.sessionId)

    const privateParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Private Parent',
      isPrivate: true,
      prompt: 'Private parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, privateParent.sessionId)

    await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: sharedParent.sessionId,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 300_000,
    })
    const wsGrant = await boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'workspace',
      workspaceId: ws.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })

    // Run delegated subagents under both shared and private parents (forked with seed & spawned fresh).
    const sharedParentAgent = boot1.ctx.agents.get(sharedParent.sessionId)!
    const sharedSubSeed = buildForkSeed(
      sharedParentAgent.session.snapshotEvents(),
      sharedParentAgent.session.snapshotEvents().at(-1)!.seq,
    )
    const sharedSubRun = await startInProcessRun({
      label: 'shared-sub',
      prompt: [{ type: 'text', text: 'Shared subagent turn' }],
      parent: sharedParentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'fork', label: 'shared-sub' }),
    }, { seed: sharedSubSeed })
    await sharedSubRun.result
    const sharedSubId = sharedSubRun.localAgent!.id
    await sharedSubRun.dispose()

    const privateParentAgent = boot1.ctx.agents.get(privateParent.sessionId)!
    const privateSubRun = await startInProcessRun({
      label: 'private-sub',
      prompt: [{ type: 'text', text: 'Private subagent turn' }],
      parent: privateParentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'spawn', label: 'private-sub' }),
    }, {})
    await privateSubRun.result
    const privateSubId = privateSubRun.localAgent!.id
    await privateSubRun.dispose()

    // True delegated subagents MUST stay out of workspace membership and top-level lists.
    const beforeColdOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(beforeColdOv.sessions.some(s => s.sessionId === sharedSubId || s.sessionId === privateSubId)).toBe(false)
    expect(beforeColdOv.sharedSessions.some(s => s.sessionId === sharedSubId || s.sessionId === privateSubId)).toBe(false)

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Cold reboot: fork BOTH cold subagents AND direct shared/private parents!
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!

    const coldSharedSubFork = await boot2.ctx.sessionController.fork({ sessionId: sharedSubId })
    const coldPrivateSubFork = await boot2.ctx.sessionController.fork({ sessionId: privateSubId })
    const directSharedFork = await boot2.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })
    const directPrivateFork = await boot2.ctx.sessionController.fork({ sessionId: privateParent.sessionId })

    const assertAlignedProjections = async (ctx: Context): Promise<void> => {
      const localList = await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'local-owner' })
      const sharedList = await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'shared' })
      const overview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const localIds = localList.map(s => s.sessionId)
      const sharedIds = sharedList.map(s => s.sessionId)
      const ovLocalIds = overview.sessions.map(s => s.sessionId)
      const ovSharedIds = overview.sharedSessions.map(s => s.sessionId)

      // Exact alignment between listProjectSessions and getOverview.
      expect(ovLocalIds).toEqual(localIds)
      expect(ovSharedIds).toEqual(sharedIds)

      // All 4 user forks + 2 parents appear in local-owner; true delegated subagents NEVER appear!
      for (const expectedLocal of [
        sharedParent.sessionId,
        privateParent.sessionId,
        coldSharedSubFork.sessionId,
        coldPrivateSubFork.sessionId,
        directSharedFork.sessionId,
        directPrivateFork.sessionId,
      ]) {
        expect(localIds).toContain(expectedLocal)
      }
      expect(localIds).not.toContain(sharedSubId)
      expect(localIds).not.toContain(privateSubId)

      // Shared projections contain shared parent + BOTH shared forks (direct and cold subagent),
      // NEVER private parent, private forks, or delegated subagents!
      expect(sharedIds.sort()).toEqual(
        [sharedParent.sessionId, coldSharedSubFork.sessionId, directSharedFork.sessionId].sort(),
      )
      for (const sid of [privateParent.sessionId, coldPrivateSubFork.sessionId, directPrivateFork.sessionId, sharedSubId, privateSubId]) {
        expect(sharedIds).not.toContain(sid)
        expect(overview.sharedActivity.some(a => a.entityId === sid)).toBe(false)
      }
      // Each successful fork has EXACTLY ONE session_created activity entry!
      const allForkIds = [
        coldSharedSubFork.sessionId,
        coldPrivateSubFork.sessionId,
        directSharedFork.sessionId,
        directPrivateFork.sessionId,
      ]
      for (const forkId of allForkIds) {
        expect(overview.activity.filter(a => a.kind === 'session_created' && a.entityId === forkId)).toHaveLength(1)
      }
      expect(overview.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === coldSharedSubFork.sessionId)).toHaveLength(1)
    }

    await assertAlignedProjections(boot2.ctx)

    // Shared Plan tool can link the cold shared subagent fork and shared query exposes the link!
    const forkAgent = boot2.ctx.agents.get(coldSharedSubFork.sessionId)!
    const linkCreate = await boot2.ctx.tools.execute({
      callId: ToolCallId('link-cold-shared-fork'),
      name: 'project_plan_mutate',
      arguments: {
        action: 'create',
        expectedRevision: 0,
        title: 'Linked To Cold Subagent Fork',
        linkedSessionId: coldSharedSubFork.sessionId,
      },
      agent: forkAgent,
      signal: sig,
    })
    expect(linkCreate.isError).toBe(false)
    const sharedPlan = await boot2.ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id, audience: 'shared' })
    expect(sharedPlan.cards.find(c => c.title === 'Linked To Cold Subagent Fork')?.linkedSessionId)
      .toBe(coldSharedSubFork.sessionId)

    // Normal restored permission behavior on cold user fork of subagent:
    // - Distinct owner (not delegated subagent), does NOT inherit parent's command task grant or delegation grant
    // - Receives active workspace filesystem grant while attached, independently of detaching parent
    // - Loses workspace grant when the fork itself is detached or archived, regains when reattached
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'command' }).mode).toBe('read-only')
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
    await ws2.detachSession(sharedParent.sessionId)
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
    await ws2.attachSession(sharedParent.sessionId)

    await ws2.detachSession(coldSharedSubFork.sessionId)
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode).toBe('read-only')
    await ws2.attachSession(coldSharedSubFork.sessionId)
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode).toBe('workspace-write')

    // Cold user fork can receive its own task-scoped grant!
    const forkTaskGrant = await boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: coldSharedSubFork.sessionId,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 300_000,
    })
    expect(forkTaskGrant.sessionId).toBe(coldSharedSubFork.sessionId)
    expect(boot2.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'command' }).mode).toBe('workspace-write')

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    // Restart again: projections, activity uniqueness, and restored permissions all hold!
    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    await assertAlignedProjections(boot3.ctx)
    const resumedFork = await boot3.ctx.sessionController.resolveAgent(coldSharedSubFork.sessionId)
    expect('error' in resumedFork).toBe(false)
    if (!('error' in resumedFork)) {
      expect(boot3.ctx.sandboxPolicy.resolve({ session: resumedFork.agent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
      expect(boot3.ctx.sandboxPolicy.resolve({ session: resumedFork.agent.session, capability: 'command' }).mode).toBe('workspace-write')
      expect(boot3.ctx.permissionPresets.current(resumedFork.agent.session)).toBe('read-only')
    }
    await boot3.ctx.desktopProjectWorkspace.revokeScopedPermission({ grantId: wsGrant.grantId })
    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)
  })

  it('prevents failed or interrupted fork attachment from leaving session_created or project_sessions rows, registers successful retry once, and retains legitimate history', async () => {
    const home = join(tempRoot, 'fork-preattach-home')
    const folder = join(tempRoot, 'fork-preattach-folder')
    await mkdir(folder, { recursive: true })

    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Fork Pre-Attach Project')
    const sharedParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Shared Parent',
      isPrivate: false,
      prompt: 'Parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, sharedParent.sessionId)
    const privateParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      title: 'Private Parent',
      isPrivate: true,
      prompt: 'Private parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, privateParent.sessionId)

    const sqlitePath = await findWorkspaceSqlitePath(home)
    const readSqliteSessionIds = (): string[] => {
      const db = new DatabaseSync(sqlitePath)
      try {
        return (db.prepare('SELECT session_id FROM project_sessions').all() as Array<{ session_id: string }>).map(r => r.session_id)
      } finally {
        db.close()
      }
    }

    // 1. Throw during workspace.attachSession on BOTH shared and private forks -> ZERO session_created or project_sessions!
    const liveWs = boot1.ctx.workspaceRegistry.get(ws.id)!
    const origAttach = liveWs.attachSession.bind(liveWs)
    liveWs.attachSession = async () => {
      throw new Error('SIMULATED_ATTACH_THROW')
    }
    let failedSharedForkId: SessionId | undefined
    const offTrackFailed = boot1.ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession === sharedParent.sessionId) {
        failedSharedForkId = agent.id
      }
    })
    await expect(boot1.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })).rejects.toThrow(/SIMULATED_ATTACH_THROW/)
    await expect(boot1.ctx.sessionController.fork({ sessionId: privateParent.sessionId })).rejects.toThrow(/SIMULATED_ATTACH_THROW/)
    offTrackFailed()
    liveWs.attachSession = origAttach
    expect(failedSharedForkId).toBeDefined()

    expect(readSqliteSessionIds().sort()).toEqual([sharedParent.sessionId, privateParent.sessionId].sort())
    const actAfterThrow = await boot1.ctx.projectWorkspaces.listActivity({ workspaceId: ws.id, audience: 'local-owner' })
    const sharedActAfterThrow = await boot1.ctx.projectWorkspaces.listActivity({ workspaceId: ws.id, audience: 'shared' })
    expect(actAfterThrow.filter(a => a.kind === 'session_created').map(a => a.entityId).sort())
      .toEqual([sharedParent.sessionId, privateParent.sessionId].sort())
    expect(sharedActAfterThrow.filter(a => a.kind === 'session_created').map(a => a.entityId))
      .toEqual([sharedParent.sessionId])

    // 2. Interruption: seeded fork created via agents.create without ever calling workspace.attachSession!
    const parentAgent = boot1.ctx.agents.get(sharedParent.sessionId)!
    const interruptedSeed = buildForkSeed(
      parentAgent.session.snapshotEvents(),
      parentAgent.session.snapshotEvents().at(-1)!.seq,
    )
    const interruptedId = SessionId('session-interrupted-fork-01')
    const interruptedHandle = await boot1.ctx.agents.create({
      sessionId: interruptedId,
      seed: interruptedSeed,
      inheritedEventCount: parentAgent.session.seq,
      meta: {
        cwd: folder,
        parentSession: sharedParent.sessionId,
        isSeeded: true,
      },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await boot1.ctx.sessions.flush(interruptedHandle.agent.session)
    await interruptedHandle.dispose()

    expect(readSqliteSessionIds()).not.toContain(interruptedId)
    expect((await boot1.ctx.projectWorkspaces.listActivity({ workspaceId: ws.id })).some(a => a.entityId === interruptedId)).toBe(false)

    // 3. Restart after throw & interruption -> failed and interrupted forks STILL absent from SQLite & views!
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!
    const ovAfterRestart = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovAfterRestart.sessions.map(s => s.sessionId).sort()).toEqual([sharedParent.sessionId, privateParent.sessionId].sort())
    expect(ovAfterRestart.activity.filter(a => a.kind === 'session_created').map(a => a.entityId).sort())
      .toEqual([sharedParent.sessionId, privateParent.sessionId].sort())
    expect(readSqliteSessionIds().sort()).toEqual([sharedParent.sessionId, privateParent.sessionId].sort())

    // 4. Retry via fresh sessionController.fork -> registers EXACTLY ONCE after attachment!
    const retriedFork = await boot2.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })
    const ovAfterRetry = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovAfterRetry.sessions.some(s => s.sessionId === retriedFork.sessionId)).toBe(true)
    expect(ovAfterRetry.sharedSessions.some(s => s.sessionId === retriedFork.sessionId)).toBe(true)
    expect(ovAfterRetry.activity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)
    expect(ovAfterRetry.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)
    expect(ovAfterRetry.activity.some(a => a.entityId === failedSharedForkId || a.entityId === interruptedId)).toBe(false)

    // 5. Retry attachment of previously unattached fork AFTER restart -> registers EXACTLY ONCE!
    await ws2.attachSession(failedSharedForkId!)
    const actAfterManualRetry = await boot2.ctx.projectWorkspaces.listActivity({ workspaceId: ws.id, audience: 'shared' })
    expect(actAfterManualRetry.filter(a => a.kind === 'session_created' && a.entityId === failedSharedForkId)).toHaveLength(1)
    expect((await boot2.ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'shared' })).some(
      s => s.sessionId === failedSharedForkId,
    )).toBe(true)

    // 6. Detach & archive genuinely attached fork -> retains legitimate historical session_created activity,
    // and re-attaching does NOT duplicate session_created!
    await ws2.detachSession(retriedFork.sessionId)
    await boot2.ctx.workspaceRegistry.archiveSession(retriedFork.sessionId)
    const ovArchived = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovArchived.sessions.some(s => s.sessionId === retriedFork.sessionId)).toBe(false)
    expect(ovArchived.sharedSessions.some(s => s.sessionId === retriedFork.sessionId)).toBe(false)
    expect(ovArchived.activity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)
    expect(ovArchived.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)

    await boot2.ctx.workspaceRegistry.unarchiveSession(retriedFork.sessionId)
    await ws2.attachSession(retriedFork.sessionId)
    const ovReattached = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovReattached.sharedSessions.some(s => s.sessionId === retriedFork.sessionId)).toBe(true)
    expect(ovReattached.activity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)
    expect(ovReattached.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === retriedFork.sessionId)).toHaveLength(1)

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    // 7. Real POSIX read-only storage.sqlite failure (`session/workspace-attach-failed`) on BOTH
    // shared and private forks leaves zero `project_sessions` or `session_created` rows!
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const storageDbPath = join(home, 'storage.sqlite')
      await chmod(storageDbPath, 0o444)
      let bootRo: Awaited<ReturnType<typeof bootHost>> | undefined
      try {
        bootRo = await bootHost({
          dshHome: home,
          workspaceRoot: folder,
          mountSessionController: true,
          mountPermissions: true,
        })
        const beforeRoIds = readSqliteSessionIds().sort()
        await expect(bootRo.ctx.sessionController.fork({ sessionId: sharedParent.sessionId }))
          .rejects.toThrow(/workspace-attach-failed|readonly/i)
        await expect(bootRo.ctx.sessionController.fork({ sessionId: privateParent.sessionId }))
          .rejects.toThrow(/workspace-attach-failed|readonly/i)
        expect(readSqliteSessionIds().sort()).toEqual(beforeRoIds)
        const ovRo = await bootRo.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(ovRo.activity.filter(a => a.kind === 'session_created')).toHaveLength(beforeRoIds.length)
      } finally {
        if (bootRo !== undefined) {
          await bootRo.ctx.fiber.dispose()
          contexts.splice(contexts.indexOf(bootRo.ctx), 1)
        }
        await chmod(storageDbPath, 0o600)
      }
    }
  })

  it('recovers staged SQLite session registrations across pre-commit and post-commit process stops without leaking draft titles, bundle revisions, or activity', async () => {
    const home = join(tempRoot, 'staged-2pc-home')
    const folder = join(tempRoot, 'staged-2pc-folder')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'STAGED_NOTES_2026', 'utf8')
    const sig = new AbortController().signal

    // 1. Seed two pre-workspace adopted ordinary conversations BEFORE the workspace is registered.
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const adoptedAbort = await boot1.ctx.sessionController.create({ cwd: folder })
    await boot1.ctx.sessionController.prompt({
      sessionId: adoptedAbort.sessionId,
      requestId: 'staged-pre-1' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Adopted history kept on pre-commit abort' }],
    }, sig)
    await waitAgentIdle(boot1.ctx, adoptedAbort.sessionId)
    const adoptedCommit = await boot1.ctx.sessionController.create({ cwd: folder })
    await boot1.ctx.sessionController.prompt({
      sessionId: adoptedCommit.sessionId,
      requestId: 'staged-pre-2' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Adopted history promoted on post-commit stop' }],
    }, sig)
    await waitAgentIdle(boot1.ctx, adoptedCommit.sessionId)

    // Also seed two blank pre-commit draft sessions before registering the workspace so
    // they have zero `project/session-bound` and zero conversation messages in their JSONL
    // (matching an uncommitted `submitNewComposerSession` killed before `appendDurable`).
    const draftSharedId = SessionId('session-draft-shared-abort')
    const draftSharedCreated = await boot1.ctx.sessionController.createOwnedSession(draftSharedId, folder)
    await boot1.ctx.sessions.flush(draftSharedCreated.agent.session)
    await draftSharedCreated.handle.dispose()

    const draftPrivateId = SessionId('session-draft-private-abort')
    const draftPrivateCreated = await boot1.ctx.sessionController.createOwnedSession(draftPrivateId, folder)
    await boot1.ctx.sessions.flush(draftPrivateCreated.agent.session)
    await draftPrivateCreated.handle.dispose()

    // Register workspace AFTER the pre-existing and blank draft sessions exist, then attach them.
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Staged Recovery Workspace')
    await ws.attachSession(adoptedAbort.sessionId)
    await ws.attachSession(adoptedCommit.sessionId)
    await ws.attachSession(draftSharedId)
    await ws.attachSession(draftPrivateId)
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'STAGED_PROJECT_RULES',
    })
    const liveWs1 = boot1.ctx.workspaceRegistry.get(ws.id)!

    // 2b. Post-commit stop on NEW shared task (attached AND project/session-bound committed in JSONL,
    // process died before commitStagedProjectSession ran).
    const committedSharedId = SessionId('session-draft-shared-commit')
    const committedSharedCreated = await boot1.ctx.sessionController.createOwnedSession(committedSharedId, folder)
    await boot1.ctx.sessions.appendDurable(committedSharedCreated.agent.session, [
      {
        type: 'project/session-bound',
        data: {
          workspaceId: ws.id,
          projectTitle: 'Staged Recovery Workspace',
          bundleRevision: 1,
          instructions: 'STAGED_PROJECT_RULES',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: false,
          boundAt: 9001,
        },
      },
    ])
    await liveWs1.attachSession(committedSharedId)
    await committedSharedCreated.handle.dispose()

    // 2c. Post-commit stop on adopted conversation (project/session-bound committed in JSONL,
    // process died before commitStagedProjectSession ran).
    const resolvedAdoptedCommit = await boot1.ctx.sessionController.resolveAgent(adoptedCommit.sessionId)
    expect('error' in resolvedAdoptedCommit).toBe(false)
    if (!('error' in resolvedAdoptedCommit)) {
      await boot1.ctx.sessions.appendDurable(resolvedAdoptedCommit.agent.session, [
        {
          type: 'project/session-bound',
          data: {
            workspaceId: ws.id,
            projectTitle: 'Staged Recovery Workspace',
            bundleRevision: 1,
            instructions: 'STAGED_PROJECT_RULES',
            knowledgeLibraries: [],
            skills: [],
            approvedCredentialRefs: [],
            isPrivate: true,
            boundAt: 9002,
          },
        },
      ])
    }

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Plant exact staged_project_sessions rows and clear any auto-recorded committed rows
    // so recovery on restart is the sole actor deciding abort vs promote.
    const sqlitePath = await findWorkspaceSqlitePath(home)
    const db = new DatabaseSync(sqlitePath)
    try {
      db.exec('DELETE FROM project_sessions; DELETE FROM project_activity WHERE kind = \'session_created\';')
      const insertStaged = db.prepare(`
        INSERT OR REPLACE INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort, has_explicit_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      insertStaged.run(draftSharedId, ws.id, 'LEAKED_SHARED_DRAFT_TITLE', 0, 1, 9000, 1, 0)
      insertStaged.run(draftPrivateId, ws.id, 'LEAKED_PRIVATE_DRAFT_TITLE', 1, 1, 9000, 1, 0)
      insertStaged.run(adoptedAbort.sessionId, ws.id, 'ABORTED_ADOPTED_TITLE', 1, 1, 9000, 0, 0)
      insertStaged.run(committedSharedId, ws.id, 'COMMITTED_SHARED_TITLE', 0, 1, 9001, 1, 0)
      insertStaged.run(adoptedCommit.sessionId, ws.id, 'COMMITTED_ADOPTED_TITLE', 1, 1, 9002, 0, 1)
    } finally {
      db.close()
    }

    // 3. Restart and trigger concurrent reads (getOverview + queryPlan + exportSnapshot + exportPlanMarkdown).
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const [ov2, listed2, sharedListed2, plan2, snap2] = await Promise.all([
      boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }),
      boot2.ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'local-owner' }),
      boot2.ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id, audience: 'shared' }),
      boot2.ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id, audience: 'shared' }),
      boot2.ctx.projectWorkspaces.exportSnapshot(ws.id),
    ])
    expect(plan2.cards).toEqual([])
    expect(snap2.revision).toBe(1)

    // Pre-commit aborted drafts are detached and absent from ALL projections and SQLite!
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!
    expect(ws2.sessionIds).not.toContain(draftSharedId)
    expect(ws2.sessionIds).not.toContain(draftPrivateId)
    expect(JSON.stringify(ov2)).not.toContain('LEAKED_SHARED_DRAFT_TITLE')
    expect(JSON.stringify(ov2)).not.toContain('LEAKED_PRIVATE_DRAFT_TITLE')
    expect(JSON.stringify(ov2)).not.toContain('ABORTED_ADOPTED_TITLE')

    // Pre-commit aborted adopted conversation stays attached as unbound private (bundleRevision: null)!
    expect(ws2.sessionIds).toContain(adoptedAbort.sessionId)
    expect(ov2.sessions.find(s => s.sessionId === adoptedAbort.sessionId)).toMatchObject({
      isPrivate: true,
      bundleRevision: null,
    })
    expect(ov2.activity.some(a => a.entityId === adoptedAbort.sessionId && a.kind === 'session_created')).toBe(false)

    // Post-commit stopped shared & adopted tasks are promoted cleanly into project_sessions & activity!
    expect(ov2.sessions.find(s => s.sessionId === committedSharedId)).toMatchObject({
      title: 'COMMITTED_SHARED_TITLE',
      isPrivate: false,
      bundleRevision: 1,
    })
    expect(ov2.sharedSessions.map(s => s.sessionId)).toEqual([committedSharedId])
    expect(sharedListed2.map(s => s.sessionId)).toEqual([committedSharedId])
    expect(listed2.map(s => s.sessionId).sort()).toEqual(
      [adoptedAbort.sessionId, committedSharedId, adoptedCommit.sessionId].sort(),
    )
    expect(ov2.sessions.find(s => s.sessionId === adoptedCommit.sessionId)).toMatchObject({
      title: 'COMMITTED_ADOPTED_TITLE',
      isPrivate: true,
      bundleRevision: 1,
    })
    expect(ov2.activity.filter(a => a.kind === 'session_created').map(a => a.entityId).sort())
      .toEqual([committedSharedId, adoptedCommit.sessionId].sort())
    expect(ov2.sharedActivity.filter(a => a.kind === 'session_created').map(a => a.entityId))
      .toEqual([committedSharedId])

    // Verify staged_project_sessions is empty and project_sessions has ONLY the 2 committed rows.
    const verifyDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      expect((verifyDb.prepare('SELECT COUNT(*) AS n FROM staged_project_sessions').get() as { n: number }).n).toBe(0)
      expect((verifyDb.prepare('SELECT session_id FROM project_sessions').all() as Array<{ session_id: string }>).map(r => r.session_id).sort())
        .toEqual([committedSharedId, adoptedCommit.sessionId].sort())
    } finally {
      verifyDb.close()
    }

    // Retry submitting on `adoptedAbort` after clean recovery succeeds normally!
    const retriedAdopted = await boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: adoptedAbort.sessionId,
      title: 'Recovered Adopted Task',
      prompt: 'Retry after abort @asset:notes.md',
    })
    expect(retriedAdopted.binding.bundleRevision).toBe(1)
    expect(retriedAdopted.binding.isPrivate).toBe(true)
    await waitAgentIdle(boot2.ctx, adoptedAbort.sessionId)
    const ovAfterRetry = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovAfterRetry.sessions.find(s => s.sessionId === adoptedAbort.sessionId)).toMatchObject({
      title: 'Recovered Adopted Task',
      isPrivate: true,
      bundleRevision: 1,
    })

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
  })

  it('preserves staged rows and membership across transient EACCES on both committed and uncommitted logs, unsupported formats, late archive/detach/dispose, and SQLite SCHEMA_INCOMPATIBLE', { timeout: 30_000 }, async () => {
    const home = join(tempRoot, 'readwindow-home')
    const folder = join(tempRoot, 'readwindow-folder')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'READWINDOW_NOTES_1476', 'utf8')
    const sig = new AbortController().signal

    const findJsonlFile = async (sessionId: SessionId): Promise<string> => {
      const matches: string[] = []
      const walk = async (dir: string): Promise<void> => {
        for (const ent of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name)
          if (ent.isDirectory()) await walk(full)
          else if ((ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zstd')) && full.includes(sessionId)) {
            matches.push(full)
          }
        }
      }
      await walk(join(home, 'sessions'))
      expect(matches).toHaveLength(1)
      return matches[0]!
    }

    // 1. Seed 5 persisted sessions:
    //    - committedNewPrivate (`detachOnAbort: 1`, committed `project/session-bound`)
    //    - committedNewShared (`detachOnAbort: 1`, committed `project/session-bound`, `isPrivate: false`)
    //    - committedAdopted (`detachOnAbort: 0`, prior history + committed `project/session-bound`)
    //    - uncommittedDraft (`detachOnAbort: 1`, empty uncommitted header-only draft)
    //    - uncommittedAdopted (`detachOnAbort: 0`, prior history, NO `project/session-bound`)
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    const adoptedCommit = await boot1.ctx.sessionController.create({ cwd: folder })
    await boot1.ctx.sessionController.prompt({
      sessionId: adoptedCommit.sessionId,
      requestId: 'rw-seed-1' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Adopted history committed' }],
    }, sig)
    await waitAgentIdle(boot1.ctx, adoptedCommit.sessionId)

    const adoptedUncommitted = await boot1.ctx.sessionController.create({ cwd: folder })
    await boot1.ctx.sessionController.prompt({
      sessionId: adoptedUncommitted.sessionId,
      requestId: 'rw-seed-2' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Adopted history uncommitted' }],
    }, sig)
    await waitAgentIdle(boot1.ctx, adoptedUncommitted.sessionId)

    const draftUncommittedId = SessionId('session-rw-uncommitted-draft')
    const draftCreated = await boot1.ctx.sessionController.createOwnedSession(draftUncommittedId, folder)
    await boot1.ctx.sessions.flush(draftCreated.agent.session)
    await draftCreated.handle.dispose()

    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'ReadWindow Workspace')
    await ws.attachSession(adoptedCommit.sessionId)
    await ws.attachSession(adoptedUncommitted.sessionId)
    await ws.attachSession(draftUncommittedId)
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'RW_RULES_221',
    })

    const newPrivateId = SessionId('session-rw-committed-private')
    const newPrivCreated = await boot1.ctx.sessionController.createOwnedSession(newPrivateId, folder)
    await boot1.ctx.sessions.appendDurable(newPrivCreated.agent.session, [{
      type: 'project/session-bound',
      data: {
        workspaceId: ws.id,
        projectTitle: 'ReadWindow Workspace',
        bundleRevision: 1,
        instructions: 'RW_RULES_221',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: true,
        boundAt: 8001,
      },
    }])
    await ws.attachSession(newPrivateId)
    await newPrivCreated.handle.dispose()

    const newSharedId = SessionId('session-rw-committed-shared')
    const newSharedCreated = await boot1.ctx.sessionController.createOwnedSession(newSharedId, folder)
    await boot1.ctx.sessions.appendDurable(newSharedCreated.agent.session, [{
      type: 'project/session-bound',
      data: {
        workspaceId: ws.id,
        projectTitle: 'ReadWindow Workspace',
        bundleRevision: 1,
        instructions: 'RW_RULES_221',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: false,
        boundAt: 8002,
      },
    }])
    await ws.attachSession(newSharedId)
    await newSharedCreated.handle.dispose()

    const resolvedAdopted = await boot1.ctx.sessionController.resolveAgent(adoptedCommit.sessionId)
    expect('error' in resolvedAdopted).toBe(false)
    if (!('error' in resolvedAdopted)) {
      await boot1.ctx.sessions.appendDurable(resolvedAdopted.agent.session, [{
        type: 'project/session-bound',
        data: {
          workspaceId: ws.id,
          projectTitle: 'ReadWindow Workspace',
          bundleRevision: 1,
          instructions: 'RW_RULES_221',
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: true,
          boundAt: 8003,
        },
      }])
    }

    // Also seed a session that will later receive a future-format (`v99`) generation on disk.
    const unsupportedFormatId = SessionId('session-rw-unsupported-v99')
    const unsupportedCreated = await boot1.ctx.sessionController.createOwnedSession(unsupportedFormatId, folder)
    await boot1.ctx.sessions.flush(unsupportedCreated.agent.session)
    await ws.attachSession(unsupportedFormatId)
    await unsupportedCreated.handle.dispose()

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    const filesById = new Map<SessionId, { readonly path: string; readonly mode: number }>()
    for (const sid of [newPrivateId, newSharedId, adoptedCommit.sessionId, draftUncommittedId, adoptedUncommitted.sessionId]) {
      const filePath = await findJsonlFile(sid)
      const mode = (await stat(filePath)).mode & 0o777
      filesById.set(sid, { path: filePath, mode })
    }
    const unsupportedV4Path = await findJsonlFile(unsupportedFormatId)
    const unsupportedDir = join(unsupportedV4Path, '..')
    const futureHeaderLine = `${JSON.stringify({ version: 99, id: unsupportedFormatId, cwd: folder, createdAt: 8009 })}\n`
    const futureGenPath = unsupportedV4Path.endsWith('.zstd')
      ? join(unsupportedDir, 'session.v99.jsonl.zstd')
      : join(unsupportedDir, 'session.v99.jsonl')

    const sqlitePath = await findWorkspaceSqlitePath(home)
    const plantDb = new DatabaseSync(sqlitePath)
    try {
      plantDb.exec('DELETE FROM project_sessions; DELETE FROM project_activity WHERE kind = \'session_created\';')
      const insert = plantDb.prepare(`
        INSERT OR REPLACE INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort, has_explicit_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      insert.run(newPrivateId, ws.id, 'STAGED_PRIV_414', 1, 1, 8001, 1, 0)
      insert.run(newSharedId, ws.id, 'STAGED_SHARED_414', 0, 1, 8002, 1, 0)
      insert.run(adoptedCommit.sessionId, ws.id, 'STAGED_ADOPTED_414', 1, 1, 8003, 0, 1)
      insert.run(draftUncommittedId, ws.id, 'STAGED_UNCOMMITTED_DRAFT_414', 0, 1, 8004, 1, 0)
      insert.run(adoptedUncommitted.sessionId, ws.id, 'STAGED_UNCOMMITTED_ADOPTED_414', 1, 1, 8005, 0, 0)
      insert.run(unsupportedFormatId, ws.id, 'STAGED_FUTURE_FORMAT_414', 0, 1, 8006, 1, 0)
    } finally {
      plantDb.close()
    }

    // 2. Transient EACCES read window on ALL 5 normal sessions (POSIX non-root) + future v99 generation
    //    appearing before first overview so both `EACCES` and `SessionFormatUnsupportedError` hit reconciliation.
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    if (unsupportedV4Path.endsWith('.zstd')) {
      await writeFile(futureGenPath, zstdCompressSync(Buffer.from(futureHeaderLine, 'utf8')))
    } else {
      await writeFile(futureGenPath, futureHeaderLine, 'utf8')
    }
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      try {
        for (const { path } of filesById.values()) {
          await chmod(path, 0)
        }
        const darkOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        // Fail closed: ZERO premature disclosure of any unreadable or future-format session!
        expect(darkOv.sessions).toEqual([])
        expect(darkOv.sharedSessions).toEqual([])
        expect(darkOv.activity.filter(a => a.kind === 'session_created')).toEqual([])
        expect(darkOv.sharedActivity.filter(a => a.kind === 'session_created')).toEqual([])
        expect(JSON.stringify(darkOv)).not.toContain('STAGED_')

        // Every staged row AND workspace membership is preserved!
        const darkWs = boot2.ctx.workspaceRegistry.get(ws.id)!
        const expectedAttached = [
          newPrivateId,
          newSharedId,
          adoptedCommit.sessionId,
          draftUncommittedId,
          adoptedUncommitted.sessionId,
          unsupportedFormatId,
        ]
        for (const sid of expectedAttached) {
          expect(darkWs.sessionIds).toContain(sid)
        }
        const darkDb = new DatabaseSync(sqlitePath, { readOnly: true })
        try {
          expect((darkDb.prepare('SELECT COUNT(*) AS n FROM staged_project_sessions').get() as { n: number }).n).toBe(6)
          expect((darkDb.prepare('SELECT COUNT(*) AS n FROM project_sessions').get() as { n: number }).n).toBe(0)
        } finally {
          darkDb.close()
        }

        // Submitting or granting to an unreadable staged fresh session fails closed!
        await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: newPrivateId,
          prompt: 'Must fail closed while EACCES',
        })).rejects.toThrow()
        await expect(boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
          scope: 'task',
          workspaceId: ws.id,
          sessionId: newPrivateId,
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 60_000,
        })).rejects.toThrow()
      } finally {
        for (const { path, mode } of filesById.values()) {
          await chmod(path, mode)
        }
      }
    }

    // 3. After permissions are restored, retry on the SAME live Host instance promotes all 3 committed
    //    sessions once, detaches uncommittedDraft, preserves uncommittedAdopted unbound, and STILL
    //    preserves unsupportedFormatId fail-closed without detaching or disclosing!
    const liveRecoveredOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const liveRecoveredOv2 = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const wsAfter = boot2.ctx.workspaceRegistry.get(ws.id)!

    expect(wsAfter.sessionIds).not.toContain(draftUncommittedId)
    expect(wsAfter.sessionIds).toContain(newPrivateId)
    expect(wsAfter.sessionIds).toContain(newSharedId)
    expect(wsAfter.sessionIds).toContain(adoptedCommit.sessionId)
    expect(wsAfter.sessionIds).toContain(adoptedUncommitted.sessionId)
    expect(wsAfter.sessionIds).toContain(unsupportedFormatId)

    expect(liveRecoveredOv.sessions.find(s => s.sessionId === newPrivateId)).toMatchObject({
      title: 'STAGED_PRIV_414',
      isPrivate: true,
      bundleRevision: 1,
    })
    expect(liveRecoveredOv.sessions.find(s => s.sessionId === newSharedId)).toMatchObject({
      title: 'STAGED_SHARED_414',
      isPrivate: false,
      bundleRevision: 1,
    })
    expect(liveRecoveredOv.sessions.find(s => s.sessionId === adoptedCommit.sessionId)).toMatchObject({
      title: 'STAGED_ADOPTED_414',
      isPrivate: true,
      bundleRevision: 1,
    })
    expect(liveRecoveredOv.sessions.find(s => s.sessionId === adoptedUncommitted.sessionId)).toMatchObject({
      isPrivate: true,
      bundleRevision: null,
    })
    expect(liveRecoveredOv.sessions.some(s => s.sessionId === draftUncommittedId)).toBe(false)
    expect(liveRecoveredOv.sessions.some(s => s.sessionId === unsupportedFormatId)).toBe(false)
    expect(liveRecoveredOv.sharedSessions.map(s => s.sessionId)).toEqual([newSharedId])
    expect(liveRecoveredOv.sharedActivity.filter(a => a.kind === 'session_created').map(a => a.entityId))
      .toEqual([newSharedId])
    expect(liveRecoveredOv.activity.filter(a => a.kind === 'session_created').map(a => a.entityId).sort())
      .toEqual([adoptedCommit.sessionId, newPrivateId, newSharedId].sort())
    expect(liveRecoveredOv2.activity.filter(a => a.kind === 'session_created')).toHaveLength(3)

    const verifyDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      // Only unsupportedFormatId remains in staged_project_sessions!
      expect((verifyDb.prepare('SELECT session_id FROM staged_project_sessions').all() as Array<{ session_id: string }>).map(r => r.session_id))
        .toEqual([unsupportedFormatId])
      expect((verifyDb.prepare('SELECT session_id FROM project_sessions').all() as Array<{ session_id: string }>).map(r => r.session_id).sort())
        .toEqual([adoptedCommit.sessionId, newPrivateId, newSharedId].sort())
    } finally {
      verifyDb.close()
    }

    // 4. Late interruption: archive during appendDurable blocks prompt dispatch and never returns raw success!
    const origAppend = boot2.ctx.sessions.appendDurable.bind(boot2.ctx.sessions)
    let archivedMidAppend = false
    boot2.ctx.sessions.appendDurable = async (session, events) => {
      const out = await origAppend(session, events)
      if (!archivedMidAppend && session.id === adoptedUncommitted.sessionId) {
        archivedMidAppend = true
        await boot2.ctx.workspaceRegistry.archiveSession(adoptedUncommitted.sessionId)
      }
      return out
    }
    const beforeLateArchiveRequests = boot2.captured.length
    try {
      await expect(boot2.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: adoptedUncommitted.sessionId,
        prompt: 'Must not dispatch after late archive during appendDurable',
      })).rejects.toThrow(/archived/)
    } finally {
      boot2.ctx.sessions.appendDurable = origAppend
    }
    expect(archivedMidAppend).toBe(true)
    expect(boot2.captured).toHaveLength(beforeLateArchiveRequests)

    // 5. Late interruption on NEW composer session: dispose during appendDurable blocks dispatch & never returns raw success!
    let releaseDisposeGate!: () => void
    const enteredAppend = new Promise<void>((resolveEntered) => {
      const origAppendDispose = boot2.ctx.sessions.appendDurable.bind(boot2.ctx.sessions)
      boot2.ctx.sessions.appendDurable = async (session, events) => {
        const out = await origAppendDispose(session, events)
        resolveEntered()
        await new Promise<void>((resolveGate) => { releaseDisposeGate = resolveGate })
        return out
      }
    })
    const beforeDisposeRequests = boot2.captured.length
    const inFlightSubmit = boot2.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'Must not dispatch when disposed mid-submit',
    })
    await enteredAppend
    const disposePromise = boot2.ctx.fiber.dispose()
    releaseDisposeGate()
    await expect(inFlightSubmit).rejects.toThrow(/disposed|not live|workspace/)
    await disposePromise
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
    expect(boot2.captured).toHaveLength(beforeDisposeRequests)

    // 6. Unsupported SQLite schema version fails closed loudly (never swallowed during reconciliation).
    const bumpDb = new DatabaseSync(sqlitePath)
    try {
      bumpDb.exec('PRAGMA user_version = 99')
    } finally {
      bumpDb.close()
    }
    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountPermissions: true,
    })
    await expect(boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
      .rejects.toMatchObject({ details: { code: 'SCHEMA_INCOMPATIBLE' } })
    await expect(boot3.ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws.id })).rejects.toMatchObject({ code: 'SCHEMA_INCOMPATIBLE' })
    await expect(boot3.ctx.projectWorkspaces.submitComposer({
      workspaceId: ws.id,
      prompt: 'Blocked by incompatible schema',
    })).rejects.toMatchObject({ code: 'SCHEMA_INCOMPATIBLE' })
    await expect(boot3.ctx.sessionController.create({ workspaceId: ws.id })).rejects.toThrow(/schema version 99/i)

    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)
  })

  it('reconciles locked post-attach fork registrations across restarts for shared Plan links, preserves committed titles on live/cold reattach, and records symmetrical warm/cold fork metadata', { timeout: 35_000 }, async () => {
    const home = join(tempRoot, 'fork-reconcile-home')
    const folder = join(tempRoot, 'fork-reconcile-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })
    const sig = new AbortController().signal

    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'WorkspaceFolderTitle')
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'SHARED_RULES',
    })
    const sharedParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      isPrivate: false,
      title: 'Custom Shared Parent Title',
      prompt: 'Shared parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, sharedParent.sessionId)

    // 1. Live & cold detach/re-attach MUST preserve committed titles & createdAt for BOTH shared and private tasks.
    const privateParent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      isPrivate: true,
      title: 'Custom Private Parent Title',
      prompt: 'Private parent turn 1',
    })
    await waitAgentIdle(boot1.ctx, privateParent.sessionId)
    const liveWs = boot1.ctx.workspaceRegistry.get(ws.id)!
    const beforeReattachOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const beforeReattach = beforeReattachOv.sharedSessions.find(s => s.sessionId === sharedParent.sessionId)!
    const beforePrivateReattach = beforeReattachOv.sessions.find(s => s.sessionId === privateParent.sessionId)!
    await liveWs.detachSession(sharedParent.sessionId)
    await liveWs.attachSession(sharedParent.sessionId)
    await liveWs.detachSession(privateParent.sessionId)
    await liveWs.attachSession(privateParent.sessionId)
    const afterLiveOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const afterLiveReattach = afterLiveOv.sharedSessions.find(s => s.sessionId === sharedParent.sessionId)!
    const afterPrivateLiveReattach = afterLiveOv.sessions.find(s => s.sessionId === privateParent.sessionId)!
    expect(afterLiveReattach.title).toBe('Custom Shared Parent Title')
    expect(afterLiveReattach.createdAt).toBe(beforeReattach.createdAt)
    expect(afterPrivateLiveReattach.title).toBe('Custom Private Parent Title')
    expect(afterPrivateLiveReattach.createdAt).toBe(beforePrivateReattach.createdAt)

    // 2. Real SQLite lock during sessionController.fork -> post-attach registration defers cleanly
    //    and converges on queryPlan({ audience: 'shared' }) live AND after restart without another domain/changed!
    const sqlitePath = await findWorkspaceSqlitePath(home)
    const lockDb = new DatabaseSync(sqlitePath)
    lockDb.exec('BEGIN IMMEDIATE')
    let lockedForkLive!: { sessionId: SessionId }
    let lockedForkRestart!: { sessionId: SessionId }
    try {
      lockedForkLive = await boot1.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })
      lockedForkRestart = await boot1.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })
    } finally {
      lockDb.exec('ROLLBACK')
      lockDb.close()
    }
    const lockedForkHeader = boot1.ctx.sessions.get(lockedForkLive.sessionId)!.header
    const lockedForkRestartHeader = boot1.ctx.sessions.get(lockedForkRestart.sessionId)!.header

    // Link BOTH locked forks on shared Plan cards via project_plan_mutate and query shared Plan
    // BEFORE creating any other fork (zero extra domain/changed events!) so pendingIndexPromotions
    // reconciles directly on read!
    const parentAgent = boot1.ctx.agents.get(sharedParent.sessionId)!
    await boot1.ctx.tools.get('project_plan_mutate')!.execute(
      {
        action: 'create',
        expectedRevision: 0,
        title: 'Card Linking Live-Reconciled Fork',
        linkedSessionId: lockedForkLive.sessionId,
      },
      { agent: parentAgent, callId: 'link-fork-1', signal: sig } as never,
    )
    await boot1.ctx.tools.get('project_plan_mutate')!.execute(
      {
        action: 'create',
        expectedRevision: 1,
        title: 'Card Linking Restart-Reconciled Fork',
        linkedSessionId: lockedForkRestart.sessionId,
      },
      { agent: parentAgent, callId: 'link-fork-2', signal: sig } as never,
    )

    const sharedPlanLive = await boot1.ctx.projectWorkspaces.queryPlan({ workspaceId: ws.id, audience: 'shared' })
    expect(sharedPlanLive.cards.find(c => c.title === 'Card Linking Live-Reconciled Fork')?.linkedSessionId)
      .toBe(lockedForkLive.sessionId)
    expect(sharedPlanLive.cards.find(c => c.title === 'Card Linking Restart-Reconciled Fork')?.linkedSessionId)
      .toBe(lockedForkRestart.sessionId)

    // Create a normal warm fork (unlocked) to verify warm vs cold symmetry!
    const warmFork = await boot1.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })
    const warmForkHeader = boot1.ctx.sessions.get(warmFork.sessionId)!.header

    // Verify warm fork recorded folded title & session.header.createdAt symmetrically.
    const ovBeforeRestart = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const warmSummary = ovBeforeRestart.sharedSessions.find(s => s.sessionId === warmFork.sessionId)!
    expect(warmSummary.title).toBe('Shared parent turn 1')
    expect(warmSummary.createdAt).toBe(warmForkHeader.createdAt)
    const liveReconciledSummary = ovBeforeRestart.sharedSessions.find(s => s.sessionId === lockedForkLive.sessionId)!
    expect(liveReconciledSummary.title).toBe('Shared parent turn 1')
    expect(liveReconciledSummary.createdAt).toBe(lockedForkHeader.createdAt)

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Remove lockedForkRestart from project_sessions & project_activity to prove cold restart backfills
    // durably from workspace.sessionIds + committed session log without domain/changed firing again!
    const stripDb = new DatabaseSync(sqlitePath)
    try {
      stripDb.prepare('DELETE FROM project_sessions WHERE session_id = ?').run(lockedForkRestart.sessionId)
      stripDb.prepare('DELETE FROM project_activity WHERE kind = \'session_created\' AND entity_id = ?').run(lockedForkRestart.sessionId)
    } finally {
      stripDb.close()
    }

    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })

    // Cold detach and re-attach of named shared AND private parents also preserve committed titles!
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!
    await ws2.detachSession(sharedParent.sessionId)
    await ws2.attachSession(sharedParent.sessionId)
    await ws2.detachSession(privateParent.sessionId)
    await ws2.attachSession(privateParent.sessionId)

    const ovAfterRestart = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    const ovAfterRestart2 = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovAfterRestart.sharedSessions.find(s => s.sessionId === sharedParent.sessionId)?.title)
      .toBe('Custom Shared Parent Title')
    expect(ovAfterRestart.sessions.find(s => s.sessionId === privateParent.sessionId)?.title)
      .toBe('Custom Private Parent Title')
    expect(ovAfterRestart.sharedSessions.some(s => s.sessionId === privateParent.sessionId)).toBe(false)
    expect(ovAfterRestart.sharedSessions.some(s => s.sessionId === lockedForkRestart.sessionId)).toBe(true)
    const coldReconciledSummary = ovAfterRestart.sharedSessions.find(s => s.sessionId === lockedForkRestart.sessionId)!
    expect(coldReconciledSummary.title).toBe('Shared parent turn 1')
    expect(coldReconciledSummary.createdAt).toBe(lockedForkRestartHeader.createdAt)
    expect(ovAfterRestart.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === lockedForkRestart.sessionId))
      .toHaveLength(1)
    expect(ovAfterRestart2.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === lockedForkRestart.sessionId))
      .toHaveLength(1)
    expect(ovAfterRestart.sharedPlan.cards.find(c => c.title === 'Card Linking Restart-Reconciled Fork')?.linkedSessionId)
      .toBe(lockedForkRestart.sessionId)

    // Failed workspace attachment during fork still creates zero rows/activity.
    const origAttach = ws2.attachSession.bind(ws2)
    const countBeforeFail = ovAfterRestart.sessions.length
    const actBeforeFail = ovAfterRestart.activity.length
    ws2.attachSession = async () => { throw new Error('EACCES: simulated attach failure') }
    try {
      await expect(boot2.ctx.sessionController.fork({ sessionId: sharedParent.sessionId })).rejects.toThrow()
    } finally {
      ws2.attachSession = origAttach
    }
    const ovAfterFail = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ovAfterFail.sessions).toHaveLength(countBeforeFail)
    expect(ovAfterFail.activity).toHaveLength(actBeforeFail)

    const checkDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      expect((checkDb.prepare('SELECT COUNT(*) AS n FROM project_sessions WHERE session_id = ?').get(lockedForkRestart.sessionId) as { n: number }).n)
        .toBe(1)
      expect((checkDb.prepare('SELECT title FROM project_sessions WHERE session_id = ?').get(sharedParent.sessionId) as { title: string }).title)
        .toBe('Custom Shared Parent Title')
    } finally {
      checkDb.close()
    }

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
  })

  it('aligns seeded fork subagent Ask Knowledge state, order, receipts, private visibility, and user forks after reopened first-use binding or post-turn KB changes', async () => {
    const home = join(tempRoot, 'seeded-fork-sub-kb-home')
    const folder = join(tempRoot, 'seeded-fork-sub-kb-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })
    const sig = new AbortController().signal

    // 1. Pre-workspace Turn 1 (unbound) ending at turn/end, then restart with Project Workspace enabled.
    const bootPre = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountAskKnowledge: false,
      mountProjectWorkspace: false,
    })
    const ws = await bootPre.ctx.workspaceRegistry.create(folder, 'ReopenForkSubKbWs')
    const parentCreated = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessionController.prompt({
      sessionId: parentCreated.sessionId,
      requestId: 'fork-sub-t1' as SessionRequestId,
      content: [{ type: 'text', text: 'Turn 1 unbound' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(bootPre.ctx, parentCreated.sessionId)
    await bootPre.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(bootPre.ctx), 1)

    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountAskKnowledge: true,
      mountProjectWorkspace: true,
    })
    const lib1 = await boot1.ctx.askKnowledge.createLibrary({ displayName: 'FIRST_USE_KB_1' })
    const lib2 = await boot1.ctx.askKnowledge.createLibrary({ displayName: 'POST_TURN_KB_2' })
    const lib3 = await boot1.ctx.askKnowledge.createLibrary({ displayName: 'POST_TURN_KB_3' })
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'FIRST_USE_SUBAGENT_RULE',
      knowledgeLibraryIds: [lib1.id],
    })
    // First-use bind BEFORE Turn 2 ends (parent's last turn/end predates both KB append and project/session-bound!).
    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: parentCreated.sessionId,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: `kb:${lib1.id}` }],
    })
    const parentResolved = await boot1.ctx.sessionController.resolveAgent(parentCreated.sessionId)
    expect('error' in parentResolved).toBe(false)
    const parentAgent = !('error' in parentResolved) ? parentResolved.agent : undefined!

    // Helper mirroring SubagentForkInProcess.completedTurnPrefix (slice up to last turn/end).
    const completedPrefixOf = (agent: Agent): SessionEvent[] => {
      const events = agent.session.snapshotEvents()
      const lastEnd = events.findLast(e => e.type === 'turn/end')
      return lastEnd === undefined ? [] : events.slice(0, lastEnd.seq + 1)
    }

    // 2. Spawn seeded fork subagent right after first-use binding (seed has NO project/session-bound and NO lib1!).
    const forkSub1 = await startInProcessRun({
      label: 'seeded-fork-after-first-use',
      prompt: [{ type: 'text', text: 'Run delegated fork subagent after first-use bind' }],
      parent: parentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'fork', label: 'seeded-fork-after-first-use' }),
    }, { seed: completedPrefixOf(parentAgent) })
    await forkSub1.result
    const sub1Agent = forkSub1.localAgent as Agent
    const sub1Id = sub1Agent.id
    const sub1Proj = boot1.ctx.sessionProjections.snapshot(
      sub1Agent.session,
      ['askKnowledgeBindings', 'askKnowledgeBinding', 'projectSessionBinding'],
    ).values
    expect(sub1Proj.askKnowledgeBindings?.map(b => b.displayName)).toEqual(['FIRST_USE_KB_1'])
    expect(sub1Proj.askKnowledgeBinding?.displayName).toBe('FIRST_USE_KB_1')
    expect(sub1Proj.projectSessionBinding?.knowledgeLibraries.map(b => b.displayName)).toEqual(['FIRST_USE_KB_1'])
    expect(sub1Proj.projectSessionBinding?.isPrivate).toBe(true)
    // Private delegated subagent stays excluded from workspace membership and shared listings.
    expect(boot1.ctx.workspaceRegistry.get(ws.id)!.sessionIds).not.toContain(sub1Id)
    await forkSub1.dispose()

    // 3. Complete Turn 2 on parent so its last turn/end now includes project/session-bound + [lib1],
    //    then attach lib2 & lib3, reorder to [lib3, lib2], and detach lib1 AFTER turn/end!
    await boot1.ctx.sessionController.prompt({
      sessionId: parentCreated.sessionId,
      requestId: 'fork-sub-t2' as SessionRequestId,
      content: [{ type: 'text', text: 'Turn 2 bound' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(boot1.ctx, parentCreated.sessionId)
    await boot1.ctx.askKnowledge.attach({ sessionId: parentCreated.sessionId, libraryId: lib2.id, mode: 'append' })
    await boot1.ctx.askKnowledge.attach({ sessionId: parentCreated.sessionId, libraryId: lib3.id, mode: 'append' })
    await boot1.ctx.askKnowledge.reorderBindings({
      sessionId: parentCreated.sessionId,
      libraryIds: [lib3.id, lib2.id, lib1.id],
    })
    await boot1.ctx.askKnowledge.detach({ sessionId: parentCreated.sessionId, libraryId: lib1.id })

    // Spawn seeded fork subagent whose seed already HAS project/session-bound + [lib1],
    // while parent's live KB bindings are now [lib3, lib2]!
    const forkSub2 = await startInProcessRun({
      label: 'seeded-fork-after-post-turn-kb-edit',
      prompt: [{ type: 'text', text: 'Run delegated fork subagent after post-turn reorder/detach' }],
      parent: parentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'fork', label: 'seeded-fork-after-post-turn-kb-edit' }),
    }, { seed: completedPrefixOf(parentAgent) })
    await forkSub2.result
    const sub2Agent = forkSub2.localAgent as Agent
    const sub2Id = sub2Agent.id
    const sub2Proj = boot1.ctx.sessionProjections.snapshot(
      sub2Agent.session,
      ['askKnowledgeBindings', 'askKnowledgeBinding'],
    ).values
    expect(sub2Proj.askKnowledgeBindings?.map(b => b.displayName)).toEqual(['POST_TURN_KB_3', 'POST_TURN_KB_2'])
    expect(sub2Proj.askKnowledgeBinding?.displayName).toBe('POST_TURN_KB_3')
    // Verify retrieval order & receipt isolation on the seeded subagent:
    // unbound detached lib1 is rejected, while bound [lib3, lib2] are queried in exact order with child-session receipts!
    const retrieveTool = boot1.ctx.tools.get('ask_knowledge_retrieve')!
    const readTool = boot1.ctx.tools.get('ask_knowledge_read')!
    await expect(retrieveTool.execute(
      { terms: ['Policy'], libraryId: lib1.id },
      { agent: sub2Agent, callId: ToolCallId('sub2-detached-lib1'), signal: sig } as never,
    )).rejects.toThrow(/is not bound/)
    const orderedRetrieve = await retrieveTool.execute(
      { terms: ['Policy'] },
      { agent: sub2Agent, callId: ToolCallId('sub2-ordered-retrieve'), signal: sig } as never,
    ) as {
      readonly wikiAttempts?: readonly { readonly attemptId: string; readonly libraryId: string; readonly sessionId: string }[]
    }
    expect(orderedRetrieve.wikiAttempts?.map(a => a.libraryId)).toEqual([lib3.id, lib2.id])
    expect(orderedRetrieve.wikiAttempts?.every(a => a.sessionId === sub2Id)).toBe(true)
    await expect(readTool.execute(
      { passageId: 'p-1', libraryId: lib2.id, wikiAttemptId: orderedRetrieve.wikiAttempts![0]!.attemptId },
      { agent: sub2Agent, callId: ToolCallId('sub2-cross-lib-read'), signal: sig } as never,
    )).rejects.toThrow(/another library|not bound|receipt/i)
    await forkSub2.dispose()

    // Also verify pure reorder on an already-seeded child (keeping existing lib3 & lib2, reversing to [lib2, lib3]!).
    await boot1.ctx.sessionController.prompt({
      sessionId: parentCreated.sessionId,
      requestId: 'fork-sub-t3' as SessionRequestId,
      content: [{ type: 'text', text: 'Turn 3 unchanged KB' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(boot1.ctx, parentCreated.sessionId)
    const prefixBeforeUnchanged = completedPrefixOf(parentAgent)
    const forkSubUnchanged = await startInProcessRun({
      label: 'seeded-fork-unchanged-kb',
      prompt: [{ type: 'text', text: 'No KB change since last turn/end' }],
      parent: parentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'fork', label: 'seeded-fork-unchanged-kb' }),
    }, { seed: prefixBeforeUnchanged })
    await forkSubUnchanged.result
    const subUnchangedEvents = forkSubUnchanged.localAgent!.session.snapshotEvents().slice(prefixBeforeUnchanged.length)
    expect(subUnchangedEvents.some(e => e.type.startsWith('ask-knowledge/'))).toBe(false)
    await forkSubUnchanged.dispose()

    // Pure post-turn reorder [lib3, lib2] -> [lib2, lib3] emits bindings-reordered on the seeded fork subagent!
    await boot1.ctx.askKnowledge.reorderBindings({
      sessionId: parentCreated.sessionId,
      libraryIds: [lib2.id, lib3.id],
    })
    const forkSubReordered = await startInProcessRun({
      label: 'seeded-fork-reordered-kb',
      prompt: [{ type: 'text', text: 'Verify pure reorder sync' }],
      parent: parentAgent,
      signal: sig,
      descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'fork', label: 'seeded-fork-reordered-kb' }),
    }, { seed: prefixBeforeUnchanged })
    await forkSubReordered.result
    const subReorderedProj = boot1.ctx.sessionProjections.snapshot(
      forkSubReordered.localAgent!.session,
      ['askKnowledgeBindings', 'askKnowledgeBinding'],
    ).values
    expect(subReorderedProj.askKnowledgeBindings?.map(b => b.displayName)).toEqual(['POST_TURN_KB_2', 'POST_TURN_KB_3'])
    expect(subReorderedProj.askKnowledgeBinding?.displayName).toBe('POST_TURN_KB_2')
    await forkSubReordered.dispose()

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 4. Cold restart and user-fork both sub1 and sub2: user forks must inherit exact synced KB order!
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountAskKnowledge: true,
      mountProjectWorkspace: true,
    })
    const userFork1 = await boot2.ctx.sessionController.fork({ sessionId: sub1Id })
    expect(boot2.ctx.sessionController.askKnowledgeBindings({ sessionId: userFork1.sessionId }).map(b => b.displayName))
      .toEqual(['FIRST_USE_KB_1'])
    const userFork2 = await boot2.ctx.sessionController.fork({ sessionId: sub2Id })
    expect(boot2.ctx.sessionController.askKnowledgeBindings({ sessionId: userFork2.sessionId }).map(b => b.displayName))
      .toEqual(['POST_TURN_KB_3', 'POST_TURN_KB_2'])
    expect(boot2.ctx.sessionController.askKnowledgeBinding({ sessionId: userFork2.sessionId })?.displayName)
      .toBe('POST_TURN_KB_3')

    const ov2 = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(ov2.sharedSessions).toEqual([])
    expect(ov2.sessions.some(s => s.sessionId === sub1Id || s.sessionId === sub2Id)).toBe(false)

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
  })

  it('preserves adopted persisted user titles and opening-prompt titles across UI-style ordinary and mention-only first use, cold restart, and untitled fallbacks', async () => {
    const home = join(tempRoot, 'adopted-title-continuity-home')
    const folder = join(tempRoot, 'adopted-title-continuity-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'ADOPTED_TITLE_NOTE', 'utf8')
    const sig = new AbortController().signal

    // 1. Pre-workspace conversations:
    //    (a) renamed conversation,
    //    (b) renamed conversation bound later via mention-only (prompt: ''),
    //    (c) prompt-only conversation (no explicit session/title),
    //    (d) model-generated / automatic session/title (takes priority over original prompt + follow-up),
    //    (e) genuinely untitled 0-turn conversation (prompt fallback),
    //    (f) genuinely untitled 0-turn conversation bound via mention-only (workspace title fallback).
    const bootPre = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: false,
    })
    const ws = await bootPre.ctx.workspaceRegistry.create(folder, 'WorkspaceFolderTitle')

    const sNamedFollowup = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessionController.prompt({
      sessionId: sNamedFollowup.sessionId,
      requestId: 'at-1' as SessionRequestId,
      content: [{ type: 'text', text: 'Original opening research question' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(bootPre.ctx, sNamedFollowup.sessionId)
    bootPre.ctx.sessions.get(sNamedFollowup.sessionId)!.append('session/title', {
      title: 'Pre-Upgrade Research Chat',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await bootPre.ctx.sessions.flush(bootPre.ctx.sessions.get(sNamedFollowup.sessionId)!)

    const sNamedMention = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessionController.prompt({
      sessionId: sNamedMention.sessionId,
      requestId: 'at-2' as SessionRequestId,
      content: [{ type: 'text', text: 'Second legacy conversation opening' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(bootPre.ctx, sNamedMention.sessionId)
    bootPre.ctx.sessions.get(sNamedMention.sessionId)!.append('session/title', {
      title: 'Budget Analysis 2026',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await bootPre.ctx.sessions.flush(bootPre.ctx.sessions.get(sNamedMention.sessionId)!)

    const sPromptOnly = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessionController.prompt({
      sessionId: sPromptOnly.sessionId,
      requestId: 'at-3' as SessionRequestId,
      content: [{ type: 'text', text: 'Original opening prompt only' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(bootPre.ctx, sPromptOnly.sessionId)

    const sAutoModelTitled = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessionController.prompt({
      sessionId: sAutoModelTitled.sessionId,
      requestId: 'at-4' as SessionRequestId,
      content: [{ type: 'text', text: 'Original question replaced by model title' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(bootPre.ctx, sAutoModelTitled.sessionId)
    type TitleProviderId = Extract<
      Parameters<typeof bootPre.ctx.sessions.get>[0] extends never
        ? never
        : Extract<SessionEvent, { type: 'session/title' }>['data']['source'],
      { kind: 'provider' }
    >['provider']
    const autoSession = bootPre.ctx.sessions.get(sAutoModelTitled.sessionId)!
    const autoUserSeq = autoSession.snapshotEvents().find(e => e.type === 'user/message')!.seq
    autoSession.append('session/title', {
      title: 'Model Generated Summary Title',
      messageSeqs: [autoUserSeq],
      source: {
        kind: 'provider',
        provider: 'builtin-llm' as TitleProviderId,
        model: { provider: 'mock', model: 'mock' },
      },
    })
    await bootPre.ctx.sessions.flush(autoSession)

    const sUntitledPrompt = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessions.flush(bootPre.ctx.sessions.get(sUntitledPrompt.sessionId)!)

    const sUntitledMention = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
    await bootPre.ctx.sessions.flush(bootPre.ctx.sessions.get(sUntitledMention.sessionId)!)

    await bootPre.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(bootPre.ctx), 1)

    // 2. Restart with Project Workspace enabled and submit UI-style requests (NO `title` field).
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: true,
    })
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'ADOPTED_TITLE_RULES',
    })

    const beforeOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(beforeOv.sessions.find(s => s.sessionId === sNamedFollowup.sessionId)?.title).toBe('Pre-Upgrade Research Chat')
    expect(beforeOv.sessions.find(s => s.sessionId === sNamedMention.sessionId)?.title).toBe('Budget Analysis 2026')
    expect(beforeOv.sessions.find(s => s.sessionId === sPromptOnly.sessionId)?.title).toBe('Original opening prompt only')
    expect(beforeOv.sessions.find(s => s.sessionId === sAutoModelTitled.sessionId)?.title).toBe('Model Generated Summary Title')

    // Also verify warm live explicit rename prior to first composer use takes priority over prior title.
    await boot1.ctx.sessionController.resolveAgent(sNamedFollowup.sessionId)
    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sNamedFollowup.sessionId,
      prompt: 'Also check appendix B please',
    })
    await waitAgentIdle(boot1.ctx, sNamedFollowup.sessionId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sNamedMention.sessionId,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'notes.md' }],
    })

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sPromptOnly.sessionId,
      prompt: 'Follow-up after opening prompt',
    })
    await waitAgentIdle(boot1.ctx, sPromptOnly.sessionId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sAutoModelTitled.sessionId,
      prompt: 'Go on to the second document',
    })
    await waitAgentIdle(boot1.ctx, sAutoModelTitled.sessionId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sUntitledPrompt.sessionId,
      prompt: 'First prompt on genuinely untitled session',
    })
    await waitAgentIdle(boot1.ctx, sUntitledPrompt.sessionId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: sUntitledMention.sessionId,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'notes.md' }],
    })

    const assertExpectedTitles = (ov: Awaited<ReturnType<typeof boot1.ctx.desktopProjectWorkspace.getOverview>>) => {
      expect(ov.sessions.find(s => s.sessionId === sNamedFollowup.sessionId)).toMatchObject({
        title: 'Pre-Upgrade Research Chat',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sessions.find(s => s.sessionId === sNamedMention.sessionId)).toMatchObject({
        title: 'Budget Analysis 2026',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sessions.find(s => s.sessionId === sPromptOnly.sessionId)).toMatchObject({
        title: 'Original opening prompt only',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sessions.find(s => s.sessionId === sAutoModelTitled.sessionId)).toMatchObject({
        title: 'Model Generated Summary Title',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sessions.find(s => s.sessionId === sUntitledPrompt.sessionId)).toMatchObject({
        title: 'First prompt on genuinely untitled session',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sessions.find(s => s.sessionId === sUntitledMention.sessionId)).toMatchObject({
        title: 'WorkspaceFolderTitle',
        isPrivate: true,
        bundleRevision: 1,
      })
      // Immutable privacy preserved across all adopted sessions.
      expect(ov.sharedSessions).toEqual([])
      expect(ov.sharedActivity.filter(a => a.kind === 'session_created')).toEqual([])
    }

    assertExpectedTitles(await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 3. Cold restart and subsequent retrieval preserve every title and privacy boundary.
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: true,
    })
    assertExpectedTitles(await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    const listedOwner = await boot2.ctx.projectWorkspaces.listProjectSessions({
      workspaceId: ws.id,
      audience: 'local-owner',
    })
    expect(listedOwner.find(s => s.sessionId === sNamedFollowup.sessionId)?.title).toBe('Pre-Upgrade Research Chat')
    expect(listedOwner.find(s => s.sessionId === sNamedMention.sessionId)?.title).toBe('Budget Analysis 2026')
    expect(listedOwner.find(s => s.sessionId === sPromptOnly.sessionId)?.title).toBe('Original opening prompt only')
    expect(listedOwner.find(s => s.sessionId === sAutoModelTitled.sessionId)?.title).toBe('Model Generated Summary Title')

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
  })

  it('preserves fork prompt, cold rename, warm rename, and contended-fork resume titles across post-attach domain/changed and shared activity', { timeout: 35_000 }, async () => {
    const home = join(tempRoot, 'post-attach-fork-titles-home')
    const folder = join(tempRoot, 'post-attach-fork-titles-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })

    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'WorkspaceFolderTitle')
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'FORK_TITLE_RULES',
    })
    const parent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      isPrivate: false,
      title: 'Custom Shared Parent Title',
      prompt: 'Shared parent opening prompt',
    })
    await waitAgentIdle(boot1.ctx, parent.sessionId)

    // 1. Fail attachSession on 4 forks: warm rename retry, cold prompt retry, cold rename retry,
    //    and cold-resumed fork that receives a live session/title before unlocked workspace.attachSession.
    const liveWs = boot1.ctx.workspaceRegistry.get(ws.id)!
    const origAttach = liveWs.attachSession.bind(liveWs)
    liveWs.attachSession = async () => { throw new Error('SIMULATED_ATTACH_FAIL') }
    const extractFailedForkSessionId = (err: unknown): SessionId => {
      const sid = (err as { readonly details?: { readonly sessionId?: SessionId } }).details?.sessionId
      if (sid === undefined) throw new Error(`expected failed fork details.sessionId, got ${String(err)}`)
      return sid
    }
    let warmRenamedForkId!: SessionId
    let coldPromptForkId!: SessionId
    let coldRenamedForkId!: SessionId
    let coldResumedLiveTitleForkId!: SessionId
    try {
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (err: unknown) {
        warmRenamedForkId = extractFailedForkSessionId(err)
      }
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (err: unknown) {
        coldPromptForkId = extractFailedForkSessionId(err)
      }
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (err: unknown) {
        coldRenamedForkId = extractFailedForkSessionId(err)
      }
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (err: unknown) {
        coldResumedLiveTitleForkId = extractFailedForkSessionId(err)
      }
    } finally {
      liveWs.attachSession = origAttach
    }
    expect(warmRenamedForkId).toBeTruthy()
    expect(coldPromptForkId).toBeTruthy()
    expect(coldRenamedForkId).toBeTruthy()
    expect(coldResumedLiveTitleForkId).toBeTruthy()

    // Warm rename before retrying attachment via sessionController.create({ sessionId, workspaceId })!
    boot1.ctx.sessions.get(warmRenamedForkId)!.append('session/title', {
      title: 'Warm Renamed Fork',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(warmRenamedForkId)!)
    await boot1.ctx.sessionController.create({ sessionId: warmRenamedForkId, workspaceId: ws.id })

    // Persist rename on coldRenamedForkId before restart (unattached).
    boot1.ctx.sessions.get(coldRenamedForkId)!.append('session/title', {
      title: 'Cold Renamed Fork',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(coldRenamedForkId)!)

    // Contended fork: SQLite locked during sessionController.fork!
    const sqlitePath = await findWorkspaceSqlitePath(home)
    const lockDb = new DatabaseSync(sqlitePath)
    lockDb.exec('BEGIN IMMEDIATE')
    let contendedForkId!: SessionId
    try {
      contendedForkId = (await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })).sessionId
    } finally {
      lockDb.exec('ROLLBACK')
      lockDb.close()
    }

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 2. Restart cold: resume + detach/reattach contendedForkId BEFORE getOverview, and retry cold forks!
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    await boot2.ctx.sessionController.resolveAgent(contendedForkId)
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!
    await ws2.detachSession(contendedForkId)
    await ws2.attachSession(contendedForkId)

    await boot2.ctx.sessionController.create({ sessionId: coldPromptForkId, workspaceId: ws.id })
    await boot2.ctx.sessionController.create({ sessionId: coldRenamedForkId, workspaceId: ws.id })

    // Resume coldResumedLiveTitleForkId first, emit a live session/title, then attach unlocked!
    await boot2.ctx.sessionController.resolveAgent(coldResumedLiveTitleForkId)
    const resumedForkSession = boot2.ctx.sessions.get(coldResumedLiveTitleForkId)!
    resumedForkSession.append('session/title', {
      title: 'Live Title Before Reattach',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await boot2.ctx.sessions.flush(resumedForkSession)
    await ws2.attachSession(coldResumedLiveTitleForkId)

    const assertForkTitlesAndActivity = (ov: Awaited<ReturnType<typeof boot2.ctx.desktopProjectWorkspace.getOverview>>) => {
      const checks: ReadonlyArray<readonly [SessionId, string]> = [
        [warmRenamedForkId, 'Warm Renamed Fork'],
        [coldPromptForkId, 'Shared parent opening prompt'],
        [coldRenamedForkId, 'Cold Renamed Fork'],
        [coldResumedLiveTitleForkId, 'Live Title Before Reattach'],
        [contendedForkId, 'Shared parent opening prompt'],
      ]
      for (const [sid, expectedTitle] of checks) {
        const sess = ov.sharedSessions.find(s => s.sessionId === sid)
        expect(sess?.title).toBe(expectedTitle)
        const acts = ov.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === sid)
        expect(acts).toHaveLength(1)
        expect(acts[0]?.summary).toBe(`Started project session "${expectedTitle}"`)
      }
    }

    assertForkTitlesAndActivity(await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    // 3. Another restart confirms durability and zero duplicate rows/activity.
    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    assertForkTitlesAndActivity(await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    const checkDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      for (const sid of [warmRenamedForkId, coldPromptForkId, coldRenamedForkId, coldResumedLiveTitleForkId, contendedForkId]) {
        expect((checkDb.prepare('SELECT COUNT(*) AS n FROM project_sessions WHERE session_id = ?').get(sid) as { n: number }).n)
          .toBe(1)
      }
    } finally {
      checkDb.close()
    }

    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)
  })

  const findSessionLogFile = async (dshHome: string, sessionId: SessionId): Promise<string> => {
    const sessionsDir = join(dshHome, 'sessions')
    const entries = await readdir(sessionsDir, { recursive: true })
    const matches = entries.filter(
      item => item.includes(sessionId) && (item.endsWith('.jsonl') || item.endsWith('.jsonl.zstd')),
    )
    expect(matches).toHaveLength(1)
    return join(sessionsDir, matches[0]!)
  }

  const withUnreadableSessionLog = async (
    ctx: Context,
    dshHome: string,
    sessionId: SessionId,
    work: () => Promise<void>,
    faultMode = 0o200,
  ): Promise<void> => {
    const canChmod = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0
    if (canChmod) {
      const logPath = await findSessionLogFile(dshHome, sessionId)
      const prevMode = (await stat(logPath)).mode & 0o777
      try {
        await chmod(logPath, faultMode)
        await expect(readFile(logPath)).rejects.toMatchObject({ code: 'EACCES' })
        await work()
      } finally {
        await chmod(logPath, prevMode)
      }
      return
    }
    const persistence = ctx.get('sessionPersistence')!
    const origOpen = persistence.open.bind(persistence)
    persistence.open = async (id, mode, opts) => {
      if (id === sessionId && mode === 'read') {
        throw Object.assign(new Error('EACCES: simulated unreadable session log'), { code: 'EACCES' })
      }
      return await origOpen(id, mode, opts)
    }
    try {
      await work()
    } finally {
      persistence.open = origOpen
    }
  }

  it('preserves adopted titles across transient unreadable JSONL on resumed and cold submits while keeping untitled fallbacks, explicit overrides, idempotency, and private/shared creation', { timeout: 35_000 }, async () => {
    const home = join(tempRoot, 'adopted-read-window-home')
    const folder = join(tempRoot, 'adopted-read-window-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'brief.md'), 'BRIEF_CONTENT', 'utf8')
    const sig = new AbortController().signal

    // 1. Seed pre-workspace adopted sessions: resumed follow-up, resumed mention-only,
    //    cold unreadable, explicit override, and two genuinely blank untitled sessions.
    const bootPre = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: false,
    })
    const ws = await bootPre.ctx.workspaceRegistry.create(folder, 'WorkspaceFolderTitle')

    const seedAdopted = async (reqId: string, opening: string, title?: string): Promise<SessionId> => {
      const created = await bootPre.ctx.sessionController.create({ workspaceId: ws.id })
      if (opening.length > 0) {
        await bootPre.ctx.sessionController.prompt({
          sessionId: created.sessionId,
          requestId: reqId as SessionRequestId,
          content: [{ type: 'text', text: opening }],
          mode: 'queue',
        }, sig)
        await waitAgentIdle(bootPre.ctx, created.sessionId)
      }
      if (title !== undefined) {
        bootPre.ctx.sessions.get(created.sessionId)!.append('session/title', {
          title,
          messageSeqs: [],
          source: { kind: 'user' },
        })
      }
      await bootPre.ctx.sessions.flush(bootPre.ctx.sessions.get(created.sessionId)!)
      return created.sessionId
    }

    const resumedFollowupId = await seedAdopted('rw-1', 'Original research opening', 'Pre-Upgrade Research Chat')
    const resumedMentionId = await seedAdopted('rw-2', 'Original budget opening', 'Budget Analysis 2026')
    const coldUnreadableId = await seedAdopted('rw-3', 'Original cold opening', 'Cold Adopted Protected Title')
    const explicitOverrideId = await seedAdopted('rw-4', 'Original override opening', 'Old Adopted Title')
    const blankPromptId = await seedAdopted('rw-5', '')
    const blankMentionId = await seedAdopted('rw-6', '')

    await bootPre.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(bootPre.ctx), 1)

    // 2. Restart with Project Workspace enabled.
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: true,
    })
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'ADOPTED_READ_WINDOW_RULES',
    })

    // 2a. Resumed adopted sessions survive a transient write-only (0o200) read window without losing titles.
    await boot1.ctx.sessionController.resolveAgent(resumedFollowupId)
    await withUnreadableSessionLog(boot1.ctx, home, resumedFollowupId, async () => {
      await boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: resumedFollowupId,
        prompt: 'Also check appendix B please',
      })
    })
    await waitAgentIdle(boot1.ctx, resumedFollowupId)
    // Idempotent second submission keeps the same title and single session_created activity.
    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: resumedFollowupId,
      prompt: 'Third follow-up message',
    })
    await waitAgentIdle(boot1.ctx, resumedFollowupId)

    await boot1.ctx.sessionController.resolveAgent(resumedMentionId)
    await withUnreadableSessionLog(boot1.ctx, home, resumedMentionId, async () => {
      await boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: resumedMentionId,
        prompt: '',
        explicitMentions: [{ kind: 'expert', target: 'document' }],
      })
    })

    // 2b. Cold (unresumed) adopted session with unreadable history refuses BEFORE commit, preserves
    //     membership and leaves zero rows/activities, then succeeds cleanly on retry once readable.
    await withUnreadableSessionLog(boot1.ctx, home, coldUnreadableId, async () => {
      await expect(boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: coldUnreadableId,
        prompt: 'Follow-up while cold log unreadable',
      })).rejects.toThrow()
    })
    expect(boot1.ctx.workspaceRegistry.get(ws.id)!.sessionIds).toContain(coldUnreadableId)
    const sqlitePath = await findWorkspaceSqlitePath(home)
    const midDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      expect((midDb.prepare('SELECT COUNT(*) AS n FROM project_sessions WHERE session_id = ?').get(coldUnreadableId) as { n: number }).n).toBe(0)
      expect((midDb.prepare('SELECT COUNT(*) AS n FROM staged_project_sessions WHERE session_id = ?').get(coldUnreadableId) as { n: number }).n).toBe(0)
      expect((midDb.prepare('SELECT COUNT(*) AS n FROM project_activity WHERE entity_id = ?').get(coldUnreadableId) as { n: number }).n).toBe(0)
    } finally {
      midDb.close()
    }
    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: coldUnreadableId,
      prompt: 'Retry after read access returns',
    })
    await waitAgentIdle(boot1.ctx, coldUnreadableId)

    // 2c. Explicit title override, legitimate untitled fallbacks, and newly created private/shared sessions.
    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: explicitOverrideId,
      title: 'Explicit Override Title',
      prompt: 'Follow-up with explicit title',
    })
    await waitAgentIdle(boot1.ctx, explicitOverrideId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: blankPromptId,
      prompt: 'First prompt on blank adopted session',
    })
    await waitAgentIdle(boot1.ctx, blankPromptId)

    await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: blankMentionId,
      prompt: '',
      explicitMentions: [{ kind: 'asset', target: 'brief.md' }],
    })

    const freshPrivate = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      prompt: 'New private session prompt',
    })
    await waitAgentIdle(boot1.ctx, freshPrivate.sessionId)
    const freshShared = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      isPrivate: false,
      title: 'New Shared Project Task',
      prompt: 'New shared session prompt',
    })
    await waitAgentIdle(boot1.ctx, freshShared.sessionId)

    const verifyOverview = (ov: Awaited<ReturnType<typeof boot1.ctx.desktopProjectWorkspace.getOverview>>) => {
      const privateExpected: ReadonlyArray<readonly [SessionId, string]> = [
        [resumedFollowupId, 'Pre-Upgrade Research Chat'],
        [resumedMentionId, 'Budget Analysis 2026'],
        [coldUnreadableId, 'Cold Adopted Protected Title'],
        [explicitOverrideId, 'Explicit Override Title'],
        [blankPromptId, 'First prompt on blank adopted session'],
        [blankMentionId, 'WorkspaceFolderTitle'],
        [freshPrivate.sessionId, 'New private session prompt'],
      ]
      for (const [sid, title] of privateExpected) {
        expect(ov.sessions.find(s => s.sessionId === sid)).toMatchObject({
          title,
          isPrivate: true,
          bundleRevision: 1,
        })
        expect(ov.sharedSessions.some(s => s.sessionId === sid)).toBe(false)
        const acts = ov.activity.filter(a => a.kind === 'session_created' && a.entityId === sid)
        expect(acts).toHaveLength(1)
        expect(acts[0]?.summary).toBe('Started private session')
      }
      expect(ov.sharedSessions.map(s => ({ id: s.sessionId, title: s.title, isPrivate: s.isPrivate }))).toEqual([
        { id: freshShared.sessionId, title: 'New Shared Project Task', isPrivate: false },
      ])
      const sharedActs = ov.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === freshShared.sessionId)
      expect(sharedActs).toHaveLength(1)
      expect(sharedActs[0]?.summary).toBe('Started project session "New Shared Project Task"')
    }

    verifyOverview(await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 3. Cold restart verifies durability across all cases.
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
      mountProjectWorkspace: true,
    })
    verifyOverview(await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)
  })

  it('preserves fork titles across transient unreadable JSONL during resumed and cold post-attach recovery without writing unverified fallbacks', { timeout: 35_000 }, async () => {
    const home = join(tempRoot, 'fork-read-window-home')
    const folder = join(tempRoot, 'fork-read-window-ws')
    await mkdir(home, { recursive: true })
    await mkdir(folder, { recursive: true })

    // 1. Create shared parent, failed-attach forks, and two contended forks (one for 0o000 backfill
    //    without detach, one for detach/reattach control).
    const boot1 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    const ws = await boot1.ctx.workspaceRegistry.create(folder, 'WorkspaceFolderTitle')
    await boot1.ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'FORK_READ_WINDOW_RULES',
    })
    const parent = await boot1.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      isPrivate: false,
      title: 'Custom Shared Parent Title',
      prompt: 'Shared parent opening prompt',
    })
    await waitAgentIdle(boot1.ctx, parent.sessionId)

    const liveWs = boot1.ctx.workspaceRegistry.get(ws.id)!
    const origAttach = liveWs.attachSession.bind(liveWs)
    liveWs.attachSession = async () => { throw new Error('SIMULATED_ATTACH_FAIL') }
    const extractFailedForkId = (err: unknown): SessionId => {
      const sid = (err as { readonly details?: { readonly sessionId?: SessionId } }).details?.sessionId
      if (sid === undefined) throw new Error(`missing details.sessionId: ${String(err)}`)
      return sid
    }
    let coldForkPromptId!: SessionId
    let coldForkRenamedId!: SessionId
    let coldUnresumedAttachId!: SessionId
    try {
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (e) { coldForkPromptId = extractFailedForkId(e) }
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (e) { coldForkRenamedId = extractFailedForkId(e) }
      try {
        await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })
      } catch (e) { coldUnresumedAttachId = extractFailedForkId(e) }
    } finally {
      liveWs.attachSession = origAttach
    }
    boot1.ctx.sessions.get(coldForkRenamedId)!.append('session/title', {
      title: 'Cold Renamed Fork',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(coldForkRenamedId)!)
    boot1.ctx.sessions.get(coldUnresumedAttachId)!.append('session/title', {
      title: 'Cold Unresumed Fork',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await boot1.ctx.sessions.flush(boot1.ctx.sessions.get(coldUnresumedAttachId)!)

    const sqlitePath = await findWorkspaceSqlitePath(home)
    const lockDb = new DatabaseSync(sqlitePath)
    lockDb.exec('BEGIN IMMEDIATE')
    let contendedBackfillForkId!: SessionId
    let contendedReattachForkId!: SessionId
    try {
      contendedBackfillForkId = (await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })).sessionId
      contendedReattachForkId = (await boot1.ctx.sessionController.fork({ sessionId: parent.sessionId })).sessionId
    } finally {
      lockDb.exec('ROLLBACK')
      lockDb.close()
    }

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // 2. Restart cold and exercise resumed 0o000 backfill + resumed 0o200/0o000 attach + cold 0o200 attach.
    const boot2 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    const ws2 = boot2.ctx.workspaceRegistry.get(ws.id)!

    // 2a. Resumed contended-fork backfill (no detach) AND resumed renamed cold-retry attach under 0o000.
    expect('error' in (await boot2.ctx.sessionController.resolveAgent(contendedBackfillForkId))).toBe(false)
    expect('error' in (await boot2.ctx.sessionController.resolveAgent(coldForkRenamedId))).toBe(false)
    await withUnreadableSessionLog(boot2.ctx, home, contendedBackfillForkId, async () => {
      await withUnreadableSessionLog(boot2.ctx, home, coldForkRenamedId, async () => {
        await boot2.ctx.sessionController.create({ sessionId: coldForkRenamedId, workspaceId: ws.id })
        const duringOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(duringOv.sharedSessions.find(s => s.sessionId === coldForkRenamedId)?.title).toBe('Cold Renamed Fork')
        expect(duringOv.sharedSessions.find(s => s.sessionId === contendedBackfillForkId)?.title).toBe('Shared parent opening prompt')
      }, 0o000)
    }, 0o000)

    // 2b. Resumed cold-retry prompt fork and contended detach/reattach during transient 0o200 window.
    for (const [sid, expectedTitle, isContended] of [
      [coldForkPromptId, 'Shared parent opening prompt', false],
      [contendedReattachForkId, 'Shared parent opening prompt', true],
    ] as const) {
      const resolved = await boot2.ctx.sessionController.resolveAgent(sid)
      expect('error' in resolved).toBe(false)
      if (isContended) await ws2.detachSession(sid)
      expect(ws2.sessionIds.includes(sid)).toBe(false)
      await withUnreadableSessionLog(boot2.ctx, home, sid, async () => {
        if (isContended) {
          await ws2.attachSession(sid)
        } else {
          await boot2.ctx.sessionController.create({ sessionId: sid, workspaceId: ws.id })
        }
        const duringOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(duringOv.sharedSessions.find(s => s.sessionId === sid)?.title).toBe(expectedTitle)
      }, 0o200)
    }

    // 2c. Cold unresumed fork attached while log is unreadable: MUST NOT write WorkspaceFolderTitle
    //     or phantom activity; preserves membership and recovers once access returns.
    expect(boot2.ctx.sessions.get(coldUnresumedAttachId)).toBeUndefined()
    await withUnreadableSessionLog(boot2.ctx, home, coldUnresumedAttachId, async () => {
      await ws2.attachSession(coldUnresumedAttachId)
      const duringDarkOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ws2.sessionIds).toContain(coldUnresumedAttachId)
      expect(duringDarkOv.sharedSessions.some(s => s.sessionId === coldUnresumedAttachId)).toBe(false)
      expect(duringDarkOv.sharedActivity.some(a => a.entityId === coldUnresumedAttachId)).toBe(false)
      const darkDb = new DatabaseSync(sqlitePath, { readOnly: true })
      try {
        expect((darkDb.prepare('SELECT COUNT(*) AS n FROM project_sessions WHERE session_id = ?').get(coldUnresumedAttachId) as { n: number }).n).toBe(0)
      } finally {
        darkDb.close()
      }
    }, 0o000)
    const recoveredOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(recoveredOv.sharedSessions.find(s => s.sessionId === coldUnresumedAttachId)?.title).toBe('Cold Unresumed Fork')

    await boot2.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot2.ctx), 1)

    // 3. Cold restart confirms all 5 forks persisted once with exact titles and activities.
    const boot3 = await bootHost({
      dshHome: home,
      workspaceRoot: folder,
      mountSessionController: true,
    })
    const finalOv = await boot3.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    for (const [sid, expectedTitle] of [
      [coldForkPromptId, 'Shared parent opening prompt'],
      [coldForkRenamedId, 'Cold Renamed Fork'],
      [contendedBackfillForkId, 'Shared parent opening prompt'],
      [contendedReattachForkId, 'Shared parent opening prompt'],
      [coldUnresumedAttachId, 'Cold Unresumed Fork'],
    ] as const) {
      const matching = finalOv.sharedSessions.filter(s => s.sessionId === sid)
      expect(matching).toHaveLength(1)
      expect(matching[0]?.title).toBe(expectedTitle)
      const acts = finalOv.sharedActivity.filter(a => a.kind === 'session_created' && a.entityId === sid)
      expect(acts).toHaveLength(1)
      expect(acts[0]?.summary).toBe(`Started project session "${expectedTitle}"`)
    }
    await boot3.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot3.ctx), 1)
  })

  it('preserves pre-bind renames, explicit title overrides (including matching strings), blank fallback, and prior prompts across locked SQLite stop and cold restart with transient unreadable logs', { timeout: 60_000 }, async () => {
    const readSessionRowTitle = (dbPath: string, sessionId: SessionId): string | null => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const row = db.prepare('SELECT title FROM project_sessions WHERE session_id = ?').get(sessionId) as
          | { readonly title: string }
          | undefined
        return row?.title ?? null
      } finally {
        db.close()
      }
    }

    const readStagedRow = (
      dbPath: string,
      sessionId: SessionId,
    ): { readonly title: string; readonly has_explicit_title: number } | undefined => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db.prepare('SELECT title, has_explicit_title FROM staged_project_sessions WHERE session_id = ?').get(sessionId) as
          | { readonly title: string; readonly has_explicit_title: number }
          | undefined
      } finally {
        db.close()
      }
    }

    const waitForStagedRow = async (
      dbPath: string,
      sessionId: SessionId,
    ): Promise<{ readonly title: string; readonly has_explicit_title: number }> => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const row = readStagedRow(dbPath, sessionId)
        if (row !== undefined) return row
        await new Promise<void>(resolve => setTimeout(resolve, 15))
      }
      throw new Error(`staged row never appeared for ${sessionId}`)
    }

    // 1. Run 5 adopted lanes through real Ask Knowledge session lock + real JSONL + real SQLite BEGIN IMMEDIATE:
    //    - ordinary: unlocked SQLite -> rename wins
    //    - unlock: locked SQLite, unlocked + getOverview before restart -> rename wins
    //    - restart: locked SQLite, clean stop before unlock, transient unreadable log on boot2 -> rename wins
    //    - explicit: explicit request.title differs from prior title -> explicit wins across restart
    //    - explicitSame: explicit request.title equals prior title string -> explicit STILL wins across restart (no string guessing)
    const lanes = [
      {
        name: 'ordinary',
        lockSqlite: false,
        unlockBeforeStop: false,
        transientUnreadable: false,
        explicitTitle: undefined,
        expectedTitle: 'Verified updated title ordinary',
      },
      {
        name: 'unlock',
        lockSqlite: true,
        unlockBeforeStop: true,
        transientUnreadable: false,
        explicitTitle: undefined,
        expectedTitle: 'Verified updated title unlock',
      },
      {
        name: 'restart',
        lockSqlite: true,
        unlockBeforeStop: false,
        transientUnreadable: true,
        explicitTitle: undefined,
        expectedTitle: 'Verified updated title restart',
      },
      {
        name: 'explicit',
        lockSqlite: true,
        unlockBeforeStop: false,
        transientUnreadable: false,
        explicitTitle: 'Name specified by composer',
        expectedTitle: 'Name specified by composer',
      },
      {
        name: 'explicitSame',
        lockSqlite: true,
        unlockBeforeStop: false,
        transientUnreadable: false,
        explicitTitle: 'Prior working title explicitSame',
        expectedTitle: 'Prior working title explicitSame',
      },
    ] as const

    for (const lane of lanes) {
      const home = join(tempRoot, `reboot-home-${lane.name}`)
      const folder = join(tempRoot, `reboot-folder-${lane.name}`)
      await mkdir(folder, { recursive: true })
      const priorTitle = `Prior working title ${lane.name}`
      const renamedTitle = `Verified updated title ${lane.name}`

      // Seed an adopted conversation BEFORE workspace creation with a persisted user title.
      const pre = await bootHost({ dshHome: home, workspaceRoot: folder, mountSessionController: true, mountProjectWorkspace: false })
      const created = await pre.ctx.sessionController.create({ cwd: folder })
      const preSess = pre.ctx.sessions.get(created.sessionId)!
      preSess.append('session/title', { title: priorTitle, messageSeqs: [], source: { kind: 'user' } })
      await pre.ctx.sessions.flush(preSess)
      await pre.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(pre.ctx), 1)

      const boot1 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ws = await boot1.ctx.workspaceRegistry.create(folder, 'Workspace Folder Fallback')
      await ws.attachSession(created.sessionId)
      await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const sqlitePath = await findWorkspaceSqlitePath(home)

      // Acquire the real Ask Knowledge session lock so submitComposer stages SQLite and blocks before appendDurable.
      let releaseAkLock!: () => void
      let markAkEntered!: () => void
      const akEntered = new Promise<void>((resolve) => { markAkEntered = resolve })
      const akGate = new Promise<void>((resolve) => { releaseAkLock = resolve })
      const akHolder = boot1.ctx.askKnowledge.withSessionLock!(created.sessionId, async () => {
        markAkEntered()
        await akGate
      })
      await akEntered

      let writerLock: DatabaseSync | undefined
      const submitPromise = boot1.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: created.sessionId,
        ...lane.explicitTitle === undefined ? {} : { title: lane.explicitTitle },
        prompt: '',
        explicitMentions: [{ kind: 'expert', target: 'document' }],
      })

      try {
        const stagedRow = await waitForStagedRow(sqlitePath, created.sessionId)
        expect(stagedRow.has_explicit_title).toBe(lane.explicitTitle === undefined ? 0 : 1)

        // Commit the rename BEFORE `project/session-bound` lands.
        const liveSess = boot1.ctx.sessions.get(created.sessionId)!
        liveSess.append('session/title', { title: renamedTitle, messageSeqs: [], source: { kind: 'user' } })
        await boot1.ctx.sessions.flush(liveSess)

        if (lane.lockSqlite) {
          writerLock = new DatabaseSync(sqlitePath)
          writerLock.exec('BEGIN IMMEDIATE')
        }
        releaseAkLock()
        await akHolder

        const submitted = await submitPromise
        expect(submitted.sessionId).toBe(created.sessionId)
        expect(submitted.dispatched).toBe(false)

        if (lane.unlockBeforeStop && writerLock !== undefined) {
          writerLock.exec('ROLLBACK')
          writerLock.close()
          writerLock = undefined
          const unlockedOv = await boot1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
          expect(unlockedOv.sessions.find(s => s.sessionId === created.sessionId)?.title).toBe(lane.expectedTitle)
        }

        // Stop Host cleanly BEFORE releasing the competing SQLite writer in restart/explicit lanes.
        await boot1.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(boot1.ctx), 1)
      } finally {
        releaseAkLock()
        await akHolder.catch(() => undefined)
        if (writerLock !== undefined) {
          writerLock.exec('ROLLBACK')
          writerLock.close()
        }
      }

      const boot2 = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })

      // Verify durable persisted log contains the rename BEFORE `project/session-bound` with exactly one binding.
      const reader = await boot2.ctx.sessionPersistence.open(created.sessionId, 'read')
      try {
        const { events } = await reader.read(0)
        const renameIdx = events.findIndex(
          e => e.type === 'session/title' && (e.data as { readonly title?: string }).title === renamedTitle,
        )
        const boundIndices = events.flatMap((e, idx) => (e.type === 'project/session-bound' ? [idx] : []))
        expect(renameIdx).toBeGreaterThan(-1)
        expect(boundIndices).toHaveLength(1)
        expect(boundIndices[0]).toBeGreaterThan(renameIdx)
      } finally {
        await reader.close()
      }

      if (lane.transientUnreadable) {
        await withUnreadableSessionLog(boot2.ctx, home, created.sessionId, async () => {
          const darkOv = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
          expect(darkOv.sessions.some(s => s.sessionId === created.sessionId)).toBe(false)
          expect(darkOv.activity.filter(a => a.kind === 'session_created' && a.entityId === created.sessionId)).toEqual([])
          expect(boot2.ctx.workspaceRegistry.get(ws.id)!.sessionIds).toContain(created.sessionId)
          expect(readStagedRow(sqlitePath, created.sessionId)).toBeDefined()
          expect(readSessionRowTitle(sqlitePath, created.sessionId)).toBeNull()
        }, 0o000)
      }

      const ovAfter = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const ovAfterSecond = await boot2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ovAfter.sessions.find(s => s.sessionId === created.sessionId)).toMatchObject({
        title: lane.expectedTitle,
        isPrivate: true,
        bundleRevision: 0,
      })
      expect(ovAfter.sharedSessions.some(s => s.sessionId === created.sessionId)).toBe(false)
      expect(readSessionRowTitle(sqlitePath, created.sessionId)).toBe(lane.expectedTitle)
      expect(readStagedRow(sqlitePath, created.sessionId)).toBeUndefined()
      const createdActs = ovAfterSecond.activity.filter(a => a.kind === 'session_created' && a.entityId === created.sessionId)
      expect(createdActs).toHaveLength(1)
      expect(createdActs[0]?.summary).toBe('Started private session')
      expect(ovAfterSecond.sharedActivity.some(a => a.entityId === created.sessionId)).toBe(false)
      expect(boot2.captured).toHaveLength(0)

      await boot2.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(boot2.ctx), 1)
    }

    // 2. Cold vs live parity for blank prompt + post-bind fallback title, blank mention-only fallback,
    //    adopted opening-prompt precedence, and fresh composer session rename before bind across restart.
    const parityHome = join(tempRoot, 'reboot-parity-home')
    const parityFolder = join(tempRoot, 'reboot-parity-folder')
    await mkdir(parityFolder, { recursive: true })
    const sig = new AbortController().signal

    const preParity = await bootHost({
      dshHome: parityHome,
      workspaceRoot: parityFolder,
      mountSessionController: true,
      mountProjectWorkspace: false,
    })
    const blankPromptAdopted = await preParity.ctx.sessionController.create({ cwd: parityFolder })
    const blankMentionAdopted = await preParity.ctx.sessionController.create({ cwd: parityFolder })
    const priorPromptAdopted = await preParity.ctx.sessionController.create({ cwd: parityFolder })
    await preParity.ctx.sessionController.prompt({
      sessionId: priorPromptAdopted.sessionId,
      requestId: 'parity-prior-prompt-1' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Original adopted prompt preserved' }],
    }, sig)
    await waitAgentIdle(preParity.ctx, priorPromptAdopted.sessionId)
    await preParity.ctx.sessions.flush(preParity.ctx.sessions.get(blankPromptAdopted.sessionId)!)
    await preParity.ctx.sessions.flush(preParity.ctx.sessions.get(blankMentionAdopted.sessionId)!)
    await preParity.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(preParity.ctx), 1)

    const initParity = await bootHost({
      dshHome: parityHome,
      workspaceRoot: parityFolder,
      mountSessionController: true,
      mountAskKnowledge: true,
    })
    const parityWs = await initParity.ctx.workspaceRegistry.create(parityFolder, 'Parity Workspace Title')
    await parityWs.attachSession(blankPromptAdopted.sessionId)
    await parityWs.attachSession(blankMentionAdopted.sessionId)
    await parityWs.attachSession(priorPromptAdopted.sessionId)
    await initParity.ctx.desktopProjectWorkspace.getOverview({ workspaceId: parityWs.id })
    const paritySqlite = await findWorkspaceSqlitePath(parityHome)
    await initParity.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(initParity.ctx), 1)

    const runLockedColdRestartCase = async (
      sid: SessionId,
      submit: (ctx: Context) => Promise<void>,
      afterSubmit?: (ctx: Context) => Promise<void>,
    ): Promise<void> => {
      const boot = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      let releaseLock!: () => void
      let markEntered!: () => void
      const entered = new Promise<void>((resolve) => { markEntered = resolve })
      const gate = new Promise<void>((resolve) => { releaseLock = resolve })
      const holder = boot.ctx.askKnowledge.withSessionLock!(sid, async () => {
        markEntered()
        await gate
      })
      await entered
      const submitP = submit(boot.ctx)
      const lockDb = new DatabaseSync(paritySqlite)
      try {
        await waitForStagedRow(paritySqlite, sid)
        lockDb.exec('BEGIN IMMEDIATE')
        releaseLock()
        await holder
        await submitP
        if (afterSubmit !== undefined) {
          await afterSubmit(boot.ctx)
        }
        await boot.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(boot.ctx), 1)
      } finally {
        releaseLock()
        await holder.catch(() => undefined)
        lockDb.exec('ROLLBACK')
        lockDb.close()
      }
      expect(readStagedRow(paritySqlite, sid)).toBeDefined()
      expect(readSessionRowTitle(paritySqlite, sid)).toBeNull()
    }

    // 2a. Genuinely blank adopted session with long prompt + post-bind fallback `session/title` held until cold restart.
    const longPrompt = 'A very long opening composer prompt that exceeds sixty characters easily for cold parity'
    const expectedSnippet = `${longPrompt.slice(0, 57)}...`
    await runLockedColdRestartCase(
      blankPromptAdopted.sessionId,
      async (ctx) => {
        const res = await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: parityWs.id,
          sessionId: blankPromptAdopted.sessionId,
          prompt: longPrompt,
        })
        expect(res.dispatched).toBe(true)
      },
      async (ctx) => {
        await waitAgentIdle(ctx, blankPromptAdopted.sessionId)
        const liveBlank = ctx.sessions.get(blankPromptAdopted.sessionId)!
        const firstUserEvent = liveBlank.snapshotEvents().find(e => e.type === 'user/message')
        expect(firstUserEvent).toBeDefined()
        liveBlank.append('session/title', {
          title: 'A very long opening composer prompt that exceeds',
          messageSeqs: [firstUserEvent!.seq],
          source: { kind: 'fallback' },
        })
        await ctx.sessions.flush(liveBlank)
      },
    )
    {
      const verifyA = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ovA = await verifyA.ctx.desktopProjectWorkspace.getOverview({ workspaceId: parityWs.id })
      expect(ovA.sessions.find(s => s.sessionId === blankPromptAdopted.sessionId)?.title).toBe(expectedSnippet)
      expect(readSessionRowTitle(paritySqlite, blankPromptAdopted.sessionId)).toBe(expectedSnippet)
      await verifyA.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(verifyA.ctx), 1)
    }

    // 2b. Genuinely blank mention-only adopted session held until cold restart -> workspace fallback preserved.
    await runLockedColdRestartCase(
      blankMentionAdopted.sessionId,
      async (ctx) => {
        await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: parityWs.id,
          sessionId: blankMentionAdopted.sessionId,
          prompt: '',
          explicitMentions: [{ kind: 'expert', target: 'document' }],
        })
      },
    )
    {
      const verifyB = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ovB = await verifyB.ctx.desktopProjectWorkspace.getOverview({ workspaceId: parityWs.id })
      expect(ovB.sessions.find(s => s.sessionId === blankMentionAdopted.sessionId)?.title).toBe('Parity Workspace Title')
      expect(readSessionRowTitle(paritySqlite, blankMentionAdopted.sessionId)).toBe('Parity Workspace Title')
      await verifyB.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(verifyB.ctx), 1)
    }

    // 2c. Adopted session with prior `user/message` (no `session/title`) held until cold restart -> opening prompt preserved.
    await runLockedColdRestartCase(
      priorPromptAdopted.sessionId,
      async (ctx) => {
        await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: parityWs.id,
          sessionId: priorPromptAdopted.sessionId,
          prompt: '',
          explicitMentions: [{ kind: 'expert', target: 'document' }],
        })
      },
    )
    {
      const verifyC = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ovC = await verifyC.ctx.desktopProjectWorkspace.getOverview({ workspaceId: parityWs.id })
      expect(ovC.sessions.find(s => s.sessionId === priorPromptAdopted.sessionId)?.title).toBe('Original adopted prompt preserved')
      expect(readSessionRowTitle(paritySqlite, priorPromptAdopted.sessionId)).toBe('Original adopted prompt preserved')
      await verifyC.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(verifyC.ctx), 1)
    }

    // 2d. Brand-new composer session (no request.title, mention-only) renamed right after staging before bind,
    //     with SQLite writer held across clean stop -> cold restart promotes renamed title.
    let newSessionRenamedId: SessionId
    {
      const freshBoot = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const holdUntilStop = new DatabaseSync(paritySqlite)
      const askKnowledge = freshBoot.ctx.askKnowledge
      const origWithLock = askKnowledge.withSessionLock!.bind(askKnowledge)
      let lockedNew = false
      askKnowledge.withSessionLock = async (sid, work) => {
        if (!lockedNew) {
          lockedNew = true
          const createdSess = freshBoot.ctx.sessions.get(sid)!
          createdSess.append('session/title', {
            title: 'Fresh Composer Renamed Pre-Bind',
            messageSeqs: [],
            source: { kind: 'user' },
          })
          await freshBoot.ctx.sessions.flush(createdSess)
          holdUntilStop.exec('BEGIN IMMEDIATE')
        }
        return await origWithLock(sid, work)
      }
      try {
        const freshRes = await freshBoot.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: parityWs.id,
          prompt: '',
          explicitMentions: [{ kind: 'expert', target: 'document' }],
        })
        newSessionRenamedId = freshRes.sessionId
        await freshBoot.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(freshBoot.ctx), 1)
      } finally {
        askKnowledge.withSessionLock = origWithLock
        holdUntilStop.exec('ROLLBACK')
        holdUntilStop.close()
      }
      expect(readStagedRow(paritySqlite, newSessionRenamedId!)).toBeDefined()
      expect(readSessionRowTitle(paritySqlite, newSessionRenamedId!)).toBeNull()
    }
    {
      const verifyD = await bootHost({
        dshHome: parityHome,
        workspaceRoot: parityFolder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ovD = await verifyD.ctx.desktopProjectWorkspace.getOverview({ workspaceId: parityWs.id })
      expect(ovD.sessions.find(s => s.sessionId === newSessionRenamedId!)?.title).toBe('Fresh Composer Renamed Pre-Bind')
      expect(readSessionRowTitle(paritySqlite, newSessionRenamedId!)).toBe('Fresh Composer Renamed Pre-Bind')
      await verifyD.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(verifyD.ctx), 1)
    }
  })

  it('retains legacy v2 committed and staged titles across atomic v2->v3 upgrade, interrupted metadata write recovery, repeated reopen, and subsequent fresh v3 implicit intent', { timeout: 60_000 }, async () => {
    const seedLegacyV2ProjectDb = (
      dbPath: string,
      workspaceId: WorkspaceId,
      row:
        | { readonly kind: 'committed'; readonly sessionId: SessionId; readonly title: string }
        | { readonly kind: 'staged'; readonly sessionId: SessionId; readonly title: string },
    ): void => {
      const v2Db = new DatabaseSync(dbPath)
      try {
        v2Db.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE project_bundle (
            workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, board_revision INTEGER NOT NULL,
            instructions TEXT NOT NULL, knowledge_library_ids_json TEXT NOT NULL, standing_team_id TEXT,
            skill_names_json TEXT NOT NULL, credential_refs_json TEXT NOT NULL, plan_export_enabled INTEGER NOT NULL,
            plan_export_digest TEXT, plan_export_revision INTEGER NOT NULL, plan_export_cards_json TEXT NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE plan_cards (
            card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
            description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, position INTEGER NOT NULL,
            assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT, linked_session_id TEXT,
            is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE TABLE project_activity (
            activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
            actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
          );
          CREATE TABLE project_sessions (
            session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
            is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
          );
          CREATE TABLE staged_project_sessions (
            session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
            is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
            detach_on_abort INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE confirmed_credentials (
            workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL, label TEXT,
            confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
          );
          INSERT INTO meta VALUES ('schema_version', '2');
          INSERT INTO project_bundle VALUES ('${workspaceId}', 1, 0, 'Track annual planning', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 3000);
          PRAGMA user_version = 2;
        `)
        if (row.kind === 'committed') {
          v2Db.prepare(
            'INSERT INTO project_sessions (session_id, workspace_id, title, is_private, bundle_revision, created_at) VALUES (?, ?, ?, 1, 1, 3000)',
          ).run(row.sessionId, workspaceId, row.title)
          v2Db.prepare(
            'INSERT INTO project_activity (activity_id, workspace_id, kind, summary, actor, entity_id, is_private, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, 3000)',
          ).run('act-v2-1', workspaceId, 'session_created', 'Started private session', 'local-owner', row.sessionId)
        } else {
          v2Db.prepare(
            'INSERT INTO staged_project_sessions (session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort) VALUES (?, ?, ?, 1, 1, 3000, 0)',
          ).run(row.sessionId, workspaceId, row.title)
        }
      } finally {
        v2Db.close()
      }
    }

    const lanes = [
      {
        name: 'ordinary',
        staged: false,
        concurrentRename: false,
        stagedOrCommittedTitle: 'Name specified by composer',
        expectedTitle: 'Name specified by composer',
        injectMetaFailure: false,
      },
      {
        name: 'explicit-diff',
        staged: true,
        concurrentRename: false,
        stagedOrCommittedTitle: 'Name specified by composer',
        expectedTitle: 'Name specified by composer',
        injectMetaFailure: true,
      },
      {
        name: 'explicit-rename',
        staged: true,
        concurrentRename: true,
        stagedOrCommittedTitle: 'Name specified by composer',
        expectedTitle: 'Name specified by composer',
        injectMetaFailure: false,
      },
      {
        name: 'explicit-identical',
        staged: true,
        concurrentRename: true,
        stagedOrCommittedTitle: 'Prior working title explicit-identical',
        expectedTitle: 'Prior working title explicit-identical',
        injectMetaFailure: false,
      },
      {
        name: 'explicit-workspace',
        staged: true,
        concurrentRename: true,
        stagedOrCommittedTitle: 'Annual planning',
        expectedTitle: 'Annual planning',
        injectMetaFailure: false,
      },
      {
        name: 'implicit',
        staged: true,
        concurrentRename: false,
        stagedOrCommittedTitle: 'Prior working title implicit',
        expectedTitle: 'Prior working title implicit',
        injectMetaFailure: false,
      },
    ] as const

    for (const lane of lanes) {
      const home = join(tempRoot, `v2-upgrade-home-${lane.name}`)
      const folder = join(tempRoot, `v2-upgrade-folder-${lane.name}`)
      await mkdir(join(home, 'project-workspaces'), { recursive: true })
      await mkdir(folder, { recursive: true })
      const priorTitle = `Prior working title ${lane.name}`
      const renamedTitle = `Verified updated title ${lane.name}`

      // Seed real workspace + real JSONL session history with pre-bind title(s) and durable `project/session-bound`.
      const pre = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountProjectWorkspace: false,
      })
      const ws = await pre.ctx.workspaceRegistry.create(folder, 'Annual planning')
      const created = await pre.ctx.sessionController.create({ workspaceId: ws.id })
      const live = pre.ctx.sessions.get(created.sessionId)!
      live.append('session/title', { title: priorTitle, messageSeqs: [], source: { kind: 'user' } })
      if (lane.concurrentRename) {
        live.append('session/title', { title: renamedTitle, messageSeqs: [], source: { kind: 'user' } })
      }
      await pre.ctx.sessions.appendDurable(live, [
        {
          type: 'project/session-bound',
          data: {
            workspaceId: ws.id,
            projectTitle: 'Annual planning',
            bundleRevision: 1,
            instructions: 'Track annual planning',
            knowledgeLibraries: [],
            skills: [],
            approvedCredentialRefs: [],
            isPrivate: true,
            boundAt: 3000,
          },
        },
        {
          type: 'project/mentions',
          data: {
            workspaceId: ws.id,
            mentions: [
              {
                kind: 'expert',
                canonicalToken: '@expert:document',
                inputToken: '@expert:document',
                targetId: 'document',
                label: '公文与材料班子',
                resolvedContent: 'Standing Team / Expert: 公文与材料班子 (document)',
              },
            ],
          },
        },
      ])
      await pre.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(pre.ctx), 1)

      const sqlitePath = join(home, 'project-workspaces', `${ws.id}.sqlite`)
      seedLegacyV2ProjectDb(
        sqlitePath,
        ws.id,
        lane.staged
          ? { kind: 'staged', sessionId: created.sessionId, title: lane.stagedOrCommittedTitle }
          : { kind: 'committed', sessionId: created.sessionId, title: lane.stagedOrCommittedTitle },
      )

      if (lane.injectMetaFailure) {
        // Inject a deterministic metadata write failure during v2 -> current-schema upgrade and verify complete rollback.
        const faultDb = new DatabaseSync(sqlitePath)
        try {
          faultDb.exec(
            `CREATE TRIGGER host_stop_v3_meta BEFORE INSERT ON meta WHEN NEW.key = 'schema_version' AND NEW.value = '${PROJECT_WORKSPACE_SCHEMA_VERSION}' BEGIN SELECT RAISE(ABORT, 'injected host meta write failure'); END;`,
          )
        } finally {
          faultDb.close()
        }
        const interrupted = await bootHost({
          dshHome: home,
          workspaceRoot: folder,
          mountSessionController: true,
          mountAskKnowledge: true,
        })
        await expect(interrupted.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id }))
          .rejects.toThrow(/injected host meta write failure/)
        await interrupted.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(interrupted.ctx), 1)

        const verifyIntactV2 = new DatabaseSync(sqlitePath)
        try {
          expect((verifyIntactV2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
          expect((verifyIntactV2.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value).toBe('2')
          expect((verifyIntactV2.prepare('SELECT COUNT(*) AS n FROM pragma_table_info(\'staged_project_sessions\') WHERE name = \'has_explicit_title\'').get() as { n: number }).n).toBe(0)
          expect((verifyIntactV2.prepare('SELECT title FROM staged_project_sessions WHERE session_id = ?').get(created.sessionId) as { title: string }).title).toBe(lane.stagedOrCommittedTitle)
          expect((verifyIntactV2.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
          verifyIntactV2.exec('DROP TRIGGER host_stop_v3_meta')
        } finally {
          verifyIntactV2.close()
        }
      }

      // Cold reopen upgrades v2 -> v3 and reconciles staged rows with conservative v2 retention semantics.
      const upgraded = await bootHost({
        dshHome: home,
        workspaceRoot: folder,
        mountSessionController: true,
        mountAskKnowledge: true,
      })
      const ov = await upgraded.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const rows = ov.sessions.filter(s => s.sessionId === created.sessionId)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        title: lane.expectedTitle,
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(ov.sharedSessions.some(s => s.sessionId === created.sessionId)).toBe(false)
      const createdActs = ov.activity.filter(a => a.kind === 'session_created' && a.entityId === created.sessionId)
      expect(createdActs).toHaveLength(1)
      expect(createdActs[0]?.summary).toBe('Started private session')
      expect(ov.sharedActivity.some(a => a.entityId === created.sessionId)).toBe(false)
      expect(upgraded.captured).toHaveLength(0)

      const inspectUpgraded = new DatabaseSync(sqlitePath, { readOnly: true })
      try {
        expect((inspectUpgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(PROJECT_WORKSPACE_SCHEMA_VERSION)
        expect((inspectUpgraded.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value).toBe(String(PROJECT_WORKSPACE_SCHEMA_VERSION))
        expect((inspectUpgraded.prepare('SELECT title FROM project_sessions WHERE session_id = ?').get(created.sessionId) as { title: string }).title).toBe(lane.expectedTitle)
        expect(inspectUpgraded.prepare('SELECT session_id FROM staged_project_sessions WHERE session_id = ?').get(created.sessionId)).toBeUndefined()
      } finally {
        inspectUpgraded.close()
      }
      await upgraded.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(upgraded.ctx), 1)

      // Repeated reopen on `explicit-diff` plus a fresh v3 implicit composer submission (hasExplicitTitle: false)
      // proves upgraded stores retain v3 rename-adoption intent on subsequent cold recovery.
      if (lane.name === 'explicit-diff') {
        const preV3 = await bootHost({
          dshHome: home,
          workspaceRoot: folder,
          mountSessionController: true,
          mountProjectWorkspace: false,
        })
        const adoptedV3 = await preV3.ctx.sessionController.create({ cwd: folder })
        const adoptedSess = preV3.ctx.sessions.get(adoptedV3.sessionId)!
        adoptedSess.append('session/title', { title: 'Fresh v3 prior title', messageSeqs: [], source: { kind: 'user' } })
        await preV3.ctx.sessions.flush(adoptedSess)
        await preV3.ctx.workspaceRegistry.get(ws.id)!.attachSession(adoptedV3.sessionId)
        await preV3.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(preV3.ctx), 1)

        const reopen1 = await bootHost({
          dshHome: home,
          workspaceRoot: folder,
          mountSessionController: true,
          mountAskKnowledge: true,
        })
        const ovReopen1 = await reopen1.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(ovReopen1.sessions.find(s => s.sessionId === created.sessionId)?.title).toBe(lane.expectedTitle)
        await reopen1.ctx.sessionController.create({ sessionId: adoptedV3.sessionId, workspaceId: ws.id })

        let releaseAk!: () => void
        let markAk!: () => void
        const akEntered = new Promise<void>((resolve) => { markAk = resolve })
        const akGate = new Promise<void>((resolve) => { releaseAk = resolve })
        const akGuard = reopen1.ctx.askKnowledge.withSessionLock!(adoptedV3.sessionId, async () => {
          markAk()
          await akGate
        })
        await akEntered

        const lockDb = new DatabaseSync(sqlitePath)
        let locked = false
        const submitV3 = reopen1.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: adoptedV3.sessionId,
          prompt: '',
          explicitMentions: [{ kind: 'expert', target: 'document' }],
        })
        try {
          const deadline = Date.now() + 5_000
          let stagedV3: { readonly has_explicit_title: number } | undefined
          while (Date.now() < deadline && stagedV3 === undefined) {
            const probe = new DatabaseSync(sqlitePath, { readOnly: true })
            try {
              stagedV3 = probe.prepare('SELECT has_explicit_title FROM staged_project_sessions WHERE session_id = ?').get(adoptedV3.sessionId) as
                | { readonly has_explicit_title: number }
                | undefined
            } finally {
              probe.close()
            }
            if (stagedV3 === undefined) await new Promise<void>(resolve => setTimeout(resolve, 15))
          }
          expect(stagedV3?.has_explicit_title).toBe(0)
          const liveAdopted = reopen1.ctx.sessions.get(adoptedV3.sessionId)!
          liveAdopted.append('session/title', { title: 'Fresh v3 concurrent rename', messageSeqs: [], source: { kind: 'user' } })
          await reopen1.ctx.sessions.flush(liveAdopted)
          lockDb.exec('BEGIN IMMEDIATE')
          locked = true
          releaseAk()
          await akGuard
          await submitV3
          await reopen1.ctx.fiber.dispose()
          contexts.splice(contexts.indexOf(reopen1.ctx), 1)
        } finally {
          releaseAk()
          await akGuard.catch(() => undefined)
          if (locked) lockDb.exec('ROLLBACK')
          lockDb.close()
        }

        const reopen2 = await bootHost({
          dshHome: home,
          workspaceRoot: folder,
          mountSessionController: true,
          mountAskKnowledge: true,
        })
        const ovReopen2 = await reopen2.ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(ovReopen2.sessions.find(s => s.sessionId === created.sessionId)?.title).toBe(lane.expectedTitle)
        expect(ovReopen2.sessions.find(s => s.sessionId === adoptedV3.sessionId)?.title).toBe('Fresh v3 concurrent rename')
        await reopen2.ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(reopen2.ctx), 1)
      }
    }
  })
})

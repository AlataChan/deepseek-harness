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
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController, { type SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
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
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry, { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installFakeSidecar } from '../../desktop-ask-knowledge/tests/helpers/install-sidecar.ts'
import DesktopProjectWorkspaceProvider, { PROJECT_PLAN_FILENAME } from '../src/index.ts'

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
  await ctx.plugin(DesktopProjectWorkspaceProvider, {
    projectsRoot: join(dshHome, 'project-workspaces'),
    ...options.maxMentionAssetBytes === undefined ? {} : { maxMentionAssetBytes: options.maxMentionAssetBytes },
  })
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

    // Model-facing tools operate on the exact same SQLite Plan store.
    const session = ctx.sessions.prepare(SessionId('plan-tool-session'), { meta: { cwd: folder } })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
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
    const liveEventsAfterFail = ctx.sessions.get(created.sessionId)!.snapshotEvents(0)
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
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'local-owner' })).toEqual([])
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
    expect(await ctx.projectWorkspaces.listProjectSessions({ workspaceId: ws2.id, audience: 'local-owner' })).toEqual([])

    // 7. Auto-bind flush failures (both simple bundle and async-metadata bundle) never insert orphaned project_sessions!
    const folder3 = join(tempRoot, 'autobind-flush-ws3')
    await mkdir(folder3, { recursive: true })
    const ws3 = await ctx.workspaceRegistry.create(folder3, 'AutoBind Simple WS3')
    const offSimpleFail = ctx.on('session/flush', (s) => {
      if (s.id === SessionId('ab-simple-fail')) return Promise.reject(new Error('autobind simple flush fail'))
      return undefined
    })
    await ctx.agentLoop.create(SessionId('ab-simple-fail'), { provider: 'mock', model: 'mock' }, { cwd: folder3 })
    offSimpleFail()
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
    await ctx.agentLoop.create(SessionId('ab-async-fail'), { provider: 'mock', model: 'mock' }, { cwd: folder3 })
    offAsyncFail()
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
          expect(String(outcome.reason)).toMatch(/EACCES/)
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
          requestId: `conv-req-${scenario.mode}`,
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
})

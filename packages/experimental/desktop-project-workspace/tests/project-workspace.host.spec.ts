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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import DesktopAskKnowledge from '@deepseek-ai/dsh-experimental-desktop-ask-knowledge'
import {
  ProjectWorkspaceError,
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import { createUserMessage, ToolCallId, type ContentBlock, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import WorkspaceRegistry, { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installFakeSidecar } from '../../desktop-ask-knowledge/tests/helpers/install-sidecar.ts'
import DesktopProjectWorkspaceProvider, { PROJECT_PLAN_FILENAME } from '../src/index.ts'

let tempRoot: string
const contexts: Context[] = []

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
  readonly llmRequests?: GenerateOptions[]
  readonly mountAskKnowledge?: boolean
  readonly mountAgentLoop?: boolean
  readonly defaultModel?: { readonly provider: string; readonly model: string }
} = {}) {
  const dshHome = join(tempRoot, 'dsh-home')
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
  if (options.defaultModel !== undefined) {
    await ctx.plugin(AgentDefaultModelConfig, {
      provider: options.defaultModel.provider,
      model: options.defaultModel.model,
    })
  }
  if (options.mountAskKnowledge) {
    const knowledgeHome = join(dshHome, 'ask-knowledge')
    const sidecarHome = join(dshHome, 'ask-knowledge-sidecar')
    await installFakeSidecar(sidecarHome)
    await ctx.plugin(DesktopAskKnowledge, {
      knowledgeHome,
      sidecarRuntimePath: sidecarHome,
    })
  }
  if (options.mountAgentLoop !== false) {
    await ctx.plugin(AgentLoop, { agents: [] })
  }
  const captured = options.llmRequests ?? []
  const adapter = new MockAdapter([
    (request) => {
      captured.push(request)
      return textResponse('Acknowledged project context.')
    },
    (request) => {
      captured.push(request)
      return textResponse('Second turn acknowledged.')
    },
    (request) => {
      captured.push(request)
      return textResponse('Third turn acknowledged.')
    },
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(DesktopProjectWorkspaceProvider, {
    projectsRoot: join(dshHome, 'project-workspaces'),
  })
  return { ctx, dshHome, captured }
}

describe('DesktopProjectWorkspaceProvider — real host integration', () => {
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
})

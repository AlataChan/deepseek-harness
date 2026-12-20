import { realpathSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import {
  AskKnowledge,
  AskKnowledgeError,
  AskKnowledgeLibraryId,
  appendAskKnowledgeBinding,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
  removeAskKnowledgeBinding,
  reorderAskKnowledgeBindings,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { registerAskKnowledgeTools } from '@deepseek-ai/dsh-experimental-desktop-ask-knowledge'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import DesktopProjectWorkspaceProvider from '@deepseek-ai/dsh-experimental-desktop-project-workspace'

const SNAPSHOT_CLOCK_MS = 1_700_000_000_000
const LIB_ALPHA = AskKnowledgeLibraryId('lib-alpha')
const LIB_BETA = AskKnowledgeLibraryId('lib-beta')
const LIB_TEMP = AskKnowledgeLibraryId('lib-temp')

const SNAPSHOT_LIBRARIES = [
  {
    id: LIB_ALPHA,
    displayName: 'Alpha Policy',
    createdAt: '2026-08-31T00:00:00.000Z',
    lastUsedAt: '2026-08-31T00:00:00.000Z',
    missing: false,
    deleting: false,
    documentCount: 1,
  },
  {
    id: LIB_BETA,
    displayName: 'Beta Reference',
    createdAt: '2026-08-31T00:00:00.000Z',
    lastUsedAt: '2026-08-31T00:00:00.000Z',
    missing: false,
    deleting: false,
    documentCount: 1,
  },
  {
    id: LIB_TEMP,
    displayName: 'Temporary Scratch',
    createdAt: '2026-08-31T00:00:00.000Z',
    lastUsedAt: '2026-08-31T00:00:00.000Z',
    missing: false,
    deleting: false,
    documentCount: 0,
  },
]

const SNAPSHOT_DOCUMENTS = new Map([
  [LIB_ALPHA, {
    path: 'wiki/alpha-policy.md',
    title: 'Alpha Policy',
    text: 'Alpha secondary policy guidance for ordered multi-library retrieval.',
  }],
  [LIB_BETA, {
    path: 'wiki/beta-policy.md',
    title: 'Beta Reference Policy',
    text: 'Beta primary policy guidance ranked first after explicit reorder.',
  }],
])

/**
 * Deterministic offline Ask Knowledge fixture provider used exclusively by
 * keyless Project Workspace session & SDK snapshots.
 */
class SnapshotAskKnowledge extends AskKnowledge {
  static inject = ['sessions', 'sessionProjections', 'tools']

  constructor(ctx) {
    super(ctx)
  }

  async [Service.init]() {
    const [legacyHandle, orderedHandle] = await Promise.all([
      this.ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition),
      this.ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition),
    ])
    const disposeTools = registerAskKnowledgeTools(this.ctx)
    this.ctx.effect(() => async () => {
      disposeTools()
      await orderedHandle.dispose()
      await legacyHandle.dispose()
    }, 'snapshot-ask-knowledge.dispose')
  }

  async listLibraries() {
    return SNAPSHOT_LIBRARIES
  }

  async listLibraryDocuments({ libraryId }) {
    const doc = SNAPSHOT_DOCUMENTS.get(libraryId)
    return doc === undefined ? [] : [doc.path]
  }

  async createLibrary() {
    throw new AskKnowledgeError('library-missing', 'createLibrary unsupported in snapshot fixture')
  }

  async renameLibrary() {
    throw new AskKnowledgeError('library-missing', 'renameLibrary unsupported in snapshot fixture')
  }

  async removeLibrary() {
    throw new AskKnowledgeError('library-missing', 'removeLibrary unsupported in snapshot fixture')
  }

  async prepareAppend({ libraryId, sessionId }) {
    const session = this.ctx.sessions.get(sessionId)
    const lib = SNAPSHOT_LIBRARIES.find(item => item.id === libraryId)
    if (session === undefined || lib === undefined) {
      throw new AskKnowledgeError('library-missing', `library "${libraryId}" not found`)
    }
    return {
      binding: { libraryId: lib.id, displayName: lib.displayName },
      finalize: async () => undefined,
    }
  }

  async attach({ libraryId, sessionId, mode }) {
    const session = this.ctx.sessions.get(sessionId)
    const lib = SNAPSHOT_LIBRARIES.find(item => item.id === libraryId)
    if (session === undefined || lib === undefined) {
      throw new AskKnowledgeError('library-missing', `library "${libraryId}" not found`)
    }
    const binding = { libraryId: lib.id, displayName: lib.displayName }
    const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
    if (mode === 'append') {
      const next = appendAskKnowledgeBinding(current, binding)
      session.append('ask-knowledge/binding-appended', { library: binding, bindings: next })
      return { binding, bindings: next, rollback: async () => undefined }
    }
    session.append('ask-knowledge/bound', binding)
    return { binding, bindings: [binding], rollback: async () => undefined }
  }

  async detach({ sessionId, libraryId }) {
    const session = this.ctx.sessions.get(sessionId)
    if (session === undefined) return
    if (libraryId !== undefined) {
      const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
      const next = removeAskKnowledgeBinding(current, libraryId)
      session.append('ask-knowledge/binding-removed', { libraryId, bindings: next })
      return
    }
    session.append('ask-knowledge/unbound', { libraryId: '' })
  }

  async reorderBindings({ sessionId, libraryIds }) {
    const session = this.ctx.sessions.get(sessionId)
    if (session === undefined) return []
    const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
    const next = reorderAskKnowledgeBindings(current, libraryIds)
    session.append('ask-knowledge/bindings-reordered', {
      libraryIds: next.map(item => item.libraryId),
      bindings: next,
    })
    return next
  }

  async beginIngest() {
    throw new AskKnowledgeError('invalid-input', 'ingest unsupported in snapshot fixture')
  }

  async appendIngestChunk() {
    throw new AskKnowledgeError('invalid-input', 'ingest unsupported in snapshot fixture')
  }

  async finishIngest() {
    throw new AskKnowledgeError('invalid-input', 'ingest unsupported in snapshot fixture')
  }

  async beginExtract() {
    throw new AskKnowledgeError('invalid-input', 'extract unsupported in snapshot fixture')
  }

  async appendExtractChunk() {
    throw new AskKnowledgeError('invalid-input', 'extract unsupported in snapshot fixture')
  }

  async finishExtract() {
    throw new AskKnowledgeError('invalid-input', 'extract unsupported in snapshot fixture')
  }

  async libraryStatus({ libraryId }) {
    const library = SNAPSHOT_LIBRARIES.find(item => item.id === libraryId)
    if (library === undefined) throw new AskKnowledgeError('library-missing', `library "${libraryId}" not found`)
    return { library, pendingAuditCount: 0 }
  }

  async retrieveBundle({ libraryId }) {
    const doc = SNAPSHOT_DOCUMENTS.get(libraryId)
    if (doc === undefined) {
      throw new AskKnowledgeError('no-hit', 'ask-knowledge/no-hit')
    }
    return {
      items: [{
        libraryId,
        path: doc.path,
        title: doc.title,
        reason: 'wiki match',
        text: doc.text,
        kind: 'concept',
      }],
      warnings: [],
      tokenEstimate: 16,
    }
  }

  async lookup({ libraryId, term }) {
    const doc = SNAPSHOT_DOCUMENTS.get(libraryId)
    return {
      libraryId,
      term,
      ...doc === undefined ? {} : { canonicalPath: doc.path, text: doc.text },
      warnings: [],
    }
  }

  async placeShortcut() {
    return { ok: true }
  }

  async revealLibrary() {}
}

/**
 * Snapshot-only fixture plugin that mounts WorkspaceRegistry, offline
 * SnapshotAskKnowledge, and DesktopProjectWorkspaceProvider on shipped headless
 * and SDK profiles. Seeds all six P0 required Session events
 * (`project/session-bound`, `project/mentions`, `ask-knowledge/binding-appended`,
 * `ask-knowledge/bindings-reordered`, `ask-knowledge/binding-removed`,
 * `permission/scoped-grants`) deterministically before Turn 1.
 */
export default class ProjectWorkspaceSnapshotSeed extends Service {
  static inject = ['storageDomain', 'sessions', 'sessionProjections', 'systemPrompt', 'sandboxPolicy', 'permissionPresets']

  constructor(ctx) {
    super(ctx, 'projectWorkspaceSnapshotSeed')
    ctx.plugin(WorkspaceRegistry)
    ctx.plugin(SnapshotAskKnowledge)
    ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: dshHomePath('project-workspaces') })
  }

  async [Service.init]() {
    const fixedClock = () => SNAPSHOT_CLOCK_MS
    this.ctx.sandboxPolicy.setClock(fixedClock)
    this.ctx.permissionPresets.setClock(fixedClock)

    const seededSessions = new Set()
    await new Promise((resolve) => {
      this.ctx.inject(['workspaceRegistry', 'projectWorkspaces', 'askKnowledge'], async (readyCtx) => {
        const provider = readyCtx.projectWorkspaces
        if (typeof provider.setClock === 'function') {
          provider.setClock(fixedClock)
        }
        const cwd = realpathSync(process.cwd())
        const ws = readyCtx.workspaceRegistry.list().find(item => realpathSync(item.path) === cwd)
          ?? await readyCtx.workspaceRegistry.create(cwd, 'Snapshot Project')
        await provider.updateBundle({
          workspaceId: ws.id,
          expectedRevision: 0,
          instructions: 'Project Snapshot Policy: track shared cards concisely and keep private cards local.',
          knowledgeLibraryIds: [LIB_ALPHA, LIB_BETA],
        })
        await provider.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: 0,
          title: 'Local Owner Private Card',
          isPrivate: true,
        })
        readyCtx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
          if (turn !== 1 || step !== 1 || seededSessions.has(agent.session.id)) return next()
          seededSessions.add(agent.session.id)
          // Exercise append, explicit reorder, and single-library removal inside
          // the turn before step 1 commits so all ordered Ask Knowledge events
          // are durably logged and streamed over both TypeScript and Python SDK
          // session.event projections before ask_knowledge_retrieve executes.
          await readyCtx.askKnowledge.attach({
            libraryId: LIB_TEMP,
            sessionId: agent.session.id,
            mode: 'append',
          })
          await readyCtx.askKnowledge.reorderBindings({
            sessionId: agent.session.id,
            libraryIds: [LIB_BETA, LIB_ALPHA, LIB_TEMP],
          })
          await readyCtx.askKnowledge.detach({
            sessionId: agent.session.id,
            libraryId: LIB_TEMP,
          })
          // Issue an expiring task-scoped grant so permission/scoped-grants is
          // streamed over SDK session.event, recorded in the session log, and
          // surfaced in sandbox:policy runtime context before step 1 runs.
          await readyCtx.permissionPresets.grantScopedPermission({
            scope: 'task',
            workspaceId: ws.id,
            sessionId: agent.session.id,
            mode: 'workspace-write',
            capabilities: ['filesystem'],
            ttlMs: 300_000,
          })
          const mentions = await provider.resolveMentions({
            workspaceId: ws.id,
            text: 'Review @asset:brief.md',
            audience: 'local-owner',
          })
          if (mentions.length > 0) {
            agent.session.append('project/mentions', {
              workspaceId: ws.id,
              mentions,
            })
          }
          return next()
        })
        resolve()
      })
    })
  }
}

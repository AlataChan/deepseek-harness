/**
 * Host-side fixture that boots a real `DesktopProjectWorkspaceProvider` wired
 * through `TypertGatewayService`, `WorkspaceRegistry`, `StorageSqlite`,
 * `SandboxedFileSystem`, and `PermissionPresetService` for full-stack UI tests
 * without leaking Node or Host-side imports into Client-face test files.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry, { type WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../../core/agent-loop/tests/mock-adapter.ts'
import DesktopProjectWorkspaceProvider, { PROJECT_PLAN_FILENAME } from '../../src/index.ts'

type RpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: object } }

type RpcDispatch = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: unknown,
) => Promise<RpcResult>

/** Minimal JSON/RPC bridge exposed to the mounted Client test. */
export interface WiredProjectHostHandle {
  readonly workspace: {
    readonly id: WorkspaceId
    readonly title: string
    readonly path: string
  }
  readonly rootDir: string
  readonly preWorkspaceSessionId?: SessionId
  readonly callRpc: (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<RpcResult>
  readonly createConcurrentCard: (expectedRevision: number, title: string) => Promise<void>
  readonly createOrdinarySessionByCwd: () => Promise<SessionId>
  readonly attachWorkspaceSession: (sessionId: SessionId) => Promise<void>
  readonly detachWorkspaceSession: (sessionId: SessionId) => Promise<void>
  readonly archiveSession: (sessionId: SessionId) => Promise<void>
  readonly unarchiveSession: (sessionId: SessionId) => Promise<void>
  readonly waitAgentIdle: (sessionId: SessionId) => Promise<void>
  readonly capturedModelRequests: () => readonly string[]
  readonly armNextAfterAppendSqliteLock: () => { readonly release: () => void; readonly wasLocked: () => boolean }
  readonly readSqliteSessionCounts: () => { readonly committed: number; readonly staged: number; readonly starts: number }
  readonly readExportedPlan: () => Promise<string>
  readonly writeExportedPlan: (text: string) => Promise<void>
  readonly dispose: (options?: { readonly keepFiles?: boolean }) => Promise<void>
}

/**
 * Boot an isolated real Host stack with `TypertGatewayService` + `DesktopProjectWorkspaceProvider`
 * (optionally with real `SessionController` + `AgentLoop` and reusable storage root for cold reboots).
 * @param options - Optional storage reuse and full agent/controller wiring flags.
 * @returns Handle exposing wire RPC dispatch and isolated filesystem test actions.
 */
export async function bootWiredProjectHost(options: {
  readonly existingRoot?: string
  readonly mountSessionController?: boolean
  readonly createPreWorkspaceSession?: boolean
  readonly preWorkspaceTitle?: string
  readonly preWorkspacePrompt?: string
} = {}): Promise<WiredProjectHostHandle> {
  const root = options.existingRoot ?? await realpath(await mkdtemp(join(tmpdir(), 'dsh-wired-workbench-')))
  const dshHome = join(root, 'dsh-home')
  const folder = join(root, 'project-folder')
  await mkdir(dshHome, { recursive: true })
  await mkdir(folder, { recursive: true })
  if (options.existingRoot === undefined) {
    await writeFile(join(folder, 'README.md'), '# Wired Project\n', 'utf8')
  }

  const hostCtx = new Context()
  const modelRequests: string[] = []
  if (options.mountSessionController) {
    await mountAgentLoopTestDependencies(hostCtx)
  }
  await hostCtx.plugin(Storage)
  await hostCtx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await hostCtx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  if (!options.mountSessionController) {
    await hostCtx.plugin(SessionStore)
    await hostCtx.plugin(SessionProjectionRegistry)
    await hostCtx.plugin(SystemPromptService)
  }
  await hostCtx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await hostCtx.plugin(WorkspaceRegistry)
  await hostCtx.plugin(ApprovalService, { policy: 'never' })
  await hostCtx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: folder })
  await hostCtx.plugin(SandboxedFileSystem, { cwd: folder })
  hostCtx.provide('shell', { sandboxMode: 'read-only' } as never)
  hostCtx.provide('sandbox', {
    confine: async (argv: readonly string[]) => ({
      argv: [...argv],
      enforcement: 'full' as const,
      denialSignatures: [],
      runnerFailureRules: [],
    }),
  } as never)
  await hostCtx.plugin(PermissionPresetService, {
    defaultPreset: 'read-only',
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })

  // Capture the real /api interceptor registered by TypertGatewayService.
  let gatewayDispatch: RpcDispatch | undefined
  const operatorPeer = { id: 'operator', role: 'operator' }
  hostCtx.provide('connection', {
    operator: operatorPeer,
    rpc: {
      intercept: (_path: string, _claims: (endpoint: string) => boolean, dispatch: RpcDispatch) => {
        gatewayDispatch = dispatch
        return () => { gatewayDispatch = undefined }
      },
    },
  } as never)
  await hostCtx.plugin(TypertRegistry)
  await hostCtx.plugin(TypertGatewayService, {})

  if (options.mountSessionController) {
    await hostCtx.plugin(Loader)
    await hostCtx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-a' })
    await hostCtx.plugin(AgentLoop, { agents: [] })
    await hostCtx.plugin(AgentPresetRegistry, { default: 'standard' })
    await hostCtx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
    const adapter = new MockAdapter(
      Array.from({ length: 12 }, (_, idx) => (req: GenerateOptions) => {
        modelRequests.push(JSON.stringify(req))
        return textResponse(`Wired ack ${idx + 1}.`)
      }),
    )
    adapter.listModels = async () => [{ provider: 'mock', id: 'mock-a', name: 'Mock A' }]
    hostCtx.llm.registerAdapter(['mock'], adapter)
    class WiredSessionQuery extends SessionQueryEngine {
      override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
      override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
    }
    new WiredSessionQuery(hostCtx)
    hostCtx.provide('attachments', {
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
    hostCtx.provide('fileUploads', {
      registerAgentResolver: () => () => {},
      resolve: () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
      retirePrompt: () => {},
    } as never)
    await hostCtx.plugin(SessionController, { nativeOpen: false })
  }

  await hostCtx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })

  let preWorkspaceSessionId: SessionId | undefined
  if (options.createPreWorkspaceSession && options.mountSessionController) {
    const preCreated = await hostCtx.sessionController.create({ cwd: folder })
    preWorkspaceSessionId = preCreated.sessionId
    const preSession = hostCtx.sessions.get(preWorkspaceSessionId)
    if (preSession !== undefined) {
      if (options.preWorkspacePrompt !== undefined) {
        preSession.append('user/message', createUserMessage({
          content: [{ type: 'text', text: options.preWorkspacePrompt }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      }
      if (options.preWorkspaceTitle !== undefined) {
        preSession.append('session/title', {
          title: options.preWorkspaceTitle,
          messageSeqs: [],
          source: { kind: 'user' },
        })
      }
      if (options.preWorkspacePrompt !== undefined || options.preWorkspaceTitle !== undefined) {
        await hostCtx.sessions.flush(preSession)
      }
    }
  }

  const ws = await hostCtx.workspaceRegistry.create(folder, 'Wired Local Project')
  if (gatewayDispatch === undefined) {
    await hostCtx.fiber.dispose()
    if (options.existingRoot === undefined) {
      await rm(root, { recursive: true, force: true })
    }
    throw new Error('TypertGatewayService did not register /api RPC interceptor')
  }
  const dispatch = gatewayDispatch
  const diskPath = join(folder, PROJECT_PLAN_FILENAME)

  return {
    workspace: { id: ws.id, title: ws.title, path: ws.path },
    rootDir: root,
    ...preWorkspaceSessionId === undefined ? {} : { preWorkspaceSessionId },
    callRpc: (endpoint, payload, signal) =>
      dispatch(endpoint, payload, signal ?? new AbortController().signal, operatorPeer),
    createConcurrentCard: async (expectedRevision, title) => {
      await hostCtx.projectWorkspaces.createPlanCard({
        workspaceId: ws.id,
        expectedRevision,
        title,
      })
    },
    createOrdinarySessionByCwd: async () => {
      const created = await hostCtx.sessionController.create({ cwd: folder })
      return created.sessionId
    },
    attachWorkspaceSession: async (sessionId) => {
      await ws.attachSession(sessionId)
    },
    detachWorkspaceSession: async (sessionId) => {
      await ws.detachSession(sessionId)
    },
    archiveSession: async (sessionId) => {
      await hostCtx.workspaceRegistry.archiveSession(sessionId)
    },
    unarchiveSession: async (sessionId) => {
      await hostCtx.workspaceRegistry.unarchiveSession(sessionId)
    },
    waitAgentIdle: async (sessionId) => {
      const agent = hostCtx.agents.get(sessionId)
      if (!agent || agent.status === 'idle') return
      await new Promise<void>((resolve) => {
        const off = hostCtx.on('agent/status', ({ agent: a, status }) => {
          if (a.id === agent.id && status === 'idle') {
            off()
            resolve()
          }
        })
      })
    },
    capturedModelRequests: () => [...modelRequests],
    armNextAfterAppendSqliteLock: () => {
      const dbPath = join(dshHome, 'projects', `${ws.id}.sqlite`)
      let lockDb: DatabaseSync | undefined
      let locked = false
      const origAppend = hostCtx.sessions.appendDurable.bind(hostCtx.sessions)
      hostCtx.sessions.appendDurable = async (...args) => {
        const out = await origAppend(...args)
        if (!locked && args[1].some(e => e.type === 'project/session-bound')) {
          lockDb = new DatabaseSync(dbPath)
          lockDb.exec('BEGIN IMMEDIATE')
          locked = true
          hostCtx.sessions.appendDurable = origAppend
        }
        return out
      }
      return {
        wasLocked: () => locked,
        release: () => {
          hostCtx.sessions.appendDurable = origAppend
          if (lockDb !== undefined) {
            if (locked) {
              lockDb.exec('ROLLBACK')
              locked = false
            }
            lockDb.close()
            lockDb = undefined
          }
        },
      }
    },
    readSqliteSessionCounts: () => {
      const dbPath = join(dshHome, 'projects', `${ws.id}.sqlite`)
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const committed = (db.prepare('SELECT COUNT(*) AS n FROM project_sessions').get() as { n: number }).n
        const staged = (db.prepare('SELECT COUNT(*) AS n FROM staged_project_sessions').get() as { n: number }).n
        const starts = (db.prepare("SELECT COUNT(*) AS n FROM project_activity WHERE kind = 'session_created'").get() as { n: number }).n
        return { committed, staged, starts }
      } finally {
        db.close()
      }
    },
    readExportedPlan: () => readFile(diskPath, 'utf8'),
    writeExportedPlan: text => writeFile(diskPath, text, 'utf8'),
    dispose: async (disposeOptions = {}) => {
      await hostCtx.fiber.dispose()
      if (disposeOptions.keepFiles !== true) {
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

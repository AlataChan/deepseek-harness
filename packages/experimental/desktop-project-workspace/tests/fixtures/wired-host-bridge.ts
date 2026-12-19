/**
 * Host-side fixture that boots a real `DesktopProjectWorkspaceProvider` wired
 * through `TypertGatewayService`, `WorkspaceRegistry`, `StorageSqlite`,
 * `SandboxedFileSystem`, and `PermissionPresetService` for full-stack UI tests
 * without leaking Node or Host-side imports into Client-face test files.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry, { type WorkspaceId } from '@deepseek-ai/dsh-workspace'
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
  readonly callRpc: (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<RpcResult>
  readonly createConcurrentCard: (expectedRevision: number, title: string) => Promise<void>
  readonly readExportedPlan: () => Promise<string>
  readonly writeExportedPlan: (text: string) => Promise<void>
  readonly dispose: () => Promise<void>
}

/**
 * Boot an isolated real Host stack with `TypertGatewayService` + `DesktopProjectWorkspaceProvider`.
 * @returns Handle exposing wire RPC dispatch and isolated filesystem test actions.
 */
export async function bootWiredProjectHost(): Promise<WiredProjectHostHandle> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wired-workbench-')))
  const dshHome = join(root, 'dsh-home')
  const folder = join(root, 'project-folder')
  await mkdir(dshHome, { recursive: true })
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'README.md'), '# Wired Project\n', 'utf8')

  const hostCtx = new Context()
  await hostCtx.plugin(Storage)
  await hostCtx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await hostCtx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await hostCtx.plugin(SessionStore)
  await hostCtx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await hostCtx.plugin(SessionProjectionRegistry)
  await hostCtx.plugin(SystemPromptService)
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
  await hostCtx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })

  const ws = await hostCtx.workspaceRegistry.create(folder, 'Wired Local Project')
  if (gatewayDispatch === undefined) {
    await hostCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw new Error('TypertGatewayService did not register /api RPC interceptor')
  }
  const dispatch = gatewayDispatch
  const diskPath = join(folder, PROJECT_PLAN_FILENAME)

  return {
    workspace: { id: ws.id, title: ws.title, path: ws.path },
    callRpc: (endpoint, payload, signal) =>
      dispatch(endpoint, payload, signal ?? new AbortController().signal, operatorPeer),
    createConcurrentCard: async (expectedRevision, title) => {
      await hostCtx.projectWorkspaces.createPlanCard({
        workspaceId: ws.id,
        expectedRevision,
        title,
      })
    },
    readExportedPlan: () => readFile(diskPath, 'utf8'),
    writeExportedPlan: text => writeFile(diskPath, text, 'utf8'),
    dispose: async () => {
      await hostCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

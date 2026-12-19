/**
 * Real runtime & OS-confinement tests for expiring task/workspace permission
 * grants:
 * - Real WorkspaceRegistry + SandboxPolicyService + PermissionPresetService
 * - Real SandboxedFileSystem + ToolFs AND real macOS Seatbelt LocalSandboxProvider + SandboxBashExecutor + ToolBash
 * - Capability isolation (filesystem vs command), cross-workspace denial (Workspace A vs B)
 * - Expiry denial + session resume after expiry
 * - Workspace removal + re-add (fresh WorkspaceId) invalidation
 * - Delegated subagent inheritance (real startInProcessRun), expiry, and revocation
 * - Unsupported confinement fail-closed rejection (unconfined fs & unsupported OS platform)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SessionStore, { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import { SandboxProvider, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService, { type ScopedPermissionGrant } from '@deepseek-ai/dsh-sandbox-policy'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import * as ShellEnvService from '@deepseek-ai/dsh-shell-env'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { startInProcessRun } from '@deepseek-ai/dsh-subagent-in-process-driver'
import LocalSubprocessProvider from '@deepseek-ai/dsh-subprocess-local'
import TerminalSessionService from '@deepseek-ai/dsh-terminal'
import * as TerminalBash from '@deepseek-ai/dsh-terminal-bash'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

let tempRoot: string
const contexts: Context[] = []

beforeEach(async () => {
  // Place workspaces outside os.tmpdir() so macOS Seatbelt / Linux writableRoots
  // temp allowances do not mask cross-workspace write confinement.
  const cacheBase = join(process.cwd(), 'node_modules', '.cache')
  await mkdir(cacheBase, { recursive: true })
  tempRoot = await realpath(await mkdtemp(join(cacheBase, 'dsh-scoped-perm-')))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  await rm(tempRoot, { recursive: true, force: true })
})

async function bootRuntime(options: {
  readonly wsA: string
  readonly wsB: string
  readonly dshHome?: string
  readonly script?: ConstructorParameters<typeof MockAdapter>[0]
  readonly nowRef?: { value: number }
}) {
  const nowRef = options.nowRef ?? { value: 1_700_000_000_000 }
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
  await ctx.plugin(ApprovalService, { policy: 'never' })
  await ctx.plugin(WorkingDirectory)
  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: options.wsA })
  await ctx.plugin(SandboxedFileSystem, { cwd: options.wsA })
  await ctx.plugin(LocalSubprocessProvider)
  await ctx.plugin(LocalSandboxProvider)
  await ctx.plugin(ShellEnvService)
  await ctx.plugin(SandboxBashExecutor)
  await ctx.plugin(PermissionPresetService, {
    defaultPreset: 'read-only',
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })
  await ctx.plugin(ToolFs)
  await ctx.plugin(ToolBash)
  await ctx.plugin(AgentLoop, { agents: [] })

  const clock = () => nowRef.value
  ctx.sandboxPolicy.setClock(clock)
  ctx.permissionPresets.setClock(clock)

  if (options.script !== undefined) {
    ctx.llm.registerAdapter(['mock'], new MockAdapter(options.script))
  }
  const existing = ctx.workspaceRegistry.list()
  const regA = existing.find(item => item.path === options.wsA) ?? await ctx.workspaceRegistry.create(options.wsA, 'Workspace A')
  const regB = existing.find(item => item.path === options.wsB) ?? await ctx.workspaceRegistry.create(options.wsB, 'Workspace B')
  return { ctx, dshHome, nowRef, regA, regB }
}

describe('Scoped expiring permission grants — real runtime & OS enforcement', { timeout: 25_000 }, () => {
  it('enforces capability isolation, cross-workspace OS Seatbelt isolation, expiry, resume after expiry, and workspace re-add invalidation', async () => {
    const wsA = join(tempRoot, 'workspace-a')
    const wsB = join(tempRoot, 'workspace-b')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    const { ctx, nowRef, regA } = await bootRuntime({ wsA, wsB, script: [] })

    const agentA = await ctx.agentLoop.create(
      SessionId('sess-a'),
      { provider: 'mock', model: 'mock' },
      { cwd: wsA },
    )
    const agentB = await ctx.agentLoop.create(
      SessionId('sess-b'),
      { provider: 'mock', model: 'mock' },
      { cwd: wsB },
    )
    await regA.attachSession(agentA.session.id)
    const regB = ctx.workspaceRegistry.list().find(item => item.path === wsB)
    if (regB !== undefined) await regB.attachSession(agentB.session.id)
    const sessionA = agentA.session
    let callSeq = 0
    const runTool = (name: string, args: Record<string, unknown>, agent: Agent) =>
      ctx.tools.execute({
        callId: ToolCallId(`call-${++callSeq}`),
        name,
        arguments: args,
        agent,
        signal: new AbortController().signal,
      })

    // 1. Baseline read-only denies write via both ToolFs and OS-sandboxed ToolBash.
    const baseFs = await runTool('write', {
      file_path: join(wsA, 'blocked.txt'),
      content: 'should fail',
    }, agentA)
    expect(baseFs.isError).toBe(true)

    const baseCmd = await runTool('bash', {
      command: `printf blocked > "${join(wsA, 'bash-blocked.txt')}"`,
      description: 'attempt write under baseline read-only sandbox',
    }, agentA)
    expect(JSON.stringify(baseCmd.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
    await expect(readFile(join(wsA, 'bash-blocked.txt'), 'utf8')).rejects.toThrow()

    // 2. Reject non-confined danger-full-access scoped grants outright.
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: regA.id,
      mode: 'danger-full-access' as ScopedPermissionGrant['mode'],
      capabilities: ['filesystem'],
      ttlMs: 30_000,
    })).rejects.toThrow(/confined/)

    // Grant filesystem-only expiring workspace permission on Workspace A.
    const fsGrant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: regA.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 30_000,
    })
    // Unspecified capability MUST stay read-only!
    expect(ctx.sandboxPolicy.resolve({ session: agentA.session }).mode).toBe('read-only')

    // ToolFs succeeds inside Workspace A...
    const okFsA = await runTool('write', {
      file_path: join(wsA, 'allowed.txt'),
      content: 'written under fs grant',
    }, agentA)
    expect(okFsA.isError, JSON.stringify(okFsA.content)).toBe(false)
    expect(await readFile(join(wsA, 'allowed.txt'), 'utf8')).toBe('written under fs grant')

    // ...but ToolBash is STILL denied (capability isolation: filesystem-only grant does NOT unlock command)!
    const deniedCmd = await runTool('bash', {
      command: `printf nope > "${join(wsA, 'cmd-still-blocked.txt')}"`,
      description: 'attempt bash write with filesystem-only grant',
    }, agentA)
    expect(JSON.stringify(deniedCmd.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
    await expect(readFile(join(wsA, 'cmd-still-blocked.txt'), 'utf8')).rejects.toThrow()

    // ...and Workspace B is STILL denied (workspace isolation)!
    const deniedFsB = await runTool('write', {
      file_path: join(wsB, 'cross-ws.txt'),
      content: 'must not write to B',
    }, agentB)
    expect(deniedFsB.isError).toBe(true)

    // 3. Grant command capability on Workspace A -> OS sandbox allows write inside wsA, blocks write outside into wsB!
    const cmdGrant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: regA.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 30_000,
    })
    const okCmdA = await runTool('bash', {
      command: `printf cmd-ok > "${join(wsA, 'cmd-ok.txt')}"`,
      description: 'write inside workspace A under command grant',
    }, agentA)
    expect(okCmdA.isError, JSON.stringify(okCmdA.content)).toBe(false)
    expect(await readFile(join(wsA, 'cmd-ok.txt'), 'utf8')).toBe('cmd-ok')

    const escapeCmd = await runTool('bash', {
      command: `printf escape > "${join(wsB, 'escaped.txt')}"`,
      description: 'attempt cross-workspace escape into workspace B',
    }, agentA)
    expect(JSON.stringify(escapeCmd.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
    await expect(readFile(join(wsB, 'escaped.txt'), 'utf8')).rejects.toThrow()

    // Agent in Workspace B must also remain denied for bash commands.
    const deniedCmdB = await runTool('bash', {
      command: `printf nope-b > "${join(wsB, 'cmd-b.txt')}"`,
      description: 'attempt bash write in Workspace B without grant',
    }, agentB)
    expect(JSON.stringify(deniedCmdB.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
    await expect(readFile(join(wsB, 'cmd-b.txt'), 'utf8')).rejects.toThrow()

    // 4. Advance clock past expiry -> BOTH filesystem and command grants fail closed immediately!
    nowRef.value += 31_000
    const expiredFs = await runTool('write', {
      file_path: join(wsA, 'after-expiry.txt'),
      content: 'expired',
    }, agentA)
    expect(expiredFs.isError).toBe(true)
    expect(JSON.stringify(expiredFs.content)).toMatch(/sandbox|read-only|denied/i)

    const expiredCmd = await runTool('bash', {
      command: `printf expired > "${join(wsA, 'cmd-expired.txt')}"`,
      description: 'attempt bash write after grant expired',
    }, agentA)
    expect(JSON.stringify(expiredCmd.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
    await expect(readFile(join(wsA, 'cmd-expired.txt'), 'utf8')).rejects.toThrow()

    // 5. Resume session from durable log after expiry -> expired task grant MUST stay denied.
    await ctx.permissionPresets.revokeScopedPermission(fsGrant.grantId)
    await ctx.permissionPresets.revokeScopedPermission(cmdGrant.grantId)
    await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: regA.id,
      sessionId: sessionA.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 10_000,
    })
    nowRef.value += 15_000
    const resumedEvents: readonly SessionEvent[] = sessionA.snapshotEvents()
    const resumedHandle = await ctx.agents.create({
      sessionId: SessionId('sess-a-resumed'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: wsA },
      seed: resumedEvents,
    })
    try {
      const resumedWrite = await runTool('write', {
        file_path: join(wsA, 'resumed-expired.txt'),
        content: 'must stay denied',
      }, resumedHandle.agent)
      expect(resumedWrite.isError).toBe(true)
    } finally {
      await resumedHandle.dispose()
    }

    // 6. Workspace removal + re-add same directory invalidates grant bound to old WorkspaceId!
    await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: regA.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 60_000,
    })
    await ctx.workspaceRegistry.delete(regA.id)
    const readded = await ctx.workspaceRegistry.create(wsA, 'Workspace A Readded')
    expect(readded.id).not.toBe(regA.id)
    const afterReadd = await runTool('write', {
      file_path: join(wsA, 'after-readd.txt'),
      content: 'stale workspace id must not unlock',
    }, agentA)
    expect(afterReadd.isError).toBe(true)
  })

  it('propagates expiring task grants into delegated child subagents without baking permanent sandbox/mode and enforces expiry and revocation', async () => {
    const wsA = join(tempRoot, 'delegated-a')
    const wsB = join(tempRoot, 'delegated-b')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const nowRef = { value: 1_700_000_000_000 }
    const childFileActive = join(wsA, 'child-active.txt')
    const childFileExpired = join(wsA, 'child-expired.txt')
    const childFileRevoked = join(wsA, 'child-revoked.txt')

    const { ctx, regA } = await bootRuntime({
      wsA,
      wsB,
      nowRef,
      script: [
        // Child 1: writes while grant is active
        toolCallResponse('call-1', 'write', { file_path: childFileActive, content: 'child ok' }),
        textResponse('child 1 done'),
        // Child 2: attempts write after grant expired
        toolCallResponse('call-2', 'write', { file_path: childFileExpired, content: 'child expired' }),
        textResponse('child 2 done'),
        // Child 3: attempts write after parent grant revoked
        toolCallResponse('call-3', 'write', { file_path: childFileRevoked, content: 'child revoked' }),
        textResponse('child 3 done'),
      ],
    })

    const parent = await ctx.agentLoop.create(
      SessionId('parent-delegator'),
      { provider: 'mock', model: 'mock' },
      { cwd: wsA },
    )
    await regA.attachSession(parent.session.id)
    const grant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: regA.id,
      sessionId: parent.session.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 30_000,
    })

    const makeSpawn = (label: string) => ({
      label,
      prompt: [{ type: 'text' as const, text: label }],
      parent,
      signal: new AbortController().signal,
      descriptor: snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: 'spawn',
        label,
      }),
    })

    // Child 1 inherits the active expiring grant (NOT permanent sandbox/mode!) and succeeds.
    const run1 = await startInProcessRun(makeSpawn('child-1'), {})
    try {
      await run1.result
      expect(await readFile(childFileActive, 'utf8')).toBe('child ok')
      // Verify child did NOT receive a permanent sandbox/mode: workspace-write override!
      const child1 = run1.localAgent as Agent
      const modeEvents = child1.session.snapshotEvents().filter(e => e.type === 'sandbox/mode')
      expect(modeEvents.every(e => e.data.mode === 'read-only')).toBe(true)
      expect(child1.session.snapshotEvents().some(e => e.type === 'permission/scoped-grants')).toBe(true)
    } finally {
      await run1.dispose()
    }

    // Advance clock past expiry -> Child 2 fails closed!
    const grant2 = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: regA.id,
      sessionId: parent.session.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 30_000,
    })
    nowRef.value += 31_000
    const run2 = await startInProcessRun(makeSpawn('child-2'), {})
    try {
      await run2.result
      await expect(readFile(childFileExpired, 'utf8')).rejects.toThrow()
    } finally {
      await run2.dispose()
    }

    // Grant fresh permission, revoke immediately -> Child 3 fails closed!
    await ctx.permissionPresets.revokeScopedPermission(grant.grantId)
    await ctx.permissionPresets.revokeScopedPermission(grant2.grantId)
    const grant3 = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: regA.id,
      sessionId: parent.session.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 60_000,
    })
    await ctx.permissionPresets.revokeScopedPermission(grant3.grantId)
    const run3 = await startInProcessRun(makeSpawn('child-3'), {})
    try {
      await run3.result
      await expect(readFile(childFileRevoked, 'utf8')).rejects.toThrow()
    } finally {
      await run3.dispose()
    }

    // Grant an active WORKSPACE-scoped permission before spawning Child 4 -> child inherits workspace grant at spawn
    // and immediately loses write authority once that workspace grant is revoked or expires!
    const wsGrantForChild = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: regA.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 20_000,
    })
    const childWsFile = join(wsA, 'child-ws-grant.txt')
    const runWsChild = await startInProcessRun({
      label: 'child-ws-grant',
      prompt: [{ type: 'text', text: 'check workspace grant inheritance' }],
      parent,
      signal: new AbortController().signal,
      descriptor: snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: 'spawn',
        label: 'child-ws-grant',
      }),
    }, {})
    try {
      const wsChildAgent = runWsChild.localAgent as Agent
      expect(ctx.sandboxPolicy.resolve({ session: wsChildAgent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
      const writeOk = await ctx.tools.execute({
        callId: ToolCallId('child-ws-write-ok'),
        name: 'write',
        arguments: { file_path: childWsFile, content: 'ws-grant-child-ok' },
        agent: wsChildAgent,
        signal: new AbortController().signal,
      })
      expect(writeOk.isError, JSON.stringify(writeOk.content)).toBe(false)
      expect(await readFile(childWsFile, 'utf8')).toBe('ws-grant-child-ok')

      // Revoking the workspace grant denies the live child immediately on its next call!
      await ctx.permissionPresets.revokeScopedPermission(wsGrantForChild.grantId)
      expect(ctx.sandboxPolicy.resolve({ session: wsChildAgent.session, capability: 'filesystem' }).mode).toBe('read-only')
      const writeDenied = await ctx.tools.execute({
        callId: ToolCallId('child-ws-write-revoked'),
        name: 'write',
        arguments: { file_path: join(wsA, 'child-ws-after-revoke.txt'), content: 'nope' },
        agent: wsChildAgent,
        signal: new AbortController().signal,
      })
      expect(writeDenied.isError).toBe(true)
    } finally {
      await runWsChild.dispose()
    }
  })

  it('persists grant revocations durably across cold restart for both reopened parent and delegated child sessions', async () => {
    const wsA = join(tempRoot, 'durable-rev-a')
    const wsB = join(tempRoot, 'durable-rev-b')
    const dshHome = join(tempRoot, 'durable-rev-home')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const nowRef = { value: 1_700_000_000_000 }
    const childFileBefore = join(wsA, 'child-before-restart.txt')
    const boot1 = await bootRuntime({
      wsA,
      wsB,
      dshHome,
      nowRef,
      script: [
        toolCallResponse('call-before', 'write', { file_path: childFileBefore, content: 'before revoke' }),
        textResponse('child before restart done'),
      ],
    })

    const parentId = SessionId('parent-durable-revoke')
    const parent1 = await boot1.ctx.agentLoop.create(
      parentId,
      { provider: 'mock', model: 'mock' },
      { cwd: wsA },
    )
    await boot1.regA.attachSession(parentId)
    const grant = await boot1.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: boot1.regA.id,
      sessionId: parentId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })

    let childSessionId: SessionId
    const run1 = await startInProcessRun({
      label: 'child-before-restart',
      prompt: [{ type: 'text', text: 'write file' }],
      parent: parent1,
      signal: new AbortController().signal,
      descriptor: snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: 'spawn',
        label: 'child-before-restart',
      }),
    }, {})
    try {
      await run1.result
      expect(await readFile(childFileBefore, 'utf8')).toBe('before revoke')
      childSessionId = (run1.localAgent as Agent).session.id
    } finally {
      await run1.dispose()
    }

    // Revoke durably while still well before expiresAt, then tear down the entire runtime!
    await boot1.ctx.permissionPresets.revokeScopedPermission(grant.grantId)
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Cold boot a brand-new Context on the EXACT same storage.sqlite + JSONL sessions!
    const boot2 = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
    const coldParent = await boot2.ctx.agents.resume({
      resumeSessionId: parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const coldChild = await boot2.ctx.agents.resume({
      resumeSessionId: childSessionId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      expect(boot2.ctx.sandboxPolicy.resolve({ session: coldParent.agent.session, capability: 'filesystem' }).mode).toBe('read-only')
      expect(boot2.ctx.sandboxPolicy.resolve({ session: coldChild.agent.session, capability: 'filesystem' }).mode).toBe('read-only')

      const parentWrite = await boot2.ctx.tools.execute({
        callId: ToolCallId('cold-parent-write'),
        name: 'write',
        arguments: { file_path: join(wsA, 'cold-parent-blocked.txt'), content: 'must stay denied' },
        agent: coldParent.agent,
        signal: new AbortController().signal,
      })
      expect(parentWrite.isError).toBe(true)
      await expect(readFile(join(wsA, 'cold-parent-blocked.txt'), 'utf8')).rejects.toThrow()

      const childWrite = await boot2.ctx.tools.execute({
        callId: ToolCallId('cold-child-write'),
        name: 'write',
        arguments: { file_path: join(wsA, 'cold-child-blocked.txt'), content: 'must stay denied' },
        agent: coldChild.agent,
        signal: new AbortController().signal,
      })
      expect(childWrite.isError).toBe(true)
      await expect(readFile(join(wsA, 'cold-child-blocked.txt'), 'utf8')).rejects.toThrow()
    } finally {
      await coldParent.dispose()
      await coldChild.dispose()
    }
  })

  it('fails closed when OS or filesystem confinement is unavailable', async () => {
    const ws = join(tempRoot, 'unconfined-ws')
    const dshHome = join(tempRoot, 'unconfined-home')
    await mkdir(ws, { recursive: true })
    await mkdir(dshHome, { recursive: true })
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
    await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(ApprovalService, { policy: 'never' })
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: ws })
    // Unconfined LocalFileSystem (no sandboxMode) + unsupported platform SandboxProvider!
    await ctx.plugin(LocalFileSystem, { cwd: ws })
    await ctx.plugin(LocalSubprocessProvider)
    class UnsupportedPlatformSandbox extends SandboxProvider {
      override async confine(): Promise<never> {
        throw new SandboxUnavailableError('workspace-write', 'platform confinement unsupported')
      }
    }
    await ctx.plugin(UnsupportedPlatformSandbox)
    await ctx.plugin(ShellEnvService)
    await ctx.plugin(SandboxBashExecutor)
    await ctx.plugin(PermissionPresetService, {
      defaultPreset: 'read-only',
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'never' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
    })

    const reg = await ctx.workspaceRegistry.create(ws, 'Unconfined')

    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: reg.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 10_000,
    })).rejects.toThrow(SandboxUnavailableError)

    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: reg.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 10_000,
    })).rejects.toThrow(SandboxUnavailableError)
  })

  it('keeps persistent PTYs at standing policy, binds replacement workspace identity strictly, blocks post-spawn subagent widening, and surfaces capability-specific sandbox:policy prompt truth', async () => {
    const wsA = join(tempRoot, 'identity-a')
    const wsB = join(tempRoot, 'identity-b')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    const nowRef = { value: 1_700_000_000_000 }
    const { ctx, dshHome, regA } = await bootRuntime({ wsA, wsB, nowRef, script: [] })
    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(TerminalBash, { shellDialect: 'bash', timeoutMs: 5_000 })

    // 1. Even an initially unconfigured workspace stamps authoritative WorkspaceId on ordinary sessions.
    const handle = await ctx.agents.create({
      sessionId: SessionId('old-proj-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: wsA },
    })
    try {
      const session = handle.agent.session
      expect(
        ctx.sessionProjections.snapshot(session, ['projectSessionBinding']).values.projectSessionBinding?.workspaceId,
      ).toBe(regA.id)

      // 2. Standing sandbox:policy prompt says read-only when no scoped grants are active.
      const readPolicyContext = async (agent: Agent): Promise<string> => {
        const assembled = await ctx.systemPrompt.assemble({ agent })
        return assembled.contexts.find(item => item.name === 'sandbox:policy')?.text ?? ''
      }
      const standingPrompt = await readPolicyContext(handle.agent)
      expect(standingPrompt).toContain('read-only')
      expect(standingPrompt).not.toContain('Active temporary confined grants')

      // 3. Active task command grant updates sandbox:policy capability truth AND keeps persistent PTYs at standing read-only!
      const cmdGrant = await ctx.permissionPresets.grantScopedPermission({
        workspaceId: regA.id,
        scope: 'task',
        sessionId: session.id,
        mode: 'workspace-write',
        capabilities: ['command'],
        ttlMs: 10_000,
      })
      const grantedPrompt = await readPolicyContext(handle.agent)
      expect(grantedPrompt).toContain('command=workspace-write')
      expect(grantedPrompt).toContain('filesystem=read-only')
      expect(grantedPrompt).toContain('persistent terminals remain at standing read-only')

      const confineSpy = vi.spyOn(ctx.sandbox, 'confine')
      const createdPty = await ctx.terminals.spawn(handle.agent, { type: 'shell', name: 'pty-check', cwd: wsA })
      const spawnModes = confineSpy.mock.calls.map(call => call[1].mode)
      expect(spawnModes.length).toBeGreaterThan(0)
      expect(spawnModes).toEqual(['read-only'])
      // Even after expiry + revocation, no widened PTY ever existed.
      nowRef.value += 15_000
      await ctx.permissionPresets.revokeScopedPermission(cmdGrant.grantId)
      expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('read-only')
      if (ctx.terminals.list(handle.agent).length > 0) {
        await ctx.terminals.kill(handle.agent, createdPty.sessionId)
      }
      expect(await readPolicyContext(handle.agent)).not.toContain('Active temporary confined grants')

      // 4. Delegated subagent spawned while parent is read-only MUST NOT be widened by a later parent workspace grant,
      // and post-spawn task grant issuance targeting the delegated subagent MUST reject.
      const childSession = ctx.sessions.prepare(SessionId('delegated-child-fixed'), {
        meta: { cwd: wsA, origin: 'subagent', parentSession: session.id },
      })
      const detachChild = ctx.sessions.enter(childSession)
      ctx.sessions.announce(childSession)
      try {
        expect(ctx.sandboxPolicy.resolve({ session: childSession, capability: 'filesystem' }).mode).toBe('read-only')
        const laterWsGrant = await ctx.permissionPresets.grantScopedPermission({
          workspaceId: regA.id,
          scope: 'workspace',
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 10_000,
        })
        expect(ctx.sandboxPolicy.resolve({ session, capability: 'filesystem' }).mode).toBe('workspace-write')
        expect(ctx.sandboxPolicy.resolve({ session: childSession, capability: 'filesystem' }).mode).toBe('read-only')
        await expect(ctx.permissionPresets.grantScopedPermission({
          workspaceId: regA.id,
          scope: 'task',
          sessionId: childSession.id,
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 10_000,
        })).rejects.toThrow(/delegated subagent/i)
        await ctx.permissionPresets.revokeScopedPermission(laterWsGrant.grantId)

        // 5. Delete regA and re-add wsA under a fresh WorkspaceId -> old bound session AND its delegated child
        // ignore grants issued on the replacement WorkspaceId, and task grant issuance on replacement id rejects!
        await ctx.workspaceRegistry.delete(regA.id)
        const replacement = await ctx.workspaceRegistry.create(wsA, 'Replacement Workspace')
        expect(replacement.id).not.toBe(regA.id)
        await ctx.permissionPresets.grantScopedPermission({
          workspaceId: replacement.id,
          scope: 'workspace',
          mode: 'workspace-write',
          capabilities: ['filesystem', 'command'],
          ttlMs: 10_000,
        })
        expect(ctx.sandboxPolicy.resolve({ session, capability: 'filesystem' }).mode).toBe('read-only')
        expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('read-only')
        expect(ctx.sandboxPolicy.resolve({ session: childSession, capability: 'filesystem' }).mode).toBe('read-only')
        await expect(ctx.permissionPresets.grantScopedPermission({
          workspaceId: replacement.id,
          scope: 'task',
          sessionId: session.id,
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 10_000,
        })).rejects.toThrow(/bound to workspace/i)
      } finally {
        detachChild()
      }
    } finally {
      await handle.dispose()
    }

    // 6. Cold-resumed session bound to deleted regA ALSO stays read-only when replacement workspace has an active grant!
    const resumed = await ctx.agents.resume({
      resumeSessionId: SessionId('old-proj-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      expect(ctx.sandboxPolicy.resolve({ session: resumed.agent.session, capability: 'filesystem' }).mode).toBe('read-only')
      expect(ctx.sandboxPolicy.resolve({ session: resumed.agent.session, capability: 'command' }).mode).toBe('read-only')
    } finally {
      await resumed.dispose()
    }
  })

  it('confines temporary workspace grants across sibling /tmp workspaces, nested workspaces, and live workspace registrations at both FS and OS layers', async () => {
    // Explicitly place disposable workspaces directly beneath canonical /tmp
    // (the exact failure mode when a host checkout or project lives under /private/tmp).
    const canonicalTmp = await realpath('/tmp')
    const tmpBase = await realpath(await mkdtemp(join(canonicalTmp, 'dsh-tmp-ws-confine-')))
    const wsA = join(tmpBase, 'ws-a')
    const wsB = join(tmpBase, 'ws-b')
    const wsC = join(tmpBase, 'ws-c')
    const wsNested = join(wsA, 'nested-ws')
    await mkdir(wsNested, { recursive: true })
    await mkdir(wsB, { recursive: true })
    await mkdir(wsC, { recursive: true })
    try {
      const { ctx, nowRef } = await bootRuntime({ wsA, wsB })
      const regA = await ctx.workspaceRegistry.create(wsA, 'Tmp Workspace A')
      await ctx.workspaceRegistry.create(wsB, 'Tmp Workspace B')
      await ctx.workspaceRegistry.create(wsNested, 'Nested Protected Workspace')

      const handleA = await ctx.agents.create({
        sessionId: SessionId('tmp-sess-a'),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: wsA },
      })
      await regA.attachSession(handleA.agent.session.id)
      try {
        const agentA = handleA.agent
        await ctx.permissionPresets.grantScopedPermission({
          scope: 'workspace',
          workspaceId: regA.id,
          mode: 'workspace-write',
          capabilities: ['filesystem', 'command'],
          ttlMs: 30_000,
        })

        const runTool = (name: string, args: Record<string, unknown>) =>
          ctx.tools.execute({
            callId: ToolCallId(`tmp-${name}-${Math.random().toString(36).slice(2)}`),
            name,
            arguments: args,
            agent: agentA,
            signal: new AbortController().signal,
          })

        // 1. Writes inside wsA succeed via both ToolFs and OS-confined ToolBash.
        const okFs = await runTool('write', { file_path: join(wsA, 'ok-fs.txt'), content: 'ok-fs' })
        expect(okFs.isError, JSON.stringify(okFs.content)).toBe(false)
        const okBash = await runTool('bash', {
          command: `printf ok-bash > "${join(wsA, 'ok-bash.txt')}"`,
          description: 'write inside tmp workspace A',
        })
        expect(okBash.isError, JSON.stringify(okBash.content)).toBe(false)
        expect(await readFile(join(wsA, 'ok-bash.txt'), 'utf8')).toBe('ok-bash')

        // 2. Sibling registered workspace B under /private/tmp is DENIED at BOTH ToolFs AND OS ToolBash!
        const denyFsB = await runTool('write', { file_path: join(wsB, 'escape-fs.txt'), content: 'nope' })
        expect(denyFsB.isError).toBe(true)
        await expect(readFile(join(wsB, 'escape-fs.txt'), 'utf8')).rejects.toThrow()

        const denyBashB = await runTool('bash', {
          command: `printf escape > "${join(wsB, 'escape-bash.txt')}"`,
          description: 'attempt OS write into sibling /tmp workspace B',
        })
        expect(JSON.stringify(denyBashB.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
        await expect(readFile(join(wsB, 'escape-bash.txt'), 'utf8')).rejects.toThrow()

        // 3. Nested registered workspace inside wsA is DENIED at BOTH ToolFs AND OS ToolBash!
        const denyFsNested = await runTool('write', { file_path: join(wsNested, 'escape-nested-fs.txt'), content: 'nope' })
        expect(denyFsNested.isError).toBe(true)
        await expect(readFile(join(wsNested, 'escape-nested-fs.txt'), 'utf8')).rejects.toThrow()

        const denyBashNested = await runTool('bash', {
          command: `printf escape > "${join(wsNested, 'escape-nested-bash.txt')}"`,
          description: 'attempt OS write into nested registered workspace',
        })
        expect(JSON.stringify(denyBashNested.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
        await expect(readFile(join(wsNested, 'escape-nested-bash.txt'), 'utf8')).rejects.toThrow()

        // 4. Registering workspace C live under /private/tmp IMMEDIATELY blocks writes into wsC on the next call!
        await ctx.workspaceRegistry.create(wsC, 'Live Added Tmp Workspace C')
        const denyFsC = await runTool('write', { file_path: join(wsC, 'escape-c-fs.txt'), content: 'nope' })
        expect(denyFsC.isError).toBe(true)
        await expect(readFile(join(wsC, 'escape-c-fs.txt'), 'utf8')).rejects.toThrow()

        const denyBashC = await runTool('bash', {
          command: `printf escape > "${join(wsC, 'escape-c-bash.txt')}"`,
          description: 'attempt OS write into newly registered /tmp workspace C',
        })
        expect(JSON.stringify(denyBashC.content)).toMatch(/sandbox|Operation not permitted|Read-only|denied/i)
        await expect(readFile(join(wsC, 'escape-c-bash.txt'), 'utf8')).rejects.toThrow()

        // 5. After expiry, even writes inside wsA fail closed again.
        nowRef.value += 31_000
        const expiredFs = await runTool('write', { file_path: join(wsA, 'expired.txt'), content: 'nope' })
        expect(expiredFs.isError).toBe(true)
      } finally {
        await handleA.dispose()
      }
    } finally {
      await rm(tmpBase, { recursive: true, force: true })
    }
  })

  it('enforces crash-consistent grant issuance/revocation across full Agent reopen, ToolFs writes, partial writes, retry, and delegation', async () => {
    const wsA = join(tempRoot, 'agent-crash-a')
    const wsB = join(tempRoot, 'agent-crash-b')
    const dshHome = join(tempRoot, 'agent-crash-home')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const nowRef = { value: 1_700_000_000_000 }
    const boot1 = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
    const parentId = SessionId('agent-crash-parent')
    const parent1 = await boot1.ctx.agentLoop.create(
      parentId,
      { provider: 'mock', model: 'mock' },
      { cwd: wsA },
    )
    await boot1.regA.attachSession(parent1.session.id)

    // Unrelated valid workspace grant on wsB and valid command grant on parent1 stay intact across failed filesystem writes.
    const priorWsBGrant = await boot1.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: boot1.regB.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })
    await boot1.ctx.sessionPersistence.flush()
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Boot 2: parentId is cold on disk. Inject JSONL flush AND close failures for filesystem task grant.
    for (const stage of ['flush', 'close'] as const) {
      const bootFail = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
      const origOpen = bootFail.ctx.sessionPersistence.open.bind(bootFail.ctx.sessionPersistence)
      let tripped = false
      bootFail.ctx.sessionPersistence.open = async (sid, access, opts) => {
        const handle = await origOpen(sid, access, opts)
        if (sid === parentId && access === 'write' && !tripped) {
          const orig = handle[stage].bind(handle)
          const patched = async (...args: unknown[]) => {
            if (!tripped) {
              tripped = true
              if (stage === 'close') await (orig as (...a: unknown[]) => Promise<void>)(...args)
              throw new Error(`agent cold ${stage} fail`)
            }
            return (orig as (...a: unknown[]) => Promise<void>)(...args)
          }
          Object.assign(handle, { [stage]: patched })
        }
        return handle
      }
      await expect(bootFail.ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        workspaceId: bootFail.regA.id,
        sessionId: parentId,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 300_000,
      })).rejects.toThrow(`agent cold ${stage} fail`)
      expect(bootFail.ctx.permissionPresets.listScopedPermissions({ workspaceId: bootFail.regA.id })).toEqual([])
      expect(bootFail.ctx.permissionPresets.listScopedPermissions({ workspaceId: bootFail.regB.id }).map(g => g.grantId))
        .toEqual([priorWsBGrant.grantId])
      await bootFail.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(bootFail.ctx), 1)

      // Full Agent reopen after failed flush/close MUST deny real ToolFs writes on disk!
      const bootReopen = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
      const reopened = await bootReopen.ctx.agents.resume({
        resumeSessionId: parentId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      try {
        expect(bootReopen.ctx.sandboxPolicy.resolve({ session: reopened.agent.session, capability: 'filesystem' }).mode)
          .toBe('read-only')
        const deniedWrite = await bootReopen.ctx.tools.execute({
          callId: ToolCallId(`denied-${stage}`),
          name: 'write',
          arguments: { file_path: join(wsA, `must-not-exist-${stage}.txt`), content: 'nope' },
          agent: reopened.agent,
          signal: new AbortController().signal,
        })
        expect(deniedWrite.isError).toBe(true)
        await expect(readFile(join(wsA, `must-not-exist-${stage}.txt`), 'utf8')).rejects.toThrow()
      } finally {
        await reopened.dispose()
      }
      await bootReopen.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(bootReopen.ctx), 1)
    }

    // Boot 3: Retry cold task grant cleanly, reopen Agent, delegate child, verify real write succeeds for both,
    // fail SQLite revocation (still discoverable), then retry revocation and verify both parent and child are denied on reopen!
    const bootRetry = await bootRuntime({
      wsA,
      wsB,
      dshHome,
      nowRef,
      script: [
        toolCallResponse('call-del-ok', 'write', { file_path: join(wsA, 'delegated-ok.txt'), content: 'delegated ok' }),
        textResponse('done'),
      ],
    })
    const committedGrant = await bootRetry.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: bootRetry.regA.id,
      sessionId: parentId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })
    const reopenedParent = await bootRetry.ctx.agents.resume({
      resumeSessionId: parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    let childId: SessionId
    try {
      const parentWriteOk = await bootRetry.ctx.tools.execute({
        callId: ToolCallId('parent-retry-ok'),
        name: 'write',
        arguments: { file_path: join(wsA, 'parent-retry-ok.txt'), content: 'parent ok' },
        agent: reopenedParent.agent,
        signal: new AbortController().signal,
      })
      expect(parentWriteOk.isError, JSON.stringify(parentWriteOk.content)).toBe(false)
      expect(await readFile(join(wsA, 'parent-retry-ok.txt'), 'utf8')).toBe('parent ok')

      const childRun = await startInProcessRun({
        label: 'delegated-after-retry',
        prompt: [{ type: 'text', text: 'write delegated file' }],
        parent: reopenedParent.agent,
        signal: new AbortController().signal,
        descriptor: snapshotSubagentDescriptor({
          mode: 'one-shot',
          provider: 'spawn',
          label: 'delegated-after-retry',
        }),
      }, {})
      try {
        await childRun.result
        expect(await readFile(join(wsA, 'delegated-ok.txt'), 'utf8')).toBe('delegated ok')
        childId = (childRun.localAgent as Agent).session.id
      } finally {
        await childRun.dispose()
      }
    } finally {
      await reopenedParent.dispose()
    }

    // Block SQLite revocations temporarily -> failed revoke leaves grant visible so user can retry cleanly!
    const db = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      db.exec("CREATE TRIGGER test_block_rev BEFORE INSERT ON u_permission_scoped_grants_revocations BEGIN SELECT RAISE(ABORT, 'rev quota'); END")
    } finally {
      db.close()
    }
    await expect(bootRetry.ctx.permissionPresets.revokeScopedPermission(committedGrant.grantId)).rejects.toThrow(/rev quota/)
    expect(bootRetry.ctx.permissionPresets.listScopedPermissions({ workspaceId: bootRetry.regA.id }).map(g => g.grantId))
      .toEqual([committedGrant.grantId])

    const dbUnblock = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbUnblock.exec('DROP TRIGGER test_block_rev')
    } finally {
      dbUnblock.close()
    }
    await bootRetry.ctx.permissionPresets.revokeScopedPermission(committedGrant.grantId)
    await bootRetry.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(bootRetry.ctx), 1)

    // Cold full Agent reopen of both parent and child after durable revocation denies disk writes for both!
    const bootFinal = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
    const finalParent = await bootFinal.ctx.agents.resume({
      resumeSessionId: parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const finalChild = await bootFinal.ctx.agents.resume({
      resumeSessionId: childId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      const denyP = await bootFinal.ctx.tools.execute({
        callId: ToolCallId('final-deny-p'),
        name: 'write',
        arguments: { file_path: join(wsA, 'final-p.txt'), content: 'nope' },
        agent: finalParent.agent,
        signal: new AbortController().signal,
      })
      const denyC = await bootFinal.ctx.tools.execute({
        callId: ToolCallId('final-deny-c'),
        name: 'write',
        arguments: { file_path: join(wsA, 'final-c.txt'), content: 'nope' },
        agent: finalChild.agent,
        signal: new AbortController().signal,
      })
      expect(denyP.isError).toBe(true)
      expect(denyC.isError).toBe(true)
      expect(bootFinal.ctx.permissionPresets.listScopedPermissions({ workspaceId: bootFinal.regB.id }).map(g => g.grantId))
        .toEqual([priorWsBGrant.grantId])
    } finally {
      await finalParent.dispose()
      await finalChild.dispose()
    }
  })

  it('flushes live-task grants durably before acknowledgement so abrupt termination preserves both visibility and write authorization on reopen', async () => {
    const wsA = join(tempRoot, 'abrupt-live-a')
    const wsB = join(tempRoot, 'abrupt-live-b')
    const dshHome = join(tempRoot, 'abrupt-live-home')
    const crashedHomeCopy = join(tempRoot, 'abrupt-live-crash-copy')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const nowRef = { value: 1_700_000_000_000 }
    const boot1 = await bootRuntime({ wsA, wsB, dshHome, nowRef, script: [] })
    const liveId = SessionId('abrupt-live-task')
    const liveAgent = await boot1.ctx.agentLoop.create(
      liveId,
      { provider: 'mock', model: 'mock' },
      { cwd: wsA },
    )
    await boot1.regA.attachSession(liveAgent.session.id)

    // Issue a LIVE task grant; do NOT call sessionPersistence.flush() or dispose boot1 first!
    const liveGrant = await boot1.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: boot1.regA.id,
      sessionId: liveId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })

    // Immediately snapshot disk state BEFORE boot1 flushes on teardown — simulating SIGKILL
    // right after RPC acknowledgement (Codex abrupt-interruption finding).
    await cp(dshHome, crashedHomeCopy, { recursive: true })
    // Release stale lock file in the copied crash directory (as OS releases flock on SIGKILL).
    await rm(join(crashedHomeCopy, 'sessions'), { recursive: true, force: true })
    await cp(join(dshHome, 'sessions'), join(crashedHomeCopy, 'sessions'), {
      recursive: true,
      filter: src => !src.endsWith('.lock'),
    })

    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Boot a brand-new runtime from the exact pre-teardown crashed snapshot!
    const bootRecovered = await bootRuntime({ wsA, wsB, dshHome: crashedHomeCopy, nowRef, script: [] })
    expect(bootRecovered.ctx.permissionPresets.listScopedPermissions({ workspaceId: bootRecovered.regA.id }).map(g => g.grantId))
      .toEqual([liveGrant.grantId])
    const reopened = await bootRecovered.ctx.agents.resume({
      resumeSessionId: liveId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      expect(bootRecovered.ctx.sandboxPolicy.resolve({ session: reopened.agent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      const writeAfterCrash = await bootRecovered.ctx.tools.execute({
        callId: ToolCallId('abrupt-live-write'),
        name: 'write',
        arguments: { file_path: join(wsA, 'restart_live.txt'), content: 'survived abrupt kill' },
        agent: reopened.agent,
        signal: new AbortController().signal,
      })
      expect(writeAfterCrash.isError, JSON.stringify(writeAfterCrash.content)).toBe(false)
      expect(await readFile(join(wsA, 'restart_live.txt'), 'utf8')).toBe('survived abrupt kill')
    } finally {
      await reopened.dispose()
    }
  })

  it('opens permission_scoped_grants under concurrent Cordis Loader startup, persists cold grants without sleep, and blocks revoked cold task grants', async () => {
    const loaderHome = join(tempRoot, 'loader-home')
    const loaderWs = join(tempRoot, 'loader-ws')
    await mkdir(loaderHome, { recursive: true })
    await mkdir(loaderWs, { recursive: true })

    const bootLoader = async () => {
      const ctx = new Context()
      contexts.push(ctx)
      ctx.provide('shell', { sandboxMode: 'read-only' } as never)
      ctx.provide('fs', { sandboxMode: 'read-only' } as never)
      ctx.provide('sandbox', {
        confine: async (argv: readonly string[]) => ({
          argv: [...argv],
          enforcement: 'full' as const,
          denialSignatures: [],
          runnerFailureRules: [],
        }),
      } as never)
      await ctx.plugin(Loader)
      ctx.loader.builtins['dsh-sessions'] = SessionStore
      ctx.loader.builtins['dsh-session-persistence'] = JsonlSessionPersistence
      ctx.loader.builtins['dsh-projections'] = SessionProjectionRegistry
      ctx.loader.builtins['dsh-system-prompt'] = SystemPromptService
      ctx.loader.builtins['dsh-storage'] = Storage
      ctx.loader.builtins['dsh-storage-sqlite'] = StorageSqlite
      ctx.loader.builtins['dsh-storage-domain'] = StorageDomain
      ctx.loader.builtins['dsh-workspace'] = WorkspaceRegistry
      ctx.loader.builtins['dsh-approval'] = ApprovalService
      ctx.loader.builtins['dsh-sandbox-policy'] = SandboxPolicyService
      ctx.loader.builtins['dsh-permission'] = PermissionPresetService
      ctx.loader.builtins['dsh-desktop-project-workspace'] = DesktopProjectWorkspaceProvider

      await ctx.loader.root.update([
        { id: 'sessions', name: 'cordis:dsh-sessions' },
        { id: 'session-persistence', name: 'cordis:dsh-session-persistence', config: { root: join(loaderHome, 'sessions') } },
        { id: 'projections', name: 'cordis:dsh-projections' },
        { id: 'system-prompt', name: 'cordis:dsh-system-prompt' },
        { id: 'storage', name: 'cordis:dsh-storage' },
        { id: 'storage-sqlite', name: 'cordis:dsh-storage-sqlite', config: { path: join(loaderHome, 'storage.sqlite') } },
        { id: 'storage-domain', name: 'cordis:dsh-storage-domain', config: { backend: 'sqlite', routes: {} } },
        { id: 'workspace', name: 'cordis:dsh-workspace' },
        { id: 'approval', name: 'cordis:dsh-approval', config: { policy: 'ask' } },
        { id: 'sandbox-policy', name: 'cordis:dsh-sandbox-policy', config: { mode: 'read-only', workspaceRoot: loaderWs } },
        {
          id: 'permission',
          name: 'cordis:dsh-permission',
          config: {
            presets: {
              'read-only': { sandbox: 'read-only', approval: 'ask' },
              'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
            },
            defaultPreset: 'read-only',
          },
        },
        {
          id: 'desktop-project-workspace',
          name: 'cordis:dsh-desktop-project-workspace',
          config: { projectsRoot: join(loaderHome, 'projects') },
        },
      ])
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error('Loader services failed to initialize')) }, 15_000)
        ctx.inject(
          ['workspaceRegistry', 'permissionPresets', 'storageDomain', 'desktopProjectWorkspace', 'sandboxPolicy', 'sessionPersistence'],
          () => {
            clearTimeout(timer)
            resolve()
          },
        )
      })
      return ctx
    }

    const b1 = await bootLoader()
    const ws = await b1.workspaceRegistry.create(loaderWs, 'Loader Project')
    const coldSess = b1.sessions.prepare(SessionId('loader-cold-1'), { meta: { cwd: loaderWs } })
    const handle = await b1.sessionPersistence.create(coldSess.header)
    await handle.flush()
    await handle.close()
    await ws.attachSession(coldSess.id)

    const wsGrant = await b1.desktopProjectWorkspace.grantScopedPermission({
      scope: 'workspace',
      workspaceId: ws.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 600_000,
    })
    const taskGrant = await b1.desktopProjectWorkspace.grantScopedPermission({
      scope: 'task',
      workspaceId: ws.id,
      sessionId: coldSess.id,
      mode: 'workspace-write',
      capabilities: ['command'],
      ttlMs: 600_000,
    })
    await b1.desktopProjectWorkspace.revokeScopedPermission({ grantId: taskGrant.grantId })
    expect(b1.storageDomain.get('permission_scoped_grants')).toBeDefined()
    expect((await b1.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })).activeGrants.map(g => g.grantId))
      .toEqual([wsGrant.grantId])

    await b1.fiber.dispose()
    contexts.splice(contexts.indexOf(b1), 1)

    // Boot 2: call getOverview IMMEDIATELY without any sleep!
    const b2 = await bootLoader()
    const ov2 = await b2.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(b2.storageDomain.get('permission_scoped_grants')).toBeDefined()
    expect(ov2.activeGrants.map(g => g.grantId)).toEqual([wsGrant.grantId])

    const readHandle = await b2.sessionPersistence.open(coldSess.id, 'read')
    const { events } = await readHandle.read(0)
    await readHandle.close()
    const resumed = b2.sessions.create(coldSess.id, { meta: { cwd: loaderWs }, seed: events })
    expect(b2.sandboxPolicy.boundWorkspaceOf(resumed)).toBe(ws.id)
    const unboundDir = join(tempRoot, 'loader-unregistered-ws')
    await mkdir(unboundDir, { recursive: true })
    const unboundSess = b2.sessions.create(SessionId('loader-unbound-1'), { meta: { cwd: unboundDir } })
    expect(b2.sandboxPolicy.boundWorkspaceOf(unboundSess)).toBeUndefined()
    expect(b2.sandboxPolicy.resolve({ session: resumed, capability: 'command' }).mode).toBe('read-only')
    expect(b2.sandboxPolicy.resolve({ session: resumed, capability: 'filesystem' }).mode).toBe('workspace-write')
  })

  it.each([
    { label: 'fs-then-cmd', first: 'filesystem' as const, second: 'command' as const, revokeIdx: 1 },
    { label: 'cmd-then-fs', first: 'command' as const, second: 'filesystem' as const, revokeIdx: 0 },
    { label: 'same-fs', first: 'filesystem' as const, second: 'filesystem' as const, revokeIdx: 1 },
  ])('keeps concurrent live task grants listed, effective, inherited by delegated subagents, and intact across full Agent reopen and partial revoke ($label)', async ({ first, second, revokeIdx }) => {
    const wsA = join(tempRoot, `conc-rt-a-${first}-${second}`)
    const wsB = join(tempRoot, `conc-rt-b-${first}-${second}`)
    const dshHome = join(tempRoot, `conc-rt-home-${first}-${second}`)
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const boot1 = await bootRuntime({ wsA, wsB, dshHome, script: [] })
    await boot1.ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
    const taskId = SessionId(`conc-rt-task-${first}-${second}`)
    const agent = await boot1.ctx.agentLoop.create(taskId, { provider: 'mock', model: 'mock' }, { cwd: wsA })
    await boot1.regA.attachSession(taskId)
    const workspaceId = boot1.regA.id

    const issue = (cap: 'filesystem' | 'command') =>
      boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId,
        sessionId: taskId,
        mode: 'workspace-write',
        capabilities: [cap],
        ttlMs: 300_000,
      })

    const issued = await Promise.all([issue(first), issue(second)])
    const expectedIds = issued.map(g => g.grantId).sort()
    const keptGrant = issued[1 - revokeIdx] as (typeof issued)[number]
    const removedGrant = issued[revokeIdx] as (typeof issued)[number]

    const verifyAgentWrite = async (
      c: Context,
      subject: Agent,
      phase: string,
      expectedActiveIds: readonly string[],
    ) => {
      const overview = await c.desktopProjectWorkspace.getOverview({ workspaceId })
      const listed = overview.activeGrants.filter(g => g.sessionId === taskId).map(g => g.grantId).sort()
      const active = c.sandboxPolicy.activeScopedGrants(subject.session).map(g => g.grantId).sort()
      expect(listed).toEqual([...expectedActiveIds].sort())
      expect(active).toEqual([...expectedActiveIds].sort())
      expect(c.sandboxPolicy.resolve({ session: subject.session, capability: 'filesystem' }).mode).toBe('workspace-write')
      const outPath = join(wsA, `${phase}-proof.txt`)
      const writeRes = await c.tools.execute({
        callId: ToolCallId(`write-${phase}`),
        name: 'write',
        arguments: { file_path: outPath, content: `ok-${phase}` },
        agent: subject,
        signal: new AbortController().signal,
      })
      expect(writeRes.isError, JSON.stringify(writeRes.content)).toBe(false)
      expect(await readFile(outPath, 'utf8')).toBe(`ok-${phase}`)
    }

    // 1. Live active Agent sees both grants listed and effective; delegated child inherits BOTH!
    await verifyAgentWrite(boot1.ctx, agent, 'live', expectedIds)
    if (first !== second) {
      expect(boot1.ctx.sandboxPolicy.resolve({ session: agent.session, capability: 'command' }).mode).toBe('workspace-write')
    }
    const childRun = await startInProcessRun({
      label: 'conc-delegated-child',
      prompt: [{ type: 'text', text: 'noop' }],
      parent: agent,
      signal: new AbortController().signal,
      descriptor: snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: 'spawn',
        label: 'conc-delegated-child',
      }),
    }, {})
    try {
      const childAgent = childRun.localAgent as Agent
      expect(boot1.ctx.sandboxPolicy.activeScopedGrants(childAgent.session).map(g => g.grantId).sort())
        .toEqual(expectedIds)
      // Concurrent direct post-spawn grant attempt on delegated child is rejected without disturbing parent grants.
      await expect(boot1.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId,
        sessionId: childAgent.session.id,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 60_000,
      })).rejects.toThrow(/delegated subagent/)
      expect(boot1.ctx.sandboxPolicy.activeScopedGrants(agent.session).map(g => g.grantId).sort()).toEqual(expectedIds)
    } finally {
      await childRun.dispose()
    }

    // 2. Full disposal + cold AgentLoop resume preserves both grants listed and effective.
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    const boot2 = await bootRuntime({ wsA, wsB, dshHome, script: [] })
    await boot2.ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
    const reopened = await boot2.ctx.agents.resume({
      resumeSessionId: taskId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      await verifyAgentWrite(boot2.ctx, reopened.agent, 'reopened', expectedIds)
      // 3. Revoking one grant keeps the remaining filesystem grant listed and effective!
      await boot2.ctx.desktopProjectWorkspace.revokeScopedPermission({ grantId: removedGrant.grantId })
      await verifyAgentWrite(boot2.ctx, reopened.agent, 'after-revoke', [keptGrant.grantId])
      if (first !== second) {
        expect(boot2.ctx.sandboxPolicy.resolve({ session: reopened.agent.session, capability: 'command' }).mode).toBe('read-only')
      }
    } finally {
      await reopened.dispose()
    }
  })

  it('serializes concurrent cold task grants on a closed Agent and preserves both grants on full Agent reopen', async () => {
    const wsA = join(tempRoot, 'conc-cold-rt-a')
    const wsB = join(tempRoot, 'conc-cold-rt-b')
    const dshHome = join(tempRoot, 'conc-cold-rt-home')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    const boot1 = await bootRuntime({ wsA, wsB, dshHome, script: [] })
    await boot1.ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
    const taskId = SessionId('conc-cold-rt-task')
    await boot1.ctx.agentLoop.create(taskId, { provider: 'mock', model: 'mock' }, { cwd: wsA })
    await boot1.regA.attachSession(taskId)
    const workspaceId = boot1.regA.id
    await boot1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(boot1.ctx), 1)

    // Boot 2: Agent is closed (not active); issue concurrent filesystem + command grants against saved session.
    const boot2 = await bootRuntime({ wsA, wsB, dshHome, script: [] })
    await boot2.ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
    const [gCmd, gFs] = await Promise.all([
      boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId,
        sessionId: taskId,
        mode: 'workspace-write',
        capabilities: ['command'],
        ttlMs: 300_000,
      }),
      boot2.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId,
        sessionId: taskId,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 300_000,
      }),
    ])
    const expectedIds = [gCmd.grantId, gFs.grantId].sort()
    const reopened = await boot2.ctx.agents.resume({
      resumeSessionId: taskId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    try {
      expect(boot2.ctx.sandboxPolicy.activeScopedGrants(reopened.agent.session).map(g => g.grantId).sort())
        .toEqual(expectedIds)
      expect(boot2.ctx.sandboxPolicy.resolve({ session: reopened.agent.session, capability: 'filesystem' }).mode).toBe('workspace-write')
      expect(boot2.ctx.sandboxPolicy.resolve({ session: reopened.agent.session, capability: 'command' }).mode).toBe('workspace-write')
      const outPath = join(wsA, 'cold-concurrent-proof.txt')
      const writeRes = await boot2.ctx.tools.execute({
        callId: ToolCallId('cold-conc-write'),
        name: 'write',
        arguments: { file_path: outPath, content: 'cold-ok' },
        agent: reopened.agent,
        signal: new AbortController().signal,
      })
      expect(writeRes.isError, JSON.stringify(writeRes.content)).toBe(false)
      expect(await readFile(outPath, 'utf8')).toBe('cold-ok')
    } finally {
      await reopened.dispose()
    }
  })

  it('coordinates overlapping cold task grants with real SessionController resume and submitComposer in both orders', async () => {
    const wsA = join(tempRoot, 'coord-real-a')
    const wsB = join(tempRoot, 'coord-real-b')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })

    async function bootWithController(dshHome: string) {
      const booted = await bootRuntime({
        wsA,
        wsB,
        dshHome,
        script: Array.from({ length: 10 }, () => () => textResponse('Ack.')),
      })
      const { ctx } = booted
      await ctx.plugin(Loader)
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock' })
      await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
      await ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
      await ctx.plugin(TypertRegistry)
      class LocalQuery extends SessionQueryEngine {
        override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
        override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
      }
      new LocalQuery(ctx)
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
      await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
      return booted
    }

    for (const order of ['cold-resume', 'resume-cold', 'cold-send', 'send-cold', 'cold-adopt', 'adopt-cold'] as const) {
      const home = join(tempRoot, `coord-home-${order}`)
      const first = await bootWithController(home)
      const created = await first.ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: first.regA.id,
        prompt: 'Seed session',
      })
      const firstAgent = first.ctx.agents.get(created.sessionId)
      if (firstAgent && firstAgent.status !== 'idle') {
        await new Promise<void>((resolve) => {
          const stop = first.ctx.on('agent/status', ({ agent: a, status }) => {
            if (a.id === firstAgent.id && status === 'idle') { stop(); resolve() }
          })
        })
      }
      const workspaceId = first.regA.id
      const sessionId = created.sessionId
      await first.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(first.ctx), 1)

      const second = await bootWithController(home)
      const runGrant = () => second.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId,
        sessionId,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 300_000,
      })
      const runOther = () => {
        if (order.includes('resume')) return second.ctx.sessionController.resolveAgent(sessionId)
        if (order.includes('adopt')) return second.ctx.sessionController.create({ sessionId, workspaceId })
        return second.ctx.desktopProjectWorkspace.submitComposer({
          workspaceId,
          sessionId,
          prompt: `Overlap ${order}`,
        })
      }

      const [firstRes, secondRes] = order.startsWith('cold-')
        ? await Promise.all([runGrant(), runOther()])
        : await Promise.all([runOther(), runGrant()])

      const grant = (order.startsWith('cold-') ? firstRes : secondRes) as { grantId: string }
      const other = order.startsWith('cold-') ? secondRes : firstRes
      expect('error' in (other as Record<string, unknown>)).toBe(false)

      const live = second.ctx.agents.get(sessionId)
      expect(live).toBeDefined()
      if (live && live.status !== 'idle') {
        await new Promise<void>((resolve) => {
          const stop = second.ctx.on('agent/status', ({ agent: a, status }) => {
            if (a.id === live.id && status === 'idle') { stop(); resolve() }
          })
        })
      }
      expect(second.ctx.sandboxPolicy.activeScopedGrants(live!.session).map(g => g.grantId))
        .toContain(grant.grantId)
      expect(second.ctx.sandboxPolicy.resolve({ session: live!.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      await second.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(second.ctx), 1)
    }
  })

  it('enforces active workspace membership across detach/archive/reattach for delegated children vs independent user forks, Plan tools, and non-project deployments', async () => {
    const wsA = join(tempRoot, 'member-a')
    const wsB = join(tempRoot, 'member-b')
    const dshHomeProject = join(tempRoot, 'member-home-project')
    const dshHomePlain = join(tempRoot, 'member-home-plain')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    await mkdir(dshHomeProject, { recursive: true })
    await mkdir(dshHomePlain, { recursive: true })
    const nowRef = { value: 1_750_000_000_000 }

    // Part 1: Non-project deployment profile (WorkspaceRegistry + SessionController + SandboxPolicy + PermissionPresets,
    // WITHOUT DesktopProjectWorkspaceProvider).
    const bootPlain = async () => {
      const ctx = new Context()
      contexts.push(ctx)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqlite, { path: join(dshHomePlain, 'storage.sqlite') })
      await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHomePlain, 'sessions') })
      await ctx.plugin(WorkspaceRegistry)
      await ctx.plugin(ApprovalService, { policy: 'never' })
      await ctx.plugin(WorkingDirectory)
      await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsA })
      await ctx.plugin(SandboxedFileSystem, { cwd: wsA })
      await ctx.plugin(LocalSubprocessProvider)
      await ctx.plugin(LocalSandboxProvider)
      await ctx.plugin(ShellEnvService)
      await ctx.plugin(SandboxBashExecutor)
      await ctx.plugin(ToolFs)
      await ctx.plugin(PermissionPresetService, {
        defaultPreset: 'read-only',
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'never' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      })
      await ctx.plugin(Loader)
      await ctx.plugin(TypertRegistry)
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
      await ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
      const adapter = new MockAdapter([() => textResponse('plain ok')])
      adapter.listModels = async () => [{ provider: 'mock', id: 'mock', name: 'Mock' }]
      ctx.llm.registerAdapter(['mock'], adapter)
      class PlainQuery extends SessionQueryEngine {
        override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
        override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
      }
      new PlainQuery(ctx)
      ctx.provide('attachments', {
        admitPromptContent: async (content: unknown) => content,
        imageLimits: { maxImageBytes: 1_048_576, maxImagesPerMessage: 4, maxMessageImageBytes: 4_194_304, maxImagePixels: 4_000_000, maxImageDimension: 4096, mediaTypes: ['image/png'] },
      } as never)
      ctx.provide('fileUploads', {
        registerAgentResolver: () => () => {},
        resolve: () => undefined,
        bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
        retirePrompt: () => {},
      } as never)
      await ctx.plugin(SessionController, { nativeOpen: false })
      ctx.sandboxPolicy.setClock(() => nowRef.value)
      ctx.permissionPresets.setClock(() => nowRef.value)
      return ctx
    }

    const plain1 = await bootPlain()
    const preWsPlain = await plain1.sessionController.create({ cwd: wsA })
    await plain1.sessions.flush(plain1.sessions.get(preWsPlain.sessionId)!)
    const plainWs = await plain1.workspaceRegistry.create(wsA, 'Plain Workspace')
    const normalPlain = await plain1.sessionController.create({ workspaceId: plainWs.id })
    await plain1.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      workspaceId: plainWs.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })

    // Normal workspace session gets first-use write permission; pre-workspace dir-only session stays read-only & rejects task grant!
    expect(plain1.sandboxPolicy.resolve({ session: plain1.sessions.get(normalPlain.sessionId)!, capability: 'filesystem' }).mode)
      .toBe('workspace-write')
    expect(plain1.sandboxPolicy.resolve({ session: plain1.sessions.get(preWsPlain.sessionId)!, capability: 'filesystem' }).mode)
      .toBe('read-only')
    await expect(plain1.permissionPresets.grantScopedPermission({
      scope: 'task',
      workspaceId: plainWs.id,
      sessionId: preWsPlain.sessionId,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })).rejects.toThrow(/not an active member/i)

    // Detach revokes immediately (live + cold restart); reattach restores.
    await plainWs.detachSession(normalPlain.sessionId)
    expect(plain1.sandboxPolicy.resolve({ session: plain1.sessions.get(normalPlain.sessionId)!, capability: 'filesystem' }).mode)
      .toBe('read-only')
    await plain1.fiber.dispose()
    contexts.splice(contexts.indexOf(plain1), 1)

    const plain2 = await bootPlain()
    const resumedPlain = await plain2.sessionController.resolveAgent(normalPlain.sessionId)
    expect('agent' in resumedPlain).toBe(true)
    if (!('agent' in resumedPlain)) throw new Error('expected resumed agent')
    expect(plain2.sandboxPolicy.resolve({ session: resumedPlain.agent.session, capability: 'filesystem' }).mode)
      .toBe('read-only')
    const plainWs2 = plain2.workspaceRegistry.get(plainWs.id)!
    await plainWs2.attachSession(normalPlain.sessionId)
    expect(plain2.sandboxPolicy.resolve({ session: resumedPlain.agent.session, capability: 'filesystem' }).mode)
      .toBe('workspace-write')
    await plain2.workspaceRegistry.archiveSession(normalPlain.sessionId)
    expect(plain2.sandboxPolicy.resolve({ session: resumedPlain.agent.session, capability: 'filesystem' }).mode)
      .toBe('read-only')
    await plain2.workspaceRegistry.unarchiveSession(normalPlain.sessionId)
    expect(plain2.sandboxPolicy.resolve({ session: resumedPlain.agent.session, capability: 'filesystem' }).mode)
      .toBe('workspace-write')
    await plain2.fiber.dispose()
    contexts.splice(contexts.indexOf(plain2), 1)

    // Part 2: Project workspace runtime with delegated child vs independent user fork + Plan tools.
    const proj = await bootRuntime({
      wsA,
      wsB,
      dshHome: dshHomeProject,
      nowRef,
      script: [
        () => textResponse('parent turn'),
        () => textResponse('child turn'),
      ],
    })
    await proj.ctx.plugin(Loader)
    await proj.ctx.plugin(TypertRegistry)
    await proj.ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock' })
    await proj.ctx.plugin(AgentPresetRegistry, { default: 'standard' })
    await proj.ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
    class ProjQuery extends SessionQueryEngine {
      override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
      override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
    }
    new ProjQuery(proj.ctx)
    proj.ctx.provide('attachments', {
      admitPromptContent: async (content: unknown) => content,
      imageLimits: { maxImageBytes: 1_048_576, maxImagesPerMessage: 4, maxMessageImageBytes: 4_194_304, maxImagePixels: 4_000_000, maxImageDimension: 4096, mediaTypes: ['image/png'] },
    } as never)
    proj.ctx.provide('fileUploads', {
      registerAgentResolver: () => () => {},
      resolve: () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
      retirePrompt: () => {},
    } as never)
    await proj.ctx.plugin(SessionController, { nativeOpen: false })
    await proj.ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHomeProject, 'projects') })

    await proj.ctx.desktopProjectWorkspace.createPlanCard({
      workspaceId: proj.regA.id,
      expectedRevision: 0,
      title: 'Ownership Card',
    })
    const parent = await proj.ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: proj.regA.id,
      prompt: 'Start parent',
    })
    const parentAgent = proj.ctx.agents.get(parent.sessionId)!
    if (parentAgent.status !== 'idle') {
      await new Promise<void>((resolve) => {
        const stop = proj.ctx.on('agent/status', ({ agent: a, status }) => {
          if (a.id === parentAgent.id && status === 'idle') { stop(); resolve() }
        })
      })
    }
    await proj.ctx.desktopProjectWorkspace.grantScopedPermission({
      scope: 'workspace',
      workspaceId: proj.regA.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 300_000,
    })

    // User fork (independent top-level session) AND delegated subagent (depends on active parent).
    const forked = await proj.ctx.sessionController.fork({ sessionId: parent.sessionId })
    const forkAgent = proj.ctx.agents.get(forked.sessionId)!
    const childRun = await startInProcessRun({
      label: 'delegated-ownership-child',
      prompt: [{ type: 'text', text: 'Inspect ownership' }],
      parent: parentAgent,
      signal: new AbortController().signal,
      descriptor: snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: 'spawn',
        label: 'delegated-ownership-child',
      }),
    }, {})
    try {
      await childRun.result
      const activeChildAgent = childRun.localAgent as Agent
      // Delegated child cannot be granted directly; both child and fork work while parent is active.
      await expect(proj.ctx.desktopProjectWorkspace.grantScopedPermission({
        scope: 'task',
        workspaceId: proj.regA.id,
        sessionId: activeChildAgent.session.id,
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        ttlMs: 300_000,
      })).rejects.toThrow(/delegated subagent/i)

      const queryPlan = (agent: Agent, id: string) => proj.ctx.tools.execute({
        callId: ToolCallId(id),
        name: 'project_plan_query',
        arguments: {},
        agent,
        signal: new AbortController().signal,
      })

      expect(proj.ctx.sandboxPolicy.resolve({ session: activeChildAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      expect((await queryPlan(activeChildAgent, 'plan-child-active')).isError).toBe(false)
      expect(proj.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      expect((await queryPlan(forkAgent, 'plan-fork-active')).isError).toBe(false)

      // Detaching parent IMMEDIATELY revokes delegated child permissions & Plan tools,
      // while the independent user fork retains full workspace permissions & Plan tools!
      await proj.regA.detachSession(parent.sessionId)
      expect(proj.ctx.sandboxPolicy.resolve({ session: parentAgent.session, capability: 'filesystem' }).mode)
        .toBe('read-only')
      expect(proj.ctx.sandboxPolicy.resolve({ session: activeChildAgent.session, capability: 'filesystem' }).mode)
        .toBe('read-only')
      expect((await queryPlan(parentAgent, 'plan-parent-detached')).isError).toBe(true)
      expect((await queryPlan(activeChildAgent, 'plan-child-detached')).isError).toBe(true)
      expect(proj.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      expect((await queryPlan(forkAgent, 'plan-fork-after-parent-detach')).isError).toBe(false)

      // Reattach parent -> parent & delegated child regain access; archive parent -> both lose access while fork keeps it!
      await proj.regA.attachSession(parent.sessionId)
      expect(proj.ctx.sandboxPolicy.resolve({ session: activeChildAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      expect((await queryPlan(activeChildAgent, 'plan-child-reattached')).isError).toBe(false)

      await proj.ctx.workspaceRegistry.archiveSession(parent.sessionId)
      expect(proj.ctx.sandboxPolicy.resolve({ session: activeChildAgent.session, capability: 'filesystem' }).mode)
        .toBe('read-only')
      expect((await queryPlan(activeChildAgent, 'plan-child-archived')).isError).toBe(true)
      expect(proj.ctx.sandboxPolicy.resolve({ session: forkAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
      expect((await queryPlan(forkAgent, 'plan-fork-after-parent-archive')).isError).toBe(false)

      await proj.ctx.workspaceRegistry.unarchiveSession(parent.sessionId)
      expect(proj.ctx.sandboxPolicy.resolve({ session: activeChildAgent.session, capability: 'filesystem' }).mode)
        .toBe('workspace-write')
    } finally {
      await childRun.dispose()
    }
  })
})

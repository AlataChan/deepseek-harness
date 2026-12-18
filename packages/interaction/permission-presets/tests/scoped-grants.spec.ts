/** Expiring task and workspace grants through PermissionPresetService with fail-closed confinement checks. */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, { type ScopedPermissionGrant } from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import PermissionPresetService from '../src/index.ts'

const wsId = (value: string): WorkspaceId => brandString<WorkspaceId>(value)

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

async function setup(options: {
  fsConfines?: boolean
  sandboxAvailable?: boolean
} = {}) {
  const wsADir = tempDir('pp-ws-a-')
  const wsBDir = tempDir('pp-ws-b-')
  const workspaces = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
    [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [] }],
    [wsId('ws-b'), { id: wsId('ws-b'), path: wsBDir, sessionIds: [] }],
  ])

  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.provide('shell', { sandboxMode: 'read-only' } as never)
  ctx.provide('fs', { sandboxMode: options.fsConfines === false ? undefined : 'read-only' } as never)
  if (options.sandboxAvailable !== false) {
    ctx.provide('sandbox', {
      confine: async (argv: readonly string[]) => ({
        argv: [...argv],
        enforcement: 'full' as const,
        denialSignatures: [],
        runnerFailureRules: [],
      }),
    } as never)
  } else {
    ctx.provide('sandbox', {
      confine: async () => {
        throw new SandboxUnavailableError('read-only', 'unsupported test host')
      },
    } as never)
  }
  ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
  ctx.provide('workspaceRegistry', {
    get: (id: WorkspaceId) => workspaces.get(id),
    list: () => [...workspaces.values()],
  } as never)

  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace write' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: 'Full access' },
    },
    defaultPreset: 'read-only',
  })
  cleanups.push(() => ctx.fiber.dispose())
  return { ctx, wsADir, wsBDir, workspaces }
}

describe('PermissionPresetService expiring scoped grants', () => {
  it('issues, enforces, revokes, and expires task and workspace grants with live workspace verification', async () => {
    const { ctx, wsADir, wsBDir, workspaces } = await setup()
    let now = 100_000
    ctx.sandboxPolicy.setClock(() => now)

    const sessionA1 = ctx.sessions.create(SessionId('a-1'), { meta: { cwd: wsADir } })
    const sessionA2 = ctx.sessions.create(SessionId('a-2'), { meta: { cwd: wsADir } })
    const sessionB1 = ctx.sessions.create(SessionId('b-1'), { meta: { cwd: wsBDir } })

    // Task grant binds only sessionA1 in ws-a.
    const taskGrant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem', 'command'],
      workspaceId: wsId('ws-a'),
      sessionId: sessionA1.id,
      ttlMs: 10_000,
    })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('workspace-write')
    // Unspecified capability MUST NOT inherit scoped grants!
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1 }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA2, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: sessionB1, capability: 'filesystem' }).mode).toBe('read-only')

    // Revoking immediately drops elevation.
    await ctx.permissionPresets.revokeScopedPermission(taskGrant.grantId)
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])

    // Workspace grant applies to all live sessions in ws-a, never ws-b.
    await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      ttlMs: 5_000,
    })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA2, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1 }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: sessionB1, capability: 'command' }).mode).toBe('read-only')

    // Removing ws-a and re-adding the same directory under a new WorkspaceId denies the old workspace grant.
    workspaces.delete(wsId('ws-a'))
    workspaces.set(wsId('ws-a-2'), { id: wsId('ws-a-2'), path: wsADir, sessionIds: [] })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])

    // Restore ws-a and verify expiry.
    workspaces.set(wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [] })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('workspace-write')
    now = 105_000
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
  })

  it('rejects danger-full-access, unsupported confinement, unknown workspaces, mismatched session cwd, and invalid ttl', async () => {
    const unconfinedFs = await setup({ fsConfines: false })
    const s1 = unconfinedFs.ctx.sessions.create(SessionId('s-fs'), { meta: { cwd: unconfinedFs.wsADir } })
    await expect(unconfinedFs.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: s1.id,
      ttlMs: 5_000,
    })).rejects.toThrow(SandboxUnavailableError)

    const brokenSandbox = await setup({ sandboxAvailable: false })
    const s2 = brokenSandbox.ctx.sessions.create(SessionId('s-cmd'), { meta: { cwd: brokenSandbox.wsADir } })
    await expect(brokenSandbox.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      sessionId: s2.id,
      ttlMs: 5_000,
    })).rejects.toThrow(SandboxUnavailableError)

    const valid = await setup()
    // Scoped grants must remain confined ("workspace-write" only); danger-full-access is rejected.
    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'danger-full-access' as ScopedPermissionGrant['mode'],
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 5_000,
    })).rejects.toThrow(/confined/)

    const sB = valid.ctx.sessions.create(SessionId('s-b'), { meta: { cwd: valid.wsBDir } })
    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sB.id,
      ttlMs: 5_000,
    })).rejects.toThrow(/does not belong to workspace/)
    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-missing'),
      ttlMs: 5_000,
    })).rejects.toThrow(/not registered/)
    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 0,
    })).rejects.toThrow(/positive finite/)
  })
})

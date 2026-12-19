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

    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: [],
      workspaceId: wsId('ws-a'),
      ttlMs: 5_000,
    })).rejects.toThrow(/at least one capability/)

    valid.workspaces.set(wsId('ws-dead-dir'), { id: wsId('ws-dead-dir'), path: join(valid.wsADir, 'missing-dir'), sessionIds: [] })
    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-dead-dir'),
      ttlMs: 5_000,
    })).rejects.toThrow(/directory is unavailable/)

    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 5_000,
    })).rejects.toThrow(/requires sessionId/)

    await expect(valid.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('not-live-session'),
      ttlMs: 5_000,
    })).rejects.toThrow(/is not live/)
  })

  it('handles multiple workspace grants, partial expiry/revocation, filtered listing, clock reset, and mid-init disposal', async () => {
    const { ctx, wsADir, wsBDir, workspaces } = await setup()
    let now = 200_000
    const restoreSandboxClock = ctx.sandboxPolicy.setClock(() => now)
    const restorePresetClock = ctx.permissionPresets.setClock(() => now)
    restorePresetClock()
    const resetDefaultClock = ctx.permissionPresets.setClock()
    resetDefaultClock()

    const sA = ctx.sessions.create(SessionId('multi-a'), { meta: { cwd: wsADir } })
    const sB = ctx.sessions.create(SessionId('multi-b'), { meta: { cwd: wsBDir } })
    const gShort = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 1_000,
    })
    const gLong = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      ttlMs: 10_000,
    })
    const gOtherWs = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-b'),
      ttlMs: 10_000,
    })
    const gTaskA = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sA.id,
      ttlMs: 10_000,
    })

    // Filtered listing exercises workspaceId mismatch and sessionId match/mismatch branches.
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-b') }).map(g => g.grantId)).toEqual([gOtherWs.grantId])
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: sB.id }).map(g => g.grantId)).not.toContain(gTaskA.grantId)
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: sA.id }).map(g => g.grantId)).toContain(gTaskA.grantId)

    // Revoking gShort leaves gLong intact on ws-a and leaves ws-b untouched.
    await ctx.permissionPresets.revokeScopedPermission(gShort.grantId)
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId)).toContain(gLong.grantId)

    // Issue another short grant, expire it while gLong remains -> prunes expired while keeping gLong.
    await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 500,
    })
    now += 600
    expect(ctx.sandboxPolicy.resolve({ session: sA, capability: 'command' }).mode).toBe('workspace-write')

    // Stale workspace path mismatch filters grant out on list.
    workspaces.set(wsId('ws-b'), { id: wsId('ws-b'), path: wsADir, sessionIds: [] })
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-b') })).toEqual([])
    restoreSandboxClock()

    // Standalone permissionPresets without sandboxPolicy uses its own clock and falls back safely when scopedGrants projection is absent.
    const ctxNoPolicy = new Context()
    await ctxNoPolicy.plugin(SessionStore)
    await ctxNoPolicy.plugin(SessionProjectionRegistry)
    ctxNoPolicy.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxNoPolicy.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxNoPolicy.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    await ctxNoPolicy.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' } },
      defaultPreset: 'read-only',
    })
    ctxNoPolicy.sessions.create(SessionId('no-policy-sess'), { meta: { cwd: wsADir } })
    const restoreNoPolicyClock = ctxNoPolicy.permissionPresets.setClock()
    expect(ctxNoPolicy.permissionPresets.listScopedPermissions()).toEqual([])
    restoreNoPolicyClock()
    await ctxNoPolicy.fiber.dispose()

    // Foreign task grant logged on another session is filtered out by listScopedPermissions({ sessionId }).
    const foreignSetup = await setup()
    const foreignOwner = foreignSetup.ctx.sessions.create(SessionId('foreign-owner'), { meta: { cwd: foreignSetup.wsADir } })
    const foreignOther = foreignSetup.ctx.sessions.create(SessionId('foreign-other'), { meta: { cwd: foreignSetup.wsADir } })
    const foreignGrant = await foreignSetup.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: foreignOwner.id,
      ttlMs: 10_000,
    })
    foreignOther.append('permission/scoped-grants', { grants: [foreignGrant], source: 'delegation' })
    expect(foreignSetup.ctx.permissionPresets.listScopedPermissions({ sessionId: foreignOther.id })).toEqual([])

    // Mid-init disposal + early session/created + pre-init current() guard.
    const ctxEarly = new Context()
    await ctxEarly.plugin(SessionStore)
    let resolveRegister: (() => void) | undefined
    ctxEarly.provide('sessionProjections', {
      register: () => new Promise<never>((resolve) => {
        resolveRegister = () => {
          resolve({
            stateOf: () => ({ sandbox: null, approval: null, lastPreset: null, seeded: false }),
            dispose: async () => {},
          } as never)
        }
      }),
      snapshot: () => ({ values: {} }),
    } as never)
    ctxEarly.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxEarly.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    const fiber = ctxEarly.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' } },
      defaultPreset: 'read-only',
    })
    await Promise.resolve()
    const earlySession = ctxEarly.sessions.create(SessionId('early-sess'), { meta: { cwd: wsADir } })
    expect(() => ctxEarly.permissionPresets.current(earlySession)).toThrow(/not registered/)
    const disposePromise = fiber.dispose()
    resolveRegister?.()
    await disposePromise
    await ctxEarly.fiber.dispose()
  })
})

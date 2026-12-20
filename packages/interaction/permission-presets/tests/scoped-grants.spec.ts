/** Expiring task and workspace grants through PermissionPresetService with fail-closed confinement checks. */

import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, {
  setScopedPermissionGrants,
  type ScopedPermissionGrant,
} from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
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

function provideMockWorkspaceRegistry(
  ctx: Context,
  wsMap: Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>,
  archivedSessionIds: SessionId[] = [],
): void {
  ctx.provide('workspaceRegistry', {
    get: (id: WorkspaceId) => wsMap.get(id),
    list: () => [...wsMap.values()],
    get archivedSessionIds() {
      return archivedSessionIds
    },
  } as never)
}

async function bootSqlitePresetContext(
  dshHome: string,
  wsADir: string,
  wsMap: Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>,
  now: number,
  archivedSessionIds: SessionId[] = [],
) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await ctx.plugin(SessionProjectionRegistry)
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
  ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
  provideMockWorkspaceRegistry(ctx, wsMap, archivedSessionIds)
  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
  ctx.sandboxPolicy.setClock(() => now)
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    },
    defaultPreset: 'read-only',
  })
  cleanups.push(() => ctx.fiber.dispose())
  return ctx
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
  const archivedSessionIds: SessionId[] = []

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
  provideMockWorkspaceRegistry(ctx, workspaces, archivedSessionIds)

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
  return { ctx, wsADir, wsBDir, workspaces, archivedSessionIds }
}

describe('PermissionPresetService expiring scoped grants', () => {
  it('issues, enforces, revokes, and expires task and workspace grants with live workspace verification', async () => {
    const { ctx, wsADir, wsBDir, workspaces } = await setup()
    let now = 100_000
    ctx.sandboxPolicy.setClock(() => now)

    const sessionA1 = ctx.sessions.create(SessionId('a-1'), { meta: { cwd: wsADir } })
    const sessionA2 = ctx.sessions.create(SessionId('a-2'), { meta: { cwd: wsADir } })
    const sessionB1 = ctx.sessions.create(SessionId('b-1'), { meta: { cwd: wsBDir } })
    workspaces.get(wsId('ws-a'))!.sessionIds.push(sessionA1.id, sessionA2.id)
    workspaces.get(wsId('ws-b'))!.sessionIds.push(sessionB1.id)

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
    workspaces.delete(wsId('ws-a-2'))
    workspaces.set(wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [sessionA1.id, sessionA2.id] })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('workspace-write')
    now = 105_000
    expect(ctx.sandboxPolicy.resolve({ session: sessionA1, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
  })

  it('rejects danger-full-access, unsupported confinement, unknown workspaces, mismatched session cwd, and invalid ttl', async () => {
    const unconfinedFs = await setup({ fsConfines: false })
    const s1 = unconfinedFs.ctx.sessions.create(SessionId('s-fs'), { meta: { cwd: unconfinedFs.wsADir } })
    unconfinedFs.workspaces.get(wsId('ws-a'))!.sessionIds.push(s1.id)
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
    brokenSandbox.workspaces.get(wsId('ws-a'))!.sessionIds.push(s2.id)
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
    workspaces.get(wsId('ws-a'))!.sessionIds.push(sA.id)
    workspaces.get(wsId('ws-b'))!.sessionIds.push(sB.id)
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
    provideMockWorkspaceRegistry(ctxNoPolicy, new Map([[wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('no-policy-sess')] }]]))
    expect(ctxNoPolicy.permissionPresets.listScopedPermissions()).toEqual([])
    restoreNoPolicyClock()
    await ctxNoPolicy.fiber.dispose()

    // Foreign task grant logged on another session is filtered out by listScopedPermissions({ sessionId }).
    const foreignSetup = await setup()
    const foreignOwner = foreignSetup.ctx.sessions.create(SessionId('foreign-owner'), { meta: { cwd: foreignSetup.wsADir } })
    const foreignOther = foreignSetup.ctx.sessions.create(SessionId('foreign-other'), { meta: { cwd: foreignSetup.wsADir } })
    foreignSetup.workspaces.get(wsId('ws-a'))!.sessionIds.push(foreignOwner.id, foreignOther.id)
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

  it('persists workspace and task grants across restart, supports cold task granting without activation, and honors pre-send revocations and guards', async () => {
    const dshHome = tempDir('pp-cold-home-')
    const wsADir = tempDir('pp-cold-ws-a-')
    const wsBDir = tempDir('pp-cold-ws-b-')
    let now = 500_000

    async function bootPersistent(
      wsMap: Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>,
      options: { readonly throwOpenError?: boolean; readonly becomeLiveDuringProbe?: SessionId } = {},
    ) {
      const ctx = new Context()
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
      await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
      await ctx.plugin(SessionProjectionRegistry)
      ctx.provide('shell', { sandboxMode: 'read-only' } as never)
      ctx.provide('fs', { sandboxMode: 'read-only' } as never)
      ctx.provide('sandbox', {
        confine: async (argv: readonly string[]) => {
          if (options.becomeLiveDuringProbe !== undefined && ctx.sessions.get(options.becomeLiveDuringProbe) === undefined) {
            ctx.sessions.create(options.becomeLiveDuringProbe, { meta: { cwd: wsADir } })
          }
          return {
            argv: [...argv],
            enforcement: 'full' as const,
            denialSignatures: [],
            runnerFailureRules: [],
          }
        },
      } as never)
      ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
      provideMockWorkspaceRegistry(ctx, wsMap)
      await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
      ctx.sandboxPolicy.setClock(() => now)
      await ctx.plugin(PermissionPresetService, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace write' },
        },
        defaultPreset: 'read-only',
      })
      if (options.throwOpenError) {
        const origOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
        ctx.sessionPersistence.open = async (id, access, opts) => {
          if (id === SessionId('boom-cold')) throw new Error('disk io boom')
          return origOpen(id, access, opts)
        }
      }
      cleanups.push(() => ctx.fiber.dispose())
      return ctx
    }

    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), {
        id: wsId('ws-a'),
        path: wsADir,
        sessionIds: [SessionId('cold-task-1'), SessionId('raced-live-sess'), SessionId('cold-malformed-bound')],
      }],
      [wsId('ws-b'), { id: wsId('ws-b'), path: wsBDir, sessionIds: [SessionId('other-ws-sess')] }],
    ])

    // Boot 1: persist sessions + issue workspace grant, live task grant, and an already-expired grant.
    const ctx1 = await bootPersistent(wsMap)
    const s1 = ctx1.sessions.create(SessionId('cold-task-1'), { meta: { cwd: wsADir } })
    const h1 = await ctx1.sessionPersistence.create(s1.header)
    await h1.flush()
    await h1.close()

    const sSub = ctx1.sessions.create(SessionId('cold-sub'), {
      meta: { cwd: wsADir, origin: 'subagent', parentSession: s1.id, delegationDepth: 1 },
    })
    const hSub = await ctx1.sessionPersistence.create(sSub.header)
    await hSub.flush()
    await hSub.close()

    const sWrongCwd = ctx1.sessions.create(SessionId('cold-wrong-cwd'), { meta: { cwd: wsBDir } })
    const hWrongCwd = await ctx1.sessionPersistence.create(sWrongCwd.header)
    await hWrongCwd.flush()
    await hWrongCwd.close()

    const sWrongMember = ctx1.sessions.create(SessionId('other-ws-sess'), { meta: { cwd: wsADir } })
    const hWrongMember = await ctx1.sessionPersistence.create(sWrongMember.header)
    await hWrongMember.flush()
    await hWrongMember.close()

    const sBoundOther = ctx1.sessions.create(SessionId('cold-bound-other'), { meta: { cwd: wsADir } })
    const hBoundOther = await ctx1.sessionPersistence.create(sBoundOther.header)
    await hBoundOther.append([{
      type: 'project/session-bound',
      seq: SessionSeq(0),
      time: now,
      data: {
        workspaceId: wsId('ws-b'),
        projectTitle: 'Other',
        bundleRevision: 1,
        instructions: '',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: true,
        boundAt: now,
      },
    } as never])
    await hBoundOther.flush()
    await hBoundOther.close()

    const wsGrant = await ctx1.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    const taskGrant = await ctx1.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      sessionId: s1.id,
      ttlMs: 60_000,
    })
    // Also persist the live taskGrant event to disk for s1 so Boot 2 cold-append sees prior logged grants too!
    const h1w = await ctx1.sessionPersistence.open(s1.id, 'write')
    const loggedOnS1 = s1.snapshotEvents().filter(e => e.type === 'permission/scoped-grants')
    await h1w.append(loggedOnS1.map((e, i) => ({ ...e, seq: SessionSeq(i) })))
    await h1w.flush()
    await h1w.close()

    // Also create a short grant that will already be expired when Boot 2 opens the domain.
    await ctx1.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      ttlMs: 1_000,
    })

    await ctx1.fiber.dispose()
    cleanups.pop()

    // Advance past the 1s short grant, still well within the 60s grants.
    now += 2_000

    // Boot 2: BEFORE any session is resumed or activated!
    const ctx2 = await bootPersistent(wsMap, { throwOpenError: true })
    expect(ctx2.sessions.list()).toEqual([])
    const listedBefore = ctx2.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })
    expect(listedBefore.map(g => g.grantId).sort()).toEqual([taskGrant.grantId, wsGrant.grantId].sort())

    // Cold task granting succeeds BEFORE resume and appends permission/scoped-grants durably!
    const coldAddedGrant = await ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: s1.id,
      ttlMs: 50_000,
    })
    expect(ctx2.sessions.list()).toEqual([])
    expect(ctx2.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toContain(coldAddedGrant.grantId)
    const verifyHandle = await ctx2.sessionPersistence.open(s1.id, 'read')
    const { events: coldEvents } = await verifyHandle.read(0)
    await verifyHandle.close()
    const lastGrantEv = [...coldEvents].reverse().find(e => e.type === 'permission/scoped-grants')
    expect(lastGrantEv?.type === 'permission/scoped-grants' && lastGrantEv.data.grants.some(g => g.grantId === coldAddedGrant.grantId)).toBe(true)

    // Cold guard rejections: missing session, non-NotFound error, subagent, wrong cwd, wrong membership, wrong project/session-bound!
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('nonexistent-cold'),
      ttlMs: 10_000,
    })).rejects.toThrow(/is not live/)
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('boom-cold'),
      ttlMs: 10_000,
    })).rejects.toThrow(/disk io boom/)
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sSub.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/delegated subagent/)
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sWrongCwd.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/does not belong to workspace/)
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sWrongMember.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/is bound to workspace/)
    await expect(ctx2.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: sBoundOther.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/is bound to workspace/)

    // Revoking taskGrant while cold removes it immediately and keeps it revoked when resumed!
    await ctx2.permissionPresets.revokeScopedPermission(taskGrant.grantId)
    expect(ctx2.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .not.toContain(taskGrant.grantId)

    // Resume s1 from disk: revoked taskGrant (command) stays read-only, while coldAddedGrant + wsGrant (filesystem) apply!
    const resumedS1 = ctx2.sessions.create(s1.id, {
      meta: { cwd: wsADir },
      seed: coldEvents,
    })
    expect(ctx2.sandboxPolicy.resolve({ session: resumedS1, capability: 'command' }).mode).toBe('read-only')
    expect(ctx2.sandboxPolicy.resolve({ session: resumedS1, capability: 'filesystem' }).mode).toBe('workspace-write')

    // Advancing clock expires persistedTaskGrants cleanly during listScopedPermissions!
    now += 100_000
    expect(ctx2.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])

    // Race where cold session becomes live during async command confinement probe takes live path cleanly!
    const ctx3 = await bootPersistent(wsMap, { becomeLiveDuringProbe: SessionId('raced-live-sess') })
    const racedGrant = await ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('raced-live-sess'),
      ttlMs: 10_000,
    })
    expect(racedGrant.sessionId).toBe(SessionId('raced-live-sess'))

    // Live session edge guards: second task grant (filters existing), second workspace grant + partial revoke,
    // delegated subagent rejection, bound-workspace mismatch, and cold delegationDepth/malformed-bound checks.
    const liveTask2 = await ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('raced-live-sess'),
      ttlMs: 10_000,
    })
    expect(liveTask2.sessionId).toBe(SessionId('raced-live-sess'))

    const wsG1 = await ctx3.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 10_000,
    })
    const wsG2 = await ctx3.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      ttlMs: 10_000,
    })
    await ctx3.permissionPresets.revokeScopedPermission(wsG1.grantId)
    expect(ctx3.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toContain(wsG2.grantId)
    await ctx3.permissionPresets.revokeScopedPermission(wsG2.grantId)
    expect(ctx3.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .not.toContain(wsG2.grantId)

    const liveSub = ctx3.sessions.create(SessionId('live-sub'), {
      meta: { cwd: wsADir, origin: 'subagent', delegationDepth: 1 },
    })
    await expect(ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: liveSub.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/delegated subagent/)

    const liveMismatch = ctx3.sessions.create(SessionId('live-bound-mismatch'), { meta: { cwd: wsADir } })
    const disposeBound = ctx3.sandboxPolicy.registerSessionWorkspaceResolver(
      sess => (sess.id === liveMismatch.id ? wsId('ws-other') : undefined),
    )
    await expect(ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: liveMismatch.id,
      ttlMs: 10_000,
    })).rejects.toThrow(/is bound to workspace/)
    disposeBound()

    // Cold session with parentSession (even without origin === 'subagent') is rejected;
    // cold session with malformed project/session-bound + non-grant event still succeeds cleanly.
    const coldChild = await ctx3.sessionPersistence.create({
      ...s1.header,
      id: SessionId('cold-parent-only'),
      parentSession: s1.id,
      delegationDepth: 1,
    })
    await coldChild.flush()
    await coldChild.close()
    await expect(ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('cold-parent-only'),
      ttlMs: 10_000,
    })).rejects.toThrow(/delegated subagent/)

    const coldMalformed = await ctx3.sessionPersistence.create({
      ...s1.header,
      id: SessionId('cold-malformed-bound'),
    })
    await coldMalformed.append([
      { type: 'project/session-bound', seq: SessionSeq(0), time: now, data: { bad: true } } as never,
      { type: 'permission/preset', seq: SessionSeq(1), time: now, data: { preset: 'read-only' } },
    ])
    await coldMalformed.flush()
    await coldMalformed.close()
    const malformedOk = await ctx3.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: SessionId('cold-malformed-bound'),
      ttlMs: 10_000,
    })
    expect(malformedOk.sessionId).toBe(SessionId('cold-malformed-bound'))
  })

  it.each(['workspace', 'task', 'saved'] as const)(
    'crash-consistent issuance: SQLite grants failure never elevates %s grants, preserves unrelated prior grants, and allows clean retry',
    async (kind) => {
      const dshHome = tempDir(`pp-issue-${kind}-`)
      const wsADir = tempDir(`pp-issue-wsa-${kind}-`)
      const wsBDir = tempDir(`pp-issue-wsb-${kind}-`)
      const now = 600_000
      const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
        [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('cold-task-1')] }],
        [wsId('ws-b'), { id: wsId('ws-b'), path: wsBDir, sessionIds: [] }],
      ])

      const boot = async () => {
        const ctx = new Context()
        await ctx.plugin(Storage)
        await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
        await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
        await ctx.plugin(SessionStore)
        await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
        await ctx.plugin(SessionProjectionRegistry)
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
        ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
        provideMockWorkspaceRegistry(ctx, wsMap)
        await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
        ctx.sandboxPolicy.setClock(() => now)
        await ctx.plugin(PermissionPresetService, {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask', name: 'Read-only' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace write' },
          },
          defaultPreset: 'read-only',
        })
        cleanups.push(() => ctx.fiber.dispose())
        return ctx
      }

      const ctx1 = await boot()
      const id = SessionId('cold-task-1')
      const session = ctx1.sessions.create(id, { meta: { cwd: wsADir } })
      const f = await ctx1.sessionPersistence.create(session.header)
      await f.flush()
      await f.close()

      // Establish an unrelated prior valid grant on ws-b so failed writes never clobber existing authority.
      const priorUnrelated = await ctx1.permissionPresets.grantScopedPermission({
        scope: 'workspace',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-b'),
        ttlMs: 60_000,
      })

      const active = kind === 'saved'
        ? (await ctx1.fiber.dispose(), cleanups.pop(), await boot())
        : ctx1

      const db = new DatabaseSync(join(dshHome, 'storage.sqlite'))
      try {
        db.exec("CREATE TRIGGER test_no_space BEFORE INSERT ON u_permission_scoped_grants_grants BEGIN SELECT RAISE(ABORT, 'simulated quota reached'); END")
      } finally {
        db.close()
      }

      const req = {
        mode: 'workspace-write' as const,
        workspaceId: wsId('ws-a'),
        capabilities: ['filesystem'] as const,
        ttlMs: 60_000,
        ...kind === 'workspace' ? { scope: 'workspace' as const } : { scope: 'task' as const, sessionId: id },
      }
      await expect(active.permissionPresets.grantScopedPermission(req)).rejects.toThrow(/simulated quota reached/)

      // Failed issue never elevates live state, never appends to cold session JSONL, and keeps unrelated prior grant intact.
      expect(active.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
      expect(active.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-b') }).map(g => g.grantId)).toEqual([priorUnrelated.grantId])
      if (kind !== 'saved') {
        expect(active.sandboxPolicy.resolve({ session, capability: 'filesystem' }).mode).toBe('read-only')
      }
      const readHandle = await active.sessionPersistence.open(id, 'read')
      const loggedGrants = (await readHandle.read(0)).events.filter(e => e.type === 'permission/scoped-grants' && e.data.grants.length > 0)
      await readHandle.close()
      expect(loggedGrants).toHaveLength(0)

      // Cold restart: zero ws-a grants listed, reopened session stays read-only, unrelated ws-b grant intact.
      await active.fiber.dispose()
      cleanups.pop()
      const again = await boot()
      expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
      expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-b') }).map(g => g.grantId)).toEqual([priorUnrelated.grantId])
      const replay = await again.sessionPersistence.open(id, 'read')
      const restored = again.sessions.create(id, { meta: { cwd: wsADir }, seed: (await replay.read(0)).events })
      await replay.close()
      expect(again.sandboxPolicy.resolve({ session: restored, capability: 'filesystem' }).mode).toBe('read-only')

      // Drop trigger and retry: grant commits cleanly and elevates as expected.
      const dbDrop = new DatabaseSync(join(dshHome, 'storage.sqlite'))
      try {
        dbDrop.exec('DROP TRIGGER test_no_space')
      } finally {
        dbDrop.close()
      }
      const retried = await again.permissionPresets.grantScopedPermission(req)
      expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId)).toEqual([retried.grantId])
      expect(again.sandboxPolicy.resolve({ session: restored, capability: 'filesystem' }).mode).toBe('workspace-write')
    },
  )

  it('crash-consistent revocation: SQLite revocation failure keeps the grant visible and retryable instead of hiding an active grant', async () => {
    const dshHome = tempDir('pp-revoke-crash-')
    const wsADir = tempDir('pp-revoke-wsa-')
    const now = 610_000
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('cold-rev-1')] }],
    ])

    const boot = () => bootSqlitePresetContext(dshHome, wsADir, wsMap, now)

    const ctx1 = await boot()
    const id = SessionId('cold-rev-1')
    const s = ctx1.sessions.create(id, { meta: { cwd: wsADir } })
    const h = await ctx1.sessionPersistence.create(s.header)
    await h.flush()
    await h.close()
    await ctx1.fiber.dispose()
    cleanups.pop()

    const active = await boot()
    const grant = await active.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: id,
      ttlMs: 60_000,
    })
    const db = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      db.exec("CREATE TRIGGER test_no_rev BEFORE INSERT ON u_permission_scoped_grants_revocations BEGIN SELECT RAISE(ABORT, 'simulated quota reached'); END")
    } finally {
      db.close()
    }

    await expect(active.permissionPresets.revokeScopedPermission(grant.grantId)).rejects.toThrow(/simulated quota reached/)
    // Because revocation failed before retiring the index, the grant stays visible and retryable now AND after restart.
    expect(active.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId)).toEqual([grant.grantId])
    await active.fiber.dispose()
    cleanups.pop()

    const again = await boot()
    expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId)).toEqual([grant.grantId])

    // Drop revocation trigger and install a delete trigger to verify durable revocation wins even if index delete fails.
    const db2 = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      db2.exec('DROP TRIGGER test_no_rev')
      db2.exec("CREATE TRIGGER test_no_del BEFORE DELETE ON u_permission_scoped_grants_grants BEGIN SELECT RAISE(ABORT, 'simulated delete err'); END")
    } finally {
      db2.close()
    }
    await again.permissionPresets.revokeScopedPermission(grant.grantId)
    expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
    await again.fiber.dispose()
    cleanups.pop()

    // On restart, durable revocation still blocks the grant and logs cleanly if pruning fails, then prunes once trigger is dropped.
    const third = await boot()
    expect(third.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
    const replay = await third.sessionPersistence.open(id, 'read')
    const restored = third.sessions.create(id, { meta: { cwd: wsADir }, seed: (await replay.read(0)).events })
    await replay.close()
    expect(third.sandboxPolicy.resolve({ session: restored, capability: 'filesystem' }).mode).toBe('read-only')
    await third.fiber.dispose()
    cleanups.pop()

    const db3 = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      db3.exec('DROP TRIGGER test_no_del')
    } finally {
      db3.close()
    }
    const fourth = await boot()
    expect(fourth.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
  })

  it.each(['append', 'flush', 'close'] as const)(
    'crash-consistent cold session write: %s failure never leaves a hidden active grant on resume, handles double failure, and allows retry',
    async (stage) => {
      const dshHome = tempDir(`pp-sess-${stage}-`)
      const wsADir = tempDir(`pp-sess-wsa-${stage}-`)
      const now = 620_000
      const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
        [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('cold-sess-1')] }],
      ])

      const boot = () => bootSqlitePresetContext(dshHome, wsADir, wsMap, now)

      const ctx1 = await boot()
      const id = SessionId('cold-sess-1')
      const s = ctx1.sessions.create(id, { meta: { cwd: wsADir } })
      const h = await ctx1.sessionPersistence.create(s.header)
      await h.flush()
      await h.close()
      await ctx1.fiber.dispose()
      cleanups.pop()

      const active = await boot()
      // Unrelated prior valid grant on the same cold session must survive failed follow-up writes.
      const priorCommandGrant = await active.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['command'],
        workspaceId: wsId('ws-a'),
        sessionId: id,
        ttlMs: 60_000,
      })
      const origOpen = active.sessionPersistence.open.bind(active.sessionPersistence)
      let attempt = 0
      let observedDuringPartialWindow = -1
      active.sessionPersistence.open = async (sessionId, access, options) => {
        const handle = await origOpen(sessionId, access, options)
        if (sessionId === id && access === 'write' && attempt === 0) {
          const original = handle[stage].bind(handle)
          const origClose = handle.close.bind(handle)
          const patched = async (...args: unknown[]) => {
            if (attempt++) return (original as (...a: unknown[]) => Promise<void>)(...args)
            // During the partial write window (after staging + grants.put, before commit),
            // the staged filesystem grant must NOT appear in listScopedPermissions!
            observedDuringPartialWindow = active.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).length
            if (stage === 'close') await (original as (...a: unknown[]) => Promise<void>)(...args)
            throw new Error(`synthetic session ${stage} failure`)
          }
          Object.assign(handle, { [stage]: patched })
          if (stage === 'flush') {
            handle.close = async () => {
              await origClose()
              throw new Error('secondary close failure')
            }
          }
        }
        return handle
      }

      await expect(active.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: id,
        ttlMs: 60_000,
      })).rejects.toThrow(`synthetic session ${stage} failure`)
      expect(attempt).toBeGreaterThan(0)
      // Only the unrelated priorCommandGrant was visible during the partial write window and after rejection.
      expect(observedDuringPartialWindow).toBe(1)
      expect(active.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
        .toEqual([priorCommandGrant.grantId])

      await active.fiber.dispose()
      cleanups.pop()

      const again = await boot()
      expect(again.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
        .toEqual([priorCommandGrant.grantId])
      const readH = await again.sessionPersistence.open(id, 'read')
      const seed = (await readH.read(0)).events
      await readH.close()
      const restored = again.sessions.create(id, { meta: { cwd: wsADir }, seed })
      // Failed filesystem grant MUST stay read-only while unrelated priorCommandGrant remains active!
      expect(again.sandboxPolicy.resolve({ session: restored, capability: 'filesystem' }).mode).toBe('read-only')
      expect(again.sandboxPolicy.resolve({ session: restored, capability: 'command' }).mode).toBe('workspace-write')

      // Retry succeeds cleanly on a cold restart!
      await again.fiber.dispose()
      cleanups.pop()
      const retryBoot = await boot()
      const retried = await retryBoot.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: id,
        ttlMs: 60_000,
      })
      expect(retryBoot.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId).sort())
        .toEqual([priorCommandGrant.grantId, retried.grantId].sort())
    },
  )

  it('recovers crash-interrupted staged grants, handles staging commit/abort failures, supports historical v3 sessions, and reacts to storageDomain reload/detach/failure and provider disposal', async () => {
    const dshHome = tempDir('pp-lifecycle-home-')
    const wsADir = tempDir('pp-lifecycle-wsa-')
    const now = 630_000
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('crash-sess'), SessionId('hist-v3-sess')] }],
    ])

    const boot = async (options: { readonly attachStorageAfter?: boolean } = {}) => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions'), compression: 'none' })
      await ctx.plugin(SessionProjectionRegistry)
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
      ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
      provideMockWorkspaceRegistry(ctx, wsMap)
      await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
      ctx.sandboxPolicy.setClock(() => now)
      let sdFiber: Awaited<ReturnType<Context['plugin']>> | undefined
      if (!options.attachStorageAfter) {
        await ctx.plugin(Storage)
        await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
        sdFiber = await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      }
      const permFiber = await ctx.plugin(PermissionPresetService, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
        defaultPreset: 'read-only',
      })
      cleanups.push(() => ctx.fiber.dispose())
      return { ctx, sdFiber, permFiber }
    }

    // 1. Pre-storage mount: issue + revoke in memory before StorageDomain attaches, then attach StorageDomain reactively.
    const late = await boot({ attachStorageAfter: true })
    const preGrant = await late.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    const preRevoked = await late.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    await late.ctx.permissionPresets.revokeScopedPermission(preRevoked.grantId)
    await late.ctx.plugin(Storage)
    await late.ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
    const lateSd = await late.ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await late.ctx.permissionPresets.whenStorageReady()
    expect(late.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([preGrant.grantId])

    // Detach StorageDomain -> fails closed on reads, refuses unwitnessed logged grants, rejects writes while detached.
    const crashSessId = SessionId('crash-sess')
    const baseSess = late.ctx.sessions.create(crashSessId, { meta: { cwd: wsADir } })
    const ch = await late.ctx.sessionPersistence.create(baseSess.header)
    await ch.flush()
    await ch.close()
    const detachedLoggedGrant = await late.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: crashSessId,
      ttlMs: 60_000,
    })
    await lateSd.dispose()
    expect(late.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
    expect(late.ctx.sandboxPolicy.resolve({ session: baseSess, capability: 'filesystem' }).mode).toBe('read-only')
    await expect(late.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })).rejects.toThrow(/storageDomain is detached/)

    // 3. Reload StorageDomain -> reopens permission_scoped_grants cleanly and succeeds without DomainError('closed').
    await late.ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await late.ctx.permissionPresets.whenStorageReady()
    expect(late.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId).sort())
      .toEqual([detachedLoggedGrant.grantId, preGrant.grantId].sort())
    await late.ctx.permissionPresets.revokeScopedPermission(detachedLoggedGrant.grantId)
    expect(late.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([preGrant.grantId])
    const postReloadGrant = await late.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    expect(late.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId).sort())
      .toEqual([preGrant.grantId, postReloadGrant.grantId].sort())

    // 4. Historical v3 session format compatibility: create genuine session.v3.jsonl under wsADir's project directory.
    const sessionsRoot = join(dshHome, 'sessions')
    const projectDirName = readdirSync(sessionsRoot)[0] as string
    const histId = SessionId('hist-v3-sess')
    const histDir = join(sessionsRoot, projectDirName, histId)
    mkdirSync(histDir, { recursive: true })
    writeFileSync(
      join(histDir, 'session.v3.jsonl'),
      `${JSON.stringify({ type: 'session', version: 3, id: histId, cwd: wsADir, createdAt: now - 10_000, isSeeded: false, delegationDepth: 0 })}\n`,
      'utf8',
    )
    const histGrant = await late.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      sessionId: histId,
      ttlMs: 60_000,
    })
    const histRead = await late.ctx.sessionPersistence.open(histId, 'read')
    const histSeed = (await histRead.read(0)).events
    await histRead.close()
    const histReopened = late.ctx.sessions.create(histId, { meta: { cwd: wsADir }, seed: histSeed })
    expect(late.ctx.sandboxPolicy.resolve({ session: histReopened, capability: 'command' }).mode).toBe('workspace-write')
    await late.ctx.permissionPresets.revokeScopedPermission(histGrant.grantId)
    expect(late.ctx.sandboxPolicy.resolve({ session: histReopened, capability: 'command' }).mode).toBe('read-only')

    // 5. Disposing PermissionPresetService after revocation keeps reopened session read-only (never fails open).
    await late.permFiber.dispose()
    expect(late.ctx.sandboxPolicy.resolve({ session: histReopened, capability: 'command' }).mode).toBe('read-only')
    expect(late.ctx.sandboxPolicy.resolve({ session: histReopened, capability: 'filesystem' }).mode).toBe('read-only')
    await late.ctx.fiber.dispose()
    cleanups.pop()

    // 6. Simulate crash in partial write window (staging commit delete fails + double-fail abort keeps staging row on disk!).
    const dbCrash = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbCrash.exec("CREATE TRIGGER test_no_stage_del BEFORE DELETE ON u_permission_scoped_grants_staging BEGIN SELECT RAISE(ABORT, 'simulated stage delete err'); END")
      dbCrash.exec("CREATE TRIGGER test_no_rev_double BEFORE INSERT ON u_permission_scoped_grants_revocations BEGIN SELECT RAISE(ABORT, 'simulated double fail rev'); END")
    } finally {
      dbCrash.close()
    }
    const crashBoot = await boot()
    await expect(crashBoot.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: crashSessId,
      ttlMs: 60_000,
    })).rejects.toThrow(/simulated stage delete err/)
    // Staging row remained on disk after double failure; verify cold restart NEVER revives the staged grant!
    await crashBoot.ctx.fiber.dispose()
    cleanups.pop()

    const dbRecover = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbRecover.exec('DROP TRIGGER test_no_stage_del')
      dbRecover.exec('DROP TRIGGER test_no_rev_double')
    } finally {
      dbRecover.close()
    }
    const recoverBoot = await boot()
    const crashH = await recoverBoot.ctx.sessionPersistence.open(crashSessId, 'read')
    const crashSeed = (await crashH.read(0)).events
    await crashH.close()
    const crashResumed = recoverBoot.ctx.sessions.create(crashSessId, { meta: { cwd: wsADir }, seed: crashSeed })
    // Even though crashSessId's JSONL had the uncommitted grant, recovery revoked it and preGrant/postReloadGrant remain intact!
    expect(recoverBoot.ctx.permissionPresets.listScopedPermissions({ sessionId: crashSessId, workspaceId: wsId('ws-a') })
      .every(g => g.scope === 'workspace')).toBe(true)
    await recoverBoot.ctx.permissionPresets.revokeScopedPermission(preGrant.grantId)
    await recoverBoot.ctx.permissionPresets.revokeScopedPermission(postReloadGrant.grantId)
    expect(recoverBoot.ctx.sandboxPolicy.resolve({ session: crashResumed, capability: 'filesystem' }).mode).toBe('read-only')

    // 7. Forged/uncommitted and tampered logged grant fields fail authoritative witness checks.
    const validTask = await recoverBoot.ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: crashSessId,
      ttlMs: 60_000,
    })
    const tamperSess = recoverBoot.ctx.sessions.create(SessionId('tamper-sess'), { meta: { cwd: wsADir } })
    setScopedPermissionGrants(tamperSess, [
      { ...validTask, grantId: 'grant-forged-never-committed', sessionId: tamperSess.id },
      { ...validTask, sessionId: tamperSess.id },
      { ...validTask, sessionId: tamperSess.id, expiresAt: validTask.expiresAt + 10_000 },
      { ...validTask, sessionId: tamperSess.id, capabilities: ['filesystem', 'command'] },
    ])
    expect(recoverBoot.ctx.sandboxPolicy.resolve({ session: tamperSess, capability: 'filesystem' }).mode).toBe('read-only')
    expect(recoverBoot.ctx.sandboxPolicy.resolve({ session: tamperSess, capability: 'command' }).mode).toBe('read-only')
    await recoverBoot.ctx.fiber.dispose()
    cleanups.pop()

    // Pre-mount grant already revoked on disk is skipped during late StorageDomain hydration.
    const ctxPreRevOverlap = await boot({ attachStorageAfter: true })
    const overlapGrant = await ctxPreRevOverlap.ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    const dbPreRev = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbPreRev.prepare('INSERT OR REPLACE INTO u_permission_scoped_grants_revocations (key, value) VALUES (?, ?)')
        .run(overlapGrant.grantId, JSON.stringify({ revokedAt: now }))
    } finally {
      dbPreRev.close()
    }
    await ctxPreRevOverlap.ctx.plugin(Storage)
    await ctxPreRevOverlap.ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
    await ctxPreRevOverlap.ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await ctxPreRevOverlap.ctx.permissionPresets.whenStorageReady()
    expect(ctxPreRevOverlap.ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .not.toContain(overlapGrant.grantId)
    await ctxPreRevOverlap.ctx.fiber.dispose()
    cleanups.pop()

    // 8. Storage-free cold session failure (no storageDomain) + broken storageDomain open/hydrate fail closed.
    const ctxMem = new Context()
    await ctxMem.plugin(SessionStore)
    await ctxMem.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions-mem'), compression: 'none' })
    await ctxMem.plugin(SessionProjectionRegistry)
    ctxMem.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxMem.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxMem.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    provideMockWorkspaceRegistry(ctxMem, wsMap)
    await ctxMem.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    ctxMem.sandboxPolicy.setClock(() => now)
    await ctxMem.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } },
      defaultPreset: 'read-only',
    })
    cleanups.push(() => ctxMem.fiber.dispose())
    const memSess = ctxMem.sessions.prepare(SessionId('mem-cold'), { meta: { cwd: wsADir } })
    wsMap.get(wsId('ws-a'))!.sessionIds.push(memSess.id)
    const mh = await ctxMem.sessionPersistence.create(memSess.header)
    await mh.flush()
    await mh.close()
    const origMemOpen = ctxMem.sessionPersistence.open.bind(ctxMem.sessionPersistence)
    let failMemFlush = true
    ctxMem.sessionPersistence.open = async (sid, access, opts) => {
      const h = await origMemOpen(sid, access, opts)
      if (sid === memSess.id && access === 'write' && failMemFlush) {
        h.flush = async () => { throw new Error('mem flush fail') }
      }
      return h
    }
    await expect(ctxMem.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: memSess.id,
      ttlMs: 60_000,
    })).rejects.toThrow(/mem flush fail/)
    // Storage-free cold grant succeeds once flush recovers, and a pre-mount non-Error open failure wraps cleanly.
    failMemFlush = false
    const memColdOk = await ctxMem.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: memSess.id,
      ttlMs: 60_000,
    })
    expect(memColdOk.sessionId).toBe(memSess.id)
    const mRead = await origMemOpen(memSess.id, 'read')
    const mRestored = ctxMem.sessions.create(memSess.id, { meta: { cwd: wsADir }, seed: (await mRead.read(0)).events })
    await mRead.close()
    expect(ctxMem.sandboxPolicy.resolve({ session: mRestored, capability: 'filesystem' }).mode).toBe('workspace-write')
    await ctxMem.permissionPresets.revokeScopedPermission(memColdOk.grantId)
    expect(ctxMem.sandboxPolicy.resolve({ session: mRestored, capability: 'filesystem' }).mode).toBe('read-only')

    // Broken storageDomain.open (including non-Error rejection) fails closed cleanly.
    const ctxBroken = new Context()
    await ctxBroken.plugin(SessionStore)
    await ctxBroken.plugin(SessionProjectionRegistry)
    ctxBroken.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxBroken.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxBroken.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    provideMockWorkspaceRegistry(ctxBroken, wsMap)
    ctxBroken.provide('storageDomain', {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors
      open: async () => Promise.reject('domain open string boom'),
    } as never)
    await ctxBroken.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } },
      defaultPreset: 'read-only',
    })
    cleanups.push(() => ctxBroken.fiber.dispose())
    await expect(ctxBroken.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })).rejects.toThrow(/domain open string boom/)

    // Hydration failure (e.g. flushing pre-mount revocation fails) transitions to failed state and fails closed.
    const ctxHydrateFail = new Context()
    await ctxHydrateFail.plugin(SessionStore)
    await ctxHydrateFail.plugin(SessionProjectionRegistry)
    ctxHydrateFail.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxHydrateFail.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxHydrateFail.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    provideMockWorkspaceRegistry(ctxHydrateFail, wsMap)
    await ctxHydrateFail.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } },
      defaultPreset: 'read-only',
    })
    cleanups.push(() => ctxHydrateFail.fiber.dispose())
    await ctxHydrateFail.permissionPresets.revokeScopedPermission('pre-rev-fail')
    ctxHydrateFail.provide('storageDomain', {
      open: async () => ({
        table: (name: string) => ({
          keys: () => [],
          entries: () => [],
          put: async () => {
            if (name === 'revocations') throw new Error('hydrate put boom')
          },
          delete: async () => false,
        }),
        close: async () => {},
      }),
    } as never)
    await ctxHydrateFail.permissionPresets.whenStorageReady()
    await expect(ctxHydrateFail.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })).rejects.toThrow(/hydrate put boom/)

    // Stale open settling after fiber disposal closes its leaked domain cleanly without clobbering state.
    const ctxRace = new Context()
    await ctxRace.plugin(SessionStore)
    await ctxRace.plugin(SessionProjectionRegistry)
    ctxRace.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxRace.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxRace.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    let resolveSlowOpen: ((domain: unknown) => void) | undefined
    let notifyOpenStarted: (() => void) | undefined
    const openStarted = new Promise<void>((resolve) => { notifyOpenStarted = resolve })
    let closedStale = false
    const slowProvider = ctxRace.plugin((child) => {
      child.provide('storageDomain', {
        open: () => {
          notifyOpenStarted?.()
          return new Promise((resolve) => { resolveSlowOpen = resolve })
        },
      } as never)
    })
    await slowProvider
    const racePermFiber = ctxRace.plugin(PermissionPresetService, {
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } },
      defaultPreset: 'read-only',
    })
    await openStarted
    const disposeSlow = slowProvider.dispose()
    resolveSlowOpen?.({
      table: () => ({ keys: () => [], entries: () => [], put: async () => {}, delete: async () => false }),
      close: async () => { closedStale = true },
    })
    await disposeSlow
    await racePermFiber
    expect(closedStale).toBe(true)
    await ctxRace.fiber.dispose()
  })

  it('flushes live task grants durably before returning and rolls back cleanly on live session/flush or commit failures', async () => {
    const dshHome = tempDir('pp-live-flush-')
    const wsADir = tempDir('pp-live-flush-wsa-')
    const now = 640_000
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('live-durable-1')] }],
    ])

    const boot = async () => {
      const ctx = new Context()
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
      await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions'), compression: 'none' })
      await ctx.plugin(SessionProjectionRegistry)
      ctx.provide('shell', { sandboxMode: 'read-only' } as never)
      ctx.provide('fs', { sandboxMode: 'read-only' } as never)
      ctx.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
      provideMockWorkspaceRegistry(ctx, wsMap)
      await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
      ctx.sandboxPolicy.setClock(() => now)
      await ctx.plugin(PermissionPresetService, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
        defaultPreset: 'read-only',
      })
      cleanups.push(() => ctx.fiber.dispose())
      return ctx
    }

    const ctx1 = await boot()
    const id = SessionId('live-durable-1')
    const liveSess = ctx1.sessions.create(id, { meta: { cwd: wsADir } })
    // Attach a real active write handle seeded with the creation-time pinned events (as AgentLoop does).
    const liveWriteHandle = await ctx1.sessionPersistence.create(liveSess.header)
    await liveWriteHandle.append(liveSess.snapshotEvents())
    await liveWriteHandle.flush()

    // 1. Live session/flush failure observes staged denial mid-flight and rolls back live session & SQLite without elevating!
    let failFlush = true
    let modeDuringStagedFlush: string | undefined
    const offFailFlush = ctx1.on('session/flush', (s) => {
      if (s.id === id && failFlush) {
        modeDuringStagedFlush = ctx1.sandboxPolicy.resolve({ session: liveSess, capability: 'filesystem' }).mode
        return Promise.reject(new Error('live session flush disk full'))
      }
      return undefined
    })
    await expect(ctx1.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: id,
      ttlMs: 60_000,
    })).rejects.toThrow(/live session flush disk full/)
    expect(modeDuringStagedFlush).toBe('read-only')
    expect(ctx1.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
    expect(ctx1.sandboxPolicy.resolve({ session: liveSess, capability: 'filesystem' }).mode).toBe('read-only')
    failFlush = false
    offFailFlush()

    // Live session detached mid-flush skips live rollback append safely while still aborting durable grant.
    const detachSess = ctx1.sessions.prepare(SessionId('live-detach-mid-flush'), { meta: { cwd: wsADir } })
    wsMap.get(wsId('ws-a'))!.sessionIds.push(detachSess.id)
    const detachLive = ctx1.sessions.enter(detachSess)
    ctx1.sessions.announce(detachSess)
    const offDetachFlush = ctx1.on('session/flush', (s) => {
      if (s.id === detachSess.id) {
        detachLive()
        return Promise.reject(new Error('detached mid-flush'))
      }
      return undefined
    })
    await expect(ctx1.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: detachSess.id,
      ttlMs: 60_000,
    })).rejects.toThrow(/detached mid-flush/)
    offDetachFlush()

    // 2. Live staging commit delete failure rolls back live session & SQLite without elevating!
    const dbBlock = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbBlock.exec("CREATE TRIGGER test_live_stage_del BEFORE DELETE ON u_permission_scoped_grants_staging BEGIN SELECT RAISE(ABORT, 'live commit delete fail'); END")
    } finally {
      dbBlock.close()
    }
    await expect(ctx1.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: id,
      ttlMs: 60_000,
    })).rejects.toThrow(/live commit delete fail/)
    expect(ctx1.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])
    expect(ctx1.sandboxPolicy.resolve({ session: liveSess, capability: 'filesystem' }).mode).toBe('read-only')

    const dbUnblock = new DatabaseSync(join(dshHome, 'storage.sqlite'))
    try {
      dbUnblock.exec('DROP TRIGGER test_live_stage_del')
    } finally {
      dbUnblock.close()
    }

    // 3. Successful live grant MUST ALREADY be flushed to JSONL on disk BEFORE grantScopedPermission returns!
    const liveGrant = await ctx1.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: id,
      ttlMs: 60_000,
    })
    // Immediately read the JSONL artifact BEFORE closing/flushing liveWriteHandle (simulates abrupt SIGKILL!).
    const immediateRead = await ctx1.sessionPersistence.open(id, 'read')
    const immediateEvents = (await immediateRead.read(0)).events
    await immediateRead.close()
    const lastGrantEv = [...immediateEvents].reverse().find(e => e.type === 'permission/scoped-grants')
    expect(lastGrantEv?.type === 'permission/scoped-grants' && lastGrantEv.data.grants.some(g => g.grantId === liveGrant.grantId)).toBe(true)

    // Cold boot on the exact persisted state confirms both visibility and workspace-write authorization.
    await liveWriteHandle.close()
    await ctx1.fiber.dispose()
    cleanups.pop()

    const ctx2 = await boot()
    expect(ctx2.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([liveGrant.grantId])
    const replayH = await ctx2.sessionPersistence.open(id, 'read')
    const reopened = ctx2.sessions.create(id, { meta: { cwd: wsADir }, seed: (await replayH.read(0)).events })
    await replayH.close()
    expect(ctx2.sandboxPolicy.resolve({ session: reopened, capability: 'filesystem' }).mode).toBe('workspace-write')
  })

  it.each([
    { label: 'filesystem-then-command', first: 'filesystem' as const, second: 'command' as const },
    { label: 'command-then-filesystem', first: 'command' as const, second: 'filesystem' as const },
    { label: 'same-filesystem', first: 'filesystem' as const, second: 'filesystem' as const },
    { label: 'same-command', first: 'command' as const, second: 'command' as const },
  ])('serializes concurrent live and cold task grant commits ($label), preserving both listed and effective grants across restart and partial revoke', async ({ first, second }) => {
    const dshHome = tempDir('pp-conc-home-')
    const wsADir = tempDir('pp-conc-wsa-')
    const now = 650_000
    const liveId = SessionId('conc-live-1')
    const coldId = SessionId('conc-cold-1')
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [liveId, coldId] }],
    ])

    const boot = () => bootSqlitePresetContext(dshHome, wsADir, wsMap, now)
    const ctx1 = await boot()

    // Initialize live session with durable writer and cold session closed on disk.
    const liveSess = ctx1.sessions.create(liveId, { meta: { cwd: wsADir } })
    const liveHandle = await ctx1.sessionPersistence.create(liveSess.header)
    await liveHandle.append(liveSess.snapshotEvents())
    await liveHandle.flush()

    const coldPrep = ctx1.sessions.prepare(coldId, { meta: { cwd: wsADir } })
    const coldHandle = await ctx1.sessionPersistence.create(coldPrep.header)
    await coldHandle.flush()
    await coldHandle.close()

    const issue = (sessionId: SessionId, capability: 'filesystem' | 'command') =>
      ctx1.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: [capability],
        workspaceId: wsId('ws-a'),
        sessionId,
        ttlMs: 60_000,
      })

    const [liveG1, liveG2] = await Promise.all([issue(liveId, first), issue(liveId, second)])
    const [coldG1, coldG2] = await Promise.all([issue(coldId, first), issue(coldId, second)])

    const expectedLive = [liveG1.grantId, liveG2.grantId].sort()
    const expectedCold = [coldG1.grantId, coldG2.grantId].sort()
    expect(ctx1.permissionPresets.listScopedPermissions({ sessionId: liveId }).map(g => g.grantId).sort()).toEqual(expectedLive)
    expect(ctx1.sandboxPolicy.activeScopedGrants(liveSess).map(g => g.grantId).sort()).toEqual(expectedLive)
    expect(ctx1.permissionPresets.listScopedPermissions({ sessionId: coldId }).map(g => g.grantId).sort()).toEqual(expectedCold)

    await ctx1.sessions.flush(liveSess)
    await liveHandle.close()
    await ctx1.fiber.dispose()
    cleanups.pop()

    const ctx2 = await boot()
    const reopen = async (sid: SessionId) => {
      const h = await ctx2.sessionPersistence.open(sid, 'read')
      const seed = (await h.read(0)).events
      await h.close()
      return ctx2.sessions.create(sid, { meta: { cwd: wsADir }, seed })
    }
    const reopenedLive = await reopen(liveId)
    const reopenedCold = await reopen(coldId)

    expect(ctx2.sandboxPolicy.activeScopedGrants(reopenedLive).map(g => g.grantId).sort()).toEqual(expectedLive)
    expect(ctx2.sandboxPolicy.activeScopedGrants(reopenedCold).map(g => g.grantId).sort()).toEqual(expectedCold)
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedLive, capability: first }).mode).toBe('workspace-write')
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedLive, capability: second }).mode).toBe('workspace-write')
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedCold, capability: first }).mode).toBe('workspace-write')
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedCold, capability: second }).mode).toBe('workspace-write')

    // Revoking the second grant leaves the first grant both listed and effective on both sessions.
    await ctx2.permissionPresets.revokeScopedPermission(liveG2.grantId)
    await ctx2.permissionPresets.revokeScopedPermission(coldG2.grantId)
    expect(ctx2.sandboxPolicy.activeScopedGrants(reopenedLive).map(g => g.grantId)).toEqual([liveG1.grantId])
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedLive, capability: first }).mode).toBe('workspace-write')
    expect(ctx2.sandboxPolicy.activeScopedGrants(reopenedCold).map(g => g.grantId)).toEqual([coldG1.grantId])
    expect(ctx2.sandboxPolicy.resolve({ session: reopenedCold, capability: first }).mode).toBe('workspace-write')
  })

  it('handles concurrent success/failure, grant/revoke races, delegated inheritance, and domain/workspace drift across awaits', async () => {
    const dshHome = tempDir('pp-races-home-')
    const wsADir = tempDir('pp-races-wsa-')
    const wsAltDir = tempDir('pp-races-alt-')
    const now = 660_000
    const liveId = SessionId('race-live-1')
    const wsEntry = { id: wsId('ws-a'), path: wsADir, sessionIds: [liveId] }
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), wsEntry],
    ])

    const ctx = await bootSqlitePresetContext(dshHome, wsADir, wsMap, now)
    const liveSess = ctx.sessions.create(liveId, { meta: { cwd: wsADir } })
    const liveHandle = await ctx.sessionPersistence.create(liveSess.header)
    await liveHandle.append(liveSess.snapshotEvents())
    await liveHandle.flush()

    // 1. Concurrent grant + failed grant (both orders): failing grant never drops or corrupts the succeeding grant.
    let failFirstFlush = true
    const offFailOnce = ctx.on('session/flush', (s) => {
      if (s.id === liveId && failFirstFlush) {
        failFirstFlush = false
        return Promise.reject(new Error('transient flush error'))
      }
      return undefined
    })
    const [r1, r2] = await Promise.allSettled([
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['command'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
    ])
    offFailOnce()
    expect(r1.status).toBe('rejected')
    expect(r2.status).toBe('fulfilled')
    const keptCmd = (r2 as PromiseFulfilledResult<ScopedPermissionGrant>).value
    expect(ctx.sandboxPolicy.activeScopedGrants(liveSess).map(g => g.grantId)).toEqual([keptCmd.grantId])
    expect(ctx.sandboxPolicy.resolve({ session: liveSess, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: liveSess, capability: 'command' }).mode).toBe('workspace-write')

    // Opposite order: first grant succeeds, second grant fails on flush; both prior and new succeeding grants survive!
    let flushCount = 0
    const offFailSecond = ctx.on('session/flush', (s) => {
      if (s.id === liveId) {
        flushCount += 1
        if (flushCount === 2) return Promise.reject(new Error('second flush error'))
      }
      return undefined
    })
    const [r3, r4] = await Promise.allSettled([
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
    ])
    offFailSecond()
    expect(r3.status).toBe('fulfilled')
    expect(r4.status).toBe('rejected')
    const keptFs = (r3 as PromiseFulfilledResult<ScopedPermissionGrant>).value
    expect(ctx.sandboxPolicy.activeScopedGrants(liveSess).map(g => g.grantId).sort())
      .toEqual([keptCmd.grantId, keptFs.grantId].sort())

    // 2. Concurrent grant + revoke on the same task (both orders) stay serialized and accurate.
    const [revokedThenGrantedRev, revokedThenGrantedNew] = await Promise.all([
      ctx.permissionPresets.revokeScopedPermission(keptCmd.grantId),
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['command'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
    ])
    expect(revokedThenGrantedRev).toBeUndefined()
    expect(ctx.sandboxPolicy.activeScopedGrants(liveSess).map(g => g.grantId).sort())
      .toEqual([keptFs.grantId, revokedThenGrantedNew.grantId].sort())

    const [grantedThenRevokedNew] = await Promise.all([
      ctx.permissionPresets.grantScopedPermission({
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId('ws-a'),
        sessionId: liveId,
        ttlMs: 60_000,
      }),
      ctx.permissionPresets.revokeScopedPermission(keptFs.grantId),
    ])
    expect(ctx.sandboxPolicy.activeScopedGrants(liveSess).map(g => g.grantId).sort())
      .toEqual([revokedThenGrantedNew.grantId, grantedThenRevokedNew.grantId].sort())

    // 3. Delegated child inherits both active task grants; revoking one preserves the other on child & parent!
    const childSess = ctx.sessions.create(SessionId('delegated-child-1'), {
      meta: { cwd: wsADir, origin: 'subagent', parentSession: liveId, delegationDepth: 1 },
    })
    setScopedPermissionGrants(
      childSess,
      [revokedThenGrantedNew, grantedThenRevokedNew].map(g => ({
        ...g,
        sessionId: childSess.id,
        delegatedFromSessionId: liveId,
        source: 'delegation' as const,
      })),
      'delegation',
    )
    expect(ctx.sandboxPolicy.activeScopedGrants(childSess).map(g => g.grantId).sort())
      .toEqual([revokedThenGrantedNew.grantId, grantedThenRevokedNew.grantId].sort())
    await ctx.permissionPresets.revokeScopedPermission(revokedThenGrantedNew.grantId)
    expect(ctx.sandboxPolicy.activeScopedGrants(childSess).map(g => g.grantId)).toEqual([grantedThenRevokedNew.grantId])
    expect(ctx.sandboxPolicy.resolve({ session: childSess, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: childSess, capability: 'command' }).mode).toBe('read-only')

    // 4. Workspace path drift across sandbox.confine await rejects without committing.
    const origConfine = ctx.sandbox.confine.bind(ctx.sandbox)
    ctx.sandbox.confine = async (argv, opts) => {
      wsEntry.path = wsAltDir
      return origConfine(argv, opts)
    }
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })).rejects.toThrow(/path changed across scoped grant commit/)
    wsEntry.path = wsADir
    ctx.sandbox.confine = origConfine

    // 5. Live session closed during staging aborts durably without elevating.
    const closingId = SessionId('closing-mid-stage')
    wsEntry.sessionIds.push(closingId)
    const closingSess = ctx.sessions.prepare(closingId, { meta: { cwd: wsADir } })
    const detachClosing = ctx.sessions.enter(closingSess)
    ctx.sessions.announce(closingSess)
    const sdDomain = ctx.storageDomain.get('permission_scoped_grants')
    if (sdDomain === undefined) throw new Error('expected permission_scoped_grants domain')
    const stagingTable = sdDomain.table('staging')
    const origStagePut = stagingTable.put.bind(stagingTable)
    let detachOnStage = true
    stagingTable.put = async (key, value) => {
      await origStagePut(key, value)
      if (detachOnStage) {
        detachOnStage = false
        detachClosing()
      }
    }
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: closingId,
      ttlMs: 60_000,
    })).rejects.toThrow(/closed during scoped grant commit/)
    stagingTable.put = origStagePut

    await liveHandle.close()
    await ctx.fiber.dispose()
    cleanups.pop()

    // 6. StorageDomain reload & detach mid-operation: loading wait, generation mismatch, and detach during revoke!
    const ctxReload = new Context()
    await ctxReload.plugin(SessionStore)
    await ctxReload.plugin(SessionProjectionRegistry)
    ctxReload.provide('shell', { sandboxMode: 'read-only' } as never)
    ctxReload.provide('fs', { sandboxMode: 'read-only' } as never)
    ctxReload.provide('approval', { config: { policy: 'ask' }, setPolicy: () => {} } as never)
    provideMockWorkspaceRegistry(ctxReload, wsMap)
    await ctxReload.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    ctxReload.sandboxPolicy.setClock(() => now)
    let resolveReloadOpen: ((domain: unknown) => void) | undefined
    let openCalls = 0
    let onPutTrigger: (() => Promise<void>) | undefined
    const makeFakeDomain = () => ({
      table: (name: string) => ({
        keys: () => [],
        entries: () => [],
        put: async () => {
          if (name === 'grants' || name === 'revocations') {
            await onPutTrigger?.()
          }
        },
        delete: async () => true,
      }),
      close: async () => {},
    })
    let currentSdFiber = await ctxReload.plugin((child) => {
      child.provide('storageDomain', {
        open: () => {
          openCalls += 1
          if (openCalls === 1) return Promise.resolve(makeFakeDomain())
          return new Promise((resolve) => { resolveReloadOpen = resolve })
        },
      } as never)
    })
    await ctxReload.plugin(PermissionPresetService, {
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      },
      defaultPreset: 'read-only',
    })
    cleanups.push(() => ctxReload.fiber.dispose())

    // Detaching StorageDomain during grants.put triggers assertStorageGeneration + abortStagedGrant generation mismatch.
    onPutTrigger = async () => {
      onPutTrigger = undefined
      await currentSdFiber.dispose()
    }
    await expect(ctxReload.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })).rejects.toThrow(/storageDomain changed/)

    // Re-mounting StorageDomain into 'loading' state: whenStorageReady() and revokeScopedPermission() await reload!
    let notifyReloadOpenStarted: (() => void) | undefined
    const reloadOpenStarted = new Promise<void>((resolve) => { notifyReloadOpenStarted = resolve })
    const reloadSdFiber = ctxReload.plugin((child) => {
      child.provide('storageDomain', {
        open: () => {
          notifyReloadOpenStarted?.()
          return new Promise((resolve) => { resolveReloadOpen = resolve })
        },
      } as never)
    })
    await reloadOpenStarted
    const readyDuringReload = ctxReload.permissionPresets.whenStorageReady()
    const revokeDuringReload = ctxReload.permissionPresets.revokeScopedPermission('grant-while-loading')
    resolveReloadOpen?.(makeFakeDomain())
    await Promise.all([reloadSdFiber, readyDuringReload, revokeDuringReload])
    currentSdFiber = await reloadSdFiber

    // Detaching StorageDomain during revocations.put completes cleanly without mutating detached state or closing twice.
    onPutTrigger = async () => {
      onPutTrigger = undefined
      await currentSdFiber.dispose()
    }
    await ctxReload.permissionPresets.revokeScopedPermission('grant-detach-during-revoke')
    expect(ctxReload.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') })).toEqual([])

    // 7. Overlapping cold grant vs write-lease contention (`SessionAlreadyOwnedError`) & `whenTaskIdle`:
    //    - If session remains cold while another writer holds the lease -> clean rejection with zero staged/committed state.
    //    - If concurrent resume publishes the live session just as open('write') throws SessionAlreadyOwnedError,
    //      retry onto the live session cleanly.
    const leaseHome = tempDir('pp-lease-home-')
    const leaseWs = tempDir('pp-lease-ws-')
    const leaseId1 = SessionId('lease-held-cold')
    const leaseId2 = SessionId('lease-raced-live')
    const leaseWsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-lease'), { id: wsId('ws-lease'), path: leaseWs, sessionIds: [leaseId1, leaseId2] }],
    ])
    const leaseCtx = await bootSqlitePresetContext(leaseHome, leaseWs, leaseWsMap, now)
    for (const sid of [leaseId1, leaseId2]) {
      const prep = leaseCtx.sessions.prepare(sid, { meta: { cwd: leaseWs } })
      const h = await leaseCtx.sessionPersistence.create(prep.header)
      await h.flush()
      await h.close()
    }

    // whenTaskIdle resolves immediately when no mutation is queued and waits while a cold grant is in-flight.
    await leaseCtx.permissionPresets.whenTaskIdle(leaseId1)
    let releaseSlowOpen: (() => void) | undefined
    let openEntered: (() => void) | undefined
    const openEnteredPromise = new Promise<void>((resolve) => { openEntered = resolve })
    const origLeaseOpen = leaseCtx.sessionPersistence.open.bind(leaseCtx.sessionPersistence)
    let slowOnce = true
    leaseCtx.sessionPersistence.open = async (sid, access, opts) => {
      if (sid === leaseId1 && access === 'write' && slowOnce) {
        slowOnce = false
        openEntered?.()
        await new Promise<void>((resolve) => { releaseSlowOpen = resolve })
      }
      return origLeaseOpen(sid, access, opts)
    }
    const inFlightGrant = leaseCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-lease'),
      sessionId: leaseId1,
      ttlMs: 60_000,
    })
    await openEnteredPromise
    let idleResolved = false
    const idleWaiter = leaseCtx.permissionPresets.whenTaskIdle(leaseId1).then(() => { idleResolved = true })
    await Promise.resolve()
    expect(idleResolved).toBe(false)
    releaseSlowOpen?.()
    const slowGrant = await inFlightGrant
    await idleWaiter
    expect(idleResolved).toBe(true)
    leaseCtx.sessionPersistence.open = origLeaseOpen

    // External writer holds write lease on cold session -> rejects SessionAlreadyOwnedError with zero staged/new grants!
    const heldHandle = await leaseCtx.sessionPersistence.open(leaseId1, 'write')
    await expect(leaseCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-lease'),
      sessionId: leaseId1,
      ttlMs: 60_000,
    })).rejects.toThrow(/already owned/)
    expect(leaseCtx.permissionPresets.listScopedPermissions({ sessionId: leaseId1 }).map(g => g.grantId))
      .toEqual([slowGrant.grantId])
    await heldHandle.close()

    // Concurrent resume acquires write lease and publishes session right when
    // open('write') rejects SessionAlreadyOwnedError -> commits on live session.
    const lease2Writer = await leaseCtx.sessionPersistence.open(leaseId2, 'write')
    let live2: ReturnType<typeof leaseCtx.sessions.create> | undefined
    leaseCtx.sessionPersistence.open = async (sid, access, opts) => {
      if (sid === leaseId2 && access === 'write') {
        live2 = leaseCtx.sessions.create(leaseId2, { meta: { cwd: leaseWs } })
      }
      return origLeaseOpen(sid, access, opts)
    }
    const racedResumeGrant = await leaseCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-lease'),
      sessionId: leaseId2,
      ttlMs: 60_000,
    })
    leaseCtx.sessionPersistence.open = origLeaseOpen
    expect(live2).toBeDefined()
    expect(leaseCtx.sandboxPolicy.activeScopedGrants(live2!).map(g => g.grantId)).toEqual([racedResumeGrant.grantId])
    await lease2Writer.close()

    // 8. registerSessionResumeWaiter, pendingTaskGrant, and optional sessionController coordination wiring.
    expect(leaseCtx.permissionPresets.pendingTaskGrant(leaseId1)).toBeUndefined()
    // Non-coordinator or partial sessionController services are ignored safely.
    const badCtrlFiber = await leaseCtx.plugin((c) => {
      c.provide('sessionController', null as never)
    })
    await badCtrlFiber.dispose()
    const partialCtrlFiber = await leaseCtx.plugin((c) => {
      c.provide('sessionController', { registerPreResumeWaiter: () => () => {} } as never)
    })
    await partialCtrlFiber.dispose()

    let registeredPreResume: ((sid: SessionId) => Promise<void> | undefined) | undefined
    let preResumeDisposed = false
    let releaseSimulatedResume: (() => void) | undefined
    let simulatedResumePromise: Promise<void> | undefined
    let resolveResumeChecked: (() => void) | undefined
    const resumeChecked = new Promise<void>((resolve) => { resolveResumeChecked = resolve })
    const coordCtrlFiber = await leaseCtx.plugin((c) => {
      c.provide('sessionController', {
        registerPreResumeWaiter(waiter: (sid: SessionId) => Promise<void> | undefined) {
          registeredPreResume = waiter
          return () => { preResumeDisposed = true }
        },
        activeResumeOf(sid: SessionId) {
          if (sid === leaseId1 && simulatedResumePromise !== undefined) {
            resolveResumeChecked?.()
            return simulatedResumePromise
          }
          return undefined
        },
      } as never)
    })
    expect(registeredPreResume).toBeTypeOf('function')
    expect(registeredPreResume?.(leaseId1)).toBeUndefined()

    // While simulated resume is active, a cold task grant waits for activeResumeOf before opening the writer.
    simulatedResumePromise = new Promise<void>((resolve) => { releaseSimulatedResume = resolve })
    let openCalledDuringResume = false
    leaseCtx.sessionPersistence.open = async (sid, access, opts) => {
      if (sid === leaseId1 && access === 'write') openCalledDuringResume = true
      return origLeaseOpen(sid, access, opts)
    }
    const offIdleResumeWaiter = leaseCtx.permissionPresets.registerSessionResumeWaiter(() => undefined)
    const waitedGrant = leaseCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-lease'),
      sessionId: leaseId1,
      ttlMs: 60_000,
    })
    await resumeChecked
    expect(leaseCtx.permissionPresets.pendingTaskGrant(leaseId1)).toBeDefined()
    expect(registeredPreResume?.(leaseId1)).toBeDefined()
    expect(openCalledDuringResume).toBe(false)
    simulatedResumePromise = undefined
    releaseSimulatedResume?.()
    const afterResumeGrant = await waitedGrant
    expect(openCalledDuringResume).toBe(true)
    expect(afterResumeGrant.capabilities).toEqual(['command'])
    leaseCtx.sessionPersistence.open = origLeaseOpen
    offIdleResumeWaiter()
    await coordCtrlFiber.dispose()
    expect(preResumeDisposed).toBe(true)

    // 9. Cold task grants distinguish ordinary user forks (parentSession set, origin/delegationDepth unset)
    // from delegated subagents (origin === 'subagent' or delegationDepth > 0).
    const forkId = SessionId('cold-user-fork')
    const forkSession = leaseCtx.sessions.create(forkId, {
      meta: { cwd: leaseWs, parentSession: leaseId1, isSeeded: true },
      seed: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
    })
    const forkWriter = await leaseCtx.sessionPersistence.create(forkSession.header, {
      inheritedEventCount: SessionLogOffset(1),
    })
    await forkWriter.append(forkSession.snapshotEvents())
    await forkWriter.close()
    // Ensure forkSession is cold by running against a fresh store context over the same persistence root.
    const forkOnlyCtx = new Context()
    cleanups.push(() => forkOnlyCtx.fiber.dispose())
    await forkOnlyCtx.plugin(SessionStore)
    await forkOnlyCtx.plugin(SessionProjectionRegistry)
    await forkOnlyCtx.plugin(JsonlSessionPersistence, { root: join(leaseHome, 'sessions') })
    await forkOnlyCtx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: leaseWs })
    forkOnlyCtx.provide('approval', { config: { policy: 'never' }, setPolicy: () => {} } as never)
    forkOnlyCtx.provide('shell', { sandboxMode: 'read-only' } as never)
    forkOnlyCtx.provide('fs', { sandboxMode: 'read-only' } as never)
    forkOnlyCtx.provide('sandbox', {
      confine: async (argv: readonly string[]) => ({
        argv: [...argv],
        enforcement: 'full' as const,
        denialSignatures: [],
        runnerFailureRules: [],
      }),
    } as never)
    forkOnlyCtx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => (id === wsId('ws-lease') ? { id, path: leaseWs, sessionIds: [forkId] } : undefined),
      list: () => [{ id: wsId('ws-lease'), path: leaseWs, sessionIds: [forkId] }],
      archivedSessionIds: [],
    } as never)
    await forkOnlyCtx.plugin(PermissionPresetService, {
      defaultPreset: 'read-only',
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'never' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      },
    })
    const coldForkGrant = await forkOnlyCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-lease'),
      sessionId: forkId,
      ttlMs: 60_000,
    })
    expect(coldForkGrant.sessionId).toBe(forkId)

    // Cold delegated subagent identified by delegationDepth > 0 OR origin === 'subagent' MUST still reject.
    const depthChildId = SessionId('cold-depth-subagent')
    const depthHandle = await forkOnlyCtx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: depthChildId,
      createdAt: 1,
      cwd: leaseWs,
      isSeeded: false,
      delegationDepth: 1,
    })
    await depthHandle.flush()
    await depthHandle.close()
    await expect(forkOnlyCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-lease'),
      sessionId: depthChildId,
      ttlMs: 60_000,
    })).rejects.toThrow(/delegated subagent/)

    const originChildId = SessionId('cold-origin-subagent')
    const originHandle = await forkOnlyCtx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: originChildId,
      createdAt: 1,
      cwd: leaseWs,
      isSeeded: false,
      origin: 'subagent',
    })
    await originHandle.flush()
    await originHandle.close()
    await expect(forkOnlyCtx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-lease'),
      sessionId: originChildId,
      ttlMs: 60_000,
    })).rejects.toThrow(/delegated subagent/)
  })

  it('enforces authoritative active workspace membership across detach, archive, unattached pre-workspace sessions, delegated children, user forks, and restore/reattach', async () => {
    const dshHome = tempDir('pp-member-home-')
    const wsADir = tempDir('pp-member-wsa-')
    const wsBDir = tempDir('pp-member-wsb-')
    const now = 670_000
    const activeId = SessionId('member-active')
    const unattachedId = SessionId('member-unattached')
    const coldDetachedId = SessionId('member-cold-detached')
    const coldArchivedId = SessionId('member-cold-archived')
    const forkId = SessionId('member-user-fork')
    const wsAEntry = { id: wsId('ws-a'), path: wsADir, sessionIds: [activeId, coldDetachedId, coldArchivedId, forkId] as SessionId[] }
    const wsBEntry = { id: wsId('ws-b'), path: wsBDir, sessionIds: [] as SessionId[] }
    const wsMap = new Map<WorkspaceId, { id: WorkspaceId; path: string; sessionIds: SessionId[] }>([
      [wsId('ws-a'), wsAEntry],
      [wsId('ws-b'), wsBEntry],
    ])
    const archived: SessionId[] = []

    const ctx = await bootSqlitePresetContext(dshHome, wsADir, wsMap, now, archived)
    const activeSess = ctx.sessions.create(activeId, { meta: { cwd: wsADir } })
    const activeH = await ctx.sessionPersistence.create(activeSess.header)
    await activeH.append(activeSess.snapshotEvents())
    await activeH.flush()

    const unattachedSess = ctx.sessions.create(unattachedId, { meta: { cwd: wsADir } })
    const forkSess = ctx.sessions.create(forkId, {
      meta: { cwd: wsADir, parentSession: activeId, isSeeded: true },
      seed: [{ type: 'turn/start', seq: SessionSeq(0), time: now, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
    })

    for (const cid of [coldDetachedId, coldArchivedId]) {
      const prep = ctx.sessions.prepare(cid, { meta: { cwd: wsADir } })
      const h = await ctx.sessionPersistence.create(prep.header)
      await h.flush()
      await h.close()
    }

    // Issue workspace grant + active task grant + delegated child inheriting both.
    const wsGrant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      ttlMs: 60_000,
    })
    const taskGrant = await ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      sessionId: activeId,
      ttlMs: 60_000,
    })
    const delegatedChild = ctx.sessions.create(SessionId('member-subagent'), {
      meta: { cwd: wsADir, origin: 'subagent', parentSession: activeId, delegationDepth: 1 },
    })
    setScopedPermissionGrants(delegatedChild, [
      { ...wsGrant, source: 'delegation' },
      { ...taskGrant, sessionId: delegatedChild.id, delegatedFromSessionId: activeId, source: 'delegation' },
    ], 'delegation')

    // Active owner, delegated child, and user fork work as expected; unattached directory-only session stays read-only.
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: forkSess, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: forkSess, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: unattachedSess, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: unattachedId })).toEqual([])
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: delegatedChild.id })).toEqual([])
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: activeId }).map(g => g.grantId).sort())
      .toEqual([taskGrant.grantId, wsGrant.grantId].sort())

    // Unattached live session cannot receive a task grant.
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: unattachedId,
      ttlMs: 60_000,
    })).rejects.toThrow(/not an active member/)

    // Detaching activeSess revokes its grants AND its delegated child's grants, while user fork keeps workspace grant!
    wsAEntry.sessionIds = wsAEntry.sessionIds.filter(id => id !== activeId)
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: forkSess, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([wsGrant.grantId])
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: activeId })).toEqual([])
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: activeId,
      ttlMs: 60_000,
    })).rejects.toThrow(/not an active member/)

    // Reattaching activeSess restores unexpired unrevoked grants and listing for owner and delegated child.
    wsAEntry.sessionIds.push(activeId)
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId).sort())
      .toEqual([taskGrant.grantId, wsGrant.grantId].sort())

    // Archiving activeSess immediately drops owner + delegated child grants while keeping fork active.
    archived.push(activeId)
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: forkSess, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([wsGrant.grantId])
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: activeId,
      ttlMs: 60_000,
    })).rejects.toThrow(/archived/)

    // Unarchiving activeSess restores unexpired unrevoked grants cleanly.
    archived.splice(0, archived.length)
    expect(ctx.sandboxPolicy.resolve({ session: activeSess, capability: 'command' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: delegatedChild, capability: 'command' }).mode).toBe('workspace-write')

    // Cold detached and cold archived sessions reject new task grants without mutating disk.
    wsAEntry.sessionIds = wsAEntry.sessionIds.filter(id => id !== coldDetachedId)
    archived.push(coldArchivedId)
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: coldDetachedId,
      ttlMs: 60_000,
    })).rejects.toThrow(/not an active member/)
    await expect(ctx.permissionPresets.grantScopedPermission({
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      sessionId: coldArchivedId,
      ttlMs: 60_000,
    })).rejects.toThrow(/archived/)

    // Live-owner consistency checks in listScopedPermissions: delegated, mismatched cwd, and bound mismatch.
    wsAEntry.sessionIds.push(delegatedChild.id)
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: delegatedChild.id })).toEqual([])
    const badCwdId = SessionId('member-bad-cwd')
    ctx.sessions.create(badCwdId, { meta: { cwd: wsBDir } })
    wsAEntry.sessionIds.push(badCwdId)
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: badCwdId })).toEqual([])
    const disposeForeignBound = ctx.sandboxPolicy.registerSessionWorkspaceResolver(
      sess => (sess.id === activeId ? wsId('ws-b') : undefined),
    )
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-a') }).map(g => g.grantId))
      .toEqual([wsGrant.grantId])
    expect(ctx.permissionPresets.listScopedPermissions({ sessionId: activeId })).toEqual([])
    disposeForeignBound()

    // Deleting workspace directory causes grantCanonical check to filter grants cleanly.
    const tmpDir = tempDir('pp-gone-ws-')
    wsMap.set(wsId('ws-gone'), { id: wsId('ws-gone'), path: tmpDir, sessionIds: [] })
    await ctx.permissionPresets.grantScopedPermission({
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-gone'),
      ttlMs: 60_000,
    })
    rmSync(tmpDir, { recursive: true, force: true })
    expect(ctx.permissionPresets.listScopedPermissions({ workspaceId: wsId('ws-gone') })).toEqual([])

    await activeH.close()
  })
})

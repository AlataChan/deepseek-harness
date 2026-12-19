/** Expiring task and workspace grants through PermissionPresetService with fail-closed confinement checks. */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, { type ScopedPermissionGrant } from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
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
    workspaces.delete(wsId('ws-a-2'))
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
      ctx.provide('workspaceRegistry', {
        get: (id: WorkspaceId) => wsMap.get(id),
        list: () => [...wsMap.values()],
      } as never)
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
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir, sessionIds: [SessionId('cold-task-1')] }],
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
})

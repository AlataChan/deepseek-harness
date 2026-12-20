/** Scoped expiring grants in SandboxPolicyService: live workspace check, expiry, revocation, and fail-closed confinement. */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import SandboxPolicyService, {
  setScopedPermissionGrants,
  type ScopedPermissionGrant,
} from '../src/index.ts'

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

describe('SandboxPolicyService scoped expiring grants', () => {
  it('elevates matching capability until expiry, keeps unscoped resolve unchanged, denies unrelated workspaces, and drops on resume after expiry', async () => {
    const wsADir = tempDir('sp-ws-a-')
    const wsBDir = tempDir('sp-ws-b-')
    let now = 10_000
    const liveWorkspaces = new Map<WorkspaceId, { id: WorkspaceId; path: string }>([
      [wsId('ws-a'), { id: wsId('ws-a'), path: wsADir }],
      [wsId('ws-b'), { id: wsId('ws-b'), path: wsBDir }],
    ])

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    cleanups.push(() => ctx.fiber.dispose())

    ctx.sandboxPolicy.setClock(() => now)
    ctx.sandboxPolicy.registerWorkspaceResolver((id) => {
      const found = liveWorkspaces.get(id)
      return found === undefined ? undefined : { workspaceId: found.id, canonicalPath: found.path }
    })
    const disposeProvider = ctx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: () => [],
      isRevoked: () => false,
      isConfinementSupported: () => true,
    })

    const sessionA = ctx.sessions.create(SessionId('sess-a'), { meta: { cwd: wsADir } })
    const sessionB = ctx.sessions.create(SessionId('sess-b'), { meta: { cwd: wsBDir } })

    const grant: ScopedPermissionGrant = {
      grantId: 'g-1',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: sessionA.id,
      grantedAt: now,
      expiresAt: now + 5_000,
    }
    setScopedPermissionGrants(sessionA, [grant])

    // Filesystem is elevated in Workspace A; command AND unspecified capability stay read-only!
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'command' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session: sessionA }).mode).toBe('read-only')

    // Even if copied onto another session or unrelated workspace, denied.
    setScopedPermissionGrants(sessionB, [grant])
    expect(ctx.sandboxPolicy.resolve({ session: sessionB, capability: 'filesystem' }).mode).toBe('read-only')

    // Workspace removal and re-add under a new WorkspaceId denies the old grant.
    liveWorkspaces.delete(wsId('ws-a'))
    liveWorkspaces.set(wsId('ws-a-readded'), { id: wsId('ws-a-readded'), path: wsADir })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('read-only')

    // Restore live workspace ws-a and verify exact expiry boundary (now >= expiresAt).
    liveWorkspaces.set(wsId('ws-a'), { id: wsId('ws-a'), path: wsADir })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('workspace-write')
    now = 15_000
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('read-only')

    // Resuming the session after expiry keeps standing read-only mode.
    const resumed = ctx.sessions.create(SessionId('sess-a-resumed'), {
      meta: { cwd: wsADir },
      seed: sessionA.snapshotEvents(),
    })
    expect(ctx.sandboxPolicy.resolve({ session: resumed, capability: 'filesystem' }).mode).toBe('read-only')

    // Disposing the sole grant provider fails closed immediately even for unexpired logged grants.
    now = 11_000
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('workspace-write')
    disposeProvider()
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).mode).toBe('read-only')
  })

  it('ignores non-confined danger-full-access grants even if forged in session events and fails closed when confinement is unsupported', async () => {
    const wsADir = tempDir('sp-confinement-')
    const now = 20_000
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    cleanups.push(() => ctx.fiber.dispose())

    ctx.sandboxPolicy.setClock(() => now)
    ctx.sandboxPolicy.registerWorkspaceResolver(id =>
      id === wsId('ws-a') ? { workspaceId: wsId('ws-a'), canonicalPath: wsADir } : undefined,
    )

    const sessionForged = ctx.sessions.create(SessionId('sess-forged'), { meta: { cwd: wsADir } })
    const forgedGrant: ScopedPermissionGrant = {
      grantId: 'g-unconfined',
      scope: 'task',
      mode: 'danger-full-access' as ScopedPermissionGrant['mode'],
      capabilities: ['filesystem', 'command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: sessionForged.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }
    expect(() => { setScopedPermissionGrants(sessionForged, [forgedGrant]) }).toThrow(/confined/)

    ctx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: () => [],
      isRevoked: () => false,
      isConfinementSupported: cap => cap !== 'command',
    })

    const sessionA = ctx.sessions.create(SessionId('sess-confine'), { meta: { cwd: wsADir } })
    setScopedPermissionGrants(sessionA, [{
      grantId: 'g-cmd',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: sessionA.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }])

    expect(() => ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'command' }))
      .toThrow(SandboxUnavailableError)
  })

  it('populates deniedWritableRoots dynamically for widened scoped grants while leaving standing workspace-write unchanged', async () => {
    const wsADir = tempDir('sp-deny-a-')
    const wsBDir = tempDir('sp-deny-b-')
    const wsCDir = tempDir('sp-deny-c-')
    const now = 30_000
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    cleanups.push(() => ctx.fiber.dispose())

    ctx.sandboxPolicy.setClock(() => now)
    const sessionA = ctx.sessions.create(SessionId('sess-deny-a'), { meta: { cwd: wsADir } })
    const archivedIds: SessionId[] = []
    const liveList: Array<{ id: WorkspaceId; path: string; sessionIds: SessionId[] }> = [
      { id: wsId('ws-a'), path: wsADir, sessionIds: [sessionA.id] },
      { id: wsId('ws-b'), path: wsBDir, sessionIds: [] },
    ]
    ctx.provide('workspaceRegistry', {
      list: () => liveList,
      get: (id: WorkspaceId) => liveList.find(item => item.id === id),
      get archivedSessionIds() {
        return archivedIds
      },
    } as never)
    ctx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: () => [],
      isRevoked: () => false,
      isConfinementSupported: () => true,
    })

    setScopedPermissionGrants(sessionA, [{
      grantId: 'g-a',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem', 'command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: sessionA.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }])

    // Widened from standing read-only -> excludes live registered wsB.
    const resolved1 = ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'command' })
    expect(resolved1.mode).toBe('workspace-write')
    expect(resolved1.deniedWritableRoots).toEqual([wsBDir])

    // Live registration of wsC immediately appears in deniedWritableRoots; removing wsB drops it.
    liveList.push({ id: wsId('ws-c'), path: wsCDir, sessionIds: [] })
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).deniedWritableRoots).toEqual([wsBDir, wsCDir])
    liveList.splice(1, 1)
    expect(ctx.sandboxPolicy.resolve({ session: sessionA, capability: 'filesystem' }).deniedWritableRoots).toEqual([wsCDir])

    // Ordinary standing workspace-write omits deniedWritableRoots completely.
    const standingCtx = new Context()
    await standingCtx.plugin(SessionStore)
    await standingCtx.plugin(SessionProjectionRegistry)
    await standingCtx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: wsADir })
    cleanups.push(() => standingCtx.fiber.dispose())
    standingCtx.sandboxPolicy.setClock(() => now)
    const ordinarySession = standingCtx.sessions.create(SessionId('sess-ordinary'), { meta: { cwd: wsADir } })
    liveList[0]!.sessionIds.push(ordinarySession.id)
    standingCtx.provide('workspaceRegistry', {
      list: () => liveList,
      get: (id: WorkspaceId) => liveList.find(item => item.id === id),
      get archivedSessionIds() {
        return archivedIds
      },
    } as never)
    standingCtx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: () => [],
      isRevoked: () => false,
      isConfinementSupported: () => true,
    })
    setScopedPermissionGrants(ordinarySession, [{
      grantId: 'g-noop',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: ordinarySession.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }])
    const ordinaryPolicy = standingCtx.sandboxPolicy.resolve({ session: ordinarySession, capability: 'command' })
    expect(ordinaryPolicy.mode).toBe('workspace-write')
    expect(ordinaryPolicy.deniedWritableRoots).toBeUndefined()
  })

  it('renders capability-specific sandbox:policy context, honors session-workspace resolvers, skips workspace grants on subagents, and dedupes logged grants', async () => {
    const wsADir = tempDir('sp-prompt-a-')
    const now = 40_000
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    type ContextSection = {
      name: string
      text: (input: { agent?: { session: ReturnType<typeof ctx.sessions.create> } }) => string
    }
    const contextSections: ContextSection[] = []
    ctx.provide('systemPrompt', {
      getContextOrder: () => 20,
      context: (section: ContextSection) => {
        contextSections.push(section)
        return () => {}
      },
    } as never)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    cleanups.push(() => ctx.fiber.dispose())

    ctx.sandboxPolicy.setClock(() => now)
    ctx.sandboxPolicy.registerWorkspaceResolver(id =>
      id === wsId('ws-a') ? { workspaceId: wsId('ws-a'), canonicalPath: wsADir } : undefined,
    )
    const disposeResolver = ctx.sandboxPolicy.registerSessionWorkspaceResolver(
      session => (session.id === SessionId('sess-prompt') ? wsId('ws-a') : undefined),
    )
    const wsGrant: ScopedPermissionGrant = {
      grantId: 'g-ws-dup',
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      grantedAt: now,
      expiresAt: now + 60_000,
    }
    ctx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: id => (id === wsId('ws-a') ? [wsGrant] : []),
      isRevoked: () => false,
      isConfinementSupported: () => true,
    })

    const session = ctx.sessions.create(SessionId('sess-prompt'), { meta: { cwd: wsADir } })
    const section = contextSections.find(item => item.name === 'sandbox:policy')
    expect(section).toBeDefined()

    // Workspace filesystem grant + duplicate in session log -> deduped cleanly, prompt lists filesystem only.
    setScopedPermissionGrants(session, [wsGrant])
    expect(ctx.sandboxPolicy.activeScopedGrants(session)).toHaveLength(1)
    expect(section!.text({ agent: { session } })).toContain('filesystem=workspace-write')
    expect(section!.text({ agent: { session } })).toContain('command=read-only')

    // Command-only grant (workspace grant excluded on subagent session; delegated child resolves active parent owner).
    const subagent = ctx.sessions.create(SessionId('sess-sub'), {
      meta: { cwd: wsADir, origin: 'subagent', parentSession: session.id, delegationDepth: 1 },
    })
    setScopedPermissionGrants(subagent, [{
      grantId: 'g-cmd-only',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: subagent.id,
      delegatedFromSessionId: session.id,
      grantedAt: now,
      expiresAt: now + 60_000,
      source: 'delegation',
    }], 'delegation')
    expect(ctx.sandboxPolicy.activeScopedGrants(subagent).map(g => g.grantId)).toEqual(['g-cmd-only'])
    expect(section!.text({ agent: { session: subagent } })).toContain('command=workspace-write')
    expect(section!.text({ agent: { session: subagent } })).toContain('filesystem=read-only')

    // Both capabilities active.
    setScopedPermissionGrants(session, [wsGrant, {
      grantId: 'g-cmd-both',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: session.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }])
    expect(section!.text({ agent: { session } })).toContain('filesystem=workspace-write, command=workspace-write')
    disposeResolver()
  })

  it('fails closed when no provider is registered or when isGrantActive rejects unwitnessed logged grants', async () => {
    const wsADir = tempDir('sp-witness-')
    const now = 50_000
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: wsADir })
    cleanups.push(() => ctx.fiber.dispose())

    ctx.sandboxPolicy.setClock(() => now)
    ctx.sandboxPolicy.registerWorkspaceResolver(id =>
      id === wsId('ws-a') ? { workspaceId: wsId('ws-a'), canonicalPath: wsADir } : undefined,
    )

    const session = ctx.sessions.create(SessionId('sess-witness'), { meta: { cwd: wsADir } })
    const unwitnessed: ScopedPermissionGrant = {
      grantId: 'g-unwitnessed',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: session.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }
    const witnessed: ScopedPermissionGrant = {
      grantId: 'g-witnessed',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId('ws-a'),
      workspacePath: wsADir,
      sessionId: session.id,
      grantedAt: now,
      expiresAt: now + 60_000,
    }
    setScopedPermissionGrants(session, [unwitnessed, witnessed])

    // Without any provider mounted, logged grants never elevate.
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('read-only')

    // With a witness-checking provider, only committed grants elevate; unwitnessed and revoked logged entries stay denied.
    const committedIds = new Set<string>(['g-witnessed'])
    const revokedIds = new Set<string>()
    const dispose = ctx.sandboxPolicy.registerScopedGrantProvider({
      listWorkspaceGrants: () => [],
      isRevoked: id => revokedIds.has(id),
      isGrantActive: grant => committedIds.has(grant.grantId),
      isConfinementSupported: () => true,
    })
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'filesystem' }).mode).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('workspace-write')

    // Explicitly revoked grant is rejected through isRevoked even if witnessed.
    revokedIds.add('g-witnessed')
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('read-only')
    revokedIds.delete('g-witnessed')

    // Session with missing cwd or no workspaceRegistry resolves cleanly without throwing.
    const noCwdSession = ctx.sessions.create(SessionId('sess-no-cwd'), { meta: {} })
    expect(ctx.sandboxPolicy.activeScopedGrants(noCwdSession, 'filesystem')).toEqual([])
    const unboundSession = ctx.sessions.create(SessionId('sess-no-reg'), { meta: { cwd: wsADir } })
    expect(ctx.sandboxPolicy.activeScopedGrants(unboundSession, 'filesystem')).toEqual([])

    // Disposing the provider drops witnessed elevation immediately.
    dispose()
    expect(ctx.sandboxPolicy.resolve({ session, capability: 'command' }).mode).toBe('read-only')
  })
})

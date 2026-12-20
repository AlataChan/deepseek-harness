/**
 * Tests for the sandbox-policy home: the deployment default (mode +
 * workspaceRoot) the service exposes, and the per-session `sandbox/mode`
 * override kit (fold + write path) every enforcing capability reads.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import SandboxPolicyService, {
  findActiveWorkspaceForOwner,
  isDelegatedSubagentHeader,
  isDelegatedSubagentSession,
  isScopedGrantActiveForSession,
  resolveActiveWorkspaceForOwner,
  resolveOriginatingSessionOwner,
  SANDBOX_MODES,
  scopedPermissionGrantSchema,
  setSandboxMode,
  setScopedPermissionGrants,
  widerSandboxMode,
  type ScopedPermissionGrant,
} from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

async function mounted(config: { mode?: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot?: string } = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, config)
  return ctx
}

function session(id: string, cwd?: string): Session {
  const sessionId = SessionId(id)
  return Session.create(sessionId, undefined, {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: 0,
    isSeeded: false,
    ...cwd === undefined ? {} : { cwd },
  })
}

function agentFor(activeSession: Session): Agent {
  return { session: activeSession } as unknown as Agent
}

async function policyContext(ctx: Context, activeSession: Session): Promise<string | undefined> {
  return (await ctx.systemPrompt.assemble({ agent: agentFor(activeSession) }))
    .contexts.find(context => context.name === 'sandbox:policy')?.text
}

describe('SandboxPolicyService', () => {
  it('defaults to read-only under the process cwd', async () => {
    const ctx = await mounted()
    expect(ctx.sandboxPolicy.defaultMode).toBe('read-only')
    expect(ctx.sandboxPolicy.workspaceRoot).toBe(resolve(process.cwd()))
  })

  it('preserves an absolute execution-world root without host path normalization', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/ws/../ws/./sub' })
    expect(ctx.sandboxPolicy.defaultMode).toBe('workspace-write')
    expect(ctx.sandboxPolicy.workspaceRoot).toBe('/ws/../ws/./sub')
  })

  it('rejects a relative deployment workspace root at load', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionProjectionRegistry)
      await expect(ctx.plugin(SandboxPolicyService, { workspaceRoot: 'relative/workspace' }))
        .rejects.toThrow('sandbox-policy: workspace root must be an absolute execution-world path')
      expect(ctx.get('sandboxPolicy')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolves the deployment policy for an agentless call', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    expect(ctx.sandboxPolicy.resolve()).toEqual({
      mode: 'workspace-write',
      workspaceRoot: '/fallback',
    })
  })

  it('resolves each session mode and cwd together without changing the fallback', async () => {
    const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })
    const first = session('sess-first', '/projects/first')
    const second = session('sess-second', '/projects/second')
    setSandboxMode(second, 'read-only')

    expect(ctx.sandboxPolicy.resolve({ session: first })).toEqual({
      mode: 'workspace-write',
      workspaceRoot: '/projects/first',
      sessionId: 'sess-first',
    })
    expect(ctx.sandboxPolicy.resolve({ session: second })).toEqual({
      mode: 'read-only',
      workspaceRoot: '/projects/second',
      sessionId: 'sess-second',
    })
    expect(ctx.sandboxPolicy.overrideOf(first)).toBeUndefined()
    expect(ctx.sandboxPolicy.overrideOf(second)).toBe('read-only')
    expect(ctx.sandboxPolicy.resolve()).toEqual({
      mode: 'workspace-write',
      workspaceRoot: '/fallback',
    })
  })

  it.skipIf(process.platform === 'win32')('preserves symlink-sensitive session cwd for its enforcing provider', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-policy-cwd-'))
    try {
      const lexical = join(root, 'lexical')
      const physical = join(root, 'physical')
      const child = join(physical, 'child')
      mkdirSync(lexical)
      mkdirSync(child, { recursive: true })
      const link = join(lexical, 'link')
      symlinkSync(child, link, 'dir')
      const cwd = `${link}${sep}..`
      const ctx = await mounted({ mode: 'workspace-write', workspaceRoot: '/fallback' })

      expect(ctx.sandboxPolicy.resolve({ session: session('sess-symlink-parent', cwd) })).toEqual({
        mode: 'workspace-write',
        workspaceRoot: cwd,
        sessionId: 'sess-symlink-parent',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets an approved mode outrank the session mode while retaining its root', async () => {
    const ctx = await mounted({ workspaceRoot: '/fallback' })
    const active = session('sess-approved', '/projects/approved')
    setSandboxMode(active, 'read-only')
    expect(ctx.sandboxPolicy.resolve({ session: active, mode: 'danger-full-access' })).toEqual({
      mode: 'danger-full-access',
      workspaceRoot: '/projects/approved',
      sessionId: 'sess-approved',
    })
  })

  it('uses the configured root when a session has no cwd', async () => {
    const ctx = await mounted({ workspaceRoot: '/fallback' })
    expect(ctx.sandboxPolicy.resolve({ session: session('sess-no-cwd') }).workspaceRoot).toBe('/fallback')
  })

  it('rejects a mode outside the closed vocabulary at load', async () => {
    const ctx = new Context()
    // Config validation runs when the fiber activates, and the policy seam
    // requires the projection registry (mandatory injection) to activate.
    await ctx.plugin(SessionProjectionRegistry)
    // schemastery rejects the union violation when the plugin loads.
    await expect(ctx.plugin(SandboxPolicyService, { mode: 'yolo' as never })).rejects.toThrow()
  })

  it('disposes the service and context contribution from a child fiber (HMR safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = await ctx.plugin(SandboxPolicyService, {})
    expect(ctx.sandboxPolicy).toBeDefined()
    expect(await policyContext(ctx, session('sess-hmr'))).toContain('read-only')
    await fiber.dispose()
    expect(ctx.get('sandboxPolicy')).toBeUndefined()
    expect((await ctx.systemPrompt.assemble()).contexts.find(context => context.name === 'sandbox:policy')).toBeUndefined()
  })
})

describe('sandbox:policy request context', () => {
  async function promptMounted(config: { mode?: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot?: string } = {}): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, config)
    return ctx
  }

  it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('renders the exact %s policy without a capability inventory', async (mode) => {
    const ctx = await promptMounted({ mode, workspaceRoot: '/fallback' })
    const workspaceRoot = '/projects/../projects/current'
    const expected = {
      'read-only': 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.',
      'workspace-write': `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(workspaceRoot)}. Some platform temporary areas may also be writable.`,
      'danger-full-access': 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.',
    } as const

    expect(await policyContext(ctx, session(`sess-${mode}`, '/projects/../projects/current'))).toBe(expected[mode])
  })

  it('keeps the complete rendered prompt byte-stable across TMPDIR changes', async () => {
    const ctx = await promptMounted({ mode: 'workspace-write' })
    const active = session('sess-tmpdir-stability', '/projects/current')
    const previous = process.env.TMPDIR
    try {
      process.env.TMPDIR = '/tmp/first-host-temp'
      const firstAssembly = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
      const firstPrompt = renderPrompt(firstAssembly)
      const firstContext = renderContextSnapshot(firstAssembly)
      process.env.TMPDIR = '/tmp/second-host-temp'
      const secondAssembly = await ctx.systemPrompt.assemble({ agent: agentFor(active) })
      expect(renderPrompt(secondAssembly)).toBe(firstPrompt)
      expect(renderContextSnapshot(secondAssembly)).toBe(firstContext)
      expect(firstContext).not.toContain('host-temp')
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
  })

  it('reflects the latest durable switch on the next assembly and stays byte-stable otherwise', async () => {
    const ctx = await promptMounted()
    const active = session('sess-switch', '/projects/current')
    const first = await policyContext(ctx, active)
    expect(await policyContext(ctx, active)).toBe(first)

    setSandboxMode(active, 'danger-full-access')
    const danger = await policyContext(ctx, active)
    expect(danger).toBe('Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.')
    expect(await policyContext(ctx, active)).toBe(danger)

    setSandboxMode(active, 'workspace-write')
    expect(await policyContext(ctx, active)).toBe(`Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify('/projects/current')}. Some platform temporary areas may also be writable.`)
  })

  it('reconstructs resumed policy from the session log and omits diagnostics without an agent', async () => {
    const active = session('sess-resume', '/projects/current')
    setSandboxMode(active, 'workspace-write')
    const resumed = Session.create(active.id, active.snapshotEvents(), active.header)
    const ctx = await promptMounted({ mode: 'read-only' })

    expect(await policyContext(ctx, resumed)).toContain('workspace-write')
    expect((await ctx.systemPrompt.assemble()).contexts.find(context => context.name === 'sandbox:policy')?.text).toBe('')
  })
})

describe('the sandbox/mode session kit', () => {
  it('SANDBOX_MODES lists every mode for advertisement and validation', () => {
    expect(SANDBOX_MODES).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
  })

  it('the sandboxMode projection folds to the last switch, or null without one', async () => {
    const ctx = await mounted()
    const session = Session.create(SessionId('sess-fold'))
    // oxlint-disable-next-line typescript/no-deprecated -- legacy projection key read kept
    expect(ctx.sessionProjections.stateOf(session, 'sandboxMode')).toBeNull()
    setSandboxMode(session, 'workspace-write')
    setSandboxMode(session, 'read-only')
    // oxlint-disable-next-line typescript/no-deprecated -- legacy projection key read kept
    expect(ctx.sessionProjections.stateOf(session, 'sandboxMode')).toBe('read-only')
  })

  it('setSandboxMode appends exactly one sandbox/mode event per switch', () => {
    const session = Session.create(SessionId('sess-write'))
    setSandboxMode(session, 'danger-full-access')
    const modeEvents = session.snapshotEvents().filter(e => e.type === 'sandbox/mode')
    expect(modeEvents).toHaveLength(1)
    expect(modeEvents[0]?.data).toEqual({ mode: 'danger-full-access' })
  })

  it('enforces scoped grant schema, workspace resolvers, deduplication, and fail-closed checks', async () => {
    const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'sb-policy-a-')))
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'sb-policy-b-')))
    const dirMissing = join(dirA, 'does-not-exist')
    try {
      const wsA = brandString<WorkspaceId>('ws-a')
      const wsB = brandString<WorkspaceId>('ws-b')
      const s1 = session('sess-scoped-1', dirA)
      const sUnmatched = session('sess-scoped-unmatched', dirB)

      // Schema parses delegatedFromSessionId and source: 'delegation'; widerSandboxMode preserves wider left operand.
      const parsedWs = scopedPermissionGrantSchema.parse({
        grantId: 'g-ws-schema',
        scope: 'workspace',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsA,
        workspacePath: dirA,
        grantedAt: 10,
        expiresAt: 100,
      })
      expect(parsedWs.sessionId).toBeUndefined()
      const parsedTask = scopedPermissionGrantSchema.parse({
        grantId: 'g-task',
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsA,
        workspacePath: dirA,
        sessionId: s1.id,
        grantedAt: 10,
        expiresAt: 100,
      })
      const parsedDelegated = scopedPermissionGrantSchema.parse({
        grantId: 'g-del',
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsA,
        workspacePath: dirA,
        sessionId: SessionId('child-1'),
        delegatedFromSessionId: s1.id,
        grantedAt: 10,
        expiresAt: 100,
        source: 'delegation',
      })
      expect(parsedDelegated.delegatedFromSessionId).toBe(s1.id)
      expect(parsedDelegated.source).toBe('delegation')
      expect(widerSandboxMode('danger-full-access', 'read-only')).toBe('danger-full-access')
      expect(isDelegatedSubagentHeader({ origin: 'subagent' })).toBe(true)
      expect(isDelegatedSubagentHeader({ delegationDepth: 1 })).toBe(true)
      expect(isDelegatedSubagentHeader({})).toBe(false)
      expect(isDelegatedSubagentSession(s1)).toBe(false)
      setScopedPermissionGrants(s1, [parsedTask, parsedTask])

      const resolveWs = (id: WorkspaceId) => (
        id === wsA
          ? { workspaceId: wsA, canonicalPath: dirA, sessionIds: [s1.id], archivedSessionIds: [] }
          : undefined
      )
      const baseOpts = {
        sessionId: s1.id,
        sessionCanonicalCwd: dirA,
        now: 50,
        capability: 'filesystem' as const,
        resolveWorkspace: resolveWs,
        isRevoked: () => false,
      }
      expect(isScopedGrantActiveForSession(parsedTask, baseOpts)).toBe(true)
      expect(isScopedGrantActiveForSession({ ...parsedTask, mode: 'danger-full-access' as ScopedPermissionGrant['mode'] }, baseOpts)).toBe(false)
      expect(isScopedGrantActiveForSession(parsedTask, { ...baseOpts, boundWorkspaceId: wsB })).toBe(false)
      expect(isScopedGrantActiveForSession(parsedTask, { ...baseOpts, sessionCanonicalCwd: undefined })).toBe(false)
      expect(isScopedGrantActiveForSession({ ...parsedTask, workspacePath: dirMissing }, baseOpts)).toBe(false)
      expect(isScopedGrantActiveForSession({ ...parsedTask, workspacePath: dirB }, baseOpts)).toBe(false)
      expect(isScopedGrantActiveForSession(parsedTask, { ...baseOpts, sessionCanonicalCwd: dirB })).toBe(false)
      // Non-delegated session cannot elevate from a delegation-sourced grant; delegated grant requires matching owner.
      expect(isScopedGrantActiveForSession({ ...parsedDelegated, sessionId: s1.id }, baseOpts)).toBe(false)
      expect(isScopedGrantActiveForSession(parsedDelegated, {
        ...baseOpts,
        sessionId: SessionId('child-1'),
        delegated: true,
      })).toBe(false)
      expect(isScopedGrantActiveForSession(parsedDelegated, {
        ...baseOpts,
        sessionId: SessionId('child-1'),
        delegated: true,
        ownerSessionId: SessionId('other-owner'),
      })).toBe(false)
      expect(isScopedGrantActiveForSession(parsedDelegated, {
        ...baseOpts,
        sessionId: SessionId('child-1'),
        delegated: true,
        ownerSessionId: s1.id,
      })).toBe(true)
      // Archived or detached owner denies active grant immediately.
      expect(isScopedGrantActiveForSession(parsedDelegated, {
        ...baseOpts,
        sessionId: SessionId('child-1'),
        delegated: true,
        ownerSessionId: s1.id,
        resolveWorkspace: () => ({ workspaceId: wsA, canonicalPath: dirA, sessionIds: [s1.id], archivedSessionIds: [s1.id] }),
      })).toBe(false)
      expect(isScopedGrantActiveForSession(parsedDelegated, {
        ...baseOpts,
        sessionId: SessionId('child-1'),
        delegated: true,
        ownerSessionId: s1.id,
        resolveWorkspace: () => ({ workspaceId: wsA, canonicalPath: dirA, sessionIds: [], archivedSessionIds: [] }),
      })).toBe(false)

      // Shared membership helpers validate live path, archive set, and active sessionIds.
      const mockRegistry = {
        get: (id: WorkspaceId) => (
          id === wsA
            ? { id: wsA, path: dirA, sessionIds: [s1.id] }
            : id === wsB
              ? { id: wsB, path: dirMissing, sessionIds: [sUnmatched.id] }
              : undefined
        ),
        list: () => [
          { id: wsA, path: dirA, sessionIds: [s1.id] },
          { id: wsB, path: dirMissing, sessionIds: [sUnmatched.id] },
        ],
        archivedSessionIds: [SessionId('archived-owner')],
      }
      expect(resolveActiveWorkspaceForOwner(mockRegistry, wsA, s1.id)?.workspaceId).toBe(wsA)
      expect(resolveActiveWorkspaceForOwner(mockRegistry, brandString<WorkspaceId>('ws-missing'), s1.id)).toBeUndefined()
      expect(resolveActiveWorkspaceForOwner(mockRegistry, wsB, sUnmatched.id)).toBeUndefined()
      expect(resolveActiveWorkspaceForOwner(mockRegistry, wsA, SessionId('archived-owner'))).toBeUndefined()
      expect(resolveActiveWorkspaceForOwner(mockRegistry, wsA, sUnmatched.id)).toBeUndefined()
      expect(findActiveWorkspaceForOwner(mockRegistry, s1.id)?.workspaceId).toBe(wsA)
      expect(findActiveWorkspaceForOwner(mockRegistry, SessionId('archived-owner'))).toBeUndefined()
      expect(findActiveWorkspaceForOwner(mockRegistry, sUnmatched.id)).toBeUndefined()
      expect(findActiveWorkspaceForOwner(mockRegistry, SessionId('not-attached'))).toBeUndefined()

      const ctx = await mounted({ mode: 'read-only', workspaceRoot: dirA })
      await ctx.plugin(SessionStore)
      const restoreClock = ctx.sandboxPolicy.setClock(() => 50)
      restoreClock()
      const resetDefaultClock = ctx.sandboxPolicy.setClock()
      expect(ctx.sandboxPolicy.now()).toBeGreaterThan(0)
      resetDefaultClock()
      ctx.sandboxPolicy.setClock(() => 50)

      // Without workspaceRegistry, unattached session resolves no active grants.
      expect(ctx.sandboxPolicy.activeScopedGrants(sUnmatched, 'filesystem')).toEqual([])

      // Register grant provider before workspace resolver / registry so resolveLiveWorkspace fails closed without registry.
      const wsGrant: ScopedPermissionGrant = {
        grantId: 'g-ws-dyn',
        scope: 'workspace',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsA,
        workspacePath: dirA,
        grantedAt: 10,
        expiresAt: 100,
      }
      ctx.sandboxPolicy.registerScopedGrantProvider({
        listWorkspaceGrants: id => (id === wsA ? [wsGrant] : []),
        isRevoked: () => false,
      })
      expect(ctx.sandboxPolicy.activeScopedGrants(s1, 'filesystem')).toEqual([])

      // Register workspace resolver + disposer, session workspace resolver, and workspaceRegistry.
      const disposeWsResolver = ctx.sandboxPolicy.registerWorkspaceResolver(resolveWs)
      const archivedIds: SessionId[] = []
      const wsAMembers: SessionId[] = [s1.id]
      ctx.provide('workspaceRegistry', {
        get: (id: WorkspaceId) => (id === wsA ? { id: wsA, path: dirA, sessionIds: wsAMembers } : undefined),
        list: () => [{ id: wsA, path: dirA, sessionIds: wsAMembers }],
        get archivedSessionIds() {
          return archivedIds
        },
      } as never)
      const disposeSessResolver = ctx.sandboxPolicy.registerSessionWorkspaceResolver(() => undefined)

      // Deduplicates duplicate logged grants AND merges dynamic workspace grants; boundWorkspaceOf finds registry membership.
      const active = ctx.sandboxPolicy.activeScopedGrants(s1, 'filesystem')
      expect(active.map(g => g.grantId)).toEqual(['g-task', 'g-ws-dyn'])
      expect(ctx.sessionProjections.snapshot(s1, ['scopedGrants']).values.scopedGrants).toHaveLength(2)
      expect(ctx.sandboxPolicy.boundWorkspaceOf(s1)).toBe(wsA)
      // Unmatched cwd returns empty cleanly.
      expect(ctx.sandboxPolicy.activeScopedGrants(sUnmatched, 'filesystem')).toEqual([])
      // Unattached directory-only session (not in workspace.sessionIds) receives ZERO workspace grants!
      const sUnbound = session('sess-unbound-cwd', dirA)
      expect(ctx.sandboxPolicy.activeScopedGrants(sUnbound, 'filesystem')).toEqual([])

      // resolveOriginatingSessionOwner handles non-delegated, depth-1 live/cold, depth-2 live/cold, missing parent, and cycles.
      const liveParent = ctx.sessions.create(SessionId('owner-live'), { meta: { cwd: dirA } })
      const liveChild1 = ctx.sessions.create(SessionId('child-d1'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: liveParent.id, delegationDepth: 1 },
      })
      const liveChild2 = ctx.sessions.create(SessionId('child-d2'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: liveChild1.id, delegationDepth: 2 },
      })
      const coldParentChild = ctx.sessions.create(SessionId('child-cold-parent'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: SessionId('cold-owner') },
      })
      const coldD2Child = ctx.sessions.create(SessionId('child-cold-d2'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: SessionId('cold-mid'), delegationDepth: 2 },
      })
      const orphanChild = ctx.sessions.create(SessionId('child-orphan'), {
        meta: { cwd: dirA, origin: 'subagent', delegationDepth: 1 },
      })
      const cyclicA = ctx.sessions.create(SessionId('cyc-a'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: SessionId('cyc-b'), delegationDepth: 1 },
      })
      ctx.sessions.create(SessionId('cyc-b'), {
        meta: { cwd: dirA, origin: 'subagent', parentSession: SessionId('cyc-a'), delegationDepth: 1 },
      })
      const lookup = (id: SessionId) => ctx.sessions.get(id)
      expect(resolveOriginatingSessionOwner(liveParent, lookup)).toMatchObject({
        ownerSessionId: liveParent.id,
        delegated: false,
        lineageSessionIds: [liveParent.id],
      })
      expect(resolveOriginatingSessionOwner(liveChild2, lookup)).toMatchObject({
        ownerSessionId: liveParent.id,
        delegated: true,
        lineageSessionIds: [liveChild2.id, liveChild1.id, liveParent.id],
      })
      expect(resolveOriginatingSessionOwner(coldParentChild, lookup)).toMatchObject({
        ownerSessionId: SessionId('cold-owner'),
        delegated: true,
        lineageSessionIds: [coldParentChild.id, SessionId('cold-owner')],
      })
      expect(resolveOriginatingSessionOwner(coldD2Child, lookup)).toBeUndefined()
      expect(resolveOriginatingSessionOwner(orphanChild, lookup)).toBeUndefined()
      expect(resolveOriginatingSessionOwner(cyclicA, lookup)).toBeUndefined()
      expect(ctx.sandboxPolicy.activeScopedGrants(orphanChild, 'filesystem')).toEqual([])

      // Child whose bound workspace or cwd disagrees with its live originating owner fails closed.
      const wrongCwdChild = ctx.sessions.create(SessionId('child-wrong-cwd'), {
        meta: { cwd: dirB, origin: 'subagent', parentSession: liveParent.id, delegationDepth: 1 },
      })
      expect(ctx.sandboxPolicy.activeScopedGrants(wrongCwdChild, 'filesystem')).toEqual([])
      const disposeMismatch = ctx.sandboxPolicy.registerSessionWorkspaceResolver((sess) => {
        if (sess.id === liveChild1.id) return wsB
        if (sess.id === liveParent.id) return wsA
        return undefined
      })
      expect(ctx.sandboxPolicy.activeScopedGrants(liveChild1, 'filesystem')).toEqual([])
      disposeMismatch()

      // Non-delegated user fork whose seed carries a historical `source: 'delegation'`
      // workspace grant must neither self-authorize the delegation copy nor shadow
      // the live workspace grant by grantId.
      const forkOfSub = session('fork-of-sub', dirA)
      wsAMembers.push(forkOfSub.id)
      setScopedPermissionGrants(forkOfSub, [
        {
          grantId: wsGrant.grantId,
          scope: 'workspace',
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          workspaceId: wsA,
          workspacePath: dirA,
          grantedAt: 10,
          expiresAt: 100,
          source: 'delegation',
        },
        {
          grantId: 'g-task-del',
          scope: 'task',
          mode: 'workspace-write',
          capabilities: ['command'],
          workspaceId: wsA,
          workspacePath: dirA,
          sessionId: forkOfSub.id,
          delegatedFromSessionId: liveParent.id,
          grantedAt: 10,
          expiresAt: 100,
          source: 'delegation',
        },
      ], 'delegation')
      const disposeForkWs = ctx.sandboxPolicy.registerWorkspaceResolver(id => (
        id === wsA ? { workspaceId: wsA, canonicalPath: dirA, sessionIds: wsAMembers, archivedSessionIds: [] } : undefined
      ))
      disposeWsResolver()
      expect(ctx.sandboxPolicy.resolve({ session: forkOfSub, capability: 'filesystem' }).mode).toBe('workspace-write')
      expect(ctx.sandboxPolicy.resolve({ session: forkOfSub, capability: 'command' }).mode).toBe('read-only')
      disposeForkWs()

      // Direct pre-init activeScopedGrants returns empty safely when scopedGrants projection handle is not yet attached.
      const preInitCtx = new Context()
      const preInitPolicy = new SandboxPolicyService(preInitCtx, SandboxPolicyService.Config({ mode: 'read-only', workspaceRoot: dirA }))
      expect(preInitPolicy.activeScopedGrants(sUnbound, 'filesystem')).toEqual([])

      disposeSessResolver()
      disposeWsResolver()
      const sMissingWs = session('sess-missing-ws', dirB)
      setScopedPermissionGrants(sMissingWs, [{
        grantId: 'g-missing-ws',
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsB,
        workspacePath: dirB,
        sessionId: sMissingWs.id,
        grantedAt: 10,
        expiresAt: 100,
      }])
      expect(ctx.sandboxPolicy.activeScopedGrants(sMissingWs, 'filesystem')).toEqual([])
      await ctx.fiber.dispose()
    } finally {
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  })
})

/**
 * The sandbox POLICY home (`ctx.sandboxPolicy`): the single owner of the
 * deployment's sandbox fallbacks plus per-session resolution: the file-effect
 * {@link SandboxMode}, the `workspace-write` root, and the override kit (the
 * `sandbox/mode` event, its fold, and its write path; the fold is the
 * `sandboxMode` session-projection unit registered here, while the event and
 * write path come from `./session-mode.ts`).
 * Before each agent request, the owner also contributes the resolved policy to
 * the cache-safe runtime-context snapshot. The agent loop logs that snapshot as
 * model history, so replay reconstructs the same mode and root the enforcing
 * consumers resolve without rewriting the stable system prompt.
 *
 * Enforcing filesystem, one-shot bash, and terminal backends read the SAME
 * resolved policy here. The context describes that policy without inventorying
 * capabilities, while each backend retains its own enforcement dialect and each
 * tool owns its operation-specific denial and escalation guidance. The service
 * reads session state once at each operation boundary; executors and providers
 * remain session-free.
 *
 * @module @deepseek-ai/dsh-sandbox-policy
 */

import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z as zod } from 'zod'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { SandboxUnavailableError, canonicalPath, type SandboxExecutionPolicy, type SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  isDelegatedSubagentSession,
  isScopedGrantActiveForSession,
  resolveOriginatingSessionOwner,
  safeRealpathSync,
  scopedGrantsProjectionDefinition,
  widerSandboxMode,
  type LiveWorkspaceIdentity,
  type SandboxCapabilityKind,
  type ScopedGrantRuntimeProvider,
  type ScopedPermissionGrant,
  type SessionWorkspaceResolver,
  type WorkspaceIdentityResolver,
} from './scoped-grants.ts'

export { SANDBOX_MODES, setSandboxMode } from './session-mode.ts'
export {
  findActiveWorkspaceForOwner,
  isDelegatedSubagentHeader,
  isDelegatedSubagentSession,
  isScopedGrantActiveForSession,
  resolveActiveWorkspaceForOwner,
  resolveOriginatingSessionOwner,
  safeRealpathSync,
  scopedGrantsProjectionDefinition,
  scopedPermissionGrantSchema,
  setScopedPermissionGrants,
  widerSandboxMode,
} from './scoped-grants.ts'
export type {
  ConfinedScopedGrantMode,
  LiveWorkspaceIdentity,
  OriginatingSessionOwner,
  SandboxCapabilityKind,
  ScopedGrantRuntimeProvider,
  ScopedGrantScope,
  ScopedPermissionGrant,
  SessionWorkspaceResolver,
  WorkspaceIdentityResolver,
  WorkspaceMembershipRegistry,
} from './scoped-grants.ts'

/** Preserve execution-world spelling; enforcing providers resolve filesystem identity on their host. */
function resolveWorkspaceRoot(path: string): string {
  if (!isAbsolute(path)) throw new Error('sandbox-policy: workspace root must be an absolute execution-world path')
  return path
}

/** Render capability-specific runtime context when active scoped grants widen standing policy. */
function renderScopedPolicyContext(
  standing: SandboxExecutionPolicy,
  filesystemMode: SandboxMode,
  commandMode: SandboxMode,
): string {
  const details: string[] = []
  if (filesystemMode !== standing.mode) {
    details.push(`filesystem=${filesystemMode}`)
  }
  if (commandMode !== standing.mode) {
    details.push(`command=${commandMode}`)
  }
  return [
    `Standing DSH file policy: ${standing.mode}.`,
    `Active temporary confined grants inside session workspace ${JSON.stringify(standing.workspaceRoot)}: ${details.join(', ')}.`,
    `Effective per-capability policy right now: filesystem=${filesystemMode}, command=${commandMode} (persistent terminals remain at standing ${standing.mode}).`,
    'Temporary grants are strictly confined to this workspace and rechecked on every call until they expire or are revoked.',
  ].join(' ')
}

/** Render the policy without claiming which capabilities are mounted. */
function renderPolicyContext(policy: SandboxExecutionPolicy): string {
  switch (policy.mode) {
    case 'read-only':
      return 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.'
    case 'workspace-write':
      return `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(policy.workspaceRoot)}. Some platform temporary areas may also be writable.`
    case 'danger-full-access':
      return 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.'
    /* v8 ignore next 4 -- SandboxMode is a typed same-process closed union; this branch is only the static exhaustiveness guard. */
    default: {
      const mode: never = policy.mode
      throw new Error(`unreachable sandbox mode: ${String(mode)}`)
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sandboxPolicy: SandboxPolicyService
  }
}

/**
 * Plugin config: the deployment's sandbox default. All optional — `Config`
 * supplies the defaults (`mode: 'read-only'` is the fail-safe default; a
 * deployment that wants a workspace-writable agent opts in explicitly). The
 * runner choice is NOT here (it is the `ctx.sandbox` provider's config), nor
 * is any per-family knob: this is the one shared policy home.
 */
export interface Config {
  /** File-sandbox mode a session starts from (default: `read-only`). */
  mode?: SandboxMode
  /**
   * Absolute fallback root for agentless calls and sessions without a cwd (default:
   * `process.cwd()`). Normal agent calls use their session cwd instead.
   */
  workspaceRoot?: string
}

/** Inputs that select the sandbox policy for one capability call. */
export interface SandboxPolicyRequest {
  /** Calling session; its immutable cwd becomes the workspace boundary. */
  session?: Session
  /** Explicit approved mode override, which outranks session policy. */
  mode?: SandboxMode
  /** Capability surface resolving policy; matches capability-scoped grants. */
  capability?: SandboxCapabilityKind
}

/** The sandbox-mode projection's state schema (state equals the public shape). */
const sandboxModeStateSchema = zod.union([
  zod.literal('read-only'),
  zod.literal('workspace-write'),
  zod.literal('danger-full-access'),
]).nullable()

type SandboxModeState = zod.infer<typeof sandboxModeStateSchema>
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Last logged sandbox-mode override, or null before one (deployment default applies at resolve time). */
    sandboxMode: SandboxModeState
  }
}

/**
 * The sandbox-policy service (`ctx.sandboxPolicy`). Owns the deployment
 * default mode, fallback workspace root, and current request-time policy
 * section. Tool layers call {@link resolve} for each execution so a session's
 * mode log and immutable cwd travel together to every enforcing capability.
 */
export class SandboxPolicyService extends Service {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config: z<Config> = z.object({
    mode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('read-only'),
    // No schema default: process.cwd() is resolved in the constructor so the
    // stored root is always absolute regardless of how it was supplied.
    workspaceRoot: z.string(),
  })

  static inject = ['sessionProjections']

  /** The deployment default mode — the fallback beneath a session override. */
  readonly defaultMode: SandboxMode
  /** The absolute `workspace-write` fallback root for calls without a session cwd. */
  readonly workspaceRoot: string
  private sandboxMode: ProjectionHandle<SandboxModeState> | undefined
  private scopedGrants: ProjectionHandle<readonly ScopedPermissionGrant[]> | undefined
  private clock: () => number = Date.now
  private readonly workspaceResolvers = new Set<WorkspaceIdentityResolver>()
  private readonly sessionWorkspaceResolvers = new Set<SessionWorkspaceResolver>()
  private readonly grantProviders = new Set<ScopedGrantRuntimeProvider>()
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sandboxPolicy')
    // schemastery (static Config) already filled `mode`; the cast records that
    // runtime fact. `workspaceRoot` has NO schema default, so its fallback to
    // the process cwd is real branching, resolved absolute either way.
    this.defaultMode = config.mode as SandboxMode
    this.workspaceRoot = resolveWorkspaceRoot(config.workspaceRoot ?? process.cwd())

    ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'sandbox:policy',
        order: scope.systemPrompt.getContextOrder('SANDBOX_POLICY'),
        text: (context) => {
          const session = context.agent?.session
          if (session === undefined) return ''
          const standing = this.resolve({ session })
          const fsMode = this.effectiveModeFor(standing.mode, this.activeScopedGrants(session, 'filesystem'))
          const cmdMode = this.effectiveModeFor(standing.mode, this.activeScopedGrants(session, 'command'))
          if (fsMode === standing.mode && cmdMode === standing.mode) {
            return renderPolicyContext(standing)
          }
          return renderScopedPolicyContext(standing, fsMode, cmdMode)
        },
      })
    })
  }

  /** Await the sandbox-mode and scoped-grants projections with automatic release on service disposal. */
  protected async [Service.init](): Promise<void> {
    const [handle, grantsHandle] = await Promise.all([
      this.ctx.sessionProjections.register({
        key: 'sandboxMode',
        stateVersion: 1,
        stateSchema: sandboxModeStateSchema,
        init: () => null,
        apply: (state, event) => (event.type === 'sandbox/mode' ? event.data.mode : state),
      }),
      this.ctx.sessionProjections.register(scopedGrantsProjectionDefinition),
    ])
    this.sandboxMode = handle
    this.scopedGrants = grantsHandle
  }

  /**
   * Override the wall clock used for grant-expiry checks (primarily for deterministic testing).
   * @param clock - Millisecond timestamp supplier; omit to restore `Date.now`.
   * @returns Disposer restoring the previous clock.
   */
  setClock(clock?: () => number): () => void {
    const previous = this.clock
    this.clock = clock ?? (() => Date.now())
    return () => {
      this.clock = previous
    }
  }

  /**
   * Current timestamp used for grant-expiry evaluation.
   * @returns Epoch milliseconds.
   */
  now(): number {
    return this.clock()
  }

  /**
   * Register a live workspace identity resolver consulted before applying any
   * workspace-bound scoped permission grant.
   * @param resolver - Function mapping `WorkspaceId` to its live canonical path.
   * @returns Disposer removing the resolver.
   */
  registerWorkspaceResolver(resolver: WorkspaceIdentityResolver): () => void {
    this.workspaceResolvers.add(resolver)
    return () => {
      this.workspaceResolvers.delete(resolver)
    }
  }

  /**
   * Register a session-to-workspace identity resolver (for example durable
   * project session bindings). When a resolver reports a bound `WorkspaceId`,
   * grant lookup and issuance require an exact `WorkspaceId` match and never
   * fall back to path matching onto a replacement workspace.
   * @param resolver - Function returning the session's authoritative `WorkspaceId`, if bound.
   * @returns Disposer removing the resolver.
   */
  registerSessionWorkspaceResolver(resolver: SessionWorkspaceResolver): () => void {
    this.sessionWorkspaceResolvers.add(resolver)
    return () => {
      this.sessionWorkspaceResolvers.delete(resolver)
    }
  }

  /**
   * Resolve the authoritative `WorkspaceId` bound to `session`, if any.
   * Checks explicit session-workspace resolvers first (including deleted
   * workspace ids recorded in durable session logs), then live workspace
   * session membership.
   * @param session - Session to inspect.
   * @returns Bound `WorkspaceId`, or `undefined` when unbound.
   */
  boundWorkspaceOf(session: Session): WorkspaceId | undefined {
    for (const resolver of this.sessionWorkspaceResolvers) {
      const bound = resolver(session)
      if (bound !== undefined) return bound
    }
    const registry = this.ctx.get('workspaceRegistry')
    if (registry !== undefined && !isDelegatedSubagentSession(session)) {
      for (const item of registry.list()) {
        if (item.sessionIds.includes(session.id)) return item.id
      }
    }
    const loggedGrants = this.scopedGrants?.stateOf(session)
    if (loggedGrants !== undefined && loggedGrants.length > 0) {
      return loggedGrants[0]?.workspaceId
    }
    return undefined
  }

  /**
   * Register a runtime supplier of workspace-scoped grants, revocations, and
   * confinement availability checks.
   * @param provider - Runtime grant provider.
   * @returns Disposer removing the provider.
   */
  registerScopedGrantProvider(provider: ScopedGrantRuntimeProvider): () => void {
    this.grantProviders.add(provider)
    return () => {
      this.grantProviders.delete(provider)
    }
  }

  /**
   * Resolve the complete policy for one capability call. An approved explicit
   * mode outranks active non-expired scoped grants, which outrank the session's
   * last `sandbox/mode` event, which outranks the deployment default. Rechecks
   * live workspace identity, grant expiry, revocation, and confinement
   * availability on every call.
   * @param request - optional session, capability kind, and approved mode override.
   * @returns the fully resolved per-call mode and absolute workspace root.
   */
  resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
    const { session } = request
    const baseMode = request.mode ?? (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode
    const workspaceRoot = resolveWorkspaceRoot(session?.header.cwd ?? this.workspaceRoot)
    if (request.mode !== undefined || session === undefined || request.capability === undefined) {
      return {
        mode: baseMode,
        workspaceRoot,
        ...session === undefined ? {} : { sessionId: session.id },
      }
    }
    const active = this.activeScopedGrants(session, request.capability)
    let mode: SandboxMode = baseMode
    let deniedWritableRoots: string[] | undefined
    if (active.length > 0) {
      for (const provider of this.grantProviders) {
        if (provider.isConfinementSupported !== undefined && !provider.isConfinementSupported(request.capability)) {
          throw new SandboxUnavailableError(
            'workspace-write',
            `confinement is unavailable for ${request.capability} scoped grant execution`,
          )
        }
      }
      for (const grant of active) {
        mode = widerSandboxMode(mode, grant.mode)
      }
      if (mode !== baseMode) {
        const denied = this.otherRegisteredWorkspaceRoots(workspaceRoot)
        if (denied.length > 0) deniedWritableRoots = denied
      }
    }
    return {
      mode,
      workspaceRoot,
      sessionId: session.id,
      ...deniedWritableRoots === undefined ? {} : { deniedWritableRoots },
    }
  }

  /**
   * Return currently valid, unrevoked, unexpired scoped grants for `session`
   * verified against the live workspace registry.
   * @param session - Calling session.
   * @param capability - Optional capability surface filter.
   * @returns Valid active grants for this session right now.
   */
  activeScopedGrants(
    session: Session,
    capability?: SandboxCapabilityKind,
  ): readonly ScopedPermissionGrant[] {
    // Fail closed when no live grant provider is mounted: persisted session
    // logs cannot self-authorize without an authoritative revocation, witness,
    // and confinement provider.
    if (this.grantProviders.size === 0) return []

    const sessionCanonicalCwd = safeRealpathSync(session.header.cwd)
    const sessions = this.ctx.get('sessions')
    const origin = resolveOriginatingSessionOwner(session, id => sessions?.get(id))
    if (origin === undefined) return []
    const delegated = origin.delegated
    const boundWorkspaceId = this.boundWorkspaceOf(session)
    const ownerBoundWorkspaceId = origin.ownerSession !== undefined && origin.ownerSession !== session
      ? this.boundWorkspaceOf(origin.ownerSession)
      : undefined
    if (
      boundWorkspaceId !== undefined
      && ownerBoundWorkspaceId !== undefined
      && boundWorkspaceId !== ownerBoundWorkspaceId
    ) {
      return []
    }
    if (
      origin.ownerSession !== undefined
      && origin.ownerSession !== session
      && safeRealpathSync(origin.ownerSession.header.cwd) !== sessionCanonicalCwd
    ) {
      return []
    }
    const effectiveBoundWorkspaceId = boundWorkspaceId ?? ownerBoundWorkspaceId
    const now = this.clock()
    const resolveWorkspace: WorkspaceIdentityResolver = id => this.resolveLiveWorkspace(id)
    const isRevoked = (grantId: string): boolean => {
      for (const provider of this.grantProviders) {
        if (provider.isRevoked(grantId)) return true
      }
      return false
    }
    const isWitnessedByProviders = (grant: ScopedPermissionGrant): boolean => {
      for (const provider of this.grantProviders) {
        if (provider.isGrantActive !== undefined && !provider.isGrantActive(grant)) {
          return false
        }
      }
      return true
    }

    const candidates: ScopedPermissionGrant[] = []
    const seen = new Set<string>()
    /* v8 ignore next -- scopedGrants projection is registered before Service.init resolves. */
    const logged = this.scopedGrants?.stateOf(session) ?? []
    for (const grant of logged) {
      // User forks of delegated subagents may inherit historical delegation
      // records in their seed; ignore them on non-delegated sessions so they
      // neither self-authorize nor shadow live workspace grants by grantId.
      if (!delegated && grant.source === 'delegation') continue
      if (!seen.has(grant.grantId) && isWitnessedByProviders(grant)) {
        seen.add(grant.grantId)
        candidates.push(grant)
      }
    }

    // Delegated subagents have fixed spawn-time authority and never pick up
    // later workspace grants dynamically. Non-delegated sessions only query
    // their authoritative workspace membership (never falling back to cwd
    // directory matching on an unattached or replacement workspace).
    if (!delegated && effectiveBoundWorkspaceId !== undefined) {
      for (const provider of this.grantProviders) {
        for (const grant of provider.listWorkspaceGrants(effectiveBoundWorkspaceId)) {
          if (!seen.has(grant.grantId) && isWitnessedByProviders(grant)) {
            seen.add(grant.grantId)
            candidates.push(grant)
          }
        }
      }
    }

    return candidates.filter(grant => isScopedGrantActiveForSession(grant, {
      sessionId: session.id,
      sessionCanonicalCwd,
      boundWorkspaceId: effectiveBoundWorkspaceId,
      ownerSessionId: origin.ownerSessionId,
      lineageSessionIds: origin.lineageSessionIds,
      delegated,
      now,
      ...capability === undefined ? {} : { capability },
      resolveWorkspace,
      isRevoked,
    }))
  }

  private effectiveModeFor(baseMode: SandboxMode, grants: readonly ScopedPermissionGrant[]): SandboxMode {
    let mode = baseMode
    for (const grant of grants) {
      mode = widerSandboxMode(mode, grant.mode)
    }
    return mode
  }

  /**
   * Read the session override without applying the deployment default.
   * @param session - session whose log supplies the override.
   * @returns the last logged mode, or `undefined` without one.
   */
  overrideOf(session: Session): SandboxMode | undefined {
    return this.sandboxMode?.stateOf(session) ?? undefined
  }

  private resolveLiveWorkspace(workspaceId: WorkspaceId): LiveWorkspaceIdentity | undefined {
    for (const resolver of this.workspaceResolvers) {
      const resolved = resolver(workspaceId)
      if (resolved !== undefined) return resolved
    }
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return undefined
    const found = registry.get(workspaceId)
    if (found === undefined) return undefined
    return {
      workspaceId: found.id,
      canonicalPath: found.path,
      sessionIds: found.sessionIds,
      archivedSessionIds: registry.archivedSessionIds,
    }
  }

  private otherRegisteredWorkspaceRoots(workspaceRoot: string): string[] {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return []
    const canonicalRoot = canonicalPath(workspaceRoot)
    const denied = new Set<string>()
    for (const item of registry.list()) {
      const canonicalItem = canonicalPath(item.path)
      if (canonicalItem !== canonicalRoot) {
        denied.add(canonicalItem)
      }
    }
    return [...denied]
  }
}

export default SandboxPolicyService

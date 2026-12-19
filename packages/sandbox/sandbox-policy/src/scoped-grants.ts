/**
 * Expiring task- and workspace-scoped confined permission grants folded into
 * Session logs (`permission/scoped-grants`) and rechecked on every privileged
 * capability invocation (`filesystem` or `command`).
 * @module @deepseek-ai/dsh-sandbox-policy/scoped-grants
 */

import { realpathSync } from 'node:fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z as zod } from 'zod'

/** Enforcing capability family covered by a scoped permission grant. */
export type SandboxCapabilityKind = 'filesystem' | 'command'

/**
 * Confined execution mode permitted on a scoped permission grant.
 * Unconfined `danger-full-access` bypasses host confinement and is never
 * granted through scoped workspace or task grants.
 */
export type ConfinedScopedGrantMode = 'workspace-write'

/** Scope axis of an expiring permission grant. */
export type ScopedGrantScope = 'task' | 'workspace'

/**
 * One time-bounded, workspace-bound confined permission grant. Always rechecked
 * against live `WorkspaceId` registration, canonical workspace path, target
 * capability, durable revocation, and wall clock before execution.
 */
export interface ScopedPermissionGrant {
  readonly grantId: string
  readonly scope: ScopedGrantScope
  readonly mode: ConfinedScopedGrantMode
  readonly capabilities: readonly SandboxCapabilityKind[]
  readonly workspaceId: WorkspaceId
  readonly workspacePath: string
  readonly sessionId?: SessionId
  readonly delegatedFromSessionId?: SessionId
  readonly grantedAt: number
  readonly expiresAt: number
  readonly source?: 'delegation'
}

/** Live workspace registration returned by a workspace identity resolver. */
export interface LiveWorkspaceIdentity {
  readonly workspaceId: WorkspaceId
  readonly canonicalPath: string
  /** Active top-level session ids accounted on this workspace when backed by a registry. */
  readonly sessionIds?: readonly SessionId[]
  /** Registry-global archived session ids when backed by a registry. */
  readonly archivedSessionIds?: readonly SessionId[]
}

/** Minimal read surface of `WorkspaceRegistry` used for authoritative active membership checks. */
export interface WorkspaceMembershipRegistry {
  get(id: WorkspaceId): { readonly id: WorkspaceId; readonly path: string; readonly sessionIds: readonly SessionId[] } | undefined
  list(): readonly { readonly id: WorkspaceId; readonly path: string; readonly sessionIds: readonly SessionId[] }[]
  readonly archivedSessionIds: readonly SessionId[]
}

/** Lookup function resolving a live workspace by its durable `WorkspaceId`. */
export type WorkspaceIdentityResolver = (workspaceId: WorkspaceId) => LiveWorkspaceIdentity | undefined

/** Authoritative bound workspace identity lookup for a session (independent of cwd). */
export type SessionWorkspaceResolver = (session: Session) => WorkspaceId | undefined

/** Resolved originating top-level owner and full delegation lineage for a session. */
export interface OriginatingSessionOwner {
  readonly ownerSessionId: SessionId
  readonly ownerSession?: Session
  readonly lineageSessionIds: readonly SessionId[]
  readonly delegated: boolean
}

/**
 * Return `true` when `header` identifies a delegated subagent rather than an
 * ordinary top-level session or user fork.
 * @param header - Session creation header fields.
 * @returns `true` for delegated subagent headers.
 */
export function isDelegatedSubagentHeader(header: {
  readonly origin?: string
  readonly delegationDepth?: number
}): boolean {
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

/**
 * Return `true` when `session` is a delegated subagent whose permission scope
 * was fixed at spawn time and must never be widened dynamically post-spawn.
 * @param session - Session to classify.
 * @returns `true` for delegated subagent sessions.
 */
export function isDelegatedSubagentSession(session: Session): boolean {
  return isDelegatedSubagentHeader(session.header)
}

/**
 * Resolve the originating top-level non-delegated owner of `session` plus all
 * session ids along its delegation lineage. Non-delegated sessions (including
 * user forks) own themselves; delegated children follow immutable
 * `header.parentSession` links and fail closed (`undefined`) when the lineage
 * is missing, cyclic, or missing an intermediate live subagent ancestor.
 * @param session - Session to inspect.
 * @param getSession - Live session lookup by id.
 * @returns Resolved owner and lineage, or `undefined` when unresolvable.
 */
export function resolveOriginatingSessionOwner(
  session: Session,
  getSession: (id: SessionId) => Session | undefined,
): OriginatingSessionOwner | undefined {
  if (!isDelegatedSubagentSession(session)) {
    return {
      ownerSessionId: session.id,
      ownerSession: session,
      lineageSessionIds: [session.id],
      delegated: false,
    }
  }
  const lineage: SessionId[] = [session.id]
  const visited = new Set<SessionId>([session.id])
  let header = session.header
  while (isDelegatedSubagentHeader(header)) {
    const parentId = header.parentSession
    if (parentId === undefined || visited.has(parentId)) return undefined
    visited.add(parentId)
    lineage.push(parentId)
    const parent = getSession(parentId)
    if (parent === undefined) {
      if ((header.delegationDepth ?? 1) <= 1) {
        return {
          ownerSessionId: parentId,
          lineageSessionIds: lineage,
          delegated: true,
        }
      }
      return undefined
    }
    if (!isDelegatedSubagentSession(parent)) {
      return {
        ownerSessionId: parent.id,
        ownerSession: parent,
        lineageSessionIds: lineage,
        delegated: true,
      }
    }
    header = parent.header
  }
  /* v8 ignore next -- loop only exits when a non-delegated owner returns above. */
  return undefined
}

/**
 * Verify that `ownerSessionId` (and every session id in `lineageSessionIds`) is
 * an active, non-archived member of `workspaceId` in `registry` with a valid
 * canonical workspace directory path.
 * @param registry - Authoritative workspace registry.
 * @param workspaceId - Target workspace identity.
 * @param ownerSessionId - Originating top-level session id.
 * @param lineageSessionIds - Full delegation lineage checked against `archivedSessionIds`.
 * @returns Verified live workspace identity, or `undefined` when inactive or unknown.
 */
export function resolveActiveWorkspaceForOwner(
  registry: WorkspaceMembershipRegistry,
  workspaceId: WorkspaceId,
  ownerSessionId: SessionId,
  lineageSessionIds: readonly SessionId[] = [ownerSessionId],
): LiveWorkspaceIdentity | undefined {
  const workspace = registry.get(workspaceId)
  if (workspace === undefined) return undefined
  const canonicalPath = safeRealpathSync(workspace.path)
  if (canonicalPath === undefined) return undefined
  if (lineageSessionIds.some(id => registry.archivedSessionIds.includes(id))) return undefined
  if (!workspace.sessionIds.includes(ownerSessionId)) return undefined
  return {
    workspaceId: workspace.id,
    canonicalPath,
    sessionIds: workspace.sessionIds,
    archivedSessionIds: registry.archivedSessionIds,
  }
}

/**
 * Find the active registered workspace that currently accounts `ownerSessionId`
 * when neither `ownerSessionId` nor any id in `lineageSessionIds` is archived.
 * @param registry - Authoritative workspace registry.
 * @param ownerSessionId - Originating top-level session id.
 * @param lineageSessionIds - Full delegation lineage checked against `archivedSessionIds`.
 * @returns Active workspace identity, or `undefined` when unattached or archived.
 */
export function findActiveWorkspaceForOwner(
  registry: WorkspaceMembershipRegistry,
  ownerSessionId: SessionId,
  lineageSessionIds: readonly SessionId[] = [ownerSessionId],
): LiveWorkspaceIdentity | undefined {
  if (lineageSessionIds.some(id => registry.archivedSessionIds.includes(id))) return undefined
  for (const workspace of registry.list()) {
    if (!workspace.sessionIds.includes(ownerSessionId)) continue
    const canonicalPath = safeRealpathSync(workspace.path)
    if (canonicalPath === undefined) return undefined
    return {
      workspaceId: workspace.id,
      canonicalPath,
      sessionIds: workspace.sessionIds,
      archivedSessionIds: registry.archivedSessionIds,
    }
  }
  return undefined
}

/** Runtime provider supplying workspace-scoped grants, durable revocation, and confinement checks. */
export interface ScopedGrantRuntimeProvider {
  listWorkspaceGrants(workspaceId: WorkspaceId): readonly ScopedPermissionGrant[]
  isRevoked(grantId: string): boolean
  /**
   * Authoritative witness check for a logged `permission/scoped-grants` entry.
   * When implemented, a logged grant elevates privileges only while this
   * returns `true` (committed, discoverable, unrevoked, and hydrated).
   */
  isGrantActive?(grant: ScopedPermissionGrant): boolean
  isConfinementSupported?(capability: SandboxCapabilityKind): boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Whole-value snapshot of active scoped permission grants on a Session.
     * Required-on-read so cold/resumed and delegated sessions re-validate
     * expiry, revocation, capability, and live workspace identity before execution.
     */
    'permission/scoped-grants': {
      readonly grants: readonly ScopedPermissionGrant[]
      readonly source?: 'delegation'
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Latest logged scoped permission grants for the session. */
    scopedGrants: ScopedPermissionGrant[]
  }
  interface SessionProjectionMap {
    /** Client-visible scoped permission grants recorded on the session. */
    scopedGrants: ScopedPermissionGrant[]
  }
}

const capabilitySchema = zod.union([zod.literal('filesystem'), zod.literal('command')])

/** Zod schema validating one confined {@link ScopedPermissionGrant}. */
export const scopedPermissionGrantSchema: zod.ZodType<ScopedPermissionGrant> = zod.object({
  grantId: zod.string().min(1),
  scope: zod.union([zod.literal('task'), zod.literal('workspace')]),
  mode: zod.literal('workspace-write'),
  capabilities: zod.array(capabilitySchema).min(1),
  workspaceId: zod.string().min(1),
  workspacePath: zod.string().min(1),
  sessionId: zod.string().min(1).optional(),
  delegatedFromSessionId: zod.string().min(1).optional(),
  grantedAt: zod.number(),
  expiresAt: zod.number(),
  source: zod.literal('delegation').optional(),
}).strict().transform((raw): ScopedPermissionGrant => ({
  grantId: raw.grantId,
  scope: raw.scope,
  mode: raw.mode,
  capabilities: raw.capabilities,
  workspaceId: brandString<WorkspaceId>(raw.workspaceId),
  workspacePath: raw.workspacePath,
  grantedAt: raw.grantedAt,
  expiresAt: raw.expiresAt,
  ...raw.sessionId === undefined ? {} : { sessionId: brandString<SessionId>(raw.sessionId) },
  ...raw.delegatedFromSessionId === undefined ? {} : { delegatedFromSessionId: brandString<SessionId>(raw.delegatedFromSessionId) },
  ...raw.source === undefined ? {} : { source: raw.source },
}))

const scopedGrantsSchema = zod.array(scopedPermissionGrantSchema)

/** Projection unit folding `'permission/scoped-grants'` whole-value snapshots. */
export const scopedGrantsProjectionDefinition = {
  key: 'scopedGrants',
  stateSchema: scopedGrantsSchema,
  init: (): ScopedPermissionGrant[] => [],
  apply: (
    state: ScopedPermissionGrant[],
    event: SessionEvent,
  ): ScopedPermissionGrant[] => {
    if (event.type === 'permission/scoped-grants') return [...event.data.grants]
    return state
  },
  wire: { viewSchema: scopedGrantsSchema, view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'scopedGrants', ScopedPermissionGrant[]>

/**
 * Append a whole-value `'permission/scoped-grants'` event onto `session`.
 * @param session - Target session receiving the grant list.
 * @param grants - Complete post-change confined scoped grant list.
 * @param source - Optional origin tag (`'delegation'` for child seeding).
 */
export function setScopedPermissionGrants(
  session: Session,
  grants: readonly ScopedPermissionGrant[],
  source?: 'delegation',
): void {
  for (const grant of grants) {
    const rawMode: string = grant.mode
    if (rawMode !== 'workspace-write') {
      throw new Error(`scoped permission grants must remain confined ("workspace-write" only), got "${rawMode}"`)
    }
  }
  session.append('permission/scoped-grants', {
    grants: [...grants],
    ...source === undefined ? {} : { source },
  })
}

/**
 * Best-effort canonical path lookup; returns `undefined` if missing or unreadable.
 * @param path - Raw path string.
 * @returns Canonical path or `undefined`.
 */
export function safeRealpathSync(path: string | undefined): string | undefined {
  if (path === undefined || path.trim().length === 0) return undefined
  try {
    return realpathSync(path)
  } catch (error: unknown) {
    // Missing or unreadable paths cannot match a live workspace.
    void error
    return undefined
  }
}

const SANDBOX_RANK: Record<SandboxMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

/**
 * Return the wider of two sandbox modes.
 * @param a - Current mode.
 * @param b - Candidate grant mode.
 * @returns The wider sandbox mode.
 */
export function widerSandboxMode(a: SandboxMode, b: SandboxMode): SandboxMode {
  return SANDBOX_RANK[b] > SANDBOX_RANK[a] ? b : a
}

/**
 * Verify whether a single scoped grant is currently valid for `sessionId` and
 * `sessionCanonicalCwd`, enforcing live workspace identity, canonical path,
 * expiry, revocation, and explicit capability match.
 * @param grant - Candidate grant.
 * @param options - Live verification inputs (capability is optional only for listing; execution callers MUST pass it).
 * @returns `true` only when every safety invariant holds.
 */
export function isScopedGrantActiveForSession(
  grant: ScopedPermissionGrant,
  options: {
    readonly sessionId: SessionId
    readonly sessionCanonicalCwd: string | undefined
    readonly boundWorkspaceId?: WorkspaceId | undefined
    readonly ownerSessionId?: SessionId
    readonly lineageSessionIds?: readonly SessionId[]
    readonly delegated?: boolean
    readonly now: number
    readonly capability?: SandboxCapabilityKind
    readonly resolveWorkspace: WorkspaceIdentityResolver
    readonly isRevoked: (grantId: string) => boolean
  },
): boolean {
  const rawMode: string = grant.mode
  if (rawMode !== 'workspace-write') return false
  if (options.isRevoked(grant.grantId)) return false
  if (!Number.isFinite(grant.expiresAt) || options.now >= grant.expiresAt) return false
  if (options.capability !== undefined && !grant.capabilities.includes(options.capability)) {
    return false
  }
  if (options.boundWorkspaceId !== undefined && grant.workspaceId !== options.boundWorkspaceId) {
    return false
  }
  if (grant.scope === 'task' && grant.sessionId !== options.sessionId) {
    return false
  }
  const delegated = options.delegated === true
  if (!delegated && grant.source === 'delegation') {
    return false
  }
  const ownerSessionId = delegated ? options.ownerSessionId : (options.ownerSessionId ?? options.sessionId)
  if (ownerSessionId === undefined) return false
  if (delegated && grant.scope === 'task' && grant.delegatedFromSessionId !== undefined && grant.delegatedFromSessionId !== ownerSessionId) {
    return false
  }
  if (options.sessionCanonicalCwd === undefined) return false
  const live = options.resolveWorkspace(grant.workspaceId)
  if (live === undefined) return false
  const liveCanonical = safeRealpathSync(live.canonicalPath)
  const grantCanonical = safeRealpathSync(grant.workspacePath)
  if (liveCanonical === undefined || grantCanonical === undefined) return false
  if (liveCanonical !== grantCanonical) return false
  if (liveCanonical !== options.sessionCanonicalCwd) return false
  const lineage = options.lineageSessionIds ?? (
    ownerSessionId !== options.sessionId
      ? [options.sessionId, ownerSessionId]
      : [options.sessionId]
  )
  const archivedSessionIds = live.archivedSessionIds
  if (archivedSessionIds !== undefined && lineage.some(id => archivedSessionIds.includes(id))) {
    return false
  }
  const memberSessionIds = live.sessionIds
  if (memberSessionIds !== undefined && !memberSessionIds.includes(ownerSessionId)) {
    return false
  }
  return true
}

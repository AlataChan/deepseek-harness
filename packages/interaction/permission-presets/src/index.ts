/**
 * User-facing permission presets over the independent sandbox-mode and
 * approval-policy knobs. A switch records the selected preset, then writes
 * changed knobs through their canonical setters. Execution, prompt narration,
 * and replay keep reading their knob folds. The preset event preserves user
 * intent when two presets share a bundle. The Auto review integration may
 * publish one fixed, current-session-only preset with a synchronous admission
 * check; settings defaults remain limited to the configured table. The read
 * side exposes a process catalog plus the current-value-only `permissions`
 * Session projection; the write side ships as the `/permission` command.
 *
 * @module dsh-permission-presets
 */
import { randomUUID } from 'node:crypto'
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile } from '@deepseek-ai/cordis'

import { Context, FiberState, Service, type Fiber } from '@deepseek-ai/cordis'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { SandboxUnavailableError, type SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-fs'
import {
  isDelegatedSubagentHeader,
  isDelegatedSubagentSession,
  resolveActiveWorkspaceForOwner,
  SANDBOX_MODES,
  safeRealpathSync,
  scopedPermissionGrantSchema,
  setSandboxMode,
  setScopedPermissionGrants,
  type SandboxCapabilityKind,
  type ScopedPermissionGrant,
} from '@deepseek-ai/dsh-sandbox-policy'
// Side-effect type import: declaration-merges `ctx.shell` (the capability fact
// `sandboxMode` this service reads), without a value dependency on the seam.
import type {} from '@deepseek-ai/dsh-shell'
import type { Domain, DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { APPROVAL_POLICIES, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-workspace'
// Type-only: resolves the required projection service and optional settings/command children.
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-commands'
import type { GrantScopedPermissionRequest, PermissionCatalog, PermissionSelection, PresetOption } from './types.ts'

export type * from './types.ts'
export type { ScopedPermissionGrant } from '@deepseek-ai/dsh-sandbox-policy'

interface RevocationTableHandle {
  keys(): Iterable<string>
  put(key: string, value: { readonly revokedAt: number }): Promise<void>
}

interface GrantsTableHandle {
  entries(): Iterable<[string, ScopedPermissionGrant]>
  put(key: string, value: ScopedPermissionGrant): Promise<void>
  delete(key: string): Promise<boolean>
}

interface StagingTableHandle {
  keys(): Iterable<string>
  put(key: string, value: { readonly startedAt: number }): Promise<void>
  delete(key: string): Promise<boolean>
}

interface SessionResumeCoordinatorSeam {
  registerPreResumeWaiter(waiter: (sessionId: SessionId) => Promise<void> | undefined): () => void
  activeResumeOf(sessionId: SessionId): Promise<void> | undefined
}

function isSessionResumeCoordinator(value: unknown): value is SessionResumeCoordinatorSeam {
  if (typeof value !== 'object' || value === null) return false
  return typeof (value as Partial<SessionResumeCoordinatorSeam>).registerPreResumeWaiter === 'function'
    && typeof (value as Partial<SessionResumeCoordinatorSeam>).activeResumeOf === 'function'
}

interface ScopedGrantDomainHandle {
  readonly revocations: RevocationTableHandle
  readonly grants: GrantsTableHandle
  readonly staging: StagingTableHandle
  close(): Promise<void>
}

type StorageLifecycleState =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'loading'; readonly ready: Promise<void> }
  | { readonly kind: 'ready'; readonly domain: ScopedGrantDomainHandle }
  | { readonly kind: 'detached' }
  | { readonly kind: 'failed'; readonly error: Error }

const boundWorkspacePayloadSchema = zod.object({ workspaceId: zod.string().min(1) })

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function matchesCommittedGrant(
  candidate: ScopedPermissionGrant,
  committed: ScopedPermissionGrant,
): boolean {
  if (
    candidate.grantId !== committed.grantId
    || candidate.scope !== committed.scope
    || candidate.workspaceId !== committed.workspaceId
    || candidate.workspacePath !== committed.workspacePath
    || candidate.grantedAt !== committed.grantedAt
    || candidate.expiresAt !== committed.expiresAt
  ) {
    return false
  }
  if (!candidate.capabilities.every(cap => committed.capabilities.includes(cap))) {
    return false
  }
  if (committed.scope === 'workspace') return true
  return candidate.sessionId === committed.sessionId
    || (candidate.source === 'delegation' && candidate.delegatedFromSessionId === committed.sessionId)
}

async function openScopedGrantDomain(
  storageDomain: { open<S extends DomainSpec>(spec: S): Promise<Domain<S>> },
): Promise<ScopedGrantDomainHandle> {
  const { defineDomain, domainTable } = await import('@deepseek-ai/dsh-storage-domain')
  const spec = defineDomain({
    name: 'permission_scoped_grants',
    version: 1,
    tables: {
      revocations: domainTable<string, { readonly revokedAt: number }>(
        zod.object({ revokedAt: zod.number() }),
      ),
      grants: domainTable<string, ScopedPermissionGrant>(scopedPermissionGrantSchema),
      staging: domainTable<string, { readonly startedAt: number }>(
        zod.object({ startedAt: zod.number() }),
      ),
    },
  })
  const domain = await storageDomain.open(spec)
  return {
    revocations: domain.table('revocations'),
    grants: domain.table('grants'),
    staging: domain.table('staging'),
    close: () => domain.close(),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    permissionPresets: PermissionPresetService
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Latest logged permission overrides and constructor-seed status. */
    permissions: PermissionProjectionState
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records the selected preset as durable, log-only user intent. The knob
     * events follow in the same turn and control execution; this event stays
     * out of the model transcript and lets the permission projection unit
     * preserve a selection when bundles match.
     */
    'permission/preset': { preset: string }
  }
}

/** One preset's sandbox/approval bundle and optional client presentation. */
export interface PresetSpec {
  /** The `sandbox/mode` value the preset writes through. */
  sandbox: SandboxMode
  /** The `approval/policy` value the preset writes through. */
  approval: ApprovalPolicy
  /** The display label a client shows for this preset; the raw table key when omitted. */
  name?: string
  /** One user-facing sentence on what the preset means; omitted when not configured. */
  description?: string
}

/**
 * Returned when effective knob values match no available preset. Clients may
 * show it as the current value, but it is never a switch target or event payload.
 */
export const CUSTOM_PRESET = 'custom'

/** Canonical identity of the experimental per-call review preset. */
export const AUTO_PRESET = 'auto'

/**
 * Fixed execution bundle for the live Auto integration. `ask` routes reviewer
 * denials to the user; a stored Auto identity also matches `never`, which a
 * delegated child pins so its reviewer denials stay final.
 */
const AUTO_PRESET_SPEC: PresetSpec = {
  sandbox: 'danger-full-access',
  approval: 'ask',
}

/**
 * The projection unit's knob state: the last seen value of each knob event,
 * null before an override (composition defaults apply at view time).
 */
export interface KnobState {
  /** Last `permission/preset` payload, or null. */
  preset: string | null
  /** Last `sandbox/mode` payload, or null. */
  sandbox: SandboxMode | null
  /** Last `approval/policy` payload, or null. */
  approval: ApprovalPolicy | null
}

/** Projection state for permission overrides and constructor-seed status. */
interface PermissionProjectionState extends KnobState {
  /** Whether the log contains a constructor-seed boundary. */
  seeded: boolean
}

const permissionStateSchema: zod.ZodType<PermissionProjectionState> = zod.object({
  preset: zod.string().nullable(),
  sandbox: zod.union([
    zod.literal('read-only'),
    zod.literal('workspace-write'),
    zod.literal('danger-full-access'),
  ]).nullable(),
  approval: zod.union([zod.literal('ask'), zod.literal('never')]).nullable(),
  seeded: zod.boolean(),
}).strict()

/** State for the empty log: every knob at its composition default. */
const EMPTY_KNOBS: KnobState = { preset: null, sandbox: null, approval: null }

/**
 * One-event permission-state transition (the projection unit's `apply`). Unrelated
 * events return the same reference — the registry's change gate.
 * @param state - the folded knob state before `event`.
 * @param event - one committed session event.
 * @returns the next state; the same reference when the event is unrelated.
 */
function applyPermissionEvent(
  state: PermissionProjectionState,
  event: SessionEvent,
): PermissionProjectionState {
  switch (event.type) {
    case 'permission/preset':
      return { ...state, preset: event.data.preset }
    case 'sandbox/mode':
      return { ...state, sandbox: event.data.mode }
    case 'approval/policy':
      return { ...state, approval: event.data.policy }
    case 'session/end-seed':
      return { ...state, seeded: true }
    default:
      return state
  }
}

/** User setting resolved when a new session receives its initial permission. */
export interface PermissionSettings {
  /** Preset pinned into a newly created session. */
  defaultPreset: string
}

/** The {@link PermissionPresetService} config: preset table and composition default. */
export interface Config {
  /**
   * The preset table: name → knob bundle. Defaults to `workspace-write`
   * (workspace-write + ask) and `danger-full-access` (danger-full-access +
   * never). The names `custom` and `auto` are reserved for derived state and
   * the Auto review integration respectively.
   */
  presets: Record<string, PresetSpec>
  /**
   * Default for new sessions. When omitted, the preset matching the composed
   * sandbox and approval defaults is used.
   */
  defaultPreset: Volatile<string | undefined>
}

/**
 * Owns the deployment's configured permission presets, the fixed Auto
 * integration hook, and their write path. Requires a confining `ctx.shell` executor and
 * `ctx.approval`; unmatched knob values are reported as
 * {@link CUSTOM_PRESET}, not an error.
 */
export class PermissionPresetService extends TypertRemoteService {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config = z.object({
    presets: z.dict(z.object({
      sandbox: z.union(SANDBOX_MODES as SandboxMode[]).required(),
      approval: z.union(APPROVAL_POLICIES as ApprovalPolicy[]).required(),
      name: z.string(),
      description: z.string(),
    })).default({
      'workspace-write': {
        sandbox: 'workspace-write', approval: 'ask',
        name: 'workspace-write', description: 'Write inside the workspace and permitted temporary directories; wider retries require approval.',
      },
      'danger-full-access': {
        sandbox: 'danger-full-access', approval: 'never',
        name: 'danger-full-access', description: 'Full file access without approval prompts.',
      },
    }),
    defaultPreset: z.string().volatile(),
  })

  static inject = ['shell', 'approval', 'sessions', 'sessionProjections']

  private readonly presets: Record<string, PresetSpec>
  private permissionProjection: ProjectionHandle<PermissionProjectionState> | undefined
  private autoAdmit: (() => void) | undefined
  private defaultSettings: () => PermissionSettings
  private readonly workspaceGrants = new Map<WorkspaceId, ScopedPermissionGrant[]>()
  private readonly persistedTaskGrants = new Map<string, ScopedPermissionGrant>()
  private readonly committedGrants = new Map<string, ScopedPermissionGrant>()
  private readonly revokedGrantIds = new Set<string>()
  private readonly stagedGrantIds = new Set<string>()
  private readonly taskGrantLocks = new Map<SessionId, Promise<void>>()
  private readonly sessionResumeWaiters = new Set<(sessionId: SessionId) => Promise<void> | undefined>()
  private storageState: StorageLifecycleState = { kind: 'unconfigured' }
  private storageGeneration = 0
  private readonly storageFiber: Fiber & PromiseLike<Fiber>
  private clock: () => number = Date.now

  constructor(ctx: Context, config: Config) {
    super(ctx, 'permissionPresets')

    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
    // The schema defaulted the table — the cast records that runtime fact.
    this.presets = config.presets
    if (CUSTOM_PRESET in this.presets) {
      throw new Error(`permission: "${CUSTOM_PRESET}" is reserved for the derived not-a-preset state and cannot name a table entry`)
    }
    if (AUTO_PRESET in this.presets) {
      throw new Error(`permission: "${AUTO_PRESET}" is reserved and cannot name a configured preset`)
    }
    if (ctx.shell.sandboxMode === undefined) {
      throw new Error('permission: the mounted bash executor does not confine (no sandboxMode) — presets bundle a sandbox mode, so composing this plugin over an unconfined executor is a misconfiguration')
    }
    const inferredDefault = this.derive(EMPTY_KNOBS)
    const defaultPreset = config.defaultPreset.get() ?? inferredDefault
    if (defaultPreset === CUSTOM_PRESET) {
      throw new Error('permission: composed sandbox and approval defaults match no preset; configure defaultPreset explicitly')
    }
    this.resolve(defaultPreset)
    this.defaultSettings = () => {
      const defaultPreset = config.defaultPreset.get() ?? inferredDefault
      if (!Object.hasOwn(this.presets, defaultPreset)) throw new Error(`permission: unknown default preset "${defaultPreset}"`)
      return { defaultPreset }
    }

    ctx.on('session/created', (session) => {
      if (this.permissionProjection === undefined) return
      this.pinInitialPermission(session)
    })

    ctx.inject(['sandboxPolicy'], (policyCtx) => {
      policyCtx.effect(() => policyCtx.sandboxPolicy.registerScopedGrantProvider({
        listWorkspaceGrants: workspaceId => this.activeWorkspaceGrants(workspaceId),
        isRevoked: grantId => this.revokedGrantIds.has(grantId),
        isGrantActive: grant => this.isGrantActive(grant),
        isConfinementSupported: capability => this.isConfinementSupported(capability),
      }), 'permissionPresets.scopedGrantProvider')
    })

    this.storageFiber = ctx.inject(['storageDomain'], domainCtx => this.attachStorageDomain(domainCtx))

    // Coordinate cold task-grant writes with SessionController resumes without
    // introducing a hard package dependency between interaction and api layers.
    ctx.inject(['sessionController'], (controllerCtx) => {
      const controller: unknown = controllerCtx.get('sessionController')
      if (!isSessionResumeCoordinator(controller)) return
      controllerCtx.effect(
        () => controller.registerPreResumeWaiter(sessionId => this.pendingTaskGrant(sessionId)),
        'permissionPresets.preResumeWaiter',
      )
      controllerCtx.effect(
        () => this.registerSessionResumeWaiter(sessionId => controller.activeResumeOf(sessionId)),
        'permissionPresets.sessionResumeWaiter',
      )
    })

    // The /permission command: the one write path a web client uses (the
    // popup contribution submits the picked preset as this line). The child
    // activates only when a command registry is composed.
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        definitionId: CommandDefinitionId('@deepseek-ai/dsh-permission-presets'),
        name: 'permission',
        description: 'Switch the permission preset (sandbox mode + approval policy)',
        input: { hint: '<preset>' },
        // No settlement text labels its value with this command's own name: a
        // surface that renders `name · text` (the web command row) would
        // otherwise read `permission · Permission preset: workspace-write.`
        handler: ({ agent, rawInput }) => {
          const name = rawInput.trim()
          if (name === '') {
            return { kind: 'success', text: `current preset ${this.current(agent.session)} (available: ${this.names.join(', ')})` }
          }
          if (!this.names.includes(name)) {
            return { kind: 'error', text: `unknown preset "${name}" (available: ${this.names.join(', ')})` }
          }
          this.apply(agent.session, name, (policy) => { this.ctx.approval.setPolicy(agent, policy) })
          return { kind: 'success', text: `preset ${name}` }
        },
      })
    })
  }

  /** Await the owned projection and any initial storage hydration; seed existing Sessions while active. */
  protected async [Service.init](): Promise<void> {
    const selectionSchema = zod.object({
      currentValue: zod.string().min(1),
    }) as zod.ZodType<PermissionSelection>
    const [handle] = await Promise.all([
      this.ctx.sessionProjections.register({
        key: 'permissions',
        stateVersion: 2,
        stateSchema: permissionStateSchema,
        init: () => ({ ...EMPTY_KNOBS, seeded: false }),
        apply: applyPermissionEvent,
        wire: { viewSchema: selectionSchema, view: state => ({ currentValue: this.derive(state) }) },
      }),
      this.whenStorageReady(),
    ])
    if (this.ctx.fiber.uid === null || this.ctx.fiber.state === FiberState.UNLOADING) {
      return
    }
    this.permissionProjection = handle
    for (const session of this.ctx.sessions.list()) this.pinInitialPermission(session)
  }

  /**
   * Wait until any in-flight `permission_scoped_grants` storage hydration
   * triggered by a mounting or reloading `ctx.storageDomain` has settled.
   * @returns Resolves immediately when no hydration is in progress.
   */
  async whenStorageReady(): Promise<void> {
    if (this.ctx.get('storageDomain') !== undefined) {
      await this.storageFiber
    }
  }

  /**
   * Return the active serialization promise for in-flight task-scoped grant or
   * revocation mutations on `sessionId`, or `undefined` when idle.
   * @param sessionId - Target task session identifier.
   * @returns Active serialization promise, or `undefined` when idle.
   */
  pendingTaskGrant(sessionId: SessionId): Promise<void> | undefined {
    return this.taskGrantLocks.get(sessionId)
  }

  /**
   * Wait until any in-flight task-scoped grant or revocation queued for
   * `sessionId` finishes committing or rolling back so callers inspecting or
   * resuming a cold session observe settled state without contending on its
   * exclusive persistence write lease.
   * @param sessionId - Target task session identifier.
   * @returns Resolves once currently queued task grant mutations settle.
   */
  async whenTaskIdle(sessionId: SessionId): Promise<void> {
    const pending = this.pendingTaskGrant(sessionId)
    if (pending !== undefined) {
      await pending
    }
  }

  /**
   * Register an optional waiter invoked before opening a cold session's
   * persistence write lease so an overlapping session resume finishes
   * publishing the live session instead of colliding on the write lock.
   * @param waiter - Returns a promise settling when an in-flight resume for `sessionId` finishes, or `undefined` when idle.
   * @returns Disposer removing the waiter.
   */
  registerSessionResumeWaiter(waiter: (sessionId: SessionId) => Promise<void> | undefined): () => void {
    this.sessionResumeWaiters.add(waiter)
    return () => {
      this.sessionResumeWaiters.delete(waiter)
    }
  }

  /**
   * The advertised preset names: configured entries in declaration order,
   * followed by Auto while its integration is live.
   * @returns every switchable preset name.
   */
  get names(): readonly string[] {
    return [...Object.keys(this.presets), ...(this.autoAdmit === undefined ? [] : [AUTO_PRESET])]
  }

  /**
   * Read the complete process-level catalog exposed to current-session UI.
   * @returns every currently selectable preset in contribution order.
   */
  @Remote('catalog')
  catalog(): PermissionCatalog {
    return {
      options: this.names.map(name => this.optionOf(name)),
      defaultOptions: Object.keys(this.presets).map(name => this.optionOf(name)),
      defaultPreset: this.defaultSettings().defaultPreset,
    }
  }

  /**
   * Publish the fixed current-session Auto preset for the calling
   * integration's effect lifetime.
   * @param admit - synchronous gate run before live Auto selection or restore.
   * @returns the async effect disposer that removes Auto.
   */
  registerAuto(admit: () => void): () => Promise<void> {
    return this.ctx.effect(() => {
      if (this.autoAdmit !== undefined) throw new Error('permission: preset "auto" is already registered')
      this.autoAdmit = admit
      this.emitCatalogChanged()
      return () => {
        this.autoAdmit = undefined
        this.emitCatalogChanged()
      }
    }, 'permissionPresets.registerAuto()')
  }

  /**
   * The preset currently selected as the default for future sessions.
   * @returns the resolved settings value, or the composition default without
   * a mounted settings provider.
   */
  get defaultPreset(): string {
    return this.defaultSettings().defaultPreset
  }

  private permissionState(session: Session): PermissionProjectionState {
    const handle = this.permissionProjection
    if (handle === undefined) throw new Error('permission: permissions session projection is not registered')
    return handle.stateOf(session)
  }

  /**
   * Resolve the preset matching the effective knob values. A still-matching
   * last selection wins shared-bundle ties, and a still-selected Auto also
   * matches the `never` approval policy; otherwise the first configured
   * match wins. Returns
   * {@link CUSTOM_PRESET} when no available preset matches.
   * @param session - the session whose knob state is read.
   * @returns the effective preset name, or `custom` when nothing matches.
   */
  current(session: Session): string {
    return this.derive(this.permissionState(session))
  }

  /** Resolve the preset for one folded knob state (the shared mathematics of `current` and the projection unit). */
  private derive(state: KnobState): string {
    const sandbox = state.sandbox ?? this.ctx.shell.sandboxMode
    const approval = state.approval ?? this.ctx.approval.config.policy ?? 'ask'
    const matches = (spec: PresetSpec): boolean => spec.sandbox === sandbox && spec.approval === approval
    if (state.preset !== null) {
      const spec = this.specOf(state.preset)
      if (spec !== undefined && matches(spec)) return state.preset
      if (state.preset === AUTO_PRESET && spec?.sandbox === sandbox && approval === 'never') return AUTO_PRESET
    }
    for (const [name, spec] of Object.entries(this.presets)) {
      if (matches(spec)) return name
    }
    return CUSTOM_PRESET
  }

  /**
   * Resolve an available preset's knob bundle.
   * @param name - the preset name to resolve.
   * @returns the configured bundle.
   * @throws when `name` is neither configured nor the currently live Auto preset.
   */
  resolve(name: string): PresetSpec {
    const spec = this.specOf(name)
    if (spec === undefined) {
      throw new Error(`permission: unknown preset "${name}" (known: ${this.names.join(', ')})`)
    }
    return spec
  }

  /**
   * Build the client option for an available preset or {@link CUSTOM_PRESET}.
   * A missing label falls back to the preset key.
   * @param name - a configured preset key, live `auto`, or `custom`.
   * @returns the option a client renders.
   * @throws when `name` is neither a configured preset, live `auto`, nor `custom`.
   */
  optionOf(name: string): PresetOption {
    if (name === CUSTOM_PRESET) {
      return { value: CUSTOM_PRESET, name: 'Custom', description: 'Current sandbox and approval settings do not match a preset.' }
    }
    const spec = this.resolve(name)
    return { value: name, name: spec.name ?? name, ...spec.description !== undefined ? { description: spec.description } : {} }
  }

  /**
   * Record a changed preset, then update each changed knob through its own
   * setter. Selecting the effective preset again appends nothing.
   * @param session - the session the switch belongs to.
   * @param name - the preset to switch to; unknown names throw.
   */
  set(session: Session, name: string): void {
    this.apply(session, name, (policy) => { setApprovalPolicy(session, policy) })
  }

  /** Apply one preset through its durable identity and canonical knob setters. */
  private apply(session: Session, name: string, setApproval: (policy: ApprovalPolicy) => void): void {
    const spec = this.resolve(name)
    if (name === AUTO_PRESET) this.autoAdmit?.()
    const current = this.current(session)
    const knobs = this.permissionState(session)
    const updateKnobs = (): void => {
      if (spec.sandbox !== (knobs.sandbox ?? this.ctx.shell.sandboxMode)) {
        setSandboxMode(session, spec.sandbox)
      }
      if (spec.approval !== (knobs.approval ?? this.ctx.approval.config.policy ?? 'ask')) {
        setApproval(spec.approval)
      }
    }
    if (current !== name) session.append('permission/preset', { preset: name })
    updateKnobs()
  }

  /**
   * Fill every missing permission fact before a session is published. A
   * genuinely fresh session uses the current user default; seeded or partially
   * initialized sessions preserve their effective knob values and only gain
   * the missing durable facts. A stored Auto identity requires its live
   * integration and passes its admission check before
   * publication.
   */
  private pinInitialPermission(session: Session): void {
    const state = this.permissionState(session)
    const { preset, sandbox, approval, seeded } = state
    if (preset === AUTO_PRESET) {
      if (this.autoAdmit === undefined) {
        throw new Error('permission: cannot restore preset "auto" without its active integration')
      }
      this.autoAdmit()
    }
    if (preset === null && sandbox === null && approval === null && !seeded) {
      const name = this.defaultPreset
      const spec = this.resolve(name)
      session.append('permission/preset', { preset: name })
      setSandboxMode(session, spec.sandbox)
      setApprovalPolicy(session, spec.approval)
      return
    }

    const effective = this.derive(state)
    if (preset === null && effective !== CUSTOM_PRESET) {
      session.append('permission/preset', { preset: effective })
    }
    if (sandbox === null) {
      setSandboxMode(session, this.ctx.shell.sandboxMode as SandboxMode)
    }
    if (approval === null) {
      setApprovalPolicy(session, this.ctx.approval.config.policy ?? 'ask')
    }
  }

  /** Publish a non-vetoing payload-free catalog invalidation. */
  private emitCatalogChanged(): void {
    for (const listener of this.ctx.events.dispatch('emit', ['permission-presets/catalog-changed']) as Array<() => unknown>) {
      try {
        const returned = listener()
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).catch((error: unknown) => {
            this.ctx.logger.warn(`permission: catalog-changed listener failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(`permission: catalog-changed listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Override the wall clock used when issuing and listing scoped grants.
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
   * Issue a time-bounded task- or workspace-scoped elevated permission grant.
   * Resolves `workspaceId` through the live workspace registry, validates
   * session cwd ownership when applicable, serializes per-task mutations so
   * concurrent grants on the same session never overwrite one another, and
   * re-verifies domain generation and workspace identity across awaits before
   * committing.
   * @param request - Scoped grant request parameters.
   * @returns The issued {@link ScopedPermissionGrant}.
   */
  async grantScopedPermission(request: GrantScopedPermissionRequest): Promise<ScopedPermissionGrant> {
    if ((request.mode as string) !== 'workspace-write') {
      throw new Error('permission: scoped grants must remain confined ("workspace-write" only; "danger-full-access" is forbidden)')
    }
    if (!Number.isFinite(request.ttlMs) || request.ttlMs <= 0) {
      throw new Error('permission: scoped grant ttlMs must be a positive finite number')
    }
    if (request.capabilities.length === 0) {
      throw new Error('permission: scoped grant requires at least one capability ("filesystem" or "command")')
    }
    const uniqueCapabilities = [...new Set(request.capabilities)]
    if (request.scope === 'task') {
      if (request.sessionId === undefined || request.sessionId.trim().length === 0) {
        throw new Error('permission: task-scoped grant requires sessionId')
      }
      const sessionId = request.sessionId
      return await this.withTaskGrantLock(sessionId, () =>
        this.executeScopedGrant(request, uniqueCapabilities, sessionId),
      )
    }
    return await this.executeScopedGrant(request, uniqueCapabilities, undefined)
  }

  /**
   * Revoke a previously issued scoped grant immediately and durably across
   * workspace state, persisted cold-task grants, every live session (including
   * delegated children), and cold reopened sessions/children when
   * `ctx.storageDomain` is mounted. Persists the durable revocation record
   * before retiring active index entries so a storage failure never creates an
   * undiscoverable grant that revives on resume, and serializes task-grant
   * revocations with concurrent grants on the same session.
   * @param grantId - Stable grant identifier.
   */
  async revokeScopedPermission(grantId: string): Promise<void> {
    if (this.storageState.kind === 'loading') {
      await this.whenStorageReady()
    }
    const committed = this.committedGrants.get(grantId)
    const taskSessionId = committed?.scope === 'task' ? committed.sessionId : undefined
    if (taskSessionId !== undefined) {
      await this.withTaskGrantLock(taskSessionId, () => this.executeRevokeScopedPermission(grantId))
      return
    }
    await this.executeRevokeScopedPermission(grantId)
  }

  private async executeScopedGrant(
    request: GrantScopedPermissionRequest,
    uniqueCapabilities: readonly SandboxCapabilityKind[],
    taskSessionId: SessionId | undefined,
  ): Promise<ScopedPermissionGrant> {
    const initialWorkspace = this.resolveStableWorkspace(request.workspaceId)
    const sandboxPolicy = this.ctx.get('sandboxPolicy')
    const assertSessionMatchesWorkspace = (session: Session, workspacePath: string): void => {
      if (isDelegatedSubagentSession(session)) {
        throw new Error(`permission: cannot issue post-spawn scoped grant to delegated subagent session "${session.id}"`)
      }
      const boundWorkspaceId = sandboxPolicy?.boundWorkspaceOf(session)
      if (boundWorkspaceId !== undefined && boundWorkspaceId !== request.workspaceId) {
        throw new Error(
          `permission: session "${session.id}" is bound to workspace "${boundWorkspaceId}", not "${request.workspaceId}"`,
        )
      }
      const sessionCwd = safeRealpathSync(session.header.cwd)
      if (sessionCwd !== workspacePath) {
        throw new Error(`permission: session "${session.id}" does not belong to workspace "${request.workspaceId}"`)
      }
      this.assertActiveWorkspaceMember(request.workspaceId, session.id, workspacePath)
    }

    if (taskSessionId !== undefined) {
      const liveBeforeProbe = this.ctx.sessions.get(taskSessionId)
      if (liveBeforeProbe !== undefined) {
        assertSessionMatchesWorkspace(liveBeforeProbe, initialWorkspace.path)
      }
    }

    // Fail closed whenever confinement is unsupported for a requested capability.
    for (const capability of uniqueCapabilities) {
      if (!this.isConfinementSupported(capability)) {
        throw new SandboxUnavailableError(
          'workspace-write',
          `cannot issue scoped ${capability} grant: host confinement is unavailable`,
        )
      }
    }
    if (uniqueCapabilities.includes('command')) {
      // isConfinementSupported('command') verified ctx.sandbox is mounted.
      const sandbox = this.ctx.get('sandbox') as NonNullable<Context['sandbox']>
      await sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: initialWorkspace.path })
    }

    const { domain, generation } = await this.requireStorageDomainState()
    const stableWorkspace = this.resolveStableWorkspace(request.workspaceId, initialWorkspace.path)
    const now = this.nowMs()
    const grant: ScopedPermissionGrant = {
      grantId: `grant-${randomUUID()}`,
      scope: request.scope,
      mode: 'workspace-write',
      capabilities: uniqueCapabilities,
      workspaceId: stableWorkspace.id,
      workspacePath: stableWorkspace.path,
      ...taskSessionId === undefined ? {} : { sessionId: taskSessionId },
      grantedAt: now,
      expiresAt: now + Math.floor(request.ttlMs),
    }

    if (taskSessionId !== undefined) {
      if (this.ctx.sessions.get(taskSessionId) === undefined) {
        await this.awaitSessionResumes(taskSessionId)
        this.assertStorageGeneration(generation)
        this.resolveStableWorkspace(request.workspaceId, initialWorkspace.path)
      }
      const liveNow = this.ctx.sessions.get(taskSessionId)
      if (liveNow !== undefined) {
        assertSessionMatchesWorkspace(liveNow, stableWorkspace.path)
        await this.commitLiveSessionTaskGrant(liveNow, grant, now, domain, generation, stableWorkspace.path)
      } else {
        const registry = this.ctx.get('workspaceRegistry') as NonNullable<Context['workspaceRegistry']>
        try {
          await this.commitColdSessionTaskGrant(
            taskSessionId,
            registry,
            stableWorkspace.id,
            stableWorkspace.path,
            grant,
            now,
            domain,
            generation,
          )
        } catch (error: unknown) {
          // If a concurrent session resume acquired the persistence write lease
          // and already published the live session, retry atomically on the live session.
          const resumedLive = error instanceof Error && error.name === 'SessionAlreadyOwnedError'
            ? this.ctx.sessions.get(taskSessionId)
            : undefined
          if (resumedLive === undefined) throw error
          assertSessionMatchesWorkspace(resumedLive, stableWorkspace.path)
          await this.commitLiveSessionTaskGrant(resumedLive, grant, now, domain, generation, stableWorkspace.path)
        }
      }
      return grant
    }

    await this.commitWorkspaceGrant(grant, now, domain, generation, stableWorkspace.path)
    return grant
  }

  private async executeRevokeScopedPermission(grantId: string): Promise<void> {
    const { domain, generation } = await this.requireStorageDomainState()
    if (domain !== undefined) {
      await domain.revocations.put(grantId, { revokedAt: this.nowMs() })
    }
    if (this.storageState.kind !== 'detached') {
      this.revokedGrantIds.add(grantId)
      this.stagedGrantIds.delete(grantId)
      this.committedGrants.delete(grantId)
      this.persistedTaskGrants.delete(grantId)
      for (const [workspaceId, list] of this.workspaceGrants.entries()) {
        const next = list.filter(item => item.grantId !== grantId)
        if (next.length === 0) this.workspaceGrants.delete(workspaceId)
        else if (next.length !== list.length) this.workspaceGrants.set(workspaceId, next)
      }
    }
    for (const session of this.ctx.sessions.list()) {
      const current = this.loggedSessionGrants(session)
      if (current.some(item => item.grantId === grantId)) {
        setScopedPermissionGrants(
          session,
          current.filter(item => item.grantId !== grantId),
          isDelegatedSubagentSession(session) ? 'delegation' : undefined,
        )
      }
    }
    if (domain !== undefined && generation === this.storageGeneration) {
      try {
        await domain.grants.delete(grantId)
      } catch (error: unknown) {
        // The durable revocation record already outranks the index row;
        // subsequent hydration prunes any leftover entry.
        this.ctx.logger.warn(
          `permission: revoked "${grantId}" durably but failed to delete index row: ${toError(error).message}`,
        )
      }
    }
  }

  /**
   * List currently active, committed, unrevoked, unexpired scoped grants
   * verified against live workspace registration (including persisted
   * workspace grants and cold task grants before their session is resumed).
   * @param filter - Optional workspace or session filter.
   * @returns Active scoped grants.
   */
  listScopedPermissions(filter?: {
    readonly workspaceId?: WorkspaceId
    readonly sessionId?: SessionId
  }): readonly ScopedPermissionGrant[] {
    if (!this.isStorageReadable()) return []
    const now = this.nowMs()
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return []
    const sandboxPolicy = this.ctx.get('sandboxPolicy')
    const result: ScopedPermissionGrant[] = []
    const seen = new Set<string>()
    const isLiveOwnerConsistent = (
      sessionId: SessionId,
      workspaceId: WorkspaceId,
      workspacePath: string,
    ): boolean => {
      const liveSession = this.ctx.sessions.get(sessionId)
      if (liveSession === undefined) return true
      if (isDelegatedSubagentSession(liveSession)) return false
      if (safeRealpathSync(liveSession.header.cwd) !== workspacePath) return false
      const bound = sandboxPolicy?.boundWorkspaceOf(liveSession)
      return bound === undefined || bound === workspaceId
    }
    const pushIfValid = (grant: ScopedPermissionGrant): void => {
      if (seen.has(grant.grantId) || !this.isGrantActive(grant) || now >= grant.expiresAt) return
      if (grant.source === 'delegation') return
      if (filter?.workspaceId !== undefined && grant.workspaceId !== filter.workspaceId) return
      const grantCanonical = safeRealpathSync(grant.workspacePath)
      if (grantCanonical === undefined) return
      if (grant.scope === 'task') {
        const ownerId = grant.sessionId
        /* v8 ignore next -- committed non-delegated task grants always carry sessionId. */
        if (ownerId === undefined) return
        if (filter?.sessionId !== undefined && ownerId !== filter.sessionId) return
        const activeWs = resolveActiveWorkspaceForOwner(registry, grant.workspaceId, ownerId)
        if (activeWs === undefined || activeWs.canonicalPath !== grantCanonical) return
        if (!isLiveOwnerConsistent(ownerId, grant.workspaceId, activeWs.canonicalPath)) return
      } else if (filter?.sessionId !== undefined) {
        const activeWs = resolveActiveWorkspaceForOwner(registry, grant.workspaceId, filter.sessionId)
        if (activeWs === undefined || activeWs.canonicalPath !== grantCanonical) return
        if (!isLiveOwnerConsistent(filter.sessionId, grant.workspaceId, activeWs.canonicalPath)) return
      } else {
        const liveWs = registry.get(grant.workspaceId)
        if (liveWs === undefined || safeRealpathSync(liveWs.path) !== grantCanonical) return
      }
      seen.add(grant.grantId)
      result.push(grant)
    }
    for (const grants of this.workspaceGrants.values()) {
      for (const grant of grants) pushIfValid(grant)
    }
    for (const [grantId, grant] of this.persistedTaskGrants.entries()) {
      if (!this.isGrantActive(grant) || now >= grant.expiresAt) {
        this.persistedTaskGrants.delete(grantId)
        continue
      }
      pushIfValid(grant)
    }
    for (const session of this.ctx.sessions.list()) {
      if (filter?.sessionId !== undefined && session.id !== filter.sessionId) continue
      for (const grant of this.loggedSessionGrants(session)) pushIfValid(grant)
    }
    return result
  }

  private async awaitSessionResumes(sessionId: SessionId): Promise<void> {
    const pending: Promise<void>[] = []
    for (const waiter of this.sessionResumeWaiters) {
      const promise = waiter(sessionId)
      if (promise !== undefined) pending.push(promise)
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  private async withTaskGrantLock<T>(sessionId: SessionId, work: () => Promise<T>): Promise<T> {
    const previous = this.taskGrantLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate)
    this.taskGrantLocks.set(sessionId, tail)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (this.taskGrantLocks.get(sessionId) === tail) {
        this.taskGrantLocks.delete(sessionId)
      }
    }
  }

  private resolveStableWorkspace(
    workspaceId: WorkspaceId,
    expectedPath?: string,
  ): { readonly id: WorkspaceId; readonly path: string } {
    const registry = this.ctx.get('workspaceRegistry')
    const workspace = registry?.get(workspaceId)
    if (workspace === undefined) {
      throw new Error(`permission: workspace "${workspaceId}" is not registered`)
    }
    const workspacePath = safeRealpathSync(workspace.path)
    if (workspacePath === undefined) {
      throw new Error(`permission: workspace "${workspaceId}" directory is unavailable`)
    }
    if (expectedPath !== undefined && workspacePath !== expectedPath) {
      throw new Error(`permission: workspace "${workspaceId}" path changed across scoped grant commit`)
    }
    return { id: workspace.id, path: workspacePath }
  }

  private assertActiveWorkspaceMember(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    expectedPath?: string,
  ): { readonly id: WorkspaceId; readonly path: string } {
    const stable = this.resolveStableWorkspace(workspaceId, expectedPath)
    const registry = this.ctx.get('workspaceRegistry') as NonNullable<Context['workspaceRegistry']>
    if (registry.archivedSessionIds.includes(sessionId)) {
      throw new Error(`permission: session "${sessionId}" is archived and cannot receive scoped grants`)
    }
    const workspace = registry.get(workspaceId) as NonNullable<ReturnType<NonNullable<Context['workspaceRegistry']>['get']>>
    if (!workspace.sessionIds.includes(sessionId)) {
      throw new Error(`permission: session "${sessionId}" is not an active member of workspace "${workspaceId}"`)
    }
    return stable
  }

  private assertStorageGeneration(generation: number): void {
    if (generation !== this.storageGeneration) {
      throw new Error('permission: storageDomain changed during scoped permission operation')
    }
  }

  /**
   * Stage, verify domain and workspace stability, and commit a workspace-scoped
   * grant durably before publishing it in memory.
   */
  private async commitWorkspaceGrant(
    grant: ScopedPermissionGrant,
    now: number,
    domain: ScopedGrantDomainHandle | undefined,
    generation: number,
    expectedWorkspacePath: string,
  ): Promise<void> {
    if (domain !== undefined) {
      this.stagedGrantIds.add(grant.grantId)
      try {
        await domain.staging.put(grant.grantId, { startedAt: now })
        await domain.grants.put(grant.grantId, grant)
        this.assertStorageGeneration(generation)
        this.resolveStableWorkspace(grant.workspaceId, expectedWorkspacePath)
        await domain.staging.delete(grant.grantId)
      } catch (error: unknown) {
        await this.abortStagedGrant(domain, grant.grantId, generation)
        throw error
      }
      /* v8 ignore next -- commit already persisted durably before any concurrent detach/reload. */
      if (generation !== this.storageGeneration) return
      this.stagedGrantIds.delete(grant.grantId)
    }
    this.storeCommittedGrant(grant)
  }

  /**
   * Stage, append, durably flush (`ctx.sessions.flush`), and atomically commit
   * a task-scoped grant on a live session while holding the per-task lock so
   * concurrent commits never drop earlier grants, abrupt termination right
   * after acknowledgement cannot lose the session event, and any storage,
   * flush, domain-change, or workspace-drift failure rolls back cleanly.
   */
  private async commitLiveSessionTaskGrant(
    session: Session,
    grant: ScopedPermissionGrant,
    now: number,
    domain: ScopedGrantDomainHandle | undefined,
    generation: number,
    expectedWorkspacePath: string,
  ): Promise<void> {
    this.stagedGrantIds.add(grant.grantId)
    if (domain !== undefined) {
      try {
        await domain.staging.put(grant.grantId, { startedAt: now })
        await domain.grants.put(grant.grantId, grant)
        this.assertStorageGeneration(generation)
        this.assertActiveWorkspaceMember(grant.workspaceId, session.id, expectedWorkspacePath)
        if (this.ctx.sessions.get(session.id) !== session) {
          throw new Error(`permission: session "${session.id}" closed during scoped grant commit`)
        }
      } catch (stageError: unknown) {
        await this.abortStagedGrant(domain, grant.grantId, generation)
        throw stageError
      }
    }

    const rollbackLive = async (): Promise<void> => {
      await this.abortStagedGrant(domain, grant.grantId, generation)
      if (this.ctx.sessions.get(session.id) === session) {
        const remaining = this.loggedSessionGrants(session).filter(item => item.grantId !== grant.grantId)
        setScopedPermissionGrants(session, remaining)
      }
    }

    const existing = this.activeSessionGrants(session, now)
    setScopedPermissionGrants(session, [...existing, grant])
    try {
      await this.ctx.sessions.flush(session)
      this.assertStorageGeneration(generation)
      this.assertActiveWorkspaceMember(grant.workspaceId, session.id, expectedWorkspacePath)
      if (domain !== undefined) {
        await domain.staging.delete(grant.grantId)
      }
    } catch (commitError: unknown) {
      await rollbackLive()
      throw commitError
    }
    /* v8 ignore next -- commit already persisted durably before any concurrent detach/reload. */
    if (generation !== this.storageGeneration) return
    this.stagedGrantIds.delete(grant.grantId)
    this.storeCommittedGrant(grant)
  }

  /**
   * Stage, append, flush, close, and atomically commit a cold task grant on a
   * persisted session under the per-task lock without activating an Agent or
   * calling a model. Any storage, session-persistence, domain-change, or
   * workspace-drift failure leaves the grant permanently inactive across
   * restarts.
   */
  private async commitColdSessionTaskGrant(
    sessionId: SessionId,
    registry: NonNullable<Context['workspaceRegistry']>,
    workspaceId: WorkspaceId,
    workspacePath: string,
    grant: ScopedPermissionGrant,
    now: number,
    domain: ScopedGrantDomainHandle | undefined,
    generation: number,
  ): Promise<void> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error(`permission: session "${sessionId}" is not live`)
    }
    let handle
    try {
      handle = await persistence.open(sessionId, 'write')
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
        throw new Error(`permission: session "${sessionId}" is not live`, { cause: error })
      }
      throw error
    }

    let nextEvent: SessionEvent
    try {
      this.assertStorageGeneration(generation)
      this.resolveStableWorkspace(workspaceId, workspacePath)
      if (isDelegatedSubagentHeader(handle.header)) {
        throw new Error(`permission: cannot issue post-spawn scoped grant to delegated subagent session "${handle.id}"`)
      }
      if (safeRealpathSync(handle.header.cwd) !== workspacePath) {
        throw new Error(`permission: session "${handle.id}" does not belong to workspace "${workspaceId}"`)
      }
      for (const item of registry.list()) {
        if (item.id !== workspaceId && item.sessionIds.includes(handle.id)) {
          throw new Error(`permission: session "${handle.id}" is bound to workspace "${item.id}", not "${workspaceId}"`)
        }
      }
      const { events } = await handle.read(0)
      this.assertStorageGeneration(generation)
      this.resolveStableWorkspace(workspaceId, workspacePath)
      let boundWorkspaceId: string | undefined
      let existingLogged: readonly ScopedPermissionGrant[] = []
      for (const event of events) {
        const raw: { readonly type: string; readonly data?: unknown } = event
        if (raw.type === 'project/session-bound') {
          const parsed = boundWorkspacePayloadSchema.safeParse(raw.data)
          if (parsed.success) boundWorkspaceId = parsed.data.workspaceId
        } else if (event.type === 'permission/scoped-grants') {
          existingLogged = event.data.grants
        }
      }
      if (boundWorkspaceId !== undefined && boundWorkspaceId !== workspaceId) {
        throw new Error(
          `permission: session "${handle.id}" is bound to workspace "${boundWorkspaceId}", not "${workspaceId}"`,
        )
      }
      this.assertActiveWorkspaceMember(workspaceId, handle.id, workspacePath)
      const existingActive = existingLogged.filter(
        item => this.isGrantActive(item) && now < item.expiresAt,
      )
      nextEvent = {
        type: 'permission/scoped-grants',
        seq: SessionSeq(events.length),
        time: now,
        data: { grants: [...existingActive, grant] },
      }
    } catch (validationError: unknown) {
      await handle.close()
      throw validationError
    }

    if (domain !== undefined) {
      this.stagedGrantIds.add(grant.grantId)
      try {
        await domain.staging.put(grant.grantId, { startedAt: now })
        await domain.grants.put(grant.grantId, grant)
        this.assertStorageGeneration(generation)
        this.assertActiveWorkspaceMember(workspaceId, handle.id, workspacePath)
      } catch (stageError: unknown) {
        await handle.close()
        await this.abortStagedGrant(domain, grant.grantId, generation)
        throw stageError
      }
    }

    let closeAttempted = false
    try {
      await handle.append([nextEvent])
      await handle.flush()
      closeAttempted = true
      await handle.close()
    } catch (sessionError: unknown) {
      if (!closeAttempted) {
        try {
          await handle.close()
        } catch (closeError: unknown) {
          // Preserve the primary session write failure while releasing the lease.
          void closeError
        }
      }
      await this.abortStagedGrant(domain, grant.grantId, generation)
      throw sessionError
    }

    try {
      this.assertStorageGeneration(generation)
      this.assertActiveWorkspaceMember(workspaceId, handle.id, workspacePath)
      if (domain !== undefined) {
        await domain.staging.delete(grant.grantId)
      }
    } catch (commitError: unknown) {
      await this.abortStagedGrant(domain, grant.grantId, generation)
      throw commitError
    }
    /* v8 ignore next -- commit already persisted durably before any concurrent detach/reload. */
    if (generation !== this.storageGeneration) return
    this.stagedGrantIds.delete(grant.grantId)
    this.storeCommittedGrant(grant)
  }

  private attachStorageDomain(domainCtx: Context): Promise<void> {
    const generation = ++this.storageGeneration
    const wasUnconfigured = this.storageState.kind === 'unconfigured'
    const preMountGrants = wasUnconfigured ? [...this.committedGrants.values()] : []
    const preMountRevocations = wasUnconfigured ? [...this.revokedGrantIds] : []
    this.clearScopedGrantState()

    let openedDomain: ScopedGrantDomainHandle | undefined
    const ready = (async () => {
      let domain: ScopedGrantDomainHandle
      try {
        domain = await openScopedGrantDomain(domainCtx.storageDomain)
      } catch (error: unknown) {
        const failure = toError(error)
        /* v8 ignore next -- Cordis serializes fiber refreshes per inject slot. */
        if (generation !== this.storageGeneration) return
        this.storageState = { kind: 'failed', error: failure }
        this.ctx.logger.warn(`permission: failed to open permission_scoped_grants domain: ${failure.message}`)
        return
      }
      /* v8 ignore next 7 -- Cordis runs fiber disposers only after setup resolves. */
      if (
        generation !== this.storageGeneration
        || domainCtx.fiber.uid === null
        || domainCtx.fiber.state === FiberState.UNLOADING
      ) {
        await domain.close()
        return
      }
      openedDomain = domain
      try {
        await this.hydrateFromDomain(domain, generation, preMountGrants, preMountRevocations)
      } catch (error: unknown) {
        /* v8 ignore next -- Cordis serializes fiber refreshes per inject slot. */
        if (generation !== this.storageGeneration) return
        this.clearScopedGrantState()
        const failure = toError(error)
        this.storageState = { kind: 'failed', error: failure }
        this.ctx.logger.warn(`permission: failed to hydrate permission_scoped_grants domain: ${failure.message}`)
      }
    })()

    this.storageState = { kind: 'loading', ready }

    domainCtx.effect(() => async () => {
      /* v8 ignore else -- only the active generation owns storageState. */
      if (this.storageGeneration === generation) {
        this.storageGeneration += 1
        this.storageState = { kind: 'detached' }
        this.clearScopedGrantState()
      }
      await ready
      await openedDomain?.close()
    }, 'permissionPresets.grantDomain')

    return ready
  }

  private async hydrateFromDomain(
    domain: ScopedGrantDomainHandle,
    generation: number,
    preMountGrants: readonly ScopedPermissionGrant[],
    preMountRevocations: readonly string[],
  ): Promise<void> {
    for (const grantId of domain.revocations.keys()) {
      this.revokedGrantIds.add(grantId)
    }
    for (const grantId of preMountRevocations) {
      this.revokedGrantIds.add(grantId)
      await domain.revocations.put(grantId, { revokedAt: this.nowMs() })
    }
    for (const stagedId of domain.staging.keys()) {
      this.stagedGrantIds.add(stagedId)
      await this.abortStagedGrant(domain, stagedId, generation)
    }
    for (const [grantId, grant] of domain.grants.entries()) {
      if (this.revokedGrantIds.has(grantId) || this.stagedGrantIds.has(grantId)) {
        try {
          await domain.grants.delete(grantId)
        } catch (error: unknown) {
          this.ctx.logger.warn(
            `permission: failed to prune revoked grant "${grantId}": ${toError(error).message}`,
          )
        }
        continue
      }
      this.storeCommittedGrant(grant)
    }
    for (const grant of preMountGrants) {
      if (this.revokedGrantIds.has(grant.grantId) || this.committedGrants.has(grant.grantId)) continue
      await domain.grants.put(grant.grantId, grant)
      this.storeCommittedGrant(grant)
    }
    /* v8 ignore next -- Cordis serializes fiber refreshes per inject slot. */
    if (generation !== this.storageGeneration) return
    this.storageState = { kind: 'ready', domain }
  }

  private async abortStagedGrant(
    domain: ScopedGrantDomainHandle | undefined,
    grantId: string,
    generation: number,
  ): Promise<void> {
    if (generation === this.storageGeneration) {
      this.revokedGrantIds.add(grantId)
      this.committedGrants.delete(grantId)
      this.persistedTaskGrants.delete(grantId)
    }
    if (domain === undefined || generation !== this.storageGeneration) {
      this.stagedGrantIds.delete(grantId)
      return
    }
    try {
      await domain.revocations.put(grantId, { revokedAt: this.nowMs() })
      await domain.grants.delete(grantId)
      await domain.staging.delete(grantId)
      this.stagedGrantIds.delete(grantId)
    } catch (cleanupError: unknown) {
      // Keep `grantId` in `stagedGrantIds` and durable `staging` so neither
      // this process nor a restart can ever authorize the aborted grant.
      this.ctx.logger.warn(
        `permission: failed to finalize abort for staged grant "${grantId}": ${toError(cleanupError).message}`,
      )
    }
  }

  private async requireStorageDomainState(): Promise<{
    readonly domain: ScopedGrantDomainHandle | undefined
    readonly generation: number
  }> {
    await this.whenStorageReady()
    switch (this.storageState.kind) {
      case 'ready':
        return { domain: this.storageState.domain, generation: this.storageGeneration }
      case 'unconfigured':
        return { domain: undefined, generation: this.storageGeneration }
      case 'detached':
        throw new Error('permission: storageDomain is detached; cannot persist scoped permission change')
      case 'failed':
        throw this.storageState.error
      /* v8 ignore next 2 -- whenStorageReady loops until storageState leaves 'loading'. */
      case 'loading':
        return this.requireStorageDomainState()
    }
  }

  private isStorageReadable(): boolean {
    return this.storageState.kind === 'unconfigured' || this.storageState.kind === 'ready'
  }

  private clearScopedGrantState(): void {
    this.workspaceGrants.clear()
    this.persistedTaskGrants.clear()
    this.committedGrants.clear()
    this.revokedGrantIds.clear()
    this.stagedGrantIds.clear()
  }

  private storeCommittedGrant(grant: ScopedPermissionGrant): void {
    this.committedGrants.set(grant.grantId, grant)
    if (grant.scope === 'workspace') {
      const current = this.workspaceGrants.get(grant.workspaceId) ?? []
      const next = current.filter(item => item.grantId !== grant.grantId)
      next.push(grant)
      this.workspaceGrants.set(grant.workspaceId, next)
    } else {
      this.persistedTaskGrants.set(grant.grantId, grant)
    }
  }

  private isGrantActive(grant: ScopedPermissionGrant): boolean {
    if (!this.isStorageReadable()) return false
    if (this.revokedGrantIds.has(grant.grantId) || this.stagedGrantIds.has(grant.grantId)) {
      return false
    }
    const committed = this.committedGrants.get(grant.grantId)
    if (committed === undefined) return false
    return matchesCommittedGrant(grant, committed)
  }

  private nowMs(): number {
    const policy = this.ctx.get('sandboxPolicy')
    return policy !== undefined ? policy.now() : this.clock()
  }

  private isConfinementSupported(capability: SandboxCapabilityKind): boolean {
    if (capability === 'command') {
      return this.ctx.shell.sandboxMode !== undefined && this.ctx.get('sandbox') !== undefined
    }
    const fs = this.ctx.get('fs')
    return fs?.sandboxMode !== undefined
  }

  private activeWorkspaceGrants(workspaceId: WorkspaceId, now = this.nowMs()): ScopedPermissionGrant[] {
    if (!this.isStorageReadable()) return []
    const current = this.workspaceGrants.get(workspaceId) ?? []
    const active = current.filter(
      item => !this.revokedGrantIds.has(item.grantId) && !this.stagedGrantIds.has(item.grantId) && now < item.expiresAt,
    )
    if (active.length !== current.length) {
      if (active.length === 0) this.workspaceGrants.delete(workspaceId)
      else this.workspaceGrants.set(workspaceId, active)
    }
    return active
  }

  private loggedSessionGrants(session: Session): readonly ScopedPermissionGrant[] {
    const snap = this.ctx.sessionProjections.snapshot(session, ['scopedGrants']).values.scopedGrants
    return Array.isArray(snap) ? snap : []
  }

  private activeSessionGrants(session: Session, now: number): ScopedPermissionGrant[] {
    return this.loggedSessionGrants(session).filter(
      item => this.isGrantActive(item) && now < item.expiresAt,
    )
  }

  /** Resolve one configured or currently live fixed preset without throwing. */
  private specOf(name: string): PresetSpec | undefined {
    return this.presets[name]
      ?? (name === AUTO_PRESET && this.autoAdmit !== undefined ? AUTO_PRESET_SPEC : undefined)
  }
}

export default PermissionPresetService

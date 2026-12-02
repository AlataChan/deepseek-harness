/**
 * Ingress-owned durable deployment route state and authenticated local IPC channel
 * for staged route preparation, acknowledgement, generation-pinned admission,
 * previous-generation retention for in-flight work, and restart reconciliation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/ingress-route-state
 */

import { createServer, createConnection, type Server, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  boundFeishuGroupRouteSchema,
  type BoundFeishuGroupRoute,
  type IngressRouteCommitCommand,
  type IngressRouteCoordinator,
  type IngressRoutePrepareCommand,
} from './cloud-deployment-store.ts'
import { NdjsonLineBuffer, MAX_FRAME_BYTES } from './ipc.ts'

/** Storage domain name for ingress-owned deployment route generations. */
export const INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME = 'im_ingress_deployment_routes'

/** Schema version for the ingress deployment route storage domain. */
export const INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION = 1

/** Wire protocol version for tenant-to-ingress route coordination IPC. */
export const ROUTE_IPC_PROTOCOL_VERSION = 1

const ingressGenerationSnapshotSchema = z.object({
  generation: z.number().int().nonnegative(),
  revisionId: z.string().min(1),
  ingressEnabled: z.boolean(),
  groupRoute: boundFeishuGroupRouteSchema.nullable(),
}).strict()

/** Exact durable ingress route snapshot retained for one active or in-flight deployment generation. */
export type IngressGenerationSnapshot = z.infer<typeof ingressGenerationSnapshotSchema>

const ingressTenantRouteStateSchema = z.object({
  tenantId: z.string().min(1),
  activeRevisionId: z.string().min(1),
  activeGeneration: z.number().int().nonnegative(),
  activeIngressEnabled: z.boolean(),
  activeGroupRoute: boundFeishuGroupRouteSchema.nullable(),
  previousRevisionId: z.string().min(1).nullable(),
  previousGeneration: z.number().int().nonnegative().nullable(),
  previousGroupRoute: boundFeishuGroupRouteSchema.nullable(),
  /** Map of String(generation) -> exact route snapshot retained for active and all unsettled generations. */
  retainedGenerations: z.record(z.string().min(1), ingressGenerationSnapshotSchema).default({}),
  /** Map of in-flight deliveryKey -> pinned generation retained until settled. */
  inFlightDeliveryGenerations: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable ingress route state for one tenant, preserving all outstanding generation mappings while in-flight work settles. */
export type IngressTenantRouteState = z.infer<typeof ingressTenantRouteStateSchema>

const ingressPreparedRequestSchema = z.object({
  requestId: z.string().min(1),
  tenantId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  projectCode: z.string().min(1),
  ingressEnabled: z.boolean(),
  groupRoute: boundFeishuGroupRouteSchema.nullable(),
  preparedAt: z.iso.datetime(),
  committedAt: z.iso.datetime().nullable(),
}).strict()

/** Durable record proving ingress acknowledged preparation for a specific request ID. */
export type IngressPreparedRequestRecord = z.infer<typeof ingressPreparedRequestSchema>

/** Storage domain spec owned exclusively by the ingress process. */
export const ingressDeploymentRouteDomainSpec = defineDomain({
  name: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  version: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
  tables: {
    active_routes: domainTable<string, IngressTenantRouteState>(ingressTenantRouteStateSchema),
    prepared_requests: domainTable<string, IngressPreparedRequestRecord>(ingressPreparedRequestSchema),
  },
})

/**
 * Sole-writer ingress route store handling idempotent prepare/commit commands,
 * admission generation tagging, and previous-generation retention for in-flight deliveries.
 */
export class IngressDeploymentRouteStore implements IngressRouteCoordinator {
  private readonly activeRoutes: KvTable<string, IngressTenantRouteState>
  private readonly preparedRequests: KvTable<string, IngressPreparedRequestRecord>
  private readonly now: () => number
  private chain: Promise<unknown> = Promise.resolve()

  /**
   * @param domain - Ingress-owned `im_ingress_deployment_routes` storage domain.
   * @param now - Optional clock for deterministic tests.
   */
  constructor(
    domain: Domain<typeof ingressDeploymentRouteDomainSpec>,
    now: () => number = Date.now,
  ) {
    this.activeRoutes = domain.table('active_routes')
    this.preparedRequests = domain.table('prepared_requests')
    this.now = now
  }

  /**
   * Seed initial generation 0 state for a tenant if absent.
   *
   * @param input - Tenant ID, initial revision ID, and whether ingress task admission starts enabled.
   * @returns Existing or newly seeded route state.
   */
  ensureTenantSeed(input: {
    readonly tenantId: string
    readonly revisionId: string
    readonly ingressEnabled: boolean
    readonly groupRoute?: BoundFeishuGroupRoute | null | undefined
  }): Promise<IngressTenantRouteState> {
    return this.mutate(async () => {
      const existing = this.activeRoutes.get(input.tenantId)
      if (existing) return existing
      const initialSnapshot: IngressGenerationSnapshot = {
        generation: 0,
        revisionId: input.revisionId,
        ingressEnabled: input.ingressEnabled,
        groupRoute: input.groupRoute ?? null,
      }
      const seeded: IngressTenantRouteState = {
        tenantId: input.tenantId,
        activeRevisionId: input.revisionId,
        activeGeneration: 0,
        activeIngressEnabled: input.ingressEnabled,
        activeGroupRoute: input.groupRoute ?? null,
        previousRevisionId: null,
        previousGeneration: null,
        previousGroupRoute: null,
        retainedGenerations: { '0': initialSnapshot },
        inFlightDeliveryGenerations: {},
        updatedAt: this.nowIso(),
      }
      await this.activeRoutes.put(input.tenantId, seeded)
      return seeded
    })
  }

  /**
   * Durably record candidate route preparation while keeping the currently active revision serving.
   * Safe to retry with the same `requestId`.
   *
   * @param command - Candidate revision, generation, and route bindings.
   * @returns Acknowledgement proving durable preparation on ingress.
   */
  prepareRoute(command: IngressRoutePrepareCommand): Promise<{ readonly prepared: true; readonly generation: number }> {
    return this.mutate(async () => {
      const existing = this.preparedRequests.get(command.requestId)
      if (existing !== undefined) {
        if (
          existing.tenantId !== command.tenantId
          || existing.revisionId !== command.revisionId
          || existing.generation !== command.generation
        ) {
          throw new Error(`Conflicting ingress prepare request '${command.requestId}'`)
        }
        return { prepared: true, generation: existing.generation }
      }
      const record: IngressPreparedRequestRecord = {
        requestId: command.requestId,
        tenantId: command.tenantId,
        revisionId: command.revisionId,
        generation: command.generation,
        projectCode: command.projectCode,
        ingressEnabled: command.ingressEnabled,
        groupRoute: command.groupRoute,
        preparedAt: this.nowIso(),
        committedAt: null,
      }
      await this.preparedRequests.put(command.requestId, record)
      return { prepared: true, generation: record.generation }
    })
  }

  /**
   * Promote a previously prepared generation while retaining the previous generation mapping
   * until all in-flight deliveries tagged with that generation have settled.
   *
   * @param command - Commit request referencing the prepared `requestId` and generation.
   * @returns Commit confirmation with the newly active generation.
   */
  commitRoute(command: IngressRouteCommitCommand): Promise<{ readonly committed: true; readonly activeGeneration: number }> {
    return this.mutate(async () => {
      const prepared = this.preparedRequests.get(command.requestId)
      if (!prepared) {
        throw new Error(`Cannot commit unprepared ingress route request '${command.requestId}'`)
      }
      if (prepared.tenantId !== command.tenantId || prepared.generation !== command.generation) {
        throw new Error(`Ingress commit mismatch for request '${command.requestId}'`)
      }
      const nowIso = this.nowIso()
      const current = this.activeRoutes.get(command.tenantId)
      if (prepared.committedAt !== null && current !== undefined && current.activeGeneration >= command.generation) {
        return { committed: true, activeGeneration: current.activeGeneration }
      }
      // Recover idempotently if a prior commit wrote active_routes before crashing ahead of prepared_requests update.
      if (
        current !== undefined
        && (current.activeGeneration > command.generation
          || (current.activeGeneration === command.generation
            && current.activeRevisionId === command.revisionId
            && current.activeIngressEnabled === command.ingressEnabled
            && (current.activeGroupRoute?.routeId ?? null) === (command.groupRoute?.routeId ?? null)))
      ) {
        if (prepared.committedAt === null) {
          await this.preparedRequests.put(command.requestId, { ...prepared, committedAt: nowIso })
        }
        return { committed: true, activeGeneration: current.activeGeneration }
      }

      const previousInFlight = current?.inFlightDeliveryGenerations ?? {}
      const retained = normalizeRetainedGenerations(current)
      const activeSnapshot: IngressGenerationSnapshot = {
        generation: command.generation,
        revisionId: command.revisionId,
        ingressEnabled: command.ingressEnabled,
        groupRoute: command.groupRoute,
      }
      retained[String(command.generation)] = activeSnapshot
      const neededGenerations = new Set<number>([command.generation, ...Object.values(previousInFlight)])
      const nextRetained: Record<string, IngressGenerationSnapshot> = {}
      for (const [key, snapshot] of Object.entries(retained)) {
        if (neededGenerations.has(snapshot.generation)) {
          nextRetained[key] = snapshot
        }
      }
      const latestPrior = latestRetainedNonActiveSnapshot(nextRetained, command.generation)

      const nextState: IngressTenantRouteState = {
        tenantId: command.tenantId,
        activeRevisionId: command.revisionId,
        activeGeneration: command.generation,
        activeIngressEnabled: command.ingressEnabled,
        activeGroupRoute: command.groupRoute,
        previousRevisionId: latestPrior?.revisionId ?? null,
        previousGeneration: latestPrior?.generation ?? null,
        previousGroupRoute: latestPrior?.groupRoute ?? null,
        retainedGenerations: nextRetained,
        inFlightDeliveryGenerations: { ...previousInFlight },
        updatedAt: nowIso,
      }
      await this.activeRoutes.put(command.tenantId, nextState)
      await this.preparedRequests.put(command.requestId, { ...prepared, committedAt: nowIso })
      return { committed: true, activeGeneration: nextState.activeGeneration }
    })
  }

  /**
   * Inspect durable preparation and commit status for a request ID (used on tenant restart reconciliation).
   *
   * @param requestId - Activation or binding request identifier.
   * @returns Durable preparation/commit status recorded by ingress.
   */
  inspectRequest(requestId: string): Promise<{
    readonly prepared: boolean
    readonly committed: boolean
    readonly generation?: number | undefined
  }> {
    return this.mutate<{
      readonly prepared: boolean
      readonly committed: boolean
      readonly generation?: number | undefined
    }>(() => {
      const record = this.preparedRequests.get(requestId)
      if (!record) return Promise.resolve({ prepared: false, committed: false })
      const current = this.activeRoutes.get(record.tenantId)
      const appliedOnActive = current !== undefined
        && (current.activeGeneration > record.generation
          || (current.activeGeneration === record.generation
            && current.activeRevisionId === record.revisionId
            && current.activeIngressEnabled === record.ingressEnabled
            && (current.activeGroupRoute?.routeId ?? null) === (record.groupRoute?.routeId ?? null)))
      return Promise.resolve({
        prepared: true,
        committed: record.committedAt !== null || appliedOnActive,
        generation: record.generation,
      })
    })
  }

  /**
   * Pin an admitted delivery to the tenant's currently active generation (or verify its already-pinned
   * generation) so every outstanding generation's exact revision, enablement, and group route remain
   * preserved until settlement. Never silently remaps a missing or unknown generation to active.
   *
   * @param tenantId - Target tenant ID.
   * @param deliveryKey - Canonical ingress delivery key.
   * @param expectedGeneration - Optional explicit generation that must already be retained.
   * @returns Pinned generation, revision ID, ingress enablement, and route snapshot.
   */
  trackInFlightDelivery(
    tenantId: string,
    deliveryKey: string,
    expectedGeneration?: number,
  ): Promise<IngressGenerationSnapshot> {
    return this.mutate(async () => {
      const current = this.activeRoutes.get(tenantId)
      if (!current) throw new Error(`No ingress route state for tenant '${tenantId}'`)
      const retained = normalizeRetainedGenerations(current)
      const existingGen = current.inFlightDeliveryGenerations[deliveryKey]
      if (expectedGeneration !== undefined && existingGen !== undefined && existingGen !== expectedGeneration) {
        throw new Error(
          `Delivery '${deliveryKey}' is already pinned to generation ${existingGen}; cannot remap to generation ${expectedGeneration}`,
        )
      }
      const pinnedGen = existingGen ?? expectedGeneration ?? current.activeGeneration
      const snapshot = retained[String(pinnedGen)]
      if (snapshot === undefined) {
        throw new Error(
          `Unknown or retired ingress route generation ${pinnedGen} for tenant '${tenantId}' (active generation is ${current.activeGeneration})`,
        )
      }
      if (existingGen === undefined || !Object.prototype.hasOwnProperty.call(current.retainedGenerations, String(pinnedGen))) {
        const nextInFlight = {
          ...current.inFlightDeliveryGenerations,
          [deliveryKey]: pinnedGen,
        }
        const latestPrior = latestRetainedNonActiveSnapshot(retained, current.activeGeneration)
        await this.activeRoutes.put(tenantId, {
          ...current,
          previousRevisionId: latestPrior?.revisionId ?? null,
          previousGeneration: latestPrior?.generation ?? null,
          previousGroupRoute: latestPrior?.groupRoute ?? null,
          retainedGenerations: retained,
          inFlightDeliveryGenerations: nextInFlight,
          updatedAt: this.nowIso(),
        })
      }
      return snapshot
    })
  }

  /**
   * Release an in-flight delivery pin and retire any non-active generation snapshots
   * once no unsettled deliveries remain on those generations.
   *
   * @param tenantId - Target tenant ID.
   * @param deliveryKey - Settled delivery key.
   * @returns Updated route state.
   */
  settleInFlightDelivery(tenantId: string, deliveryKey: string): Promise<IngressTenantRouteState | undefined> {
    return this.mutate(async () => {
      const current = this.activeRoutes.get(tenantId)
      if (!current) return undefined
      if (!Object.prototype.hasOwnProperty.call(current.inFlightDeliveryGenerations, deliveryKey)) {
        return current
      }
      const nextInFlight = Object.fromEntries(
        Object.entries(current.inFlightDeliveryGenerations).filter(([key]) => key !== deliveryKey),
      )
      const neededGenerations = new Set<number>([current.activeGeneration, ...Object.values(nextInFlight)])
      const retained = normalizeRetainedGenerations(current)
      const nextRetained: Record<string, IngressGenerationSnapshot> = {}
      for (const [key, snapshot] of Object.entries(retained)) {
        if (neededGenerations.has(snapshot.generation)) {
          nextRetained[key] = snapshot
        }
      }
      const latestPrior = latestRetainedNonActiveSnapshot(nextRetained, current.activeGeneration)
      const next: IngressTenantRouteState = {
        ...current,
        inFlightDeliveryGenerations: nextInFlight,
        retainedGenerations: nextRetained,
        previousRevisionId: latestPrior?.revisionId ?? null,
        previousGeneration: latestPrior?.generation ?? null,
        previousGroupRoute: latestPrior?.groupRoute ?? null,
        updatedAt: this.nowIso(),
      }
      await this.activeRoutes.put(tenantId, next)
      return next
    })
  }

  /**
   * Look up a retained generation snapshot for `tenantId` synchronously without falling back to active.
   *
   * @param tenantId - Target tenant ID.
   * @param generation - Deployment generation to inspect.
   * @returns Exact retained generation snapshot, or undefined when unknown or already retired.
   */
  getRetainedGeneration(tenantId: string, generation: number): IngressGenerationSnapshot | undefined {
    const state = this.activeRoutes.get(tenantId)
    if (!state) return undefined
    const retained = normalizeRetainedGenerations(state)
    return retained[String(generation)]
  }

  /**
   * Read the current durable route state for a tenant synchronously.
   *
   * @param tenantId - Target tenant ID.
   * @returns Current ingress route state or undefined.
   */
  getTenantState(tenantId: string): IngressTenantRouteState | undefined {
    return this.activeRoutes.get(tenantId)
  }

  /**
   * List all durable tenant route states managed by this ingress store.
   *
   * @returns Array of all stored tenant route states.
   */
  listTenantStates(): readonly IngressTenantRouteState[] {
    return Array.from(this.activeRoutes.entries(), ([, state]) => state)
  }

  /**
   * List all currently enabled bound Feishu group routes across managed tenants whose ingress task admission is active.
   *
   * @returns Enabled active Feishu group routes.
   */
  listActiveGroupRoutes(): readonly BoundFeishuGroupRoute[] {
    const routes: BoundFeishuGroupRoute[] = []
    for (const state of this.listTenantStates()) {
      if (
        state.activeIngressEnabled
        && state.activeGroupRoute !== null
        && state.activeGroupRoute.enabled
        && state.activeGroupRoute.disabledAt === null
      ) {
        routes.push(state.activeGroupRoute)
      }
    }
    return routes
  }

  /**
   * Find an active enabled Feishu group route matching `(appId, chatId)` across managed tenants.
   *
   * @param appId - Feishu application ID.
   * @param chatId - Feishu group chat ID.
   * @returns Matching active group route, or undefined when none is enabled.
   */
  findActiveGroupRoute(appId: string, chatId: string): BoundFeishuGroupRoute | undefined {
    return this.listActiveGroupRoutes().find(route => route.appId === appId && route.chatId === chatId)
  }

  /**
   * Resolve the group route applicable to one in-flight or active delivery on `tenantId`,
   * preserving the exact retained generation route while an earlier-generation delivery settles
   * and never remapping a tracked delivery to a later generation's route.
   *
   * @param tenantId - Target tenant ID.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Pinned or active bound Feishu group route, or undefined.
   */
  findGroupRouteForDelivery(tenantId: string, deliveryKey: string): BoundFeishuGroupRoute | undefined {
    const state = this.activeRoutes.get(tenantId)
    if (!state) return undefined
    const pinnedGen = state.inFlightDeliveryGenerations[deliveryKey]
    if (pinnedGen !== undefined) {
      const retained = normalizeRetainedGenerations(state)
      const snapshot = retained[String(pinnedGen)]
      if (!snapshot || !snapshot.ingressEnabled || !snapshot.groupRoute?.enabled || snapshot.groupRoute.disabledAt !== null) {
        return undefined
      }
      return snapshot.groupRoute
    }
    if (!state.activeIngressEnabled || !state.activeGroupRoute?.enabled || state.activeGroupRoute.disabledAt !== null) {
      return undefined
    }
    return state.activeGroupRoute
  }

  /**
   * Check whether a Feishu `(appId, chatId)` is any active or retained bound group route.
   *
   * @param appId - Feishu application ID.
   * @param chatId - Candidate chat ID.
   * @returns True when `chatId` is known as a bound group route.
   */
  hasBoundGroupChat(appId: string, chatId: string): boolean {
    for (const state of this.listTenantStates()) {
      if (state.activeGroupRoute?.appId === appId && state.activeGroupRoute.chatId === chatId) return true
      if (state.previousGroupRoute?.appId === appId && state.previousGroupRoute.chatId === chatId) return true
      for (const snapshot of Object.values(state.retainedGenerations)) {
        if (snapshot.groupRoute?.appId === appId && snapshot.groupRoute.chatId === chatId) return true
      }
    }
    return false
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
}

// --- Authenticated Local Unix-Socket IPC Channel for Tenant <-> Ingress Route Coordination ---

const routeIpcRequestSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1),
    type: z.literal('init'),
    protocolVersion: z.number().int(),
    tenantId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('prepare_route'),
    command: z.object({
      requestId: z.string().min(1),
      tenantId: z.string().min(1),
      revisionId: z.string().min(1),
      generation: z.number().int().nonnegative(),
      projectCode: z.string().min(1),
      ingressEnabled: z.boolean(),
      groupRoute: boundFeishuGroupRouteSchema.nullable(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('commit_route'),
    command: z.object({
      requestId: z.string().min(1),
      tenantId: z.string().min(1),
      revisionId: z.string().min(1),
      generation: z.number().int().nonnegative(),
      previousGeneration: z.number().int().nonnegative().nullable(),
      ingressEnabled: z.boolean(),
      groupRoute: boundFeishuGroupRouteSchema.nullable(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('inspect_request'),
    requestId: z.string().min(1),
  }).strict(),
])

const routeIpcResponseSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1),
    type: z.literal('init_ack'),
    protocolVersion: z.number().int(),
    tenantId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('prepare_route_ack'),
    prepared: z.literal(true),
    generation: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('commit_route_ack'),
    committed: z.literal(true),
    activeGeneration: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('inspect_request_ack'),
    prepared: z.boolean(),
    committed: z.boolean(),
    generation: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('error'),
    message: z.string(),
  }).strict(),
])

/** Fault-injection options used strictly by Milestone B crash-recovery tests. */
export interface RouteIpcServerFaultHooks {
  /** Called before durable prepare runs; throwing simulates a crash before ingress acknowledges. */
  readonly onBeforePrepare?: ((command: IngressRoutePrepareCommand) => Promise<void> | void) | undefined
  /** Called AFTER durable prepare persists to SQLite and BEFORE writing the IPC ack frame (lost ack). */
  readonly onAfterPrepareBeforeAck?: ((command: IngressRoutePrepareCommand) => Promise<void> | void) | undefined
  /** Called BEFORE durable commit runs; throwing simulates a failure before commit applies. */
  readonly onBeforeCommit?: ((command: IngressRouteCommitCommand) => Promise<void> | void) | undefined
  /** Called AFTER durable commit persists to SQLite and BEFORE writing the IPC ack frame (commit-applied / ack-lost). */
  readonly onAfterCommitBeforeAck?: ((command: IngressRouteCommitCommand) => Promise<void> | void) | undefined
}

/** Server-side Unix-socket permission and per-tenant group isolation policy for `IngressRouteIpcServer`. */
export interface RouteIpcSocketServerPolicy {
  /** POSIX socket mode (`0o600` same-user default; `0o660` for protected per-tenant group directories). */
  readonly socketMode?: 0o600 | 0o660 | undefined
  /** Required per-tenant GID on both the parent directory and bound socket when `socketMode === 0o660`. */
  readonly expectedClientGid?: number | undefined
}

/** Client-side Unix-socket ownership and ancestor protection policy for `IngressRouteIpcClient`. */
export interface RouteIpcSocketClientPolicy {
  /** Canonical protected root containing per-tenant route socket directories (e.g. `/run/dsh-im-routes`). */
  readonly root: string
  /** Trusted ingress UID owning the per-tenant directory and route socket. */
  readonly trustedIngressUid: number
  /** Expected per-tenant GID granted group access (`0660`) to the route socket. */
  readonly expectedClientGid: number
}

/**
 * Verify that a cross-user ingress route IPC socket sits inside a protected canonical per-tenant
 * directory owned by the trusted ingress UID and scoped exclusively to the tenant's GID.
 *
 * @param socketPath - Configured absolute route IPC socket path.
 * @param policy - Administrator-configured root, trusted ingress UID, and expected tenant GID.
 * @returns Completion only when every ancestor and the socket inode satisfy the isolation invariants.
 */
export async function verifyRouteIpcSocket(
  socketPath: string,
  policy: RouteIpcSocketClientPolicy,
): Promise<void> {
  const { root, trustedIngressUid, expectedClientGid } = policy
  if (
    !isAbsolute(root)
    || resolve(root) !== root
    || root === '/'
    || !Number.isSafeInteger(trustedIngressUid)
    || trustedIngressUid < 0
    || !Number.isSafeInteger(expectedClientGid)
    || expectedClientGid < 0
  ) {
    throw new Error('Route IPC socket verification requires a canonical root, trusted ingress UID, and tenant GID')
  }
  const rel = relative(root, socketPath)
  if (!isAbsolute(socketPath) || resolve(socketPath) !== socketPath || rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Route IPC socket path is outside the protected route socket root')
  }
  if (await fs.realpath(socketPath) !== socketPath) {
    throw new Error('Route IPC socket ancestors must not contain symlinks')
  }
  const leafDir = dirname(socketPath)
  if (leafDir === root) {
    throw new Error('Route IPC socket must reside inside a per-tenant subdirectory below the protected root')
  }
  const leafStat = await fs.lstat(leafDir)
  if (
    !leafStat.isDirectory()
    || leafStat.isSymbolicLink()
    || leafStat.uid !== trustedIngressUid
    || leafStat.gid !== expectedClientGid
    || (leafStat.mode & 0o777) !== 0o750
  ) {
    throw new Error('Per-tenant route IPC directory requires trusted ingress ownership, tenant GID, and mode 0750/2750')
  }
  for (let current = dirname(leafDir); ; current = dirname(current)) {
    const dirStat = await fs.lstat(current)
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== 0 || (dirStat.mode & 0o022) !== 0) {
      throw new Error('Route IPC socket ancestor directories must be root-owned and protected against replacement')
    }
    if (current === '/') break
  }
  const sockStat = await fs.lstat(socketPath)
  if (
    !sockStat.isSocket()
    || sockStat.uid !== trustedIngressUid
    || sockStat.gid !== expectedClientGid
    || (sockStat.mode & 0o777) !== 0o660
  ) {
    throw new Error('Route IPC socket requires trusted ingress ownership, tenant GID, and mode 0660')
  }
}

/** Typed error distinguishing pre-send, server-refused, and uncertain post-send IPC failures. */
export class IngressRouteIpcError extends Error {
  /**
   * @param phase - Whether the error occurred before sending, as an explicit server error,
   * or after transmitting (ack-lost / uncertain).
   * @param message - Safe non-secret diagnostic message.
   */
  constructor(
    readonly phase: 'before_send' | 'server_error' | 'after_send',
    message: string,
  ) {
    super(message)
    this.name = 'IngressRouteIpcError'
  }
}

/**
 * Permissioned local Unix-socket server mounted in the ingress process to accept
 * authenticated, idempotent route prepare/commit/inspect commands from one tenant runtime.
 */
export class IngressRouteIpcServer {
  private server: Server | undefined
  private readonly sockets = new Set<Socket>()
  private closed = false

  /**
   * @param socketPath - Permissioned Unix domain socket path.
   * @param expectedTenantId - Authorized tenant ID accepted on handshake.
   * @param store - Sole-writer ingress route store.
   * @param faultHooks - Optional test hooks for simulating pre-ack or lost-ack crashes.
   * @param socketPolicy - Optional POSIX mode and per-tenant GID isolation policy.
   */
  constructor(
    private readonly socketPath: string,
    private readonly expectedTenantId: string,
    private readonly store: IngressDeploymentRouteStore,
    private readonly faultHooks?: RouteIpcServerFaultHooks,
    private readonly socketPolicy?: RouteIpcSocketServerPolicy,
  ) {}

  /**
   * Bind the Unix domain socket, enforce the configured POSIX mode (`0o600` or `0o660`),
   * and fail closed if parent protection, `chmod`, or resulting socket ownership/mode checks fail.
   *
   * @returns Completion once listening and verified on disk.
   */
  async listen(): Promise<void> {
    if (this.closed) throw new Error('Ingress route IPC server is closed')
    if (this.server) return
    const mode = this.socketPolicy?.socketMode ?? (this.socketPolicy?.expectedClientGid !== undefined ? 0o660 : 0o600)
    const expectedGid = this.socketPolicy?.expectedClientGid
    const parentDir = dirname(this.socketPath)
    const parentStat = await fs.lstat(parentDir)
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw new Error(`Ingress route IPC parent '${parentDir}' must be a real directory`)
    }
    if (mode === 0o660) {
      if ((parentStat.mode & 0o027) !== 0) {
        throw new Error(
          `Ingress route IPC parent '${parentDir}' must not be group-writable or world-accessible for mode 0660 (got 0${(parentStat.mode & 0o777).toString(8)})`,
        )
      }
      if (expectedGid !== undefined && parentStat.gid !== expectedGid) {
        throw new Error(
          `Ingress route IPC parent '${parentDir}' group mismatch (expected gid ${expectedGid}, got ${parentStat.gid})`,
        )
      }
    }
    try {
      const existing = await fs.lstat(this.socketPath)
      if (!existing.isSocket()) {
        throw new Error(`Refusing to replace non-socket path '${this.socketPath}' for ingress route IPC`)
      }
      await fs.unlink(this.socketPath)
    } catch (error) {
      if (!isEnoentError(error)) throw error
    }
    const server = createServer((socket) => {
      this.attachSocket(socket)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.once('listening', () => {
        server.removeListener('error', rejectListen)
        resolveListen()
      })
      server.listen(this.socketPath)
    })
    try {
      await fs.chmod(this.socketPath, mode)
      const sockStat = await fs.lstat(this.socketPath)
      if (!sockStat.isSocket() || (sockStat.mode & 0o777) !== mode) {
        throw new Error(
          `Ingress route IPC socket mode verification failed (expected 0${mode.toString(8)}, got 0${(sockStat.mode & 0o777).toString(8)})`,
        )
      }
      if (mode === 0o660 && expectedGid !== undefined && sockStat.gid !== expectedGid) {
        throw new Error(
          `Ingress route IPC socket group verification failed (expected gid ${expectedGid}, got ${sockStat.gid}); provision parent directory with setgid (2750)`,
        )
      }
    } catch (error) {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
      })
      try {
        await fs.unlink(this.socketPath)
      } catch (_unlinkError) {
        // Best-effort cleanup of partially initialized socket before rethrowing verification failure.
      }
      throw error
    }
    this.server = server
  }

  /**
   * Close the listening socket, destroy active connections, and unlink the socket inode.
   *
   * @returns Completion once torn down and cleaned up.
   */
  async close(): Promise<void> {
    this.closed = true
    for (const socket of this.sockets) {
      socket.destroy()
    }
    this.sockets.clear()
    const server = this.server
    this.server = undefined
    if (server) {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
      })
    }
    try {
      await fs.unlink(this.socketPath)
    } catch (error) {
      if (!isEnoentError(error)) throw error
    }
  }

  private attachSocket(socket: Socket): void {
    this.sockets.add(socket)
    let handshaken = false
    const buffer = new NdjsonLineBuffer(MAX_FRAME_BYTES)
    socket.on('close', () => { this.sockets.delete(socket) })
    socket.on('error', () => { socket.destroy() })
    socket.on('data', (chunk: Buffer) => {
      let messages: unknown[]
      try {
        messages = buffer.push(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const message of messages) {
        void this.handleMessage(socket, message, () => handshaken, () => { handshaken = true })
      }
    })
  }

  private async handleMessage(
    socket: Socket,
    raw: unknown,
    isHandshaken: () => boolean,
    markHandshaken: () => void,
  ): Promise<void> {
    const parsed = routeIpcRequestSchema.safeParse(raw)
    if (!parsed.success) {
      const id = typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string' ? raw.id : 'unknown'
      writeFrame(socket, { id, type: 'error', message: 'Invalid route IPC frame' })
      return
    }
    const frame = parsed.data
    try {
      if (frame.type === 'init') {
        if (frame.protocolVersion !== ROUTE_IPC_PROTOCOL_VERSION || frame.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Unauthorized tenant or protocol mismatch' })
          socket.end()
          return
        }
        markHandshaken()
        writeFrame(socket, {
          id: frame.id,
          type: 'init_ack',
          protocolVersion: ROUTE_IPC_PROTOCOL_VERSION,
          tenantId: this.expectedTenantId,
        })
        return
      }
      if (!isHandshaken()) {
        writeFrame(socket, { id: frame.id, type: 'error', message: 'Handshake required before route commands' })
        socket.end()
        return
      }
      if (frame.type === 'prepare_route') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on prepare_route' })
          return
        }
        if (this.faultHooks?.onBeforePrepare) {
          await this.faultHooks.onBeforePrepare(frame.command)
        }
        const prepared = await this.store.prepareRoute(frame.command)
        if (this.faultHooks?.onAfterPrepareBeforeAck) {
          try {
            await this.faultHooks.onAfterPrepareBeforeAck(frame.command)
          } catch {
            // Simulate crash/lost-ack after durable prepare by severing the socket without sending a reply frame.
            socket.destroy()
            return
          }
        }
        writeFrame(socket, { id: frame.id, type: 'prepare_route_ack', prepared: true, generation: prepared.generation })
        return
      }
      if (frame.type === 'commit_route') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on commit_route' })
          return
        }
        if (this.faultHooks?.onBeforeCommit) {
          await this.faultHooks.onBeforeCommit(frame.command)
        }
        const committed = await this.store.commitRoute(frame.command)
        if (this.faultHooks?.onAfterCommitBeforeAck) {
          try {
            await this.faultHooks.onAfterCommitBeforeAck(frame.command)
          } catch {
            // Simulate commit-applied / ack-lost by severing the socket without sending commit_route_ack.
            socket.destroy()
            return
          }
        }
        writeFrame(socket, {
          id: frame.id,
          type: 'commit_route_ack',
          committed: true,
          activeGeneration: committed.activeGeneration,
        })
        return
      }
      const inspected = await this.store.inspectRequest(frame.requestId)
      writeFrame(socket, {
        id: frame.id,
        type: 'inspect_request_ack',
        prepared: inspected.prepared,
        committed: inspected.committed,
        ...(inspected.generation !== undefined ? { generation: inspected.generation } : {}),
      })
    } catch (error) {
      if (!socket.destroyed) {
        writeFrame(socket, {
          id: frame.id,
          type: 'error',
          message: error instanceof Error ? error.message : 'Ingress route IPC failed',
        })
      }
    }
  }
}

/**
 * Authenticated local Unix-socket client used by the tenant runtime to coordinate
 * idempotent route preparation, commit, and restart reconciliation with ingress.
 */
export class IngressRouteIpcClient implements IngressRouteCoordinator {
  /**
   * @param socketPath - Permissioned ingress route IPC Unix socket path.
   * @param tenantId - Tenant identity authenticated during handshake.
   * @param timeoutMs - Per-command timeout in milliseconds.
   * @param socketPolicy - Optional filesystem authentication policy verifying ingress ownership and tenant GID.
   */
  constructor(
    private readonly socketPath: string,
    private readonly tenantId: string,
    private readonly timeoutMs = 5_000,
    private readonly socketPolicy?: RouteIpcSocketClientPolicy,
  ) {}

  /**
   * Send an idempotent `prepare_route` command to ingress over the local IPC channel.
   *
   * @param command - Candidate revision and generation to stage on ingress.
   * @returns Durable preparation acknowledgement from ingress.
   */
  async prepareRoute(command: IngressRoutePrepareCommand): Promise<{ readonly prepared: true; readonly generation: number }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'prepare_route', command })
    if (res.type !== 'prepare_route_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected prepare_route response')
    }
    return { prepared: true, generation: res.generation }
  }

  /**
   * Send an idempotent `commit_route` command to ingress after CAS promotion succeeds.
   *
   * @param command - Promoted revision and generation with previous generation reference.
   * @returns Commit confirmation from ingress.
   */
  async commitRoute(command: IngressRouteCommitCommand): Promise<{ readonly committed: true; readonly activeGeneration: number }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'commit_route', command })
    if (res.type !== 'commit_route_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected commit_route response')
    }
    return { committed: true, activeGeneration: res.activeGeneration }
  }

  /**
   * Query durable ingress preparation/commit state for a request ID during restart reconciliation.
   *
   * @param requestId - Activation or route-binding request identifier.
   * @returns Durable preparation/commit status from ingress.
   */
  async inspectRequest(requestId: string): Promise<{
    readonly prepared: boolean
    readonly committed: boolean
    readonly generation?: number | undefined
  }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'inspect_request', requestId })
    if (res.type !== 'inspect_request_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected inspect_request response')
    }
    return {
      prepared: res.prepared,
      committed: res.committed,
      ...(res.generation !== undefined ? { generation: res.generation } : {}),
    }
  }

  private async roundTrip(request: z.infer<typeof routeIpcRequestSchema>): Promise<z.infer<typeof routeIpcResponseSchema>> {
    if (this.socketPolicy !== undefined) {
      try {
        await verifyRouteIpcSocket(this.socketPath, this.socketPolicy)
      } catch (error) {
        throw new IngressRouteIpcError(
          'before_send',
          error instanceof Error ? error.message : 'Ingress route IPC socket verification failed',
        )
      }
    }
    return new Promise((resolvePromise, reject) => {
      let settled = false
      const socket = createConnection(this.socketPath)
      const buffer = new NdjsonLineBuffer(MAX_FRAME_BYTES)
      const initId = randomUUID()
      let handshaken = false
      let requestSent = false

      const finish = (error: Error | null, response?: z.infer<typeof routeIpcResponseSchema>) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        if (error) reject(error)
        else if (response) resolvePromise(response)
      }

      const timer = setTimeout(() => {
        finish(new IngressRouteIpcError(
          requestSent ? 'after_send' : 'before_send',
          `Ingress route IPC timed out after ${this.timeoutMs}ms`,
        ))
      }, this.timeoutMs)

      socket.once('error', (err) => {
        finish(new IngressRouteIpcError(requestSent ? 'after_send' : 'before_send', err.message))
      })
      socket.once('close', () => {
        if (!settled) {
          finish(new IngressRouteIpcError(
            requestSent ? 'after_send' : 'before_send',
            'Ingress route IPC socket closed before response',
          ))
        }
      })
      socket.once('connect', () => {
        writeFrame(socket, {
          id: initId,
          type: 'init',
          protocolVersion: ROUTE_IPC_PROTOCOL_VERSION,
          tenantId: this.tenantId,
        })
      })
      socket.on('data', (chunk: Buffer) => {
        let messages: unknown[]
        try {
          messages = buffer.push(chunk)
        } catch (error) {
          finish(new IngressRouteIpcError(
            requestSent ? 'after_send' : 'before_send',
            error instanceof Error ? error.message : 'Malformed route IPC frame',
          ))
          return
        }
        for (const raw of messages) {
          const parsed = routeIpcResponseSchema.safeParse(raw)
          if (!parsed.success) {
            finish(new IngressRouteIpcError(
              requestSent ? 'after_send' : 'before_send',
              'Schema validation failed on ingress route IPC response',
            ))
            return
          }
          const msg = parsed.data
          if (!handshaken) {
            if (msg.id !== initId || msg.type !== 'init_ack') {
              finish(new IngressRouteIpcError(
                'before_send',
                msg.type === 'error' ? msg.message : 'Ingress route IPC handshake failed',
              ))
              return
            }
            handshaken = true
            requestSent = true
            writeFrame(socket, request)
            continue
          }
          if (msg.id === request.id) {
            finish(null, msg)
            return
          }
        }
      })
    })
  }
}

function writeFrame(socket: Socket, frame: unknown): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(frame)}\n`)
  }
}

function isEnoentError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function normalizeRetainedGenerations(
  state: IngressTenantRouteState | undefined,
): Record<string, IngressGenerationSnapshot> {
  const result: Record<string, IngressGenerationSnapshot> = {}
  if (!state) return result
  for (const [key, snapshot] of Object.entries(state.retainedGenerations)) {
    result[key] = snapshot
  }
  if (!Object.prototype.hasOwnProperty.call(result, String(state.activeGeneration))) {
    result[String(state.activeGeneration)] = {
      generation: state.activeGeneration,
      revisionId: state.activeRevisionId,
      ingressEnabled: state.activeIngressEnabled,
      groupRoute: state.activeGroupRoute,
    }
  }
  if (
    state.previousGeneration !== null
    && state.previousRevisionId !== null
    && !Object.prototype.hasOwnProperty.call(result, String(state.previousGeneration))
  ) {
    result[String(state.previousGeneration)] = {
      generation: state.previousGeneration,
      revisionId: state.previousRevisionId,
      ingressEnabled: state.activeIngressEnabled,
      groupRoute: state.previousGroupRoute,
    }
  }
  return result
}

function latestRetainedNonActiveSnapshot(
  retained: Readonly<Record<string, IngressGenerationSnapshot>>,
  activeGeneration: number,
): IngressGenerationSnapshot | undefined {
  let latest: IngressGenerationSnapshot | undefined
  for (const snapshot of Object.values(retained)) {
    if (snapshot.generation === activeGeneration) continue
    if (latest === undefined || snapshot.generation > latest.generation) {
      latest = snapshot
    }
  }
  return latest
}

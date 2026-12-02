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

const ingressTenantRouteStateSchema = z.object({
  tenantId: z.string().min(1),
  activeRevisionId: z.string().min(1),
  activeGeneration: z.number().int().nonnegative(),
  activeIngressEnabled: z.boolean(),
  activeGroupRoute: boundFeishuGroupRouteSchema.nullable(),
  previousRevisionId: z.string().min(1).nullable(),
  previousGeneration: z.number().int().nonnegative().nullable(),
  previousGroupRoute: boundFeishuGroupRouteSchema.nullable(),
  /** Map of in-flight deliveryKey -> pinned generation retained until settled. */
  inFlightDeliveryGenerations: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable ingress route state for one tenant, preserving previous generation mappings while in-flight work settles. */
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
      const seeded: IngressTenantRouteState = {
        tenantId: input.tenantId,
        activeRevisionId: input.revisionId,
        activeGeneration: 0,
        activeIngressEnabled: input.ingressEnabled,
        activeGroupRoute: input.groupRoute ?? null,
        previousRevisionId: null,
        previousGeneration: null,
        previousGroupRoute: null,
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
      const hasPreviousInFlight = current !== undefined
        && Object.values(previousInFlight).some(gen => gen === current.activeGeneration)

      const nextState: IngressTenantRouteState = {
        tenantId: command.tenantId,
        activeRevisionId: command.revisionId,
        activeGeneration: command.generation,
        activeIngressEnabled: command.ingressEnabled,
        activeGroupRoute: command.groupRoute,
        previousRevisionId: current?.activeRevisionId ?? null,
        previousGeneration: current !== undefined ? current.activeGeneration : command.previousGeneration,
        previousGroupRoute: current === undefined
          ? null
          : (current.activeGroupRoute ?? (hasPreviousInFlight ? current.previousGroupRoute : null)),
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
   * Pin an admitted delivery to the tenant's currently active generation so previous route mappings
   * remain available until this delivery settles.
   *
   * @param tenantId - Target tenant ID.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Pinned generation, revision ID, and route active at admission time.
   */
  trackInFlightDelivery(tenantId: string, deliveryKey: string): Promise<{
    readonly generation: number
    readonly revisionId: string
    readonly ingressEnabled: boolean
    readonly groupRoute: BoundFeishuGroupRoute | null
  }> {
    return this.mutate(async () => {
      const current = this.activeRoutes.get(tenantId)
      if (!current) throw new Error(`No ingress route state for tenant '${tenantId}'`)
      const existingGen = current.inFlightDeliveryGenerations[deliveryKey]
      const pinnedGen = existingGen ?? current.activeGeneration
      if (existingGen === undefined) {
        await this.activeRoutes.put(tenantId, {
          ...current,
          inFlightDeliveryGenerations: {
            ...current.inFlightDeliveryGenerations,
            [deliveryKey]: pinnedGen,
          },
          updatedAt: this.nowIso(),
        })
      }
      const isPrevious = pinnedGen === current.previousGeneration && pinnedGen !== current.activeGeneration
      return {
        generation: pinnedGen,
        revisionId: isPrevious ? (current.previousRevisionId ?? current.activeRevisionId) : current.activeRevisionId,
        ingressEnabled: current.activeIngressEnabled,
        groupRoute: isPrevious ? current.previousGroupRoute : current.activeGroupRoute,
      }
    })
  }

  /**
   * Release an in-flight delivery pin and retire retained previous-generation mapping once drained.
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
      const stillNeedsPrevious = current.previousGeneration !== null
        && Object.values(nextInFlight).some(gen => gen === current.previousGeneration)
      const next: IngressTenantRouteState = {
        ...current,
        inFlightDeliveryGenerations: nextInFlight,
        ...(stillNeedsPrevious
          ? {}
          : {
            previousRevisionId: null,
            previousGeneration: null,
            previousGroupRoute: null,
          }),
        updatedAt: this.nowIso(),
      }
      await this.activeRoutes.put(tenantId, next)
      return next
    })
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
   * preserving the retained previous-generation route while an earlier-generation delivery settles.
   *
   * @param tenantId - Target tenant ID.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Pinned or active bound Feishu group route, or undefined.
   */
  findGroupRouteForDelivery(tenantId: string, deliveryKey: string): BoundFeishuGroupRoute | undefined {
    const state = this.activeRoutes.get(tenantId)
    if (!state) return undefined
    const pinnedGen = state.inFlightDeliveryGenerations[deliveryKey]
    if (pinnedGen !== undefined && pinnedGen === state.previousGeneration && pinnedGen !== state.activeGeneration) {
      return state.previousGroupRoute ?? undefined
    }
    if (!state.activeIngressEnabled || !state.activeGroupRoute?.enabled || state.activeGroupRoute.disabledAt !== null) {
      return undefined
    }
    return state.activeGroupRoute
  }

  /**
   * Check whether a Feishu `(appId, chatId)` is any active or previously retained bound group route.
   *
   * @param appId - Feishu application ID.
   * @param chatId - Candidate chat ID.
   * @returns True when `chatId` is known as a bound group route.
   */
  hasBoundGroupChat(appId: string, chatId: string): boolean {
    for (const state of this.listTenantStates()) {
      if (state.activeGroupRoute?.appId === appId && state.activeGroupRoute.chatId === chatId) return true
      if (state.previousGroupRoute?.appId === appId && state.previousGroupRoute.chatId === chatId) return true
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
   */
  constructor(
    private readonly socketPath: string,
    private readonly expectedTenantId: string,
    private readonly store: IngressDeploymentRouteStore,
    private readonly faultHooks?: RouteIpcServerFaultHooks,
  ) {}

  /**
   * Bind the Unix domain socket with restrictive `0o600` permissions.
   *
   * @returns Completion once listening.
   */
  async listen(): Promise<void> {
    if (this.closed) throw new Error('Ingress route IPC server is closed')
    if (this.server) return
    await fs.rm(this.socketPath, { force: true }).catch(() => undefined)
    const server = createServer((socket) => {
      this.attachSocket(socket)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.once('listening', () => {
        server.removeListener('error', reject)
        resolve()
      })
      server.listen(this.socketPath)
    })
    await fs.chmod(this.socketPath, 0o600).catch(() => undefined)
    this.server = server
  }

  /**
   * Close the listening socket and destroy active connections.
   *
   * @returns Completion once torn down.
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
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    }
    await fs.rm(this.socketPath, { force: true }).catch(() => undefined)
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
   */
  constructor(
    private readonly socketPath: string,
    private readonly tenantId: string,
    private readonly timeoutMs = 5_000,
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

  private roundTrip(request: z.infer<typeof routeIpcRequestSchema>): Promise<z.infer<typeof routeIpcResponseSchema>> {
    return new Promise((resolve, reject) => {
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
        else if (response) resolve(response)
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

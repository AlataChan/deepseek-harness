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
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  boundFeishuGroupRouteSchema,
  type BoundFeishuGroupRoute,
  type IngressFeishuListenerStatus,
  type IngressNotificationDeliveryCommand,
  type IngressNotificationDeliveryResult,
  type IngressNotificationReconcileResult,
  type IngressParticipantDmBindingCommand,
  type IngressRouteCommitCommand,
  type IngressRouteCoordinator,
  type IngressRoutePrepareCommand,
} from './cloud-deployment-store.ts'
import { requestNotificationEventKindSchema } from './cloud-org-schema.ts'
import { groupMembershipObservationSchema, type GroupMembershipObservation } from './group-audience.ts'
import { identifierFamilies, type VerifiedPerson } from './person-identity.ts'
import type { TextPublicationSendOutcome } from './publication-types.ts'
import { NdjsonLineBuffer, MAX_FRAME_BYTES } from './ipc.ts'

/** Storage domain name for ingress-owned deployment route generations. */
export const INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME = 'im_ingress_deployment_routes'

/** Legacy P1 / Phase C schema version for the ingress deployment route storage domain. */
export const INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2 = 2

/** P2 schema version adding multi-project Feishu group routes and project scheduled delivery gating. */
export const INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3 = 3

/** Monotonic schema version for the ingress deployment route storage domain. */
export const INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION = INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3

/** Storage domain name for durable ingress-side scheduled outbound dispatch attempts. */
export const INGRESS_SCHEDULED_DELIVERY_DOMAIN_NAME = 'im_ingress_scheduled_deliveries'

/** Monotonic schema version for the ingress scheduled outbound delivery domain. */
export const INGRESS_SCHEDULED_DELIVERY_SCHEMA_VERSION = 1

/** Storage domain name for separate P2 project-scoped scheduled outbound dispatch attempts. */
export const INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME = 'im_ingress_project_scheduled_deliveries'

/** Monotonic schema version for the separate P2 project-scoped scheduled delivery domain. */
export const INGRESS_PROJECT_SCHEDULED_DELIVERY_SCHEMA_VERSION = 1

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

const ingressReleasedAppRecordSchema = z.object({
  releasedAt: z.iso.datetime(),
  releaseRequestId: z.string().min(1),
}).strict()

const ingressDingTalkGroupRouteSchema = z.object({
  routeId: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  conversationId: z.string().min(1),
  recipientPolicy: z.enum(['dm_only', 'group_reply']),
  groupReadable: z.boolean(),
  enabled: z.boolean(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Ingress-side projection of a bound DingTalk group route. */
export type IngressDingTalkGroupRoute = z.infer<typeof ingressDingTalkGroupRouteSchema>

/** Strict v2 (P1 / Phase C) Zod schema for one tenant's durable ingress deployment route state. */
export const ingressTenantRouteStateV2Schema = z.object({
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
  /** Map of Feishu appId -> durable release record while this tenant's cloud Feishu listener is released. */
  releasedFeishuApps: z.record(z.string().min(1), ingressReleasedAppRecordSchema).default({}),
  /** Map of DingTalk routeId -> active bound DingTalk group route (separate from Feishu). */
  dingTalkGroupRoutes: z.record(z.string().min(1), ingressDingTalkGroupRouteSchema).default({}),
  updatedAt: z.iso.datetime(),
}).strict()

/** Strict v3 (P2) Zod schema for one tenant's durable ingress deployment route state. */
export const ingressTenantRouteStateSchema = ingressTenantRouteStateV2Schema.extend({
  /** Map of Feishu routeId -> active bound Feishu group routes for multi-project co-entry. */
  feishuGroupRoutes: z.record(z.string().min(1), boundFeishuGroupRouteSchema).default({}),
}).strict()

/** Durable ingress route state for one tenant, preserving all outstanding generation mappings while in-flight work settles. */
export type IngressTenantRouteState = z.infer<typeof ingressTenantRouteStateSchema>

/** Strict Zod schema for one durable ingress route preparation record. */
export const ingressPreparedRequestSchema = z.object({
  requestId: z.string().min(1),
  tenantId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  projectCode: z.string().min(1),
  ingressEnabled: z.boolean(),
  groupRoute: boundFeishuGroupRouteSchema.nullable(),
  releaseFeishuAppId: z.string().min(1).nullable().optional(),
  resumeFeishuAppId: z.string().min(1).nullable().optional(),
  preparedAt: z.iso.datetime(),
  committedAt: z.iso.datetime().nullable(),
}).strict()

/** Durable record proving ingress acknowledged preparation for a specific request ID. */
export type IngressPreparedRequestRecord = z.infer<typeof ingressPreparedRequestSchema>

const ingressNotificationDeliveryRecordSchema = z.object({
  eventId: z.string().min(1),
  tenantId: z.string().min(1),
  requestId: z.string().min(1),
  recipientMemberId: z.string().min(1),
  providerIdempotencyKey: z.uuid(),
  status: z.enum(['sent', 'uncertain', 'unbound', 'ineligible', 'failed']),
  providerMessageId: z.string().min(1).nullable(),
  resolvedChatId: z.string().min(1).nullable(),
  error: z.string().max(512).nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable ingress-side record of a tenant-scoped notification delivery attempt keyed by eventId. */
export type IngressNotificationDeliveryRecord = z.infer<typeof ingressNotificationDeliveryRecordSchema>

/** Storage domain spec owned exclusively by the ingress process. */
export const ingressDeploymentRouteDomainSpec = defineDomain({
  name: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  version: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
  compatibleVersions: [1, INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2],
  tables: {
    active_routes: domainTable<string, IngressTenantRouteState>(ingressTenantRouteStateSchema),
    prepared_requests: domainTable<string, IngressPreparedRequestRecord>(ingressPreparedRequestSchema),
    notification_deliveries: domainTable<string, IngressNotificationDeliveryRecord>(ingressNotificationDeliveryRecordSchema),
  },
})

/**
 * Atomically advance the `im_ingress_deployment_routes` SQLite `units.version` stamp to `targetVersion`
 * so downgraded P1/Phase C binaries fail closed whenever P2 route fields or project scheduled delivery
 * records are written to an upgraded ingress database.
 *
 * @param sqlitePath - Absolute SQLite database path for the ingress store.
 * @param targetVersion - Target schema version (defaults to {@link INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION}).
 * @returns Previous and resulting schema version.
 */
export function ensureIngressDeploymentRouteStoreUpgraded(
  sqlitePath: string,
  targetVersion: number = INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
): { readonly previousVersion: number | null; readonly currentVersion: number | null; readonly upgraded: boolean } {
  if (sqlitePath === ':memory:') {
    return { previousVersion: targetVersion, currentVersion: targetVersion, upgraded: false }
  }
  const db = new DatabaseSync(sqlitePath, { timeout: 5000 })
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const tableExists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'",
      ).get() as { readonly name: string } | undefined
      if (!tableExists) {
        db.exec('COMMIT')
        return { previousVersion: null, currentVersion: null, upgraded: false }
      }
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME) as
        | { readonly version: number }
        | undefined
      if (row === undefined) {
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
          INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
          targetVersion,
        )
        db.exec('COMMIT')
        return { previousVersion: null, currentVersion: targetVersion, upgraded: true }
      }
      if (row.version > targetVersion) {
        db.exec('ROLLBACK')
        throw new Error(
          `STORE_VERSION_NEWER: Ingress route store schema v${row.version} is newer than supported v${targetVersion}`,
        )
      }
      if (row.version < targetVersion) {
        db.prepare('UPDATE units SET version = ? WHERE name = ? AND version < ?').run(
          targetVersion,
          INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
          targetVersion,
        )
        db.exec('COMMIT')
        return { previousVersion: row.version, currentVersion: targetVersion, upgraded: true }
      }
      db.exec('COMMIT')
      return { previousVersion: row.version, currentVersion: row.version, upgraded: false }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch (_rollbackErr) {
        // Already rolled back or committed.
      }
      throw error
    }
  } finally {
    db.close()
  }
}

const ingressScheduledDeliveryAttemptSchema = z.object({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  channel: z.enum(['feishu', 'dingtalk']),
  idempotencyKey: z.string().min(1),
  destinationChatId: z.string().min(1),
  status: z.enum(['sending', 'sent', 'platform_accepted', 'uncertain', 'failed']),
  messageId: z.string().min(1).nullable(),
  error: z.string().max(1024).nullable(),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable ingress-side record of one scheduled outbound provider dispatch keyed by tenant and idempotency key. */
export type IngressScheduledDeliveryAttemptRecord = z.infer<typeof ingressScheduledDeliveryAttemptSchema>

/** Storage domain spec for ingress-side scheduled outbound pre-send intent and outcome deduplication. */
export const ingressScheduledDeliveryDomainSpec = defineDomain({
  name: INGRESS_SCHEDULED_DELIVERY_DOMAIN_NAME,
  version: INGRESS_SCHEDULED_DELIVERY_SCHEMA_VERSION,
  tables: {
    attempts: domainTable<string, IngressScheduledDeliveryAttemptRecord>(ingressScheduledDeliveryAttemptSchema),
  },
})

/** Strict Zod schema for one P2 project-scoped scheduled delivery attempt stored on ingress. */
export const ingressProjectScheduledDeliveryAttemptSchema = z.object({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  dispatchId: z.string().min(1),
  occurrenceKey: z.string().min(1),
  executionIdentityId: z.string().min(1),
  channel: z.enum(['feishu', 'dingtalk']),
  idempotencyKey: z.string().min(1),
  destinationChatId: z.string().min(1),
  destinationType: z.enum(['p2p', 'group']),
  status: z.enum(['sending', 'sent', 'platform_accepted', 'uncertain', 'failed']),
  messageId: z.string().min(1).nullable(),
  error: z.string().max(1024).nullable(),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable ingress-side record of one P2 project-scoped scheduled delivery attempt. */
export type IngressProjectScheduledDeliveryAttemptRecord = z.infer<typeof ingressProjectScheduledDeliveryAttemptSchema>

/** Storage domain spec for the separate P2 project-scoped scheduled delivery ingress store. */
export const ingressProjectScheduledDeliveryDomainSpec = defineDomain({
  name: INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME,
  version: INGRESS_PROJECT_SCHEDULED_DELIVERY_SCHEMA_VERSION,
  compatibleVersions: [],
  tables: {
    attempts: domainTable<string, IngressProjectScheduledDeliveryAttemptRecord>(
      ingressProjectScheduledDeliveryAttemptSchema,
    ),
  },
})

/**
 * Separate sole-writer ingress store for P2 project-owned scheduled outbound deliveries,
 * strictly isolated from Phase C tenant-admin scheduled deliveries and inbound IM delivery keys.
 * Persists pre-send intent (`sending`) keyed by `(tenantId, projectCode, dispatchId, occurrenceKey)`
 * before calling any provider API so restarts settle conservatively to `uncertain` without auto-replay.
 */
export class IngressProjectScheduledDeliveryStore {
  private readonly attempts: KvTable<string, IngressProjectScheduledDeliveryAttemptRecord>
  private readonly inFlight = new Map<string, Promise<IngressScheduledDeliveryOutcome>>()
  private readonly sqlitePath: string | undefined
  private schemaStampedToV3 = false

  /**
   * @param domain - Open `im_ingress_project_scheduled_deliveries` domain owned by ingress.
   * @param now - Optional deterministic clock for tests.
   * @param options - Optional SQLite path used to stamp `im_ingress_deployment_routes` to v3 before P2 writes.
   */
  constructor(
    domain: Domain<typeof ingressProjectScheduledDeliveryDomainSpec>,
    private readonly now: () => Date = () => new Date(),
    options: { readonly sqlitePath?: string | undefined } = {},
  ) {
    this.attempts = domain.table('attempts')
    this.sqlitePath = options.sqlitePath
  }

  private stampIngressV3SchemaIfNeeded(): void {
    if (this.schemaStampedToV3 || this.sqlitePath === undefined || this.sqlitePath === ':memory:') return
    ensureIngressDeploymentRouteStoreUpgraded(this.sqlitePath, INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION)
    this.schemaStampedToV3 = true
  }

  /**
   * Compute the canonical storage key for one project-scoped scheduled delivery attempt.
   *
   * @param tenantId - Owning tenant identifier.
   * @param projectCode - Owning project code.
   * @param dispatchId - Tenant-unique dispatch identifier.
   * @param occurrenceKey - Project-scoped canonical occurrence key.
   * @returns Stable unique key.
   */
  static encodeAttemptKey(
    tenantId: string,
    projectCode: string,
    dispatchId: string,
    occurrenceKey: string,
  ): string {
    return `${tenantId}:${projectCode}:${dispatchId}:${occurrenceKey}`
  }

  /**
   * Read an existing project-scoped scheduled delivery attempt record.
   *
   * @param tenantId - Owning tenant identifier.
   * @param projectCode - Owning project code.
   * @param dispatchId - Tenant-unique dispatch identifier.
   * @param occurrenceKey - Project-scoped canonical occurrence key.
   * @returns Stored attempt record or undefined.
   */
  getAttempt(
    tenantId: string,
    projectCode: string,
    dispatchId: string,
    occurrenceKey: string,
  ): IngressProjectScheduledDeliveryAttemptRecord | undefined {
    return this.attempts.get(
      IngressProjectScheduledDeliveryStore.encodeAttemptKey(tenantId, projectCode, dispatchId, occurrenceKey),
    )
  }

  /**
   * List all stored project-scoped scheduled delivery attempts.
   *
   * @returns Array of attempt records.
   */
  listAttempts(): readonly IngressProjectScheduledDeliveryAttemptRecord[] {
    return [...this.attempts.entries()].map(([, record]) => record)
  }

  /**
   * Check whether a settled outbound project-scheduled message with `messageId` was sent
   * to the exact tenant, channel, and chat.
   *
   * @param tenantId - Target tenant ID.
   * @param channel - Channel (`feishu` or `dingtalk`).
   * @param destinationChatId - Destination chat ID.
   * @param messageId - Provider reply message ID.
   * @returns True when a settled attempt matches all four fields.
   */
  hasSentMessageToChat(
    tenantId: string,
    channel: 'feishu' | 'dingtalk',
    destinationChatId: string,
    messageId: string,
  ): boolean {
    return hasSettledDeliveryAttempt(this.attempts.entries(), tenantId, channel, destinationChatId, messageId)
  }

  /**
   * Execute a project-scoped scheduled provider send once per `(tenantId, projectCode, dispatchId, occurrenceKey)`
   * with durable pre-send persistence. Already-started or ambiguous attempts never invoke `performSend` again.
   *
   * @param input - Project-scoped scheduled delivery identity and metadata.
   * @param performSend - Provider HTTP send invoked only when no prior durable send intent exists.
   * @returns Settled or conservatively held outbound outcome.
   */
  async runGuardedSend(
    input: {
      readonly tenantId: string
      readonly projectCode: string
      readonly dispatchId: string
      readonly occurrenceKey: string
      readonly executionIdentityId: string
      readonly channel: 'feishu' | 'dingtalk'
      readonly idempotencyKey: string
      readonly destinationChatId: string
      readonly destinationType: 'p2p' | 'group'
    },
    performSend: () => Promise<IngressScheduledDeliveryOutcome>,
  ): Promise<IngressScheduledDeliveryOutcome> {
    const key = IngressProjectScheduledDeliveryStore.encodeAttemptKey(
      input.tenantId,
      input.projectCode,
      input.dispatchId,
      input.occurrenceKey,
    )
    const running = this.inFlight.get(key)
    if (running !== undefined) return running
    const task = this.executeGuardedSend(key, input, performSend)
    this.inFlight.set(key, task)
    try {
      return await task
    } finally {
      if (this.inFlight.get(key) === task) this.inFlight.delete(key)
    }
  }

  private async executeGuardedSend(
    key: string,
    input: {
      readonly tenantId: string
      readonly projectCode: string
      readonly dispatchId: string
      readonly occurrenceKey: string
      readonly executionIdentityId: string
      readonly channel: 'feishu' | 'dingtalk'
      readonly idempotencyKey: string
      readonly destinationChatId: string
      readonly destinationType: 'p2p' | 'group'
    },
    performSend: () => Promise<IngressScheduledDeliveryOutcome>,
  ): Promise<IngressScheduledDeliveryOutcome> {
    const existing = this.attempts.get(key)
    if (existing !== undefined) {
      if (existing.status === 'sent' && existing.messageId !== null) {
        return { kind: 'sent', messageId: existing.messageId }
      }
      if (existing.status === 'platform_accepted') {
        return { kind: 'platform_accepted', processQueryKey: existing.messageId }
      }
      if (existing.status === 'failed') {
        return { kind: 'definite_failure', error: existing.error ?? 'Prior project scheduled send failed' }
      }
      if (existing.status === 'sending') {
        const uncertain: IngressProjectScheduledDeliveryAttemptRecord = {
          ...existing,
          status: 'uncertain',
          error: 'Ingress restarted or retried while project scheduled provider send was already in flight; refusing automatic replay',
          updatedAt: this.now().toISOString(),
        }
        await this.attempts.put(key, uncertain)
        return { kind: 'uncertain', error: uncertain.error ?? 'Project scheduled send status is uncertain' }
      }
      return {
        kind: 'uncertain',
        error: existing.error ?? 'Project scheduled provider send is in an uncertain state; refusing automatic replay',
      }
    }

    const startedAt = this.now().toISOString()
    const sendingRecord: IngressProjectScheduledDeliveryAttemptRecord = {
      key,
      tenantId: input.tenantId,
      projectCode: input.projectCode,
      dispatchId: input.dispatchId,
      occurrenceKey: input.occurrenceKey,
      executionIdentityId: input.executionIdentityId,
      channel: input.channel,
      idempotencyKey: input.idempotencyKey,
      destinationChatId: input.destinationChatId,
      destinationType: input.destinationType,
      status: 'sending',
      messageId: null,
      error: null,
      startedAt,
      updatedAt: startedAt,
    }
    this.stampIngressV3SchemaIfNeeded()
    await this.attempts.put(key, sendingRecord)

    let outcome: IngressScheduledDeliveryOutcome
    try {
      outcome = await performSend()
    } catch (error) {
      outcome = {
        kind: 'uncertain',
        error: error instanceof Error ? error.message : 'Uncertain project scheduled provider dispatch failure',
      }
    }

    const updatedAt = this.now().toISOString()
    if (outcome.kind === 'sent') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'sent',
        messageId: outcome.messageId,
        error: null,
        updatedAt,
      })
    } else if (outcome.kind === 'platform_accepted') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'platform_accepted',
        messageId: outcome.processQueryKey,
        error: null,
        updatedAt,
      })
    } else if (outcome.kind === 'definite_failure') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'failed',
        error: outcome.error.slice(0, 1024),
        updatedAt,
      })
    } else {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'uncertain',
        error: outcome.error.slice(0, 1024),
        updatedAt,
      })
    }
    return outcome
  }
}

interface SettledDeliveryAttemptLike {
  readonly tenantId: string
  readonly channel: 'feishu' | 'dingtalk'
  readonly destinationChatId: string
  readonly messageId: string | null
  readonly status: 'sending' | 'sent' | 'platform_accepted' | 'uncertain' | 'failed'
}

function hasSettledDeliveryAttempt(
  entries: Iterable<[string, SettledDeliveryAttemptLike]>,
  tenantId: string,
  channel: 'feishu' | 'dingtalk',
  destinationChatId: string,
  messageId: string,
): boolean {
  for (const [, attempt] of entries) {
    if (
      attempt.tenantId === tenantId
      && attempt.channel === channel
      && attempt.destinationChatId === destinationChatId
      && attempt.messageId === messageId
      && (attempt.status === 'sent' || attempt.status === 'platform_accepted')
    ) {
      return true
    }
  }
  return false
}

/**
 * Sole-writer ingress store persisting scheduled outbound send intent BEFORE invoking any provider API.
 * Prevents duplicate sends across ingress or resident restarts on non-idempotent channels such as DingTalk OpenAPI.
 */
export class IngressScheduledDeliveryStore {
  private readonly attempts: KvTable<string, IngressScheduledDeliveryAttemptRecord>
  private readonly inFlight = new Map<string, Promise<IngressScheduledDeliveryOutcome>>()

  /**
   * @param domain - Open `im_ingress_scheduled_deliveries` domain owned by the ingress writer.
   * @param now - Optional clock hook for deterministic testing.
   */
  constructor(
    domain: Domain<typeof ingressScheduledDeliveryDomainSpec>,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.attempts = domain.table('attempts')
  }

  /**
   * Read an existing scheduled delivery attempt record by tenant and idempotency key.
   *
   * @param tenantId - Target tenant identifier.
   * @param idempotencyKey - Canonical scheduled delivery idempotency key.
   * @returns Stored attempt record, or undefined if no send has started.
   */
  getAttempt(tenantId: string, idempotencyKey: string): IngressScheduledDeliveryAttemptRecord | undefined {
    return this.attempts.get(`${tenantId}:${idempotencyKey}`)
  }

  /**
   * Check whether a settled outbound message with the given provider message ID was delivered
   * to the exact tenant, channel, and chat via this scheduled/clarification outbound store.
   *
   * @param tenantId - Target tenant identifier.
   * @param channel - Channel identifier (`feishu` or `dingtalk`).
   * @param destinationChatId - Destination chat identifier.
   * @param messageId - Provider reply message ID.
   * @returns True when a settled outbound attempt matches all four fields.
   */
  hasSentMessageToChat(
    tenantId: string,
    channel: 'feishu' | 'dingtalk',
    destinationChatId: string,
    messageId: string,
  ): boolean {
    return hasSettledDeliveryAttempt(this.attempts.entries(), tenantId, channel, destinationChatId, messageId)
  }

  /**
   * Execute a scheduled provider send once per `(tenantId, idempotencyKey)` with durable pre-send persistence.
   * Already-started or ambiguous attempts never invoke `performSend` again and settle conservatively to `uncertain`.
   *
   * @param input - Tenant, channel, destination, and idempotency key for this scheduled dispatch.
   * @param performSend - Provider HTTP send invoked only when no prior durable send intent exists.
   * @returns Settled or conservatively held outbound outcome.
   */
  async runGuardedSend(
    input: {
      readonly tenantId: string
      readonly channel: 'feishu' | 'dingtalk'
      readonly idempotencyKey: string
      readonly destinationChatId: string
    },
    performSend: () => Promise<IngressScheduledDeliveryOutcome>,
  ): Promise<IngressScheduledDeliveryOutcome> {
    const key = `${input.tenantId}:${input.idempotencyKey}`
    const running = this.inFlight.get(key)
    if (running !== undefined) return running
    const task = this.executeGuardedSend(key, input, performSend)
    this.inFlight.set(key, task)
    try {
      return await task
    } finally {
      if (this.inFlight.get(key) === task) this.inFlight.delete(key)
    }
  }

  private async executeGuardedSend(
    key: string,
    input: {
      readonly tenantId: string
      readonly channel: 'feishu' | 'dingtalk'
      readonly idempotencyKey: string
      readonly destinationChatId: string
    },
    performSend: () => Promise<IngressScheduledDeliveryOutcome>,
  ): Promise<IngressScheduledDeliveryOutcome> {
    const existing = this.attempts.get(key)
    if (existing !== undefined) {
      if (existing.status === 'sent' && existing.messageId !== null) {
        return { kind: 'sent', messageId: existing.messageId }
      }
      if (existing.status === 'platform_accepted') {
        return { kind: 'platform_accepted', processQueryKey: existing.messageId }
      }
      if (existing.status === 'failed') {
        return { kind: 'definite_failure', error: existing.error ?? 'Prior scheduled send failed' }
      }
      if (existing.status === 'sending') {
        const uncertain: IngressScheduledDeliveryAttemptRecord = {
          ...existing,
          status: 'uncertain',
          error: 'Ingress restarted or retried while scheduled provider send was already in flight; refusing automatic replay',
          updatedAt: this.now().toISOString(),
        }
        await this.attempts.put(key, uncertain)
        return { kind: 'uncertain', error: uncertain.error ?? 'Scheduled send status is uncertain' }
      }
      return {
        kind: 'uncertain',
        error: existing.error ?? 'Scheduled provider send is in an uncertain state; refusing automatic replay',
      }
    }

    const startedAt = this.now().toISOString()
    const sendingRecord: IngressScheduledDeliveryAttemptRecord = {
      key,
      tenantId: input.tenantId,
      channel: input.channel,
      idempotencyKey: input.idempotencyKey,
      destinationChatId: input.destinationChatId,
      status: 'sending',
      messageId: null,
      error: null,
      startedAt,
      updatedAt: startedAt,
    }
    await this.attempts.put(key, sendingRecord)

    let outcome: IngressScheduledDeliveryOutcome
    try {
      outcome = await performSend()
    } catch (error) {
      outcome = {
        kind: 'uncertain',
        error: error instanceof Error ? error.message : 'Uncertain scheduled provider dispatch failure',
      }
    }

    const updatedAt = this.now().toISOString()
    if (outcome.kind === 'sent') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'sent',
        messageId: outcome.messageId,
        error: null,
        updatedAt,
      })
    } else if (outcome.kind === 'platform_accepted') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'platform_accepted',
        messageId: outcome.processQueryKey,
        error: null,
        updatedAt,
      })
    } else if (outcome.kind === 'definite_failure') {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'failed',
        error: outcome.error.slice(0, 1024),
        updatedAt,
      })
    } else {
      await this.attempts.put(key, {
        ...sendingRecord,
        status: 'uncertain',
        error: outcome.error.slice(0, 1024),
        updatedAt,
      })
    }
    return outcome
  }
}

/** Live Feishu WebSocket listener control hooks attached by `im-ingress` or `im-gateway`. */
export interface IngressFeishuListenerHooks {
  /** Feishu App ID configured on this ingress process, or null when no Feishu channel is configured. */
  readonly configuredAppId: string | null
  /** Resolved Feishu bot `open_id` configured on this ingress process, or null when absent. */
  readonly botOpenId?: string | null | undefined
  /** Read current live listener state (`'active'`, `'stopped'`, or `'not_configured'`). */
  readonly getListenerState: () => 'active' | 'stopped' | 'not_configured'
  /** Read current live WebSocket connection phase independently of listener ownership. */
  readonly getWebSocketState?: (() => 'connected' | 'connecting' | 'disconnected' | 'stopped' | 'not_configured') | undefined
  /** Stop and drain the live Feishu WebSocket listener if it owns `appId`. */
  readonly suspendFeishuApp: (appId: string) => Promise<void>
  /** Resume a previously suspended Feishu WebSocket listener if it owns `appId`. */
  readonly resumeFeishuApp: (appId: string) => Promise<void>
}

/** Ingress-owned verified private DM operator binding hooks invoked over tenant route IPC. */
export interface IngressDmBindingHooks {
  /** Persist a verified active 1:1 private DM operator binding in ingress storage. */
  readonly activateParticipantDmBinding: (command: IngressParticipantDmBindingCommand) => Promise<{
    readonly status: 'activated' | 'revoked' | 'conflict'
    readonly bindingKey: string
  }>
  /** Revoke an active participant private DM operator binding and suppress pending outbox work. */
  readonly revokeParticipantDmBinding: (command: {
    readonly tenantId: string
    readonly bindingKey: string
  }) => Promise<{ readonly revoked: true }>
}

/**
 * Ingress-only private Feishu notification delivery hooks.
 * Only ingress holds the Feishu app secret, resolves currently bound DM recipients,
 * sends private reminders, and reconciles ambiguous sends by provider idempotency key.
 */
export interface IngressNotificationDeliveryHooks {
  /** Resolve the recipient's currently bound private DM chat ID on ingress, or report unbound/ineligible. */
  readonly resolveRecipientDmChat: (query: {
    readonly tenantId: string
    readonly recipientMemberId: string
    readonly recipientFeishuPerson: VerifiedPerson | null
  }) => Promise<
    | { readonly status: 'bound'; readonly chatId: string }
    | { readonly status: 'unbound'; readonly reason?: string | undefined }
    | { readonly status: 'ineligible'; readonly reason?: string | undefined }
  >
  /** Transmit a private DM text using ingress-owned Feishu credentials and idempotency key. */
  readonly sendPrivateDm: (input: {
    readonly tenantId: string
    readonly chatId: string
    readonly text: string
    readonly providerIdempotencyKey: string
    readonly eventId: string
  }) => Promise<
    | { readonly status: 'sent'; readonly providerMessageId: string }
    | { readonly status: 'uncertain'; readonly error: string }
    | { readonly status: 'failed'; readonly retryable: boolean; readonly error: string }
  >
  /** Optional provider lookup by idempotency key for reconciling previously uncertain sends. */
  readonly reconcileByIdempotencyKey?: ((query: {
    readonly tenantId: string
    readonly eventId: string
    readonly providerIdempotencyKey: string
  }) => Promise<{ readonly status: 'sent'; readonly providerMessageId: string } | { readonly status: 'uncertain' | 'not_found' }>) | undefined
}

/** Ingress-owned Phase B project-publication dispatch, live audience lookup, and manager DM card hooks. */
export interface IngressProjectPublicationHooks {
  /** Dispatch one approved private-to-group publication text to a bound Feishu group with stable idempotency key. */
  readonly dispatchProjectPublication: (command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly destinationChatId: string
    readonly text: string
  }) => Promise<TextPublicationSendOutcome>
  /** Fetch a fresh authoritative Feishu group membership observation scoped to `(appId, feishuTenantId, chatId)`. */
  readonly fetchGroupAudience: (query: {
    readonly tenantId: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }) => Promise<GroupMembershipObservation>
  /** Send an interactive Feishu approval card strictly to a designated manager's verified active private DM. */
  readonly sendProjectPublicationApprovalCard: (command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly approver: VerifiedPerson
    readonly approverMemberId: string
    readonly card: Readonly<Record<string, unknown>>
  }) => Promise<{ readonly chatId: string; readonly openMessageId: string } | null>
}

/** Tenant-scoped scheduled outbound delivery command routed over local ingress IPC. */
export interface IngressScheduledDeliveryCommand {
  readonly tenantId: string
  readonly channel: 'feishu' | 'dingtalk'
  readonly appId: string
  readonly enterpriseId: string
  readonly destinationChatId: string
  readonly destinationType: 'p2p' | 'group'
  readonly recipientPersonKey: string
  readonly idempotencyKey: string
  readonly text: string
}

/** Outbound outcome reported by ingress for one scheduled delivery attempt. */
export type IngressScheduledDeliveryOutcome =
  | { readonly kind: 'sent'; readonly messageId: string }
  | { readonly kind: 'platform_accepted'; readonly processQueryKey: string | null }
  | { readonly kind: 'uncertain'; readonly error: string }
  | { readonly kind: 'definite_failure'; readonly error: string }

/** Ingress-owned Phase C scheduled delivery dispatch hooks (never exposes channel secrets to tenant runtime). */
export interface IngressScheduledDeliveryHooks {
  /** Dispatch one scheduled occurrence message via ingress-owned Feishu or qualified DingTalk proactive credentials. */
  readonly dispatchScheduledDelivery: (command: IngressScheduledDeliveryCommand) => Promise<IngressScheduledDeliveryOutcome>
}

/** Separate P2 project-scoped scheduled delivery command routed over local ingress IPC. */
export interface IngressProjectScheduledDeliveryCommand extends IngressScheduledDeliveryCommand {
  readonly projectCode: string
  readonly dispatchId: string
  readonly occurrenceKey: string
  readonly executionIdentityId: string
}

/** Ingress-owned separate P2 project scheduled delivery hooks. */
export interface IngressProjectScheduledDeliveryHooks {
  /** Dispatch one project-owned scheduled delivery through the separate project delivery ingress store. */
  readonly dispatchProjectScheduledDelivery: (
    command: IngressProjectScheduledDeliveryCommand,
  ) => Promise<IngressScheduledDeliveryOutcome>
}

/**
 * Sole-writer ingress route store handling idempotent prepare/commit commands,
 * admission generation tagging, previous-generation retention for in-flight deliveries,
 * server-confirmed Feishu App-ID listener release/resume, and tenant-scoped private DM alerts.
 */
export class IngressDeploymentRouteStore implements IngressRouteCoordinator {
  private readonly activeRoutes: KvTable<string, IngressTenantRouteState>
  private readonly preparedRequests: KvTable<string, IngressPreparedRequestRecord>
  private readonly notificationDeliveries: KvTable<string, IngressNotificationDeliveryRecord>
  private readonly now: () => number
  private listenerHooks: IngressFeishuListenerHooks | undefined
  private dingTalkStatus: ((tenantId: string) => IngressFeishuListenerStatus['dingTalk']) | undefined
  private notificationHooks: IngressNotificationDeliveryHooks | undefined
  private dmBindingHooks: IngressDmBindingHooks | undefined
  private projectPublicationHooks: IngressProjectPublicationHooks | undefined
  private scheduledDeliveryHooks: IngressScheduledDeliveryHooks | undefined
  private projectScheduledDeliveryHooks: IngressProjectScheduledDeliveryHooks | undefined
  private chain: Promise<unknown> = Promise.resolve()
  private readonly sqlitePath: string | undefined
  private schemaStampedToV3 = false

  /**
   * @param domain - Ingress-owned `im_ingress_deployment_routes` storage domain.
   * @param now - Optional clock for deterministic tests.
   * @param options - Optional SQLite path used to stamp v3 atomically on successor route writes.
   */
  constructor(
    domain: Domain<typeof ingressDeploymentRouteDomainSpec>,
    now: () => number = Date.now,
    options: { readonly sqlitePath?: string | undefined } = {},
  ) {
    this.activeRoutes = domain.table('active_routes')
    this.preparedRequests = domain.table('prepared_requests')
    this.notificationDeliveries = domain.table('notification_deliveries')
    this.now = now
    this.sqlitePath = options.sqlitePath
  }

  private async putActiveRoute(tenantId: string, state: IngressTenantRouteState): Promise<void> {
    if (!this.schemaStampedToV3 && this.sqlitePath !== undefined && this.sqlitePath !== ':memory:') {
      ensureIngressDeploymentRouteStoreUpgraded(this.sqlitePath, INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION)
      this.schemaStampedToV3 = true
    }
    await this.activeRoutes.put(tenantId, state)
  }

  /**
   * Attach live Feishu WebSocket listener control hooks so release, resume, and inspection
   * operate directly on the owning ingress transport.
   *
   * @param hooks - Transport lifecycle and status callbacks.
   */
  setFeishuListenerHooks(hooks: IngressFeishuListenerHooks | undefined): void {
    this.listenerHooks = hooks
  }

  /**
   * Report the live DingTalk stream owned by the configured tenant alongside Feishu status.
   * @param status - Reads the current authenticated stream state for the given tenant.
   */
  setDingTalkListenerStatus(status: (tenantId: string) => IngressFeishuListenerStatus['dingTalk']): void {
    this.dingTalkStatus = status
  }

  /**
   * Attach ingress-owned private Feishu DM notification hooks.
   *
   * @param hooks - Recipient binding resolver, Feishu outbound sender, and optional idempotency reconciler.
   */
  setNotificationDeliveryHooks(hooks: IngressNotificationDeliveryHooks | undefined): void {
    this.notificationHooks = hooks
  }

  /**
   * Attach ingress-owned verified private DM binding management hooks for guided pilot participant grants.
   *
   * @param hooks - Activate and revoke hooks backed by `IngressService`.
   */
  setDmBindingHooks(hooks: IngressDmBindingHooks | undefined): void {
    this.dmBindingHooks = hooks
  }

  /**
   * Attach ingress-owned Phase B project publication dispatch, live audience refresh, and manager
   * DM approval card publishing hooks backed by `FeishuTransport`.
   *
   * @param hooks - Ingress Feishu project publication callbacks.
   */
  setProjectPublicationHooks(hooks: IngressProjectPublicationHooks | undefined): void {
    this.projectPublicationHooks = hooks
  }

  /**
   * Attach ingress-owned Phase C scheduled delivery outbound sender hooks.
   *
   * @param hooks - Channel-aware outbound scheduled delivery callback.
   */
  setScheduledDeliveryHooks(hooks: IngressScheduledDeliveryHooks | undefined): void {
    this.scheduledDeliveryHooks = hooks
  }

  /**
   * Attach ingress-owned separate P2 project-scoped scheduled delivery hooks.
   *
   * @param hooks - Project-scoped outbound scheduled delivery callback.
   */
  setProjectScheduledDeliveryHooks(hooks: IngressProjectScheduledDeliveryHooks | undefined): void {
    this.projectScheduledDeliveryHooks = hooks
  }

  /**
   * Dispatch one tenant-scoped scheduled delivery through ingress-owned channel credentials.
   *
   * @param command - Channel, bound destination, idempotency key, and rendered body.
   * @returns Delivery outcome distinguishing Feishu message ID, DingTalk platform acceptance, uncertain, or definite failure.
   */
  async dispatchScheduledDelivery(command: IngressScheduledDeliveryCommand): Promise<IngressScheduledDeliveryOutcome> {
    if (!this.scheduledDeliveryHooks) {
      return {
        kind: 'definite_failure',
        error: 'Ingress scheduled outbound sender is not configured',
      }
    }
    return this.scheduledDeliveryHooks.dispatchScheduledDelivery(command)
  }

  /**
   * Dispatch one P2 project-owned scheduled delivery through the separate project delivery ingress path.
   *
   * @param command - Project-scoped channel, destination, dispatchId, occurrenceKey, executionIdentityId, and body.
   * @returns Delivery outcome distinguishing Feishu message ID, DingTalk platform acceptance, uncertain, or definite failure.
   */
  async dispatchProjectScheduledDelivery(
    command: IngressProjectScheduledDeliveryCommand,
  ): Promise<IngressScheduledDeliveryOutcome> {
    if (!this.projectScheduledDeliveryHooks) {
      return {
        kind: 'definite_failure',
        error: 'Ingress project scheduled outbound sender is not configured',
      }
    }
    return this.projectScheduledDeliveryHooks.dispatchProjectScheduledDelivery(command)
  }

  /**
   * Persist or revoke a bound multi-project Feishu group route on ingress without disturbing other projects.
   *
   * @param command - Tenant-scoped Feishu group route activation or revocation.
   * @returns Confirmation once durably stored.
   */
  syncFeishuGroupRoute(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly route: BoundFeishuGroupRoute
  }): Promise<{ readonly synced: true }> {
    return this.mutate(async () => {
      const nowIso = this.nowIso()
      const existing = this.activeRoutes.get(command.tenantId)
      const nextRoutes: Record<string, BoundFeishuGroupRoute> = command.action === 'activate'
        ? {
          ...(existing?.feishuGroupRoutes ?? {}),
          [command.route.routeId]: command.route,
        }
        : Object.fromEntries(
          Object.entries(existing?.feishuGroupRoutes ?? {}).filter(([key]) => key !== command.route.routeId),
        )
      const nextState: IngressTenantRouteState = existing
        ? {
          ...existing,
          feishuGroupRoutes: nextRoutes,
          updatedAt: nowIso,
        }
        : {
          tenantId: command.tenantId,
          activeRevisionId: 'rev-0',
          activeGeneration: 0,
          activeIngressEnabled: true,
          activeGroupRoute: command.action === 'activate' ? command.route : null,
          previousRevisionId: null,
          previousGeneration: null,
          previousGroupRoute: null,
          retainedGenerations: {},
          inFlightDeliveryGenerations: {},
          releasedFeishuApps: {},
          dingTalkGroupRoutes: {},
          feishuGroupRoutes: nextRoutes,
          updatedAt: nowIso,
        }
      await this.putActiveRoute(command.tenantId, nextState)
      return { synced: true }
    })
  }

  /**
   * Persist or revoke a bound DingTalk group route on ingress without altering Feishu routes.
   *
   * @param command - Tenant-scoped DingTalk group route activation or revocation.
   * @returns Confirmation once durably stored.
   */
  syncDingTalkGroupRoute(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly routeId: string
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly projectCode: string
    readonly recipientPolicy: 'dm_only' | 'group_reply'
    readonly groupReadable: boolean
  }): Promise<{ readonly synced: true }> {
    return this.mutate(async () => {
      const nowIso = this.nowIso()
      const existing = this.activeRoutes.get(command.tenantId)
      const currentRoutes: Record<string, IngressDingTalkGroupRoute> = command.action === 'activate'
        ? {
          ...(existing?.dingTalkGroupRoutes ?? {}),
          [command.routeId]: {
            routeId: command.routeId,
            tenantId: command.tenantId,
            projectCode: command.projectCode,
            clientId: command.clientId,
            corpId: command.corpId,
            conversationId: command.conversationId,
            recipientPolicy: command.recipientPolicy,
            groupReadable: command.groupReadable,
            enabled: true,
            updatedAt: nowIso,
          },
        }
        : Object.fromEntries(
          Object.entries(existing?.dingTalkGroupRoutes ?? {}).filter(([key]) => key !== command.routeId),
        )
      const nextState: IngressTenantRouteState = existing
        ? {
          ...existing,
          dingTalkGroupRoutes: currentRoutes,
          updatedAt: nowIso,
        }
        : {
          tenantId: command.tenantId,
          activeRevisionId: 'rev-0',
          activeGeneration: 0,
          activeIngressEnabled: true,
          activeGroupRoute: null,
          previousRevisionId: null,
          previousGeneration: null,
          previousGroupRoute: null,
          retainedGenerations: {},
          inFlightDeliveryGenerations: {},
          releasedFeishuApps: {},
          dingTalkGroupRoutes: currentRoutes,
          feishuGroupRoutes: {},
          updatedAt: nowIso,
        }
      await this.putActiveRoute(command.tenantId, nextState)
      return { synced: true }
    })
  }

  /**
   * Find an active bound DingTalk group route matching `(clientId, corpId, conversationId)`.
   *
   * @param clientId - DingTalk application Client ID.
   * @param corpId - DingTalk enterprise `corpId`.
   * @param conversationId - DingTalk group `conversationId`.
   * @returns Matching active group route or `undefined`.
   */
  findActiveDingTalkGroupRoute(
    clientId: string,
    corpId: string,
    conversationId: string,
  ): IngressDingTalkGroupRoute | undefined {
    for (const [, state] of this.activeRoutes.entries()) {
      if (!state.activeIngressEnabled) continue
      for (const route of Object.values(state.dingTalkGroupRoutes)) {
        if (route.enabled && route.clientId === clientId && route.corpId === corpId && route.conversationId === conversationId) {
          return route
        }
      }
    }
    return undefined
  }

  /**
   * Find an active bound DingTalk group route matching `(clientId, corpId, conversationId, projectCode)`.
   *
   * @param clientId - DingTalk application Client ID.
   * @param corpId - DingTalk enterprise `corpId`.
   * @param conversationId - DingTalk group `conversationId`.
   * @param projectCode - Required project code.
   * @returns Matching active group route or `undefined`.
   */
  findActiveDingTalkGroupRouteForProject(
    clientId: string,
    corpId: string,
    conversationId: string,
    projectCode: string,
  ): IngressDingTalkGroupRoute | undefined {
    const route = this.findActiveDingTalkGroupRoute(clientId, corpId, conversationId)
    if (!route || route.projectCode !== projectCode) return undefined
    return route
  }

  /**
   * Whether `(clientId, conversationId)` is currently bound as a DingTalk group chat on ingress.
   *
   * @param clientId - DingTalk application Client ID.
   * @param conversationId - DingTalk group `conversationId`.
   * @returns `true` when an enabled group route exists for that app and conversation.
   */
  hasBoundDingTalkGroupChat(clientId: string, conversationId: string): boolean {
    for (const [, state] of this.activeRoutes.entries()) {
      for (const route of Object.values(state.dingTalkGroupRoutes)) {
        if (route.enabled && route.clientId === clientId && route.conversationId === conversationId) {
          return true
        }
      }
    }
    return false
  }

  /**
   * Dispatch one approved project publication to its bound Feishu group via ingress-owned credentials.
   *
   * @param command - Tenant-scoped approved publication payload and stable Feishu `uuid` idempotency key.
   * @returns Exact platform message ID, deterministic failure, or uncertain outcome.
   */
  async dispatchProjectPublication(command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly destinationChatId: string
    readonly text: string
  }): Promise<TextPublicationSendOutcome> {
    if (!this.projectPublicationHooks) {
      return {
        kind: 'definite_failure',
        retryable: true,
        error: 'Ingress project publication outbound sender is not configured',
      }
    }
    return this.projectPublicationHooks.dispatchProjectPublication(command)
  }

  /**
   * Query live Feishu group membership via ingress-owned credentials for pre-send authorization checks.
   *
   * @param query - Tenant, app, Feishu tenant, and bound group chat ID.
   * @returns Authoritative group membership observation (fails closed with `complete: false` if unavailable).
   */
  async fetchGroupAudience(query: {
    readonly tenantId: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }): Promise<GroupMembershipObservation> {
    if (!this.projectPublicationHooks) {
      return { complete: false, members: [], observedAt: this.nowIso() }
    }
    return this.projectPublicationHooks.fetchGroupAudience(query)
  }

  /**
   * Send a best-effort Feishu interactive approval card to a designated manager's verified private DM.
   *
   * @param command - Tenant, publication, approver identity, and bounded Card 2.0 JSON payload.
   * @returns Bound private DM `chatId` and `openMessageId`, or null when unavailable.
   */
  async sendProjectPublicationApprovalCard(command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly approver: VerifiedPerson
    readonly approverMemberId: string
    readonly card: Readonly<Record<string, unknown>>
  }): Promise<{ readonly chatId: string; readonly openMessageId: string } | null> {
    if (!this.projectPublicationHooks) return null
    return this.projectPublicationHooks.sendProjectPublicationApprovalCard(command)
  }

  /**
   * Persist a verified 1:1 private DM operator binding for an approved tenant participant on ingress.
   *
   * @param command - Verified participant identity and private DM chat metadata.
   * @returns Activation status (`activated`, `revoked`, or `conflict`) and canonical binding key.
   */
  activateParticipantDmBinding(command: IngressParticipantDmBindingCommand): Promise<{
    readonly status: 'activated' | 'revoked' | 'conflict'
    readonly bindingKey: string
  }> {
    return this.mutate(async () => {
      if (!this.dmBindingHooks) {
        throw new Error('Ingress participant DM binding hooks are not configured')
      }
      return this.dmBindingHooks.activateParticipantDmBinding(command)
    })
  }

  /**
   * Revoke a participant's private DM operator binding on ingress.
   *
   * @param command - Target tenant ID and canonical binding key.
   * @returns Revocation confirmation.
   */
  revokeParticipantDmBinding(command: {
    readonly tenantId: string
    readonly bindingKey: string
  }): Promise<{ readonly revoked: true }> {
    return this.mutate(async () => {
      if (!this.dmBindingHooks) {
        throw new Error('Ingress participant DM binding hooks are not configured')
      }
      return this.dmBindingHooks.revokeParticipantDmBinding(command)
    })
  }

  /**
   * Deliver an authenticated, tenant-scoped private DM notification on ingress without exposing
   * Feishu app secrets to the tenant process. Deduplicates confirmed sends and refuses blind
   * replay of previously uncertain sends.
   *
   * @param command - Tenant-scoped notification delivery command.
   * @returns Delivery status keyed by `eventId`.
   */
  deliverNotification(command: IngressNotificationDeliveryCommand): Promise<IngressNotificationDeliveryResult> {
    return this.mutate(async () => {
      const existing = this.notificationDeliveries.get(command.eventId)
      if (existing !== undefined) {
        if (existing.tenantId !== command.tenantId) {
          throw new Error(`Notification event '${command.eventId}' belongs to a different tenant`)
        }
        if (existing.status === 'sent') {
          return {
            eventId: existing.eventId,
            status: 'sent',
            providerMessageId: existing.providerMessageId,
            resolvedChatId: existing.resolvedChatId,
          }
        }
        if (existing.status === 'uncertain') {
          return {
            eventId: existing.eventId,
            status: 'uncertain',
            resolvedChatId: existing.resolvedChatId,
            error: existing.error ?? 'Prior send outcome uncertain; reconcile instead of blind replay',
          }
        }
      }

      const nowIso = this.nowIso()
      if (!this.notificationHooks) {
        const unbound: IngressNotificationDeliveryRecord = {
          eventId: command.eventId,
          tenantId: command.tenantId,
          requestId: command.requestId,
          recipientMemberId: command.recipientMemberId,
          providerIdempotencyKey: command.providerIdempotencyKey,
          status: 'unbound',
          providerMessageId: null,
          resolvedChatId: null,
          error: 'Feishu private DM notification sender is not configured on ingress',
          updatedAt: nowIso,
        }
        await this.notificationDeliveries.put(command.eventId, unbound)
        return { eventId: command.eventId, status: 'unbound', error: unbound.error }
      }

      const resolved = await this.notificationHooks.resolveRecipientDmChat({
        tenantId: command.tenantId,
        recipientMemberId: command.recipientMemberId,
        recipientFeishuPerson: command.recipientFeishuPerson,
      })
      if (resolved.status === 'unbound' || resolved.status === 'ineligible') {
        const rec: IngressNotificationDeliveryRecord = {
          eventId: command.eventId,
          tenantId: command.tenantId,
          requestId: command.requestId,
          recipientMemberId: command.recipientMemberId,
          providerIdempotencyKey: command.providerIdempotencyKey,
          status: resolved.status,
          providerMessageId: null,
          resolvedChatId: null,
          error: resolved.reason ?? (resolved.status === 'unbound' ? 'Recipient has no verified private DM binding' : 'Recipient is no longer eligible'),
          updatedAt: nowIso,
        }
        await this.notificationDeliveries.put(command.eventId, rec)
        return { eventId: command.eventId, status: resolved.status, error: rec.error }
      }

      const outcome = await this.notificationHooks.sendPrivateDm({
        tenantId: command.tenantId,
        chatId: resolved.chatId,
        text: command.text,
        providerIdempotencyKey: command.providerIdempotencyKey,
        eventId: command.eventId,
      })
      const persisted: IngressNotificationDeliveryRecord = {
        eventId: command.eventId,
        tenantId: command.tenantId,
        requestId: command.requestId,
        recipientMemberId: command.recipientMemberId,
        providerIdempotencyKey: command.providerIdempotencyKey,
        status: outcome.status,
        providerMessageId: outcome.status === 'sent' ? outcome.providerMessageId : null,
        resolvedChatId: resolved.chatId,
        error: outcome.status === 'sent' ? null : outcome.error.slice(0, 512),
        updatedAt: this.nowIso(),
      }
      await this.notificationDeliveries.put(command.eventId, persisted)
      if (outcome.status === 'sent') {
        return {
          eventId: command.eventId,
          status: 'sent',
          providerMessageId: outcome.providerMessageId,
          resolvedChatId: resolved.chatId,
        }
      }
      if (outcome.status === 'uncertain') {
        return {
          eventId: command.eventId,
          status: 'uncertain',
          resolvedChatId: resolved.chatId,
          error: outcome.error,
        }
      }
      return {
        eventId: command.eventId,
        status: 'failed',
        retryable: outcome.retryable,
        resolvedChatId: resolved.chatId,
        error: outcome.error,
      }
    })
  }

  /**
   * Reconcile a previously ambiguous notification send by event ID / provider idempotency key.
   *
   * @param query - Tenant ID, notification event ID, and provider idempotency key.
   * @returns Reconciled delivery state (`sent`, `uncertain`, or `not_found`).
   */
  reconcileNotification(query: {
    readonly tenantId: string
    readonly eventId: string
    readonly providerIdempotencyKey: string
  }): Promise<IngressNotificationReconcileResult> {
    return this.mutate(async () => {
      const existing = this.notificationDeliveries.get(query.eventId)
      if (existing !== undefined && existing.tenantId !== query.tenantId) {
        throw new Error(`Notification event '${query.eventId}' belongs to a different tenant`)
      }
      if (existing?.status === 'sent') {
        return {
          eventId: query.eventId,
          status: 'sent',
          providerMessageId: existing.providerMessageId,
          resolvedChatId: existing.resolvedChatId,
        }
      }
      if (this.notificationHooks?.reconcileByIdempotencyKey) {
        const looked = await this.notificationHooks.reconcileByIdempotencyKey(query)
        if (looked.status === 'sent') {
          if (existing) {
            await this.notificationDeliveries.put(query.eventId, {
              ...existing,
              status: 'sent',
              providerMessageId: looked.providerMessageId,
              error: null,
              updatedAt: this.nowIso(),
            })
          }
          return {
            eventId: query.eventId,
            status: 'sent',
            providerMessageId: looked.providerMessageId,
            resolvedChatId: existing?.resolvedChatId ?? null,
          }
        }
        return { eventId: query.eventId, status: looked.status }
      }
      return {
        eventId: query.eventId,
        status: existing?.status === 'uncertain' ? 'uncertain' : 'not_found',
      }
    })
  }

  /**
   * Check whether `appId` is durably marked released on this ingress and no active tenant requires it.
   *
   * @param appId - Feishu application ID.
   * @returns True when at least one tenant durably released `appId` and no tenant has active ingress enabled.
   */
  isFeishuAppReleased(appId: string): boolean {
    let anyReleased = false
    for (const state of this.listTenantStates()) {
      if (state.releasedFeishuApps[appId] !== undefined) anyReleased = true
      if (state.activeIngressEnabled && state.releasedFeishuApps[appId] === undefined) {
        if (state.activeGroupRoute === null || state.activeGroupRoute.appId === appId) {
          return false
        }
      }
      if (state.activeGroupRoute?.appId === appId && state.activeGroupRoute.enabled && state.activeGroupRoute.disabledAt === null) {
        return false
      }
    }
    return anyReleased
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
        releasedFeishuApps: {},
        dingTalkGroupRoutes: {},
        feishuGroupRoutes: input.groupRoute ? { [input.groupRoute.routeId]: input.groupRoute } : {},
        updatedAt: this.nowIso(),
      }
      await this.putActiveRoute(input.tenantId, seeded)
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
      const releaseAppId = command.releaseFeishuAppId ?? null
      if (releaseAppId !== null) {
        this.assertNoOtherActiveTenantForApp(command.tenantId, releaseAppId)
      }
      const record: IngressPreparedRequestRecord = {
        requestId: command.requestId,
        tenantId: command.tenantId,
        revisionId: command.revisionId,
        generation: command.generation,
        projectCode: command.projectCode,
        ingressEnabled: command.ingressEnabled,
        groupRoute: command.groupRoute,
        ...(command.releaseFeishuAppId !== undefined ? { releaseFeishuAppId: command.releaseFeishuAppId } : {}),
        ...(command.resumeFeishuAppId !== undefined ? { resumeFeishuAppId: command.resumeFeishuAppId } : {}),
        preparedAt: this.nowIso(),
        committedAt: null,
      }
      await this.preparedRequests.put(command.requestId, record)
      return { prepared: true, generation: record.generation }
    })
  }

  /**
   * Promote a previously prepared generation while retaining prior generations until all in-flight
   * deliveries settle, and execute any confirmed Feishu App-ID listener release or resume.
   *
   * @param command - Commit request referencing the prepared `requestId` and generation.
   * @returns Commit confirmation with the newly active generation and listener-stop confirmation when releasing.
   */
  commitRoute(command: IngressRouteCommitCommand): Promise<{
    readonly committed: true
    readonly activeGeneration: number
    readonly listenerStopped?: boolean | undefined
  }> {
    return this.mutate(async () => {
      const prepared = this.preparedRequests.get(command.requestId)
      if (!prepared) {
        throw new Error(`Cannot commit unprepared ingress route request '${command.requestId}'`)
      }
      if (prepared.tenantId !== command.tenantId || prepared.generation !== command.generation) {
        throw new Error(`Ingress commit mismatch for request '${command.requestId}'`)
      }
      const releaseAppId = command.releaseFeishuAppId ?? prepared.releaseFeishuAppId ?? null
      const resumeAppId = command.resumeFeishuAppId ?? prepared.resumeFeishuAppId ?? null
      const nowIso = this.nowIso()
      const current = this.activeRoutes.get(command.tenantId)
      if (releaseAppId !== null) {
        this.assertNoOtherActiveTenantForApp(command.tenantId, releaseAppId)
      }

      const alreadyCommitted = prepared.committedAt !== null
        && current !== undefined
        && current.activeGeneration >= command.generation
      const recoveredApplied = !alreadyCommitted
        && current !== undefined
        && (current.activeGeneration > command.generation
          || (current.activeGeneration === command.generation
            && current.activeRevisionId === command.revisionId
            && current.activeIngressEnabled === command.ingressEnabled
            && (current.activeGroupRoute?.routeId ?? null) === (command.groupRoute?.routeId ?? null)
            && (releaseAppId === null || current.releasedFeishuApps[releaseAppId] !== undefined)))

      if (alreadyCommitted || recoveredApplied) {
        if (prepared.committedAt === null) {
          await this.preparedRequests.put(command.requestId, { ...prepared, committedAt: nowIso })
        }
        if (releaseAppId !== null) {
          await this.enforceFeishuAppStopped(releaseAppId)
          return { committed: true, activeGeneration: current.activeGeneration, listenerStopped: true }
        }
        if (command.ingressEnabled) {
          await this.enforceFeishuAppResumed(resumeAppId ?? command.groupRoute?.appId ?? null)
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
      let nextReleasedApps: Record<string, { releasedAt: string; releaseRequestId: string }> = {
        ...(current?.releasedFeishuApps ?? {}),
      }
      if (releaseAppId !== null) {
        nextReleasedApps[releaseAppId] = { releasedAt: nowIso, releaseRequestId: command.requestId }
      } else if (command.ingressEnabled) {
        const targetResumeApp = resumeAppId ?? command.groupRoute?.appId ?? null
        if (targetResumeApp !== null) {
          nextReleasedApps = Object.fromEntries(
            Object.entries(nextReleasedApps).filter(([key]) => key !== targetResumeApp),
          )
        } else {
          nextReleasedApps = {}
        }
      }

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
        releasedFeishuApps: nextReleasedApps,
        dingTalkGroupRoutes: { ...(current?.dingTalkGroupRoutes ?? {}) },
        feishuGroupRoutes: {
          ...(current?.feishuGroupRoutes ?? {}),
          ...(command.groupRoute !== null ? { [command.groupRoute.routeId]: command.groupRoute } : {}),
        },
        updatedAt: nowIso,
      }
      await this.putActiveRoute(command.tenantId, nextState)
      await this.preparedRequests.put(command.requestId, { ...prepared, committedAt: nowIso })
      if (releaseAppId !== null) {
        await this.enforceFeishuAppStopped(releaseAppId)
        return { committed: true, activeGeneration: nextState.activeGeneration, listenerStopped: true }
      }
      if (command.ingressEnabled) {
        await this.enforceFeishuAppResumed(resumeAppId ?? command.groupRoute?.appId ?? null)
      }
      return { committed: true, activeGeneration: nextState.activeGeneration }
    })
  }

  /**
   * Inspect live Feishu listener state and durable release flags on ingress for one tenant.
   *
   * @param tenantId - Tenant identifier.
   * @returns Live-verified Feishu listener ownership snapshot from ingress.
   */
  inspectListenerStatus(tenantId: string): Promise<IngressFeishuListenerStatus> {
    return this.mutate(() => {
      const state = this.activeRoutes.get(tenantId)
      const configuredAppId = this.listenerHooks?.configuredAppId ?? null
      const botOpenId = this.listenerHooks?.botOpenId ?? null
      const listenerState = this.listenerHooks?.getListenerState() ?? 'not_configured'
      const websocketState = this.listenerHooks?.getWebSocketState?.()
        ?? (listenerState === 'not_configured' ? 'not_configured' : listenerState === 'stopped' ? 'stopped' : 'connected')
      return Promise.resolve({
        configuredAppId,
        botOpenId,
        listenerState,
        websocketState,
        dingTalk: this.dingTalkStatus?.(tenantId),
        activeIngressEnabled: state?.activeIngressEnabled ?? false,
        activeGroupRouteChatId: state?.activeGroupRoute?.enabled && state.activeGroupRoute.disabledAt === null
          ? state.activeGroupRoute.chatId
          : null,
        releasedApps: { ...(state?.releasedFeishuApps ?? {}) },
      })
    })
  }

  /**
   * Clear a durable release marker for `appId` on `tenantId` and resume the suspended Feishu
   * listener so an explicitly re-transferred App ID can capture challenges or serve DMs again.
   *
   * @param tenantId - Tenant identifier.
   * @param appId - Feishu application ID to resume on cloud ingress.
   * @returns Confirmation once durable release state is cleared and the listener resumed.
   */
  resumeFeishuApp(tenantId: string, appId: string): Promise<{ readonly resumed: true }> {
    return this.mutate(async () => {
      const state = this.activeRoutes.get(tenantId)
      if (state !== undefined && state.releasedFeishuApps[appId] !== undefined) {
        const nextReleased = Object.fromEntries(
          Object.entries(state.releasedFeishuApps).filter(([key]) => key !== appId),
        )
        await this.putActiveRoute(tenantId, {
          ...state,
          releasedFeishuApps: nextReleased,
          updatedAt: this.nowIso(),
        })
      }
      await this.enforceFeishuAppResumed(appId)
      return { resumed: true }
    })
  }

  private assertNoOtherActiveTenantForApp(requestingTenantId: string, appId: string): void {
    for (const other of this.listTenantStates()) {
      if (other.tenantId === requestingTenantId) continue
      const otherUsesApp = other.activeGroupRoute?.appId === appId
        || (other.activeIngressEnabled && this.listenerHooks?.configuredAppId === appId && other.releasedFeishuApps[appId] === undefined)
      if (otherUsesApp) {
        throw new Error(
          `Cannot release shared Feishu App ID '${appId}' while tenant '${other.tenantId}' still has active ingress admission`,
        )
      }
    }
  }

  private async enforceFeishuAppStopped(appId: string): Promise<void> {
    if (!this.listenerHooks) return
    await this.listenerHooks.suspendFeishuApp(appId)
    if (this.listenerHooks.configuredAppId === appId && this.listenerHooks.getListenerState() === 'active') {
      throw new Error(`Feishu listener for App ID '${appId}' remained active after suspension`)
    }
  }

  private async enforceFeishuAppResumed(appId: string | null): Promise<void> {
    if (!this.listenerHooks || this.listenerHooks.configuredAppId === null) return
    const targetApp = appId ?? this.listenerHooks.configuredAppId
    if (targetApp !== this.listenerHooks.configuredAppId) return
    if (this.isFeishuAppReleased(targetApp)) return
    if (this.listenerHooks.getListenerState() === 'stopped') {
      await this.listenerHooks.resumeFeishuApp(targetApp)
    }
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
        await this.putActiveRoute(tenantId, {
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
      await this.putActiveRoute(tenantId, next)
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
    const seen = new Set<string>()
    const routes: BoundFeishuGroupRoute[] = []
    for (const state of this.listTenantStates()) {
      if (!state.activeIngressEnabled) continue
      if (
        state.activeGroupRoute !== null
        && state.activeGroupRoute.enabled
        && state.activeGroupRoute.disabledAt === null
        && !seen.has(state.activeGroupRoute.routeId)
      ) {
        seen.add(state.activeGroupRoute.routeId)
        routes.push(state.activeGroupRoute)
      }
      for (const route of Object.values(state.feishuGroupRoutes)) {
        if (route.enabled && route.disabledAt === null && !seen.has(route.routeId)) {
          seen.add(route.routeId)
          routes.push(route)
        }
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
   * Find an active enabled Feishu group route matching `(appId, chatId, projectCode)`.
   *
   * @param appId - Feishu application ID.
   * @param chatId - Feishu group chat ID.
   * @param projectCode - Required project code.
   * @returns Matching active group route, or undefined.
   */
  findActiveGroupRouteForProject(
    appId: string,
    chatId: string,
    projectCode: string,
  ): BoundFeishuGroupRoute | undefined {
    return this.listActiveGroupRoutes().find(
      route => route.appId === appId && route.chatId === chatId && route.projectCode === projectCode,
    )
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
      for (const route of Object.values(state.feishuGroupRoutes)) {
        if (route.enabled && route.disabledAt === null && route.appId === appId && route.chatId === chatId) return true
      }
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
      releaseFeishuAppId: z.string().min(1).nullable().optional(),
      resumeFeishuAppId: z.string().min(1).nullable().optional(),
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
      releaseFeishuAppId: z.string().min(1).nullable().optional(),
      resumeFeishuAppId: z.string().min(1).nullable().optional(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('inspect_request'),
    requestId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('inspect_listener'),
    tenantId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('resume_feishu_app'),
    tenantId: z.string().min(1),
    appId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('deliver_notification'),
    command: z.object({
      eventId: z.string().min(1),
      tenantId: z.string().min(1),
      requestId: z.string().min(1),
      recipientMemberId: z.string().min(1),
      recipientFeishuPerson: z.object({
        provider: z.literal('feishu'),
        appId: z.string().min(1),
        tenantId: z.string().min(1),
        family: z.enum(identifierFamilies),
        value: z.string().min(1),
      }).strict().nullable(),
      providerIdempotencyKey: z.uuid(),
      eventKind: requestNotificationEventKindSchema,
      text: z.string().min(1).max(4096),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('reconcile_notification'),
    tenantId: z.string().min(1),
    eventId: z.string().min(1),
    providerIdempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('activate_dm_binding'),
    command: z.object({
      tenantId: z.string().min(1),
      operatorId: z.string().min(1),
      provider: z.enum(['feishu', 'dingtalk']).optional(),
      appId: z.string().min(1),
      feishuTenantId: z.string().min(1),
      dmChatId: z.string().min(1),
      senderId: z.string().min(1),
      senderFamily: z.enum(identifierFamilies),
      authorizedAt: z.iso.datetime(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('revoke_dm_binding'),
    tenantId: z.string().min(1),
    bindingKey: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_project_publication'),
    command: z.object({
      tenantId: z.string().min(1),
      publicationId: z.uuid(),
      idempotencyKey: z.string().min(1).max(50),
      appId: z.string().min(1),
      feishuTenantId: z.string().min(1),
      destinationChatId: z.string().min(1),
      text: z.string().min(1).max(16_384),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('fetch_group_audience'),
    query: z.object({
      tenantId: z.string().min(1),
      appId: z.string().min(1),
      feishuTenantId: z.string().min(1),
      chatId: z.string().min(1),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('send_project_pub_card'),
    command: z.object({
      tenantId: z.string().min(1),
      publicationId: z.uuid(),
      idempotencyKey: z.string().min(1).max(50),
      appId: z.string().min(1),
      feishuTenantId: z.string().min(1),
      approver: z.object({
        provider: z.literal('feishu'),
        appId: z.string().min(1),
        tenantId: z.string().min(1),
        family: z.enum(identifierFamilies),
        value: z.string().min(1),
      }).strict(),
      approverMemberId: z.string().min(1),
      card: z.record(z.string(), z.unknown()),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_scheduled_delivery'),
    command: z.object({
      tenantId: z.string().min(1),
      channel: z.enum(['feishu', 'dingtalk']),
      appId: z.string().min(1),
      enterpriseId: z.string().min(1),
      destinationChatId: z.string().min(1),
      destinationType: z.enum(['p2p', 'group']),
      recipientPersonKey: z.string().min(1),
      idempotencyKey: z.string().min(1).max(512),
      text: z.string().min(1).max(16_384),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_project_scheduled_delivery'),
    command: z.object({
      tenantId: z.string().min(1),
      projectCode: z.string().min(1),
      dispatchId: z.string().min(1),
      occurrenceKey: z.string().min(1),
      executionIdentityId: z.string().min(1),
      channel: z.enum(['feishu', 'dingtalk']),
      appId: z.string().min(1),
      enterpriseId: z.string().min(1),
      destinationChatId: z.string().min(1),
      destinationType: z.enum(['p2p', 'group']),
      recipientPersonKey: z.string().min(1),
      idempotencyKey: z.string().min(1).max(512),
      text: z.string().min(1).max(16_384),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('sync_dingtalk_group_route'),
    command: z.object({
      tenantId: z.string().min(1),
      action: z.enum(['activate', 'revoke']),
      routeId: z.string().min(1),
      clientId: z.string().min(1),
      corpId: z.string().min(1),
      conversationId: z.string().min(1),
      projectCode: z.string().min(1),
      recipientPolicy: z.enum(['dm_only', 'group_reply']),
      groupReadable: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('sync_feishu_group_route'),
    command: z.object({
      tenantId: z.string().min(1),
      action: z.enum(['activate', 'revoke']),
      route: boundFeishuGroupRouteSchema,
    }).strict(),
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
    listenerStopped: z.boolean().optional(),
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
    type: z.literal('inspect_listener_ack'),
    configuredAppId: z.string().min(1).nullable(),
    botOpenId: z.string().min(1).nullable().optional(),
    listenerState: z.enum(['active', 'stopped', 'not_configured']),
    websocketState: z.enum(['connected', 'connecting', 'disconnected', 'stopped', 'not_configured']).optional(),
    dingTalk: z.object({
      clientId: z.string().min(1),
      connected: z.boolean(),
      corpId: z.string().min(1).optional(),
      allowGroupChat: z.boolean().optional(),
      proactiveQualified: z.boolean().optional(),
    }).strict().optional(),
    activeIngressEnabled: z.boolean(),
    activeGroupRouteChatId: z.string().min(1).nullable(),
    releasedApps: z.record(z.string().min(1), ingressReleasedAppRecordSchema),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('resume_feishu_app_ack'),
    resumed: z.literal(true),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('deliver_notification_ack'),
    eventId: z.string().min(1),
    status: z.enum(['sent', 'uncertain', 'unbound', 'ineligible', 'failed']),
    retryable: z.boolean().optional(),
    providerMessageId: z.string().min(1).nullable().optional(),
    resolvedChatId: z.string().min(1).nullable().optional(),
    error: z.string().nullable().optional(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('reconcile_notification_ack'),
    eventId: z.string().min(1),
    status: z.enum(['sent', 'uncertain', 'not_found']),
    providerMessageId: z.string().min(1).nullable().optional(),
    resolvedChatId: z.string().min(1).nullable().optional(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('activate_dm_binding_ack'),
    status: z.enum(['activated', 'revoked', 'conflict']),
    bindingKey: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('revoke_dm_binding_ack'),
    revoked: z.literal(true),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_project_publication_ack'),
    outcome: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('sent'), platformMessageId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('uncertain'), error: z.string() }).strict(),
      z.object({
        kind: z.literal('definite_failure'),
        retryable: z.boolean(),
        error: z.string(),
        code: z.number().int().optional(),
      }).strict(),
    ]),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('fetch_group_audience_ack'),
    observation: groupMembershipObservationSchema,
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('send_project_pub_card_ack'),
    sent: z.object({
      chatId: z.string().min(1),
      openMessageId: z.string().min(1),
    }).strict().nullable(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_scheduled_delivery_ack'),
    outcome: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('sent'), messageId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('platform_accepted'), processQueryKey: z.string().min(1).nullable() }).strict(),
      z.object({ kind: z.literal('uncertain'), error: z.string() }).strict(),
      z.object({ kind: z.literal('definite_failure'), error: z.string() }).strict(),
    ]),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('dispatch_project_scheduled_delivery_ack'),
    outcome: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('sent'), messageId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('platform_accepted'), processQueryKey: z.string().min(1).nullable() }).strict(),
      z.object({ kind: z.literal('uncertain'), error: z.string() }).strict(),
      z.object({ kind: z.literal('definite_failure'), error: z.string() }).strict(),
    ]),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('sync_dingtalk_group_route_ack'),
    synced: z.literal(true),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('sync_feishu_group_route_ack'),
    synced: z.literal(true),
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
          ...(committed.listenerStopped !== undefined ? { listenerStopped: committed.listenerStopped } : {}),
        })
        return
      }
      if (frame.type === 'inspect_listener') {
        if (frame.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on inspect_listener' })
          return
        }
        const status = await this.store.inspectListenerStatus(frame.tenantId)
        writeFrame(socket, {
          id: frame.id,
          type: 'inspect_listener_ack',
          configuredAppId: status.configuredAppId,
          ...(status.botOpenId !== undefined ? { botOpenId: status.botOpenId } : {}),
          listenerState: status.listenerState,
          ...(status.websocketState !== undefined ? { websocketState: status.websocketState } : {}),
          ...(status.dingTalk !== undefined ? { dingTalk: status.dingTalk } : {}),
          activeIngressEnabled: status.activeIngressEnabled,
          activeGroupRouteChatId: status.activeGroupRouteChatId,
          releasedApps: status.releasedApps,
        })
        return
      }
      if (frame.type === 'resume_feishu_app') {
        if (frame.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on resume_feishu_app' })
          return
        }
        await this.store.resumeFeishuApp(frame.tenantId, frame.appId)
        writeFrame(socket, { id: frame.id, type: 'resume_feishu_app_ack', resumed: true })
        return
      }
      if (frame.type === 'deliver_notification') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on deliver_notification' })
          return
        }
        const delivered = await this.store.deliverNotification(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'deliver_notification_ack',
          eventId: delivered.eventId,
          status: delivered.status,
          ...(delivered.retryable !== undefined ? { retryable: delivered.retryable } : {}),
          ...(delivered.providerMessageId !== undefined ? { providerMessageId: delivered.providerMessageId } : {}),
          ...(delivered.resolvedChatId !== undefined ? { resolvedChatId: delivered.resolvedChatId } : {}),
          ...(delivered.error !== undefined ? { error: delivered.error } : {}),
        })
        return
      }
      if (frame.type === 'reconcile_notification') {
        if (frame.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on reconcile_notification' })
          return
        }
        const reconciled = await this.store.reconcileNotification({
          tenantId: frame.tenantId,
          eventId: frame.eventId,
          providerIdempotencyKey: frame.providerIdempotencyKey,
        })
        writeFrame(socket, {
          id: frame.id,
          type: 'reconcile_notification_ack',
          eventId: reconciled.eventId,
          status: reconciled.status,
          ...(reconciled.providerMessageId !== undefined ? { providerMessageId: reconciled.providerMessageId } : {}),
          ...(reconciled.resolvedChatId !== undefined ? { resolvedChatId: reconciled.resolvedChatId } : {}),
        })
        return
      }
      if (frame.type === 'activate_dm_binding') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on activate_dm_binding' })
          return
        }
        const activated = await this.store.activateParticipantDmBinding(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'activate_dm_binding_ack',
          status: activated.status,
          bindingKey: activated.bindingKey,
        })
        return
      }
      if (frame.type === 'revoke_dm_binding') {
        if (frame.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on revoke_dm_binding' })
          return
        }
        await this.store.revokeParticipantDmBinding({
          tenantId: frame.tenantId,
          bindingKey: frame.bindingKey,
        })
        writeFrame(socket, {
          id: frame.id,
          type: 'revoke_dm_binding_ack',
          revoked: true,
        })
        return
      }
      if (frame.type === 'dispatch_project_publication') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on dispatch_project_publication' })
          return
        }
        const outcome = await this.store.dispatchProjectPublication(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'dispatch_project_publication_ack',
          outcome,
        })
        return
      }
      if (frame.type === 'fetch_group_audience') {
        if (frame.query.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on fetch_group_audience' })
          return
        }
        const observation = await this.store.fetchGroupAudience(frame.query)
        writeFrame(socket, {
          id: frame.id,
          type: 'fetch_group_audience_ack',
          observation,
        })
        return
      }
      if (frame.type === 'send_project_pub_card') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on send_project_pub_card' })
          return
        }
        const sent = await this.store.sendProjectPublicationApprovalCard(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'send_project_pub_card_ack',
          sent,
        })
        return
      }
      if (frame.type === 'dispatch_scheduled_delivery') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on dispatch_scheduled_delivery' })
          return
        }
        const outcome = await this.store.dispatchScheduledDelivery(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'dispatch_scheduled_delivery_ack',
          outcome,
        })
        return
      }
      if (frame.type === 'dispatch_project_scheduled_delivery') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on dispatch_project_scheduled_delivery' })
          return
        }
        const outcome = await this.store.dispatchProjectScheduledDelivery(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'dispatch_project_scheduled_delivery_ack',
          outcome,
        })
        return
      }
      if (frame.type === 'sync_dingtalk_group_route') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on sync_dingtalk_group_route' })
          return
        }
        const synced = await this.store.syncDingTalkGroupRoute(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'sync_dingtalk_group_route_ack',
          synced: synced.synced,
        })
        return
      }
      if (frame.type === 'sync_feishu_group_route') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeFrame(socket, { id: frame.id, type: 'error', message: 'Tenant mismatch on sync_feishu_group_route' })
          return
        }
        const synced = await this.store.syncFeishuGroupRoute(frame.command)
        writeFrame(socket, {
          id: frame.id,
          type: 'sync_feishu_group_route_ack',
          synced: synced.synced,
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
 * idempotent route preparation, commit, listener inspection/resume, and restart reconciliation with ingress.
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
    private readonly timeoutMs = 15_000,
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
   * @returns Commit confirmation from ingress including listener-stop confirmation on App-ID release.
   */
  async commitRoute(command: IngressRouteCommitCommand): Promise<{
    readonly committed: true
    readonly activeGeneration: number
    readonly listenerStopped?: boolean | undefined
  }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'commit_route', command })
    if (res.type !== 'commit_route_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected commit_route response')
    }
    return {
      committed: true,
      activeGeneration: res.activeGeneration,
      ...(res.listenerStopped !== undefined ? { listenerStopped: res.listenerStopped } : {}),
    }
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

  /**
   * Query live Feishu listener state and durable release records from ingress over local route IPC.
   *
   * @param tenantId - Tenant identifier matching this IPC client.
   * @returns Live-verified Feishu listener status from ingress.
   */
  async inspectListenerStatus(tenantId: string): Promise<IngressFeishuListenerStatus> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'inspect_listener', tenantId })
    if (res.type !== 'inspect_listener_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected inspect_listener response')
    }
    return {
      configuredAppId: res.configuredAppId,
      ...(res.botOpenId !== undefined ? { botOpenId: res.botOpenId } : {}),
      listenerState: res.listenerState,
      ...(res.websocketState !== undefined ? { websocketState: res.websocketState } : {}),
      ...(res.dingTalk !== undefined ? { dingTalk: res.dingTalk } : {}),
      activeIngressEnabled: res.activeIngressEnabled,
      activeGroupRouteChatId: res.activeGroupRouteChatId,
      releasedApps: res.releasedApps,
    }
  }

  /**
   * Clear a durable Feishu App-ID release flag on ingress and resume the suspended Feishu listener.
   *
   * @param tenantId - Tenant identifier matching this IPC client.
   * @param appId - Feishu application ID to resume.
   * @returns Confirmation once ingress cleared the release marker and resumed listening.
   */
  async resumeFeishuApp(tenantId: string, appId: string): Promise<{ readonly resumed: true }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'resume_feishu_app', tenantId, appId })
    if (res.type !== 'resume_feishu_app_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected resume_feishu_app response')
    }
    return { resumed: true }
  }

  /**
   * Dispatch an authenticated, tenant-scoped private Feishu notification through ingress.
   *
   * @param command - Notification payload, recipient identity hint, and provider idempotency key.
   * @returns Delivery outcome keyed by `eventId`.
   */
  async deliverNotification(command: IngressNotificationDeliveryCommand): Promise<IngressNotificationDeliveryResult> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'deliver_notification', command })
    if (res.type !== 'deliver_notification_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected deliver_notification response')
    }
    return {
      eventId: res.eventId,
      status: res.status,
      ...(res.retryable !== undefined ? { retryable: res.retryable } : {}),
      ...(res.providerMessageId !== undefined ? { providerMessageId: res.providerMessageId } : {}),
      ...(res.resolvedChatId !== undefined ? { resolvedChatId: res.resolvedChatId } : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
    }
  }

  /**
   * Reconcile an ambiguous prior notification send by provider idempotency key without blind replay.
   *
   * @param query - Tenant ID, notification event ID, and provider idempotency key.
   * @returns Reconciled delivery state from ingress.
   */
  async reconcileNotification(query: {
    readonly tenantId: string
    readonly eventId: string
    readonly providerIdempotencyKey: string
  }): Promise<IngressNotificationReconcileResult> {
    const res = await this.roundTrip({
      id: randomUUID(),
      type: 'reconcile_notification',
      tenantId: query.tenantId,
      eventId: query.eventId,
      providerIdempotencyKey: query.providerIdempotencyKey,
    })
    if (res.type !== 'reconcile_notification_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected reconcile_notification response')
    }
    return {
      eventId: res.eventId,
      status: res.status,
      ...(res.providerMessageId !== undefined ? { providerMessageId: res.providerMessageId } : {}),
      ...(res.resolvedChatId !== undefined ? { resolvedChatId: res.resolvedChatId } : {}),
    }
  }

  /**
   * Persist a verified 1:1 private DM operator binding on ingress for an approved tenant participant.
   *
   * @param command - Verified participant identity and private DM chat metadata.
   * @returns Activation status (`activated`, `revoked`, or `conflict`) and canonical binding key.
   */
  async activateParticipantDmBinding(command: IngressParticipantDmBindingCommand): Promise<{
    readonly status: 'activated' | 'revoked' | 'conflict'
    readonly bindingKey: string
  }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'activate_dm_binding', command })
    if (res.type !== 'activate_dm_binding_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected activate_dm_binding response')
    }
    return { status: res.status, bindingKey: res.bindingKey }
  }

  /**
   * Revoke a participant's verified private DM operator binding on ingress.
   *
   * @param command - Target tenant ID and canonical binding key.
   * @returns Revocation confirmation.
   */
  async revokeParticipantDmBinding(command: {
    readonly tenantId: string
    readonly bindingKey: string
  }): Promise<{ readonly revoked: true }> {
    const res = await this.roundTrip({
      id: randomUUID(),
      type: 'revoke_dm_binding',
      tenantId: command.tenantId,
      bindingKey: command.bindingKey,
    })
    if (res.type !== 'revoke_dm_binding_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected revoke_dm_binding response')
    }
    return { revoked: true }
  }

  /**
   * Dispatch an approved project publication through ingress-owned Feishu credentials over route IPC.
   *
   * @param command - Tenant-scoped publication payload and stable Feishu `uuid` idempotency key.
   * @returns Platform send outcome (`sent`, `uncertain`, or `definite_failure`).
   */
  async dispatchProjectPublication(command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly destinationChatId: string
    readonly text: string
  }): Promise<TextPublicationSendOutcome> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'dispatch_project_publication', command })
    if (res.type !== 'dispatch_project_publication_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected dispatch_project_publication response')
    }
    return res.outcome
  }

  /**
   * Request a fresh live Feishu group membership observation from ingress over route IPC.
   *
   * @param query - Tenant, app, Feishu tenant, and bound group chat ID.
   * @returns Authoritative group membership observation from ingress.
   */
  async fetchGroupAudience(query: {
    readonly tenantId: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }): Promise<GroupMembershipObservation> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'fetch_group_audience', query })
    if (res.type !== 'fetch_group_audience_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected fetch_group_audience response')
    }
    return res.observation
  }

  /**
   * Send a best-effort Feishu interactive approval card to a designated manager's verified private DM via ingress.
   *
   * @param command - Tenant, publication, approver identity, and bounded Card 2.0 JSON payload.
   * @returns Bound private DM chat ID and Feishu `open_message_id`, or null if unavailable.
   */
  async sendProjectPublicationApprovalCard(command: {
    readonly tenantId: string
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly approver: VerifiedPerson
    readonly approverMemberId: string
    readonly card: Readonly<Record<string, unknown>>
  }): Promise<{ readonly chatId: string; readonly openMessageId: string } | null> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'send_project_pub_card', command })
    if (res.type !== 'send_project_pub_card_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected send_project_pub_card response')
    }
    return res.sent
  }

  /**
   * Dispatch a tenant-scoped scheduled outbound delivery through ingress-owned channel credentials.
   *
   * @param command - Channel, destination, recipient, idempotency key, and rendered message body.
   * @returns Delivery outcome distinguishing message ID, platform acceptance, uncertain, or definite failure.
   */
  async dispatchScheduledDelivery(command: IngressScheduledDeliveryCommand): Promise<IngressScheduledDeliveryOutcome> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'dispatch_scheduled_delivery', command })
    if (res.type !== 'dispatch_scheduled_delivery_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected dispatch_scheduled_delivery response')
    }
    return res.outcome
  }

  /**
   * Dispatch a P2 project-owned scheduled outbound delivery through the separate project delivery
   * ingress store and channel credentials.
   *
   * @param command - Project-scoped channel, destination, dispatchId, occurrenceKey, executionIdentityId, and body.
   * @returns Delivery outcome distinguishing message ID, platform acceptance, uncertain, or definite failure.
   */
  async dispatchProjectScheduledDelivery(
    command: IngressProjectScheduledDeliveryCommand,
  ): Promise<IngressScheduledDeliveryOutcome> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'dispatch_project_scheduled_delivery', command })
    if (res.type !== 'dispatch_project_scheduled_delivery_ack') {
      throw new IngressRouteIpcError(
        'server_error',
        res.type === 'error' ? res.message : 'Unexpected dispatch_project_scheduled_delivery response',
      )
    }
    return res.outcome
  }

  /**
   * Synchronize a bound DingTalk group route activation or revocation onto ingress.
   *
   * @param command - DingTalk group route command.
   * @returns Confirmation once durably stored on ingress.
   */
  async syncDingTalkGroupRoute(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly routeId: string
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly projectCode: string
    readonly recipientPolicy: 'dm_only' | 'group_reply'
    readonly groupReadable: boolean
  }): Promise<{ readonly synced: true }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'sync_dingtalk_group_route', command })
    if (res.type !== 'sync_dingtalk_group_route_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected sync_dingtalk_group_route response')
    }
    return { synced: true }
  }

  /**
   * Synchronize a bound multi-project Feishu group route activation or revocation onto ingress.
   *
   * @param command - Feishu group route command.
   * @returns Confirmation once durably stored on ingress.
   */
  async syncFeishuGroupRoute(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly route: BoundFeishuGroupRoute
  }): Promise<{ readonly synced: true }> {
    const res = await this.roundTrip({ id: randomUUID(), type: 'sync_feishu_group_route', command })
    if (res.type !== 'sync_feishu_group_route_ack') {
      throw new IngressRouteIpcError('server_error', res.type === 'error' ? res.message : 'Unexpected sync_feishu_group_route response')
    }
    return { synced: true }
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

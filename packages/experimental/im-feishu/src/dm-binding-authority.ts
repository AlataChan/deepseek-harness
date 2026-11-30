/**
 * Single authoritative owner for verified private DM bindings across group-to-DM routing,
 * first-DM self-service pairing, and scheduled private DM delivery.
 *
 * Enforces namespace scoping, observed-group rejection, monotonic revisions, non-reactivation
 * of durably revoked rows, and fail-closed conflict detection when multiple routes or legacy
 * durable tables disagree on a person's DM binding.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/dm-binding-authority
 */

import { z } from 'zod'
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { GroupToDmBindingEntry } from './dispatch-target.ts'
import { personKey, type VerifiedPerson } from './person-identity.ts'

/** Dedicated route-independent storage domain name for authoritative verified private DM bindings. */
export const PRIVATE_DM_BINDING_DOMAIN_NAME = 'im_private_dm_bindings'

/** Monotonic storage schema version for `im_private_dm_bindings`. */
export const PRIVATE_DM_BINDING_SCHEMA_VERSION = 1

/** Durable verified private DM binding scoped to exact provider/app/tenant/person and allowed targets. */
export const privateDmBindingRecordSchema = z.object({
  bindingKey: z.string().min(1),
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  personKey: z.string().min(1),
  dmChatId: z.string().min(1),
  allowedTargets: z.array(z.string().min(1)).min(1),
  revision: z.number().int().positive(),
  status: z.enum(['active', 'revoked']),
  /** Durable two-phase approval claim ID when created by owner-approved pairing; absent on independent/config bindings. */
  enrollmentClaimId: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
}).strict()

/** One durable private DM binding record. */
export type PrivateDmBindingRecord = z.infer<typeof privateDmBindingRecordSchema>

/** Durable storage domain specification for route-independent authoritative private DM bindings. */
export const privateDmBindingDomainSpec = defineDomain({
  name: PRIVATE_DM_BINDING_DOMAIN_NAME,
  version: PRIVATE_DM_BINDING_SCHEMA_VERSION,
  tables: {
    bindings: domainTable<string, PrivateDmBindingRecord>(privateDmBindingRecordSchema),
  },
})

/** Result of an atomic self-service private DM binding activation attempt. */
export type SelfServiceBindingActivationResult =
  | { readonly outcome: 'activated'; readonly binding: PrivateDmBindingRecord }
  | { readonly outcome: 'revoked'; readonly binding: PrivateDmBindingRecord }
  | { readonly outcome: 'conflict'; readonly binding: PrivateDmBindingRecord }

/**
 * Compute the canonical lookup key for a verified person's private DM binding.
 *
 * @param person - Verified Feishu person identity.
 * @returns Deterministic JSON composite key scoped to provider, app, tenant, and person.
 */
export function encodePrivateDmBindingKey(person: VerifiedPerson): string {
  return JSON.stringify([person.provider, person.appId, person.tenantId, personKey(person)])
}

/** Error thrown fail-closed when configured or preexisting durable DM bindings conflict. */
export class PrivateDmBindingConflictError extends Error {
  override readonly name = 'PrivateDmBindingConflictError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'PrivateDmBindingConflictError'
  }
}

/** One configured route source contributing private DM binding declarations at startup. */
export interface PrivateDmBindingSource {
  /** Human-readable route identifier for diagnostics (for example `groupToDm` or `scheduledDispatches`). */
  readonly sourceLabel: string
  /** Configured binding entries declared by this route. */
  readonly entries: readonly GroupToDmBindingEntry[]
  /** Default allowed target keys used when an entry omits `allowedTargets`. */
  readonly defaultTargets: readonly string[]
}

/** Expected Feishu app/tenant namespace enforced on every binding write and lookup. */
export interface PrivateDmBindingNamespace {
  readonly provider: 'feishu'
  readonly appId: string
  readonly tenantId: string
}

function isLegacyTableList(
  value: KvTable<string, PrivateDmBindingRecord> | readonly KvTable<string, PrivateDmBindingRecord>[],
): value is readonly KvTable<string, PrivateDmBindingRecord>[] {
  return Array.isArray(value)
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  return b.every(item => setA.has(item))
}

function normalizeTargets(entry: GroupToDmBindingEntry, defaultTargets: readonly string[]): string[] {
  return [...new Set(entry.allowedTargets ?? defaultTargets)].sort()
}

interface MergedConfiguredEntry {
  readonly person: VerifiedPerson
  readonly dmChatId: string
  readonly wantsRevoked: boolean
  readonly allowedTargets: string[]
  readonly sourceLabel: string
}

/**
 * Single authoritative owner for private DM binding lookup, reconciliation, upsert, and revocation.
 */
export class PrivateDmBindingAuthority {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly configuredByKey = new Map<string, MergedConfiguredEntry>()

  /**
   * @param bindings - Authoritative durable KV table storing `PrivateDmBindingRecord` rows.
   * @param expectedNamespace - Optional Feishu app/tenant namespace enforced on lookups and writes.
   * @param isObservedGroupChat - Optional predicate rejecting group chat IDs as private DM targets.
   * @param now - Clock returning the current ISO timestamp.
   */
  constructor(
    private readonly bindings: KvTable<string, PrivateDmBindingRecord>,
    private readonly expectedNamespace?: PrivateDmBindingNamespace,
    private readonly isObservedGroupChat: (chatId: string) => boolean = () => false,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.chain.then(operation, operation)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  private assertAllowedEntry(entry: GroupToDmBindingEntry, sourceLabel: string): void {
    if (
      this.expectedNamespace !== undefined
      && (entry.person.appId !== this.expectedNamespace.appId
        || entry.person.tenantId !== this.expectedNamespace.tenantId)
    ) {
      throw new Error(`${sourceLabel} private binding namespace does not match configured assistant tenant/app`)
    }
    if (this.isObservedGroupChat(entry.dmChatId)) {
      throw new Error(`${sourceLabel} private binding dmChatId '${entry.dmChatId}' refers to a group chat`)
    }
  }

  /**
   * Migrate preexisting durable rows from one or more legacy route binding tables into this
   * authoritative table before route reconciliation. Preflights every row across all legacy
   * tables before writing or deleting any row, failing closed with `PrivateDmBindingConflictError`
   * if any row targets an observed group chat or conflicts on identity, `dmChatId`, or `status`.
   *
   * @param legacyTables - One or more legacy route binding tables to import and retire.
   * @returns Number of legacy rows imported or merged into the authoritative table.
   */
  importLegacyBindings(
    legacyTables: KvTable<string, PrivateDmBindingRecord> | readonly KvTable<string, PrivateDmBindingRecord>[],
  ): Promise<number> {
    const tables: readonly KvTable<string, PrivateDmBindingRecord>[] = isLegacyTableList(legacyTables)
      ? legacyTables
      : [legacyTables]
    return this.enqueue(async () => {
      const stamp = this.now()
      const planned = new Map<string, { record: PrivateDmBindingRecord; needsWrite: boolean }>()
      const deletions: Array<{
        readonly table: KvTable<string, PrivateDmBindingRecord>
        readonly key: string
      }> = []

      // Phase 1: preflight every legacy row across all tables before mutating or deleting any row.
      for (const table of tables) {
        if (table === this.bindings) continue
        for (const [key, legacy] of table.entries()) {
          if (this.isObservedGroupChat(legacy.dmChatId)) {
            throw new PrivateDmBindingConflictError(
              `Legacy durable DM binding '${key}' targets observed group chat '${legacy.dmChatId}'`,
            )
          }
          const plannedEntry = planned.get(key)
          const base = plannedEntry?.record ?? this.bindings.get(key)
          if (!base) {
            planned.set(key, {
              record: {
                ...legacy,
                allowedTargets: [...new Set(legacy.allowedTargets)].sort(),
              },
              needsWrite: true,
            })
            deletions.push({ table, key })
            continue
          }
          if (
            base.appId !== legacy.appId
            || base.tenantId !== legacy.tenantId
            || base.personKey !== legacy.personKey
          ) {
            throw new PrivateDmBindingConflictError(
              `Conflicting durable private DM binding identity for '${key}'`,
            )
          }
          if (base.dmChatId !== legacy.dmChatId) {
            throw new PrivateDmBindingConflictError(
              `Conflicting durable private DM bindings for '${key}': authoritative dmChatId='${base.dmChatId}' `
              + `conflicts with legacy dmChatId='${legacy.dmChatId}'`,
            )
          }
          if (base.status !== legacy.status) {
            throw new PrivateDmBindingConflictError(
              `Conflicting durable private DM binding status for '${key}': authoritative status='${base.status}' `
              + `conflicts with legacy status='${legacy.status}'`,
            )
          }
          const mergedTargets = [...new Set([...base.allowedTargets, ...legacy.allowedTargets])].sort()
          const maxRevision = Math.max(base.revision, legacy.revision)
          const targetsExpanded = !sameStringSet(base.allowedTargets, mergedTargets)
          const clearClaim = base.enrollmentClaimId !== undefined && legacy.enrollmentClaimId === undefined
          if (targetsExpanded || maxRevision > base.revision || clearClaim) {
            const { enrollmentClaimId: _cleared, ...baseWithoutClaim } = base
            const mergedBase = clearClaim ? baseWithoutClaim : base
            planned.set(key, {
              record: {
                ...mergedBase,
                allowedTargets: mergedTargets,
                revision: targetsExpanded ? maxRevision + 1 : maxRevision,
                updatedAt: stamp,
              },
              needsWrite: true,
            })
          } else if (plannedEntry === undefined) {
            planned.set(key, { record: base, needsWrite: false })
          }
          deletions.push({ table, key })
        }
      }

      // Phase 2: commit authoritative rows first, then retire legacy rows.
      for (const [key, entry] of planned.entries()) {
        if (entry.needsWrite) {
          await this.bindings.put(key, entry.record)
        }
      }
      for (const { table, key } of deletions) {
        await table.delete(key)
      }
      return deletions.length
    })
  }

  /**
   * Reconcile configured private DM bindings across one or more route sources in a single pass.
   * Detects conflicts across and within sources fail-closed, merges compatible target allowlists
   * into one canonical binding per person, preserves durably revoked rows, and bumps `revision`
   * only when `dmChatId`, `status`, or effective `allowedTargets` actually change.
   *
   * @param sources - One or more configured route binding sources (e.g. `groupToDm`, `scheduledDispatches`).
   * @returns Resolution once all authoritative rows are persisted.
   */
  reconcileBindingSources(sources: readonly PrivateDmBindingSource[]): Promise<void> {
    return this.enqueue(async () => {
      const merged = new Map<string, MergedConfiguredEntry>()
      for (const source of sources) {
        if (source.entries.length === 0) continue
        if (source.defaultTargets.length === 0 && source.entries.some(entry => entry.allowedTargets === undefined)) {
          continue
        }
        for (const entry of source.entries) {
          this.assertAllowedEntry(entry, source.sourceLabel)
          const key = encodePrivateDmBindingKey(entry.person)
          const wantsRevoked = entry.revokedAt !== undefined && entry.revokedAt !== null
          const targets = normalizeTargets(entry, source.defaultTargets)
          const prev = merged.get(key)
          if (!prev) {
            merged.set(key, {
              person: entry.person,
              dmChatId: entry.dmChatId,
              wantsRevoked,
              allowedTargets: targets,
              sourceLabel: source.sourceLabel,
            })
            continue
          }
          if (prev.dmChatId !== entry.dmChatId) {
            throw new PrivateDmBindingConflictError(
              `Conflicting configured private DM binding dmChatId for '${key}': `
              + `${prev.sourceLabel}='${prev.dmChatId}' vs ${source.sourceLabel}='${entry.dmChatId}'`,
            )
          }
          if (prev.wantsRevoked !== wantsRevoked) {
            throw new PrivateDmBindingConflictError(
              `Conflicting configured private DM binding status for '${key}': `
              + `${prev.sourceLabel}=${prev.wantsRevoked ? 'revoked' : 'active'} `
              + `vs ${source.sourceLabel}=${wantsRevoked ? 'revoked' : 'active'}`,
            )
          }
          merged.set(key, {
            ...prev,
            allowedTargets: [...new Set([...prev.allowedTargets, ...targets])].sort(),
          })
        }
      }

      const stamp = this.now()
      for (const [key, desired] of merged.entries()) {
        this.configuredByKey.set(key, desired)
        await this.applyDesiredEntry(key, desired, stamp, false)
      }
    })
  }

  /**
   * Reconcile an additional route source onto an already-initialized shared authority (for callers
   * that open `GroupDmRouter` and `ScheduledDispatchController` sequentially rather than via
   * `reconcileBindingSources`). Rejects conflicts against already-registered sources and unions
   * compatible `allowedTargets` without clobbering existing targets.
   *
   * @param source - Additional configured route source.
   * @returns Resolution once reconciled durably.
   */
  reconcileAdditionalSource(source: PrivateDmBindingSource): Promise<void> {
    return this.enqueue(async () => {
      if (source.entries.length === 0) return
      if (source.defaultTargets.length === 0 && source.entries.some(entry => entry.allowedTargets === undefined)) {
        return
      }
      const seenInSource = new Map<string, MergedConfiguredEntry>()
      for (const entry of source.entries) {
        this.assertAllowedEntry(entry, source.sourceLabel)
        const key = encodePrivateDmBindingKey(entry.person)
        const wantsRevoked = entry.revokedAt !== undefined && entry.revokedAt !== null
        const targets = normalizeTargets(entry, source.defaultTargets)
        const priorInSource = seenInSource.get(key)
        const priorBoot = priorInSource ?? this.configuredByKey.get(key)
        if (priorBoot) {
          if (priorBoot.dmChatId !== entry.dmChatId) {
            throw new PrivateDmBindingConflictError(
              `Conflicting configured private DM binding dmChatId for '${key}': `
              + `${priorBoot.sourceLabel}='${priorBoot.dmChatId}' vs ${source.sourceLabel}='${entry.dmChatId}'`,
            )
          }
          if (priorBoot.wantsRevoked !== wantsRevoked) {
            throw new PrivateDmBindingConflictError(
              `Conflicting configured private DM binding status for '${key}': `
              + `${priorBoot.sourceLabel}=${priorBoot.wantsRevoked ? 'revoked' : 'active'} `
              + `vs ${source.sourceLabel}=${wantsRevoked ? 'revoked' : 'active'}`,
            )
          }
          seenInSource.set(key, {
            ...priorBoot,
            allowedTargets: [...new Set([...priorBoot.allowedTargets, ...targets])].sort(),
          })
        } else {
          seenInSource.set(key, {
            person: entry.person,
            dmChatId: entry.dmChatId,
            wantsRevoked,
            allowedTargets: targets,
            sourceLabel: source.sourceLabel,
          })
        }
      }

      const stamp = this.now()
      for (const [key, desired] of seenInSource.entries()) {
        const hadEarlierSource = this.configuredByKey.has(key)
        this.configuredByKey.set(key, desired)
        await this.applyDesiredEntry(key, desired, stamp, hadEarlierSource)
      }
    })
  }

  private async applyDesiredEntry(
    key: string,
    desired: MergedConfiguredEntry,
    stamp: string,
    preserveExistingTargets: boolean,
  ): Promise<void> {
    const existing = this.bindings.get(key)
    if (!existing) {
      await this.bindings.put(key, {
        bindingKey: key,
        provider: 'feishu',
        appId: desired.person.appId,
        tenantId: desired.person.tenantId,
        personKey: personKey(desired.person),
        dmChatId: desired.dmChatId,
        allowedTargets: desired.allowedTargets,
        revision: 1,
        status: desired.wantsRevoked ? 'revoked' : 'active',
        updatedAt: stamp,
      })
      return
    }
    // Never silently re-activate a durably revoked binding on boot.
    if (existing.status === 'revoked') return
    if (desired.wantsRevoked) {
      await this.bindings.update(key, current => ({
        ...current,
        status: 'revoked',
        revision: current.revision + 1,
        updatedAt: stamp,
      }))
      return
    }
    const effectiveTargets = preserveExistingTargets
      ? [...new Set([...existing.allowedTargets, ...desired.allowedTargets])].sort()
      : desired.allowedTargets
    if (
      existing.dmChatId !== desired.dmChatId
      || !sameStringSet(existing.allowedTargets, effectiveTargets)
      || existing.enrollmentClaimId !== undefined
    ) {
      await this.bindings.update(key, (current) => {
        const { enrollmentClaimId: _cleared, ...base } = current
        return {
          ...base,
          dmChatId: desired.dmChatId,
          allowedTargets: effectiveTargets,
          revision: current.revision + 1,
          updatedAt: stamp,
        }
      })
    }
  }

  /**
   * Administratively create, update, or reactivate a verified private DM binding.
   * Always increments `revision` when updating an existing row so prior pinned dispatches fail closed.
   *
   * @param params - Verified person, DM chat ID, and target allowlist.
   * @returns Persisted binding record.
   */
  administrativeUpsertBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly allowedTargets: readonly string[]
  }): Promise<PrivateDmBindingRecord> {
    return this.enqueue(async () => {
      if (
        this.expectedNamespace !== undefined
        && (params.person.appId !== this.expectedNamespace.appId
          || params.person.tenantId !== this.expectedNamespace.tenantId)
      ) {
        throw new Error('Private DM binding namespace does not match configured tenant/app')
      }
      if (this.isObservedGroupChat(params.dmChatId)) {
        throw new Error(`Private DM binding dmChatId '${params.dmChatId}' refers to a group chat`)
      }
      const key = encodePrivateDmBindingKey(params.person)
      const targets = [...new Set(params.allowedTargets)]
      if (targets.length === 0) throw new Error('Private DM binding requires at least one allowed target')
      const stamp = this.now()
      const existing = this.bindings.get(key)
      const record: PrivateDmBindingRecord = {
        bindingKey: key,
        provider: 'feishu',
        appId: params.person.appId,
        tenantId: params.person.tenantId,
        personKey: personKey(params.person),
        dmChatId: params.dmChatId,
        allowedTargets: targets,
        revision: existing ? existing.revision + 1 : 1,
        status: 'active',
        updatedAt: stamp,
      }
      await this.bindings.put(key, record)
      return record
    })
  }

  /**
   * Atomically activate or extend a verified private DM binding for self-service pairing or
   * owner-approved access. Never reactivates a durably `revoked` row, and never overwrites an
   * `active` row bound to a different DM chat.
   *
   * @param params - Verified person, DM chat ID, target allowlist, and optional enrollment claim ID.
   * @returns Atomic outcome (`activated`, `revoked`, or `conflict`) with the authoritative row.
   */
  activateSelfServiceBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly allowedTargets: readonly string[]
    readonly claimId?: string | undefined
  }): Promise<SelfServiceBindingActivationResult> {
    return this.enqueue(async () => {
      if (
        this.expectedNamespace !== undefined
        && (params.person.appId !== this.expectedNamespace.appId
          || params.person.tenantId !== this.expectedNamespace.tenantId)
      ) {
        throw new Error('Private DM binding namespace does not match configured tenant/app')
      }
      if (this.isObservedGroupChat(params.dmChatId)) {
        throw new Error(`Private DM binding dmChatId '${params.dmChatId}' refers to a group chat`)
      }
      const key = encodePrivateDmBindingKey(params.person)
      const existing = this.bindings.get(key)
      if (existing?.status === 'revoked') {
        return { outcome: 'revoked', binding: existing }
      }
      if (existing?.status === 'active' && existing.dmChatId !== params.dmChatId) {
        return { outcome: 'conflict', binding: existing }
      }
      const targets = [...new Set([...(existing?.allowedTargets ?? []), ...params.allowedTargets])]
      if (targets.length === 0) throw new Error('Private DM binding requires at least one allowed target')
      if (
        existing?.status === 'active'
        && existing.dmChatId === params.dmChatId
        && sameStringSet(existing.allowedTargets, targets)
      ) {
        return { outcome: 'activated', binding: existing }
      }
      const stamp = this.now()
      const preservedClaim = existing !== undefined ? existing.enrollmentClaimId : params.claimId
      const record: PrivateDmBindingRecord = {
        bindingKey: key,
        provider: 'feishu',
        appId: params.person.appId,
        tenantId: params.person.tenantId,
        personKey: personKey(params.person),
        dmChatId: params.dmChatId,
        allowedTargets: targets,
        revision: existing ? existing.revision + 1 : 1,
        status: 'active',
        ...(preservedClaim !== undefined ? { enrollmentClaimId: preservedClaim } : {}),
        updatedAt: stamp,
      }
      await this.bindings.put(key, record)
      return { outcome: 'activated', binding: record }
    })
  }

  /**
   * Compensate a first-DM self-service enrollment binding owned strictly by `enrollmentClaimId`.
   *
   * @param params - Verified person, expected DM chat ID, and matching enrollment claim ID.
   * @returns True if the claimed binding was deleted.
   */
  deleteClaimedBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly enrollmentClaimId: string
  }): Promise<boolean> {
    return this.enqueue(async () => {
      if (
        this.expectedNamespace !== undefined
        && (params.person.appId !== this.expectedNamespace.appId
          || params.person.tenantId !== this.expectedNamespace.tenantId)
      ) {
        return false
      }
      const key = encodePrivateDmBindingKey(params.person)
      const existing = this.bindings.get(key)
      if (
        !existing
        || existing.status !== 'active'
        || existing.dmChatId !== params.dmChatId
        || existing.enrollmentClaimId !== params.enrollmentClaimId
      ) {
        return false
      }
      await this.bindings.delete(key)
      return true
    })
  }

  /**
   * Durably revoke a verified person's private DM binding and bump its monotonic revision.
   *
   * @param person - Verified Feishu person whose DM binding is revoked.
   * @returns Updated revoked binding record, or undefined if absent or already revoked.
   */
  revokeBinding(person: VerifiedPerson): Promise<PrivateDmBindingRecord | undefined> {
    return this.enqueue(async () => {
      const key = encodePrivateDmBindingKey(person)
      const existing = this.bindings.get(key)
      if (!existing || existing.status === 'revoked') return undefined
      const revoked: PrivateDmBindingRecord = {
        ...existing,
        status: 'revoked',
        revision: existing.revision + 1,
        updatedAt: this.now(),
      }
      await this.bindings.put(key, revoked)
      return revoked
    })
  }

  /**
   * Look up the authoritative private DM binding record for a verified person.
   *
   * @param person - Verified person identity.
   * @returns Binding record (active or revoked), or undefined if unpaired.
   */
  getBinding(person: VerifiedPerson): PrivateDmBindingRecord | undefined {
    return this.bindings.get(encodePrivateDmBindingKey(person))
  }

  /**
   * Look up the authoritative private DM binding record by canonical `personKey` within the expected namespace.
   *
   * @param canonicalPersonKey - Canonical person key from `personKey(...)`.
   * @returns Binding record (active or revoked), or undefined if unpaired or namespace is unbound.
   */
  getBindingByPersonKey(canonicalPersonKey: string): PrivateDmBindingRecord | undefined {
    if (this.expectedNamespace === undefined) return undefined
    const key = JSON.stringify([
      this.expectedNamespace.provider,
      this.expectedNamespace.appId,
      this.expectedNamespace.tenantId,
      canonicalPersonKey,
    ])
    return this.bindings.get(key)
  }

  /**
   * Look up the currently active verified private DM chat ID for a person in this namespace.
   *
   * @param person - Verified person identity.
   * @returns Active DM chat ID, or undefined when unpaired, revoked, or mismatched namespace.
   */
  activeDmChatFor(person: VerifiedPerson): string | undefined {
    if (
      this.expectedNamespace !== undefined
      && (person.appId !== this.expectedNamespace.appId
        || person.tenantId !== this.expectedNamespace.tenantId)
    ) {
      return undefined
    }
    const record = this.bindings.get(encodePrivateDmBindingKey(person))
    if (!record || record.status !== 'active') return undefined
    return record.dmChatId
  }

  /**
   * Snapshot all authoritative durable private DM bindings.
   *
   * @returns Stored binding records.
   */
  listBindings(): readonly PrivateDmBindingRecord[] {
    return Array.from(this.bindings.entries(), ([, record]) => record)
  }
}

/**
 * Durable task reservation keyed by the canonical delivery.
 * The task id and execution session id are written together before any agent session exists.
 * @module @deepseek-ai/dsh-experimental-im-feishu/task-authority
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { authorizePrivateTask, parseVerifiedPerson, personKey, TaskAdmissionError, type BoundAssistantRoute, type VerifiedPerson } from './person-identity.ts'
import { ProjectPublisher, ProjectPublishError, canonicalDraft, confineTaskPath, readSnapshotManifest, type ProjectShare, type PublishedVersion } from './project-publication.ts'

/** Task states. Uncertain means the outcome cannot be established. Interrupted means the task stopped. */
export const taskStates = ['reserved', 'provisioned', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted', 'uncertain'] as const
/** Result-send states. Unknown is not retried. */
export const sendStates = ['none', 'pending', 'sent', 'unknown', 'suppressed'] as const

const taskRecordSchema = z.object({
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  assistantId: z.string().min(1),
  personKey: z.string().min(1),
  projectCode: z.string().min(1),
  audienceChatId: z.string().min(1),
  snapshotVersion: z.string().min(1),
  snapshotPath: z.string().min(1),
  draftPath: z.string().min(1),
  prompt: z.string(),
  requestId: z.string().min(1),
  state: z.enum(taskStates),
  /** Retained so a version 1 row still parses. Send decisions use `deliverySends`. */
  sendStatus: z.enum(sendStates),
  sendReason: z.string().nullable(),
  /** One send record per delivery. A sent or lost result does not apply to another delivery. */
  deliverySends: z.record(z.string(), z.object({
    status: z.enum(sendStates),
    reason: z.string().nullable(),
  }).strict()).default({}),
  linkedDeliveryKeys: z.array(z.string().min(1)).default([]),
  /** Absent on an older row, which stays current. Revoked removes this task from recall without dropping the person's other tasks. */
  recallAccess: z.enum(['current', 'revoked']).default('current'),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict()

/** One reserved or recovered task. */
export type TaskRecord = z.infer<typeof taskRecordSchema>

const grantSchema = z.object({
  projectCode: z.string().min(1),
  owners: z.array(z.string().min(1)),
  readers: z.array(z.string().min(1)),
  /** Readers explicitly revoked by an owner; boot reconciliation preserves these until restored or removed from config. */
  revokedReaders: z.array(z.string().min(1)).default([]),
  /**
   * Maps dynamically enrolled reader personKey -> durable two-phase approval claim ID (requestId).
   * Atomically written with `readers` during two-phase pairing and cleared by any independent enrollment
   * or revocation so compensation only ever rolls back grants actually created by that claim.
   */
  readerEnrollmentClaims: z.record(z.string().min(1), z.string().min(1)).optional(),
}).strict()

/** Current owners and readers for one project. */
export type ProjectGrantRecord = z.infer<typeof grantSchema>

/** Optional Stage 3 boot reconciliation controls for `TaskAuthority.open`. */
export interface TaskAuthorityOpenOptions {
  /**
   * When true, reconcile configured project owners and readers into an existing durable grant row on boot.
   * Never drops the sole remaining owner and never silently re-enrolls an owner-revoked reader.
   */
  readonly reconcileConfiguredGrants?: boolean | undefined
  /**
   * Optional dynamic verified private DM lookup (used by opt-in group-to-DM routing so newly paired
   * participants resolve their active DM chat ID without mutating static config).
   */
  readonly resolveDynamicDmChat?: ((person: VerifiedPerson) => string | undefined) | undefined
}

const publicationSchema = z.object({
  deliveryKey: z.string().min(1),
  requestId: z.string().min(1),
  baseVersion: z.string().min(1).nullable(),
  version: z.string().min(1).nullable(),
  path: z.string().min(1).nullable(),
  status: z.enum(['publishing', 'committed', 'failed']),
}).strict()

type PublicationRecord = z.infer<typeof publicationSchema>
const importFileError = z.object({ code: z.enum(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'EIO', 'ENOSPC', 'EROFS', 'ESTALE']) })

/** Durable task and grant domain. Version 1 is independent of the tenant receipt domain. */
export const taskDomainSpec = defineDomain({
  name: 'im_tenant_task',
  version: 1,
  tables: {
    tasks: domainTable<string, TaskRecord>(taskRecordSchema),
    grants: domainTable<string, ProjectGrantRecord>(grantSchema),
    publications: domainTable<string, PublicationRecord>(publicationSchema),
  },
})

/** Explicit S2 operation. Natural-language routing is not interpreted here. */
export interface TaskCommand {
  readonly operation: 'new' | 'continue' | 'refresh' | 'send'
  readonly deliveryKey: string
  readonly requestId: string
  readonly prompt: string
  readonly person: unknown
  readonly assistantId: string
  readonly projectCode: string
  readonly audienceChatId: string
  readonly taskId?: string
  readonly confirmation?: 'pending' | 'confirmed' | 'lost'
  /** Optional immutable snapshot explicitly pinned by the active cloud deployment revision at admission time. */
  readonly pinnedSnapshot?: { readonly version: string; readonly path: string } | undefined
}

/** Result of an explicit operation that does not open a session. */
export type TaskCommandResult =
  | { readonly kind: 'reserved'; readonly task: TaskRecord; readonly created: boolean }
  | { readonly kind: 'refresh'; readonly version: PublishedVersion }
  | { readonly kind: 'refresh_failed' }
  | { readonly kind: 'send'; readonly status: TaskRecord['sendStatus'] | 'pending'; readonly replayed: boolean; readonly reason: string | null }

/**
 * Owns project grants, snapshot publication and delivery-keyed task reservations.
 */
export class TaskAuthority {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly tasks: KvTable<string, TaskRecord>
  private readonly grants: KvTable<string, ProjectGrantRecord>
  private readonly publications: KvTable<string, PublicationRecord>
  private readonly publisher: ProjectPublisher

  /** The one bound private assistant route. */
  readonly route: BoundAssistantRoute
  private readonly participantChats: ReadonlyMap<string, string>
  private readonly resolveDynamicDmChat: ((person: VerifiedPerson) => string | undefined) | undefined

  constructor(
    domain: Domain<typeof taskDomainSpec>,
    route: BoundAssistantRoute,
    private readonly share: ProjectShare,
    participantChats: readonly { readonly personKey: string; readonly chatId: string }[] = [],
    resolveDynamicDmChat?: (person: VerifiedPerson) => string | undefined,
  ) {
    this.route = route
    this.tasks = domain.table('tasks')
    this.grants = domain.table('grants')
    this.publications = domain.table('publications')
    this.publisher = new ProjectPublisher(share)
    this.participantChats = new Map(participantChats.map(entry => [entry.personKey, entry.chatId]))
    this.resolveDynamicDmChat = resolveDynamicDmChat
  }

  /**
   * Open the authority and store the administrator grant when it is absent.
   * When `options.reconcileConfiguredGrants` is true (Stage 3), reconciles newly configured or removed
   * readers against an existing durable grant row without touching SQLite internals, dropping the sole
   * owner, or silently re-enrolling a reader explicitly revoked by an owner.
   * @param domain - Open task domain.
   * @param route - Bound private route.
   * @param share - Project share. The route project and person must already be authorized.
   * @param participantChats - Optional Stage 3 verified participant DM bindings for multi-person assistant access.
   * @param options - Optional boot reconciliation controls; defaults keep Stage 1/2 seed-once semantics.
   * @returns The authority after the initial or reconciled grant is durable.
   */
  static async open(
    domain: Domain<typeof taskDomainSpec>,
    route: BoundAssistantRoute,
    share: ProjectShare,
    participantChats: readonly { readonly personKey: string; readonly chatId: string }[] = [],
    options: TaskAuthorityOpenOptions = {},
  ): Promise<TaskAuthority> {
    const authority = new TaskAuthority(domain, route, share, participantChats, options.resolveDynamicDmChat)
    // A killed refresh leaves the lock. This process holds the writer lease, so that holder is gone.
    await rm(join(share.publishRoot, '.refresh.lock'), { force: true })
    const configuredOwners = [...new Set(share.owners.map(personKey))]
    const configuredReaders = [...new Set(share.readers.map(personKey))].filter(key => !configuredOwners.includes(key))
    const existing = authority.grants.get(share.projectCode)
    if (existing === undefined) {
      if (!configuredOwners.includes(personKey(route.person)) && !configuredReaders.includes(personKey(route.person))) {
        throw new TaskAdmissionError('grant-mismatch', 'Bound person is not an owner or reader')
      }
      await authority.grants.put(share.projectCode, {
        projectCode: share.projectCode,
        owners: configuredOwners,
        readers: configuredReaders,
        revokedReaders: [],
      })
    } else if (options.reconcileConfiguredGrants === true) {
      if (configuredOwners.length === 0) {
        throw new TaskAdmissionError('sole-owner', 'Project configuration must declare at least one owner')
      }
      const nextOwners = existing.owners.length === 0 ? [] : configuredOwners
      const preservedRevocations = existing.revokedReaders.filter(key => configuredReaders.includes(key))
      const nextReaders = configuredReaders.filter(key => !nextOwners.includes(key) && !preservedRevocations.includes(key))
      const unchanged = nextOwners.length === existing.owners.length
        && nextOwners.every((key, idx) => existing.owners[idx] === key)
        && nextReaders.length === existing.readers.length
        && nextReaders.every((key, idx) => existing.readers[idx] === key)
        && preservedRevocations.length === existing.revokedReaders.length
        && preservedRevocations.every((key, idx) => existing.revokedReaders[idx] === key)
      if (!unchanged) {
        await authority.grants.put(share.projectCode, {
          projectCode: share.projectCode,
          owners: nextOwners,
          readers: nextReaders,
          revokedReaders: preservedRevocations,
        })
      }
    }
    return authority
  }

  /**
   * Resolve one refresh from its durable snapshot.
   * A row whose directory has no manifest is incomplete, and its version name is not returned.
   * @param deliveryKey - Refresh delivery.
   * @returns The committed version, an incomplete or failed refresh, or absence.
   */
  async readPublication(deliveryKey: string): Promise<
    | { readonly state: 'published'; readonly requestId: string; readonly version: string }
    | { readonly state: 'incomplete' }
    | { readonly state: 'failed' }
    | { readonly state: 'absent' }
  > {
    return this.enqueue(async () => {
      const record = this.publications.get(deliveryKey)
      if (!record) return { state: 'absent' }
      if (record.status === 'failed') return { state: 'failed' }
      if (record.version === null) return { state: 'incomplete' }
      const adopted = await this.publisher.adoptDurable(record.version)
      if (!adopted) return { state: 'incomplete' }
      if (record.status !== 'committed' || record.path !== adopted.path) {
        await this.publications.update(deliveryKey, current => ({
          ...current, status: 'committed', version: adopted.version, path: adopted.path,
        }))
      }
      return { state: 'published', requestId: record.requestId, version: adopted.version }
    })
  }

  /**
   * Whether this person may receive an owner-command reply.
   * @param person - Person already matched to the bound route.
   * @returns True only while that person remains an owner.
   */
  ownerMayReceive(person: VerifiedPerson): boolean {
    return this.currentGrant(person).role === 'owner'
  }

  /**
   * Current grant for the bound project.
   * @param person - Person already matched to the bound route.
   * @returns Owner, reader, or absent.
   */
  grantRole(person: VerifiedPerson): 'owner' | 'reader' | 'absent' {
    return this.currentGrant(person).role
  }

  /**
   * Grant for any person in this deployment's app and tenant.
   * Unlike `grantRole`, the person does not have to be the bound private operator.
   * @param person - Parsed or untrusted person. An unparsable value is absent.
   * @returns Owner, reader, or absent.
   */
  roleInProject(person: unknown): 'owner' | 'reader' | 'absent' {
    let parsed: VerifiedPerson
    try {
      parsed = parseVerifiedPerson(person)
    } catch (error) {
      if (error instanceof TaskAdmissionError) return 'absent'
      throw error
    }
    if (parsed.provider !== this.route.person.provider || parsed.appId !== this.route.person.appId
      || parsed.tenantId !== this.route.person.tenantId) return 'absent'
    const record = this.grants.get(this.share.projectCode)
    if (!record) return 'absent'
    const key = personKey(parsed)
    if (record.owners.includes(key)) return 'owner'
    if (record.readers.includes(key)) return 'reader'
    return 'absent'
  }

  /**
   * Latest committed snapshot a new team reservation may pin.
   * @returns Version and directory, or undefined when the project has not been published.
   */
  currentSnapshot(): Promise<{ readonly version: string; readonly path: string } | undefined> {
    return this.publisher.current()
  }

  /**
   * Current owner and reader keys for the bound project.
   * @returns Keys stored in the grant row. An absent row is empty.
   */
  grantKeys(): readonly string[] {
    const record = this.grants.get(this.share.projectCode)
    if (!record) return []
    return [...record.owners, ...record.readers]
  }

  /**
   * Read one task by the id stored with an accepted answer.
   * @param taskId - Task id.
   * @returns The row, or undefined when this runtime has no such task.
   */
  findTask(taskId: string): TaskRecord | undefined {
    for (const [, task] of this.tasks.entries()) if (task.taskId === taskId) return task
    return undefined
  }

  /**
   * Resolve the authorized private DM route for one verified person.
   * Matches the primary bound operator or, when Stage 3 participant DMs are configured,
   * an explicitly mapped participant in the same provider/app/tenant namespace.
   * @param person - Candidate verified person.
   * @returns Matching private assistant route, or undefined when unbound.
   */
  routeFor(person: VerifiedPerson): BoundAssistantRoute | undefined {
    const key = personKey(person)
    if (key === personKey(this.route.person)) return this.route
    if (
      person.provider !== this.route.person.provider
      || person.appId !== this.route.person.appId
      || person.tenantId !== this.route.person.tenantId
    ) {
      return undefined
    }
    const chatId = this.resolveDynamicDmChat?.(person) ?? this.participantChats.get(key)
    if (chatId === undefined) return undefined
    return {
      assistantId: this.route.assistantId,
      projectCode: this.route.projectCode,
      chatId,
      person,
    }
  }

  /**
   * Tasks this person can see for the bound assistant, project, and private chat.
   * @param person - Verified person.
   * @returns Newest matching tasks that were not cancelled or failed.
   */
  listForRoute(person: VerifiedPerson): readonly TaskRecord[] {
    const matched = this.routeFor(person)
    if (!matched) return []
    const key = personKey(person)
    return [...this.tasks.entries()].map(([, task]) => task).filter(task => task.personKey === key
      && task.assistantId === matched.assistantId
      && task.projectCode === matched.projectCode
      && task.audienceChatId === matched.chatId
      && task.state !== 'cancelled'
      && task.state !== 'failed').sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  /**
   * Remove one target member's project grant (`owners` and `readers`) on behalf of a verified current owner.
   * Refuses revoking the sole remaining project owner. Records reader revocations in `revokedReaders` so
   * Stage 3 boot reconciliation does not silently restore an owner-revoked member across restarts, while
   * keeping all retained task and conversation sessions intact for read-time checks and optional restoration.
   * @param actor - Verified current project owner executing the revocation.
   * @param targetPersonKey - Canonical personKey of the member to revoke.
   * @returns True when the member held a grant and was removed; false when already absent.
   */
  revokeMemberKey(actor: VerifiedPerson, targetPersonKey: string): Promise<boolean> {
    return this.enqueue(async () => {
      const parsedActor = parseVerifiedPerson(actor)
      if (parsedActor.appId !== this.route.person.appId || parsedActor.tenantId !== this.route.person.tenantId) {
        throw new TaskAdmissionError('revoked', 'Only a current project owner can revoke')
      }
      const actorKey = personKey(parsedActor)
      const existing = this.grants.get(this.share.projectCode)
      if (!existing || !existing.owners.includes(actorKey)) {
        throw new TaskAdmissionError('revoked', 'Only a current project owner can revoke')
      }
      let removed = false
      await this.grants.update(this.share.projectCode, (current) => {
        if (!current.owners.includes(actorKey)) {
          throw new TaskAdmissionError('revoked', 'Only a current project owner can revoke')
        }
        if (current.owners.includes(targetPersonKey) && current.owners.length <= 1) {
          throw new TaskAdmissionError('sole-owner', 'Cannot revoke the sole project owner')
        }
        const wasOwner = current.owners.includes(targetPersonKey)
        const wasReader = current.readers.includes(targetPersonKey)
        if (!wasOwner && !wasReader) {
          removed = false
          return current
        }
        removed = true
        const { readerEnrollmentClaims: existingClaims, ...base } = current
        const nextClaims = existingClaims === undefined
          ? undefined
          : Object.fromEntries(Object.entries(existingClaims).filter(([k]) => k !== targetPersonKey))
        return {
          ...base,
          owners: current.owners.filter(item => item !== targetPersonKey),
          readers: current.readers.filter(item => item !== targetPersonKey),
          revokedReaders: wasReader && !current.revokedReaders.includes(targetPersonKey)
            ? [...current.revokedReaders, targetPersonKey]
            : current.revokedReaders,
          ...(nextClaims !== undefined && Object.keys(nextClaims).length > 0 ? { readerEnrollmentClaims: nextClaims } : {}),
        }
      })
      return removed
    })
  }

  /**
   * Enroll a new reader or restore a previously revoked reader on behalf of a verified current owner.
   * Serialized on the authority queue and re-validates live owner authority and reader state inside
   * the `grants.update` mutator so a concurrently committed independent grant can never be stolen by
   * a queued pairing claim. When `options.claimId` is supplied (two-phase pairing), atomically stamps
   * that claim ONLY when newly adding/restoring the reader; when omitted (independent owner enrollment),
   * clears any prior claim even if the person is already a reader.
   *
   * @param actor - Verified current project owner executing the enrollment or restoration.
   * @param target - Verified person belonging to this deployment's provider, app, and tenant.
   * @param options - Optional durable enrollment claim ID for two-phase pairing compensation.
   * @returns Whether the grant changed, whether a prior revocation tombstone was cleared, and canonical personKey.
   */
  enrollReader(
    actor: VerifiedPerson,
    target: VerifiedPerson,
    options?: { readonly claimId?: string | undefined },
  ): Promise<{
    readonly changed: boolean
    readonly restored: boolean
    readonly personKey: string
  }> {
    return this.enqueue(async () => {
      const parsedActor = parseVerifiedPerson(actor)
      const parsed = parseVerifiedPerson(target)
      if (parsed.appId !== this.route.person.appId || parsed.tenantId !== this.route.person.tenantId) {
        throw new TaskAdmissionError('grant-mismatch', 'Participant identity does not match deployment app and tenant')
      }
      if (parsedActor.appId !== this.route.person.appId || parsedActor.tenantId !== this.route.person.tenantId) {
        throw new TaskAdmissionError('revoked', 'Only a current project owner can enroll participants')
      }
      const actorKey = personKey(parsedActor)
      const existing = this.grants.get(this.share.projectCode)
      if (!existing) {
        throw new TaskAdmissionError('revoked', 'Project grant record is absent')
      }
      if (!existing.owners.includes(actorKey)) {
        throw new TaskAdmissionError('revoked', 'Only a current project owner can enroll participants')
      }
      const key = personKey(parsed)
      const claimId = options?.claimId
      let result: { readonly changed: boolean; readonly restored: boolean; readonly personKey: string } = {
        changed: false,
        restored: false,
        personKey: key,
      }
      await this.grants.update(this.share.projectCode, (current) => {
        if (!current.owners.includes(actorKey)) {
          throw new TaskAdmissionError('revoked', 'Only a current project owner can enroll participants')
        }
        if (current.owners.includes(key)) {
          result = { changed: false, restored: false, personKey: key }
          return current
        }
        const restored = current.revokedReaders.includes(key)
        const alreadyReader = current.readers.includes(key)
        const { readerEnrollmentClaims: existingClaims, ...base } = current
        if (alreadyReader && !restored) {
          result = { changed: false, restored: false, personKey: key }
          // Independent owner enrollment (no claimId) affirms ownership and clears any pending pairing claim.
          // A pairing claim (claimId !== undefined) MUST NEVER steal ownership of an already-active reader!
          if (claimId === undefined && existingClaims?.[key] !== undefined) {
            const remaining = Object.fromEntries(
              Object.entries(existingClaims).filter(([k]) => k !== key),
            )
            return Object.keys(remaining).length > 0 ? { ...base, readerEnrollmentClaims: remaining } : base
          }
          return current
        }
        const filteredClaims = Object.fromEntries(
          Object.entries(existingClaims ?? {}).filter(([k]) => k !== key),
        )
        const nextClaims: Record<string, string> = claimId !== undefined
          ? { ...filteredClaims, [key]: claimId }
          : filteredClaims
        result = { changed: true, restored, personKey: key }
        return {
          ...base,
          readers: current.readers.includes(key) ? current.readers : [...current.readers, key],
          revokedReaders: current.revokedReaders.filter(item => item !== key),
          ...(Object.keys(nextClaims).length > 0 ? { readerEnrollmentClaims: nextClaims } : {}),
        }
      })
      return result
    })
  }

  /**
   * Whether `target` currently has an owner-revoked reader tombstone in `projectCode`.
   * Used by two-phase approval snapshot/compensation so rolling back an interrupted enrollment
   * restores any pre-existing revocation tombstone instead of erasing it.
   *
   * @param projectCode - Project code whose durable grant row is inspected.
   * @param target - Verified person identity.
   * @returns True when `target` is listed in `revokedReaders` for `projectCode`.
   */
  hasRevokedReader(projectCode: string, target: VerifiedPerson): boolean {
    let parsed: VerifiedPerson
    try {
      parsed = parseVerifiedPerson(target)
    } catch (error) {
      if (error instanceof TaskAdmissionError) return false
      throw error
    }
    if (parsed.appId !== this.route.person.appId || parsed.tenantId !== this.route.person.tenantId) {
      return false
    }
    const existing = this.grants.get(projectCode)
    return existing !== undefined && existing.revokedReaders.includes(personKey(parsed))
  }

  /**
   * Compensate an unconfirmed reader enrollment owned by an interrupted two-phase access approval
   * that failed closed before reaching `approved`. Operates strictly on `projectCode` AND strictly
   * when `readerEnrollmentClaims[personKey] === options.claimId`, guaranteeing that independent
   * dynamic or configured enrollments for the same person are never removed.
   *
   * @param projectCode - Exact project code captured on the access request when approval started.
   * @param target - Verified requester identity whose unconfirmed grant should be rolled back.
   * @param options - Required durable claim ID matching the atomic grant write, plus optional tombstone flag.
   * @returns True when the matching claimed grant was rolled back; false when absent or independently owned.
   */
  rollbackEnrolledReader(
    projectCode: string,
    target: VerifiedPerson,
    options: { readonly claimId: string; readonly restoreRevokedTombstone?: boolean | undefined },
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const parsed = parseVerifiedPerson(target)
      if (parsed.appId !== this.route.person.appId || parsed.tenantId !== this.route.person.tenantId) {
        return false
      }
      const existing = this.grants.get(projectCode)
      if (!existing) return false
      const key = personKey(parsed)
      if (existing.owners.includes(key)) return false
      if (existing.readerEnrollmentClaims?.[key] !== options.claimId) {
        return false
      }
      const restoreTombstone = options.restoreRevokedTombstone === true
      const isStaticConfiguredReader = projectCode === this.share.projectCode
        && this.share.readers.some(reader => personKey(reader) === key)
      if (isStaticConfiguredReader && !restoreTombstone) return false
      await this.grants.update(projectCode, (current) => {
        if (current.readerEnrollmentClaims?.[key] !== options.claimId) return current
        const { readerEnrollmentClaims: existingClaims, ...base } = current
        const nextClaims = Object.fromEntries(
          Object.entries(existingClaims ?? {}).filter(([k]) => k !== key),
        )
        return {
          ...base,
          readers: current.readers.filter(item => item !== key),
          revokedReaders: restoreTombstone && !current.revokedReaders.includes(key)
            ? [...current.revokedReaders, key]
            : current.revokedReaders,
          ...(Object.keys(nextClaims).length > 0 ? { readerEnrollmentClaims: nextClaims } : {}),
        }
      })
      return true
    })
  }

  /**
   * Read the immutable bound assistant route owned by this authority.
   * @returns Configured private assistant route.
   */
  boundRoute(): BoundAssistantRoute {
    return this.route
  }

  /**
   * List canonical `personKey` values for all currently authorized project owners.
   * @returns Copy of the current durable owner keys.
   */
  ownerPersonKeys(): readonly string[] {
    const existing = this.grants.get(this.share.projectCode)
    return existing ? [...existing.owners] : []
  }

  /**
   * Inspect current durable owners, active readers, and owner-revoked readers for a verified owner.
   * @param actor - Verified current project owner.
   * @returns Copy of the current durable grant sets.
   */
  currentGrantSnapshot(actor: VerifiedPerson): {
    readonly owners: readonly string[]
    readonly readers: readonly string[]
    readonly revokedReaders: readonly string[]
  } {
    if (this.roleInProject(actor) !== 'owner') {
      throw new TaskAdmissionError('revoked', 'Only a current project owner can inspect project grants')
    }
    const existing = this.grants.get(this.share.projectCode)
    if (!existing) return { owners: [], readers: [], revokedReaders: [] }
    return {
      owners: [...existing.owners],
      readers: [...existing.readers],
      revokedReaders: [...existing.revokedReaders],
    }
  }

  /**
   * Remove a current owner from the grant. A reader or a person who does not match the route is rejected.
   * Later resume and send observe the removal. This is not a chat operation.
   * @param person - Owner whose grant is withdrawn.
   * @returns Resolution after the grant write.
   */
  async revoke(person: VerifiedPerson): Promise<void> {
    const grant = this.currentGrant(person)
    authorizePrivateTask({
      person, assistantId: this.route.assistantId, projectCode: this.route.projectCode,
      audienceChatId: this.route.chatId, route: this.route, grant: grant.role === 'absent' ? 'owner' : grant.role,
    })
    if (grant.role !== 'owner') throw new TaskAdmissionError('revoked', 'Only a current project owner can revoke')
    const key = personKey(person)
    await this.grants.update(this.share.projectCode, current => ({
      ...current,
      owners: current.owners.filter(item => item !== key),
      readers: current.readers.filter(item => item !== key),
    }))
  }

  /**
   * Run one explicit operation. `new` reserves ids before the caller creates a session.
   * @param command - Validated operation. The person is checked again on every call.
   * @returns The reservation, published version, or send decision.
   */
  async execute(command: TaskCommand): Promise<TaskCommandResult> {
    const activeRoute = this.resolveRouteFor(command.person)
    const grant = this.currentGrant(command.person)
    if (command.operation === 'send' && grant.role === 'absent') {
      // A mismatched person still rejects. A matching person with no current grant is recorded, not retried.
      authorizePrivateTask({ ...command, route: activeRoute, grant: 'owner' })
      return { kind: 'send', ...(await this.concludeSend(command)) }
    }
    const person = authorizePrivateTask({ ...command, route: activeRoute, grant: grant.role })
    if (command.operation === 'refresh') {
      if (grant.role !== 'owner') throw new TaskAdmissionError('revoked', 'Only a current project owner can refresh')
      const version = await this.publish(command, person, grant.record.owners)
      return version ? { kind: 'refresh', version } : { kind: 'refresh_failed' }
    }
    if (command.operation === 'send') return { kind: 'send', ...(await this.concludeSend(command)) }
    return { kind: 'reserved', ...(await this.reserve(command, person)) }
  }

  /**
   * Create the agent session only after the reservation is durable, then mark it provisioned.
   * A retry of a reserved delivery reuses the same ids. An already provisioned delivery does not create another session.
   * @param command - New or continue operation.
   * @param create - Session creation. It must use `reserved.sessionId`.
   * @returns The durable task after provisioning, or the existing task when it was already provisioned.
   */
  async provision(command: TaskCommand, create: (reserved: TaskRecord) => Promise<void>): Promise<TaskRecord> {
    const result = await this.execute(command)
    if (result.kind !== 'reserved') throw new TaskAdmissionError('insufficient-identity', 'Operation does not reserve a task')
    return this.enqueue(async () => {
      const current = this.tasks.get(result.task.deliveryKey) ?? result.task
      const duplicate = command.operation === 'new' && current.state !== 'reserved'
      if (duplicate) return current
      await mkdir(current.draftPath, { recursive: true, mode: 0o700 })
      await create(current)
      if (current.state !== 'reserved') return current
      return this.update(current.deliveryKey, record => ({ ...record, state: 'provisioned', updatedAt: new Date().toISOString() }))
    })
  }

  /**
   * Find the task pinned to an execution session.
   * @param sessionId - Agent session id.
   * @returns The task, or undefined when the session is not a reserved execution.
   */
  taskForSession(sessionId: string): TaskRecord | undefined {
    for (const [, task] of this.tasks.entries()) if (task.sessionId === sessionId) return task
    return undefined
  }

  /**
   * Read one delivery reservation.
   * @param deliveryKey - Canonical delivery identity.
   * @returns The task, or undefined when this delivery has not reserved one.
   */
  get(deliveryKey: string): TaskRecord | undefined {
    const direct = this.tasks.get(deliveryKey)
    if (direct) return direct
    for (const [, task] of this.tasks.entries()) {
      if (task.linkedDeliveryKeys.includes(deliveryKey)) return task
    }
    return undefined
  }

  /**
   * Whether the task's person still holds a current owner or reader grant.
   * @param task - Reserved task.
   * @returns False when the grant is missing or the person was removed.
   */
  accessAllowed(task: TaskRecord): boolean {
    const grant = this.grants.get(task.projectCode)
    if (!grant) return false
    return grant.owners.includes(task.personKey) || grant.readers.includes(task.personKey)
  }

  /**
   * Logged model input for this task: the caller prompt, its pinned snapshot and that snapshot's guidelines.
   * The text is the user message. It does not include another task's draft.
   * @param task - Task whose pin is already durable.
   * @param prompt - Original operation text.
   * @returns The user message body.
   */
  async modelInput(task: TaskRecord, prompt: string): Promise<string> {
    const manifest = await readSnapshotManifest(task.snapshotPath)
    const guidelinesFile = manifest?.guidelines ?? this.share.guidelinesFile
    const guidelinesPath = await confineTaskPath(
      { snapshotPath: task.snapshotPath, draftPath: task.draftPath },
      join(task.snapshotPath, guidelinesFile),
      'read',
    )
    const guidelines = await readFile(guidelinesPath, 'utf8')
    return `${prompt}\n\nProject snapshot ${task.snapshotVersion}\nSnapshot root: ${task.snapshotPath}\nPrivate draft: ${task.draftPath}\ntask-${task.taskId}\n${guidelines}`
  }

  /**
   * Copy a terminal receipt outcome onto the task. The receipt is the only source of that outcome.
   * @param sessionId - Execution session.
   * @param outcome - Terminal receipt status.
   * @returns Resolution after the task row matches the receipt, or immediately when no task is bound.
   */
  async mirrorReceiptOutcome(sessionId: string, outcome: 'completed' | 'failed' | 'cancelled'): Promise<void> {
    const task = this.taskForSession(sessionId)
    if (!task || task.state === outcome) return
    if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled') return
    // A waiting checklist is not finished. Only an explicit resume or a non-waiting receipt may leave that state.
    if (task.state === 'waiting' && outcome === 'completed') return
    await this.update(task.deliveryKey, current => ({ ...current, state: outcome, updatedAt: new Date().toISOString() }))
  }

  /**
   * Record that the checklist is waiting for its authorized answer.
   * A terminal task is left unchanged.
   * @param sessionId - Execution session that asked the question.
   * @returns Resolution after the row is waiting, or immediately when no task is bound.
   */
  async markWaiting(sessionId: string): Promise<void> {
    const task = this.taskForSession(sessionId)
    if (!task || task.state === 'waiting') return
    if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled') return
    await this.update(task.deliveryKey, current => ({ ...current, state: 'waiting', updatedAt: new Date().toISOString() }))
  }

  /**
   * Reopen a waiting checklist after its authorized answer is linked.
   * @param taskId - Checklist the answer resumes.
   * @returns Resolution after the row is running, or immediately when it is not waiting.
   */
  async resumeWaiting(taskId: string): Promise<void> {
    const task = this.findTask(taskId)
    if (!task || task.state !== 'waiting') return
    await this.update(task.deliveryKey, current => ({ ...current, state: 'running', updatedAt: new Date().toISOString() }))
  }

  private resolveRouteFor(person: unknown): BoundAssistantRoute {
    let parsed: VerifiedPerson
    try {
      parsed = parseVerifiedPerson(person)
    } catch (_error) {
      return this.route
    }
    return this.routeFor(parsed) ?? this.route
  }

  private currentGrant(person: unknown): { role: 'owner' | 'reader' | 'absent'; record: ProjectGrantRecord } {
    const record = this.grants.get(this.share.projectCode)
    if (!record) return { role: 'absent', record: { projectCode: this.share.projectCode, owners: [], readers: [], revokedReaders: [] } }
    const activeRoute = this.resolveRouteFor(person)
    let key: string
    try {
      key = personKey(authorizePrivateTask({
        person, assistantId: activeRoute.assistantId, projectCode: activeRoute.projectCode,
        audienceChatId: activeRoute.chatId, route: activeRoute, grant: 'owner',
      }))
    } catch (error) {
      if (error instanceof TaskAdmissionError && error.code !== 'revoked') throw error
      return { role: 'absent', record }
    }
    if (record.owners.includes(key)) return { role: 'owner', record }
    if (record.readers.includes(key)) return { role: 'reader', record }
    return { role: 'absent', record }
  }

  private async reserve(command: TaskCommand, person: VerifiedPerson): Promise<{ task: TaskRecord; created: boolean }> {
    return this.enqueue(async () => {
      if (command.operation === 'continue') {
        const task = this.taskById(command.taskId)
        if (task.personKey !== personKey(person)) throw new TaskAdmissionError('grant-mismatch', 'Task belongs to another person')
        if (task.deliveryKey === command.deliveryKey || task.linkedDeliveryKeys.includes(command.deliveryKey)) {
          return { task, created: false }
        }
        const linked = await this.update(task.deliveryKey, current => ({
          ...current,
          linkedDeliveryKeys: [...current.linkedDeliveryKeys, command.deliveryKey],
          updatedAt: new Date().toISOString(),
        }))
        return { task: linked, created: false }
      }
      const existing = this.tasks.get(command.deliveryKey)
      if (existing) {
        if (existing.requestId !== command.requestId || existing.personKey !== personKey(person)) {
          throw new TaskAdmissionError('grant-mismatch', 'Delivery is already reserved for another request')
        }
        return { task: existing, created: false }
      }
      const pinned = command.pinnedSnapshot ?? await this.publisher.current()
      if (!pinned) throw new TaskAdmissionError('no-snapshot', 'Project has no committed snapshot')
      const now = new Date().toISOString()
      const taskId = randomUUID()
      const record: TaskRecord = {
        deliveryKey: command.deliveryKey, taskId, sessionId: randomUUID(),
        assistantId: command.assistantId, personKey: personKey(person), projectCode: command.projectCode,
        audienceChatId: command.audienceChatId, snapshotVersion: pinned.version, snapshotPath: pinned.path,
        draftPath: join(this.share.publishRoot, 'drafts', taskId), prompt: command.prompt, requestId: command.requestId,
        state: 'reserved', sendStatus: 'none', sendReason: null, deliverySends: {}, linkedDeliveryKeys: [],
        recallAccess: 'current',
        createdAt: now, updatedAt: now,
      }
      await mkdir(record.draftPath, { recursive: true, mode: 0o700 })
      const draftPath = await canonicalDraft(this.share.publishRoot, record.draftPath)
      const stored = { ...record, draftPath }
      await this.tasks.put(command.deliveryKey, stored)
      return { task: this.tasks.get(command.deliveryKey) ?? stored, created: true }
    })
  }

  private taskById(taskId: string | undefined): TaskRecord {
    if (!taskId) throw new TaskAdmissionError('insufficient-identity', 'Continuation requires a task id')
    for (const [, task] of this.tasks.entries()) if (task.taskId === taskId) return task
    throw new TaskAdmissionError('grant-mismatch', 'Task is not reserved')
  }

  private async concludeSend(command: TaskCommand): Promise<{ status: TaskRecord['sendStatus'] | 'pending'; replayed: boolean; reason: string | null }> {
    const task = this.taskById(command.taskId)
    const activeRoute = this.resolveRouteFor(command.person)
    const person = authorizePrivateTask({
      person: command.person, assistantId: command.assistantId, projectCode: command.projectCode,
      audienceChatId: command.audienceChatId, route: activeRoute, grant: 'owner',
    })
    if (personKey(person) !== task.personKey) throw new TaskAdmissionError('grant-mismatch', 'Person does not match the reserved task')
    if (command.audienceChatId !== task.audienceChatId) throw new TaskAdmissionError('audience-mismatch', 'Audience does not match the reserved task')
    const key = command.deliveryKey
    const existing = task.deliverySends[key]
    if (existing?.status === 'unknown' || existing?.status === 'sent' || existing?.status === 'suppressed') {
      return { status: existing.status, replayed: false, reason: existing.reason }
    }
    const grant = this.currentGrant(command.person)
    if (grant.role === 'absent') return this.writeSend(task.deliveryKey, key, 'suppressed', 'grant revoked')
    if (command.confirmation === 'pending' || command.confirmation === undefined) return { status: 'pending', replayed: false, reason: null }
    if (command.confirmation === 'lost') return this.writeSend(task.deliveryKey, key, 'unknown', 'send confirmation lost')
    return this.writeSend(task.deliveryKey, key, 'sent', null)
  }

  private async writeSend(
    taskKey: string, deliveryKey: string, status: TaskRecord['sendStatus'], reason: string | null,
  ): Promise<{ status: TaskRecord['sendStatus']; replayed: boolean; reason: string | null }> {
    const updated = await this.update(taskKey, current => ({
      ...current,
      deliverySends: { ...current.deliverySends, [deliveryKey]: { status, reason } },
      updatedAt: new Date().toISOString(),
    }))
    const stored = updated.deliverySends[deliveryKey]
    return { status: stored?.status ?? status, replayed: false, reason: stored?.reason ?? reason }
  }

  private async publish(command: TaskCommand, person: VerifiedPerson, owners: readonly string[]): Promise<PublishedVersion | undefined> {
    return this.enqueue(async () => {
      const existing = this.publications.get(command.deliveryKey)
      if (existing && existing.requestId !== command.requestId) {
        throw new TaskAdmissionError('grant-mismatch', 'Delivery is already reserved for another request')
      }
      if (existing?.status === 'failed') return undefined
      if (existing?.status === 'committed' && existing.version !== null && existing.path !== null
        && await this.publisher.hasDurableVersion(existing.version)) {
        return { version: existing.version, path: existing.path }
      }
      for (const [key, record] of this.publications.entries()) {
        if (key === command.deliveryKey || record.status !== 'publishing' || record.version === null) continue
        await this.completePublication(key, record.version, person, owners)
      }
      const current = this.publications.get(command.deliveryKey)
      const version = current?.version ?? this.nextPublication(await this.publisher.current().then(item => item?.version ?? null))
      if (current === undefined) {
        await this.publications.put(command.deliveryKey, {
          deliveryKey: command.deliveryKey, requestId: command.requestId,
          baseVersion: (await this.publisher.current())?.version ?? null,
          version, path: null, status: 'publishing',
        })
      }
      try {
        return await this.completePublication(command.deliveryKey, version, person, owners)
      } catch (error) {
        if (!await this.publisher.hasDurableVersion(version)) await this.publications.delete(command.deliveryKey)
        throw error
      }
    })
  }

  private nextPublication(base: string | null): string {
    let number = base === null ? 1 : Number(base.slice(1)) + 1
    for (const [, record] of this.publications.entries()) {
      if (record.status !== 'publishing' || record.version === null) continue
      const value = Number(record.version.slice(1))
      if (value >= number) number = value + 1
    }
    return `v${number}`
  }

  private async completePublication(
    key: string, version: string, person: VerifiedPerson, owners: readonly string[],
  ): Promise<PublishedVersion | undefined> {
    let published: PublishedVersion
    try {
      published = await this.publisher.ensureVersion(person, owners, version)
    } catch (error) {
      const importFailed = error instanceof ProjectPublishError ? !error.busy : importFileError.safeParse(error).success
      if (!importFailed) throw error
      if (await this.publisher.hasDurableVersion(version)) throw error
      await this.publications.update(key, current => ({ ...current, status: 'failed', version: null, path: null }))
      return undefined
    }
    await this.publications.update(key, current => ({
      ...current, status: 'committed', version: published.version, path: published.path,
    }))
    return published
  }

  private update(deliveryKey: string, change: (current: TaskRecord) => TaskRecord): Promise<TaskRecord> {
    return this.tasks.update(deliveryKey, change)
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => job(), () => job())
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }
}

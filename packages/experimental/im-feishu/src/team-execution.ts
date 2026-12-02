/**
 * Durable reservation for one allowlisted standing roster.
 * The task, workspace, snapshot, Lead session, and seat routes are stored before any session is created.
 * @module @deepseek-ai/dsh-experimental-im-feishu/team-execution
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { personKey, TaskAdmissionError, type VerifiedPerson } from './person-identity.ts'
import {
  assessGroupAudience,
  composeGroupAudience,
  type GroupAudienceSnapshot,
  type GroupMembershipObservation,
} from './group-audience.ts'
import {
  canonicalDraft,
  confineTaskPath,
  readSnapshotManifest,
  type ProjectShare,
} from './project-publication.ts'
import { taskTitle, type RouteRosterDescriptor } from './conversation-route.ts'
import {
  SUPPORTED_STANDING_TEAM_IDS,
  defaultStandingTeamNames,
  standingTeamSeats,
  validateSeatRoutesForTeam,
  type SupportedStandingTeamId,
} from './dispatch-target.ts'

/** Seat names of the legacy `document` (文书组) roster. */
export const DOCUMENT_SEATS = ['archivist', 'drafter', 'metric-checker', 'reviewer'] as const
/** One `document` roster seat name. */
export type DocumentSeat = typeof DOCUMENT_SEATS[number]
/** One seat name on any supported standing-team roster. */
export type StandingTeamSeat = string

const PAIRING_TTL_MS = 600_000
const MAX_PENDING_PAIRINGS = 64

const seatRouteSchema = z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict()
const seatRoutesSchema = z.record(z.string().min(1), seatRouteSchema)
const seatSessionId = z.string().min(1)
const seatSessionsSchema = z.record(z.string().min(1), seatSessionId.optional())
const sendStatusSchema = z.enum(['none', 'pending', 'sent', 'unknown', 'suppressed'])
const deliverySendSchema = z.object({
  status: sendStatusSchema,
  reason: z.string().nullable(),
  messageId: z.string().min(1).nullable().optional(),
}).strict()

const teamTaskSchema = z.object({
  taskId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  requestId: z.string().min(1),
  personKey: z.string().min(1),
  projectCode: z.string().min(1),
  /** Standing-team roster ID; omitted on legacy persisted records (treated as `'document'`). */
  teamId: z.enum(SUPPORTED_STANDING_TEAM_IDS).optional(),
  audience: z.enum(['group', 'private']),
  audienceChatId: z.string().min(1),
  workspaceId: z.string().min(1),
  snapshotVersion: z.string().min(1),
  snapshotPath: z.string().min(1),
  draftPath: z.string().min(1),
  prompt: z.string(),
  leadSessionId: z.string().uuid(),
  leadRoute: seatRouteSchema,
  seatRoutes: seatRoutesSchema,
  seatSessions: seatSessionsSchema,
  provisionStep: z.enum(['reserved', 'lead', 'ready']),
  queue: z.enum(['queued', 'running', 'done']),
  state: z.enum(['reserved', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted', 'uncertain']),
  resultText: z.string().nullable(),
  resultDeliveryKey: z.string().min(1).nullable().default(null),
  sendStatus: sendStatusSchema,
  sendReason: z.string().nullable(),
  deliverySends: z.record(z.string(), deliverySendSchema).default({}),
  linkedDeliveryKeys: z.array(z.string().min(1)).default([]),
  linkedRequests: z.record(z.string(), z.string().min(1)).default({}),
  readableSnapshotFiles: z.array(z.string().min(1)).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict().superRefine((task, ctx) => {
  const effectiveTeamId: SupportedStandingTeamId = task.teamId ?? 'document'
  const routeCheck = validateSeatRoutesForTeam(effectiveTeamId, task.seatRoutes)
  if (!routeCheck.ok) {
    ctx.addIssue({ code: 'custom', path: ['seatRoutes'], message: routeCheck.reason })
  }
  const allowedSeats = new Set(standingTeamSeats(effectiveTeamId))
  for (const seatName of Object.keys(task.seatSessions)) {
    if (!allowedSeats.has(seatName)) {
      ctx.addIssue({
        code: 'custom',
        path: ['seatSessions', seatName],
        message: `Seat session '${seatName}' is not a valid seat for standing team '${effectiveTeamId}'`,
      })
    }
  }
})

/** One reserved team task. Seat session ids stay absent until that seat exists. */
export type TeamTaskRecord = z.infer<typeof teamTaskSchema>

const pairingSchema = z.object({
  connectionId: z.string().uuid(),
  codeHash: z.string().min(1),
  tokenHash: z.string().min(1).optional(),
  expiresAt: z.string().min(1),
  personKey: z.string().min(1).nullable(),
  confirmedAt: z.string().nullable(),
}).strict()

/** Team task domain. Version 1 is independent of the private task domain. */
export const teamDomainSpec = defineDomain({
  name: 'im_team_execution',
  version: 1,
  tables: {
    tasks: domainTable<string, TeamTaskRecord>(teamTaskSchema),
    pairings: domainTable<string, z.infer<typeof pairingSchema>>(pairingSchema),
  },
})

/** Canonical seat routes and the one workspace this standing roster may provision. */
export interface TeamRosterConfig {
  /** Standing-team roster ID; defaults to `'document'` for legacy configurations. */
  readonly teamId?: SupportedStandingTeamId | undefined
  /** Optional custom display name authorized for routing. */
  readonly displayName?: string | undefined
  /** Optional extra routing aliases authorized for this roster. */
  readonly aliases?: readonly string[] | undefined
  readonly workspaceId: string
  readonly groupChatId: string
  readonly leadRoute: { readonly provider: string; readonly model: string }
  readonly seatRoutes: z.infer<typeof seatRoutesSchema>
  /** Private chat that may confirm a room code for the bound person. */
  readonly boundDm: { readonly personKey: string; readonly chatId: string }
  readonly participantChats: readonly { readonly personKey: string; readonly chatId: string }[]
  /** When `ingress`, group membership comes only from authenticated ingress observations, never a local file. */
  readonly audienceMode?: 'ingress' | 'file' | undefined
}

/** One read-only board task projected from the Lead's Team session log. */
export interface ParticipantBoardTask {
  readonly id: string
  readonly subject: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly ownerName?: string | undefined
}

/** One thin interaction edge projected from the Lead's Team session log (no message body). */
export interface ParticipantInteractionEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly kind: 'message' | 'task-dep'
}

/** Live or persisted Team projection supplied by `agentTeams.readPersistedTeamView`. */
export interface TeamRoomProjection {
  readonly members: readonly {
    readonly id: string
    readonly name: string
    readonly role: 'lead' | 'teammate'
    readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
    readonly description?: string | undefined
    readonly model?: string | undefined
    readonly result?: { readonly outcome: 'completed' | 'failed'; readonly summary?: string | undefined } | undefined
  }[]
  readonly tasks: readonly {
    readonly id: string
    readonly subject: string
    readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
    readonly ownerName?: string | undefined
  }[]
  readonly interactions: readonly ParticipantInteractionEdge[]
}

/** What the room may show. Draft paths and other people's prompts are not included. */
export interface ParticipantRoomView {
  readonly taskId: string
  readonly title: string
  readonly projectCode: string
  readonly snapshotVersion: string
  readonly state: TeamTaskRecord['state']
  readonly queue: TeamTaskRecord['queue']
  readonly sendStatus: TeamTaskRecord['sendStatus']
  readonly resultText: string | null
  readonly lead: {
    readonly sessionId: string
    readonly provider: string
    readonly model: string
    readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
  }
  readonly seats: readonly {
    readonly name: StandingTeamSeat
    readonly provider: string
    readonly model: string
    readonly sessionId: string | null
    readonly status: 'running' | 'inactive' | 'provisioning' | 'failed' | 'unprovisioned'
    readonly description?: string | undefined
    readonly result?: { readonly outcome: 'completed' | 'failed'; readonly summary?: string | undefined } | undefined
  }[]
  readonly boardTasks: readonly ParticipantBoardTask[]
  readonly interactions: readonly ParticipantInteractionEdge[]
}

interface ReserveInput {
  readonly deliveryKey: string
  readonly requestId: string
  readonly prompt: string
  readonly person: VerifiedPerson
  readonly audience: 'group' | 'private'
  readonly audienceChatId: string
  readonly taskId?: string
  readonly groupAudience?: GroupMembershipObservation | undefined
  /** Optional immutable snapshot explicitly pinned by the active cloud deployment revision. */
  readonly pinnedSnapshot?: { readonly version: string; readonly path: string } | undefined
  /** Optional Lead model route from the pinned cloud deployment revision. */
  readonly leadRouteOverride?: { readonly provider: string; readonly model: string } | undefined
  /** Optional per-seat model routes from the pinned cloud deployment revision. */
  readonly seatRoutesOverride?: Readonly<Record<string, { readonly provider: string; readonly model: string }>> | undefined
  /** Optional standing team ID from the pinned cloud deployment revision. */
  readonly teamIdOverride?: SupportedStandingTeamId | undefined
  /** Optional workspace ID from the pinned cloud deployment revision. */
  readonly workspaceIdOverride?: string | undefined
  /** Optional group-readable snapshot file list from the pinned cloud deployment revision. */
  readonly readableSnapshotFilesOverride?: readonly string[] | undefined
}

interface ProvisionHooks {
  readonly createLead: (sessionId: string, cwd: string) => Promise<void>
  readonly spawnSeats: (
    leadSessionId: string,
    seats: readonly { name: StandingTeamSeat; provider: string; model: string }[],
    onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void>,
  ) => Promise<readonly { name: string; sessionId: string }[]>
}

/**
 * Owns team reservations, the single running slot, and person-bound room reads.
 */
export class TeamExecution {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly tasks: KvTable<string, TeamTaskRecord>
  private readonly pairings: KvTable<string, z.infer<typeof pairingSchema>>
  private latestIngressAudience: GroupMembershipObservation | undefined
  private dynamicGroupChatId: string | undefined
  private dynamicGroupReadable: boolean | undefined
  private dynamicGroupReadableFiles: readonly string[] | undefined
  /** Canonical standing-team roster ID owned by this runtime instance. */
  readonly teamId: SupportedStandingTeamId
  /** Configured workspace ID authorized for this standing-team roster. */
  readonly workspaceId: string
  private readonly routingNames: readonly string[]

  /**
   * @param domain - Open team domain.
   * @param share - Project share used to pin a snapshot and allocate a draft.
   * @param roster - Allowlisted workspace, group, and seat routes.
   * @param readAudience - Keyless file or test audience provider. Unused in `ingress` audience mode.
   * @param grantKeys - Current owner and reader keys.
   * @param pin - Latest committed snapshot. A missing snapshot refuses a new task.
   * @param maxAudienceAgeMs - Maximum age of an audience observation. A stale observation fails closed.
   * @param now - Clock for pairing expiry and audience age. Tests pass a fixed clock.
   * @param readLiveRoom - Optional read-only projection from `agentTeams.readPersistedTeamView`.
   */
  constructor(
    domain: Domain<typeof teamDomainSpec>,
    private readonly share: ProjectShare,
    private readonly roster: TeamRosterConfig,
    private readonly readAudience: () => Promise<GroupAudienceSnapshot | undefined>,
    private readonly grantKeys: () => readonly string[],
    private readonly pin: () => Promise<{ readonly version: string; readonly path: string } | undefined>,
    private readonly maxAudienceAgeMs: number,
    private readonly now: () => number = Date.now,
    private readonly readLiveRoom?: (leadSessionId: string) => Promise<TeamRoomProjection | undefined>,
  ) {
    if (!Number.isInteger(maxAudienceAgeMs) || maxAudienceAgeMs < 1) throw new Error('Audience maximum age must be a positive integer')
    this.teamId = roster.teamId ?? 'document'
    this.workspaceId = roster.workspaceId
    const seatCheck = validateSeatRoutesForTeam(this.teamId, roster.seatRoutes)
    if (!seatCheck.ok) throw new Error(seatCheck.reason)
    const names = new Set<string>(defaultStandingTeamNames(this.teamId))
    if (roster.displayName?.trim()) names.add(roster.displayName.trim())
    for (const alias of roster.aliases ?? []) {
      if (alias.trim().length > 0) names.add(alias.trim())
    }
    this.routingNames = [...names]
    this.tasks = domain.table('tasks')
    this.pairings = domain.table('pairings')
  }

  /**
   * Return the authorized roster descriptor exposed to conversation routing.
   * @returns Standing-team ID and authorized routing names/aliases.
   */
  routeDescriptor(): RouteRosterDescriptor {
    return { teamId: this.teamId, names: this.routingNames }
  }

  /**
   * Update live active group chat binding and readability for future team admissions
   * after a cloud deployment revision promotion, rollback, or group binding confirmation.
   * Never mutates already-reserved or in-flight `TeamTaskRecord` rows.
   *
   * @param policy - Newly active group chat ID, group readability flag, and group-readable file list.
   */
  updateActiveGroupPolicy(policy: {
    readonly groupChatId?: string | undefined
    readonly groupReadable?: boolean | undefined
    readonly groupReadableFiles?: readonly string[] | undefined
  }): void {
    if (policy.groupChatId !== undefined) this.dynamicGroupChatId = policy.groupChatId
    if (policy.groupReadable !== undefined) this.dynamicGroupReadable = policy.groupReadable
    if (policy.groupReadableFiles !== undefined) this.dynamicGroupReadableFiles = [...policy.groupReadableFiles]
  }

  /**
   * Record an authenticated group membership observation pushed by `im-ingress`.
   * Ignores observations for any chat other than the registered or dynamically bound project group.
   * @param chatId - Group chat id from the Feishu lookup.
   * @param observation - Fresh platform membership observation (including `complete: false` failures).
   * @returns True when the chat matches the registered project group and the observation was stored.
   */
  recordIngressAudience(chatId: string, observation: GroupMembershipObservation): boolean {
    if (!this.isGroupChat(chatId)) return false
    this.latestIngressAudience = observation
    return true
  }

  /**
   * Reserve a new task or reuse the selected one. A second running task stays queued.
   * @param input - Delivery, person, and audience already checked by the caller.
   * @returns The durable row. `created` is false for a duplicate delivery or a continuation.
   */
  reserve(input: ReserveInput): Promise<{ readonly task: TeamTaskRecord; readonly created: boolean }> {
    return this.enqueue(() => this.reserveBody(input))
  }

  /**
   * Ensure the Lead is loaded and spawn any missing seats for a running reservation.
   * A retry resumes the stored Lead id before spawning missing seats, including after a cold restart
   * where `provisionStep` is already `'lead'` with partial `seatSessions`.
   * Each spawned seat is persisted immediately so partial provisioning survives interruption.
   * @param deliveryKey - Delivery that owns the reservation or is linked to it.
   * @param hooks - Idempotent Lead loader and seat provisioner.
   * @returns The row after the completed steps.
   */
  async provision(deliveryKey: string, hooks: ProvisionHooks): Promise<TeamTaskRecord> {
    const current = this.require(deliveryKey)
    if (current.queue !== 'running') return current
    if (current.provisionStep === 'ready') return current
    // Always ensure the reserved Lead is loaded in memory before spawning seats, including after a restart at `lead`.
    await hooks.createLead(current.leadSessionId, current.draftPath)
    if (current.provisionStep === 'reserved') {
      await this.enqueue(() => this.update(current.deliveryKey, task => ({ ...task, provisionStep: 'lead', state: 'running' })))
    }
    const lead = this.require(deliveryKey)
    if (lead.provisionStep === 'ready') return lead
    const taskTeamId: SupportedStandingTeamId = lead.teamId ?? 'document'
    const requiredSeats = standingTeamSeats(taskTeamId)
    const missing = requiredSeats.filter(name => lead.seatSessions[name] === undefined).map((name) => {
      const route = lead.seatRoutes[name]
      if (!route) throw new TaskAdmissionError('grant-mismatch', `Seat route missing for '${name}' on standing team '${taskTeamId}'`)
      return { name, provider: route.provider, model: route.model }
    })
    const recordSeat = async (seat: { readonly name: string; readonly sessionId: string }): Promise<void> => {
      if (!requiredSeats.includes(seat.name) || !seatSessionId.safeParse(seat.sessionId).success) {
        throw new TaskAdmissionError('grant-mismatch', 'Seat provisioning returned an unknown seat')
      }
      const seatName = seat.name
      await this.enqueue(async () => {
        const task = this.require(deliveryKey)
        if (task.seatSessions[seatName] === seat.sessionId) return
        const seatSessions = { ...task.seatSessions, [seatName]: seat.sessionId }
        const ready = requiredSeats.every(name => seatSessions[name] !== undefined)
        await this.update(task.deliveryKey, () => ({
          ...task, seatSessions, provisionStep: ready ? 'ready' : 'lead', updatedAt: this.stamp(),
        }))
      })
    }
    const spawned = missing.length === 0 ? [] : await hooks.spawnSeats(lead.leadSessionId, missing, recordSeat)
    for (const seat of spawned) await recordSeat(seat)
    return this.enqueue(async () => {
      const task = this.require(deliveryKey)
      const ready = requiredSeats.every(name => task.seatSessions[name] !== undefined)
      if (!ready || task.provisionStep === 'ready') return task
      return this.update(task.deliveryKey, () => ({
        ...task, provisionStep: 'ready', updatedAt: this.stamp(),
      }))
    })
  }

  /**
   * Find the reservation for a delivery, including a continuation.
   * @param deliveryKey - Canonical delivery key.
   * @returns The task, or undefined when this delivery has not reserved one.
   */
  byDelivery(deliveryKey: string): TeamTaskRecord | undefined {
    const direct = this.tasks.get(deliveryKey)
    if (direct) return direct
    for (const [, task] of this.tasks.entries()) {
      if (task.linkedDeliveryKeys.includes(deliveryKey)) return task
    }
    return undefined
  }

  /**
   * Resolve the request id associated with a primary or continuation delivery on this task.
   * @param task - Reserved team task.
   * @param deliveryKey - Primary or linked delivery key.
   * @returns The request id recorded for that delivery.
   */
  requestIdFor(task: TeamTaskRecord, deliveryKey: string): string {
    return task.linkedRequests[deliveryKey] ?? task.requestId
  }

  /**
   * Find a task by its stable id.
   * @param taskId - Id reserved before provisioning.
   * @returns The row, or undefined when this roster has no such task.
   */
  task(taskId: string): TeamTaskRecord | undefined {
    return this.rows().find(item => item.taskId === taskId)
  }

  /**
   * Snapshot all durable team task rows (read-only) for Stage 3 publication snapshot checks.
   * @returns Stored team task records.
   */
  listTasks(): readonly TeamTaskRecord[] {
    return this.rows()
  }

  /**
   * Find the task whose Lead or seat session is executing.
   * @param sessionId - Live session id.
   * @returns The task, or undefined for a session this roster does not own.
   */
  bySession(sessionId: string): TeamTaskRecord | undefined {
    for (const [, task] of this.tasks.entries()) {
      if (task.leadSessionId === sessionId) return task
      if (standingTeamSeats(task.teamId ?? 'document').some(name => task.seatSessions[name] === sessionId)) return task
    }
    return undefined
  }

  /**
   * Find the task owning a Lead or child seat session, including a seat mid-spawn before its id is written.
   * @param sessionId - Session id of the Lead or child seat.
   * @param parentSessionId - Optional parent session id from the child session header.
   * @returns The owning task and whether this session is the Lead or a child seat.
   */
  resolveSessionRole(sessionId: string, parentSessionId?: string): { readonly task: TeamTaskRecord; readonly role: 'team-lead' | 'team-seat' } | undefined {
    for (const [, task] of this.tasks.entries()) {
      if (task.leadSessionId === sessionId) return { task, role: 'team-lead' }
      if (standingTeamSeats(task.teamId ?? 'document').some(name => task.seatSessions[name] === sessionId)) return { task, role: 'team-seat' }
      if (parentSessionId !== undefined && task.leadSessionId === parentSessionId) return { task, role: 'team-seat' }
    }
    return undefined
  }

  /**
   * Recheck the task's current grant and, for a group, the current audience and source readability.
   * @param task - Reserved task.
   * @param freshMembership - Optional fresh platform membership supplied by ingress for this exact check.
   * @returns Ok, or the reason execution and delivery must stop.
   */
  async recheck(
    task: TeamTaskRecord,
    freshMembership?: GroupMembershipObservation,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    const grants = this.grantKeys()
    if (!grants.includes(task.personKey)) return { ok: false, reason: 'Person grant is not current' }
    if (task.audience === 'private') return { ok: true }
    return this.assessGroup(freshMembership, task.snapshotPath)
  }

  /**
   * Validate current group membership and host source readability for the registered project group.
   * Used both for task operations and group conversation/withhold replies.
   * @param freshMembership - Optional fresh membership fetched by ingress for this exact operation.
   * @param snapshotPath - Optional pinned snapshot path whose manifest must approve group reading.
   * @returns Ok, or a fail-closed reason.
   */
  async assessGroup(
    freshMembership?: GroupMembershipObservation,
    snapshotPath?: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    if (freshMembership !== undefined) this.latestIngressAudience = freshMembership
    const grants = this.grantKeys()
    const hostReadable = await this.hostSourceReadable(snapshotPath)
    if (!hostReadable) return { ok: false, reason: 'group-readable sources are unresolved' }
    const mode = this.roster.audienceMode ?? 'file'
    if (freshMembership !== undefined) {
      return assessGroupAudience(composeGroupAudience(freshMembership, true), grants, this.now(), this.maxAudienceAgeMs)
    }
    if (mode === 'ingress') {
      return assessGroupAudience(composeGroupAudience(this.latestIngressAudience, true), grants, this.now(), this.maxAudienceAgeMs)
    }
    return assessGroupAudience(await this.readAudience(), grants, this.now(), this.maxAudienceAgeMs)
  }

  /**
   * Tasks this person may see in this conversation. Private tasks of other people are omitted.
   * @param person - Verified sender.
   * @param audience - Conversation that asked.
   * @param chatId - That conversation's chat id.
   * @returns Newest visible titles.
   */
  visible(person: VerifiedPerson, audience: 'group' | 'private', chatId: string): readonly { taskId: string; title: string; state: string }[] {
    const key = personKey(person)
    return this.rows().filter(task => task.audience === audience && task.audienceChatId === chatId
      && task.state !== 'cancelled' && task.state !== 'failed'
      && (audience === 'group' || task.personKey === key))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(task => ({ taskId: task.taskId, title: taskTitle(task.prompt), state: task.state }))
  }

  /**
   * Whether this chat is the registered or dynamically bound project group.
   * @param chatId - Chat id from the delivery.
   * @returns True only for the configured or dynamically bound group.
   */
  isGroupChat(chatId: string): boolean {
    if (this.dynamicGroupChatId !== undefined && chatId === this.dynamicGroupChatId) return true
    return chatId === this.roster.groupChatId
  }

  /**
   * Whether this person has any verified DM binding on this deployment.
   * @param person - Verified Feishu person.
   * @returns True when the person has a bound private chat.
   */
  hasDmBinding(person: VerifiedPerson): boolean {
    const key = personKey(person)
    return key === this.roster.boundDm.personKey
      || this.roster.participantChats.some(item => item.personKey === key)
  }

  /**
   * Whether this exact private chat is bound to this verified person.
   * @param person - Verified Feishu person.
   * @param chatId - Private chat id.
   * @returns True only when the person and chat match an allowed private binding.
   */
  isParticipantDm(person: VerifiedPerson, chatId: string): boolean {
    const key = personKey(person)
    return (key === this.roster.boundDm.personKey && chatId === this.roster.boundDm.chatId)
      || this.roster.participantChats.some(item => item.personKey === key && item.chatId === chatId)
  }

  /**
   * Private team sessions this person may recall. Group sessions are not included.
   * @param person - Verified person.
   * @returns Session ids whose audience is that person's private chat.
   */
  privateSessions(person: VerifiedPerson): readonly string[] {
    const key = personKey(person)
    return this.rows().filter(task => task.audience === 'private' && task.personKey === key).map(task => task.leadSessionId)
  }

  /**
   * Logged model input. The guidelines come from the pinned snapshot, not from another task.
   * @param task - Reserved task.
   * @param prompt - Original utterance.
   * @returns The user message body.
   */
  async modelInput(task: TeamTaskRecord, prompt: string): Promise<string> {
    const manifest = await readSnapshotManifest(task.snapshotPath)
    const guidelinesFile = manifest?.guidelines ?? this.share.guidelinesFile
    const guidelinesPath = await confineTaskPath(
      {
        snapshotPath: task.snapshotPath, draftPath: task.draftPath,
        ...(task.audience === 'group' && task.readableSnapshotFiles !== undefined ? { readableSnapshotFiles: task.readableSnapshotFiles } : {}),
      },
      join(task.snapshotPath, guidelinesFile),
      'read',
    )
    return this.modelText(task, prompt, await readFile(guidelinesPath, 'utf8'))
  }

  /**
   * User message for this task. It cites this task's snapshot and draft only.
   * @param task - Reserved task.
   * @param prompt - Original utterance.
   * @param guidelines - Text read from the pinned snapshot.
   * @returns The logged user message body.
   */
  modelText(task: TeamTaskRecord, prompt: string, guidelines: string): string {
    const taskTeamId: SupportedStandingTeamId = task.teamId ?? 'document'
    const seats = standingTeamSeats(taskTeamId).map((name) => {
      const route = task.seatRoutes[name]
      if (!route) throw new TaskAdmissionError('grant-mismatch', `Seat route missing for '${name}' on standing team '${taskTeamId}'`)
      return `${name} ${route.provider}/${route.model}`
    }).join('\n')
    const approvedFiles = task.audience === 'group' && task.readableSnapshotFiles !== undefined
      ? [
        `Group-approved snapshot files: ${JSON.stringify(task.readableSnapshotFiles.map(file => join(task.snapshotPath, file)))}`,
        'Use read with an exact path from this list. Cite only the snapshot version and relative filenames in group replies.',
      ]
      : []
    return [
      `roster:${taskTeamId}`, `task-${task.taskId}`, `audience:${task.audience}`,
      `Project snapshot ${task.snapshotVersion}`, `Snapshot root: ${task.snapshotPath}`,
      ...approvedFiles, `Draft: ${task.draftPath}`, seats, guidelines, prompt,
    ].join('\n')
  }

  /**
   * Decide a result send for one specific delivery on a task.
   * A revoked grant or an unresolved group audience is suppressed and not retried.
   * Follow-up deliveries on the same task each keep their own send state in `deliverySends`.
   * @param deliveryKey - Delivery whose reply would be sent.
   * @param chatId - Chat the ingress would address.
   * @param confirmation - Pending checks only. Confirmed and lost are terminal for that delivery.
   * @param freshMembership - Fresh platform membership fetched immediately before delivery.
   * @param messageId - Platform message id recorded on a confirmed send.
   * @returns The send decision.
   */
  async authorizeSend(
    deliveryKey: string,
    chatId: string,
    confirmation: 'pending' | 'confirmed' | 'lost',
    freshMembership?: GroupMembershipObservation,
    messageId: string | null = null,
  ): Promise<{
    readonly status: TeamTaskRecord['sendStatus'] | 'pending'
    readonly reason: string | null
  }> {
    const task = this.byDelivery(deliveryKey)
    if (!task) throw new TaskAdmissionError('grant-mismatch', 'Team task is not reserved')
    if (chatId !== task.audienceChatId) return this.writeSend(task, deliveryKey, 'suppressed', 'Audience does not match the reserved task', null)
    const existing = this.sendStateFor(task, deliveryKey)
    if (existing.status === 'sent' || existing.status === 'unknown' || existing.status === 'suppressed') {
      return { status: existing.status, reason: existing.reason }
    }
    if (confirmation === 'lost') return this.writeSend(task, deliveryKey, 'unknown', 'send confirmation lost', null)
    if (confirmation === 'confirmed') return this.writeSend(task, deliveryKey, 'sent', null, messageId)
    const access = await this.recheck(task, freshMembership)
    if (!access.ok) return this.writeSend(task, deliveryKey, 'suppressed', access.reason, null)
    return { status: 'pending', reason: null }
  }

  /**
   * Record that a team Lead task is waiting for an authorized clarification answer.
   * @param sessionId - Lead session that asked the question.
   * @returns Resolution after the waiting state is durable.
   */
  async markWaiting(sessionId: string): Promise<void> {
    const task = this.bySession(sessionId)
    if (!task || task.leadSessionId !== sessionId) return
    await this.enqueue(async () => {
      const current = this.tasks.get(task.deliveryKey)
      if (!current || current.state === 'waiting') return
      if (current.state === 'completed' || current.state === 'failed' || current.state === 'cancelled') return
      await this.update(current.deliveryKey, record => ({ ...record, state: 'waiting', updatedAt: this.stamp() }))
    })
  }

  /**
   * Reopen a waiting team task after its authorized answer is accepted.
   * @param taskId - Task being resumed.
   * @returns Resolution after the row leaves waiting.
   */
  async resumeWaiting(taskId: string): Promise<void> {
    const task = this.task(taskId)
    if (!task || task.state !== 'waiting') return
    await this.enqueue(async () => {
      const current = this.tasks.get(task.deliveryKey)
      if (!current || current.state !== 'waiting') return
      await this.update(current.deliveryKey, record => ({ ...record, state: 'running', updatedAt: this.stamp() }))
    })
  }

  /**
   * Store a known terminal outcome and promote the oldest queued task when this one was running.
   * An uncertain outcome does not start the successor.
   * @param sessionId - Lead session that settled.
   * @param outcome - Known receipt outcome.
   * @param resultText - Audience-visible reply, stored only for a completed group or private result.
   * @param deliveryKey - Delivery that produced this outcome.
   * @returns Resolution after the row matches the outcome.
   */
  async settle(
    sessionId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'uncertain',
    resultText?: string,
    deliveryKey?: string,
  ): Promise<void> {
    const task = this.bySession(sessionId)
    if (!task || task.leadSessionId !== sessionId) return
    await this.enqueue(() => this.settleLocked(task.deliveryKey, outcome, resultText, deliveryKey))
  }

  private async settleLocked(
    taskDeliveryKey: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'uncertain',
    resultText?: string,
    deliveryKey?: string,
  ): Promise<void> {
    const current = this.tasks.get(taskDeliveryKey)
    if (!current) return
    const waitingTurnEnded = current.state === 'waiting' && outcome === 'completed'
    if (!waitingTurnEnded && current.state === outcome && current.queue === 'done'
      && (outcome !== 'completed' || resultText === undefined || current.resultText === resultText)) {
      return
    }
    const terminal = outcome === 'completed' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'interrupted'
    const wasRunning = current.queue === 'running'
    await this.update(current.deliveryKey, record => ({
      ...record,
      state: waitingTurnEnded ? 'waiting' : outcome,
      queue: terminal && (record.queue === 'running' || record.queue === 'queued') ? 'done' : record.queue,
      resultText: !waitingTurnEnded && outcome === 'completed' && resultText !== undefined ? resultText : record.resultText,
      resultDeliveryKey: !waitingTurnEnded && outcome === 'completed' && resultText !== undefined
        ? (deliveryKey ?? record.deliveryKey)
        : record.resultDeliveryKey,
      updatedAt: this.stamp(),
    }))
    if (!terminal || !wasRunning) return
    const next = this.rows()
      .filter(item => item.queue === 'queued' && item.state !== 'cancelled' && item.state !== 'failed')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0]
    if (!next) return
    await this.update(next.deliveryKey, record => ({ ...record, queue: 'running', updatedAt: this.stamp() }))
  }

  /**
   * Mint a single-use pairing code and bearer secret for one desktop connection.
   * Only SHA-256 hashes are stored; the host never treats the code or connection as a person identity before DM confirmation.
   * @param connectionId - Desktop connection id. A new code replaces an unconfirmed one for that connection.
   * @returns The raw confirmation code, expiry, and connection bearer secret.
   */
  beginPairing(connectionId: string): Promise<{ readonly code: string; readonly expiresAt: string; readonly connectionToken: string }> {
    if (!z.string().uuid().safeParse(connectionId).success) {
      throw new TaskAdmissionError('insufficient-identity', 'Desktop connection id is not valid')
    }
    const code = randomBytes(9).toString('base64url')
    const connectionToken = randomBytes(32).toString('base64url')
    const expiresAt = new Date(this.now() + PAIRING_TTL_MS).toISOString()
    return this.enqueue(async () => {
      const nowIso = new Date(this.now()).toISOString()
      const unconfirmed = [...this.pairings.entries()]
        .filter(([id, row]) => id !== connectionId && row.confirmedAt === null)
      for (const [id, row] of unconfirmed) {
        if (row.expiresAt <= nowIso) await this.pairings.delete(id)
      }
      const activePending = [...this.pairings.entries()]
        .filter(([id, row]) => id !== connectionId && row.confirmedAt === null).length
      if (activePending >= MAX_PENDING_PAIRINGS) {
        throw new TaskAdmissionError('grant-mismatch', 'Too many pending room pairings')
      }
      await this.pairings.put(connectionId, {
        connectionId, codeHash: hashCode(code), tokenHash: hashCode(connectionToken),
        expiresAt, personKey: null, confirmedAt: null,
      })
      return { code, expiresAt, connectionToken }
    })
  }

  /**
   * Verify that a bearer token matches the stored hash for one desktop connection.
   * @param connectionId - Desktop connection id.
   * @param token - Candidate bearer secret presented over TLS.
   * @returns True only when the connection exists and its stored hash matches in constant time.
   */
  verifyConnectionToken(connectionId: string, token: string): boolean {
    if (token.trim() === '') return false
    const pairing = this.pairings.get(connectionId)
    if (!pairing?.tokenHash) return false
    return constantTimeHexEqual(pairing.tokenHash, hashCode(token))
  }

  /**
   * Bind a pairing code to the person who sent it from an allowed private chat.
   * @param person - Verified DM sender.
   * @param chatId - That DM's chat id.
   * @param code - The code the desktop displayed.
   * @returns The connection now bound to this person.
   */
  confirmPairing(person: VerifiedPerson, chatId: string, code: string): Promise<{ readonly connectionId: string }> {
    const key = personKey(person)
    return this.enqueue(async () => {
      if (!this.isParticipantDm(person, chatId)) throw new TaskAdmissionError('grant-mismatch', 'Private chat is not bound to this person')
      const match = this.findCode(code)
      if (!match || match.confirmedAt !== null || match.expiresAt <= new Date(this.now()).toISOString()) {
        throw new TaskAdmissionError('grant-mismatch', 'Pairing code is not current')
      }
      if (!this.grantKeys().includes(key)) throw new TaskAdmissionError('revoked', 'Person grant is not current')
      await this.pairings.update(match.connectionId, current => ({
        ...current, personKey: key, confirmedAt: new Date(this.now()).toISOString(),
      }))
      return { connectionId: match.connectionId }
    })
  }

  /**
   * Read one task for a desktop connection that a verified person already confirmed.
   * The connection (and bearer secret over TLS) is the credential; a client-supplied person id is never accepted.
   * Rechecks the person, project, and group audience on every read.
   * @param connectionId - Desktop connection that confirmed a code.
   * @param taskId - Requested task. Absent selects the newest visible task.
   * @param options - Optional bearer token verified in constant time for remote TLS requests.
   * @returns The room view, or a denial that carries no task body.
   */
  async readRoom(
    connectionId: string,
    taskId?: string,
    options?: { readonly connectionToken?: string | undefined; readonly requireToken?: boolean | undefined },
  ): Promise<
    | { readonly kind: 'ready'; readonly tasks: readonly { taskId: string; title: string; projectCode: string }[]; readonly view: ParticipantRoomView }
    | { readonly kind: 'empty' }
    | { readonly kind: 'revoked' }
    | { readonly kind: 'denied' }
    | { readonly kind: 'unpaired' }
  > {
    const pairing = this.pairings.get(connectionId)
    if (!pairing) return { kind: 'unpaired' }
    if (options?.requireToken === true || options?.connectionToken !== undefined) {
      if (!options.connectionToken || !pairing.tokenHash || !constantTimeHexEqual(pairing.tokenHash, hashCode(options.connectionToken))) {
        return { kind: 'denied' }
      }
    }
    const pairPersonKey = pairing.personKey
    if (!pairPersonKey || pairing.confirmedAt === null) return { kind: 'unpaired' }
    const grants = this.grantKeys()
    if (!grants.includes(pairPersonKey)) return { kind: 'revoked' }
    const visible = this.rows()
      .filter(task => this.roomVisible(task, pairPersonKey, grants))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    if (visible.length === 0) return { kind: 'empty' }
    const selected = taskId === undefined ? visible[0] : visible.find(task => task.taskId === taskId)
    if (!selected) return { kind: 'denied' }
    if (selected.audience === 'group') {
      const access = await this.assessGroup(undefined, selected.snapshotPath)
      if (!access.ok) return { kind: 'revoked' }
    }
    const projection = this.readLiveRoom
      ? await this.readLiveRoom(selected.leadSessionId).catch(() => undefined)
      : undefined
    const tasks = visible.map(task => ({ taskId: task.taskId, title: taskTitle(task.prompt), projectCode: task.projectCode }))
    return { kind: 'ready', tasks, view: this.project(selected, projection) }
  }

  private roomVisible(task: TeamTaskRecord, key: string, grants: readonly string[]): boolean {
    if (!grants.includes(key)) return false
    if (task.audience === 'private') return task.personKey === key
    return this.isGroupChat(task.audienceChatId) && grants.includes(task.personKey)
  }

  private project(task: TeamTaskRecord, live?: TeamRoomProjection): ParticipantRoomView {
    const leadMember = live?.members.find(member => member.role === 'lead')
    const resultDelivery = task.resultDeliveryKey ?? task.deliveryKey
    const resultSend = this.sendStateFor(task, resultDelivery)
    const approvedResult = task.state === 'completed' && resultSend.status !== 'suppressed' && task.sendStatus !== 'suppressed'
      ? task.resultText
      : null
    const boardTasks: ParticipantBoardTask[] = (live?.tasks ?? [])
      .filter((item): item is { id: string; subject: string; status: 'pending' | 'in_progress' | 'completed'; ownerName?: string } => item.status !== 'deleted')
      .map(item => ({
        id: item.id,
        subject: item.subject,
        status: item.status,
        ...(item.ownerName !== undefined ? { ownerName: item.ownerName } : {}),
      }))
    return {
      taskId: task.taskId,
      title: taskTitle(task.prompt),
      projectCode: task.projectCode,
      snapshotVersion: task.snapshotVersion,
      state: task.state,
      queue: task.queue,
      sendStatus: resultSend.status,
      resultText: approvedResult,
      lead: {
        sessionId: task.leadSessionId,
        provider: task.leadRoute.provider,
        model: leadMember?.model ?? task.leadRoute.model,
        status: leadMember?.status ?? (task.state === 'running' ? 'running' : 'inactive'),
      },
      seats: standingTeamSeats(task.teamId ?? 'document').map((name) => {
        const seatSession = task.seatSessions[name] ?? null
        const member = live?.members.find(item => item.role === 'teammate' && item.name === name)
        const route = task.seatRoutes[name]
        if (!route) throw new TaskAdmissionError('grant-mismatch', `Seat route missing for '${name}'`)
        return {
          name,
          provider: route.provider,
          model: member?.model ?? route.model,
          sessionId: seatSession ?? member?.id ?? null,
          status: member?.status ?? (seatSession === null ? 'unprovisioned' : 'inactive'),
          ...(member?.description !== undefined ? { description: member.description } : {}),
          ...(member?.result !== undefined ? { result: member.result } : {}),
        }
      }),
      boardTasks,
      interactions: [...(live?.interactions ?? [])],
    }
  }

  private async hostSourceReadable(snapshotPath?: string): Promise<boolean> {
    const mode = this.roster.audienceMode ?? 'file'
    const effectiveGroupReadable = this.dynamicGroupReadable ?? this.share.groupReadable
    if (snapshotPath !== undefined) {
      const manifest = await readSnapshotManifest(snapshotPath)
      if (manifest !== undefined) {
        if (mode === 'ingress') return manifest.groupReadable
        if (effectiveGroupReadable === true) return manifest.groupReadable
        if (effectiveGroupReadable === false) return false
        return true
      }
    }
    if (effectiveGroupReadable === false) return false
    if (mode === 'ingress' && effectiveGroupReadable !== true) return false
    return true
  }

  private async reserveBody(input: ReserveInput): Promise<{ task: TeamTaskRecord; created: boolean }> {
    const existing = this.byDelivery(input.deliveryKey)
    if (!this.grantKeys().includes(personKey(input.person))) {
      if (existing && (existing.queue === 'running' || existing.queue === 'queued')) {
        await this.settleLocked(existing.deliveryKey, 'cancelled')
      }
      throw new TaskAdmissionError('revoked', 'Person grant is not current')
    }
    if (input.taskId !== undefined) return this.continueTask(input)
    if (existing) {
      if (existing.requestId !== input.requestId || existing.personKey !== personKey(input.person)) {
        throw new TaskAdmissionError('grant-mismatch', 'Delivery is already reserved for another request')
      }
      if (existing.audience === 'group') {
        const access = await this.assessGroup(input.groupAudience, existing.snapshotPath)
        if (!access.ok) {
          if (existing.queue === 'running' || existing.queue === 'queued') {
            await this.settleLocked(existing.deliveryKey, 'failed')
          }
          throw new TaskAdmissionError('audience-unresolved', access.reason)
        }
      }
      return { task: existing, created: false }
    }
    const pinned = input.pinnedSnapshot ?? await this.pin()
    if (!pinned) throw new TaskAdmissionError('no-snapshot', 'Project has no committed snapshot')
    if (input.audience === 'group') {
      const access = await this.assessGroup(input.groupAudience, pinned.path)
      if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
    }
    const manifest = input.audience === 'group' ? await readSnapshotManifest(pinned.path) : undefined
    const readableSnapshotFiles = input.audience === 'group'
      ? (input.readableSnapshotFilesOverride !== undefined
        ? [...input.readableSnapshotFilesOverride]
        : manifest?.groupReadableFiles !== undefined
          ? [...manifest.groupReadableFiles]
          : this.dynamicGroupReadableFiles !== undefined
            ? [...this.dynamicGroupReadableFiles]
            : this.share.groupReadableFiles !== undefined ? [...this.share.groupReadableFiles] : undefined)
      : undefined
    const effectiveTeamId = input.teamIdOverride ?? this.teamId
    const effectiveWorkspaceId = input.workspaceIdOverride ?? this.workspaceId
    const effectiveLeadRoute = input.leadRouteOverride ?? this.roster.leadRoute
    const effectiveSeatRoutes = input.seatRoutesOverride ?? this.roster.seatRoutes
    const seatCheck = validateSeatRoutesForTeam(effectiveTeamId, effectiveSeatRoutes)
    if (!seatCheck.ok) throw new TaskAdmissionError('grant-mismatch', seatCheck.reason)
    const taskId = randomUUID()
    const draftDir = join(this.share.publishRoot, 'drafts', taskId)
    await mkdir(draftDir, { recursive: true, mode: 0o700 })
    const draftPath = await canonicalDraft(this.share.publishRoot, draftDir)
    const running = this.rows().some(task => task.queue === 'running')
    const now = this.stamp()
    const record: TeamTaskRecord = {
      taskId, deliveryKey: input.deliveryKey, requestId: input.requestId, personKey: personKey(input.person),
      projectCode: this.share.projectCode, teamId: effectiveTeamId, audience: input.audience, audienceChatId: input.audienceChatId,
      workspaceId: effectiveWorkspaceId, snapshotVersion: pinned.version, snapshotPath: pinned.path, draftPath,
      prompt: input.prompt, leadSessionId: randomUUID(), leadRoute: effectiveLeadRoute,
      seatRoutes: { ...effectiveSeatRoutes }, seatSessions: {},
      provisionStep: 'reserved', queue: running ? 'queued' : 'running', state: 'reserved', resultText: null,
      resultDeliveryKey: null,
      sendStatus: 'none', sendReason: null, deliverySends: {}, linkedDeliveryKeys: [], linkedRequests: {},
      ...(readableSnapshotFiles !== undefined ? { readableSnapshotFiles } : {}),
      createdAt: now, updatedAt: now,
    }
    await this.tasks.put(input.deliveryKey, record)
    return { task: this.tasks.get(input.deliveryKey) ?? record, created: true }
  }

  private async continueTask(input: ReserveInput): Promise<{ task: TeamTaskRecord; created: boolean }> {
    const task = this.rows().find(item => item.taskId === input.taskId)
    if (!task) throw new TaskAdmissionError('grant-mismatch', 'Task is not reserved')
    if (task.personKey !== personKey(input.person)) throw new TaskAdmissionError('grant-mismatch', 'Only the requester can continue this task')
    const access = await this.recheck(task, input.groupAudience)
    if (!access.ok) {
      if ((task.deliveryKey === input.deliveryKey || task.linkedDeliveryKeys.includes(input.deliveryKey))
        && (task.queue === 'running' || task.queue === 'queued')) {
        await this.settleLocked(task.deliveryKey, 'cancelled')
      }
      throw new TaskAdmissionError('revoked', access.reason)
    }
    const busy = this.rows().some(item => item.queue === 'running' && item.taskId !== task.taskId)
    const queue = task.queue === 'running' ? 'running' : busy ? 'queued' : 'running'
    const reopen = queue === 'running' && (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled' || task.state === 'interrupted' || task.state === 'waiting')
    if (task.deliveryKey === input.deliveryKey || task.linkedDeliveryKeys.includes(input.deliveryKey)) {
      if (task.queue === queue && !reopen) return { task, created: false }
      const refreshed = await this.update(task.deliveryKey, current => ({
        ...current, queue, state: reopen ? 'running' : current.state, updatedAt: this.stamp(),
      }))
      return { task: refreshed, created: false }
    }
    const linked = await this.update(task.deliveryKey, current => ({
      ...current,
      linkedDeliveryKeys: [...current.linkedDeliveryKeys, input.deliveryKey],
      linkedRequests: { ...current.linkedRequests, [input.deliveryKey]: input.requestId },
      queue, state: reopen ? 'running' : current.state, updatedAt: this.stamp(),
    }))
    return { task: linked, created: false }
  }

  private sendStateFor(task: TeamTaskRecord, deliveryKey: string): { readonly status: TeamTaskRecord['sendStatus']; readonly reason: string | null } {
    const direct = task.deliverySends[deliveryKey]
    if (direct) return { status: direct.status, reason: direct.reason }
    if (deliveryKey === task.deliveryKey) return { status: task.sendStatus, reason: task.sendReason }
    return { status: 'none', reason: null }
  }

  private async writeSend(
    task: TeamTaskRecord,
    deliveryKey: string,
    status: TeamTaskRecord['sendStatus'],
    reason: string | null,
    messageId: string | null,
  ): Promise<{
    status: TeamTaskRecord['sendStatus']
    reason: string | null
  }> {
    return this.enqueue(async () => {
      const current = this.tasks.get(task.deliveryKey) ?? task
      const existing = this.sendStateFor(current, deliveryKey)
      if (existing.status === 'sent' || existing.status === 'unknown' || existing.status === 'suppressed') {
        return { status: existing.status, reason: existing.reason }
      }
      const updated = await this.update(current.deliveryKey, record => ({
        ...record,
        sendStatus: status,
        sendReason: reason,
        deliverySends: {
          ...record.deliverySends,
          [deliveryKey]: { status, reason, ...(messageId !== null ? { messageId } : {}) },
        },
        updatedAt: this.stamp(),
      }))
      const saved = updated.deliverySends[deliveryKey]
      return { status: saved?.status ?? updated.sendStatus, reason: saved?.reason ?? updated.sendReason }
    })
  }

  private findCode(code: string): z.infer<typeof pairingSchema> | undefined {
    const hash = hashCode(code)
    for (const [, row] of this.pairings.entries()) {
      if (constantTimeHexEqual(row.codeHash, hash)) return row
    }
    return undefined
  }

  private require(deliveryKey: string): TeamTaskRecord {
    const task = this.byDelivery(deliveryKey)
    if (!task) throw new TaskAdmissionError('grant-mismatch', 'Team task is not reserved')
    return task
  }

  private rows(): TeamTaskRecord[] {
    return [...this.tasks.entries()].map(([, task]) => task)
  }

  private update(deliveryKey: string, change: (current: TeamTaskRecord) => TeamTaskRecord): Promise<TeamTaskRecord> {
    return this.tasks.update(deliveryKey, current => ({ ...change(current), updatedAt: this.stamp() }))
  }

  private stamp(): string {
    return new Date(this.now()).toISOString()
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }
}



function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex')
}

function constantTimeHexEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex')
  const right = Buffer.from(rightHex, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

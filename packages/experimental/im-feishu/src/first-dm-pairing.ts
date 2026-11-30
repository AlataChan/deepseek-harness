/**
 * Authenticated first-DM self-service pairing and bounded owner-approved access requests.
 * First-DM intake pairs granted participants without executing the model, keeps identity
 * verification separate from project authorization, and never reactivates revoked bindings.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/first-dm-pairing
 */

import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { NormalizedFeishuCardAction } from './feishu-normalizer.ts'
import type { CardCallbackResult } from './card-channel.ts'
import type { IncomingImMessage } from './types.ts'
import type { PrivateDmVerifier } from './ingress.ts'
import {
  identifierFamilies,
  personKey,
  type IdentifierFamily,
  type VerifiedPerson,
} from './person-identity.ts'
import {
  dispatchTargetKey,
  formatDispatchTargetLabel,
  type DispatchTarget,
} from './dispatch-target.ts'
import type { GroupDmRouter } from './group-dm-routing.ts'
import type { TaskAuthority } from './task-authority.ts'

/** Storage domain name for first-DM self-service pairing and access requests. */
export const FIRST_DM_PAIRING_DOMAIN_NAME = 'im_first_dm_pairing'

/** Monotonic storage schema version for `im_first_dm_pairing`. */
export const FIRST_DM_PAIRING_SCHEMA_VERSION = 1

/** Lifecycle states for a bounded ungranted access request. */
export const accessRequestStatusSchema = z.enum(['pending', 'approving', 'approved', 'denied', 'expired'])

/** One lifecycle state of an access request. */
export type AccessRequestStatus = z.infer<typeof accessRequestStatusSchema>

/** Durable access request record surviving restarts until decided or expired. */
export const accessRequestRecordSchema = z.object({
  requestId: z.string().min(1),
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1).optional(),
  groupChatId: z.string().min(1).optional(),
  requesterPersonKey: z.string().min(1),
  requesterFamily: z.enum(identifierFamilies),
  requesterSenderId: z.string().min(1),
  dmChatId: z.string().min(1),
  targetKey: z.string().min(1),
  status: accessRequestStatusSchema,
  requestedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  decidedAt: z.string().min(1).nullable(),
  decidedByPersonKey: z.string().min(1).nullable(),
  approvedActorFamily: z.enum(identifierFamilies).nullable().default(null),
  approvedActorSenderId: z.string().min(1).nullable().default(null),
  decisionChannel: z.enum(['card', 'dm_command']).nullable(),
  decisionNote: z.string().nullable(),
  ingressBindingApplied: z.boolean().default(false),
  groupBindingApplied: z.boolean().default(false),
  grantApplied: z.boolean().default(false),
  ownedIngressBinding: z.boolean().optional(),
  ownedGroupBinding: z.boolean().optional(),
  ownedProjectGrant: z.boolean().optional(),
  hadPriorRevokedGrant: z.boolean().default(false),
  uncompensatedEffects: z.boolean().default(false),
  notifiedOwnerChats: z.array(z.string().min(1)).default([]),
}).strict()

/** One persisted access request record. */
export type AccessRequestRecord = z.infer<typeof accessRequestRecordSchema>

/** Terminal outcome recorded for one deduplicated pairing or approval event. */
export const processedPairingOutcomeSchema = z.enum([
  'paired',
  'guidance_sent',
  'access_requested',
  'owner_approved',
  'owner_denied',
  'rejected_revoked',
  'rejected_conflict',
  'rejected_unverified',
  'rejected_unauthorized',
  'rejected_scope_mismatch',
  'rejected_incomplete',
])

/** One recorded pairing event outcome. */
export type ProcessedPairingOutcome = z.infer<typeof processedPairingOutcomeSchema>

/** Durable deduplication record preventing event replay from mutating state or spamming replies. */
export const processedPairingEventSchema = z.object({
  eventKey: z.string().min(1),
  eventId: z.string().min(1),
  chatId: z.string().min(1),
  senderId: z.string().min(1),
  outcome: processedPairingOutcomeSchema,
  requestId: z.string().min(1).nullable(),
  recordedAt: z.string().min(1),
}).strict()

/** One persisted processed pairing event. */
export type ProcessedPairingEventRecord = z.infer<typeof processedPairingEventSchema>

/** Durable storage domain specification for first-DM self-service pairing. */
export const firstDmPairingDomainSpec = defineDomain({
  name: FIRST_DM_PAIRING_DOMAIN_NAME,
  version: FIRST_DM_PAIRING_SCHEMA_VERSION,
  tables: {
    access_requests: domainTable<string, AccessRequestRecord>(accessRequestRecordSchema),
    processed_events: domainTable<string, ProcessedPairingEventRecord>(processedPairingEventSchema),
  },
})

const parsedPersonKeySchema = z.tuple([
  z.literal('feishu'),
  z.string().min(1),
  z.string().min(1),
  z.enum(identifierFamilies),
  z.string().min(1),
])

const cardAccessActionSchema = z.object({
  kind: z.literal('access_request'),
  requestId: z.string().min(1),
  decision: z.enum(['approve', 'deny']),
})

/** Atomic outcome returned by the ingress operator binding authority when activating a paired DM. */
export type PairedBindingActivationOutcome = 'activated' | 'revoked' | 'conflict'

/** Durable checkpoint step reached during two-phase owner approval commitment. */
export type ApprovalCommitStep =
  | 'approving'
  | 'ingress_binding_applied'
  | 'group_binding_applied'
  | 'grant_written_unrecorded'
  | 'grant_applied'
  | 'approved'

/** Summary of startup reconciliation across persisted `pending` and `approving` access requests. */
export interface ApprovalReconciliationSummary {
  readonly reconciledApproved: readonly string[]
  readonly failedClosed: readonly string[]
  readonly deferred: readonly string[]
  readonly expiredScopeMismatch: readonly string[]
}

/** Operator binding payload persisted to ingress storage once a private DM pairing is verified. */
export interface PersistPairedOperatorBindingInput {
  readonly provider: 'feishu'
  readonly appId: string
  readonly tenantId: string
  readonly chatId: string
  readonly senderId: string
  readonly senderFamily: IdentifierFamily
  readonly operatorId: string
  readonly targetTenantId: string
  readonly verifiedChatType: 'p2p'
  /** Optional durable enrollment claim ID stamped on newly created bindings so rollback only deletes rows owned by this claim. */
  readonly claimId?: string | undefined
}

/** Platform collaborators supplied by the gateway to verify chats, persist bindings, and deliver notices. */
export interface FirstDmPairingGatewayDeps {
  /** Provider-backed 1:1 `p2p` chat verifier; absence fails closed. */
  readonly verifyPrivateDmChat: PrivateDmVerifier['verifyPrivateDmChat']
  /** Returns true when `chatId` has ever been observed as a group chat in ingress storage. */
  readonly hasObservedGroupChat: (chatId: string) => boolean
  /**
   * Returns true when any operator binding for this sender in `(provider, appId, tenantId)`
   * (either on `chatId` or previously revoked for this sender) is durably revoked.
   */
  readonly hasRevokedOperatorBinding: (candidates: readonly VerifiedPerson[], chatId: string) => boolean
  /**
   * Optional check returning true when an active operator binding already exists for one of
   * `candidates` on `chatId`. Used to snapshot ownership before Phase 1 approval side effects.
   */
  readonly hasActiveOperatorBinding?: ((candidates: readonly VerifiedPerson[], chatId: string) => boolean) | undefined
  /**
   * Atomically persists a newly verified active operator binding into ingress storage.
   * Refuses both reactivation of any revoked row and overwriting an active private binding on another chat.
   */
  readonly persistOperatorBinding: (binding: PersistPairedOperatorBindingInput) => Promise<PairedBindingActivationOutcome>
  /**
   * Optional rollback deleting an unconfirmed active operator binding when a downstream pairing step
   * fails or detects a concurrent revocation/rotation. Never deletes a revoked row.
   */
  readonly rollbackOperatorBinding?: ((binding: PersistPairedOperatorBindingInput) => Promise<void>) | undefined
  /** Sends a bounded text reply to one verified private DM chat. */
  readonly sendDirectText: (chatId: string, text: string) => Promise<{ readonly messageId: string | null }>
  /** Sends a bounded Feishu interactive approval card to one verified owner private DM chat. */
  readonly sendDirectCard?: (chatId: string, card: Readonly<Record<string, JsonValue>>) => Promise<{ readonly messageId: string | null }>
  /** Optional observer invoked immediately after each durable two-phase approval checkpoint write. */
  readonly onApprovalStepPersisted?: ((step: ApprovalCommitStep, record: AccessRequestRecord) => Promise<void> | void) | undefined
}

/** Result of handling an unbound authenticated Feishu `p2p` DM. */
export type UnboundDmPairingResult =
  | { readonly handled: false }
  | {
    readonly handled: true
    readonly outcome: ProcessedPairingOutcome
    readonly requestId: string
    readonly duplicate: boolean
  }

/** Result of inspecting a bound Feishu `p2p` DM for owner approval commands or revocation guards. */
export type BoundDmPairingResult =
  | { readonly handled: false; readonly rejectedReason?: undefined }
  | { readonly handled: false; readonly rejectedReason: string }
  | {
    readonly handled: true
    readonly outcome: ProcessedPairingOutcome
    readonly requestId: string
    readonly duplicate: boolean
  }

/** Result of executing one owner/admin access request decision. */
export interface AccessRequestDecisionResult {
  readonly status:
    | 'approved'
    | 'denied'
    | 'already_decided'
    | 'approval_in_progress'
    | 'scope_mismatch'
    | 'expired'
    | 'not_found'
    | 'unauthorized'
    | 'verification_failed'
    | 'revoked'
    | 'conflict'
  readonly message: string
  readonly record?: AccessRequestRecord | undefined
}

/** Constructor options for {@link SelfServicePairingService}. */
export interface SelfServicePairingServiceOptions {
  readonly domain: Domain<typeof firstDmPairingDomainSpec>
  readonly tasks: TaskAuthority
  readonly groupDm: GroupDmRouter
  readonly defaultOperatorId: string
  readonly targetTenantId: string
  readonly accessRequestTtlMs: number
  readonly now?: (() => Date) | undefined
}

/**
 * Parse whether a private DM message requests project access.
 * Matches explicit bounded commands (`申请访问`, `申请权限`, `/request-access`).
 *
 * @param text - Normalized inbound private DM text.
 * @returns True when the message explicitly requests project access.
 */
export function parseAccessRequestCommand(text: string): boolean {
  const normalized = text.trim().replace(/[。.!！?？]+$/u, '').trim()
  return normalized === '申请访问'
    || normalized === '申请权限'
    || normalized.toLowerCase() === '/request-access'
}

/**
 * Parse an owner private-DM text fallback command to approve or deny a pending access request.
 * Supports `审批通过 <requestId>`, `审批拒绝 <requestId>`, `/approve-access <requestId>`,
 * and `/deny-access <requestId>`.
 *
 * @param text - Normalized inbound private DM text.
 * @returns Parsed decision and request ID, or undefined when the message is not a decision command.
 */
export function parseOwnerAccessDecisionCommand(text: string): {
  readonly decision: 'approve' | 'deny'
  readonly requestId: string
} | undefined {
  const trimmed = text.trim()
  const approveMatch = /^(?:审批通过|通过申请|\/approve-access)\s+([a-zA-Z0-9_-]{4,64})$/u.exec(trimmed)
  if (approveMatch?.[1] !== undefined) {
    return { decision: 'approve', requestId: approveMatch[1] }
  }
  const denyMatch = /^(?:审批拒绝|拒绝申请|\/deny-access)\s+([a-zA-Z0-9_-]{4,64})$/u.exec(trimmed)
  if (denyMatch?.[1] !== undefined) {
    return { decision: 'deny', requestId: denyMatch[1] }
  }
  return undefined
}

function encodeProcessedEventKey(appId: string, tenantId: string, eventId: string): string {
  return JSON.stringify(['feishu', appId, tenantId, eventId])
}

function parseOwnerPersonKey(key: string): VerifiedPerson | undefined {
  try {
    const raw: unknown = JSON.parse(key)
    const parsed = parsedPersonKeySchema.safeParse(raw)
    if (!parsed.success) return undefined
    const [provider, appId, tenantId, family, value] = parsed.data
    return { provider, appId, tenantId, family, value }
  } catch (error) {
    void error
    return undefined
  }
}

function formatBoundedRequesterLabel(family: IdentifierFamily, senderId: string): string {
  const safe = senderId.replace(/[\r\n\t]+/gu, ' ').trim().slice(0, 64)
  return `${family}: ${safe}`
}

/**
 * Build a bounded, secret-free Chinese Feishu interactive card asking a current project owner
 * to approve or deny a pending private-DM access request.
 *
 * @param request - Durable pending access request record.
 * @param target - Configured typed dispatch target for this route.
 * @returns Feishu interactive card JSON payload.
 */
export function buildAccessRequestApprovalCard(
  request: AccessRequestRecord,
  target: DispatchTarget,
): Readonly<Record<string, JsonValue>> {
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '私聊访问权限申请' },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `申请人：\`${formatBoundedRequesterLabel(request.requesterFamily, request.requesterSenderId)}\``,
            `申请编号：\`${request.requestId}\``,
            `适用目标：${formatDispatchTargetLabel(target)}`,
            `过期时间：${request.expiresAt}`,
            `也可在私聊中直接回复 \`审批通过 ${request.requestId}\` 或 \`审批拒绝 ${request.requestId}\`。`,
          ].join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '通过申请' },
            value: {
              kind: 'access_request',
              requestId: request.requestId,
              decision: 'approve',
            },
          },
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: '拒绝申请' },
            value: {
              kind: 'access_request',
              requestId: request.requestId,
              decision: 'deny',
            },
          },
        ],
      },
    ],
  }
}

/**
 * Build the settled replacement card displayed after an owner approves, denies, or expires
 * an access request. Removes action buttons and records the bounded audit state.
 *
 * @param request - Decided or expired durable access request record.
 * @param target - Configured typed dispatch target for this route.
 * @returns Feishu interactive card JSON payload without action buttons.
 */
export function buildAccessRequestSettledCard(
  request: AccessRequestRecord,
  target: DispatchTarget,
): Readonly<Record<string, JsonValue>> {
  const statusLabel = request.status === 'approved'
    ? '已通过'
    : request.status === 'denied'
      ? '已拒绝'
      : request.status === 'expired'
        ? '已过期'
        : request.status === 'approving'
          ? '审批提交中'
          : '待审批'
  const template = request.status === 'approved'
    ? 'green'
    : request.status === 'denied'
      ? 'red'
      : request.status === 'approving'
        ? 'blue'
        : 'grey'
  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `私聊访问权限申请（${statusLabel}）` },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `申请人：\`${formatBoundedRequesterLabel(request.requesterFamily, request.requesterSenderId)}\``,
            `申请编号：\`${request.requestId}\``,
            `适用目标：${formatDispatchTargetLabel(target)}`,
            `审批状态：${statusLabel}`,
            ...(request.decidedAt !== null ? [`处理时间：${request.decidedAt}`] : []),
          ].join('\n'),
        },
      },
    ],
  }
}

function collectEventPersonCandidates(event: IncomingImMessage): VerifiedPerson[] {
  if (event.provider !== 'feishu') return []
  const candidates: VerifiedPerson[] = []
  const seen = new Set<string>()
  const push = (family: IdentifierFamily, value: string | undefined): void => {
    if (value === undefined || value.length === 0) return
    const person: VerifiedPerson = {
      provider: 'feishu',
      appId: event.appId,
      tenantId: event.tenantId,
      family,
      value,
    }
    const key = personKey(person)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(person)
  }
  if (event.senderIds) {
    push('open_id', event.senderIds.open_id)
    push('user_id', event.senderIds.user_id)
    push('union_id', event.senderIds.union_id)
  }
  push(event.senderFamily ?? 'open_id', event.senderId)
  return candidates
}

function collectCardActorCandidates(action: NormalizedFeishuCardAction): VerifiedPerson[] {
  const candidates: VerifiedPerson[] = []
  const seen = new Set<string>()
  const push = (family: IdentifierFamily, value: string | undefined): void => {
    if (value === undefined || value.length === 0) return
    const person: VerifiedPerson = {
      provider: 'feishu',
      appId: action.appId,
      tenantId: action.tenantKey,
      family,
      value,
    }
    const key = personKey(person)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(person)
  }
  push('open_id', action.openId)
  if (action.operatorIds) {
    push('open_id', action.operatorIds.open_id)
    push('user_id', action.operatorIds.user_id)
    push('union_id', action.operatorIds.union_id)
  }
  return candidates
}

/**
 * Durable first-DM self-service pairing and owner-approved access request coordinator.
 *
 * First-DM contract:
 * - An authenticated first `p2p` DM from a participant with an active project grant pairs only
 *   and never executes the model. Subsequent DMs and allowlisted group tasks reuse the binding.
 * - An authenticated first `p2p` DM from a participant without a project grant never executes
 *   the model and never reveals project content; it guides the user to reply `申请访问` for
 *   scoped owner approval.
 * - Explicitly revoked pairings never reactivate automatically on new DMs, replays, restarts,
 *   or config boots.
 */
export class SelfServicePairingService {
  private readonly requests: KvTable<string, AccessRequestRecord>
  private readonly processedEvents: KvTable<string, ProcessedPairingEventRecord>
  private readonly tasks: TaskAuthority
  private readonly groupDm: GroupDmRouter
  private readonly defaultOperatorId: string
  private readonly targetTenantId: string
  private readonly accessRequestTtlMs: number
  private readonly now: () => Date
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param options - Open pairing domain, project authority, group-to-DM router, and bounded TTL.
   */
  constructor(options: SelfServicePairingServiceOptions) {
    this.requests = options.domain.table('access_requests')
    this.processedEvents = options.domain.table('processed_events')
    this.tasks = options.tasks
    this.groupDm = options.groupDm
    this.defaultOperatorId = options.defaultOperatorId
    this.targetTenantId = options.targetTenantId
    this.accessRequestTtlMs = options.accessRequestTtlMs
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Return the exact `(provider, appId, tenantId)` namespace enforced by this pairing service.
   *
   * @returns Deployment namespace identity.
   */
  expectedNamespace(): { readonly provider: 'feishu'; readonly appId: string; readonly tenantId: string } {
    const person = this.tasks.boundRoute().person
    return { provider: person.provider, appId: person.appId, tenantId: person.tenantId }
  }

  /**
   * Read one persisted access request by ID.
   *
   * @param requestId - Access request identifier.
   * @returns Stored record, or undefined if absent.
   */
  getRequest(requestId: string): AccessRequestRecord | undefined {
    return this.requests.get(requestId)
  }

  /**
   * Snapshot all persisted access requests.
   *
   * @returns Stored access request records.
   */
  listRequests(): readonly AccessRequestRecord[] {
    return Array.from(this.requests.entries(), ([, record]) => record)
  }

  /**
   * Check whether one Feishu event ID has already been durably processed by self-service pairing.
   *
   * @param appId - Feishu application ID.
   * @param tenantId - Feishu enterprise tenant ID.
   * @param eventId - Feishu event ID.
   * @returns Stored deduplication record, or undefined if unseen.
   */
  getProcessedEvent(appId: string, tenantId: string, eventId: string): ProcessedPairingEventRecord | undefined {
    return this.processedEvents.get(encodeProcessedEventKey(appId, tenantId, eventId))
  }

  /**
   * Whether any access request for one of `candidates` is currently in the durable two-phase
   * `'approving'` state or retains uncompensated effects from a failed approval. Callers MUST
   * suppress model execution and DM/group/scheduled dispatch while this returns true.
   *
   * @param candidates - Verified person identity candidates for the sender.
   * @returns True when an incomplete or uncompensated enrollment exists for any candidate.
   */
  hasIncompleteEnrollment(candidates: readonly VerifiedPerson[]): boolean {
    if (candidates.length === 0) return false
    const keys = new Set(candidates.map(personKey))
    for (const [, record] of this.requests.entries()) {
      if ((record.status === 'approving' || record.uncompensatedEffects) && keys.has(record.requesterPersonKey)) {
        return true
      }
    }
    return false
  }

  /**
   * Reconcile persisted access requests on startup before accepting inbound platform events.
   * Expires stale or scope-mismatched `pending` requests, retries compensation for any failed
   * records with `uncompensatedEffects`, and drives `'approving'` records forward idempotently
   * (or compensates owned effects fail-closed when scope/owner/revocation no longer permits approval).
   *
   * @param deps - Gateway verification, binding persistence, and outbound reply collaborators.
   * @returns Summary of reconciled, failed-closed, deferred, and expired records.
   */
  reconcileApprovingRequests(deps: FirstDmPairingGatewayDeps): Promise<ApprovalReconciliationSummary> {
    return this.enqueue(async () => {
      const reconciledApproved: string[] = []
      const failedClosed: string[] = []
      const deferred: string[] = []
      const expiredScopeMismatch: string[] = []
      const now = this.now()
      const nowMs = now.getTime()

      for (const [, record] of this.requests.entries()) {
        if (record.status === 'pending') {
          if (!this.matchesCurrentScope(record)) {
            const note = record.projectCode === undefined || record.groupChatId === undefined
              ? 'legacy_unscoped_rejected'
              : 'scope_mismatch'
            await this.requests.put(record.requestId, {
              ...record,
              status: 'expired',
              decidedAt: now.toISOString(),
              decisionNote: note,
            })
            expiredScopeMismatch.push(record.requestId)
          } else if (Date.parse(record.expiresAt) <= nowMs) {
            await this.requests.put(record.requestId, {
              ...record,
              status: 'expired',
              decidedAt: now.toISOString(),
              decisionNote: 'expired',
            })
          }
          continue
        }

        if (record.status !== 'approving' && record.uncompensatedEffects) {
          const baseNote = (record.decisionNote ?? 'reconcile_compensated').replace(/_fenced$/u, '')
          const retried = await this.compensateAndFailClosed(record, deps, baseNote)
          if (retried.uncompensatedEffects) {
            deferred.push(record.requestId)
          } else {
            failedClosed.push(record.requestId)
          }
          continue
        }

        if (record.status !== 'approving') continue

        if (!this.matchesCurrentScope(record)) {
          const note = record.projectCode === undefined || record.groupChatId === undefined
            ? 'reconcile_legacy_unscoped_rejected'
            : 'reconcile_scope_mismatch'
          await this.compensateAndFailClosed(record, deps, note)
          failedClosed.push(record.requestId)
          continue
        }

        const actor = this.resolveApprovingActor(record)
        if (!actor || this.tasks.roleInProject(actor) !== 'owner') {
          await this.compensateAndFailClosed(record, deps, 'reconcile_owner_revoked')
          failedClosed.push(record.requestId)
          continue
        }

        try {
          const result = await this.completeApprovingRequestUnlocked(
            record,
            actor,
            deps,
            'owner_approved_reconciled',
            false,
          )
          if (result.status === 'approved') {
            reconciledApproved.push(record.requestId)
          } else if (result.status === 'verification_failed') {
            deferred.push(record.requestId)
          } else {
            failedClosed.push(record.requestId)
          }
        } catch (error) {
          void error
          deferred.push(record.requestId)
        }
      }

      return { reconciledApproved, failedClosed, deferred, expiredScopeMismatch }
    })
  }

  /**
   * Process an authenticated Feishu `p2p` DM that has no active ingress operator binding.
   * Runs strictly before the legacy unbound-operator rejection and never executes the model.
   *
   * @param event - Normalized inbound Feishu message already checked for size and time window.
   * @param deps - Gateway verification, binding persistence, and outbound reply collaborators.
   * @returns Whether this intake handled the event, along with its bounded outcome and dedupe flag.
   */
  handleUnboundPrivateDm(
    event: IncomingImMessage,
    deps: FirstDmPairingGatewayDeps,
  ): Promise<UnboundDmPairingResult> {
    return this.enqueue(async () => {
      if (event.provider !== 'feishu' || event.chatType !== 'p2p') {
        return { handled: false }
      }
      const expected = this.tasks.boundRoute().person
      if (event.appId !== expected.appId || event.tenantId !== expected.tenantId) {
        return { handled: false }
      }

      const eventKey = encodeProcessedEventKey(event.appId, event.tenantId, event.eventId)
      const previous = this.processedEvents.get(eventKey)
      if (previous !== undefined) {
        return {
          handled: true,
          outcome: previous.outcome,
          requestId: previous.requestId ?? `pair:${event.eventId}`,
          duplicate: true,
        }
      }

      const candidates = collectEventPersonCandidates(event)
      if (candidates.length === 0) {
        return { handled: false }
      }

      if (this.hasIncompleteEnrollment(candidates)) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_incomplete', null)
        return { handled: true, outcome: 'rejected_incomplete', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      // 1. Identity and 1:1 DM channel verification (strictly separate from project access).
      if (
        event.chatId === this.groupDm.config.groupChatId
        || this.groupDm.isObservedGroupChat(event.chatId)
        || deps.hasObservedGroupChat(event.chatId)
      ) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_unverified', null)
        return { handled: true, outcome: 'rejected_unverified', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      const primaryPerson = this.selectCanonicalPerson(candidates)
      const verification = await deps.verifyPrivateDmChat({
        chatId: event.chatId,
        tenantId: event.tenantId,
        memberIdType: primaryPerson.family,
        expectedMemberId: primaryPerson.value,
      })
      if (!verification.verified) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_unverified', null)
        return { handled: true, outcome: 'rejected_unverified', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      // Re-check all mutable authority and binding state immediately after external verification.
      if (
        event.chatId === this.groupDm.config.groupChatId
        || this.groupDm.isObservedGroupChat(event.chatId)
        || deps.hasObservedGroupChat(event.chatId)
      ) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_unverified', null)
        return { handled: true, outcome: 'rejected_unverified', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      if (this.hasIncompleteEnrollment(candidates)) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_incomplete', null)
        return { handled: true, outcome: 'rejected_incomplete', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      // 2. Explicit revocation guard: never silently reactivate on new DM, replay, or restart.
      const revokedDmBinding = candidates.some(candidate => this.groupDm.getBinding(candidate)?.status === 'revoked')
      if (revokedDmBinding || deps.hasRevokedOperatorBinding(candidates, event.chatId)) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_revoked', null)
        await this.sendBestEffort(
          deps,
          event.chatId,
          '当前账号的一对一私聊配对已被管理员撤销，不会自动重新启用。如需恢复，请联系项目管理员处理。',
        )
        return { handled: true, outcome: 'rejected_revoked', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      // 3. Different-chat non-overwrite guard: ordinary messages never replace an existing active pairing.
      const activeExisting = candidates
        .map(candidate => this.groupDm.getBinding(candidate))
        .find(record => record !== undefined && record.status === 'active')
      if (activeExisting !== undefined && activeExisting.dmChatId !== event.chatId) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_conflict', null)
        await this.sendBestEffort(
          deps,
          event.chatId,
          '当前账号已绑定其他一对一私聊会话，普通消息不会覆盖已有配对。如需更换绑定，请联系项目管理员。',
        )
        return { handled: true, outcome: 'rejected_conflict', requestId: `pair:${event.eventId}`, duplicate: false }
      }

      // 4. Project access check (separate from identity verification).
      const role = this.tasks.roleInProject(primaryPerson)
      if (role === 'owner' || role === 'reader') {
        const targetKey = dispatchTargetKey(this.groupDm.config.target)
        const pairingClaimId = `pair:${event.eventId}`
        const operatorBindingInput: PersistPairedOperatorBindingInput = {
          provider: 'feishu',
          appId: primaryPerson.appId,
          tenantId: primaryPerson.tenantId,
          chatId: event.chatId,
          senderId: primaryPerson.value,
          senderFamily: primaryPerson.family,
          operatorId: this.defaultOperatorId,
          targetTenantId: this.targetTenantId,
          verifiedChatType: 'p2p',
          claimId: pairingClaimId,
        }
        const ingressOutcome = await deps.persistOperatorBinding(operatorBindingInput)
        if (ingressOutcome === 'revoked') {
          await this.recordProcessedEvent(eventKey, event, 'rejected_revoked', null)
          await this.sendBestEffort(
            deps,
            event.chatId,
            '当前账号的一对一私聊配对已被管理员撤销，不会自动重新启用。如需恢复，请联系项目管理员处理。',
          )
          return { handled: true, outcome: 'rejected_revoked', requestId: `pair:${event.eventId}`, duplicate: false }
        }
        if (ingressOutcome === 'conflict') {
          await this.recordProcessedEvent(eventKey, event, 'rejected_conflict', null)
          await this.sendBestEffort(
            deps,
            event.chatId,
            '当前账号已绑定其他一对一私聊会话，普通消息不会覆盖已有配对。如需更换绑定，请联系项目管理员。',
          )
          return { handled: true, outcome: 'rejected_conflict', requestId: `pair:${event.eventId}`, duplicate: false }
        }

        let groupOutcome: Awaited<ReturnType<GroupDmRouter['activateSelfServiceBinding']>>
        try {
          groupOutcome = await this.groupDm.activateSelfServiceBinding({
            person: primaryPerson,
            dmChatId: event.chatId,
            allowedTargets: [targetKey],
          })
        } catch (error) {
          await deps.rollbackOperatorBinding?.(operatorBindingInput)
          throw error
        }
        if (groupOutcome.outcome === 'revoked') {
          await deps.rollbackOperatorBinding?.(operatorBindingInput)
          await this.recordProcessedEvent(eventKey, event, 'rejected_revoked', null)
          await this.sendBestEffort(
            deps,
            event.chatId,
            '当前账号的一对一私聊配对已被管理员撤销，不会自动重新启用。如需恢复，请联系项目管理员处理。',
          )
          return { handled: true, outcome: 'rejected_revoked', requestId: `pair:${event.eventId}`, duplicate: false }
        }
        if (groupOutcome.outcome === 'conflict') {
          await deps.rollbackOperatorBinding?.(operatorBindingInput)
          await this.recordProcessedEvent(eventKey, event, 'rejected_conflict', null)
          await this.sendBestEffort(
            deps,
            event.chatId,
            '当前账号已绑定其他一对一私聊会话，普通消息不会覆盖已有配对。如需更换绑定，请联系项目管理员。',
          )
          return { handled: true, outcome: 'rejected_conflict', requestId: `pair:${event.eventId}`, duplicate: false }
        }

        const pairingId = `pair:${event.eventId}`
        await this.recordProcessedEvent(eventKey, event, 'paired', pairingId)
        await this.sendBestEffort(
          deps,
          event.chatId,
          '一对一私聊已完成自动配对，本条消息仅用于配对，未触发模型执行。后续在项目群里 @机器人 发起任务时，详细结果将发送至此私聊；现在也可以直接在此私聊中继续对话。',
        )
        return { handled: true, outcome: 'paired', requestId: pairingId, duplicate: false }
      }

      // 5. Ungranted participant: never execute model, never reveal project content.
      if (!parseAccessRequestCommand(event.text)) {
        const guidanceId = `guide:${event.eventId}`
        await this.recordProcessedEvent(eventKey, event, 'guidance_sent', guidanceId)
        await this.sendBestEffort(
          deps,
          event.chatId,
          '当前账号尚未获得访问权限，本条消息未触发模型执行。如需申请访问，请在此一对一私聊中回复「申请访问」，等待项目管理员审批。',
        )
        return { handled: true, outcome: 'guidance_sent', requestId: guidanceId, duplicate: false }
      }

      const request = await this.createOrReuseAccessRequest(primaryPerson, event.chatId, deps)
      await this.recordProcessedEvent(eventKey, event, 'access_requested', request.record.requestId)
      const requesterNotice = request.reused
        ? `已存在待审批的访问申请（编号：${request.record.requestId}），请等待项目管理员处理。审批通过前不会执行模型或访问任何项目内容。`
        : request.record.notifiedOwnerChats.length > 0
          ? `已提交访问申请（编号：${request.record.requestId}），并已通知项目管理员审批。审批通过前不会执行模型或访问任何项目内容。`
          : `已记录访问申请（编号：${request.record.requestId}），当前暂无可送达的项目管理员私聊，请联系项目管理员在私聊中审批。审批通过前不会执行模型或访问任何项目内容。`
      await this.sendBestEffort(deps, event.chatId, requesterNotice)
      return {
        handled: true,
        outcome: 'access_requested',
        requestId: request.record.requestId,
        duplicate: false,
      }
    })
  }

  /**
   * Inspect an already-bound Feishu `p2p` DM for:
   * - revoked group-to-DM binding guard (fails closed without reactivating or invoking the model),
   * - owner DM approval/denial fallback commands (`审批通过 <id>` / `审批拒绝 <id>`).
   * Ordinary non-command DMs from active bound participants return `{ handled: false }` unchanged.
   *
   * @param event - Normalized inbound Feishu `p2p` message that matched an active operator binding.
   * @param deps - Gateway verification, binding persistence, and outbound reply collaborators.
   * @returns Handled command outcome, fail-closed rejection, or pass-through to normal DM execution.
   */
  handleBoundPrivateDm(
    event: IncomingImMessage,
    deps: FirstDmPairingGatewayDeps,
  ): Promise<BoundDmPairingResult> {
    return this.enqueue(async () => {
      if (event.provider !== 'feishu' || event.chatType !== 'p2p') {
        return { handled: false }
      }
      const expected = this.tasks.boundRoute().person
      if (event.appId !== expected.appId || event.tenantId !== expected.tenantId) {
        return { handled: false }
      }
      const candidates = collectEventPersonCandidates(event)
      if (candidates.some(candidate => this.groupDm.getBinding(candidate)?.status === 'revoked')) {
        return {
          handled: false,
          rejectedReason: 'Private DM pairing has been revoked for this participant',
        }
      }
      if (this.hasIncompleteEnrollment(candidates)) {
        return {
          handled: false,
          rejectedReason: 'Private DM enrollment is incomplete; awaiting approval reconciliation',
        }
      }
      // Deduplicate webhook retries of any event already settled by first-DM pairing or approval intake
      // so a retry of the initial pairing DM never triggers a model turn once the binding is active.
      const eventKey = encodeProcessedEventKey(event.appId, event.tenantId, event.eventId)
      const previous = this.processedEvents.get(eventKey)
      if (previous !== undefined) {
        return {
          handled: true,
          outcome: previous.outcome,
          requestId: previous.requestId ?? `pair:${event.eventId}`,
          duplicate: true,
        }
      }
      const command = parseOwnerAccessDecisionCommand(event.text)
      if (!command) {
        return { handled: false }
      }

      const actor = this.selectOwnerOrCanonicalPerson(candidates)
      if (
        event.chatId === this.groupDm.config.groupChatId
        || this.groupDm.isObservedGroupChat(event.chatId)
        || deps.hasObservedGroupChat(event.chatId)
      ) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_unverified', command.requestId)
        return { handled: true, outcome: 'rejected_unverified', requestId: command.requestId, duplicate: false }
      }
      const verifiedActorDm = await deps.verifyPrivateDmChat({
        chatId: event.chatId,
        tenantId: event.tenantId,
        memberIdType: actor.family,
        expectedMemberId: actor.value,
      })
      if (!verifiedActorDm.verified) {
        await this.recordProcessedEvent(eventKey, event, 'rejected_unverified', command.requestId)
        return { handled: true, outcome: 'rejected_unverified', requestId: command.requestId, duplicate: false }
      }

      const decision = await this.decideAccessRequestUnlocked({
        requestId: command.requestId,
        decision: command.decision,
        actor,
        channel: 'dm_command',
        deps,
      })
      const outcome: ProcessedPairingOutcome = decision.status === 'approved'
        ? 'owner_approved'
        : decision.status === 'denied'
          ? 'owner_denied'
          : decision.status === 'unauthorized'
            ? 'rejected_unauthorized'
            : decision.status === 'revoked'
              ? 'rejected_revoked'
              : decision.status === 'conflict'
                ? 'rejected_conflict'
                : decision.status === 'scope_mismatch'
                  ? 'rejected_scope_mismatch'
                  : decision.status === 'approval_in_progress'
                    ? 'rejected_incomplete'
                    : 'rejected_unverified'
      await this.recordProcessedEvent(eventKey, event, outcome, command.requestId)
      await this.sendBestEffort(deps, event.chatId, decision.message)
      return {
        handled: true,
        outcome,
        requestId: command.requestId,
        duplicate: false,
      }
    })
  }

  /**
   * Handle a Feishu interactive card callback with `actionValue.kind === 'access_request'`.
   * Verifies exact app/tenant namespace, live owner 1:1 DM chat, and live `owner` project authority
   * before approving or denying the durable access request.
   *
   * @param action - Normalized Feishu interactive card callback.
   * @param deps - Gateway verification, binding persistence, and outbound reply collaborators.
   * @returns Bounded Chinese toast and settled replacement card when decided.
   */
  handleCardAction(
    action: NormalizedFeishuCardAction,
    deps: FirstDmPairingGatewayDeps,
  ): Promise<CardCallbackResult> {
    return this.enqueue(async () => {
      const parsedAction = cardAccessActionSchema.safeParse(action.actionValue)
      if (!parsedAction.success) {
        return { success: false, toast: '无效的访问审批卡片参数。' }
      }
      const expected = this.tasks.boundRoute().person
      if (action.appId !== expected.appId || action.tenantKey !== expected.tenantId) {
        return { success: false, toast: '卡片所属应用或租户与当前部署不匹配。' }
      }
      if (
        action.chatId === this.groupDm.config.groupChatId
        || this.groupDm.isObservedGroupChat(action.chatId)
        || deps.hasObservedGroupChat(action.chatId)
      ) {
        return { success: false, toast: '只能在项目管理员已验证的一对一私聊中处理访问审批。' }
      }
      const actorCandidates = collectCardActorCandidates(action)
      if (actorCandidates.length === 0) {
        return { success: false, toast: '无法验证当前审批人身份。' }
      }
      const actor = this.selectOwnerOrCanonicalPerson(actorCandidates)
      const verifiedOwnerChat = await deps.verifyPrivateDmChat({
        chatId: action.chatId,
        tenantId: action.tenantKey,
        memberIdType: actor.family,
        expectedMemberId: actor.value,
      })
      if (!verifiedOwnerChat.verified) {
        return { success: false, toast: '审批会话未能通过一对一私聊校验，已拒绝处理。' }
      }

      const result = await this.decideAccessRequestUnlocked({
        requestId: parsedAction.data.requestId,
        decision: parsedAction.data.decision,
        actor,
        channel: 'card',
        deps,
      })
      const updatedCard = result.record !== undefined && (
        result.status === 'approved'
        || result.status === 'denied'
        || result.status === 'already_decided'
        || result.status === 'expired'
        || (result.status === 'scope_mismatch' && result.record.status === 'expired')
      )
        ? buildAccessRequestSettledCard(result.record, this.groupDm.config.target)
        : undefined
      const success = result.status === 'approved'
        || result.status === 'denied'
        || result.status === 'already_decided'
      return {
        success,
        toast: result.message,
        ...(updatedCard !== undefined ? { card: updatedCard } : {}),
      }
    })
  }

  /**
   * Explicitly approve or deny a pending access request on behalf of a verified actor.
   * Serialized, idempotent, auditable, and rechecks live owner authority and 1:1 DM verification.
   *
   * @param params - Request ID, decision, acting verified person, channel, and gateway collaborators.
   * @returns Decision result and durable record when present.
   */
  decideAccessRequest(params: {
    readonly requestId: string
    readonly decision: 'approve' | 'deny'
    readonly actor: VerifiedPerson
    readonly channel: 'card' | 'dm_command'
    readonly deps: FirstDmPairingGatewayDeps
  }): Promise<AccessRequestDecisionResult> {
    return this.enqueue(() => this.decideAccessRequestUnlocked(params))
  }

  private async decideAccessRequestUnlocked(params: {
    readonly requestId: string
    readonly decision: 'approve' | 'deny'
    readonly actor: VerifiedPerson
    readonly channel: 'card' | 'dm_command'
    readonly deps: FirstDmPairingGatewayDeps
  }): Promise<AccessRequestDecisionResult> {
    const scope = this.currentScope()
    if (
      params.actor.appId !== scope.appId
      || params.actor.tenantId !== scope.tenantId
      || this.tasks.roleInProject(params.actor) !== 'owner'
    ) {
      return { status: 'unauthorized', message: '只有当前项目管理员可以审批访问申请。' }
    }

    const request = this.requests.get(params.requestId)
    if (!request) {
      return { status: 'not_found', message: `未找到访问申请（编号：${params.requestId}）。` }
    }
    if (request.appId !== scope.appId || request.tenantId !== scope.tenantId) {
      return { status: 'not_found', message: `未找到访问申请（编号：${params.requestId}）。` }
    }

    const now = this.now()
    if (!this.matchesCurrentScope(request)) {
      const note = request.projectCode === undefined || request.groupChatId === undefined
        ? 'legacy_unscoped_rejected'
        : 'scope_mismatch'
      let rejectedRecord = request
      if (request.status === 'pending') {
        rejectedRecord = {
          ...request,
          status: 'expired',
          decidedAt: now.toISOString(),
          decisionNote: note,
        }
        await this.requests.put(rejectedRecord.requestId, rejectedRecord)
      } else if (request.status === 'approving') {
        rejectedRecord = await this.compensateAndFailClosed(request, params.deps, `reconcile_${note}`)
      }
      return {
        status: 'scope_mismatch',
        record: rejectedRecord,
        message: `该访问申请（编号：${request.requestId}）所属项目、群聊或目标配置已变更，无法继续审批，请申请人重新发起。`,
      }
    }

    if (request.status === 'approved' || request.status === 'denied') {
      const label = request.status === 'approved' ? '已通过' : '已拒绝'
      return {
        status: 'already_decided',
        record: request,
        message: `该访问申请（编号：${request.requestId}）此前${label}，无需重复处理。`,
      }
    }

    if (request.status === 'approving') {
      if (params.decision === 'deny') {
        return {
          status: 'approval_in_progress',
          record: request,
          message: `该访问申请（编号：${request.requestId}）已进入通过提交阶段，不能再拒绝。`,
        }
      }
      return this.completeApprovingRequestUnlocked(request, params.actor, params.deps, 'owner_approved', false)
    }

    if (request.status === 'expired' || Date.parse(request.expiresAt) <= now.getTime()) {
      const expiredRecord: AccessRequestRecord = request.status === 'expired'
        ? request
        : {
          ...request,
          status: 'expired',
          decidedAt: now.toISOString(),
          decisionNote: 'expired',
        }
      if (request.status !== 'expired') {
        await this.requests.put(expiredRecord.requestId, expiredRecord)
      }
      return {
        status: 'expired',
        record: expiredRecord,
        message: `该访问申请（编号：${request.requestId}）已过期，请申请人重新发起。`,
      }
    }

    const actorKey = personKey(params.actor)
    const decidedAt = now.toISOString()

    if (params.decision === 'deny') {
      const denied: AccessRequestRecord = {
        ...request,
        status: 'denied',
        decidedAt,
        decidedByPersonKey: actorKey,
        approvedActorFamily: null,
        approvedActorSenderId: null,
        decisionChannel: params.channel,
        decisionNote: 'owner_denied',
      }
      await this.requests.put(denied.requestId, denied)
      if (
        denied.dmChatId !== this.groupDm.config.groupChatId
        && !this.groupDm.isObservedGroupChat(denied.dmChatId)
        && !params.deps.hasObservedGroupChat(denied.dmChatId)
      ) {
        await this.sendBestEffort(
          params.deps,
          denied.dmChatId,
          `您的访问申请（编号：${denied.requestId}）未获通过。`,
        )
      }
      return {
        status: 'denied',
        record: denied,
        message: `已拒绝访问申请（编号：${denied.requestId}）。`,
      }
    }

    const requester: VerifiedPerson = {
      provider: 'feishu',
      appId: request.appId,
      tenantId: request.tenantId,
      family: request.requesterFamily,
      value: request.requesterSenderId,
    }
    if (
      request.dmChatId === this.groupDm.config.groupChatId
      || this.groupDm.isObservedGroupChat(request.dmChatId)
      || params.deps.hasObservedGroupChat(request.dmChatId)
    ) {
      return { status: 'verification_failed', record: request, message: '申请人目标会话不是合法的一对一私聊，审批已拒绝。' }
    }
    const existingBinding = this.groupDm.getBinding(requester)
    if (existingBinding?.status === 'revoked' || params.deps.hasRevokedOperatorBinding([requester], request.dmChatId)) {
      return { status: 'revoked', record: request, message: '该账号的私聊配对已被撤销，无法通过普通申请重新启用。' }
    }
    if (existingBinding?.status === 'active' && existingBinding.dmChatId !== request.dmChatId) {
      return { status: 'conflict', record: request, message: '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。' }
    }

    const verifiedRequesterDm = await params.deps.verifyPrivateDmChat({
      chatId: request.dmChatId,
      tenantId: request.tenantId,
      memberIdType: requester.family,
      expectedMemberId: requester.value,
    })
    if (!verifiedRequesterDm.verified) {
      return { status: 'verification_failed', record: request, message: '申请人一对一私聊校验未通过，未能授予访问权限。' }
    }

    // Post-verification immediate recheck: catch any owner demotion, expiry, scope change,
    // revocation, or binding rotation that happened while verifyPrivateDmChat was pending.
    if (this.tasks.roleInProject(params.actor) !== 'owner') {
      return { status: 'unauthorized', message: '只有当前项目管理员可以审批访问申请。' }
    }
    const latest = this.requests.get(params.requestId)
    if (!latest || latest.appId !== scope.appId || latest.tenantId !== scope.tenantId) {
      return { status: 'not_found', message: `未找到访问申请（编号：${params.requestId}）。` }
    }
    if (!this.matchesCurrentScope(latest)) {
      const expiredMismatch: AccessRequestRecord = {
        ...latest,
        status: 'expired',
        decidedAt: this.now().toISOString(),
        decisionNote: 'scope_mismatch',
      }
      await this.requests.put(expiredMismatch.requestId, expiredMismatch)
      return {
        status: 'scope_mismatch',
        record: expiredMismatch,
        message: `该访问申请（编号：${latest.requestId}）所属项目、群聊或目标配置已变更，无法继续审批，请申请人重新发起。`,
      }
    }
    if (latest.status === 'approved' || latest.status === 'denied') {
      const label = latest.status === 'approved' ? '已通过' : '已拒绝'
      return {
        status: 'already_decided',
        record: latest,
        message: `该访问申请（编号：${latest.requestId}）此前${label}，无需重复处理。`,
      }
    }
    if (latest.status === 'approving') {
      return this.completeApprovingRequestUnlocked(latest, params.actor, params.deps, 'owner_approved', true)
    }
    const postVerifyNow = this.now()
    if (latest.status === 'expired' || Date.parse(latest.expiresAt) <= postVerifyNow.getTime()) {
      const expiredRecord: AccessRequestRecord = latest.status === 'expired'
        ? latest
        : {
          ...latest,
          status: 'expired',
          decidedAt: postVerifyNow.toISOString(),
          decisionNote: 'expired',
        }
      if (latest.status !== 'expired') {
        await this.requests.put(expiredRecord.requestId, expiredRecord)
      }
      return {
        status: 'expired',
        record: expiredRecord,
        message: `该访问申请（编号：${latest.requestId}）已过期，请申请人重新发起。`,
      }
    }
    if (
      latest.dmChatId === this.groupDm.config.groupChatId
      || this.groupDm.isObservedGroupChat(latest.dmChatId)
      || params.deps.hasObservedGroupChat(latest.dmChatId)
    ) {
      return { status: 'verification_failed', record: latest, message: '申请人目标会话不是合法的一对一私聊，审批已拒绝。' }
    }
    const postVerifyBinding = this.groupDm.getBinding(requester)
    if (postVerifyBinding?.status === 'revoked' || params.deps.hasRevokedOperatorBinding([requester], latest.dmChatId)) {
      return { status: 'revoked', record: latest, message: '该账号的私聊配对已被撤销，无法通过普通申请重新启用。' }
    }
    if (postVerifyBinding?.status === 'active' && postVerifyBinding.dmChatId !== latest.dmChatId) {
      return { status: 'conflict', record: latest, message: '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。' }
    }

    // Phase 1 durable decision commit before any side effect so crashes can reconcile forward,
    // contradictory denials are rejected once approval is durably committed, and exact ownership
    // of every effect created by this enrollment is recorded for safe fail-closed compensation.
    const ownedIngressBinding = !(params.deps.hasActiveOperatorBinding?.([requester], latest.dmChatId) ?? false)
    const ownedGroupBinding = postVerifyBinding === undefined
    const ownedProjectGrant = this.tasks.roleInProject(requester) === 'absent'
    const hadPriorRevokedGrant = latest.projectCode !== undefined
      && this.tasks.hasRevokedReader(latest.projectCode, requester)
    const approving: AccessRequestRecord = {
      ...latest,
      status: 'approving',
      decidedAt: postVerifyNow.toISOString(),
      decidedByPersonKey: actorKey,
      approvedActorFamily: params.actor.family,
      approvedActorSenderId: params.actor.value,
      decisionChannel: params.channel,
      decisionNote: 'owner_approving',
      ingressBindingApplied: false,
      groupBindingApplied: false,
      grantApplied: false,
      ownedIngressBinding,
      ownedGroupBinding,
      ownedProjectGrant,
      hadPriorRevokedGrant,
      uncompensatedEffects: false,
    }
    await this.requests.put(approving.requestId, approving)
    await params.deps.onApprovalStepPersisted?.('approving', approving)

    return this.completeApprovingRequestUnlocked(approving, params.actor, params.deps, 'owner_approved', true)
  }

  private async completeApprovingRequestUnlocked(
    record: AccessRequestRecord,
    actor: VerifiedPerson,
    deps: FirstDmPairingGatewayDeps,
    approvedNote: 'owner_approved' | 'owner_approved_reconciled',
    alreadyVerified: boolean,
  ): Promise<AccessRequestDecisionResult> {
    let current = record
    const requester: VerifiedPerson = {
      provider: 'feishu',
      appId: current.appId,
      tenantId: current.tenantId,
      family: current.requesterFamily,
      value: current.requesterSenderId,
    }
    const failClosed = async (
      status: 'revoked' | 'conflict' | 'scope_mismatch' | 'unauthorized',
      note: string,
      message: string,
    ): Promise<AccessRequestDecisionResult> => {
      const failedRecord = await this.compensateAndFailClosed(current, deps, note)
      return { status, record: failedRecord, message }
    }

    if (!alreadyVerified) {
      if (!this.matchesCurrentScope(current)) {
        return failClosed(
          'scope_mismatch',
          'reconcile_scope_mismatch',
          `该访问申请（编号：${current.requestId}）所属项目、群聊或目标配置已变更，无法继续审批，请申请人重新发起。`,
        )
      }
      if (this.tasks.roleInProject(actor) !== 'owner') {
        return failClosed(
          'unauthorized',
          'reconcile_owner_revoked',
          '只有当前项目管理员可以审批访问申请。',
        )
      }
      if (
        current.dmChatId === this.groupDm.config.groupChatId
        || this.groupDm.isObservedGroupChat(current.dmChatId)
        || deps.hasObservedGroupChat(current.dmChatId)
      ) {
        return { status: 'verification_failed', record: current, message: '申请人目标会话不是合法的一对一私聊，审批已拒绝。' }
      }
      const existing = this.groupDm.getBinding(requester)
      if (existing?.status === 'revoked' || deps.hasRevokedOperatorBinding([requester], current.dmChatId)) {
        return failClosed(
          'revoked',
          'reconcile_revoked',
          '该账号的私聊配对已被撤销，无法通过普通申请重新启用。',
        )
      }
      if (existing?.status === 'active' && existing.dmChatId !== current.dmChatId) {
        return failClosed(
          'conflict',
          'reconcile_conflict',
          '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。',
        )
      }
      const verified = await deps.verifyPrivateDmChat({
        chatId: current.dmChatId,
        tenantId: current.tenantId,
        memberIdType: requester.family,
        expectedMemberId: requester.value,
      })
      if (!verified.verified) {
        return { status: 'verification_failed', record: current, message: '申请人一对一私聊校验未通过，未能授予访问权限。' }
      }
      if (!this.matchesCurrentScope(current)) {
        return failClosed(
          'scope_mismatch',
          'reconcile_scope_mismatch',
          `该访问申请（编号：${current.requestId}）所属项目、群聊或目标配置已变更，无法继续审批，请申请人重新发起。`,
        )
      }
      if (this.tasks.roleInProject(actor) !== 'owner') {
        return failClosed(
          'unauthorized',
          'reconcile_owner_revoked',
          '只有当前项目管理员可以审批访问申请。',
        )
      }
      const afterVerifyBinding = this.groupDm.getBinding(requester)
      if (afterVerifyBinding?.status === 'revoked' || deps.hasRevokedOperatorBinding([requester], current.dmChatId)) {
        return failClosed(
          'revoked',
          'reconcile_revoked',
          '该账号的私聊配对已被撤销，无法通过普通申请重新启用。',
        )
      }
      if (afterVerifyBinding?.status === 'active' && afterVerifyBinding.dmChatId !== current.dmChatId) {
        return failClosed(
          'conflict',
          'reconcile_conflict',
          '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。',
        )
      }
    }

    // Phase 2 ordered idempotent apply:
    // Step 2a: ingress binding (atomic no-reactivation / no-overwrite, stamped with claimId)
    const ingressOutcome = await deps.persistOperatorBinding({
      provider: 'feishu',
      appId: requester.appId,
      tenantId: requester.tenantId,
      chatId: current.dmChatId,
      senderId: requester.value,
      senderFamily: requester.family,
      operatorId: this.defaultOperatorId,
      targetTenantId: this.targetTenantId,
      verifiedChatType: 'p2p',
      claimId: current.requestId,
    })
    if (ingressOutcome === 'revoked') {
      return failClosed(
        'revoked',
        'rejected_revoked',
        '该账号的私聊配对已被撤销，无法通过普通申请重新启用。',
      )
    }
    if (ingressOutcome === 'conflict') {
      return failClosed(
        'conflict',
        'rejected_conflict',
        '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。',
      )
    }
    if (!current.ingressBindingApplied) {
      current = { ...current, ingressBindingApplied: true }
      await this.requests.put(current.requestId, current)
      await deps.onApprovalStepPersisted?.('ingress_binding_applied', current)
    }

    // Step 2b: group-to-DM binding (atomic no-reactivation / no-overwrite, stamped with claimId)
    if (!current.groupBindingApplied) {
      const groupOutcome = await this.groupDm.activateSelfServiceBinding({
        person: requester,
        dmChatId: current.dmChatId,
        allowedTargets: [current.targetKey],
        claimId: current.requestId,
      })
      if (groupOutcome.outcome === 'revoked') {
        return failClosed(
          'revoked',
          'rejected_revoked',
          '该账号的私聊配对已被撤销，无法通过普通申请重新启用。',
        )
      }
      if (groupOutcome.outcome === 'conflict') {
        return failClosed(
          'conflict',
          'rejected_conflict',
          '该账号已绑定其他一对一私聊会话，无法覆盖已有配对。',
        )
      }
      current = { ...current, groupBindingApplied: true }
      await this.requests.put(current.requestId, current)
      await deps.onApprovalStepPersisted?.('group_binding_applied', current)
    }

    // Step 2c: project reader grant (applied last with atomic claimId so only this claim can compensate it)
    if (!current.grantApplied) {
      if (this.tasks.roleInProject(actor) !== 'owner') {
        return failClosed(
          'unauthorized',
          'reconcile_owner_revoked',
          '只有当前项目管理员可以审批访问申请。',
        )
      }
      const preGrantBinding = this.groupDm.getBinding(requester)
      if (preGrantBinding?.status === 'revoked' || deps.hasRevokedOperatorBinding([requester], current.dmChatId)) {
        return failClosed(
          'revoked',
          'rejected_revoked',
          '该账号的私聊配对已被撤销，无法通过普通申请重新启用。',
        )
      }
      await this.tasks.enrollReader(actor, requester, { claimId: current.requestId })
      await deps.onApprovalStepPersisted?.('grant_written_unrecorded', current)
      current = { ...current, grantApplied: true }
      await this.requests.put(current.requestId, current)
      await deps.onApprovalStepPersisted?.('grant_applied', current)
    }

    // Step 2d: final durable approval state (lifts incomplete-enrollment suppression)
    const approved: AccessRequestRecord = {
      ...current,
      status: 'approved',
      decisionNote: approvedNote,
      uncompensatedEffects: false,
    }
    await this.requests.put(approved.requestId, approved)
    await deps.onApprovalStepPersisted?.('approved', approved)

    await this.sendBestEffort(
      deps,
      approved.dmChatId,
      `您的访问申请（编号：${approved.requestId}）已获项目管理员通过，一对一私聊配对已生效。现在可以在项目群里 @机器人 发起任务，详细结果将发送至此私聊。`,
    )
    return {
      status: 'approved',
      record: approved,
      message: `已通过访问申请（编号：${approved.requestId}）并启用一对一私聊配对。`,
    }
  }

  private async createOrReuseAccessRequest(
    requester: VerifiedPerson,
    dmChatId: string,
    deps: FirstDmPairingGatewayDeps,
  ): Promise<{ readonly record: AccessRequestRecord; readonly reused: boolean }> {
    const now = this.now()
    const nowMs = now.getTime()
    const requesterKey = personKey(requester)
    const scope = this.currentScope()

    let existingPending: AccessRequestRecord | undefined
    for (const [, entry] of this.requests.entries()) {
      if (entry.status !== 'pending') continue
      if (Date.parse(entry.expiresAt) <= nowMs) {
        await this.requests.put(entry.requestId, {
          ...entry,
          status: 'expired',
          decidedAt: now.toISOString(),
          decisionNote: 'expired',
        })
        continue
      }
      if (entry.appId === scope.appId && entry.tenantId === scope.tenantId && !this.matchesCurrentScope(entry)) {
        const note = entry.projectCode === undefined || entry.groupChatId === undefined
          ? 'legacy_unscoped_rejected'
          : 'scope_mismatch'
        await this.requests.put(entry.requestId, {
          ...entry,
          status: 'expired',
          decidedAt: now.toISOString(),
          decisionNote: note,
        })
        continue
      }
      if (
        this.matchesCurrentScope(entry)
        && entry.requesterPersonKey === requesterKey
        && entry.dmChatId === dmChatId
      ) {
        existingPending = entry
      }
    }
    if (existingPending !== undefined) {
      return { record: existingPending, reused: true }
    }

    const requestId = `ar_${randomBytes(6).toString('hex')}`
    const requestedAt = now.toISOString()
    const expiresAt = new Date(nowMs + this.accessRequestTtlMs).toISOString()
    const draft: AccessRequestRecord = {
      requestId,
      provider: 'feishu',
      appId: requester.appId,
      tenantId: requester.tenantId,
      projectCode: scope.projectCode,
      groupChatId: scope.groupChatId,
      requesterPersonKey: requesterKey,
      requesterFamily: requester.family,
      requesterSenderId: requester.value,
      dmChatId,
      targetKey: scope.targetKey,
      status: 'pending',
      requestedAt,
      expiresAt,
      decidedAt: null,
      decidedByPersonKey: null,
      approvedActorFamily: null,
      approvedActorSenderId: null,
      decisionChannel: null,
      decisionNote: null,
      ingressBindingApplied: false,
      groupBindingApplied: false,
      grantApplied: false,
      hadPriorRevokedGrant: false,
      uncompensatedEffects: false,
      notifiedOwnerChats: [],
    }
    await this.requests.put(draft.requestId, draft)

    const notifiedOwnerChats = await this.notifyAuthorizedOwners(draft, deps)
    if (notifiedOwnerChats.length > 0) {
      const updated: AccessRequestRecord = { ...draft, notifiedOwnerChats }
      await this.requests.put(updated.requestId, updated)
      return { record: updated, reused: false }
    }
    return { record: draft, reused: false }
  }

  private currentScope(): {
    readonly appId: string
    readonly tenantId: string
    readonly projectCode: string
    readonly groupChatId: string
    readonly targetKey: string
  } {
    const route = this.tasks.boundRoute()
    return {
      appId: route.person.appId,
      tenantId: route.person.tenantId,
      projectCode: route.projectCode,
      groupChatId: this.groupDm.config.groupChatId,
      targetKey: dispatchTargetKey(this.groupDm.config.target),
    }
  }

  private matchesCurrentScope(request: AccessRequestRecord): boolean {
    const scope = this.currentScope()
    return request.appId === scope.appId
      && request.tenantId === scope.tenantId
      && request.projectCode !== undefined
      && request.groupChatId !== undefined
      && request.projectCode === scope.projectCode
      && request.groupChatId === scope.groupChatId
      && request.targetKey === scope.targetKey
  }

  private resolveApprovingActor(record: AccessRequestRecord): VerifiedPerson | undefined {
    if (record.approvedActorFamily !== null && record.approvedActorSenderId !== null) {
      return {
        provider: 'feishu',
        appId: record.appId,
        tenantId: record.tenantId,
        family: record.approvedActorFamily,
        value: record.approvedActorSenderId,
      }
    }
    return record.decidedByPersonKey !== null
      ? parseOwnerPersonKey(record.decidedByPersonKey)
      : undefined
  }

  private async compensateAndFailClosed(
    record: AccessRequestRecord,
    deps: FirstDmPairingGatewayDeps,
    note: string,
  ): Promise<AccessRequestRecord> {
    const requester: VerifiedPerson = {
      provider: 'feishu',
      appId: record.appId,
      tenantId: record.tenantId,
      family: record.requesterFamily,
      value: record.requesterSenderId,
    }

    // Ownership snapshots are recorded in Phase 1 and atomic `claimId` tags are written with
    // each mutation. For legacy `approving` rows that lack ownership snapshots or projectCode,
    // ownership is ambiguous: never blindly delete rows; retain the `uncompensatedEffects` fence.
    const hasUnambiguousOwnership = record.ownedProjectGrant !== undefined
      && record.ownedGroupBinding !== undefined
      && record.ownedIngressBinding !== undefined
    if (!hasUnambiguousOwnership) {
      const fencedRecord: AccessRequestRecord = {
        ...record,
        status: 'expired',
        decidedAt: this.now().toISOString(),
        decisionNote: `${note}_fenced`,
        uncompensatedEffects: true,
      }
      await this.requests.put(fencedRecord.requestId, fencedRecord)
      return fencedRecord
    }

    const ownsGrant = record.ownedProjectGrant
    const ownsGroupBinding = record.ownedGroupBinding
    const ownsIngressBinding = record.ownedIngressBinding

    let grantCompensated = !ownsGrant
    let groupCompensated = !ownsGroupBinding
    let ingressCompensated = !ownsIngressBinding

    // 1. Compensate any project reader grant atomically claimed by `record.requestId`
    //    (including when crash occurred after enrollReader persisted and before grantApplied=true).
    //    Independent enrollments for the same person carry no matching claimId and survive intact.
    if (ownsGrant) {
      if (record.projectCode !== undefined) {
        try {
          await this.tasks.rollbackEnrolledReader(record.projectCode, requester, {
            claimId: record.requestId,
            restoreRevokedTombstone: record.hadPriorRevokedGrant,
          })
          grantCompensated = true
        } catch (error) {
          void error
          grantCompensated = false
        }
      } else {
        grantCompensated = false
      }
    }

    // 2. Compensate any active group-to-DM binding atomically claimed by `record.requestId`
    //    (never deletes revoked rows, rotated rows, or independent same-chat replacements).
    if (ownsGroupBinding) {
      try {
        await this.groupDm.rollbackSelfServiceBinding({
          person: requester,
          dmChatId: record.dmChatId,
          claimId: record.requestId,
        })
        groupCompensated = true
      } catch (error) {
        void error
        groupCompensated = false
      }
    }

    // 3. Compensate any active ingress operator binding atomically claimed by `record.requestId`
    //    (never deletes revoked rows or independent same-chat replacements).
    if (ownsIngressBinding) {
      if (deps.rollbackOperatorBinding !== undefined) {
        try {
          await deps.rollbackOperatorBinding({
            provider: 'feishu',
            appId: record.appId,
            tenantId: record.tenantId,
            chatId: record.dmChatId,
            senderId: record.requesterSenderId,
            senderFamily: record.requesterFamily,
            operatorId: this.defaultOperatorId,
            targetTenantId: this.targetTenantId,
            verifiedChatType: 'p2p',
            claimId: record.requestId,
          })
          ingressCompensated = true
        } catch (error) {
          void error
          ingressCompensated = false
        }
      } else {
        const ingressStillActive = deps.hasActiveOperatorBinding?.([requester], record.dmChatId)
          ?? record.ingressBindingApplied
        ingressCompensated = !ingressStillActive
      }
    }

    const allCompensated = grantCompensated && groupCompensated && ingressCompensated
    const failedRecord: AccessRequestRecord = {
      ...record,
      status: 'expired',
      decidedAt: this.now().toISOString(),
      decisionNote: allCompensated ? note : `${note}_fenced`,
      grantApplied: grantCompensated ? false : record.grantApplied,
      groupBindingApplied: groupCompensated ? false : record.groupBindingApplied,
      ingressBindingApplied: ingressCompensated ? false : record.ingressBindingApplied,
      uncompensatedEffects: !allCompensated,
    }
    await this.requests.put(failedRecord.requestId, failedRecord)
    return failedRecord
  }

  private async notifyAuthorizedOwners(
    request: AccessRequestRecord,
    deps: FirstDmPairingGatewayDeps,
  ): Promise<string[]> {
    const notified: string[] = []
    const seenChats = new Set<string>()
    const route = this.tasks.boundRoute()
    const routeOwnerKey = personKey(route.person)
    const card = buildAccessRequestApprovalCard(request, this.groupDm.config.target)
    const fallbackText = [
      '收到一条私聊访问权限申请：',
      `申请人：${formatBoundedRequesterLabel(request.requesterFamily, request.requesterSenderId)}`,
      `申请编号：${request.requestId}`,
      `适用目标：${formatDispatchTargetLabel(this.groupDm.config.target)}`,
      `过期时间：${request.expiresAt}`,
      `请在此私聊回复「审批通过 ${request.requestId}」或「审批拒绝 ${request.requestId}」。`,
    ].join('\n')

    for (const ownerKey of this.tasks.ownerPersonKeys()) {
      const owner = parseOwnerPersonKey(ownerKey)
      if (!owner || owner.appId !== request.appId || owner.tenantId !== request.tenantId) continue
      const activeBinding = this.groupDm.getBindingByPersonKey(ownerKey)
      const candidateChatId = activeBinding?.status === 'active'
        ? activeBinding.dmChatId
        : (ownerKey === routeOwnerKey ? route.chatId : undefined)
      if (candidateChatId === undefined || candidateChatId.length === 0 || seenChats.has(candidateChatId)) {
        continue
      }
      if (
        candidateChatId === this.groupDm.config.groupChatId
        || candidateChatId === request.dmChatId
        || this.groupDm.isObservedGroupChat(candidateChatId)
        || deps.hasObservedGroupChat(candidateChatId)
      ) {
        continue
      }
      const verified = await deps.verifyPrivateDmChat({
        chatId: candidateChatId,
        tenantId: request.tenantId,
        memberIdType: owner.family,
        expectedMemberId: owner.value,
      })
      if (!verified.verified) continue
      seenChats.add(candidateChatId)
      try {
        if (deps.sendDirectCard) {
          await deps.sendDirectCard(candidateChatId, card)
        } else {
          await deps.sendDirectText(candidateChatId, fallbackText)
        }
        notified.push(candidateChatId)
      } catch (cardError) {
        void cardError
        if (deps.sendDirectCard) {
          try {
            await deps.sendDirectText(candidateChatId, fallbackText)
            notified.push(candidateChatId)
          } catch (textError) {
            void textError
          }
        }
      }
    }
    return notified
  }

  private selectCanonicalPerson(candidates: readonly VerifiedPerson[]): VerifiedPerson {
    for (const candidate of candidates) {
      if (this.groupDm.getBinding(candidate) !== undefined) return candidate
    }
    for (const candidate of candidates) {
      if (this.tasks.roleInProject(candidate) !== 'absent') return candidate
    }
    const first = candidates[0]
    if (!first) throw new Error('Expected at least one Feishu sender identity candidate')
    return first
  }

  private selectOwnerOrCanonicalPerson(candidates: readonly VerifiedPerson[]): VerifiedPerson {
    for (const candidate of candidates) {
      if (this.tasks.roleInProject(candidate) === 'owner') return candidate
    }
    return this.selectCanonicalPerson(candidates)
  }

  private async recordProcessedEvent(
    eventKey: string,
    event: IncomingImMessage,
    outcome: ProcessedPairingOutcome,
    requestId: string | null,
  ): Promise<void> {
    await this.processedEvents.put(eventKey, {
      eventKey,
      eventId: event.eventId,
      chatId: event.chatId,
      senderId: event.senderId,
      outcome,
      requestId,
      recordedAt: this.now().toISOString(),
    })
  }

  private async sendBestEffort(
    deps: FirstDmPairingGatewayDeps,
    chatId: string,
    text: string,
  ): Promise<void> {
    try {
      await deps.sendDirectText(chatId, text)
    } catch (error) {
      void error
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}

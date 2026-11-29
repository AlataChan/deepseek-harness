/**
 * Stage 3 manager-approved widened text publication workflow.
 * Orchestrates fail-closed content checks, durable single-use manager approvals bound to exact
 * task/version/destination/text identity, pre-send live rechecks, stable idempotency keys,
 * and explicit settlement of uncertain deliveries.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-workflow
 */

import { randomUUID } from 'node:crypto'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { FeishuAmbiguousTimeoutError, FeishuOutboundError } from './feishu-outbound.ts'
import {
  evaluateLivePublicationAuthorization,
  validatePublicationContent,
  verifyApprovalChannelAuthorization,
  verifyManagerApprovalCallback,
  type ApprovalChannelAuthorizationResult,
} from './publication-policy.ts'
import { PublicationStorageError, type TextPublicationStorage } from './publication-storage.ts'
import {
  deriveApprovalPromptIdempotencyKey,
  derivePublicationBindingDigest,
  derivePublicationIdempotencyKey,
  encodePublicationScopeKey,
  parsePublicationApprovalId,
  parsePublicationId,
  type ManagerApprovalCallback,
  type ProjectCode,
  type PublicationAudienceResolver,
  type PublicationChatKind,
  type PublicationContentRequest,
  type PublicationDenialCode,
  type PublicationDestination,
  type PublicationGrantDirectory,
  type PublicationId,
  type PublicationSendSerializer,
  type PublicationSourceReadabilityChecker,
  type PublicationState,
  type PublicationTaskId,
  type PublicationTaskReader,
  type PublicationTextSender,
  type ResultVersion,
  type SnapshotVersion,
  type TextPublicationRecord,
  type TextPublicationSendOutcome,
  type VerifiedPerson,
} from './publication-types.ts'
import type { FeishuAppId, FeishuChatId, FeishuTenantId, TargetTenantId } from './types.ts'

/** Explicit typed dependencies connecting the Stage 3 text publication workflow to host authorities. */
export interface ManagerTextPublicationWorkflowDeps {
  readonly storage: TextPublicationStorage
  readonly grants: PublicationGrantDirectory
  readonly tasks: PublicationTaskReader
  readonly audience: PublicationAudienceResolver
  readonly sources: PublicationSourceReadabilityChecker
  readonly sender: PublicationTextSender
  readonly serializer?: PublicationSendSerializer | undefined
  readonly now?: (() => number) | undefined
}

/** Input required to open a manager-approved widened text publication request. */
export interface RequestTextPublicationInput {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly targetTenantId: TargetTenantId
  readonly projectCode: ProjectCode
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly sourceSnapshotVersion: SnapshotVersion
  readonly sourceRefs: readonly string[]
  readonly content: PublicationContentRequest
  readonly destination: PublicationDestination
  readonly requester: VerifiedPerson
  readonly designatedManager: VerifiedPerson
  readonly approvalChannel: {
    readonly chatId: FeishuChatId
    readonly chatKind: PublicationChatKind
  }
}

/** Outcome of submitting a publication request for manager approval. */
export type RequestPublicationResult =
  | {
    readonly ok: true
    readonly record: TextPublicationRecord
    readonly deduplicated: boolean
  }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
  }

/** Outcome of processing an authenticated manager approval or rejection callback. */
export type ManagerDecisionResult =
  | {
    readonly ok: true
    readonly decision: 'approved' | 'rejected'
    readonly record: TextPublicationRecord
  }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
  }

/** Outcome of attempting to dispatch one approved or retry-pending publication. */
export type DispatchPublicationResult =
  | {
    readonly ok: true
    readonly status: 'sent' | 'already_sent'
    readonly record: TextPublicationRecord
  }
  | {
    readonly ok: false
    readonly status: PublicationState | 'not_found'
    readonly code?: PublicationDenialCode | undefined
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
  }

/** Input required to settle an uncertain publication delivery explicitly. */
export interface SettleUncertainDeliveryInput {
  readonly publicationId: PublicationId
  readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
  readonly settledBy: VerifiedPerson
  readonly reason: string
  readonly platformMessageId?: string | null | undefined
}

/** Outcome of explicit operator settlement for an uncertain publication delivery. */
export type SettleUncertainDeliveryResult =
  | {
    readonly ok: true
    readonly record: TextPublicationRecord
  }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
  }

/** Input required to explicitly reconcile an uncertain approval prompt send. */
export interface ReconcileUncertainApprovalPromptInput {
  readonly publicationId: PublicationId
  readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
  readonly settledBy: VerifiedPerson
  readonly reason: string
  readonly openMessageId?: string | null | undefined
}

/** Outcome of explicit operator reconciliation for an uncertain approval prompt send. */
export type ReconcileUncertainApprovalPromptResult =
  | {
    readonly ok: true
    readonly record: TextPublicationRecord
  }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
  }

const APPROVAL_SUPPRESS_ON_DENIAL: ReadonlySet<PublicationDenialCode> = new Set([
  'manager_revoked',
  'approver_lacks_manager_grant',
  'approval_channel_unauthorized',
  'requester_revoked',
  'destination_revoked',
  'destination_changed',
  'task_unavailable',
  'version_changed',
  'summary_changed',
])

class InProcessScopeSerializer implements PublicationSendSerializer {
  private readonly queues = new Map<string, Promise<unknown>>()

  async runExclusive<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(scopeKey)
    const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(work)
    this.queues.set(scopeKey, run)
    try {
      return await run
    } finally {
      if (this.queues.get(scopeKey) === run) {
        this.queues.delete(scopeKey)
      }
    }
  }
}

function formatThrownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeThrownSendError(error: unknown): TextPublicationSendOutcome {
  if (error instanceof FeishuAmbiguousTimeoutError) {
    return { kind: 'uncertain', error: error.message }
  }
  if (error instanceof FeishuOutboundError) {
    return {
      kind: 'definite_failure',
      retryable: error.code === 429,
      error: error.message,
      code: error.code,
    }
  }
  return {
    kind: 'uncertain',
    error: `Unexpected outbound send error; delivery outcome is uncertain: ${formatThrownError(error)}`,
  }
}

/**
 * Orchestrator for Stage 3 manager-approved widened text publication.
 * All external authorities are injected through explicit typed ports so the workflow
 * stays decoupled from Stage 2 intake, Room, runtime, and outbox internals.
 */
export class ManagerTextPublicationWorkflow {
  private readonly storage: TextPublicationStorage
  private readonly grants: PublicationGrantDirectory
  private readonly tasks: PublicationTaskReader
  private readonly audience: PublicationAudienceResolver
  private readonly sources: PublicationSourceReadabilityChecker
  private readonly sender: PublicationTextSender
  private readonly serializer: PublicationSendSerializer
  private readonly now: () => number

  /**
   * @param deps - Explicit storage, policy authority ports, outbound sender, and optional serializer/clock.
   */
  constructor(deps: ManagerTextPublicationWorkflowDeps) {
    this.storage = deps.storage
    this.grants = deps.grants
    this.tasks = deps.tasks
    this.audience = deps.audience
    this.sources = deps.sources
    this.sender = deps.sender
    this.serializer = deps.serializer ?? new InProcessScopeSerializer()
    this.now = deps.now ?? Date.now
  }

  /**
   * Validate a publication request against content, grant, task, audience, and source policies,
   * then durably create (or deduplicate) a `pending_approval` record bound to the exact
   * verified manager, task, version, destination, and immutable text.
   *
   * @param input - Typed publication request parameters.
   * @returns Created/deduplicated pending record, or a fail-closed denial.
   */
  async requestPublication(input: RequestTextPublicationInput): Promise<RequestPublicationResult> {
    if (
      input.requester.appId !== input.appId
      || input.requester.tenantId !== input.tenantId
      || input.designatedManager.appId !== input.appId
      || input.designatedManager.tenantId !== input.tenantId
    ) {
      return {
        ok: false,
        code: 'tenant_or_app_mismatch',
        reason: 'Requester or designated manager belongs to a different app or tenant',
      }
    }

    const config = this.storage.getConfig()
    const contentCheck = validatePublicationContent(input.content, config.maxSummaryBytes)
    if (!contentCheck.ok) {
      return contentCheck
    }

    const auth = await evaluateLivePublicationAuthorization({
      phase: 'request',
      provider: input.provider,
      appId: input.appId,
      tenantId: input.tenantId,
      targetTenantId: input.targetTenantId,
      projectCode: input.projectCode,
      taskId: input.taskId,
      resultVersion: input.resultVersion,
      sourceSnapshotVersion: input.sourceSnapshotVersion,
      sourceRefs: input.sourceRefs,
      summaryText: contentCheck.summaryText,
      summarySha256: contentCheck.summarySha256,
      destination: input.destination,
      requester: input.requester,
      designatedManager: input.designatedManager,
      approvalChannel: input.approvalChannel,
      grants: this.grants,
      tasks: this.tasks,
      audience: this.audience,
      sources: this.sources,
    })
    if (!auth.ok) {
      return auth
    }

    const bindingIdentity = {
      provider: input.provider,
      appId: input.appId,
      tenantId: input.tenantId,
      targetTenantId: input.targetTenantId,
      managerPersonKey: input.designatedManager.personKey,
      projectCode: input.projectCode,
      taskId: input.taskId,
      resultVersion: input.resultVersion,
      sourceSnapshotVersion: input.sourceSnapshotVersion,
      destination: input.destination,
      summarySha256: contentCheck.summarySha256,
    } as const

    const scopeKey = encodePublicationScopeKey(bindingIdentity)
    const nowMs = this.now()
    const existing = this.storage.findActiveByScopeKey(scopeKey, nowMs)
    if (existing) {
      if (
        existing.requester.personKey === input.requester.personKey
        && existing.approvalChannel.chatId === input.approvalChannel.chatId
        && existing.approvalChannel.chatKind === input.approvalChannel.chatKind
      ) {
        return { ok: true, record: existing, deduplicated: true }
      }
      return {
        ok: false,
        code: 'invalid_state_transition',
        reason: 'A conflicting active publication already exists for this exact publication binding',
      }
    }

    const approvalBindingDigest = derivePublicationBindingDigest(bindingIdentity)
    const idempotencyKey = derivePublicationIdempotencyKey(bindingIdentity)
    const approvalId = parsePublicationApprovalId(randomUUID())
    const promptIdempotencyKey = deriveApprovalPromptIdempotencyKey({
      approvalId,
      approvalBindingDigest,
      chatId: input.approvalChannel.chatId,
      chatKind: input.approvalChannel.chatKind,
    })

    const record: TextPublicationRecord = {
      publicationId: parsePublicationId(randomUUID()),
      approvalId,
      scopeKey,
      provider: input.provider,
      appId: input.appId,
      tenantId: input.tenantId,
      targetTenantId: input.targetTenantId,
      projectCode: input.projectCode,
      taskId: input.taskId,
      resultVersion: input.resultVersion,
      sourceSnapshotVersion: input.sourceSnapshotVersion,
      sourceRefs: [...input.sourceRefs],
      contentKind: 'text_summary',
      summaryText: contentCheck.summaryText,
      summarySha256: contentCheck.summarySha256,
      originConversation: auth.liveTask.originConversation,
      destination: input.destination,
      requester: input.requester,
      designatedManager: input.designatedManager,
      approvalChannel: {
        chatId: input.approvalChannel.chatId,
        chatKind: input.approvalChannel.chatKind,
        promptState: 'pending',
        promptIdempotencyKey,
        promptAttempts: 0,
        promptLastAttemptAt: null,
        promptLastError: null,
        openMessageId: null,
        publishedAt: null,
      },
      approvalBindingDigest,
      idempotencyKey,
      state: 'pending_approval',
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + config.approvalTtlMs,
      approvedAt: null,
      approvalReceipt: null,
      attempts: 0,
      lastAttemptAt: null,
      sentAt: null,
      platformMessageId: null,
      denialCode: null,
      lastError: null,
      settlement: null,
      auditTrail: [{
        at: nowMs,
        event: 'publication_requested',
        actorPersonKey: input.requester.personKey,
        code: null,
        detail: `Requested manager approval for task ${input.taskId} version ${input.resultVersion} to ${input.destination.chatId} (${auth.verifiedRecipientCount} verified recipients)`,
      }],
    }

    const persisted = await this.storage.createPending(record, nowMs)
    return { ok: true, record: persisted, deduplicated: false }
  }

  /**
   * Bind the platform message ID returned when the manager approval prompt is posted.
   * Callbacks are rejected fail-closed until this message identity is durably bound.
   *
   * @param input - Publication identifier, platform openMessageId, optional timestamp, and optional claimed attempt.
   * @returns Updated pending publication record.
   */
  bindApprovalPrompt(input: {
    readonly publicationId: PublicationId
    readonly openMessageId: string
    readonly publishedAt?: number | undefined
    readonly expectedAttempt?: number | undefined
  }): Promise<TextPublicationRecord> {
    return this.storage.bindApprovalPrompt(
      input.publicationId,
      input.openMessageId,
      input.publishedAt ?? this.now(),
      input.expectedAttempt,
    )
  }

  /**
   * Run an operation under this workflow's exclusive per-publication serialization lock
   * so approval prompt sends, revocations, callbacks, and dispatches never interleave.
   *
   * @param publicationId - Guarded publication scope.
   * @param work - Critical section to run exclusively.
   * @returns Resolution of the critical section.
   */
  runExclusive<T>(publicationId: PublicationId, work: () => Promise<T>): Promise<T> {
    return this.serializer.runExclusive(publicationId, work)
  }

  /**
   * Read the workflow's current epoch timestamp in milliseconds.
   *
   * @returns Current timestamp from the configured clock.
   */
  nowMs(): number {
    return this.now()
  }

  /**
   * Recheck live manager authorization and exact private DM ownership before sending an approval card.
   *
   * @param record - Pending publication record whose approval channel is about to receive summary text.
   * @returns Authorization success or fail-closed denial distinguishing suppress versus hold.
   */
  verifyApprovalChannel(record: TextPublicationRecord): Promise<ApprovalChannelAuthorizationResult> {
    return verifyApprovalChannelAuthorization({
      appId: record.appId,
      tenantId: record.tenantId,
      projectCode: record.projectCode,
      destination: record.destination,
      designatedManager: record.designatedManager,
      approvalChannel: {
        chatId: record.approvalChannel.chatId,
        chatKind: record.approvalChannel.chatKind,
      },
      grants: this.grants,
    })
  }

  /**
   * Explicitly reconcile an uncertain approval prompt delivery after verifying that the
   * reconciling actor holds an active manager grant for the publication's project and destination.
   *
   * @param input - Reconciliation outcome, verified settling manager, diagnostic reason, and optional message ID.
   * @returns Reconciled publication record, or a fail-closed denial.
   */
  reconcileUncertainApprovalPrompt(
    input: ReconcileUncertainApprovalPromptInput,
  ): Promise<ReconcileUncertainApprovalPromptResult> {
    return this.serializer.runExclusive(input.publicationId, async () => {
      const current = this.storage.get(input.publicationId)
      if (!current) {
        return {
          ok: false,
          code: 'approval_not_found',
          reason: 'Unknown publication identifier',
        }
      }
      if (current.state !== 'pending_approval' || current.approvalChannel.promptState !== 'uncertain') {
        return {
          ok: false,
          code: 'invalid_state_transition',
          reason: `Only pending publications with uncertain prompt delivery can be reconciled; got state=${current.state}, promptState=${current.approvalChannel.promptState}`,
          record: current,
        }
      }
      if (
        input.settledBy.appId !== current.appId
        || input.settledBy.tenantId !== current.tenantId
      ) {
        return {
          ok: false,
          code: 'tenant_or_app_mismatch',
          reason: 'Settling manager belongs to a different app or tenant',
          record: current,
        }
      }

      const managerCheck = await this.verifyActiveManagerGrantForPerson(current, input.settledBy)
      if (!managerCheck.ok) {
        return {
          ok: false,
          code: managerCheck.code,
          reason: managerCheck.reason,
          record: current,
        }
      }

      const nowMs = this.now()
      if (nowMs >= current.expiresAt) {
        const expired = await this.storage.markExpired(current.publicationId, nowMs)
        return {
          ok: false,
          code: 'approval_expired',
          reason: 'Approval prompt has expired and cannot be reconciled for delivery',
          record: expired,
        }
      }
      try {
        const updated = await this.storage.reconcileUncertainApprovalPrompt(current.publicationId, {
          outcome: input.outcome,
          actorPersonKey: input.settledBy.personKey,
          reason: input.reason,
          openMessageId: input.openMessageId ?? null,
          nowMs,
        })
        return { ok: true, record: updated }
      } catch (error) {
        if (error instanceof PublicationStorageError && (
          error.code === 'invalid_state_transition' || error.code === 'max_attempts_exhausted'
        )) {
          return {
            ok: false,
            code: error.code,
            reason: error.message,
            record: current,
          }
        }
        throw error
      }
    })
  }

  /**
   * Validate and atomically consume an authenticated manager approval or rejection callback.
   * Rejects foreign actors, cross-group replays, stale/expired/replayed callbacks, and mutated
   * text/version/destination bindings while keeping legitimate pending records uncorrupted on spoofed clicks.
   *
   * @param callback - Platform-authenticated manager callback payload.
   * @returns Updated approved/rejected record, or a fail-closed denial.
   */
  async submitManagerDecision(callback: ManagerApprovalCallback): Promise<ManagerDecisionResult> {
    const initial = this.storage.findByApprovalId(callback.approvalId)
    if (!initial) {
      return {
        ok: false,
        code: 'approval_not_found',
        reason: 'Unknown publication approval identifier',
      }
    }

    return this.serializer.runExclusive(initial.publicationId, async () => {
      const current = this.storage.get(initial.publicationId)
      /* v8 ignore next -- record exists because publicationId was resolved from storage above. */
      if (!current) return { ok: false, code: 'approval_not_found', reason: 'Unknown publication approval identifier' }

      const nowMs = this.now()
      const callbackAlreadyConsumed = this.storage.hasConsumedCallback(callback.callbackEventId)
      const verified = verifyManagerApprovalCallback({
        record: current,
        callback,
        nowMs,
        callbackAlreadyConsumed,
      })

      if (!verified.ok) {
        if (verified.code === 'approval_expired' && current.state === 'pending_approval') {
          const expired = await this.storage.markExpired(current.publicationId, nowMs)
          return { ok: false, code: 'approval_expired', reason: verified.reason, record: expired }
        }
        return { ok: false, code: verified.code, reason: verified.reason, record: current }
      }

      if (callback.decision === 'reject') {
        const managerCheck = await this.verifyActiveManagerGrant(current)
        if (!managerCheck.ok) {
          const suppressed = await this.storage.suppress(current.publicationId, {
            code: managerCheck.code,
            reason: managerCheck.reason,
            actorPersonKey: callback.actor.personKey,
            nowMs,
          })
          return { ok: false, code: managerCheck.code, reason: managerCheck.reason, record: suppressed }
        }
        return this.commitApprovalDecision(
          current,
          callback,
          'reject',
          nowMs,
          'Manager explicitly rejected widened text publication',
        )
      }

      const auth = await evaluateLivePublicationAuthorization({
        phase: 'approval',
        provider: current.provider,
        appId: current.appId,
        tenantId: current.tenantId,
        targetTenantId: current.targetTenantId,
        projectCode: current.projectCode,
        taskId: current.taskId,
        resultVersion: current.resultVersion,
        sourceSnapshotVersion: current.sourceSnapshotVersion,
        sourceRefs: current.sourceRefs,
        summaryText: current.summaryText,
        summarySha256: current.summarySha256,
        destination: current.destination,
        requester: current.requester,
        designatedManager: current.designatedManager,
        approvalChannel: {
          chatId: current.approvalChannel.chatId,
          chatKind: current.approvalChannel.chatKind,
        },
        grants: this.grants,
        tasks: this.tasks,
        audience: this.audience,
        sources: this.sources,
      })

      if (!auth.ok) {
        if (APPROVAL_SUPPRESS_ON_DENIAL.has(auth.code)) {
          const suppressed = await this.storage.suppress(current.publicationId, {
            code: auth.code,
            reason: auth.reason,
            actorPersonKey: callback.actor.personKey,
            nowMs,
          })
          return { ok: false, code: auth.code, reason: auth.reason, record: suppressed }
        }
        return { ok: false, code: auth.code, reason: auth.reason, record: current }
      }

      return this.commitApprovalDecision(
        current,
        callback,
        'approve',
        nowMs,
        `Manager approved exact text version ${current.resultVersion} for ${current.destination.chatId} (${auth.verifiedRecipientCount} verified recipients)`,
      )
    })
  }

  /**
   * Dispatch an `approved_queued` or `retry_pending` text publication after rechecking all live grants,
   * task state, immutable summary digest, complete audience, and source readability under exclusive serialization.
   * Uncertain deliveries are never automatically retried.
   *
   * @param publicationId - Durable publication identifier to dispatch.
   * @returns Delivery result distinguishing confirmed, retryable, uncertain, suppressed, and failed states.
   */
  dispatchPublication(publicationId: PublicationId): Promise<DispatchPublicationResult> {
    return this.serializer.runExclusive(publicationId, async () => {
      const current = this.storage.get(publicationId)
      if (!current) {
        return {
          ok: false,
          status: 'not_found',
          code: 'approval_not_found',
          reason: 'Unknown publication identifier',
        }
      }
      if (current.state === 'sent') {
        return { ok: true, status: 'already_sent', record: current }
      }
      if (current.state === 'uncertain') {
        return {
          ok: false,
          status: 'uncertain',
          code: 'invalid_state_transition',
          reason: 'Uncertain delivery requires explicit settlement before any retry',
          record: current,
        }
      }
      if (current.state !== 'approved_queued' && current.state !== 'retry_pending') {
        return {
          ok: false,
          status: current.state,
          code: 'invalid_state_transition',
          reason: `Publication in state ${current.state} cannot be dispatched`,
          record: current,
        }
      }

      const nowMs = this.now()
      const auth = await evaluateLivePublicationAuthorization({
        phase: 'send',
        provider: current.provider,
        appId: current.appId,
        tenantId: current.tenantId,
        targetTenantId: current.targetTenantId,
        projectCode: current.projectCode,
        taskId: current.taskId,
        resultVersion: current.resultVersion,
        sourceSnapshotVersion: current.sourceSnapshotVersion,
        sourceRefs: current.sourceRefs,
        summaryText: current.summaryText,
        summarySha256: current.summarySha256,
        destination: current.destination,
        requester: current.requester,
        designatedManager: current.designatedManager,
        grants: this.grants,
        tasks: this.tasks,
        audience: this.audience,
        sources: this.sources,
      })

      if (!auth.ok) {
        const suppressed = await this.storage.suppress(publicationId, {
          code: auth.code,
          reason: auth.reason,
          actorPersonKey: null,
          nowMs,
        })
        return {
          ok: false,
          status: 'suppressed',
          code: auth.code,
          reason: auth.reason,
          record: suppressed,
        }
      }

      const claimed = await this.storage.claimForSend(publicationId, nowMs)

      let outcome: TextPublicationSendOutcome
      try {
        outcome = await this.sender.sendText({
          publicationId: claimed.publicationId,
          idempotencyKey: claimed.idempotencyKey,
          appId: claimed.appId,
          tenantId: claimed.tenantId,
          destination: claimed.destination,
          text: claimed.summaryText,
          summarySha256: claimed.summarySha256,
          taskId: claimed.taskId,
          resultVersion: claimed.resultVersion,
          attempt: claimed.attempts,
        })
      } catch (error) {
        outcome = normalizeThrownSendError(error)
      }

      const finishMs = this.now()
      switch (outcome.kind) {
        case 'sent': {
          const cleanId = outcome.platformMessageId.trim()
          if (cleanId === '') {
            const missingReason = 'Outbound sender reported sent without a non-empty platformMessageId'
            const uncertain = await this.storage.recordUncertain(
              claimed.publicationId,
              claimed.attempts,
              missingReason,
              finishMs,
            )
            return {
              ok: false,
              status: 'uncertain',
              reason: missingReason,
              record: uncertain,
            }
          }
          const sent = await this.storage.recordSent(
            claimed.publicationId,
            claimed.attempts,
            cleanId,
            finishMs,
          )
          return { ok: true, status: 'sent', record: sent }
        }
        case 'definite_failure': {
          const settled = await this.storage.recordDefiniteFailure(
            claimed.publicationId,
            claimed.attempts,
            {
              retryable: outcome.retryable,
              error: outcome.error,
              nowMs: finishMs,
            },
          )
          return {
            ok: false,
            status: settled.state,
            ...(settled.denialCode !== null ? { code: settled.denialCode } : {}),
            reason: outcome.error,
            record: settled,
          }
        }
        case 'uncertain': {
          const uncertain = await this.storage.recordUncertain(
            claimed.publicationId,
            claimed.attempts,
            outcome.error,
            finishMs,
          )
          return {
            ok: false,
            status: 'uncertain',
            reason: outcome.error,
            record: uncertain,
          }
        }
        /* v8 ignore next 2 -- closed-union exhaustiveness guard */
        default:
          return assertNever(outcome, 'TextPublicationSendOutcome.kind')
      }
    })
  }

  /**
   * Explicitly suppress a pending or queued publication under the same serialization lock used by dispatch,
   * preventing revocation TOCTOU races between send-time recheck and outbound delivery.
   *
   * @param input - Publication identifier, denial code, diagnostic reason, and optional actor key.
   * @returns Terminal `suppressed` publication record.
   */
  revokeAndSuppress(input: {
    readonly publicationId: PublicationId
    readonly code: PublicationDenialCode
    readonly reason: string
    readonly actorPersonKey?: string | null | undefined
  }): Promise<TextPublicationRecord> {
    return this.serializer.runExclusive(input.publicationId, () =>
      this.storage.suppress(input.publicationId, {
        code: input.code,
        reason: input.reason,
        actorPersonKey: input.actorPersonKey ?? null,
        nowMs: this.now(),
      }))
  }

  /**
   * Reconcile durable publication state on service startup: transition crash-interrupted `in_flight`
   * sends to `uncertain` without auto-replaying them, and expire lapsed `pending_approval` records.
   *
   * @returns Reconciled publication records.
   */
  reconcileStartup(): Promise<readonly TextPublicationRecord[]> {
    return this.storage.reconcileStartup(this.now())
  }

  /**
   * Explicitly settle an `uncertain` delivery after verifying that the settling actor is an active
   * manager with a current publication grant for the record's project and destination.
   *
   * @param input - Settlement outcome, verified settling manager, diagnostic reason, and optional message ID.
   * @returns Settled publication record, or a fail-closed denial.
   */
  settleUncertainDelivery(input: SettleUncertainDeliveryInput): Promise<SettleUncertainDeliveryResult> {
    return this.serializer.runExclusive(input.publicationId, async () => {
      const current = this.storage.get(input.publicationId)
      if (!current) {
        return {
          ok: false,
          code: 'approval_not_found',
          reason: 'Unknown publication identifier',
        }
      }
      if (current.state !== 'uncertain') {
        return {
          ok: false,
          code: 'invalid_state_transition',
          reason: `Only uncertain publications can be settled; current state is ${current.state}`,
          record: current,
        }
      }
      if (
        input.settledBy.appId !== current.appId
        || input.settledBy.tenantId !== current.tenantId
      ) {
        return {
          ok: false,
          code: 'tenant_or_app_mismatch',
          reason: 'Settling manager belongs to a different app or tenant',
          record: current,
        }
      }

      const managerCheck = await this.verifyActiveManagerGrantForPerson(current, input.settledBy)
      if (!managerCheck.ok) {
        return {
          ok: false,
          code: managerCheck.code,
          reason: managerCheck.reason,
          record: current,
        }
      }

      const nowMs = this.now()
      try {
        const updated = await this.storage.settleUncertain(
          current.publicationId,
          {
            outcome: input.outcome,
            settledBy: input.settledBy,
            settledAt: nowMs,
            reason: input.reason,
            platformMessageId: input.platformMessageId ?? null,
          },
          nowMs,
        )
        return { ok: true, record: updated }
      } catch (error) {
        if (error instanceof PublicationStorageError && (
          error.code === 'invalid_state_transition' || error.code === 'max_attempts_exhausted'
        )) {
          return {
            ok: false,
            code: error.code,
            reason: error.message,
            record: current,
          }
        }
        throw error
      }
    })
  }

  private async commitApprovalDecision(
    current: TextPublicationRecord,
    callback: ManagerApprovalCallback,
    decision: 'approve' | 'reject',
    nowMs: number,
    detail: string,
  ): Promise<ManagerDecisionResult> {
    try {
      const updated = await this.storage.recordApprovalDecision(current.publicationId, {
        callback: {
          callbackEventId: callback.callbackEventId,
          publicationId: current.publicationId,
          approvalId: current.approvalId,
          actorPersonKey: callback.actor.personKey,
          decision,
          consumedAt: nowMs,
        },
        nowMs,
        detail,
      })
      return { ok: true, decision: decision === 'approve' ? 'approved' : 'rejected', record: updated }
    } catch (error) {
      if (error instanceof PublicationStorageError && error.code === 'callback_replayed') {
        return { ok: false, code: 'callback_replayed', reason: error.message, record: current }
      }
      throw error
    }
  }

  private verifyActiveManagerGrant(
    record: TextPublicationRecord,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: 'manager_revoked' | 'approver_lacks_manager_grant'; readonly reason: string }> {
    return this.verifyActiveManagerGrantForPerson(record, record.designatedManager)
  }

  private async verifyActiveManagerGrantForPerson(
    record: TextPublicationRecord,
    manager: VerifiedPerson,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: 'manager_revoked' | 'approver_lacks_manager_grant'; readonly reason: string }> {
    try {
      if (!await this.grants.isPersonActive(manager)) {
        return { ok: false, code: 'manager_revoked', reason: 'Manager binding is no longer active' }
      }
      if (!await this.grants.hasManagerPublicationGrant({
        manager,
        projectCode: record.projectCode,
        destination: record.destination,
      })) {
        return {
          ok: false,
          code: 'approver_lacks_manager_grant',
          reason: 'Actor lacks an active manager publication grant for this project and destination',
        }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'manager_revoked', reason: `Manager grant check failed closed: ${formatThrownError(error)}` }
    }
  }
}

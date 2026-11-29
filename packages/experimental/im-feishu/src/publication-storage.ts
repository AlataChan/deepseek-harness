/**
 * Durable domain storage for Stage 3 manager-approved widened text publications,
 * single-use approval callback receipts, crash recovery, and uncertain delivery settlement.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-storage
 */

import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import {
  consumedCallbackRecordSchema,
  publicationSettlementSchema,
  textPublicationConfigSchema,
  textPublicationRecordSchema,
  type ConsumedCallbackRecord,
  type PublicationApprovalId,
  type PublicationAuditEntry,
  type PublicationDenialCode,
  type PublicationId,
  type PublicationSettlement,
  type PublicationState,
  type TextPublicationConfig,
  type TextPublicationRecord,
} from './publication-types.ts'

/** Registered storage domain name for Stage 3 manager-approved text publications. */
export const PUBLICATION_DOMAIN_NAME = 'im_stage3_text_publication'

/** Domain schema version for Stage 3 manager-approved text publication storage. */
export const PUBLICATION_SCHEMA_VERSION = 1

/** Domain declaration for widened text publication records with atomically embedded callback receipts. */
export const textPublicationDomainSpec = defineDomain({
  name: PUBLICATION_DOMAIN_NAME,
  version: PUBLICATION_SCHEMA_VERSION,
  tables: {
    publications: domainTable<string, TextPublicationRecord>(textPublicationRecordSchema),
  },
})

/** Storage-level error code for capacity limits, conflicting bindings, or illegal state transitions. */
export type PublicationStorageErrorCode = PublicationDenialCode | 'capacity_exhausted' | 'conflict'

/** Typed error thrown when a durable publication mutation violates storage invariants. */
export class PublicationStorageError extends Error {
  /** Machine-readable storage failure classification. */
  readonly code: PublicationStorageErrorCode

  /**
   * @param code - Structured failure classification.
   * @param message - Diagnostic explanation without credentials.
   */
  constructor(code: PublicationStorageErrorCode, message: string) {
    super(message)
    this.name = 'PublicationStorageError'
    this.code = code
  }
}

const ACTIVE_SCOPE_STATES: ReadonlySet<PublicationState> = new Set([
  'pending_approval',
  'approved_queued',
  'in_flight',
  'retry_pending',
  'uncertain',
  'sent',
])

const SUPPRESSIBLE_STATES: ReadonlySet<PublicationState> = new Set([
  'pending_approval',
  'approved_queued',
  'retry_pending',
])

function appendAudit(
  existing: readonly PublicationAuditEntry[],
  entry: PublicationAuditEntry,
  maxAuditEntries: number,
): PublicationAuditEntry[] {
  const next = [...existing, entry]
  if (next.length <= maxAuditEntries) return next
  return next.slice(next.length - maxAuditEntries)
}

/**
 * Durable domain store for Stage 3 manager-approved text publications.
 * Serializes mutations per publication record and guards creation capacity and callback replay.
 */
export class TextPublicationStorage {
  private readonly publicationsTable: KvTable<string, TextPublicationRecord>
  private readonly config: TextPublicationConfig
  private readonly perRecordQueues = new Map<string, Promise<unknown>>()
  private createQueue: Promise<unknown> = Promise.resolve()

  /**
   * @param domain - Exclusively owned open domain handle for `textPublicationDomainSpec`.
   * @param config - Validated deployment capacity, retry, audit, and lifetime bounds.
   */
  constructor(
    domain: Domain<typeof textPublicationDomainSpec>,
    config: TextPublicationConfig,
  ) {
    this.publicationsTable = domain.table('publications')
    this.config = textPublicationConfigSchema.parse(config)
  }

  /**
   * Read the validated deployment configuration active for this store.
   *
   * @returns Immutable validated publication configuration.
   */
  getConfig(): TextPublicationConfig {
    return this.config
  }

  /**
   * Look up one publication record by its branded PublicationId.
   *
   * @param publicationId - Publication identifier.
   * @returns Stored publication record, or undefined if absent.
   */
  get(publicationId: PublicationId): TextPublicationRecord | undefined {
    return this.publicationsTable.get(publicationId)
  }

  /**
   * Look up one publication record by its opaque single-use approval identifier.
   *
   * @param approvalId - Approval identifier embedded in the manager prompt.
   * @returns Matching publication record, or undefined if absent.
   */
  findByApprovalId(approvalId: PublicationApprovalId): TextPublicationRecord | undefined {
    for (const [, record] of this.publicationsTable.entries()) {
      if (record.approvalId === approvalId) return record
    }
    return undefined
  }

  /**
   * Find an active (non-suppressed, non-rejected, non-expired, non-failed) publication matching a scope key.
   *
   * @param scopeKey - Canonical scope key from `encodePublicationScopeKey`.
   * @param nowMs - Current epoch timestamp in milliseconds used to exclude lapsed pending approvals.
   * @returns Matching active publication record, or undefined if none exists.
   */
  findActiveByScopeKey(scopeKey: string, nowMs: number): TextPublicationRecord | undefined {
    for (const [, record] of this.publicationsTable.entries()) {
      if (record.scopeKey !== scopeKey) continue
      if (record.state === 'pending_approval' && nowMs >= record.expiresAt) continue
      if (ACTIVE_SCOPE_STATES.has(record.state)) return record
    }
    return undefined
  }

  /**
   * List all stored publication records in insertion order.
   *
   * @returns Snapshot array of durable publication records.
   */
  list(): readonly TextPublicationRecord[] {
    return Array.from(this.publicationsTable.entries(), ([, record]) => record)
  }

  /**
   * Check whether a platform callback event ID was already durably consumed on any publication record.
   *
   * @param callbackEventId - Unique platform callback event identifier.
   * @returns True when any stored publication holds an embedded receipt with this callback event ID.
   */
  hasConsumedCallback(callbackEventId: string): boolean {
    for (const [, record] of this.publicationsTable.entries()) {
      if (record.approvalReceipt?.callbackEventId === callbackEventId) return true
    }
    return false
  }

  /**
   * Persist a brand-new pending approval publication after enforcing capacity and active-scope uniqueness.
   *
   * @param record - Initial `pending_approval` publication record.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns The validated persisted publication record.
   */
  createPending(record: TextPublicationRecord, nowMs: number): Promise<TextPublicationRecord> {
    return this.serializeCreate(async () => {
      const validated = textPublicationRecordSchema.parse(record)
      if (validated.state !== 'pending_approval') {
        throw new PublicationStorageError('invalid_state_transition', 'New publications must start in pending_approval')
      }
      if (this.publicationsTable.get(validated.publicationId) !== undefined) {
        throw new PublicationStorageError('conflict', `Publication already exists: ${validated.publicationId}`)
      }
      if (this.findActiveByScopeKey(validated.scopeKey, nowMs) !== undefined) {
        throw new PublicationStorageError('conflict', 'An active publication already exists for this exact task, version, destination, summary, and manager')
      }
      const records = this.list()
      if (records.length >= this.config.maxRecords) {
        throw new PublicationStorageError('capacity_exhausted', 'Publication record retention limit reached')
      }
      const activePending = records.filter(item => item.state === 'pending_approval' && item.expiresAt > nowMs).length
      if (activePending >= this.config.maxPendingApprovals) {
        throw new PublicationStorageError('capacity_exhausted', 'Pending publication approval limit reached')
      }
      const trimmedAudit = validated.auditTrail.slice(-this.config.maxAuditEntries)
      const persisted: TextPublicationRecord = { ...validated, auditTrail: trimmedAudit }
      await this.publicationsTable.put(persisted.publicationId, persisted)
      return persisted
    })
  }

  /**
   * Atomically claim a `pending` or `retry_pending` approval prompt as `in_flight`
   * immediately before outbound card publication, retaining its stable `promptIdempotencyKey`.
   * Prevents concurrent duplicate card sends and makes mid-send/pre-bind crashes recoverable.
   *
   * @param publicationId - Target pending publication identifier.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Claimed publication record with `approvalChannel.promptState === 'in_flight'`.
   */
  claimApprovalPromptSend(publicationId: PublicationId, nowMs: number): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, () => {
      this.requireRecord(publicationId)
      return this.publicationsTable.update(publicationId, (current) => {
        if (current.state !== 'pending_approval') {
          throw new PublicationStorageError(
            'invalid_state_transition',
            `Cannot claim approval prompt send in publication state ${current.state}`,
          )
        }
        const promptState = current.approvalChannel.promptState
        if (promptState !== 'pending' && promptState !== 'retry_pending') {
          throw new PublicationStorageError(
            'invalid_state_transition',
            `Approval prompt in state ${promptState} cannot be claimed for send`,
          )
        }
        if (current.approvalChannel.promptAttempts >= this.config.maxSendAttempts) {
          throw new PublicationStorageError(
            'max_attempts_exhausted',
            'Approval prompt reached configured maxSendAttempts',
          )
        }
        const nextAttempt = current.approvalChannel.promptAttempts + 1
        return {
          ...current,
          approvalChannel: {
            ...current.approvalChannel,
            promptState: 'in_flight',
            promptAttempts: nextAttempt,
            promptLastAttemptAt: nowMs,
            promptLastError: null,
          },
          updatedAt: nowMs,
          auditTrail: appendAudit(
            current.auditTrail,
            {
              at: nowMs,
              event: 'approval_prompt_claimed',
              actorPersonKey: null,
              code: null,
              detail: `Claimed approval prompt attempt ${nextAttempt} with key ${current.approvalChannel.promptIdempotencyKey}`,
            },
            this.config.maxAuditEntries,
          ),
        }
      })
    })
  }

  /**
   * Bind the platform message identifier of the published manager approval prompt and mark `promptState: 'sent'`.
   * Idempotent for the exact same `openMessageId`; refuses conflicting rebinding or stale attempt confirmations.
   *
   * @param publicationId - Target pending publication identifier.
   * @param openMessageId - Platform message ID returned when the approval prompt was sent.
   * @param publishedAt - Epoch timestamp in milliseconds when the prompt was published.
   * @param expectedAttempt - Optional claimed attempt sequence when called after `claimApprovalPromptSend`.
   * @returns Updated publication record.
   */
  bindApprovalPrompt(
    publicationId: PublicationId,
    openMessageId: string,
    publishedAt: number,
    expectedAttempt?: number,
  ): Promise<TextPublicationRecord> {
    const cleanMessageId = openMessageId.trim()
    if (cleanMessageId === '') {
      throw new PublicationStorageError('callback_message_mismatch', 'Approval prompt openMessageId cannot be empty')
    }
    return this.serializeRecord(publicationId, () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'pending_approval') {
        throw new PublicationStorageError('invalid_state_transition', `Cannot bind approval prompt in state ${existing.state}`)
      }
      if (existing.approvalChannel.openMessageId === cleanMessageId) {
        return Promise.resolve(existing)
      }
      if (existing.approvalChannel.openMessageId !== null) {
        throw new PublicationStorageError('conflict', 'Approval prompt message ID is already bound to a different message')
      }
      if (
        expectedAttempt !== undefined
        && (existing.approvalChannel.promptState !== 'in_flight' || existing.approvalChannel.promptAttempts !== expectedAttempt)
      ) {
        throw new PublicationStorageError('invalid_state_transition', 'Stale approval prompt confirmation')
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        approvalChannel: {
          ...current.approvalChannel,
          promptState: 'sent',
          promptLastError: null,
          openMessageId: cleanMessageId,
          publishedAt,
        },
        updatedAt: publishedAt,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: publishedAt,
            event: 'approval_prompt_bound',
            actorPersonKey: null,
            code: null,
            detail: `Bound approval prompt message ${cleanMessageId}`,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Persist a definite pre-delivery approval prompt failure, separating retryable rejections
   * (under `maxSendAttempts`) from terminal non-retryable or exhausted failures.
   *
   * @param publicationId - Target pending publication identifier.
   * @param expectedAttempt - Attempt counter recorded by `claimApprovalPromptSend`.
   * @param input - Retryability flag, error summary, and timestamp.
   * @returns Updated publication record with `promptState` set to `retry_pending` or `failed`.
   */
  recordApprovalPromptDefiniteFailure(
    publicationId: PublicationId,
    expectedAttempt: number,
    input: {
      readonly retryable: boolean
      readonly error: string
      readonly nowMs: number
    },
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, () => {
      this.requireRecord(publicationId)
      return this.publicationsTable.update(publicationId, (current) => {
        if (
          current.state !== 'pending_approval'
          || current.approvalChannel.promptState !== 'in_flight'
          || current.approvalChannel.promptAttempts !== expectedAttempt
        ) {
          throw new PublicationStorageError('invalid_state_transition', 'Stale approval prompt failure settlement')
        }
        const canRetry = input.retryable && current.approvalChannel.promptAttempts < this.config.maxSendAttempts
        const nextPromptState = canRetry ? 'retry_pending' : 'failed'
        const denialCode: PublicationDenialCode | null = !canRetry && input.retryable
          ? 'max_attempts_exhausted'
          : null
        return {
          ...current,
          approvalChannel: {
            ...current.approvalChannel,
            promptState: nextPromptState,
            promptLastError: input.error,
          },
          updatedAt: input.nowMs,
          auditTrail: appendAudit(
            current.auditTrail,
            {
              at: input.nowMs,
              event: canRetry ? 'approval_prompt_retry_scheduled' : 'approval_prompt_failed',
              actorPersonKey: null,
              code: denialCode,
              detail: input.error,
            },
            this.config.maxAuditEntries,
          ),
        }
      })
    })
  }

  /**
   * Transition an `in_flight` approval prompt attempt to `uncertain` when platform acceptance
   * cannot be established. Uncertain prompts are held from automatic replay until reconciled.
   *
   * @param publicationId - Target pending publication identifier.
   * @param expectedAttempt - Attempt counter recorded by `claimApprovalPromptSend`.
   * @param error - Diagnostic summary of the uncertain send outcome.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Updated publication record with `approvalChannel.promptState === 'uncertain'`.
   */
  recordApprovalPromptUncertain(
    publicationId: PublicationId,
    expectedAttempt: number,
    error: string,
    nowMs: number,
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, () => {
      this.requireRecord(publicationId)
      return this.publicationsTable.update(publicationId, (current) => {
        if (
          current.state !== 'pending_approval'
          || current.approvalChannel.promptState !== 'in_flight'
          || current.approvalChannel.promptAttempts !== expectedAttempt
        ) {
          throw new PublicationStorageError('invalid_state_transition', 'Stale approval prompt uncertainty settlement')
        }
        return {
          ...current,
          approvalChannel: {
            ...current.approvalChannel,
            promptState: 'uncertain',
            promptLastError: error,
          },
          updatedAt: nowMs,
          auditTrail: appendAudit(
            current.auditTrail,
            {
              at: nowMs,
              event: 'approval_prompt_uncertain',
              actorPersonKey: null,
              code: null,
              detail: error,
            },
            this.config.maxAuditEntries,
          ),
        }
      })
    })
  }

  /**
   * Explicitly reconcile an `uncertain` approval prompt send into `sent` (binding its confirmed
   * `openMessageId`), retry-eligible `retry_pending` (retaining its stable `promptIdempotencyKey`),
   * or terminal publication `suppressed`.
   *
   * @param publicationId - Target publication identifier.
   * @param input - Explicit reconciliation outcome, verified actor key, reason, optional message ID, and timestamp.
   * @returns Updated publication record.
   */
  reconcileUncertainApprovalPrompt(
    publicationId: PublicationId,
    input: {
      readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
      readonly actorPersonKey: string
      readonly reason: string
      readonly openMessageId: string | null
      readonly nowMs: number
    },
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, () => {
      this.requireRecord(publicationId)
      return this.publicationsTable.update(publicationId, (current) => {
        if (current.state !== 'pending_approval' || current.approvalChannel.promptState !== 'uncertain') {
          throw new PublicationStorageError(
            'invalid_state_transition',
            `Only pending publications with uncertain prompt delivery can be reconciled; got state=${current.state}, promptState=${current.approvalChannel.promptState}`,
          )
        }
        switch (input.outcome) {
          case 'confirmed_sent': {
            const cleanId = input.openMessageId?.trim() ?? ''
            if (cleanId === '') {
              throw new PublicationStorageError(
                'invalid_state_transition',
                'Reconciling an uncertain approval prompt as confirmed_sent requires a non-empty openMessageId',
              )
            }
            return {
              ...current,
              approvalChannel: {
                ...current.approvalChannel,
                promptState: 'sent',
                promptLastError: null,
                openMessageId: cleanId,
                publishedAt: input.nowMs,
              },
              updatedAt: input.nowMs,
              auditTrail: appendAudit(
                current.auditTrail,
                {
                  at: input.nowMs,
                  event: 'approval_prompt_reconciled_sent',
                  actorPersonKey: input.actorPersonKey,
                  code: null,
                  detail: `Reconciled uncertain approval prompt as sent (${cleanId}): ${input.reason}`,
                },
                this.config.maxAuditEntries,
              ),
            }
          }
          case 'confirmed_not_sent_retry': {
            if (current.approvalChannel.promptAttempts >= this.config.maxSendAttempts) {
              throw new PublicationStorageError(
                'max_attempts_exhausted',
                'Cannot reopen uncertain approval prompt for retry because maxSendAttempts is exhausted',
              )
            }
            return {
              ...current,
              approvalChannel: {
                ...current.approvalChannel,
                promptState: 'retry_pending',
                promptLastError: null,
              },
              updatedAt: input.nowMs,
              auditTrail: appendAudit(
                current.auditTrail,
                {
                  at: input.nowMs,
                  event: 'approval_prompt_reconciled_retry',
                  actorPersonKey: input.actorPersonKey,
                  code: null,
                  detail: `Reconciled uncertain approval prompt for retry with key ${current.approvalChannel.promptIdempotencyKey}: ${input.reason}`,
                },
                this.config.maxAuditEntries,
              ),
            }
          }
          case 'confirmed_not_sent_cancel': {
            return {
              ...current,
              state: 'suppressed',
              updatedAt: input.nowMs,
              denialCode: 'operator_cancelled',
              lastError: input.reason,
              approvalChannel: {
                ...current.approvalChannel,
                promptLastError: input.reason,
              },
              auditTrail: appendAudit(
                current.auditTrail,
                {
                  at: input.nowMs,
                  event: 'approval_prompt_reconciled_cancelled',
                  actorPersonKey: input.actorPersonKey,
                  code: 'operator_cancelled',
                  detail: `Cancelled uncertain approval prompt: ${input.reason}`,
                },
                this.config.maxAuditEntries,
              ),
            }
          }
          /* v8 ignore next 2 -- closed-union exhaustiveness guard */
          default:
            return assertNever(input.outcome, 'ReconcileUncertainApprovalPrompt.outcome')
        }
      })
    })
  }

  /**
   * Atomically store the single-use approval callback receipt and transition `pending_approval`
   * to `approved_queued` or `rejected` in one `KvTable.update` write on the domain write chain.
   * Rejects same- and cross-publication callback replay without splitting state across two writes.
   *
   * @param publicationId - Target publication identifier.
   * @param input - Callback consumption receipt and audit details.
   * @returns Updated publication record.
   */
  recordApprovalDecision(
    publicationId: PublicationId,
    input: {
      readonly callback: ConsumedCallbackRecord
      readonly nowMs: number
      readonly detail: string
    },
  ): Promise<TextPublicationRecord> {
    const validatedCallback = consumedCallbackRecordSchema.parse(input.callback)
    return this.serializeRecord(publicationId, () => {
      this.requireRecord(publicationId)
      return this.publicationsTable.update(publicationId, (current) => {
        if (
          validatedCallback.publicationId !== current.publicationId
          || validatedCallback.approvalId !== current.approvalId
        ) {
          throw new PublicationStorageError(
            'invalid_state_transition',
            'Approval callback receipt does not match the target publication and approval',
          )
        }
        if (this.hasConsumedCallback(validatedCallback.callbackEventId)) {
          throw new PublicationStorageError('callback_replayed', 'Approval callback event ID was already consumed')
        }
        if (current.state !== 'pending_approval') {
          throw new PublicationStorageError('callback_replayed', `Publication is already in state ${current.state}`)
        }
        if (input.nowMs >= current.expiresAt) {
          throw new PublicationStorageError('approval_expired', 'Approval prompt expired before decision persisted')
        }

        const nextState: PublicationState = validatedCallback.decision === 'approve' ? 'approved_queued' : 'rejected'
        return {
          ...current,
          state: nextState,
          updatedAt: input.nowMs,
          approvedAt: validatedCallback.decision === 'approve' ? input.nowMs : null,
          approvalReceipt: validatedCallback,
          denialCode: validatedCallback.decision === 'approve' ? null : 'operator_cancelled',
          auditTrail: appendAudit(
            current.auditTrail,
            {
              at: input.nowMs,
              event: validatedCallback.decision === 'approve' ? 'manager_approved' : 'manager_rejected',
              actorPersonKey: validatedCallback.actorPersonKey,
              code: validatedCallback.decision === 'approve' ? null : 'operator_cancelled',
              detail: input.detail,
            },
            this.config.maxAuditEntries,
          ),
        }
      })
    })
  }

  /**
   * Mark an elapsed `pending_approval` record as `expired`.
   *
   * @param publicationId - Target publication identifier.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Updated or unchanged publication record.
   */
  markExpired(publicationId: PublicationId, nowMs: number): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'pending_approval' || nowMs < existing.expiresAt) {
        return existing
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: 'expired',
        approvalChannel: current.approvalChannel.promptState === 'in_flight'
          ? {
            ...current.approvalChannel,
            promptState: 'uncertain',
            promptLastError: 'Approval prompt expired while send was in flight',
          }
          : current.approvalChannel,
        updatedAt: nowMs,
        denialCode: 'approval_expired',
        lastError: 'Approval prompt expired before manager decision',
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: nowMs,
            event: 'approval_expired',
            actorPersonKey: null,
            code: 'approval_expired',
            detail: 'Pending manager approval lapsed past expiresAt',
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Atomically claim an `approved_queued` or `retry_pending` publication as `in_flight`
   * immediately before outbound transport transmission, preserving its stable idempotency key.
   *
   * @param publicationId - Target publication identifier.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Claimed `in_flight` record with incremented attempt counter.
   */
  claimForSend(publicationId: PublicationId, nowMs: number): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'approved_queued' && existing.state !== 'retry_pending') {
        throw new PublicationStorageError(
          'invalid_state_transition',
          `Publication in state ${existing.state} cannot be claimed for send`,
        )
      }
      if (existing.attempts >= this.config.maxSendAttempts) {
        throw new PublicationStorageError('max_attempts_exhausted', 'Publication reached configured maxSendAttempts')
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: 'in_flight',
        attempts: current.attempts + 1,
        lastAttemptAt: nowMs,
        updatedAt: nowMs,
        lastError: null,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: nowMs,
            event: 'send_claimed',
            actorPersonKey: null,
            code: null,
            detail: `Claimed send attempt ${current.attempts + 1} with idempotency key ${current.idempotencyKey}`,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Persist confirmed outbound delivery after receiving a non-empty platform message ID.
   *
   * @param publicationId - Claimed publication identifier.
   * @param expectedAttempt - Attempt counter recorded by `claimForSend`.
   * @param platformMessageId - Non-empty platform message ID returned by Feishu.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Updated `sent` publication record.
   */
  recordSent(
    publicationId: PublicationId,
    expectedAttempt: number,
    platformMessageId: string,
    nowMs: number,
  ): Promise<TextPublicationRecord> {
    const cleanId = platformMessageId.trim()
    if (cleanId === '') {
      throw new PublicationStorageError('invalid_state_transition', 'Confirmed send requires a non-empty platformMessageId')
    }
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'in_flight' || existing.attempts !== expectedAttempt) {
        throw new PublicationStorageError('invalid_state_transition', 'Stale send confirmation for publication')
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: 'sent',
        platformMessageId: cleanId,
        sentAt: nowMs,
        updatedAt: nowMs,
        denialCode: null,
        lastError: null,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: nowMs,
            event: 'send_confirmed',
            actorPersonKey: null,
            code: null,
            detail: `Confirmed delivery as platform message ${cleanId}`,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Persist a definite pre-delivery outbound failure, distinguishing retryable rejections
   * (under `maxSendAttempts`) from terminal non-retryable or exhausted failures.
   *
   * @param publicationId - Claimed publication identifier.
   * @param expectedAttempt - Attempt counter recorded by `claimForSend`.
   * @param input - Retryability flag, error text, and timestamp.
   * @returns Updated `retry_pending` or `failed` publication record.
   */
  recordDefiniteFailure(
    publicationId: PublicationId,
    expectedAttempt: number,
    input: {
      readonly retryable: boolean
      readonly error: string
      readonly nowMs: number
    },
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'in_flight' || existing.attempts !== expectedAttempt) {
        throw new PublicationStorageError('invalid_state_transition', 'Stale failure settlement for publication')
      }
      const canRetry = input.retryable && existing.attempts < this.config.maxSendAttempts
      const nextState: PublicationState = canRetry ? 'retry_pending' : 'failed'
      const denialCode: PublicationDenialCode | null = !canRetry && input.retryable
        ? 'max_attempts_exhausted'
        : null
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: nextState,
        updatedAt: input.nowMs,
        denialCode,
        lastError: input.error,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: input.nowMs,
            event: canRetry ? 'send_retry_scheduled' : 'send_failed',
            actorPersonKey: null,
            code: denialCode,
            detail: input.error,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Transition an `in_flight` attempt to `uncertain` when delivery outcome cannot be established.
   * Uncertain records are never automatically retried and require explicit settlement.
   *
   * @param publicationId - Claimed publication identifier.
   * @param expectedAttempt - Attempt counter recorded by `claimForSend`.
   * @param error - Diagnostic reason for uncertainty.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Updated `uncertain` publication record.
   */
  recordUncertain(
    publicationId: PublicationId,
    expectedAttempt: number,
    error: string,
    nowMs: number,
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'in_flight' || existing.attempts !== expectedAttempt) {
        throw new PublicationStorageError('invalid_state_transition', 'Stale uncertainty transition for publication')
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: 'uncertain',
        updatedAt: nowMs,
        lastError: error,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: nowMs,
            event: 'send_uncertain',
            actorPersonKey: null,
            code: null,
            detail: error,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Transition a pending or queued publication into terminal `suppressed` state with an explicit audit reason.
   * Terminal `suppressed` records cannot be released later if a revoked grant is restored.
   *
   * @param publicationId - Target publication identifier.
   * @param input - Structured denial code, reason, optional actor key, and timestamp.
   * @returns Updated `suppressed` publication record.
   */
  suppress(
    publicationId: PublicationId,
    input: {
      readonly code: PublicationDenialCode
      readonly reason: string
      readonly actorPersonKey: string | null
      readonly nowMs: number
    },
  ): Promise<TextPublicationRecord> {
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state === 'suppressed') {
        return existing
      }
      if (!SUPPRESSIBLE_STATES.has(existing.state)) {
        throw new PublicationStorageError(
          'invalid_state_transition',
          `Publication in state ${existing.state} cannot be suppressed`,
        )
      }
      return this.publicationsTable.update(publicationId, current => ({
        ...current,
        state: 'suppressed',
        updatedAt: input.nowMs,
        denialCode: input.code,
        lastError: input.reason,
        auditTrail: appendAudit(
          current.auditTrail,
          {
            at: input.nowMs,
            event: 'publication_suppressed',
            actorPersonKey: input.actorPersonKey,
            code: input.code,
            detail: input.reason,
          },
          this.config.maxAuditEntries,
        ),
      }))
    })
  }

  /**
   * Reconcile durable state after process startup: move interrupted `in_flight` sends to `uncertain`
   * without replaying them, and expire lapsed `pending_approval` records.
   *
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Records transitioned during startup reconciliation.
   */
  async reconcileStartup(nowMs: number): Promise<readonly TextPublicationRecord[]> {
    const changed: TextPublicationRecord[] = []
    for (const record of this.list()) {
      if (record.state === 'in_flight') {
        const reconciled = await this.serializeRecord(record.publicationId, async () => {
          const current = this.publicationsTable.get(record.publicationId)
          if (current?.state !== 'in_flight') return undefined
          const reason = 'Process restarted while publication send was in flight; explicit settlement required before any retry'
          return this.publicationsTable.update(record.publicationId, entry => ({
            ...entry,
            state: 'uncertain',
            updatedAt: nowMs,
            lastError: reason,
            auditTrail: appendAudit(
              entry.auditTrail,
              {
                at: nowMs,
                event: 'recovered_in_flight_as_uncertain',
                actorPersonKey: null,
                code: null,
                detail: reason,
              },
              this.config.maxAuditEntries,
            ),
          }))
        })
        if (reconciled) changed.push(reconciled)
      } else if (record.state === 'pending_approval' && nowMs >= record.expiresAt) {
        changed.push(await this.markExpired(record.publicationId, nowMs))
      } else if (record.state === 'pending_approval' && record.approvalChannel.promptState === 'in_flight') {
        const reconciledPrompt = await this.serializeRecord(record.publicationId, async () => {
          const current = this.publicationsTable.get(record.publicationId)
          if (current?.state !== 'pending_approval' || current.approvalChannel.promptState !== 'in_flight') {
            return undefined
          }
          const reason = 'Process restarted while approval prompt send was in flight; explicit reconciliation required before retrying'
          return this.publicationsTable.update(record.publicationId, entry => ({
            ...entry,
            approvalChannel: {
              ...entry.approvalChannel,
              promptState: 'uncertain',
              promptLastError: reason,
            },
            updatedAt: nowMs,
            auditTrail: appendAudit(
              entry.auditTrail,
              {
                at: nowMs,
                event: 'recovered_approval_prompt_as_uncertain',
                actorPersonKey: null,
                code: null,
                detail: reason,
              },
              this.config.maxAuditEntries,
            ),
          }))
        })
        if (reconciledPrompt) changed.push(reconciledPrompt)
      }
    }
    return changed
  }

  /**
   * Explicitly settle an `uncertain` delivery into confirmed `sent`, retry-eligible `retry_pending`
   * (retaining the exact stable idempotency key), or terminal `suppressed`.
   *
   * @param publicationId - Target uncertain publication identifier.
   * @param settlement - Verified operator settlement decision and evidence.
   * @param nowMs - Current epoch timestamp in milliseconds.
   * @returns Updated publication record.
   */
  settleUncertain(
    publicationId: PublicationId,
    settlement: PublicationSettlement,
    nowMs: number,
  ): Promise<TextPublicationRecord> {
    const validated = publicationSettlementSchema.parse(settlement)
    return this.serializeRecord(publicationId, async () => {
      const existing = this.requireRecord(publicationId)
      if (existing.state !== 'uncertain') {
        throw new PublicationStorageError(
          'invalid_state_transition',
          `Only uncertain publications can be settled; current state is ${existing.state}`,
        )
      }

      switch (validated.outcome) {
        case 'confirmed_sent': {
          if (validated.platformMessageId === null) {
            throw new PublicationStorageError(
              'invalid_state_transition',
              'Settlement outcome confirmed_sent requires a non-empty platformMessageId',
            )
          }
          const confirmedId = validated.platformMessageId.trim()
          return this.publicationsTable.update(publicationId, current => ({
            ...current,
            state: 'sent',
            platformMessageId: confirmedId,
            sentAt: nowMs,
            updatedAt: nowMs,
            denialCode: null,
            lastError: null,
            settlement: validated,
            auditTrail: appendAudit(
              current.auditTrail,
              {
                at: nowMs,
                event: 'uncertain_settled_sent',
                actorPersonKey: validated.settledBy.personKey,
                code: null,
                detail: `Settled uncertain delivery as sent (${confirmedId}): ${validated.reason}`,
              },
              this.config.maxAuditEntries,
            ),
          }))
        }
        case 'confirmed_not_sent_retry': {
          if (existing.attempts >= this.config.maxSendAttempts) {
            throw new PublicationStorageError(
              'max_attempts_exhausted',
              'Cannot reopen uncertain delivery for retry because maxSendAttempts is exhausted',
            )
          }
          return this.publicationsTable.update(publicationId, current => ({
            ...current,
            state: 'retry_pending',
            updatedAt: nowMs,
            denialCode: null,
            lastError: null,
            settlement: validated,
            auditTrail: appendAudit(
              current.auditTrail,
              {
                at: nowMs,
                event: 'uncertain_settled_retry',
                actorPersonKey: validated.settledBy.personKey,
                code: null,
                detail: `Settled uncertain delivery as not sent; retry enabled with idempotency key ${current.idempotencyKey}: ${validated.reason}`,
              },
              this.config.maxAuditEntries,
            ),
          }))
        }
        case 'confirmed_not_sent_cancel': {
          return this.publicationsTable.update(publicationId, current => ({
            ...current,
            state: 'suppressed',
            updatedAt: nowMs,
            denialCode: 'operator_cancelled',
            lastError: validated.reason,
            settlement: validated,
            auditTrail: appendAudit(
              current.auditTrail,
              {
                at: nowMs,
                event: 'uncertain_settled_cancelled',
                actorPersonKey: validated.settledBy.personKey,
                code: 'operator_cancelled',
                detail: `Settled uncertain delivery as cancelled: ${validated.reason}`,
              },
              this.config.maxAuditEntries,
            ),
          }))
        }
        /* v8 ignore next 2 -- closed-union exhaustiveness guard */
        default:
          return assertNever(validated.outcome, 'PublicationSettlement.outcome')
      }
    })
  }

  private requireRecord(publicationId: PublicationId): TextPublicationRecord {
    const existing = this.publicationsTable.get(publicationId)
    if (!existing) {
      throw new PublicationStorageError('approval_not_found', `Unknown publication: ${publicationId}`)
    }
    return existing
  }

  private serializeCreate<T>(work: () => Promise<T>): Promise<T> {
    const run = this.createQueue.then(work)
    this.createQueue = run.catch(() => undefined)
    return run
  }

  private async serializeRecord<T>(publicationId: PublicationId, work: () => Promise<T>): Promise<T> {
    const previous = this.perRecordQueues.get(publicationId)
    const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(work)
    this.perRecordQueues.set(publicationId, run)
    try {
      return await run
    } finally {
      if (this.perRecordQueues.get(publicationId) === run) {
        this.perRecordQueues.delete(publicationId)
      }
    }
  }
}

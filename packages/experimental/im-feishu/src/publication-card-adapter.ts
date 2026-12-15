/**
 * Authenticated Feishu manager approval card publisher and callback adapter for
 * Stage 3 widened text publication. Reuses `normalizeFeishuCardAction` for wire
 * validation, binds published `openMessageId` via `bindApprovalPrompt`, derives
 * actor/app/tenant/chat/message identity strictly from authenticated event
 * metadata plus canonical person bindings, and stays independent of tool approvals.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-card-adapter
 */

import { z } from 'zod'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { FeishuNormalizerError, normalizeFeishuCardAction } from './feishu-normalizer.ts'
import { FeishuOutboundError } from './feishu-outbound.ts'
import type { ImCardLocale } from './interaction-cards.ts'
import {
  cloudProjectPublicationCardActionSchema,
  isCloudProjectPublicationCardAction,
  type CloudProjectPublicationCardActionValue,
} from './cloud-project-publication.ts'
import {
  buildPublicationApprovalCard,
  FEISHU_CARD_ELEMENT_TEXT_CEILING,
  FEISHU_CARD_MAX_BYTES_CEILING,
  isPublicationApprovalCardAction,
  publicationCardActionValueSchema,
  type PublicationCardActionValue,
} from './publication-card.ts'
import { PublicationStorageError, type TextPublicationStorage } from './publication-storage.ts'
import {
  encodePublicationPersonKey,
  type ManagerApprovalCallback,
  type PublicationChatKind,
  type PublicationDenialCode,
  type PublicationId,
  type PublicationPromptIdempotencyKey,
  type SenderIdFamily,
  type TextPublicationRecord,
  type VerifiedPerson,
} from './publication-types.ts'
import type { DispatchPublicationResult, ManagerTextPublicationWorkflow } from './publication-workflow.ts'
import {
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  type FeishuAppId,
  type FeishuChatId,
  type FeishuSenderId,
  type FeishuTenantId,
} from './types.ts'

const nonEmptyTrimmed = z.string().refine(value => value.trim().length > 0, 'Value cannot be empty')

/** Validated deployment configuration for the Feishu publication card adapter. */
export const publicationCardAdapterConfigSchema = z.object({
  expectedAppId: nonEmptyTrimmed.transform(parseFeishuAppId),
  expectedTenantId: nonEmptyTrimmed.transform(parseFeishuTenantId),
  locale: z.enum(['en', 'zh']),
  maxCardBytes: z.number().int().positive().max(FEISHU_CARD_MAX_BYTES_CEILING),
  maxElementTextChars: z.number().int().positive().max(FEISHU_CARD_ELEMENT_TEXT_CEILING),
  autoDispatchOnApprove: z.boolean(),
}).strict()

/** Deployment-resolved configuration for publishing cards and routing manager callbacks. */
export type PublicationCardAdapterConfig = z.infer<typeof publicationCardAdapterConfigSchema>

/** Optional durable delivery metadata passed to card publishers that support stable retry keys. */
export interface PublicationCardSendOptions {
  readonly idempotencyKey: PublicationPromptIdempotencyKey
  readonly attempt: number
}

/** Minimal outbound card publishing port matching `FeishuOutboundClient.sendInteractiveCard`. */
export interface PublicationCardPublisher {
  /**
   * Publish one Card 2.0 interactive message to the bound approval conversation.
   *
   * @param chatId - Exact destination chat ID for the manager approval prompt.
   * @param card - Bounded Card 2.0 JSON payload produced by `buildPublicationApprovalCard`.
   * @param options - Optional durable prompt idempotency key and attempt count for retry-capable publishers.
   * @returns Platform-assigned `open_message_id`.
   */
  sendInteractiveCard(
    chatId: FeishuChatId,
    card: Readonly<Record<string, unknown>>,
    options?: PublicationCardSendOptions,
  ): Promise<{ readonly messageId: string }>
}

/** Canonical person and conversation kind resolved from authenticated Feishu identity metadata. */
export interface ResolvedAuthenticatedCallbackActor {
  readonly person: VerifiedPerson
  readonly chatKind: PublicationChatKind
}

/** Explicit port resolving authenticated platform sender and chat metadata to canonical bindings. */
export interface PublicationCanonicalPersonResolver {
  /**
   * Resolve an authenticated Feishu callback sender and chat into the canonical active person
   * binding and authoritative conversation kind (`dm` or `group`).
   *
   * @param input - Authenticated provider, app, tenant, sender family/ID, and chat ID from the event envelope.
   * @returns Canonical person and chat kind, or undefined if unbound or inactive.
   */
  resolveCallbackActor(input: {
    readonly provider: 'feishu'
    readonly appId: FeishuAppId
    readonly tenantId: FeishuTenantId
    readonly senderFamily: SenderIdFamily
    readonly senderId: FeishuSenderId
    readonly chatId: FeishuChatId
  }): Promise<ResolvedAuthenticatedCallbackActor | undefined>
}

/** Explicit dependencies for `FeishuPublicationCardAdapter`. */
export interface FeishuPublicationCardAdapterDeps {
  readonly config: PublicationCardAdapterConfig
  readonly storage: TextPublicationStorage
  readonly workflow: ManagerTextPublicationWorkflow
  readonly publisher: PublicationCardPublisher
  readonly personResolver: PublicationCanonicalPersonResolver
}

/** Structured authenticated Feishu card callback parsed from an event envelope. */
export interface AuthenticatedPublicationCardEvent {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly chatId: FeishuChatId
  readonly senderFamily: SenderIdFamily
  readonly senderId: FeishuSenderId
  readonly openMessageId: string
  readonly callbackEventId: string
  readonly actionValue: PublicationCardActionValue
}

/** Error codes returned when a raw card callback fails authenticated envelope or action parsing. */
export type PublicationCardParseErrorCode =
  | 'tenant_or_app_mismatch'
  | 'malformed_event'
  | 'missing_event_id'
  | 'not_publication_approval'
  | 'malformed_action_value'

/** Outcome of parsing one raw authenticated Feishu card callback event. */
export type ParseAuthenticatedCallbackResult =
  | {
    readonly ok: true
    readonly event: AuthenticatedPublicationCardEvent
  }
  | {
    readonly ok: false
    readonly code: PublicationCardParseErrorCode
    readonly reason: string
  }

/** Error codes returned when publishing a manager approval prompt fails closed or awaits reconciliation. */
export type PublishApprovalPromptErrorCode =
  | 'card_payload_too_large'
  | 'approval_not_found'
  | 'approval_expired'
  | 'approval_channel_unauthorized'
  | 'manager_revoked'
  | 'tenant_or_app_mismatch'
  | 'invalid_state_transition'
  | 'summary_changed'
  | 'callback_message_mismatch'
  | 'max_attempts_exhausted'
  | 'approval_prompt_send_failed'
  | 'approval_prompt_uncertain'

/** Outcome of building, publishing, and durably binding one manager approval prompt card. */
export type PublishApprovalPromptResult =
  | {
    readonly ok: true
    readonly status: 'published'
    readonly record: TextPublicationRecord
    readonly openMessageId: string
    readonly card: Readonly<Record<string, unknown>>
    readonly byteLength: number
  }
  | {
    readonly ok: true
    readonly status: 'already_published'
    readonly record: TextPublicationRecord
    readonly openMessageId: string
  }
  | {
    readonly ok: false
    readonly status: 'held' | 'suppressed' | 'rejected' | 'in_flight' | 'retry_pending' | 'uncertain' | 'failed'
    readonly code: PublishApprovalPromptErrorCode
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
    readonly byteLength?: number | undefined
    readonly maxCardBytes?: number | undefined
  }

/** Outcome of handling one authenticated Feishu card callback through the publication workflow. */
export type HandlePublicationCardActionResult =
  | {
    readonly ok: true
    readonly decision: 'approved' | 'rejected'
    readonly record: TextPublicationRecord
    readonly dispatch?: DispatchPublicationResult | undefined
    readonly toast: string
  }
  | {
    readonly ok: false
    readonly code: PublicationCardParseErrorCode | PublicationDenialCode
    readonly reason: string
    readonly record?: TextPublicationRecord | undefined
    readonly toast: string
  }

const rawOperatorEnvelopeSchema = z.object({
  open_id: z.string().optional(),
  user_id: z.string().optional(),
  union_id: z.string().optional(),
  tenant_key: z.string().optional(),
  operator_id: z.object({
    open_id: z.string().optional(),
    user_id: z.string().optional(),
    union_id: z.string().optional(),
  }).optional(),
}).optional()

const authenticatedEnvelopeSchema = z.object({
  event_id: z.string().optional(),
  app_id: z.string().optional(),
  tenant_key: z.string().optional(),
  open_id: z.string().optional(),
  header: z.object({
    event_id: z.string().optional(),
    app_id: z.string().optional(),
    tenant_key: z.string().optional(),
  }).optional(),
  event: z.object({
    operator: rawOperatorEnvelopeSchema,
  }).optional(),
  operator: rawOperatorEnvelopeSchema,
})

const toastCopy = {
  en: {
    approvedQueued: 'Approval recorded and queued for verified send.',
    approvedSent: 'Exact summary version approved and published.',
    approvedSuppressed: 'Approval recorded, but send-time verification suppressed delivery.',
    approvedUncertain: 'Approval recorded, but delivery outcome is uncertain and requires settlement.',
    approvedFailed: 'Approval recorded, but outbound delivery failed.',
    rejected: 'Publication request rejected.',
    denied: 'This publication approval action is unavailable or unauthorized.',
    ignored: 'This card action is not a publication approval.',
  },
  zh: {
    approvedQueued: '已批准此确切版本并进入发送前校验队列。',
    approvedSent: '已批准并发布该确切版本摘要。',
    approvedSuppressed: '已记录批准，但发送前校验未通过，已拦截发送。',
    approvedUncertain: '已记录批准，但发送结果不确定，需要人工核实结算。',
    approvedFailed: '已记录批准，但外部发送失败。',
    rejected: '已拒绝此次扩大范围发布请求。',
    denied: '该发布审批操作已失效、被篡改或无权限。',
    ignored: '此卡片操作不属于文本发布审批。',
  },
} as const

function extractAuthenticatedSender(
  envelope: z.infer<typeof authenticatedEnvelopeSchema>,
): { readonly senderFamily: SenderIdFamily; readonly senderId: string } | null {
  const operator = envelope.event?.operator ?? envelope.operator
  if (
    operator?.open_id !== undefined
    && operator.operator_id?.open_id !== undefined
    && operator.open_id !== operator.operator_id.open_id
  ) {
    return null
  }
  if (
    operator?.user_id !== undefined
    && operator.operator_id?.user_id !== undefined
    && operator.user_id !== operator.operator_id.user_id
  ) {
    return null
  }

  const openId = operator?.open_id ?? operator?.operator_id?.open_id
  if (openId && openId.trim() !== '') {
    return { senderFamily: 'open_id', senderId: openId }
  }
  const userId = operator?.user_id ?? operator?.operator_id?.user_id
  if (userId && userId.trim() !== '') {
    return { senderFamily: 'user_id', senderId: userId }
  }
  /* v8 ignore next -- normalizeFeishuCardAction guarantees top-level open_id when operator IDs are absent. */
  return { senderFamily: 'open_id', senderId: envelope.open_id ?? '' }
}

function hasConflictingAppOrTenant(
  envelope: z.infer<typeof authenticatedEnvelopeSchema>,
  expectedAppId: FeishuAppId,
  expectedTenantId: FeishuTenantId,
): boolean {
  const appIds = [envelope.header?.app_id, envelope.app_id].filter((v): v is string => v !== undefined && v.trim() !== '')
  if (appIds.length === 0 || appIds.some(id => id !== expectedAppId)) {
    return true
  }
  const tenantIds = [
    envelope.header?.tenant_key,
    envelope.event?.operator?.tenant_key,
    envelope.operator?.tenant_key,
    envelope.tenant_key,
  ].filter((v): v is string => v !== undefined && v.trim() !== '')
  return tenantIds.length === 0 || tenantIds.some(id => id !== expectedTenantId)
}

/**
 * Parse and authenticate one raw Feishu `card.action.trigger` payload for Stage 3
 * widened text publication using `normalizeFeishuCardAction` plus strict envelope
 * checks for app/tenant consistency, `event_id`, `senderFamily`, and action schema.
 *
 * @param rawEvent - Raw authenticated Feishu card callback payload.
 * @param expected - Expected application and tenant identifiers for this deployment.
 * @returns Authenticated publication card event, or a fail-closed parse error.
 */
export function parseAuthenticatedPublicationCardEvent(
  rawEvent: unknown,
  expected: {
    readonly expectedAppId: FeishuAppId
    readonly expectedTenantId: FeishuTenantId
  },
): ParseAuthenticatedCallbackResult {
  let normalized
  try {
    normalized = normalizeFeishuCardAction(rawEvent, { expectedAppId: expected.expectedAppId })
  } catch (error) {
    /* v8 ignore next -- normalizeFeishuCardAction only throws FeishuNormalizerError. */
    if (!(error instanceof FeishuNormalizerError)) throw error
    return {
      ok: false,
      code: error.code === 'APP_ID_MISMATCH' ? 'tenant_or_app_mismatch' : 'malformed_event',
      reason: error.message,
    }
  }

  const envelopeParsed = authenticatedEnvelopeSchema.safeParse(rawEvent)
  /* v8 ignore next 3 -- normalizeFeishuCardAction already validated rawEvent as a matching object structure. */
  if (!envelopeParsed.success) {
    return { ok: false, code: 'malformed_event', reason: envelopeParsed.error.message }
  }
  const envelope = envelopeParsed.data

  if (
    normalized.tenantKey !== expected.expectedTenantId
    || hasConflictingAppOrTenant(envelope, expected.expectedAppId, expected.expectedTenantId)
  ) {
    return {
      ok: false,
      code: 'tenant_or_app_mismatch',
      reason: 'Authenticated card callback app_id or tenant_key is missing or does not match deployment',
    }
  }

  if (normalized.actionTag !== 'button') {
    return {
      ok: false,
      code: 'malformed_event',
      reason: `Publication approval requires button actionTag; got '${normalized.actionTag}'`,
    }
  }

  if (!isPublicationApprovalCardAction(normalized.actionValue)) {
    return {
      ok: false,
      code: 'not_publication_approval',
      reason: 'Card action kind does not belong to widened text publication approval',
    }
  }

  const actionParsed = publicationCardActionValueSchema.safeParse(normalized.actionValue)
  if (!actionParsed.success) {
    return {
      ok: false,
      code: 'malformed_action_value',
      reason: `Publication approval action value failed strict validation: ${actionParsed.error.message}`,
    }
  }

  const rawEventId = envelope.header?.event_id ?? envelope.event_id ?? ''
  const callbackEventId = rawEventId.trim()
  if (callbackEventId === '') {
    return {
      ok: false,
      code: 'missing_event_id',
      reason: 'Authenticated card callback must include a non-empty event_id for replay protection',
    }
  }

  const sender = extractAuthenticatedSender(envelope)
  if (!sender || sender.senderId !== normalized.operatorId) {
    return {
      ok: false,
      code: 'malformed_event',
      reason: 'Could not unambiguously resolve authenticated operator sender family from card event',
    }
  }

  return {
    ok: true,
    event: {
      provider: 'feishu',
      appId: parseFeishuAppId(normalized.appId),
      tenantId: parseFeishuTenantId(normalized.tenantKey),
      chatId: parseFeishuChatId(normalized.chatId),
      senderFamily: sender.senderFamily,
      senderId: parseFeishuSenderId(sender.senderId),
      openMessageId: normalized.openMessageId,
      callbackEventId,
      actionValue: actionParsed.data,
    },
  }
}

/** Structured authenticated Feishu card callback parsed for a Phase B cloud project publication. */
export interface AuthenticatedCloudProjectPubCardEvent {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly chatId: FeishuChatId
  readonly senderFamily: SenderIdFamily
  readonly senderId: FeishuSenderId
  readonly openMessageId: string
  readonly callbackEventId: string
  readonly actionValue: CloudProjectPublicationCardActionValue
}

/**
 * Parse and authenticate one raw Feishu `card.action.trigger` payload belonging to Phase B
 * cloud project publications (`kind: 'cloud_project_publication_approval'`).
 *
 * @param rawEvent - Raw authenticated Feishu card callback payload.
 * @param expected - Expected application and Feishu tenant identifiers for this deployment.
 * @returns Authenticated cloud project publication card event, or a fail-closed parse error.
 */
export function parseAuthenticatedCloudProjectPubCardEvent(
  rawEvent: unknown,
  expected: {
    readonly expectedAppId: FeishuAppId
    readonly expectedTenantId: FeishuTenantId
  },
):
  | { readonly ok: true; readonly event: AuthenticatedCloudProjectPubCardEvent }
  | { readonly ok: false; readonly code: PublicationCardParseErrorCode; readonly reason: string } {
  let normalized
  try {
    normalized = normalizeFeishuCardAction(rawEvent, { expectedAppId: expected.expectedAppId })
  } catch (error) {
    if (!(error instanceof FeishuNormalizerError)) throw error
    return {
      ok: false,
      code: error.code === 'APP_ID_MISMATCH' ? 'tenant_or_app_mismatch' : 'malformed_event',
      reason: error.message,
    }
  }

  const envelopeParsed = authenticatedEnvelopeSchema.safeParse(rawEvent)
  if (!envelopeParsed.success) {
    return { ok: false, code: 'malformed_event', reason: envelopeParsed.error.message }
  }
  const envelope = envelopeParsed.data

  if (
    normalized.tenantKey !== expected.expectedTenantId
    || hasConflictingAppOrTenant(envelope, expected.expectedAppId, expected.expectedTenantId)
  ) {
    return {
      ok: false,
      code: 'tenant_or_app_mismatch',
      reason: 'Authenticated card callback app_id or tenant_key is missing or does not match deployment',
    }
  }

  if (normalized.actionTag !== 'button') {
    return {
      ok: false,
      code: 'malformed_event',
      reason: `Project publication approval requires button actionTag; got '${normalized.actionTag}'`,
    }
  }

  if (!isCloudProjectPublicationCardAction(normalized.actionValue)) {
    return {
      ok: false,
      code: 'not_publication_approval',
      reason: 'Card action kind does not belong to cloud project publication approval',
    }
  }

  const actionParsed = cloudProjectPublicationCardActionSchema.safeParse(normalized.actionValue)
  if (!actionParsed.success) {
    return {
      ok: false,
      code: 'malformed_action_value',
      reason: `Project publication approval action value failed strict validation: ${actionParsed.error.message}`,
    }
  }

  const rawEventId = envelope.header?.event_id ?? envelope.event_id ?? ''
  const callbackEventId = rawEventId.trim()
  if (callbackEventId === '') {
    return {
      ok: false,
      code: 'missing_event_id',
      reason: 'Authenticated card callback must include a non-empty event_id for replay protection',
    }
  }

  const sender = extractAuthenticatedSender(envelope)
  if (!sender || sender.senderId !== normalized.operatorId) {
    return {
      ok: false,
      code: 'malformed_event',
      reason: 'Could not unambiguously resolve authenticated operator sender family from card event',
    }
  }

  return {
    ok: true,
    event: {
      provider: 'feishu',
      appId: parseFeishuAppId(normalized.appId),
      tenantId: parseFeishuTenantId(normalized.tenantKey),
      chatId: parseFeishuChatId(normalized.chatId),
      senderFamily: sender.senderFamily,
      senderId: parseFeishuSenderId(sender.senderId),
      openMessageId: normalized.openMessageId,
      callbackEventId,
      actionValue: actionParsed.data,
    },
  }
}

function toastForDispatchOutcome(
  dispatch: DispatchPublicationResult,
  locale: ImCardLocale,
): string {
  const labels = toastCopy[locale]
  if (dispatch.ok) return labels.approvedSent
  if (dispatch.status === 'suppressed') return labels.approvedSuppressed
  if (dispatch.status === 'uncertain') return labels.approvedUncertain
  return labels.approvedFailed
}

function resultForExistingPromptState(record: TextPublicationRecord): PublishApprovalPromptResult | null {
  if (record.state !== 'pending_approval') {
    return {
      ok: false,
      status: 'rejected',
      code: 'invalid_state_transition',
      reason: `Publication in state ${record.state} cannot publish an approval prompt`,
      record,
    }
  }
  switch (record.approvalChannel.promptState) {
    case 'pending':
    case 'retry_pending':
      return null
    case 'sent':
      return {
        ok: true,
        status: 'already_published',
        record,
        /* v8 ignore next -- approvalChannelBindingSchema guarantees sent prompts hold a non-empty openMessageId. */
        openMessageId: record.approvalChannel.openMessageId ?? '',
      }
    case 'in_flight':
      return {
        ok: false,
        status: 'in_flight',
        code: 'invalid_state_transition',
        reason: 'Approval prompt send is already in flight',
        record,
      }
    case 'uncertain':
      return {
        ok: false,
        status: 'uncertain',
        code: 'invalid_state_transition',
        reason: 'Approval prompt delivery outcome is uncertain and requires explicit reconciliation before retrying',
        record,
      }
    case 'failed':
      return {
        ok: false,
        status: 'failed',
        code: 'invalid_state_transition',
        reason: 'Approval prompt delivery reached terminal failure and cannot be retried automatically',
        record,
      }
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNever(record.approvalChannel.promptState, 'ApprovalPromptState')
  }
}

/**
 * Feishu Card 2.0 approval prompt publisher and authenticated callback adapter
 * for `ManagerTextPublicationWorkflow`.
 */
export class FeishuPublicationCardAdapter {
  private readonly config: PublicationCardAdapterConfig
  private readonly storage: TextPublicationStorage
  private readonly workflow: ManagerTextPublicationWorkflow
  private readonly publisher: PublicationCardPublisher
  private readonly personResolver: PublicationCanonicalPersonResolver

  /**
   * @param deps - Validated config, durable publication storage, workflow, card publisher, and canonical person resolver.
   */
  constructor(deps: FeishuPublicationCardAdapterDeps) {
    this.config = publicationCardAdapterConfigSchema.parse(deps.config)
    this.storage = deps.storage
    this.workflow = deps.workflow
    this.publisher = deps.publisher
    this.personResolver = deps.personResolver
  }

  /**
   * Authorize the current manager and exact private DM, build the exact-text Card 2.0 prompt,
   * atomically claim a durable in-flight send attempt with a stable prompt retry key, publish
   * once to the verified private DM, and bind the returned `openMessageId` through
   * `workflow.bindApprovalPrompt`. Ambiguous or interrupted sends enter durable `uncertain`
   * state and never auto-replay until explicitly reconciled.
   *
   * @param publicationId - Durable pending publication identifier.
   * @returns Published/bound result, idempotent already-published result, or explicit hold/suppression/refusal.
   */
  publishApprovalPrompt(publicationId: PublicationId): Promise<PublishApprovalPromptResult> {
    return this.workflow.runExclusive(publicationId, async () => {
      const record = this.storage.get(publicationId)
      if (!record) {
        return {
          ok: false,
          status: 'rejected',
          code: 'approval_not_found',
          reason: 'Unknown publication identifier',
        }
      }

      const existingStateResult = resultForExistingPromptState(record)
      if (existingStateResult) {
        return existingStateResult
      }

      const nowMs = this.workflow.nowMs()
      if (nowMs >= record.expiresAt) {
        const expired = await this.storage.markExpired(publicationId, nowMs)
        return {
          ok: false,
          status: 'rejected',
          code: 'approval_expired',
          reason: 'Approval prompt expired before card delivery',
          record: expired,
        }
      }

      if (
        record.appId !== this.config.expectedAppId
        || record.tenantId !== this.config.expectedTenantId
      ) {
        return {
          ok: false,
          status: 'rejected',
          code: 'tenant_or_app_mismatch',
          reason: 'Publication record belongs to a different app or tenant than this card adapter',
          record,
        }
      }

      const channelAuth = await this.workflow.verifyApprovalChannel(record)
      if (!channelAuth.ok) {
        if (channelAuth.suppress) {
          const suppressed = await this.storage.suppress(publicationId, {
            code: channelAuth.code,
            reason: channelAuth.reason,
            actorPersonKey: null,
            nowMs,
          })
          return {
            ok: false,
            status: 'suppressed',
            code: channelAuth.code,
            reason: channelAuth.reason,
            record: suppressed,
          }
        }
        return {
          ok: false,
          status: 'held',
          code: channelAuth.code,
          reason: channelAuth.reason,
          record,
        }
      }

      const built = buildPublicationApprovalCard(record, {
        locale: this.config.locale,
        maxCardBytes: this.config.maxCardBytes,
        maxElementTextChars: this.config.maxElementTextChars,
      })
      if (!built.ok) {
        return {
          ok: false,
          status: built.code === 'card_payload_too_large' ? 'held' : 'rejected',
          code: built.code,
          reason: built.reason,
          record,
          ...(built.byteLength !== undefined ? { byteLength: built.byteLength } : {}),
          ...(built.maxCardBytes !== undefined ? { maxCardBytes: built.maxCardBytes } : {}),
        }
      }

      let claimed: TextPublicationRecord
      try {
        claimed = await this.storage.claimApprovalPromptSend(publicationId, nowMs)
      } catch (error) {
        if (!(error instanceof PublicationStorageError)) throw error
        const latest = this.storage.get(publicationId)
        /* v8 ignore next -- publicationId exists because storage loaded it above before claiming. */
        if (!latest) throw error
        const raceResult = resultForExistingPromptState(latest)
        if (raceResult) return raceResult
        return {
          ok: false,
          status: 'failed',
          code: 'max_attempts_exhausted',
          reason: error.message,
          record: latest,
        }
      }

      let sent: { readonly messageId: string }
      try {
        sent = await this.publisher.sendInteractiveCard(
          claimed.approvalChannel.chatId,
          built.card,
          {
            idempotencyKey: claimed.approvalChannel.promptIdempotencyKey,
            attempt: claimed.approvalChannel.promptAttempts,
          },
        )
      } catch (error) {
        const finishMs = this.workflow.nowMs()
        if (error instanceof FeishuOutboundError) {
          const settled = await this.storage.recordApprovalPromptDefiniteFailure(
            claimed.publicationId,
            claimed.approvalChannel.promptAttempts,
            {
              retryable: error.code === 429,
              error: error.message,
              nowMs: finishMs,
            },
          )
          const canRetry = settled.approvalChannel.promptState === 'retry_pending'
          return {
            ok: false,
            status: canRetry ? 'retry_pending' : 'failed',
            code: error.code === 429 && !canRetry ? 'max_attempts_exhausted' : 'approval_prompt_send_failed',
            reason: error.message,
            record: settled,
          }
        }
        const reason = error instanceof Error ? error.message : String(error)
        const uncertain = await this.storage.recordApprovalPromptUncertain(
          claimed.publicationId,
          claimed.approvalChannel.promptAttempts,
          reason,
          finishMs,
        )
        return {
          ok: false,
          status: 'uncertain',
          code: 'approval_prompt_uncertain',
          reason,
          record: uncertain,
        }
      }

      const finishMs = this.workflow.nowMs()
      const openMessageId = sent.messageId.trim()
      if (openMessageId === '') {
        const reason = 'Card publisher succeeded without returning a non-empty open_message_id'
        const uncertain = await this.storage.recordApprovalPromptUncertain(
          claimed.publicationId,
          claimed.approvalChannel.promptAttempts,
          reason,
          finishMs,
        )
        return {
          ok: false,
          status: 'uncertain',
          code: 'callback_message_mismatch',
          reason,
          record: uncertain,
        }
      }

      const bound = await this.workflow.bindApprovalPrompt({
        publicationId: claimed.publicationId,
        openMessageId,
        publishedAt: finishMs,
        expectedAttempt: claimed.approvalChannel.promptAttempts,
      })
      return {
        ok: true,
        status: 'published',
        record: bound,
        openMessageId,
        card: built.card,
        byteLength: built.byteLength,
      }
    })
  }

  /**
   * Handle one authenticated Feishu `card.action.trigger` event for widened text publication.
   * Derives actor, app, tenant, chat, and message ID strictly from authenticated event metadata
   * and canonical person bindings; rejects any altered card metadata, foreign manager/chat/message,
   * tool-approval callbacks, or replays with zero outbound publication.
   *
   * @param rawEvent - Raw authenticated Feishu card callback payload.
   * @returns Decision outcome, optional dispatch result when configured, and localized toast copy.
   */
  async handleCardAction(rawEvent: unknown): Promise<HandlePublicationCardActionResult> {
    const labels = toastCopy[this.config.locale]
    const parsed = parseAuthenticatedPublicationCardEvent(rawEvent, {
      expectedAppId: this.config.expectedAppId,
      expectedTenantId: this.config.expectedTenantId,
    })
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        reason: parsed.reason,
        toast: parsed.code === 'not_publication_approval' ? labels.ignored : labels.denied,
      }
    }

    const event = parsed.event
    const stored = this.storage.findByApprovalId(event.actionValue.approvalId)
    if (!stored) {
      return {
        ok: false,
        code: 'approval_not_found',
        reason: 'Unknown publication approval identifier',
        toast: labels.denied,
      }
    }

    let resolved: ResolvedAuthenticatedCallbackActor | undefined
    try {
      resolved = await this.personResolver.resolveCallbackActor({
        provider: 'feishu',
        appId: event.appId,
        tenantId: event.tenantId,
        senderFamily: event.senderFamily,
        senderId: event.senderId,
        chatId: event.chatId,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        code: 'approver_mismatch',
        reason: `Canonical person binding resolution failed closed: ${message}`,
        record: stored,
        toast: labels.denied,
      }
    }

    const expectedPersonKey = encodePublicationPersonKey({
      provider: 'feishu',
      appId: event.appId,
      tenantId: event.tenantId,
      senderFamily: event.senderFamily,
      senderId: event.senderId,
    })
    if (
      !resolved
      || resolved.person.appId !== event.appId
      || resolved.person.tenantId !== event.tenantId
      || resolved.person.senderFamily !== event.senderFamily
      || resolved.person.senderId !== event.senderId
      || resolved.person.personKey !== expectedPersonKey
    ) {
      return {
        ok: false,
        code: 'approver_mismatch',
        reason: 'Authenticated callback sender has no matching active canonical person binding',
        record: stored,
        toast: labels.denied,
      }
    }

    const callback: ManagerApprovalCallback = {
      callbackEventId: event.callbackEventId,
      approvalId: event.actionValue.approvalId,
      provider: 'feishu',
      appId: event.appId,
      tenantId: event.tenantId,
      chatId: event.chatId,
      chatKind: resolved.chatKind,
      openMessageId: event.openMessageId,
      actor: resolved.person,
      decision: event.actionValue.decision,
      taskId: event.actionValue.taskId,
      resultVersion: event.actionValue.resultVersion,
      destination: {
        chatId: event.actionValue.destinationChatId,
        chatKind: event.actionValue.destinationChatKind,
      },
      summarySha256: event.actionValue.summarySha256,
      approvalBindingDigest: event.actionValue.approvalBindingDigest,
    }

    const decisionResult = await this.workflow.submitManagerDecision(callback)
    if (!decisionResult.ok) {
      return {
        ok: false,
        code: decisionResult.code,
        reason: decisionResult.reason,
        record: decisionResult.record,
        toast: labels.denied,
      }
    }

    if (decisionResult.decision === 'rejected') {
      return {
        ok: true,
        decision: 'rejected',
        record: decisionResult.record,
        toast: labels.rejected,
      }
    }

    if (!this.config.autoDispatchOnApprove) {
      return {
        ok: true,
        decision: 'approved',
        record: decisionResult.record,
        toast: labels.approvedQueued,
      }
    }

    const dispatch = await this.workflow.dispatchPublication(decisionResult.record.publicationId)
    /* v8 ignore next -- record was just approved in storage; fallback handles unexpected external removal. */
    const latestRecord = dispatch.record ?? decisionResult.record
    return {
      ok: true,
      decision: 'approved',
      record: latestRecord,
      dispatch,
      toast: toastForDispatchOutcome(dispatch, this.config.locale),
    }
  }
}

/**
 * Strict Unix-socket IPC schemas and host command parser connecting `im-ingress`
 * (Feishu WebSocket/OpenAPI + active operator bindings) to `im-runtime` (durable
 * Stage 3 widened text publication authority).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-protocol
 */

import { z } from 'zod'
import { groupMembershipObservationSchema } from './group-audience.ts'
import { identifierFamilies } from './person-identity.ts'
import { publicationCardActionValueSchema } from './publication-card.ts'

/** Active private DM binding snapshot observed from ingress operator bindings. */
export const activeDmBindingSchema = z.object({
  personKey: z.string().min(1),
  chatId: z.string().min(1),
}).strict()

/** Active private DM binding verified by ingress storage. */
export type ActiveDmBinding = z.infer<typeof activeDmBindingSchema>

const reconcileOutcomeSchema = z.enum([
  'confirmed_sent',
  'confirmed_not_sent_retry',
  'confirmed_not_sent_cancel',
])

const settlementOutcomeSchema = z.enum(['sent', 'definite_failure', 'uncertain'])

/** Discriminated Stage 3 publication IPC action payload. */
export const publicationActionSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('request'),
    deliveryKey: z.string().min(1),
    requestId: z.string().min(1),
    operatorId: z.string().min(1),
    text: z.string().min(1),
    destinationAudience: groupMembershipObservationSchema.optional(),
    activeDmBindings: z.array(activeDmBindingSchema),
  }).strict(),
  z.object({
    op: z.literal('poll_and_claim_prompt'),
    activeDmBindings: z.array(activeDmBindingSchema),
  }).strict(),
  z.object({
    op: z.literal('settle_prompt'),
    publicationId: z.string().min(1),
    attempt: z.number().int().positive(),
    outcome: settlementOutcomeSchema,
    openMessageId: z.string().min(1).optional(),
    retryable: z.boolean().optional(),
    error: z.string().min(1).optional(),
  }).strict(),
  z.object({
    op: z.literal('card_decision'),
    callbackEventId: z.string().min(1),
    appId: z.string().min(1),
    tenantId: z.string().min(1),
    chatId: z.string().min(1),
    chatKind: z.enum(['dm', 'group']),
    openMessageId: z.string().min(1),
    senderFamily: z.enum(identifierFamilies),
    senderId: z.string().min(1),
    actionValue: publicationCardActionValueSchema,
    destinationAudience: groupMembershipObservationSchema.optional(),
    activeDmBindings: z.array(activeDmBindingSchema),
  }).strict(),
  z.object({
    op: z.literal('list_ready_dispatches'),
  }).strict(),
  z.object({
    op: z.literal('claim_dispatch'),
    publicationId: z.string().min(1),
    destinationAudience: groupMembershipObservationSchema.optional(),
    activeDmBindings: z.array(activeDmBindingSchema),
  }).strict(),
  z.object({
    op: z.literal('settle_dispatch'),
    publicationId: z.string().min(1),
    attempt: z.number().int().positive(),
    outcome: settlementOutcomeSchema,
    platformMessageId: z.string().min(1).optional(),
    retryable: z.boolean().optional(),
    error: z.string().min(1).optional(),
  }).strict(),
  z.object({
    op: z.literal('reconcile_startup'),
  }).strict(),
  z.object({
    op: z.literal('suppress_for_revoked_person'),
    personKey: z.string().min(1),
    reason: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('revoke_participant'),
    deliveryKey: z.string().min(1),
    operatorId: z.string().min(1),
    target: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('enroll_participant'),
    deliveryKey: z.string().min(1),
    operatorId: z.string().min(1),
    target: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('list_grants'),
    deliveryKey: z.string().min(1),
    operatorId: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('reconcile_uncertain'),
    target: z.enum(['delivery', 'prompt']),
    deliveryKey: z.string().min(1),
    operatorId: z.string().min(1),
    publicationId: z.string().min(1),
    outcome: reconcileOutcomeSchema,
    reason: z.string().min(1),
    messageId: z.string().min(1).optional(),
    activeDmBindings: z.array(activeDmBindingSchema),
  }).strict(),
])

/** Validated Stage 3 publication IPC action payload. */
export type PublicationAction = z.infer<typeof publicationActionSchema>

/** IPC request envelope for Stage 3 widened text publication operations. */
export const publicationActionRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('publication_action'),
  action: publicationActionSchema,
}).strict()

/** Validated IPC request for Stage 3 publication operations. */
export type PublicationActionRequest = z.infer<typeof publicationActionRequestSchema>

/** Discriminated Stage 3 publication IPC response payload. */
export const publicationActionResultSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('request'),
    status: z.enum(['pending_approval', 'rejected']),
    publicationId: z.string().min(1).optional(),
    approvalId: z.string().min(1).optional(),
    deduplicated: z.boolean().optional(),
    code: z.string().min(1).optional(),
    replyText: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('poll_and_claim_prompt'),
    claimed: z.object({
      publicationId: z.string().min(1),
      attempt: z.number().int().positive(),
      idempotencyKey: z.string().min(1),
      chatId: z.string().min(1),
      card: z.record(z.string(), z.unknown()),
    }).strict().nullable(),
  }).strict(),
  z.object({
    op: z.literal('settle_prompt'),
    ok: z.boolean(),
    promptState: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('card_decision'),
    ok: z.boolean(),
    decision: z.enum(['approved', 'rejected']).optional(),
    code: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
    publicationId: z.string().min(1).optional(),
    toast: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('list_ready_dispatches'),
    items: z.array(z.object({
      publicationId: z.string().min(1),
      destinationChatId: z.string().min(1),
    }).strict()),
  }).strict(),
  z.object({
    op: z.literal('claim_dispatch'),
    decision: z.enum(['send', 'suppressed', 'skip']),
    publicationId: z.string().min(1),
    attempt: z.number().int().positive().optional(),
    idempotencyKey: z.string().min(1).optional(),
    chatId: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    summarySha256: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  }).strict(),
  z.object({
    op: z.literal('settle_dispatch'),
    ok: z.boolean(),
    state: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('reconcile_startup'),
    reconciledCount: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    op: z.literal('suppress_for_revoked_person'),
    suppressedCount: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    op: z.literal('revoke_participant'),
    ok: z.boolean(),
    code: z.string().min(1).optional(),
    suppressedCount: z.number().int().nonnegative(),
    replyText: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('enroll_participant'),
    ok: z.boolean(),
    changed: z.boolean(),
    restored: z.boolean(),
    personKey: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    replyText: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('list_grants'),
    ok: z.boolean(),
    owners: z.array(z.string().min(1)),
    readers: z.array(z.string().min(1)),
    revokedReaders: z.array(z.string().min(1)),
    replyText: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('reconcile_uncertain'),
    ok: z.boolean(),
    code: z.string().min(1).optional(),
    replyText: z.string().min(1),
  }).strict(),
])

/** Validated Stage 3 publication IPC result payload. */
export type PublicationActionResult = z.infer<typeof publicationActionResultSchema>

/** IPC response envelope for Stage 3 widened text publication operations. */
export const publicationActionResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('publication_action_ack'),
  result: publicationActionResultSchema,
}).strict()

/** Validated IPC response for Stage 3 publication operations. */
export type PublicationActionResponse = z.infer<typeof publicationActionResponseSchema>

/** Explicit Stage 3 host command parsed from an authorized IM delivery. */
export type Stage3Command =
  | {
    readonly kind: 'publish'
    readonly taskId: string
    readonly destinationChatId: string
    readonly managerSenderId?: string | undefined
  }
  | {
    readonly kind: 'publish_file'
    readonly taskId: string
    readonly destinationChatId: string
    readonly fileName: string
  }
  | {
    readonly kind: 'revoke_participant'
    readonly target: string
  }
  | {
    readonly kind: 'enroll_participant'
    readonly target: string
  }
  | {
    readonly kind: 'list_grants'
  }
  | {
    readonly kind: 'reconcile_delivery' | 'reconcile_prompt'
    readonly publicationId: string
    readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
    readonly messageId?: string | undefined
  }

/**
 * Parse an explicit Stage 3 host command (`im-op:publish`, `im-op:publish-file`,
 * `im-op:enroll`, `im-op:restore`, `im-op:revoke`, `im-op:grants`,
 * `im-op:reconcile-publication`, `im-op:reconcile-prompt`).
 * Returns undefined for ordinary conversation or non-Stage-3 commands.
 *
 * @param prompt - Mention-stripped incoming message text.
 * @returns Parsed Stage 3 host command, or undefined.
 */
export function parseStage3Command(prompt: string): Stage3Command | undefined {
  const trimmed = prompt.trim()
  if (trimmed.startsWith('im-op:publish-file')) {
    const parts = trimmed.split(/\s+/)
    const taskId = parts[1] ?? ''
    const destinationChatId = parts[2] ?? ''
    const fileName = parts.slice(3).join(' ') || 'attachment'
    return { kind: 'publish_file', taskId, destinationChatId, fileName }
  }
  if (trimmed === 'im-op:publish' || trimmed.startsWith('im-op:publish ')) {
    const parts = trimmed.split(/\s+/)
    const taskId = parts[1] ?? ''
    const destinationChatId = parts[2] ?? ''
    const managerSenderId = parts[3]
    return {
      kind: 'publish',
      taskId,
      destinationChatId,
      ...(managerSenderId !== undefined ? { managerSenderId } : {}),
    }
  }
  if (trimmed.startsWith('im-op:revoke ')) {
    const target = trimmed.slice('im-op:revoke '.length).trim()
    if (target !== '') return { kind: 'revoke_participant', target }
  }
  if (trimmed.startsWith('im-op:enroll ')) {
    const target = trimmed.slice('im-op:enroll '.length).trim()
    if (target !== '') return { kind: 'enroll_participant', target }
  }
  if (trimmed.startsWith('im-op:restore ')) {
    const target = trimmed.slice('im-op:restore '.length).trim()
    if (target !== '') return { kind: 'enroll_participant', target }
  }
  if (trimmed === 'im-op:grants') {
    return { kind: 'list_grants' }
  }
  const recRegex = new RegExp(
    '^im-op:(reconcile-publication|reconcile-prompt)\\s+(\\S+)\\s+'
    + '(confirmed_sent|confirmed_not_sent_retry|confirmed_not_sent_cancel)(?:\\s+(\\S+))?$',
  )
  const recMatch = recRegex.exec(trimmed)
  if (recMatch?.[1] && recMatch[2] && recMatch[3]) {
    const parsedOutcome = reconcileOutcomeSchema.safeParse(recMatch[3])
    if (parsedOutcome.success) {
      return {
        kind: recMatch[1] === 'reconcile-publication' ? 'reconcile_delivery' : 'reconcile_prompt',
        publicationId: recMatch[2],
        outcome: parsedOutcome.data,
        ...(recMatch[4] !== undefined ? { messageId: recMatch[4] } : {}),
      }
    }
  }
  return undefined
}

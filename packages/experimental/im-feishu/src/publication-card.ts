/**
 * Feishu Card 2.0 presentation and strict callback payload schema for Stage 3
 * manager-approved widened text publication. Keeps widening approval independent
 * of optional tool approvals and never truncates immutable summary text.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-card
 */

import { Buffer } from 'node:buffer'
import { z } from 'zod'
import type { ImCardLocale } from './interaction-cards.ts'
import {
  hashSummaryText,
  parsePublicationApprovalId,
  parsePublicationTaskId,
  parseResultVersion,
  publicationChatKindSchema,
  type PublicationApprovalId,
  type PublicationChatKind,
  type PublicationTaskId,
  type ResultVersion,
  type TextPublicationRecord,
} from './publication-types.ts'
import { parseFeishuChatId, type FeishuChatId } from './types.ts'

/** Distinct Card 2.0 action kind keeping widened text publication independent of tool approvals. */
export const PUBLICATION_APPROVAL_CARD_KIND = 'stage3_text_publication_approval' as const

/** Hard Feishu Card 2.0 serialized payload ceiling (30 KB). */
export const FEISHU_CARD_MAX_BYTES_CEILING = 30_000

/** Hard ceiling for a single plain_text element in Feishu Card 2.0. */
export const FEISHU_CARD_ELEMENT_TEXT_CEILING = 10_000

const cardCopy = {
  en: {
    title: 'Widened text publication approval',
    approve: 'Approve exact version',
    reject: 'Reject',
    project: 'Project',
    task: 'Task',
    version: 'Version',
    snapshot: 'Snapshot',
    destination: 'Destination',
    digest: 'Summary SHA-256',
    summaryHeading: 'Exact text to publish:',
  },
  zh: {
    title: '扩大范围文本发布审批',
    approve: '批准此确切版本',
    reject: '拒绝',
    project: '项目',
    task: '任务',
    version: '结果版本',
    snapshot: '快照版本',
    destination: '目标会话',
    digest: '文本摘要 SHA-256',
    summaryHeading: '待发布确切文本：',
  },
} as const

/** Validated deployment bounds for rendering a manager publication approval card. */
export const publicationCardLimitsSchema = z.object({
  locale: z.enum(['en', 'zh']),
  maxCardBytes: z.number().int().positive().max(FEISHU_CARD_MAX_BYTES_CEILING),
  maxElementTextChars: z.number().int().positive().max(FEISHU_CARD_ELEMENT_TEXT_CEILING),
}).strict()

/** Deployment-configured locale and payload size limits for publication approval cards. */
export type PublicationCardLimits = z.infer<typeof publicationCardLimitsSchema>

const nonEmptyTrimmed = z.string().refine(value => value.trim().length > 0, 'Value cannot be empty')
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be a 64-character lowercase SHA-256 hex digest')

/**
 * Strict Card 2.0 button callback payload schema for widened text publication.
 * Rejects any injected identity claims (`actor`, `openId`, `operatorId`, `appId`, `tenantId`, `chatId`, etc.)
 * because actor and channel identity must come solely from authenticated Feishu event metadata.
 */
export const publicationCardActionValueSchema = z.object({
  kind: z.literal(PUBLICATION_APPROVAL_CARD_KIND),
  approvalId: nonEmptyTrimmed.transform(parsePublicationApprovalId),
  decision: z.enum(['approve', 'reject']),
  taskId: nonEmptyTrimmed.transform(parsePublicationTaskId),
  resultVersion: nonEmptyTrimmed.transform(parseResultVersion),
  destinationChatId: nonEmptyTrimmed.transform(parseFeishuChatId),
  destinationChatKind: publicationChatKindSchema,
  summarySha256: sha256HexSchema,
  approvalBindingDigest: sha256HexSchema,
}).strict()

/** Validated button action value bound strictly to one pending publication record. */
export interface PublicationCardActionValue {
  readonly kind: typeof PUBLICATION_APPROVAL_CARD_KIND
  readonly approvalId: PublicationApprovalId
  readonly decision: 'approve' | 'reject'
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly destinationChatId: FeishuChatId
  readonly destinationChatKind: PublicationChatKind
  readonly summarySha256: string
  readonly approvalBindingDigest: string
}

/** Result of rendering a manager approval prompt card without silent text truncation. */
export type BuildPublicationCardResult =
  | {
    readonly ok: true
    readonly card: Readonly<Record<string, unknown>>
    readonly byteLength: number
  }
  | {
    readonly ok: false
    readonly code: 'card_payload_too_large' | 'summary_changed' | 'invalid_state_transition'
    readonly reason: string
    readonly byteLength?: number | undefined
    readonly maxCardBytes?: number | undefined
  }

function plainText(content: string): { readonly tag: 'plain_text'; readonly content: string } {
  return { tag: 'plain_text', content }
}

function textDiv(content: string): { readonly tag: 'div'; readonly text: { readonly tag: 'plain_text'; readonly content: string } } {
  return { tag: 'div', text: plainText(content) }
}

function formatDestinationDisplay(record: TextPublicationRecord): string {
  const dest = record.destination
  return dest.label ? `${dest.label} (${dest.chatId}, ${dest.chatKind})` : `${dest.chatId} (${dest.chatKind})`
}

function buildActionButton(
  record: TextPublicationRecord,
  decision: 'approve' | 'reject',
  label: string,
): Record<string, unknown> {
  const value: PublicationCardActionValue = {
    kind: PUBLICATION_APPROVAL_CARD_KIND,
    approvalId: record.approvalId,
    decision,
    taskId: record.taskId,
    resultVersion: record.resultVersion,
    destinationChatId: record.destination.chatId,
    destinationChatKind: record.destination.chatKind,
    summarySha256: record.summarySha256,
    approvalBindingDigest: record.approvalBindingDigest,
  }
  return {
    tag: 'button',
    text: plainText(label),
    type: decision === 'approve' ? 'primary' : 'danger',
    behaviors: [{ type: 'callback', value }],
  }
}

/**
 * Check whether an actionValue object declares the widened text publication approval kind.
 *
 * @param actionValue - Raw callback action value object from a normalized Feishu card event.
 * @returns True only when `actionValue.kind` equals `PUBLICATION_APPROVAL_CARD_KIND`.
 */
export function isPublicationApprovalCardAction(actionValue: Readonly<Record<string, unknown>>): boolean {
  return actionValue.kind === PUBLICATION_APPROVAL_CARD_KIND
}

/**
 * Build a Feishu Card 2.0 approval prompt presenting the exact immutable summary text,
 * task/result version, pinned snapshot version, exact destination, and SHA-256 digest.
 * Fails closed without truncating text if the exact summary or full card exceeds configured bounds.
 *
 * @param record - Pending durable text publication record.
 * @param limits - Validated locale and payload size limits.
 * @returns Rendered Card 2.0 payload and byte count, or an explicit refusal.
 */
export function buildPublicationApprovalCard(
  record: TextPublicationRecord,
  limits: PublicationCardLimits,
): BuildPublicationCardResult {
  const validatedLimits = publicationCardLimitsSchema.parse(limits)
  if (record.state !== 'pending_approval') {
    return {
      ok: false,
      code: 'invalid_state_transition',
      reason: `Approval card can only be rendered for pending_approval records; got ${record.state}`,
    }
  }
  if (hashSummaryText(record.summaryText) !== record.summarySha256) {
    return {
      ok: false,
      code: 'summary_changed',
      reason: 'Stored summary text does not match its immutable SHA-256 digest',
    }
  }

  const locale: ImCardLocale = validatedLimits.locale
  const labels = cardCopy[locale]
  const metadataText = [
    `${labels.project}: ${record.projectCode}`,
    `${labels.task}: ${record.taskId}`,
    `${labels.version}: ${record.resultVersion}`,
    `${labels.snapshot}: ${record.sourceSnapshotVersion}`,
    `${labels.destination}: ${formatDestinationDisplay(record)}`,
    `${labels.digest}: ${record.summarySha256}`,
  ].join('\n')

  if (
    metadataText.length > validatedLimits.maxElementTextChars
    || record.summaryText.length > validatedLimits.maxElementTextChars
  ) {
    return {
      ok: false,
      code: 'card_payload_too_large',
      reason: `Immutable summary or metadata exceeds card text element limit (${validatedLimits.maxElementTextChars} chars); held without truncation`,
    }
  }

  const card: Record<string, unknown> = {
    schema: '2.0',
    config: { enable_forward: false },
    header: { title: plainText(labels.title) },
    body: {
      elements: [
        textDiv(metadataText),
        textDiv(labels.summaryHeading),
        textDiv(record.summaryText),
        buildActionButton(record, 'approve', labels.approve),
        buildActionButton(record, 'reject', labels.reject),
      ],
    },
  }

  const byteLength = Buffer.byteLength(JSON.stringify(card), 'utf8')
  if (byteLength > validatedLimits.maxCardBytes) {
    return {
      ok: false,
      code: 'card_payload_too_large',
      reason: `Approval card payload (${byteLength} bytes) exceeds configured maxCardBytes (${validatedLimits.maxCardBytes}); held without truncation`,
      byteLength,
      maxCardBytes: validatedLimits.maxCardBytes,
    }
  }

  return { ok: true, card, byteLength }
}

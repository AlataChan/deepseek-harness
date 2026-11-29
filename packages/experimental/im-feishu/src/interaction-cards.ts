/** Feishu Card 2.0 presentation; callback data contains opaque action IDs only. */
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import type { PendingApprovalCard } from './approval-broker.ts'
import type { PendingQuestionCard } from './question-broker.ts'

const copy = {
  en: {
    approval: 'Tool approval required',
    toolLabel: 'Tool: ',
    summaryLabel: 'Summary: ',
    singleUseNote: 'Single-use for this exact pending tool call only. Pre-restart taps never auto-execute.',
    allow: 'Allow once',
    reject: 'Reject',
    unavailable: 'Arguments unavailable; approval disabled',
    settledAllowed: 'Approved once for this tool call.',
    settledRejected: 'Rejected. The tool call was not allowed.',
    settledReissued: 'Service restarted; this old card is expired and a fresh card was issued for the current pending call.',
    settledExpired: 'This approval card has expired or is no longer pending; no action was executed.',
    questions: 'Your answer is needed',
    choose: 'Choose an option',
    other: 'Other answer',
    submit: 'Submit answer',
  },
  zh: {
    approval: '工具操作审批',
    toolLabel: '操作工具：',
    summaryLabel: '操作摘要：',
    singleUseNote: '说明：仅批准当前这一次待执行调用；若服务重启，旧审批卡自动失效且不会直接触发执行。',
    allow: '仅批准本次',
    reject: '拒绝',
    unavailable: '参数不可用，无法批准',
    settledAllowed: '状态：已批准本次操作（单次生效）。',
    settledRejected: '状态：已拒绝本次操作。',
    settledReissued: '状态：服务已重启，旧审批卡已失效，已为当前待审批调用重新发送新审批卡。',
    settledExpired: '状态：该审批卡已失效或已结束，未执行任何操作。',
    questions: '需要您的回答',
    choose: '请选择',
    other: '其他回答',
    submit: '提交回答',
  },
} as const
/** Locale belongs to the explicitly configured IM surface. */
export type ImCardLocale = keyof typeof copy
/** Terminal visual outcome rendered on an inert replacement approval card. */
export type SettledApprovalOutcome = 'allowed' | 'rejected' | 'reissued' | 'expired'
const plain = (content: string) => ({ tag: 'plain_text', content })
const text = (content: string) => ({ tag: 'div', text: plain(content) })

function normalizePosix(value: string): string {
  return value.replaceAll('\\', '/').replace(/\/+$/u, '')
}

function stripKnownRoots(pathText: string, roots: readonly string[]): string | undefined {
  const normalized = normalizePosix(pathText)
  for (const rawRoot of roots) {
    const root = normalizePosix(rawRoot)
    if (root.length === 0) continue
    if (normalized === root) return '[redacted-path]'
    if (normalized.startsWith(`${root}/`)) {
      const relative = normalized.slice(root.length + 1)
      if (relative.length > 0 && !relative.split('/').includes('..')) {
        return relative
      }
    }
  }
  return undefined
}

function summarizeFilesystemPath(rawPath: string, roots: readonly string[]): string {
  const withoutScheme = rawPath.replace(/^file:\/\//iu, '')
  const relative = stripKnownRoots(withoutScheme, roots)
  if (relative !== undefined) return relative

  const normalized = normalizePosix(withoutScheme)
  // Preserve task-relative or snapshot-relative target for persisted paths even without live cwd.
  const draftMatch = /(?:^|\/)(?:publish\/)?drafts\/[^/]+\/(.+)$/u.exec(normalized)
  if (draftMatch?.[1] && !draftMatch[1].split('/').includes('..')) {
    return draftMatch[1]
  }
  const snapshotMatch = /(?:^|\/)(?:publish\/)?snapshots\/[^/]+\/[^/]+\/(.+)$/u.exec(normalized)
  if (snapshotMatch?.[1] && !snapshotMatch[1].split('/').includes('..')) {
    return snapshotMatch[1]
  }

  if (withoutScheme.endsWith('/') || withoutScheme.endsWith('\\')) return '[redacted-path]'
  const segments = normalized.split('/').filter(Boolean)
  const leaf = segments[segments.length - 1] ?? ''
  if (leaf.length > 0 && !leaf.startsWith('.') && leaf.includes('.') && !leaf.toLowerCase().endsWith('.env')) {
    return leaf
  }
  return '[redacted-path]'
}

function replacePathToken(
  prefix: string,
  token: string,
  roots: readonly string[],
): string {
  const trailMatch = /([,;。，]+)$/u.exec(token)
  const trail = trailMatch?.[1] ?? ''
  const clean = trail.length > 0 ? token.slice(0, -trail.length) : token
  return `${prefix}${summarizeFilesystemPath(clean, roots)}${trail}`
}

/**
 * Redact secrets, terminal escapes, and host filesystem paths from an approval card summary
 * while preserving the useful filename or task-relative target.
 * @param summary - Tool-owned presentation title or persisted approval summary.
 * @param roots - Optional trusted task/workspace roots stripped to produce task-relative targets.
 * @returns Redacted summary safe for Feishu Card 2.0 display.
 */
export function redactApprovalSummary(summary: string, roots: readonly string[] = []): string {
  const clean = summary
    .replace(/((?:password|secret|token|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|$))/g, '')
  return clean
    .replace(/(^|[\s"'(=:[{])(file:\/\/\/[^\s"'<>|)\]}]+)/giu, (_m, p: string, pathToken: string) =>
      replacePathToken(p, pathToken, roots))
    .replace(/(^|[\s"'(=:[{])((?:[A-Za-z]:\\|\\\\[^\\\s"'<>|]+\\[^\\\s"'<>|]+\\)[^\s"'<>|)\]}]*)/gu, (_m, p: string, pathToken: string) =>
      replacePathToken(p, pathToken, roots))
    .replace(/(^|[\s"'(=[{]|:(?!\/\/))(\/[^\s"'<>|)\]}]+)/gu, (_m, p: string, pathToken: string) =>
      replacePathToken(p, pathToken, roots))
    .replace(/(^|[\s"'(=:[{])((?:\.\.[\\/])+[^\s"'<>|)\]}]*)/gu, (_m, p: string, pathToken: string) =>
      replacePathToken(p, pathToken, roots))
}

/**
 * Build a readable redacted approval card with single-use callback actions.
 * @param card - Current tenant-produced redacted approval card.
 * @param locale - Explicit surface locale.
 * @returns Card 2.0 JSON, with no raw arguments or external routing identity in button values.
 */
export function approvalCard(card: PendingApprovalCard, locale: ImCardLocale): Record<string, JsonValue> {
  const labels = copy[locale]
  const displaySummary = card.summary === null ? labels.unavailable : redactApprovalSummary(card.summary)
  const button = (decision: 'allow' | 'reject', label: string) => ({
    tag: 'button',
    text: plain(label),
    type: decision === 'allow' ? 'primary' : 'danger',
    disabled: decision === 'allow' && !card.canAllow,
    behaviors: [{ type: 'callback', value: { actionId: card.actionId, kind: 'approval', decision } }],
  })
  return {
    schema: '2.0',
    config: { enable_forward: false },
    header: { title: plain(labels.approval), template: card.canAllow ? 'orange' : 'red' },
    body: {
      elements: [
        text(`${labels.toolLabel}${card.toolName}`),
        text(`${labels.summaryLabel}${displaySummary}`),
        text(labels.singleUseNote),
        button('allow', labels.allow),
        button('reject', labels.reject),
      ],
    },
  }
}

/**
 * Build an inert replacement approval card (zero clickable buttons) once a card is consumed,
 * rejected, expired, or superseded after restart.
 * @param card - Original published approval card metadata.
 * @param locale - Explicit surface locale.
 * @param outcome - Terminal outcome to display to the operator.
 * @returns Card 2.0 JSON with buttons removed.
 */
export function settledApprovalCard(
  card: Pick<PendingApprovalCard, 'toolName' | 'summary'>,
  locale: ImCardLocale,
  outcome: SettledApprovalOutcome,
): Record<string, JsonValue> {
  const labels = copy[locale]
  const displaySummary = card.summary === null ? labels.unavailable : redactApprovalSummary(card.summary)
  const statusText = outcome === 'allowed'
    ? labels.settledAllowed
    : outcome === 'rejected'
      ? labels.settledRejected
      : outcome === 'reissued'
        ? labels.settledReissued
        : labels.settledExpired
  const template = outcome === 'allowed' ? 'green' : outcome === 'reissued' ? 'blue' : 'grey'
  return {
    schema: '2.0',
    config: { enable_forward: false },
    header: { title: plain(labels.approval), template },
    body: {
      elements: [
        text(`${labels.toolLabel}${card.toolName}`),
        text(`${labels.summaryLabel}${displaySummary}`),
        text(statusText),
      ],
    },
  }
}

/**
 * Build a structured question form with opaque option identifiers.
 * @param card - Bounded current structured questions.
 * @param locale - Explicit surface locale.
 * @returns A form with indexed opaque component/option names; user labels are plain text.
 */
export function questionCard(card: PendingQuestionCard, locale: ImCardLocale): Record<string, unknown> {
  if (card.questions.length > 30) throw new Error('Question card exceeds platform element limit')
  const labels = copy[locale]
  const elements: Record<string, unknown>[] = []
  card.questions.forEach((question, index) => {
    elements.push(text(question.question))
    if (question.detail) elements.push(text(question.detail))
    if (question.options?.length) {
      elements.push({ tag: question.multiSelect ? 'multi_select_static' : 'select_static', name: `s${index}`,
        placeholder: plain(labels.choose), options: question.options.map((option, optionIndex) => ({
          text: plain(option.label), value: `o${optionIndex}`,
        })) })
    }
    elements.push({ tag: 'input', name: `c${index}`, placeholder: plain(labels.other), input_type: 'multiline_text', max_length: 1000 })
  })
  elements.push({ tag: 'button', name: `question_${card.actionId}`, text: plain(labels.submit),
    type: 'primary', form_action_type: 'submit' })
  return { schema: '2.0', config: { enable_forward: false }, header: { title: plain(labels.questions) },
    body: { elements: [{ tag: 'form', name: 'questions', elements }] } }
}

/**
 * Resolve submitted values against the exact published questions.
 * @param card - Exact stored question card that was published.
 * @param input - Validated SDK form_value object from a verified callback.
 * @returns Structured answers matching the original question and option labels.
 */
export function parseQuestionForm(card: PendingQuestionCard, input: unknown): AskUserQuestionAnswer {
  const form = z.record(z.string(), z.union([z.string(), z.array(z.string())])).parse(input)
  const expected = new Set(card.questions.flatMap((question, index) => [
    `c${index}`, ...(question.options?.length ? [`s${index}`] : []),
  ]))
  if (Object.keys(form).some(key => !expected.has(key))) throw new Error('Unknown question form component')
  return { answers: card.questions.map((question, index) => {
    const selected = form[`s${index}`]
    const values = selected === undefined || selected === '' ? [] : typeof selected === 'string' ? [selected] : selected
    const custom = form[`c${index}`]
    if (custom !== undefined && typeof custom !== 'string') throw new Error('Custom answer must be text')
    if (values.length > 1 && !question.multiSelect) throw new Error('Multiple answers to single-select question')
    return { id: question.id, selected: values.map((value) => {
      if (!/^o(?:0|[1-9]\d*)$/.test(value)) throw new Error('Unknown option identity')
      const option = question.options?.[Number(value.slice(1))]
      if (!option) throw new Error('Option outside question')
      return option.label
    }), ...(custom !== undefined ? { custom } : {}) }
  }) }
}

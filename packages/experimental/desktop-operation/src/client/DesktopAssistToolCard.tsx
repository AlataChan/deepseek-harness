/**
 * Keyed `tool.call.toolview` card for `observe_app`, `point_to_control`, `propose_edit`,
 * and `perform_ui_action`.
 * Renders sanitized control/step metadata, loads authorized masked window crops via `loadImage`,
 * reconciles durable `desktop_assist_actions` outcomes via `session.readRecoveryActions`, and
 * offers inline local field inspection (`session.runRecoveryCheck`) for unresolved edits.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/DesktopAssistToolCard
 */

import { useEffect, useState } from 'react'
import {
  DisclosureRow,
  IconInspectOutlineRegular,
  IconShieldOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  AssistClientRecoveryCheckValue,
  AssistClientRecoveryOutcome,
  AssistClientRecoverySummary,
} from '../assist-remote-types.ts'
import type { AssistSource } from './assist-source.ts'
import { NS, type DesktopAssistKey } from './locales.ts'
import css from './DesktopAssistToolCard.module.css'

/** Injected shared controller and active session lookup for recovery reconciliation. */
export interface DesktopAssistToolCardInjected {
  readonly source: AssistSource
  readonly getActiveSessionId: () => string | undefined
}

/** Combined props for {@link DesktopAssistToolCard}. */
export type DesktopAssistToolCardProps =
  ToolCallViewProps
  & InjectFace<DesktopAssistToolCardInjected>
  & PropsLocale<typeof NS>

const TOOL_TITLE_KEYS: Readonly<Record<string, DesktopAssistKey>> = {
  observe_app: 'tool.observe',
  point_to_control: 'tool.point',
  propose_edit: 'tool.edit',
  perform_ui_action: 'tool.uiAction',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringArg(args: unknown, key: string): string | undefined {
  if (!isRecord(args)) return undefined
  if (typeof args.text === 'function') {
    const value = (args as { text(k: string): unknown }).text(key)
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  const value = args[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readResultText(
  block: Extract<ToolCallViewProps, { readonly phase: 'result' }>['block'],
): string | undefined {
  const content: unknown = block.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function readResultImage(
  block: Extract<ToolCallViewProps, { readonly phase: 'result' }>['block'],
): ImageAttachmentRef | undefined {
  const content: unknown = block.content
  if (!Array.isArray(content)) return undefined
  const parts: readonly unknown[] = content
  for (const part of parts) {
    if (isRecord(part) && part.type === 'image' && part.attachment !== undefined) {
      return part.attachment as ImageAttachmentRef
    }
  }
  return undefined
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined || !text.trim().startsWith('{')) return undefined
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function outcomeLocaleKey(outcome: AssistClientRecoveryOutcome): DesktopAssistKey {
  switch (outcome) {
    case 'verified': return 'tool.outcome.verified'
    case 'verified-cancelled': return 'tool.outcome.verifiedCancelled'
    case 'verified-unavailable': return 'tool.outcome.verifiedUnavailable'
    case 'not-submitted': return 'tool.outcome.notSubmitted'
    case 'requires-user-click': return 'tool.outcome.requiresUserClick'
    case 'rejected': return 'tool.outcome.rejected'
    case 'unresolved': return 'tool.outcome.unresolved'
  }
}

function outcomeFromParsedResult(
  parsed: Record<string, unknown> | undefined,
  isError: boolean,
): AssistClientRecoveryOutcome | undefined {
  if (parsed === undefined) return isError ? 'unresolved' : undefined
  const raw = typeof parsed.outcome === 'string'
    ? parsed.outcome
    : (typeof parsed.status === 'string' ? parsed.status : undefined)
  if (raw === 'verified') return 'verified'
  if (raw === 'verified-cancelled') return 'verified-cancelled'
  if (raw === 'verified-unavailable') return 'verified-unavailable'
  if (raw === 'requires-user-click' || raw === 'refused-requires-user-click') return 'requires-user-click'
  if (raw === 'not-submitted' || raw === 'refused-before-submission' || raw === 'refused-focused' || raw === 'refused-quiet-period' || raw === 'refused-value-changed' || raw === 'refused-revoked' || raw === 'refused-precondition') {
    return 'not-submitted'
  }
  if (raw === 'rejected' || raw === 'refused-allowlist') return 'rejected'
  if (raw === 'unresolved' || raw === 'unknown' || raw === 'readback-mismatch' || raw === 'readback-timeout' || raw === 'revoked-after-submission' || raw === 'ax-error' || raw === 'verify-timeout') {
    return 'unresolved'
  }
  if (parsed.ok === true) return 'verified'
  return isError ? 'unresolved' : undefined
}

function formatCheckMessage(
  result: AssistClientRecoveryCheckValue,
  t: (key: DesktopAssistKey) => string,
): string {
  if (result.status === 'checked') {
    return result.empty ? t('recovery.resultEmpty') : t('recovery.resultNonEmpty')
  }
  if (result.status === 'cancelled') return t('recovery.resultCancelled')
  if (result.status === 'manual-inspection') return t('recovery.resultManual')
  return t('recovery.unavailable')
}

/**
 * Render one `observe_app`, `point_to_control`, `propose_edit`, or `perform_ui_action` tool call row.
 * @param props - Slot props, shared store, active session resolver, and locale translator.
 * @returns Keyed DisclosureRow card.
 */
export function DesktopAssistToolCard({
  phase, block, toolName, useDisclosure, loadImage, source, getActiveSessionId, t,
}: DesktopAssistToolCardProps) {
  const { expanded: open, toggle: toggleOpen } = useDisclosure()
  const args: unknown = block.args
  const outputText = phase === 'result' ? readResultText(block) : undefined
  const parsedResult = parseJsonObject(outputText)
  const imageAttachment = phase === 'result' ? readResultImage(block) : undefined
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [reconciled, setReconciled] = useState<AssistClientRecoverySummary | null>(null)
  const [checkingField, setCheckingField] = useState(false)
  const [checkResult, setCheckResult] = useState<AssistClientRecoveryCheckValue | null>(null)

  const actionId = typeof parsedResult?.actionId === 'string'
    ? parsedResult.actionId
    : readStringArg(args, 'actionId')
  const fieldLabel = readStringArg(args, 'controlTitle')
    ?? readStringArg(args, 'staticLabel')
    ?? readStringArg(args, 'controlIdentifier')
    ?? (typeof parsedResult?.detail === 'string' ? parsedResult.detail : '')

  useEffect(() => {
    if (!open || imageAttachment === undefined) return undefined
    let alive = true
    void loadImage(imageAttachment)
      .then((url) => { if (alive) setImageUrl(url) })
      .catch(() => { if (alive) setImageUrl(null) })
    return () => { alive = false }
  }, [open, imageAttachment, loadImage])

  useEffect(() => {
    setReconciled(null)
    setCheckResult(null)
    if ((toolName !== 'propose_edit' && toolName !== 'perform_ui_action') || phase !== 'result') return undefined
    const sessionId = getActiveSessionId()
    if (sessionId === undefined) return undefined
    let alive = true
    void source.readSessionRecoveryActions(sessionId).then((actions) => {
      if (!alive || actions === null) return
      const match = actionId !== undefined
        ? actions.find(a => a.actionId === actionId)
        : actions.find(a => a.fieldLabel === fieldLabel)
      if (match !== undefined) setReconciled(match)
    })
    return () => { alive = false }
  }, [toolName, phase, actionId, fieldLabel, getActiveSessionId, source])

  const running = phase === 'preparing' || phase === 'start'
  const effectiveOutcome = (toolName === 'propose_edit' || toolName === 'perform_ui_action') && phase === 'result'
    ? (reconciled?.outcome ?? outcomeFromParsedResult(parsedResult, block.isError))
    : undefined
  const failed = phase === 'result' && (
    block.isError
    || effectiveOutcome === 'rejected'
    || effectiveOutcome === 'unresolved'
  )
  const isFallbackText = toolName === 'point_to_control' && parsedResult?.fallbackToText === true

  const titleKey = TOOL_TITLE_KEYS[toolName] ?? 'tool.observe'
  const badgeText = effectiveOutcome !== undefined
    ? t(outcomeLocaleKey(effectiveOutcome))
    : isFallbackText
      ? t('tool.fallbackText')
      : undefined
  const badgeClass = effectiveOutcome === 'verified' || effectiveOutcome === 'verified-cancelled' || effectiveOutcome === 'verified-unavailable'
    ? `${css.badge} ${css.badgeSuccess}`
    : effectiveOutcome === 'unresolved' || effectiveOutcome === 'not-submitted' || effectiveOutcome === 'requires-user-click'
      ? `${css.badge} ${css.badgeWarn}`
      : effectiveOutcome === 'rejected'
        ? `${css.badge} ${css.badgeError}`
        : css.badge

  const icon = failed
    ? <StateDot state="error" />
    : running
      ? <StateDot state="ongoing" />
      : toolName === 'propose_edit' || toolName === 'perform_ui_action'
        ? <IconShieldOutlineRegular size={14} />
        : <IconInspectOutlineRegular size={14} />

  const summary = running
    ? t('tool.running')
    : (readStringArg(args, 'instruction') ?? fieldLabel)

  const handleCheckField = async (): Promise<void> => {
    /* v8 ignore next -- button only renders when reconciled is non-null and not already checking */
    if (reconciled === null || checkingField) return
    setCheckingField(true)
    try {
      const res = await source.runRecoveryCheck(reconciled.sessionId, reconciled.actionId)
      setCheckResult(res)
    } finally {
      setCheckingField(false)
    }
  }

  return (
    <div className={css.card} data-desktop-assist-tool-card={toolName}>
      <DisclosureRow
        icon={icon}
        title={t(titleKey)}
        open={open}
        expandable={true}
        running={running}
        keepContentWhenOpen={true}
        collapsedContent={(
          <span className={css.summaryWrap}>
            {badgeText !== undefined && <span className={badgeClass}>{badgeText}</span>}
            {summary.length > 0 && <span className={css.summary}>{summary}</span>}
          </span>
        )}
        onToggle={toggleOpen}
      >
        <div className={css.body}>
          {reconciled?.recoveryEligible === true && (
            <div className={css.recoveryRow}>
              <p className={css.metaNote}>
                {checkResult === null
                  ? t(outcomeLocaleKey(reconciled.outcome))
                  : formatCheckMessage(checkResult, t)}
              </p>
              <button
                type="button"
                className={css.actionBtn}
                disabled={checkingField}
                onClick={() => { void handleCheckField() }}
              >
                {checkingField ? t('recovery.checking') : t('recovery.checkButton')}
              </button>
            </div>
          )}
          {imageUrl !== null && (
            <img className={css.screenshot} src={imageUrl} alt={t('tool.maskedImageAlt')} />
          )}
          {outputText !== undefined && outputText.trim().length > 0 && (
            <pre className={css.output}>{outputText}</pre>
          )}
        </div>
      </DisclosureRow>
    </div>
  )
}

/**
 * Keyed `tool.call.toolview` card for the six read-only `browser_*` tools.
 * Derives presentation from raw tool blocks and persisted metadata, renders
 * authorized screenshot attachments when present, and provides inline runtime
 * preparation/retry controls when a call settled with `NEED_SETUP`.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/BrowserOperationCard
 */

import { useEffect, useState } from 'react'
import {
  DisclosureRow,
  IconBrowseOutlineRegular,
  IconGlobeOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { BrowserPresentationMeta } from '../types.ts'
import { useBrowserSource, type BrowserSource } from './browser-source.ts'
import { formatTransferProgress, NS, type DesktopBrowserKey } from './locales.ts'
import css from './BrowserOperationCard.module.css'

/** Injected shared source enabling inline `NEED_SETUP` preparation inside tool cards. */
export interface BrowserOperationCardInjected {
  readonly source: BrowserSource
}

/** Combined props for {@link BrowserOperationCard}. */
export type BrowserOperationCardProps =
  ToolCallViewProps
  & InjectFace<BrowserOperationCardInjected>
  & PropsLocale<typeof NS>

const TOOL_TITLE_KEYS: Readonly<Record<string, DesktopBrowserKey>> = {
  browser_navigate: 'tool.navigate',
  browser_snapshot: 'tool.snapshot',
  browser_link_url: 'tool.linkUrl',
  browser_tabs: 'tool.tabs',
  browser_read: 'tool.read',
  browser_close: 'tool.close',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPresentationMeta(meta: unknown): BrowserPresentationMeta | undefined {
  if (!isRecord(meta)) return undefined
  if (typeof meta.kind !== 'string' || typeof meta.ok !== 'boolean') return undefined
  if (
    meta.kind !== 'navigate'
    && meta.kind !== 'snapshot'
    && meta.kind !== 'link_url'
    && meta.kind !== 'tabs'
    && meta.kind !== 'read'
    && meta.kind !== 'screenshot'
    && meta.kind !== 'close'
  ) {
    return undefined
  }
  return {
    kind: meta.kind,
    ok: meta.ok,
    ...(typeof meta.code === 'string' ? { code: meta.code } : {}),
    ...(typeof meta.url === 'string' ? { url: meta.url } : {}),
    ...(typeof meta.title === 'string' ? { title: meta.title } : {}),
    ...(typeof meta.truncated === 'boolean' ? { truncated: meta.truncated } : {}),
    ...(typeof meta.attachmentId === 'string' ? { attachmentId: meta.attachmentId } : {}),
  }
}

function readStringArg(args: unknown, key: string): string | undefined {
  if (isRecord(args)) {
    if (typeof args.text === 'function') {
      const value = (args as { text(k: string): unknown }).text(key)
      return typeof value === 'string' && value.trim() !== '' ? value : undefined
    }
    const value = args[key]
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  }
  return undefined
}

function readResultText(block: ToolCallViewProps['block']): string | undefined {
  if (!('content' in block)) return undefined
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

function readResultImage(block: Extract<ToolCallViewProps, { readonly phase: 'result' }>['block']): ImageAttachmentRef | undefined {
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

/**
 * Render one `browser_*` tool call row driven by raw block state, persisted metadata, and Remote status.
 * @param props - Slot runtime props, shared preparation source, and locale translator.
 * @returns Keyed DisclosureRow card for the browser tool call.
 */
export function BrowserOperationCard({
  phase, block, toolName, useDisclosure, loadImage, source, t,
}: BrowserOperationCardProps) {
  const { expanded: open, toggle: toggleOpen } = useDisclosure()
  const remoteStatus = useBrowserSource(source, snap => snap.status)
  const meta = phase === 'result' ? readPresentationMeta(block.meta) : undefined
  const args = 'args' in block ? block.args : undefined
  const targetSummary = meta?.title
    ?? meta?.url
    ?? readStringArg(args, 'url')
    ?? readStringArg(args, 'selector')
    ?? readStringArg(args, 'ref')
    ?? readStringArg(args, 'tabId')
    ?? ''

  const outputText = phase === 'result' ? readResultText(block) : undefined
  const imageAttachment = phase === 'result' ? readResultImage(block) : undefined
  const [imageUrl, setImageUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!open || imageAttachment === undefined) {
      return undefined
    }
    let alive = true
    void loadImage(imageAttachment)
      .then((url) => { if (alive) setImageUrl(url) })
      .catch((error: unknown) => {
        void error
        if (alive) setImageUrl(null)
      })
    return () => { alive = false }
  }, [open, imageAttachment, loadImage])

  const failed = phase === 'result' && (block.isError || meta?.ok === false)
  const stopped = phase === 'result' && block.error?.code === 'interrupted'
  const running = phase === 'preparing' || phase === 'start'
  const needSetup = meta?.code === 'NEED_SETUP' || (outputText?.includes('NEED_SETUP') ?? false)
  const busyPreparing = remoteStatus?.stage === 'checking' || remoteStatus?.stage === 'preparing'
  const setupReadyNow = remoteStatus?.stage === 'ready'

  const icon = failed
    ? <StateDot state="error" />
    : running
      ? <StateDot state="ongoing" />
      : toolName === 'browser_navigate'
        ? <IconBrowseOutlineRegular size={14} />
        : <IconGlobeOutlineRegular size={14} />

  const hiddenStateKey: DesktopBrowserKey | null = running
    ? 'tool.state.running'
    : stopped
      ? 'tool.state.stopped'
      : failed
        ? 'tool.state.failed'
        : null

  return (
    <div
      className={css.card}
      data-desktop-browser-card={toolName}
      data-phase={phase}
      data-need-setup={needSetup ? 'true' : 'false'}
    >
      <DisclosureRow
        icon={icon}
        title={t(TOOL_TITLE_KEYS[toolName] ?? 'tool.default')}
        open={open}
        expandable={phase === 'result'}
        expandOnRowClick={phase === 'result'}
        keepContentWhenOpen
        onToggle={toggleOpen}
        collapsedContent={(
          <span className={css.summaryWrap}>
            {hiddenStateKey === null ? null : <span className={css.hiddenState}>{t(hiddenStateKey)}</span>}
            <span className={css.badge}>{t('tool.badge.readonly')}</span>
            {targetSummary === '' ? null : <span className={css.summary}>{targetSummary}</span>}
          </span>
        )}
      >
        <div className={css.body}>
          {needSetup ? (
            <div className={css.setupRow} data-desktop-browser-need-setup="">
              <span className={css.metaNote}>
                {setupReadyNow
                  ? t('tool.retryHint')
                  : busyPreparing
                    ? remoteStatus.downloadedBytes > 0
                      ? t('status.detail.preparingBytes', {
                        progress: formatTransferProgress(remoteStatus.downloadedBytes, remoteStatus.totalBytes),
                      })
                      : t('status.detail.preparing')
                    : t('tool.needSetupHint')}
              </span>
              {setupReadyNow ? null : busyPreparing ? (
                <button type="button" className={css.actionBtn} onClick={() => { void source.cancelPrepare() }}>
                  {t('action.cancel')}
                </button>
              ) : (
                <button type="button" className={css.actionBtn} onClick={() => { void source.prepare() }}>
                  {t(remoteStatus?.stage === 'failed' || remoteStatus?.stage === 'canceled' ? 'action.retry' : 'tool.prepareNow')}
                </button>
              )}
            </div>
          ) : null}

          {outputText === undefined || outputText.trim() === '' ? null : (
            <pre className={css.output}>{outputText}</pre>
          )}

          {meta?.truncated === true ? (
            <p className={css.metaNote}>{t('tool.truncated')}</p>
          ) : null}

          {imageUrl === null ? null : (
            <img className={css.screenshot} src={imageUrl} alt={t('tool.screenshotAlt')} />
          )}
        </div>
      </DisclosureRow>
    </div>
  )
}

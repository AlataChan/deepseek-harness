/**
 * Typed model-facing read-only browser tools within the six-tool budget.
 * Mount inside eligible presets (or opt-in server compositions), never in restricted presets.
 * @module @deepseek-ai/dsh-experimental-browser-operation/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertNoForbiddenOverrides } from './config.ts'
import {
  browserPresentationMeta,
  renderCloseResult,
  renderLinkUrlResult,
  renderNavigateResult,
  renderReadResult,
  renderSnapshotResult,
  renderTabsResult,
} from './presentation.ts'
import type { BrowserOperationService } from './runner.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    browserOperation: BrowserOperationService
  }
}

/** Compact system-prompt guidance kept within the B1 token/byte budget. */
export const BROWSER_OPERATION_GUIDANCE =
  'For static public pages, prefer web_search/web_fetch first. Use constrained read-only browser_* tools only for JS-rendered public pages; extract link URLs with browser_link_url and open via browser_navigate (GET navigation can still trigger server-side effects; route blocking is best-effort only). Never click/submit forms, enter credentials, or upload files.'

/** Cordis plugin name for the scoped typed tool consumer. */
export const name = 'experimental-browser-operation-tools'

/** Required Host and agent-scope services. */
export const inject = ['browserOperation', 'tools', 'systemPrompt'] as const

const SCREENSHOT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
} as const

function requireAgent(agent: import('@deepseek-ai/dsh-agent').Agent | undefined): import('@deepseek-ai/dsh-agent').Agent {
  if (agent === undefined) {
    throw new Error('browser-operation: tool calls require an active Agent session')
  }
  return agent
}

/**
 * Register the six constrained read-only `browser_*` tools and system-prompt guidance on `ctx`.
 * @param ctx - Preset-scoped or Host Cordis context providing `browserOperation`, `tools`, and `systemPrompt`.
 * @returns Disposer that removes the tools and guidance section.
 */
export function registerBrowserOperationTools(ctx: Context): () => void {
  const tools = ctx.tools
  const svc = ctx.browserOperation
  const disposers: Array<() => void> = []

  disposers.push(
    ctx.systemPrompt.section({
      name: 'browser-operation:guidance',
      order: 92,
      text: () => BROWSER_OPERATION_GUIDANCE,
    }),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_navigate',
        description: 'Open an http/https URL in this session isolated read-only browser (prefer web_fetch for static pages).',
        parameters: {
          url: { type: 'string', required: true, description: 'Target http or https URL' },
          newTab: { type: 'boolean', description: 'Open in a new tab instead of the current tab' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              url: { type: 'string' },
              title: { type: 'string' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => renderNavigateResult(value),
          presentationMeta: (_args, value) => browserPresentationMeta('navigate', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.navigate(requireAgent(exec.agent), exec.signal, args)
        },
      }),
    ),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_snapshot',
        description: 'Capture a compact accessibility snapshot with @eN element refs.',
        parameters: {
          interactiveOnly: { type: 'boolean', description: 'Return only interactive elements (default true)' },
          maxDepth: { type: 'number', description: 'Optional max accessibility tree depth' },
          selector: { type: 'string', description: 'Optional CSS selector scope' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              url: { type: 'string' },
              content: { type: 'string' },
              truncated: { type: 'boolean' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => renderSnapshotResult(value),
          presentationMeta: (_args, value) => browserPresentationMeta('snapshot', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.snapshot(requireAgent(exec.agent), exec.signal, args)
        },
      }),
    ),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_link_url',
        description: 'Read-only href extraction for a link ref (e.g. e42) without clicking or activating page scripts/forms.',
        parameters: {
          ref: { type: 'string', required: true, description: 'Link element ref from snapshot, e.g. e42 or @e42' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              url: { type: 'string' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => renderLinkUrlResult(value),
          presentationMeta: (_args, value) => browserPresentationMeta('link_url', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.linkUrl(requireAgent(exec.agent), exec.signal, args)
        },
      }),
    ),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_tabs',
        description: 'List open tabs or switch to a tab by tabId (e.g. t2).',
        parameters: {
          action: { type: 'string', required: true, enum: ['list', 'select'], description: 'Tab operation' },
          tabId: { type: 'string', description: 'Tab id (t1, t2, ...) when action is select' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              tabs: { type: 'string' },
              url: { type: 'string' },
              truncated: { type: 'boolean' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => renderTabsResult(value),
          presentationMeta: (_args, value) => browserPresentationMeta('tabs', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.tabs(requireAgent(exec.agent), exec.signal, {
            action: args.action,
            tabId: args.tabId,
          })
        },
      }),
    ),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_read',
        description: 'Read bounded visible text or capture a safe PNG screenshot attachment (mode="text" or "screenshot").',
        parameters: {
          mode: { type: 'string', enum: ['text', 'screenshot'], description: 'Read mode (default "text")' },
          selector: { type: 'string', description: 'Optional CSS selector (default body for text)' },
          fullPage: { type: 'boolean', description: 'Capture full page when mode is "screenshot"' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              url: { type: 'string' },
              content: { type: 'string' },
              truncated: { type: 'boolean' },
              hint: { type: 'string' },
              image: SCREENSHOT_OUTPUT_SCHEMA,
            },
          },
          render: (_args, value) => renderReadResult(value),
          presentationMeta: (_args, value) =>
            browserPresentationMeta(value.image !== undefined ? 'screenshot' : 'read', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.read(requireAgent(exec.agent), exec.signal, {
            mode: args.mode,
            selector: args.selector,
            fullPage: args.fullPage,
          })
        },
      }),
    ),
  )

  disposers.push(
    tools.register(
      defineTool({
        name: 'browser_close',
        description: 'Close this session isolated browser and release resources.',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              code: { type: 'string' },
              message: { type: 'string' },
              hint: { type: 'string' },
            },
          },
          render: (_args, value) => renderCloseResult(value),
          presentationMeta: (_args, value) => browserPresentationMeta('close', value),
        },
        execute(args, exec) {
          assertNoForbiddenOverrides(args)
          return svc.close(requireAgent(exec.agent), exec.signal)
        },
      }),
    ),
  )

  return () => {
    for (const dispose of disposers.toReversed()) {
      dispose()
    }
  }
}

/**
 * Cordis plugin entrypoint mounting the six constrained read-only browser tools.
 * @param ctx - Preset-scoped or Host Cordis context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => registerBrowserOperationTools(ctx), 'browserOperation.tools')
}

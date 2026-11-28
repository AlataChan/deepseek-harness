/**
 * Server-bundle entrypoint for standalone Host/server compositions that mount
 * browser-operation (with optional root tool registration when not preset-scoped).
 * @module @deepseek-ai/dsh-experimental-browser-operation/server
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Config as HostConfig, apply as applyHost, type BrowserOperationConfig } from './index.ts'
import * as ToolsPlugin from './tools.ts'

/** Server-bundle configuration extending {@link BrowserOperationConfig}. */
export interface BrowserOperationServerConfig extends BrowserOperationConfig {
  /** Also mount the six `browser_*` tools directly on the root context (default `false`; keep `false` when using preset scoping). */
  mountTools?: boolean
}

/** Schemastery schema for the server-bundle entrypoint. */
export const Config = z.intersect([
  HostConfig,
  z.object({
    mountTools: z.boolean().default(false),
  }),
])

/** Cordis plugin name for the server-bundle subpath. */
export const name = 'experimental-browser-operation-server'

/** Required Host services for the server bundle. */
export const inject = ['browserUse', 'agents'] as const

/**
 * Mount the browser-operation Host service/provider and optionally the root tool consumer.
 * @param ctx - Host Cordis context.
 * @param config - Validated server-bundle configuration.
 */
export function apply(ctx: Context, config: BrowserOperationServerConfig = {}): void {
  const parsed = Config(config)
  ctx.plugin({ name: 'experimental-browser-operation-host-child', inject, apply: applyHost }, parsed)
  if (parsed.mountTools) {
    ctx.plugin(ToolsPlugin)
  }
}

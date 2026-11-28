/**
 * Preset definition loader reading `@deepseek-ai/dsh-experimental-browser-operation/preset.cordis.yml`
 * as the single source of truth for the `browser-operation` preset composition.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/preset
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { entryListProblem, type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { load } from 'js-yaml'
import { BROWSER_OPERATION_PRESET_ID } from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse and validate the `browser-operation` preset definition from `preset.cordis.yml`.
 * @returns Validated {@link PresetDefinition} ready for `ctx.agentPresets.register`.
 * @throws {Error} When the preset YAML is missing, malformed, or lacks valid plugin rows.
 */
export async function loadBrowserOperationPreset(): Promise<PresetDefinition> {
  const presetUrl = import.meta.resolve('@deepseek-ai/dsh-experimental-browser-operation/preset.cordis.yml')
  const yamlText = await readFile(fileURLToPath(presetUrl), 'utf8')
  const parsed: unknown = load(yamlText, { schema: entryListSchema })
  if (!Array.isArray(parsed)) {
    throw new Error('desktop-browser: browser-operation preset patch must be a YAML list')
  }
  const firstOp: unknown = parsed[0]
  if (!isRecord(firstOp) || !Array.isArray(firstOp.insert) || firstOp.insert.length === 0) {
    throw new Error('desktop-browser: browser-operation preset patch must start with an insert list')
  }
  const entry: unknown = firstOp.insert[0]
  if (!isRecord(entry) || !isRecord(entry.config)) {
    throw new Error('desktop-browser: browser-operation preset entry is missing config')
  }
  const cfg = entry.config
  const plugins = cfg.plugins
  if (!Array.isArray(plugins)) {
    throw new Error('desktop-browser: browser-operation preset entry is missing plugins list')
  }
  const problem = entryListProblem(plugins)
  if (problem !== undefined) {
    throw new Error(`desktop-browser: browser-operation preset plugins invalid: ${problem}`)
  }
  const id = typeof cfg.id === 'string' && cfg.id.trim() !== '' ? cfg.id : BROWSER_OPERATION_PRESET_ID
  const name = typeof cfg.name === 'string' && cfg.name.trim() !== '' ? cfg.name : id
  const description = typeof cfg.description === 'string' && cfg.description.trim() !== '' ? cfg.description : undefined
  const order = typeof cfg.order === 'number' && Number.isFinite(cfg.order) ? cfg.order : 35
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    order,
    listed: true,
    plugins: plugins as PresetDefinition['plugins'],
  }
}

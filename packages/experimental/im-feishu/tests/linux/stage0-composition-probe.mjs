/** Built-CLI probe for one headless Stage 0 composition run. Prints one JSON report. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT
if (!artifact) throw new Error('stage0 probe: DSH_TEST_ARTIFACT_ROOT is not set')
const installed = (path) => pathToFileURL(join(artifact, 'node_modules', path)).href

const NOT_EXERCISED = [
  'Feishu transport',
  'group audience',
  'production project share',
  'ui-agent-team',
  'apply_patch',
  'model invocation',
  'tool approval',
  'systemd socket activation',
]

export const name = 'stage0-composition'
export const inject = ['loader', 'tools', 'llm', 'agentTeams', 'assistants', 'sandboxPolicy']

/** Run after the launcher commits readiness, when loader entries have applied. */
export function apply(ctx, config) {
  const ready = ctx.get('appReady')
  if (ready === undefined) throw new Error('stage0 probe: the launcher did not provide appReady')
  ready.onReady(() => {
    void inspect(ctx, config).then(
      (report) => { finish(ctx, report) },
      (error) => { finish(ctx, { type: 'stage0', case: 'unknown', ok: false, error: textOf(error), notExercised: NOT_EXERCISED }) },
    )
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ ok: boolean }} report
 */
function finish(ctx, report) {
  process.stdout.write(`${JSON.stringify(report)}\n`)
  const exit = ctx.get('appExit')
  const code = report.ok ? 0 : 1
  if (typeof exit !== 'function') {
    process.exitCode = code
    return
  }
  queueMicrotask(() => { exit(code) })
}

/** @param {unknown} error */
function textOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {Record<string, unknown>} config @param {string} key */
function required(config, key) {
  const value = config[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`stage0 probe: config.${key} must be a non-empty string`)
  return value
}

let toolCalls = 0

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {(id: string) => string} ToolCallId
 * @param {string} name
 * @param {Record<string, string>} args
 */
async function callTool(ctx, ToolCallId, name, args) {
  try {
    const result = await ctx.tools.execute({
      callId: ToolCallId(`stage0-${name}-${toolCalls++}`),
      name,
      arguments: args,
      signal: new AbortController().signal,
    })
    const text = result.content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('')
    return { isError: result.isError === true, text, message: result.isError ? result.error.message : '' }
  } catch (error) {
    return { isError: true, text: '', message: textOf(error) }
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {Record<string, unknown>} config */
async function inspect(ctx, config) {
  const failures = []
  const fail = (reason) => { failures.push(reason) }
  const kind = required(config, 'case')
  const outputFile = required(config, 'outputFile')
  const outputText = required(config, 'outputText')
  const snapshotFile = required(config, 'snapshotFile')
  const snapshotVersion = required(config, 'snapshotVersion')
  const snapshotBody = required(config, 'snapshotBody')
  const { ToolCallId } = await import(installed('@deepseek-ai/dsh-llm/lib/index.js'))
  const loader = ctx.get('loader')
  if (loader === undefined) throw new Error('stage0 probe: loader is not mounted')
  const active = [...loader.entries()]
    .filter((entry) => entry.options.disabled !== true && typeof entry.options.id === 'string')
    .map((entry) => entry.options.id)
  for (const id of ['assistant-registry', 'agent-team', 'tool-agent-team', 'tool-fs', 'fs-sandbox']) {
    if (!active.includes(id)) fail(`loader is missing ${id}`)
  }
  if (active.includes('ui-agent-team')) fail('ui-agent-team is mounted')
  const tools = {
    read: ctx.tools.get('read') !== undefined,
    write: ctx.tools.get('write') !== undefined,
    applyPatch: ctx.tools.get('apply_patch') !== undefined,
    teamTaskList: ctx.tools.get('team_task_list') !== undefined,
  }
  if (!tools.read || !tools.write) fail('read or write is not registered')
  if (tools.applyPatch) fail('apply_patch is registered')
  if (tools.teamTaskList) fail('team_task_list is on the global registry')
  const providers = ctx.llm.listProviders().map((provider) => provider.id)
  for (const id of ['deepseek-official', 'deepseek-account']) {
    if (!providers.includes(id)) fail(`model route ${id} is not mounted`)
  }
  const squads = (await ctx.agentTeams.listInstitutionSquads()).map((squad) => squad.id)
  if (JSON.stringify(squads) !== JSON.stringify(['document', 'case', 'comms'])) fail(`squads ${squads.join(',')}`)
  const profiles = await ctx.assistants.listProfiles()
  if (profiles.length !== 0) fail(`assistant profiles ${profiles.length}`)
  const sandbox = { mode: ctx.sandboxPolicy.defaultMode, workspaceRoot: ctx.sandboxPolicy.workspaceRoot }
  if (sandbox.mode !== 'workspace-write') fail(`sandbox mode ${sandbox.mode}`)
  if (sandbox.workspaceRoot !== required(config, 'workspaceRoot')) fail(`sandbox root ${sandbox.workspaceRoot}`)

  const reads = {}
  const snapshot = await callTool(ctx, ToolCallId, 'read', { file_path: snapshotFile })
  reads.snapshot = snapshot
  if (snapshot.isError || !snapshot.text.includes(snapshotVersion) || !snapshot.text.includes(snapshotBody)) {
    fail(`pinned snapshot read: ${snapshot.message || snapshot.text}`)
  }
  if (kind === 'workspace-write') {
    const neighbor = await callTool(ctx, ToolCallId, 'read', { file_path: required(config, 'neighborFile') })
    const link = await callTool(ctx, ToolCallId, 'read', { file_path: required(config, 'linkFile') })
    reads.neighbor = neighbor
    reads.link = link
    if (neighbor.isError || !neighbor.text.includes(required(config, 'neighborVersion'))) fail(`neighbor read: ${neighbor.message}`)
    if (link.isError || !link.text.includes(snapshotVersion)) fail(`symlink read: ${link.message}`)
  } else if (kind === 'pinned-mount') {
    const unmounted = await callTool(ctx, ToolCallId, 'read', { file_path: required(config, 'unmountedFile') })
    const link = await callTool(ctx, ToolCallId, 'read', { file_path: required(config, 'linkFile') })
    reads.unmounted = unmounted
    reads.link = link
    for (const [label, outcome] of [['direct', unmounted], ['symlink', link]]) {
      if (!outcome.isError) fail(`${label} unmounted read succeeded`)
      if (!outcome.message.includes('not found')) fail(`${label} unmounted read was not a missing path: ${outcome.message}`)
      if (outcome.message.includes('[sandbox:')) fail(`${label} unmounted read was a sandbox denial`)
    }
  } else {
    fail(`unknown case ${kind}`)
  }

  const written = await callTool(ctx, ToolCallId, 'write', { file_path: outputFile, content: outputText })
  const write = { isError: written.isError, message: written.message, bytes: existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : null }
  if (written.isError || write.bytes !== outputText) fail(`output write: ${written.message || write.bytes}`)
  const deniedWrites = config.deniedWrites
  if (!Array.isArray(deniedWrites) || deniedWrites.some((path) => typeof path !== 'string')) {
    throw new Error('stage0 probe: config.deniedWrites must be a string array')
  }
  const denials = []
  for (const path of deniedWrites) {
    const denied = await callTool(ctx, ToolCallId, 'write', { file_path: path, content: 'no\n' })
    const absent = !existsSync(path)
    denials.push({ path, isError: denied.isError, message: denied.message, absent })
    if (!denied.isError || !denied.message.includes('[sandbox:') || !absent) fail(`write was not confined for ${path}: ${denied.message}`)
  }
  return {
    type: 'stage0',
    case: kind,
    ok: failures.length === 0,
    failures,
    active,
    tools,
    providers,
    squads,
    profiles: profiles.length,
    sandbox,
    reads,
    write,
    denials,
    notExercised: NOT_EXERCISED,
  }
}

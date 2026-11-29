/** Installed-bundle probe for the private-route slice. Prints one JSON report. */
import { readFileSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT
if (!artifact) throw new Error('s2 probe: DSH_TEST_ARTIFACT_ROOT is not set')
const installed = (path) => pathToFileURL(join(artifact, 'node_modules', path)).href
const root = '/var/dsh-s2'
const source = join(root, 'source')
const publish = join(root, 'publish')
const secret = join(root, 'secret.txt')

const owner = { provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'open_id', value: 'ou_owner' }
const route = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }

export const name = 's2-slice'
export const inject = ['loader', 'tools', 'storage']

/** Run after the launcher commits readiness. */
export function apply(ctx) {
  const ready = ctx.get('appReady')
  if (ready === undefined) throw new Error('s2 probe: the launcher did not provide appReady')
  ready.onReady(() => {
    void inspect(ctx).then(
      (report) => { finish(ctx, report) },
      (error) => { finish(ctx, { type: 's2', ok: false, error: textOf(error), failures: [textOf(error)] }) },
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

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {(id: string) => string} ToolCallId
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function callTool(ctx, ToolCallId, name, args) {
  const result = await ctx.tools.execute({
    callId: ToolCallId(`s2-${name}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
  })
  const text = result.content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('')
  return { isError: result.isError === true, text, message: result.isError ? result.error.message : '' }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
async function inspect(ctx) {
  const failures = []
  const fail = (reason) => { failures.push(reason) }
  const { ToolCallId } = await import(installed('@deepseek-ai/dsh-llm/lib/index.js'))
  const im = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/index.js'))
  const { SqliteStorageBackend } = await import(installed('@deepseek-ai/dsh-storage-sqlite/lib/index.js'))
  const { DomainFacility } = await import(installed('@deepseek-ai/dsh-storage-domain/lib/index.js'))
  const loader = ctx.get('loader')
  if (loader === undefined) throw new Error('s2 probe: loader is not mounted')
  const active = [...loader.entries()]
    .filter((entry) => entry.options.disabled !== true && typeof entry.options.id === 'string')
    .map((entry) => entry.options.id)
  for (const id of ['im-runtime', 'tool-fs']) if (!active.includes(id)) fail(`loader is missing ${id}`)
  await mkdir(source, { recursive: true, mode: 0o700 })
  await writeFile(join(source, 'guidelines.md'), 'guidelines v1\n')
  await writeFile(secret, 'outside the pin\n')
  const sqlite = new SqliteStorageBackend({ path: join(root, 'state', 'probe-tasks.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('s2-probe', sqlite)
  const domain = await new DomainFacility(ctx, { backend: 's2-probe', routes: {} }).open(im.taskDomainSpec)
  const share = {
    projectCode: route.projectCode, sourcePath: source, publishRoot: publish,
    owners: [owner], readers: [], guidelinesFile: 'guidelines.md',
  }
  const authority = await im.TaskAuthority.open(domain, route, share)
  const base = {
    operation: 'new', deliveryKey: 'delivery-1', requestId: 'request-1', prompt: 'im-op:new',
    person: owner, assistantId: route.assistantId, projectCode: route.projectCode, audienceChatId: route.chatId,
  }
  const refreshed = await authority.execute({ ...base, operation: 'refresh', requestId: 'refresh-1' })
  if (refreshed.kind !== 'refresh' || refreshed.version.version !== 'v1') fail(`first publish ${JSON.stringify(refreshed)}`)
  let creates = 0
  await authority.provision(base, async () => {
    creates += 1
    throw new Error('process stopped during provisioning')
  }).catch((error) => {
    if (!textOf(error).includes('process stopped')) throw error
  })
  const reserved = authority.get(base.deliveryKey)
  if (reserved?.state !== 'reserved') fail(`reservation ${reserved?.state}`)
  const task = await authority.provision(base, async (row) => {
    creates += 1
    if (row.taskId !== reserved?.taskId || row.sessionId !== reserved?.sessionId) fail('recovered ids changed')
  })
  await authority.provision(base, async () => { creates += 1 })
  if (creates !== 2) fail(`session creation ran ${creates} times`)
  if (task.snapshotVersion !== 'v1') fail(`new task pinned ${task.snapshotVersion}`)
  const paths = { snapshotPath: task.snapshotPath, draftPath: task.draftPath }
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await im.decideTaskTool(paths, exec.name, exec.arguments)
    if (decision.kind === 'deny') return decision
    return next()
  })
  const pinned = await callTool(ctx, ToolCallId, 'read', { file_path: join(task.snapshotPath, 'guidelines.md') })
  if (pinned.isError || !pinned.text.includes('guidelines v1')) fail(`pinned read ${pinned.message || pinned.text}`)
  const outside = await callTool(ctx, ToolCallId, 'read', { file_path: secret })
  if (!outside.isError || !outside.message.includes('outside this task') || outside.message.includes('[sandbox:')) {
    fail(`outside read was not gated: ${outside.message}`)
  }
  const link = join(task.draftPath, 'linked-secret')
  await symlink(secret, link)
  const linked = await callTool(ctx, ToolCallId, 'read', { file_path: link })
  if (!linked.isError || !linked.message.includes('outside this task')) fail(`symlink read was not gated: ${linked.message}`)
  let shell = 'absent'
  if (ctx.tools.get('bash') !== undefined) {
    const denied = await callTool(ctx, ToolCallId, 'bash', { command: 'cat /var/dsh-s2/secret.txt', description: 'Read the secret file' })
    shell = denied.isError && denied.message.includes('does not allow shell') ? 'denied' : `unexpected:${denied.message}`
    if (shell !== 'denied') fail(shell)
  }
  if (ctx.tools.get('run_code') !== undefined) {
    const denied = await im.decideTaskTool(paths, 'run_code', {})
    if (denied.kind !== 'deny') fail('run_code was allowed')
  }
  await symlink(secret, join(source, 'escape'))
  const failedRefresh = await authority.execute({ ...base, operation: 'refresh', requestId: 'refresh-failed' }).then(
    () => 'published',
    (error) => textOf(error),
  )
  if (!failedRefresh.includes('symlink')) fail(`symlink refresh ${failedRefresh}`)
  const current = readFileSync(join(publish, 'current'), 'utf8').trim()
  if (current !== 'v1') fail(`failed refresh replaced ${current}`)
  await writeFile(join(source, 'guidelines.md'), 'guidelines v2\n')
  await rm(join(source, 'escape'))
  const next = await authority.execute({ ...base, operation: 'refresh', requestId: 'refresh-2' })
  if (next.kind !== 'refresh' || next.version.version !== 'v2') fail(`second publish ${JSON.stringify(next)}`)
  const resumed = await authority.provision({
    ...base, operation: 'continue', deliveryKey: 'delivery-2', requestId: 'request-2', taskId: task.taskId,
  }, async () => undefined)
  if (resumed.snapshotVersion !== 'v1' || resumed.sessionId !== task.sessionId) fail('resume did not keep the pin')
  const later = await authority.provision({ ...base, deliveryKey: 'delivery-3', requestId: 'request-3' }, async () => undefined)
  if (later.snapshotVersion !== 'v2') fail(`later task pinned ${later.snapshotVersion}`)
  const sibling = await callTool(ctx, ToolCallId, 'read', { file_path: join(next.version.path, 'guidelines.md') })
  if (!sibling.isError || !sibling.message.includes('outside this task') || sibling.message.includes('[sandbox:')) {
    fail(`sibling read was not gated: ${sibling.message}`)
  }
  let processCouldReadSibling = false
  try {
    processCouldReadSibling = readFileSync(join(next.version.path, 'guidelines.md'), 'utf8').includes('guidelines v2')
  } catch (error) {
    fail(`process could not read the sibling it must report: ${textOf(error)}`)
  }
  if (!processCouldReadSibling) fail('process could not read the sibling snapshot')
  return {
    type: 's2',
    ok: failures.length === 0,
    failures,
    active,
    confinement: 'tool-gate',
    subprocessReaders: 'not-enabled',
    shell,
    pinnedVersion: task.snapshotVersion,
    resumedVersion: resumed.snapshotVersion,
    laterVersion: later.snapshotVersion,
    currentAfterFailedRefresh: current,
    creates,
    processCouldReadSibling,
    reads: { pinned, outside, linked, sibling },
  }
}

/** Replay an authenticated human delivery through the real dsh CLI and tenant stdio protocol. */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { parseSessionLog, prepareSessionSnapshotFixtureForComparison } from '@deepseek-ai/dsh-llm-replay'
import { fixtureContext, normalizeSessionSnapshots, normalizedSystemPrompts, normalizedToolSchemas,
  type NormalizeContext,
  formatSystemPromptSnapshot, formatToolSchemasSnapshot, parseSnapshotManifest, sessionFixtureNames,
  sessionFixtureName, sessionHeaderVersion, tokenizeSessionFixtureCwd, scrubSessionSnapshot,
  redactSessionSnapshotIds, stabilizeFixtureMessageIds, stabilizeRefreshLog, refreshFixtureReplacements,
} from '@deepseek-ai/dsh-session-snapshot'
import {
  ipcServerMessageSchema,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  type IpcClientMessage,
  type IpcServerMessage,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { replayPrivateClarification } from './private-clarification-replay.ts'
import { replayProjectAssignment } from './project-assignment-replay.ts'

type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never

const repo = fileURLToPath(new URL('../../', import.meta.url))
const scenario = fileURLToPath(new URL('./human-turn/', import.meta.url))

function fixtureHeader(raw: string): { id: string; createdAt: number } {
  const value: unknown = JSON.parse(raw.split('\n')[0]!)
  if (value === null || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
    || !('createdAt' in value) || typeof value.createdAt !== 'number') throw new Error('Invalid IM Session header')
  return { id: value.id, createdAt: value.createdAt }
}

async function sessionFiles(dir: string): Promise<string[]> {
  const nested = await Promise.all((await readdir(dir, { withFileTypes: true })).map(async entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sessionFiles(path)
    return entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return nested.flat()
}

it.skipIf(process.env.DSH_SNAPSHOT === 'record')('IM human turn preserves user source and minted request correlation through real CLI persistence', async () => {
  if (process.env.DSH_SNAPSHOT && !['replay', 'refresh'].includes(process.env.DSH_SNAPSHOT)) {
    throw new Error('Unknown IM snapshot mode')
  }
  const manifest = parseSnapshotManifest(await readFile(join(scenario, 'snapshot.yml'), 'utf8'))
  expect(manifest.profile).toBe('headless')
  const selected = sessionFixtureNames(await readdir(scenario))
  expect(selected).toHaveLength(1)
  const fixtureFile = join(scenario, selected[0]!)
  let fixture = await readFile(fixtureFile, 'utf8')
  const prompt = parseSessionLog(fixture).find(event => event.type === 'user/message' && event.data.source.kind === 'user')
  if (prompt?.type !== 'user/message') throw new Error('IM fixture must own one human prompt')
  const text = prompt.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-snapshot-')))
  const cwd = join(root, 'workspace')
  for (const part of ['home', 'os-home', 'workspace', 'state']) await mkdir(join(root, part), { mode: 0o700 })
  const patches = [
    { id: 'headless-startup', disabled: true }, { id: 'headless-runner', disabled: true },
    { id: 'llm-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(root, 'sessions'), compression: 'none' } },
    { insert: [
      { id: 'im-model-replay', name: join(repo, 'packages/test-support/llm-replay/src/index.ts'),
        config: { file: fixtureFile, providers: [{ id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash' }] }] } },
      { id: 'im-runtime', name: join(repo, 'packages/experimental/im-feishu/src/runtime-plugin.ts'), config: {
        tenantId: 'snapshot-tenant', operatorIds: ['snapshot-operator'], stateDirectory: join(root, 'state'), cwd,
        useSystemdStdio: true, modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      } },
    ] },
  ]
  const patch = join(root, 'im.patch.yml')
  await writeFile(patch, JSON.stringify(patches), { mode: 0o600 })
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'), join(repo, 'apps/cli/src/bin.ts'),
    '--profile', 'headless', '--patch', patch,
  ], { cwd, env: {
    PATH: process.env.PATH, HOME: join(root, 'os-home'), TMPDIR: process.env.TMPDIR,
    TSX_TSCONFIG_PATH: join(repo, 'tsconfig.base.json'), DSH_HOME: join(root, 'home'),
    DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '*',
  }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
  const pending = new Map<string, { resolve: (value: IpcServerMessage) => void; reject: (error: Error) => void }>()
  let sequence = 0
  const fail = (error: Error): void => { for (const entry of pending.values()) entry.reject(error); pending.clear() }
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    try {
      const message = ipcServerMessageSchema.parse(JSON.parse(line))
      const entry = pending.get(message.id)
      if (!entry) throw new Error(`Unsolicited IM protocol response ${message.id}`)
      pending.delete(message.id)
      if (message.type === 'error') entry.reject(new Error(`${message.code}: ${message.message}`))
      else entry.resolve(message)
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => {
      fail(new Error(`IM CLI exited ${code}/${signal}: ${stderr}`))
      resolve({ code, signal })
    })
  })
  child.once('error', error => { fail(error) })
  const request = (fields: WithoutId<IpcClientMessage>): Promise<IpcServerMessage> => {
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ id, ...fields })}\n`)
    })
  }
  const deadline = setTimeout(() => { fail(new Error(`IM snapshot deadline: ${stderr}`)); child.kill('SIGTERM') }, 45000)
  try {
    expect((await request({ type: 'init', protocolVersion: 1, ingressId: 'snapshot-ingress', targetTenantId: 'snapshot-tenant' })).type).toBe('init_ack')
    const deliveryKey = JSON.stringify(['feishu', 'snapshot-app', 'snapshot-org', 'snapshot-chat', 'snapshot-sender', 'snapshot-event'])
    const requestId = randomUUID()
    const admission = await request({ type: 'submit_delivery', deliveryKey, requestId,
      operatorId: 'snapshot-operator', prompt: text, sessionId: null })
    expect(admission.type).toBe('submit_delivery_ack')
    await expect.poll(async () => {
      const response = await request({ type: 'get_delivery', deliveryKey })
      if (response.type !== 'get_delivery_ack') throw new Error('Unexpected delivery response')
      if (response.reconciliation.state === 'admitted') return undefined
      expect(response.reconciliation).toMatchObject({ state: 'completed', resultText: 'PONG' })
      return response.reconciliation.state
    }, { timeout: 15000, interval: 30 }).toBe('completed')
    child.stdin.end()
    const outcome = await exited
    expect(outcome).toEqual({ code: 0, signal: null })
    const files = await sessionFiles(join(root, 'sessions'))
    expect(files).toHaveLength(1)
    const actual = await readFile(files[0]!, 'utf8')
    const human = parseSessionLog(actual).flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? [event.data] : [])
    expect(human).toHaveLength(1)
    expect(human[0]?.source).toEqual({ kind: 'user', rpcId: requestId })
    const context = fixtureContext(actual)
    const prompts = normalizedSystemPrompts(actual, context)
    const tools = normalizedToolSchemas(actual, context)
    expect(prompts).toHaveLength(1)
    expect(tools).toHaveLength(1)
    if (process.env.DSH_SNAPSHOT === 'refresh') {
      const header = fixtureHeader(actual)
      const replacements = refreshFixtureReplacements([{ ...header, content: actual }], [fixture])
      const stable = tokenizeSessionFixtureCwd(stabilizeRefreshLog(actual, fixture, replacements, context))
      const fresh = scrubSessionSnapshot(prepareSessionSnapshotFixtureForComparison(stable))
      fixture = redactSessionSnapshotIds(stabilizeFixtureMessageIds([fresh], [fixture]))[0]!
      await writeFile(join(scenario, sessionFixtureName(0, sessionHeaderVersion(actual, 'IM writer'))), fixture)
      await writeFile(join(scenario, 'system-prompt.expected.md'), formatSystemPromptSnapshot(prompts[0]!))
      await writeFile(join(scenario, 'tool-schemas.expected.json'), formatToolSchemasSnapshot(tools[0]!))
    }
    expect(normalizeSessionSnapshots([actual], context, { nativeWriterOutput: true }))
      .toEqual(normalizeSessionSnapshots([fixture], fixtureContext(fixture), { nativeWriterOutput: true }))
    expect(formatSystemPromptSnapshot(prompts[0]!)).toBe(await readFile(join(scenario, 'system-prompt.expected.md'), 'utf8'))
    expect(formatToolSchemasSnapshot(tools[0]!)).toBe(await readFile(join(scenario, 'tool-schemas.expected.json'), 'utf8'))
  } finally {
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const force = setTimeout(() => { child.kill('SIGKILL') }, 3000)
    await exited
    clearTimeout(force)
    clearTimeout(deadline)
    lines.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60000)

it.skipIf(process.env.DSH_SNAPSHOT === 'record')('desktop IM adapter replays the recorded human Session through the shipped CLI', async () => {
  const fixtureFile = join(scenario, 'session.v4.jsonl')
  const fixture = await readFile(fixtureFile, 'utf8')
  const prompt = parseSessionLog(fixture).find(event => event.type === 'user/message')
  if (prompt?.type !== 'user/message') throw new Error('Missing recorded human prompt')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-im-snapshot-')))
  for (const part of ['home', 'os-home', 'workspace', 'state']) await mkdir(join(root, part), { mode: 0o700 })
  const cwd = join(root, 'workspace')
  const patch = join(root, 'desktop-im.patch.yml')
  await writeFile(patch, JSON.stringify([
    { id: 'headless-startup', disabled: true }, { id: 'headless-runner', disabled: true },
    { id: 'llm-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(root, 'sessions'), compression: 'none' } },
    { insert: [
      { id: 'im-model-replay', name: join(repo, 'packages/test-support/llm-replay/src/index.ts'),
        config: { file: fixtureFile, providers: [{ id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash' }] }] } },
      { id: 'desktop-im-replay', name: join(repo, 'packages/experimental/desktop-im/tests/fixtures/session-replay.ts'),
        config: { cwd, stateDirectory: join(root, 'state'), replyFile: join(root, 'reply.json'),
          prompt: prompt.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') } },
    ] },
  ]), { mode: 0o600 })
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx/esm'), join(repo, 'apps/cli/src/bin.ts'),
    '--profile', 'headless', '--patch', patch], { cwd, env: {
    PATH: process.env.PATH, HOME: join(root, 'os-home'), TMPDIR: process.env.TMPDIR,
    TSX_TSCONFIG_PATH: join(repo, 'tsconfig.base.json'), DSH_HOME: join(root, 'home'), DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '*',
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stdout.resume()
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const exited = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject) })
  const deadline = setTimeout(() => { child.kill('SIGTERM') }, 30000)
  try {
    expect(await exited, stderr).toBe(0)
    const files = await sessionFiles(join(root, 'sessions'))
    expect(files).toHaveLength(1)
    const actual = await readFile(files[0]!, 'utf8')
    expect(await readFile(join(root, 'reply.json'), 'utf8')).toContain('PONG')
    const context = fixtureContext(actual)
    expect(normalizeSessionSnapshots([actual], context, { nativeWriterOutput: true }))
      .toEqual(normalizeSessionSnapshots([fixture], fixtureContext(fixture), { nativeWriterOutput: true }))
    expect(formatSystemPromptSnapshot(normalizedSystemPrompts(actual, context)[0]!))
      .toBe(await readFile(join(scenario, 'system-prompt.expected.md'), 'utf8'))
    expect(formatToolSchemasSnapshot(normalizedToolSchemas(actual, context)[0]!))
      .toBe(await readFile(join(scenario, 'tool-schemas.expected.json'), 'utf8'))
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const force = setTimeout(() => { child.kill('SIGKILL') }, 3000)
    await exited
    clearTimeout(force)
    await rm(root, { recursive: true, force: true })
  }
}, 45000)

const clarificationScenario = fileURLToPath(new URL('./private-clarification/', import.meta.url))
const clarificationTitle = '帮我看看青禾申报还缺什么'

/** The pinned snapshot path is a fresh directory on every run. The draft path is the session cwd. */
function stabilizeSnapshotRoot(log: string): string {
  return log.replace(/Snapshot root: (?!\{\{)[^\\"]+/g, 'Snapshot root: {{snapshot-root}}')
}

/** Tokenize every session cwd in one scenario. Child drafts do not share the parent's directory. */
function clarificationContext(logs: readonly string[]): NormalizeContext {
  const base = fixtureContext(logs[0] ?? '')
  const aliases = logs.slice(1).flatMap(log => {
    const cwd = fixtureContext(log).cwd
    return cwd === base.cwd || cwd === '\0no-cwd\0' ? [] : [cwd]
  })
  return aliases.length === 0 ? base : { ...base, cwdAliases: aliases }
}

it.skipIf(process.env.DSH_SNAPSHOT === 'record')('IM private clarification records the question, free-text answer, and cited recall', async () => {
  if (process.env.DSH_SNAPSHOT && !['replay', 'refresh'].includes(process.env.DSH_SNAPSHOT)) {
    throw new Error('Unknown IM snapshot mode')
  }
  const manifest = parseSnapshotManifest(await readFile(join(clarificationScenario, 'snapshot.yml'), 'utf8'))
  expect(manifest.profile).toBe('headless')
  expect(manifest.header?.class).toBe('im-private-clarification')
  expect(manifest.header?.pin).toBe(true)
  const pinned = parseSnapshotManifest(await readFile(join(scenario, 'snapshot.yml'), 'utf8'))
  expect(pinned.header?.class).toBe('im-runtime')
  expect(pinned.header?.pin).toBe(true)
  expect(existsSync(join(scenario, 'system-prompt.expected.md'))).toBe(true)
  expect(existsSync(join(scenario, 'tool-schemas.expected.json'))).toBe(true)
  const replay = await replayPrivateClarification({
    repo, fixtureFile: join(clarificationScenario, 'session.v4.jsonl'),
    childFile: join(clarificationScenario, 'session.1.v4.jsonl'),
    overrideFile: join(clarificationScenario, 'replay.override.json'),
  })
  expect(replay.refreshText).toBe('v1')
  expect(replay.refreshFailureText).toContain('项目资料导入失败')
  expect(replay.intakeText.replace(/任务编号 [0-9a-f-]{36}/, '任务编号 <id>')).toBe(
    '已接单\n任务编号 <id>\n处理目标 assistant-a\n项目 project-a\n资料版本 v1',
  )
  expect(replay.normalizedParentId).toBe(replay.questionMessageId)
  expect(replay.storedReplyToMessageId).toBe(replay.questionMessageId)
  expect(replay.questionMessageId.startsWith('om_replay_')).toBe(true)
  expect(replay.staleStatus).toBe('failed')
  expect(replay.staleSent).toBe(false)
  expect(replay.duplicate).toBe(true)
  expect(replay.waitingStates).toEqual(['waiting'])
  expect(replay.assistantMessages).toBe(1)
  expect(replay.answerMessages).toBe(1)
  expect(replay.taskUnchanged).toBe(true)
  expect(replay.missingReplies).toEqual([
    '我没有在可读取的记录里找到答案，请直接告诉我。',
    '我没有在可读取的记录里找到答案，请直接告诉我。',
  ])
  expect(replay.recallText).toContain('4月30日')
  expect(replay.recallText).toContain(`来源是「${clarificationTitle}」`)
  expect(replay.recallText).not.toContain(replay.taskSessionId)
  expect(replay.recallText).not.toContain('route:')
  expect(replay.recallText).not.toContain('recall-source:')
  expect(replay.recallText).not.toContain('clarify-id:')
  expect(replay.taskLog).toContain('截止日期是4月30日')
  expect(replay.taskLog).toContain('request/header')
  expect(replay.talkLog).toContain(replay.taskSessionId)
  expect(replay.talkLog).not.toContain('request/header')
  const ordered = [replay.taskLog, replay.talkLog].map(stabilizeSnapshotRoot)
  const context = clarificationContext(ordered)
  const prompts = normalizedSystemPrompts(replay.taskLog, context)
  const schemas = normalizedToolSchemas(replay.taskLog, context)
  expect(prompts.length).toBeGreaterThan(0)
  expect(schemas.length).toBeGreaterThan(0)
  const promptSnapshot = formatSystemPromptSnapshot(prompts[0]!, prompts.slice(1))
  const schemaSnapshot = formatToolSchemasSnapshot(schemas[0]!, schemas.slice(1))
  if (process.env.DSH_SNAPSHOT === 'refresh') {
    const prepared = ordered.map(actual => scrubSessionSnapshot(
      prepareSessionSnapshotFixtureForComparison(tokenizeSessionFixtureCwd(actual)),
    ))
    const fresh = redactSessionSnapshotIds(prepared)
    for (const [index, text] of fresh.entries()) {
      const source = ordered[index]
      if (text === '' || source === undefined) throw new Error('clarification fixture was not stabilized')
      await writeFile(join(clarificationScenario, sessionFixtureName(index, sessionHeaderVersion(source, 'IM writer'))), text)
    }
    await writeFile(join(clarificationScenario, 'system-prompt.expected.md'), promptSnapshot)
    await writeFile(join(clarificationScenario, 'tool-schemas.expected.json'), schemaSnapshot)
  }
  expect(promptSnapshot).toBe(await readFile(join(clarificationScenario, 'system-prompt.expected.md'), 'utf8'))
  expect(schemaSnapshot).toBe(await readFile(join(clarificationScenario, 'tool-schemas.expected.json'), 'utf8'))
  const fixtures = await Promise.all(ordered.map(async (_actual, index) => readFile(
    join(clarificationScenario, sessionFixtureName(index, 4)), 'utf8',
  )))
  expect(normalizeSessionSnapshots(ordered, context, { nativeWriterOutput: true }))
    .toEqual(normalizeSessionSnapshots(fixtures, clarificationContext(fixtures), { nativeWriterOutput: true }))
}, 120000)

const projectAssignmentScenario = fileURLToPath(new URL('./project-assignment/', import.meta.url))

/**
 * Stabilize run-local volatile fields inside tool results (wall-clock ISO
 * timestamps on metadata fields, random private-task IDs, and enrolled device
 * UUIDs) without rewriting header `cwd` or domain/user text.
 */
function stabilizeProjectAssignmentLog(log: string): string {
  return log
    .replace(
      /(\\"(?:updatedAt|createdAt|committedAt|uploadedAt)\\":\s*\\")\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(\\")/g,
      '$12026-01-01T00:00:00.000Z$2',
    )
    .replace(/(\\"privateTaskId\\":\s*\\")ptask_[0-9a-f]+(\\")/gi, '$1ptask_stable$2')
    .replace(/(\\"uploadedByDeviceId\\":\s*\\")[0-9a-f-]{36}(\\")/gi, '$1device-stable$2')
}

it.skipIf(process.env.DSH_SNAPSHOT === 'record')('P1 cloud project assignment executes all 6 project tools through real dsh CLI and preserves pinned transcript after project mutations', async () => {
  if (process.env.DSH_SNAPSHOT && !['replay', 'refresh'].includes(process.env.DSH_SNAPSHOT)) {
    throw new Error('Unknown IM snapshot mode')
  }
  const manifest = parseSnapshotManifest(await readFile(join(projectAssignmentScenario, 'snapshot.yml'), 'utf8'))
  expect(manifest.profile).toBe('headless')
  expect(manifest.header?.class).toBe('im-project-assignment')
  expect(manifest.header?.pin).toBe(true)

  const selected = sessionFixtureNames(await readdir(projectAssignmentScenario))
  expect(selected).toHaveLength(1)
  const fixtureFile = join(projectAssignmentScenario, selected[0]!)

  const replay = await replayProjectAssignment({ repo, fixtureFile })

  // Immediate durable receipt & idempotent replay behavior.
  expect(['pending_admission', 'admitted', 'running', 'completed']).toContain(replay.initialReceiptStatus)
  expect(replay.duplicateReplayFlag).toBe(true)
  expect(replay.duplicateAssignmentId).toBe('assign-p1-snapshot-1')
  expect(replay.settledStatus).toBe('completed')
  expect(replay.pinnedRevisionId).toBe(replay.publishedRevisionId)
  expect(replay.sessionId.length).toBeGreaterThan(0)

  // All 6 model-visible P1 project tools executed cleanly and mutated real Plan & Vault state.
  const expectedProjectTools = [
    PROJECT_PLAN_QUERY_TOOL,
    PROJECT_KB_RETRIEVE_TOOL,
    PROJECT_KB_READ_TOOL,
    PROJECT_ASSET_PULL_TOOL,
    PROJECT_PLAN_MUTATE_TOOL,
    PROJECT_ASSET_PUSH_TOOL,
  ]
  expect(replay.executedTools).toEqual(expect.arrayContaining(expectedProjectTools))
  expect(replay.planRevisionAfterRun).toBe(3)
  expect(replay.planItemAdded).toBe(true)
  expect(replay.pushedAssetPath).toBe('deliverables/grant-audit.md')
  expect(replay.pushedAssetSha256).toBe(replay.expectedDeliverableSha256)
  expect(replay.resultSummary).toContain('WETLANDS_DEADLINE_MAY15')
  expect(replay.resultSummary).toContain('plan-snapshot-2')
  expect(replay.resultSummary).toContain('deliverables/grant-audit.md')

  // Private task isolation: peer member sees zero of owner's private assignments.
  expect(replay.peerVisibleAssignmentCount).toBe(0)

  // Post-run mutations advanced the project (plan rev 4, brief v2), yet the persisted
  // Session log retains the original pinned v1 brief and rev 2->3 tool calls verbatim.
  expect(replay.postMutationPlanRevision).toBe(4)
  expect(replay.postMutationBriefVersion).toBe(2)
  expect(replay.sessionLog).toContain('WETLANDS_DEADLINE_MAY15')
  expect(replay.sessionLog).not.toContain('WETLANDS_DEADLINE_JUNE30')

  // Every single one of the 6 recorded P1 tool results succeeded without error.
  const toolResults = parseSessionLog(replay.sessionLog).flatMap(event => (
    event.type === 'tool/result' ? [event.data.message] : []
  ))
  expect(toolResults).toHaveLength(6)
  expect(toolResults.every(result => result.isError === false)).toBe(true)

  const stabilized = stabilizeProjectAssignmentLog(replay.sessionLog)
  const context = fixtureContext(stabilized)
  const prompts = normalizedSystemPrompts(stabilized, context)
  const schemas = normalizedToolSchemas(stabilized, context)
  expect(prompts.length).toBeGreaterThan(0)
  expect(schemas.length).toBeGreaterThan(0)
  const promptSnapshot = formatSystemPromptSnapshot(prompts[0]!, prompts.slice(1))
  const schemaSnapshot = formatToolSchemasSnapshot(schemas[0]!, schemas.slice(1))
  for (const toolName of expectedProjectTools) {
    expect(schemaSnapshot).toContain(`"name": "${toolName}"`)
  }

  if (process.env.DSH_SNAPSHOT === 'refresh') {
    const prepared = scrubSessionSnapshot(
      prepareSessionSnapshotFixtureForComparison(tokenizeSessionFixtureCwd(stabilized)),
    )
    const fresh = redactSessionSnapshotIds([prepared])[0]
    if (!fresh) throw new Error('project-assignment fixture was not stabilized')
    await writeFile(
      join(projectAssignmentScenario, sessionFixtureName(0, sessionHeaderVersion(stabilized, 'IM writer'))),
      fresh,
    )
    await writeFile(join(projectAssignmentScenario, 'system-prompt.expected.md'), promptSnapshot)
    await writeFile(join(projectAssignmentScenario, 'tool-schemas.expected.json'), schemaSnapshot)
  }

  expect(promptSnapshot).toBe(await readFile(join(projectAssignmentScenario, 'system-prompt.expected.md'), 'utf8'))
  expect(schemaSnapshot).toBe(await readFile(join(projectAssignmentScenario, 'tool-schemas.expected.json'), 'utf8'))
  const fixture = await readFile(fixtureFile, 'utf8')
  expect(normalizeSessionSnapshots([stabilized], context, { nativeWriterOutput: true }))
    .toEqual(normalizeSessionSnapshots([fixture], fixtureContext(fixture), { nativeWriterOutput: true }))
}, 120000)

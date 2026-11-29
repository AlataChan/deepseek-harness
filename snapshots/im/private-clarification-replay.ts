/** Private-clarification replay through Feishu normalization and the production ingress. */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  encodeOperatorBindingKey, IngressService, IngressStorage, ingressDomainSpec, normalizeFeishuMessage,
  TenantIpcClient, type IngressDeliveryRecord,
} from '@deepseek-ai/dsh-experimental-im-feishu'

const appId = 'snapshot-app'
const tenantId = 'snapshot-org'
const chatId = 'snapshot-chat'
const senderId = 'usr_owner'
const operatorId = 'snapshot-operator'
/** Evidence that the recorded scenario entered through the production adapter. */
export interface PrivateClarificationReplay {
  readonly questionMessageId: string
  readonly normalizedParentId: string
  readonly storedReplyToMessageId: string | undefined
  readonly staleStatus: string
  readonly staleSent: boolean
  readonly duplicate: boolean
  readonly waitingStates: readonly string[]
  readonly assistantMessages: number
  readonly answerMessages: number
  readonly taskUnchanged: boolean
  readonly missingReplies: readonly string[]
  readonly recallText: string
  readonly refreshText: string
  readonly refreshFailureText: string
  readonly intakeText: string
  readonly taskSessionId: string
  readonly taskLog: string
  readonly talkLog: string
  readonly stderr: string
}

/**
 * Replay the scenario fixture through a synthetic Feishu event and IngressService.
 * The runtime is reached only by its unix socket. The test does not submit a delivery.
 * @param input - Repository root and the scenario's own fixture files.
 * @returns The settled transcript and the quote identity produced by the outbox.
 */
export async function replayPrivateClarification(input: {
  repo: string
  fixtureFile: string
  childFile: string
  overrideFile: string
}): Promise<PrivateClarificationReplay> {
  const taskFixture = await readFile(input.fixtureFile, 'utf8')
  const childFixture = await readFile(input.childFile, 'utf8')
  const prompts = visiblePrompts(taskFixture)
  const title = prompts[0]
  const answer = prompts[1]
  const recall = visiblePrompts(childFixture)[0]
  const question = questionText(taskFixture)
  if (title === undefined || answer === undefined || recall === undefined) throw new Error('Clarification fixture prompts are missing')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-clarify-')))
  const socketPath = `/tmp/dshc${randomUUID().replaceAll('-', '').slice(0, 8)}.sock`
  const child = await startRuntime(input, root, socketPath)
  let stderr = ''
  child.stdout?.resume()
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const opened = await openIngress(root, socketPath)
  try {
    await waitForSocket(socketPath, () => stderr)
    await opened.connect()
    const refreshed = await settle(opened, 'snapshot-refresh', 'im-op:refresh')
    if (refreshed.row.status !== 'completed' || refreshed.row.outboxReplyText !== 'v1') {
      throw new Error(`refresh ${refreshed.row.status} ${refreshed.row.outboxReplyText ?? ''}: ${stderr.slice(-2000)}`)
    }
    await rm(join(root, 'source/guidelines.md'))
    const importFailed = await settle(opened, 'snapshot-refresh-failure', 'im-op:refresh')
    await writeFile(join(root, 'source/guidelines.md'), 'guidelines v1\n')
    const firstMiss = await settle(opened, 'snapshot-miss-1', recall)
    const secondMiss = await settle(opened, 'snapshot-miss-2', recall)
    const asked = await settle(opened, 'snapshot-checklist', title)
    if (asked.row.status !== 'completed' || asked.row.sessionId === null || asked.row.outboxMessageId === null
      || asked.row.outboxReplyText !== question) {
      throw new Error(`checklist ${asked.row.status} ${asked.row.outboxError ?? ''} ${asked.row.outboxReplyText ?? ''}: ${stderr.slice(-2000)}`)
    }
    const taskSessionId = asked.row.sessionId
    const questionMessageId = asked.row.outboxMessageId
    const waitingStates = taskStates(join(root, 'state'))
    const waiting = await readLogs(join(root, 'sessions'))
    const waitingTask = waiting.find(text => text.includes(taskSessionId)) ?? ''
    const answered = await settle(opened, 'snapshot-answer', answer)
    if (answered.row.status !== 'completed' || answered.row.sessionId !== taskSessionId) {
      throw new Error(`answer ${answered.row.status} ${answered.row.sessionId ?? ''}: ${stderr.slice(-2000)}`)
    }
    const replay = await opened.accept('snapshot-answer', answer)
    const beforeStale = (await readLogs(join(root, 'sessions'))).find(text => text.includes(taskSessionId)) ?? ''
    const normalized = normalizeFeishuMessage(feishuEvent('snapshot-stale', '旧问题不要重开', questionMessageId))
    const stale = await settle(opened, 'snapshot-stale', '旧问题不要重开', questionMessageId)
    const afterStale = (await readLogs(join(root, 'sessions'))).find(text => text.includes(taskSessionId)) ?? ''
    const recalled = await settle(opened, 'snapshot-recall', recall)
    const logs = await readLogs(join(root, 'sessions'))
    const taskLog = logs.find(text => text.includes('ask_user_question') && text.includes(question))
    const talkLog = logs.find(text => text.includes('route:recall'))
    if (taskLog === undefined || talkLog === undefined) throw new Error(`clarification transcript is missing: ${stderr.slice(-2000)}`)
    return {
      questionMessageId, normalizedParentId: normalized.replyToMessageId ?? '',
      storedReplyToMessageId: stale.row.replyToMessageId, staleStatus: stale.row.status,
      staleSent: stale.row.outboxMessageId !== null, duplicate: replay.duplicate,
      waitingStates, assistantMessages: countType(waitingTask, 'assistant/message'),
      answerMessages: countAnswer(beforeStale, answer),
      taskUnchanged: afterStale === beforeStale && !afterStale.includes('旧问题不要重开'),
      missingReplies: [firstMiss.row.outboxReplyText ?? '', secondMiss.row.outboxReplyText ?? ''],
      recallText: recalled.row.outboxReplyText ?? '', refreshText: refreshed.row.outboxReplyText ?? '',
      refreshFailureText: importFailed.row.outboxReplyText ?? '', intakeText: asked.row.intakeAck?.text ?? '',
      taskSessionId, taskLog, talkLog, stderr,
    }
  } finally {
    await opened.close()
    await stopChild(child)
    await rm(socketPath, { force: true })
    await rm(root, { recursive: true, force: true })
  }
}

async function startRuntime(input: {
  repo: string
  fixtureFile: string
  childFile: string
  overrideFile: string
}, root: string, socketPath: string): Promise<ChildProcess> {
  const cwd = join(root, 'workspace')
  for (const part of ['home', 'os-home', 'workspace', 'state', 'source', 'publish', 'home/storages']) {
    await mkdir(join(root, part), { mode: 0o700 })
  }
  await writeFile(join(root, 'source/guidelines.md'), 'guidelines v1\n', { mode: 0o644 })
  await writeFile(join(root, 'home/storages/assistants.json'), `${JSON.stringify({
    unit: { name: 'assistants', version: 1 }, global: null,
    tables: { profiles: { 'assistant-a': {
      id: 'assistant-a', name: 'Assistant A', responsibility: '> Private project assistant', revision: 1,
      defaultModel: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, createdAt: 1, updatedAt: 1,
    } } },
  })}\n`, { mode: 0o600 })
  const person = { provider: 'feishu', appId, tenantId, family: 'user_id', value: senderId }
  const patches = [
    { id: 'headless-startup', disabled: true }, { id: 'headless-runner', disabled: true },
    { id: 'llm-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(root, 'sessions'), compression: 'none' } },
    { insert: [
      { id: 'assistant-registry', name: join(input.repo, 'packages/experimental/assistant-registry/src/index.ts'),
        config: { lockPath: join(root, 'home/storages/assistants.lock'), autoOpen: true } },
      { id: 'im-model-replay', name: join(input.repo, 'packages/test-support/llm-replay/src/index.ts'),
        config: {
          file: input.fixtureFile, childFiles: [input.childFile],
          ...(existsSync(input.overrideFile) ? { overrideFile: input.overrideFile } : {}),
          providers: [{ id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash' }] }],
        } },
      { id: 'tool-ask-user', name: join(input.repo, 'packages/interaction/tool-ask-user/src/index.ts'),
        config: { mode: 'timed', timeout: 30 } },
      { id: 'im-runtime', name: join(input.repo, 'packages/experimental/im-feishu/src/runtime-plugin.ts'), config: {
        tenantId, operatorIds: [operatorId], stateDirectory: join(root, 'state'), cwd, socketPath,
        maxActiveDeliveries: 4, intakeAcknowledgements: true, modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        assistant: { assistantId: 'assistant-a', chatId, projectCode: 'project-a', person },
        project: {
          projectCode: 'project-a', sourcePath: join(root, 'source'), publishRoot: join(root, 'publish'),
          owners: [person], readers: [], guidelinesFile: 'guidelines.md',
        },
      } },
    ] },
  ]
  const patch = join(root, 'im.patch.yml')
  await writeFile(patch, JSON.stringify(patches), { mode: 0o600 })
  return spawn(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'), join(input.repo, 'apps/cli/src/bin.ts'),
    '--profile', 'headless', '--patch', patch,
  ], { cwd, env: {
    PATH: process.env.PATH, HOME: join(root, 'os-home'), TMPDIR: process.env.TMPDIR,
    TSX_TSCONFIG_PATH: join(input.repo, 'tsconfig.base.json'), DSH_HOME: join(root, 'home'),
    DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '*',
  }, stdio: ['ignore', 'pipe', 'pipe'] })
}

async function openIngress(root: string, socketPath: string): Promise<{
  accept: (eventId: string, text: string, parentId?: string) => Promise<{ deliveryKey: string; duplicate: boolean }>
  dispatch: () => Promise<void>
  delivery: (deliveryKey: string) => IngressDeliveryRecord | undefined
  connect: () => Promise<void>
  close: () => Promise<void>
}> {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(root, 'state/ingress.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('sqlite', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  const ingress = new IngressStorage(await facility.open(ingressDomainSpec))
  const now = new Date().toISOString()
  await ingress.putBinding({
    bindingKey: encodeOperatorBindingKey('feishu', appId, tenantId, chatId, senderId),
    operatorId, targetTenantId: tenantId, provider: 'feishu', appId, tenantId, chatId, senderId,
    senderFamily: 'user_id', authorizedAt: now, revokedAt: null,
  })
  let client: TenantIpcClient | undefined
  const service = new IngressService({
    maxStoredDeliveries: 100, maxPendingAdmissions: 20, maxPromptBytes: 65536, maxReplyBytes: 65536,
    maxEventAgeMs: 300000, maxFutureSkewMs: 60000, maxOutboxAttempts: 3,
  }, ingress, {
    async getClient() {
      if (!client) throw new Error('Ingress client is not connected')
      return client
    },
  }, {
    async sendReply() {
      return { messageId: `om_replay_${randomUUID().slice(0, 8)}` }
    },
  })
  return {
    async accept(eventId, text, parentId) {
      const message = normalizeFeishuMessage(feishuEvent(eventId, text, parentId))
      const accepted = await service.handleIncomingMessage(message)
      return { deliveryKey: accepted.deliveryKey, duplicate: accepted.duplicate }
    },
    dispatch: () => service.dispatchPending(),
    delivery: key => ingress.getDelivery(key),
    async connect() {
      client = new TenantIpcClient(socketPath, 'snapshot-ingress', tenantId)
      await client.connect()
    },
    async close() {
      await service.close()
      await client?.close()
      await sqlite.close()
      await ctx.fiber.dispose()
    },
  }
}

function feishuEvent(eventId: string, text: string, parentId?: string): unknown {
  return {
    schema: '2.0',
    header: {
      event_id: eventId, event_type: 'im.message.receive_v1', create_time: String(Date.now()),
      app_id: appId, tenant_key: tenantId,
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner', user_id: senderId, union_id: 'on_owner' } },
      message: {
        message_id: `om_in_${eventId}`, chat_id: chatId, chat_type: 'p2p', message_type: 'text',
        content: JSON.stringify({ text }),
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
      },
    },
  }
}

async function settle(opened: {
  accept: (eventId: string, text: string, parentId?: string) => Promise<{ deliveryKey: string; duplicate: boolean }>
  dispatch: () => Promise<void>
  delivery: (deliveryKey: string) => IngressDeliveryRecord | undefined
}, eventId: string, text: string, parentId?: string): Promise<{ row: IngressDeliveryRecord }> {
  const accepted = await opened.accept(eventId, text, parentId)
  const deadline = Date.now() + 25000
  let last = 'unseen'
  while (Date.now() < deadline) {
    try { await opened.dispatch() } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    const row = opened.delivery(accepted.deliveryKey)
    if (row && row.status !== 'received' && row.status !== 'in_flight') return { row }
    await delay(50)
  }
  throw new Error(`delivery ${eventId} stayed ${last}`)
}

async function waitForSocket(socketPath: string, stderr: () => string): Promise<void> {
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) return
    await delay(50)
  }
  throw new Error(`runtime socket did not appear: ${stderr().slice(-2000)}`)
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()) })
  child.kill('SIGTERM')
  const force = setTimeout(() => { child.kill('SIGKILL') }, 3000)
  await exited
  clearTimeout(force)
}

function visiblePrompts(log: string): string[] {
  return parseSessionLog(log).flatMap(event => {
    const text = messageText(event)
    const line = text.split('\n').map(item => item.trim()).find(item => item !== '' && !controlLine(item))
    return line === undefined ? [] : [line]
  })
}

function questionText(log: string): string {
  const call = parseSessionLog(log).find(event => event.type === 'tool/call' && event.data.name === 'ask_user_question')
  if (call?.type !== 'tool/call') throw new Error('Fixture question is missing')
  const parsed: unknown = JSON.parse(call.data.arguments)
  if (typeof parsed !== 'object' || parsed === null || !('questions' in parsed) || !Array.isArray(parsed.questions)) {
    throw new Error('Fixture question is missing')
  }
  const first: unknown = parsed.questions[0]
  if (typeof first !== 'object' || first === null || !('question' in first) || typeof first.question !== 'string') {
    throw new Error('Fixture question is missing')
  }
  return first.question
}

function messageText(event: SessionEvent): string {
  if (event.type !== 'user/message' || event.data.source.kind !== 'user') return ''
  return event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function controlLine(line: string): boolean {
  return /^(route:|assistant:|next-request:|recall-|excerpt:|ask:|status:|clarify|Project snapshot|task-|guidelines\b)/.test(line)
}

function taskStates(stateDirectory: string): string[] {
  const db = new DatabaseSync(join(stateDirectory, 'tenant-runtime.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT value FROM u_im_tenant_task_tasks').all()
    return rows.flatMap(row => {
      if (typeof row !== 'object' || row === null || !('value' in row)) return []
      const parsed: unknown = JSON.parse(String(row.value))
      if (typeof parsed !== 'object' || parsed === null || !('state' in parsed) || typeof parsed.state !== 'string') return []
      return [parsed.state]
    })
  } finally {
    db.close()
  }
}

async function readLogs(dir: string): Promise<string[]> {
  return Promise.all((await sessionFiles(dir)).map(file => readFile(file, 'utf8')))
}

async function sessionFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const nested = await Promise.all((await readdir(dir, { withFileTypes: true })).map(async entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sessionFiles(path)
    return entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return nested.flat()
}

function countType(log: string, type: string): number {
  return log.split('\n').filter(line => line.includes(`"type":"${type}"`) || line.includes(`"type": "${type}"`)).length
}

function countAnswer(log: string, answer: string): number {
  return log.split('\n').filter(line => {
    if (!line.includes(answer)) return false
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && 'type' in value && value.type === 'user/message'
      && 'data' in value && typeof value.data === 'object' && value.data !== null && 'source' in value.data
      && typeof value.data.source === 'object' && value.data.source !== null && 'kind' in value.data.source
      && value.data.source.kind === 'user'
  }).length
}

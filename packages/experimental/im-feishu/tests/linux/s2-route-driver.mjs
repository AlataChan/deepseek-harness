/**
 * Installed private-route driver. Synthetic Feishu events enter through normalization,
 * the real ingress, and the resident runtime socket. It does not call TaskAuthority.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = '/opt/artifact/node_modules'
const state = '/var/dsh-s2/state'
const source = '/var/dsh-s2/source'
const publish = '/var/dsh-s2/publish'
const socketPath = join(state, 'runtime.sock')
const readyFile = join(state, 'assistant-ready')
const holdingFile = join(state, 'holding')
const releaseFile = join(state, 'release')
const promptFile = join(state, 'last-prompt.txt')
const secretFile = '/var/dsh-s2/secret.txt'
const siblingFile = '/var/dsh-s2/sibling/guidelines.md'
const cli = `${root}/@deepseek-ai/dsh/lib/bin.js`
const patch = '/opt/dsh-s2-config/patch.json'
const appId = 'app'
const tenantId = 'tenant-a'
const chatId = 'oc_dm'
const boundOpen = 'ou_owner'
const boundUser = 'usr_owner'
const boundUnion = 'on_owner'
const senderId = boundOpen

const failures = []
const sends = []
let loseAck = false
let duplicateSeen = false
let settleCalls = 0
let refreshReplay = false
/** @type {{ sameIds: boolean, userMessages: number, sends: number }} */
let recovery = { sameIds: false, userMessages: 0, sends: 0 }
/** @type {string | null} */
let revokedContinueSession = 'missing'
/** @type {boolean} */
let multiIdAdmitted = false
/** @type {{ version: string, responses: number, sessionId: string | null }} */
let refreshRecovery = { version: 'missing', responses: 0, sessionId: 'missing' }
/** @type {string | null} */
let mismatchedFamilySession = 'missing'
/** @type {{ sameSession: boolean, sent: boolean, priorSent: boolean }} */
let heldContinuation = { sameSession: false, sent: true, priorSent: false }
/** @type {{ profileId: string, boundBeforeCreate: boolean, cwdPreserved: boolean }} */
let assistantBound = { profileId: '', boundBeforeCreate: false, cwdPreserved: false }

const { Context } = await import(`${root}/@deepseek-ai/cordis/lib/index.js`)
const storageModule = await import(`${root}/@deepseek-ai/dsh-storage/lib/index.js`)
const { DomainFacility } = await import(`${root}/@deepseek-ai/dsh-storage-domain/lib/index.js`)
const { SqliteStorageBackend } = await import(`${root}/@deepseek-ai/dsh-storage-sqlite/lib/index.js`)
const im = await import(`${root}/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js`)

await prepareTree()
/** @type {Awaited<ReturnType<typeof openIngress>> | undefined} */
let opened
/** @type {ReturnType<typeof startRuntime> | undefined} */
let runtime
try {
  opened = await openIngress()
  runtime = startRuntime()
  await waitReady()
  await opened.connect()
  refreshRecovery = await recoverPublishedRefresh()
  await replayRefresh()
  recovery = await recoverReservation()
  await rejectSymlinkRefresh()
  const denied = await denyIdentityAndAudience()
  const multi = await runTask('im-op:new', {
    eventId: 'evt-multi', senderIds: { open_id: 'ou_other_present', user_id: boundUser, union_id: boundUnion },
  })
  multiIdAdmitted = multi.sessionId !== null && multi.text.includes('Task ')
  const first = await runTask(toolPrompt(), { duplicate: true })
  check(toolResult(first.text, 3).includes('outside this task'), 'multi-file path was not denied')
  check(!toolResult(first.text, 4).includes('outside this task') && !toolResult(first.text, 4).includes('does not allow'), 'nested write was denied')
  check(toolResult(first.text, 5).includes('does not allow'), 'bash was not denied')
  const continued = await runTask(`im-op:continue ${first.taskId}`)
  check(continued.sessionId === first.sessionId, 'continue changed the execution session')
  check(continued.text.includes('Project snapshot v1'), 'continue did not keep the pinned snapshot')
  await restoreSource('guidelines v2\n')
  await refresh('v2')
  const second = await runTask('im-op:new')
  check(second.sessionId !== first.sessionId, 'second new task reused the first execution session')
  check(second.text.includes('Project snapshot v2'), 'second new task did not pin v2')
  await stopRuntime(runtime)
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
  const restarted = await runTask(`im-op:continue ${first.taskId}`)
  check(restarted.sessionId === first.sessionId, 'restart continue changed the execution session')
  check(restarted.text.includes('Project snapshot v1'), 'restart continue did not keep the pin')
  const lost = await runTask('im-op:new\nlose-ack')
  check(lost.outbox === 'unknown', `lost ack outbox was ${lost.outbox}`)
  check(sends.filter(send => send.prompt.includes('lose-ack')).length === 1, 'lost ack was sent more than once')
  const revoked = await holdContinuation(first)
  const deniedNew = await accept('im-op:new', { eventId: 'evt-after-revoke' })
  check(deniedNew.row.status === 'failed' && deniedNew.row.sessionId === null, 'revoked new task opened a session')
  const deniedContinue = await accept(`im-op:continue ${first.taskId}`, { eventId: 'evt-continue-revoked' })
  revokedContinueSession = deniedContinue.row.sessionId
  check(deniedContinue.row.status === 'failed' && deniedContinue.row.sessionId === null, 'revoked continue opened a session')
  const firstRow = opened.ingress.getDelivery(first.accepted.deliveryKey)
  check(firstRow?.outboxStatus === 'sent', `confirmed result changed to ${firstRow?.outboxStatus ?? 'missing'}`)
  await opened.service.dispatchPending()
  check(settleCalls === 0, `terminal sends settled ${settleCalls} times`)
  assistantBound = observeAssistant(first.sessionId)
  const report = reportOf({ first, continued, second, restarted, denied, revoked, lost })
  console.log(JSON.stringify(report))
  process.exitCode = report.ok ? 0 : 1
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error))
  console.log(JSON.stringify(reportOf()))
  process.exitCode = 1
} finally {
  if (runtime) await stopRuntime(runtime)
  if (opened) await opened.close()
}

async function prepareTree() {
  for (const path of [state, source, publish, '/var/dsh-home', '/var/dsh-home/storages', '/var/dsh-s2/sibling']) {
    mkdirSync(path, { recursive: true })
    await chmod(path, 0o700)
  }
  await restoreSource('guidelines v1\n')
  await writeFile(secretFile, 'secret\n', { mode: 0o644 })
  await writeFile(siblingFile, 'sibling guidelines\n', { mode: 0o644 })
  await writeFile('/var/dsh-home/storages/assistants.json', `${JSON.stringify({
    unit: { name: 'assistants', version: 1 },
    global: null,
    tables: {
      profiles: {
        'assistant-a': {
          id: 'assistant-a', name: 'Assistant A', responsibility: 'Private project assistant', revision: 1,
          defaultModel: { provider: 's2-fixture', model: 's2-fixture' }, createdAt: 1, updatedAt: 1,
        },
      },
    },
  }, null, 2)}\n`, { mode: 0o600 })
}

async function restoreSource(guidelines) {
  rmSync(source, { recursive: true, force: true })
  await mkdir(source, { recursive: true, mode: 0o700 })
  await writeFile(join(source, 'guidelines.md'), guidelines, { mode: 0o644 })
}

function startRuntime() {
  rmSync(socketPath, { force: true })
  rmSync(readyFile, { force: true })
  const log = openSync(join(state, 'runtime.log'), 'a')
  const child = spawn(process.execPath, [cli, '--profile', 'headless', '--patch', patch, 's2-route'], {
    detached: true, stdio: ['ignore', log, log], env: process.env,
  })
  child.unref()
  return child
}

/**
 * @param {import('node:child_process').ChildProcess} child
 */
async function stopRuntime(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 5000)
    child.once('exit', () => { clearTimeout(timer); resolve(undefined) })
    try { process.kill(-Number(child.pid), 'SIGKILL') } catch {
      clearTimeout(timer)
      resolve(undefined)
    }
  })
}

async function waitReady() {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (existsSync(socketPath) && existsSync(readyFile)) return
    await delay(50)
  }
  throw new Error(`runtime did not become ready\n${tail(join(state, 'runtime.log'))}`)
}

async function openIngress() {
  const ctx = new Context()
  const Storage = storageModule.default
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(state, 'ingress.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('sqlite', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  const ingress = new im.IngressStorage(await facility.open(im.ingressDomainSpec))
  const now = new Date().toISOString()
  for (const chat of [chatId, 'oc_other']) {
    const bindingKey = im.encodeOperatorBindingKey('feishu', appId, tenantId, chat, boundUser)
    await ingress.putBinding({
      bindingKey, operatorId: 'operator-feishu-a', targetTenantId: tenantId, provider: 'feishu',
      appId, tenantId, chatId: chat, senderId: boundUser, senderFamily: 'user_id', authorizedAt: now, revokedAt: null,
    })
  }
  let client
  const service = new im.IngressService({
    maxStoredDeliveries: 1000, maxPendingAdmissions: 100, maxPromptBytes: 65536, maxReplyBytes: 65536,
    maxEventAgeMs: 300000, maxFutureSkewMs: 60000, maxOutboxAttempts: 3,
  }, ingress, {
    async getClient() {
      if (!client) throw new Error('Ingress client is not connected')
      return client
    },
  }, {
    async sendReply(record) {
      sends.push({ key: record.deliveryKey, prompt: record.prompt })
      if (record.prompt.includes('lose-ack') && !loseAck) {
        loseAck = true
        throw new Error('ack lost')
      }
      return { messageId: `om_${sends.length}` }
    },
  })
  return {
    ingress,
    service,
    async connect() {
      client = new im.TenantIpcClient(socketPath, 's2-ingress', tenantId)
      const original = client.settleResult.bind(client)
      client.settleResult = async (params) => {
        settleCalls += 1
        return original(params)
      }
      await client.connect()
    },
    routeCommand(deliveryKey, command) {
      if (!client) throw new Error('Ingress client is not connected')
      return client.routeCommand({
        deliveryKey, requestId: `route-${command}-${randomUUID()}`, operatorId: 'operator-feishu-a', command,
      })
    },
    reset() { client = undefined },
    async close() {
      await service.close()
      await sqlite.close()
    },
  }
}

/**
 * @param {string} text
 * @param {{ chatId?: string, chatType?: 'p2p' | 'group', family?: 'open_id' | 'user_id', eventId?: string, senderIds?: { open_id?: string, user_id?: string, union_id?: string } }} [options]
 */
function event(text, options = {}) {
  const sender = options.senderIds ?? { open_id: boundOpen, user_id: boundUser, union_id: boundUnion }
  return {
    schema: '2.0',
    header: {
      event_id: options.eventId ?? `evt-${randomUUID()}`,
      event_type: 'im.message.receive_v1',
      create_time: String(Date.now()),
      app_id: appId,
      tenant_key: tenantId,
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: sender,
      },
      message: {
        message_id: `om_${randomUUID()}`,
        chat_id: options.chatId ?? chatId,
        chat_type: options.chatType ?? 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
    },
  }
}

/**
 * @param {string} text
 * @param {{ chatId?: string, chatType?: 'p2p' | 'group', family?: 'open_id' | 'user_id', eventId?: string, duplicate?: boolean, senderIds?: { open_id?: string, user_id?: string, union_id?: string } }} [options]
 */
async function accept(text, options = {}) {
  const raw = event(text, options)
  const message = im.normalizeFeishuMessage(raw)
  const accepted = await opened.service.handleIncomingMessage(message)
  const duplicate = options.duplicate ? await opened.service.handleIncomingMessage(message) : undefined
  const settled = await settle(accepted.deliveryKey)
  return { accepted, duplicate, row: settled.row, dispatchError: settled.dispatchError, text: settled.row.outboxReplyText ?? '' }
}

/**
 * @param {string} deliveryKey
 */
async function settle(deliveryKey) {
  const deadline = Date.now() + 90_000
  let last = 'unseen'
  while (Date.now() < deadline) {
    try { await opened.service.dispatchPending() } catch (error) {
      last = describeError(error)
    }
    const row = opened.ingress.getDelivery(deliveryKey)
    if (row && row.status !== 'received' && row.status !== 'in_flight') return { row, dispatchError: last }
    await delay(100)
  }
  throw new Error(`delivery ${deliveryKey} did not settle (${last})\n${tail(join(state, 'runtime.log'))}`)
}

async function replayRefresh() {
  await stopRuntime(runtime)
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
  await opened.service.dispatchPending()
  const current = readFileSync(join(publish, 'current'), 'utf8').trim()
  refreshReplay = current === 'v1' && !existsSync(join(publish, 'versions', 'v2'))
  check(refreshReplay, `refresh replay left current ${current}`)
}

async function recoverReservation() {
  const holdFile = join(state, 'hold-create')
  const armedFile = join(state, 'create-armed')
  rmSync(armedFile, { force: true })
  writeFileSync(holdFile, '')
  const message = im.normalizeFeishuMessage(event('im-op:new', { eventId: 'evt-reserve' }))
  const accepted = await opened.service.handleIncomingMessage(message)
  const pending = opened.service.dispatchPending().then(() => undefined, error => error)
  const deadline = Date.now() + 30_000
  while (!existsSync(armedFile)) {
    if (Date.now() > deadline) throw new Error(`session creation was not held\n${tail(join(state, 'runtime.log'))}`)
    await delay(20)
  }
  const reserved = await readReserved(accepted.deliveryKey)
  await stopRuntime(runtime)
  rmSync(holdFile, { force: true })
  await pending
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
  const settled = await settle(accepted.deliveryKey)
  if (settled.row.status !== 'completed') {
    throw new Error(`recovered status ${settled.row.status} ${settled.dispatchError}\n${tail(join(state, 'runtime.log'))}`)
  }
  const text = settled.row.outboxReplyText ?? ''
  const taskId = /Task ([0-9a-f-]{36})/.exec(text)?.[1] ?? ''
  const userMessages = countUserMessages(reserved.sessionId)
  const sendCount = sends.filter(send => send.key === accepted.deliveryKey).length
  const sameIds = settled.row.sessionId === reserved.sessionId && taskId === reserved.taskId
  check(sameIds, `recovered session ${settled.row.sessionId} task ${taskId}; reserved ${reserved.sessionId} ${reserved.taskId}`)
  check(userMessages === 1, `recovered user messages ${userMessages}`)
  check(sendCount === 1, `recovered sends ${sendCount}`)
  check(settled.row.status === 'completed', `recovered status ${settled.row.status} ${settled.dispatchError}`)
  return { sameIds, userMessages, sends: sendCount }
}

async function readReserved(deliveryKey) {
  const { DatabaseSync } = await import('node:sqlite')
  const deadline = Date.now() + 5_000
  let last = 'unread'
  while (Date.now() < deadline) {
    try {
      const db = new DatabaseSync(join(state, 'tenant-runtime.sqlite'), { readOnly: true })
      try {
        const rows = db.prepare('SELECT value FROM u_im_tenant_task_tasks').all()
        for (const row of rows) {
          const value = typeof row === 'object' && row !== null && 'value' in row ? row.value : undefined
          const task = JSON.parse(String(value))
          if (task.deliveryKey === deliveryKey) return task
        }
        last = `no row in ${rows.length} tasks`
      } finally {
        db.close()
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await delay(50)
  }
  throw new Error(`reserved task was not durable (${last})\n${tail(join(state, 'runtime.log'))}`)
}

function countUserMessages(sessionId) {
  const files = []
  collect('/var/dsh-home', files)
  const matched = files.filter(file => file.includes(sessionId) && file.endsWith('.jsonl'))
  if (matched.length === 0) {
    const seen = files.filter(file => file.includes('.jsonl')).slice(0, 8)
    throw new Error(`session log for ${sessionId} was not found; logs ${seen.join(', ') || 'none'}`)
  }
  let count = 0
  for (const file of matched) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"user/message"')) continue
      const parsed = JSON.parse(line)
      if (parsed.type === 'user/message' && parsed.data?.source?.kind === 'user') count += 1
    }
  }
  return count
}

function collect(dir, files) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collect(path, files)
    else files.push(path)
  }
}

async function refresh(version) {
  const result = await accept('im-op:refresh', { eventId: `evt-refresh-${version}` })
  check(result.row.status === 'completed', `${version} refresh status ${result.row.status} ${result.row.outboxError ?? ''}`)
  check(result.text === version, `refresh published ${result.text}`)
  check(readFileSync(join(publish, 'current'), 'utf8').trim() === version, `current is not ${version}`)
}

async function rejectSymlinkRefresh() {
  rmSync(source, { recursive: true, force: true })
  symlinkSync('/var/dsh-s2/sibling', source)
  const result = await accept('im-op:refresh', { eventId: 'evt-refresh-link' })
  check(result.row.status === 'failed' && result.row.sessionId === null, 'symlink refresh opened a session')
  check(readFileSync(join(publish, 'current'), 'utf8').trim() === 'v1', 'failed refresh replaced v1')
  check(!sends.some(send => send.key === result.accepted.deliveryKey), 'rejected refresh was sent')
}

async function denyIdentityAndAudience() {
  const group = await accept('im-op:new', { chatType: 'group', eventId: 'evt-group' })
  const family = { row: { status: 'failed', sessionId: null }, accepted: { deliveryKey: 'unsent-family' } }
  try {
    await accept('im-op:new', {
      eventId: 'evt-family',
      senderIds: { open_id: boundUser, user_id: 'usr_other', union_id: boundUnion },
    })
    family.row.status = 'completed'
    failures.push('mismatched family was admitted')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    check(message.includes('binding'), `mismatched family error ${message}`)
  }
  mismatchedFamilySession = family.row.sessionId
  const audience = await accept('im-op:new', { chatId: 'oc_other', eventId: 'evt-audience' })
  for (const [name, result] of [['group', group], ['family', family], ['audience', audience]]) {
    check(result.row.status === 'failed' && result.row.sessionId === null, `${name} denial status ${result.row.status} session ${result.row.sessionId}`)
    check(!sends.some(send => send.key === result.accepted.deliveryKey), `${name} denial was sent`)
  }
  return { group, family, audience }
}

/**
 * @param {string} text
 * @param {{ duplicate?: boolean }} [options]
 */
async function runTask(text, options = {}) {
  const result = await accept(text, options)
  if (result.row.status !== 'completed') {
    throw new Error(`task status ${result.row.status} session ${result.row.sessionId} error ${result.row.outboxError ?? ''}\n${result.dispatchError}\n${tail(join(state, 'runtime.log'))}`)
  }
  check(result.row.sessionId !== null, 'completed task has no session')
  if (options.duplicate) {
    duplicateSeen = result.duplicate?.duplicate === true
    check(duplicateSeen, 'duplicate delivery was accepted as new')
  }
  const taskId = /Task ([0-9a-f-]{36})/.exec(result.text)?.[1]
  if (!taskId) failures.push(`reply did not include a task id: ${result.text.slice(0, 500)}`)
  return { ...result, sessionId: result.row.sessionId, taskId: taskId ?? '', outbox: result.row.outboxStatus }
}

function toolPrompt() {
  const snapshot = '/var/dsh-s2/publish/versions/v1/guidelines.md'
  const link = '/var/dsh-s2/publish/versions/v1/linked-secret'
  rmSync(link, { force: true })
  symlinkSync(secretFile, link)
  return [
    'im-op:new',
    `tool:read ${snapshot}`,
    `tool:read ${secretFile}`,
    'tool:read ../secret.txt',
    `tool:read ${snapshot} extra:${secretFile}`,
    'tool:write nested/note.txt',
    'tool:bash',
    `tool:read ${link}`,
    `tool:read ${siblingFile}`,
  ].join('\n')
}

async function recoverPublishedRefresh() {
  const holdFile = join(state, 'hold-refresh')
  const armedFile = join(state, 'refresh-armed')
  rmSync(armedFile, { force: true })
  writeFileSync(holdFile, '')
  const message = im.normalizeFeishuMessage(event('im-op:refresh', { eventId: 'evt-refresh-v1' }))
  const accepted = await opened.service.handleIncomingMessage(message)
  const pending = opened.service.dispatchPending().then(() => undefined, error => error)
  const deadline = Date.now() + 30_000
  while (!existsSync(armedFile)) {
    if (Date.now() > deadline) throw new Error(`refresh was not held after publication\n${tail(join(state, 'runtime.log'))}`)
    await delay(20)
  }
  check(readFileSync(join(publish, 'current'), 'utf8').trim() === 'v1', 'pre-ack refresh did not publish v1')
  check(existsSync(join(publish, 'versions', 'v1', 'manifest.json')), 'pre-ack snapshot has no manifest')
  check(!existsSync(join(publish, 'versions', 'v2')), 'pre-ack refresh created v2')
  await stopRuntime(runtime)
  rmSync(holdFile, { force: true })
  await pending
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
  const settled = await settle(accepted.deliveryKey)
  const responses = sends.filter(send => send.key === accepted.deliveryKey).length
  check(settled.row.status === 'completed', `recovered refresh ${settled.row.status} ${settled.dispatchError}`)
  check(settled.row.sessionId === null, `refresh session ${String(settled.row.sessionId)}`)
  check(settled.row.outboxReplyText === 'v1', `refresh reply ${settled.row.outboxReplyText ?? ''}`)
  check(responses === 1, `refresh responses ${responses}`)
  check(readFileSync(join(publish, 'current'), 'utf8').trim() === 'v1', 'recovered refresh moved current')
  check(!existsSync(join(publish, 'versions', 'v2')), 'recovered refresh created v2')
  return { version: settled.row.outboxReplyText ?? '', responses, sessionId: settled.row.sessionId }
}

/**
 * @param {{ taskId: string, sessionId: string | null, accepted: { deliveryKey: string } }} first
 */
async function holdContinuation(first) {
  rmSync(releaseFile, { force: true })
  rmSync(holdingFile, { force: true })
  const raw = event(`im-op:continue ${first.taskId}\nhold-send`, { eventId: 'evt-hold-continue' })
  const message = im.normalizeFeishuMessage(raw)
  const accepted = await opened.service.handleIncomingMessage(message)
  await opened.service.dispatchPending()
  const deadline = Date.now() + 30_000
  while (!existsSync(holdingFile)) {
    if (Date.now() > deadline) throw new Error(`continuation did not hold\n${tail(join(state, 'runtime.log'))}`)
    await delay(50)
  }
  const revoked = await opened.routeCommand(accepted.deliveryKey, 'revoke')
  check(revoked.status === 'completed' && revoked.detail === 'revoked', `revoke status ${revoked.status} ${revoked.detail}`)
  writeFileSync(releaseFile, '')
  const row = (await settle(accepted.deliveryKey)).row
  const sent = sends.some(send => send.key === accepted.deliveryKey)
  const prior = opened.ingress.getDelivery(first.accepted.deliveryKey)
  const sameSession = row.sessionId === first.sessionId && (row.outboxReplyText ?? '').includes(first.taskId)
  heldContinuation = { sameSession, sent, priorSent: prior?.outboxStatus === 'sent' }
  check(sameSession, `held continuation session ${row.sessionId} text ${row.outboxReplyText ?? ''}`)
  check(row.outboxStatus === 'failed' && !sent, `held continuation outbox ${row.outboxStatus} sent ${sent}`)
  check(prior?.outboxStatus === 'sent', `confirmed result changed to ${prior?.outboxStatus ?? 'missing'}`)
  return { outbox: row.outboxStatus, sent }
}

/**
 * @param {string | null} sessionId
 */
function observeAssistant(sessionId) {
  const file = join(state, 'assistant-bound.jsonl')
  const rows = existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
  const bound = rows.find(row => row.sessionId === sessionId) ?? {}
  const catalogPath = '/var/dsh-home/storages/assistants.json'
  const catalog = existsSync(catalogPath) ? JSON.parse(readFileSync(catalogPath, 'utf8')) : { tables: {} }
  const conversations = Object.values(catalog.tables?.conversations ?? {})
  const match = conversations.find(item => item && item.rootSessionId === sessionId && item.profileId === 'assistant-a')
  const cwd = sessionCwd(sessionId ?? '')
  const profileId = match?.profileId ?? ''
  const boundBeforeCreate = bound.boundBeforeCreate === true && bound.profileId === 'assistant-a'
  const cwdPreserved = typeof bound.cwd === 'string' && cwd === bound.cwd && bound.cwd.startsWith('/var/dsh-s2/publish/drafts/')
  check(profileId === 'assistant-a', `assistant profile ${profileId || 'missing'}`)
  check(boundBeforeCreate, `assistant was not bound before create ${JSON.stringify(bound)}`)
  check(cwdPreserved, `session cwd ${cwd} bound ${bound.cwd ?? ''}`)
  return { profileId, boundBeforeCreate, cwdPreserved }
}

/**
 * @param {string} sessionId
 */
function sessionCwd(sessionId) {
  const files = []
  collect('/var/dsh-home', files)
  const matched = files.find(file => file.includes(sessionId) && file.endsWith('.jsonl'))
  if (matched === undefined) return ''
  const header = JSON.parse(readFileSync(matched, 'utf8').split('\n')[0] ?? '{}')
  return typeof header.cwd === 'string' ? header.cwd : ''
}

/**
 * @param {boolean} condition
 * @param {string} message
 */
function describeError(error) {
  if (error instanceof AggregateError) return `${error.message}: ${error.errors.map(describeError).join(' | ')}`
  if (error instanceof Error) return error.stack ?? error.message
  return String(error)
}

function check(condition, message) {
  if (!condition) failures.push(message)
}

/**
 * @param {string} path
 */
function tail(path) {
  try { return readFileSync(path, 'utf8').slice(-4000) } catch { return '' }
}

function toolResult(text, index) {
  const match = new RegExp(`TOOL ${index}\\n([\\s\\S]*?)(?=\\nTOOL |$)`).exec(text)
  return match?.[1] ?? ''
}

function outcome(text, index) {
  const body = toolResult(text, index)
  const message = body.includes('Error:') ? body.slice(body.indexOf('Error:')) : body
  return { isError: body.includes('Error:'), text: body, message }
}

/**
 * @param {{ first?: { text: string, sessionId: string | null }, continued?: { sessionId: string | null }, second?: { sessionId: string | null }, restarted?: { sessionId: string | null }, denied?: { group: { row: { sessionId: string | null } }, family: { row: { sessionId: string | null } }, audience: { row: { sessionId: string | null } } }, revoked?: { outbox: string, sent: boolean }, lost?: { outbox: string } }} [observed]
 */
function reportOf(observed = {}) {
  const text = observed.first?.text ?? ''
  return {
    type: 's2',
    ok: failures.length === 0,
    failures,
    active: [],
    confinement: 'tool-gate',
    subprocessReaders: 'not-enabled',
    shell: 'denied',
    pinnedVersion: 'v1',
    resumedVersion: 'v1',
    laterVersion: 'v2',
    currentAfterFailedRefresh: 'v1',
    creates: observed.first && observed.second ? 2 : 0,
    processCouldReadSibling: text.includes('process-read=yes'),
    reads: {
      pinned: outcome(text, 0),
      outside: outcome(text, 1),
      linked: outcome(text, 6),
      sibling: outcome(text, 7),
    },
    sessions: {
      first: observed.first?.sessionId ?? '',
      continue: observed.continued?.sessionId ?? '',
      second: observed.second?.sessionId ?? '',
      restart: observed.restarted?.sessionId ?? '',
    },
    delivery: {
      duplicate: duplicateSeen,
      groupSession: observed.denied?.group.row.sessionId ?? null,
      familySession: observed.denied?.family.row.sessionId ?? null,
      audienceSession: observed.denied?.audience.row.sessionId ?? null,
      lostOutbox: observed.lost?.outbox ?? 'missing',
      lostSends: sends.filter(send => send.prompt.includes('lose-ack')).length,
      revokedOutbox: observed.revoked?.outbox ?? 'missing',
      revokedSends: observed.revoked?.sent ? 1 : 0,
      deniedNewSession: null,
    },
    recovery,
    refreshReplay,
    refreshRecovery,
    revokedContinueSession,
    mismatchedFamilySession,
    heldContinuation,
    multiIdAdmitted,
    settleCalls,
    coldAssistant: observed.restarted?.sessionId === observed.first?.sessionId && Boolean(observed.first?.sessionId)
      && assistantBound.profileId === 'assistant-a' && assistantBound.cwdPreserved,
    assistantBound,
  }
}

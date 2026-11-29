/** Installed ordinary-language driver. Synthetic events use the real ingress, runtime, and outbox. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = '/opt/artifact/node_modules'
const state = '/var/dsh-s2/state'
const source = '/var/dsh-s2/source'
const publish = '/var/dsh-s2/publish'
const socketPath = join(state, 'runtime.sock')
const readyFile = join(state, 'assistant-ready')
const cli = `${root}/@deepseek-ai/dsh/lib/bin.js`
const patch = '/opt/dsh-s3-config/patch.json'
const appId = 'app'
const tenantId = 'tenant-a'
const chatId = 'oc_dm'
const boundOpen = 'ou_owner'
const boundUser = 'usr_owner'
const boundUnion = 'on_owner'
const questionText = '这项申报的截止日期是哪一天？'
const sharedExchange = '青禾申报清单已记下：截止日期是4月30日。还缺预算说明。'
const checklistTitle = '帮我看看青禾申报还缺什么'
const retained = [
  { id: '11111111-1111-4111-8111-111111111111', taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', person: 'usr_other', assistant: 'assistant-a', audience: 'oc_dm', access: 'current', title: '外来人员记录', marker: '外来人员备查' },
  { id: '22222222-2222-4222-8222-222222222222', taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', person: 'usr_owner', assistant: 'assistant-b', audience: 'oc_dm', access: 'current', title: '其他助手记录', marker: '其他助手备查' },
  { id: '33333333-3333-4333-8333-333333333333', taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', person: 'usr_owner', assistant: 'assistant-a', audience: 'oc_group', access: 'current', title: '群聊记录', marker: '群聊备查' },
  { id: '44444444-4444-4444-8444-444444444444', taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', person: 'usr_owner', assistant: 'assistant-a', audience: 'oc_dm', access: 'revoked', title: '已撤销记录', marker: '已撤销备查' },
  { id: '55555555-5555-4555-8555-555555555555', taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5', person: 'usr_owner', assistant: 'assistant-a', audience: 'oc_dm', access: 'current', title: '授权的备查记录', marker: '授权备查' },
]
const retainedIds = new Set(retained.map(item => item.id))
const excludedRetained = retained.filter(item => item.id !== '55555555-5555-4555-8555-555555555555')
const authorizedRetained = retained[4]

const failures = []
const sends = []
/** @type {import('node:child_process').ChildProcess | undefined} */
let runtime
let retainedSeeded = false
/** @type {Awaited<ReturnType<typeof openIngress>> | undefined} */
let opened

const { DatabaseSync } = await import('node:sqlite')
const { Context } = await import(`${root}/@deepseek-ai/cordis/lib/index.js`)
const storageModule = await import(`${root}/@deepseek-ai/dsh-storage/lib/index.js`)
const { DomainFacility } = await import(`${root}/@deepseek-ai/dsh-storage-domain/lib/index.js`)
const { SqliteStorageBackend } = await import(`${root}/@deepseek-ai/dsh-storage-sqlite/lib/index.js`)
const im = await import(`${root}/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js`)

/** @type {undefined | { read(id: string): Promise<readonly import('@deepseek-ai/dsh-session').SessionEvent[]> }} */
let retainedSessions

const observed = {
  greetingCreatedTask: true,
  statusCreatedTask: true,
  checklistCited: false,
  ambiguousCreatedTask: true,
  answerAfterRestart: false,
  answerRetry: { sameRequest: false, resumeMessages: 0, sends: 0, snapshot: '' },
  recallIsolated: false,
  ordinaryRecall: false,
  correlationRetained: false,
  quotedContinued: false,
  unboundConversation: false,
  foreignDiscoverable: false,
  revokedRecallSent: true,
  waitingHeld: false,
  hostQuiet: false,
  staleQuoteRejected: false,
  answerReplayIgnored: false,
  connectionRetained: false,
  checklistSession: '00000000-0000-4000-8000-000000000000',
  recallSource: '00000000-0000-4000-8000-000000000000',
  answerRequestId: '00000000-0000-4000-8000-000000000000',
}

try {
  await prepareTree()
  opened = await openIngress()
  runtime = startRuntime()
  await waitReady()
  await opened.connect()
  const published = await accept('im-op:refresh', { eventId: 'evt-refresh-v1' })
  check(published.row.status === 'completed' && published.text === 'v1', `refresh ${published.row.status} ${published.text}`)

  const greeting = await accept('你好', { eventId: 'evt-greeting' })
  const tasksAfterGreeting = taskCount()
  observed.greetingCreatedTask = tasksAfterGreeting !== 0
  check(greeting.row.status === 'completed', `greeting ${greeting.row.status} ${greeting.row.outboxError ?? ''}`)
  check(tasksAfterGreeting === 0, `greeting reserved ${tasksAfterGreeting} tasks`)
  const conversation = greeting.row.sessionId
  check(conversation !== null, 'greeting has no conversation')
  const callsAfterGreeting = providerCalls()
  check(callsAfterGreeting >= 1, 'greeting did not call the model')

  const status = await accept('现在什么进度', { eventId: 'evt-status' })
  const tasksAfterStatus = taskCount()
  observed.statusCreatedTask = tasksAfterStatus !== 0
  const statusQuiet = providerCalls() === callsAfterGreeting
  check(status.row.status === 'completed' && status.row.sessionId === conversation, `status session ${status.row.sessionId}`)
  check(status.text === '没有进行中的任务。', `status text ${status.text.slice(0, 400)}`)
  check(tasksAfterStatus === 0, `status reserved ${tasksAfterStatus} tasks`)
  check(statusQuiet, `status called the model ${providerCalls() - callsAfterGreeting} times`)
  const callsBeforeMiss = providerCalls()
  const firstMiss = await accept('上次的截止日期是哪天', { eventId: 'evt-recall-missing-1' })
  const secondMiss = await accept('上次的截止日期是哪天', { eventId: 'evt-recall-missing-2' })
  const missQuiet = providerCalls() === callsBeforeMiss
  const missingReply = '我没有在可读取的记录里找到答案，请直接告诉我。'
  check(firstMiss.text === missingReply && secondMiss.text === missingReply && missQuiet
    && !firstMiss.text.includes('上次的记录里写着') && !secondMiss.text.includes('上次的记录里写着'),
  `unanswered recall ${firstMiss.text} / ${secondMiss.text}`)

  writeFileSync(join(state, 'arm-connection'), '')
  const callsBeforeChecklist = providerCalls()
  const checklist = await turn(checklistTitle, { eventId: 'evt-checklist' })
  observed.checklistSession = checklist.sessionId ?? observed.checklistSession
  const questionSend = sendFor(checklist.accepted.deliveryKey)
  const correlatedEarly = storedQuestionMessage(checklist.accepted.deliveryKey)
  check(checklist.text === questionText, `question reply ${checklist.text.slice(0, 300)}`)
  check(sessionHas(checklist.sessionId, 'ask_user_question') && sessionHas(checklist.sessionId, questionText),
    'checklist session has no structured question')
  check(snapshotFor(checklist.sessionId) === 'v1', `checklist pin ${snapshotFor(checklist.sessionId)}`)
  check(taskCount() === 1, `checklist tasks ${taskCount()}`)
  const questionAttempts = checklist.row.correlationAttempts
  const questionMessages = countEvents(checklist.sessionId, 'assistant/message')
  const callsAfterQuestion = providerCalls()
  check(checklist.row.status === 'completed' && checklist.row.outboxStatus === 'sent' && questionAttempts >= 1
    && correlatedEarly === '' && questionSend !== undefined && questionMessages === 1
    && !sessionHas(checklist.sessionId, 'process-read='),
  `question turn ${checklist.row.status} ${checklist.row.outboxStatus} attempts ${questionAttempts} assistants ${questionMessages} calls ${callsAfterQuestion - callsBeforeChecklist}`)
  check(taskState(checklist.sessionId) === 'waiting', `task while asking ${taskState(checklist.sessionId)}`)
  await restart()
  const duringRestart = opened.ingress.getDelivery(checklist.accepted.deliveryKey)
  check(duringRestart?.status === 'completed' && duringRestart.outboxStatus === 'sent'
    && duringRestart.outboxMessageId === questionSend?.messageId
    && sends.filter(send => send.key === checklist.accepted.deliveryKey).length === 1
    && taskState(checklist.sessionId) === 'waiting',
  `connection restart ${duringRestart?.status} ${duringRestart?.outboxStatus} ${duringRestart?.outboxMessageId}`)
  rmSync(join(state, 'hold-connection'), { force: true })
  rmSync(join(state, 'arm-connection'), { force: true })
  writeFileSync(join(state, 'hold-correlation'), '')
  await opened.service.dispatchPending()
  const settleHeld = opened.ingress.getDelivery(checklist.accepted.deliveryKey)
  check(settleHeld?.outboxStatus === 'sent' && settleHeld.correlationStatus !== 'confirmed'
    && settleHeld.outboxMessageId === questionSend?.messageId
    && sends.filter(send => send.key === checklist.accepted.deliveryKey).length === 1,
  `settle failure ${settleHeld?.outboxStatus} ${settleHeld?.correlationStatus}`)
  rmSync(join(state, 'hold-correlation'), { force: true })
  await opened.service.dispatchPending()
  let questionMessageId = ''
  for (let attempt = 0; attempt < 20; attempt += 1) {
    questionMessageId = storedQuestionMessage(checklist.accepted.deliveryKey)
    if (questionMessageId !== '') break
    await delay(50)
  }
  observed.connectionRetained = questionMessageId === questionSend?.messageId
    && sends.filter(send => send.key === checklist.accepted.deliveryKey).length === 1
    && opened.ingress.getDelivery(checklist.accepted.deliveryKey)?.outboxStatus === 'sent'
    && opened.ingress.getDelivery(checklist.accepted.deliveryKey)?.status === 'completed'
  check(observed.connectionRetained, `connection retry ${questionMessageId} sends ${sends.filter(send => send.key === checklist.accepted.deliveryKey).length}`)
  observed.correlationRetained = observed.connectionRetained
  observed.checklistCited = observed.correlationRetained && checklist.text === questionText
  const callsBeforeWaitingStatus = providerCalls()
  const waitingStatus = await accept('现在什么进度', { eventId: 'evt-status-waiting' })
  const waitingQuiet = providerCalls() === callsBeforeWaitingStatus
  check(waitingStatus.text.includes('等待答复') && waitingStatus.text.includes(checklistTitle)
    && !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(waitingStatus.text),
  `waiting status ${waitingStatus.text.slice(0, 300)}`)
  check(waitingQuiet && taskState(checklist.sessionId) === 'waiting', `waiting status called the model or left waiting ${taskState(checklist.sessionId)}`)

  await restart()
  check(taskState(checklist.sessionId) === 'waiting', `task after restart ${taskState(checklist.sessionId)}`)
  observed.waitingHeld = taskState(checklist.sessionId) === 'waiting' && providerCalls() === callsAfterQuestion
  const answered = await turn('截止日期是4月30日', { eventId: 'evt-answer' })
  observed.answerAfterRestart = answered.sessionId === checklist.sessionId
    && answered.text.includes('截止日期是4月30日') && answered.text.includes('还缺预算说明')
    && snapshotFor(answered.sessionId) === 'v1'
    && sends.filter(send => send.key === answered.accepted.deliveryKey).length === 1
    && countText(answered.sessionId, '截止日期是4月30日') === 1
  check(observed.answerAfterRestart, `free-text answer ${answered.sessionId} ${answered.text.slice(0, 400)}`)
  check(taskCount() === 1, 'free-text answer reserved another task')
  check(taskState(checklist.sessionId) === 'completed', `answered task ${taskState(checklist.sessionId)}`)
  const replay = await accept('截止日期是4月30日', { eventId: 'evt-answer' })
  observed.answerReplayIgnored = replay.row.status === 'completed'
    && countText(checklist.sessionId, '截止日期是4月30日') === 1
    && sends.filter(send => send.key === replay.accepted.deliveryKey).length === 1
  check(observed.answerReplayIgnored, `answer replay messages ${countText(checklist.sessionId, '截止日期是4月30日')}`)
  const stale = await accept('旧问题不要重开', { eventId: 'evt-stale-question', parentId: questionMessageId })
  observed.staleQuoteRejected = stale.row.status === 'failed'
    && !sends.some(send => send.key === stale.accepted.deliveryKey)
    && countText(checklist.sessionId, '旧问题不要重开') === 0
    && taskCount() === 1
  check(observed.staleQuoteRejected, `stale quote ${stale.row.status} ${stale.row.outboxError ?? ''}`)

  const resultMessageId = sendFor(answered.accepted.deliveryKey)?.messageId ?? ''
  const continued = await turn('继续补充材料', { eventId: 'evt-quoted-result', parentId: resultMessageId })
  observed.quotedContinued = continued.sessionId === checklist.sessionId && taskCount() === 1
    && sends.filter(send => send.key === continued.accepted.deliveryKey).length === 1
  check(observed.quotedContinued, `quoted result ${continued.sessionId} tasks ${taskCount()}`)

  const unbound = await accept('好的，先这样', { eventId: 'evt-unbound', parentId: 'om_not_a_message' })
  observed.unboundConversation = unbound.row.status === 'completed' && unbound.row.sessionId === conversation && taskCount() === 1
  check(observed.unboundConversation, `unbound quote ${unbound.row.status} ${unbound.row.sessionId} tasks ${taskCount()}`)

  const callsBeforeRecall = providerCalls()
  const recall = await turn('上次的截止日期是哪天', { eventId: 'evt-recall' })
  observed.recallSource = checklist.sessionId
  const recallQuiet = providerCalls() === callsBeforeRecall
  observed.recallIsolated = recall.text.includes('截止日期是4月30日') && !recall.text.includes('还缺预算说明')
    && recall.text.includes(`来源是「${checklistTitle}」`)
    && !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(recall.text)
    && !recall.text.includes('route:') && !recall.text.includes('recall-source:')
    && retained.every(item => !recall.text.includes(item.id) && !recall.text.includes(item.marker))
    && sessionHas(conversation, `recall-source:${checklist.sessionId}`)
  check(observed.recallIsolated, `recall text ${recall.text.slice(0, 700)}`)
  check(recall.sessionId === conversation, `recall session ${recall.sessionId}`)
  check(recallQuiet, 'recall called the model')
  const callsBeforeOrdinary = providerCalls()
  const ordinary = await turn('还记得预算说明', { eventId: 'evt-ordinary-recall' })
  const ordinaryQuiet = providerCalls() === callsBeforeOrdinary
  observed.ordinaryRecall = ordinary.text.includes('预算说明') && ordinary.text.includes('还缺预算说明')
    && ordinary.text.includes(`来源是「${checklistTitle}」`)
    && !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(ordinary.text)
    && !ordinary.text.includes('route:')
    && retained.every(item => !ordinary.text.includes(item.id) && !ordinary.text.includes(item.marker))
  check(observed.ordinaryRecall, `ordinary recall ${ordinary.text.slice(0, 500)}`)
  check(ordinaryQuiet, 'ordinary recall called the model')
  const callsBeforeToken = providerCalls()
  const tokenRecall = await turn('还记得青禾备查口令', { eventId: 'evt-token-recall' })
  const tokenQuiet = providerCalls() === callsBeforeToken
  const audienceLog = sessionText(conversation)
  observed.foreignDiscoverable = await foreignSessionsAreScoped()
    && tokenRecall.text.includes('青禾备查口令') && tokenRecall.text.includes('授权备查')
    && tokenRecall.text.includes('来源是「授权的备查记录」')
    && excludedRetained.every(item => !tokenRecall.text.includes(item.marker) && !audienceLog.includes(`recall-audience:${item.id}`))
    && audienceLog.includes(`recall-audience:${authorizedRetained.id}`)
    && tokenQuiet
  check(observed.foreignDiscoverable, `retained recall ${tokenRecall.text.slice(0, 500)}`)
  check(observed.foreignDiscoverable, 'foreign sessions were not retrievable on their own path')

  const second = await turn('帮我看看预算表还缺什么', { eventId: 'evt-budget' })
  check(second.sessionId !== checklist.sessionId, 'second checklist reused the first session')
  check(second.text === questionText, `second question ${second.text.slice(0, 200)}`)
  observed.answerRetry = await recoverAnswer('预算是10万元', second.sessionId ?? '')
  check(observed.answerRetry.sameRequest, `answer request changed ${observed.answerRequestId}`)
  check(observed.answerRetry.resumeMessages === 1, `resume messages ${observed.answerRetry.resumeMessages}`)
  check(observed.answerRetry.sends === 1, `answer sends ${observed.answerRetry.sends}`)
  check(observed.answerRetry.snapshot === 'v1', `recovered pin ${observed.answerRetry.snapshot}`)

  const twinA = await turn('帮我看看合同还缺什么', { eventId: 'evt-twin-a' })
  const twinB = await turn('帮我看看附件还缺什么', { eventId: 'evt-twin-b' })
  const twinQuestions = readRows('u_im_dm_clarification_questions').filter(row => row.callId === 'call_s2_question' && row.state === 'pending')
  check(twinA.sessionId !== twinB.sessionId && taskState(twinA.sessionId) === 'waiting' && taskState(twinB.sessionId) === 'waiting'
    && countEvents(twinA.sessionId, 'assistant/message') === 1 && countEvents(twinB.sessionId, 'assistant/message') === 1
    && twinQuestions.filter(row => row.sessionId === twinA.sessionId || row.sessionId === twinB.sessionId).length === 2,
  `twin questions ${twinQuestions.length} ${taskState(twinA.sessionId)} ${taskState(twinB.sessionId)}`)
  const plainTwin = await accept('合同金额是5万元', { eventId: 'evt-twin-plain' })
  check(plainTwin.row.status === 'failed' && taskState(twinA.sessionId) === 'waiting' && taskState(twinB.sessionId) === 'waiting',
    `plain twin ${plainTwin.row.status} ${taskState(twinA.sessionId)} ${taskState(twinB.sessionId)}`)
  const twinAMessage = sendFor(twinA.accepted.deliveryKey)?.messageId ?? ''
  const answeredTwin = await turn('合同金额是5万元', { eventId: 'evt-twin-a-answer', parentId: twinAMessage })
  check(answeredTwin.sessionId === twinA.sessionId && taskState(twinA.sessionId) === 'completed' && taskState(twinB.sessionId) === 'waiting',
    `twin answer ${answeredTwin.sessionId} ${taskState(twinB.sessionId)}`)
  const staleTwin = await accept('不要恢复附件', { eventId: 'evt-twin-stale', parentId: twinAMessage })
  check(staleTwin.row.status === 'failed' && taskState(twinB.sessionId) === 'waiting' && countText(twinB.sessionId, '不要恢复附件') === 0,
    `stale twin ${staleTwin.row.status} ${taskState(twinB.sessionId)}`)
  const twinBMessage = sendFor(twinB.accepted.deliveryKey)?.messageId ?? ''
  const answeredOther = await turn('附件是扫描件', { eventId: 'evt-twin-b-answer', parentId: twinBMessage })
  check(answeredOther.sessionId === twinB.sessionId && taskState(twinB.sessionId) === 'completed',
    `other twin ${answeredOther.sessionId} ${taskState(twinB.sessionId)}`)

  const beforeAmbiguous = taskCount()
  const callsBeforeAmbiguous = providerCalls()
  const ambiguous = await turn('接着做', { eventId: 'evt-ambiguous' })
  const ambiguousQuiet = providerCalls() === callsBeforeAmbiguous
  const afterAmbiguous = taskCount()
  observed.ambiguousCreatedTask = afterAmbiguous !== beforeAmbiguous || ambiguous.sessionId !== conversation
  check(ambiguous.text.includes('帮我看看青禾申报还缺什么') && ambiguous.text.includes('帮我看看预算表还缺什么'),
    `ambiguous text ${ambiguous.text.slice(0, 700)}`)
  check(!ambiguous.text.includes('clarify-id:'), 'task picker used a text marker')
  check(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(ambiguous.text), `picker text ${ambiguous.text.slice(0, 300)}`)
  check(ambiguousQuiet, 'task picker called the model')
  check(!observed.ambiguousCreatedTask, `ambiguous created a task or session ${ambiguous.sessionId}`)
  observed.hostQuiet = statusQuiet && waitingQuiet && recallQuiet && ordinaryQuiet && ambiguousQuiet && missQuiet && tokenQuiet
  const plain = await accept('好的', { eventId: 'evt-plain' })
  check(plain.row.status === 'failed' && plain.row.sessionId === null, `plain reply ${plain.row.status} ${plain.row.sessionId}`)
  check(!sends.some(send => send.key === plain.accepted.deliveryKey), 'ambiguous reply resumed a turn')
  check(taskCount() === afterAmbiguous, 'plain reply reserved a task')

  if (!opened) throw new Error('ingress closed')
  const revoked = await opened.routeCommand(ambiguous.accepted.deliveryKey, 'revoke')
  check(revoked.status === 'completed', `revoke ${revoked.status} ${revoked.detail ?? ''}`)
  const deniedRecall = await accept('上次的截止日期是哪天', { eventId: 'evt-recall-revoked' })
  observed.revokedRecallSent = sends.some(send => send.key === deniedRecall.accepted.deliveryKey)
  check(deniedRecall.row.status === 'failed' && !observed.revokedRecallSent, `revoked recall ${deniedRecall.row.status}`)
  check(!(deniedRecall.row.outboxReplyText ?? '').includes('4月30日'), 'revoked recall cited a deadline')
} catch (error) {
  failures.push(error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  if (runtime) await stopRuntime(runtime)
  if (opened) await opened.close()
}

const report = { type: 's3', ok: failures.length === 0, failures, ...observed }
console.log(JSON.stringify(report))
process.exitCode = report.ok ? 0 : 1

async function prepareTree() {
  for (const path of [state, source, publish, '/var/dsh-home', '/var/dsh-home/storages', '/var/dsh-home/sessions']) {
    mkdirSync(path, { recursive: true })
    await chmod(path, 0o700)
  }
  await writeFile(join(source, 'guidelines.md'), 'guidelines v1\n', { mode: 0o644 })
  await seedForeignSessions()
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

async function restart() {
  if (!runtime || !opened) throw new Error('runtime is not running')
  await stopRuntime(runtime)
  if (!retainedSeeded) {
    await seedRuntimeAssociations()
    retainedSeeded = true
  }
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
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
  const bindingKey = im.encodeOperatorBindingKey('feishu', appId, tenantId, chatId, boundUser)
  await ingress.putBinding({
    bindingKey, operatorId: 'operator-feishu-a', targetTenantId: tenantId, provider: 'feishu',
    appId, tenantId, chatId, senderId: boundUser, senderFamily: 'user_id', authorizedAt: now, revokedAt: null,
  })
  let client
  const service = new im.IngressService({
    maxStoredDeliveries: 1000, maxPendingAdmissions: 100, maxPromptBytes: 65536, maxReplyBytes: 65536,
    maxEventAgeMs: 300000, maxFutureSkewMs: 60000, maxOutboxAttempts: 3,
  }, ingress, {
    async getClient() {
      if (existsSync(join(state, 'hold-connection'))) throw new Error('runtime connection unavailable')
      if (!client) throw new Error('Ingress client is not connected')
      return client
    },
  }, {
    async sendReply(record) {
      const messageId = `om_${sends.length + 1}`
      sends.push({ key: record.deliveryKey, prompt: record.prompt, text: record.outboxReplyText ?? '', messageId })
      if (existsSync(join(state, 'arm-connection'))) writeFileSync(join(state, 'hold-connection'), '')
      return { messageId }
    },
  })
  return {
    ingress, service,
    async connect() {
      client = new im.TenantIpcClient(socketPath, 's3-ingress', tenantId)
      await client.connect()
      const original = client.settleResult.bind(client)
      client.settleResult = async (params) => {
        if (existsSync(join(state, 'hold-correlation'))) throw new Error('correlation held')
        return original(params)
      }
    },
    /**
     * @param {string} deliveryKey
     * @param {'revoke'} command
     */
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
 * @param {{ eventId?: string, parentId?: string }} [options]
 */
function event(text, options = {}) {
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
      sender: { sender_type: 'user', sender_id: { open_id: boundOpen, user_id: boundUser, union_id: boundUnion } },
      message: {
        message_id: `om_${randomUUID()}`,
        chat_id: chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
        ...(options.parentId ? { parent_id: options.parentId } : {}),
      },
    },
  }
}

/**
 * @param {string} text
 * @param {{ eventId?: string, parentId?: string }} [options]
 */
async function accept(text, options = {}) {
  if (!opened) throw new Error('ingress is not open')
  const message = im.normalizeFeishuMessage(event(text, options))
  const accepted = await opened.service.handleIncomingMessage(message)
  const settled = await settle(accepted.deliveryKey)
  return { accepted, row: settled.row, text: settled.row.outboxReplyText ?? '' }
}

/**
 * @param {string} text
 * @param {{ eventId?: string, parentId?: string }} [options]
 */
async function turn(text, options = {}) {
  const result = await accept(text, options)
  if (result.row.status !== 'completed' || result.row.sessionId === null) {
    throw new Error(`turn ${options.eventId ?? ''} ${result.row.status} ${result.row.outboxError ?? ''} ${result.text.slice(0, 400)}\n${tail(join(state, 'runtime.log'))}`)
  }
  const taskId = /Task ([0-9a-f-]{36})/.exec(result.text)?.[1] ?? ''
  return { ...result, sessionId: result.row.sessionId, taskId }
}

/**
 * @param {string} deliveryKey
 */
async function settle(deliveryKey) {
  if (!opened) throw new Error('ingress is not open')
  const deadline = Date.now() + 90_000
  let last = 'unseen'
  while (Date.now() < deadline) {
    try { await opened.service.dispatchPending() } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    const row = opened.ingress.getDelivery(deliveryKey)
    if (row && row.status !== 'received' && row.status !== 'in_flight') return { row }
    await delay(100)
  }
  throw new Error(`delivery ${deliveryKey} did not settle (${last})\n${tail(join(state, 'runtime.log'))}`)
}

/**
 * @param {string} text
 * @param {string} sessionId
 */
async function recoverAnswer(text, sessionId) {
  if (!opened) throw new Error('ingress is not open')
  const holdFile = join(state, 'hold-answer')
  const armedFile = join(state, 'answer-armed')
  rmSync(armedFile, { force: true })
  writeFileSync(holdFile, '')
  const message = im.normalizeFeishuMessage(event(text, { eventId: 'evt-answer-hold' }))
  const accepted = await opened.service.handleIncomingMessage(message)
  const pending = opened.service.dispatchPending().then(() => undefined, error => error)
  const deadline = Date.now() + 30_000
  while (!existsSync(armedFile)) {
    if (Date.now() > deadline) throw new Error(`answer was not held\n${tail(join(state, 'runtime.log'))}`)
    await delay(20)
  }
  const requestId = readFileSync(armedFile, 'utf8').trim()
  observed.answerRequestId = requestId || observed.answerRequestId
  const storedRequest = opened.ingress.getDelivery(accepted.deliveryKey)?.requestId ?? ''
  if (!runtime) throw new Error('runtime is not running')
  await stopRuntime(runtime)
  rmSync(holdFile, { force: true })
  await pending
  runtime = startRuntime()
  await waitReady()
  opened.reset()
  await opened.connect()
  const settled = await settle(accepted.deliveryKey)
  const resumeMessages = countText(sessionId, text)
  const sendCount = sends.filter(send => send.key === accepted.deliveryKey).length
  const stored = questionByAnswer(accepted.deliveryKey)
  const sameRequest = requestId !== '' && requestId === storedRequest && stored?.nextRequestId === storedRequest
  check(settled.row.sessionId === sessionId, `recovered answer session ${settled.row.sessionId}`)
  check(settled.row.status === 'completed', `recovered answer ${settled.row.status} ${settled.row.outboxError ?? ''}`)
  return { sameRequest, resumeMessages, sends: sendCount, snapshot: snapshotFor(sessionId) }
}

function taskCount() {
  return readRows('u_im_tenant_task_tasks').filter(row => !retainedIds.has(row.sessionId)).length
}

/**
 * @param {string | null} sessionId
 */
function taskState(sessionId) {
  if (sessionId === null) return ''
  const row = readRows('u_im_tenant_task_tasks').find(item => item.sessionId === sessionId)
  return typeof row?.state === 'string' ? row.state : ''
}

function providerCalls() {
  try {
    return readFileSync(join(state, 'provider-calls'), 'utf8').split('\n').filter(line => line !== '').length
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return 0
    throw error
  }
}

async function seedForeignSessions() {
  const { Context } = await import(`${root}/@deepseek-ai/cordis/lib/index.js`)
  const { Session, SessionId, SESSION_FORMAT_VERSION } = await import(`${root}/@deepseek-ai/dsh-session/lib/index.js`)
  const { createUserMessage, createAssistantMessage } = await import(`${root}/@deepseek-ai/dsh-llm/lib/index.js`)
  const persistenceModule = await import(`${root}/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js`)
  const ctx = new Context()
  await ctx.plugin(persistenceModule.default, { root: '/var/dsh-home/sessions', compression: 'none' })
  for (const item of retained) {
    const id = SessionId(item.id)
    const answer = `${sharedExchange}青禾备查口令。${item.marker}`
    const session = Session.create(id, undefined, {
      version: SESSION_FORMAT_VERSION, id, createdAt: 1_700_000_000_000, cwd: '/var/dsh-s2', isSeeded: false,
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: checklistTitle }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: answer }],
        source: { kind: 'model', provider: 's2-fixture', model: 's2-fixture' },
      }),
      stream: [
        { type: 'chunk', time: 3, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'text-chunks', time0: 3, index: 0, dt: [], texts: [answer] },
        { type: 'chunk', time: 4, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: answer } } },
        { type: 'chunk', time: 4, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const handle = await ctx.sessionPersistence.create(session.header)
    try {
      await handle.append(session.snapshotEvents())
    } finally {
      await handle.close()
    }
  }
  retainedSessions = {
    async read(sessionId) {
      const handle = await ctx.sessionPersistence.open(SessionId(sessionId), 'read')
      try {
        return (await handle.read(0, 21)).events
      } finally {
        await handle.close()
      }
    },
  }
}

/**
 * @param {string} deliveryKey
 */
function storedQuestionMessage(deliveryKey) {
  for (const row of readRows('u_im_dm_clarification_questions')) {
    if (row.questionDeliveryKey === deliveryKey && typeof row.questionMessageId === 'string') return row.questionMessageId
  }
  return ''
}

/**
 * @param {string} table
 */
function readRows(table) {
  const db = new DatabaseSync(join(state, 'tenant-runtime.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare(`SELECT value FROM ${table}`).all()
    return rows.flatMap(row => {
      const value = typeof row === 'object' && row !== null && 'value' in row ? row.value : undefined
      if (value === undefined) return []
      return [JSON.parse(String(value))]
    })
  } finally {
    db.close()
  }
}

/**
 * @param {string} sessionId
 * @param {string} text
 */
/**
 * @param {string | null} sessionId
 * @param {string} type
 */
function countEvents(sessionId, type) {
  if (sessionId === null) return 0
  const files = []
  collect('/var/dsh-home/sessions', files)
  let count = 0
  for (const file of files) {
    if (!file.includes(sessionId) || !file.endsWith('.jsonl')) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.includes(`"type":"${type}"`)) count += 1
    }
  }
  return count
}

function countText(sessionId, text) {
  const files = []
  collect('/var/dsh-home/sessions', files)
  let count = 0
  for (const file of files) {
    if (!file.includes(sessionId) || !file.endsWith('.jsonl')) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.includes('"user/message"') && line.includes(text)) count += 1
    }
  }
  return count
}

/**
 * @param {string} sessionId
 * @param {string} text
 */
function sessionHas(sessionId, text) {
  const files = []
  collect('/var/dsh-home/sessions', files)
  return files.some(file => file.includes(sessionId) && file.endsWith('.jsonl') && readFileSync(file, 'utf8').includes(text))
}

/**
 * @param {string | null} sessionId
 */
function snapshotFor(sessionId) {
  if (sessionId === null) return ''
  const row = readRows('u_im_tenant_task_tasks').find(item => item.sessionId === sessionId)
  return typeof row?.snapshotVersion === 'string' ? row.snapshotVersion : ''
}

/**
 * @param {string} deliveryKey
 */
function questionByAnswer(deliveryKey) {
  return readRows('u_im_dm_clarification_questions').find(row => row.answerDeliveryKey === deliveryKey)
}

async function seedRuntimeAssociations() {
  const ctx = new Context()
  await ctx.plugin(storageModule.default)
  const sqlite = new SqliteStorageBackend({ path: join(state, 'tenant-runtime.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('sqlite', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
  const tasks = await facility.open(im.taskDomainSpec)
  const conversations = await facility.open(im.tenantConversationDomainSpec)
  const taskTable = tasks.table('tasks')
  const conversationTable = conversations.table('conversations')
  const now = '2020-01-01T00:00:00.000Z'
  for (const item of retained) {
    const person = im.personKey({ provider: 'feishu', appId, tenantId, family: 'user_id', value: item.person })
    const deliveryKey = im.encodeIngressDeliveryKey({
      provider: 'feishu', appId, tenantId, chatId: item.audience, senderId: item.person, eventId: `seed-${item.taskId}`,
      senderFamily: 'user_id', chatType: item.audience === 'oc_group' ? 'group' : 'p2p',
    })
    await mkdir(join(publish, 'seed', item.id), { recursive: true })
    await taskTable.put(deliveryKey, {
      deliveryKey, taskId: item.taskId, sessionId: item.id, assistantId: item.assistant, personKey: person,
      projectCode: 'project-a', audienceChatId: item.audience, snapshotVersion: 'v1',
      snapshotPath: publish, draftPath: join(publish, 'seed', item.id), prompt: item.title, requestId: item.taskId,
      state: 'completed', sendStatus: 'none', sendReason: null, deliverySends: {}, linkedDeliveryKeys: [],
      recallAccess: item.access, createdAt: now, updatedAt: now,
    })
    const conversationKey = `task:${item.taskId}`
    await conversationTable.put(conversationKey, {
      conversationKey, sessionId: item.id, operatorId: 'operator-feishu-a', createdAt: now, updatedAt: now,
    })
  }
  await tasks.close()
  await conversations.close()
  await sqlite.close()
  await ctx.fiber.dispose()
}

async function foreignSessionsAreScoped() {
  if (!retainedSessions) return false
  const rows = readRows('u_im_tenant_task_tasks')
  for (const item of retained) {
    const row = rows.find(entry => entry.sessionId === item.id)
    const person = im.personKey({ provider: 'feishu', appId, tenantId, family: 'user_id', value: item.person })
    if (!row || row.personKey !== person || row.assistantId !== item.assistant || row.audienceChatId !== item.audience
      || row.recallAccess !== item.access || row.taskId !== item.taskId) return false
    const events = await retainedSessions.read(item.id)
    const lines = im.linesFromEvents(events)
    if (!lines.some(line => line.includes('青禾备查口令') && line.includes(item.marker))) return false
    if (lines.some(line => line.startsWith(checklistTitle) || line.includes('青禾备查口令') && line.includes('route:'))) return false
  }
  return true
}

/**
 * @param {string | null} sessionId
 */
function sessionText(sessionId) {
  if (sessionId === null) return ''
  const files = []
  collect('/var/dsh-home/sessions', files)
  return files.filter(file => file.includes(sessionId) && file.endsWith('.jsonl')).map(file => readFileSync(file, 'utf8')).join('\n')
}

/**
 * @param {string} dir
 * @param {string[]} files
 */
function collect(dir, files) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collect(path, files)
    else files.push(path)
  }
}

/**
 * @param {string} deliveryKey
 */
function sendFor(deliveryKey) {
  return sends.find(send => send.key === deliveryKey)
}

/**
 * @param {boolean} condition
 * @param {string} message
 */
function check(condition, message) {
  if (!condition) failures.push(message)
}

/**
 * @param {string} path
 */
function tail(path) {
  try { return readFileSync(path, 'utf8').slice(-4000) } catch { return '' }
}

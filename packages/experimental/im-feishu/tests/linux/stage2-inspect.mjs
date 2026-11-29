/** Read-only Stage 2 inspector for ingress deliveries, runtime receipts, standing-team tasks, and LLM trace. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function readTable(dbPath, table) {
  if (!existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
    if (!exists) return []
    return db.prepare(`SELECT value FROM ${table}`).all().map(row => JSON.parse(row.value))
  } finally {
    db.close()
  }
}

function readLatestSessionTail(dir) {
  if (!existsSync(dir)) return null
  const files = readdirSync(dir)
    .filter(name => name.endsWith('.jsonl'))
    .map(name => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (files.length === 0) return null
  const latest = files[0].name
  const lines = readFileSync(join(dir, latest), 'utf8').trim().split('\n').filter(Boolean)
  return { file: latest, tail: lines.slice(-10) }
}

const ingressDb = '/srv/ingress/state/ingress.sqlite'
const runtimeDb = '/srv/a/state/tenant-runtime.sqlite'
const llmLogPath = '/srv/a/state/stage2-llm.ndjson'

const deliveries = readTable(ingressDb, 'u_im_ingress_deliveries').map(d => ({
  deliveryKey: d.deliveryKey,
  status: d.status,
  requestId: d.requestId,
  sessionId: d.sessionId ?? null,
  outboxStatus: d.outboxStatus,
  outboxMessageId: d.outboxMessageId ?? null,
}))

const receipts = readTable(runtimeDb, 'u_im_tenant_receipt_receipts').map(r => ({
  deliveryKey: r.deliveryKey,
  status: r.status,
  requestId: r.requestId,
  sessionId: r.sessionId,
}))

const teamTasks = readTable(runtimeDb, 'u_im_team_execution_tasks').map(t => ({
  taskId: t.taskId,
  deliveryKey: t.deliveryKey,
  audience: t.audience,
  audienceChatId: t.audienceChatId,
  snapshotVersion: t.snapshotVersion,
  leadSessionId: t.leadSessionId,
  seatSessions: t.seatSessions,
  provisionStep: t.provisionStep,
  queue: t.queue,
  state: t.state,
  sendStatus: t.sendStatus,
  sendReason: t.sendReason,
  resultText: t.resultText,
  linkedDeliveryKeys: t.linkedDeliveryKeys ?? [],
}))

const llmEvents = existsSync(llmLogPath)
  ? readFileSync(llmLogPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  : []

function collectJsonlFiles(roots) {
  const found = []
  for (const dir of roots) {
    if (!existsSync(dir)) continue
    const stack = [dir]
    while (stack.length > 0) {
      const current = stack.pop()
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) stack.push(full)
        else if (entry.name.endsWith('.jsonl')) found.push(full)
      }
    }
  }
  return found
}

function summarizeLeadSessions(roots, tasks) {
  const wanted = new Set(tasks.map(task => task.leadSessionId))
  const summaries = {}
  if (wanted.size === 0) return summaries
  for (const file of collectJsonlFiles(roots)) {
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    if (lines.length === 0) continue
    let header
    try { header = JSON.parse(lines[0]) } catch { continue }
    const sessionId = header?.type === 'session' && typeof header.id === 'string' ? header.id : null
    if (!sessionId || !wanted.has(sessionId)) continue
    const events = lines.slice(1).map(line => JSON.parse(line))
    const userMessages = events
      .filter(event => event.type === 'user/message')
      .map(event => ({
        sourceKind: event.data?.source?.kind ?? null,
        text: (event.data?.content ?? [])
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('\n')
          .slice(0, 4000),
      }))
    const toolStarts = events
      .filter(event => event.type === 'tool/call')
      .map(event => event.data?.name ?? null)
      .filter(Boolean)
    summaries[sessionId] = { userMessages, toolStarts }
  }
  return summaries
}

const latestSession = readLatestSessionTail('/srv/a/sessions')
const leadSessions = summarizeLeadSessions(['/srv/a/sessions', '/srv/a/home/sessions'], teamTasks)

console.log(JSON.stringify({ deliveries, receipts, teamTasks, llmEvents, latestSession, leadSessions }))

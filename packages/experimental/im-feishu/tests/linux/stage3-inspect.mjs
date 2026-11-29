/** Read-only Stage 3 inspector for ingress deliveries, runtime receipts, standing-team tasks, publications, and LLM trace. */
import { existsSync, readFileSync } from 'node:fs'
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

const ingressDb = '/srv/ingress/state/ingress.sqlite'
const runtimeDb = '/srv/a/state/tenant-runtime.sqlite'
const llmLogPath = '/srv/a/state/stage3-llm.ndjson'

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

const publications = readTable(runtimeDb, 'u_im_stage3_text_publication_publications').map(p => ({
  publicationId: p.publicationId,
  status: p.state,
  sourceTaskId: p.taskId,
  destinationChatId: p.destination?.chatId ?? '',
  approvalPromptStatus: p.approvalChannel?.promptState ?? 'pending',
  approvalPromptMessageId: p.approvalChannel?.openMessageId ?? null,
  approvalPromptIdempotencyKey: p.approvalChannel?.promptIdempotencyKey ?? null,
  deliveryIdempotencyKey: p.idempotencyKey ?? null,
  deliveryMessageId: p.platformMessageId ?? null,
  denialCode: p.denialCode ?? null,
  sendAttempts: p.attempts ?? 0,
  createdAt: p.createdAt ?? 0,
  approvedAt: p.approvedAt ?? null,
  sentAt: p.sentAt ?? null,
  summaryText: p.summaryText,
  summarySha256: p.summarySha256,
}))

const grants = readTable(runtimeDb, 'u_im_tenant_task_grants')

const llmEvents = existsSync(llmLogPath)
  ? readFileSync(llmLogPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  : []

console.log(JSON.stringify({ deliveries, receipts, teamTasks, publications, grants, llmEvents }))

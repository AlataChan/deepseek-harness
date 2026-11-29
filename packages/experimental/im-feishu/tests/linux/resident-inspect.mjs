/** Read disposable resident qualification state. `starttime <pid>` prints the process start tick. */
import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const command = process.argv[2] ?? 'inspect'
if (command === 'starttime') {
  const pid = process.argv[3]
  if (!/^\d+$/.test(pid ?? '')) throw new Error('starttime requires a numeric pid')
  const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const mark = text.lastIndexOf(')')
  if (mark < 0) throw new Error('process stat has no command field')
  const startTime = text.slice(mark + 2).trim().split(/\s+/)[19]
  if (startTime === undefined) throw new Error('process stat has no start time')
  console.log(startTime)
} else {
  const deliveries = []
  try {
    const database = new DatabaseSync('/srv/ingress/state/ingress.sqlite', { readOnly: true })
    try {
      for (const row of database.prepare('SELECT value FROM u_im_ingress_deliveries').all()) {
        const value = JSON.parse(row.value)
        deliveries.push({
          deliveryKey: value.deliveryKey,
          status: value.status,
          requestId: value.requestId,
          sessionId: value.sessionId ?? null,
          outboxStatus: value.outboxStatus,
          outboxMessageId: value.outboxMessageId ?? null,
          outboxError: value.outboxError ?? null,
        })
      }
    } finally { database.close() }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
  const receipts = []
  try {
    const database = new DatabaseSync('/srv/a/state/tenant-runtime.sqlite', { readOnly: true })
    try {
      for (const row of database.prepare('SELECT value FROM u_im_tenant_receipt_receipts').all()) {
        const value = JSON.parse(row.value)
        receipts.push({
          deliveryKey: value.deliveryKey,
          status: value.status,
          requestId: value.requestId,
          sessionId: value.sessionId,
        })
      }
    } finally { database.close() }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (!text.includes('unable to open')) {
      console.error(text)
      process.exitCode = 1
    }
  }
  const sessionFiles = []
  const collect = (directory) => {
    let entries = []
    try { entries = readdirSync(directory, { withFileTypes: true }) }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) collect(path)
      else if (entry.name.endsWith('.v4.jsonl')) sessionFiles.push(path)
    }
  }
  collect('/srv/a/sessions')
  const events = sessionFiles.flatMap(path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  const userEvents = events.filter(event => event?.type === 'user/message' && event?.data?.role === 'user' && event?.data?.source?.kind === 'user')
  const userMessages = userEvents.length
  const userRequestIds = userEvents.map(event => event.data.source.rpcId).filter(id => typeof id === 'string')
  let ready = false
  try { ready = statSync('/srv/a/state/model-ready').isFile() }
  catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
  }
  if (process.exitCode) process.exit(process.exitCode)
  console.log(JSON.stringify({ deliveries, receipts, userMessages, userRequestIds, sessionFiles: sessionFiles.length, ready }))
}

/** Edit disposable ingress rows. Prints binding fields or a one-word result, never process environment. */
import { DatabaseSync } from 'node:sqlite'

const database = new DatabaseSync('/srv/ingress/state/ingress.sqlite')
const command = process.argv[2]
try {
  if (command === 'dump') {
    const rows = database.prepare('SELECT value FROM u_im_ingress_operators').all()
    console.log(JSON.stringify(rows.map(row => {
      const value = JSON.parse(row.value)
      return {
        bindingKey: value.bindingKey, operatorId: value.operatorId, targetTenantId: value.targetTenantId,
        revokedAt: value.revokedAt ?? null, ...(value.senderFamily === undefined ? {} : { senderFamily: value.senderFamily }),
      }
    })))
  } else if (command === 'insert') {
    const value = JSON.parse(process.argv[3] ?? '')
    database.prepare('INSERT INTO u_im_ingress_operators (key, value) VALUES (?, ?)').run(value.bindingKey, JSON.stringify(value))
    console.log('inserted')
  } else if (command === 'pending') {
    const eventId = process.argv[3]
    let changed = false
    for (const row of database.prepare('SELECT key, value FROM u_im_ingress_deliveries').all()) {
      const value = JSON.parse(row.value)
      const identity = JSON.parse(value.deliveryKey)
      if (!Array.isArray(identity) || identity[5] !== eventId || value.status !== 'completed') continue
      value.outboxStatus = 'pending'
      database.prepare('UPDATE u_im_ingress_deliveries SET value = ? WHERE key = ?').run(JSON.stringify(value), row.key)
      changed = true
    }
    console.log(changed ? 'pending' : 'missing')
  } else {
    throw new Error('seed command must be dump, insert, or pending')
  }
} finally { database.close() }

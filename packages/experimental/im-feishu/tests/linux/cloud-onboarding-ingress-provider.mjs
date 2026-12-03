/**
 * Keyless Linux qualification fixture plugin for `im-ingress`.
 *
 * Supplies deterministic synthetic Feishu HTTP/WS I/O via `ctx.imIngressExternalFixture`
 * without overriding any shipped `im-ingress` config, Unix sockets, or route IPC policies:
 * - Logs every outbound Feishu message (recipient chatId, text, uuid, outcome) to JSONL.
 * - Returns HTTP 504 (triggering `FeishuAmbiguousTimeoutError` -> `uncertain`) for chat IDs
 *   listed in `DSH_QUAL_AMBIGUOUS_CHAT_IDS`.
 * - Exposes a private Unix socket (`/var/lib/dsh-im/ingress/inject-event.sock`) for injecting
 *   synthetic inbound Feishu `im.message.receive_v1` events (group binding, private DM, group mention).
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'

export const name = 'cloud-onboarding-ingress-fixture'

/**
 * Mount synthetic Feishu transport hooks for keyless cross-UID Linux systemd qualification.
 * @param {any} ctx - Cordis plugin context.
 */
export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, `Tool-free ingress mounted ${service}`)
  }

  const logPath = process.env.DSH_QUAL_DM_LOG_PATH || '/var/lib/dsh-im/ingress/feishu-dm-log.jsonl'
  const injectSocketPath = process.env.DSH_QUAL_INJECT_SOCKET || '/var/lib/dsh-im/ingress/inject-event.sock'
  const ambiguousChats = new Set(
    (process.env.DSH_QUAL_AMBIGUOUS_CHAT_IDS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  )
  let seq = 0
  /** @type {Record<string, (data: unknown) => Promise<unknown>>} */
  const handlers = {}

  const fetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(rawUrl)
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-token', expire: 7200 })
    }
    if (url.pathname.startsWith('/open-apis/im/v1/chats/') && url.pathname.endsWith('/members')) {
      return Response.json({
        code: 0,
        msg: 'ok',
        data: {
          has_more: false,
          member_total: 3,
          items: [
            { member_id_type: 'open_id', member_id: process.env.FEISHU_BOT_OPEN_ID || 'ou_qual_bot' },
            { member_id_type: 'open_id', member_id: 'ou_admin_alice' },
            { member_id_type: 'open_id', member_id: 'ou_member_carol' },
          ],
        },
      })
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      seq += 1
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      const chatId = typeof body.receive_id === 'string' ? body.receive_id : ''
      const msgType = typeof body.msg_type === 'string' ? body.msg_type : 'text'
      let text = ''
      try {
        const parsedContent = typeof body.content === 'string' ? JSON.parse(body.content) : {}
        text = typeof parsedContent.text === 'string' ? parsedContent.text : JSON.stringify(parsedContent)
      } catch {
        text = String(body.content ?? '')
      }
      const uuid = typeof body.uuid === 'string' ? body.uuid : null
      const simulatedOutcome = ambiguousChats.has(chatId) ? 'ambiguous_504' : 'sent'
      appendFileSync(logPath, `${JSON.stringify({
        seq,
        at: new Date().toISOString(),
        chatId,
        msgType,
        text,
        uuid,
        simulatedOutcome,
      })}\n`, 'utf8')
      if (simulatedOutcome === 'ambiguous_504') {
        return new Response('simulated upstream gateway timeout', { status: 504 })
      }
      return Response.json({
        code: 0,
        msg: 'ok',
        data: { message_id: `om_qual_${String(seq)}` },
      })
    }
    return Response.json({ code: 0, msg: 'ok', data: {} })
  }

  let server = null
  try {
    if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath)
    server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          nl = buf.indexOf('\n')
          if (!line) continue
          void (async () => {
            try {
              const req = JSON.parse(line)
              const eventType = req.eventType || 'im.message.receive_v1'
              const handler = handlers[eventType]
              if (!handler) {
                socket.write(`${JSON.stringify({ ok: false, error: `No handler for ${eventType}` })}\n`)
                return
              }
              const result = await handler(req.payload)
              socket.write(`${JSON.stringify({ ok: true, result: result ?? null })}\n`)
            } catch (error) {
              socket.write(`${JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              })}\n`)
            }
          })()
        }
      })
    })
    server.listen(injectSocketPath)
  } catch {
    server = null
  }
  ctx.effect(() => () => {
    if (server) server.close()
    try {
      if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath)
    } catch { /* ignore cleanup */ }
  })

  ctx.provide('imIngressExternalFixture', {
    feishu: {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => ({
          register(map) {
            for (const [key, fn] of Object.entries(map || {})) {
              if (typeof fn === 'function') handlers[key] = fn
            }
            return this
          },
          invoke: async (payload) => {
            const eventType = payload?.header?.event_type || 'im.message.receive_v1'
            const handler = handlers[eventType]
            if (!handler) return { code: 0 }
            return handler(payload?.event ?? payload)
          },
        }),
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
      },
    },
  })
}

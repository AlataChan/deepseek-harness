/** Test-only Cordis provider: installed Stage 2 ingress with deterministic Feishu group/DM/membership I/O. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT
if (!artifact) throw new Error('Missing installed qualification artifact')
const installed = path => pathToFileURL(join(artifact, 'node_modules', path)).href
const { apply: mountIngress } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/ingress-plugin.js'))
const { TenantIpcClient } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/index.js'))
const { EventDispatcher } = await import(installed('@larksuiteoapi/node-sdk/lib/index.js'))

export const name = 'stage2-ingress-qualification'
export const inject = ['storage']

/** Mount the real ingress with deterministic Feishu HTTP (messages + chat members) and SDK events. */
export async function apply(ctx, config) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, `Tool-free ingress mounted ${service}`)
  }
  const log = (...values) => process.stderr.write(values.map(String).join(' ') + '\n')
  ctx.logger.exporter({
    export(message) {
      if (message.type !== 'warn' && message.type !== 'error') return
      const describe = (value) => {
        if (value instanceof AggregateError) return `${value.message}: ${value.errors.map(describe).join(' | ')}`
        if (value instanceof Error) return value.cause === undefined ? value.message : `${value.message}: ${describe(value.cause)}`
        return String(value)
      }
      const text = message.args.map(describe).join(' ')
      process.stderr.write(`${text}\n`)
    },
  })
  const dispatcher = new EventDispatcher({ logger: { trace: log, debug: log, info: log, warn: log, error: log } })
  const membersFile = config.membersFile
  const dropSendPath = config.dropSendPath
  let sent = 0
  let memberLookups = 0

  const fetchFn = async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://open.feishu.cn')
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      assert.equal(init.method, 'POST')
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-token', expire: 7200 })
    }
    if (url.pathname.startsWith('/open-apis/im/v1/chats/') && url.pathname.endsWith('/members')) {
      assert.equal(init.method, 'GET')
      memberLookups += 1
      if (typeof membersFile !== 'string' || !existsSync(membersFile)) {
        return Response.json({ code: 500, msg: 'members fixture absent' }, { status: 500 })
      }
      const spec = JSON.parse(readFileSync(membersFile, 'utf8'))
      if (spec.httpStatus && spec.httpStatus !== 200) {
        return Response.json({ code: spec.code ?? 500, msg: spec.msg ?? 'simulated failure' }, { status: spec.httpStatus })
      }
      const pages = Array.isArray(spec.pages) ? spec.pages : [spec]
      const token = url.searchParams.get('page_token')
      const pageIndex = token === null ? 0 : Number(token.replace(/^p/, ''))
      const page = pages[pageIndex]
      if (!page) {
        return Response.json({ code: 0, msg: 'ok', data: { has_more: false, items: [], member_total: 0 } })
      }
      return Response.json({
        code: 0,
        msg: 'ok',
        data: {
          items: page.items ?? [],
          has_more: page.has_more === true,
          ...(page.page_token !== undefined ? { page_token: page.page_token } : {}),
          ...(page.member_total !== undefined ? { member_total: page.member_total } : {}),
        },
      })
    }
    assert.equal(init.method, 'POST')
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    if (typeof dropSendPath === 'string' && existsSync(dropSendPath)) {
      throw new Error('synthetic platform closed before acknowledging the send')
    }
    assert.equal(url.searchParams.get('receive_id_type'), 'chat_id')
    const payload = JSON.parse(init.body)
    assert.equal(payload.msg_type, 'text')
    const text = JSON.parse(payload.content).text
    assert.equal(typeof text, 'string')
    sent++
    const messageId = `synthetic-reply-${sent}`
    process.stdout.write(JSON.stringify({
      type: 'sent', count: sent, chatId: payload.receive_id, text, messageId, memberLookups,
    }) + '\n')
    return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } })
  }

  const ingressConfig = { ...config }
  delete ingressConfig.dropSendPath
  delete ingressConfig.membersFile

  await mountIngress(ctx, ingressConfig, {
    clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({ ...endpoint, ingressId: 'installed-ingress', targetTenantId }),
    feishu: {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => dispatcher,
        createWSClient: () => ({ start: async () => {}, close: () => {}, getConnectionStatus: () => ({ state: 'connected' }) }),
      },
    },
  })

  const lines = createInterface({ input: process.stdin })
  let tail = Promise.resolve()
  lines.on('line', line => {
    tail = tail.then(async () => {
      if (line.trim() === '') return
      const command = JSON.parse(line)
      if (command.type === 'sync-audience') {
        const ingress = ctx.get('imIngress')
        if (ingress && typeof ingress.syncGroupAudience === 'function') await ingress.syncGroupAudience()
        process.stdout.write(JSON.stringify({ type: 'ack', id: command.id, result: { code: 0, msg: 'synced' }, sent, memberLookups }) + '\n')
        return
      }
      assert.equal(command.type, 'deliver')
      assert.equal(typeof command.id, 'string')
      const eventId = typeof command.eventId === 'string' && command.eventId.length > 0 ? command.eventId : `evt-${command.id}`
      const messageId = typeof command.messageId === 'string' && command.messageId.length > 0 ? command.messageId : `om-${command.id}`
      const chatType = command.chatType === 'group' ? 'group' : 'p2p'
      const chatId = typeof command.chatId === 'string' ? command.chatId : (chatType === 'group' ? 'synthetic-group' : 'synthetic-chat')
      const senderId = typeof command.senderId === 'string' ? command.senderId : 'synthetic-user'
      const tenantKey = typeof command.tenantKey === 'string' ? command.tenantKey : 'synthetic-org'
      const inbound = typeof command.text === 'string' ? command.text : 'hello'
      const result = await dispatcher.invoke({
        schema: '2.0',
        header: {
          event_id: eventId,
          event_type: 'im.message.receive_v1',
          create_time: String(Date.now()),
          app_id: 'synthetic-app',
          tenant_key: tenantKey,
        },
        event: {
          sender: {
            sender_type: 'user',
            sender_id: { open_id: senderId },
          },
          message: {
            message_id: messageId,
            chat_id: chatId,
            chat_type: chatType,
            message_type: 'text',
            content: JSON.stringify({ text: inbound }),
            ...(Array.isArray(command.mentions) ? { mentions: command.mentions } : {}),
            ...(typeof command.parentId === 'string' ? { parent_id: command.parentId } : {}),
          },
        },
      })
      process.stdout.write(JSON.stringify({ type: 'ack', id: command.id, result, sent, memberLookups }) + '\n')
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      let id = 'unknown'
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed.id === 'string') id = parsed.id
      } catch (_parseError) {
        // Malformed command line falls back to unknown id.
      }
      process.stdout.write(JSON.stringify({ type: 'ack', id, result: { code: 1, msg: message }, sent, memberLookups }) + '\n')
    })
  })
  ctx.effect(() => async () => { lines.close(); await tail }, 'Stage 2 ingress probe input')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    process.stdout.write(JSON.stringify({ type: 'ready', toolFree: true }) + '\n')
  }), 'Stage 2 ingress probe readiness')
}

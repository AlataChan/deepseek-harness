/** Test-only Cordis provider: installed Stage 3 ingress with deterministic Feishu HTTP/WS/Card 2.0/membership I/O. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT
if (!artifact) throw new Error('Missing installed qualification artifact')
const installed = path => pathToFileURL(join(artifact, 'node_modules', path)).href
const { apply: mountIngress } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/ingress-plugin.js'))
const { TenantIpcClient } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/index.js'))
const { EventDispatcher } = await import(installed('@larksuiteoapi/node-sdk/lib/index.js'))

export const name = 'stage3-ingress-qualification'
export const inject = ['storage']

function readJsonFile(path) {
  if (typeof path !== 'string' || !existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Mount the real ingress with deterministic Feishu HTTP (text + Card 2.0 + uuid + chat members) and SDK events/callbacks. */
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
  const faultFile = config.faultFile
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
      const chatId = decodeURIComponent(
        url.pathname.slice('/open-apis/im/v1/chats/'.length, -'/members'.length),
      )
      const rootSpec = readJsonFile(membersFile)
      if (!rootSpec) {
        return Response.json({ code: 500, msg: 'members fixture absent' }, { status: 500 })
      }
      const spec = rootSpec.byChat && rootSpec.byChat[chatId] ? rootSpec.byChat[chatId] : rootSpec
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
    const chatPath = /^\/open-apis\/im\/v1\/chats\/([^/]+)(\/members\/is_in_chat)?$/.exec(url.pathname)
    if (chatPath) {
      assert.equal(init.method, 'GET')
      const chatId = decodeURIComponent(chatPath[1])
      const rootSpec = readJsonFile(membersFile)
      const spec = rootSpec?.byChat?.[chatId] ?? rootSpec
      if (!spec) return Response.json({ code: 500, msg: 'group fixture absent' }, { status: 500 })
      const data = chatPath[2] ? { is_in_chat: true } : {
        bot_count: spec.botCount ?? '1', external: false, tenant_key: 'synthetic-org',
      }
      return Response.json({ code: 0, msg: 'ok', data })
    }
    assert.equal(init.method, 'POST')
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    assert.equal(url.searchParams.get('receive_id_type'), 'chat_id')
    const payload = JSON.parse(init.body)
    const msgType = payload.msg_type
    assert.ok(msgType === 'text' || msgType === 'interactive', `Unexpected msg_type: ${String(msgType)}`)
    const uuid = typeof payload.uuid === 'string' ? payload.uuid : null

    const fault = readJsonFile(faultFile)
    if (fault && (!fault.chatId || fault.chatId === payload.receive_id) && (!fault.msgType || fault.msgType === msgType)) {
      if (fault.mode === 'http429' && typeof fault.remaining === 'number' && fault.remaining > 0) {
        const nextRemaining = fault.remaining - 1
        if (nextRemaining > 0) writeFileSync(faultFile, JSON.stringify({ ...fault, remaining: nextRemaining }))
        else unlinkSync(faultFile)
        if (fault.afterFaultMembers && typeof membersFile === 'string') {
          writeFileSync(membersFile, JSON.stringify(fault.afterFaultMembers))
        }
        process.stdout.write(JSON.stringify({
          type: 'fault',
          mode: 'http429',
          chatId: payload.receive_id,
          msgType,
          uuid,
          ts: Date.now(),
        }) + '\n')
        return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        })
      }
      if (fault.mode === 'drop') {
        if (fault.once !== false) unlinkSync(faultFile)
        process.stdout.write(JSON.stringify({
          type: 'fault',
          mode: 'drop',
          chatId: payload.receive_id,
          msgType,
          uuid,
          ts: Date.now(),
        }) + '\n')
        throw new Error('synthetic platform closed connection mid-send')
      }
    }

    const parsedContent = JSON.parse(payload.content)
    const text = msgType === 'text' ? parsedContent.text : null
    const card = msgType === 'interactive' ? parsedContent : null
    if (msgType === 'text') assert.equal(typeof text, 'string')
    sent += 1
    const messageId = `synthetic-msg-${sent}`
    process.stdout.write(JSON.stringify({
      type: 'sent',
      count: sent,
      chatId: payload.receive_id,
      msgType,
      text,
      card,
      uuid,
      messageId,
      memberLookups,
      ts: Date.now(),
    }) + '\n')
    return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } })
  }

  const ingressConfig = { ...config }
  delete ingressConfig.faultFile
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
      if (command.type === 'revoke-binding') {
        const ingress = ctx.get('imIngress')
        if (ingress && typeof ingress.revokeBinding === 'function') await ingress.revokeBinding(command.bindingKey)
        process.stdout.write(JSON.stringify({ type: 'ack', id: command.id, result: { code: 0, msg: 'revoked' }, sent, memberLookups }) + '\n')
        return
      }
      if (command.type === 'card') {
        assert.equal(typeof command.id, 'string')
        const eventId = typeof command.eventId === 'string' && command.eventId.length > 0 ? command.eventId : `evt-card-${command.id}`
        const cardResult = await dispatcher.invoke({
          schema: '2.0',
          header: {
            event_id: eventId,
            event_type: 'card.action.trigger',
            create_time: String(Date.now()),
            token: `tok-${command.id}`,
            app_id: command.appId ?? 'synthetic-app',
            tenant_key: command.tenantKey ?? 'synthetic-org',
          },
          event: {
            operator: {
              tenant_key: command.tenantKey ?? 'synthetic-org',
              open_id: command.operatorOpenId,
            },
            token: `cb-${command.id}`,
            action: {
              tag: 'button',
              value: command.actionValue,
            },
            host: 'im_message',
            context: {
              open_message_id: command.openMessageId,
              open_chat_id: command.chatId,
            },
          },
        })
        process.stdout.write(JSON.stringify({
          type: 'ack',
          id: command.id,
          result: { code: 0, msg: 'card_dispatched' },
          cardResult,
          sent,
          memberLookups,
        }) + '\n')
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
  ctx.effect(() => async () => { lines.close(); await tail }, 'Stage 3 ingress probe input')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    process.stdout.write(JSON.stringify({ type: 'ready', toolFree: true }) + '\n')
  }), 'Stage 3 ingress probe readiness')
}

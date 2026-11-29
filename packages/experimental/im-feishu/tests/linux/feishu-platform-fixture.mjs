/**
 * Narrowly scoped keyless external Feishu platform fixture for M1 Linux qualification.
 * Keeps the shipped `im-gateway` package entry, channel config, and real `FeishuTransport`
 * intact; replaces only the external Feishu WSClient and OpenAPI HTTP transport via
 * `ctx.provide('imGatewayExternalFixture', ...)`.
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const name = 'feishu-platform-fixture'
export const inject = []

export async function apply(ctx, config) {
  const artifactRoot = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
  const sdkUrl = pathToFileURL(join(artifactRoot, 'node_modules/@larksuiteoapi/node-sdk/lib/index.js')).href
  const { EventDispatcher } = await import(sdkUrl)

  const log = (...values) => { process.stderr.write(`${values.map(String).join(' ')}\n`) }
  const dispatcher = new EventDispatcher({
    logger: { trace: log, debug: log, info: log, warn: log, error: log },
  })

  let connected = false
  let sent = 0
  let attempt = 0
  let closed = false
  let lines
  let tail = Promise.resolve()

  const emit = (row) => { process.stdout.write(`${JSON.stringify(row)}\n`) }

  const fetchFn = async (input, init) => {
    const url = new URL(input)
    assert.equal(init.method, 'POST')
    assert.equal(url.origin, 'https://open.feishu.cn')
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-token', expire: 7200 })
    }
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    assert.equal(url.searchParams.get('receive_id_type'), 'chat_id')
    const payload = JSON.parse(init.body)
    assert.equal(payload.receive_id, 'synthetic-chat')
    assert.ok(payload.msg_type === 'text' || payload.msg_type === 'interactive', `Unexpected msg_type: ${payload.msg_type}`)
    const isCard = payload.msg_type === 'interactive'
    const text = isCard ? '' : JSON.parse(payload.content).text
    if (!isCard) assert.equal(typeof text, 'string')
    const card = isCard ? JSON.parse(payload.content) : null

    attempt += 1
    const dropped = typeof config.dropSendPath === 'string' && existsSync(config.dropSendPath)
    if (typeof config.sendAttemptsPath === 'string') {
      appendFileSync(config.sendAttemptsPath, `${JSON.stringify({ pid: process.pid, attempt, dropped, isCard, textLength: text.length })}\n`)
    }
    if (dropped) {
      throw new Error('Synthetic Feishu platform closed before acknowledging send')
    }
    sent += 1
    const messageId = isCard ? `synthetic-m2-card-${sent}` : `synthetic-m1-reply-${sent}`
    if (isCard) {
      emit({ type: 'card_sent', count: sent, messageId, card })
    } else if (config.includeMessageId === true) {
      emit({ type: 'sent', count: sent, messageId, text })
    } else {
      emit({ type: 'sent', count: sent, text })
    }
    return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } })
  }

  const clientFactory = {
    createEventDispatcher: () => dispatcher,
    createWSClient: (transportConfig) => {
      if (typeof config.expectedAppId === 'string') {
        assert.equal(transportConfig.appId, config.expectedAppId, 'FeishuTransport did not receive expected FEISHU_APP_ID')
      }
      if (typeof config.expectedAppSecret === 'string') {
        assert.equal(transportConfig.appSecret, config.expectedAppSecret, 'FeishuTransport did not receive expected FEISHU_APP_SECRET')
      }
      return {
        async start() {
          if (typeof config.failStartPath === 'string' && existsSync(config.failStartPath)) {
            throw new Error('Synthetic Feishu WS startup refused')
          }
          connected = true
          if (typeof config.wsStartedPath === 'string') {
            writeFileSync(config.wsStartedPath, `pid=${process.pid}\n`)
          }
        },
        close() {
          connected = false
          if (typeof config.wsClosedPath === 'string') {
            writeFileSync(config.wsClosedPath, `pid=${process.pid}\n`)
          }
        },
        getConnectionStatus: () => ({ state: connected ? 'connected' : 'idle' }),
      }
    },
  }

  ctx.effect(() => async () => {
    closed = true
    lines?.close()
    await tail
  }, 'Keyless Feishu platform fixture stdin teardown')

  ctx.provide('imGatewayExternalFixture', {
    feishu: { fetchFn, clientFactory },
    onIngressReady() {
      if (closed) return
      emit({ type: 'ready', singleDaemon: true, pid: process.pid })
      lines = createInterface({ input: process.stdin })
      lines.on('line', (raw) => {
        if (closed || raw.trim() === '') return
        tail = tail.then(async () => {
          const command = JSON.parse(raw)
          const appId = typeof config.expectedAppId === 'string' ? config.expectedAppId : 'synthetic-app'
          if (command.type === 'card_action') {
            const response = await dispatcher.invoke({
              schema: '2.0',
              header: {
                event_id: typeof command.eventId === 'string' ? command.eventId : `card-evt-${Date.now()}`,
                event_type: 'card.action.trigger',
                create_time: String(Date.now()),
                app_id: appId,
                tenant_key: 'synthetic-org',
              },
              event: {
                operator: { open_id: typeof command.operatorId === 'string' ? command.operatorId : 'synthetic-user' },
                token: typeof command.token === 'string' ? command.token : 'synthetic-card-token',
                action: {
                  tag: 'button',
                  value: command.actionValue ?? {},
                  ...(typeof command.actionName === 'string' ? { name: command.actionName } : {}),
                },
                context: {
                  open_message_id: String(command.openMessageId ?? ''),
                  open_chat_id: 'synthetic-chat',
                },
              },
            })
            emit({ type: 'card_ack', id: command.id, response })
            return
          }
          if (command.type !== 'deliver') return
          const eventId = typeof command.eventId === 'string' && command.eventId.length > 0 ? command.eventId : 'synthetic-event'
          const messageId = typeof command.messageId === 'string' && command.messageId.length > 0 ? command.messageId : 'synthetic-message'
          const inbound = typeof command.text === 'string' ? command.text : 'hello'
          const result = await dispatcher.invoke({
            schema: '2.0',
            header: {
              event_id: eventId,
              event_type: 'im.message.receive_v1',
              create_time: String(Date.now()),
              app_id: appId,
              tenant_key: 'synthetic-org',
            },
            event: {
              sender: {
                sender_type: 'user',
                sender_id: { open_id: 'synthetic-user' },
              },
              message: {
                message_id: messageId,
                chat_id: 'synthetic-chat',
                chat_type: 'p2p',
                message_type: 'text',
                ...(typeof command.parentId === 'string' ? { parent_id: command.parentId } : {}),
                content: JSON.stringify({ text: inbound }),
              },
            },
          })
          emit({
            type: 'ack',
            id: command.id,
            result: result && typeof result === 'object' && 'code' in result && 'msg' in result
              ? { code: Number(result.code), msg: String(result.msg) }
              : { code: 0, msg: 'admitted' },
            sent,
          })
        }).catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          const parsed = JSON.parse(raw)
          emit({
            type: 'ack',
            id: typeof parsed.id === 'string' ? parsed.id : 'unknown',
            result: { code: 1, msg: message },
            sent,
          })
        })
      })
    },
  })
}

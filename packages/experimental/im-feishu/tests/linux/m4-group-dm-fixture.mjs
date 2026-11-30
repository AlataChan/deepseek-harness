/**
 * Keyless M4 Slice 1 Linux qualification fixture for opt-in group-to-requester
 * private DM delivery with typed DispatchTarget (`agent | standing_team | flow`):
 * - Replaces only external Feishu WebSocket/OpenAPI I/O and the LLM adapter while keeping
 *   shipped `im-gateway`, `im-runtime`, `FeishuTransport`, `FeishuReplySender`, `IngressService`,
 *   `GroupDmRouter`, and `WorkflowEngine` intact inside the installed `dsh` systemd daemon.
 * - Supports two human participants (Alice paired owner, Bob reader unpaired->paired->rotated->revoked),
 *   exact group @mention frames, live administrative binding/revocation commands, and authentic
 *   Linux `SIGKILL` / ambiguous transport send-loss fault injection on outbound sends.
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const name = 'm4-group-dm-fixture'
export const inject = ['llm']

function flatten(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part) => {
    if (typeof part === 'string') return [part]
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') return [part.text]
    return []
  }).join('\n')
}

function extractInventoryJson(userText) {
  const match = /```json\s*([\s\S]*?)```/u.exec(userText)
  if (!match?.[1]) return undefined
  try {
    return JSON.parse(match[1])
  } catch {
    return undefined
  }
}

export async function apply(ctx, config) {
  const artifactRoot = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
  const sdkUrl = pathToFileURL(join(artifactRoot, 'node_modules/@larksuiteoapi/node-sdk/lib/index.js')).href
  const llmUrl = pathToFileURL(join(artifactRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href
  const { EventDispatcher } = await import(sdkUrl)
  const { LlmAdapter } = await import(llmUrl)

  const appId = typeof config.expectedAppId === 'string' ? config.expectedAppId : 'synthetic-app'
  const tenantId = typeof config.tenantId === 'string' ? config.tenantId : 'synthetic-org'
  const provider = typeof config.provider === 'string' ? config.provider : 'deepseek-official'
  const llmLog = typeof config.llmLog === 'string' ? config.llmLog : '/var/lib/dsh-im-single/m4-llm-calls.jsonl'
  const sendLog = typeof config.sendLog === 'string' ? config.sendLog : '/var/lib/dsh-im-single/m4-sends.jsonl'
  const sendFaultPath = typeof config.sendFaultPath === 'string' ? config.sendFaultPath : '/var/lib/dsh-im-single/m4-send-fault.json'
  const settleFaultPath = typeof config.settleFaultPath === 'string' ? config.settleFaultPath : '/var/lib/dsh-im-single/m4-settle-fault.json'

  const log = (...values) => { process.stderr.write(`${values.map(String).join(' ')}\n`) }
  const dispatcher = new EventDispatcher({
    logger: { trace: log, debug: log, info: log, warn: log, error: log },
  })

  let connected = false
  let sent = 0
  let closed = false
  let lines
  let tail = Promise.resolve()
  let gatewayHandle
  let delayNextLlmMs = 0

  const emit = (row) => { process.stdout.write(`${JSON.stringify(row)}\n`) }

  class M4QualificationAdapter extends LlmAdapter {
    async *stream(options) {
      if (delayNextLlmMs > 0) {
        const waitMs = delayNextLlmMs
        delayNextLlmMs = 0
        await new Promise(resolve => setTimeout(resolve, waitMs))
      }
      const messages = options.messages ?? []
      const user = messages.filter(m => m.role === 'user').map(m => flatten(m.content)).join('\n')
      const inventory = extractInventoryJson(user)
      const isFlowPrompt = inventory !== undefined && Array.isArray(inventory.files)

      appendFileSync(llmLog, `${JSON.stringify({
        pid: process.pid,
        sessionId: options.sessionId ?? null,
        isFlowPrompt,
        timestamp: new Date().toISOString(),
      })}\n`, 'utf8')

      let replyText
      if (isFlowPrompt) {
        const citations = inventory.files.slice(0, 2).map((file) => {
          const line = String(file.excerpt ?? '').split('\n').map(item => item.trim()).find(item => item.length > 4)
            ?? String(file.excerpt ?? '').slice(0, 40)
          return { path: file.relativePath ?? file.path, quote: line, sha256: file.sha256 }
        })
        replyText = JSON.stringify({
          summary: 'PRIVATE_M4_FLOW_SECRET_SUMMARY：清禾生态申报材料核对完毕（仅私聊可见）。',
          items: [
            {
              id: 'M4-C1',
              requirement: '申报指南与项目材料一致性核对',
              status: 'present',
              notes: 'PRIVATE_M4_FLOW_NOTE_NEVER_IN_GROUP',
              citations,
            },
          ],
          missingMaterials: [],
        })
      } else {
        replyText = 'PRIVATE_M4_AGENT_RESULT_ONLY_FOR_DM：清禾生态助理私聊回复，严禁群内泄漏。'
      }

      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: replyText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter([provider], new M4QualificationAdapter())

  const fetchFn = async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://open.feishu.cn')
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-m4-token', expire: 7200 })
    }
    const chatInfoMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/u.exec(url.pathname)
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1])
      const isP2p = chatId === 'oc_dm_alice_m4' || chatId === 'oc_dm_bob_m4'
      return Response.json({
        code: 0,
        msg: 'ok',
        data: {
          chat_mode: isP2p ? 'p2p' : 'group',
          tenant_key: tenantId,
        },
      })
    }
    const membersMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/u.exec(url.pathname)
    if (membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1])
      const items = chatId === 'oc_dm_alice_m4'
        ? [{ member_id_type: 'open_id', member_id: 'ou_alice_m4', tenant_key: tenantId }]
        : chatId === 'oc_dm_bob_m4'
          ? [{ member_id_type: 'open_id', member_id: 'ou_bob_m4', tenant_key: tenantId }]
          : [
            { member_id_type: 'open_id', member_id: 'ou_alice_m4', tenant_key: tenantId },
            { member_id_type: 'open_id', member_id: 'ou_bob_m4', tenant_key: tenantId },
          ]
      return Response.json({
        code: 0,
        msg: 'ok',
        data: { has_more: false, items },
      })
    }
    assert.equal(init.method, 'POST')
    assert.equal(url.pathname, '/open-apis/im/v1/messages')
    assert.equal(url.searchParams.get('receive_id_type'), 'chat_id')
    const payload = JSON.parse(init.body)
    const chatId = String(payload.receive_id)
    const text = payload.msg_type === 'text' ? String(JSON.parse(payload.content).text) : ''

    if (existsSync(sendFaultPath)) {
      let fault
      try {
        fault = JSON.parse(readFileSync(sendFaultPath, 'utf8'))
      } catch {
        fault = undefined
      }
      if (fault && (fault.chatId === undefined || fault.chatId === chatId)) {
        unlinkSync(sendFaultPath)
        appendFileSync(sendLog, `${JSON.stringify({
          pid: process.pid,
          chatId,
          faultMode: fault.mode,
          textLength: text.length,
          timestamp: new Date().toISOString(),
        })}\n`, 'utf8')
        if (fault.mode === 'sigkill') {
          emit({ type: 'send_fault_sigkill', pid: process.pid, chatId })
          process.kill(process.pid, 'SIGKILL')
        }
        throw new Error(`Synthetic ambiguous send loss for chat ${chatId}`)
      }
    }

    sent += 1
    const messageId = `om_m4_${process.pid}_${sent}`
    appendFileSync(sendLog, `${JSON.stringify({
      pid: process.pid,
      chatId,
      messageId,
      text,
      timestamp: new Date().toISOString(),
    })}\n`, 'utf8')
    emit({ type: 'sent', count: sent, pid: process.pid, chatId, messageId, text })
    return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } })
  }

  const clientFactory = {
    createEventDispatcher: () => dispatcher,
    createWSClient: () => ({
      async start() { connected = true },
      close() { connected = false },
      getConnectionStatus: () => ({ state: connected ? 'connected' : 'idle' }),
    }),
  }

  ctx.effect(() => async () => {
    closed = true
    lines?.close()
    await tail
  }, 'Keyless M4 Feishu platform fixture stdin teardown')

  ctx.provide('imGatewayExternalFixture', {
    feishu: { fetchFn, clientFactory },
    onIngressReady(handle) {
      gatewayHandle = handle
      const runtime = ctx.get('imRuntime')
      if (runtime && typeof runtime.handleSettleResult === 'function') {
        const originalSettle = runtime.handleSettleResult.bind(runtime)
        runtime.handleSettleResult = async (request) => {
          if (request?.outcome === 'confirmed' && request?.purpose !== 'group_notice' && existsSync(settleFaultPath)) {
            let fault
            try {
              fault = JSON.parse(readFileSync(settleFaultPath, 'utf8'))
            } catch {
              fault = undefined
            }
            if (fault?.mode === 'sigkill') {
              unlinkSync(settleFaultPath)
              emit({ type: 'settle_fault_sigkill', pid: process.pid, deliveryKey: request.deliveryKey })
              process.kill(process.pid, 'SIGKILL')
            }
          }
          return originalSettle(request)
        }
      }
      if (closed) return
      emit({ type: 'ready', singleDaemon: true, pid: process.pid })
      lines = createInterface({ input: process.stdin })
      lines.on('line', (raw) => {
        if (closed || raw.trim() === '') return
        tail = tail.then(async () => {
          const command = JSON.parse(raw)
          if (command.type === 'admin_delay_llm') {
            delayNextLlmMs = Number(command.delayMs ?? 0)
            emit({ type: 'admin_ack', id: command.id, ok: true })
            return
          }
          if (command.type === 'admin_upsert_dm') {
            const router = ctx.get('imRuntime')?.groupDmRouter
            assert.ok(router, 'groupDmRouter is not enabled')
            const updated = await router.upsertBinding({
              person: {
                provider: 'feishu',
                appId,
                tenantId,
                family: 'open_id',
                value: String(command.senderOpenId),
              },
              dmChatId: String(command.dmChatId),
            })
            emit({ type: 'admin_ack', id: command.id, ok: true, binding: updated })
            return
          }
          if (command.type === 'admin_revoke_dm') {
            const router = ctx.get('imRuntime')?.groupDmRouter
            assert.ok(router, 'groupDmRouter is not enabled')
            const revoked = await router.revokeBinding({
              provider: 'feishu',
              appId,
              tenantId,
              family: 'open_id',
              value: String(command.senderOpenId),
            })
            emit({ type: 'admin_ack', id: command.id, ok: true, revoked })
            return
          }
          if (command.type === 'admin_revoke_ingress_binding') {
            assert.ok(gatewayHandle, 'gatewayHandle unavailable')
            await gatewayHandle.ingress.revokeBinding(String(command.bindingKey))
            emit({ type: 'admin_ack', id: command.id, ok: true })
            return
          }
          if (command.type === 'admin_inspect') {
            const router = ctx.get('imRuntime')?.groupDmRouter
            emit({
              type: 'admin_state',
              id: command.id,
              pid: process.pid,
              bindings: router ? router.listBindings() : [],
              dispatches: router ? router.listDispatches() : [],
            })
            return
          }
          if (command.type !== 'deliver') return
          const chatType = command.chatType === 'group' ? 'group' : 'p2p'
          const chatId = String(command.chatId ?? 'oc_dm_alice_m4')
          const senderOpenId = String(command.senderOpenId ?? 'ou_alice_m4')
          const eventId = String(command.eventId ?? `evt-m4-${Date.now()}`)
          const messageId = String(command.messageId ?? `msg-${eventId}`)
          const text = String(command.text ?? '')
          const mentions = Array.isArray(command.mentions) ? command.mentions : undefined
          const result = await dispatcher.invoke({
            schema: '2.0',
            header: {
              event_id: eventId,
              event_type: 'im.message.receive_v1',
              create_time: String(Date.now()),
              app_id: appId,
              tenant_key: tenantId,
            },
            event: {
              sender: {
                sender_type: 'user',
                sender_id: { open_id: senderOpenId },
              },
              message: {
                message_id: messageId,
                chat_id: chatId,
                chat_type: chatType,
                message_type: 'text',
                ...(mentions !== undefined ? { mentions } : {}),
                content: JSON.stringify({ text }),
              },
            },
          })
          emit({
            type: 'ack',
            id: command.id,
            result: result && typeof result === 'object' && 'code' in result && 'msg' in result
              ? { code: Number(result.code), msg: String(result.msg) }
              : { code: 0, msg: 'admitted' },
          })
        }).catch((error) => {
          emit({ type: 'fixture_error', message: error instanceof Error ? error.message : String(error) })
        })
      })
    },
  })
}

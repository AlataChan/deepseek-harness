/**
 * Keyless M4 Linux qualification fixture for authenticated first-DM self-service
 * pairing and bounded owner-approved access requests inside the real installed
 * `dsh --profile tenant-a-stage1-single-daemon` systemd daemon (`--network none`).
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const name = 'm4-first-dm-pairing-fixture'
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

const VERIFIED_P2P_CHATS = new Map([
  ['oc_dm_alice_m4', 'ou_alice_m4'],
  ['oc_dm_bob_m4', 'ou_bob_m4'],
  ['oc_dm_bob_alt', 'ou_bob_m4'],
  ['oc_dm_charlie_m4', 'ou_charlie_m4'],
  ['oc_dm_dave_m4', 'ou_dave_m4'],
  ['oc_dm_eve_m4', 'ou_eve_m4'],
  ['oc_dm_frank_m4', 'ou_frank_m4'],
  ['oc_dm_grace_m4', 'ou_grace_m4'],
])

export async function apply(ctx, config) {
  const artifactRoot = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
  const sdkUrl = pathToFileURL(join(artifactRoot, 'node_modules/@larksuiteoapi/node-sdk/lib/index.js')).href
  const llmUrl = pathToFileURL(join(artifactRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href
  const { EventDispatcher } = await import(sdkUrl)
  const { LlmAdapter } = await import(llmUrl)

  const appId = typeof config.expectedAppId === 'string' ? config.expectedAppId : 'synthetic-m4-pair-app'
  const tenantId = typeof config.tenantId === 'string' ? config.tenantId : 'synthetic-m4-pair-org'
  const provider = typeof config.provider === 'string' ? config.provider : 'deepseek-official'
  const llmLog = typeof config.llmLog === 'string' ? config.llmLog : '/var/lib/dsh-im-single/m4-pair-llm-calls.jsonl'
  const sendLog = typeof config.sendLog === 'string' ? config.sendLog : '/var/lib/dsh-im-single/m4-pair-sends.jsonl'
  const crashArmFile = typeof config.crashArmFile === 'string' ? config.crashArmFile : '/var/lib/dsh-im-single/m4-crash-arm.json'
  const crashEvidenceFile = typeof config.crashEvidenceFile === 'string'
    ? config.crashEvidenceFile
    : '/var/lib/dsh-im-single/m4-crash-evidence.json'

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

  const emit = (row) => { process.stdout.write(`${JSON.stringify(row)}\n`) }

  class M4PairingAdapter extends LlmAdapter {
    async *stream(options) {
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
          summary: 'PRIVATE_FIRST_DM_FLOW_SUMMARY：清禾申报材料核对完毕（仅私聊可见）。',
          items: [
            {
              id: 'PAIR-C1',
              requirement: '申报指南与项目材料一致性核对',
              status: 'present',
              notes: 'PRIVATE_FIRST_DM_FLOW_NOTE_NEVER_IN_GROUP',
              citations,
            },
          ],
          missingMaterials: [],
        })
      } else {
        replyText = 'PRIVATE_FIRST_DM_AGENT_RESULT：私聊回复，严禁群内泄漏。'
      }

      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: replyText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter([provider], new M4PairingAdapter())

  const fetchFn = async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://open.feishu.cn')
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-m4-pair-token', expire: 7200 })
    }
    const chatInfoMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/u.exec(url.pathname)
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1])
      const isP2p = VERIFIED_P2P_CHATS.has(chatId)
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
      const dmMember = VERIFIED_P2P_CHATS.get(chatId)
      const items = dmMember !== undefined
        ? [{ member_id_type: 'open_id', member_id: dmMember, tenant_key: tenantId }]
        : [
          { member_id_type: 'open_id', member_id: 'ou_alice_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_bob_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_charlie_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_dave_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_eve_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_frank_m4', tenant_key: tenantId },
          { member_id_type: 'open_id', member_id: 'ou_grace_m4', tenant_key: tenantId },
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
    const msgType = String(payload.msg_type)
    const text = msgType === 'text' ? String(JSON.parse(payload.content).text) : ''
    const card = msgType === 'interactive' ? JSON.parse(payload.content) : undefined

    sent += 1
    const messageId = `om_pair_${process.pid}_${sent}`
    appendFileSync(sendLog, `${JSON.stringify({
      pid: process.pid,
      chatId,
      msgType,
      messageId,
      text,
      ...(card !== undefined ? { card } : {}),
      timestamp: new Date().toISOString(),
    })}\n`, 'utf8')
    emit({
      type: msgType === 'interactive' ? 'sent_card' : 'sent',
      count: sent,
      pid: process.pid,
      chatId,
      messageId,
      text,
      ...(card !== undefined ? { card } : {}),
    })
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
  }, 'Keyless M4 first-DM pairing fixture teardown')

  ctx.provide('imGatewayExternalFixture', {
    feishu: { fetchFn, clientFactory },
    onPairingApprovalStep(step, record) {
      if (!existsSync(crashArmFile)) return
      let armed
      try {
        armed = JSON.parse(readFileSync(crashArmFile, 'utf8'))
      } catch {
        return
      }
      if (armed?.step !== step) return
      if (typeof armed?.requestId === 'string' && armed.requestId !== record.requestId) return
      // Consume arm file BEFORE SIGKILL so the systemd-restarted daemon reconciles cleanly.
      try { unlinkSync(crashArmFile) } catch { /* ignore */ }
      writeFileSync(crashEvidenceFile, JSON.stringify({
        pid: process.pid,
        step,
        record,
        killedAt: new Date().toISOString(),
      }, null, 2), 'utf8')
      process.kill(process.pid, 'SIGKILL')
    },
    onIngressReady(handle) {
      gatewayHandle = handle
      if (closed) return
      emit({ type: 'ready', singleDaemon: true, pid: process.pid })
      lines = createInterface({ input: process.stdin })
      lines.on('line', (raw) => {
        if (closed || raw.trim() === '') return
        tail = tail.then(async () => {
          const command = JSON.parse(raw)
          if (command.type === 'admin_revoke_ingress_binding') {
            assert.ok(gatewayHandle, 'gatewayHandle unavailable')
            await gatewayHandle.ingress.revokeBinding(String(command.bindingKey))
            emit({ type: 'admin_ack', id: command.id, ok: true })
            return
          }
          if (command.type === 'admin_inspect') {
            const runtime = ctx.get('imRuntime')
            const router = runtime?.getGroupDmRouter?.()
            const pairing = runtime?.getSelfServicePairing?.()
            emit({
              type: 'admin_state',
              id: command.id,
              pid: process.pid,
              bindings: router ? router.listBindings() : [],
              dispatches: router ? router.listDispatches() : [],
              requests: pairing ? pairing.listRequests() : [],
            })
            return
          }
          if (command.type === 'card_action') {
            const result = await dispatcher.invoke({
              schema: '2.0',
              header: {
                event_id: String(command.eventId ?? `evt-card-${Date.now()}`),
                event_type: 'card.action.trigger',
                create_time: String(Date.now()),
                app_id: String(command.appId ?? appId),
                tenant_key: String(command.tenantId ?? tenantId),
                token: 'tok-linux-card',
              },
              event: {
                operator: {
                  open_id: String(command.openId),
                  tenant_key: String(command.tenantId ?? tenantId),
                },
                context: {
                  open_chat_id: String(command.chatId),
                  open_message_id: String(command.openMessageId ?? `om_card_${Date.now()}`),
                },
                action: {
                  tag: 'button',
                  value: {
                    kind: 'access_request',
                    requestId: String(command.requestId),
                    decision: String(command.decision),
                  },
                },
              },
            })
            emit({
              type: 'card_ack',
              id: command.id,
              result,
            })
            return
          }
          if (command.type !== 'deliver') return
          const chatType = command.chatType === 'group' ? 'group' : 'p2p'
          const chatId = String(command.chatId ?? 'oc_dm_alice_m4')
          const senderOpenId = String(command.senderOpenId ?? 'ou_alice_m4')
          const eventId = String(command.eventId ?? `evt-pair-${Date.now()}`)
          const messageId = String(command.messageId ?? `msg-${eventId}`)
          const text = String(command.text ?? '')
          const mentions = Array.isArray(command.mentions) ? command.mentions : undefined
          const createTime = command.createTime !== undefined ? String(command.createTime) : String(Date.now())
          const result = await dispatcher.invoke({
            schema: '2.0',
            header: {
              event_id: eventId,
              event_type: 'im.message.receive_v1',
              create_time: createTime,
              app_id: String(command.appId ?? appId),
              tenant_key: String(command.tenantId ?? tenantId),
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

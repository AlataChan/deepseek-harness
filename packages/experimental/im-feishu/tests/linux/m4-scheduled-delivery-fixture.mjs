/**
 * Keyless M4 Slice 2 Linux qualification fixture for recurring `@deepseek-ai/dsh-schedule`
 * dispatches bound to typed `DispatchTarget` (`agent | flow`) inside the installed
 * `dsh --profile tenant-a-stage1-single-daemon` systemd daemon:
 * - Replaces ONLY external Feishu WebSocket/OpenAPI I/O and the LLM adapter.
 * - Keeps real `ScheduleService`, `im-runtime`, `im-gateway`, `FeishuTransport`,
 *   `ScheduledDispatchController`, `TaskAuthority`, and `WorkflowEngine` intact.
 * - Exposes a stdin/stdout control channel for inspecting schedule bindings/occurrences,
 *   triggering deterministic occurrences, simulating duplicate fires, revoking bindings,
 *   switching `verifyPrivateDmChat` to report a `group` chat, and injecting authentic
 *   Linux `SIGKILL` mid-send faults.
 */
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const name = 'm4-scheduled-delivery-fixture'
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
  const imUrl = pathToFileURL(join(artifactRoot, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js')).href
  const { EventDispatcher } = await import(sdkUrl)
  const { LlmAdapter } = await import(llmUrl)
  const { encodeIngressDeliveryKey } = await import(imUrl)

  const appId = typeof config.expectedAppId === 'string' ? config.expectedAppId : 'synthetic-m4-sched-app'
  const tenantId = typeof config.tenantId === 'string' ? config.tenantId : 'synthetic-m4-sched-org'
  const provider = typeof config.provider === 'string' ? config.provider : 'deepseek-official'
  const llmLog = typeof config.llmLog === 'string' ? config.llmLog : '/var/lib/dsh-im-single/m4-sched-llm.jsonl'
  const sendLog = typeof config.sendLog === 'string' ? config.sendLog : '/var/lib/dsh-im-single/m4-sched-sends.jsonl'
  const sendFaultPath = typeof config.sendFaultPath === 'string' ? config.sendFaultPath : '/var/lib/dsh-im-single/m4-sched-send-fault.json'
  const dmModeOverridePath = typeof config.dmModeOverridePath === 'string'
    ? config.dmModeOverridePath
    : '/var/lib/dsh-im-single/m4-sched-dm-modes.json'

  const log = (...values) => { process.stderr.write(`${values.map(String).join(' ')}\n`) }
  const dispatcher = new EventDispatcher({
    logger: { trace: log, debug: log, info: log, warn: log, error: log },
  })

  let sent = 0
  let closed = false
  let lines
  let tail = Promise.resolve()

  const emit = (row) => { process.stdout.write(`${JSON.stringify(row)}\n`) }

  class M4ScheduledAdapter extends LlmAdapter {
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
          summary: 'SCHEDULED_FLOW_DIGEST_OK：清禾生态定时核对清单已完成（仅限已验证一对一私聊）。',
          items: [
            {
              id: 'SCHED-C1',
              requirement: '定时核对清禾申报指南与版本快照',
              status: 'present',
              notes: 'SCHEDULED_FLOW_PRIVATE_ITEM',
              citations,
            },
          ],
          missingMaterials: [],
        })
      } else {
        replyText = 'SCHEDULED_AGENT_DIGEST_OK：清禾生态定时助理巡检完成（仅限私聊）。'
      }

      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: replyText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter([provider], new M4ScheduledAdapter())

  function readDmModes() {
    if (!existsSync(dmModeOverridePath)) return {}
    try {
      return JSON.parse(readFileSync(dmModeOverridePath, 'utf8'))
    } catch {
      return {}
    }
  }

  function maybeConsumeSendFault(chatId, expectedKind) {
    if (!existsSync(sendFaultPath)) return null
    try {
      const fault = JSON.parse(readFileSync(sendFaultPath, 'utf8'))
      if (expectedKind !== undefined && fault.kind !== expectedKind) return null
      if (fault.chatId !== undefined && fault.chatId !== chatId) return null
      unlinkSync(sendFaultPath)
      return fault
    } catch {
      return null
    }
  }

  const fakeFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-m4-sched-token', expire: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const membersMatch = /\/im\/v1\/chats\/([^/?]+)\/members/u.exec(url)
    if (membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1])
      const modes = readDmModes()
      const override = modes[chatId]
      const memberId = override?.memberId ?? (
        chatId === 'oc_dm_alice_sched'
          ? 'ou_alice_sched'
          : chatId === 'oc_dm_charlie_sched'
            ? 'ou_charlie_sched'
            : 'ou_bob_sched'
      )
      return new Response(JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          items: [{ member_id: memberId, member_id_type: 'open_id', tenant_key: tenantId }],
          has_more: false,
          member_total: 1,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const chatInfoMatch = /\/im\/v1\/chats\/([^/?]+)(?:\?|$)/u.exec(url)
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1])
      const verifyFault = maybeConsumeSendFault(chatId, 'sigkill_before_send')
      if (verifyFault?.kind === 'sigkill_before_send') {
        emit({ type: 'verify_fault_sigkill', pid: process.pid, chatId })
        process.kill(process.pid, 'SIGKILL')
        return new Promise(() => {})
      }
      const modes = readDmModes()
      const chatMode = modes[chatId]?.chatMode ?? 'p2p'
      return new Response(JSON.stringify({
        code: 0,
        msg: 'ok',
        data: { chat_mode: chatMode, tenant_key: tenantId },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/im/v1/messages')) {
      const parsed = JSON.parse(String(init?.body ?? '{}'))
      const chatId = parsed.receive_id
      const content = JSON.parse(parsed.content ?? '{}')
      const text = String(content.text ?? '')
      const fault = maybeConsumeSendFault(chatId, 'sigkill_mid_send')
      if (fault?.kind === 'sigkill_mid_send') {
        appendFileSync(sendLog, `${JSON.stringify({
          pid: process.pid,
          chatId,
          text,
          messageId: null,
          fault: 'sigkill_mid_send',
          timestamp: new Date().toISOString(),
        })}\n`, 'utf8')
        emit({ type: 'send_fault_sigkill', pid: process.pid, chatId })
        process.kill(process.pid, 'SIGKILL')
        return new Promise(() => {})
      }
      sent += 1
      const messageId = `om_m4_sched_${process.pid}_${sent}`
      appendFileSync(sendLog, `${JSON.stringify({
        pid: process.pid,
        chatId,
        text,
        messageId,
        timestamp: new Date().toISOString(),
      })}\n`, 'utf8')
      emit({ type: 'sent', pid: process.pid, chatId, messageId, text })
      return new Response(JSON.stringify({
        code: 0,
        msg: 'ok',
        data: { message_id: messageId },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ code: 404, msg: `unhandled ${url}` }), { status: 404 })
  }

  let connected = false
  const clientFactory = {
    createEventDispatcher: () => dispatcher,
    createWSClient: () => ({
      async start() {
        connected = true
        emit({ type: 'connected', pid: process.pid })
      },
      close() {
        connected = false
        closed = true
      },
      getConnectionStatus: () => ({ state: connected ? 'connected' : 'idle' }),
    }),
  }

  ctx.provide('imGatewayExternalFixture', {
    feishu: {
      fetchFn: fakeFetch,
      clientFactory,
    },
    onIngressReady: () => {
      emit({ type: 'ready', pid: process.pid })
      lines = createInterface({ input: process.stdin })
      lines.on('line', (raw) => {
        const trimmed = raw.trim()
        if (!trimmed) return
        tail = tail.then(async () => {
          const command = JSON.parse(trimmed)
          const runtime = ctx.get('imRuntime')
          const schedule = ctx.get('schedule')
          const controller = runtime?.scheduledDispatches
          if (command.type === 'inspect') {
            const catalog = schedule ? await schedule.catalog() : []
            const histories = {}
            if (schedule) {
              for (const entry of catalog) {
                const page = await schedule.history({ id: entry.id, limit: 20 })
                histories[entry.id] = 'records' in page ? page.records : []
              }
            }
            emit({
              type: 'inspect_result',
              id: command.id,
              pid: process.pid,
              catalog,
              histories,
              bindings: controller ? controller.listBindings() : [],
              dmBindings: controller ? controller.bindingAuthority.listBindings() : [],
              sharedAuthority: Boolean(
                runtime?.groupDmRouter && controller && runtime.groupDmRouter.bindingAuthority === controller.bindingAuthority,
              ),
              occurrences: controller ? controller.listOccurrences() : [],
            })
            return
          }
          if (command.type === 'trigger_now') {
            if (!controller) throw new Error('scheduledDispatches controller is unavailable')
            const occurrence = await controller.triggerNow(command.dispatchId)
            emit({ type: 'trigger_result', id: command.id, pid: process.pid, occurrence })
            return
          }
          if (command.type === 'fire_occurrence') {
            if (!controller) throw new Error('scheduledDispatches controller is unavailable')
            const binding = controller.getBinding(command.dispatchId)
            if (!binding) throw new Error(`Unknown dispatchId ${command.dispatchId}`)
            const receipt = await controller.handleOccurrence({
              scheduleId: binding.scheduleId,
              dispatcherId: controller.dispatcherId,
              record: {
                id: binding.scheduleId,
                kind: 'every',
                title: command.title ?? command.dispatchId,
                prompt: command.prompt ?? 'Scheduled check',
                everySeconds: 60,
                scheduledAt: command.occurrenceAt,
              },
              occurrenceAt: command.occurrenceAt,
              manual: false,
            })
            const occurrence = controller.getOccurrence(`scheduled:${command.dispatchId}:${command.occurrenceAt}`)
            emit({ type: 'fire_result', id: command.id, pid: process.pid, receipt, occurrence })
            return
          }
          if (command.type === 'publish_snapshot') {
            if (!runtime) throw new Error('imRuntime is unavailable')
            const deliveryKey = encodeIngressDeliveryKey({
              provider: 'feishu',
              appId,
              tenantId,
              chatType: 'p2p',
              chatId: command.chatId,
              senderId: command.personId,
              eventId: command.id,
              senderIds: { open_id: command.personId },
            })
            const ack = await runtime.handleRouteCommand({
              id: command.id,
              type: 'route_command',
              deliveryKey,
              requestId: command.id,
              operatorId: 'operator-feishu-a',
              prompt: 'im-op:refresh',
              clientTimeZone: 'UTC',
            })
            emit({ type: 'publish_result', id: command.id, pid: process.pid, ack })
            return
          }
          if (command.type === 'revoke_binding') {
            if (!controller) throw new Error('scheduledDispatches controller is unavailable')
            const revoked = await controller.revokePrivateBinding({
              provider: 'feishu',
              appId,
              tenantId,
              family: 'open_id',
              value: command.personId,
            })
            emit({ type: 'revoke_result', id: command.id, pid: process.pid, revoked })
          }
        }).catch((error) => {
          emit({ type: 'command_error', pid: process.pid, message: String(error) })
        })
      })
    },
  })

  ctx.effect(() => () => {
    closed = true
    lines?.close()
  })
}

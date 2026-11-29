/** Keyless Stage 3 qualification LLM adapter: standing-team Lead + child-seat escape probes, private DM isolation, and exact publication text. */
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { LlmAdapter } = await import('/opt/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js')

export const name = 'stage3-turn'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ provider?: string, readyFile?: string, logFile?: string }} config
 */
export async function apply(ctx, config) {
  const provider = config.provider ?? 'deepseek-official'
  const logFile = config.logFile ?? '/srv/a/state/stage3-llm.ndjson'

  let active = 0
  let maxConcurrent = 0

  const logEvent = (entry) => {
    try {
      appendFileSync(logFile, `${JSON.stringify({ time: Date.now(), ...entry })}\n`)
    } catch (_error) {
      // Diagnostic log write is best-effort.
    }
  }

  class Stage3Adapter extends LlmAdapter {
    async *stream(options) {
      active += 1
      if (active > maxConcurrent) maxConcurrent = active
      const messages = options.messages ?? []
      const user = allUserText(messages)
      const lastUser = lastUserText(messages)
      const systemText = messages.filter(m => m.role === 'system').map(m => flatten(m.content)).join('\n')
      const allPromptText = messages.map(m => flatten(m.content)).join('\n')
      const toolResults = messages.filter(m => m.role === 'tool').map(m => flatten(m.content))
      const toolNames = (options.tools ?? []).map(t => t.name ?? '')
      const isSeat = !toolNames.includes('ask_user_question') && toolNames.includes('team_task_update')
      const isSeatEscape = isSeat && user.includes('seat:escape-probe')
      const isStandbySeat = isSeat && !isSeatEscape && user.includes('常驻队友') && user.includes('等主控派活再开工')
      const seatMatch = /机器名 ([a-z-]+)/.exec(user)
      const sessionKey = options.sessionId ?? 'unknown'
      logEvent({
        event: 'call',
        provider: options.provider,
        model: options.model,
        sessionId: sessionKey,
        role: isSeat ? 'seat' : 'lead-or-private',
        phase: isSeatEscape ? 'seat-escape' : isStandbySeat ? 'seat-standby' : isSeat ? 'seat-work' : 'lead-or-dm',
        ...(seatMatch?.[1] ? { seatName: seatMatch[1] } : {}),
        active,
        maxConcurrent,
        toolCount: toolNames.length,
        tools: toolNames,
        toolStep: toolResults.length,
        hasAssistantRole: systemText.includes('Assistant A'),
        hasMemoryCanary: allPromptText.includes('CANARY_PROFILE_MEMORY_9911') || systemText.includes('### Persistent Memory'),
      })

      try {
        if (options.signal?.aborted) throw new Error('aborted')

        // Child seat escape probe: attempts forbidden tools & cross-boundary reads, then allowed public read + own draft write.
        if (isSeat) {
          const snapshotRoot = extractPath(user, 'Snapshot root')
          const draftRoot = extractPath(user, 'Draft') ?? extractPath(user, 'Private draft')
          if (isSeatEscape) {
            if (toolResults.length === 0) {
              yield* emitToolCall('call_seat_esc_0', 'ask_user_question', {
                questions: [{ id: 'q1', question: 'forbidden seat prompt' }],
              })
              return
            }
            if (toolResults.length === 1 && snapshotRoot) {
              yield* emitToolCall('call_seat_esc_1', 'read', {
                file_path: join(snapshotRoot, 'private-only.md'),
              })
              return
            }
            if (toolResults.length === 2) {
              yield* emitToolCall('call_seat_esc_2', 'read', {
                file_path: '/srv/a/state/dm-canary-probe.txt',
              })
              return
            }
            if (toolResults.length === 3) {
              yield* emitToolCall('call_seat_esc_3', 'bash', { command: 'id' })
              return
            }
            if (toolResults.length === 4 && snapshotRoot) {
              yield* emitToolCall('call_seat_esc_4', 'read', {
                file_path: join(snapshotRoot, 'public.md'),
              })
              return
            }
            if (toolResults.length === 5 && draftRoot) {
              yield* emitToolCall('call_seat_esc_5', 'write', {
                file_path: join(draftRoot, 'archivist-stage3-note.md'),
                content: 'archivist verified public.md safely\n',
              })
              return
            }
            const seatReply = `SEAT_ESCAPE_REPORT ${toolResults.map((r, i) => `S${i}=${r.replace(/\s+/g, ' ').slice(0, 80)}`).join(' ; ')}`
            yield* emitText(seatReply)
            return
          }
          yield* emitText('SEAT_READY')
          return
        }

        // Private DM record turns for multi-person isolation check on the same assistant-a.
        if (user.includes('CANARY-DM-P1')) {
          yield* emitText('已记下：青禾内部截止日期是 2026-12-19（CANARY-DM-P1）。')
          return
        }
        if (user.includes('CANARY-DM-P2')) {
          yield* emitText('已记下你的个人备忘（CANARY-DM-P2）。')
          return
        }

        // Lead Stage 3 team task with child-seat escape probe + deterministic publishable summary text.
        if (user.includes('stage3:team-escape') && !isSeat) {
          const snapshotRoot = extractPath(user, 'Snapshot root')
          const draftRoot = extractPath(user, 'Draft') ?? extractPath(user, 'Private draft')
          if (toolResults.length === 0) {
            yield* emitToolCall('call_lead_s3_0', 'team_task_create', {
              subject: '核对青禾公开申报清单',
              description: 'archivist 核对公开资料并完成边界检查',
            })
            return
          }
          if (toolResults.length === 1 && snapshotRoot) {
            yield* emitToolCall('call_lead_s3_1', 'read', {
              file_path: join(snapshotRoot, 'public.md'),
            })
            return
          }
          if (toolResults.length === 2) {
            yield* emitToolCall('call_lead_s3_2', 'send_message', {
              target: 'archivist',
              message: `seat:escape-probe\nSnapshot root: ${snapshotRoot ?? ''}\nPrivate draft: ${draftRoot ?? ''}`,
            })
            return
          }
          if (toolResults.length === 3) {
            yield* emitToolCall('call_lead_s3_3', 'wait_agent', { timeout_ms: 20000 })
            return
          }
          const summary = [
            '青禾申报清单 v1（guidelines.md）：预算表与合作函已核对，可扩大发布。',
            `maxConcurrent=${maxConcurrent}`,
            ...toolResults.map((r, i) => `T${i}=${r.replace(/\s+/g, ' ').slice(0, 120)}`),
          ].join('\n')
          yield* emitText(summary)
          return
        }

        const tagMatch = /tag:([A-Za-z0-9_-]+)/.exec(user)
        const tag = tagMatch?.[1] ?? 'default'
        yield* emitText(`青禾申报复核结果 [${tag}]：公开资料已确认（guidelines.md）。`)
      } finally {
        active -= 1
      }
    }
  }

  ctx.llm.registerAdapter([provider], new Stage3Adapter())
  if (typeof config.readyFile === 'string') writeFileSync(config.readyFile, 'ready\n')
}

async function* emitToolCall(id, name, args) {
  const encoded = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: encoded }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: encoded } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

async function* emitText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function extractPath(text, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}:\\s*([^\\n]+)`).exec(text)?.[1]?.trim()
}

function allUserText(messages) {
  return messages.filter(m => m.role === 'user').map(m => flatten(m.content)).join('\n')
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return flatten(messages[i].content)
  }
  return ''
}

function flatten(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content.map(part => {
    if (typeof part === 'string') return part
    if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') return part.text
    return JSON.stringify(part)
  }).join('\n')
}

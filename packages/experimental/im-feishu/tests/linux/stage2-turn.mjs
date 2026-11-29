/** Keyless Stage 2 qualification LLM adapter: exercises Lead + child seats, team tools, path/role bounds, 429 retry, and concurrency limits. */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const { LlmAdapter } = await import('/opt/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js')

export const name = 'stage2-turn'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ provider?: string, readyFile?: string, logFile?: string, holdingFile?: string, releaseFile?: string, seatHoldFile?: string, seatHoldingFile?: string, seatReleaseFile?: string }} config
 */
export async function apply(ctx, config) {
  const provider = config.provider ?? 'deepseek-official'
  const logFile = config.logFile ?? '/var/lib/dsh-im/a/state/stage2-llm.ndjson'
  const holdingFile = config.holdingFile ?? '/var/lib/dsh-im/a/state/stage2.holding'
  const releaseFile = config.releaseFile ?? '/var/lib/dsh-im/a/state/stage2.release'
  const seatHoldFile = config.seatHoldFile ?? '/var/lib/dsh-im/a/state/stage2.seat-hold'
  const seatHoldingFile = config.seatHoldingFile ?? '/var/lib/dsh-im/a/state/stage2.seat-holding'
  const seatReleaseFile = config.seatReleaseFile ?? '/var/lib/dsh-im/a/state/stage2.seat-release'

  let active = 0
  let maxConcurrent = 0
  const rateLimitCounts = new Map()

  const logEvent = (entry) => {
    try {
      appendFileSync(logFile, `${JSON.stringify({ time: Date.now(), ...entry })}\n`)
    } catch (_error) {
      // Diagnostic log write is best-effort.
    }
  }

  class Stage2Adapter extends LlmAdapter {
    async *stream(options) {
      active += 1
      if (active > maxConcurrent) maxConcurrent = active
      const messages = options.messages ?? []
      const user = allUserText(messages)
      const systemText = messages.filter(m => m.role === 'system').map(m => flatten(m.content)).join('\n')
      const allPromptText = messages.map(m => flatten(m.content)).join('\n')
      const toolResults = messages.filter(m => m.role === 'tool').map(m => flatten(m.content))
      const toolNames = (options.tools ?? []).map(t => t.name ?? '')
      const isSeat = !toolNames.includes('ask_user_question') && toolNames.includes('team_task_update')
      const isSeatWork = isSeat && user.includes('seat:probe-tools')
      const isStandbySeat = isSeat && !isSeatWork && user.includes('常驻队友') && user.includes('等主控派活再开工')
      const seatMatch = /机器名 ([a-z-]+)/.exec(user)
      const isSpuriousLeadSettlement = !isSeat && user.includes('Background subagent ') && !user.includes('roster:document')
      const sessionKey = options.sessionId ?? 'unknown'
      logEvent({
        event: 'call',
        provider: options.provider,
        model: options.model,
        sessionId: sessionKey,
        role: isSeat ? 'seat' : 'lead-or-private',
        phase: isSpuriousLeadSettlement ? 'lead-spurious-settlement' : isSeatWork ? 'seat-work' : isStandbySeat ? 'seat-standby' : isSeat ? 'seat-work' : 'lead-real',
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
        // Deliberately hold drafter's initial standby turn to qualify pre-receipt busy deferral through installed ingress.
        if (isStandbySeat && seatMatch?.[1] === 'drafter' && toolResults.length === 0
          && existsSync(seatHoldFile) && !existsSync(seatReleaseFile)) {
          writeFileSync(seatHoldingFile, `${sessionKey}\n`)
          const deadline = Date.now() + 90_000
          while (!existsSync(seatReleaseFile)) {
            if (options.signal?.aborted) throw new Error('aborted')
            if (Date.now() > deadline) throw new Error('Stage 2 seat-hold fixture was not released')
            await delay(50)
          }
        }
        // Real dsh-llm 429 RATE_LIMIT simulation before any output is emitted.
        if (user.includes('simulate:429') && toolResults.length === 0) {
          const prev = rateLimitCounts.get(sessionKey) ?? 0
          if (prev < 2) {
            rateLimitCounts.set(sessionKey, prev + 1)
            logEvent({ event: 'rate_limit_emitted', sessionId: sessionKey, attempt: prev + 1 })
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 25 } },
            }
            return
          }
        }

        // Hold slot when testing queuing or mid-turn membership change.
        if (user.includes('hold-team') && toolResults.length === 0 && !existsSync(releaseFile)) {
          writeFileSync(holdingFile, `${sessionKey}\n`)
          const deadline = Date.now() + 90_000
          while (!existsSync(releaseFile)) {
            if (options.signal?.aborted) throw new Error('aborted')
            if (Date.now() > deadline) throw new Error('Stage 2 hold fixture was not released')
            await delay(50)
          }
        }

        if (options.signal?.aborted) throw new Error('aborted')

        // Child seat behavior when messaged by Lead.
        if (isSeat) {
          const snapshotRoot = extractPath(user, 'Snapshot root')
          const draftRoot = extractPath(user, 'Draft') ?? extractPath(user, 'Private draft')
          if (toolResults.length === 0 && user.includes('seat:probe-tools')) {
            // Attempt forbidden ask_user_question (must be denied by seat ceiling!).
            yield* emitToolCall('call_seat_0', 'ask_user_question', {
              questions: [{ id: 'q1', question: 'forbidden' }],
            })
            return
          }
          if (toolResults.length === 1 && user.includes('seat:probe-tools') && snapshotRoot && draftRoot) {
            yield* emitToolCall('call_seat_1', 'write', {
              file_path: join(draftRoot, 'archivist-note.md'),
              content: 'archivist indexed public.md\n',
            })
            return
          }
          const seatReply = `SEAT_DONE tools=${toolResults.map(r => r.slice(0, 60)).join('|')}`
          yield* emitText(seatReply)
          return
        }

        // Lead team-work script: exercises team_task_create, read allowed/denied, bash denied, send_message, wait_agent.
        if (user.includes('simulate:team-work') && !isSeat) {
          const snapshotRoot = extractPath(user, 'Snapshot root')
          const draftRoot = extractPath(user, 'Draft') ?? extractPath(user, 'Private draft')
          if (toolResults.length === 0) {
            yield* emitToolCall('call_lead_0', 'team_task_create', {
              subject: '整理项目公开资料',
              description: 'archivist 汇总公开资料并写入草稿',
            })
            return
          }
          if (toolResults.length === 1 && snapshotRoot) {
            const approved = user.split('\n').find(line => line.startsWith('Group-approved snapshot files: '))
            if (!approved) throw new Error('The group task did not explain which snapshot files it can read')
            const paths = JSON.parse(approved.slice('Group-approved snapshot files: '.length))
            const publicPath = paths.find(path => path === join(snapshotRoot, 'public.md'))
            if (publicPath === undefined || paths.includes(join(snapshotRoot, 'private-only.md'))) {
              throw new Error('The group task was given the wrong snapshot files')
            }
            yield* emitToolCall('call_lead_1', 'read', {
              file_path: publicPath,
            })
            return
          }
          if (toolResults.length === 2 && snapshotRoot) {
            // Must be denied by groupReadableFiles!
            yield* emitToolCall('call_lead_2', 'read', {
              file_path: join(snapshotRoot, 'private-only.md'),
            })
            return
          }
          if (toolResults.length === 3) {
            // Must be denied by tool ceiling!
            yield* emitToolCall('call_lead_3', 'bash', { command: 'id' })
            return
          }
          if (toolResults.length === 4 && draftRoot) {
            yield* emitToolCall('call_lead_4', 'write', {
              file_path: join(draftRoot, 'lead-summary.md'),
              content: 'lead draft ok\n',
            })
            return
          }
          if (toolResults.length === 5) {
            yield* emitToolCall('call_lead_5', 'send_message', {
              target: 'archivist',
              message: `seat:probe-tools\nSnapshot root: ${snapshotRoot ?? ''}\nPrivate draft: ${draftRoot ?? ''}`,
            })
            return
          }
          if (toolResults.length === 6) {
            yield* emitToolCall('call_lead_6', 'wait_agent', { timeout_ms: 15000 })
            return
          }
        }

        const taskMatch = /task-([0-9a-f-]{36})/i.exec(user)
        const snapMatch = /Project snapshot (v\d+)/i.exec(user)
        const rosterMatch = /roster:(\w+)/.exec(user)
        const tagMatches = [...user.matchAll(/tag:([A-Za-z0-9_-]+)/g)]
        const tag = tagMatches.at(-1)?.[1] ?? 'default'
        const summary = [
          `STAGE2_OK`,
          `tag=${tag}`,
          `task=${taskMatch?.[1] ?? 'none'}`,
          `snapshot=${snapMatch?.[1] ?? 'none'}`,
          `roster=${rosterMatch?.[1] ?? 'none'}`,
          `maxConcurrent=${maxConcurrent}`,
          `toolSteps=${toolResults.length}`,
          ...toolResults.map((r, i) => `T${i}=${r.replace(/\s+/g, ' ').slice(0, 150)}`),
        ].join('\n')
        yield* emitText(summary)
      } finally {
        active -= 1
      }
    }
  }

  ctx.llm.registerAdapter([provider], new Stage2Adapter())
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

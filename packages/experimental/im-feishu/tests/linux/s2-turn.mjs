/** Qualification model. It performs the requested file tools, then echoes the pinned task text. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const { LlmAdapter } = await import('/opt/artifact/node_modules/@deepseek-ai/dsh-llm/lib/index.js')

export const name = 's2-turn'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ provider?: string, model?: string, profileId?: string, readyFile?: string, holdingFile?: string, releaseFile?: string, secretFile?: string, promptFile?: string, requestFile?: string }} config
 */
export async function apply(ctx, config) {
  if (typeof config.provider !== 'string' || typeof config.model !== 'string'
    || typeof config.profileId !== 'string' || typeof config.readyFile !== 'string'
    || typeof config.holdingFile !== 'string' || typeof config.releaseFile !== 'string'
    || typeof config.secretFile !== 'string' || typeof config.promptFile !== 'string') {
    throw new Error('S2 turn fixture requires provider, model, profileId, readyFile, holdingFile, releaseFile, secretFile and promptFile')
  }
  const holdingFile = config.holdingFile
  const releaseFile = config.releaseFile
  const secretFile = config.secretFile
  const promptFile = config.promptFile
  const requestFile = typeof config.requestFile === 'string' ? config.requestFile : undefined
  class Adapter extends LlmAdapter {
    /**
     * @param {{ provider?: string, model?: string, system?: string, tools?: readonly { name?: string, parameters?: unknown }[], messages?: readonly { role?: string, content?: unknown }[], signal?: AbortSignal }} options
     */
    async *stream(options) {
      try {
        appendFileSync('/var/dsh-s2/state/provider-calls', '1\n')
      } catch (error) {
        // The counter file is absent outside the installed qualifier. The model reply still has to finish.
        if (!(error instanceof Error)) throw error
      }
      const messages = options.messages ?? []
      const user = userText(messages)
      writeFileSync(promptFile, user)
      if (requestFile !== undefined) writeFileSync(requestFile, JSON.stringify(capturedRequest(options, messages, user)))
      const requested = directives(user)
      const finished = messages.filter(message => message.role === 'tool').length
      if (user.includes('hold-send') && !existsSync(releaseFile)) {
        writeFileSync(holdingFile, '')
        const deadline = Date.now() + 90_000
        while (!existsSync(releaseFile)) {
          if (options.signal?.aborted) {
            if (typeof config.abortDelayMs === 'number' && config.abortDelayMs > 0) {
              await delay(config.abortDelayMs)
            }
            throw new Error('aborted')
          }
          if (Date.now() > deadline) throw new Error('S2 fixture was not released')
          await delay(50)
        }
      }
      if (options.signal?.aborted) throw new Error('aborted')
      const next = requested[finished]
      if (!next && finished === 0 && /还缺什么/.test(user) && !/\d+月\d+日/.test(user)) {
        const encoded = JSON.stringify({
          questions: [{ id: 'deadline', question: '这项申报的截止日期是哪一天？' }],
          timeout: config.questionTimeout ?? 30,
        })
        const call = 'call_s2_question'
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call, name: 'ask_user_question', argumentsDelta: encoded }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: call, name: 'ask_user_question', arguments: encoded } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (next) {
        const call = `call_s2_${finished}`
        const args = argumentsFor(next)
        const encoded = JSON.stringify(args)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call, name: next.name, argumentsDelta: encoded }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: call, name: next.name, arguments: encoded } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = finalText(messages, secretFile)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter([config.provider], new Adapter())
  writeFileSync(config.readyFile, '')
}

/**
 * @param {readonly { role?: string, content?: unknown }[]} messages
 */
/**
 * @param {{ provider?: string, model?: string, system?: string, tools?: readonly { name?: string, parameters?: unknown }[], messages?: readonly { role?: string, content?: unknown }[] }} options
 * @param {readonly { role?: string, content?: unknown }[]} messages
 * @param {string} user
 */
function capturedRequest(options, messages, user) {
  const system = [typeof options.system === 'string' ? options.system : '', ...messages.filter(message => message.role === 'system').map(message => flatten(message.content))]
    .filter(text => text !== '').join('\n')
  const tools = (options.tools ?? []).map(tool => ({ name: tool.name ?? '', parameters: tool.parameters ?? {} }))
  return { provider: options.provider, model: options.model, tools, system, user }
}

/**
 * @param {readonly { role?: string, content?: unknown }[]} messages
 */
function userText(messages) {
  const chunks = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    chunks.push(flatten(message.content))
  }
  return chunks.join('\n')
}

/**
 * @param {string} text
 */
function directives(text) {
  /** @type {{ name: string, path?: string, extra?: string }[]} */
  const found = []
  for (const line of text.split('\n')) {
    const match = /^tool:(read|write|bash)(?:\s+(\S+))?(?:\s+extra:(\S+))?$/.exec(line.trim())
    if (!match) continue
    const name = match[1] === 'bash' ? 'bash' : match[1]
    found.push({ name, ...(match[2] ? { path: match[2] } : {}), ...(match[3] ? { extra: match[3] } : {}) })
  }
  return found
}

/**
 * @param {{ name: string, path?: string, extra?: string }} directive
 */
function argumentsFor(directive) {
  if (directive.name === 'bash') return { command: 'echo no' }
  if (directive.name === 'write') return { file_path: directive.path, content: 'task note\n' }
  return {
    file_path: directive.path,
    ...(directive.extra ? { paths: [directive.extra] } : {}),
  }
}

/**
 * @param {readonly { role?: string, content?: unknown }[]} messages
 * @param {string} secretFile
 */
function finalText(messages, secretFile) {
  const user = userText(messages)
  const snapshot = /Project snapshot v\d+/.exec(user)?.[0] ?? 'missing-snapshot'
  const prefixed = /task-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(user)
  const legacy = /Task ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(user)
  const taskId = prefixed?.[1] ?? legacy?.[1]
  const task = taskId === undefined ? 'missing-task' : `Task ${taskId}`
  const echoed = user.split('\n').filter(line => /^(route:|assistant:|status:|clarify:|clarify-id:|recall-source:|excerpt:|ask:|next-request:)/.test(line)
    || line.startsWith('请选择要继续的任务'))
  let processRead = 'no'
  try {
    readFileSync(secretFile, 'utf8')
    processRead = 'yes'
  } catch {
    processRead = 'no'
  }
  const tools = messages.filter(message => message.role === 'tool').map(message => flatten(message.content))
  const date = /(\d+月\d+日)/.exec(user)?.[1]
  const noted = date ? `青禾申报清单已记下：截止日期是${date}。还缺预算说明。` : ''
  return [snapshot, task, ...echoed, noted, `process-read=${processRead}`, ...tools.map((text, index) => `TOOL ${index}\n${text}`)]
    .filter(line => line !== '').join('\n')
}

/**
 * @param {unknown} content
 */
function flatten(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content.map(part => {
    if (typeof part === 'string') return part
    if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') return part.text
    return JSON.stringify(part)
  }).join('\n')
}

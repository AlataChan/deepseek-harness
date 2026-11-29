/**
 * Keyless M2 qualification fixture: extends LlmAdapter with one deterministic
 * protected `write` tool call when prompted with `APPROVE_DRAFT_WRITE`,
 * gating `write` via `tools/pre-execute` -> `{ kind: 'ask' }` so real
 * TenantApprovalBroker + InteractionIngress + Card 2.0 flow runs on Linux.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

export const name = 'm2-approval-fixture'
export const inject = ['llm']

function flatten(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => {
    if (typeof part === 'string') return [part]
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') return [part.text]
    return []
  }).join('\n')
}

export async function apply(ctx, config) {
  const artifactRoot = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
  const llmUrl = pathToFileURL(join(artifactRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href
  const { LlmAdapter } = await import(llmUrl)

  const provider = typeof config.provider === 'string' ? config.provider : 'deepseek-official'
  const draftPath = typeof config.draftPath === 'string' ? config.draftPath : 'm2-approval-draft.md'

  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'write' && String(exec.arguments?.file_path ?? '').includes('m2-approval-draft.md')) {
      return Promise.resolve({ kind: 'ask', reason: 'Confirm M2 approval draft write' })
    }
    return next()
  })

  class M2Adapter extends LlmAdapter {
    async *stream(options) {
      const messages = options.messages ?? []
      const user = messages.filter(m => m.role === 'user').map(m => flatten(m.content)).join('\n')
      const lastMsg = messages[messages.length - 1]
      const finishedTools = messages.filter(m => m.role === 'tool').length

      if (user.includes('APPROVE_DRAFT_WRITE')) {
        if (lastMsg?.role !== 'tool') {
          const callId = `m2_write_${randomUUID().slice(0, 8)}`
          const taskCwd = options.sessionId ? ctx.get('agents')?.get(options.sessionId)?.session.header.cwd : undefined
          const targetPath = typeof taskCwd === 'string' && taskCwd.length > 0 ? join(taskCwd, draftPath) : draftPath
          const encoded = JSON.stringify({ file_path: targetPath, content: 'M2 approved draft content\n' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name: 'write', argumentsDelta: encoded }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'write', arguments: encoded } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const text = `M2_APPROVAL_DONE:${flatten(lastMsg.content).slice(0, 80)}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      if (finishedTools === 0 && /还缺什么/.test(user) && !/\d+月\d+日/.test(user)) {
        const callId = `m2_ask_${randomUUID().slice(0, 8)}`
        const encoded = JSON.stringify({
          questions: [{ id: 'deadline', question: '请提供本次申报的截止日期。' }],
          timeout: -1,
        })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'ask_user_question', argumentsDelta: encoded }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'ask_user_question', arguments: encoded } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      let text = '你好，当前私聊会话已就绪。'
      if (user.includes('截止日期是5月1日')) {
        text = '申报清单（Project snapshot v1）：已确认截止日期是5月1日。'
      } else if (user.includes('预算核对')) {
        text = '已创建独立任务：预算核对完成。'
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter([provider], new M2Adapter())
}

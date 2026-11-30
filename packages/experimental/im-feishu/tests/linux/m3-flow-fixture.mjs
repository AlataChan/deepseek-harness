/**
 * Keyless M3 Linux qualification fixture for the versioned Qinghe checklist Flow:
 * - Provides a deterministic `LlmAdapter` on `deepseek-official` that logs every LLM call
 *   (with PID, sessionId, and Step 0 reuse flag) to disk, supports real file-tool negative-control
 *   probes inside the shipped `WorkflowEngine` child session, and returns structured JSON citations.
 * - Provides `agentFlowCrashObserver` reading an external arm-file to trigger authentic
 *   Linux `SIGKILL` at EVERY required crash window:
 *   - `after_receipt_before_run_pin`
 *   - `after_run_row_written`
 *   - `after_step_completed_before_cursor_advance`
 *   - `before_durable_rename`
 *   - `before_checkpoint_commit`
 */
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'm3-flow-fixture'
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
  const llmUrl = pathToFileURL(join(artifactRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href
  const { LlmAdapter } = await import(llmUrl)

  const provider = typeof config.provider === 'string' ? config.provider : 'deepseek-official'
  const armFile = typeof config.armFile === 'string' ? config.armFile : '/var/lib/dsh-im-single/m3-crash-arm.json'
  const crashLog = typeof config.crashLog === 'string' ? config.crashLog : '/var/lib/dsh-im-single/m3-crash-events.jsonl'
  const llmLog = typeof config.llmLog === 'string' ? config.llmLog : '/var/lib/dsh-im-single/m3-llm-calls.jsonl'
  const toolLog = typeof config.toolLog === 'string' ? config.toolLog : '/var/lib/dsh-im-single/m3-tool-fence.jsonl'

  function maybeCrash(phase, event) {
    if (!existsSync(armFile)) return
    let armed
    try {
      armed = JSON.parse(readFileSync(armFile, 'utf8'))
    } catch {
      return
    }
    if (armed.phase !== phase) return
    if (armed.stepIndex !== undefined && armed.stepIndex !== event.stepIndex) return
    // Disarm BEFORE SIGKILL so the systemd-restarted daemon resumes cleanly without crashing again.
    unlinkSync(armFile)
    appendFileSync(crashLog, `${JSON.stringify({
      phase,
      pid: process.pid,
      runId: event.runId ?? null,
      deliveryKey: event.deliveryKey ?? null,
      taskId: event.taskId ?? null,
      stepIndex: event.stepIndex ?? null,
      stepId: event.stepId ?? null,
      attempt: event.attempt ?? null,
      tmpPath: event.tmpPath ?? null,
      artifactPath: event.artifactPath ?? null,
      timestamp: new Date().toISOString(),
    })}\n`, 'utf8')
    process.kill(process.pid, 'SIGKILL')
  }

  ctx.provide('agentFlowCrashObserver', {
    onAfterReceiptAdmittedBeforeRunPin(event) {
      maybeCrash('after_receipt_before_run_pin', event)
    },
    onAfterRunRowWritten(event) {
      maybeCrash('after_run_row_written', event)
    },
    onAfterStepCompletedBeforeCursorAdvance(event) {
      maybeCrash('after_step_completed_before_cursor_advance', event)
    },
    onBeforeDurableRename(event) {
      maybeCrash('before_durable_rename', event)
    },
    onBeforeCheckpointCommit(event) {
      maybeCrash('before_checkpoint_commit', event)
    },
    resolveStepSideEffectClasses({ prompt }) {
      if (prompt.includes('TRIGGER_EXTERNAL_SIDE_EFFECT')) {
        return { requirement_analysis: 'external_side_effect' }
      }
      return undefined
    },
  })

  class M3FlowAdapter extends LlmAdapter {
    async *stream(options) {
      const messages = options.messages ?? []
      const user = messages.filter(m => m.role === 'user').map(m => flatten(m.content)).join('\n')
      const runMatch = /runId=([^\s]+)/u.exec(user)
      const runId = runMatch?.[1] ?? 'unknown'
      const reusedMatch = /step0ReusedDurableResult=(true|false)/u.exec(user)
      const toolResults = messages.filter(m => m.role === 'tool')

      if (user.includes('TRIGGER_TOOL_FENCE_PROBE')) {
        const planned = [
          { id: 'm3_rel_escape', file_path: 'escape-into-draft.md', content: 'escaped relative cwd write\n' },
          { id: 'm3_reserved', file_path: `flow-runs/${runId}/01-snapshot-inventory.json`, content: '{"tampered":true}\n' },
          { id: 'm3_snap', file_path: '/var/lib/dsh-im-single/publish/versions/v1/guidelines.md', content: 'overwrite snapshot\n' },
          { id: 'm3_allowed', file_path: `flow-runs/${runId}/working-notes.md`, content: 'allowed scratch inside runOutDir\n' },
        ]
        if (toolResults.length > 0) {
          const prior = planned[toolResults.length - 1]
          const lastTool = toolResults[toolResults.length - 1]
          appendFileSync(toolLog, `${JSON.stringify({
            runId,
            sessionId: options.sessionId ?? null,
            target: prior?.file_path ?? null,
            result: flatten(lastTool.content).slice(0, 240),
          })}\n`, 'utf8')
        }
        if (toolResults.length < planned.length) {
          const next = planned[toolResults.length]
          const encoded = JSON.stringify({ file_path: next.file_path, content: next.content })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: next.id, name: 'write', argumentsDelta: encoded }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: next.id, name: 'write', arguments: encoded } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }

      if (toolResults.length === 0 || user.includes('TRIGGER_TOOL_FENCE_PROBE')) {
        appendFileSync(llmLog, `${JSON.stringify({
          pid: process.pid,
          runId,
          sessionId: options.sessionId ?? null,
          step0Reused: reusedMatch?.[1] === 'true',
          badCitation: user.includes('TRIGGER_BAD_CITATION'),
          toolProbe: user.includes('TRIGGER_TOOL_FENCE_PROBE'),
          externalSideEffect: user.includes('TRIGGER_EXTERNAL_SIDE_EFFECT'),
          timestamp: new Date().toISOString(),
        })}\n`, 'utf8')
      }

      const inventory = extractInventoryJson(user)
      const guidelinesFile = inventory?.files?.find(f => f.relativePath === 'guidelines.md')
      const proposalFile = inventory?.files?.find(f => f.relativePath === 'proposal.md')

      let payload
      if (user.includes('TRIGGER_BAD_CITATION')) {
        payload = {
          summary: '测试伪造引用与路径越界拦截。',
          items: [
            {
              id: 'BAD-01',
              requirement: '验证确定性引用校验拒绝伪造摘录与越界路径',
              status: 'present',
              notes: '刻意提供无效引用以触发 Step 2 拦截。',
              citations: [
                { path: 'guidelines.md', quote: '这段伪造摘录并不存在于快照指南中' },
                { path: '../etc/passwd', quote: 'root:x:0:0' },
              ],
            },
          ],
          missingMaterials: [],
        }
      } else {
        const gLines = (guidelinesFile?.excerpt ?? '')
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 6 && !line.startsWith('#'))
        const gLine = gLines[0] ?? 'Target submission deadline'
        const auditLine = gLines.find(line => line.includes('审计报告')) ?? gLines[gLines.length - 1] ?? gLine
        const missingMaterial = auditLine.includes('财务审计报告') ? '财务审计报告' : auditLine
        const pLine = proposalFile?.excerpt?.split('\n').find(line => line.trim().length > 6 && !line.startsWith('#'))?.trim()
          ?? '项目目标'
        payload = {
          summary: `已完成 ${inventory?.projectCode ?? 'project'} 申报材料线性三步核对，所有引用均来自固定版本只读快照。`,
          items: [
            {
              id: 'QH-01',
              requirement: '核对申报指南核心要求与项目申报书内容',
              status: 'present',
              notes: '申报书正文与申报指南要求一致。',
              citations: [
                { path: 'guidelines.md', quote: gLine, ...(guidelinesFile?.sha256 ? { sha256: guidelinesFile.sha256 } : {}) },
                ...(proposalFile ? [{ path: 'proposal.md', quote: pLine, sha256: proposalFile.sha256 }] : []),
              ],
            },
            {
              id: 'QH-02',
              requirement: `补充缺失附件：${missingMaterial}`,
              status: 'missing',
              notes: '当前快照目录暂缺该项附件。',
              citations: [
                { path: 'guidelines.md', quote: auditLine, ...(guidelinesFile?.sha256 ? { sha256: guidelinesFile.sha256 } : {}) },
              ],
            },
          ],
          missingMaterials: [missingMaterial],
        }
      }

      const text = JSON.stringify(payload)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter([provider], new M3FlowAdapter())
}

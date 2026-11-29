/** Qualification hold. It pauses after the answer row is durable and before the task is linked. */
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 's3-hold-answer'
export const inject = ['imRuntime']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ holdFile?: string, armedFile?: string }} config
 */
export async function apply(ctx, config) {
  if (typeof config.holdFile !== 'string' || typeof config.armedFile !== 'string') {
    throw new Error('S3 answer hold requires holdFile and armedFile')
  }
  const runtime = ctx.imRuntime
  if (typeof runtime?.linkAcceptedAnswer !== 'function') throw new Error('S3 answer hold requires the runtime')
  const original = runtime.linkAcceptedAnswer.bind(runtime)
  const holdFile = config.holdFile
  const armedFile = config.armedFile
  runtime.linkAcceptedAnswer = async (request, taskId, prompt) => {
    if (existsSync(holdFile)) {
      writeFileSync(armedFile, `${request.requestId}\n`)
      const deadline = Date.now() + 90_000
      while (existsSync(holdFile)) {
        if (Date.now() > deadline) throw new Error('answer hold expired')
        await delay(20)
      }
    }
    return original(request, taskId, prompt)
  }
}

/** Qualification hold. It pauses after a refresh is durable and before the owner ack. */
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 's2-hold-refresh'
export const inject = ['imRuntime']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ holdFile?: string, armedFile?: string }} config
 */
export async function apply(ctx, config) {
  if (typeof config.holdFile !== 'string' || typeof config.armedFile !== 'string') {
    throw new Error('S2 refresh hold requires holdFile and armedFile')
  }
  const runtime = ctx.imRuntime
  if (typeof runtime?.handleRouteCommand !== 'function') throw new Error('S2 refresh hold requires the runtime')
  const original = runtime.handleRouteCommand.bind(runtime)
  const holdFile = config.holdFile
  const armedFile = config.armedFile
  runtime.handleRouteCommand = async (request) => {
    const result = await original(request)
    if (existsSync(holdFile) && request?.command === 'refresh') {
      writeFileSync(armedFile, '')
      const deadline = Date.now() + 90_000
      while (existsSync(holdFile)) {
        if (Date.now() > deadline) throw new Error('refresh hold expired')
        await delay(20)
      }
    }
    return result
  }
}

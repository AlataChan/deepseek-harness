/** Qualification hold. It pauses session creation after the task row is durable. */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 's2-hold-create'
export const inject = ['agents', 'assistants']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ holdFile?: string, armedFile?: string, boundFile?: string }} config
 */
export async function apply(ctx, config) {
  if (typeof config.holdFile !== 'string' || typeof config.armedFile !== 'string') {
    throw new Error('S2 hold fixture requires holdFile and armedFile')
  }
  const agents = ctx.agents
  if (typeof agents?.create !== 'function') throw new Error('S2 hold fixture requires the agents service')
  const original = agents.create.bind(agents)
  const holdFile = config.holdFile
  const armedFile = config.armedFile
  const boundFile = config.boundFile
  agents.create = async (...args) => {
    if (typeof boundFile === 'string') await recordBinding(ctx, boundFile, args[0])
    if (existsSync(holdFile)) {
      writeFileSync(armedFile, '')
      const deadline = Date.now() + 90_000
      while (existsSync(holdFile)) {
        if (Date.now() > deadline) throw new Error('reservation hold expired')
        await delay(20)
      }
    }
    return original(...args)
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} boundFile
 * @param {unknown} request
 */
async function recordBinding(ctx, boundFile, request) {
  const body = request !== null && typeof request === 'object' ? /** @type {Record<string, unknown>} */ (request) : {}
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const meta = body.meta !== null && typeof body.meta === 'object' ? /** @type {Record<string, unknown>} */ (body.meta) : {}
  const cwd = typeof meta.cwd === 'string' ? meta.cwd : ''
  let profileId = ''
  if (sessionId !== '' && typeof ctx.assistants?.getConversationBySession === 'function') {
    const found = await ctx.assistants.getConversationBySession(sessionId)
    profileId = typeof found?.profileId === 'string' ? found.profileId : ''
  }
  appendFileSync(boundFile, `${JSON.stringify({ sessionId, cwd, profileId, boundBeforeCreate: profileId !== '' })}\n`)
}

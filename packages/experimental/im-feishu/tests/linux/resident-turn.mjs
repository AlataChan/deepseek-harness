/** Qualification-only model: block until the driver creates releaseFile, then emit PONG. */
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const { LlmAdapter } = await import('/opt/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js')

export const name = 'resident-turn'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ provider?: string, readyFile?: string, releaseFile?: string }} config
 */
export async function apply(ctx, config) {
  if (typeof config.provider !== 'string' || config.provider.length === 0
    || typeof config.readyFile !== 'string' || config.readyFile.length === 0
    || typeof config.releaseFile !== 'string' || config.releaseFile.length === 0) {
    throw new Error('Resident turn fixture requires provider, readyFile and releaseFile')
  }
  const provider = config.provider
  const readyFile = config.readyFile
  const releaseFile = config.releaseFile
  class Adapter extends LlmAdapter {
    /**
     * @param {{ signal?: AbortSignal }} options
     */
    async *stream(options) {
      writeFileSync(readyFile, '')
      const deadline = Date.now() + 90_000
      while (!existsSync(releaseFile)) {
        if (options.signal?.aborted) throw new Error('aborted')
        if (Date.now() > deadline) throw new Error('Resident fixture was not released')
        await delay(50)
      }
      if (options.signal?.aborted) throw new Error('aborted')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'PONG' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'PONG' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter([provider], new Adapter())
}

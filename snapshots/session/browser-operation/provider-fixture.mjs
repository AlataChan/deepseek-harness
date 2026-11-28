/** Deterministic browser-operation Host + Tools fixture mounting the workspace CLI fixture. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const name = 'browser-operation-fixture'
export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt']

export async function apply(ctx) {
  const cliPath = resolve('cli.js')
  const sha = createHash('sha256').update(readFileSync(cliPath)).digest('hex')
  const hostPlugin = await import('@deepseek-ai/dsh-experimental-browser-operation')
  const toolsPlugin = await import('@deepseek-ai/dsh-experimental-browser-operation/tools')
  await ctx.plugin(hostPlugin, {
    runtimeRoot: resolve('.dsh/bo-runtime'),
    binaryPath: cliPath,
    expectedBinarySha256: sha,
    executablePath: process.execPath,
  })
  await ctx.plugin(toolsPlugin)
}

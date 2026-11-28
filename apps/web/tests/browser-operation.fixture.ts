/**
 * Shared fixture for `apps/web/tests/browser-operation.{snapshot,e2e}.ts`:
 * boots the real Web scaffold with `@deepseek-ai/dsh-experimental-desktop-browser`
 * (and optional `desktop-ask-data` hero 专业能力 integration), deterministic loopback
 * artifact download server, and a scripted LLM adapter for real AgentLoop turns.
 * @module tests/browser-operation.fixture
 */

import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { LlmAdapter, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'

export const DESKTOP_BROWSER_PKG = fileURLToPath(new URL('../../../packages/experimental/desktop-browser', import.meta.url))
export const DESKTOP_ASK_DATA_PKG = fileURLToPath(new URL('../../../packages/experimental/desktop-ask-data', import.meta.url))
export const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/browser-operation', import.meta.url))

export const SCRIPT_PROVIDER = 'desktop-browser-script'
export const SCRIPT_MODEL = 'browser-script-model'
export const ALT_MODEL = 'browser-custom-model'

export type ScriptEntry = StreamChunk[] | ((options: GenerateOptions) => Promise<StreamChunk[]> | StreamChunk[])

/** Deterministic scripted LLM adapter exercising real AgentLoop tool execution without keys. */
export class BrowserScriptAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private readonly script: ScriptEntry[]

  constructor(script: ScriptEntry[]) {
    super()
    this.script = [...script]
  }

  override providerInfo(provider: string) {
    return { id: provider, name: 'Browser Script Adapter' }
  }

  override listModels(provider: string): Promise<readonly LlmResolvedModelInfo[]> {
    return Promise.resolve([
      { provider, id: SCRIPT_MODEL, name: SCRIPT_MODEL },
      { provider, id: ALT_MODEL, name: ALT_MODEL },
    ])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
    })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const next = this.script.shift()
    if (next === undefined) throw new Error('BrowserScriptAdapter script exhausted')
    for (const chunk of typeof next === 'function' ? await next(options) : next) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

export function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export function toolCallChunks(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): StreamChunk[] {
  const chunks: StreamChunk[] = []
  for (const [index, c] of calls.entries()) {
    const json = JSON.stringify(c.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: ToolCallId(c.id), name: c.name, argumentsDelta: json },
      { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(c.id), name: c.name, arguments: json } },
    )
  }
  chunks.push(
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  )
  return chunks
}

export interface LoopbackServerHandle {
  readonly url: string
  readonly holdNextDownload: (hold: boolean) => void
  readonly releaseHeldDownload: () => void
  readonly close: () => Promise<void>
}

/** Loopback HTTP server delivering binary bytes with optional mid-stream pause for cancel tests. */
export async function startBinaryServer(bytes: Buffer, path = '/agent-browser-darwin-arm64'): Promise<LoopbackServerHandle> {
  let hold = false
  let releasePending: (() => void) | undefined
  const server = createServer((req, res) => {
    if (req.url === path) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.byteLength),
      })
      if (hold) {
        const split = Math.min(16, bytes.byteLength)
        res.write(bytes.subarray(0, split))
        releasePending = () => {
          if (!res.destroyed) res.end(bytes.subarray(split))
        }
      } else {
        res.end(bytes)
      }
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('Expected TCP port')
  return {
    url: `http://127.0.0.1:${addr.port}${path}`,
    holdNextDownload(nextHold) { hold = nextHold },
    releaseHeldDownload() { releasePending?.() },
    close() {
      releasePending?.()
      return new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

export async function createStubCliAndBrowser(root: string): Promise<{
  cliBytes: Buffer
  sha256: string
  executablePath: string
}> {
  const executablePath = join(root, 'StubChrome')
  await writeFile(executablePath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(executablePath, 0o755)

  const cliScript = `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('0.43.0')
  process.exit(0)
}
if (args.includes('open')) {
  const url = args[args.indexOf('open') + 1]
  console.log(JSON.stringify({ success: true, data: { url, title: 'Loopback Fixture Page' } }))
  process.exit(0)
}
if (args.includes('snapshot')) {
  console.log(JSON.stringify({ success: true, data: { snapshot: '[heading] Public Notice [link ref=@e1]', refs: { e1: { text: 'Details', role: 'link' } } } }))
  process.exit(0)
}
if (args.includes('eval')) {
  console.log(JSON.stringify({ success: true, data: { result: 'https://www.lwpa.org.cn/' } }))
  process.exit(0)
}
if (args.includes('get')) {
  if (args.includes('text')) {
    console.log(JSON.stringify({ success: true, data: { text: 'Public grant guidelines 2026 published at 2026-03-01.' } }))
    process.exit(0)
  }
  if (args.includes('url')) {
    console.log(JSON.stringify({ success: true, data: { url: 'http://127.0.0.1/notice' } }))
    process.exit(0)
  }
  if (args.includes('title')) {
    console.log(JSON.stringify({ success: true, data: { title: 'Loopback Fixture Page' } }))
    process.exit(0)
  }
}
if (args.includes('tab')) {
  console.log(JSON.stringify({ success: true, data: { tabs: [{ id: 't1', url: 'http://127.0.0.1/notice', title: 'Loopback Fixture Page', active: true }] } }))
  process.exit(0)
}
if (args.includes('session')) {
  console.log(JSON.stringify({ success: true, data: {} }))
  process.exit(0)
}
console.log(JSON.stringify({ success: true, data: {} }))
`
  const cliBytes = Buffer.from(cliScript, 'utf8')
  const sha256 = createHash('sha256').update(cliBytes).digest('hex')
  return { cliBytes, sha256, executablePath }
}

export async function launchDesktopBrowserScaffold(options: {
  platformOverride: string
  downloadUrl?: string
  expectedBinarySha256?: string
  executablePath?: string
  withAskData?: boolean
} = { platformOverride: 'darwin-arm64' }): Promise<{
  scaffold: WebScaffold
  runtimeRoot: string
  root: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-db-'))
  const persistenceRoot = join(root, 'persistence')
  const storageRoot = join(root, 'storage')
  const workspaceCwd = join(root, 'workspace')
  const runtimeRoot = join(root, 'browser-runtime')
  await Promise.all([
    mkdir(persistenceRoot, { recursive: true }),
    mkdir(storageRoot, { recursive: true }),
    mkdir(workspaceCwd, { recursive: true }),
    mkdir(runtimeRoot, { recursive: true }),
  ])

  const patchPath = join(storageRoot, 'desktop-browser-test.patch.yml')
  const patchLines = [
    '- id: desktop-browser',
    '  config:',
    '    enabled: true',
    `    platformOverride: ${JSON.stringify(options.platformOverride)}`,
    '    browserOperation:',
    `      runtimeRoot: ${JSON.stringify(runtimeRoot)}`,
    '      headless: true',
  ]
  if (options.downloadUrl !== undefined) {
    patchLines.push(`      downloadUrl: ${JSON.stringify(options.downloadUrl)}`)
  }
  if (options.expectedBinarySha256 !== undefined) {
    patchLines.push(`      expectedBinarySha256: ${JSON.stringify(options.expectedBinarySha256)}`)
  }
  if (options.executablePath !== undefined) {
    patchLines.push(`      executablePath: ${JSON.stringify(options.executablePath)}`)
  }
  await writeFile(patchPath, patchLines.join('\n') + '\n', 'utf8')

  const extraOverlayPath = [
    ...(options.withAskData ? [DESKTOP_ASK_DATA_PKG + '/cordis.patch.yml'] : []),
    DESKTOP_BROWSER_PKG + '/cordis.patch.yml',
    patchPath,
  ]
  const extraInstallAnchors = [
    ...(options.withAskData ? [DESKTOP_ASK_DATA_PKG + '/package.json'] : []),
    DESKTOP_BROWSER_PKG + '/package.json',
  ]

  const scaffold = await launchWebScaffold({
    durableRoots: { persistenceRoot, storageRoot, workspaceCwd },
    sessionSearch: 'never',
    extraOverlayPath,
    extraInstallAnchors,
  })
  return { scaffold, runtimeRoot, root }
}

export async function installScriptAdapter(scaffold: WebScaffold, script: ScriptEntry[]): Promise<BrowserScriptAdapter> {
  const adapter = new BrowserScriptAdapter(script)
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([SCRIPT_PROVIDER], adapter), 'desktop-browser test adapter')
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: SCRIPT_PROVIDER, model: SCRIPT_MODEL })
  return adapter
}

export async function remoteDesktopBrowser<T>(
  scaffold: WebScaffold,
  method: 'getStatus' | 'prepare' | 'cancelPrepare',
): Promise<T> {
  return await scaffold.ctx.typertGateway.invoke({
    namespace: 'desktopBrowser',
    method,
    args: {},
  }) as T
}

export async function settleSession(scaffold: WebScaffold, sessionId: string): Promise<void> {
  const agent = scaffold.ctx.agents.get(SessionId(sessionId))
  if (agent === undefined) throw new Error(`no live agent for session ${sessionId}`)
  await agent.whenIdle()
  await scaffold.ctx.sessions.flush(agent.session)
}

export function nextRequestId(prefix: string): SessionRequestId {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}` as SessionRequestId
}

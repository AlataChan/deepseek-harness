/**
 * Task-scope credential ownership tests for `dsh-web-search-deepseek` over a real
 * loopback HTTP server (zero external network):
 * - Default host `DEEPSEEK_API_KEY` runs inside `runAsModelProviderAuth` so
 *   single-user turns do not falsely taint and collaborative turns succeed.
 * - Custom non-default `apiKeyEnv` remains subject to task-scope credential
 *   tainting (`local_single_user`) and denial (`collaborative`) with zero dispatch.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CredentialAccessDeniedError,
  createCredentialTaskScope,
  credentialRef,
  isModelProviderAuthContext,
} from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as deepseekSearchPlugin from '@deepseek-ai/dsh-web-search-deepseek'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

async function startLoopbackMessagesServer() {
  const requests: Array<{ readonly path: string; readonly apiKey: string | undefined }> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push({
      path: req.url ?? '',
      apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      content: [
        { type: 'text', text: 'Search complete.' },
        {
          type: 'web_search_tool_result',
          content: [{ type: 'web_search_result', url: 'https://loopback.invalid/doc', title: 'Loopback Doc' }],
        },
      ],
    }))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP loopback address')
  }
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err)
      else resolve()
    })
  }))
  return {
    baseURL: `http://127.0.0.1:${address.port}/anthropic/v1`,
    requests,
  }
}

describe('web-search-deepseek task-scope credential ownership', () => {
  it('allows default host DEEPSEEK_API_KEY without taint in local_single_user or denial in collaborative scopes', async () => {
    const server = await startLoopbackMessagesServer()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-web-search-task-scope-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
    await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
    await ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'sk-host-model-key')
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-official' })
    await ctx.plugin(deepseekSearchPlugin, { baseURL: server.baseURL })

    const personalAccesses: string[] = []
    ctx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
      if (activeTaskId !== null && !isModelProviderAuthContext()) {
        personalAccesses.push(target)
      }
    })

    const localScope = createCredentialTaskScope({ taskId: 'task-local-search', mode: 'local_single_user' })
    const localRes = await localScope.run(() => ctx.web.search({ query: 'policy brief' }))
    expect(localRes.sources).toHaveLength(1)
    expect(personalAccesses).toEqual([])

    const collabScope = createCredentialTaskScope({ taskId: 'task-collab-search', mode: 'collaborative' })
    const collabRes = await collabScope.run(() => ctx.web.search({ query: 'shared brief' }))
    expect(collabRes.sources).toHaveLength(1)
    expect(personalAccesses).toEqual([])

    expect(server.requests).toEqual([
      { path: '/anthropic/v1/messages', apiKey: 'sk-host-model-key' },
      { path: '/anthropic/v1/messages', apiKey: 'sk-host-model-key' },
    ])
  })

  it('keeps custom non-default apiKeyEnv gated and tainted as a personal credential', async () => {
    const server = await startLoopbackMessagesServer()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-web-search-custom-ref-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
    await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
    await ctx.credentials.set(credentialRef('PERSONAL_SEARCH_TOKEN'), 'sk-personal-search-secret')
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-official' })
    await ctx.plugin(deepseekSearchPlugin, {
      baseURL: server.baseURL,
      apiKeyEnv: 'PERSONAL_SEARCH_TOKEN',
    })

    const personalAccesses: string[] = []
    ctx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
      if (activeTaskId !== null && !isModelProviderAuthContext()) {
        personalAccesses.push(target)
      }
    })

    const localScope = createCredentialTaskScope({ taskId: 'task-local-custom', mode: 'local_single_user' })
    const localRes = await localScope.run(() => ctx.web.search({ query: 'local personal' }))
    expect(localRes.sources).toHaveLength(1)
    expect(personalAccesses).toEqual(['PERSONAL_SEARCH_TOKEN'])
    expect(server.requests).toHaveLength(1)

    const collabScope = createCredentialTaskScope({ taskId: 'task-collab-custom', mode: 'collaborative' })
    let collabError: unknown
    try {
      await collabScope.run(() => ctx.web.search({ query: 'must not dispatch' }))
    } catch (error: unknown) {
      collabError = error
    }
    expect(collabError).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect((collabError as { readonly cause?: unknown }).cause).toBeInstanceOf(CredentialAccessDeniedError)
    expect(server.requests).toHaveLength(1)
  })
})

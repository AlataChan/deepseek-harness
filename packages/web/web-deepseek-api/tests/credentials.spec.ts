/** API-key resolution for the Search and Fetch API providers through the credential and launch-environment planes. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
import * as webApiPlugin from '@deepseek-ai/dsh-web-deepseek-api'

const BASE = 'https://api.deepseek.test/v1/tools'

/** Stub the Search API and read back the bearer credential of every dispatched request. */
function captureAuthorization(): () => (string | null)[] {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
    JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } },
  ))
  vi.stubGlobal('fetch', fetchMock)
  return () => fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
}

/**
 * Mount the web seam and the plugin with a fixed launch environment, so no ambient key leaks in.
 * @param ctx - the root context.
 * @param config - plugin configuration.
 * @param environment - launch-environment variables.
 */
async function mount(ctx: Context, config: Record<string, unknown>, environment: Record<string, string>): Promise<void> {
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: environment }]))
  await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api' })
  await ctx.plugin(webApiPlugin, { baseURL: BASE, ...config })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('web-deepseek-api API-key resolution', () => {
  it('resolves the referenced credential for each request, so a stored or rotated key needs no restart', async () => {
    const authorization = captureAuthorization()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-web-deepseek-api-credentials-'))
    const ctx = new Context()
    try {
      await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
      await mount(ctx, {}, {})
      const missing = ctx.web.search({ query: 'missing' })
      await expect(missing).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      await expect(missing).rejects.toThrow(/"apiKey" in the web-deepseek-api config/)
      const ref = credentialRef('DEEPSEEK_API_KEY')
      await ctx.credentials.set(ref, 'stored-key')
      await ctx.web.search({ query: 'stored' })
      await ctx.credentials.set(ref, 'rotated-key')
      await ctx.web.search({ query: 'rotated' })
      expect(authorization()).toEqual(['Bearer stored-key', 'Bearer rotated-key'])
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['the default reference', {}, { DEEPSEEK_API_KEY: 'env-key' }, 'Bearer env-key'],
    ['a configured reference', { apiKeyEnv: 'SEARCH_API_KEY' }, { SEARCH_API_KEY: 'custom-key' }, 'Bearer custom-key'],
    ['an empty literal key', { apiKey: '' }, { DEEPSEEK_API_KEY: 'env-key' }, 'Bearer env-key'],
  ])('falls back to the launch environment for %s without a credentials service', async (_case, config, environment, expected) => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      await mount(ctx, config, environment)
      await ctx.web.search({ query: 'q' })
      expect(authorization()).toEqual([expected])
    } finally { await ctx.fiber.dispose() }
  })

  it('treats an empty environment value as missing', async () => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      await mount(ctx, {}, { DEEPSEEK_API_KEY: '' })
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      expect(authorization()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('treats an empty credential value as missing', async () => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      ctx.provide('credentials', { resolve: async () => ({ value: '' }) } as never)
      await mount(ctx, {}, {})
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      expect(authorization()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('runs default DEEPSEEK_API_KEY inside runAsModelProviderAuth over loopback while keeping custom apiKeyEnv gated', async () => {
    const hits: Array<{ readonly path: string; readonly auth: string | undefined }> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      hits.push({
        path: req.url ?? '',
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      })
      if (req.url === '/v1/tools/fetch') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: '# Loopback Fetch Page\n' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        results: [{ title: 'Loopback Result', url: 'https://loopback.invalid/r', snippet: 'snippet', date: null }],
      }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('Expected TCP loopback address')
    const baseURL = `http://127.0.0.1:${addr.port}/v1/tools`

    const dir = await mkdtemp(join(tmpdir(), 'dsh-web-deepseek-api-task-scope-'))
    const ctx = new Context()
    try {
      ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
      await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
      await ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'sk-host-web-api-key')
      await ctx.credentials.set(credentialRef('PERSONAL_WEB_API_KEY'), 'sk-personal-web-api-key')
      await ctx.plugin(WebRuntime, {
        searchProvider: 'deepseek-search-api',
        fetchProvider: 'deepseek-fetch-api',
      })
      await ctx.plugin(webApiPlugin, { baseURL })

      const personalAccesses: string[] = []
      ctx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
        if (activeTaskId !== null && !isModelProviderAuthContext()) {
          personalAccesses.push(target)
        }
      })

      const localScope = createCredentialTaskScope({ taskId: 'task-web-api-local', mode: 'local_single_user' })
      const pSearch = await localScope.run(() => ctx.web.search({ query: 'local search' }))
      const pFetch = await localScope.run(() => ctx.web.fetch({ url: 'https://loopback.invalid/page' }))
      expect(pSearch.sources).toHaveLength(1)
      expect(pFetch.body).toEqual({ kind: 'text', content: '# Loopback Fetch Page\n' })
      expect(personalAccesses).toEqual([])

      const collabScope = createCredentialTaskScope({ taskId: 'task-web-api-collab', mode: 'collaborative' })
      const cSearch = await collabScope.run(() => ctx.web.search({ query: 'collab search' }))
      const cFetch = await collabScope.run(() => ctx.web.fetch({ url: 'https://loopback.invalid/page' }))
      expect(cSearch.sources).toHaveLength(1)
      expect(cFetch.body).toEqual({ kind: 'text', content: '# Loopback Fetch Page\n' })
      expect(personalAccesses).toEqual([])
      expect(hits).toHaveLength(4)
      expect(hits.every(h => h.auth === 'Bearer sk-host-web-api-key')).toBe(true)

      // Negative control: custom non-default apiKeyEnv remains gated/tainted.
      const customCtx = new Context()
      try {
        customCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
        await customCtx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
        await customCtx.plugin(WebRuntime, {
          searchProvider: 'deepseek-search-api',
          fetchProvider: 'deepseek-fetch-api',
        })
        await customCtx.plugin(webApiPlugin, { baseURL, apiKeyEnv: 'PERSONAL_WEB_API_KEY' })

        const customAccesses: string[] = []
        customCtx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
          if (activeTaskId !== null && !isModelProviderAuthContext()) {
            customAccesses.push(target)
          }
        })

        const customLocal = createCredentialTaskScope({ taskId: 'task-web-api-custom-local', mode: 'local_single_user' })
        await customLocal.run(() => customCtx.web.search({ query: 'custom local' }))
        expect(customAccesses).toEqual(['PERSONAL_WEB_API_KEY'])
        expect(hits).toHaveLength(5)

        const customCollab = createCredentialTaskScope({ taskId: 'task-web-api-custom-collab', mode: 'collaborative' })
        let searchErr: unknown
        try {
          await customCollab.run(() => customCtx.web.search({ query: 'custom collab' }))
        } catch (error: unknown) {
          searchErr = error
        }
        expect(searchErr).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
        expect((searchErr as { readonly cause?: unknown }).cause).toBeInstanceOf(CredentialAccessDeniedError)
        let fetchErr: unknown
        try {
          await customCollab.run(() => customCtx.web.fetch({ url: 'https://loopback.invalid/page' }))
        } catch (error: unknown) {
          fetchErr = error
        }
        expect(fetchErr).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
        expect((fetchErr as { readonly cause?: unknown }).cause).toBeInstanceOf(CredentialAccessDeniedError)
        expect(hits).toHaveLength(5)
      } finally {
        await customCtx.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
      await rm(dir, { recursive: true, force: true })
    }
  })
})

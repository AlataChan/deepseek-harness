import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime, {
  WebError,
  type WebFetchProvider,
  type WebFetchResult,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
} from '@deepseek-ai/dsh-web'

/** A scripted search provider for contract tests. */
function makeSearchProvider(
  id: string,
  available: boolean,
  search: (request: WebSearchRequest) => Promise<WebSearchResult>,
): WebSearchProvider {
  return { id, available: () => available, search: request => search(request) }
}

function makeFetchProvider(id: string, available: boolean, result: WebFetchResult): WebFetchProvider {
  return { id, available: () => available, fetch: () => Promise.resolve(result) }
}

const available = true
const unavailable = false

function searchResult(marker: string, overrides: Partial<WebSearchResult> = {}): WebSearchResult {
  return { content: marker, sources: [], truncated: false, ...overrides }
}

function fetchResult(marker: string): WebFetchResult {
  return { url: 'https://example.com', statusCode: 200, body: { kind: 'text', content: marker }, truncated: false }
}

/** Mount a WebRuntime on a fresh root context with the given config. */
async function mountWeb(config: { searchProvider?: string; fetchProvider?: string } = {}): Promise<{ ctx: Context; web: WebRuntime }> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, config)
  return { ctx, web: ctx.web }
}

describe('WebRuntime registration', () => {
  it('registers a search provider and unregisters it via the returned disposer', async () => {
    const { web } = await mountWeb()

    const dispose = web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'exa' })

    dispose()
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_UNAVAILABLE' }))
  })

  it('throws WEB_DUPLICATE_PROVIDER on a duplicate search id', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    expect(() => web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa')))))
      .toThrow(expect.objectContaining({ code: 'WEB_DUPLICATE_PROVIDER' }))
  })

  it('keeps search and fetch id namespaces independent', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('shared', available, () => Promise.resolve(searchResult('shared'))))
    expect(() => web.registerFetchProvider(makeFetchProvider('shared', available, fetchResult('shared')))).not.toThrow()
  })

  it('disposes provider registrations when the contributing fiber is disposed (HMR safety)', async () => {
    const { ctx, web } = await mountWeb()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    }, { inject: ['web'] }))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'exa' })
    await fiber.dispose()
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_UNAVAILABLE' }))
  })
})

describe('WebRuntime execution resolution', () => {
  it('throws WEB_PROVIDER_UNAVAILABLE when nothing is registered', async () => {
    const { web } = await mountWeb()
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_UNAVAILABLE' }))
  })

  it('throws WEB_PROVIDER_UNAVAILABLE when providers exist but none are usable', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_UNAVAILABLE' }))
  })

  it('throws WEB_PROVIDER_CONFIGURED_MISSING for an unregistered configured id', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('throws WEB_PROVIDER_CONFIGURED_UNAVAILABLE for an unusable configured id', async () => {
    const { web } = await mountWeb({ searchProvider: 'exa' })
    web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' }))
  })

  it('throws WEB_PROVIDER_AMBIGUOUS rather than picking by order', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_AMBIGUOUS' }))
  })

  it('runs the configured provider even when another usable provider is registered', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'perplexity' })
  })

  it('ignores unusable providers when auto-selecting', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', unavailable, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'exa' })
  })

  it('does not let registration order change auto-selection', async () => {
    const a = await mountWeb()
    a.web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    a.web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(a.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'perplexity' })

    const b = await mountWeb()
    b.web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    b.web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    await expect(b.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'perplexity' })
  })

  it('runs the selected provider and returns its result', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(
      searchResult('exa', { content: 'answer', sources: [{ url: 'https://a' }] }),
    )))
    const result = await web.search({ query: 'q' })
    expect(result.content).toBe('answer')
    expect(result.sources).toEqual([{ url: 'https://a' }])
  })

  it('propagates the abort signal to the provider', async () => {
    const { web } = await mountWeb()
    const seen: (AbortSignal | undefined)[] = []
    web.registerSearchProvider({
      id: 'exa',
      available: () => available,
      search: (_request, signal) => { seen.push(signal); return Promise.resolve(searchResult('exa')) },
    })
    const controller = new AbortController()
    await web.search({ query: 'q' }, controller.signal)
    expect(seen[0]).toBe(controller.signal)
  })
})

describe('WebRuntime maxResults enforcement', () => {
  it('truncates sources and sets truncated when a provider over-returns', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }, { url: 'https://2' }, { url: 'https://3' }],
    }))))
    const result = await web.search({ query: 'q', maxResults: 2 })
    expect(result.sources).toHaveLength(2)
    expect(result.truncated).toBe(true)
  })

  it('leaves truncated false when within the bound', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }],
    }))))
    const result = await web.search({ query: 'q', maxResults: 8 })
    expect(result.sources).toHaveLength(1)
    expect(result.truncated).toBe(false)
  })

  it('does not bound when maxResults is omitted', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }, { url: 'https://2' }],
    }))))
    const result = await web.search({ query: 'q' })
    expect(result.sources).toHaveLength(2)
    expect(result.truncated).toBe(false)
  })
})

describe('WebRuntime fetch capability', () => {
  it('resolves and runs the fetch provider independently of search', async () => {
    const { web } = await mountWeb()
    web.registerFetchProvider(makeFetchProvider('http', available, fetchResult('http')))
    const result = await web.fetch({ url: 'https://example.com' })
    expect(result.body.content).toBe('http')
    expect(result.statusCode).toBe(200)
  })

  it('throws WEB_PROVIDER_UNAVAILABLE for fetch when no fetch provider is registered', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.fetch({ url: 'https://example.com' })).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_PROVIDER_UNAVAILABLE' }),
    )
  })
})

describe('WebError', () => {
  it('is a HarnessError carrying its code', () => {
    const error = new WebError('boom', 'WEB_INVALID_URL')
    expect(error.code).toBe('WEB_INVALID_URL')
    expect(error.name).toBe('WebError')
  })
})

describe('live provider selection', () => {
  it('applies a saved search and fetch selection to the next operation without remounting', async () => {
    const { liveConfig } = await import('../../../settings/settings/tests/live-config.ts')
    const ctx = new Context()
    try {
      const live = await liveConfig(ctx, WebRuntime, { searchProvider: 'first', fetchProvider: 'first' })
      const fiber = live.fiber
      for (const id of ['first', 'second']) {
        ctx.web.registerSearchProvider(makeSearchProvider(id, true, () => Promise.resolve(searchResult(id))))
        ctx.web.registerFetchProvider(makeFetchProvider(id, true, fetchResult(id)))
      }
      await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'first' })
      await expect(ctx.web.fetch({ url: 'https://example.com' })).resolves.toMatchObject({ body: { content: 'first' } })
      await live.update({ searchProvider: 'second', fetchProvider: 'second' })
      expect(Object.is(live.entry.fiber, fiber)).toBe(true)
      await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'second' })
      await expect(ctx.web.fetch({ url: 'https://example.com' })).resolves.toMatchObject({ body: { content: 'second' } })
    } finally { await ctx.fiber.dispose() }
  })
})

describe('non-network readiness inspection and dispatch waterfall', () => {
  it('inspects search and fetch provider registration, configuration, ambiguity, and credential presence', async () => {
    const { web } = await mountWeb({ searchProvider: 'missing-search', fetchProvider: 'unavail-fetch' })
    expect(await web.inspectSearchReadiness()).toMatchObject({
      capability: 'search',
      ready: false,
      registered: false,
      configured: false,
      configuredProviderId: 'missing-search',
      code: 'WEB_PROVIDER_CONFIGURED_MISSING',
    })
    web.registerFetchProvider({
      id: 'unavail-fetch',
      available: () => false,
      inspectReadiness: () => ({
        configured: false,
        credentialRequired: true,
        credentialPresent: false,
        credentialRef: 'FETCH_KEY',
        reason: 'missing config',
      }),
      fetch: async () => fetchResult('unavail-fetch'),
    })
    expect(await web.inspectFetchReadiness()).toMatchObject({
      capability: 'fetch',
      ready: false,
      providerId: 'unavail-fetch',
      registered: true,
      configured: false,
      credentialRequired: true,
      credentialPresent: false,
      credentialRef: 'FETCH_KEY',
      code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
      reason: 'missing config',
    })

    const { web: autoWeb } = await mountWeb()
    expect(await autoWeb.inspectSearchReadiness()).toMatchObject({
      ready: false,
      registered: false,
      code: 'WEB_PROVIDER_UNAVAILABLE',
    })
    expect(await autoWeb.inspectFetchReadiness()).toMatchObject({
      ready: false,
      registered: false,
      code: 'WEB_PROVIDER_UNAVAILABLE',
    })
    autoWeb.registerSearchProvider({
      id: 'no-cred',
      available: () => true,
      inspectReadiness: async () => ({
        configured: true,
        credentialRequired: true,
        credentialPresent: false,
        credentialRef: 'SEARCH_KEY',
      }),
      search: async () => searchResult('no-cred'),
    })
    expect(await autoWeb.inspectSearchReadiness()).toMatchObject({
      ready: false,
      providerId: 'no-cred',
      registered: true,
      configured: true,
      credentialRequired: true,
      credentialPresent: false,
      credentialRef: 'SEARCH_KEY',
      code: 'WEB_PROVIDER_CREDENTIAL_MISSING',
    })
    autoWeb.registerSearchProvider({
      id: 'second',
      available: () => true,
      search: async () => searchResult('second'),
    })
    expect(await autoWeb.inspectSearchReadiness()).toMatchObject({
      ready: false,
      registered: true,
      code: 'WEB_PROVIDER_AMBIGUOUS',
    })

    const { web: readyWeb } = await mountWeb({ searchProvider: 'bad-cfg', fetchProvider: 'plain' })
    readyWeb.registerSearchProvider({
      id: 'bad-cfg',
      available: () => true,
      inspectReadiness: () => ({
        configured: false,
        credentialRequired: false,
        credentialPresent: true,
      }),
      search: async () => searchResult('bad-cfg'),
    })
    expect(await readyWeb.inspectSearchReadiness()).toMatchObject({
      ready: false,
      providerId: 'bad-cfg',
      configured: false,
      code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
    })
    readyWeb.registerFetchProvider(makeFetchProvider('plain', true, fetchResult('plain')))
    expect(await readyWeb.inspectFetchReadiness()).toMatchObject({
      ready: true,
      providerId: 'plain',
      registered: true,
      configured: true,
      credentialRequired: false,
      credentialPresent: true,
      credentialRef: null,
      code: null,
      reason: null,
    })

    const { web: unavailPlain } = await mountWeb({ fetchProvider: 'offline' })
    unavailPlain.registerFetchProvider(makeFetchProvider('offline', false, fetchResult('offline')))
    expect(await unavailPlain.inspectFetchReadiness()).toMatchObject({
      ready: false,
      providerId: 'offline',
      code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
    })
  })

  it('routes search and fetch dispatch through web/search and web/fetch waterfalls', async () => {
    const { ctx, web } = await mountWeb({ searchProvider: 's1', fetchProvider: 'f1' })
    const searchSpy = vi.fn(async () => searchResult('s1'))
    const fetchSpy = vi.fn(async () => fetchResult('f1'))
    web.registerSearchProvider(makeSearchProvider('s1', true, searchSpy))
    web.registerFetchProvider({ id: 'f1', available: () => true, fetch: fetchSpy })

    const seen: string[] = []
    ctx.on('web/search', (dispatch, next) => {
      seen.push(`search:${dispatch.providerId}:${dispatch.request.query}`)
      if (dispatch.request.query === 'blocked') {
        throw new WebError('denied by policy', 'WEB_AUTHORIZATION_DENIED')
      }
      return next()
    })
    ctx.on('web/fetch', (dispatch, next) => {
      seen.push(`fetch:${dispatch.providerId}:${dispatch.request.url}`)
      if (dispatch.request.url.includes('blocked')) {
        throw new WebError('denied by policy', 'WEB_AUTHORIZATION_DENIED')
      }
      return next()
    })

    const controller = new AbortController()
    await expect(web.search({ query: 'allowed' }, controller.signal)).resolves.toMatchObject({ content: 's1' })
    await expect(web.search({ query: 'blocked' })).rejects.toMatchObject({ code: 'WEB_AUTHORIZATION_DENIED' })
    await expect(web.fetch({ url: 'https://example.org/ok' }, controller.signal)).resolves.toMatchObject({ body: { content: 'f1' } })
    await expect(web.fetch({ url: 'https://example.org/blocked' })).rejects.toMatchObject({ code: 'WEB_AUTHORIZATION_DENIED' })
    expect(searchSpy).toHaveBeenCalledOnce()
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(seen).toEqual([
      'search:s1:allowed',
      'search:s1:blocked',
      'fetch:f1:https://example.org/ok',
      'fetch:f1:https://example.org/blocked',
    ])
  })

  it('forwards waterfall-replaced canonical requests without mutating caller inputs and keeps the stricter maxResults bound', async () => {
    const { ctx, web } = await mountWeb({ searchProvider: 's1', fetchProvider: 'f1' })
    const searchSpy = vi.fn(async (request: WebSearchRequest) => searchResult(request.query, {
      sources: [
        { url: 'https://example.org/1' },
        { url: 'https://example.org/2' },
        { url: 'https://example.org/3' },
        { url: 'https://example.org/4' },
      ],
    }))
    const fetchSpy = vi.fn(async (request: { readonly url: string }) => fetchResult(request.url))
    web.registerSearchProvider(makeSearchProvider('s1', true, searchSpy))
    web.registerFetchProvider({ id: 'f1', available: () => true, fetch: fetchSpy })

    let overrideMaxResults: number | undefined | 'omit'
    ctx.on('web/search', (dispatch, next) => {
      const canonical = dispatch.request.query.replace(/\s+/g, ' ').trim()
      dispatch.request = overrideMaxResults === 'omit'
        ? { query: canonical }
        : {
          query: canonical,
          ...(overrideMaxResults !== undefined
            ? { maxResults: overrideMaxResults }
            : dispatch.request.maxResults !== undefined
              ? { maxResults: dispatch.request.maxResults }
              : {}),
        }
      return next()
    })
    ctx.on('web/fetch', (dispatch, next) => {
      const parsed = new URL(dispatch.request.url.trim())
      parsed.hash = ''
      dispatch.request = { url: parsed.href }
      return next()
    })

    // 1. Frozen caller request with padded query and maxResults=3, listener preserves maxResults -> capped at 3.
    const frozenSearch = Object.freeze({ query: '  climate   2026  ', maxResults: 3 })
    const preserved = await web.search(frozenSearch)
    expect(frozenSearch.query).toBe('  climate   2026  ')
    expect(searchSpy).toHaveBeenLastCalledWith({ query: 'climate 2026', maxResults: 3 })
    expect(preserved.sources).toHaveLength(3)
    expect(preserved.truncated).toBe(true)

    // 2. Listener narrows maxResults below caller bound -> stricter bound (2) wins.
    overrideMaxResults = 2
    const narrowed = await web.search({ query: '  narrow   bound ', maxResults: 4 })
    expect(searchSpy).toHaveBeenLastCalledWith({ query: 'narrow bound', maxResults: 2 })
    expect(narrowed.sources).toHaveLength(2)
    expect(narrowed.truncated).toBe(true)

    // 3. Listener attempts to widen or drop caller maxResults -> caller bound (2) still enforced.
    overrideMaxResults = 10
    const cannotWiden = await web.search({ query: '  keep   caller ', maxResults: 2 })
    expect(cannotWiden.sources).toHaveLength(2)
    expect(cannotWiden.truncated).toBe(true)

    overrideMaxResults = 'omit'
    const cannotDrop = await web.search({ query: '  keep   dropped ', maxResults: 2 })
    expect(cannotDrop.sources).toHaveLength(2)
    expect(cannotDrop.truncated).toBe(true)

    // 4. Caller omits maxResults, listener sets maxResults=2 -> listener bound enforced.
    overrideMaxResults = 2
    const listenerBound = await web.search({ query: '  listener   cap ' })
    expect(listenerBound.sources).toHaveLength(2)
    expect(listenerBound.truncated).toBe(true)

    // 5. Neither sets maxResults -> uncapped.
    overrideMaxResults = undefined
    const uncapped = await web.search({ query: '  no   cap ' })
    expect(uncapped.sources).toHaveLength(4)
    expect(uncapped.truncated).toBe(false)

    // 6. Frozen caller fetch request with whitespace, uppercase host, default port, and fragment -> canonical URL forwarded.
    const frozenFetch = Object.freeze({ url: '  HTTPS://EXAMPLE.ORG:443/report#frag  ' })
    const fetched = await web.fetch(frozenFetch)
    expect(frozenFetch.url).toBe('  HTTPS://EXAMPLE.ORG:443/report#frag  ')
    expect(fetchSpy).toHaveBeenCalledWith({ url: 'https://example.org/report' }, undefined)
    expect(fetched.body.content).toBe('https://example.org/report')
  })
})

/**
 * Keyless qualification fixture plugin providing synthetic Feishu WS/HTTP I/O to the
 * unmodified shipped `im-ingress` plugin via `ctx.imIngressExternalFixture`.
 * Never overrides `im-ingress` config, tenant endpoints, Unix sockets, or route IPC policy.
 */
import assert from 'node:assert/strict'

export const name = 'cloud-route-ingress-fixture'

/** Provide narrow synthetic Feishu I/O for `--network none` while leaving shipped `im-ingress` config untouched. */
export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, `Tool-free ingress mounted ${service}`)
  }
  const fetchFn = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-token', expire: 7200 })
    }
    return Response.json({ code: 0, msg: 'ok', data: {} })
  }
  ctx.provide('imIngressExternalFixture', {
    feishu: {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => ({
          register() { return this },
          invoke: async () => ({ code: 0 }),
        }),
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
      },
    },
  })
}

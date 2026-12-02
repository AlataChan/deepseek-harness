/** Qualification-only Cordis provider: mounts the built im-ingress plugin with synthetic Feishu WS/HTTP while keeping real Unix-socket IPC and route IPC intact. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT
if (!artifact) throw new Error('Missing installed qualification artifact')
const installed = path => pathToFileURL(join(artifact, 'node_modules', path)).href
const { apply: mountIngress } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/ingress-plugin.js'))
const { EventDispatcher } = await import(installed('@larksuiteoapi/node-sdk/lib/index.js'))

export const name = 'cloud-route-ingress-qualification'
export const inject = ['storage']

/** Mount real im-ingress without overriding TenantIpcClient or IngressRouteIpcServer; only external Feishu I/O is stubbed for --network none. */
export async function apply(ctx, config) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, `Tool-free ingress mounted ${service}`)
  }
  const dispatcher = new EventDispatcher({})
  const fetchFn = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'synthetic-token', expire: 7200 })
    }
    return Response.json({ code: 0, msg: 'ok', data: {} })
  }
  await mountIngress(ctx, config, {
    feishu: {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => dispatcher,
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
      },
    },
  })
}

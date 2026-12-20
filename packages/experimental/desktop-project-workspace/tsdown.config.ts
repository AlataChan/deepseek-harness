import { clientBundle } from '../../client/tsdown.client.ts'

const SHARED_MENTIONS_ENTRY = '@deepseek-ai/dsh-experimental-project-workspace/mentions'

const base = clientBundle(
  '@deepseek-ai/dsh-experimental-desktop-project-workspace',
  ['lib/types/index.js'],
  { hostPhase: true },
)

export default (inlineConfig: Parameters<typeof base>[0]) =>
  base(inlineConfig).map((config) => {
    if (config.platform !== 'browser' || !Array.isArray(config.plugins)) return config
    return {
      ...config,
      plugins: config.plugins.map((plugin) => {
        if (
          plugin !== null
          && typeof plugin === 'object'
          && 'name' in plugin
          && plugin.name === 'dsh-client-bundle-purity'
          && 'resolveId' in plugin
          && typeof plugin.resolveId === 'function'
        ) {
          const originalResolveId = plugin.resolveId as (source: string) => unknown
          return {
            ...plugin,
            resolveId(source: string) {
              // Inline the pure zero-dependency mention parser/serializer from
              // the companion seam so Host and Client share one source of truth.
              if (source === SHARED_MENTIONS_ENTRY) return null
              return originalResolveId(source)
            },
          }
        }
        return plugin
      }),
    }
  })

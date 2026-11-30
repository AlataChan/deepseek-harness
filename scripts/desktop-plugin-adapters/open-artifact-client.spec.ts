import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { removeFixtureSafely } from '../test-fixture-cleanup.ts'
import {
  exportPluginsManifest,
  fetchPlugin,
  installPluginIntoProfile,
  readPinFile,
} from '../seed-desktop-profile-plugin.mjs'
import {
  OPEN_ARTIFACT_CLIENT_SHA256,
  OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
  adaptOpenArtifact,
  patchOpenArtifactClientSource,
} from './open-artifact.mjs'

const fixtures: string[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) removeFixtureSafely(fixture)
})

const SHIPPED = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-app',
]

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function resolveRealOpenArtifactTarball(): string | undefined {
  const candidates = [
    process.env['DSH_OPEN_ARTIFACT_TARBALL'],
    join(process.cwd(), 'dist', '.cache', 'profile-plugins', 'dsh-open-artifact-0.17.0.tgz'),
    '/Users/apple/.local/share/dsh-worktree-archives/2026-11-30T081818Z/detached-artifact-release/artifacts/dist/.cache/profile-plugins/dsh-open-artifact-0.17.0.tgz',
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
  return candidates.find(candidate => existsSync(candidate))
}

const SYNTHETIC_CLIENT = [
  '// open-artifact 0.17.0 fixture',
  '\t\tvar zh = {',
  '\t\t  panel: "Open Artifact",',
  '\t\t  title: "Open Artifact",',
  '\t\t  "time.locale": "zh-CN",',
  '\t\t  search: "搜索作品",',
  '\t\t  "update.one": "把 Open Artifact 更新到 {version}",',
  '\t\t};',
  '\t\tvar en = {',
  '\t\t  panel: "Open Artifact",',
  '\t\t  title: "Open Artifact",',
  '\t\t  "time.locale": "en",',
  '\t\t  search: "Search artifacts",',
  '\t\t};',
  '\t\tvar PANEL_ID = "open-artifact";',
  '\t\tfunction apiFetch(url) { return fetch(routeUrl(url)); }',
  '\t\tfunction apiEvents(url) { return new EventSource(routeUrl(url)); }',
  '',
].join('\n')

describe('open-artifact scoped desktop adapter', () => {
  it('patches only zh.panel and zh.title to 产品库 while preserving en, PANEL_ID, transport, and other strings', () => {
    const patched = patchOpenArtifactClientSource(SYNTHETIC_CLIENT, {
      expectedSha256: sha256(SYNTHETIC_CLIENT),
    })
    expect(patched).toContain('\t\tvar zh = {\n\t\t  panel: "产品库",\n\t\t  title: "产品库",\n\t\t  "time.locale": "zh-CN",')
    expect(patched).toContain('\t\tvar en = {\n\t\t  panel: "Open Artifact",\n\t\t  title: "Open Artifact",\n\t\t  "time.locale": "en",')
    expect(patched).toContain('\t\tvar PANEL_ID = "open-artifact";')
    expect(patched).toContain('search: "搜索作品",')
    expect(patched).toContain('"update.one": "把 Open Artifact 更新到 {version}",')
    expect(patched).toContain('fetch(routeUrl(url))')
    expect(patched).toContain('new EventSource(routeUrl(url))')
    expect(patched).not.toContain('artifactDesktopTransport')
    expect(patched).not.toContain('desktop/openArtifactRoute')
  })

  it('rejects tampered bytes, double-patching, and missing or ambiguous replacement targets', () => {
    expect(() => patchOpenArtifactClientSource(SYNTHETIC_CLIENT)).toThrow(/unmodified 0\.17\.0 client/)

    const missingZh = SYNTHETIC_CLIENT.replace('panel: "Open Artifact",', 'panel: "Other",')
    expect(() => patchOpenArtifactClientSource(missingZh, {
      expectedSha256: sha256(missingZh),
    })).toThrow(/could not find zh panel\/title target/)

    const duplicateZh = `${SYNTHETIC_CLIENT}\n${[
      '\t\tvar zh = {',
      '\t\t  panel: "Open Artifact",',
      '\t\t  title: "Open Artifact",',
      '\t\t  "time.locale": "zh-CN",',
    ].join('\n')}\n`
    expect(() => patchOpenArtifactClientSource(duplicateZh, {
      expectedSha256: sha256(duplicateZh),
    })).toThrow(/ambiguous zh panel\/title target/)

    const missingEn = SYNTHETIC_CLIENT.replace('var en = {', 'var enMissing = {')
    expect(() => patchOpenArtifactClientSource(missingEn, {
      expectedSha256: sha256(missingEn),
    })).toThrow(/could not find en panel\/title block/)

    const missingPanelId = SYNTHETIC_CLIENT.replace('var PANEL_ID = "open-artifact";', 'var PANEL_ID = "other";')
    expect(() => patchOpenArtifactClientSource(missingPanelId, {
      expectedSha256: sha256(missingPanelId),
    })).toThrow(/could not find PANEL_ID declaration/)
  })

  it('pins dsh-open-artifact@0.17.0 with defaultEnabled: false in desktop-profile-plugins.json', () => {
    const pinFile = readPinFile()
    const pin = pinFile.plugins.find(entry => entry.name === 'dsh-open-artifact')
    expect(pin).toEqual({
      name: 'dsh-open-artifact',
      version: '0.17.0',
      defaultEnabled: false,
    })
    const out = mkdtempSync(join(tmpdir(), 'dsh-oa-manifest-'))
    fixtures.push(out)
    const manifest = exportPluginsManifest(pinFile, out)
    expect(manifest.plugins['dsh-open-artifact']).toEqual({
      version: '0.17.0',
      defaultEnabled: false,
    })
  })

  const realTarball = resolveRealOpenArtifactTarball()
  it.runIf(realTarball !== undefined)(
    'patches unmodified 0.17.0 bytes once through fetchPlugin, verifies runtime zh/en dicts, and honors opt-in and refresh seeding',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'dsh-oa-real-'))
      fixtures.push(root)
      const cacheDir = join(root, 'cache')
      const stageOut = join(root, 'staged')
      mkdirSync(cacheDir, { recursive: true })
      copyFileSync(realTarball!, join(cacheDir, 'dsh-open-artifact-0.17.0.tgz'))

      const pinFile = readPinFile()
      const pin = pinFile.plugins.find(entry => entry.name === 'dsh-open-artifact')!

      // 1. Real seeder fetch invokes the adapter exactly once on pristine 0.17.0 bytes.
      const stagedDir = fetchPlugin(pin, stageOut, { cacheDir })
      const patchedClientPath = join(stagedDir, 'lib', 'client.js')
      const patchedSource = readFileSync(patchedClientPath, 'utf8')
      expect(sha256(patchedSource)).toBe(OPEN_ARTIFACT_PATCHED_CLIENT_SHA256)
      expect(sha256(patchedSource)).not.toBe(OPEN_ARTIFACT_CLIENT_SHA256)
      // Running adaptOpenArtifact a second time fails loud on already-patched bytes.
      expect(() => adaptOpenArtifact(stagedDir)).toThrow(/unmodified 0\.17\.0 client/)
      // Zero archived transport/carrier rewrites were introduced.
      expect(patchedSource).not.toContain('artifactDesktopTransport')
      expect(patchedSource).not.toContain('openArtifactInSystemBrowser')
      expect(patchedSource).not.toContain('desktop/openArtifactRoute')
      // Packaged Motion runtime stays intact.
      expect(existsSync(join(stagedDir, 'vendor', 'artifact-types', 'motion', 'artifact-type.json'))).toBe(true)

      // 2. Load the actual patched 0.17.0 DSH client bundle and verify live zh/en dictionaries and PANEL_ID.
      const registeredLocales = new Map<string, { zh: Record<string, string>; en: Record<string, string> }>()
      const registeredSlots: Array<{ name: string; id?: string; key?: string; label?: () => string }> = []
      let loadedModule: { PANEL_ID: string; apply: (ctx: unknown) => void } | undefined
      const fakeRequire = (id: string) => {
        if (id === 'react') {
          return {
            createContext: () => ({ Provider: () => null }),
            useContext: () => ({}),
            useEffect: () => {},
            useMemo: (fn: () => unknown) => fn(),
            useRef: (value: unknown) => ({ current: value }),
            useState: (value: unknown) => [value, () => {}],
            useCallback: (fn: unknown) => fn,
            useSyncExternalStore: () => ({}),
          }
        }
        if (id === 'react/jsx-runtime') {
          return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
        }
        return {}
      }
      const sandbox: Record<string, unknown> = {
        __ModuleLoader__: {
          load: (entry: { id: string; factory: (req: typeof fakeRequire) => { PANEL_ID: string; apply: (ctx: unknown) => void } }) => {
            expect(entry.id).toBe('dsh-open-artifact')
            loadedModule = entry.factory(fakeRequire)
          },
        },
        console,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        AbortController,
        AbortSignal,
        Blob,
        Uint8Array,
        Headers,
        Response,
        fetch: () => Promise.resolve(new Response('{}')),
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        location: new URL('http://localhost:3000/'),
        navigator: { userAgent: 'vitest' },
        document: {
          head: { appendChild: () => {} },
          getElementById: () => null,
          querySelector: () => null,
          createElement: () => ({ id: '', dataset: {}, textContent: '', setAttribute: () => {}, remove: () => {} }),
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      }
      sandbox['window'] = sandbox
      sandbox['globalThis'] = sandbox
      runInNewContext(patchedSource, sandbox)
      expect(loadedModule).toBeDefined()
      const exported = loadedModule!
      expect(exported.PANEL_ID).toBe('open-artifact')

      let activeLocale: 'zh' | 'en' = 'zh'
      const cleanups: Array<() => void> = []
      const fakeCtx = {
        effect: (fn: () => unknown) => {
          const dispose = fn()
          if (typeof dispose === 'function') cleanups.push(dispose as () => void)
        },
        inject: () => {},
        get: () => undefined,
        uiConversation: {
          events: { register: () => () => {} },
        },
        locale: {
          register: (ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }) => {
            registeredLocales.set(ns, dicts)
            return () => {}
          },
          bind: (ns: string) => (key: string) => registeredLocales.get(ns)?.[activeLocale]?.[key] ?? key,
        },
        slots: {
          inject: (_slot: string, factory: () => unknown) => { factory() },
          register: (meta: { name: string; id?: string; key?: string; label?: () => string }) => {
            registeredSlots.push(meta)
            return () => {}
          },
        },
      }
      exported.apply(fakeCtx)

      const mainDict = registeredLocales.get('open-artifact')
      expect(mainDict).toBeDefined()
      expect(mainDict!.zh['panel']).toBe('产品库')
      expect(mainDict!.zh['title']).toBe('产品库')
      expect(mainDict!.zh['search']).toBe('搜索作品')
      expect(mainDict!.en['panel']).toBe('Open Artifact')
      expect(mainDict!.en['title']).toBe('Open Artifact')
      expect(mainDict!.en['search']).toBe('Search artifacts')

      const sidebarEntry = registeredSlots.find(slot => slot.name === 'sidebar.panellist')
      expect(sidebarEntry?.id).toBe('open-artifact')
      activeLocale = 'zh'
      expect(sidebarEntry?.label?.()).toBe('产品库')
      activeLocale = 'en'
      expect(sidebarEntry?.label?.()).toBe('Open Artifact')
      for (const cleanup of cleanups) cleanup()

      // 3. Brand-new profile: opt-in (installed in node_modules with patched bytes, omitted from bundles).
      const freshProfile = join(root, 'fresh-profile')
      const defaultEnabled = pin.defaultEnabled ?? true
      expect(defaultEnabled).toBe(false)
      installPluginIntoProfile(stagedDir, freshProfile, SHIPPED, { defaultEnabled })
      const freshManifest = JSON.parse(readFileSync(join(freshProfile, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
        dsh: { profile: { bundles: string[] } }
      }
      expect(freshManifest.dependencies['dsh-open-artifact']).toBe('0.17.0')
      expect(freshManifest.dsh.profile.bundles).toEqual(SHIPPED)
      expect(sha256(readFileSync(join(freshProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8')))
        .toBe(OPEN_ARTIFACT_PATCHED_CLIENT_SHA256)

      // 4. Existing profile with dsh-open-artifact already enabled: stays enabled and receives patched bytes on refresh.
      const enabledProfile = join(root, 'enabled-profile')
      mkdirSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib'), { recursive: true })
      writeFileSync(join(enabledProfile, 'package.json'), `${JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: { 'dsh-open-artifact': '0.17.0' },
        dsh: { profile: { bundles: [...SHIPPED, 'dsh-open-artifact'] } },
      }, undefined, 2)}\n`)
      writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'package.json'), '{"name":"dsh-open-artifact","version":"0.17.0"}\n')
      writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), '// unpatched older copy\n')

      const refreshed = installPluginIntoProfile(stagedDir, enabledProfile, SHIPPED, { defaultEnabled })
      expect(refreshed.firstInstall).toBe(false)
      const enabledManifest = JSON.parse(readFileSync(join(enabledProfile, 'package.json'), 'utf8')) as {
        dsh: { profile: { bundles: string[] } }
      }
      expect(enabledManifest.dsh.profile.bundles).toEqual([...SHIPPED, 'dsh-open-artifact'])
      expect(sha256(readFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8')))
        .toBe(OPEN_ARTIFACT_PATCHED_CLIENT_SHA256)

      // 5. Tampered tarball is rejected loud by fetchPlugin's hard SHA-256 verification.
      const tamperedExtract = join(root, 'tampered-extract')
      mkdirSync(tamperedExtract, { recursive: true })
      execFileSync('tar', ['-xzf', realTarball!, '-C', tamperedExtract])
      const tamperedClient = join(tamperedExtract, 'package', 'lib', 'client.js')
      writeFileSync(tamperedClient, `${readFileSync(tamperedClient, 'utf8')}\n// tampered\n`)
      const tamperedCache = join(root, 'tampered-cache')
      mkdirSync(tamperedCache, { recursive: true })
      execFileSync('tar', ['-czf', join(tamperedCache, 'dsh-open-artifact-0.17.0.tgz'), '-C', tamperedExtract, 'package'])
      expect(() => fetchPlugin(pin, join(root, 'tampered-out'), { cacheDir: tamperedCache }))
        .toThrow(/unmodified 0\.17\.0 client/)
    },
  )
})

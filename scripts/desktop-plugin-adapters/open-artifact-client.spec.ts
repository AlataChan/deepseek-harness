import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  patchOpenArtifactClientSource,
  verifyAdaptedOpenArtifact,
} from './open-artifact.mjs'
import {
  applyClientUnderNativeCarrier,
  qualifyOpenArtifactTarball,
  resolveExplicitTarballPath,
} from './qualify-open-artifact.mjs'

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

function makeSyntheticOpenArtifactTree(dir: string, clientSource: string): void {
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-open-artifact',
    version: '0.17.0',
    exports: {
      '.': './lib/index.js',
      './client': './lib/client.js',
    },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web', entry: './lib/client.js' },
    },
  }, undefined, 2)}\n`)
  writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(dir, 'lib', 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(dir, 'lib', 'client.js'), clientSource)
}

const SYNTHETIC_CLIENT = [
  '// open-artifact 0.17.0 fixture',
  'window.__ModuleLoader__.load({ id: "dsh-open-artifact", factory: (require) => {',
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
  '\t\tvar PATHS = { events: "/api/events", hostOpens: "/api/host-opens" };',
  '\t\tvar routeUrl = (path, params) => `${path.slice(1)}${params ? `?${new URLSearchParams(params)}` : ""}`;',
  '\t\tfunction apiFetch(url) { return fetch(routeUrl(url)); }',
  '\t\tfunction events() {',
  '\t\t    if (typeof EventSource === "undefined") return null;',
  '\t\t    const source = new EventSource(routeUrl(PATHS.events));',
  '\t\t    return () => source.close();',
  '\t\t}',
  '\t\tfunction followHostOpens(ctx) {',
  '\t\t  if (typeof EventSource === "undefined") return () => {',
  '\t\t  };',
  '\t\t  const source = new EventSource(routeUrl(PATHS.hostOpens));',
  '\t\t  return () => source.close();',
  '\t\t}',
  '\t\tfunction apply(ctx) {',
  '\t\t  ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, label: () => zh.panel });',
  '\t\t  ctx.effect(() => followHostOpens(ctx), "host.open");',
  '\t\t}',
  '\t\treturn { PANEL_ID, apply, events };',
  '}});',
  '',
].join('\n')

describe('open-artifact scoped desktop adapter (source-plane deterministic)', () => {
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
    expect(patched).toContain('function openArtifactEventSourceUnavailable() {')
    expect(patched).toContain('if (openArtifactEventSourceUnavailable()) return null;')
    expect(patched).toContain('if (openArtifactEventSourceUnavailable()) return () => {')
    expect(patched.match(/new EventSource\(/g)).toHaveLength(2)
    expect(patched).not.toContain('artifactDesktopTransport')
    expect(patched).not.toContain('desktop/openArtifactRoute')
  })

  it('keeps the native desktop carrier boot alive where WebKit throws on CSP-blocked EventSource', () => {
    // Negative control: the unpatched bundle fails apply exactly like the native WKWebView boot.
    const pristine = applyClientUnderNativeCarrier(SYNTHETIC_CLIENT)
    expect(pristine.error).toMatch(/^SecurityError: /)
    expect(pristine.eventSourceConstructions).toBe(1)

    const patched = patchOpenArtifactClientSource(SYNTHETIC_CLIENT, {
      expectedSha256: sha256(SYNTHETIC_CLIENT),
    })
    const adapted = applyClientUnderNativeCarrier(patched)
    expect(adapted).toEqual({ eventSourceConstructions: 0, panelRegistered: true })
  })

  it('rejects a client whose EventSource subscription sites moved', () => {
    const missingHostOpens = SYNTHETIC_CLIENT.replace('function followHostOpens(ctx) {', 'function followOpens(ctx) {')
    expect(() => patchOpenArtifactClientSource(missingHostOpens, {
      expectedSha256: sha256(missingHostOpens),
    })).toThrow(/could not find host\.open EventSource site/)
    const missingEvents = SYNTHETIC_CLIENT.replace('if (typeof EventSource === "undefined") return null;', 'if (!globalThis.EventSource) return null;')
    expect(() => patchOpenArtifactClientSource(missingEvents, {
      expectedSha256: sha256(missingEvents),
    })).toThrow(/could not find events EventSource site/)
    const extraConstruction = `${SYNTHETIC_CLIENT}new EventSource("x");\n`
    expect(() => patchOpenArtifactClientSource(extraConstruction, {
      expectedSha256: sha256(extraConstruction),
    })).toThrow(/3 EventSource constructions/)
  })

  it('rejects tampered bytes, double-patching, and missing or ambiguous replacement targets', () => {
    expect(OPEN_ARTIFACT_CLIENT_SHA256).not.toBe(OPEN_ARTIFACT_PATCHED_CLIENT_SHA256)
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

  it('rejects unpatched or tampered staged directories via verifyAdaptedOpenArtifact', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-oa-verify-'))
    fixtures.push(root)
    makeSyntheticOpenArtifactTree(root, SYNTHETIC_CLIENT)
    expect(() => verifyAdaptedOpenArtifact(root)).toThrow(/adapted client digest mismatch/)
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

  it('honors opt-in on fresh profiles and refreshes bytes on already-enabled profiles', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-oa-profile-'))
    fixtures.push(root)
    const stagedDir = join(root, 'staged', 'dsh-open-artifact')
    const patchedSynthetic = patchOpenArtifactClientSource(SYNTHETIC_CLIENT, {
      expectedSha256: sha256(SYNTHETIC_CLIENT),
    })
    makeSyntheticOpenArtifactTree(stagedDir, patchedSynthetic)

    const freshProfile = join(root, 'fresh-profile')
    installPluginIntoProfile(stagedDir, freshProfile, SHIPPED, { defaultEnabled: false })
    const freshManifest = JSON.parse(readFileSync(join(freshProfile, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    expect(freshManifest.dependencies['dsh-open-artifact']).toBe('0.17.0')
    expect(freshManifest.dsh.profile.bundles).toEqual(SHIPPED)
    expect(readFileSync(join(freshProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8'))
      .toBe(patchedSynthetic)

    const enabledProfile = join(root, 'enabled-profile')
    mkdirSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib'), { recursive: true })
    writeFileSync(join(enabledProfile, 'package.json'), `${JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { 'dsh-open-artifact': '0.17.0' },
      dsh: { profile: { bundles: [...SHIPPED, 'dsh-open-artifact'] } },
    }, undefined, 2)}\n`)
    writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'package.json'), '{"name":"dsh-open-artifact","version":"0.17.0"}\n')
    writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), '// older unpatched copy\n')

    const refreshed = installPluginIntoProfile(stagedDir, enabledProfile, SHIPPED, { defaultEnabled: false })
    expect(refreshed.firstInstall).toBe(false)
    const enabledManifest = JSON.parse(readFileSync(join(enabledProfile, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(enabledManifest.dsh.profile.bundles).toEqual([...SHIPPED, 'dsh-open-artifact'])
    expect(readFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8'))
      .toBe(patchedSynthetic)
  })

  it('keeps fetchPlugin transactional: rejected adapter digest preserves existing dest and leaves no tampered dest', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-oa-tx-'))
    fixtures.push(root)
    const pin = readPinFile().plugins.find(entry => entry.name === 'dsh-open-artifact')!

    // Pack a synthetic tampered tarball whose lib/client.js fails the hard SHA-256 adapter check.
    const packSrc = join(root, 'pack-src')
    makeSyntheticOpenArtifactTree(join(packSrc, 'package'), '// tampered open-artifact client\n')
    const cacheDir = join(root, 'cache')
    mkdirSync(cacheDir, { recursive: true })
    execFileSync('tar', ['-czf', join(cacheDir, 'dsh-open-artifact-0.17.0.tgz'), '-C', packSrc, 'package'])

    // Case A: fresh outDir must not leave tampered bytes behind when adaptation fails.
    const freshOut = join(root, 'fresh-out')
    expect(() => fetchPlugin(pin, freshOut, { cacheDir })).toThrow(/unmodified 0\.17\.0 client/)
    expect(existsSync(join(freshOut, 'dsh-open-artifact'))).toBe(false)

    // Case B: pre-existing valid staged dest must remain intact when a later fetch fails adaptation.
    const existingOut = join(root, 'existing-out')
    const existingDest = join(existingOut, 'dsh-open-artifact')
    const sentinel = '// previous verified staged client\n'
    makeSyntheticOpenArtifactTree(existingDest, sentinel)

    expect(() => fetchPlugin(pin, existingOut, { cacheDir })).toThrow(/unmodified 0\.17\.0 client/)
    expect(readFileSync(join(existingDest, 'lib', 'client.js'), 'utf8')).toBe(sentinel)
  })

  it('fails loud in the real-byte qualifier when no tarball is provided or the tarball is missing', () => {
    expect(() => resolveExplicitTarballPath([], {})).toThrow(/requires --tarball <path> or DSH_OPEN_ARTIFACT_TARBALL/)
    expect(() => resolveExplicitTarballPath(['--tarball', '/nonexistent/dsh-open-artifact-0.17.0.tgz'], {}))
      .toThrow(/tarball not found/)
    expect(() => qualifyOpenArtifactTarball('/nonexistent/dsh-open-artifact-0.17.0.tgz'))
      .toThrow(/tarball not found/)
  })
})

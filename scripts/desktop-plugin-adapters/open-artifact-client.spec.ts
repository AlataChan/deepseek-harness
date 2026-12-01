import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
  '\t\tvar import_react6 = require("react");',
  '\t\tvar PATHS = { list: "/api/open-artifact.artifacts", open: "/api/open-artifact.artifacts.open", preview: "/api/open-artifact.artifacts.preview", update: "/api/open-artifact.artifacts.update", changelog: "/api/open-artifact.artifacts.changelog", shellCommand: "/api/open-artifact.artifacts.shell-command", hostOpened: "/api/open-artifact.artifacts.host-opened", updates: "/api/open-artifact.artifacts.updates", thumbnail: "/api/open-artifact.artifacts.thumbnail", events: "/api/open-artifact.artifacts.events", hostOpens: "/api/open-artifact.artifacts.host-opens" };',
  '\t\tvar routeUrl = (path, params) => `${path.slice(1)}${params ? `?${new URLSearchParams(params)}` : ""}`;',
  '\t\tasync function call(path, params, init = { method: "POST" }) { const response = await fetch(routeUrl(path, params), init); return { status: response.status, body: await response.json() }; }',
  '\t\tasync function list() { const response = await fetch(routeUrl(PATHS.list), { cache: "no-store" }); return response.json(); }',
  '\t\tfunction changelog() { return fetch(routeUrl(PATHS.changelog, { upcoming: "1" })); }',
  '\t\tfunction shellCommand(view) { return fetch(routeUrl(PATHS.shellCommand, { view }), { method: "POST" }); }',
  '\t\tfunction hostOpened(id) { return fetch(routeUrl(PATHS.hostOpened, { id, opened: "1" }), { method: "POST" }); }',
  '\t\tfunction updates() { return fetch(routeUrl(PATHS.updates), { cache: "no-store" }); }',
  '\t\tvar api = { open: (id) => call(PATHS.open, { id }), preview: (id) => call(PATHS.preview, { id }), thumbnailUrl: (id, version) => routeUrl(PATHS.thumbnail, { id, v: version }) };',
  '\t\tvar reloads = 0;',
  '\t\tvar set3 = () => {};',
  '\t\tvar get = () => ({ reload: () => { reloads += 1; } });',
  '\t\tasync function storeOpen(artifact, panel) {',
  '\t\t        try {',
  '\t\t          const opened = await api.open(artifact.id);',
  '\t\t          return { opened, panel };',
  '\t\t        } catch (error) {',
  '\t\t          throw error;',
  '\t\t        }',
  '\t\t}',
  '\t\tfunction onAnotherDevice() { return false; }',
  '\t\tfunction pendingWindow() { return { go: () => {}, close: () => {} }; }',
  '\t\tvar httpApi = api;',
  '\t\tfunction threadUrl(url, threadId) { return threadId ? `${url}?comment=${threadId}` : url; }',
  '\t\tfunction sidebarBrowser() { return void 0; }',
  '\t\tasync function openRemote(artifactId, threadId) {',
  '\t\t  const pending = pendingWindow();',
  '\t\t  if (!pending) return;',
  '\t\t  try {',
  '\t\t    const { url } = await httpApi.open(artifactId);',
  '\t\t    pending.go(threadUrl(url, threadId));',
  '\t\t  } catch {',
  '\t\t    pending.close();',
  '\t\t  }',
  '\t\t}',
  '\t\tfunction makeCardOpener(ctx, sessionId) {',
  '\t\t        return {',
  '\t\t          openThread: (data, threadId) => {',
  '\t\t            if (data.artifactId && (onAnotherDevice() || !data.viewUrl)) return void openRemote(data.artifactId, threadId);',
  '\t\t            const target = threadUrl(data.viewUrl, threadId);',
  '\t\t            const sidebar = sidebarBrowser(ctx);',
  '\t\t            if (sidebar) sidebar.openTabIn(sessionId, "browser", { params: { url: target } });',
  '\t\t            else window.open(target, "_blank", "noopener,noreferrer");',
  '\t\t          }',
  '\t\t        };',
  '\t\t}',
  '\t\tfunction thumbnailSource(artifact) {',
  '\t\t  const url = artifact.thumbnail === null ? null : api.thumbnailUrl(artifact.id, artifact.thumbnail);',
  '\t\t  return url;',
  '\t\t}',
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
  '\t\tvar UPDATE_CSS = ".oau-panel{}";',
  '\t\tvar MARK_CSS = ".oau-mark-dot{}";',
  '\t\tvar stylesInjected = [];',
  '\t\tfunction injectStyles(id) { stylesInjected.push(id); return () => {}; }',
  '\t\tfunction look() { return updates(); }',
  '\t\tfunction joinUpdates(ctx, plugin) {',
  '\t\t  ctx.effect(() => injectStyles(`${plugin}/updates.css`, UPDATE_CSS + MARK_CSS), `${plugin}: update styles`);',
  '\t\t  ctx.effect(() => {',
  '\t\t    const first = setTimeout(() => void look(), 3000);',
  '\t\t    const every = setInterval(() => void look(), 21600000);',
  '\t\t    return () => { clearTimeout(first); clearInterval(every); };',
  '\t\t  }, `${plugin}: looking for updates`);',
  '\t\t  ctx.slots.inject("plugins.detail.actions", () => ctx.slots.register({ name: "plugins.detail.actions", id: "open-artifact.update" }));',
  '\t\t  ctx.slots.inject("plugins.detail.badge", () => ctx.slots.register({ name: "plugins.detail.badge", id: "open-artifact.update" }));',
  '\t\t}',
  '\t\tfunction apply(ctx) {',
  '\t\t  ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, label: () => zh.panel });',
  '\t\t  ctx.effect(() => followHostOpens(ctx), "host.open");',
  '\t\t  joinUpdates(ctx, "dsh-open-artifact");',
  '\t\t}',
  '\t\treturn { PANEL_ID, apply, events, call, list, changelog, shellCommand, hostOpened, updates, thumbnailSource, storeOpen, openRemote, makeCardOpener, getReloads: () => reloads, getStylesInjected: () => stylesInjected };',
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
    expect(patched).not.toContain('fetch(routeUrl(')
    expect(patched.match(/openArtifactFetch\(routeUrl\(/g)).toHaveLength(6)
    expect(patched).toContain('useOpenArtifactThumbnail(artifact.thumbnail === null ? null : api.thumbnailUrl(artifact.id, artifact.thumbnail))')
    expect(patched).toContain('await openArtifactOpenViewer(artifact.id, panel);')
    expect(patched).toContain('method: "productLibrary/request"')
    expect(patched).toContain('function openArtifactEventSourceUnavailable() {')
    expect(patched).toContain('if (openArtifactEventSourceUnavailable()) return null;')
    expect(patched).toContain('if (openArtifactEventSourceUnavailable()) return () => {')
    expect(patched.match(/new EventSource\(/g)).toHaveLength(2)
    expect(patched).not.toContain('artifactDesktopTransport')
    expect(patched).not.toContain('openArtifactInSystemBrowser')
    expect(patched).not.toContain('desktop/openArtifactRoute')
  })

  it('sends library routes and viewer opens as named productLibrary operations in the native carrier and rejects wrong domains/routes', async () => {
    const patched = patchOpenArtifactClientSource(SYNTHETIC_CLIENT, { expectedSha256: sha256(SYNTHETIC_CLIENT) })
    const load = (globals: Record<string, unknown>) => {
      let exported: Record<string, (...args: unknown[]) => unknown> | undefined
      const sandbox: Record<string, unknown> = {
        __ModuleLoader__: {
          load: (entry: { factory: (require: (id: string) => unknown) => typeof exported }) => {
            exported = entry.factory(() => ({}))
          },
        },
        URL, URLSearchParams, Response, Headers, Uint8Array, ArrayBuffer, Blob, JSON, crypto, atob, btoa, String, console,
        ...globals,
      }
      sandbox['window'] = sandbox
      sandbox['globalThis'] = sandbox
      runInNewContext(patched, sandbox)
      return exported!
    }
    type Envelope = { method: string; payload: { args: { request: Record<string, unknown> } } }
    const envelopes: Envelope[] = []
    const native = load({
      __TAURI_INTERNALS__: {},
      fetch: () => { throw new Error('same-origin fetch must not run in the native carrier') },
      __DSH_TRANSPORT__: {
        fetch: async (path: string, init: { body: string }) => {
          expect(path).toBe('/api')
          const envelope = JSON.parse(init.body) as Envelope
          envelopes.push(envelope)
          return new Response(JSON.stringify({ result: { ok: true, value: { status: 200, contentType: 'application/json', encoding: 'utf8', body: '{"artifacts":[{"id":"art_1"}],"types":[],"opened":true}' } } }))
        },
      },
    })
    expect(await native['list']!()).toEqual({ artifacts: [{ id: 'art_1' }], types: [], opened: true })
    await native['call']!('/api/open-artifact.artifacts.open', { id: 'art_1' })
    await native['call']!('/api/open-artifact.artifacts.preview', { id: 'art_1' })
    await native['call']!('/api/open-artifact.artifacts.update', { id: 'art_1' }, { method: 'POST', body: JSON.stringify({ pinned: true, ignored: 1 }) })
    await native['changelog']!()
    const updatesResponse = await native['updates']!() as Response
    expect(updatesResponse.status).toBe(200)
    expect(await updatesResponse.json()).toEqual({ updates: [], failed: [] })
    await native['storeOpen']!({ id: 'art_1' }, 'share')
    expect(native['getReloads']!()).toBe(1)
    const cardOpener = native['makeCardOpener']!({}, 's1') as { openThread: (data: Record<string, unknown>, thread?: string) => void }
    cardOpener.openThread({ artifactId: 'art_1', viewUrl: 'http://127.0.0.1:43210/a/art_1' }, 'thr_1')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(envelopes.map(envelope => envelope.method)).toEqual(Array(7).fill('productLibrary/request'))
    expect(envelopes.map(envelope => envelope.payload.args.request)).toEqual([
      { operation: 'list' },
      { operation: 'open', id: 'art_1' },
      { operation: 'preview', id: 'art_1' },
      { operation: 'update', id: 'art_1', pinned: true },
      { operation: 'changelog', upcoming: false },
      { operation: 'open', id: 'art_1', viewer: 'browser', panel: 'share' },
      { operation: 'open', id: 'art_1', viewer: 'browser', thread: 'thr_1' },
    ])

    // Foreign domains and routes without a named operation are refused in the native carrier, not forwarded.
    await expect(native['call']!('/https://evil.example/api/open-artifact.artifacts'))
      .rejects.toThrow(/must target a local library route/)
    await expect(native['call']!('/http://127.0.0.1:9999/api/open-artifact.artifacts'))
      .rejects.toThrow(/must target a local library route/)
    await expect(native['shellCommand']!('view-1')).rejects.toThrow(/not available in the desktop app/)
    await expect(native['hostOpened']!('req-1')).rejects.toThrow(/not available in the desktop app/)
    expect(envelopes).toHaveLength(7)

    const aborted = new AbortController()
    aborted.abort(new Error('client-cancelled'))
    await expect(native['call']!('/api/open-artifact.artifacts', void 0, { method: 'GET', signal: aborted.signal }))
      .rejects.toThrow('client-cancelled')

    const remoteFailure = load({
      __TAURI_INTERNALS__: {},
      __DSH_TRANSPORT__: { fetch: async () => new Response(JSON.stringify({ result: { ok: false, error: { code: 'productLibrary/unavailable', message: 'Open Artifact is not enabled' } } })) },
    })
    await expect(remoteFailure['list']!()).rejects.toThrow('Open Artifact is not enabled')

    // Non-desktop apps preserve upstream update timers, plugin detail slots, and same-origin fetches.
    const sameOrigin: string[] = []
    let webTimers = 0
    const webSlots: string[] = []
    const web = load({
      fetch: async (url: string) => {
        sameOrigin.push(url)
        if (url.includes('.updates')) {
          return new Response(JSON.stringify({ updates: [{ name: 'dsh-open-artifact', version: '0.17.0', latest: '0.19.1' }], failed: [] }))
        }
        return new Response('{"artifacts":[],"types":[]}')
      },
      setTimeout: (fn: () => void) => { webTimers += 1; fn(); return 0 },
      setInterval: () => { webTimers += 1; return 0 },
      clearTimeout: () => {},
      clearInterval: () => {},
    })
    web['apply']!({
      effect: (fn: () => void) => { fn() },
      slots: {
        inject: (_name: string, factory: () => void) => { factory() },
        register: (meta: { name: string }) => { webSlots.push(meta.name) },
      },
    })
    expect(await web['list']!()).toEqual({ artifacts: [], types: [] })
    await web['changelog']!()
    expect(webTimers).toBe(2)
    expect(webSlots).toContain('plugins.detail.actions')
    expect(webSlots).toContain('plugins.detail.badge')
    expect(sameOrigin).toEqual([
      'api/open-artifact.artifacts.updates',
      'api/open-artifact.artifacts',
      'api/open-artifact.artifacts.changelog?upcoming=1',
    ])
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
    expect(adapted).toEqual({
      eventSourceConstructions: 0,
      panelRegistered: true,
      updateTimersScheduled: 0,
      updateSlotsRegistered: 0,
    })
  })

  it('rejects a client whose EventSource, fetch, thumbnail, or viewer-open sites moved', () => {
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
    const extraFetch = `${SYNTHETIC_CLIENT}fetch(routeUrl(PATHS.list));\n`
    expect(() => patchOpenArtifactClientSource(extraFetch, {
      expectedSha256: sha256(extraFetch),
    })).toThrow(/found 7 route fetch sites/)
    const missingThumbnail = SYNTHETIC_CLIENT.replace('const url = artifact.thumbnail === null', 'const src = artifact.thumbnail === null')
    expect(() => patchOpenArtifactClientSource(missingThumbnail, {
      expectedSha256: sha256(missingThumbnail),
    })).toThrow(/could not find thumbnail image site/)
    const missingStoreOpen = SYNTHETIC_CLIENT.replace('const opened = await api.open(artifact.id);', 'const opened = await api.open(artifact);')
    expect(() => patchOpenArtifactClientSource(missingStoreOpen, {
      expectedSha256: sha256(missingStoreOpen),
    })).toThrow(/could not find store\.open site/)
    const missingOpenRemote = SYNTHETIC_CLIENT.replace('async function openRemote(artifactId, threadId) {', 'async function openRemoteMoved(artifactId, threadId) {')
    expect(() => patchOpenArtifactClientSource(missingOpenRemote, {
      expectedSha256: sha256(missingOpenRemote),
    })).toThrow(/could not find openRemote site/)
    const missingOpenThread = SYNTHETIC_CLIENT.replace('if (data.artifactId && (onAnotherDevice() || !data.viewUrl)) return void openRemote(data.artifactId, threadId);', 'if (false) return;')
    expect(() => patchOpenArtifactClientSource(missingOpenThread, {
      expectedSha256: sha256(missingOpenThread),
    })).toThrow(/could not find openThread site/)
    const missingJoinUpdates = SYNTHETIC_CLIENT.replace('function joinUpdates(ctx, plugin) {', 'function joinUpdatesMoved(ctx, plugin) {')
    expect(() => patchOpenArtifactClientSource(missingJoinUpdates, {
      expectedSha256: sha256(missingJoinUpdates),
    })).toThrow(/could not find joinUpdates site/)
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

  it('pins dsh-open-artifact@0.17.0 with defaultEnabled: false and desktop-product-library Host bridge in desktop-profile-plugins.json', () => {
    const pinFile = readPinFile()
    const pin = pinFile.plugins.find(entry => entry.name === 'dsh-open-artifact')
    expect(pin).toEqual({
      name: 'dsh-open-artifact',
      version: '0.17.0',
      defaultEnabled: false,
    })
    const bridgePin = pinFile.plugins.find(entry => entry.name === '@deepseek-ai/dsh-experimental-desktop-product-library')
    expect(bridgePin).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-desktop-product-library',
      source: 'workspace',
      path: 'packages/experimental/desktop-product-library',
    })
    expect(bridgePin?.defaultEnabled).not.toBe(false)
    const out = mkdtempSync(join(tmpdir(), 'dsh-oa-manifest-'))
    fixtures.push(out)
    const manifest = exportPluginsManifest(pinFile, out)
    expect(manifest.plugins['dsh-open-artifact']).toEqual({
      version: '0.17.0',
      defaultEnabled: false,
    })
    expect(manifest.plugins['@deepseek-ai/dsh-experimental-desktop-product-library']).toMatchObject({
      defaultEnabled: true,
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

/**
 * Scoped build-time adapter for the pinned `dsh-open-artifact@0.17.0` browser bundle.
 * Localizes only the Chinese library `panel` and `title` keys to `产品库`, makes the
 * two `EventSource` subscriptions take upstream's existing "EventSource unavailable"
 * branch inside the native desktop carrier, and sends the library routes and local
 * viewer handoffs over the authenticated desktop transport as named
 * `productLibrary/request` operations (served by
 * `@deepseek-ai/dsh-experimental-desktop-product-library`). Upstream SHA-256 verification,
 * the English dictionary (`Open Artifact`), panel identity (`open-artifact`), the
 * same-origin fetch outside the native carrier, and all other strings are preserved.
 *
 * The desktop WebView CSP limits `connect-src` to the IPC origin and `frame-src` to
 * `'self' blob:`. WebKit throws a synchronous `SecurityError` from `new EventSource(url)`
 * for a CSP-blocked URL, so the unpatched `followHostOpens` effect fails `apply` and the
 * whole desktop boot reports `dsh-open-artifact: failed` when the bundle is enabled
 * before launch.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Exact SHA-256 of the unmodified `dsh-open-artifact@0.17.0` `lib/client.js`. */
export const OPEN_ARTIFACT_CLIENT_SHA256 =
  '3fe8962f5e761116e2741c3def020e0597a7d119eaa5c626030ec8c94530ea42'

/** Exact SHA-256 of `dsh-open-artifact@0.17.0` `lib/client.js` after the scoped `产品库`, native-carrier `EventSource`, runtime-updater suppression, and native Product Library transport/viewer patch. */
export const OPEN_ARTIFACT_PATCHED_CLIENT_SHA256 =
  'b5ccfb2e46d5217144c198a184a262632488117c1f265e81f505041ec7f3e09e'

const ZH_HEADER_TARGET = [
  '\t\tvar zh = {',
  '\t\t  panel: "Open Artifact",',
  '\t\t  title: "Open Artifact",',
  '\t\t  "time.locale": "zh-CN",',
].join('\n')

const ZH_HEADER_REPLACEMENT = [
  '\t\tvar zh = {',
  '\t\t  panel: "产品库",',
  '\t\t  title: "产品库",',
  '\t\t  "time.locale": "zh-CN",',
].join('\n')

const EN_HEADER_EXPECTED = [
  '\t\tvar en = {',
  '\t\t  panel: "Open Artifact",',
  '\t\t  title: "Open Artifact",',
  '\t\t  "time.locale": "en",',
].join('\n')

const PANEL_ID_EXPECTED = '\t\tvar PANEL_ID = "open-artifact";'

const ROUTE_URL_ANCHOR = '\t\tvar routeUrl = (path, params) =>'

const EVENT_SOURCE_GUARD_NAME = 'openArtifactEventSourceUnavailable'

const EVENT_SOURCE_GUARD = [
  `\t\tfunction ${EVENT_SOURCE_GUARD_NAME}() {`,
  '\t\t  return typeof EventSource === "undefined" || globalThis.__TAURI_INTERNALS__ !== undefined;',
  '\t\t}',
].join('\n')

const EVENTS_SITE_TARGET = '\t\t    if (typeof EventSource === "undefined") return null;\n\t\t    const source = new EventSource(routeUrl(PATHS.events));'
const EVENTS_SITE_REPLACEMENT = `\t\t    if (${EVENT_SOURCE_GUARD_NAME}()) return null;\n\t\t    const source = new EventSource(routeUrl(PATHS.events));`

const HOST_OPENS_SITE_TARGET = '\t\tfunction followHostOpens(ctx) {\n\t\t  if (typeof EventSource === "undefined") return () => {'
const HOST_OPENS_SITE_REPLACEMENT = `\t\tfunction followHostOpens(ctx) {\n\t\t  if (${EVENT_SOURCE_GUARD_NAME}()) return () => {`

/** Upstream `fetch(routeUrl(...))` call sites in 0.17.0: call, list, changelog, shellCommand, hostOpened, updates. */
const ROUTE_FETCH_TARGET = 'fetch(routeUrl('
const ROUTE_FETCH_SITES = 6
const ROUTE_FETCH_REPLACEMENT = 'openArtifactFetch(routeUrl('

const THUMBNAIL_SITE_TARGET = '\t\t  const url = artifact.thumbnail === null ? null : api.thumbnailUrl(artifact.id, artifact.thumbnail);'
const THUMBNAIL_SITE_REPLACEMENT = '\t\t  const url = useOpenArtifactThumbnail(artifact.thumbnail === null ? null : api.thumbnailUrl(artifact.id, artifact.thumbnail));'

const STORE_OPEN_SITE_TARGET = '\t\t          const opened = await api.open(artifact.id);'
const STORE_OPEN_SITE_REPLACEMENT = [
  '\t\t          if (openArtifactNativeCarrier()) {',
  '\t\t            await openArtifactOpenViewer(artifact.id, panel);',
  '\t\t            set3({ opening: null });',
  '\t\t            void get().reload();',
  '\t\t            return;',
  '\t\t          }',
  '\t\t          const opened = await api.open(artifact.id);',
].join('\n')

const OPEN_REMOTE_SITE_TARGET = '\t\tasync function openRemote(artifactId, threadId) {\n\t\t  const pending = pendingWindow();'
const OPEN_REMOTE_SITE_REPLACEMENT = [
  '\t\tasync function openRemote(artifactId, threadId) {',
  '\t\t  if (openArtifactNativeCarrier()) {',
  '\t\t    try {',
  '\t\t      await openArtifactOpenViewer(artifactId, void 0, threadId);',
  '\t\t    } catch {',
  '\t\t      console.warn("Open Artifact viewer could not be opened");',
  '\t\t    }',
  '\t\t    return;',
  '\t\t  }',
  '\t\t  const pending = pendingWindow();',
].join('\n')

const OPEN_THREAD_SITE_TARGET = '\t\t            if (data.artifactId && (onAnotherDevice() || !data.viewUrl)) return void openRemote(data.artifactId, threadId);'
const OPEN_THREAD_SITE_REPLACEMENT = '\t\t            if (data.artifactId && (openArtifactNativeCarrier() || onAnotherDevice() || !data.viewUrl)) return void openRemote(data.artifactId, threadId);'

const JOIN_UPDATES_SITE_TARGET = [
  '\t\tfunction joinUpdates(ctx, plugin) {',
  '\t\t  ctx.effect(() => injectStyles(`${plugin}/updates.css`, UPDATE_CSS + MARK_CSS), `${plugin}: update styles`);',
].join('\n')

const JOIN_UPDATES_SITE_REPLACEMENT = [
  '\t\tfunction joinUpdates(ctx, plugin) {',
  '\t\t  ctx.effect(() => injectStyles(`${plugin}/updates.css`, UPDATE_CSS + MARK_CSS), `${plugin}: update styles`);',
  '\t\t  if (openArtifactNativeCarrier()) return;',
].join('\n')

/**
 * Native desktop Product Library transport. Inside the Tauri WebView every Open Artifact
 * route is mapped to one named `productLibrary/request` operation and sent over the
 * authenticated desktop transport (`__DSH_TRANSPORT__.fetch` client-request envelope);
 * other hosts keep the upstream same-origin `fetch`. Runtime self-updates are managed with
 * the desktop bundle, so `GET open-artifact.artifacts.updates` answers locally with an
 * empty update check and `GET open-artifact.artifacts.changelog` omits `upcoming` instead
 * of triggering upstream registry or release-note probes. Foreign origins and routes
 * without a named operation (`shell-command`, `host-opened`) are refused in the native carrier.
 */
const NATIVE_TRANSPORT = [
  '\t\tvar OPEN_ARTIFACT_LOCAL_ORIGIN = "http://open-artifact.invalid";',
  '\t\tvar OPEN_ARTIFACT_NATIVE_ROUTES = {',
  '\t\t  "GET open-artifact.artifacts": (q) => ({ operation: "list" }),',
  '\t\t  "GET open-artifact.artifacts.changelog": () => ({ operation: "changelog", upcoming: false }),',
  '\t\t  "POST open-artifact.artifacts.open": (q) => ({ operation: "open", id: q.get("id") ?? void 0 }),',
  '\t\t  "POST open-artifact.artifacts.preview": (q) => ({ operation: "preview", id: q.get("id") ?? void 0 }),',
  '\t\t  "POST open-artifact.artifacts.delete": (q) => ({ operation: "delete", id: q.get("id") ?? void 0 }),',
  '\t\t  "POST open-artifact.artifacts.restore": (q) => ({ operation: "restore", trash: q.get("trash") ?? void 0 }),',
  '\t\t  "GET open-artifact.artifacts.thumbnail": (q) => ({ operation: "thumbnail", id: q.get("id") ?? void 0, version: q.get("v") ?? void 0 }),',
  '\t\t  "POST open-artifact.artifacts.update": (q, body) => {',
  '\t\t    const patch = typeof body === "string" ? JSON.parse(body) : {};',
  '\t\t    return { operation: "update", id: q.get("id") ?? void 0, ...typeof patch.title === "string" ? { title: patch.title } : {}, ...typeof patch.pinned === "boolean" ? { pinned: patch.pinned } : {} };',
  '\t\t  },',
  '\t\t  "POST open-artifact.artifacts.thumbnail": async (q, body) => ({ operation: "saveThumbnail", id: q.get("id") ?? void 0, version: q.get("v") ?? void 0, jpegBase64: openArtifactBase64(await openArtifactBytes(body)) })',
  '\t\t};',
  '\t\tfunction openArtifactNativeCarrier() {',
  '\t\t  return globalThis.__TAURI_INTERNALS__ !== undefined;',
  '\t\t}',
  '\t\tasync function openArtifactBytes(body) {',
  '\t\t  if (body instanceof Uint8Array) return body;',
  '\t\t  if (body instanceof ArrayBuffer) return new Uint8Array(body);',
  '\t\t  if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());',
  '\t\t  throw new Error("Open Artifact desktop request body is unsupported");',
  '\t\t}',
  '\t\tfunction openArtifactBase64(bytes) {',
  '\t\t  let text = "";',
  '\t\t  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));',
  '\t\t  return btoa(text);',
  '\t\t}',
  '\t\tasync function openArtifactCall(request, signal) {',
  '\t\t  const transport = globalThis.__DSH_TRANSPORT__;',
  '\t\t  if (typeof transport?.fetch !== "function") throw new Error("Open Artifact desktop transport unavailable");',
  '\t\t  signal?.throwIfAborted();',
  '\t\t  const response = await transport.fetch("/api", {',
  '\t\t    method: "POST",',
  '\t\t    headers: { "content-type": "application/json" },',
  '\t\t    body: JSON.stringify({ type: "client-request", rpcId: crypto.randomUUID(), method: "productLibrary/request", payload: { args: { request } } }),',
  '\t\t    ...signal ? { signal } : {}',
  '\t\t  });',
  '\t\t  const result = (await response.json())?.result;',
  '\t\t  if (result?.ok !== true) throw new Error(typeof result?.error?.message === "string" ? result.error.message : "Open Artifact desktop request failed");',
  '\t\t  return result.value;',
  '\t\t}',
  '\t\tasync function openArtifactOpenViewer(id, panel, thread) {',
  '\t\t  const answer = await openArtifactCall({',
  '\t\t    operation: "open",',
  '\t\t    id,',
  '\t\t    viewer: "browser",',
  '\t\t    ...panel === "share" || panel === "export" ? { panel } : {},',
  '\t\t    ...typeof thread === "string" && thread !== "" ? { thread } : {}',
  '\t\t  });',
  '\t\t  if (answer.status < 200 || answer.status >= 300) {',
  '\t\t    let detail = `HTTP ${answer.status}`;',
  '\t\t    try {',
  '\t\t      const parsed = JSON.parse(answer.body);',
  '\t\t      if (typeof parsed?.error === "string" && parsed.error !== "") detail = parsed.error;',
  '\t\t    } catch {',
  '\t\t    }',
  '\t\t    throw new Error(detail);',
  '\t\t  }',
  '\t\t}',
  '\t\tasync function openArtifactFetch(url, init = {}) {',
  '\t\t  if (!openArtifactNativeCarrier()) return fetch(url, init);',
  '\t\t  const parsed = new URL(url, `${OPEN_ARTIFACT_LOCAL_ORIGIN}/`);',
  '\t\t  if (parsed.origin !== OPEN_ARTIFACT_LOCAL_ORIGIN) throw new Error("Open Artifact desktop request must target a local library route");',
  '\t\t  const method = (init.method ?? "GET").toUpperCase();',
  '\t\t  const routeKey = `${method} ${parsed.pathname.replace(/^\\/api\\//, "")}`;',
  '\t\t  if (routeKey === "GET open-artifact.artifacts.updates") {',
  '\t\t    init.signal?.throwIfAborted();',
  '\t\t    return new Response("{\\"updates\\":[],\\"failed\\":[]}", { status: 200, headers: { "content-type": "application/json" } });',
  '\t\t  }',
  '\t\t  const build = OPEN_ARTIFACT_NATIVE_ROUTES[routeKey];',
  '\t\t  if (build === void 0) throw new Error("This Open Artifact action is not available in the desktop app");',
  '\t\t  const request = await build(parsed.searchParams, init.body);',
  '\t\t  const answer = await openArtifactCall(request, init.signal);',
  '\t\t  const body = answer.encoding === "base64" ? Uint8Array.from(atob(answer.body), (c) => c.charCodeAt(0)) : answer.body;',
  '\t\t  return new Response(answer.status === 204 ? null : body, { status: answer.status, headers: answer.contentType ? { "content-type": answer.contentType } : {} });',
  '\t\t}',
  '\t\tfunction useOpenArtifactThumbnail(url) {',
  '\t\t  const native = openArtifactNativeCarrier();',
  '\t\t  const [image, setImage] = (0, import_react6.useState)(null);',
  '\t\t  (0, import_react6.useEffect)(() => {',
  '\t\t    if (!native || url === null) return;',
  '\t\t    const abort = new AbortController();',
  '\t\t    void openArtifactFetch(url, { signal: abort.signal }).then(async (response) => {',
  '\t\t      if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/")) return;',
  '\t\t      const type = response.headers.get("content-type");',
  '\t\t      const bytes = new Uint8Array(await response.arrayBuffer());',
  '\t\t      if (!abort.signal.aborted) setImage({ url, src: `data:${type};base64,${openArtifactBase64(bytes)}` });',
  '\t\t    }).catch(() => {',
  '\t\t    });',
  '\t\t    return () => abort.abort();',
  '\t\t  }, [native, url]);',
  '\t\t  return native ? image?.url === url ? image.src : null : url;',
  '\t\t}',
].join('\n')

const FORBIDDEN_ARCHIVED_MARKERS = [
  'artifactDesktopTransport',
  'openArtifactInSystemBrowser',
  'desktop/openArtifactRoute',
]

/**
 * Count exact non-overlapping occurrences of `needle` in `haystack`.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
  let count = 0
  let offset = 0
  while (true) {
    const index = haystack.indexOf(needle, offset)
    if (index === -1) return count
    count += 1
    offset = index + needle.length
  }
}

/**
 * Assert `needle` occurs exactly once in `source`, failing loud when missing or ambiguous.
 * @param {string} source
 * @param {string} needle
 * @param {string} label
 */
function assertSingleOccurrence(source, needle, label) {
  const count = countOccurrences(source, needle)
  if (count === 0) {
    throw new Error(`Open Artifact desktop adapter could not find ${label} in lib/client.js`)
  }
  if (count > 1) {
    throw new Error(`Open Artifact desktop adapter found ambiguous ${label} (${count} matches) in lib/client.js`)
  }
}

/**
 * Assert the native-carrier `EventSource` guard is present exactly once and used at both
 * subscription sites, and that every route fetch, thumbnail image, and viewer open path
 * goes through the native Product Library transport.
 * @param {string} source - patched client source.
 */
function assertNativeAdapter(source) {
  assertSingleOccurrence(source, EVENT_SOURCE_GUARD, 'native-carrier EventSource guard')
  assertSingleOccurrence(source, EVENTS_SITE_REPLACEMENT, 'guarded events subscription')
  assertSingleOccurrence(source, HOST_OPENS_SITE_REPLACEMENT, 'guarded host.open subscription')
  const checks = countOccurrences(source, 'typeof EventSource === "undefined"')
  if (checks !== 1) {
    throw new Error(`Open Artifact desktop adapter left ${checks} EventSource availability checks (expected only the guard)`)
  }
  const constructions = countOccurrences(source, 'new EventSource(')
  if (constructions !== 2) {
    throw new Error(`Open Artifact desktop adapter found ${constructions} EventSource constructions (expected 2 guarded sites)`)
  }
  assertSingleOccurrence(source, NATIVE_TRANSPORT, 'native Product Library transport')
  assertSingleOccurrence(source, THUMBNAIL_SITE_REPLACEMENT, 'native thumbnail site')
  assertSingleOccurrence(source, STORE_OPEN_SITE_REPLACEMENT, 'native store.open viewer site')
  assertSingleOccurrence(source, OPEN_REMOTE_SITE_REPLACEMENT, 'native openRemote viewer site')
  assertSingleOccurrence(source, OPEN_THREAD_SITE_REPLACEMENT, 'native openThread viewer site')
  assertSingleOccurrence(source, JOIN_UPDATES_SITE_REPLACEMENT, 'native joinUpdates guard')
  const unrouted = countOccurrences(source, ROUTE_FETCH_TARGET)
  if (unrouted !== 0) {
    throw new Error(`Open Artifact desktop adapter left ${unrouted} direct route fetches outside the native transport`)
  }
  const routed = countOccurrences(source, ROUTE_FETCH_REPLACEMENT)
  if (routed !== ROUTE_FETCH_SITES) {
    throw new Error(`Open Artifact desktop adapter routed ${routed} fetch sites (expected ${ROUTE_FETCH_SITES})`)
  }
}

/**
 * Verify source digest and apply the scoped `zh.panel` / `zh.title` → `产品库` patch, the
 * native-carrier `EventSource` guard at both subscription sites, and the native Product
 * Library transport and viewer open handoff at every route fetch, thumbnail image, and
 * viewer-open site.
 * @param {string} source - unmodified `dsh-open-artifact@0.17.0` `lib/client.js` contents.
 * @param {{ expectedSha256?: string }} [options]
 * @returns {string} patched client source.
 */
export function patchOpenArtifactClientSource(source, options = {}) {
  const expectedSha256 = options.expectedSha256 ?? OPEN_ARTIFACT_CLIENT_SHA256
  const actualSha256 = createHash('sha256').update(source).digest('hex')
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Open Artifact desktop adapter requires the unmodified 0.17.0 client (expected ${expectedSha256}, got ${actualSha256})`,
    )
  }
  assertSingleOccurrence(source, ZH_HEADER_TARGET, 'zh panel/title target')
  assertSingleOccurrence(source, EN_HEADER_EXPECTED, 'en panel/title block')
  assertSingleOccurrence(source, PANEL_ID_EXPECTED, 'PANEL_ID declaration')
  assertSingleOccurrence(source, ROUTE_URL_ANCHOR, 'routeUrl declaration')
  assertSingleOccurrence(source, EVENTS_SITE_TARGET, 'events EventSource site')
  assertSingleOccurrence(source, HOST_OPENS_SITE_TARGET, 'host.open EventSource site')
  assertSingleOccurrence(source, THUMBNAIL_SITE_TARGET, 'thumbnail image site')
  assertSingleOccurrence(source, STORE_OPEN_SITE_TARGET, 'store.open site')
  assertSingleOccurrence(source, OPEN_REMOTE_SITE_TARGET, 'openRemote site')
  assertSingleOccurrence(source, OPEN_THREAD_SITE_TARGET, 'openThread site')
  assertSingleOccurrence(source, JOIN_UPDATES_SITE_TARGET, 'joinUpdates site')
  const fetchSites = countOccurrences(source, ROUTE_FETCH_TARGET)
  if (fetchSites !== ROUTE_FETCH_SITES) {
    throw new Error(`Open Artifact desktop adapter found ${fetchSites} route fetch sites (expected ${ROUTE_FETCH_SITES}) in lib/client.js`)
  }
  for (const marker of [EVENT_SOURCE_GUARD_NAME, 'openArtifactFetch', 'openArtifactOpenViewer', 'productLibrary/request']) {
    if (source.includes(marker)) {
      throw new Error(`Open Artifact desktop adapter found an existing ${marker} in lib/client.js`)
    }
  }

  const patched = source
    .replace(ZH_HEADER_TARGET, ZH_HEADER_REPLACEMENT)
    .replaceAll(ROUTE_FETCH_TARGET, ROUTE_FETCH_REPLACEMENT)
    .replace(ROUTE_URL_ANCHOR, `${EVENT_SOURCE_GUARD}\n${NATIVE_TRANSPORT}\n${ROUTE_URL_ANCHOR}`)
    .replace(EVENTS_SITE_TARGET, EVENTS_SITE_REPLACEMENT)
    .replace(HOST_OPENS_SITE_TARGET, HOST_OPENS_SITE_REPLACEMENT)
    .replace(THUMBNAIL_SITE_TARGET, THUMBNAIL_SITE_REPLACEMENT)
    .replace(STORE_OPEN_SITE_TARGET, STORE_OPEN_SITE_REPLACEMENT)
    .replace(OPEN_REMOTE_SITE_TARGET, OPEN_REMOTE_SITE_REPLACEMENT)
    .replace(OPEN_THREAD_SITE_TARGET, OPEN_THREAD_SITE_REPLACEMENT)
    .replace(JOIN_UPDATES_SITE_TARGET, JOIN_UPDATES_SITE_REPLACEMENT)
  assertSingleOccurrence(patched, ZH_HEADER_REPLACEMENT, 'patched zh panel/title target')
  assertSingleOccurrence(patched, EN_HEADER_EXPECTED, 'preserved en panel/title block')
  assertSingleOccurrence(patched, PANEL_ID_EXPECTED, 'preserved PANEL_ID declaration')
  assertNativeAdapter(patched)
  return patched
}

/**
 * Verify and patch a freshly unpacked `dsh-open-artifact@0.17.0` package directory in place.
 * @param {string} directory - freshly unpacked Open Artifact package directory.
 * @returns {{ clientPath: string, sourceSha256: string, patchedSha256: string }}
 */
export function adaptOpenArtifact(directory) {
  const clientPath = join(directory, 'lib', 'client.js')
  const source = readFileSync(clientPath, 'utf8')
  const patched = patchOpenArtifactClientSource(source)
  const patchedSha256 = createHash('sha256').update(patched).digest('hex')
  if (patchedSha256 !== OPEN_ARTIFACT_PATCHED_CLIENT_SHA256) {
    throw new Error(
      `Open Artifact desktop adapter produced unexpected output digest ${patchedSha256}`,
    )
  }
  writeFileSync(clientPath, patched)
  return {
    clientPath,
    sourceSha256: OPEN_ARTIFACT_CLIENT_SHA256,
    patchedSha256,
  }
}

/**
 * Verify an adapted `dsh-open-artifact@0.17.0` package directory carries the exact
 * patched `lib/client.js` digest, scoped `产品库` Chinese header, preserved English
 * and panel identity markers, the native-carrier `EventSource` guard at both
 * subscription sites, native Product Library transport and viewer handoff, and no
 * archived transport/carrier markers.
 * @param {string} directory - staged or packaged Open Artifact package directory.
 * @returns {{ clientPath: string, patchedSha256: string }}
 */
export function verifyAdaptedOpenArtifact(directory) {
  const clientPath = join(directory, 'lib', 'client.js')
  const source = readFileSync(clientPath, 'utf8')
  const actualSha256 = createHash('sha256').update(source).digest('hex')
  if (actualSha256 !== OPEN_ARTIFACT_PATCHED_CLIENT_SHA256) {
    throw new Error(
      `Open Artifact adapted client digest mismatch (expected ${OPEN_ARTIFACT_PATCHED_CLIENT_SHA256}, got ${actualSha256})`,
    )
  }
  assertSingleOccurrence(source, ZH_HEADER_REPLACEMENT, 'patched zh panel/title target')
  assertSingleOccurrence(source, EN_HEADER_EXPECTED, 'preserved en panel/title block')
  assertSingleOccurrence(source, PANEL_ID_EXPECTED, 'preserved PANEL_ID declaration')
  assertNativeAdapter(source)
  for (const marker of FORBIDDEN_ARCHIVED_MARKERS) {
    if (source.includes(marker)) {
      throw new Error(`Open Artifact adapted client contains forbidden marker ${marker}`)
    }
  }
  return {
    clientPath,
    patchedSha256: actualSha256,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, directory] = process.argv.slice(2)
  if (command !== 'verify' || !directory) {
    console.error('usage: open-artifact.mjs verify <plugin-dir>')
    process.exit(1)
  }
  console.log(JSON.stringify(verifyAdaptedOpenArtifact(directory)))
}

/**
 * Scoped build-time adapter for the pinned `dsh-open-artifact@0.17.0` browser bundle.
 * Localizes only the Chinese library `panel` and `title` keys to `产品库` and makes the
 * two `EventSource` subscriptions take upstream's existing "EventSource unavailable"
 * branch inside the native desktop carrier, while preserving the upstream SHA-256
 * verification, English dictionary (`Open Artifact`), panel identity (`open-artifact`),
 * fetch transport, and all other strings.
 *
 * The desktop WebView CSP limits `connect-src` to the IPC origin. WebKit throws a
 * synchronous `SecurityError` from `new EventSource(url)` for a CSP-blocked URL, so the
 * unpatched `followHostOpens` effect fails `apply` and the whole desktop boot reports
 * `dsh-open-artifact: failed` when the bundle is enabled before launch.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Exact SHA-256 of the unmodified `dsh-open-artifact@0.17.0` `lib/client.js`. */
export const OPEN_ARTIFACT_CLIENT_SHA256 =
  '3fe8962f5e761116e2741c3def020e0597a7d119eaa5c626030ec8c94530ea42'

/** Exact SHA-256 of `dsh-open-artifact@0.17.0` `lib/client.js` after the scoped `产品库` and native-carrier `EventSource` patch. */
export const OPEN_ARTIFACT_PATCHED_CLIENT_SHA256 =
  '07729c5855d22a57215172dc1f04b2fbd8d31bc455b22112e91bf31370aa5ff8'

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
 * Assert the native-carrier `EventSource` guard is present exactly once, used at both
 * subscription sites, and that no unguarded `EventSource` availability check remains.
 * @param {string} source - patched client source.
 */
function assertEventSourceGuard(source) {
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
}

/**
 * Verify source digest and apply the scoped `zh.panel` / `zh.title` → `产品库` patch plus
 * the native-carrier `EventSource` guard at both subscription sites.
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
  if (source.includes(EVENT_SOURCE_GUARD_NAME)) {
    throw new Error('Open Artifact desktop adapter found an existing EventSource guard in lib/client.js')
  }

  const patched = source
    .replace(ZH_HEADER_TARGET, ZH_HEADER_REPLACEMENT)
    .replace(ROUTE_URL_ANCHOR, `${EVENT_SOURCE_GUARD}\n${ROUTE_URL_ANCHOR}`)
    .replace(EVENTS_SITE_TARGET, EVENTS_SITE_REPLACEMENT)
    .replace(HOST_OPENS_SITE_TARGET, HOST_OPENS_SITE_REPLACEMENT)
  assertSingleOccurrence(patched, ZH_HEADER_REPLACEMENT, 'patched zh panel/title target')
  assertSingleOccurrence(patched, EN_HEADER_EXPECTED, 'preserved en panel/title block')
  assertSingleOccurrence(patched, PANEL_ID_EXPECTED, 'preserved PANEL_ID declaration')
  assertEventSourceGuard(patched)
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
 * subscription sites, and no archived transport/carrier markers.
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
  assertEventSourceGuard(source)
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

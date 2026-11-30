/**
 * Scoped build-time adapter for the pinned `dsh-open-artifact@0.17.0` browser bundle.
 * Localizes only the Chinese library `panel` and `title` keys to `产品库` while
 * preserving the upstream SHA-256 verification, English dictionary (`Open Artifact`),
 * panel identity (`open-artifact`), transport code, and all other strings.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Exact SHA-256 of the unmodified `dsh-open-artifact@0.17.0` `lib/client.js`. */
export const OPEN_ARTIFACT_CLIENT_SHA256 =
  '3fe8962f5e761116e2741c3def020e0597a7d119eaa5c626030ec8c94530ea42'

/** Exact SHA-256 of `dsh-open-artifact@0.17.0` `lib/client.js` after the scoped `产品库` patch. */
export const OPEN_ARTIFACT_PATCHED_CLIENT_SHA256 =
  'd2549305692817014d5965d78775e5e86151563e9cc30f8aeeb94e6af6454f2c'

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
 * Verify source digest and apply the scoped `zh.panel` / `zh.title` → `产品库` patch.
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

  const patched = source.replace(ZH_HEADER_TARGET, ZH_HEADER_REPLACEMENT)
  assertSingleOccurrence(patched, ZH_HEADER_REPLACEMENT, 'patched zh panel/title target')
  assertSingleOccurrence(patched, EN_HEADER_EXPECTED, 'preserved en panel/title block')
  assertSingleOccurrence(patched, PANEL_ID_EXPECTED, 'preserved PANEL_ID declaration')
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
 * and panel identity markers, and no archived transport/carrier markers.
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

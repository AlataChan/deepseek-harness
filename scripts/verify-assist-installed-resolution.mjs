#!/usr/bin/env node
/**
 * Verify sealed private ESM resolution for Octopus desktop assistance entries
 * (`lib/assist-supervisor.js` and `lib/assist-worker.js`).
 *
 * Supports two phases without mixing roles:
 * 1. `--manifests-only` (source plane, clean unbuilt workspace): checks that
 *    `apps/cli/package.json` production `dependencies` and
 *    `packages/experimental/desktop-operation/package.json` declare every static
 *    non-builtin bare import of both private entries plus explicit worker image
 *    and storage roots (`@deepseek-ai/dsh-storage-sqlite`,
 *    `@deepseek-ai/dsh-attachment`, `@deepseek-ai/dsh-attachment-local`).
 * 2. `--app <path>` (built artifact plane, outside signing credential phase):
 *    checks helper uniqueness across `.app`, `assist/manifest.json` SHA-256
 *    digests, CLI/package manifest alignment, sealed `registerHooks` ESM
 *    resolution of both private entries and declared direct/peer dependencies,
 *    fresh IM-excluded and `devDependencies`-stripped collection via the real
 *    `scripts/collect-runtime-deps.mjs`, and a negative control removing
 *    `@deepseek-ai/dsh-storage-sqlite` alongside writable `profile-plugins` /
 *    `$DSH_HOME` copies and `NODE_PATH` followed by a verified restore.
 *
 * Every mutation operates strictly inside a private disposable temp directory
 * removed on exit; target `.app` and repository bytes are never modified.
 *
 * @module scripts/verify-assist-installed-resolution
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_COLLECTOR_PATH = join(SCRIPT_DIR, 'collect-runtime-deps.mjs')

/** Workspace package that owns the private assistance entries. */
export const DESKTOP_OPERATION_PACKAGE = '@deepseek-ai/dsh-experimental-desktop-operation'

/** SQLite storage package exercised by the negative fallback control. */
export const REQUIRED_SQLITE_PACKAGE = '@deepseek-ai/dsh-storage-sqlite'

/** Explicit production CLI dependencies required for the sealed worker closure. */
export const REQUIRED_CLI_PRODUCTION_DEPS = Object.freeze([
  DESKTOP_OPERATION_PACKAGE,
  REQUIRED_SQLITE_PACKAGE,
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-attachment-local',
])

/** Required sealed manifest entries verified in `assist/manifest.json`. */
export const REQUIRED_ASSIST_MANIFEST_KEYS = Object.freeze([
  'locales/en.json',
  'locales/zh.json',
  `../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-supervisor.js`,
  `../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-worker.js`,
])

/** Subpath overrides for declared dependencies that export only named subpaths. */
const EXPORTED_SUBPATH_OVERRIDES = Object.freeze({
  '@deepseek-ai/node-addon-system': '@deepseek-ai/node-addon-system/flock',
})

/** IM collection root and package prefix excluded during IM-independent verification. */
const EXCLUDED_IM_ROOT = '@deepseek-ai/dsh-experimental-session-decisions'
const EXCLUDED_IM_PREFIX = '@deepseek-ai/dsh-experimental-im-'

/**
 * Normalize a bare module specifier to its package name.
 *
 * @param {string} specifier - Raw bare module specifier.
 * @returns {string} Scoped or unscoped package name.
 */
export function toPackageName(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
  }
  const slashIndex = specifier.indexOf('/')
  return slashIndex === -1 ? specifier : specifier.slice(0, slashIndex)
}

/**
 * Strip JS/TS block comments and line comments before scanning import clauses.
 *
 * @param {string} source - UTF-8 source text.
 * @returns {string} Source text with comments blanked out.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1')
}

/**
 * Parse static runtime `import` and `export ... from` specifiers from a single
 * JS or TS module, skipping `import type` and `export type` declarations.
 * Uses a single linear scan without nested regex quantifiers.
 *
 * @param {string} source - UTF-8 source text of the module.
 * @returns {{ readonly relativeSpecifiers: string[]; readonly bareSpecifiers: string[] }} Extracted specifiers.
 */
export function parseStaticRuntimeImports(source) {
  const cleaned = stripComments(source)
  const relativeSpecifiers = new Set()
  const bareSpecifiers = new Set()

  /** @param {string} specifier */
  function record(specifier) {
    if (!specifier || specifier.startsWith('node:') || isBuiltin(specifier)) return
    if (specifier.startsWith('.')) {
      relativeSpecifiers.add(specifier)
    } else {
      bareSpecifiers.add(specifier)
    }
  }

  const lines = cleaned.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart()
    if (!trimmed.startsWith('import ') && !trimmed.startsWith('import{') && !trimmed.startsWith('import\'') && !trimmed.startsWith('import"') && !trimmed.startsWith('export ') && !trimmed.startsWith('export{') && !trimmed.startsWith('export*')) {
      continue
    }
    if (/^(?:import|export)\s+type\b/.test(trimmed)) continue
    // Side-effect import on one line: `import 'pkg'`
    const sideEffect = /^import\s+['"]([^'"]+)['"]/.exec(trimmed)
    if (sideEffect) {
      record(sideEffect[1])
      continue
    }
    // Accumulate multi-line import/re-export clauses until `from '...'` or a non-clause terminator.
    let clause = trimmed
    let foundFrom = /\bfrom\s+['"]([^'"]+)['"]/.exec(clause)
    while (!foundFrom && i + 1 < lines.length && !clause.includes('=') && !clause.includes('(') && (clause.includes('{') || clause.startsWith('import'))) {
      i += 1
      clause += ` ${lines[i].trim()}`
      foundFrom = /\bfrom\s+['"]([^'"]+)['"]/.exec(clause)
      if (clause.includes('}')) break
    }
    if (foundFrom) {
      record(foundFrom[1])
    }
  }

  return {
    relativeSpecifiers: [...relativeSpecifiers].sort(),
    bareSpecifiers: [...bareSpecifiers].sort(),
  }
}

/**
 * Walk a JS or TS entry file and all its local relative runtime imports,
 * returning deduplicated bare package names.
 *
 * @param {string} entryPath - Absolute path to the entry module.
 * @returns {string[]} Sorted unique non-builtin bare package names.
 */
export function collectStaticBarePackages(entryPath) {
  const visited = new Set()
  const packages = new Set()
  /** @param {string} filePath */
  function visit(filePath) {
    const absolute = resolve(filePath)
    if (visited.has(absolute)) return
    visited.add(absolute)
    const { relativeSpecifiers, bareSpecifiers } = parseStaticRuntimeImports(readFileSync(absolute, 'utf8'))
    for (const spec of bareSpecifiers) {
      packages.add(toPackageName(spec))
    }
    for (const rel of relativeSpecifiers) {
      const candidate = resolve(dirname(absolute), rel)
      if (existsSync(candidate)) visit(candidate)
    }
  }
  visit(entryPath)
  return [...packages].sort()
}

/**
 * Verify that `apps/cli/package.json` production `dependencies` and
 * `desktop-operation/package.json` declare every static non-builtin bare import
 * of `assist-worker` and `assist-supervisor`, plus explicit required roots.
 *
 * @param {{
 *   readonly cliManifestPath: string;
 *   readonly desktopOperationManifestPath: string;
 *   readonly workerEntryPath: string;
 *   readonly supervisorEntryPath: string;
 *   readonly requiredCliDeps?: readonly string[];
 * }} options - Manifest and entry paths to check.
 * @returns {{
 *   readonly workerImports: string[];
 *   readonly supervisorImports: string[];
 *   readonly cliProductionDepsCount: number;
 *   readonly checkedRequiredCliDeps: string[];
 * }} Summary of verified declarations.
 */
export function verifyAssistManifestDeclarations(options) {
  const cliManifest = JSON.parse(readFileSync(options.cliManifestPath, 'utf8'))
  const opManifest = JSON.parse(readFileSync(options.desktopOperationManifestPath, 'utf8'))
  const cliDeps = cliManifest.dependencies ?? {}
  const cliDevDeps = cliManifest.devDependencies ?? {}
  const opRuntimeDeps = {
    ...(opManifest.dependencies ?? {}),
    ...(opManifest.peerDependencies ?? {}),
  }

  const workerImports = collectStaticBarePackages(options.workerEntryPath)
  const supervisorImports = collectStaticBarePackages(options.supervisorEntryPath)
  const requiredCliDeps = [...new Set([...(options.requiredCliDeps ?? REQUIRED_CLI_PRODUCTION_DEPS)])].sort()

  const missingInOpFromWorker = workerImports.filter(pkg => !(pkg in opRuntimeDeps))
  if (missingInOpFromWorker.length > 0) {
    throw new Error(
      `assist-worker static imports missing from desktop-operation dependencies/peerDependencies: ${missingInOpFromWorker.join(', ')}`,
    )
  }

  const missingInOpFromSupervisor = supervisorImports.filter(pkg => !(pkg in opRuntimeDeps))
  if (missingInOpFromSupervisor.length > 0) {
    throw new Error(
      `assist-supervisor static imports missing from desktop-operation dependencies/peerDependencies: ${missingInOpFromSupervisor.join(', ')}`,
    )
  }

  const expectedInCliProd = [...new Set([...workerImports, ...requiredCliDeps])].sort()
  const missingInCliProd = expectedInCliProd.filter(pkg => !(pkg in cliDeps))
  if (missingInCliProd.length > 0) {
    throw new Error(
      `CLI production dependencies missing required assist worker packages: ${missingInCliProd.join(', ')}`,
    )
  }

  const duplicatedInCliDev = expectedInCliProd.filter(pkg => pkg in cliDevDeps)
  if (duplicatedInCliDev.length > 0) {
    throw new Error(
      `CLI devDependencies duplicates required production assist worker packages: ${duplicatedInCliDev.join(', ')}`,
    )
  }

  return {
    workerImports,
    supervisorImports,
    cliProductionDepsCount: Object.keys(cliDeps).length,
    checkedRequiredCliDeps: requiredCliDeps,
  }
}

/**
 * Compute hex SHA-256 digest of a file.
 *
 * @param {string} filePath - Absolute file path.
 * @returns {string} Lowercase hex SHA-256 digest.
 */
function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Recursively clone a directory tree using pure Node `fs` calls with
 * `COPYFILE_FICLONE` when available (copy-on-write on APFS, standard copy elsewhere).
 *
 * @param {string} sourceDir - Existing source directory.
 * @param {string} targetDir - Destination directory path.
 * @param {(relativePath: string) => boolean} [filter] - Optional predicate returning false to skip an entry.
 */
function cloneDirectorySync(sourceDir, targetDir, filter) {
  /** @param {string} currentSource @param {string} currentTarget */
  function walk(currentSource, currentTarget) {
    mkdirSync(currentTarget, { recursive: true })
    for (const entry of readdirSync(currentSource)) {
      const srcPath = join(currentSource, entry)
      const rel = relative(sourceDir, srcPath)
      if (filter && !filter(rel)) continue
      const dstPath = join(currentTarget, entry)
      const st = lstatSync(srcPath)
      if (st.isDirectory()) {
        walk(srcPath, dstPath)
      } else if (st.isSymbolicLink()) {
        const target = realpathSync(srcPath)
        const targetStat = lstatSync(target)
        if (targetStat.isDirectory()) {
          walk(target, dstPath)
        } else {
          copyFileSync(target, dstPath, fsConstants.COPYFILE_FICLONE)
          chmodSync(dstPath, targetStat.mode & 0o777)
        }
      } else if (st.isFile()) {
        copyFileSync(srcPath, dstPath, fsConstants.COPYFILE_FICLONE)
        chmodSync(dstPath, st.mode & 0o777)
      }
    }
  }
  walk(sourceDir, targetDir)
}

/**
 * Scan an `.app` bundle and verify that `Contents/Helpers/octopus-assist-helper`
 * is the single executable helper binary with zero name or digest duplicates.
 *
 * @param {string} appPath - Absolute path to the `.app` bundle.
 * @returns {{
 *   readonly helperCount: number;
 *   readonly helperDigestMatches: number;
 *   readonly helperSha256: string;
 *   readonly diagnosticCount: number;
 * }} Helper uniqueness counts and digest.
 */
export function verifySingleBundledHelper(appPath) {
  const root = resolve(appPath)
  const expectedHelper = join(root, 'Contents/Helpers/octopus-assist-helper')
  const expectedDiag = join(root, 'Contents/Helpers/octopus-assist-diagnostic-fixture')
  if (!existsSync(expectedHelper)) {
    throw new Error(`Missing bundled helper at ${expectedHelper}`)
  }
  const helperStat = lstatSync(expectedHelper)
  if (!helperStat.isFile() || helperStat.isSymbolicLink()) {
    throw new Error(`Bundled helper must be a regular non-symlink file: ${expectedHelper}`)
  }
  if ((helperStat.mode & 0o111) === 0) {
    throw new Error(`Bundled helper is not executable: ${expectedHelper}`)
  }
  const helperSize = helperStat.size
  const helperSha256 = sha256File(expectedHelper)

  const helperNameMatches = []
  const helperDigestMatches = []
  const diagNameMatches = []

  /** @param {string} dir */
  function scan(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if (entry === 'octopus-assist-helper') {
        helperNameMatches.push(relative(root, full))
      } else if (entry === 'octopus-assist-diagnostic-fixture') {
        diagNameMatches.push(relative(root, full))
      }
      if (st.isDirectory()) {
        scan(full)
      } else if (st.isFile() && st.size === helperSize) {
        if (sha256File(full) === helperSha256) {
          helperDigestMatches.push(relative(root, full))
        }
      }
    }
  }
  scan(root)

  if (helperNameMatches.length !== 1 || helperNameMatches[0] !== 'Contents/Helpers/octopus-assist-helper') {
    throw new Error(
      `Expected exactly 1 octopus-assist-helper at Contents/Helpers/octopus-assist-helper, found ${helperNameMatches.length}: ${helperNameMatches.join(', ')}`,
    )
  }
  if (helperDigestMatches.length !== 1 || helperDigestMatches[0] !== 'Contents/Helpers/octopus-assist-helper') {
    throw new Error(
      `Found duplicate binary matching octopus-assist-helper SHA-256: ${helperDigestMatches.join(', ')}`,
    )
  }
  if (existsSync(expectedDiag)) {
    if (diagNameMatches.length !== 1 || diagNameMatches[0] !== 'Contents/Helpers/octopus-assist-diagnostic-fixture') {
      throw new Error(
        `Expected at most 1 octopus-assist-diagnostic-fixture at Contents/Helpers/, found ${diagNameMatches.length}: ${diagNameMatches.join(', ')}`,
      )
    }
  } else if (diagNameMatches.length > 0) {
    throw new Error(`Unexpected octopus-assist-diagnostic-fixture outside Contents/Helpers/: ${diagNameMatches.join(', ')}`)
  }

  return {
    helperCount: helperNameMatches.length,
    helperDigestMatches: helperDigestMatches.length,
    helperSha256,
    diagnosticCount: diagNameMatches.length,
  }
}

/**
 * Verify every required and declared SHA-256 entry in
 * `<resourcesDir>/assist/manifest.json` resolves strictly inside
 * `<resourcesDir>` and matches file bytes.
 *
 * @param {string} resourcesDir - Path to `Contents/Resources/resources`.
 * @returns {{ readonly verifiedFiles: number }} Count of verified manifest entries.
 */
export function verifyAssistManifestDigests(resourcesDir) {
  const canonicalResources = realpathSync(resourcesDir)
  const manifestPath = join(canonicalResources, 'assist/manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing sealed assist manifest: ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const files = manifest?.files
  if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
    throw new Error(`Invalid or empty assist manifest files table: ${manifestPath}`)
  }
  const missingKeys = REQUIRED_ASSIST_MANIFEST_KEYS.filter(
    key => typeof files[key] !== 'string' || !/^[0-9a-f]{64}$/.test(files[key]),
  )
  if (missingKeys.length > 0) {
    throw new Error(`Incomplete assist manifest; missing or invalid required entries: ${missingKeys.join(', ')}`)
  }
  let count = 0
  for (const [relPath, expectedHash] of Object.entries(files)) {
    const resolvedPath = realpathSync(resolve(canonicalResources, 'assist', relPath))
    if (!resolvedPath.startsWith(`${canonicalResources}/`)) {
      throw new Error(`Manifest entry escapes resources directory: ${relPath} -> ${resolvedPath}`)
    }
    const actualHash = sha256File(resolvedPath)
    if (actualHash !== expectedHash) {
      throw new Error(`Manifest SHA-256 mismatch for ${relPath}: expected ${expectedHash}, got ${actualHash}`)
    }
    count += 1
  }
  return { verifiedFiles: count }
}

/**
 * Build a clean environment for isolated child Node processes.
 *
 * @param {string} tempHome - Disposable HOME path for the child process.
 * @param {string} tempDir - Disposable TMPDIR path for the child process.
 * @param {Record<string, string>} [extra] - Additional explicit env variables.
 * @returns {Record<string, string>} Sanitized environment map.
 */
function buildCleanChildEnv(tempHome, tempDir, extra = {}) {
  /** @type {Record<string, string>} */
  const env = {
    HOME: tempHome,
    DSH_HOME: join(tempHome, '.dsh'),
    TMPDIR: tempDir,
    PATH: '/usr/bin:/bin',
    ...extra,
  }
  if (process.env.REVIEW_LOG) {
    env.REVIEW_LOG = process.env.REVIEW_LOG
  }
  return env
}

/**
 * Build the isolated ESM resolution probe module source executed under bundled Node.
 *
 * @returns {string} ESM module text for the resolution probe.
 */
function buildProbeModuleSource() {
  return `import assert from 'node:assert/strict'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const resourcesDir = realpathSync(resolve(process.argv[2]))
const mode = process.argv[3]
const cliManifestPath = process.argv[4]
const baseDir = realpathSync(resolve(resourcesDir, 'harness/node_modules'))
const basePrefix = baseDir.endsWith('/') ? baseDir : baseDir + '/'
const opDir = basePrefix + '${DESKTOP_OPERATION_PACKAGE}/'
const opManifest = JSON.parse(readFileSync(opDir + 'package.json', 'utf8'))
const cliManifest = JSON.parse(readFileSync(cliManifestPath, 'utf8'))
const subpathOverrides = ${JSON.stringify(EXPORTED_SUBPATH_OVERRIDES)}
const requiredCliRoots = ${JSON.stringify(REQUIRED_CLI_PRODUCTION_DEPS)}

function toPkgName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/')
    return parts.length >= 2 ? parts[0] + '/' + parts[1] : spec
  }
  const idx = spec.indexOf('/')
  return idx === -1 ? spec : spec.slice(0, idx)
}

function assertSealed(filePath) {
  const real = realpathSync(filePath)
  assert.ok(real.startsWith(basePrefix), 'External resolution outside sealed harness: ' + real)
  return real.slice(basePrefix.length)
}

function assertSealedEsmResolution(specifier, parentUrl) {
  overrideParentUrl = parentUrl
  let resolvedUrl
  try {
    resolvedUrl = import.meta.resolve(specifier)
  } finally {
    overrideParentUrl = null
  }
  assert.ok(!isBuiltin(resolvedUrl), 'Expected sealed package file, got builtin: ' + resolvedUrl)
  const resolvedPath = fileURLToPath(resolvedUrl)
  const rel = assertSealed(resolvedPath)
  assert.ok(statSync(realpathSync(resolvedPath)).isFile(), 'Resolved ESM target is not a file: ' + resolvedPath)
  return { resolvedUrl, rel }
}

function extractLiteralDynamicBareImports(source) {
  const specs = new Set()
  const pattern = /\\bimport\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)/g
  for (const match of source.matchAll(pattern)) {
    const spec = match[1]
    if (!spec || spec.startsWith('node:') || spec.startsWith('.') || isBuiltin(spec)) continue
    specs.add(spec)
  }
  return [...specs].sort()
}

const directWorkerImports = new Set()
const directSupervisorImports = new Set()
const sealedFiles = new Set()
const edges = new Set()
let recordingEntryGraph = true
let overrideParentUrl = null
let lastResolveFailure = null

registerHooks({
  resolve(specifier, context, next) {
    const effectiveContext =
      overrideParentUrl !== null && context.parentURL === import.meta.url
        ? { ...context, parentURL: overrideParentUrl }
        : context
    let result
    try {
      result = next(specifier, effectiveContext)
    } catch (err) {
      lastResolveFailure = {
        specifier,
        parentURL: effectiveContext.parentURL ?? '',
        code: err?.code ?? '',
        message: String(err?.message ?? ''),
      }
      throw err
    }
    if (!isBuiltin(result.url)) {
      const rel = assertSealed(fileURLToPath(result.url))
      if (recordingEntryGraph) {
        sealedFiles.add(rel)
        const parentUrl = context.parentURL ?? ''
        if (!specifier.startsWith('file:') && !specifier.startsWith('.')) {
          if (parentUrl.endsWith('/lib/assist-worker.js')) directWorkerImports.add(toPkgName(specifier))
          if (parentUrl.endsWith('/lib/assist-supervisor.js')) directSupervisorImports.add(toPkgName(specifier))
        }
        const normSpec = specifier.startsWith('file:') ? 'entry:' + rel : specifier
        edges.add(normSpec + ' => ' + rel)
      }
    }
    return result
  },
})

const supervisorPath = realpathSync(opDir + 'lib/assist-supervisor.js')
const workerPath = realpathSync(opDir + 'lib/assist-worker.js')
const supervisorUrl = pathToFileURL(supervisorPath).href
const workerUrl = pathToFileURL(workerPath).href

for (const [entryName, entryPath, expectedExport] of [
  ['assist-supervisor', supervisorPath, 'executeAssistSupervisorCli'],
  ['assist-worker', workerPath, 'runSealedAssistWorkerSession'],
]) {
  try {
    const mod = await import(pathToFileURL(entryPath).href)
    assert.equal(typeof mod[expectedExport], 'function', entryName + ' missing export ' + expectedExport)
  } catch (err) {
    if (mode === 'missing-sqlite' && entryName === 'assist-worker') {
      assert.equal(err?.code, 'ERR_MODULE_NOT_FOUND', 'Expected ERR_MODULE_NOT_FOUND, got ' + String(err?.code))
      assert.ok(lastResolveFailure !== null, 'Missing failing resolution metadata for missing-sqlite control')
      assert.equal(
        lastResolveFailure.specifier,
        '${REQUIRED_SQLITE_PACKAGE}',
        'Expected failing specifier ${REQUIRED_SQLITE_PACKAGE}, got ' + String(lastResolveFailure.specifier),
      )
      assert.ok(lastResolveFailure.parentURL.startsWith('file:'), 'Expected file: parentURL, got ' + lastResolveFailure.parentURL)
      const actualParentPath = realpathSync(fileURLToPath(lastResolveFailure.parentURL))
      assert.equal(
        actualParentPath,
        workerPath,
        'Expected ${REQUIRED_SQLITE_PACKAGE} failure owned by assist-worker.js (' + workerPath + '), got ' + actualParentPath,
      )
      const msg = String(err?.message ?? '')
      assert.ok(msg.includes('${REQUIRED_SQLITE_PACKAGE}'), 'Missing package name in error: ' + msg)
      assert.ok(msg.includes(workerPath), 'Expected error message to name assist-worker.js owner: ' + msg)
      process.stdout.write(JSON.stringify({
        ok: true,
        mode,
        code: err.code,
        specifier: lastResolveFailure.specifier,
        parentPath: actualParentPath,
        message: err.message,
      }) + '\\n')
      process.exit(0)
    }
    throw err
  }
}

assert.notEqual(mode, 'missing-sqlite', 'assist-worker unexpectedly imported without ${REQUIRED_SQLITE_PACKAGE}')
recordingEntryGraph = false

// Verify every declared direct and peer dependency under ESM import conditions inside the sealed harness.
const opDeps = Object.keys(opManifest.dependencies ?? {}).sort()
const opPeers = Object.keys(opManifest.peerDependencies ?? {}).sort()
for (const pkgName of [...opDeps, ...opPeers]) {
  const resolveTarget = subpathOverrides[pkgName] ?? pkgName
  const parentUrl = pkgName === '@deepseek-ai/node-addon-system' ? supervisorUrl : workerUrl
  const { resolvedUrl } = assertSealedEsmResolution(resolveTarget, parentUrl)
  if (resolveTarget === '@deepseek-ai/node-addon-system/flock') {
    await import(resolvedUrl)
  }
}

// Verify every literal lazy dynamic import in both private entries resolves under ESM import conditions.
for (const [entryPath, entryUrl] of [
  [supervisorPath, supervisorUrl],
  [workerPath, workerUrl],
]) {
  const lazySpecs = extractLiteralDynamicBareImports(readFileSync(entryPath, 'utf8'))
  for (const spec of lazySpecs) {
    const { resolvedUrl } = assertSealedEsmResolution(spec, entryUrl)
    if (spec === '@deepseek-ai/node-addon-system/flock') {
      await import(resolvedUrl)
    }
  }
}

// Verify every required CLI production root exists and resolves under ESM import conditions inside this harness.
const harnessAnchorUrl = pathToFileURL(resolve(resourcesDir, 'harness/package.json')).href
for (const pkgName of requiredCliRoots) {
  assertSealed(basePrefix + pkgName + '/package.json')
  if (pkgName === '${DESKTOP_OPERATION_PACKAGE}') continue
  const resolveTarget = subpathOverrides[pkgName] ?? pkgName
  assertSealedEsmResolution(resolveTarget, harnessAnchorUrl)
}

const opAllowed = new Set([...opDeps, ...opPeers])
const cliProdDeps = cliManifest.dependencies ?? {}
for (const pkgName of directWorkerImports) {
  assert.ok(opAllowed.has(pkgName), 'assist-worker import undeclared on desktop-operation: ' + pkgName)
  assert.ok(pkgName in cliProdDeps, 'assist-worker import missing from CLI production dependencies: ' + pkgName)
}
for (const pkgName of directSupervisorImports) {
  assert.ok(opAllowed.has(pkgName), 'assist-supervisor import undeclared on desktop-operation: ' + pkgName)
}

assert.ok(directWorkerImports.has('${REQUIRED_SQLITE_PACKAGE}'), 'Expected assist-worker to import ${REQUIRED_SQLITE_PACKAGE}')
assert.ok('${REQUIRED_SQLITE_PACKAGE}' in cliProdDeps, 'Expected ${REQUIRED_SQLITE_PACKAGE} in CLI production dependencies')
assert.ok(
  ![...sealedFiles].some(rel => rel.includes('dsh-experimental-im-')),
  'Unexpected IM package resolved inside sealed closure',
)

process.stdout.write(JSON.stringify({
  ok: true,
  mode,
  directDepsCount: opDeps.length,
  peerDepsCount: opPeers.length,
  workerDirectImports: [...directWorkerImports].sort(),
  supervisorDirectImports: [...directSupervisorImports].sort(),
  sealedFilesCount: sealedFiles.size,
  edges: [...edges].sort(),
}) + '\\n')
`
}

/**
 * Run a child Node command and fail loud with diagnostics on non-zero exit
 * unless `allowFailure` is set.
 *
 * @param {string} nodeBin - Path to Node executable.
 * @param {readonly string[]} args - Arguments passed to Node.
 * @param {{ readonly env: Record<string, string>; readonly preloadGuardPath?: string; readonly allowFailure?: boolean }} options - Execution options.
 * @returns {{ readonly status: number | null; readonly stdout: string; readonly stderr: string }} Process result.
 */
function runNodeCommand(nodeBin, args, options) {
  const fullArgs = options.preloadGuardPath ? ['--import', options.preloadGuardPath, ...args] : [...args]
  const res = spawnSync(nodeBin, fullArgs, {
    encoding: 'utf8',
    env: options.env,
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (res.error) {
    throw new Error(`Failed to execute ${nodeBin}: ${res.error.message}`)
  }
  if (!options.allowFailure && res.status !== 0) {
    throw new Error(
      `Child Node exited with code ${String(res.status)}\nargs: ${fullArgs.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    )
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  }
}

/**
 * Remove excluded IM roots and `devDependencies` from a CLI manifest object.
 *
 * @param {Record<string, unknown>} cliManifest - Parsed CLI `package.json`.
 * @returns {{ readonly sanitized: Record<string, unknown>; readonly removedRoots: string[] }} Sanitized manifest and removed root names.
 */
export function stripImAndDevDepsFromCliManifest(cliManifest) {
  const sanitized = structuredClone(cliManifest)
  const removedRoots = []
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const map = sanitized[field]
    if (!map || typeof map !== 'object') continue
    for (const key of Object.keys(map)) {
      if (key === EXCLUDED_IM_ROOT || key.startsWith(EXCLUDED_IM_PREFIX)) {
        delete map[key]
        removedRoots.push(key)
      }
    }
  }
  delete sanitized.devDependencies
  return {
    sanitized,
    removedRoots: [...new Set(removedRoots)].sort(),
  }
}

/**
 * Check whether a relative path under `node_modules/` belongs to an excluded IM package.
 *
 * @param {string} relPath - Path relative to `node_modules/`.
 * @returns {boolean} True when the path belongs to an excluded IM root or plugin.
 */
function isExcludedImNodeModulesPath(relPath) {
  const normalized = relPath.split('\\').join('/')
  return (
    normalized === EXCLUDED_IM_ROOT ||
    normalized.startsWith(`${EXCLUDED_IM_ROOT}/`) ||
    normalized.startsWith(EXCLUDED_IM_PREFIX)
  )
}

/**
 * Collect package directory names under a flat `node_modules` directory.
 *
 * @param {string} nodeModulesDir - Path to `node_modules`.
 * @returns {string[]} Sorted package names present at top level.
 */
function listFlatPackages(nodeModulesDir) {
  const names = []
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith('.')) continue
    const full = join(nodeModulesDir, entry)
    if (!lstatSync(full).isDirectory()) continue
    if (entry.startsWith('@')) {
      for (const scoped of readdirSync(full)) {
        const scopedFull = join(full, scoped)
        if (lstatSync(scopedFull).isDirectory() && existsSync(join(scopedFull, 'package.json'))) {
          names.push(`${entry}/${scoped}`)
        }
      }
    } else if (existsSync(join(full, 'package.json'))) {
      names.push(entry)
    }
  }
  return names.sort()
}

/**
 * Mirror packages in a flat `graph/node_modules` farm whose `./package.json` is
 * hidden by `exports` into `graph/node_modules/.pnpm/store/node_modules/` so
 * `scripts/collect-runtime-deps.mjs` preserves the exact store-index fallback
 * without reintroducing any physically excluded IM packages.
 *
 * @param {string} graphDir - Disposable graph directory containing `package.json` and `node_modules/`.
 * @returns {number} Number of store-only packages mirrored.
 */
function populateStoreFallbackForUnexportedManifests(graphDir) {
  const nodeModulesDir = join(graphDir, 'node_modules')
  const anchorReq = createRequire(join(graphDir, 'package.json'))
  const storeRoot = join(nodeModulesDir, '.pnpm/store/node_modules')
  let mirrored = 0
  for (const pkgName of listFlatPackages(nodeModulesDir)) {
    if (pkgName.startsWith('@deepseek-ai/')) continue
    let resolvable = false
    try {
      anchorReq.resolve(`${pkgName}/package.json`)
      resolvable = true
    } catch {
      try {
        anchorReq.resolve(pkgName)
        resolvable = true
      } catch {
        resolvable = false
      }
    }
    if (!resolvable) {
      cloneDirectorySync(join(nodeModulesDir, pkgName), join(storeRoot, pkgName))
      mirrored += 1
    }
  }
  return mirrored
}

/**
 * Extract normalized unresolved package names from a `.collect-manifest.json`.
 *
 * @param {string} manifestPath - Path to `.collect-manifest.json`.
 * @returns {Set<string>} Unresolved package names.
 */
function readUnresolvedPackageNames(manifestPath) {
  if (!existsSync(manifestPath)) return new Set()
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const unresolved = Array.isArray(parsed.unresolved) ? parsed.unresolved : []
  return new Set(unresolved.map(entry => String(entry).split(' (from ')[0]))
}

/**
 * Run the full sealed private ESM resolution verification suite on a built `.app`
 * bundle using private disposable copies only.
 *
 * @param {{
 *   readonly appPath: string;
 *   readonly nodeBin?: string;
 *   readonly collectorPath?: string;
 *   readonly cliManifestPath?: string;
 *   readonly preloadGuardPath?: string;
 *   readonly skipHelperCheck?: boolean;
 *   readonly onBeforeCleanup?: (scratchRoot: string) => void;
 * }} options - Artifact verification paths and options.
 * @returns {{
 *   readonly helper: ReturnType<typeof verifySingleBundledHelper> | null;
 *   readonly manifestDigests: ReturnType<typeof verifyAssistManifestDigests>;
 *   readonly manifestDeclarations: ReturnType<typeof verifyAssistManifestDeclarations>;
 *   readonly originalProbe: {
 *     readonly directDepsCount: number;
 *     readonly peerDepsCount: number;
 *     readonly workerDirectImports: string[];
 *     readonly supervisorDirectImports: string[];
 *     readonly sealedFilesCount: number;
 *   };
 *   readonly freshCollection: {
 *     readonly removedRoots: string[];
 *     readonly collectedPackagesCount: number;
 *     readonly unresolvedCount: number;
 *     readonly additionalUnresolvedCount: number;
 *     readonly sealedFilesCount: number;
 *     readonly edgesMatchOriginal: boolean;
 *   };
 *   readonly negativeControl: {
 *     readonly cjsSiblingResolved: boolean;
 *     readonly rawEsmExitCode: number;
 *     readonly hookedMissingCode: string;
 *     readonly failingSpecifier: string;
 *     readonly failingOwnerVerified: boolean;
 *     readonly restoredExitCode: number;
 *   };
 * }} Structured verification summary.
 */
export function verifyAssistInstalledResolution(options) {
  const appPath = resolve(options.appPath)
  const resourcesDir = join(appPath, 'Contents/Resources/resources')
  const nodeBin = resolve(options.nodeBin ?? join(resourcesDir, 'node'))
  const collectorPath = resolve(options.collectorPath ?? DEFAULT_COLLECTOR_PATH)
  const cliManifestPath = resolve(options.cliManifestPath ?? join(resourcesDir, 'harness/package.json'))
  const preloadGuardPath = options.preloadGuardPath ? resolve(options.preloadGuardPath) : undefined

  if (!existsSync(nodeBin)) {
    throw new Error(`Missing bundled Node binary: ${nodeBin}`)
  }
  if (!existsSync(collectorPath)) {
    throw new Error(`Missing runtime dependency collector: ${collectorPath}`)
  }

  const helper = options.skipHelperCheck ? null : verifySingleBundledHelper(appPath)
  const manifestDigests = verifyAssistManifestDigests(resourcesDir)

  const opDirInApp = join(resourcesDir, 'harness/node_modules', DESKTOP_OPERATION_PACKAGE)
  const manifestDeclarations = verifyAssistManifestDeclarations({
    cliManifestPath,
    desktopOperationManifestPath: join(opDirInApp, 'package.json'),
    workerEntryPath: join(opDirInApp, 'lib/assist-worker.js'),
    supervisorEntryPath: join(opDirInApp, 'lib/assist-supervisor.js'),
  })

  const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-assist-resolution-'))
  chmodSync(scratchRoot, 0o700)
  try {
    const tempHome = join(scratchRoot, 'home')
    const tempDir = join(scratchRoot, 'tmp')
    mkdirSync(tempHome, { recursive: true })
    mkdirSync(tempDir, { recursive: true })

    const probeScriptPath = join(scratchRoot, 'probe.mjs')
    writeFileSync(probeScriptPath, buildProbeModuleSource(), 'utf8')

    // 1. Verify positive sealed resolution read-only against target resources.
    const copiedCliManifestPath = join(scratchRoot, 'cli-package.json')
    writeFileSync(copiedCliManifestPath, readFileSync(cliManifestPath, 'utf8'), 'utf8')

    const cleanEnv = buildCleanChildEnv(tempHome, tempDir)
    const originalProbeRun = runNodeCommand(
      nodeBin,
      ['--no-global-search-paths', probeScriptPath, resourcesDir, 'positive', copiedCliManifestPath],
      { env: cleanEnv, preloadGuardPath },
    )
    const originalProbe = JSON.parse(originalProbeRun.stdout.trim())

    // 2. Run the real collector into a brand-new nonexistent directory with IM and devDependencies removed.
    const graphDir = join(scratchRoot, 'graph')
    mkdirSync(graphDir, { recursive: true })
    const rawCliManifest = JSON.parse(readFileSync(cliManifestPath, 'utf8'))
    const { sanitized: sanitizedCliManifest, removedRoots } = stripImAndDevDepsFromCliManifest(rawCliManifest)
    const graphManifestPath = join(graphDir, 'package.json')
    writeFileSync(graphManifestPath, `${JSON.stringify(sanitizedCliManifest, null, 2)}\n`, 'utf8')
    writeFileSync(join(graphDir, 'pnpm-workspace.yaml'), 'packages:\n  - node_modules/@deepseek-ai/*\n', 'utf8')
    cloneDirectorySync(
      join(resourcesDir, 'harness/node_modules'),
      join(graphDir, 'node_modules'),
      relPath => relPath !== '.collect-manifest.json' && !isExcludedImNodeModulesPath(relPath),
    )
    populateStoreFallbackForUnexportedManifests(graphDir)

    const freshDir = join(scratchRoot, 'fresh')
    const freshHarnessDir = join(freshDir, 'harness')
    const freshNodeModules = join(freshHarnessDir, 'node_modules')
    assert.equal(existsSync(freshNodeModules), false, 'Fresh collector target must not preexist')

    runNodeCommand(
      nodeBin,
      ['--no-global-search-paths', collectorPath, graphManifestPath, freshNodeModules],
      { env: cleanEnv, preloadGuardPath },
    )

    cloneDirectorySync(join(resourcesDir, 'assist'), join(freshDir, 'assist'))
    const freshCliManifestPath = join(freshHarnessDir, 'package.json')
    writeFileSync(freshCliManifestPath, `${JSON.stringify(sanitizedCliManifest, null, 2)}\n`, 'utf8')

    const freshCollectManifestPath = join(freshNodeModules, '.collect-manifest.json')
    assert.equal(existsSync(freshCollectManifestPath), true, 'Collector did not emit .collect-manifest.json')
    const freshCollectManifest = JSON.parse(readFileSync(freshCollectManifestPath, 'utf8'))
    const collectedPackages = Array.isArray(freshCollectManifest.packages) ? freshCollectManifest.packages : []
    const leakedImPackages = collectedPackages.filter(
      pkg => pkg === EXCLUDED_IM_ROOT || pkg.startsWith(EXCLUDED_IM_PREFIX),
    )
    if (leakedImPackages.length > 0) {
      throw new Error(`Fresh IM-excluded collection unexpectedly retained IM packages: ${leakedImPackages.join(', ')}`)
    }
    if (existsSync(join(freshNodeModules, EXCLUDED_IM_ROOT))) {
      throw new Error(`Fresh IM-excluded collection unexpectedly created ${EXCLUDED_IM_ROOT}`)
    }
    const deepseekScopeDir = join(freshNodeModules, '@deepseek-ai')
    if (existsSync(deepseekScopeDir)) {
      const leakedDirs = readdirSync(deepseekScopeDir).filter(name => name.startsWith('dsh-experimental-im-'))
      if (leakedDirs.length > 0) {
        throw new Error(`Fresh IM-excluded collection contains IM directories: ${leakedDirs.join(', ')}`)
      }
    }

    const originalCollectManifestPath = join(resourcesDir, 'harness/node_modules/.collect-manifest.json')
    const originalUnresolved = readUnresolvedPackageNames(originalCollectManifestPath)
    const freshUnresolved = readUnresolvedPackageNames(freshCollectManifestPath)
    const opManifest = JSON.parse(readFileSync(join(opDirInApp, 'package.json'), 'utf8'))
    const requiredRuntimePackages = [...new Set([
      ...REQUIRED_CLI_PRODUCTION_DEPS,
      ...manifestDeclarations.workerImports,
      ...manifestDeclarations.supervisorImports,
      ...Object.keys(opManifest.dependencies ?? {}),
      ...Object.keys(opManifest.peerDependencies ?? {}),
    ])].sort()
    const unresolvedRequired = requiredRuntimePackages.filter(
      pkg => freshUnresolved.has(pkg) || originalUnresolved.has(pkg),
    )
    if (unresolvedRequired.length > 0) {
      throw new Error(
        `Required desktop-assistance package is unresolved in collection manifest: ${unresolvedRequired.join(', ')}`,
      )
    }
    const collectedPackageSet = new Set(collectedPackages)
    const missingRequiredInFresh = requiredRuntimePackages.filter(
      pkg => !collectedPackageSet.has(pkg) || !existsSync(join(freshNodeModules, pkg, 'package.json')),
    )
    if (missingRequiredInFresh.length > 0) {
      throw new Error(
        `Fresh IM-excluded collection is missing required desktop-assistance packages: ${missingRequiredInFresh.join(', ')}`,
      )
    }
    const additionalUnresolved = [...freshUnresolved].filter(name => !originalUnresolved.has(name)).sort()
    if (existsSync(originalCollectManifestPath) && additionalUnresolved.length > 0) {
      throw new Error(
        `Fresh IM-excluded collection introduced unresolved packages absent from sealed harness: ${additionalUnresolved.join(', ')}`,
      )
    }

    const freshProbeRun = runNodeCommand(
      nodeBin,
      ['--no-global-search-paths', probeScriptPath, freshDir, 'positive', freshCliManifestPath],
      { env: cleanEnv, preloadGuardPath },
    )
    const freshProbe = JSON.parse(freshProbeRun.stdout.trim())
    const edgesMatchOriginal =
      freshProbe.edges.length === originalProbe.edges.length &&
      freshProbe.edges.every((edge, idx) => edge === originalProbe.edges[idx])
    if (!edgesMatchOriginal) {
      throw new Error('Fresh IM-excluded ESM resolution edges diverged from sealed harness edges')
    }

    // 3. Negative control: remove @deepseek-ai/dsh-storage-sqlite while exposing writable
    //    profile-plugins and $DSH_HOME copies via NODE_PATH, require failure owned by
    //    assist-worker.js without fallback, and always restore before cleanup.
    const sealedSqliteDir = join(freshNodeModules, REQUIRED_SQLITE_PACKAGE)
    assert.equal(existsSync(sealedSqliteDir), true, `Missing ${REQUIRED_SQLITE_PACKAGE} in fresh closure`)

    const siblingProfileNodeModules = join(freshDir, 'profile-plugins/node_modules')
    const tempDshHome = join(scratchRoot, 'dsh-home')
    const homeProfileNodeModules = join(tempDshHome, 'profile-plugins/node_modules')
    mkdirSync(join(siblingProfileNodeModules, '@deepseek-ai'), { recursive: true })
    mkdirSync(join(homeProfileNodeModules, '@deepseek-ai'), { recursive: true })

    const movedSqliteDir = join(siblingProfileNodeModules, REQUIRED_SQLITE_PACKAGE)
    const homeSqliteDir = join(homeProfileNodeModules, REQUIRED_SQLITE_PACKAGE)
    const freshOpLib = join(freshNodeModules, DESKTOP_OPERATION_PACKAGE, 'lib')
    const freshSupervisorPath = join(freshOpLib, 'assist-supervisor.js')
    const freshWorkerPath = join(freshOpLib, 'assist-worker.js')
    const canonicalFreshWorkerPath = realpathSync(freshWorkerPath)
    const freshSupervisorUrl = pathToFileURL(freshSupervisorPath).href
    const freshWorkerUrl = pathToFileURL(freshWorkerPath).href

    let rawMissingRun
    let hookedMissing
    let sqliteMoved = false
    try {
      renameSync(sealedSqliteDir, movedSqliteDir)
      sqliteMoved = true
      cloneDirectorySync(movedSqliteDir, homeSqliteDir)

      const negativeEnv = buildCleanChildEnv(tempHome, tempDir, {
        DSH_HOME: tempDshHome,
        NODE_PATH: `${siblingProfileNodeModules}:${homeProfileNodeModules}`,
      })

      // Confirm NODE_PATH genuinely exposes the writable sibling copy to CJS resolution.
      const cjsProbeRun = runNodeCommand(
        nodeBin,
        ['-e', `process.stdout.write(require.resolve('${REQUIRED_SQLITE_PACKAGE}'))`],
        { env: negativeEnv, preloadGuardPath },
      )
      const expectedSiblingPrefix = realpathSync(movedSqliteDir)
      assert.ok(
        realpathSync(cjsProbeRun.stdout.trim()).startsWith(`${expectedSiblingPrefix}/`),
        `Expected NODE_PATH CJS lookup to hit writable sibling copy under ${expectedSiblingPrefix}, got ${cjsProbeRun.stdout}`,
      )

      // Confirm raw bundled Node ESM import (without hooks) fails with ERR_MODULE_NOT_FOUND
      // owned directly by assist-worker.js before worker startup.
      rawMissingRun = runNodeCommand(
        nodeBin,
        [
          '--input-type=module',
          '-e',
          'await import(process.argv[2]); await import(process.argv[3]);',
          '--',
          'verify-import',
          freshSupervisorUrl,
          freshWorkerUrl,
        ],
        { env: negativeEnv, preloadGuardPath, allowFailure: true },
      )
      assert.equal(
        rawMissingRun.status,
        1,
        `Expected missing ${REQUIRED_SQLITE_PACKAGE} ESM import to exit 1, got ${String(rawMissingRun.status)}`,
      )
      const expectedOwnerMarkers = [
        `Cannot find package '${REQUIRED_SQLITE_PACKAGE}' imported from ${canonicalFreshWorkerPath}`,
        `Cannot find package '${REQUIRED_SQLITE_PACKAGE}' imported from ${freshWorkerPath}`,
      ]
      assert.ok(
        rawMissingRun.stderr.includes('ERR_MODULE_NOT_FOUND') &&
          expectedOwnerMarkers.some(marker => rawMissingRun.stderr.includes(marker)),
        `Expected ERR_MODULE_NOT_FOUND for ${REQUIRED_SQLITE_PACKAGE} owned by ${canonicalFreshWorkerPath}, got stderr: ${rawMissingRun.stderr}`,
      )

      // Confirm hooked probe records exact ERR_MODULE_NOT_FOUND specifier and parentURL at assist-worker.js.
      const hookedMissingRun = runNodeCommand(
        nodeBin,
        [probeScriptPath, freshDir, 'missing-sqlite', freshCliManifestPath],
        { env: negativeEnv, preloadGuardPath },
      )
      hookedMissing = JSON.parse(hookedMissingRun.stdout.trim())
      assert.equal(hookedMissing.code, 'ERR_MODULE_NOT_FOUND')
      assert.equal(hookedMissing.specifier, REQUIRED_SQLITE_PACKAGE)
      assert.equal(realpathSync(hookedMissing.parentPath), canonicalFreshWorkerPath)
    } finally {
      if (sqliteMoved && existsSync(movedSqliteDir) && !existsSync(sealedSqliteDir)) {
        renameSync(movedSqliteDir, sealedSqliteDir)
      }
      rmSync(movedSqliteDir, { recursive: true, force: true })
      rmSync(homeSqliteDir, { recursive: true, force: true })
    }

    const restoredRun = runNodeCommand(
      nodeBin,
      [
        '--input-type=module',
        '-e',
        'await import(process.argv[2]); await import(process.argv[3]);',
        '--',
        'verify-import',
        freshSupervisorUrl,
        freshWorkerUrl,
      ],
      { env: cleanEnv, preloadGuardPath },
    )
    assert.equal(restoredRun.status, 0, 'Restored ESM import did not exit 0')

    return {
      helper,
      manifestDigests,
      manifestDeclarations,
      originalProbe: {
        directDepsCount: originalProbe.directDepsCount,
        peerDepsCount: originalProbe.peerDepsCount,
        workerDirectImports: originalProbe.workerDirectImports,
        supervisorDirectImports: originalProbe.supervisorDirectImports,
        sealedFilesCount: originalProbe.sealedFilesCount,
      },
      freshCollection: {
        removedRoots,
        collectedPackagesCount: collectedPackages.length,
        unresolvedCount: freshUnresolved.size,
        additionalUnresolvedCount: additionalUnresolved.length,
        sealedFilesCount: freshProbe.sealedFilesCount,
        edgesMatchOriginal,
      },
      negativeControl: {
        cjsSiblingResolved: true,
        rawEsmExitCode: rawMissingRun.status,
        hookedMissingCode: hookedMissing.code,
        failingSpecifier: hookedMissing.specifier,
        failingOwnerVerified: true,
        restoredExitCode: restoredRun.status,
      },
    }
  } finally {
    try {
      options.onBeforeCleanup?.(scratchRoot)
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true })
    }
  }
}

/**
 * Verify source-tree manifest declarations against `apps/cli/package.json` and
 * `packages/experimental/desktop-operation/` without requiring built `lib/`.
 *
 * @param {string} repoRoot - Repository root path.
 * @returns {ReturnType<typeof verifyAssistManifestDeclarations>} Verified declaration summary.
 */
export function verifyRepoSourceManifestDeclarations(repoRoot) {
  const root = resolve(repoRoot)
  return verifyAssistManifestDeclarations({
    cliManifestPath: join(root, 'apps/cli/package.json'),
    desktopOperationManifestPath: join(root, 'packages/experimental/desktop-operation/package.json'),
    workerEntryPath: join(root, 'packages/experimental/desktop-operation/src/assist-worker.ts'),
    supervisorEntryPath: join(root, 'packages/experimental/desktop-operation/src/assist-supervisor.ts'),
  })
}

/**
 * Parse CLI arguments for standalone script execution.
 *
 * @param {readonly string[]} argv - Process argv slice after script path.
 * @returns {{
 *   readonly appPath?: string;
 *   readonly repoRoot?: string;
 *   readonly nodeBin?: string;
 *   readonly collectorPath?: string;
 *   readonly cliManifestPath?: string;
 *   readonly preloadGuardPath?: string;
 *   readonly manifestsOnly: boolean;
 *   readonly json: boolean;
 * }} Parsed CLI options.
 */
function parseCliArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = { manifestsOnly: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--manifests-only') {
      out.manifestsOnly = true
    } else if (arg === '--json') {
      out.json = true
    } else if (arg === '--app') {
      out.appPath = argv[++i]
    } else if (arg === '--repo-root') {
      out.repoRoot = argv[++i]
    } else if (arg === '--node-bin') {
      out.nodeBin = argv[++i]
    } else if (arg === '--collector') {
      out.collectorPath = argv[++i]
    } else if (arg === '--cli-manifest') {
      out.cliManifestPath = argv[++i]
    } else if (arg === '--preload-guard') {
      out.preloadGuardPath = argv[++i]
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return out
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMainEntry) {
  try {
    const args = parseCliArgs(process.argv.slice(2))
    const preloadGuardPath = args.preloadGuardPath ?? process.env.DSH_ASSIST_PRELOAD_GUARD
    if (args.manifestsOnly) {
      const repoRoot = resolve(args.repoRoot ?? resolve(SCRIPT_DIR, '..'))
      const result = verifyRepoSourceManifestDeclarations(repoRoot)
      if (args.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      } else {
        console.log(
          `verify-assist-installed-resolution: source manifests ok (${result.workerImports.length} worker imports, ${result.checkedRequiredCliDeps.length} required CLI roots)`,
        )
      }
      process.exit(0)
    }

    if (!args.appPath) {
      console.error(
        'usage: verify-assist-installed-resolution.mjs --app <path-to-.app> [--repo-root <path>] [--node-bin <path>] [--collector <path>] [--cli-manifest <path>] [--preload-guard <path>] [--json]\n' +
        '       verify-assist-installed-resolution.mjs --manifests-only [--repo-root <path>] [--json]',
      )
      process.exit(1)
    }

    const sourceManifestCheck = args.repoRoot
      ? verifyRepoSourceManifestDeclarations(args.repoRoot)
      : null
    const artifactResult = verifyAssistInstalledResolution({
      appPath: args.appPath,
      nodeBin: args.nodeBin,
      collectorPath: args.collectorPath,
      cliManifestPath: args.cliManifestPath,
      preloadGuardPath,
    })
    const payload = { sourceManifestCheck, artifactResult }
    if (args.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      console.log(
        `verify-assist-installed-resolution: ok (helper=${artifactResult.helper?.helperCount ?? 0}, ` +
        `manifestFiles=${artifactResult.manifestDigests.verifiedFiles}, ` +
        `sealedFiles=${artifactResult.originalProbe.sealedFilesCount}, ` +
        `directDeps=${artifactResult.originalProbe.directDepsCount}, ` +
        `peers=${artifactResult.originalProbe.peerDepsCount}, ` +
        `freshPackages=${artifactResult.freshCollection.collectedPackagesCount}, ` +
        `negativeExit=${artifactResult.negativeControl.rawEsmExitCode}, ` +
        `restoredExit=${artifactResult.negativeControl.restoredExitCode})`,
      )
    }
  } catch (err) {
    console.error(`verify-assist-installed-resolution: FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

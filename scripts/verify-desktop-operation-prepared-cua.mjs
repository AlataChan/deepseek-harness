/**
 * Plain Node ESM helpers for prepared `download-prep` macOS `cua-driver` CLI parsing,
 * path ownership checks, and pre-execution `CUA_PIN.json` + Mach-O + Apple Developer ID
 * (`YCK386LBJ7`) signature revalidation used by `scripts/verify-desktop-operation-macos-installed.mjs`.
 *
 * Uses `node:` built-ins only so ordinary plain-Node invocation needs no TypeScript loader.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_REPO_CUA_NATIVE_DIR = join(REPO_ROOT, 'packages/experimental/desktop-operation/native')

/** Immutable upstream Apple Developer ID TeamIdentifier for pinned `cua-driver`. */
export const CUA_UPSTREAM_TEAM_ID = 'YCK386LBJ7'

/** Immutable upstream code signing identifier for pinned `cua-driver`. */
export const CUA_UPSTREAM_IDENTIFIER = 'cua-driver'

/** Immutable upstream Developer ID Application authority line for pinned `cua-driver`. */
export const CUA_UPSTREAM_AUTHORITY = `Developer ID Application: Cua AI, Inc. (${CUA_UPSTREAM_TEAM_ID})`

/** macOS `sandbox-exec` offline confinement policy (loopback only, no external network). */
export const PREPARED_OFFLINE_POLICY = `(version 1)
(allow default)
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))`

/** Exact relative file inventory permitted inside a verified prepared Cua runtime root. */
const EXPECTED_STAGED_FILES = new Set([
  'CUA_COMPONENT_NOTICES',
  'CUA_LICENSE',
  'CUA_PIN.json',
  'cua-driver',
  'skills/cua-driver/SKILL.md',
])

const FORBIDDEN_STAGED_PATTERNS = [
  /(?:^|[\\/._-])cua[-_]perception(?:[\\/._-]|$)/iu,
  /omniparser/iu,
  /cua_driver_node_runtime\.node$/iu,
  /(?:lib)?cua_driver_sdk\.(?:dylib|dll|so)$/iu,
  /cua-driver-uia\.exe$/iu,
  /(?:^|[\\/._-])ego[-_]lite(?:[\\/._-]|$)/iu,
]

const PREPARED_CUA_FLAGS = new Set(['--cua-asset-dir', '--app-data-dir', '--offline'])

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256FileSync(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function cpuTypeToArch(cpuType) {
  const CPU_TYPE_ARM64 = 0x0100000c
  const CPU_TYPE_X86_64 = 0x01000007
  const CPU_TYPE_X86 = 7
  const CPU_TYPE_ARM = 12
  if (cpuType === CPU_TYPE_ARM64) return 'arm64'
  if (cpuType === CPU_TYPE_X86_64) return 'x86_64'
  if (cpuType === CPU_TYPE_X86) return 'i386'
  if (cpuType === CPU_TYPE_ARM) return 'arm'
  return `unknown(0x${cpuType.toString(16)})`
}

/**
 * Inspect a Mach-O thin or fat binary header and return the CPU architecture names present.
 * @param {string} filePath - path to native executable.
 * @returns {string[]} CPU architecture names encoded in the Mach-O header.
 */
export function readMachOArchitecturesMjs(filePath) {
  const fd = openSync(filePath, 'r')
  try {
    const header = Buffer.alloc(8)
    const size = readSync(fd, header, 0, 8, 0)
    if (size < 8) return []
    const magic = header.readUInt32BE(0)
    if (magic === 0xcffaedfe || magic === 0xcefaedfe) {
      return [cpuTypeToArch(header.readUInt32LE(4))]
    }
    if (magic === 0xfeedfacf || magic === 0xfeedface) {
      return [cpuTypeToArch(header.readUInt32BE(4))]
    }
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const count = header.readUInt32BE(4)
      if (count <= 0 || count > 32) return []
      const stride = magic === 0xcafebabf ? 32 : 20
      const table = Buffer.alloc(count * stride)
      if (readSync(fd, table, 0, table.length, 8) < table.length) return []
      const archs = []
      for (let i = 0; i < count; i += 1) {
        archs.push(cpuTypeToArch(table.readUInt32BE(i * stride)))
      }
      return archs
    }
    if (magic === 0xbebafeca || magic === 0xbfbafeca) {
      const count = header.readUInt32LE(4)
      if (count <= 0 || count > 32) return []
      const stride = magic === 0xbfbafeca ? 32 : 20
      const table = Buffer.alloc(count * stride)
      if (readSync(fd, table, 0, table.length, 8) < table.length) return []
      const archs = []
      for (let i = 0; i < count; i += 1) {
        archs.push(cpuTypeToArch(table.readUInt32LE(i * stride)))
      }
      return archs
    }
    return []
  } finally {
    closeSync(fd)
  }
}

/**
 * Parse isolated prepared-Cua CLI options when any of `--cua-asset-dir`, `--app-data-dir`, or
 * `--offline` is present. Returns `null` when none of those flags appear so ordinary/legacy and
 * assist CLI dispatch stay untouched. Rejects partial, relative, duplicate, unknown, or mixed flags.
 * @param {readonly string[]} argv - process arguments after the script path.
 * @returns {{ cuaAssetDir: string, appDataDir: string, offline: true, appTarget: string } | null} parsed options or `null`.
 */
export function parsePreparedCuaCliArgs(argv) {
  const hasPreparedFlag = argv.some(arg => PREPARED_CUA_FLAGS.has(arg))
  if (!hasPreparedFlag) return null

  let cuaAssetDir
  let appDataDir
  let offline = false
  const positionals = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--cua-asset-dir' || arg === '--app-data-dir') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      if (arg === '--cua-asset-dir') {
        if (cuaAssetDir !== undefined) throw new Error('Duplicate CLI option: --cua-asset-dir')
        cuaAssetDir = next
      } else {
        if (appDataDir !== undefined) throw new Error('Duplicate CLI option: --app-data-dir')
        appDataDir = next
      }
      i += 1
      continue
    }
    if (arg === '--offline') {
      if (offline) throw new Error('Duplicate CLI flag: --offline')
      offline = true
      continue
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unsupported or conflicting option in prepared Cua mode: ${arg}`)
    }
    positionals.push(arg)
  }

  if (!cuaAssetDir || !appDataDir || !offline) {
    throw new Error(
      'Prepared Cua verification requires all of --cua-asset-dir <abs>, --app-data-dir <abs>, and --offline',
    )
  }
  if (positionals.length !== 1) {
    throw new Error(`Expected exactly 1 <appTarget> positional argument in prepared Cua mode (got ${positionals.length})`)
  }
  if (!isAbsolute(cuaAssetDir)) {
    throw new Error(`--cua-asset-dir must be an absolute path: ${cuaAssetDir}`)
  }
  if (!isAbsolute(appDataDir)) {
    throw new Error(`--app-data-dir must be an absolute path: ${appDataDir}`)
  }

  return {
    cuaAssetDir,
    appDataDir,
    offline: true,
    appTarget: positionals[0],
  }
}

function assertPhysicalExistingDirectory(dirPath, label) {
  if (typeof dirPath !== 'string' || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be an absolute path: ${String(dirPath)}`)
  }
  const resolved = resolve(dirPath)
  if (!existsSync(resolved)) {
    throw new Error(`${label} does not exist: ${resolved}`)
  }
  const st = lstatSync(resolved)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a physical directory, not a symlink: ${resolved}`)
  }
  const parent = dirname(resolved)
  const pst = lstatSync(parent)
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new Error(`${label} parent must be a physical directory, not a symlink: ${parent}`)
  }
  return resolved
}

function isPathInsideOrEqual(parentReal, childReal) {
  const rel = relative(parentReal, childReal)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertCleanPreparedInventory(rootDir) {
  const foundFiles = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      for (const pattern of FORBIDDEN_STAGED_PATTERNS) {
        if (pattern.test(full)) {
          throw new Error(`Forbidden artifact found in prepared Cua runtime root: ${full}`)
        }
      }
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink not permitted inside prepared Cua runtime root: ${full}`)
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        const rel = relative(rootDir, full).replace(/\\/g, '/')
        if (!EXPECTED_STAGED_FILES.has(rel)) {
          throw new Error(`Unexpected or stale unverified file inside prepared Cua runtime root: ${rel}`)
        }
        foundFiles.push(rel)
      } else {
        throw new Error(`Non-regular file not permitted inside prepared Cua runtime root: ${full}`)
      }
    }
  }
  walk(rootDir)
  for (const required of EXPECTED_STAGED_FILES) {
    if (!foundFiles.includes(required)) {
      throw new Error(`Prepared Cua runtime root missing required file: ${required}`)
    }
  }
}

function assertRegularFileDigestSync(filePath, expected, label) {
  const st = lstatSync(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a physical regular file, not a symlink: ${filePath}`)
  }
  if (st.size !== expected.bytes) {
    throw new Error(`${label} byte mismatch: expected ${expected.bytes}, got ${st.size} (${filePath})`)
  }
  const actualSha = sha256FileSync(filePath)
  if (actualSha !== expected.sha256) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha} (${filePath})`)
  }
  return { bytes: st.size, sha256: actualSha }
}

function verifyPreparedCodesignSync(binaryPath, runSpawn) {
  const target = resolve(binaryPath)
  const archs = readMachOArchitecturesMjs(target)
  if (archs.length !== 1 || archs[0] !== 'arm64') {
    throw new Error(`Prepared cua-driver must be a single-slice arm64 Mach-O binary (got [${archs.join(', ')}]): ${target}`)
  }

  const strict = runSpawn('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', target], { encoding: 'utf8' })
  if (strict.error !== undefined || strict.status !== 0) {
    throw new Error(`Prepared cua-driver codesign --verify --strict failed (${target}): ${strict.error?.message ?? strict.stderr}`)
  }

  const designatedReq = [
    '=anchor apple generic',
    `and identifier "${CUA_UPSTREAM_IDENTIFIER}"`,
    'and certificate 1[field.1.2.840.113635.100.6.2.6]',
    'and certificate leaf[field.1.2.840.113635.100.6.1.13]',
    `and certificate leaf[subject.OU] = "${CUA_UPSTREAM_TEAM_ID}"`,
  ].join(' ')
  const req = runSpawn('/usr/bin/codesign', ['--verify', '-R', designatedReq, target], { encoding: 'utf8' })
  if (req.error !== undefined || req.status !== 0) {
    throw new Error(
      `Prepared cua-driver failed Apple anchor / Developer ID Team ${CUA_UPSTREAM_TEAM_ID} requirement (${target}): ${req.error?.message ?? req.stderr}`,
    )
  }

  const detail = runSpawn('/usr/bin/codesign', ['--display', '--verbose=4', target], { encoding: 'utf8' })
  if (detail.error !== undefined || detail.status !== 0) {
    throw new Error(`Prepared cua-driver codesign --display failed (${target}): ${detail.error?.message ?? detail.stderr}`)
  }
  const out = detail.stderr
  if (/^Signature=adhoc$/m.test(out) || /flags=[^\n]*adhoc/.test(out)) {
    throw new Error(`Prepared cua-driver must not be ad-hoc signed (${target}):\n${out}`)
  }
  const lines = out.split('\n')
  if (!lines.includes(`Identifier=${CUA_UPSTREAM_IDENTIFIER}`)) {
    throw new Error(`Prepared cua-driver missing Identifier=${CUA_UPSTREAM_IDENTIFIER} (${target})`)
  }
  if (!lines.includes(`TeamIdentifier=${CUA_UPSTREAM_TEAM_ID}`)) {
    throw new Error(`Prepared cua-driver missing TeamIdentifier=${CUA_UPSTREAM_TEAM_ID} (${target})`)
  }
  if (!lines.includes(`Authority=${CUA_UPSTREAM_AUTHORITY}`)) {
    throw new Error(`Prepared cua-driver missing Authority=${CUA_UPSTREAM_AUTHORITY} (${target})`)
  }
  if (!/flags=.*runtime/.test(out)) {
    throw new Error(`Prepared cua-driver lacks hardened runtime flag (${target})`)
  }
  if (!/^Timestamp=/m.test(out)) {
    throw new Error(`Prepared cua-driver lacks secure timestamp (${target})`)
  }
  const formatMatch = /^Format=(.+)$/m.exec(out)
  if (formatMatch?.[1] !== undefined && !formatMatch[1].includes('Mach-O thin (arm64)')) {
    throw new Error(`Prepared cua-driver codesign Format mismatch (${target}): ${formatMatch[1]}`)
  }
  const cdHashMatch = /^CDHash=([0-9a-f]{40,})$/m.exec(out)
  const cdHash = cdHashMatch?.[1] ?? ''
  if (cdHash.length < 40) {
    throw new Error(`Prepared cua-driver missing CDHash (${target})`)
  }

  return {
    identifier: CUA_UPSTREAM_IDENTIFIER,
    teamId: CUA_UPSTREAM_TEAM_ID,
    authority: CUA_UPSTREAM_AUTHORITY,
    cdHash,
    architectures: archs,
  }
}

/**
 * Verify that the current host OS and CPU architecture support live prepared `cua-driver`
 * execution (`darwin-arm64` only). Refuses Intel (`x64`) and non-macOS hosts before any
 * filesystem or process side effects.
 * @param {string} [platform] - host platform (defaults to `process.platform`).
 * @param {string} [arch] - host CPU architecture (defaults to `process.arch`).
 */
export function assertPreparedCuaHostSupported(platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin' || arch !== 'arm64') {
    throw new Error(`Prepared cua-driver live qualification requires darwin-arm64 host (got ${platform}-${arch})`)
  }
}

const trackedHandleClosed = new WeakMap()

/**
 * Mark an owned child/fixture handle so early `'exit'` or `'close'` events are recorded before teardown.
 * Uses only the owned handle's EventEmitter interface (never raw PIDs or OS signals).
 * @param {unknown} handle - owned ChildProcess or stub handle.
 */
export function trackOwnedHandle(handle) {
  if (!handle || typeof handle !== 'object' || trackedHandleClosed.has(handle)) return
  const alreadyClosed =
    ('exitCode' in handle && handle.exitCode !== null && handle.exitCode !== undefined)
    || ('signalCode' in handle && handle.signalCode !== null && handle.signalCode !== undefined)
  trackedHandleClosed.set(handle, alreadyClosed)
  if (!alreadyClosed && typeof handle.once === 'function') {
    const markClosed = () => { trackedHandleClosed.set(handle, true) }
    handle.once('exit', markClosed)
    handle.once('close', markClosed)
  }
}

function isOwnedHandleClosed(handle) {
  if (!handle || typeof handle !== 'object') return true
  if (trackedHandleClosed.get(handle) === true) return true
  if ('exitCode' in handle && handle.exitCode !== null && handle.exitCode !== undefined) return true
  if ('signalCode' in handle && handle.signalCode !== null && handle.signalCode !== undefined) return true
  return false
}

function waitHandleTermination(handle, waitMs) {
  if (isOwnedHandleClosed(handle)) return Promise.resolve(true)
  if (typeof handle.once !== 'function') return Promise.resolve(false)
  return new Promise((resolveDone) => {
    let settled = false
    const onDone = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      trackedHandleClosed.set(handle, true)
      if (typeof handle.removeListener === 'function') {
        handle.removeListener('exit', onDone)
        handle.removeListener('close', onDone)
      }
      resolveDone(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      if (typeof handle.removeListener === 'function') {
        handle.removeListener('exit', onDone)
        handle.removeListener('close', onDone)
      }
      resolveDone(isOwnedHandleClosed(handle))
    }, waitMs)
    handle.once('exit', onDone)
    handle.once('close', onDone)
  })
}

/**
 * Terminate all owned fixture/supervisor handles using only their handle `.kill()` methods and
 * await bounded actual `'exit'`/`'close'` confirmation on every handle before returning.
 * Never uses raw PIDs or speculative signals; throws if any handle remains unresolved.
 * @param {readonly unknown[]} handles - owned handles registered during the verification run.
 * @param {number} [timeoutMs] - total per-handle bounded wait time in milliseconds.
 */
export async function terminateOwnedHandlesBounded(handles, timeoutMs = 5_000) {
  const halfMs = Math.max(10, Math.floor(timeoutMs / 2))
  const unresolved = []
  for (let idx = 0; idx < handles.length; idx += 1) {
    const handle = handles[idx]
    trackOwnedHandle(handle)
    if (isOwnedHandleClosed(handle)) continue
    let termSent = false
    if (typeof handle.kill === 'function') {
      try { termSent = handle.kill('SIGTERM') !== false } catch { termSent = false }
    }
    if (await waitHandleTermination(handle, halfMs)) continue
    let killSent = false
    if (typeof handle.kill === 'function') {
      try { killSent = handle.kill('SIGKILL') !== false } catch { killSent = false }
    }
    if (await waitHandleTermination(handle, halfMs)) continue
    unresolved.push(`handle[${idx}] (termSent=${String(termSent)}, killSent=${String(killSent)})`)
  }
  if (unresolved.length > 0) {
    throw new Error(
      `Unresolved owned handle cleanup after ${timeoutMs}ms: ${unresolved.join(', ')}`,
    )
  }
}

/**
 * Revalidate a prepared `darwin-arm64` Cua runtime root strictly against checked-in
 * `packages/experimental/desktop-operation/native/CUA_PIN.json` and Apple Developer ID
 * (`YCK386LBJ7`) BEFORE executing any binary. Never trusts caller-supplied digests or unverified files.
 * @param {string} cuaAssetDir - absolute prepared runtime directory (`<appData>/runtimes/desktop-operation`).
 * @param {{ repoNativeDir?: string, platform?: string, arch?: string, runSpawn?: typeof spawnSync }} [options] - optional overrides for offline tests.
 * @returns {{ assetDirectory: string, binaryPath: string, binaryBytes: number, binarySha256: string, codesign: { identifier: string, teamId: string, authority: string, cdHash: string, architectures: string[] } }} verified metadata.
 */
export function revalidatePreparedCuaAssetRoot(cuaAssetDir, options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  assertPreparedCuaHostSupported(platform, arch)
  const resolvedRoot = assertPhysicalExistingDirectory(cuaAssetDir, 'Prepared Cua asset directory')
  assertCleanPreparedInventory(resolvedRoot)

  const repoNativeDir = options.repoNativeDir ?? DEFAULT_REPO_CUA_NATIVE_DIR
  const repoPinPath = join(repoNativeDir, 'CUA_PIN.json')
  const repoPinBytes = readFileSync(repoPinPath)
  const pin = JSON.parse(repoPinBytes.toString('utf8'))
  if (
    !isPlainRecord(pin)
    || !isPlainRecord(pin.license)
    || !isPlainRecord(pin.componentNotices)
    || !isPlainRecord(pin.skill)
    || !isPlainRecord(pin.binaries)
    || !isPlainRecord(pin.binaries['darwin-arm64'])
  ) {
    throw new Error(`Invalid checked-in CUA_PIN.json at ${repoPinPath}`)
  }

  const stagedPinPath = join(resolvedRoot, 'CUA_PIN.json')
  const repoPinSha = createHash('sha256').update(repoPinBytes).digest('hex')
  assertRegularFileDigestSync(stagedPinPath, { bytes: repoPinBytes.length, sha256: repoPinSha }, 'Prepared CUA_PIN.json')
  assertRegularFileDigestSync(join(resolvedRoot, 'CUA_LICENSE'), pin.license, 'Prepared CUA_LICENSE')
  assertRegularFileDigestSync(join(resolvedRoot, 'CUA_COMPONENT_NOTICES'), pin.componentNotices, 'Prepared CUA_COMPONENT_NOTICES')
  assertRegularFileDigestSync(join(resolvedRoot, 'skills', 'cua-driver', 'SKILL.md'), pin.skill, 'Prepared cua-driver SKILL.md')

  const expectedBin = pin.binaries['darwin-arm64']
  const binaryPath = join(resolvedRoot, expectedBin.filename)
  const binaryDigest = assertRegularFileDigestSync(binaryPath, expectedBin, 'Prepared darwin-arm64 cua-driver')
  const runSpawn = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))
  const codesign = verifyPreparedCodesignSync(binaryPath, runSpawn)

  return {
    assetDirectory: resolvedRoot,
    binaryPath,
    binaryBytes: binaryDigest.bytes,
    binarySha256: binaryDigest.sha256,
    codesign,
  }
}

/**
 * Validate and resolve prepared-Cua invocation options for `verifyInstalledMacosDesktopOperation`.
 * Returns `null` when no prepared options are supplied (preserving ordinary legacy bundled mode).
 * Enforces complete option triplet (`cuaAssetDir`, `appDataDir`, `offline: true`), physical non-symlink
 * directories tied to `<appDataDir>/runtimes/desktop-operation`, isolation from the `.app` bundle,
 * absence of any bundled `cua-driver`, and pre-execution pin + Developer ID signature revalidation.
 * @param {string} appTarget - installed `.app` path.
 * @param {string} pluginDir - installed `desktop-operation` plugin directory inside the `.app`.
 * @param {{ cuaAssetDir?: string, appDataDir?: string, offline?: boolean, testHooks?: { repoNativeDir?: string, arch?: string, runCodesignSpawn?: typeof spawnSync } }} [options] - caller options.
 * @returns {{ appDataDir: string, assetDirectory: string, binaryPath: string, revalidated: ReturnType<typeof revalidatePreparedCuaAssetRoot> } | null} resolved prepared context or `null`.
 */
export function resolvePreparedCuaOptions(appTarget, pluginDir, options = {}) {
  const hasAsset = options.cuaAssetDir !== undefined
  const hasAppData = options.appDataDir !== undefined
  const hasOffline = options.offline !== undefined
  if (!hasAsset && !hasAppData && !hasOffline) return null

  const hostPlatform = options.testHooks?.platform ?? process.platform
  const hostArch = options.testHooks?.arch ?? process.arch
  assertPreparedCuaHostSupported(hostPlatform, hostArch)

  if (typeof options.cuaAssetDir !== 'string' || options.cuaAssetDir.trim() === '') {
    throw new Error('Prepared Cua mode requires non-empty absolute cuaAssetDir')
  }
  if (typeof options.appDataDir !== 'string' || options.appDataDir.trim() === '') {
    throw new Error('Prepared Cua mode requires non-empty absolute appDataDir')
  }
  if (options.offline !== true) {
    throw new Error('Prepared Cua mode requires offline: true')
  }

  const resolvedAppData = assertPhysicalExistingDirectory(options.appDataDir, 'appDataDir')
  const resolvedAssetDir = assertPhysicalExistingDirectory(options.cuaAssetDir, 'cuaAssetDir')
  const expectedRuntimeRoot = resolve(resolvedAppData, 'runtimes', 'desktop-operation')
  if (resolvedAssetDir !== expectedRuntimeRoot) {
    throw new Error(
      `cuaAssetDir must equal <appDataDir>/runtimes/desktop-operation (expected ${expectedRuntimeRoot}, got ${resolvedAssetDir})`,
    )
  }
  const realAppData = realpathSync(resolvedAppData)
  const realAssetDir = realpathSync(resolvedAssetDir)
  if (realAssetDir !== join(realAppData, 'runtimes', 'desktop-operation')) {
    throw new Error(`cuaAssetDir realpath escapes expected appDataDir runtime path: ${realAssetDir}`)
  }

  const realApp = existsSync(appTarget) ? realpathSync(appTarget) : resolve(appTarget)
  if (isPathInsideOrEqual(realApp, realAssetDir)) {
    throw new Error(`Prepared cuaAssetDir must not reside inside the application bundle: ${resolvedAssetDir}`)
  }
  const bundledNativeDir = join(pluginDir, 'native')
  if (existsSync(bundledNativeDir) && isPathInsideOrEqual(realpathSync(bundledNativeDir), realAssetDir)) {
    throw new Error(`Prepared cuaAssetDir must not reference bundled plugin native directory: ${resolvedAssetDir}`)
  }

  for (const staleName of ['cua-driver', 'cua-driver.exe']) {
    const staleBundled = join(bundledNativeDir, staleName)
    try {
      lstatSync(staleBundled)
      throw new Error(`download-prep application bundle must not contain bundled ${staleName}: ${staleBundled}`)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }

  const revalidated = revalidatePreparedCuaAssetRoot(resolvedAssetDir, {
    ...(options.testHooks?.repoNativeDir === undefined ? {} : { repoNativeDir: options.testHooks.repoNativeDir }),
    platform: hostPlatform,
    arch: hostArch,
    ...(options.testHooks?.runCodesignSpawn === undefined ? {} : { runSpawn: options.testHooks.runCodesignSpawn }),
  })

  return {
    appDataDir: resolvedAppData,
    assetDirectory: resolvedAssetDir,
    binaryPath: revalidated.binaryPath,
    revalidated,
  }
}

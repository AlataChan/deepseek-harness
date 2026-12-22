/**
 * Explicit, fail-closed macOS `cua-driver` verified download-preparation and post-promotion
 * verifier for `download-prep` builds.
 *
 * - Never auto-downloads at startup: requires either an explicit offline archive (`archivePath`)
 *   or an explicit `allowPinnedDownload: true` request against the checked-in repository
 *   `CUA_PIN.json` HTTPS origin (`https://github.com/trycua/cua/releases/download/`).
 * - Never trusts caller-supplied URLs, checksums, signatures, or Team IDs; verifies archive,
 *   universal binary, selected thin slice (`arm64` or `x64`), and text assets strictly against
 *   checked-in `packages/experimental/desktop-operation/native/CUA_PIN.json` and immutable
 *   upstream Developer ID Application identity (`YCK386LBJ7`).
 * - Never re-signs the pre-signed upstream binary; stages atomically inside a private `0o700`
 *   temporary directory and re-verifies after promotion.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCuaPin, sha256File, type CuaStageTarget } from './stage-cua-driver-assets.ts'

/** Supported macOS build architectures. */
export type MacosArch = 'arm64' | 'x64'

/** Minimal `spawnSync`-compatible function type for deterministic offline verification tests. */
export type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: { readonly encoding: 'utf8'; readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
) => {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
  readonly signal?: NodeJS.Signals | null
}

function cpuTypeToArch(cpuType: number): string {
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
 * Inspect a Mach-O thin or fat binary header and return the list of CPU architectures present.
 * Returns an empty array when the file is not a valid Mach-O binary.
 * @param filePath - path to native executable.
 * @returns CPU architecture names encoded in the Mach-O header.
 */
export function readMachOArchitectures(filePath: string): readonly string[] {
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
      const readBytes = readSync(fd, table, 0, table.length, 8)
      if (readBytes < table.length) return []
      const archs: string[] = []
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
      const readBytes = readSync(fd, table, 0, table.length, 8)
      if (readBytes < table.length) return []
      const archs: string[] = []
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

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP_OPERATION_PACKAGE_ROOT = join(REPO_ROOT, 'packages/experimental/desktop-operation')
const REPO_CUA_NATIVE_DIR = join(DESKTOP_OPERATION_PACKAGE_ROOT, 'native')

/** Checked-in repository `CUA_PIN.json` path (immutable trust anchor). */
export const CUA_DRIVER_REPO_PIN_PATH = join(REPO_CUA_NATIVE_DIR, 'CUA_PIN.json')

/** Immutable upstream Apple Developer ID TeamIdentifier for pinned `cua-driver` 0.28.0. */
export const CUA_DRIVER_UPSTREAM_TEAM_ID = 'YCK386LBJ7'

/** Immutable upstream code signing identifier for pinned `cua-driver`. */
export const CUA_DRIVER_UPSTREAM_IDENTIFIER = 'cua-driver'

/** Immutable upstream Developer ID Application authority line for pinned `cua-driver`. */
export const CUA_DRIVER_UPSTREAM_AUTHORITY = `Developer ID Application: Cua AI, Inc. (${CUA_DRIVER_UPSTREAM_TEAM_ID})`

/** Pinned HTTPS release origin prefix permitted for explicit online downloads. */
export const CUA_DRIVER_PINNED_HTTPS_ORIGIN = 'https://github.com/trycua/cua/releases/download/'

/** Relative destination inside `appDataDirectory` for prepared `cua-driver` assets. */
export const CUA_DRIVER_RUNTIME_SUBPATH = join('runtimes', 'desktop-operation')

/** Forbidden artifact filename patterns never permitted inside staged Cua runtime roots. */
const FORBIDDEN_STAGED_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/._-])cua[-_]perception(?:[\\/._-]|$)/iu,
  /omniparser/iu,
  /cua_driver_node_runtime\.node$/iu,
  /(?:lib)?cua_driver_sdk\.(?:dylib|dll|so)$/iu,
  /cua-driver-uia\.exe$/iu,
  /(?:^|[\\/._-])ego[-_]lite(?:[\\/._-]|$)/iu,
]

/** Verified code signature metadata for a dormant `cua-driver` Mach-O binary. */
export interface VerifiedCuaCodesignInfo {
  readonly identifier: typeof CUA_DRIVER_UPSTREAM_IDENTIFIER
  readonly teamId: typeof CUA_DRIVER_UPSTREAM_TEAM_ID
  readonly authority: typeof CUA_DRIVER_UPSTREAM_AUTHORITY
  readonly cdHash: string
  readonly architectures: readonly string[]
}

/** Verified metadata emitted after atomic promotion and post-promotion verification. */
export interface PreparedCuaDriverResult {
  readonly ok: true
  readonly target: 'darwin-arm64' | 'darwin-x64'
  readonly arch: MacosArch
  readonly runtimeSupported: boolean
  readonly sourceKind: 'offline-archive' | 'pinned-https'
  readonly assetRoot: string
  readonly binaryPath: string
  readonly archiveBytes: number
  readonly archiveSha256: string
  readonly universalBytes: number
  readonly universalSha256: string
  readonly universalCdHash: string
  readonly binaryBytes: number
  readonly binarySha256: string
  readonly binaryCdHash: string
  readonly teamId: typeof CUA_DRIVER_UPSTREAM_TEAM_ID
}

/** Injectable downloader for explicit pinned HTTPS archive retrieval (never called unless explicitly requested). */
export type PinnedArchiveDownloader = (url: string, destinationPath: string) => Promise<void>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPinnedArchiveUrl(pinPath: string): string {
  const parsed: unknown = JSON.parse(readFileSync(pinPath, 'utf8'))
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.archives) || !isPlainRecord(parsed.archives['darwin-universal'])) {
    throw new Error(`Invalid CUA_PIN.json archives.darwin-universal entry at ${pinPath}`)
  }
  const url = parsed.archives['darwin-universal'].url
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error(`Missing archives.darwin-universal.url in ${pinPath}`)
  }
  return assertPinnedCuaDownloadUrl(url)
}

/**
 * Validate that a download URL strictly uses HTTPS on the pinned upstream Cua releases origin
 * with no embedded credentials or insecure scheme.
 * @param rawUrl - candidate URL from checked-in `CUA_PIN.json`.
 * @returns canonical validated HTTPS URL string.
 */
export function assertPinnedCuaDownloadUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid pinned Cua download URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Pinned Cua download URL must use https:// (got ${parsed.protocol})`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Pinned Cua download URL must not contain embedded credentials')
  }
  if (!parsed.href.startsWith(CUA_DRIVER_PINNED_HTTPS_ORIGIN)) {
    throw new Error(
      `Pinned Cua download URL must start with ${CUA_DRIVER_PINNED_HTTPS_ORIGIN} (got ${parsed.href})`,
    )
  }
  return parsed.href
}

/**
 * Verify a dormant macOS `cua-driver` Mach-O binary's CPU architectures and strict upstream
 * Developer ID Application signature (`YCK386LBJ7`, hardened runtime, secure timestamp, non-adhoc,
 * and Apple anchor/OU designated requirement) without executing or re-signing the binary.
 * @param binaryPath - path to universal or thinned `cua-driver` binary.
 * @param expectedKind - `'universal'` (`arm64` + `x86_64`), `'arm64'`, or `'x64'`.
 * @param options - optional injectable spawn runner for offline unit tests.
 * @returns verified upstream signature and architecture metadata.
 */
export function verifyCuaDriverCodesign(
  binaryPath: string,
  expectedKind: 'universal' | 'arm64' | 'x64',
  options: { readonly runSpawn?: SpawnSyncLike } = {},
): VerifiedCuaCodesignInfo {
  const target = resolve(binaryPath)
  const st = lstatSync(target)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`cua-driver binary must be a physical regular file, not a symlink: ${target}`)
  }

  const archs = readMachOArchitectures(target)
  if (expectedKind === 'universal') {
    const sorted = [...archs].sort()
    if (sorted.length !== 2 || sorted[0] !== 'arm64' || sorted[1] !== 'x86_64') {
      throw new Error(`Expected universal (arm64 + x86_64) Mach-O for ${target}, got [${archs.join(', ')}]`)
    }
  } else {
    const expectedCpu = expectedKind === 'arm64' ? 'arm64' : 'x86_64'
    if (archs.length !== 1 || archs[0] !== expectedCpu) {
      throw new Error(`Expected single-slice ${expectedCpu} Mach-O for ${target}, got [${archs.join(', ')}]`)
    }
  }

  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))
  const strict = runner('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', target], { encoding: 'utf8' })
  if (strict.error !== undefined || strict.status !== 0) {
    throw new Error(`cua-driver codesign --verify --strict failed (${target}): ${strict.error?.message ?? strict.stderr}`)
  }

  const designatedReq = [
    '=anchor apple generic',
    `and identifier "${CUA_DRIVER_UPSTREAM_IDENTIFIER}"`,
    'and certificate 1[field.1.2.840.113635.100.6.2.6]',
    'and certificate leaf[field.1.2.840.113635.100.6.1.13]',
    `and certificate leaf[subject.OU] = "${CUA_DRIVER_UPSTREAM_TEAM_ID}"`,
  ].join(' ')
  const req = runner('/usr/bin/codesign', ['--verify', '-R', designatedReq, target], { encoding: 'utf8' })
  if (req.error !== undefined || req.status !== 0) {
    throw new Error(
      `cua-driver failed Apple anchor / Developer ID Team ${CUA_DRIVER_UPSTREAM_TEAM_ID} requirement (${target}): ${req.error?.message ?? req.stderr}`,
    )
  }

  const detail = runner('/usr/bin/codesign', ['--display', '--verbose=4', target], { encoding: 'utf8' })
  if (detail.error !== undefined || detail.status !== 0) {
    throw new Error(`cua-driver codesign --display failed (${target}): ${detail.error?.message ?? detail.stderr}`)
  }
  const out = detail.stderr
  if (/^Signature=adhoc$/m.test(out) || /flags=[^\n]*adhoc/.test(out)) {
    throw new Error(`cua-driver must not be ad-hoc signed (${target}):\n${out}`)
  }
  const lines = out.split('\n')
  if (!lines.includes(`Identifier=${CUA_DRIVER_UPSTREAM_IDENTIFIER}`)) {
    throw new Error(`cua-driver missing Identifier=${CUA_DRIVER_UPSTREAM_IDENTIFIER} (${target}):\n${out}`)
  }
  if (!lines.includes(`TeamIdentifier=${CUA_DRIVER_UPSTREAM_TEAM_ID}`)) {
    throw new Error(`cua-driver missing TeamIdentifier=${CUA_DRIVER_UPSTREAM_TEAM_ID} (${target}):\n${out}`)
  }
  if (!lines.includes(`Authority=${CUA_DRIVER_UPSTREAM_AUTHORITY}`)) {
    throw new Error(`cua-driver missing Authority=${CUA_DRIVER_UPSTREAM_AUTHORITY} (${target}):\n${out}`)
  }
  if (!/flags=.*runtime/.test(out)) {
    throw new Error(`cua-driver lacks hardened runtime flag (${target}):\n${out}`)
  }
  if (!/^Timestamp=/m.test(out)) {
    throw new Error(`cua-driver lacks secure timestamp (${target}):\n${out}`)
  }
  const formatMatch = /^Format=(.+)$/m.exec(out)
  if (formatMatch?.[1] !== undefined) {
    const fmt = formatMatch[1]
    if (expectedKind === 'universal' && (!fmt.includes('universal') || !fmt.includes('arm64') || !fmt.includes('x86_64'))) {
      throw new Error(`cua-driver codesign Format mismatch for universal binary (${target}): ${fmt}`)
    }
    if (expectedKind === 'arm64' && !fmt.includes('Mach-O thin (arm64)')) {
      throw new Error(`cua-driver codesign Format mismatch for arm64 binary (${target}): ${fmt}`)
    }
    if (expectedKind === 'x64' && !fmt.includes('Mach-O thin (x86_64)')) {
      throw new Error(`cua-driver codesign Format mismatch for x86_64 binary (${target}): ${fmt}`)
    }
  }
  const cdHashMatch = /^CDHash=([0-9a-f]{40,})$/m.exec(out)
  const cdHash = cdHashMatch?.[1] ?? ''
  if (cdHash.length < 40) {
    throw new Error(`cua-driver missing CDHash (${target}):\n${out}`)
  }

  return {
    identifier: CUA_DRIVER_UPSTREAM_IDENTIFIER,
    teamId: CUA_DRIVER_UPSTREAM_TEAM_ID,
    authority: CUA_DRIVER_UPSTREAM_AUTHORITY,
    cdHash,
    architectures: archs,
  }
}

async function assertRegularFileDigest(
  filePath: string,
  expected: { readonly bytes: number; readonly sha256: string },
  label: string,
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const st = lstatSync(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a physical regular file, not a symlink: ${filePath}`)
  }
  if (st.size !== expected.bytes) {
    throw new Error(`${label} byte mismatch: expected ${String(expected.bytes)}, got ${String(st.size)} (${filePath})`)
  }
  const actualSha = await sha256File(filePath)
  if (actualSha !== expected.sha256) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha} (${filePath})`)
  }
  return { bytes: st.size, sha256: actualSha }
}

/** Exact relative file inventory permitted inside a verified prepared Cua runtime root. */
const EXPECTED_STAGED_FILES = new Set<string>([
  'CUA_COMPONENT_NOTICES',
  'CUA_LICENSE',
  'CUA_PIN.json',
  'cua-driver',
  'skills/cua-driver/SKILL.md',
])

function assertCleanStagedInventory(rootDir: string): void {
  const foundFiles: string[] = []
  const walk = (dir: string): void => {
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

function assertPhysicalDirectoryPath(dirPath: string, label: string): string {
  if (!isAbsolute(dirPath)) {
    throw new Error(`${label} must be an absolute path: ${dirPath}`)
  }
  const resolved = resolve(dirPath)
  if (existsSync(resolved)) {
    const st = lstatSync(resolved)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${label} must be a physical directory, not a symlink: ${resolved}`)
    }
  }
  const parent = dirname(resolved)
  if (existsSync(parent)) {
    const pst = lstatSync(parent)
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      throw new Error(`${label} parent must be a physical directory, not a symlink: ${parent}`)
    }
  }
  return resolved
}

async function defaultHttpsDownload(url: string, destinationPath: string, maxBytes: number): Promise<void> {
  const safeUrl = assertPinnedCuaDownloadUrl(url)
  const response = await fetch(safeUrl, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`Pinned Cua archive download failed (HTTP ${String(response.status)}): ${safeUrl}`)
  }
  const finalUrl = new URL(response.url)
  if (finalUrl.protocol !== 'https:' || finalUrl.username !== '' || finalUrl.password !== '') {
    throw new Error(`Pinned Cua archive download redirected to unsafe URL: ${response.url}`)
  }
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    throw new Error(
      `Pinned Cua archive download Content-Length ${contentLength} exceeds pinned size ${String(maxBytes)}`,
    )
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length > maxBytes) {
    throw new Error(
      `Pinned Cua archive download size ${String(bytes.length)} exceeds pinned size ${String(maxBytes)}`,
    )
  }
  writeFileSync(destinationPath, bytes, { mode: 0o600 })
}

/**
 * Independently verify an already-promoted `<assetRoot>` directory against the checked-in
 * repository `CUA_PIN.json`, verifying physical non-symlink layout, exact `cua-driver` bytes and
 * SHA-256, exact single-slice Mach-O CPU architecture, strict upstream Developer ID Application
 * signature (`YCK386LBJ7`), exact text asset digests, exact `CUA_PIN.json` equality, and zero
 * forbidden artifacts. Never infers verification from file existence alone.
 * @param assetRoot - promoted runtime asset directory (`<appData>/runtimes/desktop-operation`).
 * @param arch - selected macOS architecture (`'arm64'` or `'x64'`).
 * @param options - optional repo native dir override and injectable spawn runner.
 * @returns verified binary size, digest, and codesign info.
 */
export async function verifyPreparedCuaDriverRoot(
  assetRoot: string,
  arch: MacosArch,
  options: {
    readonly repoNativeDir?: string
    readonly runSpawn?: SpawnSyncLike
  } = {},
): Promise<{
  readonly target: 'darwin-arm64' | 'darwin-x64'
  readonly binaryPath: string
  readonly binaryBytes: number
  readonly binarySha256: string
  readonly codesign: VerifiedCuaCodesignInfo
}> {
  const resolvedRoot = assertPhysicalDirectoryPath(assetRoot, 'Prepared Cua asset root')
  if (!existsSync(resolvedRoot)) {
    throw new Error(`Prepared Cua asset root does not exist: ${resolvedRoot}`)
  }
  assertCleanStagedInventory(resolvedRoot)

  const repoNativeDir = options.repoNativeDir ?? REPO_CUA_NATIVE_DIR
  const repoPinPath = join(repoNativeDir, 'CUA_PIN.json')
  const pin = await readCuaPin(repoPinPath)
  const target: CuaStageTarget = arch === 'x64' ? 'darwin-x64' : 'darwin-arm64'
  const expectedBinary = pin.binaries[target]

  const stagedPinPath = join(resolvedRoot, 'CUA_PIN.json')
  const repoPinBytes = readFileSync(repoPinPath)
  const stagedPinStat = lstatSync(stagedPinPath)
  if (stagedPinStat.isSymbolicLink() || !stagedPinStat.isFile()) {
    throw new Error(`Staged CUA_PIN.json must be a physical regular file: ${stagedPinPath}`)
  }
  const repoPinSha = createHash('sha256').update(repoPinBytes).digest('hex')
  const stagedPinSha = await sha256File(stagedPinPath)
  if (stagedPinStat.size !== repoPinBytes.length || stagedPinSha !== repoPinSha) {
    throw new Error(`Staged CUA_PIN.json does not match checked-in repository CUA_PIN.json: ${stagedPinPath}`)
  }

  await assertRegularFileDigest(join(resolvedRoot, 'CUA_LICENSE'), pin.license, 'Staged CUA_LICENSE')
  await assertRegularFileDigest(join(resolvedRoot, 'CUA_COMPONENT_NOTICES'), pin.componentNotices, 'Staged CUA_COMPONENT_NOTICES')
  await assertRegularFileDigest(join(resolvedRoot, 'skills', 'cua-driver', 'SKILL.md'), pin.skill, 'Staged cua-driver SKILL.md')

  const binaryPath = join(resolvedRoot, expectedBinary.filename)
  const binaryDigest = await assertRegularFileDigest(binaryPath, expectedBinary, `Promoted ${target} cua-driver`)
  const codesign = verifyCuaDriverCodesign(binaryPath, arch, {
    ...(options.runSpawn === undefined ? {} : { runSpawn: options.runSpawn }),
  })

  return {
    target,
    binaryPath,
    binaryBytes: binaryDigest.bytes,
    binarySha256: binaryDigest.sha256,
    codesign,
  }
}

/**
 * Explicitly prepare a verified macOS `cua-driver` runtime inside `<appDataDirectory>/runtimes/desktop-operation`
 * using atomic private `0o700` staging, checking archive + universal + selected thin slice bytes,
 * SHA-256, Mach-O architectures, and strict upstream Developer ID Application signature (`YCK386LBJ7`)
 * BOTH before and after atomic promotion. Cleans up all temporary staging files on failure.
 * @param options - app-data directory, target architecture, explicit offline archive or pinned download opt-in, and test hooks.
 * @returns verified preparation facts.
 */
export async function prepareVerifiedCuaDriver(options: {
  readonly appDataDirectory: string
  readonly arch: MacosArch
  readonly archivePath?: string
  readonly allowPinnedDownload?: boolean
  readonly repoNativeDir?: string
  readonly downloadArchive?: PinnedArchiveDownloader
  readonly runSpawn?: SpawnSyncLike
}): Promise<PreparedCuaDriverResult> {
  const trimmedArchive = typeof options.archivePath === 'string' ? options.archivePath.trim() : ''
  const hasArchive = trimmedArchive !== ''
  const allowDownload = options.allowPinnedDownload === true
  if (!hasArchive && !allowDownload) {
    throw new Error(
      'Explicit cua-driver preparation requires either archivePath (offline archive) or allowPinnedDownload: true; automatic startup download is forbidden',
    )
  }
  if (hasArchive && allowDownload) {
    throw new Error('Specify either archivePath or allowPinnedDownload: true, not both')
  }

  const appDataRoot = assertPhysicalDirectoryPath(options.appDataDirectory, 'appDataDirectory')
  mkdirSync(appDataRoot, { recursive: true, mode: 0o700 })
  chmodSync(appDataRoot, 0o700)
  const runtimesDir = assertPhysicalDirectoryPath(join(appDataRoot, 'runtimes'), 'runtimes directory')
  mkdirSync(runtimesDir, { recursive: true, mode: 0o700 })
  chmodSync(runtimesDir, 0o700)
  const destDir = assertPhysicalDirectoryPath(join(runtimesDir, 'desktop-operation'), 'desktop-operation runtime target')

  const repoNativeDir = options.repoNativeDir ?? REPO_CUA_NATIVE_DIR
  const repoPinPath = join(repoNativeDir, 'CUA_PIN.json')
  const pin = await readCuaPin(repoPinPath)
  const expectedArchive = pin.archives['darwin-universal']
  const expectedUniversal = pin.binaries['darwin-universal']
  const target: 'darwin-arm64' | 'darwin-x64' = options.arch === 'x64' ? 'darwin-x64' : 'darwin-arm64'
  const expectedSlice = pin.binaries[target]
  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))

  const workDir = mkdtempSync(join(runtimesDir, '.cua-prep-work-'))
  chmodSync(workDir, 0o700)
  const stageDir = join(runtimesDir, `.cua-prep-stage-${randomBytes(8).toString('hex')}`)
  mkdirSync(stageDir, { mode: 0o700 })
  chmodSync(stageDir, 0o700)

  let stagePromoted = false
  try {
    let archiveFile: string
    const sourceKind: 'offline-archive' | 'pinned-https' = hasArchive ? 'offline-archive' : 'pinned-https'
    if (hasArchive) {
      archiveFile = resolve(trimmedArchive)
      if (!existsSync(archiveFile)) {
        throw new Error(`Offline cua-driver archive not found: ${archiveFile}`)
      }
    } else {
      const pinnedUrl = readPinnedArchiveUrl(repoPinPath)
      archiveFile = join(workDir, 'cua-driver-archive.tar.gz')
      const downloader: PinnedArchiveDownloader = options.downloadArchive
        ?? ((url, dest) => defaultHttpsDownload(url, dest, expectedArchive.bytes))
      await downloader(pinnedUrl, archiveFile)
    }

    const archiveDigest = await assertRegularFileDigest(archiveFile, expectedArchive, 'cua-driver darwin-universal archive')

    const extractDir = join(workDir, 'extract')
    mkdirSync(extractDir, { mode: 0o700 })
    const tarRes = runner('tar', ['-xzf', archiveFile, '-C', extractDir, expectedUniversal.filename], { encoding: 'utf8' })
    if (tarRes.error !== undefined || tarRes.status !== 0) {
      throw new Error(`tar extract cua-driver failed: ${tarRes.error?.message ?? tarRes.stderr}`)
    }
    const universalBin = join(extractDir, expectedUniversal.filename)
    const universalDigest = await assertRegularFileDigest(universalBin, expectedUniversal, 'Extracted universal cua-driver')
    const universalSig = verifyCuaDriverCodesign(universalBin, 'universal', { runSpawn: runner })

    const stagedBinary = join(stageDir, expectedSlice.filename)
    const lipoArch = options.arch === 'x64' ? 'x86_64' : 'arm64'
    const lipoRes = runner('lipo', ['-thin', lipoArch, universalBin, '-output', stagedBinary], { encoding: 'utf8' })
    if (lipoRes.error !== undefined || lipoRes.status !== 0) {
      throw new Error(`lipo -thin ${lipoArch} failed: ${lipoRes.error?.message ?? lipoRes.stderr}`)
    }
    chmodSync(stagedBinary, 0o755)

    await assertRegularFileDigest(stagedBinary, expectedSlice, `Staged ${target} cua-driver`)
    verifyCuaDriverCodesign(stagedBinary, options.arch, { runSpawn: runner })

    mkdirSync(join(stageDir, 'skills', 'cua-driver'), { recursive: true, mode: 0o700 })
    copyFileSync(join(repoNativeDir, 'CUA_LICENSE'), join(stageDir, 'CUA_LICENSE'))
    copyFileSync(join(repoNativeDir, 'CUA_COMPONENT_NOTICES'), join(stageDir, 'CUA_COMPONENT_NOTICES'))
    copyFileSync(repoPinPath, join(stageDir, 'CUA_PIN.json'))
    copyFileSync(join(repoNativeDir, 'skills', 'cua-driver', 'SKILL.md'), join(stageDir, 'skills', 'cua-driver', 'SKILL.md'))

    await assertRegularFileDigest(join(stageDir, 'CUA_LICENSE'), pin.license, 'Staged CUA_LICENSE')
    await assertRegularFileDigest(join(stageDir, 'CUA_COMPONENT_NOTICES'), pin.componentNotices, 'Staged CUA_COMPONENT_NOTICES')
    await assertRegularFileDigest(join(stageDir, 'skills', 'cua-driver', 'SKILL.md'), pin.skill, 'Staged cua-driver SKILL.md')
    assertCleanStagedInventory(stageDir)

    /* Atomic promotion with post-promotion rollback: retain backup until destination verification succeeds. */
    let backupDir: string | undefined
    if (existsSync(destDir)) {
      const destStat = lstatSync(destDir)
      if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
        throw new Error(`Refusing to overwrite non-directory or symlinked runtime target: ${destDir}`)
      }
      backupDir = join(runtimesDir, `.cua-prep-backup-${randomBytes(8).toString('hex')}`)
      renameSync(destDir, backupDir)
    }
    let postVerify: Awaited<ReturnType<typeof verifyPreparedCuaDriverRoot>>
    try {
      renameSync(stageDir, destDir)
      stagePromoted = true
      /* Post-promotion re-verification on the final promoted asset root BEFORE discarding backup. */
      postVerify = await verifyPreparedCuaDriverRoot(destDir, options.arch, {
        repoNativeDir,
        runSpawn: runner,
      })
    } catch (error) {
      if (stagePromoted && existsSync(destDir)) {
        const rejectedDir = join(runtimesDir, `.cua-prep-rejected-${randomBytes(8).toString('hex')}`)
        try {
          renameSync(destDir, rejectedDir)
          rmSync(rejectedDir, { recursive: true, force: true })
        } catch {
          rmSync(destDir, { recursive: true, force: true })
        }
      }
      if (backupDir !== undefined && existsSync(backupDir) && !existsSync(destDir)) {
        try { renameSync(backupDir, destDir) } catch { /* retain backup for inspection */ }
      }
      throw error
    }
    if (backupDir !== undefined) {
      rmSync(backupDir, { recursive: true, force: true })
    }

    return {
      ok: true,
      target,
      arch: options.arch,
      runtimeSupported: options.arch === 'arm64',
      sourceKind,
      assetRoot: destDir,
      binaryPath: postVerify.binaryPath,
      archiveBytes: archiveDigest.bytes,
      archiveSha256: archiveDigest.sha256,
      universalBytes: universalDigest.bytes,
      universalSha256: universalDigest.sha256,
      universalCdHash: universalSig.cdHash,
      binaryBytes: postVerify.binaryBytes,
      binarySha256: postVerify.binarySha256,
      binaryCdHash: postVerify.codesign.cdHash,
      teamId: CUA_DRIVER_UPSTREAM_TEAM_ID,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    if (!stagePromoted) {
      rmSync(stageDir, { recursive: true, force: true })
    }
  }
}

function parseArg(argv: readonly string[], flag: string): string | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue
    if (found !== undefined) throw new Error(`Duplicate option: ${flag}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    found = value
    i += 1
  }
  return found
}

function parseArchArg(raw: string | undefined): MacosArch {
  if (raw === 'arm64' || raw === 'x64') return raw
  throw new Error(`Invalid or missing --arch: ${String(raw)} (expected arm64|x64)`)
}

async function runCli(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv
  if (command === 'prepare') {
    const appDataDirectory = parseArg(rest, '--app-data-dir')
    const arch = parseArchArg(parseArg(rest, '--arch'))
    const archivePath = parseArg(rest, '--archive')
    const allowPinnedDownload = rest.includes('--allow-pinned-download')
    if (!appDataDirectory) {
      throw new Error('Usage: prepare-cua-driver-macos.ts prepare --app-data-dir <abs> --arch <arm64|x64> (--archive <path> | --allow-pinned-download)')
    }
    const result = await prepareVerifiedCuaDriver({
      appDataDirectory,
      arch,
      ...(archivePath === undefined ? {} : { archivePath }),
      allowPinnedDownload,
    })
    process.stdout.write(`cua-driver-prepare OK: ${JSON.stringify(result)}\n`)
    return
  }
  if (command === 'verify') {
    const assetRoot = parseArg(rest, '--asset-root')
    const arch = parseArchArg(parseArg(rest, '--arch'))
    if (!assetRoot) {
      throw new Error('Usage: prepare-cua-driver-macos.ts verify --asset-root <abs> --arch <arm64|x64>')
    }
    const result = await verifyPreparedCuaDriverRoot(assetRoot, arch)
    process.stdout.write(`cua-driver-verify OK: ${JSON.stringify(result)}\n`)
    return
  }
  throw new Error(`Usage: ${basename(fileURLToPath(import.meta.url))} prepare|verify ...`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}

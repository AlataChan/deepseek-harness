/**
 * Stage the pinned standalone `cua-driver` binary and text assets into an installed plugin tree.
 *
 * - Verifies the archive SHA-256 and byte length against `native/CUA_PIN.json` BEFORE extraction.
 * - Does not download from the network.
 * - Extracts ONLY the standalone `cua-driver` (thinned via `lipo -thin` on macOS when targeting
 *   `darwin-arm64` or `darwin-x64`) or `cua-driver.exe` (on `win32-x64`), never unpacking MPL-2.0
 *   `cua_driver_node_runtime.node`, `libcua_driver_sdk.*`, or `cua-driver-uia.exe`.
 * - Verifies the staged standalone binary's exact SHA-256 and byte length against `CUA_PIN.json`.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyAddonRuntime } from './stage-agent-desktop-assets.ts'

/** Supported target tuples recorded in `native/CUA_PIN.json`. */
export type CuaStageTarget = 'darwin-arm64' | 'darwin-x64' | 'darwin-universal' | 'win32-x64'

interface DigestEntry {
  readonly bytes: number
  readonly sha256: string
  readonly filename?: string
}

interface CuaPinManifest {
  readonly archives: Readonly<Record<'darwin-universal' | 'win32-x64', DigestEntry>>
  readonly binaries: Readonly<Record<CuaStageTarget, DigestEntry & { readonly filename: string }>>
  readonly componentNotices: DigestEntry
  readonly license: DigestEntry
  readonly skill: DigestEntry
}

/**
 * Read and validate `native/CUA_PIN.json`.
 * @param pinPath - path to `CUA_PIN.json`.
 * @returns parsed pin manifest.
 */
export async function readCuaPin(pinPath: string): Promise<CuaPinManifest> {
  const parsed: unknown = JSON.parse(await readFile(pinPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('desktop-operation: CUA_PIN.json is not an object')
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.archives !== 'object' || record.archives === null) {
    throw new Error('desktop-operation: CUA_PIN.json is missing archives')
  }
  if (typeof record.binaries !== 'object' || record.binaries === null) {
    throw new Error('desktop-operation: CUA_PIN.json is missing binaries')
  }
  const archives = record.archives as Record<string, unknown>
  const binaries = record.binaries as Record<string, unknown>
  return {
    archives: {
      'darwin-universal': parseDigest(archives['darwin-universal'], 'archives.darwin-universal'),
      'win32-x64': parseDigest(archives['win32-x64'], 'archives.win32-x64'),
    },
    binaries: {
      'darwin-universal': parseBinaryDigest(binaries['darwin-universal'], 'binaries.darwin-universal'),
      'darwin-arm64': parseBinaryDigest(binaries['darwin-arm64'], 'binaries.darwin-arm64'),
      'darwin-x64': parseBinaryDigest(binaries['darwin-x64'], 'binaries.darwin-x64'),
      'win32-x64': parseBinaryDigest(binaries['win32-x64'], 'binaries.win32-x64'),
    },
    componentNotices: parseDigest(record.componentNotices, 'componentNotices'),
    license: parseDigest(record.license, 'license'),
    skill: parseDigest(record.skill, 'skill'),
  }
}

function parseDigest(raw: unknown, label: string): DigestEntry {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`desktop-operation: CUA_PIN.json ${label} is not a digest`)
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.sha256 !== 'string' || typeof obj.bytes !== 'number') {
    throw new Error(`desktop-operation: CUA_PIN.json ${label} is missing sha256 or bytes`)
  }
  return { sha256: obj.sha256, bytes: obj.bytes }
}

function parseBinaryDigest(raw: unknown, label: string): DigestEntry & { readonly filename: string } {
  const base = parseDigest(raw, label)
  const obj = raw as Record<string, unknown>
  if (typeof obj.filename !== 'string' || obj.filename === '') {
    throw new Error(`desktop-operation: CUA_PIN.json ${label} is missing filename`)
  }
  return { ...base, filename: obj.filename }
}

function defaultTarget(): CuaStageTarget {
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64'
  if (process.platform === 'darwin' && process.arch === 'x64') return 'darwin-x64'
  if (process.platform === 'win32' && process.arch === 'x64') return 'win32-x64'
  throw new Error(`desktop-operation: unsupported default Cua stage target ${process.platform}-${process.arch}`)
}

/**
 * Narrow a candidate string to {@link CuaStageTarget}.
 * @param value - CLI target argument.
 * @returns True when `value` is a supported target tuple.
 */
export function isCuaStageTarget(value: string): value is CuaStageTarget {
  return value === 'darwin-arm64'
    || value === 'darwin-x64'
    || value === 'darwin-universal'
    || value === 'win32-x64'
}

/**
 * Verify the pinned Cua archive, stage ONLY the standalone `cua-driver` / `cua-driver.exe` binary
 * and Cua text assets into `dest/native`, and verify the staged standalone binary digest.
 * @param options - archive path, destination plugin directory, target tuple, and package/repo roots.
 */
export async function stageCuaDriverAssets(options: {
  readonly archive: string
  readonly dest: string
  readonly packageRoot: string
  readonly repoRoot: string
  readonly target?: CuaStageTarget
  readonly copyPosixFlockAddon?: boolean
}): Promise<void> {
  const target = options.target ?? defaultTarget()
  const pinPath = join(options.packageRoot, 'native', 'CUA_PIN.json')
  const pin = await readCuaPin(pinPath)
  const archiveKey = target === 'win32-x64' ? 'win32-x64' : 'darwin-universal'
  const expectedArchive = pin.archives[archiveKey]

  const archiveStat = await stat(options.archive)
  if (archiveStat.size !== expectedArchive.bytes) {
    throw new Error(
      `desktop-operation: Cua archive byte mismatch for ${archiveKey}: expected ${expectedArchive.bytes}, got ${archiveStat.size}`,
    )
  }
  const archiveDigest = await sha256File(options.archive)
  if (archiveDigest !== expectedArchive.sha256) {
    throw new Error(
      `desktop-operation: Cua archive digest mismatch for ${archiveKey}: expected ${expectedArchive.sha256}, got ${archiveDigest}`,
    )
  }

  const expectedBinary = pin.binaries[target]
  const temp = await mkdtemp(join(tmpdir(), 'cua-stage-'))
  try {
    extractSingleEntry(options.archive, expectedBinary.filename, temp, archiveKey)
    const extractedBinary = join(temp, expectedBinary.filename)
    const nativeDir = join(options.dest, 'native')
    await mkdir(join(nativeDir, 'skills', 'cua-driver'), { recursive: true })
    const stagedBinary = join(nativeDir, expectedBinary.filename)

    if (target === 'darwin-arm64' || target === 'darwin-x64') {
      const lipoArch = target === 'darwin-arm64' ? 'arm64' : 'x86_64'
      const lipo = spawnSync('lipo', ['-thin', lipoArch, extractedBinary, '-output', stagedBinary], {
        encoding: 'utf8',
      })
      if (lipo.status !== 0) {
        throw new Error(`desktop-operation: lipo -thin ${lipoArch} failed: ${lipo.stderr}`)
      }
    } else {
      await copyFile(extractedBinary, stagedBinary)
    }

    if (target !== 'win32-x64') {
      await chmod(stagedBinary, 0o755)
    }

    const stagedStat = await stat(stagedBinary)
    if (stagedStat.size !== expectedBinary.bytes) {
      throw new Error(
        `desktop-operation: staged ${expectedBinary.filename} byte mismatch for ${target}: expected ${expectedBinary.bytes}, got ${stagedStat.size}`,
      )
    }
    const stagedDigest = await sha256File(stagedBinary)
    if (stagedDigest !== expectedBinary.sha256) {
      throw new Error(
        `desktop-operation: staged ${expectedBinary.filename} digest mismatch for ${target}: expected ${expectedBinary.sha256}, got ${stagedDigest}`,
      )
    }

    await copyFile(join(options.packageRoot, 'native', 'CUA_LICENSE'), join(nativeDir, 'CUA_LICENSE'))
    await copyFile(join(options.packageRoot, 'native', 'CUA_COMPONENT_NOTICES'), join(nativeDir, 'CUA_COMPONENT_NOTICES'))
    await copyFile(pinPath, join(nativeDir, 'CUA_PIN.json'))
    await copyFile(
      join(options.packageRoot, 'native', 'skills', 'cua-driver', 'SKILL.md'),
      join(nativeDir, 'skills', 'cua-driver', 'SKILL.md'),
    )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }

  if (options.copyPosixFlockAddon === true && (target === 'darwin-arm64' || target === 'darwin-x64')) {
    await copyAddonRuntime(options.repoRoot, options.dest, target === 'darwin-x64' ? 'x64' : 'arm64')
  }
}

function extractSingleEntry(
  archive: string,
  entryName: string,
  destDir: string,
  archiveKey: 'darwin-universal' | 'win32-x64',
): void {
  if (archiveKey === 'darwin-universal') {
    const res = spawnSync('tar', ['-xzf', archive, '-C', destDir, entryName], { encoding: 'utf8' })
    if (res.status !== 0) {
      throw new Error(`desktop-operation: tar extract failed: ${res.stderr}`)
    }
    return
  }
  const tarRes = spawnSync('tar', ['-xf', archive, '-C', destDir, entryName], { encoding: 'utf8' })
  if (tarRes.status === 0) return

  const unzipRes = spawnSync('unzip', ['-q', archive, entryName, '-d', destDir], { encoding: 'utf8' })
  if (unzipRes.status === 0) return

  throw new Error(
    `desktop-operation: zip extract failed for ${entryName}: ${tarRes.stderr || unzipRes.stderr}`,
  )
}

/**
 * Compute the lowercase hex SHA-256 digest of a file stream.
 * @param filePath - file to hash.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => { hash.update(chunk) })
      .on('end', () => { resolve(hash.digest('hex')) })
  })
}

function requiredFlag(flag: string, argv: readonly string[]): string {
  const index = argv.indexOf(flag)
  const value = argv[index + 1]
  if (index < 0 || value === undefined || value.startsWith('--')) {
    throw new Error(`desktop-operation: missing ${flag}`)
  }
  return value
}

function optionalFlag(flag: string, argv: readonly string[]): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`desktop-operation: missing value for ${flag}`)
  }
  return value
}

const entry = process.argv[1]
if (entry !== undefined && (basename(entry) === 'stage-cua-driver-assets.ts' || basename(entry) === 'stage-cua-driver-assets.js')) {
  const argv = process.argv.slice(2)
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const rawTarget = optionalFlag('--target', argv)
  if (rawTarget !== undefined && !isCuaStageTarget(rawTarget)) {
    process.stderr.write(`desktop-operation: invalid --target ${rawTarget}\n`)
    process.exit(1)
  }
  void stageCuaDriverAssets({
    archive: requiredFlag('--archive', argv),
    dest: requiredFlag('--dest', argv),
    packageRoot: join(repoRoot, 'packages', 'experimental', 'desktop-operation'),
    repoRoot,
    ...(rawTarget === undefined ? {} : { target: rawTarget }),
    copyPosixFlockAddon: argv.includes('--with-flock-addon'),
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}

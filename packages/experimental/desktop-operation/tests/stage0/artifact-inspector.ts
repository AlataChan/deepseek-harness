/**
 * Pure artifact digest verification, PE header parsing, disallowed-component scanning,
 * size-budget evaluation, MCP catalog metrics, and leased permission-probe validation
 * used by the desktop-operation Stage 0 Cua Driver qualification suite.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/tests/stage0/artifact-inspector
 */

import { createHash } from 'node:crypto'

/** Pinned archive metadata verified during Stage 0 qualification. */
export interface PinnedArchiveRecord {
  /** Upstream release tag or version label. */
  readonly releaseTag: string
  /** Exact upstream archive filename. */
  readonly filename: string
  /** Exact archive byte length. */
  readonly bytes: number
  /** Lowercase hex SHA-256 digest of the archive bytes. */
  readonly sha256: string
  /** Target host tuple or role label. */
  readonly target: string
  /** Declared upstream license summary (not a full transitive SBOM audit). */
  readonly license: string
}

/** Pinned Stage 0 baseline and Cua Driver upstream archives. */
export const PINNED_STAGE0_ARTIFACTS = {
  agentDesktopDarwinArm64: {
    releaseTag: 'v1.2.0',
    filename: 'agent-desktop-v1.2.0-aarch64-apple-darwin.tar.gz',
    bytes: 2_230_641,
    sha256: '219813428bb1ad8decae172faed05c5964a2415170df402e2786ccfa6452ba82',
    target: 'darwin-arm64',
    license: 'Apache-2.0 (declared upstream)',
  },
  cuaDriverDarwinUniversalBinary: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz',
    bytes: 43_487_545,
    sha256: 'aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d',
    target: 'darwin-universal',
    license: 'Upstream declares MIT for standalone CLI; composite archive also includes MPL-2.0 Node runtime',
  },
  cuaDriverWin64Binary: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-0.28.0-windows-x86_64-binary.zip',
    bytes: 29_006_005,
    sha256: '9db2096df8d80da4e73ffb797947dcdfab2a362faddd9d1b77682c77aace5aa9',
    target: 'win32-x64',
    license: 'Upstream declares MIT for standalone CLI; composite archive also includes MPL-2.0 Node runtime',
  },
  cuaDriverSkills: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-v0.28.0-skills.tar.gz',
    bytes: 83_205,
    sha256: 'c5592f4bc13e16784a8458db9412d88cd606fbd6f9574be7e1a386030c580f60',
    target: 'cross-platform-docs',
    license: 'MIT (declared upstream)',
  },
  cuaDriverNpmDarwinArm64: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'trycua-cua-driver-darwin-arm64-0.28.0.tgz',
    bytes: 18_211_746,
    sha256: '9a7cddd8d44d929b8b9f47e32f8d9820475b14b89dbf974db07729ea95950e04',
    target: 'darwin-arm64-npm-sdk',
    license: 'MIT AND MPL-2.0 (declared upstream)',
  },
  cuaDriverNpmWin64: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'trycua-cua-driver-win32-x64-msvc-0.28.0.tgz',
    bytes: 9_203_498,
    sha256: 'b05d12dce2c2afde83376136c42c19dc2816a138d597998c7802485681be8dbd',
    target: 'win32-x64-npm-sdk',
    license: 'MIT AND MPL-2.0 (declared upstream)',
  },
} as const satisfies Readonly<Record<string, PinnedArchiveRecord>>

/** Key identifying one pinned upstream archive in {@link PINNED_STAGE0_ARTIFACTS}. */
export type PinnedArchiveKey = keyof typeof PINNED_STAGE0_ARTIFACTS

/** Executable or helper role verified against pinned extracted release digests before running. */
export type PinnedBinaryRole =
  | 'agentDesktop'
  | 'agentDesktopHelper'
  | 'cuaDriverMacos'
  | 'cuaDriverWin64'
  | 'cuaDriverUiaWin64'

/** Exact byte length and SHA-256 of one extracted executable/helper or deterministic Mach-O slice. */
export interface PinnedBinaryVariant {
  /** Variant label (for example `darwin-universal`, `darwin-arm64-thin`, or `win32-x64`). */
  readonly variant: string
  /** Archive key in {@link PINNED_STAGE0_ARTIFACTS} from which these exact bytes are derived. */
  readonly sourceArchiveKey: PinnedArchiveKey
  /** Expected extracted executable basename. */
  readonly filename: string
  /** Exact expected byte length. */
  readonly bytes: number
  /** Lowercase hex SHA-256 digest of the executable bytes. */
  readonly sha256: string
}

/** Pinned extracted executable, helper, and deterministic `lipo -thin` slice digests. */
export const PINNED_STAGE0_BINARIES: Readonly<Record<PinnedBinaryRole, readonly PinnedBinaryVariant[]>> = {
  agentDesktop: [
    {
      variant: 'darwin-arm64',
      sourceArchiveKey: 'agentDesktopDarwinArm64',
      filename: 'agent-desktop',
      bytes: 3_824_448,
      sha256: 'dec75e0bba0d1f9b589bdb88188770ad1a199cde9e02cf0a5b94175491f738e9',
    },
  ],
  agentDesktopHelper: [
    {
      variant: 'darwin-arm64',
      sourceArchiveKey: 'agentDesktopDarwinArm64',
      filename: 'agent-desktop-macos-helper',
      bytes: 529_616,
      sha256: '4a795a40ba7fc93b726b0834342f0225779c30d83e28f1f219db479860c38a78',
    },
  ],
  cuaDriverMacos: [
    {
      variant: 'darwin-universal',
      sourceArchiveKey: 'cuaDriverDarwinUniversalBinary',
      filename: 'cua-driver',
      bytes: 65_520_416,
      sha256: 'e0d802a126a8fc90af74ef9cccd7dde5ba82feea26c3a2ad8c492ad1f444bb1e',
    },
    {
      variant: 'darwin-arm64-thin',
      sourceArchiveKey: 'cuaDriverDarwinUniversalBinary',
      filename: 'cua-driver',
      bytes: 31_621_920,
      sha256: 'a29bfdcda708a28bdb0f844d9d360f3de0f5d0171eac29f2d3e82b45df08808a',
    },
    {
      variant: 'darwin-x86_64-thin',
      sourceArchiveKey: 'cuaDriverDarwinUniversalBinary',
      filename: 'cua-driver',
      bytes: 33_867_856,
      sha256: 'fbb88f2f703aca9c884b769e23416be303e90ebad7d3ab394234ed6a0e0b8363',
    },
  ],
  cuaDriverWin64: [
    {
      variant: 'win32-x64',
      sourceArchiveKey: 'cuaDriverWin64Binary',
      filename: 'cua-driver.exe',
      bytes: 30_883_144,
      sha256: 'b67f6bf2f6066000c8efb809a49df34f88e51ac3bdf77e454c4da5fcc431fc22',
    },
  ],
  cuaDriverUiaWin64: [
    {
      variant: 'win32-x64',
      sourceArchiveKey: 'cuaDriverWin64Binary',
      filename: 'cua-driver-uia.exe',
      bytes: 21_161_296,
      sha256: '066c0ef4af907c183cb3a38d053b6648ea178b3a847e0e52557dca01ea529ee4',
    },
  ],
}

/** Verified binding between supplied executable bytes and a pinned upstream release variant. */
export interface VerifiedPinnedBinary {
  /** Role verified (`agentDesktop`, `cuaDriverMacos`, etc.). */
  readonly role: PinnedBinaryRole
  /** Matched pinned variant entry. */
  readonly variant: PinnedBinaryVariant
  /** Upstream archive record from which the matched binary derives. */
  readonly archive: PinnedArchiveRecord
  /** Measured byte length of the supplied file. */
  readonly actualBytes: number
  /** Measured lowercase hex SHA-256 digest of the supplied file. */
  readonly actualSha256: string
}

/**
 * Verify raw archive bytes against {@link PINNED_STAGE0_ARTIFACTS}.
 * @param archiveKey - archive identifier in {@link PINNED_STAGE0_ARTIFACTS}.
 * @param bytes - complete archive bytes read from disk.
 * @param label - optional display label included in mismatch diagnostics.
 * @returns matched archive record with observed byte length and SHA-256.
 * @throws {Error} when byte length or SHA-256 differs from the pinned archive.
 */
export function verifyPinnedArchiveBytes(
  archiveKey: PinnedArchiveKey,
  bytes: Uint8Array,
  label?: string,
): { readonly archive: PinnedArchiveRecord; readonly actualBytes: number; readonly actualSha256: string } {
  const archive = PINNED_STAGE0_ARTIFACTS[archiveKey]
  const actualSha256 = createHash('sha256').update(bytes).digest('hex')
  if (bytes.byteLength !== archive.bytes || actualSha256 !== archive.sha256) {
    throw new Error(
      `stage0: pinned archive mismatch for ${label ?? archive.filename}: `
      + `expected ${String(archive.bytes)} B (${archive.sha256}), `
      + `got ${String(bytes.byteLength)} B (${actualSha256})`,
    )
  }
  return { archive, actualBytes: bytes.byteLength, actualSha256 }
}

/**
 * Verify extracted executable or helper bytes against {@link PINNED_STAGE0_BINARIES} before execution.
 * @param role - executable or helper role being checked.
 * @param bytes - complete binary bytes read from disk.
 * @param options - optional file label and restricted subset of accepted variant names.
 * @returns verified match linking the supplied bytes to its pinned upstream archive.
 * @throws {Error} when byte length or SHA-256 does not match any accepted pinned variant.
 */
export function verifyPinnedBinaryBytes(
  role: PinnedBinaryRole,
  bytes: Uint8Array,
  options: {
    readonly label?: string
    readonly allowedVariants?: readonly string[]
  } = {},
): VerifiedPinnedBinary {
  const allVariants = PINNED_STAGE0_BINARIES[role]
  const candidates = options.allowedVariants === undefined
    ? allVariants
    : allVariants.filter(entry => options.allowedVariants?.includes(entry.variant) === true)
  if (candidates.length === 0) {
    throw new Error(`stage0: no pinned binary variants configured for ${role}`)
  }
  const actualSha256 = createHash('sha256').update(bytes).digest('hex')
  const matched = candidates.find(entry => entry.bytes === bytes.byteLength && entry.sha256 === actualSha256)
  if (matched === undefined) {
    const expected = candidates.map(entry => `${entry.variant}=${String(entry.bytes)}B:${entry.sha256}`).join(', ')
    throw new Error(
      `stage0: pinned binary digest mismatch for ${options.label ?? role}: `
      + `got ${String(bytes.byteLength)} B (${actualSha256}); expected one of [${expected}]`,
    )
  }
  return {
    role,
    variant: matched,
    archive: PINNED_STAGE0_ARTIFACTS[matched.sourceArchiveKey],
    actualBytes: bytes.byteLength,
    actualSha256,
  }
}

/** 15 MB binary size budget threshold in bytes (decimal 15,000,000 and binary 15 MiB). */
export const INSTALLER_DELTA_BUDGET_DECIMAL_BYTES = 15_000_000

/** 15 MiB binary size budget threshold in bytes. */
export const INSTALLER_DELTA_BUDGET_MIB_BYTES = 15 * 1024 * 1024

/** DeepSeek function-name character limit enforced across model requests. */
export const DEEPSEEK_MAX_TOOL_NAME_LENGTH = 64

/**
 * Static PE header, import table, and Authenticode Security Directory summary for a Windows binary.
 * Presence of an Authenticode table confirms embedded PKCS#7 metadata only; it does not perform
 * cryptographic Authenticode verification or Windows trust-chain (`WinVerifyTrust`) validation.
 */
export interface PeBinarySummary {
  /** Total byte length of the inspected image. */
  readonly bytes: number
  /** Target machine label (`x86_64`, `arm64`, `x86`, or hex code). */
  readonly machine: string
  /** PE optional header format (`PE32`, `PE32+`, or hex magic). */
  readonly peFormat: string
  /** Windows subsystem (`WINDOWS_CUI`, `WINDOWS_GUI`, `NATIVE`, or decimal code). */
  readonly subsystem: string
  /** DLL names referenced in the PE import directory table. */
  readonly imports: readonly string[]
  /** Whether a non-empty Authenticode Security Directory table is present (not trust-chain validation). */
  readonly hasAuthenticodeTable: boolean
  /** Security Directory byte length (0 when absent). */
  readonly authenticodeTableBytes: number
}

interface PeSection {
  readonly virtualAddress: number
  readonly span: number
  readonly rawOffset: number
}

/**
 * Parse PE32/PE32+ headers, DLL imports, and Authenticode Security Directory presence.
 * Runs purely on bytes on non-Windows hosts; does not verify cryptographic signatures or Windows trust chains.
 * @param bytes - complete PE binary bytes.
 * @returns machine, subsystem, imported DLL names, and Security Directory metadata.
 * @throws {Error} when `bytes` does not begin with valid MZ and PE signatures.
 */
export function inspectPeBinary(bytes: Uint8Array): PeBinarySummary {
  if (bytes.byteLength < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error('stage0: input is not a valid MZ/PE binary')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const peOffset = view.getUint32(0x3c, true)
  if (
    peOffset + 24 > bytes.byteLength
    || bytes[peOffset] !== 0x50
    || bytes[peOffset + 1] !== 0x45
    || bytes[peOffset + 2] !== 0x00
    || bytes[peOffset + 3] !== 0x00
  ) {
    throw new Error('stage0: missing PE signature at e_lfanew')
  }
  const machineCode = view.getUint16(peOffset + 4, true)
  const sectionCount = view.getUint16(peOffset + 6, true)
  const optionalHeaderSize = view.getUint16(peOffset + 20, true)
  const optionalOffset = peOffset + 24
  if (optionalOffset + optionalHeaderSize > bytes.byteLength || optionalHeaderSize < 96) {
    throw new Error('stage0: truncated PE optional header')
  }
  const magic = view.getUint16(optionalOffset, true)
  const peFormat = magic === 0x20b ? 'PE32+' : magic === 0x10b ? 'PE32' : `0x${magic.toString(16)}`
  const subsystemCode = view.getUint16(optionalOffset + 68, true)
  const dataDirOffset = optionalOffset + (magic === 0x20b ? 112 : 96)
  if (dataDirOffset + 5 * 8 > optionalOffset + optionalHeaderSize) {
    throw new Error('stage0: PE optional header omits required data directories')
  }
  const importRva = view.getUint32(dataDirOffset + 8, true)
  const securityOffset = view.getUint32(dataDirOffset + 4 * 8, true)
  const securitySize = view.getUint32(dataDirOffset + 4 * 8 + 4, true)

  const sections: PeSection[] = []
  const sectionTableOffset = optionalOffset + optionalHeaderSize
  for (let index = 0; index < sectionCount; index += 1) {
    const entry = sectionTableOffset + index * 40
    if (entry + 40 > bytes.byteLength) break
    const virtualSize = view.getUint32(entry + 8, true)
    const virtualAddress = view.getUint32(entry + 12, true)
    const rawSize = view.getUint32(entry + 16, true)
    const rawOffset = view.getUint32(entry + 20, true)
    sections.push({ virtualAddress, span: Math.max(virtualSize, rawSize), rawOffset })
  }

  const imports = readPeImportNames(bytes, view, sections, importRva)
  return {
    bytes: bytes.byteLength,
    machine: machineLabel(machineCode),
    peFormat,
    subsystem: subsystemLabel(subsystemCode),
    imports,
    hasAuthenticodeTable: securityOffset > 0 && securitySize > 0 && securityOffset + securitySize <= bytes.byteLength,
    authenticodeTableBytes: securityOffset > 0 ? securitySize : 0,
  }
}

function machineLabel(code: number): string {
  if (code === 0x8664) return 'x86_64'
  if (code === 0xaa64) return 'arm64'
  if (code === 0x014c) return 'x86'
  return `0x${code.toString(16)}`
}

function subsystemLabel(code: number): string {
  if (code === 1) return 'NATIVE'
  if (code === 2) return 'WINDOWS_GUI'
  if (code === 3) return 'WINDOWS_CUI'
  return String(code)
}

function rvaToFileOffset(sections: readonly PeSection[], rva: number): number | undefined {
  for (const section of sections) {
    if (rva >= section.virtualAddress && rva < section.virtualAddress + section.span) {
      return section.rawOffset + (rva - section.virtualAddress)
    }
  }
  return undefined
}

function readAsciiZ(bytes: Uint8Array, offset: number): string {
  let end = offset
  while (end < bytes.byteLength && bytes[end] !== 0) end += 1
  return Buffer.from(bytes.subarray(offset, end)).toString('ascii')
}

function readPeImportNames(
  bytes: Uint8Array,
  view: DataView,
  sections: readonly PeSection[],
  importRva: number,
): string[] {
  if (importRva === 0) return []
  let offset = rvaToFileOffset(sections, importRva)
  const names: string[] = []
  while (offset !== undefined && offset + 20 <= bytes.byteLength) {
    const originalFirstThunk = view.getUint32(offset, true)
    const nameRva = view.getUint32(offset + 12, true)
    const firstThunk = view.getUint32(offset + 16, true)
    if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break
    const nameOffset = rvaToFileOffset(sections, nameRva)
    if (nameOffset !== undefined) names.push(readAsciiZ(bytes, nameOffset))
    offset += 20
  }
  return names
}

/** One disallowed file or license marker detected during supply-chain scanning. */
export interface DisallowedArtifactFinding {
  /** Relative file path or artifact name where the violation occurred. */
  readonly entry: string
  /** Rule identifier explaining why staging must reject the entry. */
  readonly rule: 'cua-perception' | 'omniparser' | 'copyleft-license' | 'mpl-node-runtime'
}

const DISALLOWED_NAME_RULES: ReadonlyArray<readonly [RegExp, DisallowedArtifactFinding['rule']]> = [
  [/cua[-_]?perception/i, 'cua-perception'],
  [/omni[-_]?parser/i, 'omniparser'],
  [/(?:^|[^a-z])a?gpl(?:[-_.]?v?[23])?(?:$|[^a-z])/i, 'copyleft-license'],
]

const DISALLOWED_CONTENT_RULES: ReadonlyArray<readonly [RegExp, DisallowedArtifactFinding['rule']]> = [
  [/cua[-_]?perception/i, 'cua-perception'],
  [/omniparser/i, 'omniparser'],
  [/affero general public license|agpl-3\.0/i, 'copyleft-license'],
]

/**
 * Scan staged file names and optional text contents for known disallowed perception, AGPL/GPL,
 * and Candidate-B MPL-2.0 Node runtime artifacts.
 * Component and string screening does not audit all transitive statically linked dependencies
 * or replace a full SBOM/license review.
 * @param entries - file names or relative paths inside a staged tree.
 * @param options - whether Candidate-A mode forbids `cua_driver_node_runtime.node`, plus optional text bodies.
 * @returns deterministic list of violations; empty means no screened rule matched.
 */
export function scanDisallowedLicenseArtifacts(
  entries: readonly string[],
  options: {
    readonly allowMplNodeRuntime?: boolean
    readonly textContents?: ReadonlyMap<string, string>
  } = {},
): DisallowedArtifactFinding[] {
  const findings: DisallowedArtifactFinding[] = []
  const allowMpl = options.allowMplNodeRuntime === true
  for (const entry of entries) {
    if (!allowMpl && /(?:^|[/\\])(?:cua_driver_node_runtime\.node|node-runtime-NOTICE\.md)$/i.test(entry)) {
      findings.push({ entry, rule: 'mpl-node-runtime' })
    }
    for (const [pattern, rule] of DISALLOWED_NAME_RULES) {
      if (pattern.test(entry)) findings.push({ entry, rule })
    }
    const content = options.textContents?.get(entry)
    if (content !== undefined) {
      for (const [pattern, rule] of DISALLOWED_CONTENT_RULES) {
        if (pattern.test(content)) findings.push({ entry, rule })
      }
    }
  }
  return findings
}

/** Delivery-mode decision against the Stage 0 compressed installer size budget. */
export interface SizeBudgetDecision {
  /** Measured compressed payload delta in bytes. */
  readonly compressedBytes: number
  /** Evaluated threshold in bytes. */
  readonly thresholdBytes: number
  /** Selected delivery mode (`offline-bundled` at or below threshold, else `lazy-prepared`). */
  readonly deliveryMode: 'offline-bundled' | 'lazy-prepared'
  /** Remaining headroom in bytes (negative when exceeding the budget). */
  readonly headroomBytes: number
}

/**
 * Evaluate a measured compressed installer delta against the 15 MB Stage 0 threshold.
 * @param compressedBytes - compressed bytes added to the installer.
 * @param thresholdBytes - threshold in bytes; defaults to 15,000,000 (stricter than 15 MiB).
 * @returns delivery mode decision and headroom.
 * @throws {Error} when `compressedBytes` or `thresholdBytes` is negative or non-finite.
 */
export function evaluateInstallerSizeBudget(
  compressedBytes: number,
  thresholdBytes = INSTALLER_DELTA_BUDGET_DECIMAL_BYTES,
): SizeBudgetDecision {
  if (!Number.isFinite(compressedBytes) || compressedBytes < 0) {
    throw new Error('stage0: compressedBytes must be a non-negative finite number')
  }
  if (!Number.isFinite(thresholdBytes) || thresholdBytes <= 0) {
    throw new Error('stage0: thresholdBytes must be a positive finite number')
  }
  const headroomBytes = thresholdBytes - compressedBytes
  return {
    compressedBytes,
    thresholdBytes,
    deliveryMode: compressedBytes <= thresholdBytes ? 'offline-bundled' : 'lazy-prepared',
    headroomBytes,
  }
}

/** Summary statistics for latency runs in milliseconds. */
export interface LatencySummary {
  /** Individual run measurements in execution order. */
  readonly samplesMs: readonly number[]
  /** Fastest sample in milliseconds. */
  readonly minMs: number
  /** Median sample in milliseconds. */
  readonly medianMs: number
  /** Slowest sample in milliseconds. */
  readonly maxMs: number
  /** Arithmetic mean rounded to 0.1 ms. */
  readonly meanMs: number
}

/**
 * Compute min, median, max, and mean for a non-empty list of millisecond samples.
 * @param samplesMs - measured durations in milliseconds.
 * @returns rounded summary statistics.
 * @throws {Error} when `samplesMs` is empty.
 */
export function summarizeLatencySamples(samplesMs: readonly number[]): LatencySummary {
  if (samplesMs.length === 0) throw new Error('stage0: latency sample list must not be empty')
  const rounded = samplesMs.map(value => Math.round(value * 10) / 10)
  const sorted = [...rounded].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const medianRaw = sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2
  const sum = rounded.reduce((acc, value) => acc + value, 0)
  return {
    samplesMs: rounded,
    minMs: sorted[0]!,
    medianMs: Math.round(medianRaw * 10) / 10,
    maxMs: sorted[sorted.length - 1]!,
    meanMs: Math.round((sum / rounded.length) * 10) / 10,
  }
}

/** Minimal tool schema entry discovered from DSH ToolRuntime. */
export interface DiscoveredToolSchema {
  /** Public tool name exposed to the model (including `mcp__<server>__` prefix). */
  readonly name: string
  /** Tool description text, if provided. */
  readonly description?: string
  /** JSON schema parameters object, if provided. */
  readonly parameters?: unknown
}

/** Model-visible catalog footprint and capability summary for one MCP backend. */
export interface CatalogMetrics {
  /** Number of discovered tools. */
  readonly toolCount: number
  /** UTF-8 byte length of the JSON-serialized tool schemas. */
  readonly schemaJsonBytes: number
  /** Heuristic token estimate (`ceil(chars / 4)`) for the tool schemas. */
  readonly estimatedSchemaTokens: number
  /** UTF-8 byte length of the MCP server instructions section in systemPrompt. */
  readonly serverInstructionsBytes: number
  /** Heuristic token estimate (`ceil(chars / 4)`) for the MCP server instructions. */
  readonly estimatedInstructionsTokens: number
  /** Maximum length among public tool names. */
  readonly maxToolNameLength: number
  /** Public tool names exceeding DeepSeek's 64-character limit. */
  readonly oversizedToolNames: readonly string[]
  /** Whether the catalog exposes `run_steps` (stripped of `mcp__<server>__`). */
  readonly hasRunSteps: boolean
  /** Whether the catalog exposes `desktop_batch` (stripped of `mcp__<server>__`). */
  readonly hasDesktopBatch: boolean
  /** Whether the catalog exposes `replay_trajectory`. */
  readonly hasReplayTrajectory: boolean
  /** Whether the catalog exposes `install_ffmpeg` (policy hygiene signal). */
  readonly hasInstallFfmpeg: boolean
  /** Whether the catalog exposes `check_for_update`. */
  readonly hasCheckForUpdate: boolean
  /** Count of `browser_*` / `get_browser_state` tools exposed by the server. */
  readonly browserToolCount: number
}

/**
 * Measure model-visible tool catalog size, name headroom, and capability flags.
 * @param schemas - discovered tool schemas from `ctx.tools.schemas()`.
 * @param serverInstructionsText - assembled MCP server prompt section text.
 * @returns deterministic catalog metrics.
 */
export function summarizeCatalogMetrics(
  schemas: readonly DiscoveredToolSchema[],
  serverInstructionsText: string,
): CatalogMetrics {
  const serialized = JSON.stringify(schemas)
  const bareNames = schemas.map(schema => stripMcpPrefix(schema.name))
  const lengths = schemas.map(schema => schema.name.length)
  return {
    toolCount: schemas.length,
    schemaJsonBytes: Buffer.byteLength(serialized, 'utf8'),
    estimatedSchemaTokens: Math.ceil(serialized.length / 4),
    serverInstructionsBytes: Buffer.byteLength(serverInstructionsText, 'utf8'),
    estimatedInstructionsTokens: Math.ceil(serverInstructionsText.length / 4),
    maxToolNameLength: lengths.length === 0 ? 0 : Math.max(...lengths),
    oversizedToolNames: schemas
      .map(schema => schema.name)
      .filter(name => name.length > DEEPSEEK_MAX_TOOL_NAME_LENGTH),
    hasRunSteps: bareNames.includes('run_steps'),
    hasDesktopBatch: bareNames.includes('desktop_batch'),
    hasReplayTrajectory: bareNames.includes('replay_trajectory'),
    hasInstallFfmpeg: bareNames.includes('install_ffmpeg'),
    hasCheckForUpdate: bareNames.includes('check_for_update'),
    browserToolCount: bareNames.filter(name => name.startsWith('browser_') || name === 'get_browser_state').length,
  }
}

function stripMcpPrefix(name: string): string {
  const match = /^mcp__[^_]+(?:-[^_]+)*__(.+)$/.exec(name)
  return match?.[1] ?? name
}

/** One parsed row from `ps -axww -o pid=,ppid=,command=`. */
export interface ProcessTableEntry {
  /** Process identifier. */
  readonly pid: number
  /** Parent process identifier. */
  readonly ppid: number
  /** Full command line string reported by `ps`. */
  readonly command: string
}

/**
 * Parse output from `ps -axww -o pid=,ppid=,command=`.
 * Fails loud when output is empty or contains no valid process rows.
 * @param stdout - raw stdout text captured from `ps`.
 * @returns non-empty array of parsed process rows.
 * @throws {Error} when no process rows can be parsed.
 */
export function parsePsProcessTable(stdout: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const command = match[3]!.trim()
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0 && command !== '') {
      entries.push({ pid, ppid, command })
    }
  }
  if (entries.length === 0) {
    throw new Error('stage0: OS process table observation returned zero valid entries')
  }
  return entries
}

/** Raw runtime observations collected during a leased `check_permissions({ prompt: false })` probe. */
export interface PermissionProbeObservationInput {
  /** Round-trip latency of `check_permissions({ prompt: false })` in milliseconds. */
  readonly elapsedMs: number
  /** Whether the MCP tool execution reported `isError`. */
  readonly isError: boolean
  /** Structured `accessibility` boolean from the MCP response. */
  readonly accessibility: boolean | undefined
  /** Structured `screen_recording` boolean from the MCP response. */
  readonly screenRecording: boolean | undefined
  /** Structured `source.attribution` string from the MCP response. */
  readonly attribution: string | undefined
  /** Structured `source.direct_runtime` boolean from the MCP response. */
  readonly directRuntime: boolean | undefined
  /** Structured `source.pid` reported by the driver. */
  readonly driverPid: number | undefined
  /** Lock file path held by the leased supervisor. */
  readonly lockPath: string
  /** Executable paths matching the staged `cua-driver` binary (requested and resolved realpath). */
  readonly cuaDriverPaths: readonly string[]
  /** Full OS process table observed while the leased probe session is open. */
  readonly processTableDuringProbe: readonly ProcessTableEntry[]
  /** Frontmost application PID observed before `check_permissions({ prompt: false })`. */
  readonly frontmostPidBefore: number | null
  /** Frontmost application PID observed after `check_permissions({ prompt: false })`. */
  readonly frontmostPidAfter: number | null
  /** Whether a nonblocking `acquireDesktopLease(lockPath)` was rejected while the probe was open. */
  readonly probeHoldsLease: boolean
  /** PID of the contending supervisor process attempted during lease contention. */
  readonly contendingSupervisorPid: number | undefined
  /** Exit code of the contending supervisor process. */
  readonly contentionExitCode: number | null
  /** Stderr output from the contending supervisor process. */
  readonly contentionStderr: string
  /** Process rows observed across snapshots taken during and immediately after contention. */
  readonly processTableDuringContention: readonly ProcessTableEntry[]
}

/** Reported macOS TCC grant posture from `check_permissions({ prompt: false })`. */
export type TccGrantState = 'both-granted' | 'partial-grant' | 'both-denied'

/** Validated, fail-closed observations from a leased `check_permissions({ prompt: false })` probe. */
export interface ValidatedPermissionProbe {
  /** Round-trip latency of `check_permissions({ prompt: false })` in milliseconds. */
  readonly elapsedMs: number
  /** Whether `check_permissions({ prompt: false })` completed without error. */
  readonly ok: boolean
  /** Whether the driver ran as a child of the leased desktop-operation supervisor for `lockPath`. */
  readonly leasedThroughSupervisor: boolean
  /** Observed PID of the leased supervisor parent process. */
  readonly supervisorPid: number
  /** Observed PID of the leased `cua-driver` process. */
  readonly driverPid: number
  /** Reported Accessibility grant boolean. */
  readonly accessibility: boolean
  /** Reported Screen Recording grant boolean. */
  readonly screenRecording: boolean
  /** Reported TCC attribution (`host` expected under `--direct`). */
  readonly attribution: string
  /** Reported `direct_runtime` boolean (`true` expected under `--direct`). */
  readonly directRuntime: boolean
  /** Direct child PIDs of `driverPid` observed in the OS process table (empty expected). */
  readonly driverChildPids: readonly number[]
  /** All `cua-driver` executable PIDs observed while the probe session was open. */
  readonly activeDriverPidsDuringProbe: readonly number[]
  /** All `cua-driver` executable PIDs observed across contention snapshots. */
  readonly activeDriverPidsDuringContention: readonly number[]
  /** Direct child PIDs observed for the contending supervisor (empty expected). */
  readonly contendingSupervisorChildPids: readonly number[]
  /** Whether contention kept exactly the single holder `driverPid` with zero second driver. */
  readonly noSecondDriverDuringContention: boolean
  /** Whether `lockPath` rejected nonblocking `acquireDesktopLease` while the probe was open. */
  readonly probeHoldsLease: boolean
  /** Exit code from the contending supervised launch (2 expected). */
  readonly contentionExitCode: number | null
  /** Stderr line emitted by the contending supervised launch. */
  readonly contentionStderr: string
  /** Frontmost application PID observed before the probe call. */
  readonly frontmostPidBefore: number
  /** Frontmost application PID observed after the probe call. */
  readonly frontmostPidAfter: number
  /** Whether frontmost application focus stayed unchanged across the probe. */
  readonly frontmostPidUnchanged: boolean
  /** Categorized TCC permission state reported by the host (`both-granted`, `partial-grant`, or `both-denied`). */
  readonly tccGrantState: TccGrantState
  /** True when the host already held both Accessibility and Screen Recording grants before the probe. */
  readonly hostAlreadyGrantedTcc: boolean
  /**
   * Always false for this harness regardless of `frontmostPidUnchanged`: foreground PID polling
   * cannot independently prove absence of OS TCC prompts on granted, partially denied, or fully denied hosts.
   */
  readonly ungrantedTccBehaviorVerified: false
  /** Explicit statement describing what TCC behavior this harness could or could not establish. */
  readonly tccBehaviorNote: string
}

function isCuaDriverExecutableCommand(command: string, cuaDriverPaths: readonly string[]): boolean {
  for (const candidate of cuaDriverPaths) {
    if (candidate !== '' && (command === candidate || command.startsWith(`${candidate} `))) {
      return true
    }
  }
  const executableToken = command.split(/\s+/, 1)[0] ?? ''
  return executableToken === 'cua-driver' || executableToken.endsWith('/cua-driver')
}

function uniqueSortedPids(rows: readonly ProcessTableEntry[]): number[] {
  return [...new Set(rows.map(row => row.pid))].sort((a, b) => a - b)
}

/**
 * Validate raw observations from a leased `check_permissions({ prompt: false })` probe.
 * Fails loud on missing PID, missing structured fields, unknown frontmost/process observations,
 * or execution outside the leased desktop-operation supervisor.
 * @param input - collected MCP response fields, process tables, focus PIDs, and contention output.
 * @returns validated structured observations including TCC host-grant limitation metadata.
 * @throws {Error} when any required observation is missing, invalid, or unleased.
 */
export function validatePermissionProbeObservation(
  input: PermissionProbeObservationInput,
): ValidatedPermissionProbe {
  if (input.isError) {
    throw new Error('stage0: check_permissions({ prompt: false }) returned an MCP tool error')
  }
  if (input.driverPid === undefined || !Number.isInteger(input.driverPid) || input.driverPid <= 0) {
    throw new Error('stage0: check_permissions response omitted a valid positive integer source.pid')
  }
  if (typeof input.accessibility !== 'boolean' || typeof input.screenRecording !== 'boolean') {
    throw new Error('stage0: check_permissions response omitted boolean accessibility or screen_recording status')
  }
  if (typeof input.attribution !== 'string' || input.attribution === '' || typeof input.directRuntime !== 'boolean') {
    throw new Error('stage0: check_permissions response omitted source.attribution or source.direct_runtime')
  }
  if (
    input.frontmostPidBefore === null
    || !Number.isInteger(input.frontmostPidBefore)
    || input.frontmostPidBefore <= 0
    || input.frontmostPidAfter === null
    || !Number.isInteger(input.frontmostPidAfter)
    || input.frontmostPidAfter <= 0
  ) {
    throw new Error('stage0: frontmost application PID observation was missing or invalid')
  }
  if (input.processTableDuringProbe.length === 0 || input.processTableDuringContention.length === 0) {
    throw new Error('stage0: OS process table observation was empty')
  }
  if (
    input.contendingSupervisorPid === undefined
    || !Number.isInteger(input.contendingSupervisorPid)
    || input.contendingSupervisorPid <= 0
  ) {
    throw new Error('stage0: contending supervisor PID observation was missing')
  }

  const driverRow = input.processTableDuringProbe.find(row => row.pid === input.driverPid)
  if (driverRow === undefined) {
    throw new Error(`stage0: reported driver PID ${String(input.driverPid)} was not found in OS process table`)
  }
  const supervisorRow = input.processTableDuringProbe.find(row => row.pid === driverRow.ppid)
  if (supervisorRow === undefined) {
    throw new Error(`stage0: parent PID ${String(driverRow.ppid)} of driver ${String(input.driverPid)} was not found in OS process table`)
  }
  const leasedThroughSupervisor = /supervisor\.(?:ts|js)\b/.test(supervisorRow.command)
    && supervisorRow.command.includes(input.lockPath)
  if (!leasedThroughSupervisor) {
    throw new Error(
      `stage0: permission probe driver ${String(input.driverPid)} did not run under a leased supervisor for ${input.lockPath} `
      + `(parent: ${supervisorRow.command})`,
    )
  }

  const driverChildPids = uniqueSortedPids(
    input.processTableDuringProbe.filter(row => row.ppid === input.driverPid),
  )
  const activeDriverPidsDuringProbe = uniqueSortedPids(
    input.processTableDuringProbe.filter(
      row => row.pid === input.driverPid || isCuaDriverExecutableCommand(row.command, input.cuaDriverPaths),
    ),
  )
  const activeDriverPidsDuringContention = uniqueSortedPids(
    input.processTableDuringContention.filter(
      row => row.pid === input.driverPid || isCuaDriverExecutableCommand(row.command, input.cuaDriverPaths),
    ),
  )
  const contendingSupervisorChildPids = uniqueSortedPids(
    input.processTableDuringContention.filter(row => row.ppid === input.contendingSupervisorPid),
  )
  const noSecondDriverDuringContention = activeDriverPidsDuringProbe.length === 1
    && activeDriverPidsDuringProbe[0] === input.driverPid
    && activeDriverPidsDuringContention.length === 1
    && activeDriverPidsDuringContention[0] === input.driverPid
    && contendingSupervisorChildPids.length === 0

  const frontmostPidUnchanged = input.frontmostPidBefore === input.frontmostPidAfter
  const tccGrantState: TccGrantState = input.accessibility && input.screenRecording
    ? 'both-granted'
    : (!input.accessibility && !input.screenRecording ? 'both-denied' : 'partial-grant')
  const hostAlreadyGrantedTcc = tccGrantState === 'both-granted'
  // This harness cannot independently prove absence of OS TCC prompts on granted, partial-denial,
  // or full-denial hosts from foreground PID polling alone.
  const ungrantedTccBehaviorVerified = false
  const tccBehaviorNote = tccGrantState === 'both-granted'
    ? 'Both Accessibility and Screen Recording were already granted on this host prior to Stage 0; this harness cannot establish ungranted macOS TCC prompt-suppression or denied-state behavior from an already-granted host.'
    : tccGrantState === 'partial-grant'
      ? 'Host reported partial macOS TCC denial, but foreground PID polling cannot independently prove absence of OS TCC prompts; ungranted TCC prompt-suppression remains unverified without direct OS prompt evidence.'
      : 'Host reported full macOS TCC denial, but foreground PID polling cannot independently prove absence of OS TCC prompts; ungranted TCC prompt-suppression remains unverified without direct OS prompt evidence.'

  return {
    elapsedMs: input.elapsedMs,
    ok: true,
    leasedThroughSupervisor,
    supervisorPid: supervisorRow.pid,
    driverPid: input.driverPid,
    accessibility: input.accessibility,
    screenRecording: input.screenRecording,
    attribution: input.attribution,
    directRuntime: input.directRuntime,
    driverChildPids,
    activeDriverPidsDuringProbe,
    activeDriverPidsDuringContention,
    contendingSupervisorChildPids,
    noSecondDriverDuringContention,
    probeHoldsLease: input.probeHoldsLease,
    contentionExitCode: input.contentionExitCode,
    contentionStderr: input.contentionStderr,
    frontmostPidBefore: input.frontmostPidBefore,
    frontmostPidAfter: input.frontmostPidAfter,
    frontmostPidUnchanged,
    tccGrantState,
    hostAlreadyGrantedTcc,
    ungrantedTccBehaviorVerified,
    tccBehaviorNote,
  }
}

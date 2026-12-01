/**
 * Pure artifact, PE header, license hygiene, size budget, and MCP catalog metrics
 * used by the desktop-operation Stage 0 Cua Driver qualification suite.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/tests/stage0/artifact-inspector
 */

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
  /** SPDX license posture of the staged payload. */
  readonly license: string
}

/** Pinned Stage 0 baseline and Cua Driver upstream archives. */
export const PINNED_STAGE0_ARTIFACTS: Readonly<Record<string, PinnedArchiveRecord>> = {
  agentDesktopDarwinArm64: {
    releaseTag: 'v1.2.0',
    filename: 'agent-desktop-v1.2.0-aarch64-apple-darwin.tar.gz',
    bytes: 2_230_641,
    sha256: '219813428bb1ad8decae172faed05c5964a2415170df402e2786ccfa6452ba82',
    target: 'darwin-arm64',
    license: 'Apache-2.0',
  },
  cuaDriverDarwinUniversalBinary: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz',
    bytes: 43_487_545,
    sha256: 'aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d',
    target: 'darwin-universal',
    license: 'MIT (standalone CLI); composite archive also includes MPL-2.0 Node runtime',
  },
  cuaDriverWin64Binary: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-0.28.0-windows-x86_64-binary.zip',
    bytes: 29_006_005,
    sha256: '9db2096df8d80da4e73ffb797947dcdfab2a362faddd9d1b77682c77aace5aa9',
    target: 'win32-x64',
    license: 'MIT (standalone CLI); composite archive also includes MPL-2.0 Node runtime',
  },
  cuaDriverSkills: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'cua-driver-rs-v0.28.0-skills.tar.gz',
    bytes: 83_205,
    sha256: 'c5592f4bc13e16784a8458db9412d88cd606fbd6f9574be7e1a386030c580f60',
    target: 'cross-platform-docs',
    license: 'MIT',
  },
  cuaDriverNpmDarwinArm64: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'trycua-cua-driver-darwin-arm64-0.28.0.tgz',
    bytes: 18_211_746,
    sha256: '9a7cddd8d44d929b8b9f47e32f8d9820475b14b89dbf974db07729ea95950e04',
    target: 'darwin-arm64-npm-sdk',
    license: 'MIT AND MPL-2.0',
  },
  cuaDriverNpmWin64: {
    releaseTag: 'cua-driver-rs-v0.28.0',
    filename: 'trycua-cua-driver-win32-x64-msvc-0.28.0.tgz',
    bytes: 9_203_498,
    sha256: 'b05d12dce2c2afde83376136c42c19dc2816a138d597998c7802485681be8dbd',
    target: 'win32-x64-npm-sdk',
    license: 'MIT AND MPL-2.0',
  },
}

/** 15 MB binary size budget threshold in bytes (decimal 15,000,000 and binary 15 MiB). */
export const INSTALLER_DELTA_BUDGET_DECIMAL_BYTES = 15_000_000

/** 15 MiB binary size budget threshold in bytes. */
export const INSTALLER_DELTA_BUDGET_MIB_BYTES = 15 * 1024 * 1024

/** DeepSeek function-name character limit enforced across model requests. */
export const DEEPSEEK_MAX_TOOL_NAME_LENGTH = 64

/** Static PE header, import table, and Authenticode summary for a Windows binary. */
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
  /** Whether a non-empty Authenticode Security Directory table is present. */
  readonly hasAuthenticodeTable: boolean
  /** Security Directory byte length (0 when unsigned). */
  readonly authenticodeTableBytes: number
}

interface PeSection {
  readonly virtualAddress: number
  readonly span: number
  readonly rawOffset: number
}

/**
 * Parse PE32/PE32+ headers, DLL imports, and Authenticode certificate table presence.
 * Runs purely on bytes so macOS and Linux hosts can verify Windows artifacts statically.
 * @param bytes - complete PE binary bytes.
 * @returns machine, subsystem, imported DLL names, and Authenticode table metadata.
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
 * Scan staged file names and optional text contents for disallowed perception, AGPL/GPL,
 * and Candidate-B MPL-2.0 Node runtime artifacts.
 * @param entries - file names or relative paths inside a staged tree.
 * @param options - whether Candidate-A MIT-only mode forbids `cua_driver_node_runtime.node`, plus optional text bodies.
 * @returns deterministic list of violations; empty means the staged set is clean.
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

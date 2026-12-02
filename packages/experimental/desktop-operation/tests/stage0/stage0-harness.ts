/**
 * Repeatable Stage 0 qualification harness comparing pinned `agent-desktop 1.2.0`
 * and standalone `cua-driver 0.28.0` via real out-of-process stdio MCP.
 *
 * Exercises only benign dedicated fixture windows built from `benign-fixture.swift`.
 * Never touches personal apps, user profiles, OS TCC grants, or live IM.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/tests/stage0/stage0-harness
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { apply as applyMcp, type Config as McpConfig } from '@deepseek-ai/dsh-mcp-client'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecution } from '@deepseek-ai/dsh-tools'
import { acquireDesktopLease, DesktopLeaseBusyError, SHARED_DESKTOP_LEASE_HELD } from '../../src/lease.ts'
import {
  evaluateInstallerSizeBudget,
  inspectPeBinary,
  parsePsProcessTable,
  scanDisallowedLicenseArtifacts,
  summarizeCatalogMetrics,
  summarizeLatencySamples,
  validatePermissionProbeObservation,
  verifyPinnedBinaryBytes,
  type CatalogMetrics,
  type DisallowedArtifactFinding,
  type LatencySummary,
  type PeBinarySummary,
  type ProcessTableEntry,
  type SizeBudgetDecision,
  type ValidatedPermissionProbe,
  type VerifiedPinnedBinary,
} from './artifact-inspector.ts'

const execFileAsync = promisify(execFile)

const SUPERVISOR_SCRIPT = fileURLToPath(new URL('../../src/supervisor.ts', import.meta.url))
const FIXTURE_SWIFT = fileURLToPath(new URL('./benign-fixture.swift', import.meta.url))

/** Inputs locating already-staged local Stage 0 binaries (no implicit `/tmp` fallback). */
export interface Stage0QualificationOptions {
  /** Directory containing pinned `agent-desktop` and `agent-desktop-macos-helper`. */
  readonly agentDesktopDir: string
  /** Path to pinned standalone `cua-driver` macOS binary. */
  readonly cuaDriverBin: string
  /** Optional directory containing extracted `cua-driver-rs-0.28.0-windows-x86_64-binary.zip` files. */
  readonly cuaWin64Dir?: string
  /** Number of cold-start samples per launch mode (default 5). */
  readonly coldStartRuns?: number
  /** Skip macOS GUI fixture checks when running headless inspection only. */
  readonly skipGuiFixtures?: boolean
}

/** Observed macOS binary metadata, thinning delta, and signing status. */
export interface MacBinaryAudit {
  /** Raw file byte length. */
  readonly rawBytes: number
  /** Gzip level-9 compressed byte length. */
  readonly gzipBytes: number
  /** Lowercase SHA-256 hex digest of the inspected file. */
  readonly sha256: string
  /** Matched pinned variant label verified before execution. */
  readonly pinnedVariant: string
  /** `lipo -info` summary line. */
  readonly architectures: string
  /** Code signing authority / ad-hoc status extracted from `codesign -dvvv`. */
  readonly codesignAuthority: string
  /** Whether `codesign --verify --deep --strict` exited 0. */
  readonly codesignVerifyOk: boolean
  /**
   * Standalone `arm64` thin binary measurements and UDZO DMG compression estimate
   * (standalone file estimate, not final signed Octopus DMG delta).
   */
  readonly arm64Thin?: {
    readonly rawBytes: number
    readonly sha256: string
    readonly gzipBytes: number
    readonly dmgUdzoBytes: number
    readonly codesignVerifyBeforeResignOk: boolean
    readonly adHocHardenedResignRunsVersionOk: boolean
    readonly budgetDecimal15Mb: SizeBudgetDecision
  }
}

/** Verified pinned binary matches bound to all supplied executables/helpers before execution. */
export interface VerifiedStage0Inputs {
  /** Verified `agent-desktop` executable match. */
  readonly agentDesktop: VerifiedPinnedBinary
  /** Verified `agent-desktop-macos-helper` executable match. */
  readonly agentDesktopHelper: VerifiedPinnedBinary
  /** Verified `cua-driver` macOS executable match (`darwin-universal` or valid thin slice). */
  readonly cuaDriverMacos: VerifiedPinnedBinary
  /** Verified optional Windows `cua-driver.exe` match. */
  readonly cuaDriverWin64?: VerifiedPinnedBinary
  /** Verified optional Windows `cua-driver-uia.exe` match when present in `cuaWin64Dir`. */
  readonly cuaDriverUiaWin64?: VerifiedPinnedBinary
}

/** Observed Windows binary static audit from macOS/Linux/Windows. */
export interface Win64ArtifactAudit {
  /** Directory file names found in the extracted Windows archive. */
  readonly entries: readonly string[]
  /** Static PE inspection of `cua-driver.exe` (metadata only; not Windows `WinVerifyTrust`). */
  readonly driverExe: PeBinarySummary & {
    readonly sha256: string
    readonly gzipBytes: number
    readonly budgetGzipDecimal15Mb: SizeBudgetDecision
  }
  /** Static PE inspection of sibling `cua-driver-uia.exe`, when present. */
  readonly uiaHelperExe?: PeBinarySummary & {
    readonly sha256: string
  }
  /** Screened disallowed-component findings across the full composite archive (not a full SBOM audit). */
  readonly compositeArchiveFindings: readonly DisallowedArtifactFinding[]
  /** Screened disallowed-component findings when staging only standalone `cua-driver.exe`. */
  readonly standaloneExeFindings: readonly DisallowedArtifactFinding[]
}

/** Observed leased permission probe outcome for Cua Driver MCP `--direct` using `prompt: false` only. */
export interface PermissionProbeResult extends ValidatedPermissionProbe {
  /** Whether closing the leased probe MCP session exited the driver and released the shared lock. */
  readonly leaseReleasedAfterProbe: boolean
}

/** Observed benign dedicated test window comparison for one driver. */
export interface BenignFixtureRunResult {
  /** Fixture identifier (`native-controls`, `native-editor`, or `webview-form`). */
  readonly fixture: 'native-controls' | 'native-editor' | 'webview-form'
  /** Snapshot latency in milliseconds (text-only AX path). */
  readonly snapshotMs: number
  /** Whether the target window and primary controls were discovered. */
  readonly discovered: boolean
  /** Ground-truth state oracle verified after background actions. */
  readonly actionsSucceeded: boolean
  /** Whether the dedicated foreground focus-holder stayed frontmost before and after actions. */
  readonly noFocusSteal: boolean
  /** Optional batch or `verify_state` check outcome. */
  readonly batchOrVerifyOk?: boolean
  /** Concise per-action detail map. */
  readonly details: Readonly<Record<string, unknown>>
}

/** DSH MCP bridge modality check result for text-only vs image-capable model routes. */
export interface ModalityRouteResult {
  /** Model label simulated (`DeepSeek-V4-Pro` or `DeepSeek-V4.1-Flash`). */
  readonly model: string
  /** Declared input modalities. */
  readonly inputModalities: readonly ('text' | 'image')[]
  /** Whether the tool call requested a screenshot. */
  readonly includeScreenshot: boolean
  /** Whether model-visible blocks contained an admitted durable `image` block. */
  readonly hasImageBlock: boolean
  /** Whether model-visible text blocks preserved the AX tree output. */
  readonly hasAxText: boolean
  /** Whether model-visible text included DSH's image-unavailable diagnostic. */
  readonly hasUnavailableDiagnostic: boolean
  /** Whether raw base64 PNG bytes leaked into model-visible content blocks. */
  readonly leakedBase64Png: boolean
}

/** Cross-backend POSIX lease and crash-isolation verification outcome. */
export interface CrossBackendLeaseResult {
  /** Exit code when `cua-driver` supervisor runs while `agent-desktop` holds `agent-desktop.lock`. */
  readonly cuaBlockedByAgentDesktopExitCode: number | null
  /** Stderr line emitted by the blocked supervisor. */
  readonly cuaBlockedStderr: string
  /** Exit code when `agent-desktop` supervisor runs while `cua-driver` holds `agent-desktop.lock`. */
  readonly agentDesktopBlockedByCuaExitCode: number | null
  /** Whether killing `supervisor.ts` with `SIGKILL` keeps `flock` held via fd 3 until `cua-driver` exits. */
  readonly cuaRetainsFd3AfterSupervisorSigkill: boolean
  /** Whether killing `cua-driver` with `SIGKILL` releases the lock without harming the host. */
  readonly releasedAfterCuaSigkill: boolean
}

/** Complete structured Stage 0 qualification evidence report. */
export interface Stage0QualificationReport {
  /** ISO-8601 timestamp when the run completed. */
  readonly generatedAt: string
  /** Host OS/arch metadata. */
  readonly host: {
    readonly platform: NodeJS.Platform
    readonly arch: string
    readonly nodeVersion: string
  }
  /** Verified pinned executable/helper digests enforced prior to execution. */
  readonly verifiedInputs: VerifiedStage0Inputs
  /** Static and thinning/signing audit of macOS binaries. */
  readonly macBinaries: {
    readonly agentDesktop: MacBinaryAudit
    readonly agentDesktopHelper: MacBinaryAudit
    readonly cuaDriver: MacBinaryAudit
  }
  /** Optional static PE audit of Windows x64 binaries. */
  readonly win64Artifacts?: Win64ArtifactAudit
  /** Real out-of-process MCP catalog and cold-start measurements. */
  readonly mcpComparison: {
    readonly agentDesktop: {
      readonly catalog: CatalogMetrics
      readonly directColdStart: LatencySummary
      readonly supervisedColdStart: LatencySummary
    }
    readonly cuaDriver: {
      readonly catalog: CatalogMetrics
      readonly directColdStart: LatencySummary
      readonly supervisedColdStart: LatencySummary
      readonly permissions: PermissionProbeResult
    }
  }
  /** Real benign dedicated test window results (omitted if `skipGuiFixtures` is true). */
  readonly benignFixtures?: {
    readonly agentDesktop: readonly BenignFixtureRunResult[]
    readonly cuaDriver: readonly BenignFixtureRunResult[]
  }
  /** DSH MCP bridge modality verification for text-only vs image-capable routes. */
  readonly modalityRoutes?: readonly ModalityRouteResult[]
  /** Cross-backend POSIX flock exclusion and fd-3 kill-durability proof. */
  readonly crossBackendLease: CrossBackendLeaseResult
}

interface JsonObject {
  readonly [key: string]: unknown
}

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function execCapture(command: string, args: readonly string[]): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], { encoding: 'utf8' })
    return { code: 0, output: `${stdout}${stderr}`.trim() }
  } catch (error: unknown) {
    const record = asObject(error)
    const stdout = asString(record?.stdout) ?? ''
    const stderr = asString(record?.stderr) ?? ''
    const code = asNumber(record?.code) ?? 1
    return { code, output: `${stdout}${stderr}`.trim() }
  }
}

interface VerifiedStage0InputBuffers {
  readonly verified: VerifiedStage0Inputs
  readonly adBinBytes: Uint8Array
  readonly adHelperBytes: Uint8Array
  readonly cuaDriverBytes: Uint8Array
  readonly win64?: {
    readonly entries: readonly string[]
    readonly driverExeBytes: Uint8Array
    readonly uiaHelperBytes?: Uint8Array
  }
}

async function verifyStage0InputFilesInternal(
  options: Pick<Stage0QualificationOptions, 'agentDesktopDir' | 'cuaDriverBin' | 'cuaWin64Dir'>,
  allowedMacVariants: readonly string[] = ['darwin-universal', 'darwin-arm64-thin'],
): Promise<VerifiedStage0InputBuffers> {
  const adBinPath = join(options.agentDesktopDir, 'agent-desktop')
  const adHelperPath = join(options.agentDesktopDir, 'agent-desktop-macos-helper')
  const [adBinBytes, adHelperBytes, cuaDriverBytes] = await Promise.all([
    readFile(adBinPath),
    readFile(adHelperPath),
    readFile(options.cuaDriverBin),
  ])

  const agentDesktop = verifyPinnedBinaryBytes('agentDesktop', adBinBytes, { label: adBinPath })
  const agentDesktopHelper = verifyPinnedBinaryBytes('agentDesktopHelper', adHelperBytes, { label: adHelperPath })
  const cuaDriverMacos = verifyPinnedBinaryBytes('cuaDriverMacos', cuaDriverBytes, {
    label: options.cuaDriverBin,
    allowedVariants: allowedMacVariants,
  })

  let cuaDriverWin64: VerifiedPinnedBinary | undefined
  let cuaDriverUiaWin64: VerifiedPinnedBinary | undefined
  let win64: VerifiedStage0InputBuffers['win64']
  if (options.cuaWin64Dir !== undefined) {
    const entries = (await readdir(options.cuaWin64Dir)).sort()
    const exePath = join(options.cuaWin64Dir, 'cua-driver.exe')
    const driverExeBytes = await readFile(exePath)
    cuaDriverWin64 = verifyPinnedBinaryBytes('cuaDriverWin64', driverExeBytes, { label: exePath })
    let uiaHelperBytes: Uint8Array | undefined
    if (entries.includes('cua-driver-uia.exe')) {
      const uiaPath = join(options.cuaWin64Dir, 'cua-driver-uia.exe')
      uiaHelperBytes = await readFile(uiaPath)
      cuaDriverUiaWin64 = verifyPinnedBinaryBytes('cuaDriverUiaWin64', uiaHelperBytes, { label: uiaPath })
    }
    win64 = {
      entries,
      driverExeBytes,
      ...(uiaHelperBytes === undefined ? {} : { uiaHelperBytes }),
    }
  }

  return {
    verified: {
      agentDesktop,
      agentDesktopHelper,
      cuaDriverMacos,
      ...(cuaDriverWin64 === undefined ? {} : { cuaDriverWin64 }),
      ...(cuaDriverUiaWin64 === undefined ? {} : { cuaDriverUiaWin64 }),
    },
    adBinBytes,
    adHelperBytes,
    cuaDriverBytes,
    ...(win64 === undefined ? {} : { win64 }),
  }
}

/**
 * Enforce pinned SHA-256 and byte-length digests on all supplied Stage 0 binaries before any execution.
 * Rejects tampered, mismatched, or wrong-architecture binaries across macOS and optional Windows inputs.
 * @param options - explicit local binary paths (`agentDesktopDir`, `cuaDriverBin`, optional `cuaWin64Dir`).
 * @param allowedMacVariants - permitted `cua-driver` macOS variants (defaults to `darwin-universal` and `darwin-arm64-thin`).
 * @returns verified pinned binary bindings for every supplied file.
 * @throws {Error} when any executable or helper fails pinned digest or byte-length verification.
 */
export async function verifyStage0InputFiles(
  options: Pick<Stage0QualificationOptions, 'agentDesktopDir' | 'cuaDriverBin' | 'cuaWin64Dir'>,
  allowedMacVariants: readonly string[] = ['darwin-universal', 'darwin-arm64-thin'],
): Promise<VerifiedStage0Inputs> {
  const checked = await verifyStage0InputFilesInternal(options, allowedMacVariants)
  return checked.verified
}

async function auditMacBinary(
  binaryPath: string,
  raw: Uint8Array,
  verified: VerifiedPinnedBinary,
  inspectArm64ThinBudget: boolean,
): Promise<MacBinaryAudit> {
  const gzipped = gzipSync(raw, { level: 9 })
  const lipo = await execCapture('lipo', ['-info', binaryPath])
  const detail = await execCapture('codesign', ['-dvvv', binaryPath])
  const verify = await execCapture('codesign', ['--verify', '--deep', '--strict', binaryPath])
  const authorityLine = detail.output
    .split('\n')
    .find(line => line.startsWith('Authority=') || line.startsWith('Signature='))
    ?? 'unknown'

  let arm64Thin: MacBinaryAudit['arm64Thin']
  const isUniversal = verified.variant.variant === 'darwin-universal'
  const isPreThinnedArm64 = verified.variant.variant === 'darwin-arm64-thin'
  if (inspectArm64ThinBudget && (isUniversal || isPreThinnedArm64)) {
    const tempDir = await mkdtemp(join(tmpdir(), 'stage0-thin-'))
    try {
      const stageDir = join(tempDir, 'stage')
      await mkdir(stageDir)
      const thinnedPath = join(stageDir, 'cua-driver')
      if (isUniversal) {
        await execFileAsync('lipo', ['-thin', 'arm64', binaryPath, '-output', thinnedPath])
      } else {
        await copyFile(binaryPath, thinnedPath)
      }
      await chmod(thinnedPath, 0o755)
      const thinnedBytes = await readFile(thinnedPath)
      const verifiedThin = verifyPinnedBinaryBytes('cuaDriverMacos', thinnedBytes, {
        label: thinnedPath,
        allowedVariants: ['darwin-arm64-thin'],
      })
      const verifyBefore = await execCapture('codesign', ['--verify', '--deep', '--strict', thinnedPath])
      const dmgPath = join(tempDir, 'arm64-udzo.dmg')
      await execFileAsync('hdiutil', ['create', '-quiet', '-format', 'UDZO', '-srcfolder', stageDir, dmgPath])
      const dmgStat = await stat(dmgPath)
      const resign = await execCapture('codesign', ['--force', '--sign', '-', '--options', 'runtime', thinnedPath])
      const version = resign.code === 0 ? await execCapture(thinnedPath, ['--version']) : { code: 1, output: '' }
      arm64Thin = {
        rawBytes: thinnedBytes.byteLength,
        sha256: verifiedThin.actualSha256,
        gzipBytes: gzipSync(thinnedBytes, { level: 9 }).byteLength,
        dmgUdzoBytes: dmgStat.size,
        codesignVerifyBeforeResignOk: verifyBefore.code === 0,
        adHocHardenedResignRunsVersionOk: version.code === 0 && version.output.includes('0.28.0'),
        budgetDecimal15Mb: evaluateInstallerSizeBudget(dmgStat.size),
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }

  return {
    rawBytes: raw.byteLength,
    gzipBytes: gzipped.byteLength,
    sha256: verified.actualSha256,
    pinnedVariant: verified.variant.variant,
    architectures: lipo.output,
    codesignAuthority: authorityLine,
    codesignVerifyOk: verify.code === 0,
    ...(arm64Thin === undefined ? {} : { arm64Thin }),
  }
}

function auditWin64Buffers(
  win64: NonNullable<VerifiedStage0InputBuffers['win64']>,
  verifiedExe: VerifiedPinnedBinary,
  verifiedUia?: VerifiedPinnedBinary,
): Win64ArtifactAudit {
  const exePe = inspectPeBinary(win64.driverExeBytes)
  const exeGzip = gzipSync(win64.driverExeBytes, { level: 9 }).byteLength
  const uiaHelperExe = win64.uiaHelperBytes === undefined || verifiedUia === undefined
    ? undefined
    : { ...inspectPeBinary(win64.uiaHelperBytes), sha256: verifiedUia.actualSha256 }

  return {
    entries: win64.entries,
    driverExe: {
      ...exePe,
      sha256: verifiedExe.actualSha256,
      gzipBytes: exeGzip,
      budgetGzipDecimal15Mb: evaluateInstallerSizeBudget(exeGzip),
    },
    ...(uiaHelperExe === undefined ? {} : { uiaHelperExe }),
    compositeArchiveFindings: scanDisallowedLicenseArtifacts(win64.entries),
    standaloneExeFindings: scanDisallowedLicenseArtifacts(['cua-driver.exe']),
  }
}

function isolatedCuaEnv(root: string): Record<string, string> {
  return {
    CUA_DRIVER_RS_HOME: join(root, 'cua-home'),
    CUA_DRIVER_TELEMETRY_HOME: join(root, 'cua-telemetry'),
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    CUA_TELEMETRY_ENABLED: '0',
    CUA_DRIVER_RS_UPDATE_CHECK: '0',
  }
}

async function readOsProcessTable(): Promise<ProcessTableEntry[]> {
  const result = await execCapture('ps', ['-axww', '-o', 'pid=,ppid=,command='])
  if (result.code !== 0) {
    throw new Error(`stage0: ps process-table observation failed (code ${String(result.code)}): ${result.output}`)
  }
  return parsePsProcessTable(result.output)
}

async function childPidsOf(parentPid: number): Promise<number[]> {
  const rows = await readOsProcessTable()
  return rows
    .filter(row => row.ppid === parentPid)
    .map(row => row.pid)
    .sort((a, b) => a - b)
}

async function measureMcpStartups(input: {
  readonly serverName: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly runs: number
  readonly lockPath?: string
  readonly leasedPermissionProbe?: {
    readonly cuaDriverBin: string
    readonly workDir: string
  }
}): Promise<{
  readonly catalog: CatalogMetrics
  readonly latency: LatencySummary
  readonly permissions?: PermissionProbeResult
}> {
  if (input.leasedPermissionProbe !== undefined && input.lockPath === undefined) {
    throw new Error('stage0: permission probe must run through a leased supervisor with an explicit lockPath')
  }
  const samples: number[] = []
  let catalog: CatalogMetrics | undefined
  let permissions: PermissionProbeResult | undefined

  for (let run = 0; run < input.runs; run += 1) {
    const ctx = new Context()
    let validatedProbe: ValidatedPermissionProbe | undefined
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      const cfg: McpConfig = {
        transport: 'stdio',
        serverName: input.serverName,
        command: input.command,
        args: [...input.args],
        env: { ...input.env },
        cwd: '',
        toolCallTimeoutMs: 30_000,
        failOnStartupError: true,
        reconnect: { enabled: false },
      }
      const start = performance.now()
      await applyMcp(ctx, cfg)
      samples.push(performance.now() - start)

      if (run === 0) {
        const assembled = await ctx.systemPrompt.assemble()
        const section = assembled.sections.find(entry => entry.name === `mcp:${input.serverName}`)
        catalog = summarizeCatalogMetrics(
          ctx.tools.schemas().map(schema => ({
            name: schema.name,
            description: schema.description,
            parameters: schema.parameters,
          })),
          section?.text ?? '',
        )
        if (input.leasedPermissionProbe !== undefined && input.lockPath !== undefined) {
          validatedProbe = await runLeasedCuaPermissionProbe(ctx, {
            lockPath: input.lockPath,
            cuaDriverBin: input.leasedPermissionProbe.cuaDriverBin,
            workDir: input.leasedPermissionProbe.workDir,
          })
        }
      }
    } finally {
      await ctx.fiber.dispose()
    }
    if (validatedProbe !== undefined && input.lockPath !== undefined) {
      await waitUntilPidExits(validatedProbe.driverPid)
      const lease = await acquireDesktopLease(input.lockPath)
      await lease.release()
      permissions = {
        ...validatedProbe,
        leaseReleasedAfterProbe: true,
      }
    } else if (input.lockPath !== undefined) {
      const lease = await acquireDesktopLease(input.lockPath)
      await lease.release()
    }
  }

  if (catalog === undefined) throw new Error(`stage0: ${input.serverName} catalog discovery did not execute`)
  return {
    catalog,
    latency: summarizeLatencySamples(samples),
    ...(permissions === undefined ? {} : { permissions }),
  }
}

async function runLeasedCuaPermissionProbe(
  ctx: Context,
  options: {
    readonly lockPath: string
    readonly cuaDriverBin: string
    readonly workDir: string
  },
): Promise<ValidatedPermissionProbe> {
  const resolvedBin = await realpath(options.cuaDriverBin)
  const cuaDriverPaths = resolvedBin === options.cuaDriverBin
    ? [options.cuaDriverBin]
    : [options.cuaDriverBin, resolvedBin]

  const frontmostPidBefore = await readFrontmostPid()
  const start = performance.now()
  const result = await ctx.tools.execute({
    name: 'mcp__cua-driver__check_permissions',
    arguments: { prompt: false },
    callId: ToolCallId('stage0-check-permissions-prompt-false'),
    signal: AbortSignal.timeout(10_000),
  })
  const elapsedMs = Math.round((performance.now() - start) * 10) / 10

  const processTableDuringProbe = await readOsProcessTable()

  let probeHoldsLease = false
  try {
    const unexpected = await acquireDesktopLease(options.lockPath)
    await unexpected.release()
    probeHoldsLease = false
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) {
      probeHoldsLease = true
    } else {
      throw error
    }
  }

  const contention = await runBlockedSupervisorWithObservation(
    options.lockPath,
    options.cuaDriverBin,
    ['mcp', '--direct'],
    {
      AGENT_DESKTOP_HOME: join(options.workDir, 'perm-contention-home'),
      ...isolatedCuaEnv(join(options.workDir, 'perm-contention')),
    },
  )

  const frontmostPidAfter = await readFrontmostPid()

  const structured = asObject(asObject(result.value)?.structuredContent)
  const source = asObject(structured?.source)
  return validatePermissionProbeObservation({
    elapsedMs,
    isError: result.isError,
    accessibility: asBoolean(structured?.accessibility),
    screenRecording: asBoolean(structured?.screen_recording),
    attribution: asString(source?.attribution),
    directRuntime: asBoolean(source?.direct_runtime),
    driverPid: asNumber(source?.pid),
    lockPath: options.lockPath,
    cuaDriverPaths,
    processTableDuringProbe,
    frontmostPidBefore,
    frontmostPidAfter,
    probeHoldsLease,
    contendingSupervisorPid: contention.pid,
    contentionExitCode: contention.code,
    contentionStderr: contention.stderr,
    processTableDuringContention: contention.observedProcessRows,
  })
}

async function compileBenignFixture(buildDir: string): Promise<string> {
  const output = join(buildDir, 'octopus-stage0-fixture')
  await execFileAsync('swiftc', ['-O', '-framework', 'Cocoa', '-framework', 'WebKit', FIXTURE_SWIFT, '-o', output])
  await chmod(output, 0o755)
  return output
}

async function createFixtureAppBundle(
  root: string,
  compiledBin: string,
  appName: string,
  bundleId: string,
): Promise<string> {
  const macosDir = join(root, `${appName}.app`, 'Contents', 'MacOS')
  await mkdir(macosDir, { recursive: true })
  const executable = join(macosDir, appName)
  await copyFile(compiledBin, executable)
  await chmod(executable, 0o755)
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>CFBundleExecutable</key><string>${appName}</string>`,
    `  <key>CFBundleIdentifier</key><string>${bundleId}</string>`,
    `  <key>CFBundleName</key><string>${appName}</string>`,
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '  <key>CFBundleVersion</key><string>1.0</string>',
    '</dict></plist>',
    '',
  ].join('\n')
  await writeFile(join(root, `${appName}.app`, 'Contents', 'Info.plist'), plist)
  return executable
}

async function launchFixture(
  executable: string,
  mode: string,
  stateFile: string,
  activate: boolean,
): Promise<{ readonly proc: ChildProcess; readonly pid: number }> {
  const args = ['--mode', mode, '--state-file', stateFile, ...(activate ? ['--activate'] : [])]
  const proc = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const pid = await new Promise<number>((resolve, reject) => {
    let stdout = ''
    const timer = setTimeout(() => { reject(new Error(`stage0: fixture ${mode} ready timeout`)) }, 10_000)
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      const match = /READY (\d+)/.exec(stdout)
      if (match !== null) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`stage0: fixture ${mode} exited early (${String(code)})`))
    })
  })
  await sleep(600)
  return { proc, pid }
}

async function stopProcess(proc: ChildProcess | undefined): Promise<void> {
  if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) return
  proc.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch (error: unknown) { if (!isEsrch(error)) throw error }
      resolve()
    }, 2_000)
    proc.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isEsrch(error: unknown): boolean {
  return asString(asObject(error)?.code) === 'ESRCH'
}

async function readFrontmostPid(): Promise<number | null> {
  const result = await execCapture('osascript', [
    '-e',
    'tell application "System Events" to get unix id of first application process whose frontmost is true',
  ])
  if (result.code !== 0) return null
  const pid = Number(result.output)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

async function callMcpTool(
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
  agent?: ToolExecution['agent'],
): Promise<{
  readonly elapsedMs: number
  readonly result: Awaited<ReturnType<Context['tools']['execute']>>
}> {
  const start = performance.now()
  const result = await ctx.tools.execute({
    name,
    arguments: args,
    callId: ToolCallId(`stage0-${basename(name)}-${Math.random().toString(36).slice(2, 8)}`),
    signal: AbortSignal.timeout(20_000),
    ...(agent === undefined ? {} : { agent }),
  })
  return { elapsedMs: Math.round((performance.now() - start) * 10) / 10, result }
}

function parseAgentDesktopEnvelope(content: readonly { readonly type: string; readonly text?: string }[]): JsonObject {
  const text = content
    .map(block => block.type === 'text' ? (block.text ?? '') : '')
    .join('\n')
    .trim()
  const trimmed = text.startsWith('Error: ') ? text.slice('Error: '.length) : text
  try {
    return asObject(JSON.parse(trimmed)) ?? { ok: false, raw: text }
  } catch (error: unknown) {
    // Non-JSON tool refusal text is surfaced verbatim in the diagnostic envelope.
    return { ok: false, raw: text, parseError: error instanceof Error ? error.message : String(error) }
  }
}

function collectAgentDesktopNodes(root: unknown, out: JsonObject[] = []): JsonObject[] {
  const node = asObject(root)
  if (node === undefined) return out
  out.push(node)
  for (const child of asArray(node.children)) collectAgentDesktopNodes(child, out)
  return out
}

interface CuaElementNode {
  readonly element_token: string
  readonly role: string
  readonly label: string | undefined
  readonly title: string | undefined
  readonly description: string | undefined
  readonly identifier: string | undefined
}

function parseCuaElements(structured: JsonObject | undefined): CuaElementNode[] {
  const out: CuaElementNode[] = []
  for (const entry of asArray(structured?.elements)) {
    const obj = asObject(entry)
    const token = asString(obj?.element_token)
    const role = asString(obj?.role)
    if (token !== undefined && role !== undefined) {
      out.push({
        element_token: token,
        role,
        label: asString(obj?.label),
        title: asString(obj?.title),
        description: asString(obj?.description),
        identifier: asString(obj?.identifier),
      })
    }
  }
  return out
}

function elementMatches(element: CuaElementNode, needle: string): boolean {
  return [element.label, element.title, element.description, element.identifier]
    .some(value => value !== undefined && value.includes(needle))
}

async function runBenignFixturesAndModalities(
  workDir: string,
  options: Stage0QualificationOptions,
): Promise<{
  readonly agentDesktop: BenignFixtureRunResult[]
  readonly cuaDriver: BenignFixtureRunResult[]
  readonly modalityRoutes: ModalityRouteResult[]
}> {
  const compiledBin = await compileBenignFixture(workDir)
  const holderExe = await createFixtureAppBundle(workDir, compiledBin, 'OctopusStage0FocusHolder', 'dev.octopus.stage0.holder')
  const controlsExe = await createFixtureAppBundle(workDir, compiledBin, 'OctopusStage0Controls', 'dev.octopus.stage0.controls')
  const editorExe = await createFixtureAppBundle(workDir, compiledBin, 'OctopusStage0Editor', 'dev.octopus.stage0.editor')
  const webExe = await createFixtureAppBundle(workDir, compiledBin, 'OctopusStage0WebView', 'dev.octopus.stage0.webview')

  const fixtures = [
    { fixture: 'native-controls', appName: 'OctopusStage0Controls', title: 'Octopus Stage0 Controls', exe: controlsExe },
    { fixture: 'native-editor', appName: 'OctopusStage0Editor', title: 'Octopus Stage0 Editor', exe: editorExe },
    { fixture: 'webview-form', appName: 'OctopusStage0WebView', title: 'Octopus Stage0 WebView', exe: webExe },
  ] as const

  const cuaResults: BenignFixtureRunResult[] = []
  const modalityRoutes: ModalityRouteResult[] = []
  {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await applyMcp(ctx, {
        transport: 'stdio',
        serverName: 'cua-driver',
        command: options.cuaDriverBin,
        args: ['mcp', '--direct'],
        env: isolatedCuaEnv(workDir),
        cwd: '',
        toolCallTimeoutMs: 30_000,
        failOnStartupError: true,
        reconnect: { enabled: false },
      })

      for (const spec of fixtures) {
        const stateFile = join(workDir, `cua-${spec.fixture}.json`)
        const holderFile = join(workDir, `cua-holder-${spec.fixture}.json`)
        const target = await launchFixture(spec.exe, spec.fixture, stateFile, true)
        const holder = await launchFixture(holderExe, 'focus-holder', holderFile, true)
        try {
          const frontBefore = await readFrontmostPid()
          const lw = await callMcpTool(ctx, 'mcp__cua-driver__list_windows', { pid: target.pid, on_screen_only: true })
          const windows = asArray(asObject(asObject(lw.result.value)?.structuredContent)?.windows)
            .map(asObject)
            .filter((row): row is JsonObject => row !== undefined)
          const win = windows.find(row => asString(row.title) === spec.title)
            ?? windows.find(row => asBoolean(row.is_on_screen) === true)
          const windowId = asNumber(win?.window_id)
          if (windowId === undefined) {
            cuaResults.push({
              fixture: spec.fixture,
              snapshotMs: lw.elapsedMs,
              discovered: false,
              actionsSucceeded: false,
              noFocusSteal: frontBefore === holder.pid,
              details: { error: 'window not found in list_windows' },
            })
            continue
          }

          let snapshotMs = 0
          let elements: CuaElementNode[] = []
          const maxAttempts = spec.fixture === 'webview-form' ? 8 : 1
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const ws = await callMcpTool(ctx, 'mcp__cua-driver__get_window_state', {
              pid: target.pid,
              window_id: windowId,
              include_screenshot: false,
            })
            snapshotMs = ws.elapsedMs
            elements = parseCuaElements(asObject(asObject(ws.result.value)?.structuredContent))
            if (spec.fixture !== 'webview-form' || elements.some(item => item.role === 'AXWebArea')) break
            await sleep(200)
          }

          const details: Record<string, unknown> = { windowId, elementCount: elements.length }
          let actionsSucceeded = false
          let batchOrVerifyOk: boolean | undefined

          if (spec.fixture === 'native-controls') {
            const incBtn = elements.find(item => item.role === 'AXButton' && elementMatches(item, 'Increment Counter'))
            const chkBox = elements.find(item => item.role === 'AXCheckBox' && elementMatches(item, 'Enable Archive Mode'))
            const noteField = elements.find(item => item.role === 'AXTextField' && elementMatches(item, 'Fixture Note'))
            const applyBtn = elements.find(item => item.role === 'AXButton' && elementMatches(item, 'Apply Note'))
            if (incBtn) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: incBtn.element_token, delivery_mode: 'background' })
            if (chkBox) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: chkBox.element_token, delivery_mode: 'background' })
            if (noteField) await callMcpTool(ctx, 'mcp__cua-driver__set_value', { pid: target.pid, element_token: noteField.element_token, value: 'Stage0-Cua' })
            if (applyBtn) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: applyBtn.element_token, delivery_mode: 'background' })
            const verify = await callMcpTool(ctx, 'mcp__cua-driver__verify_state', {
              pid: target.pid,
              window_id: windowId,
              include_screenshot: false,
              stable_samples: 1,
              timeout_ms: 2_000,
              expect: [{ element: { selector: { role: 'AXTextField', label_contains: 'Fixture Note' }, value_equals: 'Stage0-Cua' } }],
            })
            const verifyStatus = asString(asObject(asObject(verify.result.value)?.structuredContent)?.status)
            batchOrVerifyOk = !verify.result.isError && verifyStatus === 'satisfied'
            details.verifyStateStatus = verifyStatus
            await sleep(200)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asNumber(oracle?.counter) === 1
              && asBoolean(oracle?.archiveOn) === true
              && asString(oracle?.appliedNote) === 'Stage0-Cua'

            // Exercise text-only vs image-capable DSH MCP bridge routes on this benign window.
            modalityRoutes.push(
              await runSingleModalityCheck(workDir, options.cuaDriverBin, target.pid, windowId, 'DeepSeek-V4-Pro', ['text'], false),
              await runSingleModalityCheck(workDir, options.cuaDriverBin, target.pid, windowId, 'DeepSeek-V4-Pro', ['text'], true),
              await runSingleModalityCheck(workDir, options.cuaDriverBin, target.pid, windowId, 'DeepSeek-V4.1-Flash', ['text', 'image'], true),
            )
          } else if (spec.fixture === 'native-editor') {
            const textArea = elements.find(item => item.role === 'AXTextArea')
            const countBtn = elements.find(item => item.role === 'AXButton' && elementMatches(item, 'Count Words'))
            if (textArea) await callMcpTool(ctx, 'mcp__cua-driver__set_value', { pid: target.pid, element_token: textArea.element_token, value: 'Background editor update works' })
            if (countBtn) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: countBtn.element_token, delivery_mode: 'background' })
            await sleep(200)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asString(oracle?.body) === 'Background editor update works' && asNumber(oracle?.words) === 4
          } else {
            const webNote = elements.find(item => item.role === 'AXTextField' && elementMatches(item, 'Web Note'))
            const webCheck = elements.find(item => item.role === 'AXCheckBox' && elementMatches(item, 'Approve Web Flag'))
            const webBtn = elements.find(item => item.role === 'AXButton' && elementMatches(item, 'Submit Web Form'))
            if (webNote) await callMcpTool(ctx, 'mcp__cua-driver__type_text', { pid: target.pid, element_token: webNote.element_token, text: 'WebCua', delivery_mode: 'background' })
            if (webCheck) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: webCheck.element_token, delivery_mode: 'background' })
            if (webBtn) await callMcpTool(ctx, 'mcp__cua-driver__click', { pid: target.pid, element_token: webBtn.element_token, delivery_mode: 'background' })
            await sleep(250)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asNumber(oracle?.count) === 1
              && asBoolean(oracle?.flag) === true
              && asString(oracle?.note) === 'WebCua'
          }

          const frontAfter = await readFrontmostPid()
          cuaResults.push({
            fixture: spec.fixture,
            snapshotMs,
            discovered: elements.length > 0,
            actionsSucceeded,
            noFocusSteal: frontBefore === holder.pid && frontAfter === holder.pid,
            ...(batchOrVerifyOk === undefined ? {} : { batchOrVerifyOk }),
            details,
          })
        } finally {
          await stopProcess(holder.proc)
          await stopProcess(target.proc)
        }
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  const adResults: BenignFixtureRunResult[] = []
  {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await applyMcp(ctx, {
        transport: 'stdio',
        serverName: 'agent-desktop',
        command: join(options.agentDesktopDir, 'agent-desktop'),
        args: ['mcp'],
        env: {
          AGENT_DESKTOP_HOME: join(workDir, 'ad-fixtures-home'),
          AGENT_DESKTOP_MACOS_HELPER_PATH: join(options.agentDesktopDir, 'agent-desktop-macos-helper'),
        },
        cwd: '',
        toolCallTimeoutMs: 30_000,
        failOnStartupError: true,
        reconnect: { enabled: false },
      })

      for (const spec of fixtures) {
        const stateFile = join(workDir, `ad-${spec.fixture}.json`)
        const holderFile = join(workDir, `ad-holder-${spec.fixture}.json`)
        const target = await launchFixture(spec.exe, spec.fixture, stateFile, true)
        const holder = await launchFixture(holderExe, 'focus-holder', holderFile, true)
        try {
          const frontBefore = await readFrontmostPid()
          const snap = await callMcpTool(ctx, 'mcp__agent-desktop__desktop_snapshot', { app: spec.appName })
          const envelope = parseAgentDesktopEnvelope(snap.result.content)
          const nodes = collectAgentDesktopNodes(asObject(envelope.data)?.tree)
          const details: Record<string, unknown> = { nodeCount: nodes.length }
          let actionsSucceeded = false
          let batchOrVerifyOk: boolean | undefined

          if (spec.fixture === 'native-controls') {
            const incBtn = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Increment Counter')
            const chkBox = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Enable Archive Mode')
            const noteField = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Fixture Note')
            const applyBtn = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Apply Note')
            if (incBtn) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_click', { ref_id: asString(incBtn.ref_id) })
            if (chkBox) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_toggle', { ref_id: asString(chkBox.ref_id) })
            if (noteField) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_set_value', { ref_id: asString(noteField.ref_id), value: 'Stage0-AD' })
            if (applyBtn) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_click', { ref_id: asString(applyBtn.ref_id) })
            if (incBtn) {
              const batch = await callMcpTool(ctx, 'mcp__agent-desktop__desktop_batch', {
                commands_json: JSON.stringify([
                  { command: 'click', args: { ref_id: asString(incBtn.ref_id) } },
                  { command: 'snapshot', args: { app: spec.appName } },
                ]),
                stop_on_error: true,
              })
              batchOrVerifyOk = asBoolean(parseAgentDesktopEnvelope(batch.result.content).ok) === true
            }
            await sleep(200)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asNumber(oracle?.counter) === 2
              && asBoolean(oracle?.archiveOn) === true
              && asString(oracle?.appliedNote) === 'Stage0-AD'
          } else if (spec.fixture === 'native-editor') {
            const textArea = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Document Editor')
            const countBtn = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Count Words')
            if (textArea) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_set_value', { ref_id: asString(textArea.ref_id), value: 'Background editor update works' })
            if (countBtn) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_click', { ref_id: asString(countBtn.ref_id) })
            await sleep(200)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asString(oracle?.body) === 'Background editor update works' && asNumber(oracle?.words) === 4
          } else {
            const webNote = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Web Note')
            const webCheck = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Approve Web Flag')
            const webBtn = nodes.find(node => asString(node.ref_id) !== undefined && asString(node.name) === 'Submit Web Form')
            if (webNote) {
              const typed = await callMcpTool(ctx, 'mcp__agent-desktop__desktop_type', { ref_id: asString(webNote.ref_id), text: 'WebAD' })
              details.typeOk = asBoolean(parseAgentDesktopEnvelope(typed.result.content).ok) === true
            }
            if (webCheck) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_click', { ref_id: asString(webCheck.ref_id) })
            if (webBtn) await callMcpTool(ctx, 'mcp__agent-desktop__desktop_click', { ref_id: asString(webBtn.ref_id) })
            await sleep(250)
            const oracle = asObject(JSON.parse(await readFile(stateFile, 'utf8')))
            details.oracle = oracle
            actionsSucceeded = asNumber(oracle?.count) === 1
              && asBoolean(oracle?.flag) === true
              && asString(oracle?.note) === 'WebAD'
          }

          const frontAfter = await readFrontmostPid()
          adResults.push({
            fixture: spec.fixture,
            snapshotMs: snap.elapsedMs,
            discovered: nodes.length > 0,
            actionsSucceeded,
            noFocusSteal: frontBefore === holder.pid && frontAfter === holder.pid,
            ...(batchOrVerifyOk === undefined ? {} : { batchOrVerifyOk }),
            details,
          })
        } finally {
          await stopProcess(holder.proc)
          await stopProcess(target.proc)
        }
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  return { agentDesktop: adResults, cuaDriver: cuaResults, modalityRoutes }
}

class Stage0ModalityAdapter extends LlmAdapter {
  private readonly modalities: readonly ('text' | 'image')[]

  constructor(modalities: readonly ('text' | 'image')[]) {
    super()
    this.modalities = modalities
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: [...this.modalities],
    })
  }

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class InMemoryAttachmentStub extends Service {
  constructor(ctx: Context) {
    super(ctx, 'attachments')
  }

  async saveImages(inputs: readonly { readonly data: Uint8Array; readonly mediaType: string }[]): Promise<Array<{
    readonly attachmentId: string
    readonly mediaType: string
    readonly bytes: number
    readonly width: number
    readonly height: number
  }>> {
    return inputs.map((input) => {
      const dims = readPngDimensions(input.data)
      return {
        attachmentId: `sha256:${sha256Buffer(input.data)}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: dims.width,
        height: dims.height,
      }
    })
  }
}

function readPngDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } {
  if (bytes.byteLength >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
  }
  return { width: 0, height: 0 }
}

async function runSingleModalityCheck(
  workDir: string,
  cuaDriverBin: string,
  pid: number,
  windowId: number,
  model: string,
  inputModalities: readonly ('text' | 'image')[],
  includeScreenshot: boolean,
): Promise<ModalityRouteResult> {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(InMemoryAttachmentStub)
    ctx.effect(() => ctx.llm.registerAdapter(['stage0'], new Stage0ModalityAdapter(inputModalities)))
    await applyMcp(ctx, {
      transport: 'stdio',
      serverName: 'cua-driver',
      command: cuaDriverBin,
      args: ['mcp', '--direct'],
      env: isolatedCuaEnv(join(workDir, `mod-${model}-${String(includeScreenshot)}`)),
      cwd: '',
      toolCallTimeoutMs: 30_000,
      failOnStartupError: true,
      reconnect: { enabled: false },
    })
    const agentStub = {
      options: { provider: 'stage0', model },
      session: { requestHeader: () => undefined },
    } as Pick<Agent, 'options' | 'session'> as Agent
    const { result } = await callMcpTool(
      ctx,
      'mcp__cua-driver__get_window_state',
      { pid, window_id: windowId, include_screenshot: includeScreenshot },
      agentStub,
    )
    const texts = result.content.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    const serializedBlocks = JSON.stringify(result.content)
    return {
      model,
      inputModalities,
      includeScreenshot,
      hasImageBlock: result.content.some(block => block.type === 'image'),
      hasAxText: texts.some(block => block.text.includes('Octopus Stage0 Controls')),
      hasUnavailableDiagnostic: texts.some(block => block.text.includes('[image unavailable:')),
      leakedBase64Png: serializedBlocks.includes('iVBORw0KGgo'),
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function waitForChildPid(parentPid: number): Promise<number> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const pids = await childPidsOf(parentPid)
    if (pids[0] !== undefined) return pids[0]
    await sleep(25)
  }
  throw new Error(`stage0: supervised child of pid ${String(parentPid)} did not appear`)
}

async function waitUntilPidExits(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error: unknown) {
      if (isEsrch(error)) return
      throw error
    }
    await sleep(25)
  }
  throw new Error(`stage0: pid ${String(pid)} did not exit`)
}

async function verifyCrossBackendPosixLease(
  workDir: string,
  options: Stage0QualificationOptions,
): Promise<CrossBackendLeaseResult> {
  const lockPath = join(workDir, 'agent-desktop.lock')
  const adBin = join(options.agentDesktopDir, 'agent-desktop')
  const adHelper = join(options.agentDesktopDir, 'agent-desktop-macos-helper')

  // 1. agent-desktop holds the shared lock -> cua-driver must refuse with exit 2.
  const supAd = spawn(process.execPath, [
    '--import', 'tsx/esm', SUPERVISOR_SCRIPT,
    '--lock', lockPath,
    '--binary', adBin,
    '--', 'mcp',
  ], {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...process.env, AGENT_DESKTOP_HOME: join(workDir, 'lease-ad'), AGENT_DESKTOP_MACOS_HELPER_PATH: adHelper },
  })
  let adChildPid: number | undefined
  let cuaBlocked: { code: number | null; stderr: string }
  try {
    if (supAd.pid === undefined) throw new Error('stage0: agent-desktop supervisor pid missing')
    adChildPid = await waitForChildPid(supAd.pid)
    cuaBlocked = await runBlockedSupervisor(lockPath, options.cuaDriverBin, ['mcp', '--direct'], {
      AGENT_DESKTOP_HOME: join(workDir, 'lease-cua-blocked'),
      ...isolatedCuaEnv(join(workDir, 'lease-cua-blocked')),
    })
  } finally {
    await stopProcess(supAd)
    if (adChildPid !== undefined) {
      try { process.kill(adChildPid, 'SIGKILL') } catch (error: unknown) { if (!isEsrch(error)) throw error }
      await waitUntilPidExits(adChildPid)
    }
  }

  // 2. cua-driver holds the shared lock -> agent-desktop refuses, and SIGKILL on supervisor retains fd 3.
  const supCua = spawn(process.execPath, [
    '--import', 'tsx/esm', SUPERVISOR_SCRIPT,
    '--lock', lockPath,
    '--binary', options.cuaDriverBin,
    '--', 'mcp', '--direct',
  ], {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: {
      ...process.env,
      AGENT_DESKTOP_HOME: join(workDir, 'lease-cua-holder'),
      ...isolatedCuaEnv(join(workDir, 'lease-cua-holder')),
    },
  })
  let cuaChildPid: number | undefined
  let adBlocked: { code: number | null; stderr: string }
  let fd3Retained = false
  let releasedAfterCuaSigkill = false
  try {
    if (supCua.pid === undefined) throw new Error('stage0: cua-driver supervisor pid missing')
    cuaChildPid = await waitForChildPid(supCua.pid)
    adBlocked = await runBlockedSupervisor(lockPath, adBin, ['mcp'], {
      AGENT_DESKTOP_HOME: join(workDir, 'lease-ad-blocked'),
      AGENT_DESKTOP_MACOS_HELPER_PATH: adHelper,
    })
    process.kill(supCua.pid, 'SIGKILL')
    await new Promise<void>((resolve) => { supCua.once('exit', () => { resolve() }) })
    try {
      const unexpected = await acquireDesktopLease(lockPath)
      await unexpected.release()
      fd3Retained = false
    } catch (error: unknown) {
      fd3Retained = error instanceof Error && error.message.includes(SHARED_DESKTOP_LEASE_HELD)
    }
    process.kill(cuaChildPid, 'SIGKILL')
    await waitUntilPidExits(cuaChildPid)
    cuaChildPid = undefined
    const reclaimed = await acquireDesktopLease(lockPath)
    await reclaimed.release()
    releasedAfterCuaSigkill = true
  } finally {
    await stopProcess(supCua)
    if (cuaChildPid !== undefined) {
      try { process.kill(cuaChildPid, 'SIGKILL') } catch (error: unknown) { if (!isEsrch(error)) throw error }
      await waitUntilPidExits(cuaChildPid)
    }
  }

  return {
    cuaBlockedByAgentDesktopExitCode: cuaBlocked.code,
    cuaBlockedStderr: cuaBlocked.stderr,
    agentDesktopBlockedByCuaExitCode: adBlocked.code,
    cuaRetainsFd3AfterSupervisorSigkill: fd3Retained,
    releasedAfterCuaSigkill,
  }
}

function runBlockedSupervisor(
  lockPath: string,
  binary: string,
  driverArgs: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx/esm', SUPERVISOR_SCRIPT,
      '--lock', lockPath,
      '--binary', binary,
      '--', ...driverArgs,
    ], {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: { ...process.env, ...env },
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.once('exit', (code) => { resolve({ code, stderr: stderr.trim() }) })
  })
}

async function runBlockedSupervisorWithObservation(
  lockPath: string,
  binary: string,
  driverArgs: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{
  readonly pid: number | undefined
  readonly code: number | null
  readonly stderr: string
  readonly observedProcessRows: readonly ProcessTableEntry[]
}> {
  const child = spawn(process.execPath, [
    '--import', 'tsx/esm', SUPERVISOR_SCRIPT,
    '--lock', lockPath,
    '--binary', binary,
    '--', ...driverArgs,
  ], {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...process.env, ...env },
  })
  let stderr = ''
  let exited = false
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.once('error', (error) => {
      exited = true
      reject(error)
    })
    child.once('exit', (code) => {
      exited = true
      resolve(code)
    })
  })

  const observed: ProcessTableEntry[] = []
  while (!exited) {
    observed.push(...(await readOsProcessTable()))
    if (!exited) await sleep(20)
  }
  const code = await exitPromise
  observed.push(...(await readOsProcessTable()))

  return {
    pid: child.pid,
    code,
    stderr: stderr.trim(),
    observedProcessRows: observed,
  }
}

/**
 * Execute the repeatable Stage 0 qualification suite on macOS Apple Silicon.
 * Verifies pinned executable and helper SHA-256 digests before executing any supplied binary.
 * @param options - explicit local binary paths and sample count.
 * @returns complete structured comparison evidence.
 * @throws {Error} when the host is not `darwin-arm64`, any binary fails pinned digest verification, or a required observation is missing.
 */
export async function runStage0Qualification(options: Stage0QualificationOptions): Promise<Stage0QualificationReport> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`stage0: real macOS qualification requires darwin-arm64 (got ${process.platform}-${process.arch})`)
  }
  const checked = await verifyStage0InputFilesInternal(options, ['darwin-universal', 'darwin-arm64-thin'])
  const runs = options.coldStartRuns ?? 5
  const workDir = await mkdtemp(join(tmpdir(), 'octopus-cua-stage0-'))
  try {
    const adBin = join(options.agentDesktopDir, 'agent-desktop')
    const adHelper = join(options.agentDesktopDir, 'agent-desktop-macos-helper')

    const [agentDesktopAudit, agentDesktopHelperAudit, cuaDriverAudit] = await Promise.all([
      auditMacBinary(adBin, checked.adBinBytes, checked.verified.agentDesktop, false),
      auditMacBinary(adHelper, checked.adHelperBytes, checked.verified.agentDesktopHelper, false),
      auditMacBinary(options.cuaDriverBin, checked.cuaDriverBytes, checked.verified.cuaDriverMacos, true),
    ])
    const win64Artifacts = checked.win64 === undefined || checked.verified.cuaDriverWin64 === undefined
      ? undefined
      : auditWin64Buffers(checked.win64, checked.verified.cuaDriverWin64, checked.verified.cuaDriverUiaWin64)

    const adEnv = {
      AGENT_DESKTOP_HOME: join(workDir, 'mcp-ad-home'),
      AGENT_DESKTOP_MACOS_HELPER_PATH: adHelper,
    }
    const cuaEnv = {
      AGENT_DESKTOP_HOME: join(workDir, 'mcp-cua-sup-home'),
      ...isolatedCuaEnv(join(workDir, 'mcp-cua')),
    }
    const lockAd = join(workDir, 'cold-ad.lock')
    const lockCua = join(workDir, 'cold-cua.lock')

    const adDirect = await measureMcpStartups({
      serverName: 'agent-desktop',
      command: adBin,
      args: ['mcp'],
      env: adEnv,
      runs,
    })
    const adSupervised = await measureMcpStartups({
      serverName: 'agent-desktop',
      command: process.execPath,
      args: ['--import', 'tsx/esm', SUPERVISOR_SCRIPT, '--lock', lockAd, '--binary', adBin, '--', 'mcp'],
      env: adEnv,
      runs,
      lockPath: lockAd,
    })
    const cuaDirect = await measureMcpStartups({
      serverName: 'cua-driver',
      command: options.cuaDriverBin,
      args: ['mcp', '--direct'],
      env: cuaEnv,
      runs,
    })
    const cuaSupervised = await measureMcpStartups({
      serverName: 'cua-driver',
      command: process.execPath,
      args: ['--import', 'tsx/esm', SUPERVISOR_SCRIPT, '--lock', lockCua, '--binary', options.cuaDriverBin, '--', 'mcp', '--direct'],
      env: cuaEnv,
      runs,
      lockPath: lockCua,
      leasedPermissionProbe: {
        cuaDriverBin: options.cuaDriverBin,
        workDir,
      },
    })
    if (cuaSupervised.permissions === undefined) {
      throw new Error('stage0: leased cua-driver permission probe did not produce an observation')
    }

    const guiResults = options.skipGuiFixtures === true
      ? undefined
      : await runBenignFixturesAndModalities(workDir, options)
    const crossBackendLease = await verifyCrossBackendPosixLease(workDir, options)

    return {
      generatedAt: new Date().toISOString(),
      host: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
      },
      verifiedInputs: checked.verified,
      macBinaries: {
        agentDesktop: agentDesktopAudit,
        agentDesktopHelper: agentDesktopHelperAudit,
        cuaDriver: cuaDriverAudit,
      },
      ...(win64Artifacts === undefined ? {} : { win64Artifacts }),
      mcpComparison: {
        agentDesktop: {
          catalog: adDirect.catalog,
          directColdStart: adDirect.latency,
          supervisedColdStart: adSupervised.latency,
        },
        cuaDriver: {
          catalog: cuaDirect.catalog,
          directColdStart: cuaDirect.latency,
          supervisedColdStart: cuaSupervised.latency,
          permissions: cuaSupervised.permissions,
        },
      },
      ...(guiResults === undefined
        ? {}
        : {
          benignFixtures: {
            agentDesktop: guiResults.agentDesktop,
            cuaDriver: guiResults.cuaDriver,
          },
          modalityRoutes: guiResults.modalityRoutes,
        }),
      crossBackendLease,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

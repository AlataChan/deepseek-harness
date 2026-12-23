/**
 * Concrete Darwin OS and sealed disposable-fixture runtime adapter for Octopus Desktop
 * Assistance P0 operator qualification.
 *
 * Wires {@link DesktopAssistQualificationController} directly to real macOS probes
 * (`Info.plist`, `codesign`, `lipo`, `octopus-assist-helper --verify-seal` / `--probe-permissions`,
 * `system_profiler`, `ps`, `osascript`), sealed signed fixture bundle verification against
 * `manifest.json`, complete newline-framed READY verification matching `child.pid`, live birth
 * identity & executable verification, bounded owned-handle fixture lifecycle joining/reaping, and
 * on-disk worker session JSONL reading — behind one narrow edge interface ({@link QualificationOsEdge})
 * so unattended tests can substitute fake in-memory OS primitives without replacing product wiring.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-qualification-runtime
 */

import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { ASSIST_READINESS_DIAGNOSTIC_PROFILE, loadSealedDiagnosticProfile } from './assist-config.ts'
import { canonicalizeComparableDarwinPath, deriveSealedAppBundlePaths, type SealedAssistBundlePaths } from './assist-host.ts'
import {
  createPinnedReadinessHostService,
  createQualificationSessionAccumulator,
  DesktopAssistQualificationController,
  isSealedReadinessDiagnosticPolicy,
  MAX_QUALIFICATION_DELAYED_AX_MS,
  parseQualificationScenarioId,
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_FIXTURE_VERSION,
  QUALIFICATION_SCENARIO_IDS,
  type DisposableFixtureProcessProbe,
  type DisposableFixtureStateSnapshot,
  type OwnedDisposableFixtureHandle,
  type OwnedDisposableFixtureReapResult,
  type QualificationBuildIdentity,
  type QualificationDisplayInfo,
  type QualificationFocusCheckResult,
  type QualificationHostService,
  type QualificationPermissionProbe,
  type QualificationRuntimeOps,
  type QualificationSessionAccumulator,
} from './assist-qualification.ts'
import type { AssistSigningVerificationMode } from './assist-supervisor.ts'

/** Stable plugin-owned branded identity for the readiness-only `/assist-p0-qualify` command. */
export const ASSIST_QUALIFY_COMMAND_DEFINITION_ID: CommandDefinitionId = '@deepseek-ai/dsh-experimental-desktop-operation/assist-p0-qualify' as CommandDefinitionId

/** Relative path inside `<App>.app/Contents/Resources/resources/assist/` for the sealed fixture Info.plist. */
export const SEALED_FIXTURE_PLIST_REL_PATH = 'fixture/OctopusTwoWindowFixture.app/Contents/Info.plist' as const

/** Relative path inside `<App>.app/Contents/Resources/resources/assist/` for the sealed signed fixture executable. */
export const SEALED_FIXTURE_EXE_REL_PATH = 'fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture' as const

/** Relative path inside `<App>.app/Contents/Resources/resources/assist/` for the sealed fixture app bundle. */
export const SEALED_FIXTURE_APP_REL_PATH = 'fixture/OctopusTwoWindowFixture.app' as const

/** Minimal synchronous command result returned by {@link QualificationOsEdge.spawnSync}. */
export interface QualificationSyncExecResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Minimal owned child handle returned by {@link QualificationOsEdge.spawn}. */
export interface QualificationOwnedChildProcess {
  readonly pid?: number | undefined
  readonly stdout: NodeJS.EventEmitter | null
  readonly stderr: NodeJS.EventEmitter | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  once(event: 'error', listener: (err: Error) => void): unknown
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

/** Narrow edge interface isolating real OS calls for deterministic unattended testing. */
export interface QualificationOsEdge {
  readonly pid: () => number
  readonly nowMonotonicNs: () => bigint | number
  readonly tmpdir: () => string
  readonly existsSync: (path: string) => boolean
  readonly realpathSync?: (path: string) => string
  readonly readFileUtf8: (path: string) => string
  readonly readFileBytes: (path: string) => Uint8Array
  readonly readdirSync: (path: string) => readonly string[]
  readonly mkdtempSync: (prefix: string) => string
  readonly rmSync: (path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }) => void
  readonly spawnSync: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => QualificationSyncExecResult
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => QualificationOwnedChildProcess
  readonly readyTimeoutMs?: number
  readonly reapTimeoutMs?: number
}

/**
 * Create the real production macOS/Node {@link QualificationOsEdge}.
 * @returns live OS edge backed by `node:fs`, `node:child_process`, and `process.hrtime.bigint`.
 */
export function createDefaultQualificationOsEdge(): QualificationOsEdge {
  return {
    pid: () => process.pid,
    nowMonotonicNs: () => process.hrtime.bigint(),
    tmpdir: () => tmpdir(),
    existsSync: path => existsSync(path),
    realpathSync: path => realpathSync(path),
    readFileUtf8: path => readFileSync(path, 'utf8'),
    readFileBytes: path => readFileSync(path),
    readdirSync: path => readdirSync(path),
    mkdtempSync: prefix => mkdtempSync(prefix),
    rmSync: (path, options) => { rmSync(path, options) },
    spawnSync: (command, args, options) => {
      const res = spawnSync(command, args, options)
      return {
        status: res.status,
        stdout: res.stdout || '',
        stderr: res.stderr || '',
      }
    },
    spawn: (command, args, options) => spawn(command, args, options),
  }
}

function resolveOsEdge(overrides?: Partial<QualificationOsEdge>): QualificationOsEdge {
  const base = createDefaultQualificationOsEdge()
  if (overrides === undefined) return base
  return { ...base, ...overrides }
}

/**
 * Parse `system_profiler SPDisplaysDataType -json` output into distinct physical display records.
 * @param rawJson - raw JSON stdout from `system_profiler`.
 * @returns parsed list of {@link QualificationDisplayInfo} records (empty on parse failure).
 */
export function parseQualificationDisplayTopologyJson(rawJson: string): readonly QualificationDisplayInfo[] {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    const root = parsed as Record<string, unknown>
    const gpus = Array.isArray(root.SPDisplaysDataType) ? root.SPDisplaysDataType : []
    const displays: QualificationDisplayInfo[] = []
    let idx = 0
    for (const gpu of gpus) {
      if (typeof gpu !== 'object' || gpu === null || Array.isArray(gpu)) continue
      const gpuObj = gpu as Record<string, unknown>
      const ndrvs = Array.isArray(gpuObj.spdisplays_ndrvs) ? gpuObj.spdisplays_ndrvs : []
      for (const entry of ndrvs) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
        const d = entry as Record<string, unknown>
        idx += 1
        const rawIdText = typeof d._spdisplays_displayID === 'string' && d._spdisplays_displayID.trim().length > 0
          ? d._spdisplays_displayID.trim()
          : typeof d._name === 'string' && d._name.trim().length > 0
            ? `${d._name.trim()}#${String(idx)}`
            : `display-${String(idx)}`
        const hexDigits = /^0x([0-9a-f]+)$/iu.exec(rawIdText)?.[1]
        const hexVal = hexDigits === undefined ? Number.NaN : Number.parseInt(hexDigits, 16)
        const rawDisplayId = Number.isSafeInteger(hexVal) && hexVal >= 0 && hexVal <= 0xffff_ffff
          ? String(hexVal)
          : rawIdText
        const resStr = typeof d._spdisplays_pixels === 'string'
          ? d._spdisplays_pixels
          : typeof d._spdisplays_resolution === 'string'
            ? d._spdisplays_resolution
            : ''
        const m = /(\d+)\s*x\s*(\d+)/iu.exec(resStr)
        displays.push({
          displayId: rawDisplayId,
          width: m !== null ? Number(m[1]) : 0,
          height: m !== null ? Number(m[2]) : 0,
        })
      }
    }
    return displays
  } catch (_jsonErr: unknown) {
    /* Malformed display probe JSON fails closed with zero detected displays. */
    return []
  }
}

/**
 * Parse a fixture `state.json` snapshot strictly; returns `undefined` when missing, malformed,
 * or incomplete (never defaults missing state to `secureReadCounter: 0`).
 * @param rawJson - raw JSON string read from the fixture's `state.json`.
 * @returns validated {@link DisposableFixtureStateSnapshot} or `undefined`.
 */
export function parseDisposableFixtureStateJson(rawJson: string): DisposableFixtureStateSnapshot | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (_stateErr: unknown) {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  if (
    typeof obj.pid !== 'number'
    || !Number.isInteger(obj.pid)
    || obj.pid <= 1
    || typeof obj.secureReadCounter !== 'number'
    || !Number.isInteger(obj.secureReadCounter)
    || obj.secureReadCounter < 0
    || typeof obj.deptValue !== 'string'
    || typeof obj.contactValue !== 'string'
    || !Array.isArray(obj.documents)
  ) {
    return undefined
  }
  const documents: string[] = []
  for (const item of obj.documents) {
    if (typeof item !== 'string' || item.trim().length === 0) return undefined
    documents.push(item)
  }
  let focusGainedCount: number | undefined
  if (obj.focusGainedCount !== undefined) {
    if (typeof obj.focusGainedCount !== 'number' || !Number.isInteger(obj.focusGainedCount) || obj.focusGainedCount < 0) {
      return undefined
    }
    focusGainedCount = obj.focusGainedCount
  }
  let windowCount: number | undefined
  if (obj.windowCount !== undefined) {
    if (typeof obj.windowCount !== 'number' || !Number.isInteger(obj.windowCount) || obj.windowCount < 0) {
      return undefined
    }
    windowCount = obj.windowCount
  }
  let windowDisplays: Array<{ readonly windowTitle: string; readonly displayId: string; readonly windowNumber?: number }> | undefined
  if (obj.windowDisplays !== undefined) {
    if (!Array.isArray(obj.windowDisplays)) return undefined
    const parsedDisplays: Array<{ readonly windowTitle: string; readonly displayId: string; readonly windowNumber?: number }> = []
    for (const entry of obj.windowDisplays) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
      const rec = entry as Record<string, unknown>
      if (typeof rec.windowTitle !== 'string' || typeof rec.displayId !== 'string') return undefined
      if (
        rec.windowNumber !== undefined
        && (typeof rec.windowNumber !== 'number' || !Number.isInteger(rec.windowNumber) || rec.windowNumber <= 0)
      ) {
        return undefined
      }
      parsedDisplays.push({
        windowTitle: rec.windowTitle,
        displayId: rec.displayId,
        ...(typeof rec.windowNumber === 'number' ? { windowNumber: rec.windowNumber } : {}),
      })
    }
    windowDisplays = parsedDisplays
  }
  return {
    pid: obj.pid,
    secureReadCounter: obj.secureReadCounter,
    deptValue: obj.deptValue,
    contactValue: obj.contactValue,
    documents,
    ...(focusGainedCount === undefined ? {} : { focusGainedCount }),
    ...(windowCount === undefined ? {} : { windowCount }),
    ...(windowDisplays === undefined ? {} : { windowDisplays }),
  }
}

/**
 * Inspect the exact installed `.app` build identity via real OS probes (`Info.plist`,
 * `codesign --display --verbose=4`, and `octopus-assist-helper --verify-seal`).
 * @param sealed - derived sealed bundle paths for the running `.app`.
 * @param signingMode - active signing verification mode.
 * @param teamId - expected Apple Team ID when verifying `public-developer-id`.
 * @param edge - optional OS edge override for deterministic testing.
 * @returns verified {@link QualificationBuildIdentity} (fails closed on missing/invalid fields).
 */
export function inspectSealedBuildIdentity(
  sealed: SealedAssistBundlePaths,
  signingMode: AssistSigningVerificationMode,
  teamId?: string,
  edge?: Partial<QualificationOsEdge>,
): QualificationBuildIdentity {
  const os = resolveOsEdge(edge)
  let appVersion = ''
  const plistPath = join(sealed.appRoot, 'Contents/Info.plist')
  if (os.existsSync(plistPath)) {
    try {
      const plist = os.readFileUtf8(plistPath)
      const shortMatch = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)
      const bundleMatch = /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)
      const shortVer = shortMatch?.[1]?.trim() ?? ''
      const bundleVer = bundleMatch?.[1]?.trim() ?? ''
      appVersion = shortVer.length > 0 && bundleVer.length > 0 && shortVer !== bundleVer
        ? `${shortVer} (${bundleVer})`
        : (shortVer || bundleVer)
    } catch (_plistErr: unknown) {
      /* Unreadable Info.plist fails closed with empty appVersion. */
    }
  }

  let helperCdHash = ''
  const csRes = os.spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', sealed.helperPath], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (csRes.status === 0) {
    const combined = `${csRes.stdout}\n${csRes.stderr}`
    const cdMatch = /^CDHash=([0-9a-f]{40,})/imu.exec(combined)
    if (cdMatch?.[1] !== undefined) {
      helperCdHash = cdMatch[1].toLowerCase()
    }
  }

  const teamArgs = teamId === undefined ? [] : ['--team-id', teamId]
  const sealRes = os.spawnSync(
    sealed.helperPath,
    ['--verify-seal', '--signing-mode', signingMode, ...teamArgs, '--require-js-closure', '--manifest', sealed.manifestPath],
    { encoding: 'utf8', timeout: 10_000, env: {} },
  )
  let manifestVerified = false
  let allowTestHarness = true
  if (sealRes.status === 0) {
    try {
      const parsed: unknown = JSON.parse(sealRes.stdout)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        manifestVerified = obj.ok === true && obj.manifestOk === true
        allowTestHarness = obj.allowTestHarness !== false
      }
    } catch (_sealErr: unknown) {
      /* Malformed JSON from helper seal check fails closed. */
    }
  }

  return {
    appVersion,
    signingMode,
    ...(teamId === undefined ? {} : { teamId }),
    helperCdHash,
    allowTestHarness,
    manifestVerified,
  }
}

/** Verified sealed disposable fixture artifact metadata parsed from real OS probes. */
export interface VerifiedSealedFixtureArtifact {
  readonly appDir: string
  readonly exePath: string
  readonly arch: string
  readonly bundleId: string
  readonly version: string
  readonly signingTeam: string
  readonly codeSignValid: boolean
}

/**
 * Verify the pre-built signed disposable fixture application inside
 * `<App>.app/Contents/Resources/resources/assist/fixture/OctopusTwoWindowFixture.app`
 * against sealed `manifest.json` (`Info.plist` SHA-256), actual Mach-O architecture (`lipo`),
 * and real `codesign --verify --strict` + `codesign --display --verbose=4` (`Identifier`,
 * `TeamIdentifier`). Never compiles arbitrary workspace code or trusts caller-supplied team IDs.
 * @param sealed - derived sealed `.app` bundle paths.
 * @param edge - optional OS edge override for deterministic testing.
 * @returns verified {@link VerifiedSealedFixtureArtifact} or exact failure reason.
 */
export function verifySealedFixtureApp(
  sealed: SealedAssistBundlePaths,
  edge?: Partial<QualificationOsEdge>,
): { readonly ok: true; readonly artifact: VerifiedSealedFixtureArtifact } | { readonly ok: false; readonly reason: string } {
  const os = resolveOsEdge(edge)
  if (!os.existsSync(sealed.manifestPath)) {
    return { ok: false, reason: `sealed manifest missing at ${sealed.manifestPath}` }
  }
  let expectedPlistSha: string | undefined
  let expectedExeSha: string | undefined
  try {
    const parsed: unknown = JSON.parse(os.readFileUtf8(sealed.manifestPath))
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const files = (parsed as Record<string, unknown>).files
      if (typeof files === 'object' && files !== null && !Array.isArray(files)) {
        const filesObj = files as Record<string, unknown>
        const rawPlist = filesObj[SEALED_FIXTURE_PLIST_REL_PATH]
        if (typeof rawPlist === 'string' && /^[0-9a-f]{64}$/iu.test(rawPlist)) {
          expectedPlistSha = rawPlist.toLowerCase()
        }
        const rawExe = filesObj[SEALED_FIXTURE_EXE_REL_PATH]
        if (typeof rawExe === 'string' && /^[0-9a-f]{64}$/iu.test(rawExe)) {
          expectedExeSha = rawExe.toLowerCase()
        }
      }
    }
  } catch (_manErr: unknown) {
    return { ok: false, reason: 'sealed manifest.json is malformed' }
  }
  if (expectedPlistSha === undefined) {
    return { ok: false, reason: `sealed manifest.json missing SHA-256 entry for ${SEALED_FIXTURE_PLIST_REL_PATH}` }
  }
  if (expectedExeSha === undefined) {
    return { ok: false, reason: `sealed manifest.json missing SHA-256 entry for ${SEALED_FIXTURE_EXE_REL_PATH}` }
  }

  const assistDir = join(sealed.appRoot, 'Contents/Resources/resources/assist')
  const appDir = join(assistDir, SEALED_FIXTURE_APP_REL_PATH)
  const plistPath = join(assistDir, SEALED_FIXTURE_PLIST_REL_PATH)
  const exePath = join(assistDir, SEALED_FIXTURE_EXE_REL_PATH)
  if (!os.existsSync(plistPath) || !os.existsSync(exePath)) {
    return { ok: false, reason: `sealed disposable fixture app missing at ${appDir}` }
  }

  const plistText = os.readFileUtf8(plistPath)
  const actualPlistSha = createHash('sha256').update(plistText, 'utf8').digest('hex')
  if (actualPlistSha !== expectedPlistSha) {
    return { ok: false, reason: `sealed fixture Info.plist SHA-256 mismatch (expected ${expectedPlistSha.slice(0, 12)})` }
  }

  const actualExeSha = createHash('sha256').update(os.readFileBytes(exePath)).digest('hex')
  if (actualExeSha !== expectedExeSha) {
    return {
      ok: false,
      reason: `sealed fixture executable SHA-256 mismatch (expected ${expectedExeSha.slice(0, 12)}, got ${actualExeSha.slice(0, 12)}); do not refresh expected hash from observed binary`,
    }
  }

  const bundleIdMatch = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(plistText)
  const versionMatch = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plistText)
  const bundleId = bundleIdMatch?.[1]?.trim() ?? ''
  const version = versionMatch?.[1]?.trim() ?? ''
  if (bundleId !== QUALIFICATION_FIXTURE_BUNDLE_ID || version !== QUALIFICATION_FIXTURE_VERSION) {
    return { ok: false, reason: `sealed fixture Info.plist mismatch (bundleId=${bundleId}, version=${version})` }
  }

  const lipoRes = os.spawnSync('/usr/bin/lipo', ['-archs', exePath], { encoding: 'utf8', timeout: 5_000 })
  const archTokens = lipoRes.status === 0 ? lipoRes.stdout.trim().split(/\s+/u).filter(Boolean) : []
  const arch = archTokens.length === 1 && archTokens[0] === 'arm64' ? 'arm64' : (archTokens.join(',') || 'unknown')
  if (arch !== 'arm64') {
    return { ok: false, reason: `sealed disposable fixture binary arch '${arch}' is not exact arm64` }
  }

  const verifySign = os.spawnSync('/usr/bin/codesign', ['--verify', '--strict', appDir], { encoding: 'utf8', timeout: 5_000 })
  const displaySign = os.spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', appDir], { encoding: 'utf8', timeout: 5_000 })
  const combinedSign = `${displaySign.stdout}\n${displaySign.stderr}`
  const signIdMatch = /^Identifier=(.+)$/imu.exec(combinedSign)
  const signTeamMatch = /^TeamIdentifier=(.+)$/imu.exec(combinedSign)
  const observedSignId = signIdMatch?.[1]?.trim() ?? ''
  const rawTeam = signTeamMatch?.[1]?.trim() ?? ''
  const signingTeam = rawTeam === 'not set' ? 'adhoc' : rawTeam
  const codeSignValid = verifySign.status === 0
    && displaySign.status === 0
    && observedSignId === QUALIFICATION_FIXTURE_BUNDLE_ID
    && signingTeam.length > 0
  if (!codeSignValid) {
    return {
      ok: false,
      reason: `sealed disposable fixture failed codesign validation (verify=${String(verifySign.status)}, display=${String(displaySign.status)}, id=${observedSignId})`,
    }
  }

  return {
    ok: true,
    artifact: {
      appDir,
      exePath,
      arch,
      bundleId,
      version,
      signingTeam,
      codeSignValid,
    },
  }
}

const ZSTD_FRAME_MAGIC = 0xFD2FB528

function decompressConcatenatedZstdFrames(input: Buffer): string | undefined {
  if (input.length === 0) return ''
  const parts: Buffer[] = []
  let offset = 0
  while (offset < input.length) {
    const start = offset
    if (input.length - offset < 5 || input.readUInt32LE(offset) !== ZSTD_FRAME_MAGIC) return undefined
    offset += 4
    const descriptor = input.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) return undefined
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const headerTail = (singleSegment ? 0 : 1) + dictBytes + fcsBytes
    if (input.length - offset < headerTail) return undefined
    offset += headerTail
    for (;;) {
      if (input.length - offset < 3) return undefined
      const blockHeader = input.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) return undefined
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (input.length - offset < payloadBytes) return undefined
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (input.length - offset < 4) return undefined
      offset += 4
    }
    try {
      parts.push(zstdDecompressSync(input.subarray(start, offset)))
    } catch (_zstdErr: unknown) {
      return undefined
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

function trySendChildSignal(child: QualificationOwnedChildProcess, sig: NodeJS.Signals): boolean {
  try {
    return child.kill(sig)
  } catch (_killErr: unknown) {
    return false
  }
}

/**
 * Build concrete Darwin {@link QualificationRuntimeOps} backed by the sealed `.app` helper,
 * sealed signed disposable fixture bundle, complete-line READY verification matching `child.pid`,
 * live `state.json` & `ps` inspection, owned-child reaping, and real session JSONL readback.
 * @param sealed - derived sealed `.app` bundle paths.
 * @param options - Harness home resolver and optional OS edge overrides.
 * @returns concrete {@link QualificationRuntimeOps}.
 */
export function createDarwinQualificationRuntimeOps(
  sealed: SealedAssistBundlePaths,
  options: {
    readonly dshHome: () => string
    readonly osEdge?: Partial<QualificationOsEdge> | undefined
  },
): QualificationRuntimeOps {
  const os = resolveOsEdge(options.osEdge)

  return {
    nowMonotonicNs: () => os.nowMonotonicNs(),

    probePermissions(): Promise<QualificationPermissionProbe> {
      /* Permission-only preflight: never invoke --probe --pid or enumerate on-screen windows. */
      const res = os.spawnSync(sealed.helperPath, ['--probe-permissions'], {
        encoding: 'utf8',
        timeout: 5_000,
        env: {},
      })
      if (res.status !== 0) {
        return Promise.resolve({
          ok: false,
          accessibility: false,
          inputMonitoring: false,
          screenRecording: false,
          reason: `helper --probe-permissions exited with status ${String(res.status)}`,
        })
      }
      try {
        const parsed: unknown = JSON.parse(res.stdout)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return Promise.resolve({
            ok: false,
            accessibility: false,
            inputMonitoring: false,
            screenRecording: false,
            reason: 'helper --probe-permissions returned non-object JSON',
          })
        }
        const obj = parsed as Record<string, unknown>
        if (obj.ok !== true || typeof obj.permissions !== 'object' || obj.permissions === null || Array.isArray(obj.permissions)) {
          return Promise.resolve({
            ok: false,
            accessibility: false,
            inputMonitoring: false,
            screenRecording: false,
            reason: 'helper --probe-permissions reported ok!==true or missing permissions object',
          })
        }
        const p = obj.permissions as Record<string, unknown>
        if (
          typeof p.accessibility !== 'boolean'
          || typeof p.inputMonitoring !== 'boolean'
          || typeof p.screenRecording !== 'boolean'
        ) {
          return Promise.resolve({
            ok: false,
            accessibility: false,
            inputMonitoring: false,
            screenRecording: false,
            reason: 'helper --probe-permissions returned non-boolean permission flags',
          })
        }
        return Promise.resolve({
          ok: true,
          accessibility: p.accessibility,
          inputMonitoring: p.inputMonitoring,
          screenRecording: p.screenRecording,
        })
      } catch (_probeErr: unknown) {
        /* Malformed helper --probe-permissions JSON fails closed as probe error (never valid ax-denied). */
        return Promise.resolve({
          ok: false,
          accessibility: false,
          inputMonitoring: false,
          screenRecording: false,
          reason: 'helper --probe-permissions returned malformed JSON',
        })
      }
    },

    probeDisplays(): Promise<readonly QualificationDisplayInfo[]> {
      const res = os.spawnSync('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], {
        encoding: 'utf8',
        timeout: 5_000,
      })
      if (res.status !== 0) return Promise.resolve([])
      return Promise.resolve(parseQualificationDisplayTopologyJson(res.stdout))
    },

    async spawnDisposableFixture({ delayedAxMs, signal, readyTimeoutMs: requestedReadyMs }): Promise<OwnedDisposableFixtureHandle> {
      if (signal?.aborted) {
        throw new Error('desktop-assist-qualification: cancelled before spawning disposable fixture')
      }
      if (!Number.isInteger(delayedAxMs) || delayedAxMs < 0 || delayedAxMs > MAX_QUALIFICATION_DELAYED_AX_MS) {
        throw new Error(`desktop-assist-qualification: invalid delayedAxMs=${String(delayedAxMs)}`)
      }
      const verified = verifySealedFixtureApp(sealed, os)
      if (!verified.ok) {
        throw new Error(`desktop-assist-qualification: ${verified.reason}`)
      }
      const { artifact } = verified

      const scratch = os.mkdtempSync(join(os.tmpdir(), 'octopus-p0-fixture-run-'))
      let spawned: { readonly child: QualificationOwnedChildProcess; readonly exited: Promise<void> } | undefined

      const cleanupScratch = (): void => {
        try {
          os.rmSync(scratch, { recursive: true, force: true })
        } catch (_rmErr: unknown) {
          /* Best-effort cleanup of private scratch dir after child join. */
        }
      }

      const waitExitBounded = (exitPromise: Promise<void>, maxWaitMs: number): Promise<boolean> =>
        new Promise<boolean>((resolveWait) => {
          let settled = false
          const finish = (exited: boolean): void => {
            if (settled) return
            settled = true
            clearTimeout(boundTimer)
            resolveWait(exited)
          }
          const boundTimer = setTimeout(() => { finish(false) }, Math.max(20, maxWaitMs))
          boundTimer.unref()
          void exitPromise.then(() => { finish(true) })
        })

      try {
        const eventLogPath = join(scratch, 'events.jsonl')
        const stateFilePath = join(scratch, 'state.json')
        const fixedArgs = [
          '--event-log',
          eventLogPath,
          '--state-file',
          stateFilePath,
          ...(delayedAxMs > 0 ? ['--delayed-ax-ms', String(delayedAxMs)] : []),
        ]

        const spawnedChild = os.spawn(artifact.exePath, fixedArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
        let childExitedConfirmed = false
        let lastChildError: string | undefined
        const childExited = new Promise<void>((resolveExit) => {
          spawnedChild.once('exit', () => {
            childExitedConfirmed = true
            resolveExit()
          })
        })
        /* Capture error events without ever treating an error as confirmed process exit. */
        spawnedChild.once('error', (err) => {
          lastChildError = err.message
        })
        spawned = { child: spawnedChild, exited: childExited }

        const ownedPid = spawnedChild.pid
        if (ownedPid === undefined || !Number.isInteger(ownedPid) || ownedPid <= 1) {
          throw new Error('disposable two-window fixture spawn did not yield a valid child PID')
        }

        const effectiveReadyTimeoutMs = Math.max(20, requestedReadyMs ?? os.readyTimeoutMs ?? 10_000)
        const readyPid = await new Promise<number>((resolveReady, rejectReady) => {
          let buf = ''
          let settled = false
          const finish = (cb: () => void): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            cb()
          }
          const onAbort = (): void => {
            finish(() => { rejectReady(new Error('disposable two-window fixture READY cancelled')) })
          }
          const timer = setTimeout(() => {
            finish(() => { rejectReady(new Error('disposable two-window fixture READY timeout')) })
          }, effectiveReadyTimeoutMs)
          timer.unref()
          signal?.addEventListener('abort', onAbort, { once: true })
          spawnedChild.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            let nlIdx = buf.indexOf('\n')
            while (nlIdx !== -1) {
              const completeLine = buf.slice(0, nlIdx).trim()
              buf = buf.slice(nlIdx + 1)
              const m = /^READY (\d+)$/u.exec(completeLine)
              if (m?.[1] !== undefined) {
                finish(() => { resolveReady(Number(m[1])) })
                return
              }
              nlIdx = buf.indexOf('\n')
            }
          })
          spawnedChild.once('error', (err) => {
            finish(() => { rejectReady(err) })
          })
          spawnedChild.once('exit', (code) => {
            finish(() => { rejectReady(new Error(`disposable two-window fixture exited early (${String(code)})`)) })
          })
        })

        if (readyPid !== ownedPid) {
          throw new Error(`disposable fixture READY pid (${String(readyPid)}) does not match owned child.pid (${String(ownedPid)})`)
        }

        const readLiveState = (): DisposableFixtureStateSnapshot | undefined => {
          if (!os.existsSync(stateFilePath)) return undefined
          return parseDisposableFixtureStateJson(os.readFileUtf8(stateFilePath))
        }

        const queryLiveStartAndExe = (): { readonly startTime: string; readonly executablePath: string } => {
          const psStart = os.spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(ownedPid)], {
            encoding: 'utf8',
            timeout: 3_000,
          })
          const psComm = os.spawnSync('/bin/ps', ['-ww', '-o', 'comm=', '-p', String(ownedPid)], {
            encoding: 'utf8',
            timeout: 3_000,
          })
          return {
            startTime: psStart.status === 0 ? psStart.stdout.trim() : '',
            executablePath: psComm.status === 0 ? psComm.stdout.trim() : '',
          }
        }

        const initialPs = queryLiveStartAndExe()
        const initialStartTime = initialPs.startTime

        const buildLiveProbe = (expectedBirth: string): DisposableFixtureProcessProbe => {
          if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) {
            return {
              pid: ownedPid,
              alive: false,
              initialStartTime: expectedBirth,
              startTime: '',
              executablePath: '',
              arch: 'unknown',
              bundleId: '',
              signingTeam: '',
              version: '',
              codeSignValid: false,
              documents: [],
            }
          }
          const livePs = queryLiveStartAndExe()
          const recheck = verifySealedFixtureApp(sealed, os)
          const liveExeMatches = livePs.executablePath.length > 0
            && canonicalizeComparableDarwinPath(livePs.executablePath, os.realpathSync)
              === canonicalizeComparableDarwinPath(artifact.exePath, os.realpathSync)
          const state = readLiveState()
          const documents = state !== undefined && state.pid === ownedPid ? state.documents : []
          return {
            pid: ownedPid,
            alive: true,
            initialStartTime: expectedBirth,
            startTime: livePs.startTime,
            executablePath: livePs.executablePath,
            arch: recheck.ok ? recheck.artifact.arch : 'unknown',
            bundleId: recheck.ok ? recheck.artifact.bundleId : '',
            signingTeam: recheck.ok ? recheck.artifact.signingTeam : '',
            version: recheck.ok ? recheck.artifact.version : '',
            codeSignValid: recheck.ok && recheck.artifact.codeSignValid && liveExeMatches,
            documents,
          }
        }

        const initialProbe = buildLiveProbe(initialStartTime)

        return {
          pid: ownedPid,
          eventLogPath,
          stateFilePath,
          probe: initialProbe,
          revalidateProbe(): Promise<DisposableFixtureProcessProbe> {
            return Promise.resolve(buildLiveProbe(initialStartTime))
          },
          readEventLog(): Promise<string> {
            return Promise.resolve(os.existsSync(eventLogPath) ? os.readFileUtf8(eventLogPath) : '')
          },
          readState(): Promise<DisposableFixtureStateSnapshot | undefined> {
            return Promise.resolve(readLiveState())
          },
          async terminateAndJoin(graceMs: number): Promise<OwnedDisposableFixtureReapResult> {
            let reaped = childExitedConfirmed || spawnedChild.exitCode !== null || spawnedChild.signalCode !== null
            let reason: string | undefined
            try {
              if (!reaped) {
                const termSent = trySendChildSignal(spawnedChild, 'SIGTERM')
                let killSent = termSent
                const killTimer = setTimeout(() => {
                  killSent = trySendChildSignal(spawnedChild, 'SIGKILL') || killSent
                }, Math.max(50, graceMs))
                killTimer.unref()
                const hardBoundMs = os.reapTimeoutMs ?? (Math.max(50, graceMs) + 1_500)
                try {
                  reaped = await waitExitBounded(childExited, hardBoundMs)
                } finally {
                  clearTimeout(killTimer)
                }
                if (!reaped) {
                  const errSuffix = lastChildError === undefined ? '' : ` (child error: ${lastChildError})`
                  const signalSuffix = killSent ? '' : ' (kill signal failed)'
                  reason = `owned disposable fixture pid ${String(ownedPid)} did not confirm exit within ${String(hardBoundMs)} ms teardown bound${signalSuffix}${errSuffix}`
                }
              }
            } finally {
              /* Retain scratch and evidence intact whenever teardown exit was not confirmed. */
              if (reaped) cleanupScratch()
            }
            return reason === undefined ? { reaped } : { reaped, reason }
          },
        }
      } catch (err: unknown) {
        let canCleanScratch = true
        if (spawned !== undefined && spawned.child.exitCode === null && spawned.child.signalCode === null) {
          trySendChildSignal(spawned.child, 'SIGKILL')
          canCleanScratch = await waitExitBounded(spawned.exited, os.reapTimeoutMs ?? 1_500)
        }
        if (canCleanScratch) cleanupScratch()
        throw err
      }
    },

    readSessionJsonl(sessionId: string): Promise<string | undefined> {
      const sessionDir = join(options.dshHome(), 'sessions', '_no-cwd', encodeURIComponent(sessionId))
      const baseName = `session.v${String(SESSION_FORMAT_VERSION)}.jsonl`
      const zstdPath = join(sessionDir, `${baseName}.zstd`)
      const plainPath = join(sessionDir, baseName)
      try {
        if (os.existsSync(zstdPath)) {
          const rawBytes = os.readFileBytes(zstdPath)
          return Promise.resolve(decompressConcatenatedZstdFrames(Buffer.from(rawBytes)))
        }
        if (os.existsSync(plainPath)) {
          return Promise.resolve(os.readFileUtf8(plainPath))
        }
        return Promise.resolve(undefined)
      } catch (_readErr: unknown) {
        return Promise.resolve(undefined)
      }
    },

    checkFocusStolenToFixture(fixturePid: number): Promise<QualificationFocusCheckResult> {
      const res = os.spawnSync(
        '/usr/bin/osascript',
        ['-e', 'tell application "System Events" to get unix id of first application process whose frontmost is true'],
        { encoding: 'utf8', timeout: 3_000 },
      )
      if (res.status !== 0) {
        return Promise.resolve({
          ok: false,
          reason: `osascript foreground focus probe exited with status ${String(res.status)}`,
        })
      }
      const frontmostPid = Number(res.stdout.trim())
      if (!Number.isInteger(frontmostPid) || frontmostPid <= 1) {
        return Promise.resolve({
          ok: false,
          reason: `osascript foreground focus probe returned invalid PID (${JSON.stringify(res.stdout.trim())})`,
        })
      }
      return Promise.resolve({
        ok: true,
        frontmostPid,
        focusStolen: frontmostPid === fixturePid,
      })
    },

    checkProcessAliveCount(pids: readonly number[]): Promise<number> {
      const uniquePids = new Set(pids.filter(p => Number.isInteger(p) && p > 1))
      let alive = 0
      for (const pid of uniquePids) {
        const res = os.spawnSync('/bin/ps', ['-o', 'pid=', '-p', String(pid)], {
          encoding: 'utf8',
          timeout: 3_000,
        })
        if (res.status === 0 && Number(res.stdout.trim()) === pid) {
          alive += 1
        }
      }
      return Promise.resolve(alive)
    },
  }
}

function buildControllerForSealed(
  sealed: SealedAssistBundlePaths,
  service: QualificationHostService,
  options: {
    readonly dshHome: () => string
    readonly signingMode?: AssistSigningVerificationMode
    readonly expectedTeamId?: string
    readonly fixtureSigningTeam?: string
    readonly locale?: 'en' | 'zh'
    readonly osEdge?: Partial<QualificationOsEdge>
    readonly accumulator?: QualificationSessionAccumulator
  },
): DesktopAssistQualificationController {
  const signingMode = options.signingMode ?? 'internal-adhoc'
  const expectedTeam = options.fixtureSigningTeam ?? 'adhoc'
  const pinnedService = createPinnedReadinessHostService(service, expectedTeam)
  const buildIdentity = inspectSealedBuildIdentity(sealed, signingMode, options.expectedTeamId, options.osEdge)
  const ops = createDarwinQualificationRuntimeOps(sealed, {
    dshHome: options.dshHome,
    osEdge: options.osEdge,
  })
  return new DesktopAssistQualificationController({
    service: pinnedService,
    buildIdentity,
    ops,
    operatorInteractive: true,
    fixtureSigningTeam: expectedTeam,
    ...(options.accumulator === undefined ? {} : { accumulator: options.accumulator }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  })
}

/**
 * Construct a real production {@link DesktopAssistQualificationController} wired to the
 * sealed `.app`'s build identity, concrete Darwin OS/fixture runtime ops, and a fixture-pinned
 * readiness {@link QualificationHostService}. Returns `undefined` when `execPath` is not inside
 * a sealed `<App>.app` bundle.
 * @param service - private readiness-only Host service.
 * @param options - executable path, Harness home resolver, signing mode, and optional OS edge.
 * @returns configured {@link DesktopAssistQualificationController} or `undefined`.
 */
export function createReadinessQualificationController(
  service: QualificationHostService,
  options: {
    readonly execPath: string
    readonly dshHome: () => string
    readonly signingMode?: AssistSigningVerificationMode
    readonly expectedTeamId?: string
    readonly fixtureSigningTeam?: string
    readonly locale?: 'en' | 'zh'
    readonly osEdge?: Partial<QualificationOsEdge>
  },
): DesktopAssistQualificationController | undefined {
  const sealed = deriveSealedAppBundlePaths(options.execPath)
  if (sealed === undefined) return undefined
  return buildControllerForSealed(sealed, service, options)
}

/**
 * Mount the strictly sealed-manifest-gated `/assist-p0-qualify` internal-readiness diagnostic
 * command on the seeded Host context using Cordis optional `ctx.inject(['commands'], ...)` and
 * the real {@link createReadinessQualificationController} wired to concrete Darwin OS/fixture ops.
 *
 * Returns `false` as a complete no-op on every ordinary production build (where sealed
 * `manifest.json` lacks `sealedDiagnosticProfile: 'p0-two-window-fixture-v1'` or keeps
 * default-off policy). Writable profile configs and ambient environment variables can NEVER
 * activate this hook.
 * @param ctx - Cordis plugin context hosting optional `commands`.
 * @param readinessService - private readiness-only service (distinct from default-off `ctx.desktopAssist`).
 * @param options - executable path, Harness home resolver, signing config, and optional OS edge.
 * @returns `true` if the optional `commands` injection child was attached; `false` otherwise.
 */
export function mountReadinessQualificationHook(
  ctx: Context,
  readinessService: QualificationHostService,
  options: {
    readonly execPath: string
    readonly dshHome: () => string
    readonly signingMode?: AssistSigningVerificationMode
    readonly expectedTeamId?: string
    readonly fixtureSigningTeam?: string
    readonly locale?: 'en' | 'zh'
    readonly osEdge?: Partial<QualificationOsEdge>
  },
): boolean {
  const sealed = deriveSealedAppBundlePaths(options.execPath)
  if (sealed === undefined) return false
  if (loadSealedDiagnosticProfile(sealed.manifestPath) !== ASSIST_READINESS_DIAGNOSTIC_PROFILE) {
    return false
  }
  if (!isSealedReadinessDiagnosticPolicy(readinessService.policy)) {
    return false
  }

  const signingMode = options.signingMode ?? 'internal-adhoc'
  const sessionBuildIdentity = inspectSealedBuildIdentity(
    sealed,
    signingMode,
    options.expectedTeamId,
    options.osEdge,
  )
  const accumulator = createQualificationSessionAccumulator(sessionBuildIdentity)
  const disposeAc = new AbortController()
  const activeRuns = new Set<Promise<unknown>>()
  ctx.effect(() => async () => {
    disposeAc.abort()
    await Promise.allSettled([...activeRuns])
    accumulator.clear()
  }, 'desktop-operation.assist-p0-qualification-lifecycle')

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      definitionId: ASSIST_QUALIFY_COMMAND_DEFINITION_ID,
      name: 'assist-p0-qualify',
      description: 'Internal-readiness P0 qualification against pinned disposable two-window fixture only.',
      input: { hint: 'status | summary | <line266-scenario-id>' },
      recordInput: false,
      handler: async (invocation): Promise<CommandResult> => {
        const combinedSignal = AbortSignal.any([invocation.signal, disposeAc.signal])
        if (combinedSignal.aborted) {
          return {
            kind: 'error',
            text: JSON.stringify({ status: 'failed', detail: 'desktop-assist-qualification: command cancelled before execution' }),
          }
        }
        const liveProfile = loadSealedDiagnosticProfile(sealed.manifestPath)
        const liveBuildIdentity = inspectSealedBuildIdentity(
          sealed,
          signingMode,
          options.expectedTeamId,
          options.osEdge,
        )
        const buildDrifted = liveProfile !== ASSIST_READINESS_DIAGNOSTIC_PROFILE
          || liveBuildIdentity.appVersion !== sessionBuildIdentity.appVersion
          || liveBuildIdentity.signingMode !== sessionBuildIdentity.signingMode
          || liveBuildIdentity.helperCdHash !== sessionBuildIdentity.helperCdHash
          || liveBuildIdentity.teamId !== sessionBuildIdentity.teamId
          || liveBuildIdentity.manifestVerified !== sessionBuildIdentity.manifestVerified
          || liveBuildIdentity.allowTestHarness !== sessionBuildIdentity.allowTestHarness
        if (buildDrifted) {
          accumulator.clear()
          return {
            kind: 'error',
            text: JSON.stringify({
              status: 'failed',
              detail: 'desktop-assist-qualification: mounted readiness build identity drifted since Host startup; session accumulator cleared — restart Host from the exact signed build before qualifying',
              expectedBuild: sessionBuildIdentity,
              observedBuild: liveBuildIdentity,
            }),
          }
        }
        const token = invocation.rawInput.trim()
        if (token === 'summary') {
          return {
            kind: 'success',
            text: JSON.stringify(accumulator.getSummary()),
          }
        }
        if (token === '' || token === 'status') {
          const readiness = readinessService.inspectCarrierReadiness(signingMode, options.expectedTeamId)
          const diag = readinessService.runInstalledDiagnostic(signingMode)
          return {
            kind: 'success',
            text: JSON.stringify({
              profile: ASSIST_READINESS_DIAGNOSTIC_PROFILE,
              pinnedFixture: QUALIFICATION_FIXTURE_BUNDLE_ID,
              scenarios: QUALIFICATION_SCENARIO_IDS,
              buildIdentity: liveBuildIdentity,
              readiness,
              diagnostic: diag,
              summary: accumulator.getSummary(),
            }),
          }
        }
        const scenarioId = parseQualificationScenarioId(token)
        if (scenarioId === undefined) {
          return {
            kind: 'error',
            text: `desktop-assist-qualification: unknown scenario '${token}'; allowed values are 'status', 'summary', or one of: ${QUALIFICATION_SCENARIO_IDS.join(', ')}`,
          }
        }
        const controller = buildControllerForSealed(sealed, readinessService, { ...options, accumulator })
        const runPromise = (async () => {
          try {
            return await controller.runScenario(scenarioId, { signal: combinedSignal })
          } finally {
            await controller.awaitPendingCleanups()
          }
        })()
        activeRuns.add(runPromise)
        try {
          const verdict = await runPromise
          return {
            kind: verdict.status === 'passed' ? 'success' : 'error',
            text: JSON.stringify(verdict),
          }
        } finally {
          activeRuns.delete(runPromise)
        }
      },
    }), 'desktop-operation.assist-p0-qualification')
  })
  return true
}

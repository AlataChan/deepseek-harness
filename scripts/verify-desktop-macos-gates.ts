/**
 * Packaging and CI verification gates for macOS desktop builds and Octopus Desktop Assistance P0.
 *
 * Separates pre-sign prepare readiness (ad-hoc), mounted verification (explicit mode and
 * Developer ID Team ID without defaulting from app metadata), payload absence checks for
 * `excluded-baseline` / `download-prep`, and strict noninteractive smoke vs full P0 qualification.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateReleaseManifest, payloadDigest, type DesktopReleaseManifest } from './desktop-release-manifest.ts'
import {
  CUA_DRIVER_UPSTREAM_TEAM_ID,
  prepareVerifiedCuaDriver,
  readMachOArchitectures,
  verifyPreparedCuaDriverRoot,
  type MacosArch,
  type PreparedCuaDriverResult,
  type SpawnSyncLike,
} from './prepare-cua-driver-macos.ts'
import { verifyDesktopBundleSignatures } from './sign-desktop-macos.ts'
import { assertArtifactBytes, verifyNativeSignatures } from './verify-desktop-release.ts'

export { readMachOArchitectures, type MacosArch, type SpawnSyncLike }

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALLED_VERIFIER_SCRIPT = join(REPO_ROOT, 'scripts/verify-desktop-operation-macos-installed.mjs')
const SEED_PLUGIN_SCRIPT = join(REPO_ROOT, 'scripts/seed-desktop-profile-plugin.mjs')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'

/** Verification phase for macOS desktop bundle checks. */
export type MacosVerifyPhase = 'prepare' | 'mounted'

/** Expected build signing mode for macOS desktop artifacts. */
export type MacosBuildMode = 'internal' | 'public'

/** Supported macOS Cua staging modes. */
export type MacosCuaMode = 'bundled' | 'download-prep' | 'excluded-baseline'

/** Installed desktop-assist verification suite selection. */
export type AssistVerificationSuite = 'smoke' | 'qualification'

/** Exact noninteractive case catalogue required for `--assist-smoke`. */
export const ASSIST_SMOKE_REQUIRED_CASE_IDS = [
  'seal-and-production-manifest',
  'sealed-harness-esm-import',
  'untrusted-direct-entry-refusal',
  'capture-mask-geometry-selftest',
  'diagnostic-attribution-suite',
  'permission-probe',
  'app-wide-single-helper-closure',
  'seeded-host-default-off-and-cold-history',
  'seeded-offline-companion-roster',
  'single-home-companion-worker-cold-restart',
  'sealed-cordis-worker-e2e-and-jsonl-readback',
  'supervisor-corrupt-teardown-refusal',
  'supervisor-untrusted-helper-path-refusal',
  'setpgid-exec-negative-fd-and-path-refusal',
  'seeded-speech-sensevoice-resolution-and-coexistence',
] as const

/** Additional interactive/TCC/hardware case IDs required for full P0 `--assist-only` qualification. */
export const ASSIST_QUALIFICATION_EXTRA_CASE_IDS = [
  'line266-human-origin-native-start-and-two-window-edit',
  'line266-human-origin-guide-next-and-takeover-resume',
  'line266-tcc-permission-permutations-and-revocation',
  'line266-dual-display-and-two-session-isolation',
  'line266-tauri-shell-hang-and-crash-recovery',
  'line266-delayed-setter-and-user-interference',
] as const

/** Full P0 qualification case catalogue required for `--assist-only`. */
export const ASSIST_QUALIFICATION_REQUIRED_CASE_IDS = [
  ...ASSIST_SMOKE_REQUIRED_CASE_IDS,
  ...ASSIST_QUALIFICATION_EXTRA_CASE_IDS,
] as const

/** Output prefix emitted by `--assist-smoke`. */
export const ASSIST_SMOKE_SUMMARY_PREFIX = 'macos-installed-assist-smoke: '

/** Output prefix emitted by `--assist-only`. */
export const ASSIST_QUALIFICATION_SUMMARY_PREFIX = 'macos-installed-assist: '

/** Expected sealed diagnostic profile name for local internal operator-readiness builds. */
export const OPERATOR_READINESS_PROFILE = 'p0-two-window-fixture-v1'

/** Expected bundle identifier for the sealed disposable two-window fixture app. */
export const OPERATOR_READINESS_FIXTURE_BUNDLE_ID = 'dev.octopus.assist.two-window-fixture'

/** Expected short/bundle version for the sealed disposable two-window fixture app. */
export const OPERATOR_READINESS_FIXTURE_VERSION = '1.0'

/** Expected executable and bundle name for the sealed disposable two-window fixture app. */
export const OPERATOR_READINESS_FIXTURE_NAME = 'OctopusTwoWindowFixture'

/** Exact AXTextField control identifiers permitted by the operator-readiness sealed policy. */
export const OPERATOR_READINESS_FIXTURE_CONTROL_IDS = [
  'fixture-dept-field',
  'fixture-contact-field',
  'fixture-notes-field',
] as const

/** Exact approved route permitted by the operator-readiness sealed policy. */
export const OPERATOR_READINESS_APPROVED_ROUTE = {
  providerId: 'deepseek-official',
  modelId: 'deepseek-flash',
  endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
  adapterId: 'llm-deepseek',
  credentialRef: 'DEEPSEEK_API_KEY',
  allowLoopbackHttp: false,
} as const

/** Exact 7 manifest file keys required in an operator-readiness `manifest.json`. */
export const OPERATOR_READINESS_MANIFEST_REQUIRED_FILES = [
  'locales/en.json',
  'locales/zh.json',
  '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js',
  '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js',
  'fixture/two-window-fixture.swift',
  'fixture/OctopusTwoWindowFixture.app/Contents/Info.plist',
  'fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture',
] as const

/** Relative manifest key for the compiled and ad-hoc signed fixture executable. */
export const OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY = 'fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture'

/** Resolved verification phase, signing mode, and Cua staging mode. */
export interface MacosVerificationContext {
  readonly phase: MacosVerifyPhase
  readonly mode: MacosBuildMode
  readonly teamId?: string
  readonly cuaMode: MacosCuaMode
  readonly assistSigningMode: 'internal-adhoc' | 'public-developer-id'
  readonly operatorReadiness: boolean
}

/** Result of checking an ordinary or public bundle for operator-readiness residue. */
export interface OperatorReadinessResidueReport {
  readonly ok: boolean
  readonly violations: readonly string[]
}

/** Validated identity facts for a sealed internal operator-readiness `.app` bundle. */
export interface OperatorReadinessVerification {
  readonly ok: true
  readonly profile: typeof OPERATOR_READINESS_PROFILE
  readonly appPath: string
  readonly appPayloadSha256: string
  readonly manifestSha256: string
  readonly cuaMode: 'bundled' | 'download-prep'
  readonly fixtureAppPath: string
  readonly fixtureExePath: string
  readonly fixtureBundleId: typeof OPERATOR_READINESS_FIXTURE_BUNDLE_ID
  readonly fixtureVersion: typeof OPERATOR_READINESS_FIXTURE_VERSION
  readonly fixtureSigningTeam: 'adhoc'
  readonly fixtureArch: 'arm64'
  readonly fixtureExeSha256: string
  readonly fixtureAppCdHash: string
  readonly fixtureExeCdHash: string
}

/** Private, non-distributable receipt recorded for a verified local operator-readiness `.app`. */
export interface OperatorReadinessReceipt {
  readonly schemaVersion: 1
  readonly readiness: 'operator-readiness-v1'
  readonly distributable: false
  readonly promotableToDmg: false
  readonly qualifiedForP0: false
  readonly architecture: 'arm64'
  readonly mode: 'internal'
  readonly cuaMode: 'bundled' | 'download-prep'
  readonly sealedDiagnosticProfile: typeof OPERATOR_READINESS_PROFILE
  readonly appPath: string
  readonly appPayloadSha256: string
  readonly manifestSha256: string
  readonly fixtureAppPath: string
  readonly fixtureBundleId: typeof OPERATOR_READINESS_FIXTURE_BUNDLE_ID
  readonly fixtureVersion: typeof OPERATOR_READINESS_FIXTURE_VERSION
  readonly fixtureSigningTeam: 'adhoc'
  readonly fixtureArch: 'arm64'
  readonly fixtureExeSha256: string
  readonly fixtureAppCdHash: string
  readonly fixtureExeCdHash: string
  readonly assistSmokeVerified: true
  readonly assistSmokeCaseCount: number
  readonly assistSmokeCaseIds: readonly string[]
}

/** Result of verifying absent or required payload files for a Cua mode. */
export interface PayloadAbsenceReport {
  readonly ok: boolean
  readonly cuaMode: MacosCuaMode
  readonly arch: MacosArch
  readonly violations: readonly string[]
}

/** Validated summary parsed from `--assist-smoke` or `--assist-only`. */
export interface ValidatedAssistSummary {
  readonly suite: AssistVerificationSuite
  readonly qualifiedForP0: boolean
  readonly ok: true
  readonly executed: number
  readonly passed: number
  readonly failed: 0
  readonly skipped: 0
  readonly requiredSkipped: 0
  readonly caseIds: readonly string[]
}

/** Aggregated result from installed macOS verification gates. */
export interface InstalledMacosGatesResult {
  readonly ok: true
  readonly cuaMode: MacosCuaMode
  readonly arch: MacosArch
  readonly mode: MacosBuildMode
  readonly qualifiedForP0: boolean
  readonly downloadPrepDriverStagedAndSigned: boolean | null
  readonly downloadPrepDriverQualified: boolean | null
  readonly downloadPrepDriverVerified: boolean | null
  readonly downloadPrepDriverArchLimit: string | null
  readonly legacyCuaVerified: boolean
  readonly offlineAgentDesktopVerified: boolean
  readonly assistSummary: ValidatedAssistSummary | null
}

/** Output prefix emitted by the installed Cua verifier. */
export const INSTALLED_CUA_SUMMARY_PREFIX = 'macos-installed-cua OK: '

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePhase(raw: string): MacosVerifyPhase {
  if (raw === 'prepare' || raw === 'mounted') return raw
  throw new Error(`Invalid macOS verification phase: ${raw} (expected prepare|mounted)`)
}

function parseBuildMode(raw: string): MacosBuildMode {
  if (raw === 'internal' || raw === 'public') return raw
  throw new Error(`Invalid macOS verification mode: ${raw} (expected internal|public)`)
}

function parseCuaMode(raw: string): MacosCuaMode {
  if (raw === 'bundled' || raw === 'download-prep' || raw === 'excluded-baseline') return raw
  throw new Error(`Invalid macOS Cua mode: ${raw} (expected bundled|download-prep|excluded-baseline)`)
}

function parseArch(raw: string): MacosArch {
  if (raw === 'arm64' || raw === 'x64') return raw
  throw new Error(`Invalid macOS architecture: ${raw} (expected arm64|x64)`)
}

function validatePublicTeamId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || /\s|"|'/.test(trimmed)) {
    throw new Error('Mounted public verification requires an explicit Developer ID Team ID (DSH_MAC_TEAM_ID)')
  }
  return trimmed
}

function rejectConflictingOperatorEnv(env: NodeJS.ProcessEnv): void {
  const buildMode = env.DSH_DESKTOP_BUILD_MODE?.trim() || ''
  if (buildMode && buildMode !== 'internal') {
    throw new Error(`Operator-readiness verification conflicts with DSH_DESKTOP_BUILD_MODE=${buildMode}`)
  }
  const verifyPhase = env.DSH_DESKTOP_VERIFY_PHASE?.trim() || ''
  if (verifyPhase && verifyPhase !== 'prepare') {
    throw new Error(`Operator-readiness verification conflicts with DSH_DESKTOP_VERIFY_PHASE=${verifyPhase}`)
  }
  const verifyMode = env.DSH_DESKTOP_VERIFY_MODE?.trim() || ''
  if (verifyMode && verifyMode !== 'internal') {
    throw new Error(`Operator-readiness verification conflicts with DSH_DESKTOP_VERIFY_MODE=${verifyMode}`)
  }
  const buildArch = env.DSH_BUILD_ARCH?.trim() || ''
  if (buildArch && buildArch !== 'arm64') {
    throw new Error(`Operator-readiness verification conflicts with DSH_BUILD_ARCH=${buildArch}`)
  }
  const releaseOp = env.DSH_RELEASE_OPERATION?.trim() || ''
  if (releaseOp) {
    throw new Error(`Operator-readiness verification is forbidden during release operation DSH_RELEASE_OPERATION=${releaseOp}`)
  }
  const cuaMode = env.DSH_DESKTOP_CUA_MODE?.trim() || ''
  if (cuaMode === 'excluded-baseline') {
    throw new Error('Operator-readiness verification conflicts with DSH_DESKTOP_CUA_MODE=excluded-baseline')
  }
  const ciFlag = (env.CI ?? '').trim().toLowerCase()
  const ghFlag = (env.GITHUB_ACTIONS ?? '').trim().toLowerCase()
  if (ciFlag === 'true' || ciFlag === '1' || ghFlag === 'true' || ghFlag === '1') {
    throw new Error('Operator-readiness verification is strictly local and forbidden under CI/GITHUB_ACTIONS')
  }
}

/**
 * Resolve verification phase, expected signing mode, Team ID, and Cua staging mode from explicit
 * arguments and trusted process environment variables, never from bundled app metadata.
 * @param input - explicit CLI options and process environment.
 * @returns validated verification context.
 */
export function resolveMacosVerificationContext(input: {
  readonly phase?: string
  readonly mode?: string
  readonly teamId?: string
  readonly cuaMode?: string
  readonly operatorReadiness?: boolean
  readonly env?: NodeJS.ProcessEnv
} = {}): MacosVerificationContext {
  const env = input.env ?? process.env
  const operatorReadiness = input.operatorReadiness === true
  const explicitPhase = input.phase?.trim() || env.DSH_DESKTOP_VERIFY_PHASE?.trim() || ''
  const releaseOp = env.DSH_RELEASE_OPERATION?.trim() || ''
  const envBuildMode = env.DSH_DESKTOP_BUILD_MODE?.trim() || ''

  if (operatorReadiness) {
    rejectConflictingOperatorEnv(env)
    const explicitOpPhase = input.phase?.trim() || ''
    if (!explicitOpPhase) {
      throw new Error('Operator-readiness verification requires explicit --phase prepare (environment-only phase is not accepted)')
    }
    const opPhase = parsePhase(explicitOpPhase)
    const explicitOpMode = input.mode?.trim() || ''
    if (!explicitOpMode) {
      throw new Error('Operator-readiness verification requires explicit --mode internal (environment-only mode is not accepted)')
    }
    const opMode = parseBuildMode(explicitOpMode)
    if (opPhase !== 'prepare' || opMode !== 'internal') {
      throw new Error('Operator-readiness verification is permitted only in internal prepare-only phase (never mounted or public)')
    }
    if (input.teamId?.trim()) {
      throw new Error('Operator-readiness verification forbids a public Developer ID Team ID')
    }
    const explicitOpCua = input.cuaMode?.trim() || ''
    if (!explicitOpCua) {
      throw new Error('Operator-readiness verification requires explicit --cua-mode bundled|download-prep (environment-only Cua mode is not accepted)')
    }
    const opCuaMode = parseCuaMode(explicitOpCua)
    if (opCuaMode === 'excluded-baseline') {
      throw new Error('Operator-readiness verification requires an assistance-bearing payload (bundled or download-prep), never excluded-baseline')
    }
    const envCuaMode = env.DSH_DESKTOP_CUA_MODE?.trim() || ''
    if (envCuaMode && envCuaMode !== opCuaMode) {
      throw new Error(`Operator-readiness verification conflicts with DSH_DESKTOP_CUA_MODE=${envCuaMode} (expected ${opCuaMode})`)
    }
    return {
      phase: 'prepare',
      mode: 'internal',
      cuaMode: opCuaMode,
      assistSigningMode: 'internal-adhoc',
      operatorReadiness: true,
    }
  }

  const phase: MacosVerifyPhase = explicitPhase
    ? parsePhase(explicitPhase)
    : (releaseOp || envBuildMode === 'public' ? 'mounted' : 'prepare')

  const rawCuaMode = input.cuaMode?.trim() || env.DSH_DESKTOP_CUA_MODE?.trim() || 'bundled'
  const cuaMode = parseCuaMode(rawCuaMode)

  const explicitMode = input.mode?.trim() || env.DSH_DESKTOP_VERIFY_MODE?.trim() || ''
  let mode: MacosBuildMode
  if (phase === 'prepare') {
    mode = explicitMode ? parseBuildMode(explicitMode) : 'internal'
    if (mode === 'public') {
      throw new Error('Pre-sign prepare readiness runs with ad-hoc signing (internal) before credentials are imported and cannot use public mode')
    }
  } else {
    const resolvedMode = explicitMode || envBuildMode || (releaseOp ? 'public' : '')
    if (!resolvedMode) {
      throw new Error('Mounted verification requires an explicit signing mode (internal or public); never defaults to ad-hoc')
    }
    mode = parseBuildMode(resolvedMode)
  }

  const teamId = mode === 'public'
    ? validatePublicTeamId(input.teamId ?? env.DSH_MAC_TEAM_ID)
    : undefined

  return {
    phase,
    mode,
    ...(teamId === undefined ? {} : { teamId }),
    cuaMode,
    assistSigningMode: mode === 'public' ? 'public-developer-id' : 'internal-adhoc',
    operatorReadiness: false,
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function assertInsideRoot(rootReal: string, targetPath: string, label: string): string {
  const targetReal = realpathSync(targetPath)
  const rel = relative(rootReal, targetReal)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new Error(`${label} escapes application bundle root: ${targetPath}`)
  }
  return targetReal
}

function parseSimpleXmlPlistStrings(plistContent: string, plistPath: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>()
  const pairRe = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g
  for (const match of plistContent.matchAll(pairRe)) {
    const key = match[1]?.trim() ?? ''
    const value = match[2] ?? ''
    if (!key) continue
    if (entries.has(key)) {
      throw new Error(`Duplicate Info.plist key "${key}" in ${plistPath}`)
    }
    entries.set(key, value)
  }
  return entries
}

/**
 * Validate a parsed operator-readiness `manifest.json` object against the exact pinned
 * disposable two-window fixture policy (`p0-two-window-fixture-v1`) with ad-hoc fixture signing,
 * three `AXTextField` control identifiers, image assistance disabled, and the single canonical HTTPS route.
 * @param parsed - parsed `manifest.json` JSON value.
 * @returns validated manifest `files` SHA-256 map.
 */
export function validateReadinessManifestObject(parsed: unknown): Readonly<Record<string, string>> {
  if (!isPlainRecord(parsed)) {
    throw new Error('Operator-readiness manifest.json must be a JSON object')
  }
  const allowedTopKeys = new Set(['schemaVersion', 'sealedDiagnosticProfile', 'sealedPolicy', 'files'])
  for (const key of Object.keys(parsed)) {
    if (!allowedTopKeys.has(key)) {
      throw new Error(`Operator-readiness manifest.json contains unexpected top-level key: ${key}`)
    }
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Operator-readiness manifest.json requires schemaVersion=1 (got ${String(parsed.schemaVersion)})`)
  }
  if (parsed.sealedDiagnosticProfile !== OPERATOR_READINESS_PROFILE) {
    throw new Error(
      `Operator-readiness manifest.json requires sealedDiagnosticProfile="${OPERATOR_READINESS_PROFILE}" (got ${String(parsed.sealedDiagnosticProfile)})`,
    )
  }
  if (!isPlainRecord(parsed.sealedPolicy)) {
    throw new Error('Operator-readiness manifest.json missing sealedPolicy object')
  }
  const policy = parsed.sealedPolicy
  const allowedPolicyKeys = new Set(['guideEnabled', 'editEnabled', 'imageAssistEnabled', 'editAllowlist', 'approvedRoutes'])
  for (const key of Object.keys(policy)) {
    if (!allowedPolicyKeys.has(key)) {
      throw new Error(`Operator-readiness sealedPolicy contains unexpected key: ${key}`)
    }
  }
  if (policy.guideEnabled !== true || policy.editEnabled !== true || policy.imageAssistEnabled !== false) {
    throw new Error(
      `Operator-readiness sealedPolicy must set guideEnabled=true, editEnabled=true, imageAssistEnabled=false (got guide=${String(policy.guideEnabled)}, edit=${String(policy.editEnabled)}, image=${String(policy.imageAssistEnabled)})`,
    )
  }

  if (!Array.isArray(policy.editAllowlist) || policy.editAllowlist.length !== OPERATOR_READINESS_FIXTURE_CONTROL_IDS.length) {
    throw new Error(
      `Operator-readiness sealedPolicy.editAllowlist must contain exactly ${String(OPERATOR_READINESS_FIXTURE_CONTROL_IDS.length)} fixture control rules`,
    )
  }
  const allowedRuleKeys = new Set(['bundleId', 'signingTeam', 'minVersion', 'maxVersion', 'controlRole', 'controlIdentifier'])
  const expectedControls = new Set<string>(OPERATOR_READINESS_FIXTURE_CONTROL_IDS)
  const seenControls = new Set<string>()
  for (const rawRule of policy.editAllowlist) {
    if (!isPlainRecord(rawRule)) {
      throw new Error('Operator-readiness editAllowlist entry must be an object')
    }
    for (const key of Object.keys(rawRule)) {
      if (!allowedRuleKeys.has(key)) {
        throw new Error(`Operator-readiness editAllowlist entry contains unexpected key: ${key}`)
      }
    }
    if (
      rawRule.bundleId !== OPERATOR_READINESS_FIXTURE_BUNDLE_ID
      || rawRule.signingTeam !== 'adhoc'
      || rawRule.minVersion !== OPERATOR_READINESS_FIXTURE_VERSION
      || rawRule.maxVersion !== OPERATOR_READINESS_FIXTURE_VERSION
      || rawRule.controlRole !== 'AXTextField'
      || typeof rawRule.controlIdentifier !== 'string'
      || !expectedControls.has(rawRule.controlIdentifier)
    ) {
      throw new Error(`Operator-readiness editAllowlist entry rejected (must pin adhoc ${OPERATOR_READINESS_FIXTURE_BUNDLE_ID} v1.0 AXTextField): ${JSON.stringify(rawRule)}`)
    }
    if (seenControls.has(rawRule.controlIdentifier)) {
      throw new Error(`Duplicate operator-readiness editAllowlist controlIdentifier: ${rawRule.controlIdentifier}`)
    }
    seenControls.add(rawRule.controlIdentifier)
  }
  for (const requiredControl of OPERATOR_READINESS_FIXTURE_CONTROL_IDS) {
    if (!seenControls.has(requiredControl)) {
      throw new Error(`Operator-readiness editAllowlist missing required controlIdentifier: ${requiredControl}`)
    }
  }

  if (!Array.isArray(policy.approvedRoutes) || policy.approvedRoutes.length !== 1) {
    throw new Error('Operator-readiness sealedPolicy.approvedRoutes must contain exactly 1 canonical HTTPS DeepSeek route')
  }
  const rawRoute: unknown = policy.approvedRoutes[0]
  if (!isPlainRecord(rawRoute)) {
    throw new Error('Operator-readiness approvedRoutes[0] must be an object')
  }
  const allowedRouteKeys = new Set(['providerId', 'modelId', 'endpointUrl', 'adapterId', 'credentialRef', 'allowLoopbackHttp'])
  for (const key of Object.keys(rawRoute)) {
    if (!allowedRouteKeys.has(key)) {
      throw new Error(`Operator-readiness approvedRoutes[0] contains unexpected key: ${key}`)
    }
  }
  if (
    rawRoute.providerId !== OPERATOR_READINESS_APPROVED_ROUTE.providerId
    || rawRoute.modelId !== OPERATOR_READINESS_APPROVED_ROUTE.modelId
    || rawRoute.endpointUrl !== OPERATOR_READINESS_APPROVED_ROUTE.endpointUrl
    || rawRoute.adapterId !== OPERATOR_READINESS_APPROVED_ROUTE.adapterId
    || rawRoute.credentialRef !== OPERATOR_READINESS_APPROVED_ROUTE.credentialRef
    || rawRoute.allowLoopbackHttp !== false
  ) {
    throw new Error(`Operator-readiness approvedRoutes[0] does not match fixed canonical HTTPS DeepSeek route: ${JSON.stringify(rawRoute)}`)
  }

  if (!isPlainRecord(parsed.files)) {
    throw new Error('Operator-readiness manifest.json missing files map')
  }
  const expectedFiles = new Set<string>(OPERATOR_READINESS_MANIFEST_REQUIRED_FILES)
  const filesRecord: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed.files)) {
    if (!expectedFiles.has(key)) {
      throw new Error(`Operator-readiness manifest.json contains unexpected files entry: ${key}`)
    }
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
      throw new Error(`Operator-readiness manifest.json has invalid SHA-256 for ${key}`)
    }
    filesRecord[key] = value
  }
  for (const requiredKey of OPERATOR_READINESS_MANIFEST_REQUIRED_FILES) {
    if (filesRecord[requiredKey] === undefined) {
      throw new Error(`Operator-readiness manifest.json missing required files entry: ${requiredKey}`)
    }
  }
  return filesRecord
}

/**
 * Statically verify that an ordinary or public `.app` bundle carries ZERO operator-readiness
 * policy fields, disposable fixture bundles/sources, or `.operator-readiness.json` receipts.
 * Safe to execute while a signing keychain is present (zero bundled code execution).
 * @param app - path to `.app` bundle.
 * @returns residue check report.
 */
export function verifyNoOperatorReadinessResidue(app: string): OperatorReadinessResidueReport {
  const root = resolve(app)
  const violations: string[] = []
  const receiptPath = `${root}.operator-readiness.json`
  try {
    lstatSync(receiptPath)
    violations.push(`Operator-readiness receipt present on ordinary/public bundle: ${receiptPath}`)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }

  if (!existsSync(root)) {
    violations.push(`Application bundle not found: ${root}`)
    return { ok: false, violations }
  }

  const fixtureDir = join(root, 'Contents/Resources/resources/assist/fixture')
  try {
    lstatSync(fixtureDir)
    violations.push(`Operator-readiness fixture directory/entry present on ordinary/public bundle: ${fixtureDir}`)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }

  const canonicalManifestPath = join(root, 'Contents/Resources/resources/assist/manifest.json')
  const inspectManifest = (manifestPath: string, isCanonical: boolean): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      if (isCanonical) {
        violations.push(`Unreadable assist manifest.json (${manifestPath}): ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (isPlainRecord(parsed)) {
      for (const forbiddenKey of ['sealedDiagnosticProfile', 'sealedPilotProfile', 'sealedPolicy', 'sealedDiagnosticPolicy'] as const) {
        if (forbiddenKey in parsed && parsed[forbiddenKey] !== undefined) {
          violations.push(`Ordinary/public assist manifest.json must not contain ${forbiddenKey} (${manifestPath})`)
        }
      }
      if (isPlainRecord(parsed.files)) {
        for (const fileKey of Object.keys(parsed.files)) {
          if (fileKey.startsWith('fixture/') || fileKey.includes(OPERATOR_READINESS_FIXTURE_NAME) || fileKey.includes('two-window-fixture')) {
            violations.push(`Ordinary/public assist manifest.json must not reference fixture file "${fileKey}" (${manifestPath})`)
          }
        }
      }
    }
  }

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if (
        entry === `${OPERATOR_READINESS_FIXTURE_NAME}.app`
        || entry === OPERATOR_READINESS_FIXTURE_NAME
        || entry === 'two-window-fixture.swift'
      ) {
        violations.push(`Operator-readiness fixture artifact present on ordinary/public bundle: ${full}`)
      }
      if (entry === 'manifest.json' && st.isFile()) {
        inspectManifest(full, full === canonicalManifestPath)
      }
      if (st.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(root)

  return {
    ok: violations.length === 0,
    violations,
  }
}

function assertCuaModePayloadMatches(root: string, cuaMode: 'bundled' | 'download-prep', arch: MacosArch): void {
  const nativeDir = join(root, 'Contents/Resources/resources/profile-plugins', PLUGIN_NAME, 'native')
  if (cuaMode === 'bundled') {
    const cuaBin = join(nativeDir, 'cua-driver')
    if (!existsSync(cuaBin) || lstatSync(cuaBin).isSymbolicLink() || !statSync(cuaBin).isFile()) {
      throw new Error(`Operator-readiness bundled mode requires staged cua-driver at ${cuaBin}`)
    }
  } else {
    const absence = verifyPayloadAbsence(root, 'download-prep', arch)
    if (!absence.ok) {
      throw new Error(`Operator-readiness download-prep payload mismatch:\n${absence.violations.join('\n')}`)
    }
  }
}

function resolveSafeOperatorReceiptPath(app: string): { readonly root: string; readonly receiptPath: string } {
  const root = resolve(app)
  const parentDir = dirname(root)
  const appName = basename(root)
  if (!appName || appName === '.' || appName === '..') {
    throw new Error(`Invalid operator-readiness application path: ${app}`)
  }
  const parentStat = lstatSync(parentDir)
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Operator-readiness parent directory must be a physical directory, not a symlink: ${parentDir}`)
  }
  const appStat = lstatSync(root)
  if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
    throw new Error(`Operator-readiness application bundle must be a physical directory, not a symlink: ${root}`)
  }
  const receiptPath = join(parentDir, `${appName}.operator-readiness.json`)
  if (dirname(receiptPath) !== parentDir || basename(receiptPath) !== `${appName}.operator-readiness.json`) {
    throw new Error(`Refusing unexpected operator-readiness receipt path: ${receiptPath}`)
  }
  return { root, receiptPath }
}

/**
 * Verify a local internal `arm64` operator-readiness `.app` bundle: validates explicit local
 * `prepare` + `internal` context (no hidden defaults or env-only fallback), exact pinned readiness
 * `manifest.json` policy and all 7 sealed file SHA-256 digests (including the compiled ad-hoc signed
 * `OctopusTwoWindowFixture` binary), enforces exact single-slice `arm64` Mach-O architecture, exact
 * `Info.plist`, matching Cua mode payload, strict ad-hoc `codesign` signatures on both fixture `.app`
 * and fixture executable (rejecting any non-adhoc Team ID), and rejects any promotable `.prepared.json` seal.
 * @param app - path to assembled local operator-readiness `.app` bundle.
 * @param options - explicit phase/mode/arch/cuaMode context, env, and optional injectable spawn runner.
 * @returns verified operator-readiness identity facts.
 */
export function verifyOperatorReadinessBundle(
  app: string,
  options: {
    readonly phase: MacosVerifyPhase
    readonly mode: MacosBuildMode
    readonly arch: MacosArch
    readonly cuaMode: MacosCuaMode
    readonly env?: NodeJS.ProcessEnv
    readonly runSpawn?: SpawnSyncLike
  },
): OperatorReadinessVerification {
  const ctx = resolveMacosVerificationContext({
    phase: options.phase,
    mode: options.mode,
    cuaMode: options.cuaMode,
    operatorReadiness: true,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const arch = parseArch(options.arch)
  const cuaMode = ctx.cuaMode
  if (arch !== 'arm64') {
    throw new Error(`Operator-readiness bundle verification requires arm64 (got ${arch})`)
  }
  if (cuaMode === 'excluded-baseline') {
    throw new Error('Operator-readiness bundle verification is forbidden in excluded-baseline mode')
  }

  const root = resolve(app)
  if (!existsSync(root)) {
    throw new Error(`Operator-readiness application bundle not found: ${root}`)
  }
  const { root: verifiedRoot } = resolveSafeOperatorReceiptPath(root)
  const preparedSealPath = `${verifiedRoot}.prepared.json`
  try {
    lstatSync(preparedSealPath)
    throw new Error(`Operator-readiness bundle must not carry a promotable preparation seal: ${preparedSealPath}`)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }

  assertCuaModePayloadMatches(verifiedRoot, cuaMode, arch)

  const rootReal = realpathSync(root)
  const assistDir = join(root, 'Contents/Resources/resources/assist')
  const manifestPath = join(assistDir, 'manifest.json')
  if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error(`Operator-readiness manifest.json missing or symlinked: ${manifestPath}`)
  }
  const manifestBytes = readFileSync(manifestPath)
  const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
  const filesMap = validateReadinessManifestObject(JSON.parse(manifestBytes.toString('utf8')))

  for (const [relPath, expectedSha] of Object.entries(filesMap)) {
    const absTarget = resolve(assistDir, relPath)
    if (!existsSync(absTarget) || lstatSync(absTarget).isSymbolicLink() || !statSync(absTarget).isFile()) {
      throw new Error(`Operator-readiness manifest target missing or invalid file: ${relPath} (${absTarget})`)
    }
    assertInsideRoot(rootReal, absTarget, `Manifest file ${relPath}`)
    const actualSha = sha256File(absTarget)
    if (actualSha !== expectedSha) {
      throw new Error(`Operator-readiness manifest SHA-256 mismatch for ${relPath}: expected ${expectedSha}, got ${actualSha}`)
    }
  }
  const fixtureExeSha256 = filesMap[OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY]
  if (fixtureExeSha256 === undefined) {
    throw new Error(`Operator-readiness manifest.json missing ${OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY}`)
  }

  const expectedFixtureApp = join(assistDir, 'fixture', `${OPERATOR_READINESS_FIXTURE_NAME}.app`)
  const expectedFixtureExe = join(expectedFixtureApp, 'Contents/MacOS', OPERATOR_READINESS_FIXTURE_NAME)
  const expectedFixtureSwift = join(assistDir, 'fixture', 'two-window-fixture.swift')
  const expectedFixturePlist = join(expectedFixtureApp, 'Contents/Info.plist')

  const foundFixtureApps: string[] = []
  const foundFixtureExes: string[] = []
  const foundFixtureSwifts: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if (entry === `${OPERATOR_READINESS_FIXTURE_NAME}.app`) foundFixtureApps.push(full)
      if (entry === OPERATOR_READINESS_FIXTURE_NAME) foundFixtureExes.push(full)
      if (entry === 'two-window-fixture.swift') foundFixtureSwifts.push(full)
      if (st.isDirectory()) walk(full)
    }
  }
  walk(root)

  if (foundFixtureApps.length !== 1 || foundFixtureApps[0] !== expectedFixtureApp) {
    throw new Error(`Expected exactly 1 ${OPERATOR_READINESS_FIXTURE_NAME}.app at ${expectedFixtureApp} (found [${foundFixtureApps.join(', ')}])`)
  }
  if (foundFixtureExes.length !== 1 || foundFixtureExes[0] !== expectedFixtureExe) {
    throw new Error(`Expected exactly 1 ${OPERATOR_READINESS_FIXTURE_NAME} executable at ${expectedFixtureExe} (found [${foundFixtureExes.join(', ')}])`)
  }
  if (foundFixtureSwifts.length !== 1 || foundFixtureSwifts[0] !== expectedFixtureSwift) {
    throw new Error(`Expected exactly 1 two-window-fixture.swift at ${expectedFixtureSwift} (found [${foundFixtureSwifts.join(', ')}])`)
  }
  if (lstatSync(expectedFixtureApp).isSymbolicLink() || !lstatSync(expectedFixtureApp).isDirectory()) {
    throw new Error(`Fixture app must be a physical directory: ${expectedFixtureApp}`)
  }
  if (lstatSync(expectedFixtureExe).isSymbolicLink() || !lstatSync(expectedFixtureExe).isFile()) {
    throw new Error(`Fixture executable must be a physical regular file: ${expectedFixtureExe}`)
  }
  accessSync(expectedFixtureExe, constants.X_OK)
  const machOArchs = readMachOArchitectures(expectedFixtureExe)
  if (machOArchs.length !== 1 || machOArchs[0] !== 'arm64') {
    throw new Error(
      `Fixture executable must be a single-slice arm64 Mach-O binary (got [${machOArchs.join(', ')}]): ${expectedFixtureExe}`,
    )
  }

  const plistStrings = parseSimpleXmlPlistStrings(readFileSync(expectedFixturePlist, 'utf8'), expectedFixturePlist)
  const expectedPlistEntries: ReadonlyArray<readonly [string, string]> = [
    ['CFBundleExecutable', OPERATOR_READINESS_FIXTURE_NAME],
    ['CFBundleIdentifier', OPERATOR_READINESS_FIXTURE_BUNDLE_ID],
    ['CFBundleName', OPERATOR_READINESS_FIXTURE_NAME],
    ['CFBundlePackageType', 'APPL'],
    ['CFBundleShortVersionString', OPERATOR_READINESS_FIXTURE_VERSION],
    ['CFBundleVersion', OPERATOR_READINESS_FIXTURE_VERSION],
  ]
  for (const [key, expectedVal] of expectedPlistEntries) {
    if (plistStrings.get(key) !== expectedVal) {
      throw new Error(
        `Fixture Info.plist key "${key}" mismatch: expected "${expectedVal}", got "${String(plistStrings.get(key))}"`,
      )
    }
  }

  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))
  const verifyAdhocFixtureTarget = (targetPath: string, label: string): string => {
    const strict = runner('/usr/bin/codesign', ['--verify', '--strict', targetPath], { encoding: 'utf8' })
    if (strict.error !== undefined || strict.status !== 0) {
      throw new Error(`Fixture ${label} codesign --verify --strict failed (${targetPath}): ${strict.error?.message ?? strict.stderr}`)
    }
    const detail = runner('/usr/bin/codesign', ['--display', '--verbose=4', targetPath], { encoding: 'utf8' })
    if (detail.error !== undefined || detail.status !== 0) {
      throw new Error(`Fixture ${label} codesign --display failed (${targetPath}): ${detail.error?.message ?? detail.stderr}`)
    }
    const out = detail.stderr
    const escapedId = OPERATOR_READINESS_FIXTURE_BUNDLE_ID.replace(/\./g, '\\.')
    if (!new RegExp(`^Identifier=${escapedId}$`, 'm').test(out)) {
      throw new Error(`Fixture ${label} missing Identifier=${OPERATOR_READINESS_FIXTURE_BUNDLE_ID}:\n${out}`)
    }
    if (!(/^Signature=adhoc$/m.test(out) || /flags=[^\n]*adhoc/.test(out))) {
      throw new Error(`Fixture ${label} must be ad-hoc signed for internal operator readiness:\n${out}`)
    }
    const teamMatch = /^TeamIdentifier=(.+)$/m.exec(out)
    if (teamMatch?.[1] !== undefined && teamMatch[1].trim() !== 'not set') {
      throw new Error(`Fixture ${label} must not carry a non-adhoc TeamIdentifier (got "${teamMatch[1].trim()}"):\n${out}`)
    }
    const formatMatch = /^Format=(.+)$/m.exec(out)
    if (formatMatch?.[1] !== undefined && !formatMatch[1].includes('Mach-O thin (arm64)')) {
      throw new Error(`Fixture ${label} codesign Format must be Mach-O thin (arm64) (got "${formatMatch[1].trim()}"):\n${out}`)
    }
    const cdHashMatch = /^CDHash=([0-9a-f]{40,})$/m.exec(out)
    const cdHash = cdHashMatch?.[1] ?? ''
    if (cdHash.length < 40) {
      throw new Error(`Fixture ${label} missing CDHash:\n${out}`)
    }
    return cdHash
  }

  const fixtureAppCdHash = verifyAdhocFixtureTarget(expectedFixtureApp, 'app bundle')
  const fixtureExeCdHash = verifyAdhocFixtureTarget(expectedFixtureExe, 'executable')
  const appPayloadSha256 = payloadDigest(root)

  return {
    ok: true,
    profile: OPERATOR_READINESS_PROFILE,
    appPath: root,
    appPayloadSha256,
    manifestSha256,
    cuaMode,
    fixtureAppPath: expectedFixtureApp,
    fixtureExePath: expectedFixtureExe,
    fixtureBundleId: OPERATOR_READINESS_FIXTURE_BUNDLE_ID,
    fixtureVersion: OPERATOR_READINESS_FIXTURE_VERSION,
    fixtureSigningTeam: 'adhoc',
    fixtureArch: 'arm64',
    fixtureExeSha256,
    fixtureAppCdHash,
    fixtureExeCdHash,
  }
}

function writePrivateRegularFileAtomically(targetPath: string, content: string): void {
  try {
    const existing = lstatSync(targetPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular or symlinked operator-readiness receipt: ${targetPath}`)
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const tmpPath = `${targetPath}.${randomBytes(8).toString('hex')}.tmp`
  const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  try {
    writeSync(fd, content, 0, 'utf8')
  } finally {
    closeSync(fd)
  }
  try {
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600)
    }
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* best-effort cleanup of temp file after rename failure */ }
    throw error
  }
}

function invalidatePriorRegularReceipt(receiptPath: string): void {
  try {
    const existing = lstatSync(receiptPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to invalidate or overwrite non-regular or symlinked operator-readiness receipt: ${receiptPath}`)
    }
    unlinkSync(receiptPath)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}

/**
 * Invalidate any prior regular private receipt for an allowed fresh direct record attempt,
 * verify the local internal `arm64` operator-readiness `.app` bundle, run the real 14-case
 * unattended `--assist-smoke` gate once (never trusting injected JSON or static metadata alone),
 * and atomically write a fresh private (`0o600`), hash-bound, non-distributable receipt to
 * `<app>.operator-readiness.json`. Never writes `<app>.prepared.json` and never reports physical P0 qualification.
 * @param app - path to verified local operator-readiness `.app` bundle.
 * @param options - explicit phase/mode/arch/cuaMode context and optional test hooks.
 * @returns written receipt object and path.
 */
export function recordOperatorReadinessReceipt(
  app: string,
  options: {
    readonly phase: MacosVerifyPhase
    readonly mode: MacosBuildMode
    readonly arch: MacosArch
    readonly cuaMode: MacosCuaMode
    readonly env?: NodeJS.ProcessEnv
    readonly verifierScript?: string
    readonly nodeBin?: string
    readonly runSpawn?: SpawnSyncLike
    readonly runSmokeSpawn?: SpawnSyncLike
  },
): { readonly receiptPath: string; readonly receipt: OperatorReadinessReceipt } {
  /* Validate explicit allowed context BEFORE touching any existing receipt on disk. */
  const ctx = resolveMacosVerificationContext({
    phase: options.phase,
    mode: options.mode,
    cuaMode: options.cuaMode,
    operatorReadiness: true,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const arch = parseArch(options.arch)
  if (arch !== 'arm64') {
    throw new Error(`Operator-readiness receipt requires arm64 (got ${arch})`)
  }
  if (ctx.cuaMode === 'excluded-baseline') {
    throw new Error('Operator-readiness receipt is forbidden in excluded-baseline mode')
  }

  /* Safely validate physical parent + app directory and invalidate any prior regular receipt
     so a failed rerun (bundle check or smoke) can never verify using stale evidence. */
  const { root, receiptPath } = resolveSafeOperatorReceiptPath(app)
  invalidatePriorRegularReceipt(receiptPath)

  const verified = verifyOperatorReadinessBundle(root, {
    phase: ctx.phase,
    mode: ctx.mode,
    arch,
    cuaMode: ctx.cuaMode,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.runSpawn === undefined ? {} : { runSpawn: options.runSpawn }),
  })
  const smokeSummary = runInstalledAssistGate({
    app: verified.appPath,
    suite: 'smoke',
    mode: 'internal',
    ...(options.verifierScript === undefined ? {} : { verifierScript: options.verifierScript }),
    ...(options.nodeBin === undefined ? {} : { nodeBin: options.nodeBin }),
    ...(options.runSmokeSpawn === undefined ? {} : { runSpawn: options.runSmokeSpawn }),
  })
  if (smokeSummary.qualifiedForP0 || smokeSummary.suite !== 'smoke' || smokeSummary.passed !== ASSIST_SMOKE_REQUIRED_CASE_IDS.length) {
    throw new Error('Operator-readiness receipt requires a valid 14-case non-qualifying assist smoke summary')
  }
  const receipt: OperatorReadinessReceipt = {
    schemaVersion: 1,
    readiness: 'operator-readiness-v1',
    distributable: false,
    promotableToDmg: false,
    qualifiedForP0: false,
    architecture: 'arm64',
    mode: 'internal',
    cuaMode: verified.cuaMode,
    sealedDiagnosticProfile: verified.profile,
    appPath: verified.appPath,
    appPayloadSha256: verified.appPayloadSha256,
    manifestSha256: verified.manifestSha256,
    fixtureAppPath: verified.fixtureAppPath,
    fixtureBundleId: verified.fixtureBundleId,
    fixtureVersion: verified.fixtureVersion,
    fixtureSigningTeam: verified.fixtureSigningTeam,
    fixtureArch: verified.fixtureArch,
    fixtureExeSha256: verified.fixtureExeSha256,
    fixtureAppCdHash: verified.fixtureAppCdHash,
    fixtureExeCdHash: verified.fixtureExeCdHash,
    assistSmokeVerified: true,
    assistSmokeCaseCount: smokeSummary.passed,
    assistSmokeCaseIds: [...smokeSummary.caseIds],
  }
  writePrivateRegularFileAtomically(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  return { receiptPath, receipt }
}

/**
 * Re-verify a persisted `<app>.operator-readiness.json` receipt against independent explicit
 * context (no hidden defaults or env-only fallback), regular-file and owner-only (`0o600`) file
 * permissions, live bundle bytes, manifest SHA-256, exact arm64 fixture executable digest, and
 * fixture code signatures, failing closed on any drift.
 * @param app - path to operator-readiness `.app` bundle.
 * @param options - explicit phase/mode/arch/expectedCuaMode context and optional injectable spawn runner.
 * @returns verified receipt object.
 */
export function verifyOperatorReadinessReceipt(
  app: string,
  options: {
    readonly phase: MacosVerifyPhase
    readonly mode: MacosBuildMode
    readonly arch: MacosArch
    readonly expectedCuaMode: MacosCuaMode
    readonly env?: NodeJS.ProcessEnv
    readonly runSpawn?: SpawnSyncLike
  },
): OperatorReadinessReceipt {
  const ctx = resolveMacosVerificationContext({
    phase: options.phase,
    mode: options.mode,
    cuaMode: options.expectedCuaMode,
    operatorReadiness: true,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const arch = parseArch(options.arch)
  if (arch !== 'arm64') {
    throw new Error(`Operator-readiness receipt verification requires arm64 (got ${arch})`)
  }
  if (ctx.cuaMode === 'excluded-baseline') {
    throw new Error('Operator-readiness receipt verification is forbidden in excluded-baseline mode')
  }

  const { root, receiptPath } = resolveSafeOperatorReceiptPath(app)
  const st = lstatSync(receiptPath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Operator-readiness receipt must be a regular non-symlink file: ${receiptPath}`)
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(
      `Operator-readiness receipt must be owner-only (0600), got mode 0${(st.mode & 0o777).toString(8)}: ${receiptPath}`,
    )
  }

  const parsed: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'))
  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid operator-readiness receipt at ${receiptPath}`)
  }
  const rawCaseIds = parsed.assistSmokeCaseIds
  const caseIdsValid = Array.isArray(rawCaseIds)
    && rawCaseIds.length === ASSIST_SMOKE_REQUIRED_CASE_IDS.length
    && ASSIST_SMOKE_REQUIRED_CASE_IDS.every((id, index) => rawCaseIds[index] === id)
  if (
    parsed.schemaVersion !== 1
    || parsed.readiness !== 'operator-readiness-v1'
    || parsed.distributable !== false
    || parsed.promotableToDmg !== false
    || parsed.qualifiedForP0 !== false
    || parsed.architecture !== 'arm64'
    || parsed.mode !== 'internal'
    || parsed.cuaMode !== ctx.cuaMode
    || parsed.sealedDiagnosticProfile !== OPERATOR_READINESS_PROFILE
    || parsed.fixtureArch !== 'arm64'
    || parsed.assistSmokeVerified !== true
    || parsed.assistSmokeCaseCount !== ASSIST_SMOKE_REQUIRED_CASE_IDS.length
    || !caseIdsValid
  ) {
    throw new Error(`Operator-readiness receipt failed invariants at ${receiptPath}`)
  }
  const verified = verifyOperatorReadinessBundle(root, {
    phase: ctx.phase,
    mode: ctx.mode,
    arch: 'arm64',
    cuaMode: ctx.cuaMode,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.runSpawn === undefined ? {} : { runSpawn: options.runSpawn }),
  })
  if (
    parsed.appPath !== verified.appPath
    || parsed.appPayloadSha256 !== verified.appPayloadSha256
    || parsed.manifestSha256 !== verified.manifestSha256
    || parsed.fixtureAppPath !== verified.fixtureAppPath
    || parsed.fixtureBundleId !== verified.fixtureBundleId
    || parsed.fixtureVersion !== verified.fixtureVersion
    || parsed.fixtureSigningTeam !== 'adhoc'
    || parsed.fixtureExeSha256 !== verified.fixtureExeSha256
    || parsed.fixtureAppCdHash !== verified.fixtureAppCdHash
    || parsed.fixtureExeCdHash !== verified.fixtureExeCdHash
  ) {
    throw new Error(`Operator-readiness receipt no longer matches bundle digests or fixture signatures at ${receiptPath}`)
  }
  return {
    schemaVersion: 1,
    readiness: 'operator-readiness-v1',
    distributable: false,
    promotableToDmg: false,
    qualifiedForP0: false,
    architecture: 'arm64',
    mode: 'internal',
    cuaMode: ctx.cuaMode,
    sealedDiagnosticProfile: verified.profile,
    appPath: verified.appPath,
    appPayloadSha256: verified.appPayloadSha256,
    manifestSha256: verified.manifestSha256,
    fixtureAppPath: verified.fixtureAppPath,
    fixtureBundleId: verified.fixtureBundleId,
    fixtureVersion: verified.fixtureVersion,
    fixtureSigningTeam: verified.fixtureSigningTeam,
    fixtureArch: verified.fixtureArch,
    fixtureExeSha256: verified.fixtureExeSha256,
    fixtureAppCdHash: verified.fixtureAppCdHash,
    fixtureExeCdHash: verified.fixtureExeCdHash,
    assistSmokeVerified: true,
    assistSmokeCaseCount: ASSIST_SMOKE_REQUIRED_CASE_IDS.length,
    assistSmokeCaseIds: [...ASSIST_SMOKE_REQUIRED_CASE_IDS],
  }
}

/**
 * Verify payload absence invariants for `excluded-baseline` and `download-prep` macOS `.app` bundles.
 * Fails closed on any stale `cua-driver` binary (both modes) or any stale Octopus assistance helper,
 * diagnostic fixture, or sealed `Resources/resources/assist` payload (`excluded-baseline`).
 * @param app - path to `.app` bundle.
 * @param cuaMode - active Cua staging mode.
 * @param arch - target macOS architecture.
 * @returns structured absence report with any detected violations.
 */
export function verifyPayloadAbsence(
  app: string,
  cuaMode: MacosCuaMode,
  arch: MacosArch = 'arm64',
): PayloadAbsenceReport {
  const root = resolve(app)
  const violations: string[] = []
  if (!existsSync(root)) {
    return {
      ok: false,
      cuaMode,
      arch,
      violations: [`Application bundle not found: ${root}`],
    }
  }

  const foundCuaBins: string[] = []
  const foundAssistBins: string[] = []
  const foundFixtureArtifacts: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if ((entry === 'cua-driver' || entry === 'cua-driver.exe') && !st.isDirectory()) {
        foundCuaBins.push(full)
      }
      if (entry === 'octopus-assist-helper' || entry === 'octopus-assist-diagnostic-fixture') {
        foundAssistBins.push(full)
      }
      if (
        entry === `${OPERATOR_READINESS_FIXTURE_NAME}.app`
        || entry === OPERATOR_READINESS_FIXTURE_NAME
        || entry === 'two-window-fixture.swift'
      ) {
        foundFixtureArtifacts.push(full)
      }
      if (st.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(root)

  const resourcesDir = join(root, 'Contents/Resources/resources')
  const assistResources = join(resourcesDir, 'assist')
  const desktopOpNative = join(
    resourcesDir,
    'profile-plugins',
    PLUGIN_NAME,
    'native',
  )

  if (cuaMode === 'excluded-baseline') {
    for (const stale of foundCuaBins) {
      violations.push(`Stale cua-driver payload present in excluded-baseline bundle: ${stale}`)
    }
    for (const stale of foundAssistBins) {
      violations.push(`Stale Octopus assistance binary present in excluded-baseline bundle: ${stale}`)
    }
    for (const stale of foundFixtureArtifacts) {
      violations.push(`Stale Octopus operator-readiness fixture artifact present in excluded-baseline bundle: ${stale}`)
    }
    try {
      lstatSync(assistResources)
      violations.push(`Stale Octopus assistance resources present in excluded-baseline bundle: ${assistResources}`)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    const residue = verifyNoOperatorReadinessResidue(root)
    for (const violation of residue.violations) {
      if (!violations.includes(violation)) {
        violations.push(violation)
      }
    }
  } else if (cuaMode === 'download-prep') {
    for (const stale of foundCuaBins) {
      violations.push(`Stale bundled cua-driver present in download-prep bundle: ${stale}`)
    }
    for (const required of ['CUA_PIN.json', 'PIN.json', 'agent-desktop', 'agent-desktop-macos-helper']) {
      const target = join(desktopOpNative, required)
      if (!existsSync(target) || !statSync(target).isFile()) {
        violations.push(`download-prep bundle missing required desktop-operation asset: ${target}`)
      }
    }
  }

  return {
    ok: violations.length === 0,
    cuaMode,
    arch,
    violations,
  }
}

/**
 * Strictly validate CLI exit status and stdout summary from `--assist-smoke` or `--assist-only`.
 * Never accepts nonzero exits, missing/duplicate summary lines, counts-only JSON, missing/extra/duplicate
 * case IDs, non-passed statuses, required skips, or cross-suite prefix contamination.
 * @param suite - `'smoke'` (`--assist-smoke`, 14 cases) or `'qualification'` (`--assist-only`, 20 cases).
 * @param exitCode - process exit code (must be strictly `0`).
 * @param stdout - captured stdout text.
 * @param stderr - optional captured stderr text for diagnostics.
 * @returns validated summary object with explicit `qualifiedForP0` status.
 */
export function validateInstalledAssistOutput(
  suite: AssistVerificationSuite,
  exitCode: number | null,
  stdout: string,
  stderr = '',
): ValidatedAssistSummary {
  const expectedPrefix = suite === 'smoke'
    ? ASSIST_SMOKE_SUMMARY_PREFIX
    : ASSIST_QUALIFICATION_SUMMARY_PREFIX
  const forbiddenPrefix = suite === 'smoke'
    ? ASSIST_QUALIFICATION_SUMMARY_PREFIX
    : ASSIST_SMOKE_SUMMARY_PREFIX
  const expectedIds: readonly string[] = suite === 'smoke'
    ? ASSIST_SMOKE_REQUIRED_CASE_IDS
    : ASSIST_QUALIFICATION_REQUIRED_CASE_IDS

  if (exitCode !== 0) {
    throw new Error(
      `Installed desktop-assist ${suite} verifier exited with nonzero status ${String(exitCode)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
    )
  }

  const lines = stdout.split(/\r?\n/)
  const forbiddenLines = lines.filter(line => line.startsWith(forbiddenPrefix))
  if (forbiddenLines.length > 0) {
    throw new Error(
      `Installed desktop-assist ${suite} output emitted wrong suite summary prefix "${forbiddenPrefix}"`,
    )
  }

  const matchingLines = lines.filter(line => line.startsWith(expectedPrefix))
  const matchedLine = matchingLines[0]
  if (matchingLines.length !== 1 || matchedLine === undefined) {
    throw new Error(
      `Expected exactly 1 "${expectedPrefix}" summary line, found ${String(matchingLines.length)}`,
    )
  }

  const rawJson = matchedLine.slice(expectedPrefix.length)
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    throw new Error(
      `Invalid JSON in "${expectedPrefix}" summary: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`Summary payload for "${expectedPrefix}" must be a JSON object`)
  }

  if (parsed.ok !== true) {
    throw new Error(`Installed desktop-assist ${suite} summary reported ok=${String(parsed.ok)}`)
  }

  const executed = parsed.executed
  const passed = parsed.passed
  const failed = parsed.failed
  const skipped = parsed.skipped
  const requiredSkipped = parsed.requiredSkipped

  for (const [name, value] of [
    ['executed', executed],
    ['passed', passed],
    ['failed', failed],
    ['skipped', skipped],
    ['requiredSkipped', requiredSkipped],
  ] as const) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Installed desktop-assist ${suite} summary has invalid integer field ${name}=${String(value)}`)
    }
  }

  if (failed !== 0 || skipped !== 0 || requiredSkipped !== 0) {
    throw new Error(
      `Installed desktop-assist ${suite} summary requires zero failed/skipped/requiredSkipped (got failed=${String(failed)}, skipped=${String(skipped)}, requiredSkipped=${String(requiredSkipped)})`,
    )
  }

  if (executed !== expectedIds.length || passed !== expectedIds.length || passed !== executed) {
    throw new Error(
      `Installed desktop-assist ${suite} summary requires executed===passed===${String(expectedIds.length)} (got executed=${String(executed)}, passed=${String(passed)})`,
    )
  }

  if (parsed.blockers !== undefined) {
    if (!Array.isArray(parsed.blockers) || parsed.blockers.length > 0) {
      throw new Error(`Installed desktop-assist ${suite} summary reported non-empty blockers: ${JSON.stringify(parsed.blockers)}`)
    }
  }

  if (!Array.isArray(parsed.cases)) {
    throw new Error(`Installed desktop-assist ${suite} summary must include a non-empty cases array (counts-only summaries are rejected)`)
  }

  const expectedSet = new Set<string>(expectedIds)
  const seen = new Set<string>()
  const caseIds: string[] = []

  for (const entry of parsed.cases) {
    if (!isPlainRecord(entry)) {
      throw new Error(`Installed desktop-assist ${suite} cases entry must be an object`)
    }
    const id = entry.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`Installed desktop-assist ${suite} case entry missing valid id`)
    }
    if (seen.has(id)) {
      throw new Error(`Installed desktop-assist ${suite} summary contains duplicate case id: ${id}`)
    }
    if (!expectedSet.has(id)) {
      throw new Error(`Installed desktop-assist ${suite} summary contains unexpected case id: ${id}`)
    }
    if (entry.required !== true) {
      throw new Error(`Installed desktop-assist ${suite} case "${id}" must declare required=true`)
    }
    if (entry.status !== 'passed') {
      throw new Error(`Installed desktop-assist ${suite} case "${id}" did not pass (status=${String(entry.status)})`)
    }
    seen.add(id)
    caseIds.push(id)
  }

  const missingIds = expectedIds.filter(id => !seen.has(id))
  if (missingIds.length > 0) {
    throw new Error(`Installed desktop-assist ${suite} summary missing required case IDs: ${missingIds.join(', ')}`)
  }

  return {
    suite,
    qualifiedForP0: suite === 'qualification',
    ok: true,
    executed: expectedIds.length,
    passed: expectedIds.length,
    failed: 0,
    skipped: 0,
    requiredSkipped: 0,
    caseIds,
  }
}

/**
 * Enforce that a validated desktop-assist summary represents full P0 qualification (`--assist-only`),
 * refusing noninteractive smoke summaries so enabled/qualification paths cannot accept unqualified runs.
 * @param summary - validated assist summary.
 */
export function assertAssistP0Qualified(summary: ValidatedAssistSummary): void {
  if (summary.suite !== 'qualification' || !summary.qualifiedForP0) {
    throw new Error('Noninteractive --assist-smoke cannot qualify desktop assistance for P0 enablement; full --assist-only qualification is required')
  }
}

/**
 * Execute `scripts/verify-desktop-operation-macos-installed.mjs` with `--assist-smoke` or `--assist-only`,
 * passing explicit trusted signing mode and Team ID environment variables, never swallowing exit status.
 * @param options - target app, suite, signing mode, optional Team ID, and test hooks.
 * @returns validated assist summary.
 */
export function runInstalledAssistGate(options: {
  readonly app: string
  readonly suite: AssistVerificationSuite
  readonly mode: MacosBuildMode
  readonly teamId?: string
  readonly verifierScript?: string
  readonly nodeBin?: string
  readonly timeoutMs?: number
  readonly runSpawn?: SpawnSyncLike
}): ValidatedAssistSummary {
  if (options.suite === 'qualification') {
    const residue = verifyNoOperatorReadinessResidue(options.app)
    if (!residue.ok) {
      throw new Error(
        `Refusing P0 qualification on an operator-readiness bundle or bundle with diagnostic residue:\n${residue.violations.join('\n')}`,
      )
    }
  }
  const expectedTeam = options.mode === 'public' ? validatePublicTeamId(options.teamId) : undefined
  const flag = options.suite === 'smoke' ? '--assist-smoke' : '--assist-only'
  const verifierScript = options.verifierScript ?? INSTALLED_VERIFIER_SCRIPT
  const nodeBin = options.nodeBin ?? process.execPath
  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_DESKTOP_BUILD_MODE: options.mode,
  }
  if (expectedTeam !== undefined) {
    childEnv.DSH_MAC_TEAM_ID = expectedTeam
  } else {
    delete childEnv.DSH_MAC_TEAM_ID
  }

  const res = runner(nodeBin, [verifierScript, flag, options.app], {
    encoding: 'utf8',
    env: childEnv,
    timeout: options.timeoutMs ?? 180_000,
  })
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.error !== undefined) {
    throw new Error(`Failed to execute installed desktop-assist ${options.suite} verifier: ${res.error.message}`)
  }
  if (res.signal) {
    throw new Error(`Installed desktop-assist ${options.suite} verifier terminated by signal ${res.signal}`)
  }
  return validateInstalledAssistOutput(options.suite, res.status, res.stdout, res.stderr)
}

/**
 * Independently verify a mounted DMG release manifest, artifact bytes/checksums, installed payload
 * release identity, and native signatures (enforcing explicit mode and public Team ID).
 * @param options - manifest path, DMG path, mounted `.app` path, expected mode, and optional Team ID.
 * @returns validated release manifest.
 */
export function verifyMountedManifest(options: {
  readonly manifestPath: string
  readonly dmgPath: string
  readonly appPath: string
  readonly mode: MacosBuildMode
  readonly teamId?: string
  readonly verifySignatures?: typeof verifyNativeSignatures
  readonly verifyBundleSignatures?: typeof verifyDesktopBundleSignatures
}): DesktopReleaseManifest {
  const expectedTeam = options.mode === 'public' ? validatePublicTeamId(options.teamId) : undefined
  const manifest = validateReleaseManifest(JSON.parse(readFileSync(options.manifestPath, 'utf8')))
  if (manifest.mode !== options.mode) {
    throw new Error(`Release manifest mode "${manifest.mode}" does not match expected mounted verification mode "${options.mode}"`)
  }
  const residue = verifyNoOperatorReadinessResidue(options.appPath)
  if (!residue.ok) {
    throw new Error(`Mounted artifact must not contain operator-readiness residue:\n${residue.violations.join('\n')}`)
  }
  const resourcesDir = join(options.appPath, 'Contents/Resources/resources')
  assertArtifactBytes(manifest, options.dmgPath, resourcesDir)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (expectedTeam !== undefined) {
    env.DSH_MAC_TEAM_ID = expectedTeam
  } else {
    delete env.DSH_MAC_TEAM_ID
  }

  const checkNative = options.verifySignatures ?? verifyNativeSignatures
  checkNative(manifest, options.dmgPath, options.appPath, env)

  const checkBundle = options.verifyBundleSignatures ?? verifyDesktopBundleSignatures
  checkBundle(options.appPath, options.mode, expectedTeam)
  return manifest
}

/**
 * Verify offline Companion startup on a `download-prep` installed `.app` using the default
 * `agent-desktop` backend without bundled `cua-driver`.
 * @param appTarget - installed `.app` bundle path.
 * @param arch - target macOS architecture.
 */
export async function verifyDownloadPrepOfflineStartup(appTarget: string, arch: MacosArch = 'arm64'): Promise<void> {
  const absence = verifyPayloadAbsence(appTarget, 'download-prep', arch)
  if (!absence.ok) {
    throw new Error(`download-prep payload absence failed:\n${absence.violations.join('\n')}`)
  }
  const flowsScript = join(REPO_ROOT, 'scripts/verify-dsh-context-installed-flows.mjs')
  const probeScript = `
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [flowsPath, appTarget, seedScript, pluginName] = process.argv.slice(2)
const { InstalledCompanionRunner, validateInstalledTarget } = await import(pathToFileURL(flowsPath).href)
const bundle = validateInstalledTarget(appTarget)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-download-prep-offline-'))
try {
  const home = join(scratch, 'home')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const runner = new InstalledCompanionRunner(bundle, home, workspace)
  runner.seedProfile()
  const profileDir = join(home, '.dsh', 'profiles', 'desktop')
  const pluginSrc = join(bundle.pluginRoot, pluginName)
  const installRes = spawnSync(
    bundle.node,
    [seedScript, 'install', '--from', pluginSrc, '--profile-dir', profileDir],
    { encoding: 'utf8', timeout: 30_000 },
  )
  if (installRes.status !== 0) {
    throw new Error('Failed to install ' + pluginName + ' for download-prep offline startup: ' + installRes.stderr)
  }
  writeFileSync(
    join(profileDir, 'cordis.patch.yml'),
    ['- id: desktop-operation', "  name: '" + pluginName + "'", '  config:', '    backend: agent-desktop', ''].join('\\n'),
  )
  try {
    await runner.start({ offline: true, timeout: 30_000 })
    const roster = await runner.call('agentPresets/list', {})
    const presets = Array.isArray(roster?.presets) ? roster.presets : []
    const defaultIds = presets.filter(p => p?.isDefault === true).map(p => String(p.id))
    const hasLegacy = presets.some(p => p?.id === 'desktop-operation' && p?.isDefault !== true)
    const hasAssist = presets.some(p => p?.id === 'desktop-assist')
    if (defaultIds.length !== 1 || defaultIds[0] !== 'standard' || !hasLegacy || hasAssist) {
      throw new Error('download-prep offline startup roster mismatch: ' + JSON.stringify({ defaultIds, hasLegacy, hasAssist }))
    }
  } finally {
    await runner.stop()
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
`
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', probeScript, process.execPath, flowsScript, appTarget, SEED_PLUGIN_SCRIPT, PLUGIN_NAME],
    { encoding: 'utf8', timeout: 90_000 },
  )
  if (res.error !== undefined || res.signal || res.status !== 0) {
    throw new Error(
      `download-prep offline startup failed (status=${String(res.status)}, signal=${res.signal ?? ''}): ${res.error?.message ?? res.stderr}`,
    )
  }
  await Promise.resolve()
}

/**
 * Validate output emitted by `scripts/verify-desktop-operation-macos-installed.mjs` when qualifying
 * a prepared `cua-driver` binary through an explicit staged `assetDirectory` offline.
 * Never infers qualification from file existence alone or accepts nonzero exit status.
 * @param exitCode - process exit code (must be strictly `0`).
 * @param stdout - captured stdout text.
 * @param stderr - captured stderr text.
 * @param expectedAssetRoot - exact promoted `assetDirectory` expected to have been qualified.
 * @param expectedBinarySha256 - optional expected SHA-256 of the prepared `cua-driver` binary.
 * @returns parsed summary record.
 */
export function validateInstalledDownloadPrepCuaOutput(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  expectedAssetRoot: string,
  expectedBinarySha256?: string,
): Readonly<Record<string, unknown>> {
  if (exitCode !== 0) {
    throw new Error(
      `Post-preparation installed cua-driver qualification exited with nonzero status ${String(exitCode)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
    )
  }
  const matches = stdout.split(/\r?\n/).filter(line => line.startsWith(INSTALLED_CUA_SUMMARY_PREFIX))
  const line = matches[0]
  if (matches.length !== 1 || line === undefined) {
    throw new Error(`Expected exactly 1 "${INSTALLED_CUA_SUMMARY_PREFIX}" summary line, found ${String(matches.length)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(INSTALLED_CUA_SUMMARY_PREFIX.length))
  } catch (error) {
    throw new Error(
      `Invalid JSON in "${INSTALLED_CUA_SUMMARY_PREFIX}" summary: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isPlainRecord(parsed)) {
    throw new Error('Post-preparation installed cua-driver summary must be a JSON object')
  }
  const normalizedExpected = resolve(expectedAssetRoot)
  const expectedBinaryPath = resolve(normalizedExpected, 'cua-driver')
  const reportedAssetDir = typeof parsed.assetDirectory === 'string' ? resolve(parsed.assetDirectory) : ''
  const reportedBinaryPath = typeof parsed.resolvedBinaryPath === 'string' ? resolve(parsed.resolvedBinaryPath) : ''
  const shaOk = expectedBinarySha256 === undefined
    || (typeof parsed.binarySha256 === 'string' && parsed.binarySha256 === expectedBinarySha256)
  if (
    parsed.ok !== true
    || parsed.offline !== true
    || parsed.backend !== 'cua-driver'
    || reportedAssetDir !== normalizedExpected
    || reportedBinaryPath !== expectedBinaryPath
    || parsed.codesignTeamId !== CUA_DRIVER_UPSTREAM_TEAM_ID
    || !shaOk
    || parsed.priorSkillRemoved !== true
    || parsed.userEditedSkillPreserved !== true
    || parsed.toolCount !== 56
    || parsed.contentionExitCode !== 2
    || parsed.leaseReleasedOnClose !== true
  ) {
    throw new Error(
      `Post-preparation installed cua-driver qualification summary failed invariants (expected ok=true, offline=true, backend=cua-driver, assetDirectory=${normalizedExpected}, resolvedBinaryPath=${expectedBinaryPath}, codesignTeamId=${CUA_DRIVER_UPSTREAM_TEAM_ID}, toolCount=56, contentionExitCode=2, leaseReleasedOnClose=true): ${JSON.stringify(parsed)}`,
    )
  }
  return parsed
}

/**
 * Execute the mode-explicit installed macOS verification gates after DMG mount and copy.
 * - `excluded-baseline`: verifies absence of both native Cua driver and assistance payloads only;
 *   never invokes live Cua or assist verifiers.
 * - `download-prep`: verifies absence of bundled Cua driver, validates offline default
 *   `agent-desktop` Companion startup BEFORE preparation (zero startup download), requires an
 *   explicit verified preparation source (`cuaDriverArchive` or `allowPinnedCuaDownload: true`),
 *   stages and verifies archive + universal + selected slice bytes/SHA-256/Mach-O/Developer ID
 *   (`YCK386LBJ7`) before and after atomic promotion, on `arm64` runs post-preparation offline
 *   installed qualification through the staged `assetDirectory` plus `--assist-smoke` (or
 *   `--assist-only` when qualification is requested), and on `x64` records that staging/signature
 *   verified while runtime qualification is unsupported on `darwin-x64`.
 * - `bundled`: runs the legacy bundled Cua verifier and on `arm64` runs `--assist-smoke`
 *   (or `--assist-only` when qualification is requested).
 * @param options - installed app path, arch, build mode, Cua mode, qualification toggle, preparation source, and test hooks.
 * @returns aggregated gate result with independent, accurately named verification flags.
 */
export async function verifyInstalledMacosGates(options: {
  readonly app: string
  readonly arch: MacosArch
  readonly mode: MacosBuildMode
  readonly teamId?: string
  readonly cuaMode: MacosCuaMode
  readonly requireAssistQualification?: boolean
  readonly cuaDriverArchive?: string
  readonly allowPinnedCuaDownload?: boolean
  readonly verifierScript?: string
  readonly nodeBin?: string
  readonly runSpawn?: SpawnSyncLike
  readonly runDownloadPrepOffline?: (app: string, arch: MacosArch) => Promise<void>
  readonly runPrepareCuaDriver?: (input: {
    readonly appDataDirectory: string
    readonly arch: MacosArch
    readonly archivePath?: string
    readonly allowPinnedDownload?: boolean
  }) => Promise<PreparedCuaDriverResult>
  readonly runVerifyPreparedCuaRoot?: (assetRoot: string, arch: MacosArch) => Promise<void>
}): Promise<InstalledMacosGatesResult> {
  const expectedTeam = options.mode === 'public' ? validatePublicTeamId(options.teamId) : undefined
  const requireQualification = options.requireAssistQualification === true

  const residue = verifyNoOperatorReadinessResidue(options.app)
  if (!residue.ok) {
    throw new Error(
      `Installed macOS verification refuses operator-readiness bundles or diagnostic residue:\n${residue.violations.join('\n')}`,
    )
  }

  if (requireQualification && (options.arch !== 'arm64' || options.cuaMode === 'excluded-baseline')) {
    throw new Error(
      `Full P0 assist qualification requires arm64 with bundled or download-prep payload (got arch=${options.arch}, cuaMode=${options.cuaMode})`,
    )
  }

  const trimmedArchive = typeof options.cuaDriverArchive === 'string' ? options.cuaDriverArchive.trim() : ''
  const hasArchive = trimmedArchive !== ''
  const allowDownload = options.allowPinnedCuaDownload === true
  if (options.cuaMode !== 'download-prep' && (hasArchive || allowDownload)) {
    throw new Error(
      `--cua-driver-archive and --allow-pinned-cua-download are valid only in download-prep mode (got cuaMode=${options.cuaMode})`,
    )
  }
  if (hasArchive && allowDownload) {
    throw new Error('Specify either --cua-driver-archive or --allow-pinned-cua-download, not both')
  }

  if (options.cuaMode === 'excluded-baseline') {
    const absence = verifyPayloadAbsence(options.app, 'excluded-baseline', options.arch)
    if (!absence.ok) {
      throw new Error(`excluded-baseline installed absence check failed:\n${absence.violations.join('\n')}`)
    }
    return {
      ok: true,
      cuaMode: 'excluded-baseline',
      arch: options.arch,
      mode: options.mode,
      qualifiedForP0: false,
      downloadPrepDriverStagedAndSigned: null,
      downloadPrepDriverQualified: null,
      downloadPrepDriverVerified: null,
      downloadPrepDriverArchLimit: null,
      legacyCuaVerified: false,
      offlineAgentDesktopVerified: false,
      assistSummary: null,
    }
  }

  const nodeBin = options.nodeBin ?? process.execPath
  const verifierScript = options.verifierScript ?? INSTALLED_VERIFIER_SCRIPT
  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))

  let legacyCuaVerified = false
  let offlineAgentDesktopVerified = false
  let downloadPrepDriverStagedAndSigned: boolean | null = null
  let downloadPrepDriverQualified: boolean | null = null
  let downloadPrepDriverVerified: boolean | null = null
  let downloadPrepDriverArchLimit: string | null = null

  if (options.cuaMode === 'download-prep') {
    const absence = verifyPayloadAbsence(options.app, 'download-prep', options.arch)
    if (!absence.ok) {
      throw new Error(`download-prep installed absence check failed:\n${absence.violations.join('\n')}`)
    }
    const runOffline = options.runDownloadPrepOffline ?? verifyDownloadPrepOfflineStartup
    await runOffline(options.app, options.arch)
    offlineAgentDesktopVerified = true

    if (!hasArchive && !allowDownload) {
      throw new Error(
        'download-prep installed verification requires explicit --cua-driver-archive <path> or --allow-pinned-cua-download; refusing to succeed with an unverified driver',
      )
    }

    const prepScratch = mkdtempSync(join(tmpdir(), 'dsh-download-prep-runtime-'))
    chmodSync(prepScratch, 0o700)
    try {
      const appDataDir = join(prepScratch, 'app-data')
      const expectedAssetRoot = resolve(appDataDir, 'runtimes', 'desktop-operation')
      const expectedBinaryPath = resolve(expectedAssetRoot, 'cua-driver')
      const prepareFn = options.runPrepareCuaDriver ?? (async input => prepareVerifiedCuaDriver(input))
      const prepared = await prepareFn({
        appDataDirectory: appDataDir,
        arch: options.arch,
        ...(hasArchive ? { archivePath: trimmedArchive } : {}),
        allowPinnedDownload: allowDownload,
      })
      if (resolve(prepared.assetRoot) !== expectedAssetRoot || resolve(prepared.binaryPath) !== expectedBinaryPath) {
        throw new Error(
          `Verified cua-driver preparation returned unexpected asset paths (expected ${expectedAssetRoot}, got ${prepared.assetRoot})`,
        )
      }
      if (options.runVerifyPreparedCuaRoot !== undefined) {
        await options.runVerifyPreparedCuaRoot(prepared.assetRoot, options.arch)
      } else if (options.runPrepareCuaDriver === undefined) {
        await verifyPreparedCuaDriverRoot(prepared.assetRoot, options.arch)
      }
      downloadPrepDriverStagedAndSigned = true

      if (options.arch === 'arm64') {
        const qualRes = runner(
          nodeBin,
          [
            verifierScript,
            '--cua-asset-dir',
            prepared.assetRoot,
            '--app-data-dir',
            appDataDir,
            '--offline',
            options.app,
          ],
          {
            encoding: 'utf8',
            env: process.env,
            timeout: 180_000,
          },
        )
        if (qualRes.stdout) process.stdout.write(qualRes.stdout)
        if (qualRes.stderr) process.stderr.write(qualRes.stderr)
        if (qualRes.error !== undefined || qualRes.signal) {
          throw new Error(
            `Post-preparation installed cua-driver qualification failed to execute (signal=${qualRes.signal ?? ''}): ${qualRes.error?.message ?? qualRes.stderr}`,
          )
        }
        validateInstalledDownloadPrepCuaOutput(
          qualRes.status,
          qualRes.stdout,
          qualRes.stderr,
          prepared.assetRoot,
          prepared.binarySha256,
        )
        downloadPrepDriverQualified = true
        downloadPrepDriverVerified = true
      } else {
        downloadPrepDriverQualified = false
        downloadPrepDriverVerified = false
        downloadPrepDriverArchLimit = 'darwin-x64 is unsupported for cua-driver runtime qualification; staged archive/slice digest and Developer ID signature verified only'
      }
    } finally {
      rmSync(prepScratch, { recursive: true, force: true })
    }
  } else {
    const cuaRes = runner(nodeBin, [verifierScript, options.app], {
      encoding: 'utf8',
      env: process.env,
      timeout: 180_000,
    })
    if (cuaRes.stdout) process.stdout.write(cuaRes.stdout)
    if (cuaRes.stderr) process.stderr.write(cuaRes.stderr)
    if (cuaRes.error !== undefined || cuaRes.signal || cuaRes.status !== 0) {
      throw new Error(
        `Installed bundled Cua verifier failed (status=${String(cuaRes.status)}, signal=${cuaRes.signal ?? ''}): ${cuaRes.error?.message ?? cuaRes.stderr}`,
      )
    }
    legacyCuaVerified = true
  }

  let assistSummary: ValidatedAssistSummary | null = null
  if (options.arch === 'arm64') {
    const suite: AssistVerificationSuite = requireQualification ? 'qualification' : 'smoke'
    assistSummary = runInstalledAssistGate({
      app: options.app,
      suite,
      mode: options.mode,
      ...(expectedTeam === undefined ? {} : { teamId: expectedTeam }),
      verifierScript,
      nodeBin,
      runSpawn: runner,
    })
    if (requireQualification) {
      assertAssistP0Qualified(assistSummary)
    }
  }

  return {
    ok: true,
    cuaMode: options.cuaMode,
    arch: options.arch,
    mode: options.mode,
    qualifiedForP0: assistSummary?.qualifiedForP0 ?? false,
    downloadPrepDriverStagedAndSigned,
    downloadPrepDriverQualified,
    downloadPrepDriverVerified,
    downloadPrepDriverArchLimit,
    legacyCuaVerified,
    offlineAgentDesktopVerified,
    assistSummary,
  }
}

interface ParsedStrictCli {
  readonly values: ReadonlyMap<string, string>
  readonly flags: ReadonlySet<string>
  readonly positionals: readonly string[]
}

function parseStrictCliArgs(
  argv: readonly string[],
  allowedValueFlags: ReadonlySet<string>,
  allowedBooleanFlags: ReadonlySet<string>,
): ParsedStrictCli {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (allowedValueFlags.has(arg)) {
      if (values.has(arg)) {
        throw new Error(`Duplicate CLI option: ${arg}`)
      }
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      values.set(arg, next)
      i += 1
      continue
    }
    if (allowedBooleanFlags.has(arg)) {
      if (flags.has(arg)) {
        throw new Error(`Duplicate CLI flag: ${arg}`)
      }
      flags.add(arg)
      continue
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown CLI option: ${arg}`)
    }
    positionals.push(arg)
  }
  return { values, flags, positionals }
}

function requireFlag(parsed: ParsedStrictCli, flag: string, usage: string): string {
  const value = parsed.values.get(flag)
  if (value === undefined) {
    throw new Error(`Missing required ${flag} (${usage})`)
  }
  return value
}

async function runCli(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv
  const emptySet = new Set<string>()

  if (command === 'resolve-context') {
    const parsed = parseStrictCliArgs(
      rest,
      new Set(['--phase', '--mode', '--team-id', '--cua-mode']),
      new Set(['--assist-operator-readiness']),
    )
    if (parsed.positionals.length > 0) {
      throw new Error(`Unexpected positional arguments for resolve-context: ${parsed.positionals.join(' ')}`)
    }
    const phase = parsed.values.get('--phase')
    const mode = parsed.values.get('--mode')
    const teamId = parsed.values.get('--team-id')
    const cuaMode = parsed.values.get('--cua-mode')
    const operatorReadiness = parsed.flags.has('--assist-operator-readiness')
    const ctx = resolveMacosVerificationContext({
      ...(phase === undefined ? {} : { phase }),
      ...(mode === undefined ? {} : { mode }),
      ...(teamId === undefined ? {} : { teamId }),
      ...(cuaMode === undefined ? {} : { cuaMode }),
      operatorReadiness,
    })
    process.stdout.write(`${JSON.stringify(ctx)}\n`)
    return
  }

  if (command === 'verify-no-operator-readiness-residue') {
    const parsed = parseStrictCliArgs(rest, emptySet, emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error('Usage: verify-no-operator-readiness-residue <app>')
    const report = verifyNoOperatorReadinessResidue(app)
    if (!report.ok) {
      for (const violation of report.violations) {
        process.stderr.write(`macos-operator-readiness-residue FAIL: ${violation}\n`)
      }
      process.exit(1)
    }
    process.stdout.write(`macos-operator-readiness-residue OK: ${JSON.stringify(report)}\n`)
    return
  }

  if (command === 'verify-pilot-bundle') {
    const parsed = parseStrictCliArgs(rest, emptySet, emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error('Usage: verify-pilot-bundle <app>')
    const root = resolve(app)
    const manifestPath = join(root, 'Contents/Resources/resources/assist/manifest.json')
    const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isPlainRecord(raw)) throw new Error(`Invalid pilot assist manifest.json: ${manifestPath}`)
    if (raw.sealedPilotProfile !== 'p1-internal-pilot-v1' && raw.sealedPilotProfile !== 'p2-internal-pilot-v1') {
      throw new Error(`Expected sealedPilotProfile=p2-internal-pilot-v1 (or p1-internal-pilot-v1) in ${manifestPath}`)
    }
    if ('sealedDiagnosticProfile' in raw || 'sealedDiagnosticPolicy' in raw) {
      throw new Error(`Pilot bundle must not contain operator-readiness diagnostic profile keys (${manifestPath})`)
    }
    const policy = raw.sealedPolicy
    if (!isPlainRecord(policy) || policy.guideEnabled !== true || policy.editEnabled !== true || policy.imageAssistEnabled !== false) {
      throw new Error(`Pilot sealedPolicy must enable guide+edit and keep imageAssistEnabled=false (${manifestPath})`)
    }
    if (isPlainRecord(raw.files)) {
      for (const fileKey of Object.keys(raw.files)) {
        if (fileKey.startsWith('fixture/') || fileKey.includes(OPERATOR_READINESS_FIXTURE_NAME) || fileKey.includes('two-window-fixture')) {
          throw new Error(`Pilot assist manifest.json must not reference fixture file "${fileKey}" (${manifestPath})`)
        }
      }
    }
    process.stdout.write(`macos-pilot-bundle OK: ${JSON.stringify({ app: root, profile: raw.sealedPilotProfile })}\n`)
    return
  }

  if (command === 'verify-operator-readiness-bundle') {
    const usage = 'Usage: verify-operator-readiness-bundle <app> --phase prepare --mode internal --arch arm64 --cua-mode <bundled|download-prep>'
    const parsed = parseStrictCliArgs(rest, new Set(['--phase', '--mode', '--arch', '--cua-mode']), emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error(usage)
    const phase = parsePhase(requireFlag(parsed, '--phase', usage))
    const mode = parseBuildMode(requireFlag(parsed, '--mode', usage))
    const arch = parseArch(requireFlag(parsed, '--arch', usage))
    const cuaMode = parseCuaMode(requireFlag(parsed, '--cua-mode', usage))
    const verified = verifyOperatorReadinessBundle(app, { phase, mode, arch, cuaMode })
    process.stdout.write(`macos-operator-readiness-bundle OK: ${JSON.stringify(verified)}\n`)
    return
  }

  if (command === 'record-operator-readiness') {
    const usage = 'Usage: record-operator-readiness <app> --phase prepare --mode internal --arch arm64 --cua-mode <bundled|download-prep>'
    const parsed = parseStrictCliArgs(rest, new Set(['--phase', '--mode', '--arch', '--cua-mode']), emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error(usage)
    const phase = parsePhase(requireFlag(parsed, '--phase', usage))
    const mode = parseBuildMode(requireFlag(parsed, '--mode', usage))
    const arch = parseArch(requireFlag(parsed, '--arch', usage))
    const cuaMode = parseCuaMode(requireFlag(parsed, '--cua-mode', usage))
    const recorded = recordOperatorReadinessReceipt(app, { phase, mode, arch, cuaMode })
    process.stdout.write(`macos-operator-readiness-receipt OK: ${JSON.stringify(recorded)}\n`)
    return
  }

  if (command === 'verify-operator-readiness-receipt') {
    const usage = 'Usage: verify-operator-readiness-receipt <app> --phase prepare --mode internal --arch arm64 --cua-mode <bundled|download-prep>'
    const parsed = parseStrictCliArgs(rest, new Set(['--phase', '--mode', '--arch', '--cua-mode']), emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error(usage)
    const phase = parsePhase(requireFlag(parsed, '--phase', usage))
    const mode = parseBuildMode(requireFlag(parsed, '--mode', usage))
    const arch = parseArch(requireFlag(parsed, '--arch', usage))
    const cuaMode = parseCuaMode(requireFlag(parsed, '--cua-mode', usage))
    const verified = verifyOperatorReadinessReceipt(app, { phase, mode, arch, expectedCuaMode: cuaMode })
    process.stdout.write(`macos-operator-readiness-receipt-verified OK: ${JSON.stringify(verified)}\n`)
    return
  }

  if (command === 'verify-payload-absence') {
    const parsed = parseStrictCliArgs(rest, new Set(['--cua-mode', '--arch']), emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error('Usage: verify-payload-absence <app> --cua-mode <mode> [--arch arm64|x64]')
    const cuaMode = parseCuaMode(parsed.values.get('--cua-mode') ?? process.env.DSH_DESKTOP_CUA_MODE ?? '')
    const arch = parseArch(parsed.values.get('--arch') ?? 'arm64')
    const report = verifyPayloadAbsence(app, cuaMode, arch)
    if (!report.ok) {
      for (const violation of report.violations) {
        process.stderr.write(`macos-payload-absence FAIL: ${violation}\n`)
      }
      process.exit(1)
    }
    process.stdout.write(`macos-payload-absence OK: ${JSON.stringify(report)}\n`)
    return
  }

  if (command === 'verify-mounted-manifest') {
    const parsed = parseStrictCliArgs(rest, new Set(['--mode', '--team-id']), emptySet)
    const [manifestPath, dmgPath, appPath] = parsed.positionals
    if (!manifestPath || !dmgPath || !appPath || parsed.positionals.length !== 3) {
      throw new Error('Usage: verify-mounted-manifest <manifest> <dmg> <app> --mode <internal|public> [--team-id TEAM]')
    }
    const mode = parseBuildMode(parsed.values.get('--mode') ?? process.env.DSH_DESKTOP_BUILD_MODE ?? '')
    const teamId = parsed.values.get('--team-id') ?? process.env.DSH_MAC_TEAM_ID
    const manifest = verifyMountedManifest({
      manifestPath,
      dmgPath,
      appPath,
      mode,
      ...(teamId === undefined ? {} : { teamId }),
    })
    process.stdout.write(`macos-mounted-manifest OK: ${JSON.stringify({ mode: manifest.mode, target: manifest.target, artifact: manifest.artifact.name })}\n`)
    return
  }

  if (command === 'assist-smoke' || command === 'assist-qualify') {
    const parsed = parseStrictCliArgs(rest, new Set(['--mode', '--team-id']), emptySet)
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) throw new Error(`Usage: ${command} <app> --mode <internal|public> [--team-id TEAM]`)
    const mode = parseBuildMode(parsed.values.get('--mode') ?? process.env.DSH_DESKTOP_BUILD_MODE ?? '')
    const teamId = parsed.values.get('--team-id') ?? process.env.DSH_MAC_TEAM_ID
    const suite: AssistVerificationSuite = command === 'assist-qualify' ? 'qualification' : 'smoke'
    const summary = runInstalledAssistGate({
      app,
      suite,
      mode,
      ...(teamId === undefined ? {} : { teamId }),
    })
    if (suite === 'qualification') assertAssistP0Qualified(summary)
    process.stdout.write(`macos-assist-gate OK: ${JSON.stringify(summary)}\n`)
    return
  }

  if (command === 'verify-installed') {
    const parsed = parseStrictCliArgs(
      rest,
      new Set(['--arch', '--mode', '--team-id', '--cua-mode', '--cua-driver-archive']),
      new Set(['--require-assist-qualification', '--allow-pinned-cua-download']),
    )
    const [app] = parsed.positionals
    if (!app || parsed.positionals.length !== 1) {
      throw new Error('Usage: verify-installed <app> --arch <arm64|x64> --mode <internal|public> [--team-id TEAM] --cua-mode <mode> [--cua-driver-archive <path> | --allow-pinned-cua-download] [--require-assist-qualification]')
    }
    const arch = parseArch(parsed.values.get('--arch') ?? process.env.DSH_BUILD_ARCH ?? '')
    const mode = parseBuildMode(parsed.values.get('--mode') ?? process.env.DSH_DESKTOP_BUILD_MODE ?? '')
    const teamId = parsed.values.get('--team-id') ?? process.env.DSH_MAC_TEAM_ID
    const cuaMode = parseCuaMode(parsed.values.get('--cua-mode') ?? process.env.DSH_DESKTOP_CUA_MODE ?? 'bundled')
    const cuaDriverArchive = parsed.values.get('--cua-driver-archive')
    const allowPinnedCuaDownload = parsed.flags.has('--allow-pinned-cua-download')
    const requireAssistQualification = parsed.flags.has('--require-assist-qualification')
    const result = await verifyInstalledMacosGates({
      app,
      arch,
      mode,
      ...(teamId === undefined ? {} : { teamId }),
      cuaMode,
      ...(cuaDriverArchive === undefined ? {} : { cuaDriverArchive }),
      allowPinnedCuaDownload,
      requireAssistQualification,
    })
    process.stdout.write(`macos-installed-gates OK: ${JSON.stringify(result)}\n`)
    return
  }

  throw new Error('Usage: verify-desktop-macos-gates.ts resolve-context|verify-no-operator-readiness-residue|verify-operator-readiness-bundle|record-operator-readiness|verify-operator-readiness-receipt|verify-payload-absence|verify-mounted-manifest|assist-smoke|assist-qualify|verify-installed ...')
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}

/**
 * macOS compressed installer size-delta CI gate comparing an assistance-bearing release candidate
 * DMG (`bundled` or `download-prep`, `arm64`) against a freshly generated private `excluded-baseline`
 * DMG from the same Tauri build, Git revision, architecture, signing mode, and compression settings.
 *
 * - Enforces private `0o600` non-symlink proof files and rejects any baseline DMG inside `dist/`.
 * - Verifies exact comparability (Git commit, release version, sourceState, raw Tauri binary SHA-256,
 *   architecture, signing mode, compression format, and DMG generator) plus live DMG bytes/SHA-256.
 * - Verifies mounted bundle absence/residue invariants (zero operator-readiness residue; zero Cua or
 *   assistance payloads in baseline; mode-consistent Cua presence/absence in candidate).
 * - Delegates the actual compressed byte budget check to `scripts/verify-desktop-cua-hygiene.mjs`
 *   (`--installer ... --baseline-bytes ... --max-delta-bytes 15000000`) without swallowing exit status.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactDigest, payloadDigest, validateReleaseManifest } from './desktop-release-manifest.ts'
import { MAX_CUA_INSTALLER_DELTA_BYTES } from './verify-desktop-cua-hygiene.mjs'
import {
  verifyNoOperatorReadinessResidue,
  verifyPayloadAbsence,
  type MacosArch,
  type MacosBuildMode,
  type SpawnSyncLike,
} from './verify-desktop-macos-gates.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DIST_DIR = join(REPO_ROOT, 'dist')
const HYGIENE_CLI_SCRIPT = join(REPO_ROOT, 'scripts/verify-desktop-cua-hygiene.mjs')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'

/** Schema version for baseline proof and candidate delta metadata records. */
export const INSTALLER_DELTA_SCHEMA_VERSION = 1

/** Record kind tag for private non-distributable `excluded-baseline` proofs. */
export const BASELINE_PROOF_KIND = 'macos-installer-excluded-baseline-v1'

/** Record kind tag for candidate installer delta metadata. */
export const CANDIDATE_META_KIND = 'macos-installer-candidate-meta-v1'

/** Allowed DMG creation methods compared for comparability. */
export type MacosDmgGenerator = 'create-dmg' | 'hdiutil-udzo'

/** Allowed DMG compression formats compared for comparability. */
export type MacosDmgCompression = 'UDZO'

/** Allowed assistance-bearing candidate Cua modes compared against `excluded-baseline`. */
export type CandidateCuaMode = 'bundled' | 'download-prep'

/** Clean/dirty source-tree flags recorded in `build-info.json`. */
export interface InstallerSourceState {
  readonly modifiedAtBuild: boolean
  readonly modifiedAtPackaging: boolean
}

/** Private, non-distributable baseline proof written for `excluded-baseline` DMGs. */
export interface InstallerBaselineProof {
  readonly schemaVersion: typeof INSTALLER_DELTA_SCHEMA_VERSION
  readonly kind: typeof BASELINE_PROOF_KIND
  readonly distributable: false
  readonly promotableToRelease: false
  readonly notarized: false
  readonly cuaMode: 'excluded-baseline'
  readonly architecture: MacosArch
  readonly mode: MacosBuildMode
  readonly gitCommit: string
  readonly releaseVersion: string
  readonly sourceState: InstallerSourceState
  readonly tauriBinarySha256: string
  readonly dmgGenerator: MacosDmgGenerator
  readonly compressionFormat: MacosDmgCompression
  readonly dmgPath: string
  readonly dmgBytes: number
  readonly dmgSha256: string
  readonly payloadSha256: string
}

/** Private candidate metadata written alongside CI DMG assembly for delta comparability checks. */
export interface CandidateInstallerDeltaMeta {
  readonly schemaVersion: typeof INSTALLER_DELTA_SCHEMA_VERSION
  readonly kind: typeof CANDIDATE_META_KIND
  readonly cuaMode: CandidateCuaMode
  readonly architecture: MacosArch
  readonly mode: MacosBuildMode
  readonly gitCommit: string
  readonly releaseVersion: string
  readonly sourceState: InstallerSourceState
  readonly tauriBinarySha256: string
  readonly dmgGenerator: MacosDmgGenerator
  readonly compressionFormat: MacosDmgCompression
  readonly dmgPath: string
  readonly dmgBytes: number
  readonly dmgSha256: string
}

/** Structured result emitted by the macOS compressed installer size delta gate. */
export interface InstallerDeltaGateResult {
  readonly ok: true
  readonly cuaMode: CandidateCuaMode
  readonly architecture: 'arm64'
  readonly mode: MacosBuildMode
  readonly gitCommit: string
  readonly releaseVersion: string
  readonly tauriBinarySha256: string
  readonly dmgGenerator: MacosDmgGenerator
  readonly compressionFormat: MacosDmgCompression
  readonly baselineBytes: number
  readonly installerBytes: number
  readonly deltaBytes: number
  readonly maxDeltaBytes: number
  readonly baselineDistributable: false
  readonly hygieneOutput: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256RegularFile(filePath: string, label: string): string {
  const abs = resolve(filePath)
  const st = lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a physical regular file, not a symlink: ${abs}`)
  }
  return createHash('sha256').update(readFileSync(abs)).digest('hex')
}

function isInsideOrEqual(parentDir: string, candidatePath: string): boolean {
  const parentReal = existsSync(parentDir) ? realpathSync(parentDir) : resolve(parentDir)
  const candidateReal = existsSync(candidatePath) ? realpathSync(candidatePath) : resolve(candidatePath)
  const rel = relative(parentReal, candidateReal)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertNotInDistDir(filePath: string, distDir: string, label: string): void {
  if (isInsideOrEqual(distDir, filePath) || isInsideOrEqual(distDir, dirname(resolve(filePath)))) {
    throw new Error(`${label} must reside outside product dist directory (${distDir}): ${filePath}`)
  }
}

function assertRegularNonEmptyFile(filePath: string, label: string): { readonly size: number; readonly sha256: string } {
  const abs = resolve(filePath)
  const st = lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a physical regular file, not a symlink: ${abs}`)
  }
  if (st.size <= 0) {
    throw new Error(`${label} must be a non-empty regular file: ${abs}`)
  }
  return { size: st.size, sha256: createHash('sha256').update(readFileSync(abs)).digest('hex') }
}

function readBuildInfoIdentity(appPath: string): {
  readonly gitCommit: string
  readonly releaseVersion: string
  readonly runtimeVersion: string
  readonly sourceState: InstallerSourceState
  readonly resourcesDir: string
} {
  const resourcesDir = join(resolve(appPath), 'Contents/Resources/resources')
  const infoPath = join(resourcesDir, 'build-info.json')
  if (!existsSync(infoPath) || lstatSync(infoPath).isSymbolicLink()) {
    throw new Error(`Missing or symlinked build-info.json at ${infoPath}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(infoPath, 'utf8'))
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.release) || !isPlainRecord(parsed.sourceState)) {
    throw new Error(`Malformed build-info.json at ${infoPath}`)
  }
  const commit = parsed.release.commit
  const version = parsed.release.version
  const runtimeVersion = parsed.runtimeVersion
  const modifiedAtBuild = parsed.sourceState.modifiedAtBuild
  const modifiedAtPackaging = parsed.sourceState.modifiedAtPackaging
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Invalid release.commit in ${infoPath}: ${String(commit)}`)
  }
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`Invalid release.version in ${infoPath}: ${String(version)}`)
  }
  if (typeof runtimeVersion !== 'string' || runtimeVersion.trim() === '') {
    throw new Error(`Missing or empty runtimeVersion in ${infoPath}`)
  }
  if (runtimeVersion !== version) {
    throw new Error(`build-info.json runtimeVersion (${runtimeVersion}) must equal release.version (${version}) in ${infoPath}`)
  }
  if (typeof modifiedAtBuild !== 'boolean' || typeof modifiedAtPackaging !== 'boolean') {
    throw new Error(`Invalid sourceState booleans in ${infoPath}`)
  }
  return {
    gitCommit: commit,
    releaseVersion: version,
    runtimeVersion,
    sourceState: { modifiedAtBuild, modifiedAtPackaging },
    resourcesDir,
  }
}

function writePrivateRegularFileAtomically(targetPath: string, content: string, label: string): void {
  const resolved = resolve(targetPath)
  const parent = dirname(resolved)
  const pst = lstatSync(parent)
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new Error(`${label} parent must be a physical directory, not a symlink: ${parent}`)
  }
  try {
    const existing = lstatSync(resolved)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular or symlinked ${label}: ${resolved}`)
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const tmpPath = join(parent, `.${basename(resolved)}.${randomBytes(8).toString('hex')}.tmp`)
  const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  try {
    writeSync(fd, content, 0, 'utf8')
  } finally {
    closeSync(fd)
  }
  try {
    if (process.platform !== 'win32') chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, resolved)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* best-effort cleanup after rename error */ }
    throw error
  }
}

function readPrivateJsonFile(filePath: string, label: string): unknown {
  const resolved = resolve(filePath)
  const parent = dirname(resolved)
  const pst = lstatSync(parent)
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new Error(`${label} parent must be a physical directory, not a symlink: ${parent}`)
  }
  const st = lstatSync(resolved)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a physical regular file, not a symlink: ${resolved}`)
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`${label} must be owner-only (0600), got mode 0${(st.mode & 0o777).toString(8)}: ${resolved}`)
  }
  return JSON.parse(readFileSync(resolved, 'utf8'))
}

function parseDmgGenerator(raw: string): MacosDmgGenerator {
  if (raw === 'create-dmg' || raw === 'hdiutil-udzo') return raw
  throw new Error(`Invalid DMG generator: ${raw} (expected create-dmg|hdiutil-udzo)`)
}

function parseDmgCompression(raw: string): MacosDmgCompression {
  if (raw === 'UDZO') return raw
  throw new Error(`Invalid DMG compression format: ${raw} (expected UDZO)`)
}

function parseCandidateCuaMode(raw: string): CandidateCuaMode {
  if (raw === 'bundled' || raw === 'download-prep') return raw
  throw new Error(`Candidate installer delta gate requires bundled or download-prep (got ${raw})`)
}

function parseArch(raw: string): MacosArch {
  if (raw === 'arm64' || raw === 'x64') return raw
  throw new Error(`Invalid architecture: ${raw} (expected arm64|x64)`)
}

function parseBuildMode(raw: string): MacosBuildMode {
  if (raw === 'internal' || raw === 'public') return raw
  throw new Error(`Invalid build mode: ${raw} (expected internal|public)`)
}

function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function parseSourceState(value: unknown, label: string): InstallerSourceState {
  if (!isPlainRecord(value) || typeof value.modifiedAtBuild !== 'boolean' || typeof value.modifiedAtPackaging !== 'boolean') {
    throw new Error(`Malformed sourceState in ${label}`)
  }
  return { modifiedAtBuild: value.modifiedAtBuild, modifiedAtPackaging: value.modifiedAtPackaging }
}

function asStringField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Record a private `0o600`, non-distributable excluded-baseline proof file for an `excluded-baseline`
 * macOS DMG outside `dist/`. Verifies baseline payload absence and zero operator-readiness residue.
 * @param options - baseline DMG, assembled baseline `.app`, raw Tauri binary, target settings, and output path.
 * @returns written baseline proof record.
 */
export function recordInstallerBaselineProof(options: {
  readonly dmgPath: string
  readonly appPath: string
  readonly tauriBinaryPath: string
  readonly arch: MacosArch
  readonly mode: MacosBuildMode
  readonly dmgGenerator: MacosDmgGenerator
  readonly compressionFormat: MacosDmgCompression
  readonly outPath: string
  readonly distDir?: string
}): InstallerBaselineProof {
  const distDir = options.distDir ?? DEFAULT_DIST_DIR
  const dmgPath = resolve(options.dmgPath)
  const appPath = resolve(options.appPath)
  const outPath = resolve(options.outPath)

  assertNotInDistDir(dmgPath, distDir, 'Excluded-baseline DMG')
  assertNotInDistDir(outPath, distDir, 'Excluded-baseline proof')

  const dmgStat = lstatSync(dmgPath)
  if (dmgStat.isSymbolicLink() || !dmgStat.isFile()) {
    throw new Error(`Excluded-baseline DMG must be a physical regular file: ${dmgPath}`)
  }
  const releaseManifestCandidate = `${dmgPath}.release.json`
  if (existsSync(releaseManifestCandidate)) {
    throw new Error(`Excluded-baseline DMG must never have a release manifest: ${releaseManifestCandidate}`)
  }

  const residue = verifyNoOperatorReadinessResidue(appPath)
  if (!residue.ok) {
    throw new Error(`Excluded-baseline app contains operator-readiness residue:\n${residue.violations.join('\n')}`)
  }
  const absence = verifyPayloadAbsence(appPath, 'excluded-baseline', options.arch)
  if (!absence.ok) {
    throw new Error(`Excluded-baseline app contains disallowed Cua/assistance payloads:\n${absence.violations.join('\n')}`)
  }

  const buildInfo = readBuildInfoIdentity(appPath)
  assertRegularNonEmptyFile(join(buildInfo.resourcesDir, 'node'), 'Excluded-baseline Resources/resources/node')
  const tauriBinarySha256 = sha256RegularFile(options.tauriBinaryPath, 'Raw Tauri binary')
  const dmgDigest = artifactDigest(dmgPath)
  const proof: InstallerBaselineProof = {
    schemaVersion: INSTALLER_DELTA_SCHEMA_VERSION,
    kind: BASELINE_PROOF_KIND,
    distributable: false,
    promotableToRelease: false,
    notarized: false,
    cuaMode: 'excluded-baseline',
    architecture: options.arch,
    mode: options.mode,
    gitCommit: buildInfo.gitCommit,
    releaseVersion: buildInfo.releaseVersion,
    sourceState: buildInfo.sourceState,
    tauriBinarySha256,
    dmgGenerator: options.dmgGenerator,
    compressionFormat: options.compressionFormat,
    dmgPath,
    dmgBytes: dmgDigest.bytes,
    dmgSha256: dmgDigest.sha256,
    payloadSha256: payloadDigest(buildInfo.resourcesDir),
  }
  writePrivateRegularFileAtomically(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'excluded-baseline proof')
  return proof
}

/**
 * Record private `0o600` comparability metadata for an assistance-bearing candidate DMG
 * (`bundled` or `download-prep`) strictly outside `dist/` so `dist/` holds only product outputs.
 * @param options - candidate DMG, assembled `.app`, raw Tauri binary, mode/settings, and output path.
 * @returns written candidate metadata record.
 */
export function recordCandidateDeltaMeta(options: {
  readonly dmgPath: string
  readonly appPath: string
  readonly tauriBinaryPath: string
  readonly cuaMode: CandidateCuaMode
  readonly arch: MacosArch
  readonly mode: MacosBuildMode
  readonly dmgGenerator: MacosDmgGenerator
  readonly compressionFormat: MacosDmgCompression
  readonly outPath: string
  readonly distDir?: string
}): CandidateInstallerDeltaMeta {
  const distDir = options.distDir ?? DEFAULT_DIST_DIR
  const dmgPath = resolve(options.dmgPath)
  const appPath = resolve(options.appPath)
  const outPath = resolve(options.outPath)

  assertNotInDistDir(outPath, distDir, 'Candidate delta metadata')

  const dmgStat = lstatSync(dmgPath)
  if (dmgStat.isSymbolicLink() || !dmgStat.isFile()) {
    throw new Error(`Candidate DMG must be a physical regular file: ${dmgPath}`)
  }
  const residue = verifyNoOperatorReadinessResidue(appPath)
  if (!residue.ok) {
    throw new Error(`Candidate app contains operator-readiness residue:\n${residue.violations.join('\n')}`)
  }

  const buildInfo = readBuildInfoIdentity(appPath)
  assertRegularNonEmptyFile(join(buildInfo.resourcesDir, 'node'), 'Candidate Resources/resources/node')
  const tauriBinarySha256 = sha256RegularFile(options.tauriBinaryPath, 'Raw Tauri binary')
  const dmgDigest = artifactDigest(dmgPath)
  const meta: CandidateInstallerDeltaMeta = {
    schemaVersion: INSTALLER_DELTA_SCHEMA_VERSION,
    kind: CANDIDATE_META_KIND,
    cuaMode: options.cuaMode,
    architecture: options.arch,
    mode: options.mode,
    gitCommit: buildInfo.gitCommit,
    releaseVersion: buildInfo.releaseVersion,
    sourceState: buildInfo.sourceState,
    tauriBinarySha256,
    dmgGenerator: options.dmgGenerator,
    compressionFormat: options.compressionFormat,
    dmgPath,
    dmgBytes: dmgDigest.bytes,
    dmgSha256: dmgDigest.sha256,
  }
  writePrivateRegularFileAtomically(outPath, `${JSON.stringify(meta, null, 2)}\n`, 'candidate delta metadata')
  return meta
}

function validateBaselineProofObject(raw: unknown): InstallerBaselineProof {
  if (!isPlainRecord(raw)) throw new Error('Excluded-baseline proof must be a JSON object')
  if (
    raw.schemaVersion !== INSTALLER_DELTA_SCHEMA_VERSION
    || raw.kind !== BASELINE_PROOF_KIND
    || raw.distributable !== false
    || raw.promotableToRelease !== false
    || raw.notarized !== false
    || raw.cuaMode !== 'excluded-baseline'
  ) {
    throw new Error(`Excluded-baseline proof failed immutable invariants: ${JSON.stringify(raw)}`)
  }
  const architecture = parseArch(asStringField(raw.architecture))
  const mode = parseBuildMode(asStringField(raw.mode))
  const dmgGenerator = parseDmgGenerator(asStringField(raw.dmgGenerator))
  const compressionFormat = parseDmgCompression(asStringField(raw.compressionFormat))
  const sourceState = parseSourceState(raw.sourceState, 'excluded-baseline proof')
  if (typeof raw.gitCommit !== 'string' || !/^[0-9a-f]{40}$/.test(raw.gitCommit)) {
    throw new Error('Excluded-baseline proof has invalid gitCommit')
  }
  if (typeof raw.releaseVersion !== 'string' || raw.releaseVersion.trim() === '') {
    throw new Error('Excluded-baseline proof has invalid releaseVersion')
  }
  if (!isValidSha256(raw.tauriBinarySha256) || !isValidSha256(raw.dmgSha256) || !isValidSha256(raw.payloadSha256)) {
    throw new Error('Excluded-baseline proof has invalid SHA-256 digest fields')
  }
  if (typeof raw.dmgPath !== 'string' || !isAbsolute(raw.dmgPath)) {
    throw new Error('Excluded-baseline proof has invalid dmgPath')
  }
  if (typeof raw.dmgBytes !== 'number' || !Number.isSafeInteger(raw.dmgBytes) || raw.dmgBytes <= 0) {
    throw new Error('Excluded-baseline proof has invalid dmgBytes')
  }
  return {
    schemaVersion: INSTALLER_DELTA_SCHEMA_VERSION,
    kind: BASELINE_PROOF_KIND,
    distributable: false,
    promotableToRelease: false,
    notarized: false,
    cuaMode: 'excluded-baseline',
    architecture,
    mode,
    gitCommit: raw.gitCommit,
    releaseVersion: raw.releaseVersion,
    sourceState,
    tauriBinarySha256: raw.tauriBinarySha256,
    dmgGenerator,
    compressionFormat,
    dmgPath: raw.dmgPath,
    dmgBytes: raw.dmgBytes,
    dmgSha256: raw.dmgSha256,
    payloadSha256: raw.payloadSha256,
  }
}

function validateCandidateMetaObject(raw: unknown): CandidateInstallerDeltaMeta {
  if (!isPlainRecord(raw)) throw new Error('Candidate delta metadata must be a JSON object')
  if (raw.schemaVersion !== INSTALLER_DELTA_SCHEMA_VERSION || raw.kind !== CANDIDATE_META_KIND) {
    throw new Error(`Candidate delta metadata failed schema invariants: ${JSON.stringify(raw)}`)
  }
  const cuaMode = parseCandidateCuaMode(asStringField(raw.cuaMode))
  const architecture = parseArch(asStringField(raw.architecture))
  const mode = parseBuildMode(asStringField(raw.mode))
  const dmgGenerator = parseDmgGenerator(asStringField(raw.dmgGenerator))
  const compressionFormat = parseDmgCompression(asStringField(raw.compressionFormat))
  const sourceState = parseSourceState(raw.sourceState, 'candidate delta metadata')
  if (typeof raw.gitCommit !== 'string' || !/^[0-9a-f]{40}$/.test(raw.gitCommit)) {
    throw new Error('Candidate delta metadata has invalid gitCommit')
  }
  if (typeof raw.releaseVersion !== 'string' || raw.releaseVersion.trim() === '') {
    throw new Error('Candidate delta metadata has invalid releaseVersion')
  }
  if (!isValidSha256(raw.tauriBinarySha256) || !isValidSha256(raw.dmgSha256)) {
    throw new Error('Candidate delta metadata has invalid SHA-256 digest fields')
  }
  if (typeof raw.dmgPath !== 'string' || !isAbsolute(raw.dmgPath)) {
    throw new Error('Candidate delta metadata has invalid dmgPath')
  }
  if (typeof raw.dmgBytes !== 'number' || !Number.isSafeInteger(raw.dmgBytes) || raw.dmgBytes <= 0) {
    throw new Error('Candidate delta metadata has invalid dmgBytes')
  }
  return {
    schemaVersion: INSTALLER_DELTA_SCHEMA_VERSION,
    kind: CANDIDATE_META_KIND,
    cuaMode,
    architecture,
    mode,
    gitCommit: raw.gitCommit,
    releaseVersion: raw.releaseVersion,
    sourceState,
    tauriBinarySha256: raw.tauriBinarySha256,
    dmgGenerator,
    compressionFormat,
    dmgPath: raw.dmgPath,
    dmgBytes: raw.dmgBytes,
    dmgSha256: raw.dmgSha256,
  }
}

/**
 * Execute the macOS compressed installer size delta gate for an assistance-bearing `arm64` DMG
 * (`bundled` or `download-prep`), verifying proof integrity, exact comparability against its own
 * private `excluded-baseline` DMG, mounted payload invariants, and delegating the actual byte
 * check to `scripts/verify-desktop-cua-hygiene.mjs`.
 * @param options - candidate/baseline paths, expected mode/arch/cuaMode, max delta cap, and test hooks.
 * @returns verified delta report.
 */
export function verifyInstallerDeltaGate(options: {
  readonly candidateDmg: string
  readonly candidateManifest: string
  readonly candidateApp: string
  readonly candidateMeta: string
  readonly baselineDmg: string
  readonly baselineProof: string
  readonly baselineApp: string
  readonly cuaMode: CandidateCuaMode
  readonly arch: MacosArch
  readonly mode: MacosBuildMode
  readonly maxDeltaBytes?: number
  readonly distDir?: string
  readonly nodeBin?: string
  readonly hygieneScript?: string
  readonly runSpawn?: SpawnSyncLike
}): InstallerDeltaGateResult {
  if (options.arch !== 'arm64') {
    throw new Error(`Assistance-bearing installer delta gate applies only to arm64 (got ${options.arch})`)
  }
  const maxDeltaBytes = options.maxDeltaBytes ?? MAX_CUA_INSTALLER_DELTA_BYTES
  if (!Number.isSafeInteger(maxDeltaBytes) || maxDeltaBytes < 0 || maxDeltaBytes > MAX_CUA_INSTALLER_DELTA_BYTES) {
    throw new Error(
      `Invalid --max-delta-bytes ${String(maxDeltaBytes)} (must be integer 0..${String(MAX_CUA_INSTALLER_DELTA_BYTES)})`,
    )
  }

  const distDir = options.distDir ?? DEFAULT_DIST_DIR
  const candidateDmg = resolve(options.candidateDmg)
  const baselineDmg = resolve(options.baselineDmg)
  const candDmgStat = lstatSync(candidateDmg)
  if (candDmgStat.isSymbolicLink() || !candDmgStat.isFile()) {
    throw new Error(`Candidate DMG must be a physical regular file, not a symlink: ${candidateDmg}`)
  }
  const baseDmgStat = lstatSync(baselineDmg)
  if (baseDmgStat.isSymbolicLink() || !baseDmgStat.isFile()) {
    throw new Error(`Excluded-baseline DMG must be a physical regular file, not a symlink: ${baselineDmg}`)
  }
  if (
    candidateDmg === baselineDmg
    || realpathSync(candidateDmg) === realpathSync(baselineDmg)
    || (candDmgStat.dev === baseDmgStat.dev && candDmgStat.ino === baseDmgStat.ino)
  ) {
    throw new Error(`Candidate DMG and excluded-baseline DMG must be distinct physical files (not aliases or hard links): ${candidateDmg}`)
  }
  const candAppStat = lstatSync(resolve(options.candidateApp))
  const baseAppStat = lstatSync(resolve(options.baselineApp))
  if (
    realpathSync(resolve(options.candidateApp)) === realpathSync(resolve(options.baselineApp))
    || (candAppStat.dev === baseAppStat.dev && candAppStat.ino === baseAppStat.ino)
  ) {
    throw new Error('Candidate mounted app and excluded-baseline mounted app must be distinct physical directories')
  }
  assertNotInDistDir(baselineDmg, distDir, 'Excluded-baseline DMG')
  assertNotInDistDir(options.baselineProof, distDir, 'Excluded-baseline proof')
  assertNotInDistDir(options.candidateMeta, distDir, 'Candidate delta metadata')

  if (existsSync(`${baselineDmg}.release.json`)) {
    throw new Error(`Excluded-baseline DMG must never carry a release manifest: ${baselineDmg}.release.json`)
  }

  const proof = validateBaselineProofObject(readPrivateJsonFile(options.baselineProof, 'Excluded-baseline proof'))
  const meta = validateCandidateMetaObject(readPrivateJsonFile(options.candidateMeta, 'Candidate delta metadata'))
  const manifest = validateReleaseManifest(JSON.parse(readFileSync(resolve(options.candidateManifest), 'utf8')))

  if (manifest.mode !== options.mode || manifest.target !== `macos-${options.arch}`) {
    throw new Error(
      `Candidate release manifest mode/target (${manifest.mode}/${manifest.target}) does not match expected (${options.mode}/macos-${options.arch})`,
    )
  }
  if (meta.cuaMode !== options.cuaMode || meta.architecture !== options.arch || meta.mode !== options.mode) {
    throw new Error(
      `Candidate delta metadata (${meta.cuaMode}/${meta.architecture}/${meta.mode}) does not match expected (${options.cuaMode}/${options.arch}/${options.mode})`,
    )
  }
  if (proof.architecture !== options.arch || proof.mode !== options.mode) {
    throw new Error(
      `Excluded-baseline proof (${proof.architecture}/${proof.mode}) is incomparable with candidate (${options.arch}/${options.mode})`,
    )
  }

  /* Verify live bytes and SHA-256 of both DMGs against their recorded digests (refuses stale/swapped files). */
  const liveCandidate = artifactDigest(candidateDmg)
  if (liveCandidate.bytes !== manifest.artifact.bytes || liveCandidate.sha256 !== manifest.artifact.sha256) {
    throw new Error('Candidate DMG bytes/SHA-256 do not match release manifest')
  }
  if (liveCandidate.bytes !== meta.dmgBytes || liveCandidate.sha256 !== meta.dmgSha256) {
    throw new Error('Candidate DMG bytes/SHA-256 do not match candidate delta metadata (stale metadata)')
  }
  const liveBaseline = artifactDigest(baselineDmg)
  if (liveBaseline.bytes !== proof.dmgBytes || liveBaseline.sha256 !== proof.dmgSha256) {
    throw new Error('Excluded-baseline DMG bytes/SHA-256 do not match baseline proof (stale or tampered baseline)')
  }

  /* Verify exact comparability across mounted apps, Tauri binary, Git revision, source state, and DMG settings. */
  const candInfo = readBuildInfoIdentity(options.candidateApp)
  const baseInfo = readBuildInfoIdentity(options.baselineApp)
  if (
    proof.gitCommit !== meta.gitCommit
    || proof.gitCommit !== manifest.release.commit
    || proof.gitCommit !== candInfo.gitCommit
    || proof.gitCommit !== baseInfo.gitCommit
  ) {
    throw new Error(
      `Incomparable Git commits across baseline/candidate proofs and mounted apps (baseline=${proof.gitCommit}, candidate=${meta.gitCommit})`,
    )
  }
  if (
    proof.releaseVersion !== meta.releaseVersion
    || proof.releaseVersion !== manifest.release.version
    || proof.releaseVersion !== candInfo.releaseVersion
    || proof.releaseVersion !== baseInfo.releaseVersion
  ) {
    throw new Error(
      `Incomparable release versions (baseline=${proof.releaseVersion}, candidate=${meta.releaseVersion})`,
    )
  }
  if (
    proof.sourceState.modifiedAtBuild !== meta.sourceState.modifiedAtBuild
    || proof.sourceState.modifiedAtPackaging !== meta.sourceState.modifiedAtPackaging
    || proof.sourceState.modifiedAtBuild !== manifest.sourceState.modifiedAtBuild
    || proof.sourceState.modifiedAtPackaging !== manifest.sourceState.modifiedAtPackaging
    || candInfo.sourceState.modifiedAtBuild !== manifest.sourceState.modifiedAtBuild
    || candInfo.sourceState.modifiedAtPackaging !== manifest.sourceState.modifiedAtPackaging
    || baseInfo.sourceState.modifiedAtBuild !== proof.sourceState.modifiedAtBuild
    || baseInfo.sourceState.modifiedAtPackaging !== proof.sourceState.modifiedAtPackaging
  ) {
    throw new Error('Incomparable or drifted sourceState across baseline, candidate, and mounted build-info.json')
  }
  if (proof.tauriBinarySha256 !== meta.tauriBinarySha256) {
    throw new Error(
      `Incomparable Tauri binary SHA-256 (baseline=${proof.tauriBinarySha256}, candidate=${meta.tauriBinarySha256})`,
    )
  }
  if (proof.dmgGenerator !== meta.dmgGenerator) {
    throw new Error(
      `Incomparable DMG compression/generator settings (baseline=${proof.dmgGenerator}/${proof.compressionFormat}, candidate=${meta.dmgGenerator}/${meta.compressionFormat})`,
    )
  }
  const liveBasePayloadSha = payloadDigest(baseInfo.resourcesDir)
  if (liveBasePayloadSha !== proof.payloadSha256) {
    throw new Error('Mounted excluded-baseline payload digest does not match baseline proof')
  }
  const liveCandPayloadSha = payloadDigest(candInfo.resourcesDir)
  if (liveCandPayloadSha !== manifest.payloadSha256) {
    throw new Error('Mounted candidate payload digest does not match candidate release manifest')
  }
  if (liveCandPayloadSha === liveBasePayloadSha) {
    throw new Error('Mounted assistance-bearing candidate payload must not be identical to excluded-baseline payload')
  }
  const candNode = assertRegularNonEmptyFile(join(candInfo.resourcesDir, 'node'), 'Mounted candidate Resources/resources/node')
  const baseNode = assertRegularNonEmptyFile(join(baseInfo.resourcesDir, 'node'), 'Mounted excluded-baseline Resources/resources/node')
  if (options.mode === 'internal' && candNode.sha256 !== baseNode.sha256) {
    throw new Error('Mounted internal baseline and candidate Resources/resources/node binaries are not byte-identical')
  }

  /* Verify mounted candidate & baseline bundle invariants: no operator-readiness residue; strict mode separation. */
  const candResidue = verifyNoOperatorReadinessResidue(options.candidateApp)
  if (!candResidue.ok) {
    throw new Error(`Candidate mounted app contains operator-readiness residue:\n${candResidue.violations.join('\n')}`)
  }
  const baseResidue = verifyNoOperatorReadinessResidue(options.baselineApp)
  if (!baseResidue.ok) {
    throw new Error(`Baseline mounted app contains operator-readiness residue:\n${baseResidue.violations.join('\n')}`)
  }
  const baseAbsence = verifyPayloadAbsence(options.baselineApp, 'excluded-baseline', options.arch)
  if (!baseAbsence.ok) {
    throw new Error(`Mounted excluded-baseline app contains disallowed payloads:\n${baseAbsence.violations.join('\n')}`)
  }

  /* Assistance-bearing arm64 candidates (both bundled and download-prep) MUST retain octopus-assist-helper and assist/manifest.json. */
  const candHelper = join(resolve(options.candidateApp), 'Contents/Helpers/octopus-assist-helper')
  if (
    !existsSync(candHelper)
    || lstatSync(candHelper).isSymbolicLink()
    || !statSync(candHelper).isFile()
    || statSync(candHelper).size === 0
  ) {
    throw new Error(`Assistance-bearing candidate (${options.cuaMode}) is missing required octopus-assist-helper: ${candHelper}`)
  }
  const candAssistManifest = join(candInfo.resourcesDir, 'assist/manifest.json')
  if (!existsSync(candAssistManifest) || lstatSync(candAssistManifest).isSymbolicLink() || !statSync(candAssistManifest).isFile()) {
    throw new Error(`Assistance-bearing candidate (${options.cuaMode}) is missing required assist/manifest.json: ${candAssistManifest}`)
  }
  const parsedAssistManifest: unknown = JSON.parse(readFileSync(candAssistManifest, 'utf8'))
  if (!isPlainRecord(parsedAssistManifest)) {
    throw new Error(`Assistance-bearing candidate assist/manifest.json must be a JSON object: ${candAssistManifest}`)
  }

  const candCuaBin = join(
    resolve(options.candidateApp),
    'Contents/Resources/resources/profile-plugins',
    PLUGIN_NAME,
    'native/cua-driver',
  )
  if (options.cuaMode === 'bundled') {
    if (!existsSync(candCuaBin) || lstatSync(candCuaBin).isSymbolicLink() || !statSync(candCuaBin).isFile()) {
      throw new Error(`Bundled candidate app is missing cua-driver (possible mixed mode): ${candCuaBin}`)
    }
  } else {
    const dlAbsence = verifyPayloadAbsence(options.candidateApp, 'download-prep', options.arch)
    if (!dlAbsence.ok) {
      throw new Error(`download-prep candidate app contains disallowed bundled payloads:\n${dlAbsence.violations.join('\n')}`)
    }
  }

  /* Delegate actual byte budget gate to existing scripts/verify-desktop-cua-hygiene.mjs without swallowing status. */
  const nodeBin = options.nodeBin ?? process.execPath
  const hygieneScript = options.hygieneScript ?? HYGIENE_CLI_SCRIPT
  const runner: SpawnSyncLike = options.runSpawn ?? ((cmd, args, opts) => spawnSync(cmd, args, opts))
  const res = runner(
    nodeBin,
    [
      hygieneScript,
      '--installer',
      candidateDmg,
      '--baseline-bytes',
      String(liveBaseline.bytes),
      '--max-delta-bytes',
      String(maxDeltaBytes),
    ],
    { encoding: 'utf8', timeout: 30_000 },
  )
  const deltaBytes = liveCandidate.bytes - liveBaseline.bytes
  if (res.error !== undefined || res.signal || res.status !== 0) {
    const retryHint = options.cuaMode === 'bundled' && deltaBytes > maxDeltaBytes
      ? ' Retry workflow explicitly with cua_mode=download-prep to stay within the 15000000 B compressed installer budget.'
      : ''
    throw new Error(
      `Compressed installer size delta gate FAILED (cuaMode=${options.cuaMode}, baseline=${String(liveBaseline.bytes)} B, installer=${String(liveCandidate.bytes)} B, delta=${String(deltaBytes)} B, limit=${String(maxDeltaBytes)} B): ${res.error?.message ?? res.stderr.trim()}${retryHint}`,
    )
  }
  const hygieneOutput = res.stdout.trim()
  const expectedLine = `cua-size-budget OK: installer=${String(liveCandidate.bytes)} B, baseline=${String(liveBaseline.bytes)} B, delta=${String(deltaBytes)} B (limit ${String(maxDeltaBytes)} B)`
  if (!hygieneOutput.includes(expectedLine)) {
    throw new Error(`Unexpected verify-desktop-cua-hygiene.mjs output (expected "${expectedLine}", got "${hygieneOutput}")`)
  }

  return {
    ok: true,
    cuaMode: options.cuaMode,
    architecture: 'arm64',
    mode: options.mode,
    gitCommit: proof.gitCommit,
    releaseVersion: proof.releaseVersion,
    tauriBinarySha256: proof.tauriBinarySha256,
    dmgGenerator: proof.dmgGenerator,
    compressionFormat: proof.compressionFormat,
    baselineBytes: liveBaseline.bytes,
    installerBytes: liveCandidate.bytes,
    deltaBytes,
    maxDeltaBytes,
    baselineDistributable: false,
    hygieneOutput,
  }
}

function parseStrictFlags(argv: readonly string[], allowedValues: ReadonlySet<string>): ReadonlyMap<string, string> {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === undefined) continue
    if (!allowedValues.has(flag)) throw new Error(`Unknown or unexpected CLI argument: ${flag}`)
    if (values.has(flag)) throw new Error(`Duplicate CLI option: ${flag}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    values.set(flag, value)
    i += 1
  }
  return values
}

function requireOpt(map: ReadonlyMap<string, string>, flag: string): string {
  const val = map.get(flag)
  if (val === undefined) throw new Error(`Missing required CLI option: ${flag}`)
  return val
}

function runCli(argv: readonly string[]): void {
  const [command, ...rest] = argv
  if (command === 'record-baseline-proof') {
    const opts = parseStrictFlags(
      rest,
      new Set(['--dmg', '--app', '--tauri-bin', '--arch', '--mode', '--dmg-generator', '--compression', '--out']),
    )
    const proof = recordInstallerBaselineProof({
      dmgPath: requireOpt(opts, '--dmg'),
      appPath: requireOpt(opts, '--app'),
      tauriBinaryPath: requireOpt(opts, '--tauri-bin'),
      arch: parseArch(requireOpt(opts, '--arch')),
      mode: parseBuildMode(requireOpt(opts, '--mode')),
      dmgGenerator: parseDmgGenerator(requireOpt(opts, '--dmg-generator')),
      compressionFormat: parseDmgCompression(requireOpt(opts, '--compression')),
      outPath: requireOpt(opts, '--out'),
    })
    process.stdout.write(`macos-installer-baseline-proof OK: ${JSON.stringify(proof)}\n`)
    return
  }

  if (command === 'record-candidate-meta') {
    const opts = parseStrictFlags(
      rest,
      new Set(['--dmg', '--app', '--tauri-bin', '--cua-mode', '--arch', '--mode', '--dmg-generator', '--compression', '--out']),
    )
    const meta = recordCandidateDeltaMeta({
      dmgPath: requireOpt(opts, '--dmg'),
      appPath: requireOpt(opts, '--app'),
      tauriBinaryPath: requireOpt(opts, '--tauri-bin'),
      cuaMode: parseCandidateCuaMode(requireOpt(opts, '--cua-mode')),
      arch: parseArch(requireOpt(opts, '--arch')),
      mode: parseBuildMode(requireOpt(opts, '--mode')),
      dmgGenerator: parseDmgGenerator(requireOpt(opts, '--dmg-generator')),
      compressionFormat: parseDmgCompression(requireOpt(opts, '--compression')),
      outPath: requireOpt(opts, '--out'),
    })
    process.stdout.write(`macos-installer-candidate-meta OK: ${JSON.stringify(meta)}\n`)
    return
  }

  if (command === 'verify-delta') {
    const opts = parseStrictFlags(
      rest,
      new Set([
        '--candidate-dmg',
        '--candidate-manifest',
        '--candidate-app',
        '--candidate-meta',
        '--baseline-dmg',
        '--baseline-proof',
        '--baseline-app',
        '--cua-mode',
        '--arch',
        '--mode',
        '--max-delta-bytes',
      ]),
    )
    const maxRaw = opts.get('--max-delta-bytes')
    const maxDeltaBytes = maxRaw === undefined ? MAX_CUA_INSTALLER_DELTA_BYTES : Number(maxRaw)
    const report = verifyInstallerDeltaGate({
      candidateDmg: requireOpt(opts, '--candidate-dmg'),
      candidateManifest: requireOpt(opts, '--candidate-manifest'),
      candidateApp: requireOpt(opts, '--candidate-app'),
      candidateMeta: requireOpt(opts, '--candidate-meta'),
      baselineDmg: requireOpt(opts, '--baseline-dmg'),
      baselineProof: requireOpt(opts, '--baseline-proof'),
      baselineApp: requireOpt(opts, '--baseline-app'),
      cuaMode: parseCandidateCuaMode(requireOpt(opts, '--cua-mode')),
      arch: parseArch(requireOpt(opts, '--arch')),
      mode: parseBuildMode(requireOpt(opts, '--mode')),
      maxDeltaBytes,
    })
    process.stdout.write(`macos-installer-delta OK: ${JSON.stringify(report)}\n`)
    return
  }

  throw new Error('Usage: verify-macos-installer-delta.ts record-baseline-proof|record-candidate-meta|verify-delta ...')
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

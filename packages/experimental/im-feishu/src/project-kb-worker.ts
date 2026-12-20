/**
 * Confined per-project headless `octopus-kb` worker client for Linux Project Hub.
 *
 * Security & correctness invariants:
 * - Never discovers implicit host Python on `PATH`; invokes ONLY an explicitly packaged or
 *   configured Python runtime with `-B -s -S`, scrubbed environment (`PYTHONNOUSERSITE=1`,
 *   `PYTHONDONTWRITEBYTECODE=1`, empty `PATH`, zero API keys), per-project `cwd`/`TMPDIR`,
 *   and optional Linux Landlock confinement (`landlock-run`) plus resource timeouts.
 * - Never relies on the default KB `auto` search layer (which hides raw hits when a non-INDEX
 *   wiki page exists); always invokes explicit `layer: 'raw'` or `layer: 'all'`.
 * - Enforces source visibility at the server boundary: denies unverified wiki prose
 *   (`unverified-wiki-summary`), `source-removed` derivatives, and unauthorized/unpinned
 *   wiki links, citations, navigation, or neighbor references.
 * - Intersects employee queries strictly with immutable `pinnedAssetDigests` so newly uploaded
 *   vault documents never leak into pinned employee snapshots.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import { access, lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

/** Explicit bounded document extensions accepted by the headless Linux `octopus-kb` closure. */
export const SUPPORTED_PROJECT_KB_EXTENSIONS = ['.md', '.txt', '.csv', '.pdf', '.xlsx'] as const

/** Default KB library identifier used when a caller does not scope a project-specific library ID. */
export const DEFAULT_PROJECT_KB_LIBRARY_ID = 'project-kb'

/** Default maximum number of authorized hits returned by {@link ProjectKbWorker.retrieve}. */
export const DEFAULT_PROJECT_KB_RETRIEVE_LIMIT = 12

/** Hard ceiling on authorized hits returned by {@link ProjectKbWorker.retrieve}, matching the API limit. */
export const MAX_PROJECT_KB_RETRIEVE_LIMIT = 50

/** Maximum candidate page size accepted by `documents/search.py` (`search_passages`). */
const SIDECAR_SEARCH_PAGE_LIMIT_CEILING = 100

/** Maximum serialized response byte budget accepted by `documents/search.py` (`search_passages`). */
const SIDECAR_SEARCH_MAX_BYTES_CEILING = 64_000

/** Maximum excerpt character budget accepted by `documents/search.py` (`search_passages`). */
const SIDECAR_SEARCH_MAX_CHARS_CEILING = 100_000

/** Maximum paginated sidecar search rounds per retrieval call to bound worker CPU and latency. */
const MAX_RETRIEVE_PAGES = 8

/** Validated configuration for the confined headless `octopus-kb` worker. */
export const projectKbWorkerConfigSchema = z.object({
  /** Packaged Linux `kb-runtime` root directory (containing `usr/bin/python3.11` & `sidecar/sidecar.py`). */
  kbRuntimeRoot: z.string().min(1).optional(),
  /** Explicit test-only Python binary path (never falls back to host `PATH`). */
  explicitPythonBin: z.string().min(1).optional(),
  /** Explicit test-only `sidecar.py` path (paired with `explicitPythonBin`). */
  explicitSidecarPath: z.string().min(1).optional(),
  /** Optional `landlock-run` binary path for Linux kernel filesystem confinement. */
  landlockRunPath: z.string().min(1).optional(),
  /** Maximum runtime per confined worker invocation in milliseconds. */
  workerTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  /** Maximum stdout/stderr buffer bytes captured from one worker invocation. */
  maxOutputBytes: z.number().int().min(64 * 1024).max(16 * 1024 * 1024).default(4 * 1024 * 1024),
  /** Soft virtual/RSS memory limit hint (MB) enforced when `prlimit` / Landlock wrapper is used. */
  memoryLimitMb: z.number().int().min(128).max(4096).default(512),
  /** CPU time limit (seconds) enforced via `prlimit --cpu` on Linux workers. */
  cpuLimitSec: z.number().int().min(5).max(300).default(30),
  /** Maximum writable file size (MB) enforced via `prlimit --fsize` on Linux workers. */
  maxFileSizeMb: z.number().int().min(4).max(1024).default(64),
  /** Maximum open file descriptors enforced via `prlimit --nofile` on Linux workers. */
  maxOpenFiles: z.number().int().min(64).max(4096).default(256),
  /**
   * Require kernel confinement (`landlock-run` + `prlimit`) on Linux with zero silent
   * unconfined fallback. Defaults to `true` for packaged Linux runtimes.
   */
  requireConfinement: z.boolean().optional(),
}).strict()

/** Raw input config for {@link ProjectKbWorker}. */
export type ProjectKbWorkerConfigInput = z.input<typeof projectKbWorkerConfigSchema>

/** Resolved configuration for {@link ProjectKbWorker}. */
export interface ResolvedProjectKbWorkerSpec {
  readonly mode: 'packaged' | 'explicit' | 'unconfigured'
  readonly pythonBin: string | null
  readonly sidecarPath: string | null
  readonly kbResourceRoot: string | null
  readonly sitePackagesPath: string | null
  readonly ldLibraryPath: string | null
  readonly landlockRunPath: string | null
  readonly workerTimeoutMs: number
  readonly maxOutputBytes: number
  readonly memoryLimitMb: number
  readonly cpuLimitSec: number
  readonly maxFileSizeMb: number
  readonly maxOpenFiles: number
  readonly requireConfinement: boolean
}

/** One verified KB passage hit returned after server-side visibility & digest filtering. */
export interface AuthorizedProjectKbHit {
  readonly passageId: string
  readonly path: string
  readonly text: string
  readonly verification: 'source-verified'
  readonly sourceDigest: string
  readonly score: number | null
  readonly layer: 'raw' | 'wiki'
}

/** Structured result of one authorized KB retrieval call. */
export interface AuthorizedProjectKbRetrieveResult {
  readonly layer: 'raw' | 'all'
  readonly hits: readonly AuthorizedProjectKbHit[]
  readonly deniedUnverifiedCount: number
  readonly deniedRemovedOrUnauthorizedCount: number
}

/** Structured result of one authorized KB document or passage read. */
export interface AuthorizedProjectKbReadResult {
  readonly path: string
  readonly sourceDigest: string
  readonly text: string
  readonly verification: 'source-verified'
  readonly truncated: boolean
}

/** Structured result of deleting or superseding one raw KB source document. */
export interface ProjectKbDeleteSourceResult {
  readonly deleted: boolean
  readonly rawRelPath: string
  readonly impactedWikiPages: readonly string[]
  readonly impactedNeighbors: readonly string[]
}

/** Non-network health & converter readiness report from `self-test` + `runtime-check`. */
export interface ProjectKbReadinessReport {
  readonly ready: boolean
  readonly mode: ResolvedProjectKbWorkerSpec['mode']
  readonly supportedConverters: readonly string[]
  readonly fts5: boolean
  readonly trigram: boolean
  readonly pypdf: boolean
  readonly xlsx: boolean
  readonly landlockEnforced: boolean
  readonly memoryLimitEnforced: boolean
  readonly reason: string | null
}

/** Error raised by {@link ProjectKbWorker} on confinement, validation, or denial failures. */
export class ProjectKbWorkerError extends Error {
  /** Closed error code classifying the KB worker rejection or runtime failure. */
  readonly code:
    | 'KB_UNCONFIGURED'
    | 'KB_UNSAFE_PATH'
    | 'KB_UNSUPPORTED_EXTENSION'
    | 'KB_CONFINEMENT_VIOLATION'
    | 'KB_UNVERIFIED_WIKI_DENIED'
    | 'KB_SOURCE_REMOVED_DENIED'
    | 'KB_SOURCE_UNAUTHORIZED'
    | 'KB_WORKER_FAILED'

  constructor(code: ProjectKbWorkerError['code'], message: string) {
    super(message)
    this.name = 'ProjectKbWorkerError'
    this.code = code
  }
}

/**
 * Resolve explicit worker launch parameters without ever probing host `PATH` Python.
 *
 * @param input - Raw worker configuration.
 * @returns Fully resolved worker runtime specification.
 */
export function resolveProjectKbWorkerSpec(input: ProjectKbWorkerConfigInput = {}): ResolvedProjectKbWorkerSpec {
  const parsed = projectKbWorkerConfigSchema.parse(input)
  if (parsed.kbRuntimeRoot !== undefined) {
    const root = resolve(parsed.kbRuntimeRoot)
    const pythonBin = join(root, 'usr/bin/python3.11')
    const sidecarPath = join(root, 'sidecar/sidecar.py')
    const kbResourceRoot = join(root, 'sidecar/kb')
    const sitePackagesPath = join(root, 'site')
    const multiarch = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu'
    const ldLibraryPath = `${join(root, 'usr/lib', multiarch)}:${join(root, 'lib', multiarch)}`
    return {
      mode: 'packaged',
      pythonBin,
      sidecarPath,
      kbResourceRoot,
      sitePackagesPath,
      ldLibraryPath,
      landlockRunPath: parsed.landlockRunPath !== undefined ? resolve(parsed.landlockRunPath) : null,
      workerTimeoutMs: parsed.workerTimeoutMs,
      maxOutputBytes: parsed.maxOutputBytes,
      memoryLimitMb: parsed.memoryLimitMb,
      cpuLimitSec: parsed.cpuLimitSec,
      maxFileSizeMb: parsed.maxFileSizeMb,
      maxOpenFiles: parsed.maxOpenFiles,
      requireConfinement: parsed.requireConfinement ?? true,
    }
  }
  if (parsed.explicitPythonBin !== undefined && parsed.explicitSidecarPath !== undefined) {
    const sidecarPath = resolve(parsed.explicitSidecarPath)
    const sidecarDir = resolve(sidecarPath, '..')
    return {
      mode: 'explicit',
      pythonBin: resolve(parsed.explicitPythonBin),
      sidecarPath,
      kbResourceRoot: join(sidecarDir, 'kb'),
      sitePackagesPath: null,
      ldLibraryPath: null,
      landlockRunPath: parsed.landlockRunPath !== undefined ? resolve(parsed.landlockRunPath) : null,
      workerTimeoutMs: parsed.workerTimeoutMs,
      maxOutputBytes: parsed.maxOutputBytes,
      memoryLimitMb: parsed.memoryLimitMb,
      cpuLimitSec: parsed.cpuLimitSec,
      maxFileSizeMb: parsed.maxFileSizeMb,
      maxOpenFiles: parsed.maxOpenFiles,
      requireConfinement: parsed.requireConfinement ?? (parsed.landlockRunPath !== undefined),
    }
  }
  return {
    mode: 'unconfigured',
    pythonBin: null,
    sidecarPath: null,
    kbResourceRoot: null,
    sitePackagesPath: null,
    ldLibraryPath: null,
    landlockRunPath: null,
    workerTimeoutMs: parsed.workerTimeoutMs,
    maxOutputBytes: parsed.maxOutputBytes,
    memoryLimitMb: parsed.memoryLimitMb,
    cpuLimitSec: parsed.cpuLimitSec,
    maxFileSizeMb: parsed.maxFileSizeMb,
    maxOpenFiles: parsed.maxOpenFiles,
    requireConfinement: parsed.requireConfinement ?? false,
  }
}

/**
 * Validate that `candidate` stays strictly inside `rootDir` with zero symlink traversal.
 *
 * @param rootDir - Canonicalized confinement root directory.
 * @param relativeOrChildPath - Relative path or child path to verify.
 * @returns Canonical absolute path strictly inside `rootDir`.
 */
export async function assertConfinedProjectPath(rootDir: string, relativeOrChildPath: string): Promise<string> {
  if (relativeOrChildPath.includes('\0')) {
    throw new ProjectKbWorkerError('KB_UNSAFE_PATH', 'Path contains null byte')
  }
  const canonicalRoot = await realpath(rootDir)
  const target = isAbsolute(relativeOrChildPath)
    ? resolve(relativeOrChildPath)
    : resolve(canonicalRoot, relativeOrChildPath)
  const rel = relative(canonicalRoot, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ProjectKbWorkerError(
      'KB_CONFINEMENT_VIOLATION',
      `Path '${relativeOrChildPath}' escapes project root boundary`,
    )
  }
  // Walk each existing segment beneath canonicalRoot to reject symlinks before following them.
  const segments = rel.split(sep).filter(Boolean)
  let probe = canonicalRoot
  for (const segment of segments) {
    probe = join(probe, segment)
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        throw new ProjectKbWorkerError('KB_UNSAFE_PATH', `Refusing symlink inside project workspace at '${rel}'`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') break
      throw error
    }
  }
  return target
}

/**
 * Check whether a file extension is in the explicit bounded converter allowlist.
 *
 * @param filePath - Relative or basename file path.
 * @returns True when the extension is supported by the packaged Linux KB closure.
 */
export function isSupportedProjectKbFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  return (SUPPORTED_PROJECT_KB_EXTENSIONS as readonly string[]).includes(ext)
}

/**
 * Derive a deterministic `documents.sqlite` document ID uniquely scoped to one vault `raw/` relative path.
 *
 * @param rawRelPath - Vault-relative raw Markdown path (for example `raw/docs-note.md`).
 * @returns Deterministic document identifier passed to `register-source-revision` and `delete-document`.
 */
export function deriveProjectKbDocumentId(rawRelPath: string): string {
  return `kbdoc-${createHash('sha256').update(rawRelPath).digest('hex').slice(0, 24)}`
}

function normalizeSourceDigest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('sha256:') && /^[0-9a-f]{64}$/i.test(trimmed.slice(7))) {
    return trimmed.slice(7).toLowerCase()
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase()
  return null
}

/** Strip or deny unauthorized `[[wiki]]` navigation targets, citations, or neighbor links. */
function containsUnauthorizedWikiReference(
  text: string,
  removedSourcePaths: ReadonlySet<string>,
  disallowedSourcePaths?: ReadonlySet<string>,
): boolean {
  const checkSet = (paths: ReadonlySet<string>): boolean => {
    for (const blocked of paths) {
      if (blocked.length > 0 && text.includes(blocked)) return true
      const base = blocked.split('/').at(-1)
      if (base && base.length > 2) {
        const stem = base.replace(/\.[^.]+$/, '')
        if (text.includes(`[[${stem}]]`) || text.includes(`[[${base}]]`)) return true
      }
    }
    return false
  }
  if (removedSourcePaths.size > 0 && checkSet(removedSourcePaths)) return true
  if (disallowedSourcePaths !== undefined && disallowedSourcePaths.size > 0 && checkSet(disallowedSourcePaths)) {
    return true
  }
  return false
}

/**
 * Inspect structured citations, source links, navigation paths, or neighbor references
 * returned alongside a KB hit and verify none reference a removed, unauthorized, or unpinned source.
 */
function hasUnauthorizedStructuredSourceRefs(
  row: Record<string, unknown>,
  authorizedRawPaths: ReadonlySet<string>,
  removedSourcePaths: ReadonlySet<string>,
): boolean {
  const coverage = typeof row['coverageStatus'] === 'string'
    ? row['coverageStatus']
    : (typeof row['coverage_status'] === 'string' ? row['coverage_status'] : '')
  if (coverage === 'source-removed') return true
  const refKeys = ['citations', 'sources', 'sourcePaths', 'source_paths', 'links', 'neighbors', 'staleSources', 'stale_sources'] as const
  for (const key of refKeys) {
    const val = row[key]
    if (!Array.isArray(val)) continue
    if ((key === 'staleSources' || key === 'stale_sources') && val.length > 0) return true
    for (const entry of val) {
      const refPath = typeof entry === 'string'
        ? entry
        : (typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>)['path'] === 'string'
          ? String((entry as Record<string, unknown>)['path'])
          : '')
      if (refPath.length === 0) continue
      if (removedSourcePaths.has(refPath)) return true
      if (refPath.startsWith('raw/') && !authorizedRawPaths.has(refPath)) return true
    }
  }
  return false
}

function resolveLinuxPrlimitBin(): string | null {
  if (process.platform !== 'linux') return null
  for (const candidate of ['/usr/bin/prlimit', '/bin/prlimit']) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Verify that `itemDigest` from `sidecar.py` matches either the caller-recorded normalized KB
 * raw page digest (`expectedKbRawDigest`), the canonical asset digest (`canonicalDigest`), or
 * (when caller did not supply `expectedKbRawDigest`) the live SHA-256 of the confined `raw/`
 * page on disk inside `projectKbRoot`.
 */
async function verifyKbRawDigest(input: {
  readonly projectKbRoot: string
  readonly itemPath: string
  readonly itemDigest: string | null
  readonly canonicalDigest: string
  readonly expectedKbRawDigest?: string | undefined
  readonly fileDigestCache?: Map<string, string | null> | undefined
}): Promise<boolean> {
  if (input.expectedKbRawDigest !== undefined) {
    return input.itemDigest !== null && input.itemDigest === input.expectedKbRawDigest
  }
  if (input.itemDigest === null) return true
  if (input.itemDigest === input.canonicalDigest) return true
  let actualDigest = input.fileDigestCache?.get(input.itemPath)
  if (actualDigest === undefined) {
    try {
      const confined = await assertConfinedProjectPath(input.projectKbRoot, input.itemPath)
      const bytes = await readFile(confined)
      actualDigest = createHash('sha256').update(bytes).digest('hex')
    } catch {
      actualDigest = null
    }
    input.fileDigestCache?.set(input.itemPath, actualDigest)
  }
  return actualDigest !== null && input.itemDigest === actualDigest
}

/**
 * Server-side confined `octopus-kb` worker enforcing per-project isolation, explicit
 * `raw`/`all` layer invocation, and strict source-visibility / digest filtering.
 */
export class ProjectKbWorker {
  /** Resolved runtime paths, confinement flags, and timeouts for this worker. */
  readonly spec: ResolvedProjectKbWorkerSpec
  private landlockProbeVerified: boolean | null = null

  constructor(config: ProjectKbWorkerConfigInput = {}) {
    this.spec = resolveProjectKbWorkerSpec(config)
  }

  private async verifyLinuxLandlockProbe(landlockBin: string): Promise<boolean> {
    if (this.landlockProbeVerified === true) return true
    try {
      await access(landlockBin, fsConstants.X_OK)
      const probeLine = await new Promise<string>((resolveProbe, rejectProbe) => {
        execFile(
          landlockBin,
          ['--probe'],
          { timeout: 10_000, encoding: 'utf8' },
          (error, out, err) => {
            if (error) {
              rejectProbe(new ProjectKbWorkerError('KB_CONFINEMENT_VIOLATION', `landlock-run --probe failed: ${err || error.message}`))
              return
            }
            resolveProbe(out.trim())
          },
        )
      })
      const enforced = probeLine.startsWith('landlock: fully enforced')
        || probeLine.startsWith('landlock: partially enforced')
      this.landlockProbeVerified = enforced
      return enforced
    } catch {
      this.landlockProbeVerified = false
      return false
    }
  }

  /**
   * Invoke one JSON request against the confined headless `sidecar.py` inside a project's
   * isolated `kbRoot` and `tmpDir`.
   *
   * @param projectKbRoot - Per-project isolated KB vault directory.
   * @param projectTmpDir - Per-project isolated temp directory.
   * @param payload - JSON request sent on stdin to `sidecar.py`.
   * @param extraReadOnlyPaths - Optional confined source paths granted read-only for this call.
   * @returns Parsed JSON response object from `sidecar.py`.
   */
  private async invokeSidecar(
    projectKbRoot: string,
    projectTmpDir: string,
    payload: Record<string, unknown>,
    extraReadOnlyPaths?: readonly string[],
  ): Promise<Record<string, unknown>> {
    if (this.spec.mode === 'unconfigured' || this.spec.pythonBin === null || this.spec.sidecarPath === null) {
      throw new ProjectKbWorkerError('KB_UNCONFIGURED', 'Headless octopus-kb runtime is not configured on this host')
    }
    await mkdir(projectKbRoot, { recursive: true, mode: 0o700 })
    await mkdir(projectTmpDir, { recursive: true, mode: 0o700 })
    const canonicalVault = await realpath(projectKbRoot)
    const canonicalTmp = await realpath(projectTmpDir)

    const env: Record<string, string> = {
      PATH: '',
      HOME: canonicalTmp,
      TMPDIR: canonicalTmp,
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
    }
    if (this.spec.kbResourceRoot !== null) {
      env['OCTOPUS_KB_ROOT'] = this.spec.kbResourceRoot
    }
    if (this.spec.mode === 'packaged') {
      const kbRoot = resolve(this.spec.sidecarPath, '../..')
      env['PYTHONHOME'] = join(kbRoot, 'usr')
      const sidecarDir = join(kbRoot, 'sidecar')
      env['PYTHONPATH'] = [this.spec.sitePackagesPath, sidecarDir, join(sidecarDir, 'kb/src')]
        .filter((item): item is string => item !== null)
        .join(':')
      if (this.spec.ldLibraryPath !== null) {
        env['LD_LIBRARY_PATH'] = this.spec.ldLibraryPath
      }
    } else {
      const sidecarDir = resolve(this.spec.sidecarPath, '..')
      env['PYTHONPATH'] = `${sidecarDir}:${join(sidecarDir, 'kb/src')}`
    }

    const pythonArgs = this.spec.mode === 'packaged'
      ? ['-B', '-s', '-S', this.spec.sidecarPath]
      : ['-B', '-s', this.spec.sidecarPath]
    const requestJson = JSON.stringify({ ...payload, vault: canonicalVault })

    let execBin = this.spec.pythonBin
    let execArgs = pythonArgs
    const enforceLinuxConfinement = process.platform === 'linux' && this.spec.requireConfinement
    if (process.platform === 'linux') {
      const landlockBin = this.spec.landlockRunPath
      const landlockPresent = landlockBin !== null && existsSync(landlockBin)
      if (enforceLinuxConfinement) {
        if (!landlockPresent) {
          throw new ProjectKbWorkerError(
            'KB_CONFINEMENT_VIOLATION',
            'Linux KB worker requires landlock-run confinement; refusing silent unconfined fallback',
          )
        }
        const enforced = await this.verifyLinuxLandlockProbe(landlockBin)
        if (!enforced) {
          throw new ProjectKbWorkerError(
            'KB_CONFINEMENT_VIOLATION',
            'Linux kernel Landlock confinement is not active for landlock-run; refusing silent unconfined fallback',
          )
        }
      }
      if (landlockPresent) {
        const runtimeRoRoots = this.spec.mode === 'packaged'
          ? [resolve(this.spec.sidecarPath, '../..')]
          : [dirname(this.spec.sidecarPath), dirname(this.spec.pythonBin)]
        const roPaths = [...new Set([
          ...runtimeRoRoots,
          '/usr/lib',
          '/lib',
          '/lib64',
          '/etc/ld.so.cache',
          '/etc/ld.so.conf',
          '/etc/ld.so.conf.d',
          '/dev/urandom',
          '/dev/zero',
          ...(extraReadOnlyPaths ?? []),
        ])].filter(p => existsSync(p))
        const rwPaths = [
          canonicalVault,
          canonicalTmp,
          ...(existsSync('/dev/null') ? ['/dev/null'] : []),
        ]
        execBin = landlockBin
        execArgs = [
          ...roPaths.flatMap(p => ['--ro', p]),
          ...rwPaths.flatMap(p => ['--rw', p]),
          '--',
          this.spec.pythonBin,
          ...pythonArgs,
        ]
      }
    }
    const prlimitBin = resolveLinuxPrlimitBin()
    if (enforceLinuxConfinement && prlimitBin === null) {
      throw new ProjectKbWorkerError(
        'KB_CONFINEMENT_VIOLATION',
        'Linux KB worker requires prlimit resource bounds; refusing silent unbounded execution',
      )
    }
    if (prlimitBin !== null) {
      const limitBytes = String(this.spec.memoryLimitMb * 1024 * 1024)
      const fsizeBytes = String(this.spec.maxFileSizeMb * 1024 * 1024)
      execArgs = [
        `--as=${limitBytes}`,
        `--cpu=${this.spec.cpuLimitSec}`,
        `--fsize=${fsizeBytes}`,
        `--nofile=${this.spec.maxOpenFiles}`,
        '--',
        execBin,
        ...execArgs,
      ]
      execBin = prlimitBin
    }

    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolveProc, rejectProc) => {
      const child = execFile(
        execBin,
        execArgs,
        {
          cwd: canonicalTmp,
          env,
          timeout: this.spec.workerTimeoutMs,
          maxBuffer: this.spec.maxOutputBytes,
          encoding: 'utf8',
        },
        (error, out, err) => {
          if (error) {
            rejectProc(new ProjectKbWorkerError(
              'KB_WORKER_FAILED',
              `Confined KB worker failed for command '${String(payload['command'])}': ${err.slice(-600) || error.message}`,
            ))
            return
          }
          resolveProc({ stdout: out, stderr: err })
        },
      )
      child.stdin?.end(requestJson, 'utf8')
    })

    const trimmed = stdout.trim()
    if (trimmed.length === 0) {
      throw new ProjectKbWorkerError(
        'KB_WORKER_FAILED',
        `Confined KB worker returned empty output (stderr: ${stderr.slice(-400)})`,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new ProjectKbWorkerError('KB_WORKER_FAILED', 'Confined KB worker returned invalid JSON')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ProjectKbWorkerError('KB_WORKER_FAILED', 'Confined KB worker returned non-object JSON')
    }
    const obj = parsed as Record<string, unknown>
    if (obj['ok'] !== true) {
      throw new ProjectKbWorkerError(
        'KB_WORKER_FAILED',
        `Confined KB worker error: ${typeof obj['error'] === 'string' ? obj['error'] : 'unknown error'}`,
      )
    }
    return obj
  }

  /**
   * Run non-network offline readiness checks (`self-test` + `runtime-check`) against a scratch vault.
   *
   * @param probeDir - Disposable per-host probe directory.
   * @returns Structured readiness summary.
   */
  async inspectReadiness(probeDir: string): Promise<ProjectKbReadinessReport> {
    const memoryLimitEnforced = resolveLinuxPrlimitBin() !== null
    if (this.spec.mode === 'unconfigured' || this.spec.pythonBin === null || this.spec.sidecarPath === null) {
      return {
        ready: false,
        mode: 'unconfigured',
        supportedConverters: SUPPORTED_PROJECT_KB_EXTENSIONS,
        fts5: false,
        trigram: false,
        pypdf: false,
        xlsx: false,
        landlockEnforced: false,
        memoryLimitEnforced,
        reason: 'Headless octopus-kb runtime is not configured',
      }
    }
    try {
      await access(this.spec.pythonBin, fsConstants.X_OK)
      await access(this.spec.sidecarPath, fsConstants.R_OK)
      const landlockBin = this.spec.landlockRunPath
      const landlockPromise: Promise<boolean> = (
        landlockBin !== null && process.platform === 'linux' && existsSync(landlockBin)
      )
        ? new Promise<boolean>((resolveProbe, rejectProbe) => {
          execFile(
            landlockBin,
            ['--probe'],
            { timeout: Math.min(this.spec.workerTimeoutMs, 10_000), encoding: 'utf8' },
            (error, out, err) => {
              if (error) {
                rejectProbe(new ProjectKbWorkerError('KB_WORKER_FAILED', `landlock-run --probe failed: ${err || error.message}`))
                return
              }
              const probeLine = out.trim()
              resolveProbe(
                probeLine.startsWith('landlock: fully enforced')
                || probeLine.startsWith('landlock: partially enforced'),
              )
            },
          )
        })
        : Promise.resolve(false)
      const [landlockEnforced, self, rt] = await Promise.all([
        landlockPromise,
        this.invokeSidecar(join(probeDir, 'vault-self'), join(probeDir, 'tmp-self'), { command: 'self-test' }),
        this.invokeSidecar(join(probeDir, 'vault-rt'), join(probeDir, 'tmp-rt'), { command: 'runtime-check' }),
      ])
      const fts5 = rt['fts5'] === true
      const trigram = rt['trigram'] === true
      const pypdf = self['pypdf'] === true
      const xlsx = self['xlsx'] === true
      const ok = self['compound'] === true
        && self['sqliteRuntime'] === true
        && self['convertFile'] === true
        && fts5
        && trigram
      return {
        ready: ok,
        mode: this.spec.mode,
        supportedConverters: SUPPORTED_PROJECT_KB_EXTENSIONS,
        fts5,
        trigram,
        pypdf,
        xlsx,
        landlockEnforced: ok && landlockEnforced,
        memoryLimitEnforced,
        reason: ok ? null : 'KB runtime self-test reported missing required capabilities',
      }
    } catch (error) {
      return {
        ready: false,
        mode: this.spec.mode,
        supportedConverters: SUPPORTED_PROJECT_KB_EXTENSIONS,
        fts5: false,
        trigram: false,
        pypdf: false,
        xlsx: false,
        landlockEnforced: false,
        memoryLimitEnforced,
        reason: error instanceof Error ? error.message : 'KB readiness probe failed',
      }
    }
  }

  /**
   * Bootstrap a project's isolated KB vault, ingest one immutable vault source file, register its
   * document revision in `documents.sqlite`, and index the vault.
   *
   * @param input - Project KB/tmp roots, confined source file path, and optional library/document IDs.
   * @returns Normalized KB raw relative path, verified SHA-256 digest, and registered document ID.
   */
  async ingestAndIndexFile(input: {
    readonly projectRoot: string
    readonly projectKbRoot: string
    readonly projectTmpDir: string
    readonly sourceFilePath: string
    readonly originalRelativePath: string
    readonly libraryId?: string | undefined
    readonly documentId?: string | undefined
  }): Promise<{ readonly rawRelPath: string; readonly sourceDigest: string; readonly documentId: string }> {
    if (!isSupportedProjectKbFile(input.originalRelativePath)) {
      throw new ProjectKbWorkerError(
        'KB_UNSUPPORTED_EXTENSION',
        `Unsupported KB converter extension for '${input.originalRelativePath}'`,
      )
    }
    const confinedSource = await assertConfinedProjectPath(input.projectRoot, input.sourceFilePath)
    await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, { command: 'bootstrap' })
    const ingested = await this.invokeSidecar(
      input.projectKbRoot,
      input.projectTmpDir,
      {
        command: 'ingest-file',
        path: confinedSource,
      },
      [confinedSource],
    )
    const rawRelPath = typeof ingested['rawRelPath'] === 'string' ? ingested['rawRelPath'] : ''
    if (!rawRelPath.startsWith('raw/')) {
      throw new ProjectKbWorkerError('KB_WORKER_FAILED', `Unexpected rawRelPath '${rawRelPath}' from ingest-file`)
    }
    const confinedRawPath = await assertConfinedProjectPath(input.projectKbRoot, rawRelPath)
    const bytes = await readFile(confinedRawPath)
    const sourceDigest = createHash('sha256').update(bytes).digest('hex')
    const libraryId = input.libraryId ?? DEFAULT_PROJECT_KB_LIBRARY_ID
    const documentId = input.documentId ?? deriveProjectKbDocumentId(rawRelPath)
    try {
      await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
        command: 'register-source-revision',
        libraryId,
        documentId,
        filename: input.originalRelativePath,
        sha256: sourceDigest,
        byteLength: bytes.byteLength,
        objectPath: rawRelPath,
        mimeType: 'text/markdown',
      })
      await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, { command: 'index-vault' })
    } catch (error) {
      await unlink(confinedRawPath).catch(() => undefined)
      throw error
    }
    return { rawRelPath, sourceDigest, documentId }
  }

  /**
   * Re-index a project's isolated KB vault (used after removing a document or updating wiki files).
   *
   * @param projectKbRoot - Per-project isolated KB vault root.
   * @param projectTmpDir - Per-project isolated temp root.
   */
  async reindexVault(projectKbRoot: string, projectTmpDir: string): Promise<void> {
    await this.invokeSidecar(projectKbRoot, projectTmpDir, { command: 'index-vault' })
  }

  /**
   * Delete a removed or superseded raw KB document through the transactional `delete-document`
   * worker command, removing its on-disk raw Markdown file, marking dependent wiki pages
   * `source-removed`, purging stale proposals and FTS5 entries, and re-indexing the vault.
   * Surfaces worker errors instead of swallowing them, and preserves any raw path still owned
   * by another active source.
   *
   * @param input - Project KB/tmp roots, `raw/` relative path, optional library/document IDs, and active paths to preserve.
   * @returns Deletion outcome and lists of impacted wiki pages and neighbor pages.
   */
  async deleteSource(input: {
    readonly projectKbRoot: string
    readonly projectTmpDir: string
    readonly rawRelPath: string
    readonly libraryId?: string | undefined
    readonly documentId?: string | undefined
    readonly preserveRawRelPaths?: ReadonlySet<string> | undefined
  }): Promise<ProjectKbDeleteSourceResult> {
    if (!input.rawRelPath.startsWith('raw/')) {
      throw new ProjectKbWorkerError(
        'KB_UNSAFE_PATH',
        `KB deleteSource path must stay inside raw/; got '${input.rawRelPath}'`,
      )
    }
    const confinedRawPath = await assertConfinedProjectPath(input.projectKbRoot, input.rawRelPath)
    if (input.preserveRawRelPaths?.has(input.rawRelPath)) {
      return {
        deleted: false,
        rawRelPath: input.rawRelPath,
        impactedWikiPages: [],
        impactedNeighbors: [],
      }
    }
    const fileExists = existsSync(confinedRawPath)
    const dbExists = existsSync(join(input.projectKbRoot, '.octopus-kb', 'documents.sqlite'))
    if (!fileExists && !dbExists) {
      return {
        deleted: false,
        rawRelPath: input.rawRelPath,
        impactedWikiPages: [],
        impactedNeighbors: [],
      }
    }

    const libraryId = input.libraryId ?? DEFAULT_PROJECT_KB_LIBRARY_ID
    const documentId = input.documentId ?? deriveProjectKbDocumentId(input.rawRelPath)
    const existingDocResp = await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
      command: 'get-document',
      documentId,
    })
    const existingDoc = existingDocResp['document']
    const hasRegisteredDoc = typeof existingDoc === 'object' && existingDoc !== null && !Array.isArray(existingDoc)
    if (!hasRegisteredDoc) {
      // Backfill registration for pre-existing vaults whose raw pages were written before document tracking,
      // so `delete-document` still runs atomic raw unlink, wiki invalidation, proposal cleanup, and reindex.
      let sha256 = '0'.repeat(64)
      let byteLength = 0
      if (fileExists) {
        const rawBytes = await readFile(confinedRawPath)
        sha256 = createHash('sha256').update(rawBytes).digest('hex')
        byteLength = rawBytes.byteLength
      }
      await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
        command: 'register-source-revision',
        libraryId,
        documentId,
        filename: basename(input.rawRelPath),
        sha256,
        byteLength,
        objectPath: input.rawRelPath,
        mimeType: 'text/markdown',
      })
    }

    const deletedResp = await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
      command: 'delete-document',
      libraryId,
      documentId,
    })
    if (existsSync(confinedRawPath)) {
      throw new ProjectKbWorkerError(
        'KB_WORKER_FAILED',
        `Confined KB worker delete-document completed for '${input.rawRelPath}' but the raw file remains on disk`,
      )
    }
    const impactedWikiPages = Array.isArray(deletedResp['impactedWikiPages'])
      ? deletedResp['impactedWikiPages'].filter((item): item is string => typeof item === 'string')
      : []
    const impactedNeighbors = Array.isArray(deletedResp['impactedNeighbors'])
      ? deletedResp['impactedNeighbors'].filter((item): item is string => typeof item === 'string')
      : []
    return {
      deleted: true,
      rawRelPath: input.rawRelPath,
      impactedWikiPages,
      impactedNeighbors,
    }
  }

  /**
   * Execute an explicitly scoped KB search (`layer: 'raw' | 'all'`, NEVER `auto`), strictly
   * denying unverified wiki prose, `source-removed` derivatives, and any source outside the
   * caller's authorized/pinned digest set. Paginates within documented search ceilings so
   * post-filtered exclusions do not starve eligible results below the requested limit.
   *
   * @param input - Query, explicit layer, allowed active source digests, and optional pinned employee digests.
   * @returns Strictly filtered authorized hits up to the requested limit plus denial counts for auditability.
   */
  async retrieve(input: {
    readonly projectKbRoot: string
    readonly projectTmpDir: string
    readonly query: string
    readonly layer: 'raw' | 'all'
    readonly limit?: number | undefined
    /** Active vault SHA-256 digests currently authorized for this project (maps rawRelPath -> sha256). */
    readonly activeSourceDigestsByRawPath: ReadonlyMap<string, string>
    /** Optional normalized KB raw-page SHA-256 digests persisted at ingest time (maps rawRelPath -> sha256). */
    readonly expectedKbRawDigestsByRawPath?: ReadonlyMap<string, string> | undefined
    /** Raw relative paths that have been removed (`source-removed`). */
    readonly removedSourcePaths: ReadonlySet<string>
    /**
     * When invoked by a published employee, immutable snapshot asset SHA-256 digests.
     * Newly uploaded vault files outside this set are strictly excluded!
     */
    readonly pinnedAssetDigests?: ReadonlySet<string> | undefined
  }): Promise<AuthorizedProjectKbRetrieveResult> {
    const requestedLimit = input.limit === undefined
      ? DEFAULT_PROJECT_KB_RETRIEVE_LIMIT
      : Math.min(Math.max(Math.floor(input.limit), 1), MAX_PROJECT_KB_RETRIEVE_LIMIT)
    const authorizedDigests = new Set<string>(input.activeSourceDigestsByRawPath.values())
    const authorizedRawPaths = new Set<string>()
    const unpinnedRawPaths = new Set<string>()
    for (const [rawPath, digest] of input.activeSourceDigestsByRawPath.entries()) {
      if (input.pinnedAssetDigests === undefined || input.pinnedAssetDigests.has(digest)) {
        authorizedRawPaths.add(rawPath)
      } else {
        unpinnedRawPaths.add(rawPath)
      }
    }
    const hasPotentialExclusions = input.layer === 'all'
      || input.removedSourcePaths.size > 0
      || unpinnedRawPaths.size > 0
    const fileDigestCache = new Map<string, string | null>()
    const seenPassageIds = new Set<string>()

    const hits: AuthorizedProjectKbHit[] = []
    let deniedUnverifiedCount = 0
    let deniedRemovedOrUnauthorizedCount = 0
    let cursor: string | null = null

    for (let page = 0; page < MAX_RETRIEVE_PAGES && hits.length < requestedLimit; page += 1) {
      const remaining = requestedLimit - hits.length
      const pageLimit = Math.min(
        SIDECAR_SEARCH_PAGE_LIMIT_CEILING,
        hasPotentialExclusions ? Math.max(remaining * 4, 24) : Math.max(remaining, 1),
      )
      const pageMaxChars = Math.min(
        SIDECAR_SEARCH_MAX_CHARS_CEILING,
        Math.max(24_000, pageLimit * 2_000),
      )
      const rawResp = await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
        command: 'passage-search',
        query: input.query,
        layer: input.layer,
        limit: pageLimit,
        maxChars: pageMaxChars,
        maxBytes: SIDECAR_SEARCH_MAX_BYTES_CEILING,
        ...(cursor !== null ? { cursor } : {}),
      })
      const rawItems = Array.isArray(rawResp['items']) ? rawResp['items'] : []
      if (rawItems.length === 0) break

      for (const item of rawItems) {
        if (hits.length >= requestedLimit) break
        if (typeof item !== 'object' || item === null) continue
        const row = item as Record<string, unknown>
        const itemPath = typeof row['path'] === 'string' ? row['path'] : ''
        const itemText = typeof row['text'] === 'string' ? row['text'] : ''
        const verification = typeof row['verification'] === 'string' ? row['verification'] : ''
        const passageId = typeof row['passageId'] === 'string' ? row['passageId'] : ''
        const itemDigest = normalizeSourceDigest(row['sourceRevision'])

        if (passageId.length > 0) {
          if (seenPassageIds.has(passageId)) continue
          seenPassageIds.add(passageId)
        }

        // Deny ANY unverified wiki prose (`unverified-wiki-summary` or anything other than `source-verified`).
        if (verification !== 'source-verified') {
          deniedUnverifiedCount += 1
          continue
        }

        // Deny removed sources and any wiki derivative, citation, navigation, or neighbor link
        // referencing removed, unauthorized, or unpinned sources (never relying on `source-removed` alone).
        if (
          input.removedSourcePaths.has(itemPath)
          || containsUnauthorizedWikiReference(itemText, input.removedSourcePaths, unpinnedRawPaths)
          || hasUnauthorizedStructuredSourceRefs(row, authorizedRawPaths, input.removedSourcePaths)
        ) {
          deniedRemovedOrUnauthorizedCount += 1
          continue
        }

        let resolvedDigest: string | null = null
        if (itemPath.startsWith('raw/')) {
          const canonicalDigest = input.activeSourceDigestsByRawPath.get(itemPath)
          if (canonicalDigest === undefined) {
            deniedRemovedOrUnauthorizedCount += 1
            continue
          }
          const digestOk = await verifyKbRawDigest({
            projectKbRoot: input.projectKbRoot,
            itemPath,
            itemDigest,
            canonicalDigest,
            expectedKbRawDigest: input.expectedKbRawDigestsByRawPath?.get(itemPath),
            fileDigestCache,
          })
          if (!digestOk) {
            deniedRemovedOrUnauthorizedCount += 1
            continue
          }
          resolvedDigest = canonicalDigest
        } else {
          const candidate = itemDigest ?? input.activeSourceDigestsByRawPath.get(itemPath) ?? null
          if (candidate === null || !authorizedDigests.has(candidate)) {
            deniedRemovedOrUnauthorizedCount += 1
            continue
          }
          resolvedDigest = candidate
        }

        // Intersect strictly with pinnedAssetDigests during published employee execution!
        if (input.pinnedAssetDigests !== undefined && !input.pinnedAssetDigests.has(resolvedDigest)) {
          deniedRemovedOrUnauthorizedCount += 1
          continue
        }

        const isWiki = itemPath.startsWith('wiki/')
        hits.push({
          passageId,
          path: itemPath,
          text: itemText,
          verification: 'source-verified',
          sourceDigest: resolvedDigest,
          score: typeof row['score'] === 'number' ? row['score'] : null,
          layer: isWiki ? 'wiki' : 'raw',
        })
      }

      const nextCursor = typeof rawResp['cursor'] === 'string' && rawResp['cursor'].length > 0
        ? rawResp['cursor']
        : null
      if (nextCursor === null || nextCursor === cursor) break
      cursor = nextCursor
    }

    return {
      layer: input.layer,
      hits,
      deniedUnverifiedCount,
      deniedRemovedOrUnauthorizedCount,
    }
  }

  /**
   * Read one verified passage or raw document from a project's isolated KB vault, strictly
   * enforcing confinement, `source-verified` status, non-removed status, and `pinnedAssetDigests`.
   *
   * @param input - Passage ID or relative path, active source digest table, and optional pinned digests.
   * @returns Authorized source-verified document excerpt.
   */
  async readVerifiedSource(input: {
    readonly projectKbRoot: string
    readonly projectTmpDir: string
    readonly path?: string | undefined
    readonly passageId?: string | undefined
    readonly maxChars?: number | undefined
    readonly activeSourceDigestsByRawPath: ReadonlyMap<string, string>
    readonly expectedKbRawDigestsByRawPath?: ReadonlyMap<string, string> | undefined
    readonly removedSourcePaths: ReadonlySet<string>
    readonly pinnedAssetDigests?: ReadonlySet<string> | undefined
  }): Promise<AuthorizedProjectKbReadResult> {
    const maxChars = Math.min(Math.max(input.maxChars ?? 8000, 256), 64_000)

    if (input.passageId !== undefined) {
      const resp = await this.invokeSidecar(input.projectKbRoot, input.projectTmpDir, {
        command: 'passage-read',
        passageId: input.passageId,
      })
      const items = Array.isArray(resp['items']) ? resp['items'] : []
      const first = items[0] as Record<string, unknown> | undefined
      if (!first) {
        throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Passage '${input.passageId}' was not found`)
      }
      const itemPath = typeof first['path'] === 'string' ? first['path'] : ''
      const kind = typeof first['kind'] === 'string' ? first['kind'] : ''
      const explicitVerification = typeof first['verification'] === 'string' ? first['verification'] : null
      const itemText = typeof first['text'] === 'string' ? first['text'] : ''
      // Real sidecar.py `passage-read` omits `verification` on raw passages and emits `kind: 'raw_passage'`
      // with `path: 'raw/...'` and `sourceRevision: 'sha256:...'`. Deny every wiki/concept/index item
      // or explicit non-verified status unconditionally!
      if (
        itemPath.startsWith('wiki/')
        || !itemPath.startsWith('raw/')
        || kind === 'concept'
        || kind === 'index'
        || (explicitVerification !== null && explicitVerification !== 'source-verified')
      ) {
        throw new ProjectKbWorkerError(
          'KB_UNVERIFIED_WIKI_DENIED',
          `Passage '${input.passageId}' is unverified ('${explicitVerification ?? (kind || 'wiki')}') and cannot be read`,
        )
      }
      const unpinnedRawPaths = new Set<string>()
      const authorizedRawPaths = new Set<string>()
      for (const [rawPath, digest] of input.activeSourceDigestsByRawPath.entries()) {
        if (input.pinnedAssetDigests === undefined || input.pinnedAssetDigests.has(digest)) {
          authorizedRawPaths.add(rawPath)
        } else {
          unpinnedRawPaths.add(rawPath)
        }
      }
      if (
        input.removedSourcePaths.has(itemPath)
        || containsUnauthorizedWikiReference(itemText, input.removedSourcePaths, unpinnedRawPaths)
        || hasUnauthorizedStructuredSourceRefs(first, authorizedRawPaths, input.removedSourcePaths)
      ) {
        throw new ProjectKbWorkerError('KB_SOURCE_REMOVED_DENIED', `Source '${itemPath}' has been removed or references unauthorized material`)
      }
      const canonicalDigest = input.activeSourceDigestsByRawPath.get(itemPath)
      if (canonicalDigest === undefined) {
        throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${itemPath}' is not authorized`)
      }
      const itemDigest = normalizeSourceDigest(first['sourceRevision'])
      const digestOk = await verifyKbRawDigest({
        projectKbRoot: input.projectKbRoot,
        itemPath,
        itemDigest,
        canonicalDigest,
        expectedKbRawDigest: input.expectedKbRawDigestsByRawPath?.get(itemPath),
      })
      if (!digestOk) {
        throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${itemPath}' digest verification failed`)
      }
      if (input.pinnedAssetDigests !== undefined && !input.pinnedAssetDigests.has(canonicalDigest)) {
        throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${itemPath}' is outside pinned employee snapshot`)
      }
      const truncated = itemText.length > maxChars
      return {
        path: itemPath,
        sourceDigest: canonicalDigest,
        text: truncated ? itemText.slice(0, maxChars) : itemText,
        verification: 'source-verified',
        truncated,
      }
    }

    const reqPath = input.path ?? ''
    if (reqPath.startsWith('wiki/')) {
      throw new ProjectKbWorkerError(
        'KB_UNVERIFIED_WIKI_DENIED',
        `Direct raw read of unverified wiki page '${reqPath}' is denied; query verified citations instead`,
      )
    }
    if (input.removedSourcePaths.has(reqPath)) {
      throw new ProjectKbWorkerError('KB_SOURCE_REMOVED_DENIED', `Source '${reqPath}' has been removed`)
    }
    const digest = input.activeSourceDigestsByRawPath.get(reqPath)
    if (digest === undefined) {
      throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${reqPath}' is not an active authorized project source`)
    }
    if (input.pinnedAssetDigests !== undefined && !input.pinnedAssetDigests.has(digest)) {
      throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${reqPath}' is outside pinned employee snapshot`)
    }
    const confinedPath = await assertConfinedProjectPath(input.projectKbRoot, reqPath)
    const rawBytes = await readFile(confinedPath)
    const expectedKbRawDigest = input.expectedKbRawDigestsByRawPath?.get(reqPath)
    if (expectedKbRawDigest !== undefined) {
      const actualRawSha = createHash('sha256').update(rawBytes).digest('hex')
      if (actualRawSha !== expectedKbRawDigest) {
        throw new ProjectKbWorkerError('KB_SOURCE_UNAUTHORIZED', `Source '${reqPath}' normalized KB digest mismatch`)
      }
    }
    const rawText = rawBytes.toString('utf8')
    const truncated = rawText.length > maxChars
    return {
      path: reqPath,
      sourceDigest: digest,
      text: truncated ? rawText.slice(0, maxChars) : rawText,
      verification: 'source-verified',
      truncated,
    }
  }
}

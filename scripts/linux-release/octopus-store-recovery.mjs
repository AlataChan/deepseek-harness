#!/usr/bin/env node
/**
 * Explicit host-administrator SQLite backup, v4-to-v5 schema stamping, and fail-closed
 * binary-rollback recovery CLI (`octopus-store-recovery`).
 *
 * Wraps `@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js` under the release
 * bundle's embedded Node 24 binary so upgrades and binary rollbacks share one verified
 * code path, enforce non-symlink file checks, verify stopped systemd units when requested,
 * reconcile ingress route storage and legacy host profiles/v5-only systemd drop-ins coherently
 * for in-place installed rollbacks, enforce canonical offline, out-of-place, and live-host
 * path boundaries across `backup`, `upgrade`, and both in-place and out-of-place `recover-rollback`
 * (requiring trusted `/etc/dsh-im/tenants/<slug>/admin-register.json` for live tenant state,
 * confining `--publish-root` to `dirname(canonicalOutput)`, blocking offline targets from
 * mutating live Linux service roots or ingress/publish paths, keeping out-of-place source and
 * `--backup-dir` strictly read-only, rejecting ambiguous symlink aliases and broken/escaping
 * symlinks before mutation), support both cross-schema (`--target-schema-version 4`) and
 * same-schema point-release (`--target-schema-version 5`) first-run rollbacks plus verified
 * idempotent retries, and restore tenant-owned permissions (`0600`) after root-run maintenance.
 */
import { execFileSync } from 'node:child_process'
import { constants as fsConstants, existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assertSafeToken,
  createCodedError,
  failWithError,
  loadStoreRecoveryModule,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
  tenantSlugForId,
} from './release-lib.mjs'

const UNIT_NAME_RE = /^[a-zA-Z0-9_.@-]+\.service$/
const OWNER_SPEC_RE = /^[a-z0-9_-]+:[a-z0-9_-]+$/
const LINUX_TENANT_SQLITE_RE = /^\/var\/lib\/dsh-im\/([a-z0-9][a-z0-9_-]{0,63})\/state\/tenant-runtime\.sqlite$/
const DEFAULT_INGRESS_SQLITE = '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'
const SERVICE_INGRESS_SQLITE = '/var/lib/dsh-im/ingress/ingress.sqlite'
const CANONICAL_INGRESS_SQLITES = [SERVICE_INGRESS_SQLITE, DEFAULT_INGRESS_SQLITE]
const DEFAULT_INGRESS_OWNER = 'dsh-im-ingress:dsh-im-ingress'
const DEFAULT_INGRESS_UNIT = 'dsh-im-ingress.service'
const WEB_SEARCH_DROPIN_NAME = '85-octopus-web-search.conf'
const SCHEDULE_CARRY_FORWARD_FILENAME = 'schedule-revocations-carryforward.json'
const INGRESS_P2_CARRY_FORWARD_FILENAME = 'ingress-p2-carryforward.json'

/**
 * Parse an optional positive integer CLI flag.
 * @param {Record<string, string | boolean>} flags - Parsed CLI flags.
 * @param {string} name - Flag name without leading `--`.
 * @param {boolean} required - Whether missing value fails.
 * @returns {number | undefined} Positive integer or undefined.
 */
function parsePositiveIntFlag(flags, name, required) {
  const raw = required ? requireStringFlag(flags, name) : optionalStringFlag(flags, name)
  if (raw === undefined) return undefined
  if (!/^[1-9]\d*$/.test(raw)) {
    throw createCodedError('INVALID_ARGUMENT', `Flag --${name} must be a positive integer`)
  }
  return Number(raw)
}

/**
 * Verify the named systemd unit is inactive/failed before mutating its SQLite store.
 * @param {string | undefined} unit - Optional systemd service unit name.
 */
function assertUnitStoppedIfRequested(unit) {
  if (unit === undefined) return
  if (!UNIT_NAME_RE.test(unit)) {
    throw createCodedError('INVALID_ARGUMENT', `Invalid systemd unit name '${unit}'`)
  }
  const state = execFileSync('systemctl', ['show', '--property=ActiveState', '--value', unit], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (state !== 'inactive' && state !== 'failed' && state !== '') {
    throw createCodedError(
      'SERVICE_ACTIVE',
      `Refusing SQLite maintenance while '${unit}' is '${state}'; stop the service first`,
    )
  }
}

/**
 * Verify that none of the existing paths in `paths` is a symbolic link before root-run writes.
 * @param {readonly string[]} paths - Absolute paths to inspect.
 */
async function assertNoSymlinks(paths) {
  for (const target of paths) {
    let st
    try {
      st = await fs.lstat(target)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink()) {
      throw createCodedError('UNSAFE_PATH', `Refusing to follow symlink at '${target}'`)
    }
  }
}

/**
 * Atomically replace a symlink via a sibling temporary link and rename.
 * @param {string} target - Destination path.
 * @param {string} linkPath - Symlink path to update.
 */
async function atomicSymlink(target, linkPath) {
  await fs.mkdir(dirname(linkPath), { recursive: true })
  const tempLink = `${linkPath}.tmp-${process.pid}-${Date.now()}`
  await fs.rm(tempLink, { force: true })
  await fs.symlink(target, tempLink)
  await fs.rename(tempLink, linkPath)
}

/**
 * Atomically write one profile file without following symlinks and set its owner/mode.
 * @param {string} profileDir - Installed profile directory.
 * @param {string} fileName - Basename (`package.json` or `cordis.patch.yml`).
 * @param {Buffer | string} contents - Exact file contents.
 * @param {number} mode - POSIX mode.
 * @param {string | undefined} owner - Optional `user:group` owner spec.
 */
async function writeProfileFileAtomic(profileDir, fileName, contents, mode, owner) {
  const destPath = join(profileDir, fileName)
  await assertNoSymlinks([profileDir, destPath])
  const tmpPath = join(profileDir, `.rollback-${fileName}-${process.pid}-${Date.now()}`)
  const handle = await fs.open(tmpPath, 'wx', mode)
  try {
    await handle.writeFile(contents)
    await handle.chmod(mode)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => { /* ignore */ })
    await fs.unlink(tmpPath).catch(() => { /* ignore */ })
    throw error
  }
  await handle.close()
  if (owner !== undefined) {
    execFileSync('chown', [owner, tmpPath], { stdio: 'pipe' })
  }
  await fs.rename(tmpPath, destPath)
}

/**
 * Canonicalize a target file or directory path by walking upward to the deepest existing ancestor,
 * resolving it with `fs.realpath`, and rejoining any non-existent trailing segments. Detects
 * symlinked directories and nested non-existent targets uniformly across Linux and macOS.
 * @param {string} targetPath - Absolute or relative path.
 * @returns {Promise<string>} Canonical path for identity and containment checks.
 */
async function canonicalTargetPath(targetPath) {
  const abs = resolve(targetPath)
  const trailing = []
  let probe = abs
  while (true) {
    try {
      const resolved = await fs.realpath(probe)
      return trailing.length === 0 ? resolved : join(resolved, ...trailing.reverse())
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
        return trailing.length === 0 ? probe : join(probe, ...trailing.reverse())
      }
      const parent = dirname(probe)
      if (parent === probe) return abs
      trailing.push(basename(probe))
      probe = parent
    }
  }
}

/**
 * Return true when canonical `candidate` equals or resides inside canonical `root`.
 * @param {string} candidate - Canonical path to test.
 * @param {string} root - Canonical ancestor directory path.
 * @returns {boolean} True when `candidate` is equal to or nested beneath `root`.
 */
function isSameOrWithinPath(candidate, root) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Reject an existing symlink or non-regular file target before mutating any state.
 * @param {string} targetPath - Target file path to inspect.
 * @param {string} label - Flag label for diagnostics.
 */
async function assertOutputNotSymlinkIfPresent(targetPath, label) {
  let st
  try {
    st = await fs.lstat(targetPath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw createCodedError(
      'INVALID_ARGUMENT',
      `Flag ${label} '${targetPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
}

/**
 * Reject an existing symlink (including broken symlinks) or non-directory path before mutating any state.
 * @param {string} targetPath - Target directory path to inspect.
 * @param {string} label - Flag or artifact label for diagnostics.
 */
async function assertDirNotSymlinkIfPresent(targetPath, label) {
  let st
  try {
    st = await fs.lstat(targetPath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw createCodedError(
      'INVALID_ARGUMENT',
      `Path ${label} '${targetPath}' must be a real directory, not a symlink or file. No files were modified.`,
    )
  }
}

/**
 * Reject any broken symlink along `targetPath` or its ancestors before mutating any state.
 * @param {string} targetPath - Target path to inspect.
 * @param {string} label - Flag label for diagnostics.
 */
async function assertNoBrokenSymlinkAncestor(targetPath, label) {
  let probe = resolve(targetPath)
  while (true) {
    const lst = await fs.lstat(probe).catch(() => null)
    if (lst !== null && lst.isSymbolicLink()) {
      const targetStat = await fs.stat(probe).catch(() => null)
      if (targetStat === null) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Flag ${label} '${targetPath}' traverses broken symlink '${probe}'. No files were modified.`,
        )
      }
    }
    const parent = dirname(probe)
    if (parent === probe) return
    probe = parent
  }
}

/**
 * Return canonical Linux protected host service roots.
 * @param {string} installRoot - Installed release root (default `/opt/octopus`).
 * @returns {Promise<string[]>} Canonical protected root paths (empty on non-Linux).
 */
async function resolveProtectedLiveRoots(installRoot) {
  if (process.platform !== 'linux') return []
  return Promise.all([
    canonicalTargetPath('/var/lib/dsh-im'),
    canonicalTargetPath('/etc/dsh-im'),
    canonicalTargetPath('/etc/systemd/system'),
    canonicalTargetPath(installRoot),
  ])
}

/**
 * Validate `--backup-dir` for `backup`, `upgrade`, and `recover-rollback` actions before mutating
 * any files. Rejects symlinks, broken symlink ancestors, overlaps with the source store directory,
 * and collisions with live Linux service roots (permitting `/var/lib/dsh-im/backups/...` only when
 * allowed for live-host backups or read-only rollback backup sources).
 * @param {string} backupDir - Resolved CLI `--backup-dir`.
 * @param {string} canonicalBackupDir - Canonicalized backup directory.
 * @param {string} canonicalSqliteDir - Canonicalized parent directory of the SQLite store.
 * @param {string} installRoot - Installed release root.
 * @param {boolean} allowLiveBackupsRoot - Whether `/var/lib/dsh-im/backups/...` is permitted.
 */
async function validateBackupDirDestination(
  backupDir,
  canonicalBackupDir,
  canonicalSqliteDir,
  installRoot,
  allowLiveBackupsRoot = true,
) {
  await assertNoBrokenSymlinkAncestor(backupDir, '--backup-dir')
  await assertDirNotSymlinkIfPresent(backupDir, '--backup-dir')
  if (
    isSameOrWithinPath(canonicalBackupDir, canonicalSqliteDir)
    || isSameOrWithinPath(canonicalSqliteDir, canonicalBackupDir)
  ) {
    throw createCodedError(
      'INVALID_ARGUMENT',
      `Flag --backup-dir '${backupDir}' cannot overlap source store directory '${canonicalSqliteDir}'. No files were modified.`,
    )
  }
  if (process.platform === 'linux') {
    const [varLibRoot, etcRoot, systemdRoot, optRoot] = await resolveProtectedLiveRoots(installRoot)
    const backupsRoot = await canonicalTargetPath('/var/lib/dsh-im/backups')
    const forbiddenLiveRoots = [etcRoot, systemdRoot, optRoot]
    for (const root of forbiddenLiveRoots) {
      if (isSameOrWithinPath(canonicalBackupDir, root) || isSameOrWithinPath(root, canonicalBackupDir)) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Flag --backup-dir '${backupDir}' cannot target or enclose protected live root '${root}'. No files were modified.`,
        )
      }
    }
    if (isSameOrWithinPath(canonicalBackupDir, varLibRoot)) {
      if (!allowLiveBackupsRoot) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Offline operation cannot write --backup-dir '${backupDir}' under protected live host root '${varLibRoot}'. No files were modified.`,
        )
      }
      if (!isSameOrWithinPath(canonicalBackupDir, backupsRoot)) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Flag --backup-dir '${backupDir}' under '${varLibRoot}' must reside under '${backupsRoot}'. No files were modified.`,
        )
      }
    }
    if (canonicalBackupDir !== varLibRoot && isSameOrWithinPath(varLibRoot, canonicalBackupDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --backup-dir '${backupDir}' cannot enclose protected live root '${varLibRoot}'. No files were modified.`,
      )
    }
  }
}

/**
 * Validate read/source `--backup-dir` for `recover-rollback` before mutating any state.
 * Permits offline directories outside protected live roots, `/var/lib/dsh-im/backups/...`,
 * and same-tenant runtime auto-upgrade backups under `/var/lib/dsh-im/<identitySlug>/state/backups/...`.
 * Refuses symlinks, broken symlink ancestors, other live service roots, and sibling tenant directories.
 * @param {string} backupDir - Resolved CLI `--backup-dir`.
 * @param {string} canonicalBackupDir - Canonicalized backup directory.
 * @param {string | undefined} identitySlug - Detected Linux tenant slug from `--output-sqlite`/`--newer-sqlite`.
 * @param {string} installRoot - Installed release root.
 */
async function validateRollbackBackupDirSource(backupDir, canonicalBackupDir, identitySlug, installRoot) {
  await assertNoBrokenSymlinkAncestor(backupDir, '--backup-dir')
  await assertDirNotSymlinkIfPresent(backupDir, '--backup-dir')
  if (process.platform !== 'linux') return
  const [varLibRoot, etcRoot, systemdRoot, optRoot] = await resolveProtectedLiveRoots(installRoot)
  const forbiddenLiveRoots = [etcRoot, systemdRoot, optRoot]
  for (const root of forbiddenLiveRoots) {
    if (isSameOrWithinPath(canonicalBackupDir, root) || isSameOrWithinPath(root, canonicalBackupDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --backup-dir '${backupDir}' cannot target or enclose protected live root '${root}'. No files were modified.`,
      )
    }
  }
  if (canonicalBackupDir !== varLibRoot && isSameOrWithinPath(varLibRoot, canonicalBackupDir)) {
    throw createCodedError(
      'INVALID_ARGUMENT',
      `Flag --backup-dir '${backupDir}' cannot enclose protected live root '${varLibRoot}'. No files were modified.`,
    )
  }
  if (isSameOrWithinPath(canonicalBackupDir, varLibRoot)) {
    const backupsRoot = await canonicalTargetPath('/var/lib/dsh-im/backups')
    const sameTenantAutoBackupsRoot = identitySlug !== undefined
      ? await canonicalTargetPath(`/var/lib/dsh-im/${identitySlug}/state/backups`)
      : undefined
    const allowedInBackups = isSameOrWithinPath(canonicalBackupDir, backupsRoot)
    const allowedInSameTenantAutoBackups = sameTenantAutoBackupsRoot !== undefined
      && isSameOrWithinPath(canonicalBackupDir, sameTenantAutoBackupsRoot)
    if (!allowedInBackups && !allowedInSameTenantAutoBackups) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --backup-dir '${backupDir}' under '${varLibRoot}' must reside under '${backupsRoot}'${sameTenantAutoBackupsRoot !== undefined ? ` or '${sameTenantAutoBackupsRoot}'` : ''}. No files were modified.`,
      )
    }
  }
}

/**
 * Reject an existing symlink or non-regular `-wal`/`-shm` SQLite sidecar before inspection or mutation.
 * @param {string} sqlitePath - Target SQLite file path.
 * @param {string} label - Flag label for diagnostics.
 */
async function assertSqliteSidecarsNotSymlinks(sqlitePath, label) {
  for (const suffix of ['-wal', '-shm']) {
    const sidecarPath = `${sqlitePath}${suffix}`
    let st
    try {
      st = await fs.lstat(sidecarPath)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw createCodedError(
        'STORE_INVALID',
        `SQLite sidecar '${sidecarPath}' for ${label} must be a regular file, not a symlink or directory. No files were modified.`,
      )
    }
  }
}

/**
 * Validate and classify canonical `--sqlite` for `backup` and `upgrade` actions so symlink aliases
 * to live tenant stores enforce the exact same trusted `/etc/dsh-im/tenants/<slug>/admin-register.json`
 * checks as literal `/var/lib/dsh-im/<slug>/state/tenant-runtime.sqlite` paths.
 * @param {string} sqlitePath - Resolved CLI `--sqlite` path.
 * @param {string} domainName - Target storage domain name.
 * @param {string} installRoot - Installed release root.
 * @returns {Promise<{ canonicalSqlite: string, detectedSlug: string | undefined }>} Canonical path and detected Linux slug.
 */
async function validateLiveAwareSqliteInput(sqlitePath, domainName, installRoot) {
  await assertNoBrokenSymlinkAncestor(sqlitePath, '--sqlite')
  const st = await fs.lstat(sqlitePath).catch(() => null)
  if (st === null) {
    throw createCodedError('STORE_MISSING', `SQLite store '${sqlitePath}' does not exist`)
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw createCodedError('STORE_INVALID', `SQLite path '${sqlitePath}' must be a regular file`)
  }
  await assertSqliteSidecarsNotSymlinks(sqlitePath, '--sqlite')
  const canonicalSqlite = await canonicalTargetPath(sqlitePath)
  if (canonicalSqlite !== sqlitePath) {
    await assertSqliteSidecarsNotSymlinks(canonicalSqlite, '--sqlite')
  }
  const detectedSlug = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(canonicalSqlite)?.[1] : undefined
  let isLiveStore = detectedSlug !== undefined
  if (process.platform === 'linux') {
    const protectedLiveRoots = await resolveProtectedLiveRoots(installRoot)
    const matchedRoot = protectedLiveRoots.find(root => isSameOrWithinPath(canonicalSqlite, root))
    if (matchedRoot !== undefined) {
      const canonicalDefaultIngresses = await Promise.all(CANONICAL_INGRESS_SQLITES.map(p => canonicalTargetPath(p)))
      const isAllowedLiveIngress = canonicalDefaultIngresses.includes(canonicalSqlite)
        && domainName === 'im_ingress_deployment_routes'
      if (detectedSlug === undefined && !isAllowedLiveIngress) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `SQLite path '${sqlitePath}' resolves under protected live host root '${matchedRoot}' ('${canonicalSqlite}') outside canonical tenant/ingress stores. No files were modified.`,
        )
      }
      isLiveStore = true
    }
  }
  return { canonicalSqlite, detectedSlug, isLiveStore }
}

/**
 * Capture the existing POSIX numeric owner (`uid`, `gid`) of a regular file so root-run
 * maintenance preserves ownership when `--owner` is not explicitly supplied.
 * @param {string} filePath - Absolute path to inspect.
 * @returns {Promise<{ uid: number, gid: number } | undefined>} Owner identity or undefined when absent.
 */
async function captureFileOwner(filePath) {
  if (process.platform !== 'linux') return undefined
  const st = await fs.lstat(filePath).catch(() => null)
  if (st === null || st.isSymbolicLink() || !st.isFile()) return undefined
  return { uid: st.uid, gid: st.gid }
}

/**
 * Resolve trusted Linux tenant identity from root-owned `/etc/dsh-im/tenants/<slug>/admin-register.json`.
 * Rejects symlinks, non-root or group/world-writable registration files, and slug mismatches before
 * any storage, ingress, profile, or release mutation.
 * @param {string | undefined} detectedSlug - Tenant slug parsed from `/var/lib/dsh-im/<slug>/state/tenant-runtime.sqlite`.
 * @param {boolean} requireRegister - Whether an absent registration file must fail closed.
 * @returns {Promise<string | undefined>} Verified tenant identifier or undefined when not applicable.
 */
async function resolveTrustedLinuxTenantId(detectedSlug, requireRegister) {
  if (process.platform !== 'linux' || detectedSlug === undefined) return undefined
  const etcRoot = '/etc/dsh-im'
  const tenantsRoot = join(etcRoot, 'tenants')
  const tenantEtcDir = join(tenantsRoot, detectedSlug)
  const registerPath = join(tenantEtcDir, 'admin-register.json')
  await assertNoSymlinks([etcRoot, tenantsRoot, tenantEtcDir, registerPath])
  let st
  try {
    st = await fs.lstat(registerPath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      if (requireRegister) {
        throw createCodedError(
          'TENANT_IDENTITY_MISSING',
          `Trusted tenant registration '${registerPath}' is missing for installed tenant slug '${detectedSlug}'. No files were modified.`,
        )
      }
      return undefined
    }
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) {
    throw createCodedError(
      'UNSAFE_PATH',
      `Refusing untrusted tenant registration '${registerPath}' (must be a root-owned non-writable regular file). No files were modified.`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(await fs.readFile(registerPath, 'utf8'))
  } catch {
    throw createCodedError(
      'TENANT_IDENTITY_INVALID',
      `Trusted tenant registration '${registerPath}' is not valid JSON. No files were modified.`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.tenantId !== 'string' || parsed.tenantId.trim().length === 0) {
    throw createCodedError(
      'TENANT_IDENTITY_INVALID',
      `Trusted tenant registration '${registerPath}' does not contain a valid tenantId. No files were modified.`,
    )
  }
  const tenantId = assertSafeToken(parsed.tenantId.trim(), 'tenantId')
  if (tenantSlugForId(tenantId) !== detectedSlug) {
    throw createCodedError(
      'TENANT_IDENTITY_MISMATCH',
      `Trusted tenant registration '${registerPath}' declares tenant '${tenantId}' (slug '${tenantSlugForId(tenantId)}'), contradicting directory slug '${detectedSlug}'. No files were modified.`,
    )
  }
  return tenantId
}

/**
 * Cross-check optional `--expected-tenant-id` against trusted Linux host tenant registration
 * and installed tenant directory slug before mutating any state.
 * @param {string | undefined} detectedSlug - Tenant slug parsed from the SQLite path.
 * @param {string | undefined} explicitExpectedTenantId - Optional `--expected-tenant-id` CLI flag.
 * @param {boolean} requireRegister - Whether an installed Linux slug requires `admin-register.json`.
 * @returns {Promise<string | undefined>} Verified expected tenant identifier or undefined.
 */
async function resolveEffectiveExpectedTenantId(detectedSlug, explicitExpectedTenantId, requireRegister) {
  const validatedExplicit = explicitExpectedTenantId !== undefined
    ? assertSafeToken(explicitExpectedTenantId, 'expected-tenant-id')
    : undefined
  if (validatedExplicit !== undefined && detectedSlug !== undefined && tenantSlugForId(validatedExplicit) !== detectedSlug) {
    throw createCodedError(
      'TENANT_IDENTITY_MISMATCH',
      `Flag --expected-tenant-id '${validatedExplicit}' (slug '${tenantSlugForId(validatedExplicit)}') contradicts installed tenant directory slug '${detectedSlug}'. No files were modified.`,
    )
  }
  const trustedTenantId = await resolveTrustedLinuxTenantId(detectedSlug, requireRegister)
  if (trustedTenantId !== undefined && validatedExplicit !== undefined && trustedTenantId !== validatedExplicit) {
    throw createCodedError(
      'TENANT_IDENTITY_MISMATCH',
      `Flag --expected-tenant-id '${validatedExplicit}' contradicts trusted host registration tenant '${trustedTenantId}'. No files were modified.`,
    )
  }
  return trustedTenantId ?? validatedExplicit
}

/**
 * Ensure `sqlitePath` (and any existing `-wal`/`-shm` sidecars) carry restricted mode `0600`
 * and the requested POSIX ownership after root-run maintenance.
 * @param {string} sqlitePath - Absolute SQLite database path.
 * @param {string | undefined} owner - Optional `user:group` owner spec.
 * @param {readonly string[]} extraPaths - Optional sibling files (e.g. carry-forward ledger).
 * @param {{ uid: number, gid: number } | undefined} fallbackOwner - Prior numeric owner preserved when `--owner` is omitted.
 */
async function restoreStorePermissions(sqlitePath, owner, extraPaths = [], fallbackOwner = undefined) {
  if (owner !== undefined && !OWNER_SPEC_RE.test(owner)) {
    throw createCodedError('INVALID_ARGUMENT', `Invalid --owner specification '${owner}'`)
  }
  const targets = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`, ...extraPaths]
  for (const target of targets) {
    if (!existsSync(target)) continue
    const st = await fs.lstat(target)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw createCodedError('UNSAFE_PATH', `Refusing to adjust permissions on non-regular path '${target}'`)
    }
    await fs.chmod(target, 0o600)
    if (owner !== undefined) {
      execFileSync('chown', [owner, target], { stdio: 'pipe' })
    } else if (fallbackOwner !== undefined && process.platform === 'linux') {
      await fs.chown(target, fallbackOwner.uid, fallbackOwner.gid)
    }
  }
}

const V5_ONLY_PROFILE_RE = /\b(?:DSH_WEB_SEARCH_PROBE_STATUS_PATH|webSearchProbeStatusPath)\b/

/**
 * Inspect the exact `CLOUD_DEPLOYMENT_SCHEMA_VERSION` exported by a candidate release directory
 * using that release's own embedded Node binary.
 * @param {string} resolvedDir - Canonical release directory path.
 * @returns {Promise<number>} Exported schema version integer.
 */
async function inspectReleaseSchemaVersion(resolvedDir) {
  const binNode = join(resolvedDir, 'bin/node')
  const imFeishuIndex = join(resolvedDir, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js')
  try {
    await fs.access(binNode, fsConstants.X_OK)
  } catch {
    throw createCodedError('INVALID_RELEASE', `Target release binary '${binNode}' is missing or not executable`)
  }
  const indexStat = await fs.lstat(imFeishuIndex).catch(() => null)
  if (indexStat === null || indexStat.isSymbolicLink() || !indexStat.isFile()) {
    throw createCodedError('INVALID_RELEASE', `Target release runtime module '${imFeishuIndex}' is missing or invalid`)
  }
  let rawOut
  try {
    rawOut = execFileSync(
      binNode,
      [
        '--input-type=module',
        '-e',
        'const mod = await import(process.argv[1]); process.stdout.write(JSON.stringify({ schemaVersion: mod.CLOUD_DEPLOYMENT_SCHEMA_VERSION, scheduleSchemaVersion: typeof mod.CLOUD_SCHEDULES_SCHEMA_VERSION === "number" ? mod.CLOUD_SCHEDULES_SCHEMA_VERSION : 1, ingressSchemaVersion: typeof mod.INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION === "number" ? mod.INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION : 2 }));',
        pathToFileURL(imFeishuIndex).href,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
    ).trim()
  } catch (error) {
    const detail = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : ''
    throw createCodedError(
      'INVALID_RELEASE',
      `Unable to inspect schema version of target release '${resolvedDir}'${detail ? `: ${detail.split('\n')[0]}` : ''}`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(rawOut)
  } catch {
    throw createCodedError('INVALID_RELEASE', `Target release '${resolvedDir}' returned invalid schema version probe output`)
  }
  if (!parsed || typeof parsed.schemaVersion !== 'number' || !Number.isInteger(parsed.schemaVersion) || parsed.schemaVersion < 1) {
    throw createCodedError('INVALID_RELEASE', `Target release '${resolvedDir}' does not export a valid CLOUD_DEPLOYMENT_SCHEMA_VERSION`)
  }
  return {
    schemaVersion: parsed.schemaVersion,
    scheduleSchemaVersion: typeof parsed.scheduleSchemaVersion === 'number' && Number.isInteger(parsed.scheduleSchemaVersion)
      ? parsed.scheduleSchemaVersion
      : 1,
    ingressSchemaVersion: typeof parsed.ingressSchemaVersion === 'number' && Number.isInteger(parsed.ingressSchemaVersion)
      ? parsed.ingressSchemaVersion
      : 2,
  }
}

/**
 * Validate a candidate target release directory and verify its exact schema version and profile
 * compatibility BEFORE making any storage, profile, systemd drop-in, or symlink change.
 * @param {string} candidateDir - Candidate release tree path.
 * @param {number} targetSchemaVersion - Requested rollback target schema version.
 * @param {string} sourceLabel - Human-readable label for diagnostics.
 * @returns {Promise<{ resolvedDir: string, schemaVersion: number, scheduleSchemaVersion: number, ingressSchemaVersion: number }>} Validated canonical release identity.
 */
async function validateTargetReleaseDir(candidateDir, targetSchemaVersion, sourceLabel) {
  const resolvedDir = await fs.realpath(resolve(candidateDir)).catch(() => null)
  if (resolvedDir === null) {
    throw createCodedError(
      'INVALID_RELEASE',
      `${sourceLabel} '${candidateDir}' does not exist. No storage, profile, systemd, or symlink changes were made.`,
    )
  }
  const st = await fs.lstat(resolvedDir)
  if (!st.isDirectory()) {
    throw createCodedError(
      'INVALID_RELEASE',
      `${sourceLabel} '${resolvedDir}' must be a directory. No storage, profile, systemd, or symlink changes were made.`,
    )
  }
  const pkgPath = join(resolvedDir, 'examples/profiles/tenant-a-resident/package.json')
  const patchPath = join(resolvedDir, 'examples/profiles/tenant-a-resident/cordis.patch.yml')
  const requiredRegularFiles = [pkgPath, patchPath]
  for (const filePath of requiredRegularFiles) {
    const fileStat = await fs.lstat(filePath).catch(() => null)
    if (fileStat === null || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw createCodedError(
        'INVALID_RELEASE',
        `${sourceLabel} '${resolvedDir}' is missing a regular file at '${filePath}'. No storage, profile, systemd, or symlink changes were made.`,
      )
    }
  }
  const observedVersions = await inspectReleaseSchemaVersion(resolvedDir)
  const observedSchemaVersion = observedVersions.schemaVersion
  if (observedSchemaVersion !== targetSchemaVersion) {
    throw createCodedError(
      'TARGET_RELEASE_INCOMPATIBLE',
      `${sourceLabel} '${resolvedDir}' implements cloud deployment schema v${observedSchemaVersion}, incompatible with --target-schema-version ${targetSchemaVersion}. No storage, profile, systemd, or symlink changes were made. Pass --target-release-dir /opt/octopus/releases/<matching-v${targetSchemaVersion}-release> or switch /opt/octopus/current to the target v${targetSchemaVersion} release first, then retry.`,
    )
  }
  if (targetSchemaVersion < 5) {
    const patchText = await fs.readFile(patchPath, 'utf8')
    if (V5_ONLY_PROFILE_RE.test(patchText)) {
      throw createCodedError(
        'TARGET_RELEASE_INCOMPATIBLE',
        `${sourceLabel} '${resolvedDir}' contains a v5-only resident profile (DSH_WEB_SEARCH_PROBE_STATUS_PATH / webSearchProbeStatusPath), incompatible with --target-schema-version ${targetSchemaVersion}. No storage, profile, systemd, or symlink changes were made.`,
      )
    }
  }
  return {
    resolvedDir,
    schemaVersion: observedSchemaVersion,
    scheduleSchemaVersion: observedVersions.scheduleSchemaVersion,
    ingressSchemaVersion: observedVersions.ingressSchemaVersion,
  }
}

/**
 * Pre-flight validate the exact rollback target release identity and Linux host target paths
 * BEFORE performing any SQLite, ingress, snapshot, profile, drop-in, or symlink mutation.
 * @param {{
 *   installRoot: string
 *   detectedSlug: string | undefined
 *   explicitTargetReleaseRaw: string | undefined
 *   targetSchemaVersion: number
 *   skipHostReconcile: boolean
 *   requireStoppedUnit: string | undefined
 *   backupDir: string
 * }} input - Pre-flight validation parameters.
 * @returns {Promise<{ targetReleaseDir: string, observedSchemaVersion: number, switchCurrentSymlink: boolean } | undefined>}
 */
async function preflightHostRollbackPlan(input) {
  if (input.skipHostReconcile) {
    if (input.explicitTargetReleaseRaw !== undefined) {
      await validateTargetReleaseDir(input.explicitTargetReleaseRaw, input.targetSchemaVersion, 'Explicit --target-release-dir')
    }
    return undefined
  }

  let validated
  let switchCurrentSymlink = false
  if (input.explicitTargetReleaseRaw !== undefined) {
    validated = await validateTargetReleaseDir(
      input.explicitTargetReleaseRaw,
      input.targetSchemaVersion,
      'Explicit --target-release-dir',
    )
    switchCurrentSymlink = true
  } else if (process.platform === 'linux' && input.detectedSlug !== undefined) {
    const currentPath = join(input.installRoot, 'current')
    if (!existsSync(currentPath)) {
      throw createCodedError(
        'TARGET_RELEASE_INCOMPATIBLE',
        `Active release link '${currentPath}' does not exist and --target-release-dir was omitted. No storage, profile, systemd, or symlink changes were made. Pass --target-release-dir /opt/octopus/releases/<matching-v${input.targetSchemaVersion}-release> or switch '${currentPath}' to the target v${input.targetSchemaVersion} release first, then retry.`,
      )
    }
    validated = await validateTargetReleaseDir(
      currentPath,
      input.targetSchemaVersion,
      `Active release link '${currentPath}'`,
    )
  }

  if (process.platform === 'linux') {
    if (input.detectedSlug !== undefined && validated !== undefined) {
      const tenantBase = `/var/lib/dsh-im/${input.detectedSlug}`
      const tenantProfileDir = join(tenantBase, 'home/profiles/tenant-a-resident')
      if (existsSync(tenantProfileDir)) {
        await assertNoSymlinks([
          tenantBase,
          join(tenantBase, 'home'),
          join(tenantBase, 'home/profiles'),
          tenantProfileDir,
          join(tenantProfileDir, 'package.json'),
          join(tenantProfileDir, 'cordis.patch.yml'),
        ])
      }
      const ingressProfileDir = '/var/lib/dsh-im/ingress/home/profiles/im-ingress'
      const ingressSrcDir = join(validated.resolvedDir, 'examples/profiles/ingress')
      if (existsSync(ingressProfileDir) && existsSync(join(ingressSrcDir, 'cordis.patch.yml'))) {
        await assertNoSymlinks([
          '/var/lib/dsh-im/ingress',
          '/var/lib/dsh-im/ingress/home',
          '/var/lib/dsh-im/ingress/home/profiles',
          ingressProfileDir,
          join(ingressProfileDir, 'package.json'),
          join(ingressProfileDir, 'cordis.patch.yml'),
        ])
      }
    }
    if (input.targetSchemaVersion < 5) {
      const unitName = input.requireStoppedUnit
        ?? (input.detectedSlug !== undefined ? `dsh-im-${input.detectedSlug}-resident.service` : undefined)
      if (unitName !== undefined && UNIT_NAME_RE.test(unitName)) {
        const dropInPath = `/etc/systemd/system/${unitName}.d/${WEB_SEARCH_DROPIN_NAME}`
        if (existsSync(dropInPath)) {
          const st = await fs.lstat(dropInPath)
          if (st.isSymbolicLink() || !st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) {
            throw createCodedError(
              'UNSAFE_PATH',
              `Refusing to quarantine untrusted systemd drop-in '${dropInPath}'. No storage, profile, systemd, or symlink changes were made.`,
            )
          }
          const quarantineDir = join(input.backupDir, 'quarantined-systemd')
          await assertNoSymlinks([quarantineDir, join(quarantineDir, WEB_SEARCH_DROPIN_NAME)])
        }
      }
    }
  }

  return validated !== undefined
    ? {
        targetReleaseDir: validated.resolvedDir,
        observedSchemaVersion: validated.schemaVersion,
        observedScheduleSchemaVersion: validated.scheduleSchemaVersion,
        observedIngressSchemaVersion: validated.ingressSchemaVersion,
        switchCurrentSymlink,
      }
    : undefined
}

/**
 * Coherently reconcile Linux host rollback state after SQLite restoration using the pre-validated
 * target release identity: restore legacy resident/ingress profiles without clobbering user data,
 * quarantine & remove v5-only systemd drop-ins (`85-octopus-web-search.conf`), reload systemd,
 * and atomically update `/opt/octopus/current` when `--target-release-dir` was supplied.
 * @param {{
 *   installRoot: string
 *   detectedSlug: string | undefined
 *   plan: { targetReleaseDir: string, observedSchemaVersion: number, switchCurrentSymlink: boolean } | undefined
 *   targetSchemaVersion: number
 *   backupDir: string
 *   owner: string | undefined
 *   requireStoppedUnit: string | undefined
 * }} input - Host rollback reconciliation parameters.
 * @returns {Promise<Record<string, unknown> | undefined>} Reconciled host rollback summary.
 */
async function reconcileHostRollbackState(input) {
  if (process.platform !== 'linux') return undefined
  const profileSourceReleaseDir = input.plan?.targetReleaseDir
  let switchedCurrentSymlink = false
  let residentProfileRestored = false
  let ingressProfileRestored = false
  const removedSystemdDropIns = []
  let systemdReloaded = false

  if (input.detectedSlug !== undefined && profileSourceReleaseDir !== undefined) {
    const tenantBase = `/var/lib/dsh-im/${input.detectedSlug}`
    const tenantProfileDir = join(tenantBase, 'home/profiles/tenant-a-resident')
    const effectiveOwner = input.owner ?? `dsh-im-${input.detectedSlug}:dsh-im-${input.detectedSlug}`
    if (existsSync(tenantProfileDir)) {
      await assertNoSymlinks([
        tenantBase,
        join(tenantBase, 'home'),
        join(tenantBase, 'home/profiles'),
        tenantProfileDir,
        join(tenantProfileDir, 'package.json'),
        join(tenantProfileDir, 'cordis.patch.yml'),
      ])
      const srcDir = join(profileSourceReleaseDir, 'examples/profiles/tenant-a-resident')
      const pkgBytes = await fs.readFile(join(srcDir, 'package.json'))
      const patchText = (await fs.readFile(join(srcDir, 'cordis.patch.yml'), 'utf8'))
        .replaceAll('/var/lib/dsh-im/a', tenantBase)
      await writeProfileFileAtomic(tenantProfileDir, 'package.json', pkgBytes, 0o644, effectiveOwner)
      await writeProfileFileAtomic(tenantProfileDir, 'cordis.patch.yml', patchText, 0o600, effectiveOwner)
      residentProfileRestored = true
    }

    const ingressProfileDir = '/var/lib/dsh-im/ingress/home/profiles/im-ingress'
    const ingressSrcDir = join(profileSourceReleaseDir, 'examples/profiles/ingress')
    if (existsSync(ingressProfileDir) && existsSync(join(ingressSrcDir, 'cordis.patch.yml'))) {
      await assertNoSymlinks([
        '/var/lib/dsh-im/ingress',
        '/var/lib/dsh-im/ingress/home',
        '/var/lib/dsh-im/ingress/home/profiles',
        ingressProfileDir,
        join(ingressProfileDir, 'package.json'),
        join(ingressProfileDir, 'cordis.patch.yml'),
      ])
      const ingressPkg = await fs.readFile(join(ingressSrcDir, 'package.json'))
      const ingressPatch = await fs.readFile(join(ingressSrcDir, 'cordis.patch.yml'), 'utf8')
      await writeProfileFileAtomic(ingressProfileDir, 'package.json', ingressPkg, 0o644, DEFAULT_INGRESS_OWNER)
      await writeProfileFileAtomic(ingressProfileDir, 'cordis.patch.yml', ingressPatch, 0o600, DEFAULT_INGRESS_OWNER)
      ingressProfileRestored = true
    }
  }

  // Legacy v4 runtime-plugin rejects v5-only adminTls.webSearchProbeStatusPath set by 85-octopus-web-search.conf.
  if (input.targetSchemaVersion < 5) {
    const unitName = input.requireStoppedUnit
      ?? (input.detectedSlug !== undefined ? `dsh-im-${input.detectedSlug}-resident.service` : undefined)
    if (unitName !== undefined && UNIT_NAME_RE.test(unitName)) {
      const dropInPath = `/etc/systemd/system/${unitName}.d/${WEB_SEARCH_DROPIN_NAME}`
      if (existsSync(dropInPath)) {
        const st = await fs.lstat(dropInPath)
        if (st.isSymbolicLink() || !st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) {
          throw createCodedError('UNSAFE_PATH', `Refusing to quarantine untrusted systemd drop-in '${dropInPath}'`)
        }
        const quarantineDir = join(input.backupDir, 'quarantined-systemd')
        await assertNoSymlinks([quarantineDir, join(quarantineDir, WEB_SEARCH_DROPIN_NAME)])
        await fs.mkdir(quarantineDir, { recursive: true, mode: 0o700 })
        await fs.chmod(quarantineDir, 0o700)
        const quarantinedPath = join(quarantineDir, WEB_SEARCH_DROPIN_NAME)
        await fs.writeFile(quarantinedPath, await fs.readFile(dropInPath), { mode: 0o600 })
        await fs.chmod(quarantinedPath, 0o600)
        await fs.unlink(dropInPath)
        removedSystemdDropIns.push(dropInPath)
        execFileSync('systemctl', ['daemon-reload'], { stdio: 'pipe' })
        systemdReloaded = true
      }
    }
  }

  if (input.plan?.switchCurrentSymlink === true && profileSourceReleaseDir !== undefined) {
    await atomicSymlink(profileSourceReleaseDir, join(input.installRoot, 'current'))
    switchedCurrentSymlink = true
  }

  return {
    targetReleaseDir: profileSourceReleaseDir ?? null,
    targetReleaseSchemaVersion: input.plan?.observedSchemaVersion ?? null,
    switchedCurrentSymlink,
    residentProfileRestored,
    ingressProfileRestored,
    removedSystemdDropIns,
    systemdReloaded,
  }
}

async function main() {
  if (process.platform === 'linux' && process.getuid?.() !== 0) {
    throw createCodedError('ADMIN_REQUIRED', 'Host SQLite recovery requires Linux server administrator permission')
  }
  const [action, ...rest] = process.argv.slice(2)
  const { flags } = parseCliFlags(rest)
  const releaseDir = optionalStringFlag(flags, 'release-dir')
  const domainName = optionalStringFlag(flags, 'domain') ?? 'im_cloud_deployment'
  const owner = optionalStringFlag(flags, 'owner')
  const requireStoppedUnit = optionalStringFlag(flags, 'require-stopped-unit')
  const explicitExpectedTenantId = optionalStringFlag(flags, 'expected-tenant-id')
  const recovery = await loadStoreRecoveryModule(releaseDir)

  if (action === 'backup') {
    const sqlitePath = resolve(requireStringFlag(flags, 'sqlite'))
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const installRoot = resolve(optionalStringFlag(flags, 'install-root') ?? '/opt/octopus')
    if (owner !== undefined && !OWNER_SPEC_RE.test(owner)) {
      throw createCodedError('INVALID_ARGUMENT', `Invalid --owner specification '${owner}'`)
    }
    const { canonicalSqlite, detectedSlug, isLiveStore } = await validateLiveAwareSqliteInput(sqlitePath, domainName, installRoot)
    const canonicalBackupDir = await canonicalTargetPath(backupDir)
    await validateBackupDirDestination(backupDir, canonicalBackupDir, dirname(canonicalSqlite), installRoot, isLiveStore)
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'revocations-carryforward.json'), 'revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'connector-revocations-carryforward.json'), 'connector-revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'schedule-revocations-carryforward.json'), 'schedule-revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'ingress-p2-carryforward.json'), 'ingress-p2-carryforward.json')
    assertUnitStoppedIfRequested(requireStoppedUnit)
    const expectedTenantId = await resolveEffectiveExpectedTenantId(
      detectedSlug,
      explicitExpectedTenantId,
      detectedSlug !== undefined,
    )
    const priorOwner = await captureFileOwner(canonicalSqlite)
    const result = await recovery.createVerifiedStoreBackup({
      sqlitePath: canonicalSqlite,
      backupDir,
      domainName,
      ...(domainName === 'im_cloud_deployment' ? { recordInLineage: true } : {}),
      ...(expectedTenantId !== undefined ? { expectedTenantId } : {}),
    })
    if (domainName === 'im_cloud_deployment') {
      await restoreStorePermissions(
        canonicalSqlite,
        owner,
        [
          join(dirname(canonicalSqlite), 'revocations-carryforward.json'),
          join(dirname(canonicalSqlite), 'connector-revocations-carryforward.json'),
          join(dirname(canonicalSqlite), 'schedule-revocations-carryforward.json'),
        ],
        priorOwner,
      )
    } else if (domainName === 'im_ingress_deployment_routes') {
      await restoreStorePermissions(
        canonicalSqlite,
        owner,
        [join(dirname(canonicalSqlite), 'ingress-p2-carryforward.json')],
        priorOwner,
      )
    }
    process.stdout.write(`${JSON.stringify({ ok: true, action, ...result })}\n`)
    return
  }

  if (action === 'upgrade') {
    const sqlitePath = resolve(requireStringFlag(flags, 'sqlite'))
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const installRoot = resolve(optionalStringFlag(flags, 'install-root') ?? '/opt/octopus')
    const targetSchemaVersion = parsePositiveIntFlag(flags, 'target-schema-version', false)
    if (owner !== undefined && !OWNER_SPEC_RE.test(owner)) {
      throw createCodedError('INVALID_ARGUMENT', `Invalid --owner specification '${owner}'`)
    }
    const { canonicalSqlite, detectedSlug, isLiveStore } = await validateLiveAwareSqliteInput(sqlitePath, domainName, installRoot)
    const canonicalBackupDir = await canonicalTargetPath(backupDir)
    await validateBackupDirDestination(backupDir, canonicalBackupDir, dirname(canonicalSqlite), installRoot, isLiveStore)
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'revocations-carryforward.json'), 'revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), 'connector-revocations-carryforward.json'), 'connector-revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), SCHEDULE_CARRY_FORWARD_FILENAME), SCHEDULE_CARRY_FORWARD_FILENAME)
    await assertOutputNotSymlinkIfPresent(join(dirname(canonicalSqlite), INGRESS_P2_CARRY_FORWARD_FILENAME), INGRESS_P2_CARRY_FORWARD_FILENAME)
    assertUnitStoppedIfRequested(requireStoppedUnit)
    const expectedTenantId = await resolveEffectiveExpectedTenantId(
      detectedSlug,
      explicitExpectedTenantId,
      detectedSlug !== undefined,
    )
    if (!(await recovery.hasStoreUnitRow(canonicalSqlite, domainName))) {
      process.stdout.write(`${JSON.stringify({ ok: true, action, skipped: true, reason: 'unit_absent' })}\n`)
      return
    }
    const priorOwner = await captureFileOwner(canonicalSqlite)
    if (domainName === 'im_ingress_deployment_routes') {
      const result = await recovery.upgradeIngressStoreWithVerifiedBackup({
        sqlitePath: canonicalSqlite,
        backupDir,
        ...(targetSchemaVersion !== undefined ? { targetSchemaVersion } : {}),
      })
      await restoreStorePermissions(
        canonicalSqlite,
        owner,
        [join(dirname(canonicalSqlite), INGRESS_P2_CARRY_FORWARD_FILENAME)],
        priorOwner,
      )
      process.stdout.write(`${JSON.stringify({ ok: true, action, domain: domainName, skipped: false, backupDir, ...result })}\n`)
      return
    }
    const result = await recovery.upgradeStoreWithVerifiedBackup({
      sqlitePath: canonicalSqlite,
      backupDir,
      domainName,
      ...(expectedTenantId !== undefined ? { expectedTenantId } : {}),
      ...(targetSchemaVersion !== undefined ? { targetSchemaVersion } : {}),
    })
    await restoreStorePermissions(
      canonicalSqlite,
      owner,
      [
        join(dirname(canonicalSqlite), 'revocations-carryforward.json'),
        join(dirname(canonicalSqlite), 'connector-revocations-carryforward.json'),
        join(dirname(canonicalSqlite), SCHEDULE_CARRY_FORWARD_FILENAME),
      ],
      priorOwner,
    )
    process.stdout.write(`${JSON.stringify({ ok: true, action, skipped: false, backupDir, ...result })}\n`)
    return
  }

  if (action === 'recover-rollback') {
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const newerSqlitePath = resolve(requireStringFlag(flags, 'newer-sqlite'))
    const outputSqlitePath = resolve(requireStringFlag(flags, 'output-sqlite'))
    const targetSchemaVersion = parsePositiveIntFlag(flags, 'target-schema-version', true)
    const explicitTargetScheduleVersion = parsePositiveIntFlag(flags, 'target-schedule-schema-version', false)
    const explicitTargetIngressVersion = parsePositiveIntFlag(flags, 'target-ingress-schema-version', false)
    const installRoot = resolve(optionalStringFlag(flags, 'install-root') ?? '/opt/octopus')
    const skipHostReconcile = flags['skip-host-reconcile'] === true
    const acknowledgeConnectorReconciliation = flags['acknowledge-connector-reconciliation'] === true
    const explicitIngressSqlite = optionalStringFlag(flags, 'ingress-sqlite')
    const explicitIngressOwner = optionalStringFlag(flags, 'ingress-owner')
    const explicitIngressUnit = optionalStringFlag(flags, 'require-stopped-ingress-unit')
    const explicitTargetReleaseRaw = optionalStringFlag(flags, 'target-release-dir')
    const explicitPublishRootRaw = optionalStringFlag(flags, 'publish-root')
    const publishRoot = explicitPublishRootRaw !== undefined ? resolve(explicitPublishRootRaw) : undefined

    await assertNoBrokenSymlinkAncestor(backupDir, '--backup-dir')
    await assertNoBrokenSymlinkAncestor(newerSqlitePath, '--newer-sqlite')
    await assertNoBrokenSymlinkAncestor(outputSqlitePath, '--output-sqlite')
    await assertDirNotSymlinkIfPresent(backupDir, '--backup-dir')
    await assertOutputNotSymlinkIfPresent(newerSqlitePath, '--newer-sqlite')
    await assertOutputNotSymlinkIfPresent(outputSqlitePath, '--output-sqlite')
    await assertSqliteSidecarsNotSymlinks(newerSqlitePath, '--newer-sqlite')
    await assertSqliteSidecarsNotSymlinks(outputSqlitePath, '--output-sqlite')
    if (explicitIngressSqlite !== undefined) {
      await assertNoBrokenSymlinkAncestor(resolve(explicitIngressSqlite), '--ingress-sqlite')
      await assertOutputNotSymlinkIfPresent(resolve(explicitIngressSqlite), '--ingress-sqlite')
      await assertSqliteSidecarsNotSymlinks(resolve(explicitIngressSqlite), '--ingress-sqlite')
    }
    if (publishRoot !== undefined) {
      await assertNoBrokenSymlinkAncestor(publishRoot, '--publish-root')
      await assertDirNotSymlinkIfPresent(publishRoot, '--publish-root')
    } else {
      const inferredDeploymentsDir = join(dirname(outputSqlitePath), 'deployments')
      const inferredSnapshotsDir = join(inferredDeploymentsDir, 'snapshots')
      await assertDirNotSymlinkIfPresent(inferredDeploymentsDir, 'inferred publish parent')
      await assertDirNotSymlinkIfPresent(inferredSnapshotsDir, 'inferred publish root')
    }

    const canonicalNewer = await canonicalTargetPath(newerSqlitePath)
    const canonicalOutput = await canonicalTargetPath(outputSqlitePath)
    const canonicalBackupDir = await canonicalTargetPath(backupDir)
    if (canonicalNewer !== newerSqlitePath) {
      await assertSqliteSidecarsNotSymlinks(canonicalNewer, '--newer-sqlite')
    }
    if (canonicalOutput !== outputSqlitePath) {
      await assertSqliteSidecarsNotSymlinks(canonicalOutput, '--output-sqlite')
    }
    const canonicalNewerDir = dirname(canonicalNewer)
    const canonicalOutputDir = dirname(canonicalOutput)
    const canonicalIngress = explicitIngressSqlite !== undefined
      ? await canonicalTargetPath(explicitIngressSqlite)
      : undefined
    if (explicitIngressSqlite !== undefined && canonicalIngress !== undefined && canonicalIngress !== resolve(explicitIngressSqlite)) {
      await assertSqliteSidecarsNotSymlinks(canonicalIngress, '--ingress-sqlite')
    }
    const canonicalPublishRoot = publishRoot !== undefined
      ? await canonicalTargetPath(publishRoot)
      : undefined
    const canonicalResolvedPublishRoot = canonicalPublishRoot
      ?? await canonicalTargetPath(join(dirname(outputSqlitePath), 'deployments', 'snapshots'))
    const canonicalDefaultIngresses = await Promise.all(CANONICAL_INGRESS_SQLITES.map(p => canonicalTargetPath(p)))
    const isCanonicalDefaultIngress = (candidate) => canonicalDefaultIngresses.includes(candidate)

    if (newerSqlitePath !== outputSqlitePath && canonicalNewer === canonicalOutput) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flags --newer-sqlite '${newerSqlitePath}' and --output-sqlite '${outputSqlitePath}' resolve to the same canonical file '${canonicalNewer}' through different paths; refusing ambiguous symlink alias. No files were modified.`,
      )
    }

    const outputSlug = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(canonicalOutput)?.[1] : undefined
    const newerSlug = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(canonicalNewer)?.[1] : undefined
    if (outputSlug !== undefined && newerSlug !== undefined && outputSlug !== newerSlug) {
      throw createCodedError(
        'TENANT_IDENTITY_MISMATCH',
        `Flag --newer-sqlite tenant slug '${newerSlug}' contradicts --output-sqlite tenant slug '${outputSlug}'. No files were modified.`,
      )
    }
    const isInPlace = canonicalNewer === canonicalOutput
    const isOutOfPlace = !isInPlace
    const identitySlug = outputSlug ?? newerSlug
    const isInstalledInPlace = outputSlug !== undefined && isInPlace
    const isOfflineLinuxTarget = process.platform === 'linux' && outputSlug === undefined

    const protectedLiveRoots = await resolveProtectedLiveRoots(installRoot)
    const matchingProtectedRoot = (candidate) => protectedLiveRoots.find(
      root => isSameOrWithinPath(candidate, root) || isSameOrWithinPath(root, candidate),
    )

    const routeArtifactsToOutputDir = isOutOfPlace
      || (isOfflineLinuxTarget && matchingProtectedRoot(canonicalBackupDir) !== undefined)
    const recoveryArtifactDir = routeArtifactsToOutputDir ? dirname(outputSqlitePath) : backupDir
    const ingressBackupDirPath = join(recoveryArtifactDir, 'ingress-pre-rollback')
    const pointerBackupPath = join(recoveryArtifactDir, 'publish-current-pre-rollback.txt')
    const outputLedgerPath = join(dirname(outputSqlitePath), 'revocations-carryforward.json')
    const outputConnectorLedgerPath = join(dirname(outputSqlitePath), 'connector-revocations-carryforward.json')
    const outputScheduleLedgerPath = join(dirname(outputSqlitePath), SCHEDULE_CARRY_FORWARD_FILENAME)
    await assertDirNotSymlinkIfPresent(ingressBackupDirPath, 'ingress-pre-rollback')
    await assertOutputNotSymlinkIfPresent(pointerBackupPath, 'publish-current-pre-rollback.txt')
    await assertOutputNotSymlinkIfPresent(outputLedgerPath, 'revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(outputConnectorLedgerPath, 'connector-revocations-carryforward.json')
    await assertOutputNotSymlinkIfPresent(outputScheduleLedgerPath, SCHEDULE_CARRY_FORWARD_FILENAME)
    const canonicalIngressBackupDir = await canonicalTargetPath(ingressBackupDirPath)

    // Validate `--backup-dir` against live service roots (allowing `/var/lib/dsh-im/backups/...`
    // and same-tenant runtime auto-upgrade backups `/var/lib/dsh-im/<slug>/state/backups/...`).
    await validateRollbackBackupDirSource(backupDir, canonicalBackupDir, identitySlug, installRoot)

    if (isSameOrWithinPath(canonicalOutput, canonicalBackupDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --output-sqlite '${outputSqlitePath}' cannot reside inside --backup-dir '${backupDir}'. No files were modified.`,
      )
    }
    if (canonicalIngress !== undefined && isSameOrWithinPath(canonicalIngress, canonicalBackupDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --ingress-sqlite '${explicitIngressSqlite}' cannot reside inside --backup-dir '${backupDir}'. No files were modified.`,
      )
    }
    if (canonicalIngress !== undefined && (canonicalIngress === canonicalNewer || canonicalIngress === canonicalOutput)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --ingress-sqlite '${explicitIngressSqlite}' cannot match tenant SQLite path. No files were modified.`,
      )
    }
    if (canonicalPublishRoot !== undefined && isSameOrWithinPath(canonicalPublishRoot, canonicalBackupDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Flag --publish-root '${publishRoot}' cannot reside inside --backup-dir '${backupDir}'. No files were modified.`,
      )
    }
    if (!isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalOutputDir)) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `Snapshot publish root '${publishRoot ?? canonicalResolvedPublishRoot}' resolves outside target state directory '${canonicalOutputDir}' ('${canonicalResolvedPublishRoot}'). No files were modified.`,
      )
    }

    // Enforce canonical offline, out-of-place, and live-host path boundaries BEFORE inspecting
    // admin registration, loading release metadata, or mutating any file.
    if (isOutOfPlace) {
      if (explicitTargetReleaseRaw !== undefined) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          'Flag --target-release-dir cannot be combined with out-of-place --output-sqlite staging; set --output-sqlite equal to --newer-sqlite for an in-place host rollback. No files were modified.',
        )
      }
      if (!skipHostReconcile) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          'Out-of-place --output-sqlite cannot reconcile installed host profiles, systemd drop-ins, or /opt/octopus/current while --newer-sqlite remains in place; pass --skip-host-reconcile for isolated staging or set --output-sqlite equal to --newer-sqlite for in-place rollback. No files were modified.',
        )
      }
      if (
        isSameOrWithinPath(canonicalOutputDir, canonicalNewerDir)
        || isSameOrWithinPath(canonicalNewer, canonicalOutputDir)
      ) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Out-of-place --output-sqlite '${outputSqlitePath}' must use an isolated directory outside source store directory '${canonicalNewerDir}' so source files and directories are not mutated. No files were modified.`,
        )
      }
      if (
        isSameOrWithinPath(canonicalBackupDir, canonicalOutputDir)
        || isSameOrWithinPath(canonicalIngressBackupDir, canonicalBackupDir)
        || isSameOrWithinPath(canonicalBackupDir, canonicalIngressBackupDir)
      ) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Out-of-place output directory '${canonicalOutputDir}' collides with or encloses --backup-dir '${backupDir}'. No files were modified.`,
        )
      }
      const outputProtectedRoot = matchingProtectedRoot(canonicalOutputDir)
      if (outputProtectedRoot !== undefined) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Out-of-place --output-sqlite '${outputSqlitePath}' cannot target or enclose live host service path '${outputProtectedRoot}'; stage into an isolated directory outside live service roots or run in-place against the live tenant store. No files were modified.`,
        )
      }
      if (
        isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalBackupDir)
        || isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalNewerDir)
        || matchingProtectedRoot(canonicalResolvedPublishRoot) !== undefined
      ) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Out-of-place snapshot publish root resolves outside isolated output directory '${canonicalOutputDir}' ('${canonicalResolvedPublishRoot}'). No files were modified.`,
        )
      }
      if (
        !isSameOrWithinPath(canonicalIngressBackupDir, canonicalOutputDir)
        || isSameOrWithinPath(canonicalIngressBackupDir, canonicalNewerDir)
        || matchingProtectedRoot(canonicalIngressBackupDir) !== undefined
      ) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `Out-of-place ingress pre-rollback backup directory resolves outside isolated output directory '${canonicalOutputDir}' ('${canonicalIngressBackupDir}'). No files were modified.`,
        )
      }
      if (canonicalIngress !== undefined) {
        const ingressProtectedRoot = matchingProtectedRoot(canonicalIngress)
        if (ingressProtectedRoot !== undefined || isCanonicalDefaultIngress(canonicalIngress)) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `Out-of-place --output-sqlite cannot mutate live host ingress store '${explicitIngressSqlite}'; omit --ingress-sqlite or pass an isolated copy. No files were modified.`,
          )
        }
        if (!isSameOrWithinPath(canonicalIngress, canonicalOutputDir)) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `Out-of-place --ingress-sqlite '${explicitIngressSqlite}' must resolve inside isolated output directory '${canonicalOutputDir}'. No files were modified.`,
          )
        }
      }
    } else if (process.platform === 'linux') {
      if (isOfflineLinuxTarget) {
        const outputProtectedRoot = matchingProtectedRoot(canonicalOutput) ?? matchingProtectedRoot(canonicalOutputDir)
        if (outputProtectedRoot !== undefined) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `In-place recovery under live host path '${outputProtectedRoot}' is permitted only for canonical '/var/lib/dsh-im/<slug>/state/tenant-runtime.sqlite', got '${outputSqlitePath}'. No files were modified.`,
          )
        }
        if (canonicalIngress !== undefined) {
          const ingressProtectedRoot = matchingProtectedRoot(canonicalIngress)
          if (ingressProtectedRoot !== undefined || isCanonicalDefaultIngress(canonicalIngress)) {
            throw createCodedError(
              'INVALID_ARGUMENT',
              `Offline in-place recovery cannot mutate live host ingress store '${explicitIngressSqlite}'; omit --ingress-sqlite or pass an isolated offline copy. No files were modified.`,
            )
          }
        }
        if (matchingProtectedRoot(canonicalResolvedPublishRoot) !== undefined) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `Offline in-place recovery cannot target live host snapshot publish root '${publishRoot ?? canonicalResolvedPublishRoot}'. No files were modified.`,
          )
        }
        if (matchingProtectedRoot(canonicalIngressBackupDir) !== undefined) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `Offline in-place ingress pre-rollback backup directory cannot target live host root ('${canonicalIngressBackupDir}'). No files were modified.`,
          )
        }
      } else if (canonicalIngress !== undefined) {
        const ingressProtectedRoot = matchingProtectedRoot(canonicalIngress)
        if (ingressProtectedRoot !== undefined && !isCanonicalDefaultIngress(canonicalIngress)) {
          throw createCodedError(
            'INVALID_ARGUMENT',
            `Installed in-place --ingress-sqlite '${explicitIngressSqlite}' under live root '${ingressProtectedRoot}' must resolve to canonical '${SERVICE_INGRESS_SQLITE}' or '${DEFAULT_INGRESS_SQLITE}'. No files were modified.`,
          )
        }
      }
    }

    const expectedTenantId = await resolveEffectiveExpectedTenantId(
      identitySlug,
      explicitExpectedTenantId,
      identitySlug !== undefined,
    )

    const hostReconcileSlug = isInstalledInPlace ? outputSlug : undefined
    const detectedLiveIngressSqlite = CANONICAL_INGRESS_SQLITES.find(candidate => existsSync(candidate))
    const ingressSqlitePath = explicitIngressSqlite !== undefined
      ? resolve(explicitIngressSqlite)
      : (isInstalledInPlace && detectedLiveIngressSqlite !== undefined ? detectedLiveIngressSqlite : undefined)
    const usesDefaultIngress = ingressSqlitePath !== undefined
      && isCanonicalDefaultIngress(await canonicalTargetPath(ingressSqlitePath))
    const ingressOwner = explicitIngressOwner
      ?? (usesDefaultIngress ? DEFAULT_INGRESS_OWNER : undefined)
    const effectiveIngressUnit = explicitIngressUnit
      ?? (requireStoppedUnit !== undefined && usesDefaultIngress
        ? DEFAULT_INGRESS_UNIT
        : undefined)

    if (owner !== undefined && !OWNER_SPEC_RE.test(owner)) {
      throw createCodedError('INVALID_ARGUMENT', `Invalid --owner specification '${owner}'`)
    }
    if (ingressOwner !== undefined && !OWNER_SPEC_RE.test(ingressOwner)) {
      throw createCodedError('INVALID_ARGUMENT', `Invalid --ingress-owner specification '${ingressOwner}'`)
    }

    assertUnitStoppedIfRequested(requireStoppedUnit)
    assertUnitStoppedIfRequested(effectiveIngressUnit)

    // Validate the exact legacy target release identity and host paths BEFORE any mutation.
    const hostRollbackPlan = await preflightHostRollbackPlan({
      installRoot,
      detectedSlug: hostReconcileSlug,
      explicitTargetReleaseRaw,
      targetSchemaVersion,
      skipHostReconcile,
      requireStoppedUnit,
      backupDir,
    })

    const effectiveTargetScheduleSchemaVersion = explicitTargetScheduleVersion
      ?? hostRollbackPlan?.observedScheduleSchemaVersion
    const effectiveTargetIngressSchemaVersion = explicitTargetIngressVersion
      ?? hostRollbackPlan?.observedIngressSchemaVersion
    const effectiveNewerSqlitePath = isInstalledInPlace ? canonicalNewer : newerSqlitePath
    const effectiveOutputSqlitePath = isInstalledInPlace ? canonicalOutput : outputSqlitePath
    const priorOwner = await captureFileOwner(effectiveOutputSqlitePath)
    const result = await recovery.recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: effectiveNewerSqlitePath,
      outputSqlitePath: effectiveOutputSqlitePath,
      targetSchemaVersion,
      ...(effectiveTargetScheduleSchemaVersion !== undefined
        ? { targetScheduleSchemaVersion: effectiveTargetScheduleSchemaVersion }
        : {}),
      ...(effectiveTargetIngressSchemaVersion !== undefined
        ? { targetIngressSchemaVersion: effectiveTargetIngressSchemaVersion }
        : {}),
      domainName,
      ...(expectedTenantId !== undefined ? { expectedTenantId } : {}),
      ...(ingressSqlitePath !== undefined ? { ingressSqlitePath } : {}),
      ...(publishRoot !== undefined ? { publishRoot } : {}),
      ...(acknowledgeConnectorReconciliation ? { acknowledgeConnectorReconciliation: true } : {}),
    })
    const extraTenantFiles = [result.carryForwardLedgerPath]
    if (result.connectorReconciliation?.carryForwardLedgerPath) {
      extraTenantFiles.push(result.connectorReconciliation.carryForwardLedgerPath)
    }
    if (result.scheduleReconciliation?.carryForwardLedgerPath) {
      extraTenantFiles.push(result.scheduleReconciliation.carryForwardLedgerPath)
    }
    if (result.snapshotReconciliation?.currentPointerUpdated && result.snapshotReconciliation.currentPointerPath) {
      extraTenantFiles.push(result.snapshotReconciliation.currentPointerPath)
    }
    await restoreStorePermissions(effectiveOutputSqlitePath, owner, extraTenantFiles, priorOwner)
    if (ingressSqlitePath !== undefined) {
      const extraIngressFiles = result.ingressReconciliation?.carryForwardLedgerPath
        ? [result.ingressReconciliation.carryForwardLedgerPath]
        : []
      await restoreStorePermissions(ingressSqlitePath, ingressOwner, extraIngressFiles)
    }

    const hostRollback = skipHostReconcile || !isInstalledInPlace
      ? undefined
      : await reconcileHostRollbackState({
          installRoot,
          detectedSlug: hostReconcileSlug,
          plan: hostRollbackPlan,
          targetSchemaVersion,
          backupDir,
          owner,
          requireStoppedUnit,
        })

    process.stdout.write(`${JSON.stringify({
      ok: true,
      action,
      ...result,
      ...(hostRollback !== undefined ? { hostRollback } : {}),
    })}\n`)
    return
  }

  throw createCodedError(
    'INVALID_ARGUMENT',
    'Expected action: backup | upgrade | recover-rollback',
  )
}

main().catch((error) => {
  failWithError(error, 1)
})

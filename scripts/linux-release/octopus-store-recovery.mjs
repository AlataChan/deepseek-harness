#!/usr/bin/env node
/**
 * Explicit host-administrator SQLite backup, v4-to-v5 schema stamping, and fail-closed
 * binary-rollback recovery CLI (`octopus-store-recovery`).
 *
 * Wraps `@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js` under the release
 * bundle's embedded Node 24 binary so upgrades and binary rollbacks share one verified
 * code path, enforce non-symlink file checks, verify stopped systemd units when requested,
 * reconcile ingress route storage and legacy host profiles/v5-only systemd drop-ins coherently,
 * and restore tenant-owned permissions (`0600`) after root-run maintenance.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createCodedError,
  failWithError,
  loadStoreRecoveryModule,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
} from './release-lib.mjs'

const UNIT_NAME_RE = /^[a-zA-Z0-9_.@-]+\.service$/
const OWNER_SPEC_RE = /^[a-z0-9_-]+:[a-z0-9_-]+$/
const LINUX_TENANT_SQLITE_RE = /^\/var\/lib\/dsh-im\/([a-z0-9][a-z0-9_-]{0,63})\/state\/tenant-runtime\.sqlite$/
const DEFAULT_INGRESS_SQLITE = '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'
const DEFAULT_INGRESS_OWNER = 'dsh-im-ingress:dsh-im-ingress'
const DEFAULT_INGRESS_UNIT = 'dsh-im-ingress.service'
const WEB_SEARCH_DROPIN_NAME = '85-octopus-web-search.conf'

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
 * Ensure `sqlitePath` (and any existing `-wal`/`-shm` sidecars) carry restricted mode `0600`
 * and the requested POSIX ownership after root-run maintenance.
 * @param {string} sqlitePath - Absolute SQLite database path.
 * @param {string | undefined} owner - Optional `user:group` owner spec.
 * @param {readonly string[]} extraPaths - Optional sibling files (e.g. carry-forward ledger).
 */
async function restoreStorePermissions(sqlitePath, owner, extraPaths = []) {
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
    }
  }
}

/**
 * Check whether an existing SQLite file already contains a `units` row for `domainName`.
 * @param {string} sqlitePath - Absolute SQLite database path.
 * @param {string} domainName - Storage domain name.
 * @returns {boolean} True when the unit row exists.
 */
function hasUnitRow(sqlitePath, domainName) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const unitsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'").get()
    if (!unitsTable) return false
    const row = db.prepare('SELECT version FROM units WHERE name = ?').get(domainName)
    return row !== undefined
  } finally {
    db.close()
  }
}

/**
 * Validate a candidate target release directory before switching `/opt/octopus/current` or restoring profiles.
 * @param {string} candidateDir - Candidate release tree path.
 * @returns {Promise<string>} Canonical resolved release directory.
 */
async function validateTargetReleaseDir(candidateDir) {
  const resolvedDir = await fs.realpath(resolve(candidateDir)).catch(() => null)
  if (resolvedDir === null) {
    throw createCodedError('INVALID_RELEASE', `Target release directory '${candidateDir}' does not exist`)
  }
  const st = await fs.lstat(resolvedDir)
  if (!st.isDirectory()) {
    throw createCodedError('INVALID_RELEASE', `Target release path '${resolvedDir}' must be a directory`)
  }
  const requiredFiles = [
    join(resolvedDir, 'bin/node'),
    join(resolvedDir, 'examples/profiles/tenant-a-resident/package.json'),
    join(resolvedDir, 'examples/profiles/tenant-a-resident/cordis.patch.yml'),
  ]
  for (const filePath of requiredFiles) {
    if (!existsSync(filePath)) {
      throw createCodedError('INVALID_RELEASE', `Target release directory '${resolvedDir}' is missing '${filePath}'`)
    }
  }
  return resolvedDir
}

/**
 * Coherently reconcile Linux host rollback state after SQLite restoration:
 * optionally switch `/opt/octopus/current`, restore legacy resident/ingress profiles from the
 * target release tree without clobbering user data, quarantine & remove v5-only systemd
 * drop-ins (`85-octopus-web-search.conf`) incompatible with v4, and reload systemd.
 * @param {{
 *   installRoot: string
 *   detectedSlug: string | undefined
 *   explicitTargetReleaseDir: string | undefined
 *   targetSchemaVersion: number
 *   backupDir: string
 *   owner: string | undefined
 *   requireStoppedUnit: string | undefined
 * }} input - Host rollback reconciliation parameters.
 * @returns {Promise<Record<string, unknown> | undefined>} Reconciled host rollback summary.
 */
async function reconcileHostRollbackState(input) {
  if (process.platform !== 'linux') return undefined
  let profileSourceReleaseDir = input.explicitTargetReleaseDir
  let switchedCurrentSymlink = false

  if (profileSourceReleaseDir !== undefined) {
    await atomicSymlink(profileSourceReleaseDir, join(input.installRoot, 'current'))
    switchedCurrentSymlink = true
  } else {
    const currentPath = join(input.installRoot, 'current')
    if (existsSync(join(currentPath, 'examples/profiles/tenant-a-resident/cordis.patch.yml'))) {
      profileSourceReleaseDir = await fs.realpath(currentPath)
    }
  }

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

  return {
    targetReleaseDir: profileSourceReleaseDir ?? null,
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
  const recovery = await loadStoreRecoveryModule(releaseDir)

  if (action === 'backup') {
    const sqlitePath = resolve(requireStringFlag(flags, 'sqlite'))
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const result = await recovery.createVerifiedStoreBackup({ sqlitePath, backupDir, domainName })
    process.stdout.write(`${JSON.stringify({ ok: true, action, ...result })}\n`)
    return
  }

  if (action === 'upgrade') {
    const sqlitePath = resolve(requireStringFlag(flags, 'sqlite'))
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const targetSchemaVersion = parsePositiveIntFlag(flags, 'target-schema-version', false)
    assertUnitStoppedIfRequested(requireStoppedUnit)
    const st = await fs.lstat(sqlitePath).catch(() => null)
    if (st === null) {
      throw createCodedError('STORE_MISSING', `SQLite store '${sqlitePath}' does not exist`)
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw createCodedError('STORE_INVALID', `SQLite path '${sqlitePath}' must be a regular file`)
    }
    if (!hasUnitRow(sqlitePath, domainName)) {
      process.stdout.write(`${JSON.stringify({ ok: true, action, skipped: true, reason: 'unit_absent' })}\n`)
      return
    }
    const result = await recovery.upgradeStoreWithVerifiedBackup({
      sqlitePath,
      backupDir,
      domainName,
      ...(targetSchemaVersion !== undefined ? { targetSchemaVersion } : {}),
    })
    await restoreStorePermissions(sqlitePath, owner)
    process.stdout.write(`${JSON.stringify({ ok: true, action, skipped: false, backupDir, ...result })}\n`)
    return
  }

  if (action === 'recover-rollback') {
    const backupDir = resolve(requireStringFlag(flags, 'backup-dir'))
    const newerSqlitePath = resolve(requireStringFlag(flags, 'newer-sqlite'))
    const outputSqlitePath = resolve(requireStringFlag(flags, 'output-sqlite'))
    const targetSchemaVersion = parsePositiveIntFlag(flags, 'target-schema-version', true)
    const installRoot = resolve(optionalStringFlag(flags, 'install-root') ?? '/opt/octopus')
    const skipHostReconcile = flags['skip-host-reconcile'] === true
    const explicitIngressSqlite = optionalStringFlag(flags, 'ingress-sqlite')
    const explicitIngressOwner = optionalStringFlag(flags, 'ingress-owner')
    const explicitIngressUnit = optionalStringFlag(flags, 'require-stopped-ingress-unit')
    const explicitTargetReleaseRaw = optionalStringFlag(flags, 'target-release-dir')

    const tenantMatch = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(outputSqlitePath) : null
    const detectedSlug = tenantMatch?.[1]

    const ingressSqlitePath = explicitIngressSqlite !== undefined
      ? resolve(explicitIngressSqlite)
      : (detectedSlug !== undefined && existsSync(DEFAULT_INGRESS_SQLITE) ? DEFAULT_INGRESS_SQLITE : undefined)
    const ingressOwner = explicitIngressOwner
      ?? (ingressSqlitePath === DEFAULT_INGRESS_SQLITE ? DEFAULT_INGRESS_OWNER : undefined)
    const effectiveIngressUnit = explicitIngressUnit
      ?? (requireStoppedUnit !== undefined && ingressSqlitePath === DEFAULT_INGRESS_SQLITE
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

    const validatedTargetReleaseDir = explicitTargetReleaseRaw !== undefined
      ? await validateTargetReleaseDir(explicitTargetReleaseRaw)
      : undefined

    const result = await recovery.recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath,
      outputSqlitePath,
      targetSchemaVersion,
      domainName,
      ...(ingressSqlitePath !== undefined ? { ingressSqlitePath } : {}),
    })
    await restoreStorePermissions(outputSqlitePath, owner, [result.carryForwardLedgerPath])
    if (ingressSqlitePath !== undefined) {
      await restoreStorePermissions(ingressSqlitePath, ingressOwner)
    }

    const hostRollback = skipHostReconcile
      ? undefined
      : await reconcileHostRollbackState({
          installRoot,
          detectedSlug,
          explicitTargetReleaseDir: validatedTargetReleaseDir,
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

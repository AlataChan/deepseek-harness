#!/usr/bin/env node
/**
 * Idempotent Octopus Linux installer (`octopus-linux-install`).
 *
 * Runs strictly under the release bundle's own embedded Node 24 binary (no pre-installed
 * system Node, package manager, or C compiler required). Installs the versioned release tree
 * under `/opt/octopus/releases/<version>`, swaps `/opt/octopus/current` atomically, sets up
 * separate OS accounts (`dsh-im-ingress`, `dsh-im-a`, `dsh-im-admin`, `octopus-verify`,
 * `octopus-deploy`), installs systemd units and tmpfiles, reconciles existing TLS certs,
 * SQLite stores, and host administrator register without clobbering them, binds only private
 * localhost/configured admin TLS (never opens public firewall ports), and verifies live health.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import https from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  assertSafeToken,
  createCodedError,
  failWithError,
  loadAdminRegisterModule,
  readResidentTls,
  reconcileResidentRoute,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
  tenantSlugForId,
} from './release-lib.mjs'

const execFileAsync = promisify(execFile)

/**
 * Run a host command synchronously and ignore non-zero when allowed.
 * @param {string} cmd - Executable path/name.
 * @param {readonly string[]} args - Command arguments.
 * @param {boolean} allowFail - Whether non-zero exit is ignored.
 */
function runCmd(cmd, args, allowFail = false) {
  try {
    execFileSync(cmd, [...args], { stdio: 'pipe' })
  } catch (error) {
    if (!allowFail) throw error
  }
}

/**
 * Ensure a Linux group exists with a deterministic GID when absent.
 * @param {string} name - Group name.
 * @param {number} gid - Preferred GID.
 */
function ensureGroup(name, gid) {
  try {
    execFileSync('getent', ['group', name], { stdio: 'pipe' })
  } catch {
    runCmd('groupadd', ['--gid', String(gid), name])
  }
}

/**
 * Ensure a Linux user exists idempotently.
 * @param {{ name: string, uid: number, gidName: string, shell: string }} spec - User specification.
 */
function ensureUser(spec) {
  try {
    execFileSync('id', ['-u', spec.name], { stdio: 'pipe' })
  } catch {
    runCmd('useradd', [
      '--uid', String(spec.uid),
      '--gid', spec.gidName,
      '--create-home',
      '--shell', spec.shell,
      spec.name,
    ])
  }
}

/**
 * Format one systemd EnvironmentFile line safely.
 * @param {string} key - Environment variable name.
 * @param {string} value - Environment variable value.
 * @returns {string} Quoted `KEY="VALUE"` line.
 */
function envLine(key, value) {
  return `${key}=${JSON.stringify(value)}`
}

/**
 * Escape a literal string for safe single-quoted POSIX shell interpolation.
 * @param {string} value - Literal shell argument.
 * @returns {string} Single-quoted POSIX shell literal.
 */
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Write an executable POSIX shell wrapper pointing at the embedded Node 24 binary.
 * @param {string} targetPath - Destination wrapper path.
 * @param {string} targetScript - Target JS/MJS entrypoint under `/opt/octopus/current`.
 * @param {string} installRoot - Base install root (default `/opt/octopus`).
 */
async function writeNodeWrapper(targetPath, targetScript, installRoot) {
  await fs.mkdir(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp-${process.pid}`
  const body = `#!/bin/sh\nexec "${installRoot}/current/bin/node" "${targetScript}" "$@"\n`
  await fs.writeFile(tmpPath, body, { mode: 0o755 })
  await fs.chmod(tmpPath, 0o755)
  await fs.rename(tmpPath, targetPath)
}

/**
 * Write the `/opt/octopus/bin/octopus-store-recovery` wrapper so it prefers `pinnedReleaseDir`
 * (the newest installed release that wrote the wrapper) even after an operator switches
 * `/opt/octopus/current` back to an older release (such as legacy v4 without the tool or
 * pre-Phase-D v5 whose older recovery script lacks connector carry-forward awareness), falling
 * back to `/opt/octopus/current` only if `pinnedReleaseDir` has been removed.
 * @param {string} targetPath - Destination wrapper path (`/opt/octopus/bin/octopus-store-recovery`).
 * @param {string} installRoot - Base install root (default `/opt/octopus`).
 * @param {string} pinnedReleaseDir - Immutable versioned release directory containing embedded Node and `octopus-store-recovery.mjs`.
 */
async function writeRecoveryWrapper(targetPath, installRoot, pinnedReleaseDir) {
  await fs.mkdir(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp-${process.pid}`
  const curNode = shellQuote(`${installRoot}/current/bin/node`)
  const curScript = shellQuote(`${installRoot}/current/scripts/octopus-store-recovery.mjs`)
  const pinNode = shellQuote(`${pinnedReleaseDir}/bin/node`)
  const pinScript = shellQuote(`${pinnedReleaseDir}/scripts/octopus-store-recovery.mjs`)
  const body = [
    '#!/bin/sh',
    'set -eu',
    `if [ -x ${pinNode} ] && [ -f ${pinScript} ]; then`,
    `  exec ${pinNode} ${pinScript} "$@"`,
    'fi',
    `if [ -x ${curNode} ] && [ -f ${curScript} ]; then`,
    `  exec ${curNode} ${curScript} "$@"`,
    'fi',
    `printf '%s\\n' '{"ok":false,"code":"RECOVERY_RUNTIME_MISSING","message":"Neither /opt/octopus/current nor the pinned recovery release contains octopus-store-recovery.mjs"}' >&2`,
    'exit 1',
    '',
  ].join('\n')
  await fs.writeFile(tmpPath, body, { mode: 0o755 })
  await fs.chmod(tmpPath, 0o755)
  await fs.rename(tmpPath, targetPath)
}

/**
 * Atomically update a symlink (`ln -sfn` via temp symlink + rename).
 * @param {string} target - Link destination path.
 * @param {string} linkPath - Symlink path.
 */
async function atomicSymlink(target, linkPath) {
  await fs.mkdir(dirname(linkPath), { recursive: true })
  const tempLink = `${linkPath}.tmp-${process.pid}`
  await fs.rm(tempLink, { force: true })
  await fs.symlink(target, tempLink)
  await fs.rename(tempLink, linkPath)
}

/** Read TimeoutStartUSec in systemd's short human-readable time units. */
function startupAllowance(unit) {
  const raw = execFileSync('systemctl', ['show', '--property=TimeoutStartUSec', '--value', unit], { encoding: 'utf8' }).trim()
  const ceiling = 600_000
  if (raw === 'infinity') return ceiling
  const scale = { us: 0.001, 'µs': 0.001, 'μs': 0.001, ms: 1, s: 1000, min: 60_000,
    h: 3_600_000, d: 86_400_000, w: 604_800_000, month: 2_629_800_000, y: 31_557_600_000 }
  const parts = raw.split(/\s+/).map(part => /^(\d+(?:\.\d+)?)(us|µs|μs|ms|s|min|h|d|w|month|y)$/.exec(part))
  if (parts.some(match => !match)) throw createCodedError('SERVICE_TIMEOUT_INVALID', `Invalid ${unit} TimeoutStartUSec: ${raw}`)
  return Math.min(ceiling, parts.reduce((total, match) => total + Number(match[1]) * scale[match[2]], 0))
}

async function probeCapabilities(tls, remainingMs) {
  return new Promise((resolveProbe, rejectProbe) => {
    const req = https.request(new URL('/v1/admin/capabilities', tls.endpointUrl), {
      method: 'POST', minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ca: tls.caCertPem, rejectUnauthorized: true,
      checkServerIdentity: (_hostname, cert) => createHash('sha256').update(cert.raw).digest('hex') === tls.serverCertSha256
        ? undefined : new Error('Resident TLS certificate fingerprint mismatch'),
      headers: { 'content-type': 'application/json', 'content-length': 2 },
      signal: AbortSignal.timeout(remainingMs),
    }, res => {
      const chunks = []
      res.on('error', rejectProbe)
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error(`Capabilities returned HTTPS ${res.statusCode}`)
          resolveProbe(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) { rejectProbe(error) }
      })
    })
    req.on('error', rejectProbe)
    req.end('{}')
  })
}

/** Wait for a live tenant control-socket response and a pinned capabilities response from the same organization. */
async function waitForResident(unit, etcRoot, tenantId, slug, releaseDir) {
  const deadline = performance.now() + startupAllowance(unit)
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()))
  const tls = await readResidentTls(etcRoot, slug)
  const api = await loadAdminRegisterModule(releaseDir)
  let lastError = 'resident process starting'
  while (performance.now() < deadline) {
    const state = execFileSync('systemctl', ['show', '--property=ActiveState', '--property=Result',
      '--property=ExecMainStatus', unit], { encoding: 'utf8' }).trim()
    if (!/^ActiveState=(active|activating|reloading)$/m.test(state)) {
      throw createCodedError('SERVICE_START_FAILED', `${unit}: ${state.replaceAll('\n', ' ')}`)
    }
    try {
      const capabilities = await probeCapabilities(tls, remaining())
      const ipc = new api.AdminControlIpcClient(`/run/dsh-im-admin/${slug}/control.sock`, tenantId, remaining())
      const status = await ipc.firstAdminStatus()
      if (capabilities.capabilities?.tenantId !== tenantId || status.tenantId !== tenantId
        || capabilities.organizationName !== status.organizationName) throw new Error('Resident organization mismatch')
      return { ...status, ...tls }
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code)) throw error
      lastError = error.message
      await new Promise(done => setTimeout(done, Math.min(750, remaining())))
    }
  }
  throw createCodedError('SERVICE_HEALTH_FAILED', `${unit} did not become ready within its startup allowance: ${lastError}`)
}

/**
 * Optional deterministic hang used strictly by deadline-teardown qualification tests.
 * Spawns a child process in the installer's process group so teardown verifies entire PGID cleanup.
 * @param {number} seconds - Sleep duration.
 */
async function simulateInstallerHang(seconds) {
  await new Promise((resolvePromise, rejectPromise) => {
    const sleeper = spawn('/bin/sleep', [String(seconds)], { stdio: 'ignore' })
    sleeper.once('error', rejectPromise)
    sleeper.once('exit', () => { resolvePromise() })
  })
}

/**
 * Switch an existing pilot to the verified release while keeping its register, systemd settings,
 * TLS keys, profiles and databases. Hold a kernel lock through readiness or rollback.
 * @param {string} releaseDir - Directory extracted from the verified Linux archive.
 */
async function upgradeExisting(releaseDir, moveRelease) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    throw createCodedError('ADMIN_REQUIRED', 'Existing installation upgrades require Linux server administrator permission')
  }
  const lock = await fs.open('/run/lock/octopus-first-admin-upgrade.lock', 'a', 0o600)
  try {
    execFileSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'inherit', 'inherit', lock.fd] })
    await switchInstalledRelease(releaseDir, moveRelease)
  } finally {
    await lock.close()
  }
}

async function installedResidentUnit() {
  const tenantsRoot = '/etc/dsh-im/tenants'
  const dirs = (await fs.readdir(tenantsRoot, { withFileTypes: true })).filter(entry => entry.isDirectory() || entry.isSymbolicLink())
  if (dirs.length !== 1 || !dirs[0].isDirectory()) throw createCodedError('TENANT_AMBIGUOUS', 'Expected one protected tenant directory')
  const dir = join(tenantsRoot, dirs[0].name)
  const path = join(dir, 'admin-register.json')
  for (const name of ['/etc/dsh-im', tenantsRoot, dir, path]) {
    const st = await fs.lstat(name)
    if (st.uid !== 0 || (st.mode & 0o022) !== 0 || st.isSymbolicLink()) throw createCodedError('ADMIN_REGISTER_INVALID', 'Insecure tenant register')
  }
  const tenantId = JSON.parse(await fs.readFile(path, 'utf8')).tenantId
  if (tenantSlugForId(tenantId) !== dirs[0].name) throw createCodedError('TENANT_MISMATCH', 'Tenant directory and register disagree')
  const envPath = `/etc/dsh-im/tenant-${dirs[0].name}-resident.env`
  const list = execFileSync('systemctl', ['list-unit-files', '--type=service', '--no-legend', '--plain', '--no-pager', 'dsh-im-*-resident.service'], { encoding: 'utf8' })
  const units = list.split('\n').map(line => line.trim().split(/\s+/)[0])
    .filter(name => /^dsh-im-[a-z0-9_-]+-resident\.service$/.test(name))
    .filter(name => execFileSync('systemctl', ['show', '--property=EnvironmentFiles', '--value', name],
      { encoding: 'utf8' }).trim().split(/\s+/).includes(envPath))
  if (units.length !== 1) throw createCodedError('RESIDENT_UNIT_AMBIGUOUS', 'Expected one resident unit configured for the installed tenant')
  return { unit: units[0], tenantId, slug: dirs[0].name }
}

// The release always provisions the resident, while Feishu ingress is optional.
// Match only the installer-owned socket value. Custom coordinator endpoints retain their policy.
async function reconcileStandaloneRoute(unit, etcRoot, slug) {
  const dropInDir = `/etc/systemd/system/${unit}.d`
  const state = execFileSync('systemctl', ['show', '--all', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'UnitFileState', '-p', 'DropInPaths',
    'dsh-im-ingress.service'], { encoding: 'utf8' })
  return reconcileResidentRoute(dropInDir, etcRoot, slug, state)
}

/**
 * Verify that none of the existing paths in `paths` is a symbolic link before root-run I/O.
 * @param {readonly string[]} paths - Absolute filesystem paths to inspect.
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
 * Ensure the root-owned pre-upgrade backup directory for `slug` exists with strict mode `0700`.
 * Placed directly under `/var/lib/dsh-im/backups/<slug>` so tenant service accounts cannot alter backups.
 * @param {string} slug - Validated tenant slug.
 * @returns {Promise<string>} Verified root-owned backup root directory.
 */
async function ensureRootOnlyBackupRoot(slug) {
  const stateRoot = '/var/lib/dsh-im'
  const rootStat = await fs.lstat(stateRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || rootStat.uid !== 0 || (rootStat.mode & 0o022) !== 0) {
    throw createCodedError('UNSAFE_PATH', `Expected root-owned directory at '${stateRoot}'`)
  }
  const backupsParent = join(stateRoot, 'backups')
  const tenantBackups = join(backupsParent, slug)
  for (const dir of [backupsParent, tenantBackups]) {
    if (!existsSync(dir)) {
      await fs.mkdir(dir, { mode: 0o700 })
      await fs.chmod(dir, 0o700)
    }
    const st = await fs.lstat(dir)
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== 0 || (st.mode & 0o077) !== 0) {
      throw createCodedError('UNSAFE_PATH', `Backup directory '${dir}' must be root-owned with mode 0700`)
    }
  }
  return tenantBackups
}

/**
 * Capture existing regular profile files before reconciliation so failed cutover restores them verbatim.
 * @param {string} profileDir - Installed profile directory.
 * @returns {Promise<{ existed: boolean, pkg: Buffer | null, pkgMode: number, patch: Buffer | null, patchMode: number }>} Snapshot.
 */
async function readProfileSnapshot(profileDir) {
  const pkgPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  await assertNoSymlinks([profileDir, pkgPath, patchPath])
  if (!existsSync(profileDir)) {
    return { existed: false, pkg: null, pkgMode: 0o644, patch: null, patchMode: 0o600 }
  }
  const readRegular = async (filePath, defaultMode) => {
    try {
      const st = await fs.lstat(filePath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw createCodedError('UNSAFE_PATH', `Profile file '${filePath}' must be a regular file`)
      }
      return { data: await fs.readFile(filePath), mode: st.mode & 0o777 }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return { data: null, mode: defaultMode }
      }
      throw error
    }
  }
  const pkg = await readRegular(pkgPath, 0o644)
  const patch = await readRegular(patchPath, 0o600)
  return { existed: true, pkg: pkg.data, pkgMode: pkg.mode, patch: patch.data, patchMode: patch.mode }
}

/**
 * Atomically replace one regular profile file without following symlinks and set its owner/mode.
 * @param {string} profileDir - Profile directory.
 * @param {string} fileName - Basename (`package.json` or `cordis.patch.yml`).
 * @param {Buffer | string} contents - File contents.
 * @param {number} mode - POSIX mode.
 * @param {string} owner - `user:group` owner specification.
 */
async function writeProfileFileAtomic(profileDir, fileName, contents, mode, owner) {
  const destPath = join(profileDir, fileName)
  await assertNoSymlinks([profileDir, destPath])
  const tmpPath = join(profileDir, `.upgrade-${fileName}-${process.pid}-${Date.now()}`)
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
  runCmd('chown', [owner, tmpPath])
  await fs.rename(tmpPath, destPath)
}

/**
 * Restore a previously captured profile snapshot after a failed cutover.
 * @param {string} profileDir - Installed profile directory.
 * @param {{ existed: boolean, pkg: Buffer | null, pkgMode: number, patch: Buffer | null, patchMode: number }} snapshot - Prior files.
 * @param {string} owner - `user:group` owner specification.
 */
async function restoreProfileSnapshot(profileDir, snapshot, owner) {
  const pkgPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (snapshot.pkg !== null) {
    await writeProfileFileAtomic(profileDir, 'package.json', snapshot.pkg, snapshot.pkgMode, owner)
  } else {
    await fs.rm(pkgPath, { force: true })
  }
  if (snapshot.patch !== null) {
    await writeProfileFileAtomic(profileDir, 'cordis.patch.yml', snapshot.patch, snapshot.patchMode, owner)
  } else {
    await fs.rm(patchPath, { force: true })
  }
}

/**
 * Return whether a systemd unit is currently active/activating/reloading.
 * @param {string} unitName - Systemd unit name.
 * @returns {boolean} True when active.
 */
function unitIsActive(unitName) {
  try {
    const state = execFileSync('systemctl', ['show', '--property=ActiveState', '--value', unitName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return state === 'active' || state === 'activating' || state === 'reloading'
  } catch {
    return false
  }
}

/**
 * Run the shipped `octopus-store-recovery.mjs` helper using the release bundle's embedded Node binary
 * and return its parsed JSON stdout, preserving structured error codes on failure.
 * @param {string} nodeBin - Embedded Node binary (`<release>/bin/node`).
 * @param {string} scriptPath - Embedded recovery script (`<release>/scripts/octopus-store-recovery.mjs`).
 * @param {readonly string[]} args - CLI arguments for the recovery script.
 * @returns {Record<string, any>} Parsed JSON response.
 */
function runStoreRecoveryJson(nodeBin, scriptPath, args) {
  try {
    const stdout = execFileSync(nodeBin, [scriptPath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return JSON.parse(stdout)
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error
      ? String(error.stderr ?? '').trim()
      : ''
    if (stderr) {
      try {
        const parsed = JSON.parse(stderr.split('\n').at(-1) ?? '')
        if (parsed && typeof parsed.code === 'string' && typeof parsed.message === 'string') {
          throw createCodedError(parsed.code, parsed.message)
        }
      } catch (inner) {
        if (inner && typeof inner === 'object' && 'code' in inner && typeof inner.code === 'string' && inner.code !== 'ERR_INVALID_ARG_TYPE' && !(inner instanceof SyntaxError)) {
          throw inner
        }
      }
    }
    throw error
  }
}

async function switchInstalledRelease(releaseDir, moveRelease) {
  const installRoot = '/opt/octopus'
  const { unit, tenantId, slug } = await installedResidentUnit()
  const releases = join(installRoot, 'releases')
  const current = join(installRoot, 'current')
  const previous = await fs.realpath(current)
  if (dirname(previous) !== releases) throw createCodedError('INSTALL_LAYOUT_INVALID', 'Unrecognized existing release directory')
  const meta = JSON.parse(await fs.readFile(join(releaseDir, 'release-meta.json'), 'utf8'))
  const tag = meta.buildId
  if (typeof tag !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(tag)) throw createCodedError('INVALID_RELEASE', 'Invalid release build identifier')
  const stage = await fs.mkdtemp(join(releases, `upgrade-${tag}-`))
  const helper = join(installRoot, 'bin/octopus-first-admin')
  const recoveryHelper = join(installRoot, 'bin/octopus-store-recovery')
  const hadHelper = existsSync(helper)
  const hadRecoveryHelper = existsSync(recoveryHelper)
  const previousRecoveryHelper = hadRecoveryHelper ? await fs.readFile(recoveryHelper) : null
  let recoveryHelperUpdated = false
  const tenantUser = `dsh-im-${slug}`
  const tenantOwner = `${tenantUser}:${tenantUser}`
  const tenantBase = `/var/lib/dsh-im/${slug}`
  const tenantProfileDir = join(tenantBase, 'home/profiles/tenant-a-resident')
  const residentSqlite = join(tenantBase, 'state/tenant-runtime.sqlite')
  const ingressSqlite = existsSync('/var/lib/dsh-im/ingress/ingress.sqlite')
    ? '/var/lib/dsh-im/ingress/ingress.sqlite'
    : '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'
  const ingressEnvPath = '/etc/dsh-im/ingress.env'
  const ingressProfileDir = '/var/lib/dsh-im/ingress/home/profiles/im-ingress'
  const hasIngressEnv = existsSync(ingressEnvPath)
  const wasIngressActive = hasIngressEnv && unitIsActive('dsh-im-ingress.service')
  let previousResidentProfile = null
  let residentProfileUpdated = false
  let previousIngressProfile = null
  let ingressProfileUpdated = false
  let servicesStopped = false
  let sqliteBackupDir = null
  let sqlitePreviousVersion = null
  let sqliteNewVersion = null
  let sqliteVersionChanged = false
  let schedulePreviousVersion = null
  let scheduleNewVersion = null
  let scheduleVersionChanged = false
  let ingressBackupDir = null
  let ingressPreviousVersion = null
  let ingressNewVersion = null
  let ingressVersionChanged = false
  let sqliteUpgrade = null
  let ingressUpgrade = null
  let switched = false
  let preserveStageForOperatorRecovery = false
  let restoreRouteConfig
  const stageNode = join(stage, 'bin/node')
  const stageRecoveryScript = join(stage, 'scripts/octopus-store-recovery.mjs')
  try {
    if (moveRelease) {
      try {
        await fs.rename(releaseDir, stage)
      } catch (error) {
        if (error.code !== 'EXDEV') throw error
        await fs.cp(releaseDir, stage, { recursive: true, verbatimSymlinks: true })
      }
    } else {
      await fs.cp(releaseDir, stage, { recursive: true, verbatimSymlinks: true })
    }
    runCmd('chmod', ['-R', 'a+rX', stage])
    await fs.chmod(stage, 0o755)
    await fs.chmod(stageNode, 0o755)
    if (existsSync(join(stage, 'kb-runtime/usr/bin/python3.11'))) {
      await fs.chmod(join(stage, 'kb-runtime/usr/bin/python3.11'), 0o755)
    }
    await fs.access(stageNode, fsConstants.X_OK)
    await fs.access(join(stage, 'scripts/octopus-first-admin.mjs'))
    await fs.access(stageRecoveryScript)

    await assertNoSymlinks([
      tenantBase,
      join(tenantBase, 'home'),
      join(tenantBase, 'home/profiles'),
      tenantProfileDir,
      join(tenantProfileDir, 'package.json'),
      join(tenantProfileDir, 'cordis.patch.yml'),
      join(tenantBase, 'state'),
      residentSqlite,
    ])
    if (hasIngressEnv) {
      await assertNoSymlinks([
        '/var/lib/dsh-im/ingress',
        '/var/lib/dsh-im/ingress/home',
        '/var/lib/dsh-im/ingress/home/profiles',
        ingressProfileDir,
        join(ingressProfileDir, 'package.json'),
        join(ingressProfileDir, 'cordis.patch.yml'),
      ])
    }

    // Stop active services before taking the verified pre-upgrade backup and stamping SQLite.
    if (wasIngressActive) {
      runCmd('systemctl', ['stop', 'dsh-im-ingress.service'], true)
    }
    runCmd('systemctl', ['stop', unit])
    servicesStopped = true

    // Take a root-owned SHA-256 verified pre-upgrade backup and advance schema version using embedded Node.
    if (existsSync(residentSqlite)) {
      const backupRoot = await ensureRootOnlyBackupRoot(slug)
      sqliteBackupDir = join(backupRoot, `pre-upgrade-${tag}-${Date.now()}`)
      sqliteUpgrade = runStoreRecoveryJson(stageNode, stageRecoveryScript, [
        'upgrade',
        '--sqlite', residentSqlite,
        '--backup-dir', sqliteBackupDir,
        '--expected-tenant-id', tenantId,
        '--owner', tenantOwner,
        '--require-stopped-unit', unit,
        '--release-dir', stage,
      ])
      if (!sqliteUpgrade.skipped) {
        sqlitePreviousVersion = sqliteUpgrade.previousSchemaVersion
        sqliteNewVersion = sqliteUpgrade.newSchemaVersion
        sqliteVersionChanged = typeof sqliteUpgrade.previousSchemaVersion === 'number'
          && typeof sqliteUpgrade.newSchemaVersion === 'number'
          && sqliteUpgrade.previousSchemaVersion < sqliteUpgrade.newSchemaVersion
        if (typeof sqliteUpgrade.schedulePreviousSchemaVersion === 'number') {
          schedulePreviousVersion = sqliteUpgrade.schedulePreviousSchemaVersion
        }
        if (typeof sqliteUpgrade.scheduleNewSchemaVersion === 'number') {
          scheduleNewVersion = sqliteUpgrade.scheduleNewSchemaVersion
        }
        scheduleVersionChanged = sqliteUpgrade.scheduleVersionChanged === true
      }
    }

    if (existsSync(ingressSqlite)) {
      const backupRoot = await ensureRootOnlyBackupRoot(slug)
      ingressBackupDir = join(backupRoot, `pre-upgrade-ingress-${tag}-${Date.now()}`)
      ingressUpgrade = runStoreRecoveryJson(stageNode, stageRecoveryScript, [
        'upgrade',
        '--domain', 'im_ingress_deployment_routes',
        '--sqlite', ingressSqlite,
        '--backup-dir', ingressBackupDir,
        '--owner', 'dsh-im-ingress:dsh-im-ingress',
        '--require-stopped-unit', 'dsh-im-ingress.service',
        '--release-dir', stage,
      ])
      if (!ingressUpgrade.skipped) {
        ingressPreviousVersion = ingressUpgrade.previousSchemaVersion
        ingressNewVersion = ingressUpgrade.newSchemaVersion
        ingressVersionChanged = typeof ingressUpgrade.previousSchemaVersion === 'number'
          && typeof ingressUpgrade.newSchemaVersion === 'number'
          && ingressUpgrade.previousSchemaVersion < ingressUpgrade.newSchemaVersion
      }
    }

    // Reconcile the installed resident profile with the new release and snapshot for cutover rollback.
    previousResidentProfile = await readProfileSnapshot(tenantProfileDir)
    if (!previousResidentProfile.existed) {
      await fs.mkdir(tenantProfileDir, { recursive: true, mode: 0o700 })
      runCmd('chown', [tenantOwner, tenantProfileDir])
    }
    const residentProfileSrc = join(stage, 'examples/profiles/tenant-a-resident')
    const newResidentPkg = await fs.readFile(join(residentProfileSrc, 'package.json'))
    const newResidentPatch = (await fs.readFile(join(residentProfileSrc, 'cordis.patch.yml'), 'utf8'))
      .replaceAll('/var/lib/dsh-im/a', tenantBase)
    await writeProfileFileAtomic(tenantProfileDir, 'package.json', newResidentPkg, 0o644, tenantOwner)
    await writeProfileFileAtomic(tenantProfileDir, 'cordis.patch.yml', newResidentPatch, 0o600, tenantOwner)
    residentProfileUpdated = true

    if (hasIngressEnv && existsSync(ingressProfileDir)) {
      previousIngressProfile = await readProfileSnapshot(ingressProfileDir)
      const ingressProfileSrc = join(stage, 'examples/profiles/ingress')
      const newIngressPkg = await fs.readFile(join(ingressProfileSrc, 'package.json'))
      const newIngressPatch = (await fs.readFile(join(ingressProfileSrc, 'cordis.patch.yml'), 'utf8'))
        .replaceAll('/var/lib/dsh-im/ingress', '/var/lib/dsh-im/ingress')
      await writeProfileFileAtomic(ingressProfileDir, 'package.json', newIngressPkg, 0o644, 'dsh-im-ingress:dsh-im-ingress')
      await writeProfileFileAtomic(ingressProfileDir, 'cordis.patch.yml', newIngressPatch, 0o600, 'dsh-im-ingress:dsh-im-ingress')
      ingressProfileUpdated = true
    }

    await atomicSymlink(stage, current)
    switched = true
    if (!hadHelper) await writeNodeWrapper(helper, join(current, 'scripts/octopus-first-admin.mjs'), installRoot)
    await writeRecoveryWrapper(recoveryHelper, installRoot, stage)
    recoveryHelperUpdated = true
    restoreRouteConfig = await reconcileStandaloneRoute(unit, '/etc/dsh-im', slug)
    if (restoreRouteConfig) runCmd('systemctl', ['daemon-reload'])
    runCmd('systemctl', ['restart', unit])
    if (hasIngressEnv) {
      runCmd('systemctl', ['restart', 'dsh-im-ingress.service'])
    }
    const status = await waitForResident(unit, '/etc/dsh-im', tenantId, slug, stage)
    process.stdout.write(JSON.stringify({
      ok: true,
      upgraded: true,
      ...status,
      ...(sqliteUpgrade ? { sqliteUpgrade } : {}),
      ...(ingressUpgrade ? { ingressUpgrade } : {}),
    }) + '\n')
  } catch (error) {
    try {
      if (hasIngressEnv || wasIngressActive) {
        runCmd('systemctl', ['stop', 'dsh-im-ingress.service'], true)
      }
      runCmd('systemctl', ['stop', unit], true)
      if (restoreRouteConfig) {
        await restoreRouteConfig().catch(() => { /* best effort rollback */ })
        runCmd('systemctl', ['daemon-reload'], true)
      }
      if (residentProfileUpdated && previousResidentProfile !== null) {
        await restoreProfileSnapshot(tenantProfileDir, previousResidentProfile, tenantOwner)
          .catch(() => { /* best effort rollback */ })
      }
      if (ingressProfileUpdated && previousIngressProfile !== null) {
        await restoreProfileSnapshot(ingressProfileDir, previousIngressProfile, 'dsh-im-ingress:dsh-im-ingress')
          .catch(() => { /* best effort rollback */ })
      }
      const irreversibleSchemaMigration = (sqliteVersionChanged
        && typeof sqliteNewVersion === 'number'
        && sqliteNewVersion >= 6)
        || (scheduleVersionChanged
          && typeof scheduleNewVersion === 'number'
          && scheduleNewVersion >= 2)
        || (ingressVersionChanged
          && typeof ingressNewVersion === 'number'
          && ingressNewVersion >= 3)

      if (irreversibleSchemaMigration) {
        // Plan requirement: once an irreversible v6+ deployment, v2+ schedule, or v3+ ingress
        // schema migration has stamped the store, NEVER unilaterally roll back the store or restart
        // an older binary. Fail closed with services stopped, preserve the upgraded store, verified
        // backups, and recovery tool, and require explicit operator-confirmed recovery.
        preserveStageForOperatorRecovery = true
        if (switched) {
          await atomicSymlink(previous, current)
          if (!hadHelper) await fs.rm(helper, { force: true })
        }
        await writeRecoveryWrapper(recoveryHelper, installRoot, stage).catch(() => { /* best effort */ })
        const recoveryCommand = [
          recoveryHelper,
          'recover-rollback',
          '--backup-dir', sqliteBackupDir ?? '',
          '--newer-sqlite', residentSqlite,
          '--output-sqlite', residentSqlite,
          '--target-schema-version', String(sqlitePreviousVersion ?? 6),
          ...(schedulePreviousVersion !== null ? ['--target-schedule-schema-version', String(schedulePreviousVersion)] : []),
          ...(ingressPreviousVersion !== null ? ['--target-ingress-schema-version', String(ingressPreviousVersion)] : []),
          '--target-release-dir', previous,
          '--expected-tenant-id', tenantId,
          '--owner', tenantOwner,
          '--require-stopped-unit', unit,
          ...(existsSync(ingressSqlite)
            ? ['--ingress-sqlite', ingressSqlite, '--ingress-owner', 'dsh-im-ingress:dsh-im-ingress']
            : []),
        ].join(' ')
        const recoveryMeta = {
          code: 'UPGRADE_FAILED_OPERATOR_RECOVERY_REQUIRED',
          serviceStopped: true,
          unit,
          schemaMigratedFrom: sqlitePreviousVersion,
          schemaMigratedTo: sqliteNewVersion,
          scheduleMigratedFrom: schedulePreviousVersion,
          scheduleMigratedTo: scheduleNewVersion,
          ingressMigratedFrom: ingressPreviousVersion,
          ingressMigratedTo: ingressNewVersion,
          backupDir: sqliteBackupDir,
          ingressBackupDir,
          newerSqlite: residentSqlite,
          recoveryTool: recoveryHelper,
          preservedStageDir: stage,
          previousReleaseDir: previous,
          recoveryCommand,
          failure: error instanceof Error ? error.message : String(error),
          recordedAt: new Date().toISOString(),
        }
        if (sqliteBackupDir !== null && existsSync(sqliteBackupDir)) {
          await fs.writeFile(
            join(sqliteBackupDir, 'failed-upgrade-recovery.json'),
            `${JSON.stringify(recoveryMeta, null, 2)}\n`,
            { mode: 0o600 },
          ).catch(() => { /* best effort */ })
        }
        process.stderr.write(`${JSON.stringify(recoveryMeta)}\n`)
      } else {
        if (sqliteVersionChanged && sqliteBackupDir !== null && sqlitePreviousVersion !== null && existsSync(stageNode) && existsSync(stageRecoveryScript)) {
          try {
            const rollbackArgs = [
              'recover-rollback',
              '--backup-dir', sqliteBackupDir,
              '--newer-sqlite', residentSqlite,
              '--output-sqlite', residentSqlite,
              '--target-schema-version', String(sqlitePreviousVersion),
              '--expected-tenant-id', tenantId,
              '--owner', tenantOwner,
              '--require-stopped-unit', unit,
              '--release-dir', stage,
              '--skip-host-reconcile',
            ]
            if (existsSync(ingressSqlite)) {
              rollbackArgs.push('--ingress-sqlite', ingressSqlite, '--ingress-owner', 'dsh-im-ingress:dsh-im-ingress')
            }
            runStoreRecoveryJson(stageNode, stageRecoveryScript, rollbackArgs)
          } catch {
            // Leave verified backup intact on disk for explicit operator recovery if rollback restore fails.
          }
        }
        if (switched) {
          await atomicSymlink(previous, current)
          if (!hadHelper) await fs.rm(helper, { force: true })
        }
        if (recoveryHelperUpdated) {
          if (previousRecoveryHelper !== null) {
            const tmpRestore = `${recoveryHelper}.restore-${process.pid}`
            await fs.writeFile(tmpRestore, previousRecoveryHelper, { mode: 0o755 })
            await fs.chmod(tmpRestore, 0o755)
            await fs.rename(tmpRestore, recoveryHelper)
          } else {
            await fs.rm(recoveryHelper, { force: true })
          }
        }
        if (servicesStopped || switched) {
          runCmd('systemctl', ['restart', unit], true)
          if (hasIngressEnv || wasIngressActive) {
            runCmd('systemctl', ['restart', 'dsh-im-ingress.service'], true)
          }
          try {
            await waitForResident(unit, '/etc/dsh-im', tenantId, slug, previous)
          } catch {
            // Preserve the original cutover failure if the previous release also cannot reach readiness.
          }
        }
      }
    } finally {
      if (!preserveStageForOperatorRecovery) {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => { /* ignore */ })
      }
    }
    throw error
  }
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2))
  const releaseDir = resolve(requireStringFlag(flags, 'release-dir'))
  if (flags['upgrade-existing'] === true) return upgradeExisting(releaseDir, flags['move-release-dir'] === true)
  const tenantId = assertSafeToken(optionalStringFlag(flags, 'tenant-id') ?? 'tenant-a', 'tenant-id')
  const tenantSlug = optionalStringFlag(flags, 'tenant-slug') ?? tenantSlugForId(tenantId)
  const organizationName = requireStringFlag(flags, 'org-name')
  const firstAdminMemberId = assertSafeToken(requireStringFlag(flags, 'first-admin-member'), 'first-admin-member')
  const firstAdminDisplayName = optionalStringFlag(flags, 'first-admin-display-name') ?? firstAdminMemberId
  const firstAdminPrincipal = assertSafeToken(
    optionalStringFlag(flags, 'first-admin-principal') ?? `${firstAdminMemberId}@host`,
    'first-admin-principal',
  )
  const authorizedProjects = (optionalStringFlag(flags, 'authorized-projects') ?? 'proj-default')
    .split(',').map(v => v.trim()).filter(Boolean)
  const credentialRefs = (optionalStringFlag(flags, 'credential-refs') ?? 'cred-default')
    .split(',').map(v => v.trim()).filter(Boolean)
  const adminTlsHost = optionalStringFlag(flags, 'admin-tls-host') ?? '127.0.0.1'
  const adminTlsPort = Number(optionalStringFlag(flags, 'admin-tls-port') ?? '8444')
  const publicEndpointUrl = optionalStringFlag(flags, 'public-endpoint-url') ?? `https://${adminTlsHost}:${adminTlsPort}`
  const installRoot = resolve(optionalStringFlag(flags, 'install-root') ?? '/opt/octopus')
  const stateRoot = resolve(optionalStringFlag(flags, 'state-root') ?? '/var/lib/dsh-im')
  const etcRoot = resolve(optionalStringFlag(flags, 'etc-root') ?? '/etc/dsh-im')
  const dshBinPath = resolve(optionalStringFlag(flags, 'dsh-bin-path') ?? '/usr/local/bin/dsh')
  const hostActor = optionalStringFlag(flags, 'actor') ?? 'octopus-ssh-deploy'
  const simulateHangSeconds = optionalStringFlag(flags, 'simulate-hang-seconds')
    ? Number(optionalStringFlag(flags, 'simulate-hang-seconds'))
    : 0
  const skipSystemd = flags['skip-systemd'] === true

  if (Number.isFinite(simulateHangSeconds) && simulateHangSeconds > 0) {
    await simulateInstallerHang(simulateHangSeconds)
  }

  const releaseMetaRaw = await fs.readFile(join(releaseDir, 'release-meta.json'), 'utf8')
  const releaseMeta = JSON.parse(releaseMetaRaw)
  const releaseVersion = typeof releaseMeta.version === 'string' ? releaseMeta.version : '0.0.0'
  const releaseTag = `${releaseVersion}-${String(releaseMeta.buildId ?? Date.now())}`

  // 1. Install immutable versioned release tree + atomic `current` symlink + wrappers.
  const targetReleaseDir = join(installRoot, 'releases', releaseTag)
  await fs.mkdir(join(installRoot, 'releases'), { recursive: true, mode: 0o755 })
  if (resolve(releaseDir) !== resolve(targetReleaseDir) && !existsSync(targetReleaseDir)) {
    if (flags['move-release-dir'] === true) {
      try {
        await fs.rename(releaseDir, targetReleaseDir)
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EXDEV') {
          await fs.cp(releaseDir, targetReleaseDir, { recursive: true })
        } else {
          throw err
        }
      }
    } else {
      await fs.cp(releaseDir, targetReleaseDir, { recursive: true })
    }
  }
  runCmd('chmod', ['-R', 'a+rX', targetReleaseDir])
  await fs.chmod(join(targetReleaseDir, 'bin/node'), 0o755)
  if (existsSync(join(targetReleaseDir, 'kb-runtime/usr/bin/python3.11'))) {
    await fs.chmod(join(targetReleaseDir, 'kb-runtime/usr/bin/python3.11'), 0o755)
  }
  await atomicSymlink(targetReleaseDir, join(installRoot, 'current'))

  await writeNodeWrapper(
    dshBinPath,
    `${installRoot}/current/node_modules/@deepseek-ai/dsh/lib/bin.js`,
    installRoot,
  )
  await writeNodeWrapper(
    join(installRoot, 'bin/octopus-admin-grant'),
    `${installRoot}/current/scripts/octopus-admin-grant.mjs`,
    installRoot,
  )
  await writeNodeWrapper(
    join(installRoot, 'bin/octopus-ssh-admin-verify'),
    `${installRoot}/current/scripts/octopus-ssh-admin-verify.mjs`,
    installRoot,
  )
  await writeNodeWrapper(
    join(installRoot, 'bin/octopus-ssh-deploy'),
    `${installRoot}/current/scripts/octopus-ssh-deploy.mjs`,
    installRoot,
  )

  await writeNodeWrapper(
    join(installRoot, 'bin/octopus-first-admin'),
    `${installRoot}/current/scripts/octopus-first-admin.mjs`,
    installRoot,
  )
  await writeRecoveryWrapper(
    join(installRoot, 'bin/octopus-store-recovery'),
    installRoot,
    targetReleaseDir,
  )

  // 2. Ensure dedicated Linux service accounts & admin control group exist idempotently.
  const tenantUser = `dsh-im-${tenantSlug}`
  if (!skipSystemd) {
    ensureGroup('dsh-im-ingress', 22001)
    ensureUser({ name: 'dsh-im-ingress', uid: 22001, gidName: 'dsh-im-ingress', shell: '/usr/sbin/nologin' })
    ensureGroup('dsh-im-a', 22002)
    ensureUser({ name: 'dsh-im-a', uid: 22002, gidName: 'dsh-im-a', shell: '/usr/sbin/nologin' })
    ensureGroup('dsh-im-b', 22003)
    ensureUser({ name: 'dsh-im-b', uid: 22003, gidName: 'dsh-im-b', shell: '/usr/sbin/nologin' })
    ensureGroup('dsh-im-admin', 22010)
    ensureUser({ name: 'octopus-verify', uid: 22011, gidName: 'dsh-im-admin', shell: '/bin/sh' })
    ensureUser({ name: 'octopus-deploy', uid: 22012, gidName: 'dsh-im-admin', shell: '/bin/sh' })
    runCmd('usermod', ['-aG', 'dsh-im-admin', tenantUser], true)
  }

  // 3. Install tmpfiles and create runtime/state directories.
  const tmpfilesSrc = join(targetReleaseDir, 'examples/tmpfiles.d/dsh-im.conf')
  const tmpfilesText = (await fs.readFile(tmpfilesSrc, 'utf8')).replaceAll('/var/lib/dsh-im', stateRoot)
  if (!skipSystemd) {
    await fs.writeFile('/etc/tmpfiles.d/dsh-im.conf', tmpfilesText, { mode: 0o644 })
    const adminTmpfiles = [
      '# Octopus per-tenant host administrator control directories',
      'd /run/dsh-im-admin 0711 root root -',
      `d /run/dsh-im-admin/${tenantSlug} 2750 ${tenantUser} dsh-im-admin -`,
    ].join('\n') + '\n'
    await fs.writeFile('/etc/tmpfiles.d/dsh-im-admin.conf', adminTmpfiles, { mode: 0o644 })
    runCmd('systemd-tmpfiles', ['--create', '/etc/tmpfiles.d/dsh-im.conf', '/etc/tmpfiles.d/dsh-im-admin.conf'])
    runCmd('chown', [`${tenantUser}:dsh-im-admin`, `/run/dsh-im-admin/${tenantSlug}`])
    runCmd('chmod', ['2750', `/run/dsh-im-admin/${tenantSlug}`])
  }

  // 4. Install tenant & ingress profiles without overwriting user data or SQLite state.
  const tenantBase = join(stateRoot, tenantSlug)
  const ingressBase = join(stateRoot, 'ingress')
  const tenantProfileDst = join(tenantBase, 'home/profiles/tenant-a-resident')
  const ingressProfileDst = join(ingressBase, 'home/profiles/im-ingress')
  await fs.mkdir(tenantProfileDst, { recursive: true, mode: 0o700 })
  await fs.mkdir(ingressProfileDst, { recursive: true, mode: 0o700 })
  await fs.mkdir(join(ingressBase, 'tmp'), { recursive: true, mode: 0o700 })
  await fs.mkdir(join(tenantBase, 'state'), { recursive: true, mode: 0o700 })
  await fs.mkdir(join(tenantBase, 'workspace'), { recursive: true, mode: 0o700 })
  await fs.mkdir(join(tenantBase, 'sessions'), { recursive: true, mode: 0o700 })
  await fs.mkdir(join(tenantBase, 'tmp'), { recursive: true, mode: 0o700 })

  const residentProfileSrc = join(targetReleaseDir, 'examples/profiles/tenant-a-resident')
  await fs.copyFile(join(residentProfileSrc, 'package.json'), join(tenantProfileDst, 'package.json'))
  const residentPatch = (await fs.readFile(join(residentProfileSrc, 'cordis.patch.yml'), 'utf8'))
    .replaceAll('/var/lib/dsh-im/a', tenantBase)
  await fs.writeFile(join(tenantProfileDst, 'cordis.patch.yml'), residentPatch, { mode: 0o600 })

  const ingressProfileSrc = join(targetReleaseDir, 'examples/profiles/ingress')
  await fs.copyFile(join(ingressProfileSrc, 'package.json'), join(ingressProfileDst, 'package.json'))
  const ingressPatch = (await fs.readFile(join(ingressProfileSrc, 'cordis.patch.yml'), 'utf8'))
    .replaceAll('/var/lib/dsh-im/ingress', ingressBase)
  await fs.writeFile(join(ingressProfileDst, 'cordis.patch.yml'), ingressPatch, { mode: 0o600 })

  // 5. Reconcile TLS certificate (never overwrite existing certificate/key on retry).
  const certPath = join(tenantBase, 'state/admin-cert.pem')
  const keyPath = join(tenantBase, 'state/admin-key.pem')
  let reconciledExistingState = false
  if (existsSync(certPath) && existsSync(keyPath)) {
    reconciledExistingState = true
  } else {
    const sanEntries = ['IP:127.0.0.1', 'DNS:localhost']
    if (adminTlsHost !== '127.0.0.1' && adminTlsHost !== '0.0.0.0' && adminTlsHost !== 'localhost') {
      sanEntries.push(/^\d+\.\d+\.\d+\.\d+$/.test(adminTlsHost) ? `IP:${adminTlsHost}` : `DNS:${adminTlsHost}`)
    }
    await execFileAsync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '365', '-nodes',
      '-subj', `/CN=${adminTlsHost === '0.0.0.0' ? '127.0.0.1' : adminTlsHost}`,
      '-addext', `subjectAltName=${sanEntries.join(',')}`,
    ])
    await fs.chmod(certPath, 0o644)
    await fs.chmod(keyPath, 0o600)
  }
  const caCertPem = await fs.readFile(certPath, 'utf8')
  const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex')

  // 6. Reconcile host-owned per-tenant administrator register (never clobber existing register on retry).
  const tenantsRootDir = join(etcRoot, 'tenants')
  const tenantEtcDir = join(tenantsRootDir, tenantSlug)
  const registerPath = join(tenantEtcDir, 'admin-register.json')
  await fs.mkdir(etcRoot, { recursive: true, mode: 0o755 })
  await fs.chmod(etcRoot, 0o755)
  await fs.mkdir(tenantsRootDir, { recursive: true, mode: 0o755 })
  await fs.chmod(tenantsRootDir, 0o755)
  await fs.mkdir(tenantEtcDir, { recursive: true, mode: 0o750 })
  const imFeishu = await loadAdminRegisterModule(targetReleaseDir)
  let registerGeneration = 1
  if (existsSync(registerPath)) {
    const existingReg = await imFeishu.readTenantAdminRegister(registerPath, tenantId)
    registerGeneration = existingReg.registerGeneration
    reconciledExistingState = true
  } else {
    const createdReg = await imFeishu.initAdminRegister({
      registerPath,
      tenantId,
      organizationName,
      firstAdminBootstrapPolicy: optionalStringFlag(flags, 'first-admin-bootstrap-policy') ?? 'server_admin',
      firstAdmin: {
        memberId: firstAdminMemberId,
        displayName: firstAdminDisplayName,
        sshPrincipal: firstAdminPrincipal,
        authorizedProjects,
      },
      hostActor,
      mode: 0o640,
    })
    registerGeneration = createdReg.registerGeneration
  }
  if (!skipSystemd) {
    runCmd('chown', ['root:dsh-im-admin', tenantEtcDir])
    runCmd('chmod', ['0750', tenantEtcDir])
    runCmd('chown', ['root:dsh-im-admin', registerPath])
    runCmd('chmod', ['0640', registerPath])
    runCmd('chown', ['-R', `${tenantUser}:${tenantUser}`, tenantBase])
    runCmd('chown', ['-R', 'dsh-im-ingress:dsh-im-ingress', ingressBase])
  }

  // 7. Write tenant environment file and install systemd units + drop-in.
  const controlSocketPath = `/run/dsh-im-admin/${tenantSlug}/control.sock`
  const routeSocketPath = `/run/dsh-im-routes/${tenantSlug}/route.sock`
  const tenantEnvPath = join(etcRoot, `tenant-${tenantSlug}-resident.env`)
  const extraPatchPath = join(etcRoot, `tenant-${tenantSlug}-resident.patch.yml`)
  const envLines = [
    envLine('DSH_IM_ADMIN_TLS_HOST', adminTlsHost),
    envLine('DSH_IM_ADMIN_TLS_PORT', String(adminTlsPort)),
    envLine('DSH_IM_ADMIN_TLS_CERT', certPath),
    envLine('DSH_IM_ADMIN_TLS_KEY', keyPath),
    envLine('DSH_IM_ADMIN_REGISTER_PATH', registerPath),
    envLine('DSH_IM_ENFORCE_REGISTER_PERMISSIONS', '1'),
    envLine('DSH_IM_ADMIN_CONTROL_SOCKET', controlSocketPath),
    envLine('DSH_IM_ORGANIZATION_NAME', organizationName),
    envLine('DSH_IM_ADMIN_PROJECTS', authorizedProjects.join(',')),
    envLine('DSH_IM_ADMIN_CREDENTIAL_REFS', credentialRefs.join(',')),
    envLine('DSH_IM_ROUTE_IPC_SOCKET', routeSocketPath),
  ]
  if (optionalStringFlag(flags, 'admin-session-ttl-ms')) {
    envLines.push(envLine('DSH_IM_ADMIN_SESSION_TTL_MS', requireStringFlag(flags, 'admin-session-ttl-ms')))
  }
  if (optionalStringFlag(flags, 'ssh-challenge-ttl-ms')) {
    envLines.push(envLine('DSH_IM_SSH_CHALLENGE_TTL_MS', requireStringFlag(flags, 'ssh-challenge-ttl-ms')))
  }
  if (optionalStringFlag(flags, 'notification-poll-ms')) {
    envLines.push(envLine('DSH_IM_NOTIFICATION_POLL_MS', requireStringFlag(flags, 'notification-poll-ms')))
  }
  await fs.mkdir(etcRoot, { recursive: true, mode: 0o755 })
  await fs.writeFile(tenantEnvPath, `${envLines.join('\n')}\n`, { mode: 0o600 })

  let serviceActive = false
  let controlSocketReady = false
  if (!skipSystemd) {
    const unitSrc = join(targetReleaseDir, 'examples/systemd/system')
    await fs.copyFile(
      join(unitSrc, 'dsh-im-a-resident.socket'),
      '/etc/systemd/system/dsh-im-a-resident.socket',
    )
    const residentUnit = (await fs.readFile(join(unitSrc, 'dsh-im-a-resident.service'), 'utf8'))
      .replaceAll('/var/lib/dsh-im/a', tenantBase)
      .replaceAll('/usr/local/bin/dsh', dshBinPath)
    await fs.writeFile('/etc/systemd/system/dsh-im-a-resident.service', residentUnit, { mode: 0o644 })

    const ingressUnit = (await fs.readFile(join(unitSrc, 'dsh-im-ingress.service'), 'utf8'))
      .replaceAll('/var/lib/dsh-im/ingress', ingressBase)
      .replaceAll('/usr/local/bin/dsh', dshBinPath)
    await fs.writeFile('/etc/systemd/system/dsh-im-ingress.service', ingressUnit, { mode: 0o644 })

    const dropInDir = '/etc/systemd/system/dsh-im-a-resident.service.d'
    await fs.mkdir(dropInDir, { recursive: true, mode: 0o755 })
    const dropInLines = ['[Service]', 'SupplementaryGroups=dsh-im-admin']
    if (existsSync(extraPatchPath)) {
      dropInLines.push('ExecStart=')
      dropInLines.push(`ExecStart=${dshBinPath} --profile tenant-a-resident --patch ${extraPatchPath}`)
    }
    await fs.writeFile(join(dropInDir, '10-octopus.conf'), `${dropInLines.join('\n')}\n`, { mode: 0o644 })

    const ingressExtraPatch = join(etcRoot, 'ingress.patch.yml')
    if (existsSync(ingressExtraPatch)) {
      const ingressDropInDir = '/etc/systemd/system/dsh-im-ingress.service.d'
      await fs.mkdir(ingressDropInDir, { recursive: true, mode: 0o755 })
      const ingressDropIn = [
        '[Service]',
        'ExecStart=',
        `ExecStart=${dshBinPath} --profile im-ingress --patch ${ingressExtraPatch}`,
      ].join('\n') + '\n'
      await fs.writeFile(join(ingressDropInDir, '10-octopus.conf'), ingressDropIn, { mode: 0o644 })
    }

    runCmd('systemctl', ['daemon-reload'])
    if (await reconcileStandaloneRoute('dsh-im-a-resident.service', etcRoot, tenantSlug)) runCmd('systemctl', ['daemon-reload'])
    runCmd('systemctl', ['enable', '--now', 'dsh-im-a-resident.socket'])
    runCmd('systemctl', ['enable', 'dsh-im-a-resident.service'])
    runCmd('systemctl', ['restart', 'dsh-im-a-resident.service'])
    if (existsSync(join(etcRoot, 'ingress.env'))) {
      runCmd('systemctl', ['enable', 'dsh-im-ingress.service'])
      runCmd('systemctl', ['restart', 'dsh-im-ingress.service'])
    }

    await waitForResident('dsh-im-a-resident.service', etcRoot, tenantId, tenantSlug, targetReleaseDir)
    serviceActive = true
    controlSocketReady = true
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    tenantId,
    organizationName,
    firstAdminMemberId,
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    releaseVersion,
    registerGeneration,
    reconciledExistingState,
    serviceActive,
    controlSocketReady,
  })}\n`)
}

main().catch((error) => {
  failWithError(error, 1)
})

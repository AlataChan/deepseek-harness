#!/usr/bin/env node
/**
 * Explicit host-administrator SQLite backup, v4-to-v5 schema stamping, and fail-closed
 * binary-rollback recovery CLI (`octopus-store-recovery`).
 *
 * Wraps `@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js` under the release
 * bundle's embedded Node 24 binary so upgrades and binary rollbacks share one verified
 * code path, enforce non-symlink file checks, verify stopped systemd units when requested,
 * and restore tenant-owned SQLite permissions (`0600`) after root-run maintenance.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { resolve } from 'node:path'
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
    assertUnitStoppedIfRequested(requireStoppedUnit)
    const result = await recovery.recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath,
      outputSqlitePath,
      targetSchemaVersion,
      domainName,
    })
    await restoreStorePermissions(outputSqlitePath, owner, [result.carryForwardLedgerPath])
    process.stdout.write(`${JSON.stringify({ ok: true, action, ...result })}\n`)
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

/**
 * Fail-closed clean-destination drained-cutover preflight and consistent SQLite handoff
 * for rolling back from the M1 single-daemon topology to a pristine M0 ingress destination.
 *
 * Supported scope: clean-destination rollback only. Existing stateful M0 destinations
 * (any pre-existing `ingress.sqlite`, `-wal`, or `-shm` file) are refused without
 * modifying or deleting any destination file or sidecar.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cutover-rollback
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, chown, copyFile, link, lstat, mkdtemp, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { z } from 'zod'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'

const execFileAsync = promisify(execFile)

/** Closed error codes returned when a clean-destination rollback preflight fails. */
export type CutoverRefusalCode =
  | 'ERR_ACTIVE_SERVICE'
  | 'ERR_ACTIVE_WRITER_LEASE'
  | 'ERR_INVALID_DIRECTORY'
  | 'ERR_DESTINATION_POPULATED'
  | 'ERR_SOURCE_MISSING'
  | 'ERR_SOURCE_NOT_STOPPED'
  | 'ERR_SOURCE_ACTIVE_DELIVERY'
  | 'ERR_SOURCE_UNSETTLED_OUTBOX'
  | 'ERR_SOURCE_UNSETTLED_INTAKE_ACK'
  | 'ERR_SOURCE_PENDING_CORRELATION'
  | 'ERR_SOURCE_OPEN_RECEIPT'
  | 'ERR_SOURCE_RESUMABLE_TASK'
  | 'ERR_SOURCE_PENDING_PUBLICATION'
  | 'ERR_SOURCE_PENDING_QUESTION'
  | 'ERR_SOURCE_RESUMABLE_TEAM_TASK'
  | 'ERR_SOURCE_PENDING_INTERACTION'
  | 'ERR_SNAPSHOT_INTEGRITY'

/** Error thrown when fail-closed clean-destination rollback preflight or publish refuses to proceed. */
export class CutoverRefusalError extends Error {
  /** Machine-readable closed refusal reason code. */
  readonly code: CutoverRefusalCode

  /**
   * @param code - Closed refusal code classifying the precondition failure.
   * @param message - Redacted diagnostic message without prompts, secrets, or raw IDs.
   * @param options - Optional underlying cause.
   */
  constructor(code: CutoverRefusalCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CutoverRefusalError'
    this.code = code
  }
}

/** Validated options for clean-destination M1-to-M0 drained-cutover preflight and handoff. */
export const cleanDestinationRollbackOptionsSchema = z.object({
  /** Source M1 ingress directory holding `ingress.sqlite` and `lifecycle-ledger.json`. */
  sourceIngressDir: z.string().min(1),
  /** Source M1 tenant state directory holding `tenant-runtime.sqlite`. */
  sourceTenantStateDir: z.string().min(1),
  /** Clean destination M0 ingress directory (must exist and contain no `ingress.sqlite*` files). */
  targetIngressDir: z.string().min(1),
  /** Ledger filename under `sourceIngressDir` (default `lifecycle-ledger.json`). */
  ledgerFileName: z.string().min(1).default('lifecycle-ledger.json'),
  /** Optional systemd unit names verified inactive with `MainPID=0` before transfer. */
  systemdUnits: z.array(z.string().min(1)).optional(),
  /** Optional target POSIX UID applied before publishing the destination snapshot. */
  targetUid: z.number().int().nonnegative().optional(),
  /** Optional target POSIX GID applied before publishing the destination snapshot. */
  targetGid: z.number().int().nonnegative().optional(),
  /** When true, execute all preflight checks without writing the destination file. */
  dryRun: z.boolean().default(false),
}).strict().refine(
  opts => (opts.targetUid === undefined) === (opts.targetGid === undefined),
  'targetUid and targetGid must be specified together',
)

/** Raw options before default resolution. */
export type CleanDestinationRollbackRawOptions = z.input<typeof cleanDestinationRollbackOptionsSchema>
/** Resolved options for clean-destination rollback. */
export type CleanDestinationRollbackOptions = z.output<typeof cleanDestinationRollbackOptionsSchema>

/** Default systemd units checked by the shipped M1-to-M0 clean-destination rollback CLI. */
export const DEFAULT_M1_TO_M0_ROLLBACK_UNITS = [
  'dsh-im-a-single-daemon.service',
  'dsh-im-ingress.service',
  'dsh-im-a-stage1.service',
  'dsh-im-a-stage1.socket',
] as const

/** Injectable systemd status checker for deterministic unit tests. */
export interface CutoverSystemdInspector {
  /**
   * Inspect a systemd unit's active state and main PID.
   *
   * @param unit - Exact systemd unit name.
   * @returns Parsed `ActiveState` (null if missing) and integer `MainPID` (null if missing/unparseable).
   */
  inspectUnit(unit: string): Promise<{ readonly activeState: string | null; readonly mainPid: number | null }>
}

/** Redacted preflight summary confirming a source is drained and the destination is clean. */
export interface CleanDestinationPreflightSummary {
  readonly mode: 'clean-destination-rollback'
  readonly sourceIngressDir: string
  readonly sourceTenantStateDir: string
  readonly targetIngressDir: string
  readonly deliveryCount: number
  readonly bindingCount: number
  readonly preservedUncertainCount: number
  readonly tenantReceiptCount: number
  readonly tenantTaskCount: number
}

/** Redacted result returned after a clean-destination SQLite snapshot handoff (or dry-run). */
export interface CleanDestinationRollbackResult extends CleanDestinationPreflightSummary {
  readonly transferred: boolean
  readonly destinationPath: string
  readonly snapshotSha256: string | null
}

const ledgerDrainSchema = z.object({
  schemaVersion: z.literal(1),
  currentBoot: z.object({
    state: z.enum(['starting', 'ready', 'stopping', 'stopped']),
    cleanShutdown: z.boolean(),
    exitCode: z.number().int().nullable(),
  }),
})

const SAFE_INACTIVE_UNIT_STATES = new Set(['inactive', 'failed'])
const TERMINAL_DELIVERY_STATUSES = new Set(['completed', 'failed'])
const TERMINAL_OUTBOX_STATUSES = new Set(['sent', 'failed', 'unknown', 'not_applicable'])
const TERMINAL_ACTION_STATES = new Set(['consumed', 'cancelled'])
const TERMINAL_CARD_PUBLICATIONS = new Set(['sent', 'failed', 'unknown'])
const KNOWN_CARD_DECISIONS = new Set(['pending', 'in_flight', 'accepted', 'rejected', 'unknown'])
const RESUMABLE_TASK_STATES = new Set(['reserved', 'provisioned', 'running', 'waiting', 'interrupted'])
const RESUMABLE_TEAM_STATES = new Set(['reserved', 'running', 'waiting', 'interrupted'])
const DESTINATION_DB_FILES = ['ingress.sqlite', 'ingress.sqlite-wal', 'ingress.sqlite-shm'] as const

async function defaultInspectSystemdUnit(unit: string): Promise<{ readonly activeState: string | null; readonly mainPid: number | null }> {
  let stdout: string
  try {
    ({ stdout } = await execFileAsync('systemctl', ['show', '--no-pager', '-p', 'ActiveState', '-p', 'MainPID', unit], {
      timeout: 10_000,
    }))
  } catch (error) {
    throw new CutoverRefusalError('ERR_ACTIVE_SERVICE', `Refusing cutover: failed to verify systemd unit ${unit}`, { cause: error })
  }
  let activeState: string | null = null
  let mainPid: number | null = null
  for (const rawLine of stdout.trim().split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('ActiveState=')) {
      const val = line.slice('ActiveState='.length).trim()
      if (val.length > 0) activeState = val
    } else if (line.startsWith('MainPID=')) {
      const rawPid = line.slice('MainPID='.length).trim()
      if (/^[0-9]+$/.test(rawPid)) {
        const parsed = Number(rawPid)
        if (Number.isSafeInteger(parsed) && parsed >= 0) mainPid = parsed
      }
    }
  }
  return { activeState, mainPid }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function assertCanonicalDirectory(dirPath: string, label: string): Promise<string> {
  const resolved = resolvePath(dirPath)
  let info
  try {
    info = await lstat(resolved)
  } catch (error) {
    throw new CutoverRefusalError('ERR_INVALID_DIRECTORY', `${label} directory is unavailable: ${resolved}`, { cause: error })
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CutoverRefusalError('ERR_INVALID_DIRECTORY', `${label} must be a real directory, not a symlink: ${resolved}`)
  }
  const canonical = await realpath(resolved)
  if (canonical !== resolved) {
    throw new CutoverRefusalError('ERR_INVALID_DIRECTORY', `${label} path must be canonical without symlink components: ${resolved}`)
  }
  return canonical
}

function listTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
  return new Set(rows.map(row => row.name))
}

function readJsonTableValues(db: DatabaseSync, tableName: string): unknown[] {
  const rows = db.prepare(`SELECT value FROM "${tableName}"`).all() as Array<{ value: string }>
  return rows.map((row): unknown => JSON.parse(row.value))
}

async function stageReadOnlySqliteCopy(sourceDir: string, dbFileName: string, stagingDir: string, label: string): Promise<string> {
  const sourcePath = join(sourceDir, dbFileName)
  if (!await pathExists(sourcePath)) {
    throw new CutoverRefusalError('ERR_SOURCE_MISSING', `Source ${label} database is missing: ${sourcePath}`)
  }
  const stagedPath = join(stagingDir, dbFileName)
  await copyFile(sourcePath, stagedPath)
  for (const suffix of ['-wal', '-shm'] as const) {
    const sidecar = `${sourcePath}${suffix}`
    if (await pathExists(sidecar)) {
      await copyFile(sidecar, `${stagedPath}${suffix}`)
    }
  }
  return stagedPath
}

async function assertWriterLeaseInactive(directory: string, label: string): Promise<void> {
  const lockPath = join(directory, 'writer.lock')
  if (!await pathExists(lockPath)) return
  // Probe the existing kernel flock read-only so root-run cutover works across service UIDs without mutating archives.
  let handle
  try {
    handle = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new CutoverRefusalError('ERR_ACTIVE_WRITER_LEASE', `Refusing cutover: could not inspect ${label} writer lock`, { cause: error })
  }
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.nlink !== 1n) {
      throw new CutoverRefusalError('ERR_ACTIVE_WRITER_LEASE', `Refusing cutover: ${label} writer.lock is not a regular unlinked-safe file`)
    }
    try {
      await tryLockExclusive(handle.fd)
    } catch (error) {
      throw new CutoverRefusalError('ERR_ACTIVE_WRITER_LEASE', `Refusing cutover while ${label} writer lease is active`, { cause: error })
    }
  } finally {
    await handle.close()
  }
}

async function inspectDrainedSource(
  options: CleanDestinationRollbackOptions,
  inspector: CutoverSystemdInspector,
  stagingDir: string,
): Promise<{ readonly summary: CleanDestinationPreflightSummary; readonly stagedIngressDb: string }> {
  // 1. Verify destination is a real canonical directory and completely clean BEFORE touching anything.
  const targetDir = await assertCanonicalDirectory(options.targetIngressDir, 'Target M0 ingress')
  const sourceIngressDir = await assertCanonicalDirectory(options.sourceIngressDir, 'Source M1 ingress')
  const sourceTenantStateDir = await assertCanonicalDirectory(options.sourceTenantStateDir, 'Source M1 tenant state')
  if (sourceIngressDir === targetDir) {
    throw new CutoverRefusalError('ERR_INVALID_DIRECTORY', 'Source and target ingress directories must be distinct')
  }

  for (const fileName of DESTINATION_DB_FILES) {
    if (await pathExists(join(targetDir, fileName))) {
      throw new CutoverRefusalError(
        'ERR_DESTINATION_POPULATED',
        `Refusing clean-destination rollback: destination already contains ${fileName}; existing files and sidecars were left untouched`,
      )
    }
  }

  // 2. Verify configured systemd units report a positive known inactive state and verified zero PID.
  for (const unit of options.systemdUnits ?? []) {
    const status = await inspector.inspectUnit(unit)
    const isKnownInactive = status.activeState !== null && SAFE_INACTIVE_UNIT_STATES.has(status.activeState)
    const isSocketUnit = unit.endsWith('.socket')
    const hasVerifiedZeroPid = isSocketUnit
      ? (status.mainPid === null || status.mainPid === 0)
      : status.mainPid === 0
    if (!isKnownInactive || !hasVerifiedZeroPid) {
      throw new CutoverRefusalError(
        'ERR_ACTIVE_SERVICE',
        `Refusing cutover while systemd unit ${unit} is not positively inactive with zero PID (state=${status.activeState ?? 'missing'}, pid=${status.mainPid ?? 'missing'})`,
      )
    }
  }

  // 3. Verify source and target writer leases are not held by live processes (read-only flock probe).
  await assertWriterLeaseInactive(sourceIngressDir, 'source ingress')
  await assertWriterLeaseInactive(sourceTenantStateDir, 'source tenant runtime')
  await assertWriterLeaseInactive(targetDir, 'target ingress')

  // 4. Verify source lifecycle-ledger.json confirms clean graceful stop.
  const ledgerPath = join(sourceIngressDir, options.ledgerFileName)
  if (!await pathExists(ledgerPath)) {
    throw new CutoverRefusalError('ERR_SOURCE_NOT_STOPPED', `Source lifecycle ledger is missing: ${ledgerPath}`)
  }
  let parsedLedger: z.infer<typeof ledgerDrainSchema>
  try {
    parsedLedger = ledgerDrainSchema.parse(JSON.parse(await readFile(ledgerPath, 'utf8')))
  } catch (error) {
    throw new CutoverRefusalError('ERR_SOURCE_NOT_STOPPED', 'Source lifecycle ledger could not be parsed', { cause: error })
  }
  if (parsedLedger.currentBoot.state !== 'stopped' || !parsedLedger.currentBoot.cleanShutdown) {
    throw new CutoverRefusalError(
      'ERR_SOURCE_NOT_STOPPED',
      `Source daemon did not complete clean stop (state=${parsedLedger.currentBoot.state}, cleanShutdown=${parsedLedger.currentBoot.cleanShutdown})`,
    )
  }

  // 5. Inspect staged read-only copy of source ingress.sqlite (never mutates /var/lib/dsh-im-single).
  const stagedIngressDb = await stageReadOnlySqliteCopy(sourceIngressDir, 'ingress.sqlite', stagingDir, 'ingress')
  let deliveryCount = 0
  let bindingCount = 0
  let preservedUncertainCount = 0
  const ingressDb = new DatabaseSync(stagedIngressDb)
  try {
    const tables = listTables(ingressDb)
    if (!tables.has('u_im_ingress_deliveries') || !tables.has('u_im_ingress_operators')) {
      throw new CutoverRefusalError('ERR_SOURCE_MISSING', 'Source ingress.sqlite does not contain expected IM ingress tables')
    }
    const deliveries = readJsonTableValues(ingressDb, 'u_im_ingress_deliveries') as Array<Record<string, unknown>>
    const bindings = readJsonTableValues(ingressDb, 'u_im_ingress_operators')
    deliveryCount = deliveries.length
    bindingCount = bindings.length

    for (const delivery of deliveries) {
      const status = typeof delivery.status === 'string' ? delivery.status : ''
      const outboxStatus = typeof delivery.outboxStatus === 'string' ? delivery.outboxStatus : ''
      const correlationStatus = typeof delivery.correlationStatus === 'string' ? delivery.correlationStatus : ''
      const intakeAck = delivery.intakeAck as { state?: unknown } | null | undefined
      const intakeState = typeof intakeAck?.state === 'string' ? intakeAck.state : null

      if (!TERMINAL_DELIVERY_STATUSES.has(status)) {
        throw new CutoverRefusalError(
          'ERR_SOURCE_ACTIVE_DELIVERY',
          `Refusing cutover: source ingress delivery is not in a terminal execution status (${status || 'missing'})`,
        )
      }
      const hasReplyText = typeof delivery.outboxReplyText === 'string' && delivery.outboxReplyText.length > 0
      const outboxSettled = TERMINAL_OUTBOX_STATUSES.has(outboxStatus)
        || (status === 'failed' && outboxStatus === 'pending' && !hasReplyText)
      if (!outboxSettled) {
        throw new CutoverRefusalError('ERR_SOURCE_UNSETTLED_OUTBOX', `Refusing cutover: source ingress still has unsettled outbox (${outboxStatus || 'missing'})`)
      }
      if (intakeState === 'pending' || intakeState === 'in_flight') {
        throw new CutoverRefusalError('ERR_SOURCE_UNSETTLED_INTAKE_ACK', `Refusing cutover: source ingress still has unsettled intake acknowledgement (${intakeState})`)
      }
      if (correlationStatus === 'pending') {
        throw new CutoverRefusalError('ERR_SOURCE_PENDING_CORRELATION', 'Refusing cutover: source ingress still has pending correlation state')
      }
      if (outboxStatus === 'unknown') preservedUncertainCount += 1
    }

    if (tables.has('u_im_published_interactions_cards')) {
      const cards = readJsonTableValues(ingressDb, 'u_im_published_interactions_cards') as Array<{
        publication?: unknown
        decision?: unknown
      }>
      for (const card of cards) {
        const publication = typeof card.publication === 'string' ? card.publication : ''
        const decision = typeof card.decision === 'string' ? card.decision : ''
        const publicationTerminal = TERMINAL_CARD_PUBLICATIONS.has(publication)
        const decisionSettled = KNOWN_CARD_DECISIONS.has(decision)
          && decision !== 'in_flight'
          && (decision !== 'pending' || publication === 'failed')
        if (!publicationTerminal || !decisionSettled) {
          throw new CutoverRefusalError(
            'ERR_SOURCE_PENDING_INTERACTION',
            `Refusing cutover: source ingress still has unsettled interaction card (publication=${publication || 'missing'}, decision=${decision || 'missing'})`,
          )
        }
      }
    }
  } finally {
    ingressDb.close()
  }

  // 6. Inspect staged copy of source tenant-runtime.sqlite for open receipts, resumable tasks, and pending questions.
  const stagedTenantDb = await stageReadOnlySqliteCopy(sourceTenantStateDir, 'tenant-runtime.sqlite', stagingDir, 'tenant runtime')
  let tenantReceiptCount = 0
  let tenantTaskCount = 0
  const tenantDb = new DatabaseSync(stagedTenantDb)
  try {
    const tables = listTables(tenantDb)
    if (!tables.has('u_im_tenant_receipt_receipts')) {
      throw new CutoverRefusalError('ERR_SOURCE_MISSING', 'Source tenant-runtime.sqlite does not contain tenant receipts table')
    }
    const receipts = readJsonTableValues(tenantDb, 'u_im_tenant_receipt_receipts') as Array<{ status?: unknown }>
    tenantReceiptCount = receipts.length
    for (const receipt of receipts) {
      if (receipt.status === 'admitting' || receipt.status === 'admitted') {
        throw new CutoverRefusalError('ERR_SOURCE_OPEN_RECEIPT', `Refusing cutover: source tenant runtime still has open receipt (${receipt.status})`)
      }
    }

    if (tables.has('u_im_tenant_task_tasks')) {
      const tasks = readJsonTableValues(tenantDb, 'u_im_tenant_task_tasks') as Array<{ state?: unknown }>
      tenantTaskCount = tasks.length
      for (const task of tasks) {
        if (typeof task.state === 'string' && RESUMABLE_TASK_STATES.has(task.state)) {
          throw new CutoverRefusalError('ERR_SOURCE_RESUMABLE_TASK', `Refusing cutover: source tenant runtime still has resumable task in state '${task.state}'`)
        }
      }
    }

    if (tables.has('u_im_tenant_task_publications')) {
      const pubs = readJsonTableValues(tenantDb, 'u_im_tenant_task_publications') as Array<{ status?: unknown }>
      for (const pub of pubs) {
        if (pub.status === 'publishing') {
          throw new CutoverRefusalError('ERR_SOURCE_PENDING_PUBLICATION', 'Refusing cutover: source tenant runtime has an in-progress snapshot publication')
        }
      }
    }

    if (tables.has('u_im_dm_clarification_questions')) {
      const questions = readJsonTableValues(tenantDb, 'u_im_dm_clarification_questions') as Array<{ state?: unknown }>
      for (const question of questions) {
        if (question.state === 'pending') {
          throw new CutoverRefusalError('ERR_SOURCE_PENDING_QUESTION', 'Refusing cutover: source tenant runtime has a pending clarification question waiting for a reply')
        }
      }
    }

    if (tables.has('u_im_team_execution_tasks')) {
      const teamTasks = readJsonTableValues(tenantDb, 'u_im_team_execution_tasks') as Array<{ state?: unknown }>
      for (const task of teamTasks) {
        if (typeof task.state === 'string' && RESUMABLE_TEAM_STATES.has(task.state)) {
          throw new CutoverRefusalError('ERR_SOURCE_RESUMABLE_TEAM_TASK', `Refusing cutover: source tenant runtime has resumable team task in state '${task.state}'`)
        }
      }
    }

    if (tables.has('u_im_question_actions_actions')) {
      const actions = readJsonTableValues(tenantDb, 'u_im_question_actions_actions') as Array<{ state?: unknown }>
      for (const action of actions) {
        const state = typeof action.state === 'string' ? action.state : ''
        if (!TERMINAL_ACTION_STATES.has(state)) {
          throw new CutoverRefusalError(
            'ERR_SOURCE_PENDING_QUESTION',
            `Refusing cutover: source tenant runtime has a non-terminal question broker action (state=${state || 'missing'})`,
          )
        }
      }
    }

    if (tables.has('u_im_approval_actions_actions')) {
      const actions = readJsonTableValues(tenantDb, 'u_im_approval_actions_actions') as Array<{ state?: unknown }>
      for (const action of actions) {
        const state = typeof action.state === 'string' ? action.state : ''
        if (!TERMINAL_ACTION_STATES.has(state)) {
          throw new CutoverRefusalError(
            'ERR_SOURCE_PENDING_INTERACTION',
            `Refusing cutover: source tenant runtime has a non-terminal approval action (state=${state || 'missing'})`,
          )
        }
      }
    }
  } finally {
    tenantDb.close()
  }

  return {
    summary: {
      mode: 'clean-destination-rollback',
      sourceIngressDir,
      sourceTenantStateDir,
      targetIngressDir: targetDir,
      deliveryCount,
      bindingCount,
      preservedUncertainCount,
      tenantReceiptCount,
      tenantTaskCount,
    },
    stagedIngressDb,
  }
}

/**
 * Validate all fail-closed clean-destination rollback preconditions without writing to the destination.
 *
 * @param rawOptions - Source and clean destination paths, plus optional systemd unit checks.
 * @param inspector - Optional systemd unit inspector (defaults to `systemctl show`).
 * @returns Redacted preflight summary when all preconditions pass.
 */
export async function preflightCleanDestinationRollback(
  rawOptions: CleanDestinationRollbackRawOptions,
  inspector: CutoverSystemdInspector = { inspectUnit: defaultInspectSystemdUnit },
): Promise<CleanDestinationPreflightSummary> {
  const options = cleanDestinationRollbackOptionsSchema.parse(rawOptions)
  const stagingDir = await mkdtemp(join(tmpdir(), 'dsh-im-cutover-preflight-'))
  try {
    await chmod(stagingDir, 0o700)
    const { summary } = await inspectDrainedSource(options, inspector, stagingDir)
    return summary
  } finally {
    await rm(stagingDir, { recursive: true, force: true })
  }
}

/**
 * Run fail-closed preflight checks and hand off a consistent, self-contained SQLite snapshot
 * (`VACUUM INTO`) to a clean destination without overwriting any existing destination file.
 * Preserves `/var/lib/dsh-im-single` read-only and keeps `outboxStatus='unknown'` entries held.
 *
 * @param rawOptions - Source and clean destination paths, optional ownership, systemd units, and dry-run flag.
 * @param inspector - Optional systemd unit inspector (defaults to `systemctl show`).
 * @returns Redacted handoff summary including destination path and snapshot SHA-256 digest.
 */
export async function executeCleanDestinationRollback(
  rawOptions: CleanDestinationRollbackRawOptions,
  inspector: CutoverSystemdInspector = { inspectUnit: defaultInspectSystemdUnit },
): Promise<CleanDestinationRollbackResult> {
  const options = cleanDestinationRollbackOptionsSchema.parse(rawOptions)
  const stagingDir = await mkdtemp(join(tmpdir(), 'dsh-im-cutover-handoff-'))
  let targetTmpPath: string | undefined
  try {
    await chmod(stagingDir, 0o700)
    const { summary, stagedIngressDb } = await inspectDrainedSource(options, inspector, stagingDir)
    const destinationPath = join(summary.targetIngressDir, 'ingress.sqlite')
    if (options.dryRun) {
      return { ...summary, transferred: false, destinationPath, snapshotSha256: null }
    }

    // Materialize a single-file, WAL-free, consistent SQLite snapshot via VACUUM INTO.
    const snapshotPath = join(stagingDir, 'ingress-snapshot.sqlite')
    const stagedDb = new DatabaseSync(stagedIngressDb)
    try {
      const escapedSnapshot = snapshotPath.replaceAll("'", "''")
      stagedDb.exec(`VACUUM INTO '${escapedSnapshot}'`)
    } finally {
      stagedDb.close()
    }

    const verifyDb = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const integrity = verifyDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
      if (integrity?.integrity_check !== 'ok') {
        throw new CutoverRefusalError('ERR_SNAPSHOT_INTEGRITY', `SQLite snapshot integrity check failed: ${String(integrity?.integrity_check)}`)
      }
      const snapshotDeliveries = readJsonTableValues(verifyDb, 'u_im_ingress_deliveries')
      if (snapshotDeliveries.length !== summary.deliveryCount) {
        throw new CutoverRefusalError('ERR_SNAPSHOT_INTEGRITY', 'SQLite snapshot delivery count mismatch after VACUUM INTO')
      }
    } finally {
      verifyDb.close()
    }

    const snapshotBytes = await readFile(snapshotPath)
    const snapshotSha256 = createHash('sha256').update(snapshotBytes).digest('hex')

    // Stage into target directory with O_EXCL (wx) + 0600 + target ownership, then publish via POSIX link(2)
    // so an existing destination file can NEVER be overwritten.
    targetTmpPath = join(summary.targetIngressDir, `.ingress.sqlite.cutover.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
    await writeFile(targetTmpPath, snapshotBytes, { flag: 'wx', mode: 0o600 })
    await chmod(targetTmpPath, 0o600)
    if (options.targetUid !== undefined && options.targetGid !== undefined) {
      await chown(targetTmpPath, options.targetUid, options.targetGid)
    }

    try {
      await link(targetTmpPath, destinationPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CutoverRefusalError(
          'ERR_DESTINATION_POPULATED',
          'Refusing clean-destination rollback: destination ingress.sqlite appeared concurrently; existing file preserved untouched',
          { cause: error },
        )
      }
      throw error
    }
    await unlink(targetTmpPath)
    targetTmpPath = undefined

    return {
      ...summary,
      transferred: true,
      destinationPath,
      snapshotSha256,
    }
  } finally {
    if (targetTmpPath !== undefined) {
      await unlink(targetTmpPath).catch(() => undefined)
    }
    await rm(stagingDir, { recursive: true, force: true })
  }
}

/**
 * Shared 3-phase durable `active-teardown.json` publication, live-owner teardown,
 * and replacement Companion startup reconciliation for Octopus Desktop Assistance.
 * All OS probes and signals run through narrow injectable interfaces so orchestration,
 * fault injection, and identity checks are deterministically testable on macOS and Linux.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-teardown
 */

import { appendFile, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Publication phases recorded in `<OCTOPUS_APP_DATA>/assist-runs/active-teardown.json`. */
export type ActiveTeardownPhase = 'pending-spawn' | 'supervisor-spawned' | 'helper-published'

/** Durable teardown record blocking replacement launches until cleanup confirms. */
export interface ActiveTeardownRecord {
  readonly schemaVersion: 1
  readonly runId: string
  readonly phase: ActiveTeardownPhase
  readonly createdAtMs: number
  readonly canonicalLockPath: string
  readonly legacyLockPaths: readonly string[]
  readonly tokenPath: string
  readonly tokenDev: string
  readonly tokenInode: string
  readonly supervisorPid?: number
  readonly supervisorPgid?: number
  readonly supervisorStartTime?: string
  readonly supervisorPath?: string
  readonly helperPid?: number
  readonly helperPgid?: number
  readonly helperStartTime?: string
  readonly helperPath?: string
  readonly boundSessionId?: string
  readonly sessionId?: string
  readonly startConfirmed?: boolean
}

/** Durable owner-side proof that physical teardown succeeded and SQLite confirmation is pending. */
export interface PendingTeardownConfirmationRecord {
  readonly schemaVersion: 1
  readonly runId: string
  readonly sessionId: string
  readonly physicalTeardownConfirmedAtMs: number
  /** Canonical owner `dshHome` path when recorded by the publishing Host service. */
  readonly dshHome?: string
}

/** Strict classification of reading one expected `<runId>.json` pending confirmation proof. */
export type PendingTeardownConfirmationReadResult =
  | { readonly status: 'absent'; readonly path: string }
  | { readonly status: 'ok'; readonly path: string; readonly record: PendingTeardownConfirmationRecord }
  | { readonly status: 'invalid'; readonly path: string; readonly detail: string }

/** Observed OS identity of a running process for pre-signal validation. */
export interface ProcessIdentityProbe {
  readonly alive: boolean
  readonly pid: number
  readonly pgid: number
  readonly startTime: string
  readonly executablePath: string
  readonly codeSignValid: boolean
  readonly holdsLeaseFd?: boolean
  readonly holdsTokenFd?: boolean
}

/** One process holding an open descriptor to the run's token file. */
export interface TokenHolderProbe {
  readonly pid: number
  readonly pgid: number
  readonly startTime: string
  readonly executablePath: string
  readonly verifiedAssistBinary: boolean
  readonly holdsLeaseFd: boolean
}

/** Narrow injectable filesystem and OS primitives for teardown and reconciliation. */
export interface TeardownPlatformOps {
  mkdir(dir: string): Promise<void>
  writeTempAndFsync(tempPath: string, content: string): Promise<void>
  renameAtomic(from: string, to: string): Promise<void>
  fsyncDirectory(dir: string): Promise<void>
  readFileUtf8(path: string): Promise<string | undefined>
  unlinkIfExists(path: string): Promise<void>
  statPath(path: string): Promise<{ readonly dev: string; readonly ino: string } | undefined>
  probeProcessGroupAlive(pgid: number): boolean
  inspectProcess(
    pid: number,
    expectedToken?: { readonly tokenDev: string; readonly tokenInode: string },
  ): ProcessIdentityProbe | undefined
  waitpidNoHang(pid: number): 'running' | 'stopped' | 'exited' | 'echild'
  signalProcess(pidOrNegPgid: number, signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL'): 'ok' | 'esrch'
  scanTokenHolders(tokenPath: string, tokenDev: string, tokenInode: string): Promise<{
    readonly complete: boolean
    readonly holders: readonly TokenHolderProbe[]
  }>
  probeSentinelEof(): Promise<boolean>
  probeFlockFree(lockPath: string): Promise<boolean>
  nowMs(): number
  sleep(ms: number): Promise<void>
}

/** Outcome returned by live-owner teardown or replacement reconciliation. */
export interface TeardownResult {
  readonly confirmed: boolean
  readonly removedRecord: boolean
  /** True only when `runId`-matched record unlink succeeded and only the trailing directory `fsync` failed. */
  readonly postUnlinkDirSyncFailed?: boolean
  readonly unpublishedQuiescent: boolean
  readonly ambiguousHoldersDetected: boolean
  readonly signalsSent: ReadonlyArray<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }>
  readonly reason: string
}

/** Classification of reading `active-teardown.json` so genuine absence never conflates with corruption. */
export type ActiveTeardownReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'ok'; readonly record: ActiveTeardownRecord }
  | { readonly status: 'invalid'; readonly detail: string }

/**
 * Compute the canonical `<appData>/assist-runs/active-teardown.json` path.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @returns absolute `active-teardown.json` file path.
 */
export function activeTeardownPath(canonicalAppDataDir: string): string {
  return join(canonicalAppDataDir, 'assist-runs', 'active-teardown.json')
}

/**
 * Compute the canonical `<appData>/assist-runs/<launchId>.token` path.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @param launchId - unique run identifier.
 * @returns absolute exclusive token file path.
 */
export function launchTokenPath(canonicalAppDataDir: string, launchId: string): string {
  return join(canonicalAppDataDir, 'assist-runs', `${launchId}.token`)
}

/**
 * Default POSIX filesystem operations for 3-phase durable publication (write temp, fsync temp,
 * atomic rename, fsync parent directory).
 */
export const posixFsTeardownOps: Pick<
  TeardownPlatformOps,
  'mkdir' | 'writeTempAndFsync' | 'renameAtomic' | 'fsyncDirectory' | 'readFileUtf8' | 'unlinkIfExists' | 'statPath' | 'nowMs' | 'sleep'
> = {
  async mkdir(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  },
  async writeTempAndFsync(tempPath: string, content: string): Promise<void> {
    const handle = await open(tempPath, 'w', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  },
  async renameAtomic(from: string, to: string): Promise<void> {
    await rename(from, to)
  },
  async fsyncDirectory(dir: string): Promise<void> {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  },
  async readFileUtf8(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, 'utf8')
    } catch (error: unknown) {
      if (isEnoent(error)) return undefined
      throw error
    }
  },
  async unlinkIfExists(path: string): Promise<void> {
    try {
      await unlink(path)
    } catch (error: unknown) {
      if (!isEnoent(error)) throw error
    }
  },
  async statPath(path: string): Promise<{ readonly dev: string; readonly ino: string } | undefined> {
    try {
      const info = await stat(path, { bigint: true })
      return { dev: info.dev.toString(), ino: info.ino.toString() }
    } catch (error: unknown) {
      if (isEnoent(error)) return undefined
      throw error
    }
  },
  nowMs: () => Math.trunc(performance.now()),
  sleep: (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) }),
}

const PHASE_ORDER: Readonly<Record<ActiveTeardownPhase, number>> = {
  'pending-spawn': 0,
  'supervisor-spawned': 1,
  'helper-published': 2,
}

/**
 * Execute one shared 3-phase durable publication on `active-teardown.json`:
 * `write temp` -> `fsync temp` -> atomic `rename` -> `fsync` parent dir.
 * Pre-rename failures clean up the temp file and keep any prior record untouched.
 * Post-rename directory-fsync failures withhold acknowledgement and throw a tagged error
 * indicating reconciliation must inspect whichever complete `runId` record sits on disk.
 * @param targetPath - absolute `active-teardown.json` path.
 * @param record - complete teardown record to publish.
 * @param ops - injectable filesystem ops.
 */
export async function publishActiveTeardownRecord(
  targetPath: string,
  record: ActiveTeardownRecord,
  ops: Pick<TeardownPlatformOps, 'mkdir' | 'writeTempAndFsync' | 'renameAtomic' | 'fsyncDirectory' | 'unlinkIfExists'>
    & Partial<Pick<TeardownPlatformOps, 'readFileUtf8'>>,
): Promise<void> {
  if (parseActiveTeardownRecord(JSON.stringify(record)) === undefined) {
    throw new Error(`desktop-assist: refusing to publish incomplete active-teardown record for phase '${record.phase}'`)
  }
  if (ops.readFileUtf8 !== undefined) {
    const existing = parseActiveTeardownRecord(await ops.readFileUtf8(targetPath))
    if (existing !== undefined && existing.runId === record.runId && PHASE_ORDER[record.phase] < PHASE_ORDER[existing.phase]) {
      throw new Error(
        `desktop-assist: refusing forward-phase regression on active-teardown record ('${existing.phase}' -> '${record.phase}')`,
      )
    }
  }
  const dir = dirname(targetPath)
  await ops.mkdir(dir)
  const tempPath = `${targetPath}.${record.runId}.${record.phase}.tmp`
  const payload = `${JSON.stringify(record, null, 2)}\n`

  let renamed = false
  try {
    await ops.writeTempAndFsync(tempPath, payload)
    await ops.renameAtomic(tempPath, targetPath)
    renamed = true
    await ops.fsyncDirectory(dir)
  } catch (error: unknown) {
    if (!renamed) {
      await ops.unlinkIfExists(tempPath)
      throw error
    }
    const postRenameErr = new Error(
      `desktop-assist: post-rename parent directory fsync failed for run ${record.runId}; ACK withheld and reconciliation required`,
      { cause: error },
    )
    postRenameErr.name = 'PostRenameFsyncError'
    throw postRenameErr
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Parse an `active-teardown.json` payload strictly, enforcing phase-specific mandatory
 * process identity fields (`supervisor-spawned` requires supervisor PID/PGID/startTime/path;
 * `helper-published` requires BOTH supervisor AND helper PID/PGID/startTime/path).
 * @param raw - UTF-8 JSON content.
 * @returns parsed record or undefined when invalid or incomplete.
 */
export function parseActiveTeardownRecord(raw: string | undefined): ActiveTeardownRecord | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  if (rec.schemaVersion !== 1 || !isNonEmptyStr(rec.runId)) return undefined
  if (rec.phase !== 'pending-spawn' && rec.phase !== 'supervisor-spawned' && rec.phase !== 'helper-published') {
    return undefined
  }
  if (!isNonEmptyStr(rec.canonicalLockPath) || !isNonEmptyStr(rec.tokenPath)) return undefined
  if (typeof rec.createdAtMs !== 'number' || !Number.isFinite(rec.createdAtMs) || !isNonEmptyStr(rec.tokenDev) || !isNonEmptyStr(rec.tokenInode)) {
    return undefined
  }
  if (!Array.isArray(rec.legacyLockPaths) || !rec.legacyLockPaths.every(item => typeof item === 'string')) {
    return undefined
  }
  if (rec.sessionId !== undefined && !isNonEmptyStr(rec.sessionId)) {
    return undefined
  }
  if (rec.boundSessionId !== undefined && !isNonEmptyStr(rec.boundSessionId)) {
    return undefined
  }
  if (rec.boundSessionId !== undefined && rec.sessionId !== undefined && rec.boundSessionId !== rec.sessionId) {
    /* Conflicting pre-bound and reported session identities fail closed on disk read. */
    return undefined
  }
  if (rec.startConfirmed !== undefined && typeof rec.startConfirmed !== 'boolean') {
    return undefined
  }

  /* Enforce phase-specific mandatory identity fields. */
  if (rec.phase === 'supervisor-spawned' || rec.phase === 'helper-published') {
    if (!isPositiveInt(rec.supervisorPid) || !isPositiveInt(rec.supervisorPgid)
      || !isNonEmptyStr(rec.supervisorStartTime) || !isNonEmptyStr(rec.supervisorPath)) {
      return undefined
    }
  }
  if (rec.phase === 'helper-published') {
    if (!isPositiveInt(rec.helperPid) || !isPositiveInt(rec.helperPgid)
      || !isNonEmptyStr(rec.helperStartTime) || !isNonEmptyStr(rec.helperPath)) {
      return undefined
    }
  }

  return {
    schemaVersion: 1,
    runId: rec.runId,
    ...(isNonEmptyStr(rec.boundSessionId) ? { boundSessionId: rec.boundSessionId } : {}),
    ...(isNonEmptyStr(rec.sessionId) ? { sessionId: rec.sessionId } : {}),
    ...(typeof rec.startConfirmed === 'boolean' ? { startConfirmed: rec.startConfirmed } : {}),
    phase: rec.phase,
    createdAtMs: rec.createdAtMs,
    canonicalLockPath: rec.canonicalLockPath,
    legacyLockPaths: [...rec.legacyLockPaths],
    tokenPath: rec.tokenPath,
    tokenDev: rec.tokenDev,
    tokenInode: rec.tokenInode,
    ...(isPositiveInt(rec.supervisorPid) ? { supervisorPid: rec.supervisorPid } : {}),
    ...(isPositiveInt(rec.supervisorPgid) ? { supervisorPgid: rec.supervisorPgid } : {}),
    ...(isNonEmptyStr(rec.supervisorStartTime) ? { supervisorStartTime: rec.supervisorStartTime } : {}),
    ...(isNonEmptyStr(rec.supervisorPath) ? { supervisorPath: rec.supervisorPath } : {}),
    ...(isPositiveInt(rec.helperPid) ? { helperPid: rec.helperPid } : {}),
    ...(isPositiveInt(rec.helperPgid) ? { helperPgid: rec.helperPgid } : {}),
    ...(isNonEmptyStr(rec.helperStartTime) ? { helperStartTime: rec.helperStartTime } : {}),
    ...(isNonEmptyStr(rec.helperPath) ? { helperPath: rec.helperPath } : {}),
  }
}

/**
 * Read and classify `active-teardown.json`, distinguishing genuine file absence (`absent`)
 * from malformed, truncated, phase-incomplete, or unreadable files (`invalid`).
 * @param recordPath - absolute `active-teardown.json` path.
 * @param ops - filesystem reader seam.
 * @returns classified teardown record read result.
 */
export async function readActiveTeardownRecord(
  recordPath: string,
  ops: Pick<TeardownPlatformOps, 'readFileUtf8'>,
): Promise<ActiveTeardownReadResult> {
  let raw: string | undefined
  try {
    raw = await ops.readFileUtf8(recordPath)
  } catch (error: unknown) {
    return { status: 'invalid', detail: `unreadable active-teardown record: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (raw === undefined) {
    return { status: 'absent' }
  }
  const parsed = parseActiveTeardownRecord(raw)
  if (parsed === undefined) {
    return { status: 'invalid', detail: 'malformed or phase-incomplete active-teardown record' }
  }
  return { status: 'ok', record: parsed }
}

function isPgidAliveAndActive(
  pgid: number | undefined,
  retiredPgids: Set<number>,
  ops: Pick<TeardownPlatformOps, 'probeProcessGroupAlive'>,
): boolean {
  if (pgid === undefined || retiredPgids.has(pgid)) return false
  const alive = ops.probeProcessGroupAlive(pgid)
  if (!alive) retiredPgids.add(pgid)
  return alive
}

function matchesExpectedIdentity(
  probe: ProcessIdentityProbe | undefined,
  expectedPgid: number | undefined,
  expectedStartTime: string | undefined,
  expectedPath: string | undefined,
  requireRecoveryFds: boolean,
): boolean {
  if (probe === undefined || !probe.alive || !probe.codeSignValid) return false
  if (expectedPgid !== undefined && probe.pgid !== expectedPgid) return false
  if (expectedStartTime !== undefined && probe.startTime !== expectedStartTime) return false
  if (expectedPath !== undefined && probe.executablePath !== expectedPath) return false
  if (requireRecoveryFds && (probe.holdsLeaseFd !== true || probe.holdsTokenFd !== true)) return false
  return true
}

type RemoveArtifactsOutcome =
  | { readonly status: 'removed' }
  | { readonly status: 'fsync-failed-after-unlink'; readonly detail: string }
  | { readonly status: 'failed' }

/**
 * Remove `active-teardown.json` and the run's token file ONLY when the record on disk still
 * matches `expectedRunId` immediately before EVERY unlink. Distinguishes a trailing directory
 * `fsync` failure AFTER a verified `runId`-matched unlink from a missing/replaced record.
 */
async function removeRunIdMatchedArtifacts(
  recordPath: string,
  expectedRunId: string,
  tokenPath: string,
  ops: Pick<TeardownPlatformOps, 'readFileUtf8' | 'unlinkIfExists' | 'fsyncDirectory'>,
): Promise<RemoveArtifactsOutcome> {
  try {
    const beforeToken = await readActiveTeardownRecord(recordPath, ops)
    if (beforeToken.status !== 'ok' || beforeToken.record.runId !== expectedRunId) return { status: 'failed' }
    await ops.unlinkIfExists(tokenPath)

    /* Re-verify runId immediately before unlinking recordPath so a concurrently replaced run-2 is NEVER deleted! */
    const beforeRecord = await readActiveTeardownRecord(recordPath, ops)
    if (beforeRecord.status !== 'ok' || beforeRecord.record.runId !== expectedRunId) return { status: 'failed' }
    await ops.unlinkIfExists(recordPath)
  } catch {
    return { status: 'failed' }
  }
  try {
    await ops.fsyncDirectory(dirname(recordPath))
    return { status: 'removed' }
  } catch (error: unknown) {
    return {
      status: 'fsync-failed-after-unlink',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Optional durability handoff hook executed after physical teardown confirms and before `active-teardown.json` is unlinked. */
export interface TeardownHandoffOptions {
  /** Durable proof callback (e.g. writing `pending-confirmations/<runId>.json`) that must succeed before record removal. */
  readonly onBeforeRemoveRecord?: (record: ActiveTeardownRecord) => Promise<void>
}

/**
 * Execute live-owner teardown for an active assistance run within one shared monotonic deadline.
 * Validates fresh process + PGID identity immediately before every `SIGSTOP`, `SIGTERM`, and
 * delayed `SIGKILL`, retires each PGID permanently once observed absent (`ESRCH`), requires
 * confirmed stopped/exited supervisor state before descendant reconciliation, never signals
 * ambiguous same-UID `tokenFd` readers or incomplete scans, runs any durable handoff callback
 * BEFORE removing `active-teardown.json`, and enforces the monotonic deadline after every
 * blocking scan before `runId`-matched cleanup.
 * @param recordPath - path to `active-teardown.json`.
 * @param record - active run teardown record.
 * @param budget - shared monotonic deadline and grace timing.
 * @param ops - injectable OS and filesystem probes.
 * @param options - optional pre-removal durability handoff hook.
 * @returns structured {@link TeardownResult}.
 */
export async function teardownLiveAssistRun(
  recordPath: string,
  record: ActiveTeardownRecord,
  budget: { readonly deadlineMs: number; readonly shutdownGraceMs: number },
  ops: TeardownPlatformOps,
  options?: TeardownHandoffOptions,
): Promise<TeardownResult> {
  if (parseActiveTeardownRecord(JSON.stringify(record)) === undefined) {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'invalid or phase-incomplete teardown record; refusing teardown',
    }
  }

  const signalsSent: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  const retiredPgids = new Set<number>()
  let unpublishedQuiescent = false

  const sendChecked = (
    targetPid: number,
    expectedPgid: number | undefined,
    signalTarget: number,
    expectedStartTime: string | undefined,
    expectedPath: string | undefined,
    signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL',
    requireRecoveryFds: boolean,
  ): boolean => {
    if (expectedPgid !== undefined && retiredPgids.has(expectedPgid)) return false
    if (ops.nowMs() > budget.deadlineMs) return false
    const probe = ops.inspectProcess(targetPid, { tokenDev: record.tokenDev, tokenInode: record.tokenInode })
    if (ops.nowMs() > budget.deadlineMs) return false
    if (!matchesExpectedIdentity(probe, expectedPgid, expectedStartTime, expectedPath, requireRecoveryFds)) {
      return false
    }
    const rc = ops.signalProcess(signalTarget, signal)
    if (rc === 'ok') {
      signalsSent.push({ target: signalTarget, signal })
      return true
    }
    if (expectedPgid !== undefined && signalTarget === -expectedPgid) {
      retiredPgids.add(expectedPgid)
    }
    return false
  }

  if (record.phase === 'helper-published') {
    const graceEnd = Math.min(budget.deadlineMs, ops.nowMs() + budget.shutdownGraceMs)
    if (record.helperPid !== undefined && record.helperPgid !== undefined
      && isPgidAliveAndActive(record.helperPgid, retiredPgids, ops)) {
      sendChecked(record.helperPid, record.helperPgid, -record.helperPgid, record.helperStartTime, record.helperPath, 'SIGTERM', false)
    }
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined
      && isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)) {
      sendChecked(record.supervisorPid, record.supervisorPgid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGTERM', false)
    }

    while (ops.nowMs() < graceEnd) {
      const helperAlive = isPgidAliveAndActive(record.helperPgid, retiredPgids, ops)
      const supAlive = isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)
      if (!helperAlive && !supAlive) break
      await ops.sleep(20)
    }

    /* Per-target SIGKILL only if PGID was NEVER observed absent, is still alive, AND fresh identity + PGID still match. */
    if (record.helperPid !== undefined && record.helperPgid !== undefined
      && isPgidAliveAndActive(record.helperPgid, retiredPgids, ops)) {
      sendChecked(record.helperPid, record.helperPgid, -record.helperPgid, record.helperStartTime, record.helperPath, 'SIGKILL', false)
    }
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined
      && isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)) {
      sendChecked(record.supervisorPid, record.supervisorPgid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGKILL', false)
    }
  } else {
    /* pending-spawn or supervisor-spawned: require observed stopped/exited supervisor before group escalation! */
    let supervisorFrozenOrGone = record.supervisorPid === undefined
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined) {
      if (!isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)) {
        supervisorFrozenOrGone = true
      } else {
        const stoppedSent = sendChecked(
          record.supervisorPid,
          record.supervisorPgid,
          record.supervisorPid,
          record.supervisorStartTime,
          record.supervisorPath,
          'SIGSTOP',
          false,
        )
        if (stoppedSent) {
          const freezeLimit = Math.min(budget.deadlineMs, ops.nowMs() + 200)
          while (ops.nowMs() <= freezeLimit) {
            const state = ops.waitpidNoHang(record.supervisorPid)
            if (state === 'stopped' || state === 'exited' || state === 'echild') {
              supervisorFrozenOrGone = true
              break
            }
            if (ops.nowMs() + 10 > freezeLimit) break
            await ops.sleep(10)
          }
        }
        /* NEVER escalate to group SIGKILL when supervisor stop was never confirmed! */
        if (supervisorFrozenOrGone && isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)) {
          sendChecked(record.supervisorPid, record.supervisorPgid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGKILL', false)
        }
      }
    }

    if (!supervisorFrozenOrGone) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent: false,
        ambiguousHoldersDetected: false,
        signalsSent,
        reason: 'supervisor did not reach confirmed stopped state; refusing group escalation and keeping admission blocked',
      }
    }

    const scanBefore = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
    if (ops.nowMs() > budget.deadlineMs) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent: false,
        ambiguousHoldersDetected: false,
        signalsSent,
        reason: 'live teardown exceeded monotonic deadline during token holder scan',
      }
    }
    if (scanBefore.complete && scanBefore.holders.length === 0) {
      unpublishedQuiescent = true
    } else if (scanBefore.complete) {
      for (const holder of scanBefore.holders) {
        if (!holder.verifiedAssistBinary || !holder.holdsLeaseFd) continue
        sendChecked(holder.pid, holder.pgid, -holder.pgid, holder.startTime, holder.executablePath, 'SIGKILL', true)
      }
    }
  }

  /* Final verification barrier: child waitpid exited/echild, PGIDs retired/ESRCH,
     complete zero-holder scan, sentinelReadFd EOF, AND within budget. */
  const supWaitState = record.supervisorPid !== undefined ? ops.waitpidNoHang(record.supervisorPid) : 'echild'
  const supChildStillRunning = supWaitState === 'running' || supWaitState === 'stopped'
  const supStillAlive = supChildStillRunning || isPgidAliveAndActive(record.supervisorPgid, retiredPgids, ops)
  const helperStillAlive = isPgidAliveAndActive(record.helperPgid, retiredPgids, ops)
  const finalScan = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
  const ambiguous = finalScan.holders.some(h => !h.verifiedAssistBinary || !h.holdsLeaseFd)
  const sentinelEof = await ops.probeSentinelEof()

  if (ops.nowMs() > budget.deadlineMs) {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent,
      ambiguousHoldersDetected: ambiguous,
      signalsSent,
      reason: 'live teardown exceeded monotonic deadline before final verification completed',
    }
  }

  if (supStillAlive || helperStillAlive || !finalScan.complete || finalScan.holders.length > 0 || !sentinelEof) {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent,
      ambiguousHoldersDetected: ambiguous,
      signalsSent,
      reason: ambiguous
        ? 'ambiguous same-UID tokenFd reader detected; refusing to signal and keeping admission blocked'
        : !sentinelEof
          ? 'sentinelReadFd EOF not observed; descendant writer may still exist'
          : !finalScan.complete
            ? 'incomplete token holder scan; keeping admission blocked'
            : 'process group or token holder still active',
    }
  }

  if (options?.onBeforeRemoveRecord !== undefined) {
    try {
      await options.onBeforeRemoveRecord(record)
    } catch (error: unknown) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent,
        ambiguousHoldersDetected: false,
        signalsSent,
        reason: `durable teardown handoff failed before removing active-teardown.json: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (ops.nowMs() > budget.deadlineMs) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent,
        ambiguousHoldersDetected: false,
        signalsSent,
        reason: 'live teardown exceeded monotonic deadline during durable handoff',
      }
    }
  }

  const removeRes = await removeRunIdMatchedArtifacts(recordPath, record.runId, record.tokenPath, ops)
  if (removeRes.status === 'fsync-failed-after-unlink') {
    return {
      confirmed: false,
      removedRecord: false,
      postUnlinkDirSyncFailed: true,
      unpublishedQuiescent,
      ambiguousHoldersDetected: false,
      signalsSent,
      reason: `active-teardown.json unlinked for run '${record.runId}', but trailing directory fsync failed: ${removeRes.detail}`,
    }
  }
  if (removeRes.status !== 'removed') {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent,
      ambiguousHoldersDetected: false,
      signalsSent,
      reason: 'teardown record could not be removed or was replaced by a newer runId',
    }
  }

  return {
    confirmed: true,
    removedRecord: true,
    unpublishedQuiescent,
    ambiguousHoldersDetected: false,
    signalsSent,
    reason: 'live teardown confirmed',
  }
}

/**
 * Replacement Companion startup reconciliation when `active-teardown.json` survives a crash or 5 s exit.
 * Distinguishes genuinely absent records from malformed/unreadable records (failing closed on any invalid
 * record), retires PGIDs permanently on first `ESRCH`, refuses to signal during incomplete scans or PGID
 * mismatches, enforces one monotonic deadline across every blocking scan, runs any durable handoff
 * callback BEFORE removing `active-teardown.json`, and removes `active-teardown.json` ONLY when `runId`
 * still matches and cleanup succeeds.
 * @param recordPath - path to `active-teardown.json`.
 * @param attemptBudgetMs - bounded duration per reconciliation attempt (`replacementReconcileAttemptMs`).
 * @param ops - injectable OS and filesystem probes.
 * @param options - optional pre-removal durability handoff hook.
 * @returns structured {@link TeardownResult}.
 */
export async function reconcileReplacementTeardown(
  recordPath: string,
  attemptBudgetMs: number,
  ops: TeardownPlatformOps,
  options?: TeardownHandoffOptions,
): Promise<TeardownResult> {
  const deadlineMs = ops.nowMs() + attemptBudgetMs
  const readRes = await readActiveTeardownRecord(recordPath, ops)
  if (ops.nowMs() > deadlineMs) {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'replacement reconciliation timed out during initial record read; keeping admission blocked fail-closed',
    }
  }
  if (readRes.status === 'absent') {
    return {
      confirmed: true,
      removedRecord: false,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'no active teardown record present',
    }
  }
  if (readRes.status === 'invalid') {
    return {
      confirmed: false,
      removedRecord: false,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: `${readRes.detail}; keeping admission blocked fail-closed`,
    }
  }

  const record = readRes.record
  const signalsSent: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  const retiredPgids = new Set<number>()

  while (ops.nowMs() <= deadlineMs) {
    const scan = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
    if (ops.nowMs() > deadlineMs) break

    const ambiguous = scan.holders.some(h => !h.verifiedAssistBinary || !h.holdsLeaseFd)
    if (ambiguous) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent: false,
        ambiguousHoldersDetected: true,
        signalsSent,
        reason: 'ambiguous same-UID tokenFd reader kept unresolved; admission remains blocked fail-closed',
      }
    }

    /* NEVER signal any process group while holder scan is incomplete! */
    if (!scan.complete) {
      if (ops.nowMs() + 25 > deadlineMs) break
      await ops.sleep(25)
      continue
    }

    for (const holder of scan.holders) {
      if (ops.nowMs() > deadlineMs) break
      if (retiredPgids.has(holder.pgid)) continue
      const probe = ops.inspectProcess(holder.pid, { tokenDev: record.tokenDev, tokenInode: record.tokenInode })
      if (ops.nowMs() > deadlineMs) break
      if (matchesExpectedIdentity(probe, holder.pgid, holder.startTime, holder.executablePath, true)) {
        const rc = ops.signalProcess(-holder.pgid, 'SIGKILL')
        if (rc === 'ok') signalsSent.push({ target: -holder.pgid, signal: 'SIGKILL' })
        else retiredPgids.add(holder.pgid)
      }
    }
    if (ops.nowMs() > deadlineMs) break

    const checkAndKillPgid = (
      pid: number | undefined,
      pgid: number | undefined,
      startTime: string | undefined,
      exePath: string | undefined,
    ): boolean => {
      if (ops.nowMs() > deadlineMs) return true
      if (!isPgidAliveAndActive(pgid, retiredPgids, ops)) return false
      if (ops.nowMs() > deadlineMs) return true
      if (pid !== undefined && pgid !== undefined) {
        const probe = ops.inspectProcess(pid, { tokenDev: record.tokenDev, tokenInode: record.tokenInode })
        if (ops.nowMs() > deadlineMs) return true
        if (matchesExpectedIdentity(probe, pgid, startTime, exePath, true)) {
          const rc = ops.signalProcess(-pgid, 'SIGKILL')
          if (rc === 'ok') signalsSent.push({ target: -pgid, signal: 'SIGKILL' })
          else retiredPgids.add(pgid)
        }
      }
      if (ops.nowMs() > deadlineMs) return true
      return isPgidAliveAndActive(pgid, retiredPgids, ops)
    }

    const supAlive = checkAndKillPgid(
      record.supervisorPid,
      record.supervisorPgid,
      record.supervisorStartTime,
      record.supervisorPath,
    )
    if (ops.nowMs() > deadlineMs) break
    const helperAlive = checkAndKillPgid(
      record.helperPid,
      record.helperPgid,
      record.helperStartTime,
      record.helperPath,
    )
    if (ops.nowMs() > deadlineMs) break

    const allLocks = [record.canonicalLockPath, ...record.legacyLockPaths]
    let locksClean = true
    for (const lockPath of allLocks) {
      if (!(await ops.probeFlockFree(lockPath))) {
        locksClean = false
        break
      }
      if (ops.nowMs() > deadlineMs) {
        locksClean = false
        break
      }
    }

    if (ops.nowMs() > deadlineMs) break

    const pgidsClear = record.phase === 'pending-spawn' && record.supervisorPgid === undefined
      ? !helperAlive
      : !supAlive && !helperAlive

    if (scan.holders.length === 0 && pgidsClear && locksClean) {
      if (options?.onBeforeRemoveRecord !== undefined) {
        try {
          await options.onBeforeRemoveRecord(record)
        } catch (error: unknown) {
          return {
            confirmed: false,
            removedRecord: false,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent,
            reason: `durable teardown handoff failed before removing active-teardown.json: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
        if (ops.nowMs() > deadlineMs) {
          break
        }
      }
      const removeRes = await removeRunIdMatchedArtifacts(recordPath, record.runId, record.tokenPath, ops)
      if (ops.nowMs() > deadlineMs) {
        break
      }
      if (removeRes.status === 'fsync-failed-after-unlink') {
        return {
          confirmed: false,
          removedRecord: false,
          postUnlinkDirSyncFailed: true,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent,
          reason: `replacement reconciliation unlinked active-teardown.json for run '${record.runId}', but trailing directory fsync failed: ${removeRes.detail}`,
        }
      }
      if (removeRes.status !== 'removed') {
        return {
          confirmed: false,
          removedRecord: false,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent,
          reason: 'replacement reconciliation could not remove record or runId was concurrently replaced',
        }
      }
      return {
        confirmed: true,
        removedRecord: true,
        unpublishedQuiescent: record.phase === 'pending-spawn',
        ambiguousHoldersDetected: false,
        signalsSent,
        reason: 'replacement reconciliation confirmed',
      }
    }

    if (ops.nowMs() + 25 > deadlineMs) break
    await ops.sleep(25)
  }

  return {
    confirmed: false,
    removedRecord: false,
    unpublishedQuiescent: false,
    ambiguousHoldersDetected: false,
    signalsSent,
    reason: 'replacement reconciliation timed out within replacementReconcileAttemptMs; admission remains blocked fail-closed',
  }
}

/**
 * Exclusively create a unique run token file (`wx`, mode `0o600`) and return its open FD
 * alongside `(dev, ino)` metadata. Fails with `EEXIST` if the path already exists so an
 * existing inode is never silently reopened.
 * @param tokenPath - absolute `<OCTOPUS_APP_DATA>/assist-runs/<launchId>.token` path.
 * @returns open handle with descriptor, device, and inode identifiers.
 */
export async function createRunTokenFile(tokenPath: string): Promise<{
  readonly fd: number
  readonly dev: string
  readonly ino: string
  close(): Promise<void>
}> {
  await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 })
  const handle = await open(tokenPath, 'wx+', 0o600)
  try {
    await handle.writeFile('octopus-assist-run-token\n', 'utf8')
    await handle.sync()
    const info = await handle.stat({ bigint: true })
    return {
      fd: handle.fd,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      close: () => handle.close(),
    }
  } catch (error: unknown) {
    await handle.close()
    throw error
  }
}

/**
 * Compute the canonical `<appData>/assist-runs/pending-confirmations` directory path.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @returns absolute pending-confirmations directory path.
 */
export function pendingConfirmationsDir(canonicalAppDataDir: string): string {
  return join(canonicalAppDataDir, 'assist-runs', 'pending-confirmations')
}

/**
 * Compute one durable pending teardown confirmation record path for `runId`.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @param runId - unique run identifier.
 * @returns absolute pending confirmation JSON file path.
 */
export function pendingConfirmationPath(canonicalAppDataDir: string, runId: string): string {
  const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(pendingConfirmationsDir(canonicalAppDataDir), `${safeId}.json`)
}

/**
 * Durably publish owner proof of completed physical teardown (`write temp` -> `fsync` -> `rename` -> `fsync dir`)
 * so SQLite contention during `stop()` or crash recovery never permanently hides task history.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @param record - owner-confirmed physical teardown record.
 * @param ops - filesystem publication operations.
 */
export async function publishPendingTeardownConfirmation(
  canonicalAppDataDir: string,
  record: PendingTeardownConfirmationRecord,
  ops: Pick<TeardownPlatformOps, 'mkdir' | 'writeTempAndFsync' | 'renameAtomic' | 'fsyncDirectory'> = posixFsTeardownOps,
): Promise<void> {
  const target = pendingConfirmationPath(canonicalAppDataDir, record.runId)
  const dir = dirname(target)
  await ops.mkdir(dir)
  const tmp = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`
  await ops.writeTempAndFsync(tmp, `${JSON.stringify(record, null, 2)}\n`)
  await ops.renameAtomic(tmp, target)
  await ops.fsyncDirectory(dir)
}

/**
 * Strictly read and validate one durable pending confirmation proof for `expectedRunId`,
 * binding filename and parsed `runId` so corrupt or stale-run records are never mistaken
 * for valid owner evidence.
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @param expectedRunId - exact run identifier expected in both filename and JSON body.
 * @returns {@link PendingTeardownConfirmationReadResult}.
 */
export async function readPendingTeardownConfirmation(
  canonicalAppDataDir: string,
  expectedRunId: string,
): Promise<PendingTeardownConfirmationReadResult> {
  const filePath = pendingConfirmationPath(canonicalAppDataDir, expectedRunId)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if (isEnoent(error)) return { status: 'absent', path: filePath }
    return {
      status: 'invalid',
      path: filePath,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    return {
      status: 'invalid',
      path: filePath,
      detail: `malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'invalid', path: filePath, detail: 'proof JSON must be an object' }
  }
  const obj = parsed as Record<string, unknown>
  if (
    obj.schemaVersion !== 1
    || typeof obj.runId !== 'string' || obj.runId.length === 0
    || typeof obj.sessionId !== 'string' || obj.sessionId.length === 0
    || typeof obj.physicalTeardownConfirmedAtMs !== 'number'
    || !Number.isFinite(obj.physicalTeardownConfirmedAtMs)
    || (obj.dshHome !== undefined && (typeof obj.dshHome !== 'string' || obj.dshHome.length === 0))
  ) {
    return { status: 'invalid', path: filePath, detail: 'proof JSON failed required field validation' }
  }
  if (obj.runId !== expectedRunId) {
    return {
      status: 'invalid',
      path: filePath,
      detail: `proof runId '${obj.runId}' does not match expected runId '${expectedRunId}'`,
    }
  }
  return {
    status: 'ok',
    path: filePath,
    record: {
      schemaVersion: 1,
      runId: obj.runId,
      sessionId: obj.sessionId,
      physicalTeardownConfirmedAtMs: obj.physicalTeardownConfirmedAtMs,
      ...(typeof obj.dshHome === 'string' ? { dshHome: obj.dshHome } : {}),
    },
  }
}

/**
 * List all durable owner-confirmed pending SQLite teardown confirmations on disk whose
 * filename matches their parsed `runId` (excluding corrupt, partial, or mismatched files).
 * @param canonicalAppDataDir - canonical `$OCTOPUS_APP_DATA` directory.
 * @returns array of parsed pending confirmation records with their file paths.
 */
export async function listPendingTeardownConfirmations(
  canonicalAppDataDir: string,
): Promise<readonly { readonly path: string; readonly record: PendingTeardownConfirmationRecord }[]> {
  const dir = pendingConfirmationsDir(canonicalAppDataDir)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error: unknown) {
    if (isEnoent(error)) return []
    throw error
  }
  const out: Array<{ readonly path: string; readonly record: PendingTeardownConfirmationRecord }> = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const filePath = join(dir, name)
    let raw: string
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error: unknown) {
      if (isEnoent(error)) continue
      throw error
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const obj = parsed as Record<string, unknown>
      if (
        obj.schemaVersion === 1
        && typeof obj.runId === 'string' && obj.runId.length > 0
        && typeof obj.sessionId === 'string' && obj.sessionId.length > 0
        && typeof obj.physicalTeardownConfirmedAtMs === 'number'
        && Number.isFinite(obj.physicalTeardownConfirmedAtMs)
        && (obj.dshHome === undefined || (typeof obj.dshHome === 'string' && obj.dshHome.length > 0))
      ) {
        /* Filename MUST match the canonical safe filename for obj.runId so stale-run files are never consumed! */
        const expectedFileName = basename(pendingConfirmationPath(canonicalAppDataDir, obj.runId))
        if (name !== expectedFileName) continue
        out.push({
          path: filePath,
          record: {
            schemaVersion: 1,
            runId: obj.runId,
            sessionId: obj.sessionId,
            physicalTeardownConfirmedAtMs: obj.physicalTeardownConfirmedAtMs,
            ...(typeof obj.dshHome === 'string' ? { dshHome: obj.dshHome } : {}),
          },
        })
      }
    } catch {
      /* Ignore unreadable/partial temporary files. */
    }
  }
  return out
}

/**
 * Remove one committed pending teardown confirmation record and fsync its parent directory.
 * @param filePath - absolute path returned by {@link listPendingTeardownConfirmations}.
 * @param ops - filesystem operations.
 */
export async function removePendingTeardownConfirmation(
  filePath: string,
  ops: Pick<TeardownPlatformOps, 'unlinkIfExists' | 'fsyncDirectory'> = posixFsTeardownOps,
): Promise<void> {
  await ops.unlinkIfExists(filePath)
  try {
    await ops.fsyncDirectory(dirname(filePath))
  } catch (error: unknown) {
    if (!isEnoent(error)) throw error
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/* Desktop-assist run diagnostics: `<OCTOPUS_APP_DATA>/assist-runs/run-log.jsonl`. Each line records one launch
 * milestone (refusal, handshake result, Host event, supervisor exit, terminal result) so a failed run in the
 * installed app leaves its reason on disk. Entries carry codes, outcomes, and bounded diagnostic text only;
 * callers never pass task text, field values, or credentials. */

/** Byte size after which `run-log.jsonl` is rotated to `run-log.1.jsonl` (replacing any previous rotation). */
const RUN_LOG_ROTATE_BYTES = 512 * 1024
/** Maximum characters kept from any free-form `detail` value. */
const RUN_LOG_DETAIL_CHARS = 1_200

/** One diagnostic milestone of a desktop-assist launch. */
export interface AssistRunLogEntry {
  readonly stage:
    | 'launch-refused'
    | 'handshake-failed'
    | 'handshake-ready'
    | 'host-event'
    | 'supervisor-exit'
    | 'terminal'
  readonly runId?: string
  readonly sessionId?: string
  readonly appDisplayName?: string
  readonly mode?: 'guide' | 'edit'
  readonly code?: string
  readonly eventType?: string
  readonly outcome?: string
  readonly exitCode?: number
  readonly detail?: string
}

/**
 * Resolve the run log path inside a canonical app data directory.
 * @param appDataDir - canonical `OCTOPUS_APP_DATA` directory.
 * @returns absolute path of `assist-runs/run-log.jsonl`.
 */
export function assistRunLogPath(appDataDir: string): string {
  return join(appDataDir, 'assist-runs', 'run-log.jsonl')
}

/**
 * Append one entry with a wall-clock timestamp, rotating the file once it exceeds the size limit.
 * Write failures are swallowed: diagnostics never change launch or teardown behavior.
 * @param appDataDir - canonical `OCTOPUS_APP_DATA` directory, or `undefined` to skip logging.
 * @param entry - milestone to record; `detail` is truncated.
 * @param nowMs - wall-clock source in ms.
 */
export async function appendAssistRunLog(
  appDataDir: string | undefined,
  entry: AssistRunLogEntry,
  nowMs: () => number = Date.now,
): Promise<void> {
  if (appDataDir === undefined) return
  const path = assistRunLogPath(appDataDir)
  const line = `${JSON.stringify({
    atMs: nowMs(),
    ...entry,
    ...(entry.detail === undefined ? {} : { detail: entry.detail.slice(0, RUN_LOG_DETAIL_CHARS) }),
  })}\n`
  try {
    await mkdir(join(appDataDir, 'assist-runs'), { recursive: true, mode: 0o700 })
    const size = await stat(path).then(s => s.size, () => 0)
    if (size > RUN_LOG_ROTATE_BYTES) {
      await rename(path, join(appDataDir, 'assist-runs', 'run-log.1.jsonl'))
    }
    await appendFile(path, line, { mode: 0o600 })
  } catch (error: unknown) {
    /* error: diagnostics are best-effort; an unwritable log must not fail or delay the assistance run. */
    void error
  }
}

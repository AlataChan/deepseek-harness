/**
 * Shared 3-phase durable `active-teardown.json` publication, live-owner teardown,
 * and replacement Companion startup reconciliation for Octopus Desktop Assistance.
 * All OS probes and signals run through narrow injectable interfaces so orchestration,
 * fault injection, and identity checks are deterministically testable on macOS and Linux.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-teardown
 */

import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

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
}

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
  inspectProcess(pid: number): ProcessIdentityProbe | undefined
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
  readonly unpublishedQuiescent: boolean
  readonly ambiguousHoldersDetected: boolean
  readonly signalsSent: ReadonlyArray<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }>
  readonly reason: string
}

/** Compute the canonical `<appData>/assist-runs/active-teardown.json` path. */
export function activeTeardownPath(canonicalAppDataDir: string): string {
  return join(canonicalAppDataDir, 'assist-runs', 'active-teardown.json')
}

/** Compute the canonical `<appData>/assist-runs/<launchId>.token` path. */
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
  nowMs: () => Date.now(),
  sleep: (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) }),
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
  ops: Pick<TeardownPlatformOps, 'mkdir' | 'writeTempAndFsync' | 'renameAtomic' | 'fsyncDirectory' | 'unlinkIfExists'>,
): Promise<void> {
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

/**
 * Parse an `active-teardown.json` payload strictly, returning undefined on missing or malformed data.
 * @param raw - UTF-8 JSON content.
 * @returns parsed record or undefined.
 */
export function parseActiveTeardownRecord(raw: string | undefined): ActiveTeardownRecord | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const rec = parsed as Record<string, unknown>
  if (rec.schemaVersion !== 1 || typeof rec.runId !== 'string' || rec.runId === '') return undefined
  if (rec.phase !== 'pending-spawn' && rec.phase !== 'supervisor-spawned' && rec.phase !== 'helper-published') {
    return undefined
  }
  if (typeof rec.canonicalLockPath !== 'string' || typeof rec.tokenPath !== 'string') return undefined
  if (typeof rec.createdAtMs !== 'number' || typeof rec.tokenDev !== 'string' || typeof rec.tokenInode !== 'string') {
    return undefined
  }
  const legacyLockPaths = Array.isArray(rec.legacyLockPaths)
    ? rec.legacyLockPaths.filter((item): item is string => typeof item === 'string')
    : []
  return {
    schemaVersion: 1,
    runId: rec.runId,
    phase: rec.phase,
    createdAtMs: rec.createdAtMs,
    canonicalLockPath: rec.canonicalLockPath,
    legacyLockPaths,
    tokenPath: rec.tokenPath,
    tokenDev: rec.tokenDev,
    tokenInode: rec.tokenInode,
    ...(typeof rec.supervisorPid === 'number' ? { supervisorPid: rec.supervisorPid } : {}),
    ...(typeof rec.supervisorPgid === 'number' ? { supervisorPgid: rec.supervisorPgid } : {}),
    ...(typeof rec.supervisorStartTime === 'string' ? { supervisorStartTime: rec.supervisorStartTime } : {}),
    ...(typeof rec.supervisorPath === 'string' ? { supervisorPath: rec.supervisorPath } : {}),
    ...(typeof rec.helperPid === 'number' ? { helperPid: rec.helperPid } : {}),
    ...(typeof rec.helperPgid === 'number' ? { helperPgid: rec.helperPgid } : {}),
    ...(typeof rec.helperStartTime === 'string' ? { helperStartTime: rec.helperStartTime } : {}),
    ...(typeof rec.helperPath === 'string' ? { helperPath: rec.helperPath } : {}),
  }
}

function matchesExpectedIdentity(
  probe: ProcessIdentityProbe | undefined,
  expectedStartTime: string | undefined,
  expectedPath: string | undefined,
  requireRecoveryFds: boolean,
): boolean {
  if (probe === undefined || !probe.alive || !probe.codeSignValid) return false
  if (expectedStartTime !== undefined && probe.startTime !== expectedStartTime) return false
  if (expectedPath !== undefined && probe.executablePath !== expectedPath) return false
  if (requireRecoveryFds && (probe.holdsLeaseFd !== true || probe.holdsTokenFd !== true)) return false
  return true
}

/**
 * Remove `active-teardown.json` and the run's token file ONLY when the record on disk still
 * matches `expectedRunId`.
 */
async function removeRunIdMatchedArtifacts(
  recordPath: string,
  expectedRunId: string,
  tokenPath: string,
  ops: Pick<TeardownPlatformOps, 'readFileUtf8' | 'unlinkIfExists' | 'fsyncDirectory'>,
): Promise<boolean> {
  const current = parseActiveTeardownRecord(await ops.readFileUtf8(recordPath))
  if (current === undefined || current.runId !== expectedRunId) return false
  await ops.unlinkIfExists(tokenPath)
  await ops.unlinkIfExists(recordPath)
  await ops.fsyncDirectory(dirname(recordPath))
  return true
}

/**
 * Execute live-owner teardown for an active assistance run within one shared monotonic deadline.
 * Validates fresh process identity immediately before every `SIGSTOP`, `SIGTERM`, and delayed
 * `SIGKILL`, cancels per-target escalation on `-pgid` `ESRCH`, never signals ambiguous same-UID
 * `tokenFd` readers, and requires `-supervisorPgid` `ESRCH`, `-helperPgid` `ESRCH` (or confirmed
 * non-spawn / `unpublished-quiescent`), zero token holders, AND `sentinelReadFd` `EOF` before
 * `runId`-matched cleanup.
 * @param recordPath - path to `active-teardown.json`.
 * @param record - active run teardown record.
 * @param budget - shared monotonic deadline and grace timing.
 * @param ops - injectable OS and filesystem probes.
 * @returns structured {@link TeardownResult}.
 */
export async function teardownLiveAssistRun(
  recordPath: string,
  record: ActiveTeardownRecord,
  budget: { readonly deadlineMs: number; readonly shutdownGraceMs: number },
  ops: TeardownPlatformOps,
): Promise<TeardownResult> {
  const signalsSent: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  let unpublishedQuiescent = false

  const sendChecked = (
    targetPid: number,
    signalTarget: number,
    expectedStartTime: string | undefined,
    expectedPath: string | undefined,
    signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL',
    requireRecoveryFds: boolean,
  ): boolean => {
    const probe = ops.inspectProcess(targetPid)
    if (!matchesExpectedIdentity(probe, expectedStartTime, expectedPath, requireRecoveryFds)) {
      return false
    }
    const rc = ops.signalProcess(signalTarget, signal)
    if (rc === 'ok') {
      signalsSent.push({ target: signalTarget, signal })
      return true
    }
    return false
  }

  if (record.phase === 'helper-published') {
    /* Issue SIGTERM to helper group first, then supervisor group, with cancelable SIGKILL bounded by remaining deadline. */
    const graceEnd = Math.min(budget.deadlineMs, ops.nowMs() + budget.shutdownGraceMs)
    if (record.helperPid !== undefined && record.helperPgid !== undefined
      && ops.probeProcessGroupAlive(record.helperPgid)) {
      sendChecked(record.helperPid, -record.helperPgid, record.helperStartTime, record.helperPath, 'SIGTERM', false)
    }
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined
      && ops.probeProcessGroupAlive(record.supervisorPgid)) {
      sendChecked(record.supervisorPid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGTERM', false)
    }

    while (ops.nowMs() < graceEnd) {
      const helperAlive = record.helperPgid !== undefined && ops.probeProcessGroupAlive(record.helperPgid)
      const supAlive = record.supervisorPgid !== undefined && ops.probeProcessGroupAlive(record.supervisorPgid)
      if (!helperAlive && !supAlive) break
      await ops.sleep(20)
    }

    /* Per-target SIGKILL only if group is still alive AND fresh identity still matches. */
    if (record.helperPid !== undefined && record.helperPgid !== undefined
      && ops.probeProcessGroupAlive(record.helperPgid)) {
      sendChecked(record.helperPid, -record.helperPgid, record.helperStartTime, record.helperPath, 'SIGKILL', false)
    }
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined
      && ops.probeProcessGroupAlive(record.supervisorPgid)) {
      sendChecked(record.supervisorPid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGKILL', false)
    }
  } else {
    /* pending-spawn or supervisor-spawned: verify supervisorStartTime before SIGSTOP + WIFSTOPPED freeze,
       then SIGKILL frozen -supervisorPgid and terminate any verified tokenFd holders. */
    if (record.supervisorPid !== undefined && record.supervisorPgid !== undefined) {
      const stopped = sendChecked(
        record.supervisorPid,
        record.supervisorPid,
        record.supervisorStartTime,
        record.supervisorPath,
        'SIGSTOP',
        false,
      )
      if (stopped) {
        const freezeLimit = Math.min(budget.deadlineMs, ops.nowMs() + 200)
        while (ops.nowMs() < freezeLimit) {
          const state = ops.waitpidNoHang(record.supervisorPid)
          if (state === 'stopped' || state === 'exited' || state === 'echild') break
          await ops.sleep(10)
        }
      }
      if (ops.probeProcessGroupAlive(record.supervisorPgid)) {
        sendChecked(record.supervisorPid, -record.supervisorPgid, record.supervisorStartTime, record.supervisorPath, 'SIGKILL', false)
      }
    }

    const scanBefore = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
    if (scanBefore.complete && scanBefore.holders.length === 0) {
      unpublishedQuiescent = true
    } else if (scanBefore.complete) {
      for (const holder of scanBefore.holders) {
        /* NEVER signal ambiguous same-UID readers that are not verified assist binaries holding lease.fd! */
        if (!holder.verifiedAssistBinary || !holder.holdsLeaseFd) continue
        sendChecked(holder.pid, -holder.pgid, holder.startTime, holder.executablePath, 'SIGKILL', true)
      }
    }
  }

  /* Final verification barrier: both PGIDs ESRCH, complete zero-holder scan, and sentinelReadFd EOF. */
  const supStillAlive = record.supervisorPgid !== undefined && ops.probeProcessGroupAlive(record.supervisorPgid)
  const helperStillAlive = record.helperPgid !== undefined && ops.probeProcessGroupAlive(record.helperPgid)
  const finalScan = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
  const ambiguous = finalScan.holders.some(h => !h.verifiedAssistBinary || !h.holdsLeaseFd)
  const sentinelEof = await ops.probeSentinelEof()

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

  const removed = await removeRunIdMatchedArtifacts(recordPath, record.runId, record.tokenPath, ops)
  return {
    confirmed: true,
    removedRecord: removed,
    unpublishedQuiescent,
    ambiguousHoldersDetected: false,
    signalsSent,
    reason: 'live teardown confirmed',
  }
}

/**
 * Replacement Companion startup reconciliation when `active-teardown.json` survives a crash or 5 s exit.
 * Runs bounded `attemptBudgetMs` retry cycles using non-parent OS probes (never `waitpid` `ECHILD`),
 * handles `ENOENT` unlinked token files via PGID + vnode checks, verifies signed identity + `lease.fd`
 * + `tokenFd` before signalling, refuses to signal ambiguous same-UID readers, and verifies clean
 * canonical + legacy `flock` probes before `runId`-matched record removal.
 * @param recordPath - path to `active-teardown.json`.
 * @param attemptBudgetMs - bounded duration per reconciliation attempt (`replacementReconcileAttemptMs`).
 * @param ops - injectable OS and filesystem probes.
 * @returns structured {@link TeardownResult}.
 */
export async function reconcileReplacementTeardown(
  recordPath: string,
  attemptBudgetMs: number,
  ops: TeardownPlatformOps,
): Promise<TeardownResult> {
  const record = parseActiveTeardownRecord(await ops.readFileUtf8(recordPath))
  if (record === undefined) {
    return {
      confirmed: true,
      removedRecord: false,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'no active teardown record present',
    }
  }

  const signalsSent: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  const deadlineMs = ops.nowMs() + attemptBudgetMs

  while (ops.nowMs() <= deadlineMs) {
    const scan = await ops.scanTokenHolders(record.tokenPath, record.tokenDev, record.tokenInode)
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

    if (scan.complete) {
      for (const holder of scan.holders) {
        const probe = ops.inspectProcess(holder.pid)
        if (matchesExpectedIdentity(probe, holder.startTime, holder.executablePath, true)) {
          const rc = ops.signalProcess(-holder.pgid, 'SIGKILL')
          if (rc === 'ok') signalsSent.push({ target: -holder.pgid, signal: 'SIGKILL' })
        }
      }
    }

    /* Terminate surviving verified PGIDs even if token file was already unlinked (ENOENT). */
    const checkAndKillPgid = (
      pid: number | undefined,
      pgid: number | undefined,
      startTime: string | undefined,
      exePath: string | undefined,
    ): boolean => {
      if (pgid === undefined || !ops.probeProcessGroupAlive(pgid)) return false
      if (pid !== undefined) {
        const probe = ops.inspectProcess(pid)
        if (matchesExpectedIdentity(probe, startTime, exePath, true)) {
          const rc = ops.signalProcess(-pgid, 'SIGKILL')
          if (rc === 'ok') signalsSent.push({ target: -pgid, signal: 'SIGKILL' })
        }
      }
      return ops.probeProcessGroupAlive(pgid)
    }

    const supAlive = checkAndKillPgid(
      record.supervisorPid,
      record.supervisorPgid,
      record.supervisorStartTime,
      record.supervisorPath,
    )
    const helperAlive = checkAndKillPgid(
      record.helperPid,
      record.helperPgid,
      record.helperStartTime,
      record.helperPath,
    )

    const allLocks = [record.canonicalLockPath, ...record.legacyLockPaths]
    let locksClean = true
    for (const lockPath of allLocks) {
      if (!(await ops.probeFlockFree(lockPath))) {
        locksClean = false
        break
      }
    }

    const pgidsClear = record.phase === 'pending-spawn' && record.supervisorPgid === undefined
      ? !helperAlive
      : !supAlive && !helperAlive

    if (scan.complete && scan.holders.length === 0 && pgidsClear && locksClean) {
      const removed = await removeRunIdMatchedArtifacts(recordPath, record.runId, record.tokenPath, ops)
      return {
        confirmed: true,
        removedRecord: removed,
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
 * Create a unique run token file and return its open FD alongside `(dev, ino)` metadata.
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
  await writeFile(tokenPath, 'octopus-assist-run-token\n', { mode: 0o600 })
  const handle = await open(tokenPath, 'r')
  const info = await handle.stat({ bigint: true })
  return {
    fd: handle.fd,
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    close: () => handle.close(),
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

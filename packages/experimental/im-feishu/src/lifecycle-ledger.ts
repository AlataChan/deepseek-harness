/**
 * Durable boot/heartbeat lifecycle sentinel with unclean-exit (`SIGKILL`/OOM)
 * detection and Linux cgroup/disk pressure snapshots for the M1 single-daemon gateway.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/lifecycle-ledger
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, statfs, writeFile } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { z } from 'zod'

/** Validated configuration for the lifecycle sentinel and resource pressure checks. */
export const lifecycleLedgerConfigSchema = z.object({
  /** Ledger filename stored inside the daemon's ingress state directory. */
  ledgerFileName: z.string().min(1).default('lifecycle-ledger.json'),
  /** Interval between persisted heartbeat and resource pressure refreshes. */
  heartbeatIntervalMs: z.number().int().positive().max(3_600_000).default(15_000),
  /** Maximum historical boots retained in the ledger. */
  maxBootHistory: z.number().int().positive().max(200).default(20),
  /** Cgroup memory usage ratio at or above which `memoryPressure` is flagged. */
  memoryPressureRatio: z.number().gt(0).lte(1).default(0.85),
  /** Free disk byte floor below which `diskPressure` is flagged. */
  diskPressureMinFreeBytes: z.number().int().nonnegative().default(100 * 1024 * 1024),
  /** Disk utilization ratio at or above which `diskPressure` is flagged. */
  diskPressureMaxUsedRatio: z.number().gt(0).lte(1).default(0.90),
  /** Cgroup filesystem mount point inspected for memory accounting on Linux. */
  cgroupRoot: z.string().min(1).default('/sys/fs/cgroup'),
}).strict()

/** Raw lifecycle ledger configuration before default resolution. */
export type LifecycleLedgerRawConfig = z.input<typeof lifecycleLedgerConfigSchema>
/** Resolved lifecycle ledger configuration. */
export type LifecycleLedgerConfig = z.output<typeof lifecycleLedgerConfigSchema>

const resourceSnapshotSchema = z.object({
  sampledAt: z.string().min(1),
  processRssBytes: z.number().int().nonnegative(),
  cgroupMemoryBytes: z.number().int().nonnegative().nullable(),
  cgroupMemoryMaxBytes: z.number().int().positive().nullable(),
  cgroupMemoryRatio: z.number().min(0).nullable(),
  cgroupOomKills: z.number().int().nonnegative().nullable(),
  diskFreeBytes: z.number().int().nonnegative().nullable(),
  diskTotalBytes: z.number().int().positive().nullable(),
  diskUsedRatio: z.number().min(0).max(1).nullable(),
  memoryPressure: z.boolean(),
  diskPressure: z.boolean(),
}).strict()

/** Point-in-time process RSS, cgroup memory/OOM, and state-volume disk pressure sample. */
export type ResourceSnapshot = z.infer<typeof resourceSnapshotSchema>

const bootRecordSchema = z.object({
  bootId: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  lastHeartbeatAt: z.string().min(1),
  state: z.enum(['starting', 'ready', 'stopping', 'stopped']),
  exitCode: z.number().int().nullable(),
  cleanShutdown: z.boolean(),
  resources: resourceSnapshotSchema,
}).strict()

/** Lifecycle record for one daemon boot lifetime. */
export type LifecycleBootRecord = z.infer<typeof bootRecordSchema>

const uncleanExitRecordSchema = z.object({
  bootId: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  lastHeartbeatAt: z.string().min(1),
  lastState: z.enum(['starting', 'ready', 'stopping', 'stopped']),
  detectedAt: z.string().min(1),
  previousOomKills: z.number().int().nonnegative().nullable(),
  currentOomKills: z.number().int().nonnegative().nullable(),
}).strict()

/** Summary of a prior boot that exited without completing graceful shutdown. */
export type UncleanExitRecord = z.infer<typeof uncleanExitRecordSchema>

const persistedLedgerSchema = z.object({
  schemaVersion: z.literal(1),
  currentBoot: bootRecordSchema,
  uncleanExitDetected: z.boolean(),
  uncleanExitCount: z.number().int().nonnegative(),
  lastUncleanExit: uncleanExitRecordSchema.nullable(),
  recentBoots: z.array(bootRecordSchema),
}).strict()

/** Immutable redacted lifecycle ledger snapshot exposed via the read-only operator socket. */
export type LifecycleLedgerSnapshot = z.infer<typeof persistedLedgerSchema>

/** Cgroup memory and OOM counter snapshot. */
export interface CgroupMemoryReading {
  readonly memoryBytes: number | null
  readonly maxBytes: number | null
  readonly oomKills: number | null
}

/** Disk capacity snapshot for the daemon state directory. */
export interface DiskSpaceReading {
  readonly freeBytes: number | null
  readonly totalBytes: number | null
}

/** Injectable probes for deterministic lifecycle tests. */
export interface LifecycleLedgerProbes {
  readonly now?: (() => Date) | undefined
  readonly pid?: number | undefined
  readonly bootId?: string | undefined
  readonly sampleMemoryRss?: (() => number) | undefined
  readonly readCgroup?: ((cgroupRoot: string) => Promise<CgroupMemoryReading>) | undefined
  readonly readDisk?: ((stateDirectory: string) => Promise<DiskSpaceReading>) | undefined
}

async function readOptionalNumber(path: string): Promise<number | null> {
  try {
    const raw = (await readFile(path, 'utf8')).trim()
    if (raw === '' || raw === 'max') return null
    if (!/^[0-9]+$/.test(raw)) return null
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  } catch (error) {
    // Non-Linux hosts or unmounted cgroup trees simply report null metrics.
    if (error instanceof Error) return null
    return null
  }
}

async function readOptionalOomKills(path: string): Promise<number | null> {
  try {
    const text = await readFile(path, 'utf8')
    for (const line of text.split('\n')) {
      const [key, value] = line.trim().split(/\s+/)
      if (key === 'oom_kill' && value !== undefined && /^[0-9]+$/.test(value)) {
        const parsed = Number(value)
        return Number.isSafeInteger(parsed) ? parsed : null
      }
    }
    return null
  } catch (error) {
    // Missing memory.events outside cgroup v2 reports null.
    if (error instanceof Error) return null
    return null
  }
}

async function resolveOwnCgroupDir(
  cgroupRoot: string,
  procCgroupPath: string,
  version: 'v2' | 'v1-memory',
): Promise<string> {
  const rootResolved = resolvePath(version === 'v2' ? cgroupRoot : join(cgroupRoot, 'memory'))
  let content: string
  try {
    content = await readFile(procCgroupPath, 'utf8')
  } catch (error) {
    // Non-Linux hosts or inaccessible /proc/self/cgroup fall back to the mounted cgroup root.
    if (error instanceof Error) return rootResolved
    return rootResolved
  }
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const firstColon = line.indexOf(':')
    const secondColon = firstColon >= 0 ? line.indexOf(':', firstColon + 1) : -1
    if (firstColon < 0 || secondColon < 0) continue
    const hierarchy = line.slice(0, firstColon)
    const controllers = line.slice(firstColon + 1, secondColon)
    const relativeRaw = line.slice(secondColon + 1)
    const matches = version === 'v2'
      ? hierarchy === '0' && controllers === ''
      : controllers.split(',').includes('memory')
    if (!matches) continue
    const rel = relativeRaw.replace(/^\/+/, '')
    if (rel.length === 0) return rootResolved
    const candidate = resolvePath(rootResolved, rel)
    if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}/`)) return rootResolved
    const probeFile = version === 'v2' ? 'memory.current' : 'memory.usage_in_bytes'
    if (await readOptionalNumber(join(candidate, probeFile)) !== null) return candidate
  }
  return rootResolved
}

/**
 * Sample the current process's own cgroup v2 (or v1 fallback) memory accounting and OOM kill counts.
 * Resolves the daemon's service cgroup from `/proc/self/cgroup` under `cgroupRoot`, falling back to
 * `cgroupRoot` when running at the cgroup namespace root or without procfs.
 *
 * @param cgroupRoot - Mounted cgroup root directory (typically `/sys/fs/cgroup`).
 * @param procCgroupPath - Procfs cgroup descriptor path (defaults to `/proc/self/cgroup`).
 * @returns Unit-scoped cgroup memory bytes, configured max bytes, and OOM kill count when available.
 */
export async function readCgroupMemory(
  cgroupRoot = '/sys/fs/cgroup',
  procCgroupPath = '/proc/self/cgroup',
): Promise<CgroupMemoryReading> {
  const v2Dir = await resolveOwnCgroupDir(cgroupRoot, procCgroupPath, 'v2')
  const v2Current = await readOptionalNumber(join(v2Dir, 'memory.current'))
  if (v2Current !== null) {
    const [maxBytes, oomKills] = await Promise.all([
      readOptionalNumber(join(v2Dir, 'memory.max')),
      readOptionalOomKills(join(v2Dir, 'memory.events')),
    ])
    return { memoryBytes: v2Current, maxBytes: maxBytes && maxBytes > 0 ? maxBytes : null, oomKills }
  }
  const v1Dir = await resolveOwnCgroupDir(cgroupRoot, procCgroupPath, 'v1-memory')
  const v1Current = await readOptionalNumber(join(v1Dir, 'memory.usage_in_bytes'))
  const v1Max = await readOptionalNumber(join(v1Dir, 'memory.limit_in_bytes'))
  return {
    memoryBytes: v1Current,
    // Cgroup v1 reports an astronomical sentinel (~2^63) when unlimited; ignore values above 1 PiB.
    maxBytes: v1Max !== null && v1Max > 0 && v1Max < 1024 ** 5 ? v1Max : null,
    oomKills: null,
  }
}

/**
 * Sample available and total disk space for a directory via `statfs`.
 *
 * @param directory - Existing directory on the volume to inspect.
 * @returns Free and total bytes, or nulls if `statfs` is unavailable.
 */
export async function readDiskSpace(directory: string): Promise<DiskSpaceReading> {
  try {
    const stats = await statfs(directory)
    const blockSize = stats.bsize
    const freeBytes = stats.bavail * blockSize
    const totalBytes = stats.blocks * blockSize
    if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
      return { freeBytes: null, totalBytes: null }
    }
    return { freeBytes: Math.max(0, Math.floor(freeBytes)), totalBytes: Math.floor(totalBytes) }
  } catch (error) {
    // Unavailable statfs (or transient path absence) leaves disk metrics null.
    if (error instanceof Error) return { freeBytes: null, totalBytes: null }
    return { freeBytes: null, totalBytes: null }
  }
}

/**
 * Persisted boot/heartbeat sentinel tracking clean stops, `SIGKILL`/OOM crashes,
 * and resource pressure without recording message bodies or secrets.
 */
export class LifecycleLedger {
  private readonly config: LifecycleLedgerConfig
  private readonly ledgerPath: string
  private readonly now: () => Date
  private readonly pid: number
  private readonly bootId: string
  private readonly sampleMemoryRss: () => number
  private readonly readCgroup: (cgroupRoot: string) => Promise<CgroupMemoryReading>
  private readonly readDisk: (stateDirectory: string) => Promise<DiskSpaceReading>
  private state: LifecycleLedgerSnapshot | undefined
  private writeTail: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setInterval> | undefined
  private stoppingOrStopped = false
  private closed = false

  /**
   * @param stateDirectory - Private directory owned by the single-daemon gateway.
   * @param rawConfig - Optional validated configuration overrides.
   * @param probes - Optional deterministic probes for tests.
   */
  constructor(
    private readonly stateDirectory: string,
    rawConfig: LifecycleLedgerRawConfig = {},
    probes: LifecycleLedgerProbes = {},
  ) {
    this.config = lifecycleLedgerConfigSchema.parse(rawConfig)
    this.ledgerPath = join(stateDirectory, this.config.ledgerFileName)
    this.now = probes.now ?? (() => new Date())
    this.pid = probes.pid ?? process.pid
    this.bootId = probes.bootId ?? randomUUID()
    this.sampleMemoryRss = probes.sampleMemoryRss ?? (() => process.memoryUsage().rss)
    this.readCgroup = probes.readCgroup ?? readCgroupMemory
    this.readDisk = probes.readDisk ?? readDiskSpace
  }

  /**
   * Open or initialize the ledger, detecting any unclean exit from the previous boot.
   *
   * @returns The initialized snapshot for the current boot.
   */
  async open(): Promise<LifecycleLedgerSnapshot> {
    await mkdir(this.stateDirectory, { recursive: true, mode: 0o700 })
    const previous = await this.readPrevious()
    const startedAt = this.now().toISOString()
    const resources = await this.sampleResources(startedAt)

    let uncleanExitDetected = false
    let uncleanExitCount = previous?.uncleanExitCount ?? 0
    let lastUncleanExit: UncleanExitRecord | null = previous?.lastUncleanExit ?? null
    const recentBoots: LifecycleBootRecord[] = previous ? [...previous.recentBoots] : []

    if (previous) {
      const prior = previous.currentBoot
      recentBoots.push(prior)
      if (!prior.cleanShutdown || prior.state !== 'stopped') {
        uncleanExitDetected = true
        uncleanExitCount += 1
        lastUncleanExit = {
          bootId: prior.bootId,
          pid: prior.pid,
          startedAt: prior.startedAt,
          lastHeartbeatAt: prior.lastHeartbeatAt,
          lastState: prior.state,
          detectedAt: startedAt,
          previousOomKills: prior.resources.cgroupOomKills,
          currentOomKills: resources.cgroupOomKills,
        }
      }
    }

    const trimmedHistory = recentBoots.slice(-this.config.maxBootHistory)
    const next: LifecycleLedgerSnapshot = {
      schemaVersion: 1,
      currentBoot: {
        bootId: this.bootId,
        pid: this.pid,
        startedAt,
        lastHeartbeatAt: startedAt,
        state: 'starting',
        exitCode: null,
        cleanShutdown: false,
        resources,
      },
      uncleanExitDetected,
      uncleanExitCount,
      lastUncleanExit,
      recentBoots: trimmedHistory,
    }
    this.state = next
    await this.persist(next)
    return next
  }

  /**
   * Return the latest immutable lifecycle ledger snapshot.
   *
   * @returns Current ledger state.
   */
  snapshot(): LifecycleLedgerSnapshot {
    if (!this.state) throw new Error('LifecycleLedger has not been opened')
    return structuredClone(this.state)
  }

  /**
   * Transition the current boot to `ready` and persist an updated resource sample.
   * Ignored once shutdown has started so a late ready write cannot overwrite `stopping`/`stopped`.
   *
   * @returns Updated snapshot.
   */
  markReady(): Promise<LifecycleLedgerSnapshot> {
    return this.enqueueUpdate((current) => {
      if (this.closed || this.stoppingOrStopped || current.state === 'stopping' || current.state === 'stopped') {
        return undefined
      }
      return { state: 'ready', exitCode: null, cleanShutdown: false }
    })
  }

  /**
   * Refresh `lastHeartbeatAt` and cgroup/disk pressure metrics on disk.
   * Derives current state inside the serialized queue and skips once shutdown has started.
   *
   * @returns Updated snapshot.
   */
  recordHeartbeat(): Promise<LifecycleLedgerSnapshot> {
    return this.enqueueUpdate((current) => {
      if (this.closed || this.stoppingOrStopped || current.state === 'stopping' || current.state === 'stopped') {
        return undefined
      }
      return { state: current.state, exitCode: current.exitCode, cleanShutdown: current.cleanShutdown }
    })
  }

  /**
   * Stop periodic heartbeat writes and record entry into graceful shutdown before draining work.
   *
   * @returns Updated snapshot.
   */
  markStopping(): Promise<LifecycleLedgerSnapshot> {
    this.stoppingOrStopped = true
    this.stopHeartbeat()
    return this.enqueueUpdate((current) => {
      if (current.state === 'stopped') return undefined
      return { state: 'stopping', exitCode: null, cleanShutdown: false }
    })
  }

  /**
   * Stop periodic heartbeat writes and record clean shutdown completion so the next boot knows this exit was graceful.
   *
   * @param exitCode - Final process exit code (typically `0` for normal stop or `78` for config error).
   * @returns Updated snapshot.
   */
  markStopped(exitCode: number): Promise<LifecycleLedgerSnapshot> {
    this.stoppingOrStopped = true
    this.stopHeartbeat()
    return this.enqueueUpdate(() => ({ state: 'stopped', exitCode, cleanShutdown: true }))
  }

  /**
   * Start periodic background heartbeat persistence.
   *
   * @param onError - Optional warning handler invoked if a heartbeat write fails.
   */
  startHeartbeat(onError?: (error: unknown) => void): void {
    if (this.closed || this.stoppingOrStopped || this.timer !== undefined) return
    this.timer = setInterval(() => {
      if (this.closed || this.stoppingOrStopped) return
      void this.recordHeartbeat().catch((error: unknown) => {
        if (!this.closed && !this.stoppingOrStopped) onError?.(error)
      })
    }, this.config.heartbeatIntervalMs)
    this.timer.unref()
  }

  /** Stop the periodic background heartbeat timer without closing pending writes. */
  stopHeartbeat(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * Stop the heartbeat timer and await any pending ledger write to quiescence.
   *
   * @returns Resolution once all disk writes have completed.
   */
  async close(): Promise<void> {
    this.closed = true
    this.stoppingOrStopped = true
    this.stopHeartbeat()
    await this.writeTail.catch(() => undefined)
  }

  private enqueueUpdate(
    transition: (current: LifecycleBootRecord) => {
      readonly state: LifecycleBootRecord['state']
      readonly exitCode: number | null
      readonly cleanShutdown: boolean
    } | undefined,
  ): Promise<LifecycleLedgerSnapshot> {
    const run = this.writeTail.catch(() => undefined).then(async () => {
      if (!this.state) throw new Error('LifecycleLedger has not been opened')
      const nextFields = transition(this.state.currentBoot)
      if (!nextFields) return structuredClone(this.state)
      const timestamp = this.now().toISOString()
      const resources = await this.sampleResources(timestamp)
      const next: LifecycleLedgerSnapshot = {
        ...this.state,
        currentBoot: {
          ...this.state.currentBoot,
          lastHeartbeatAt: timestamp,
          state: nextFields.state,
          exitCode: nextFields.exitCode,
          cleanShutdown: nextFields.cleanShutdown,
          resources,
        },
      }
      this.state = next
      await this.persist(next)
      return structuredClone(next)
    })
    this.writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  private async sampleResources(sampledAt: string): Promise<ResourceSnapshot> {
    const processRssBytes = Math.max(0, Math.floor(this.sampleMemoryRss()))
    const [cgroup, disk] = await Promise.all([
      this.readCgroup(this.config.cgroupRoot),
      this.readDisk(this.stateDirectory),
    ])
    const cgroupMemoryRatio = cgroup.memoryBytes !== null && cgroup.maxBytes !== null && cgroup.maxBytes > 0
      ? Number((cgroup.memoryBytes / cgroup.maxBytes).toFixed(4))
      : null
    const diskUsedRatio = disk.freeBytes !== null && disk.totalBytes !== null && disk.totalBytes > 0
      ? Number(Math.min(1, Math.max(0, (disk.totalBytes - disk.freeBytes) / disk.totalBytes)).toFixed(4))
      : null
    const memoryPressure = cgroupMemoryRatio !== null && cgroupMemoryRatio >= this.config.memoryPressureRatio
    const diskPressure = (disk.freeBytes !== null && disk.freeBytes < this.config.diskPressureMinFreeBytes)
      || (diskUsedRatio !== null && diskUsedRatio >= this.config.diskPressureMaxUsedRatio)
    return {
      sampledAt,
      processRssBytes,
      cgroupMemoryBytes: cgroup.memoryBytes,
      cgroupMemoryMaxBytes: cgroup.maxBytes,
      cgroupMemoryRatio,
      cgroupOomKills: cgroup.oomKills,
      diskFreeBytes: disk.freeBytes,
      diskTotalBytes: disk.totalBytes,
      diskUsedRatio,
      memoryPressure,
      diskPressure,
    }
  }

  private async readPrevious(): Promise<LifecycleLedgerSnapshot | undefined> {
    let raw: string
    try {
      raw = await readFile(this.ledgerPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    return persistedLedgerSchema.parse(JSON.parse(raw))
  }

  private async persist(snapshot: LifecycleLedgerSnapshot): Promise<void> {
    const tmp = `${this.ledgerPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, this.ledgerPath)
  }
}

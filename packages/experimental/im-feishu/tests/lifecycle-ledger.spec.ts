import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LifecycleLedger, readCgroupMemory, readDiskSpace } from '../src/lifecycle-ledger.ts'

describe('lifecycle-ledger', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ledger-test-'))
    dirs.push(dir)
    return dir
  }

  it('tracks clean boot-to-stop transitions without false unclean exit alerts', async () => {
    const dir = await tempDir()
    let tick = Date.parse('2026-11-29T10:00:00.000Z')
    const now = (): Date => new Date(tick += 1000)

    const boot1 = new LifecycleLedger(dir, { maxBootHistory: 5 }, {
      now,
      pid: 1001,
      bootId: 'boot-1',
      sampleMemoryRss: () => 50 * 1024 * 1024,
      readCgroup: async () => ({ memoryBytes: 100 * 1024 * 1024, maxBytes: 512 * 1024 * 1024, oomKills: 0 }),
      readDisk: async () => ({ freeBytes: 5 * 1024 ** 3, totalBytes: 10 * 1024 ** 3 }),
    })
    const opened1 = await boot1.open()
    expect(opened1.uncleanExitDetected).toBe(false)
    expect(opened1.uncleanExitCount).toBe(0)
    expect(opened1.currentBoot.state).toBe('starting')
    expect(opened1.currentBoot.resources.memoryPressure).toBe(false)
    expect(opened1.currentBoot.resources.diskPressure).toBe(false)

    await boot1.markReady()
    await boot1.recordHeartbeat()
    await boot1.markStopping()
    const stopped1 = await boot1.markStopped(0)
    expect(stopped1.currentBoot.cleanShutdown).toBe(true)
    expect(stopped1.currentBoot.exitCode).toBe(0)
    await boot1.close()

    const boot2 = new LifecycleLedger(dir, { maxBootHistory: 5 }, {
      now,
      pid: 1002,
      bootId: 'boot-2',
      sampleMemoryRss: () => 52 * 1024 * 1024,
      readCgroup: async () => ({ memoryBytes: 110 * 1024 * 1024, maxBytes: 512 * 1024 * 1024, oomKills: 0 }),
      readDisk: async () => ({ freeBytes: 5 * 1024 ** 3, totalBytes: 10 * 1024 ** 3 }),
    })
    const opened2 = await boot2.open()
    expect(opened2.uncleanExitDetected).toBe(false)
    expect(opened2.uncleanExitCount).toBe(0)
    expect(opened2.lastUncleanExit).toBeNull()
    expect(opened2.recentBoots).toHaveLength(1)
    expect(opened2.recentBoots[0]?.bootId).toBe('boot-1')
    expect(opened2.recentBoots[0]?.cleanShutdown).toBe(true)
    await boot2.close()
  })

  it('detects SIGKILL / OOM unclean exits and flags cgroup memory and disk pressure', async () => {
    const dir = await tempDir()
    let tick = Date.parse('2026-11-29T11:00:00.000Z')
    const now = (): Date => new Date(tick += 1000)

    const crashedBoot = new LifecycleLedger(dir, {
      memoryPressureRatio: 0.8,
      diskPressureMinFreeBytes: 200 * 1024 * 1024,
      diskPressureMaxUsedRatio: 0.85,
    }, {
      now,
      pid: 2001,
      bootId: 'boot-crash',
      sampleMemoryRss: () => 450 * 1024 * 1024,
      readCgroup: async () => ({ memoryBytes: 460 * 1024 * 1024, maxBytes: 512 * 1024 * 1024, oomKills: 0 }),
      readDisk: async () => ({ freeBytes: 100 * 1024 * 1024, totalBytes: 2 * 1024 ** 3 }),
    })
    await crashedBoot.open()
    const ready = await crashedBoot.markReady()
    expect(ready.currentBoot.resources.memoryPressure).toBe(true)
    expect(ready.currentBoot.resources.diskPressure).toBe(true)
    // Simulate sudden SIGKILL: close timer without markStopping/markStopped.
    await crashedBoot.close()

    const recoveredBoot = new LifecycleLedger(dir, {}, {
      now,
      pid: 2002,
      bootId: 'boot-recovered',
      sampleMemoryRss: () => 60 * 1024 * 1024,
      readCgroup: async () => ({ memoryBytes: 70 * 1024 * 1024, maxBytes: 512 * 1024 * 1024, oomKills: 1 }),
      readDisk: async () => ({ freeBytes: 4 * 1024 ** 3, totalBytes: 10 * 1024 ** 3 }),
    })
    const opened = await recoveredBoot.open()
    expect(opened.uncleanExitDetected).toBe(true)
    expect(opened.uncleanExitCount).toBe(1)
    expect(opened.lastUncleanExit).toMatchObject({
      bootId: 'boot-crash',
      pid: 2001,
      lastState: 'ready',
      previousOomKills: 0,
      currentOomKills: 1,
    })
    await recoveredBoot.close()

    const realDisk = await readDiskSpace(dir)
    expect(realDisk.freeBytes).not.toBeNull()
    expect(realDisk.totalBytes).not.toBeNull()
  })

  it('resolves the daemon own cgroup v2 unit directory from /proc/self/cgroup instead of root memory.max', async () => {
    const dir = await tempDir()
    const cgroupRoot = join(dir, 'cgroup')
    const unitDir = join(cgroupRoot, 'system.slice', 'dsh-im-a-single-daemon.service')
    await mkdir(unitDir, { recursive: true })
    await writeFile(join(cgroupRoot, 'memory.current'), '999999999\n')
    await writeFile(join(cgroupRoot, 'memory.max'), 'max\n')
    await writeFile(join(cgroupRoot, 'memory.events'), 'oom_kill 99\n')

    await writeFile(join(unitDir, 'memory.current'), '134217728\n')
    await writeFile(join(unitDir, 'memory.max'), '805306368\n')
    await writeFile(join(unitDir, 'memory.events'), 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 2\n')

    const procCgroup = join(dir, 'proc-self-cgroup')
    await writeFile(procCgroup, '0::/system.slice/dsh-im-a-single-daemon.service\n')

    const reading = await readCgroupMemory(cgroupRoot, procCgroup)
    expect(reading).toEqual({
      memoryBytes: 134217728,
      maxBytes: 805306368,
      oomKills: 2,
    })
  })

  it('never allows a concurrent or late heartbeat to overwrite cleanShutdown=true / state=stopped', async () => {
    const dir = await tempDir()
    let markEntered: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let releaseFirstSample: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseFirstSample = resolve })
    let callCount = 0
    const ledger = new LifecycleLedger(dir, { heartbeatIntervalMs: 5 }, {
      pid: 3001,
      bootId: 'boot-race',
      sampleMemoryRss: () => 50 * 1024 * 1024,
      readCgroup: async () => {
        callCount += 1
        if (callCount === 2) {
          markEntered?.()
          await gate
        }
        return { memoryBytes: 64 * 1024 * 1024, maxBytes: 805306368, oomKills: 0 }
      },
      readDisk: async () => ({ freeBytes: 5 * 1024 ** 3, totalBytes: 10 * 1024 ** 3 }),
    })

    await ledger.open()
    const readyPending = ledger.markReady()
    await entered
    // Queue a heartbeat before stopping, then stopping/stopped, then late heartbeat/ready while readyPending is mid-flight.
    const racedHeartbeat = ledger.recordHeartbeat()
    const stoppingPending = ledger.markStopping()
    const stoppedPending = ledger.markStopped(0)
    const lateHeartbeat = ledger.recordHeartbeat()
    const lateReady = ledger.markReady()

    releaseFirstSample?.()
    await Promise.all([readyPending, racedHeartbeat, stoppingPending, stoppedPending, lateHeartbeat, lateReady])
    await ledger.close()

    const persisted = JSON.parse(await readFile(join(dir, 'lifecycle-ledger.json'), 'utf8'))
    expect(persisted.currentBoot.state).toBe('stopped')
    expect(persisted.currentBoot.cleanShutdown).toBe(true)
    expect(persisted.currentBoot.exitCode).toBe(0)
  })
})

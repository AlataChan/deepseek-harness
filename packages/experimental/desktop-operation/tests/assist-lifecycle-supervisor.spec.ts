/**
 * Deterministic lifecycle, watchdog, signature verification, and supervised CLI validation coverage
 * for `src/assist-supervisor.ts`:
 * - `ChainLivenessWatchdog` budget validation, upstream/downstream independence, late pong rejection,
 *   awaitingConsent pause/resume, dual-expiry attribution, immediate triggers, grace timer force-kill,
 *   and confirmed-only termination reporting
 * - `launchSupervisedAssistHelper` policy/signature refusal, subordinate PGID confirmation,
 *   `sendShellPong`, `sendStop`, and bounded `stop()` escalation using strictly recorded in-memory
 *   signal adapters (tearing down genuinely owned disposable local children ONLY via their retained
 *   `ChildProcess` handle — zero raw `process.kill` or group signalling)
 * - `darwinAssistSupervisorOps` invalid PGID guards, monotonic `nowMs`, and (on macOS) disposable
 *   ad-hoc `codesign` verification without executing or signalling any process
 * - `executeAssistSupervisorCli` in-process FD validation, missing `OCTOPUS_APP_DATA`, malformed
 *   launch payloads, `canonicalAppDataDir` mismatch, corrupt `active-teardown.json`, busy lock (exit 2),
 *   and unverified-signature pre-spawn refusal (exit 1, zero children spawned)
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, openSync, realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { resolveAssistPolicyConfig, type DesktopAssistPolicyConfig } from '../src/assist-config.ts'
import {
  ChainLivenessWatchdog,
  darwinAssistSupervisorOps,
  executeAssistSupervisorCli,
  launchSupervisedAssistHelper,
  type AssistSupervisorRuntimeOps,
} from '../src/assist-supervisor.ts'
import { activeTeardownPath } from '../src/assist-teardown.ts'
import { acquireDesktopLease } from '../src/lease.ts'
import { lockFilePath } from '../src/state-directory.ts'

const childGuard = vi.hoisted(() => ({
  tempRoots: [] as string[],
  selfPgidQueries: [] as Array<readonly string[]>,
  approvedCodesignCalls: [] as Array<readonly string[]>,
  rejectedSpawnSyncCalls: [] as Array<{ readonly command: string; readonly args: readonly string[] }>,
  spawnedChildren: [] as ChildProcess[],
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const isApprovedTempFile = (candidate: string | undefined): boolean => {
    if (typeof candidate !== 'string' || !existsSync(candidate)) return false
    const real = realpathSync(candidate)
    return childGuard.tempRoots.some(root => real.startsWith(root + sep))
  }
  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[], ...rest: unknown[]) => {
      const argList: string[] = args === undefined ? [] : [...args]
      if (
        command === '/bin/ps'
        && argList.length === 4
        && argList[0] === '-o'
        && argList[1] === 'pgid='
        && argList[2] === '-p'
        && argList[3] === String(process.pid)
      ) {
        childGuard.selfPgidQueries.push(argList)
        const stdout = `${String(process.pid)}\n`
        return {
          pid: 0,
          output: [null, stdout, ''],
          stdout,
          stderr: '',
          status: 0,
          signal: null,
        }
      }
      if (
        command === '/usr/bin/codesign'
        && isApprovedTempFile(argList.at(-1))
        && (
          (argList.length === 6 && argList.slice(0, 4).join(' ') === '--force --sign - --identifier')
          || (
            argList.length === 3
            && ['--display -r-', '--verify --strict', '--display --verbose=4'].includes(argList.slice(0, 2).join(' '))
          )
        )
      ) {
        childGuard.approvedCodesignCalls.push(argList)
        return (actual.spawnSync as (...params: unknown[]) => unknown)(command, args, ...rest)
      }
      childGuard.rejectedSpawnSyncCalls.push({ command, args: argList })
      throw new Error(`assist-lifecycle-supervisor safety guard: unexpected spawnSync(${command} ${argList.join(' ')})`)
    }) as typeof actual.spawnSync,
    spawn: ((command: string, ...rest: unknown[]) => {
      const last = rest.at(-1)
      if (typeof last === 'object' && last !== null && 'detached' in last && (last as { detached?: boolean }).detached === true) {
        throw new Error(`assist-lifecycle-supervisor safety guard: detached spawn(${command}) is forbidden`)
      }
      const child = (actual.spawn as (...params: unknown[]) => ChildProcess)(command, ...rest)
      childGuard.spawnedChildren.push(child)
      return child
    }) as typeof actual.spawn,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  childGuard.tempRoots.length = 0
  childGuard.selfPgidQueries.length = 0
  childGuard.approvedCodesignCalls.length = 0
  childGuard.rejectedSpawnSyncCalls.length = 0
  childGuard.spawnedChildren.length = 0
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-lifecycle-supervisor safety guard: real process.kill is forbidden in this suite')
  })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    for (const child of childGuard.spawnedChildren) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await new Promise<void>((done) => { child.once('exit', () => { done() }) })
      }
      if (child.pid !== undefined) {
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      }
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

async function makeTempDir(prefix = 'assist-sup-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  childGuard.tempRoots.push(realpathSync(resolve(dir)))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeGuidePolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    helperHandshakeTimeoutMs: 500,
    helperHeartbeatMs: 100,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 100,
    confirmationTimeoutMs: 500,
    ...overrides,
  })
}

async function openFileReadFd(dir: string, name: string, content: string): Promise<number> {
  const filePath = join(dir, name)
  await writeFile(filePath, content, 'utf8')
  return openSync(filePath, 'r')
}

async function openFileWriteFd(dir: string, name: string): Promise<{ readonly fd: number; readonly path: string }> {
  const filePath = join(dir, name)
  const fd = openSync(filePath, 'w', 0o600)
  return { fd, path: filePath }
}

/**
 * Create a disposable ad-hoc signed file inside `dir` purely for testing `codesign` metadata
 * verification in `darwinAssistSupervisorOps.verifyHelperSignature` (never executed).
 */
async function createSignedFixtureFile(
  dir: string,
  name: string,
  identifier = 'com.octopus.dsh.assist-helper',
): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(filePath, 0o755)
  const sign = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', identifier, filePath], {
    encoding: 'utf8',
  })
  if (sign.status !== 0) {
    throw new Error(`codesign failed: ${sign.stderr}`)
  }
  return filePath
}

describe('ChainLivenessWatchdog deterministic timing and termination attribution', () => {
  it('rejects budgets exceeding 3000 ms revocation or 4500 ms combined ceilings', () => {
    const noopOps = {
      nowMs: () => 0,
      onRevoke: () => {},
      onForceKill: () => {},
      isChildExited: () => false,
    }
    expect(() => new ChainLivenessWatchdog(
      { helperHeartbeatMs: 1001, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 500 },
      noopOps,
    )).toThrow(/3000 ms ceiling/)
    expect(() => new ChainLivenessWatchdog(
      { helperHeartbeatMs: 1000, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 1501 },
      noopOps,
    )).toThrow(/4500 ms ceiling/)
  })

  it('keeps upstream and downstream deadlines independent, rejects late pongs/heartbeats, and handles awaitingConsent', () => {
    let now = 1000
    const revokes: string[] = []
    let forceKills = 0
    let childExited = false

    const wd = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      {
        nowMs: () => now,
        onRevoke: (reason) => { revokes.push(reason) },
        onForceKill: () => { forceKills += 1 },
        isChildExited: () => childExited,
      },
    )
    cleanups.push(async () => { wd.dispose() })

    // Fresh pongs and heartbeats succeed.
    now = 1100
    expect(wd.recordShellPong()).toBe(true)
    expect(wd.recordDownstreamHeartbeat()).toBe(true)

    // Pausing downstream during consent prevents downstream-heartbeat-miss, but shell hang still triggers.
    wd.setAwaitingConsent(true)
    now = 1350
    wd.evaluate()
    expect(revokes).toEqual([])
    now = 1390
    wd.evaluate()
    expect(revokes).toEqual(['shell-hang'])
    expect(wd.getReport()?.confirmed).toBe(false)

    // Once revoked, further pongs, heartbeats, setAwaitingConsent, and triggerImmediate are rejected/no-ops.
    expect(wd.recordShellPong()).toBe(false)
    expect(wd.recordDownstreamHeartbeat()).toBe(false)
    wd.setAwaitingConsent(false)
    wd.triggerImmediate('explicit-stop')
    expect(revokes).toEqual(['shell-hang'])

    // markChildExited ignores premature calls until isChildExited() is true.
    wd.markChildExited()
    expect(wd.isTerminated()).toBe(false)

    // Reaching combined budget triggers onForceKill via evaluate(); stays unconfirmed until child exits.
    now = 1600
    wd.evaluate()
    expect(forceKills).toBe(1)
    expect(wd.isTerminated()).toBe(false)

    // Once child exits, evaluate() confirms termination and stops further force-kills.
    childExited = true
    wd.evaluate()
    expect(wd.isTerminated()).toBe(true)
    expect(wd.getReport()?.confirmed).toBe(true)
    expect(wd.getReport()?.lossToTerminationMs).toBe(500)
    // Calling markChildExited again is idempotent.
    wd.markChildExited()
    expect(forceKills).toBe(1)

    // dispose() while graceTimer is armed clears graceTimer without firing onForceKill.
    let graceKilled = false
    const wdGraceDispose = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 50, helperHeartbeatMissLimit: 1, helperShutdownGraceMs: 200 },
      {
        nowMs: () => Math.trunc(performance.now()),
        onRevoke: () => {},
        onForceKill: () => { graceKilled = true },
        isChildExited: () => false,
      },
    )
    wdGraceDispose.triggerImmediate('explicit-stop')
    wdGraceDispose.dispose()
    expect(graceKilled).toBe(false)
  })

  it('rejects late recordShellPong, late recordDownstreamHeartbeat (both shell and downstream expiry), and dual-expiry ordering', () => {
    // 1. Late shell pong triggers shell-hang.
    let now1 = 1000
    const rev1: string[] = []
    const wd1 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now1, onRevoke: (r) => { rev1.push(r) }, onForceKill: () => {}, isChildExited: () => true },
    )
    now1 = 1300
    expect(wd1.recordShellPong()).toBe(false)
    expect(rev1).toEqual(['shell-hang'])
    // isChildExited was already true on triggerLoss -> confirmed immediately.
    expect(wd1.isTerminated()).toBe(true)
    wd1.dispose()

    // 2. Late downstream heartbeat when shell already expired triggers shell-hang.
    let now2 = 1000
    const rev2: string[] = []
    const wd2 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now2, onRevoke: (r) => { rev2.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now2 = 1300
    expect(wd2.recordDownstreamHeartbeat()).toBe(false)
    expect(rev2).toEqual(['shell-hang'])
    wd2.dispose()

    // 3. Late downstream heartbeat when shell is fresh triggers downstream-heartbeat-miss.
    let now3 = 1000
    const rev3: string[] = []
    const wd3 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now3, onRevoke: (r) => { rev3.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now3 = 1200
    expect(wd3.recordShellPong()).toBe(true)
    now3 = 1300
    expect(wd3.recordDownstreamHeartbeat()).toBe(false)
    expect(rev3).toEqual(['downstream-heartbeat-miss'])
    wd3.dispose()

    // 4. Dual-expiry in evaluate() attributes to whichever baseline is older.
    let now4 = 1000
    const rev4: string[] = []
    const wd4 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now4, onRevoke: (r) => { rev4.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now4 = 1050
    expect(wd4.recordShellPong()).toBe(true)
    now4 = 1400
    wd4.evaluate()
    expect(rev4).toEqual(['downstream-heartbeat-miss'])
    wd4.dispose()

    // 5. Dual-expiry when shell baseline <= downstream baseline attributes to shell-hang.
    let now5 = 1000
    const rev5: string[] = []
    const wd5 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now5, onRevoke: (r) => { rev5.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now5 = 1050
    expect(wd5.recordDownstreamHeartbeat()).toBe(true)
    now5 = 1400
    wd5.evaluate()
    expect(rev5).toEqual(['shell-hang'])
    wd5.dispose()

    // 6. Downstream-only expiry in evaluate() after awaitingConsent ends.
    let now6 = 1000
    const rev6: string[] = []
    const wd6 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now6, onRevoke: (r) => { rev6.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    wd6.setAwaitingConsent(true)
    now6 = 1100
    wd6.setAwaitingConsent(false)
    now6 = 1250
    expect(wd6.recordShellPong()).toBe(true)
    now6 = 1390
    wd6.evaluate()
    expect(rev6).toEqual(['downstream-heartbeat-miss'])
    wd6.dispose()
  })

  it('fires real grace timer and interval ticks cleanly and confirms when force-kill exits child', async () => {
    let exited = false
    let forceKilled = false
    const wd = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 30, helperHeartbeatMissLimit: 1, helperShutdownGraceMs: 40 },
      {
        nowMs: () => Math.trunc(performance.now()),
        onRevoke: () => {},
        onForceKill: () => {
          forceKilled = true
          exited = true
        },
        isChildExited: () => exited,
      },
    )
    cleanups.push(async () => { wd.dispose() })

    wd.start(10)
    wd.start(10) // idempotent second start
    wd.triggerImmediate('shell-pipe-closed')

    await expect.poll(() => wd.isTerminated(), { timeout: 2000 }).toBe(true)
    expect(forceKilled).toBe(true)
    expect(wd.getReport()?.triggeredBy).toBe('shell-pipe-closed')
    expect(wd.getReport()?.confirmed).toBe(true)
  })
})

describe('launchSupervisedAssistHelper control, PGID isolation, and teardown', () => {
  it('refuses disabled policy, failed signature with/without error detail, and handles spawn error on a private absent path', async () => {
    const dir = await makeTempDir('assist-sup-missing-')
    const absentHelper = join(dir, 'deliberately-absent-helper')
    const fakeOps: AssistSupervisorRuntimeOps = {
      verifyHelperSignature: () => ({ ok: false }),
      nowMs: () => Math.trunc(performance.now()),
      isProcessGroupAlive: () => false,
      killTarget: () => {},
    }
    expect(() => launchSupervisedAssistHelper({
      helperPath: absentHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: resolveAssistPolicyConfig({ guideEnabled: false }),
      ops: fakeOps,
    })).toThrow(/policy\.guideEnabled is false/)

    expect(() => launchSupervisedAssistHelper({
      helperPath: absentHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: fakeOps,
    })).toThrow(/signature invalid/)

    // Spawn error on a deliberately absent path inside our private temp directory resolves exited to 1.
    const missing = launchSupervisedAssistHelper({
      helperPath: absentHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: { ...fakeOps, verifyHelperSignature: () => ({ ok: true }) },
    })
    cleanups.push(async () => { missing.watchdog.dispose() })
    expect(await missing.exited).toBe(1)
    expect(childGuard.selfPgidQueries.length).toBeGreaterThanOrEqual(1)
  })

  it('delivers helperConfig, shell_pong, stop, validates subordinate PGID, and records escalation signals without calling process.kill', async () => {
    const dir = await makeTempDir()
    const receivedPath = join(dir, 'stdin.log')
    const scriptPath = join(dir, 'controlled-helper.mjs')
    await writeFile(scriptPath, `
import { appendFileSync } from 'node:fs'
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  appendFileSync(${JSON.stringify(receivedPath)}, chunk)
})
setInterval(() => {}, 1000)
`, 'utf8')

    const ownedChild: { current?: ChildProcess } = {}
    let groupProbes = 0
    const killedTargets: Array<{ target: number; sig: string }> = []
    const ops: AssistSupervisorRuntimeOps = {
      verifyHelperSignature: () => ({ ok: true }),
      nowMs: () => Math.trunc(performance.now()),
      isProcessGroupAlive: () => {
        groupProbes += 1
        return groupProbes <= 4
      },
      killTarget: (target, sig) => {
        killedTargets.push({ target, sig })
        // Terminate ONLY our genuinely owned disposable child through its retained ChildProcess handle.
        const child = ownedChild.current
        if (
          sig === 'SIGKILL'
          && child !== undefined
          && child.exitCode === null
          && child.signalCode === null
          && Math.abs(target) === child.pid
        ) {
          child.kill('SIGKILL')
        }
      },
    }

    const handle = launchSupervisedAssistHelper({
      helperPath: process.execPath,
      helperArgs: [scriptPath],
      helperConfig: { mode: 'guide', test: true },
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy({ helperShutdownGraceMs: 60 }),
      ops,
    })
    ownedChild.current = handle.child
    cleanups.push(async () => {
      handle.watchdog.dispose()
      if (handle.child.exitCode === null && handle.child.signalCode === null) {
        handle.child.kill('SIGKILL')
        await handle.exited
      }
    })

    expect(handle.confirmSubordinatePgid(0)).toBe(false)
    expect(handle.confirmSubordinatePgid(1)).toBe(false)
    expect(handle.confirmSubordinatePgid(handle.helperPid + 9999)).toBe(false)
    expect(handle.confirmSubordinatePgid(handle.helperPid)).toBe(true)

    handle.sendShellPong()
    handle.sendStop()
    await expect.poll(async () => {
      try {
        return await readFile(receivedPath, 'utf8')
      } catch {
        return ''
      }
    }, { timeout: 3000 }).toContain('"type":"stop"')

    const stdinText = await readFile(receivedPath, 'utf8')
    expect(stdinText).toContain('"mode":"guide"')
    expect(stdinText).toContain('"type":"shell_pong"')

    await handle.stop()
    expect(await handle.exited).toBeDefined()
    expect(killedTargets.some(k => k.target === -handle.helperPgid && k.sig === 'SIGTERM')).toBe(true)
    expect(killedTargets.some(k => k.target === -handle.helperPgid && k.sig === 'SIGKILL')).toBe(true)

    // Surviving simulated group after child exit exercises boundedExitWait timer and group wait loop.
    let nowStubborn = 1000
    const ownedStubborn: { current?: ChildProcess } = {}
    const groupSigkills: number[] = []
    const opsStubborn: AssistSupervisorRuntimeOps = {
      verifyHelperSignature: () => ({ ok: true }),
      nowMs: () => {
        nowStubborn += 30
        return nowStubborn
      },
      isProcessGroupAlive: () => true,
      killTarget: (target, sig) => {
        if (sig === 'SIGKILL') {
          groupSigkills.push(target)
          const child = ownedStubborn.current
          if (
            child !== undefined
            && child.exitCode === null
            && child.signalCode === null
            && Math.abs(target) === child.pid
          ) {
            child.kill('SIGKILL')
          }
        }
      },
    }
    const stubborn2 = launchSupervisedAssistHelper({
      helperPath: process.execPath,
      helperArgs: ['-e', 'setInterval(() => {}, 1000)'],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy({ helperShutdownGraceMs: 40 }),
      ops: opsStubborn,
    })
    ownedStubborn.current = stubborn2.child
    cleanups.push(async () => {
      stubborn2.watchdog.dispose()
      if (stubborn2.child.exitCode === null && stubborn2.child.signalCode === null) {
        stubborn2.child.kill('SIGKILL')
        await stubborn2.exited
      }
    })
    expect(stubborn2.confirmSubordinatePgid(stubborn2.helperPid)).toBe(true)
    await stubborn2.stop()
    expect(await stubborn2.exited).toBeDefined()
    expect(groupSigkills.includes(-stubborn2.helperPgid)).toBe(true)
    expect(childGuard.selfPgidQueries.length).toBeGreaterThanOrEqual(2)
    expect(childGuard.rejectedSpawnSyncCalls).toEqual([])
    expect(processKillSpy).not.toHaveBeenCalled()
  })
})

describe('darwinAssistSupervisorOps guard checks and codesign verification', () => {
  it('rejects invalid PGID inputs without calling process.kill, rejects unexpected ps/lsof before spawn, and returns monotonic nowMs', () => {
    expect(darwinAssistSupervisorOps.isProcessGroupAlive(0)).toBe(false)
    expect(darwinAssistSupervisorOps.isProcessGroupAlive(-5)).toBe(false)
    expect(darwinAssistSupervisorOps.isProcessGroupAlive(1.5)).toBe(false)
    expect(darwinAssistSupervisorOps.nowMs()).toBeGreaterThan(0)
    expect(() => spawnSync('/bin/ps', ['-axo', 'pid,pgid'])).toThrow(/unexpected spawnSync\(\/bin\/ps/)
    expect(() => spawnSync('/usr/sbin/lsof', ['-F', 'pni'])).toThrow(/unexpected spawnSync\(\/usr\/sbin\/lsof/)
    expect(childGuard.rejectedSpawnSyncCalls).toHaveLength(2)
    expect(processKillSpy).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'darwin')('enforces strict codesign identifier, ad-hoc cdhash, and public Developer ID rules on disposable files', async () => {
    const dir = await makeTempDir('assist-codesign-')
    // 1. Unsigned disposable file fails --verify --strict.
    const unsigned = join(dir, 'unsigned')
    await writeFile(unsigned, '#!/bin/sh\nexit 0\n')
    await chmod(unsigned, 0o755)
    expect(darwinAssistSupervisorOps.verifyHelperSignature(unsigned, 'internal-adhoc')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/codesign --verify --strict failed/) as string,
    })

    // 2. Ad-hoc signed with wrong identifier fails identifier check.
    const wrongId = await createSignedFixtureFile(dir, 'wrong-id', 'com.example.wrong')
    expect(darwinAssistSupervisorOps.verifyHelperSignature(wrongId, 'internal-adhoc')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/does not match com\.octopus\.dsh\.assist-helper/) as string,
    })

    // 3. Ad-hoc signed with exact identifier passes internal-adhoc and fails public-developer-id TeamIdentifier check.
    const rightId = await createSignedFixtureFile(dir, 'right-id')
    expect(darwinAssistSupervisorOps.verifyHelperSignature(rightId, 'internal-adhoc')).toEqual({ ok: true })
    expect(darwinAssistSupervisorOps.verifyHelperSignature(rightId, 'public-developer-id', 'TEAM123456')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/TeamIdentifier does not match/) as string,
    })
    expect(darwinAssistSupervisorOps.verifyHelperSignature(rightId, 'public-developer-id')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/TeamIdentifier does not match/) as string,
    })
  })
})

describe('executeAssistSupervisorCli in-process pre-spawn validation and refusal paths', () => {
  it('exits 2 on missing or invalid FD flags and exits 1 when OCTOPUS_APP_DATA is unset', async () => {
    const dir = await makeTempDir('assist-cli-args-')
    expect(await executeAssistSupervisorCli([])).toBe(2)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '2'])).toBe(2)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', 'abc'])).toBe(2)

    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '1'])).toBe(2)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--legacy-lock-fd', 'not-a-num'])).toBe(2)

    // Empty OCTOPUS_APP_DATA exits 1 cleanly.
    vi.stubEnv('OCTOPUS_APP_DATA', '')
    const ctrlFd = await openFileReadFd(dir, 'empty.ctrl', '')
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', String(ctrlFd)])).toBe(1)
  })

  it('rejects malformed launch messages, canonicalAppDataDir mismatch, corrupt active-teardown.json, busy locks, and unsigned helpers before spawn', async () => {
    const dir = await makeTempDir('assist-cli-validate-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    vi.stubEnv('OCTOPUS_APP_DATA', appData)

    const runOne = async (lines: string): Promise<{ code: number; status: string }> => {
      const ctrlFd = await openFileReadFd(dir, `c-${Math.random().toString(36).slice(2)}.jsonl`, lines)
      const statusOut = await openFileWriteFd(dir, `s-${Math.random().toString(36).slice(2)}.jsonl`)
      const code = await executeAssistSupervisorCli([
        '--supervised-control-fd', String(ctrlFd),
        '--status-fd', String(statusOut.fd),
      ])
      const status = await readFile(statusOut.path, 'utf8')
      return { code, status }
    }

    // Empty / whitespace control stream returns 2 without launching.
    expect((await runOne('\n   \n')).code).toBe(2)

    // Missing helperPath, helperArgs, invalid signingMode, missing canonicalAppDataDir.
    const placeholderHelper = join(dir, 'placeholder-helper')
    expect(await runOne(`${JSON.stringify({ type: 'launch' })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('missing helperPath') as string,
    })
    expect(await runOne(`${JSON.stringify({ type: 'launch', helperPath: placeholderHelper })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('missing helperArgs') as string,
    })
    expect(await runOne(`${JSON.stringify({ type: 'launch', helperPath: placeholderHelper, helperArgs: [], signingMode: 'bad' })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('invalid signingMode') as string,
    })
    expect(await runOne(`${JSON.stringify({ type: 'launch', helperPath: placeholderHelper, helperArgs: [], signingMode: 'internal-adhoc' })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('missing canonicalAppDataDir') as string,
    })

    // canonicalAppDataDir mismatch against trusted OCTOPUS_APP_DATA.
    expect(await runOne(`${JSON.stringify({
      type: 'launch',
      helperPath: placeholderHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: join(dir, 'other-data'),
      policy: { guideEnabled: true },
    })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('disagrees with trusted OCTOPUS_APP_DATA') as string,
    })

    // Corrupt active-teardown.json blocks launch fail-closed.
    const tdPath = activeTeardownPath(appData)
    await mkdir(join(appData, 'assist-runs'), { recursive: true })
    await writeFile(tdPath, '{corrupt-json', 'utf8')
    expect(await runOne(`${JSON.stringify({
      type: 'launch',
      helperPath: placeholderHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: appData,
      policy: { guideEnabled: true },
    })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('active-teardown.json is corrupt') as string,
    })
    await rm(tdPath)

    // Held canonical desktop lock causes exit 2 (DesktopLeaseBusyError).
    const blocker = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => blocker.release())
    expect(await runOne(`${JSON.stringify({
      type: 'launch',
      helperPath: placeholderHelper,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: appData,
      policy: { guideEnabled: true },
    })}\n`)).toMatchObject({
      code: 2,
      status: expect.stringContaining('shared desktop lease is held') as string,
    })
    await blocker.release()

    // Unsigned helper is refused pre-spawn (exit 1, zero child spawned, lock released cleanly).
    const unsignedHelper = join(dir, 'unsigned-helper')
    await writeFile(unsignedHelper, '#!/bin/sh\nexit 99\n', 'utf8')
    await chmod(unsignedHelper, 0o755)
    expect(await runOne(`${JSON.stringify({
      type: 'launch',
      helperPath: unsignedHelper,
      helperArgs: ['--arg'],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      expectedTeamId: 'TEAM123456',
      canonicalAppDataDir: appData,
      legacyLockPaths: [join(dir, 'legacy-override.lock')],
      policy: makeGuidePolicy(),
    })}\n`)).toMatchObject({
      code: 1,
      status: expect.stringContaining('refusing to launch unverified helper') as string,
    })
    const lockFreeAfterRefusal = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => lockFreeAfterRefusal.release())
    expect(processKillSpy).not.toHaveBeenCalled()
  })
})

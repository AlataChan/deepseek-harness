/**
 * Deterministic lifecycle, carrier detection, disposal-race, and safety-guard coverage for
 * `src/assist-host.ts`:
 * - `deriveSealedAppBundlePaths` valid and malformed `.app` layouts
 * - `createDarwinTeardownPlatformOps` hard safety guards (refusing Host PID, 0, -1, 1, invalid
 *   PGID/PID inputs before any OS signal or probe, fail-closed `probeSentinelEof`, and local
 *   temp-dir `probeFlockFree`) — verified with zero real `process.kill` calls
 * - `DesktopAssistService`:
 *   - `mountOnContext` startup reconciliation, sync + async `prepareOperation` cold history, and disposal cleanup
 *   - `readColdHistoryOverview`, `reconcileActionOutcome`, `reconcilePendingRun`, `inspectCarrierReadiness`
 *   - `launchTask` refusal matrix, lease contention, partial-publication failure cleanup, disposal races
 *     at every async checkpoint (prior reconciliation, pending-spawn, supervisor-spawned, helper handshake,
 *     helper-published), invalid `helper_published`, timeout, error event, early exit, and full live run
 *     with wholly in-memory teardown/probe adapters recording attempted signals without real OS signals
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from '../src/assist-config.ts'
import {
  createDarwinTeardownPlatformOps,
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type CarrierShellLivenessChannel,
  type DesktopAssistHostOps,
  type DesktopAssistLaunchRequest,
} from '../src/assist-host.ts'
import { DESKTOP_ASSIST_PRESET_ID } from '../src/assist-service.ts'
import {
  activeTeardownPath,
  posixFsTeardownOps,
  type TeardownPlatformOps,
} from '../src/assist-teardown.ts'
import { acquireDesktopLease } from '../src/lease.ts'
import { lockFilePath } from '../src/state-directory.ts'

const childGuard = vi.hoisted(() => ({
  selfPgidQueries: [] as Array<readonly string[]>,
  rejectedSpawnSyncCalls: [] as Array<{ readonly command: string; readonly args: readonly string[] }>,
  spawnedChildren: [] as ChildProcess[],
  ownedSpawnedPids: new Set<number>(),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[]) => {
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
      childGuard.rejectedSpawnSyncCalls.push({ command, args: argList })
      throw new Error(`assist-lifecycle-host safety guard: unexpected spawnSync(${command} ${argList.join(' ')})`)
    }) as typeof actual.spawnSync,
    spawn: ((command: string, ...rest: unknown[]) => {
      const last = rest.at(-1)
      if (typeof last === 'object' && last !== null && 'detached' in last && (last as { detached?: boolean }).detached === true) {
        throw new Error(`assist-lifecycle-host safety guard: detached spawn(${command}) is forbidden`)
      }
      const child = (actual.spawn as (...params: unknown[]) => ChildProcess)(command, ...rest)
      childGuard.spawnedChildren.push(child)
      if (child.pid !== undefined) {
        childGuard.ownedSpawnedPids.add(child.pid)
      }
      return child
    }) as typeof actual.spawn,
  }
})

/** Non-OS synthetic helper and worker IDs used exclusively with in-memory probes (never passed to `process.kill`). */
const SYNTHETIC_HELPER_PID = 2_000_000_001
const SYNTHETIC_WORKER_PID = 2_000_000_002

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  childGuard.selfPgidQueries.length = 0
  childGuard.rejectedSpawnSyncCalls.length = 0
  childGuard.spawnedChildren.length = 0
  childGuard.ownedSpawnedPids.clear()
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-lifecycle-host safety guard: real process.kill is forbidden in this suite')
  })
})

afterEach(async () => {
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

async function makeTempDir(prefix = 'assist-host-lc-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createPresetContext(): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = import.meta.url
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  return ctx
}

function makeEnabledPolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: true,
    editAllowlist: [{
      bundleId: 'com.example.target',
      signingTeam: 'TEAM123456',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
    }],
    approvedRoutes: [{
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      endpointUrl: 'http://127.0.0.1:18080/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      allowLoopbackHttp: true,
    }],
    helperHandshakeTimeoutMs: 3000,
    helperHeartbeatMs: 1000,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 1500,
    confirmationTimeoutMs: 3000,
    replacementReconcileAttemptMs: 1000,
    ...overrides,
  })
}

function makeLaunchRequest(
  allowedDocPath: string | undefined,
  overrides: Partial<DesktopAssistLaunchRequest> = {},
): DesktopAssistLaunchRequest {
  return {
    mode: 'guide',
    taskText: 'Show me where to click',
    targetPid: 4242,
    targetBundleId: 'com.example.target',
    targetSigningTeam: 'TEAM123456',
    targetVersion: '1.5',
    appDisplayName: 'Target App',
    ...(allowedDocPath === undefined ? {} : { allowedDocuments: [allowedDocPath] }),
    ...overrides,
  }
}

interface FakeShellChannel extends CarrierShellLivenessChannel {
  emitPong(): void
  emitClosed(): void
  readonly disposedCount: () => number
}

function createFakeShellChannel(): FakeShellChannel {
  const pongs = new Set<() => void>()
  const closes = new Set<() => void>()
  let disposed = 0
  return {
    carrierKind: 'tauri-shell-ipc',
    onVerifiedShellPong(listener) {
      pongs.add(listener)
      return () => { pongs.delete(listener) }
    },
    onShellClosed(listener) {
      closes.add(listener)
      return () => { closes.delete(listener) }
    },
    dispose() {
      disposed += 1
      pongs.clear()
      closes.clear()
    },
    emitPong() {
      for (const cb of pongs) cb()
    },
    emitClosed() {
      for (const cb of closes) cb()
    },
    disposedCount: () => disposed,
  }
}

interface SimulatedTeardownHarness {
  readonly ops: TeardownPlatformOps
  readonly recordedSignals: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }>
  readonly observedExpectedTokens: Array<{
    readonly pid: number
    readonly expectedToken?: { readonly tokenDev: string; readonly tokenInode: string }
  }>
}

/**
 * Wholly in-memory/temp-marker teardown adapter for `DesktopAssistService` tests.
 * Never calls `process.kill`, `/bin/ps`, or `/usr/sbin/lsof`. Tracks ONLY the disposable local
 * fake helper spawned by this test (admitted at `inspectProcess`, cleared via `exited-<pid>.flag`
 * or simulated `SIGKILL`), and records every attempted signal and expected token device/inode.
 */
function makeSimulatedTeardownOps(
  markerDir?: string,
  overrides: Partial<TeardownPlatformOps> = {},
): SimulatedTeardownHarness {
  const recordedSignals: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  const observedExpectedTokens: Array<{
    readonly pid: number
    readonly expectedToken?: { readonly tokenDev: string; readonly tokenInode: string }
  }> = []
  const admittedOwnedPids = new Set<number>()
  const stoppedPids = new Set<number>()
  const killedPids = new Set<number>()

  const hasExitedMarker = (pid: number): boolean => (
    markerDir !== undefined && existsSync(join(markerDir, `exited-${String(pid)}.flag`))
  )

  const isOwnedAlivePid = (pid: number): boolean => (
    admittedOwnedPids.has(pid) && !killedPids.has(pid) && !hasExitedMarker(pid)
  )

  const ops: TeardownPlatformOps = {
    ...posixFsTeardownOps,
    probeProcessGroupAlive: pgid => isOwnedAlivePid(pgid),
    inspectProcess: (pid, expectedToken) => {
      observedExpectedTokens.push({ pid, ...(expectedToken === undefined ? {} : { expectedToken }) })
      if (pid === SYNTHETIC_HELPER_PID) {
        return {
          alive: false,
          pid,
          pgid: pid,
          startTime: 'Mon Dec 22 10:00:01 2026',
          executablePath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
          codeSignValid: true,
          holdsLeaseFd: true,
          holdsTokenFd: true,
        }
      }
      if (
        markerDir !== undefined
        && childGuard.ownedSpawnedPids.has(pid)
        && pid !== process.pid
        && !killedPids.has(pid)
        && !hasExitedMarker(pid)
      ) {
        admittedOwnedPids.add(pid)
        return {
          alive: true,
          pid,
          pgid: pid,
          startTime: 'Mon Dec 22 10:00:00 2026',
          executablePath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
          codeSignValid: true,
          holdsLeaseFd: true,
          holdsTokenFd: true,
        }
      }
      return undefined
    },
    waitpidNoHang: (pid) => {
      if (!isOwnedAlivePid(pid)) return 'echild'
      return stoppedPids.has(pid) ? 'stopped' : 'running'
    },
    signalProcess: (target, signal) => {
      recordedSignals.push({ target, signal })
      const pid = Math.abs(target)
      if (!isOwnedAlivePid(pid)) return 'esrch'
      if (signal === 'SIGSTOP') stoppedPids.add(pid)
      if (signal === 'SIGKILL') {
        killedPids.add(pid)
        if (markerDir !== undefined) {
          try { writeFileSync(join(markerDir, `exited-${String(pid)}.flag`), '1', 'utf8') } catch { /* ignore */ }
        }
      }
      return 'ok'
    },
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    ...overrides,
  }

  return { ops, recordedSignals, observedExpectedTokens }
}

/**
 * Create a disposable fake sealed `<dir>/FakeOctopus.app` directory layout with a programmable
 * Node-backed `octopus-assist-helper` script speaking fd 3 (control-in) and fd 4 (status-out),
 * plus a real canonical private temporary fixture document file under `dir`.
 */
async function createFakeSealedBundle(dir: string, helperNodeScript: string): Promise<{
  readonly nodePath: string
  readonly helperPath: string
  readonly appRoot: string
  readonly fixtureDocPath: string
}> {
  const appRoot = join(dir, 'FakeOctopus.app')
  const nodePath = join(appRoot, 'Contents/Resources/resources/node')
  const helperPath = join(appRoot, 'Contents/Helpers/octopus-assist-helper')
  const fixtureDocPath = join(dir, 'fixture-doc.txt')
  const libDir = join(
    appRoot,
    'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
  )
  const assistDir = join(appRoot, 'Contents/Resources/resources/assist')
  await mkdir(join(appRoot, 'Contents/Resources/resources'), { recursive: true })
  await mkdir(join(appRoot, 'Contents/Helpers'), { recursive: true })
  await mkdir(libDir, { recursive: true })
  await mkdir(assistDir, { recursive: true })

  await writeFile(fixtureDocPath, 'fixture document\n', 'utf8')
  await writeFile(nodePath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(nodePath, 0o755)
  await writeFile(join(libDir, 'assist-supervisor.js'), '// fake sealed supervisor\n', 'utf8')
  await writeFile(join(libDir, 'assist-worker.js'), '// fake sealed worker\n', 'utf8')

  const wrappedScript = `
import { appendFileSync as __appendFileSync, closeSync, writeFileSync } from 'node:fs'
import { join as __join } from 'node:path'
const __exitedPath = __join(${JSON.stringify(dir)}, 'exited-' + String(process.pid) + '.flag')
const __controlLogPath = __join(${JSON.stringify(dir)}, 'control-received.jsonl')
const __recordControl = (line) => { try { __appendFileSync(__controlLogPath, line + '\\n', 'utf8') } catch {} }
const __clearMarker = () => { try { writeFileSync(__exitedPath, '1', 'utf8') } catch {} }
const __cleanExit = (code) => {
  try { closeSync(6) } catch {}
  setTimeout(() => { __clearMarker(); process.exit(code) }, 15)
}
process.on('exit', __clearMarker)
process.on('SIGTERM', () => { __cleanExit(0) })
${helperNodeScript}
`
  const scriptPath = join(dir, 'fake-helper-entry.mjs')
  await writeFile(scriptPath, wrappedScript, 'utf8')
  await writeFile(
    helperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    'utf8',
  )
  await chmod(helperPath, 0o755)

  return { nodePath, helperPath, appRoot, fixtureDocPath }
}

function makeHostOps(
  sealedNodePath: string,
  dshHome: string,
  appData: string,
  overrides: Partial<DesktopAssistHostOps> = {},
): DesktopAssistHostOps {
  return {
    execPath: () => sealedNodePath,
    env: () => ({ OCTOPUS_APP_DATA: appData }),
    dshHome: () => dshHome,
    platform: () => 'darwin',
    arch: () => 'arm64',
    teardownOps: makeSimulatedTeardownOps(dshHome).ops,
    verifyCarrierAncestry: () => true,
    sealedPolicy: makeEnabledPolicy(),
    ...overrides,
  }
}

describe('deriveSealedAppBundlePaths and createDarwinTeardownPlatformOps safety guards', () => {
  it('derives sealed paths only from a valid <App>.app/Contents/Resources/resources/node path', () => {
    expect(deriveSealedAppBundlePaths('/usr/local/bin/node')).toBeUndefined()
    expect(deriveSealedAppBundlePaths('/Applications/NotAnApp/Contents/Resources/resources/node')).toBeUndefined()
    const valid = deriveSealedAppBundlePaths('/Applications/Octopus.app/Contents/Resources/resources/node')
    expect(valid).toBeDefined()
    expect(valid!.appRoot).toBe('/Applications/Octopus.app')
    expect(valid!.helperPath).toBe('/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper')
    expect(valid!.supervisorEntry).toContain('assist-supervisor.js')
    expect(valid!.workerEntry).toContain('assist-worker.js')
  })

  it('refuses signalling Host PID/0/-1/1 and rejects invalid PID/PGID inputs without invoking process.kill', async () => {
    const dir = await makeTempDir('assist-darwin-guards-')
    const lockPath = lockFilePath(dir)
    const defaultOps = createDarwinTeardownPlatformOps({ canonicalLockPath: lockPath })

    // Fail-closed sentinel EOF default when unbound; true only when explicitly bound.
    expect(await defaultOps.probeSentinelEof()).toBe(false)
    const boundOps = createDarwinTeardownPlatformOps({
      canonicalLockPath: lockPath,
      sentinelProbe: async () => true,
    })
    expect(await boundOps.probeSentinelEof()).toBe(true)

    // Hard safety guards refuse signalling self or special PIDs/PGIDs BEFORE reaching process.kill.
    expect(defaultOps.signalProcess(process.pid, 'SIGTERM')).toBe('esrch')
    expect(defaultOps.signalProcess(0, 'SIGTERM')).toBe('esrch')
    expect(defaultOps.signalProcess(-1, 'SIGTERM')).toBe('esrch')
    expect(defaultOps.signalProcess(1, 'SIGTERM')).toBe('esrch')

    // Invalid PGID/PID probes fail closed before reaching process.kill or ps.
    expect(defaultOps.probeProcessGroupAlive(0)).toBe(false)
    expect(defaultOps.probeProcessGroupAlive(1)).toBe(false)
    expect(defaultOps.probeProcessGroupAlive(1.5)).toBe(false)
    expect(defaultOps.waitpidNoHang(0)).toBe('echild')
    expect(defaultOps.waitpidNoHang(-1)).toBe('echild')
    expect(defaultOps.inspectProcess(0)).toBeUndefined()
    expect(defaultOps.inspectProcess(-1)).toBeUndefined()

    // probeFlockFree operates strictly on our private temp lock file.
    expect(await defaultOps.probeFlockFree(lockPath)).toBe(true)
    const held = await acquireDesktopLease(lockPath)
    cleanups.push(() => held.release())
    expect(await defaultOps.probeFlockFree(lockPath)).toBe(false)
    await held.release()
    expect(await defaultOps.probeFlockFree(lockPath)).toBe(true)

    // Self-PGID lookup ran through the deterministic stub (cached after first call); unexpected ps/lsof calls are refused pre-spawn.
    expect(childGuard.selfPgidQueries.length).toBeGreaterThanOrEqual(1)
    expect(() => spawnSync('/bin/ps', ['-axo', 'pid,pgid'])).toThrow(/unexpected spawnSync\(\/bin\/ps/)
    expect(() => spawnSync('/usr/sbin/lsof', ['-F', 'pni'])).toThrow(/unexpected spawnSync\(\/usr\/sbin\/lsof/)
    expect(childGuard.rejectedSpawnSyncCalls).toHaveLength(2)
    expect(processKillSpy).not.toHaveBeenCalled()
  })
})

describe('DesktopAssistService readiness, history, reconciliation, and refusal paths', () => {
  it('evaluates inspectCarrierReadiness blockers, AX channel fallback disposal, reconcilePendingRun, and reconcileActionOutcome', async () => {
    const dir = await makeTempDir('assist-readiness-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, 'process.exit(0)\n')

    // 1. Unsupported platform + unsealed runtime + missing OCTOPUS_APP_DATA -> all blockers reported.
    const badEnvSvc = new DesktopAssistService({}, [], {
      execPath: () => '/usr/bin/node',
      env: () => ({}),
      dshHome: () => dir,
      platform: () => 'linux',
      arch: () => 'x64',
      teardownOps: makeSimulatedTeardownOps().ops,
      verifyCarrierAncestry: () => false,
    })
    const rBad = badEnvSvc.inspectCarrierReadiness()
    expect(rBad.platformSupported).toBe(false)
    expect(rBad.sealedBundleDetected).toBe(false)
    expect(rBad.canonicalAppDataDir).toBeUndefined()
    expect(rBad.canLaunchGuide).toBe(false)
    expect(rBad.canLaunchEdit).toBe(false)
    expect(rBad.blockers.length).toBeGreaterThanOrEqual(4)

    // reconcilePendingRun without OCTOPUS_APP_DATA returns confirmed: false.
    expect(await badEnvSvc.reconcilePendingRun()).toMatchObject({
      confirmed: false,
      reason: expect.stringContaining('OCTOPUS_APP_DATA') as string,
    })

    // 2. Sealed runtime with unverified carrier ancestry reports ancestry blocker and never invokes AX probe.
    const axProbeSpy = vi.fn(() => undefined)
    const unverifiedSvc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      verifyCarrierAncestry: () => false,
      resolveAxCarrierLiveness: axProbeSpy,
    }))
    const rUnver = unverifiedSvc.inspectCarrierReadiness()
    expect(rUnver.carrierAncestryVerified).toBe(false)
    expect(rUnver.blockers.some(b => b.includes('ancestry'))).toBe(true)
    expect(axProbeSpy).not.toHaveBeenCalled()

    // 3. Verified ancestry with resolveAxCarrierLiveness returning a live channel disposes the probe channel.
    const probedChannel = createFakeShellChannel()
    const readySvc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      resolveAxCarrierLiveness: () => probedChannel,
      teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
    }))
    const rReady = readySvc.inspectCarrierReadiness()
    expect(rReady.platformSupported).toBe(true)
    expect(rReady.sealedBundleDetected).toBe(true)
    expect(rReady.carrierAncestryVerified).toBe(true)
    expect(rReady.shellLivenessChannelAttached).toBe(true)
    expect(rReady.canLaunchGuide).toBe(true)
    expect(rReady.canLaunchEdit).toBe(true)
    expect(rReady.blockers).toEqual([])
    expect(probedChannel.disposedCount()).toBe(1)

    // reconcilePendingRun with DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER reads absent file in temp appData with zero signals.
    expect(await readySvc.reconcilePendingRun()).toMatchObject({ confirmed: true, removedRecord: false })
    expect(processKillSpy).not.toHaveBeenCalled()

    // reconcileActionOutcome delegates directly to reconcileAssistActionOutcome.
    const reconciled = readySvc.reconcileActionOutcome(
      {
        actionId: 'act-1',
        sessionId: 'sess-1',
        toolCallId: 'call-1',
        actionKind: 'edit',
        phase: 'verified',
        fieldLabel: 'Title',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        sanitizedEvidence: 'matched',
        createdAtMs: 900,
        updatedAtMs: 1000,
      },
      'succeeded',
      true,
      true,
    )
    expect(reconciled.effectivePhase).toBe('verified')
    expect(reconciled.label).toBe('Edit verified')
  })

  it('mounts startup reconciliation and non-blocking cold history prepareOperation on AgentPresetRegistry', async () => {
    const dir = await makeTempDir('assist-mount-reconcile-')
    const appData = join(dir, 'app-data')
    await mkdir(join(appData, 'assist-runs'), { recursive: true })
    // Seed a corrupt active-teardown.json so startupReconcile executes on mount using our simulated adapter.
    await writeFile(activeTeardownPath(appData), '{corrupt', 'utf8')

    // Seed one confirmed task in desktop-assist-actions.sqlite so prepareOperation indexes it.
    const dbPath = join(dir, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })
    writer.recordTaskStart({
      sessionId: 'sess-cold-1',
      createdAtMs: 1000,
      appDisplayName: 'Notes',
      mode: 'guide',
      teardownConfirmed: true,
    })
    writer.close()

    const ctx = await createPresetContext()
    const svc = new DesktopAssistService({}, [], {
      execPath: () => process.execPath,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => dir,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeSimulatedTeardownOps().ops,
      verifyCarrierAncestry: () => false,
    })
    ctx.provide('desktopAssist', svc)
    svc.mountOnContext(ctx)

    const policy = ctx.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)
    expect(typeof policy?.prepareOperation).toBe('function')
    const evaluator = await policy!.prepareOperation!(new AbortController().signal)
    const hdr: SessionHeader = {
      version: 4,
      id: SessionId('sess-cold-1'),
      createdAt: 1000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
    }
    expect(evaluator.evaluateHeader(hdr)).toMatchObject({ visible: true, readOnly: true })
    expect(policy!.evaluateHeader(hdr)).toMatchObject({ visible: true, readOnly: true })

    const overview = await svc.readColdHistoryOverview({
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(['sess-cold-1']),
    })
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      expect(overview.tasks).toHaveLength(1)
    }
  })

  it('returns exact refusal codes for every pre-flight failure in launchTask', async () => {
    const dir = await makeTempDir('assist-refusals-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, 'process.exit(0)\n')

    // 1. UNSUPPORTED_PLATFORM
    const wrongPlat = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      platform: () => 'linux',
    }))
    expect(await wrongPlat.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({ ok: false, code: 'UNSUPPORTED_PLATFORM' })

    // 2. POLICY_DISABLED (guide and edit)
    const guideOff = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      sealedPolicy: resolveAssistPolicyConfig({ guideEnabled: false }),
    }))
    expect(await guideOff.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'guide' }))).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })

    const editOff = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      sealedPolicy: resolveAssistPolicyConfig({ guideEnabled: true, editEnabled: false }),
    }))
    expect(await editOff.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit' }))).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })

    // 3. UNSEALED_RUNTIME
    const unsealed = new DesktopAssistService({}, [], makeHostOps('/usr/bin/node', dir, appData))
    expect(await unsealed.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({ ok: false, code: 'UNSEALED_RUNTIME' })

    // 4. MISSING_APP_DATA
    const noAppData = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      env: () => ({}),
    }))
    expect(await noAppData.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({ ok: false, code: 'MISSING_APP_DATA' })

    // 5. CARRIER_ANCESTRY_UNVERIFIED
    const badAncestry = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      verifyCarrierAncestry: () => false,
    }))
    expect(await badAncestry.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({ ok: false, code: 'CARRIER_ANCESTRY_UNVERIFIED' })

    // 6. CARRIER_SHELL_LIVENESS_UNAVAILABLE
    const noShell = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      resolveAxCarrierLiveness: () => undefined,
    }))
    expect(await noShell.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({ ok: false, code: 'CARRIER_SHELL_LIVENESS_UNAVAILABLE' })

    // 6b. INVALID_DOCUMENT_SCOPE (omitted, empty, and non-canonical bare filename must all refuse fail-closed).
    const scopedCheckSvc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: createFakeShellChannel(),
    }))
    expect(await scopedCheckSvc.launchTask(makeLaunchRequest(undefined))).toMatchObject({
      ok: false,
      code: 'INVALID_DOCUMENT_SCOPE',
    })
    expect(await scopedCheckSvc.launchTask(makeLaunchRequest(undefined, { allowedDocuments: [] }))).toMatchObject({
      ok: false,
      code: 'INVALID_DOCUMENT_SCOPE',
    })
    expect(await scopedCheckSvc.launchTask(makeLaunchRequest(undefined, { allowedDocuments: ['relative-doc.txt'] }))).toMatchObject({
      ok: false,
      code: 'INVALID_DOCUMENT_SCOPE',
    })

    // 7. Unapproved routes fail loud at service construction (sealed policy ceiling enforcement).
    expect(() => new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      sealedPolicy: { ...makeEnabledPolicy(), approvedRoutes: [] },
    }))).toThrow(/approvedRoutes must contain at least one admitted route/)

    // 8. PRIOR_RUN_RECONCILIATION_BLOCKED (corrupt active-teardown.json)
    await mkdir(join(appData, 'assist-runs'), { recursive: true })
    await writeFile(activeTeardownPath(appData), '{corrupt', 'utf8')
    const blocked = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: createFakeShellChannel(),
    }))
    expect(await blocked.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({
      ok: false,
      code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
    })
    await rm(activeTeardownPath(appData))

    // 9. Lease contention -> LAUNCH_FAILED
    const heldLock = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => heldLock.release())
    expect(await blocked.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('shared desktop lease') as string,
    })
    await heldLock.release()

    // 10. Disposed service refuses launch immediately.
    const ctx = await createPresetContext()
    const disposedSvc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: createFakeShellChannel(),
    }))
    disposedSvc.mountOnContext(ctx)
    await ctx.fiber.dispose()
    expect(await disposedSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('disposed') as string,
    })
  })
})

describe('DesktopAssistService full launchTask lifecycle, handshake, watchdog, and disposal races', () => {
  const interactiveHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedBoundTaskRow = (dshHome, sessionId, mode) => {
  if (!dshHome) return
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    const rec = {
      schemaRevision: 4,
      sessionId,
      createdAtMs: Date.now(),
      appDisplayName: 'Fake Fixture',
      mode: mode === 'edit' ? 'edit' : 'guide',
      teardownConfirmed: false,
      targetAppInstance: { pid: 500001, startTimeMs: 1000, bundleId: 'dev.octopus.two-window' },
    }
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify(rec),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'happy'
    const ticketId = msg.helperConfig?.ticketId || ''
    const boundSessionId = 'sess_' + ticketId
    if (mode === 'bad-pgid') {
      emit({ type: 'helper_published', helperPid: 1, helperPgid: 1 })
      return
    }
    if (mode === 'error-event') {
      emit({ type: 'error', reason: 'simulated-helper-error' })
      __clearMarker()
      process.exit(4)
    }
    if (mode === 'error-no-reason') {
      emit({ type: 'error' })
      __clearMarker()
      process.exit(4)
    }
    if (mode === 'early-exit') {
      __clearMarker()
      process.exit(7)
    }
    if (mode === 'silent-timeout') {
      return
    }
    status.write('   \\nnot-json\\n[]\\n')
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'handshake-minimal') {
      seedBoundTaskRow(msg.helperConfig?.dshHome, boundSessionId, msg.helperConfig?.mode)
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', ticketId, sessionId: boundSessionId })
    } else if (mode === 'happy' || mode === 'close-channel' || mode === 'watchdog-timeout' || mode === 'late-pong') {
      seedBoundTaskRow(msg.helperConfig?.dshHome, boundSessionId, msg.helperConfig?.mode)
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: boundSessionId })
    }
  } else if (msg.type === 'shell_pong') {
    // Recorded above in control-received.jsonl so the test verifies real receipt.
  } else if (msg.type === 'shell_pong' && globalThis.__dupAfterSettle) {
    const { ticketId, ownSid } = globalThis.__dupAfterSettle
    globalThis.__dupAfterSettle = undefined
    emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: 'other-session' })
    emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'stale' })
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`

  it('completes full launchTask lifecycle with legacy locks, shell_pong forwarding, handshakeReady, concurrent launch refusal, and idempotent stop', async () => {
    const dir = await makeTempDir('assist-live-happy-')
    const appData = join(dir, 'app-data')
    const legacyLock = join(dir, 'legacy', 'agent-desktop.lock')
    const controlLogPath = join(dir, 'control-received.jsonl')
    await mkdir(appData, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, interactiveHelperScript)
    const shell = createFakeShellChannel()
    const sim = makeSimulatedTeardownOps(dir)

    /* Initialize SQLite store so fake helper seeds the exact ticket-derived boundSessionId row (mirroring real worker Start). */
    const writer = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
    writer.close()

    const svc = new DesktopAssistService({}, [legacyLock], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: shell,
      teardownOps: sim.ops,
    }))

    const outcome = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, {
      mode: 'edit',
      taskText: 'happy',
      preferTextOnly: true,
      locale: 'en',
      expectedTeamId: 'TEAM123456',
    }))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    cleanups.push(async () => {
      await outcome.stop()
      await outcome.exited
    })

    expect(outcome.helperPid).toBe(SYNTHETIC_HELPER_PID)
    expect(outcome.helperPgid).toBe(SYNTHETIC_HELPER_PID)
    expect(childGuard.selfPgidQueries.length).toBeGreaterThanOrEqual(1)

    // Second concurrent launch is rejected with TASK_ALREADY_ACTIVE.
    expect(await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath))).toMatchObject({
      ok: false,
      code: 'TASK_ALREADY_ACTIVE',
    })

    // Fresh shell pong is forwarded to the live peer and must actually arrive on control fd 3.
    shell.emitPong()
    await expect.poll(async () => {
      try {
        return await readFile(controlLogPath, 'utf8')
      } catch {
        return ''
      }
    }, { timeout: 2000 }).toContain('"type":"shell_pong"')

    const hs = await outcome.handshakeReady
    expect(hs.ok).toBe(true)
    expect(hs.workerPid).toBe(SYNTHETIC_WORKER_PID)
    expect(hs.sessionId).toMatch(/^sess_[0-9a-f-]+$/i)

    // Idempotent stop returns the same confirmed TeardownResult and releases locks with zero real OS signals.
    const [stop1, stop2] = await Promise.all([outcome.stop(), outcome.stop()])
    expect(stop1.confirmed).toBe(true)
    expect(stop2).toBe(stop1)
    expect(await outcome.exited).toBe(0)

    const receivedTypes = (await readFile(controlLogPath, 'utf8'))
      .trim()
      .split('\n')
      .map(line => (JSON.parse(line) as { readonly type?: string }).type)
    expect(receivedTypes).toContain('launch')
    expect(receivedTypes).toContain('shell_pong')
    expect(receivedTypes).toContain('stop')

    // No signal may ever be attempted against synthetic helper identity (it is not alive in our simulated table).
    expect(sim.recordedSignals.some(s => Math.abs(s.target) === SYNTHETIC_HELPER_PID)).toBe(false)
    expect(sim.observedExpectedTokens.some(
      entry => entry.expectedToken !== undefined
        && entry.expectedToken.tokenDev.length > 0
        && entry.expectedToken.tokenInode.length > 0,
    )).toBe(true)
    expect(childGuard.rejectedSpawnSyncCalls).toEqual([])
    expect(processKillSpy).not.toHaveBeenCalled()

    // Both canonical and legacy locks are released after confirmed stop.
    const checkCanonical = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => checkCanonical.release())
    const checkLegacy = await acquireDesktopLease(legacyLock)
    cleanups.push(() => checkLegacy.release())
  })

  it('stops active run on shell channel close, late pong past upstream budget, and host watchdog expiry', async () => {
    const dir = await makeTempDir('assist-live-triggers-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, interactiveHelperScript)

    /* Initialize SQLite store so fake helper seeds the exact ticket-derived boundSessionId row for each launch. */
    const writer = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
    writer.close()

    // 1. Shell channel close triggers stop.
    const shellClose = createFakeShellChannel()
    const svc1 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: shellClose,
    }))
    const out1 = await svc1.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'close-channel' }))
    expect(out1.ok).toBe(true)
    if (out1.ok) {
      cleanups.push(async () => { await out1.stop(); await out1.exited })
      await out1.handshakeReady
      shellClose.emitClosed()
      expect(await out1.exited).toBe(0)
      expect((await out1.stop()).confirmed).toBe(true)
    }

    // 2. Late pong arriving after upstream budget triggers stop.
    let clock = 1000
    const shellLate = createFakeShellChannel()
    const svc2 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: shellLate,
      teardownOps: makeSimulatedTeardownOps(dir, { nowMs: () => clock }).ops,
      sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 200, helperHeartbeatMissLimit: 2 }),
    }))
    const out2 = await svc2.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'late-pong' }))
    expect(out2.ok).toBe(true)
    if (out2.ok) {
      cleanups.push(async () => { await out2.stop(); await out2.exited })
      await out2.handshakeReady
      clock += 500
      shellLate.emitPong()
      expect(await out2.exited).toBe(0)
      expect((await out2.stop()).confirmed).toBe(true)
    }

    // 3. Host watchdog timer triggers stop when no shell pong arrives within budget.
    const shellHang = createFakeShellChannel()
    const svc3 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      shellLivenessChannel: shellHang,
      sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 50, helperHeartbeatMissLimit: 2 }),
    }))
    const out3 = await svc3.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'watchdog-timeout' }))
    expect(out3.ok).toBe(true)
    if (out3.ok) {
      cleanups.push(async () => { await out3.stop(); await out3.exited })
      await out3.handshakeReady
      expect(await out3.exited).toBe(0)
      expect((await out3.stop()).confirmed).toBe(true)
    }
  })

  it('handles helper_published identity failure, error event, early exit, handshake timeout, PGID failure, and publication errors', async () => {
    const dir = await makeTempDir('assist-live-failures-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, interactiveHelperScript)

    const makeSvc = (overrides: Partial<DesktopAssistHostOps> = {}) => new DesktopAssistService(
      {},
      [],
      makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        ...overrides,
      }),
    )

    // 1. Invalid helper_published identity (pid=1, pgid=1).
    expect(await makeSvc().launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'bad-pgid' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('Invalid helper_published identity') as string,
    })

    // 2. Helper reports error event (with and without explicit reason string).
    expect(await makeSvc().launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'error-event' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: 'simulated-helper-error',
    })
    expect(await makeSvc().launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'error-no-reason' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: 'supervisor reported launch error',
    })

    // 2b. Minimal valid handshake_ready (no workerPid) with imageAssistEnabled and own AX channel disposes channel on stop.
    const writerMin = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
    writerMin.close()
    const ownAx = createFakeShellChannel()
    const svcOwnAx = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
      resolveAxCarrierLiveness: () => ownAx,
      sealedPolicy: makeEnabledPolicy({ imageAssistEnabled: true }),
    }))
    const outOwnAx = await svcOwnAx.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'handshake-minimal' }))
    expect(outOwnAx.ok).toBe(true)
    if (outOwnAx.ok) {
      cleanups.push(async () => { await outOwnAx.stop(); await outOwnAx.exited })
      const minHs = await outOwnAx.handshakeReady
      expect(minHs.ok).toBe(true)
      expect(minHs.sessionId).toMatch(/^sess_[0-9a-f-]+$/i)
      expect((await outOwnAx.stop()).confirmed).toBe(true)
      expect(await outOwnAx.exited).toBe(0)
      expect(ownAx.disposedCount()).toBe(1)
    }

    // 3. Helper exits early with code 7 before publishing.
    expect(await makeSvc().launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'early-exit' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('exited with code 7') as string,
    })

    // 4. Helper never publishes within helperHandshakeTimeoutMs.
    expect(await makeSvc({
      sealedPolicy: makeEnabledPolicy({ helperHandshakeTimeoutMs: 80 }),
    }).launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'silent-timeout' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('did not publish verified helper') as string,
    })

    // 5. Supervisor fails to establish isolated subordinate PGID (inspectProcess returns undefined).
    expect(await makeSvc({
      teardownOps: makeSimulatedTeardownOps(dir, { inspectProcess: () => undefined }).ops,
    }).launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'happy' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('isolated subordinate PGID') as string,
    })

    // 5b. Alive helper taking > 200 ms (e.g. cold dyld/codesign) before setpgid(0, 0) succeeds within helperHandshakeTimeoutMs.
    const simDelayed = makeSimulatedTeardownOps(dir)
    const delayedStartMs = Date.now()
    const delayedSvc = makeSvc({
      teardownOps: {
        ...simDelayed.ops,
        inspectProcess(pid, expectedToken) {
          const base = simDelayed.ops.inspectProcess(pid, expectedToken)
          if (base !== undefined && Date.now() - delayedStartMs < 260) {
            return { ...base, pgid: process.ppid }
          }
          return base
        },
      },
    })
    const delayedLaunch = await delayedSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'happy' }))
    expect(delayedLaunch.ok).toBe(true)
    if (delayedLaunch.ok) {
      expect((await delayedLaunch.stop()).confirmed).toBe(true)
    }

    // 6. Unexpected error during pending-spawn publication cleans up token and lock cleanly.
    expect(await makeSvc({
      teardownOps: makeSimulatedTeardownOps(dir, {
        writeTempAndFsync: async () => { throw new Error('simulated disk full') },
      }).ops,
    }).launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'happy' }))).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('simulated disk full') as string,
    })
    // Lock must be released after cleanupPartial!
    const verifyFree = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => verifyFree.release())
  })

  it('cancels and joins cleanup cleanly when plugin disposes during in-flight launch or active run', async () => {
    const dir = await makeTempDir('assist-dispose-races-')
    const appData1 = join(dir, 'app-data-1')
    const appData2 = join(dir, 'app-data-2')
    const appData3 = join(dir, 'app-data-3')
    await mkdir(appData1, { recursive: true })
    await mkdir(appData2, { recursive: true })
    await mkdir(appData3, { recursive: true })
    const bundle = await createFakeSealedBundle(dir, interactiveHelperScript)

    // 1. Dispose during prior-run reconciliation (first await).
    const ctx1 = await createPresetContext()
    let releaseReconcile!: () => void
    const reconcileGate = new Promise<void>((r) => { releaseReconcile = r })
    let enteredReconcile!: () => void
    const atReconcile = new Promise<void>((r) => { enteredReconcile = r })
    const svc1 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData1, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(dir, {
        readFileUtf8: async () => {
          enteredReconcile()
          await reconcileGate
          return undefined
        },
      }).ops,
    }))
    svc1.mountOnContext(ctx1)
    const p1 = svc1.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'happy' }))
    await atReconcile
    const dispose1 = ctx1.fiber.dispose()
    releaseReconcile()
    await dispose1
    expect(await p1).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('disposed') as string,
    })

    // 2. Dispose while awaiting helper handshake publication.
    const ctx2 = await createPresetContext()
    let supSpawnedResolve!: () => void
    const supSpawnedDone = new Promise<void>((r) => { supSpawnedResolve = r })
    const svc2 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData2, {
      shellLivenessChannel: createFakeShellChannel(),
      sealedPolicy: makeEnabledPolicy({ helperHandshakeTimeoutMs: 3000 }),
      teardownOps: makeSimulatedTeardownOps(dir, {
        fsyncDirectory: async (d) => {
          await posixFsTeardownOps.fsyncDirectory(d)
          const cur = await posixFsTeardownOps.readFileUtf8(activeTeardownPath(appData2))
          if (cur?.includes('"phase": "supervisor-spawned"')) {
            supSpawnedResolve()
          }
        },
      }).ops,
    }))
    svc2.mountOnContext(ctx2)
    const p2 = svc2.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'silent-timeout' }))
    await supSpawnedDone
    await new Promise((r) => { setTimeout(r, 20) })
    await ctx2.fiber.dispose()
    expect(await p2).toMatchObject({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: expect.stringContaining('disposed') as string,
    })

    // 3. Dispose while an active run is live stops the run and releases the lock.
    const writer3 = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
    writer3.close()
    const ctx3 = await createPresetContext()
    const svc3 = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData3, {
      shellLivenessChannel: createFakeShellChannel(),
    }))
    svc3.mountOnContext(ctx3)
    const out3 = await svc3.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'happy' }))
    expect(out3.ok).toBe(true)
    if (out3.ok) {
      cleanups.push(async () => { await out3.stop(); await out3.exited })
      await out3.handshakeReady
      await ctx3.fiber.dispose()
      expect(await out3.exited).toBe(0)
    }

    // 4. Dispose right after pending-spawn publication, right after supervisor-spawned, and right after helper-published.
    for (const targetPhase of ['pending-spawn', 'supervisor-spawned', 'helper-published'] as const) {
      const phaseAppData = join(dir, `app-data-${targetPhase}`)
      await mkdir(phaseAppData, { recursive: true })
      const ctxPhase = await createPresetContext()
      let triggerDispose!: () => void
      const phaseHit = new Promise<void>((r) => { triggerDispose = r })
      let releaseWrite!: () => void
      const writeGate = new Promise<void>((r) => { releaseWrite = r })
      let triggered = false
      const svcPhase = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, phaseAppData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(dir, {
          fsyncDirectory: async (d) => {
            await posixFsTeardownOps.fsyncDirectory(d)
            const cur = await posixFsTeardownOps.readFileUtf8(activeTeardownPath(phaseAppData))
            if (!triggered && cur?.includes(`"phase": "${targetPhase}"`)) {
              triggered = true
              triggerDispose()
              await writeGate
            }
          },
        }).ops,
      }))
      svcPhase.mountOnContext(ctxPhase)
      const launchP = svcPhase.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { taskText: 'handshake-minimal' }))
      await phaseHit
      const dispP = ctxPhase.fiber.dispose()
      releaseWrite()
      await dispP
      expect(await launchP).toMatchObject({
        ok: false,
        code: 'LAUNCH_FAILED',
        reason: expect.stringContaining('disposed') as string,
      })
    }

    const freeAfterDispose = await acquireDesktopLease(lockFilePath(appData3))
    cleanups.push(() => freeAfterDispose.release())
  })

  it('enforces immutable ticket/session linkage across all handshake, duplicate, terminal, and pre-handshake stop cases without confirming foreign tasks', async () => {
    const linkageHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Linkage Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'correct'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    const dshHome = msg.helperConfig?.dshHome || ''
    seedTask(dshHome, ownSid)
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode !== 'none') {
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    }
    if (mode === 'correct') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'ok' })
    } else if (mode === 'wrong') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: 'other-session' })
    } else if (mode === 'omitted') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId })
    } else if (mode === 'empty') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: '' })
    } else if (mode === 'bad-ticket') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId: 'wrong-ticket', sessionId: ownSid })
    } else if (mode === 'duplicate-immediate') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: 'other-session' })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'stale' })
    } else if (mode === 'duplicate-after-settle') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      globalThis.__dupAfterSettle = { ticketId, ownSid }
    } else if (mode === 'wrong-result') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: 'other-session', outcome: 'completed', verifiedEdits: 1, summary: 'foreign' })
    } else if (mode === 'no-result-id') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', outcome: 'completed', verifiedEdits: 1, summary: 'missing-id' })
    } else if (mode === 'early') {
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'too-early' })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
    } else if (mode === 'none') {
      // Intentionally emit neither handshake_ready nor worker_result; stop() must still confirm ownSid!
    }
  } else if (msg.type === 'shell_pong' && globalThis.__dupAfterSettle) {
    const { ticketId, ownSid } = globalThis.__dupAfterSettle
    globalThis.__dupAfterSettle = undefined
    emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: 'other-session' })
    emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'stale' })
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    const modes = [
      'correct',
      'wrong',
      'omitted',
      'empty',
      'bad-ticket',
      'duplicate-immediate',
      'duplicate-after-settle',
      'wrong-result',
      'no-result-id',
      'early',
      'none',
    ] as const

    for (const mode of modes) {
      const dir = await makeTempDir(`assist-link-${mode}-`)
      const appData = join(dir, 'app-data')
      await mkdir(appData, { recursive: true })
      const dbPath = join(dir, 'desktop-assist-actions.sqlite')
      const writer = await AssistActionsWriter.open(dbPath, 100)
      writer.recordTaskStart({
        sessionId: 'other-session',
        createdAtMs: 1000,
        appDisplayName: 'Unrelated Foreign Task',
        mode: 'edit',
        teardownConfirmed: false,
      })
      writer.close()

      const bundle = await createFakeSealedBundle(dir, linkageHelperScript)
      const shell = createFakeShellChannel()
      const forwardedResultSids: string[] = []
      const svc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: shell,
        teardownOps: makeSimulatedTeardownOps(dir).ops,
      }))

      const out = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, {
        mode: 'edit',
        taskText: mode,
        onEvent: (ev) => {
          if (ev.type === 'worker_result') {
            forwardedResultSids.push(ev.sessionId)
          }
        },
      }))
      expect(out.ok, `mode=${mode}`).toBe(true)
      if (!out.ok) continue

      if (mode === 'none') {
        const stopRes = await out.stop()
        expect(stopRes.confirmed, `mode=${mode}`).toBe(true)
        await out.exited
      } else {
        const hs = await out.handshakeReady
        if (mode === 'duplicate-after-settle') {
          expect(hs.ok).toBe(true)
          shell.emitPong()
        }
        const res = await out.result
        const stopRes = await out.stop()
        expect(stopRes.confirmed, `mode=${mode}`).toBe(true)
        await out.exited

        if (mode === 'correct') {
          expect(hs.ok).toBe(true)
          expect(res?.outcome).toBe('completed')
          expect(forwardedResultSids).toEqual([hs.sessionId])
        } else if (mode === 'duplicate-after-settle') {
          expect(hs.ok, `mode=${mode}`).toBe(true)
          expect(res?.outcome, `mode=${mode}`).toBe('failed')
          expect(forwardedResultSids, `mode=${mode}`).toEqual([])
        } else if (mode === 'duplicate-immediate' || mode === 'wrong-result' || mode === 'no-result-id') {
          expect(res?.outcome, `mode=${mode}`).toBe('failed')
          expect(forwardedResultSids, `mode=${mode}`).toEqual([])
        } else {
          expect(hs.ok, `mode=${mode}`).toBe(false)
          expect(res?.outcome, `mode=${mode}`).toBe('failed')
          expect(forwardedResultSids, `mode=${mode}`).toEqual([])
        }
      }

      /* Verify SQLite: ONLY own bound session is confirmed; unrelated foreign task stays strictly false! */
      const overview = await svc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(overview.status, `mode=${mode}`).toBe('ok')
      if (overview.status === 'ok') {
        const foreign = overview.tasks.find(t => t.sessionId === 'other-session')
        const own = overview.tasks.find(t => t.sessionId !== 'other-session')
        expect(foreign?.teardownConfirmed, `mode=${mode}: foreign row must never confirm`).toBe(false)
        expect(own?.teardownConfirmed, `mode=${mode}: bound own row must confirm`).toBe(true)
      }
    }
  }, 20_000)

  it('propagates sealed maxCropPixels/maxCropBytes in launch config and strictly validates canonical uint64 decimal native_start_confirmed and control_event sequences', async () => {
    const nativeEventsHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Native Events Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'happy-guide'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    if (mode === 'start-before-pub') {
      emit({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 0 })
      return
    }
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'happy-guide') {
      /* Guide trace: pre-ready observer_pause -> handshake_ready -> resume -> next -> observer_pause -> stop! */
      emit({ type: 'native_start_confirmed', monotonicNs: '9', revocationSeq: 1, path: '/secret/strip', windowId: 99 })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '10', revocationSeq: 2 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '9007199254740992', revocationSeq: 3 })
      emit({ type: 'control_event', action: 'next', monotonicNs: '9007199254740993', revocationSeq: 3, coordinates: [1, 2] })
      emit({ type: 'control_event', action: 'next', monotonicNs: '9007199254740994', revocationSeq: 3 })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '9072000000000001', revocationSeq: 4 })
      emit({ type: 'control_event', action: 'stop', monotonicNs: '18446744073709551615', revocationSeq: 5 })
    } else if (mode === 'happy-edit') {
      /* Edit trace: pre-ready takeover -> handshake_ready -> resume -> takeover -> stop! */
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'control_event', action: 'takeover', monotonicNs: '200', revocationSeq: 1 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 2 })
      emit({ type: 'control_event', action: 'takeover', monotonicNs: '400', revocationSeq: 3 })
      emit({ type: 'control_event', action: 'stop', monotonicNs: '500', revocationSeq: 4 })
    } else if (mode === 'dup-start') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 1 })
      emit({ type: 'native_start_confirmed', monotonicNs: '1100', revocationSeq: 1 })
    } else if (mode === 'handshake-no-start') {
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
    } else if (mode === 'handshake-after-stop') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'control_event', action: 'stop', monotonicNs: '1100', revocationSeq: 1 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
    } else if (mode === 'regress-seq') {
      /* Adjacent 1 ns regression above 2^53 (9007199254740993 -> 9007199254740992) MUST be caught by exact BigInt! */
      emit({ type: 'native_start_confirmed', monotonicNs: '9007199254740993', revocationSeq: 2 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'next', monotonicNs: '9007199254740992', revocationSeq: 2 })
    } else if (mode === 'bad-action') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'bogus', monotonicNs: '1100', revocationSeq: 1 })
    } else if (mode === 'pre-hs-next') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'control_event', action: 'next', monotonicNs: '1100', revocationSeq: 0 })
    } else if (mode === 'resume-without-pause') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '1100', revocationSeq: 1 })
    } else if (mode === 'next-in-edit') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'next', monotonicNs: '1100', revocationSeq: 0 })
    } else if (mode === 'next-while-paused') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '1100', revocationSeq: 1 })
      emit({ type: 'control_event', action: 'next', monotonicNs: '1200', revocationSeq: 1 })
    } else if (mode === 'same-gen-resume') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 1 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '1100', revocationSeq: 2 })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '1200', revocationSeq: 2 })
    } else if (mode === 'stale-pause-after-resume') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 1 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '1100', revocationSeq: 2 })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '1200', revocationSeq: 3 })
      emit({ type: 'control_event', action: 'observer_pause', monotonicNs: '1200', revocationSeq: 3 })
    } else if (mode === 'next-after-result') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 0, summary: 'done' })
      emit({ type: 'control_event', action: 'next', monotonicNs: '1200', revocationSeq: 0 })
    } else if (mode === 'start-after-error') {
      emit({ type: 'error', reason: 'simulated supervisor error' })
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
    } else if (mode === 'post-stop-resume') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'stop', monotonicNs: '1100', revocationSeq: 2 })
      emit({ type: 'control_event', action: 'resume', monotonicNs: '1200', revocationSeq: 2 })
    } else if (mode === 'malformed-leading-zero') {
      emit({ type: 'native_start_confirmed', monotonicNs: '01', revocationSeq: 1 })
    } else if (mode === 'malformed-number-type') {
      emit({ type: 'native_start_confirmed', monotonicNs: 1000, revocationSeq: 1 })
    } else if (mode === 'malformed-overflow') {
      emit({ type: 'native_start_confirmed', monotonicNs: '18446744073709551616', revocationSeq: 1 })
    } else if (mode === 'malformed-stop-revokes') {
      emit({ type: 'native_start_confirmed', monotonicNs: '1000', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'control_event', action: 'stop', monotonicNs: '+10', revocationSeq: 2 })
    }
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    /* 1a. Positive guide-mode path (including pre-ready observer_pause -> handshake_ready -> resume -> next -> stop)
       + maxCropPixels/maxCropBytes forwarded from sealed policy & sanitized events relayed in order. */
    const dir = await makeTempDir('assist-native-ev-guide-')
    const appData = join(dir, 'app-data')
    await mkdir(appData, { recursive: true })
    const writer = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
    writer.close()
    const bundle = await createFakeSealedBundle(dir, nativeEventsHelperScript)
    const receivedEvents: Array<Record<string, unknown>> = []
    const svc = new DesktopAssistService(
      { maxCropPixels: 262_144, maxCropBytes: 131_072 },
      [],
      makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(dir).ops,
        sealedPolicy: makeEnabledPolicy({ maxCropPixels: 524_288, maxCropBytes: 262_144 }),
      }),
    )
    const out = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, {
      mode: 'guide',
      taskText: 'happy-guide',
      onEvent: (ev) => { receivedEvents.push({ ...ev }) },
    }))
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect((await out.handshakeReady).ok).toBe(true)
      await expect.poll(() => receivedEvents.length, { timeout: 2_000 }).toBe(7)
      expect((await out.stop()).confirmed).toBe(true)
      await out.exited
    }
    const launchLine = (await readFile(join(dir, 'control-received.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .find(m => m.type === 'launch')
    const cfg = launchLine?.helperConfig as Record<string, unknown> | undefined
    expect(cfg?.maxCropPixels).toBe(262_144)
    expect(cfg?.maxCropBytes).toBe(131_072)
    /* Sanitized events carry ONLY canonical uint64 decimal strings & typed metadata (no leaked path/windowId/coordinates!). */
    expect(receivedEvents).toEqual([
      { type: 'native_start_confirmed', monotonicNs: '9', revocationSeq: 1 },
      { type: 'control_event', action: 'observer_pause', monotonicNs: '10', revocationSeq: 2 },
      { type: 'control_event', action: 'resume', monotonicNs: '9007199254740992', revocationSeq: 3 },
      { type: 'control_event', action: 'next', monotonicNs: '9007199254740993', revocationSeq: 3 },
      { type: 'control_event', action: 'next', monotonicNs: '9007199254740994', revocationSeq: 3 },
      { type: 'control_event', action: 'observer_pause', monotonicNs: '9072000000000001', revocationSeq: 4 },
      { type: 'control_event', action: 'stop', monotonicNs: '18446744073709551615', revocationSeq: 5 },
    ])

    /* 1b. Positive edit-mode path (pre-ready takeover -> handshake_ready -> resume -> takeover -> stop). */
    const editDir = await makeTempDir('assist-native-ev-edit-')
    const editAppData = join(editDir, 'app-data')
    await mkdir(editAppData, { recursive: true })
    const wEdit = await AssistActionsWriter.open(join(editDir, 'desktop-assist-actions.sqlite'), 100)
    wEdit.close()
    const editBundle = await createFakeSealedBundle(editDir, nativeEventsHelperScript)
    const editEvents: Array<Record<string, unknown>> = []
    const editSvc = new DesktopAssistService({}, [], makeHostOps(editBundle.nodePath, editDir, editAppData, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(editDir).ops,
    }))
    const editOut = await editSvc.launchTask(makeLaunchRequest(editBundle.fixtureDocPath, {
      mode: 'edit',
      taskText: 'happy-edit',
      onEvent: (ev) => { editEvents.push({ ...ev }) },
    }))
    expect(editOut.ok).toBe(true)
    if (editOut.ok) {
      expect((await editOut.handshakeReady).ok).toBe(true)
      await expect.poll(() => editEvents.length, { timeout: 2_000 }).toBe(5)
      expect((await editOut.stop()).confirmed).toBe(true)
      await editOut.exited
    }
    expect(editEvents).toEqual([
      { type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
      { type: 'control_event', action: 'takeover', monotonicNs: '200', revocationSeq: 1 },
      { type: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 2 },
      { type: 'control_event', action: 'takeover', monotonicNs: '400', revocationSeq: 3 },
      { type: 'control_event', action: 'stop', monotonicNs: '500', revocationSeq: 4 },
    ])

    /* 2. Negative sequence/lifecycle/state/mode/malformed uint64 violation paths MUST abort fail-closed and never emit invalid events! */
    const badCases: Array<{ readonly taskText: string; readonly mode: 'guide' | 'edit'; readonly expectLaunchFail?: boolean; readonly forbidEvent?: string }> = [
      { taskText: 'start-before-pub', mode: 'guide', expectLaunchFail: true, forbidEvent: 'native_start_confirmed' },
      { taskText: 'dup-start', mode: 'guide' },
      { taskText: 'handshake-no-start', mode: 'guide' },
      { taskText: 'handshake-after-stop', mode: 'guide' },
      { taskText: 'regress-seq', mode: 'guide' },
      { taskText: 'bad-action', mode: 'guide' },
      { taskText: 'pre-hs-next', mode: 'guide', forbidEvent: 'control_event' },
      { taskText: 'resume-without-pause', mode: 'guide', forbidEvent: 'control_event' },
      { taskText: 'next-in-edit', mode: 'edit', forbidEvent: 'control_event' },
      { taskText: 'next-while-paused', mode: 'guide' },
      { taskText: 'same-gen-resume', mode: 'guide' },
      { taskText: 'stale-pause-after-resume', mode: 'guide' },
      { taskText: 'next-after-result', mode: 'guide', forbidEvent: 'control_event' },
      { taskText: 'start-after-error', mode: 'guide', forbidEvent: 'native_start_confirmed' },
      { taskText: 'post-stop-resume', mode: 'guide' },
      { taskText: 'malformed-leading-zero', mode: 'guide' },
      { taskText: 'malformed-number-type', mode: 'guide' },
      { taskText: 'malformed-overflow', mode: 'guide' },
      { taskText: 'malformed-stop-revokes', mode: 'guide' },
    ]
    for (const bc of badCases) {
      const badDir = await makeTempDir(`assist-native-ev-${bc.taskText}-`)
      const badAppData = join(badDir, 'app-data')
      await mkdir(badAppData, { recursive: true })
      const wBad = await AssistActionsWriter.open(join(badDir, 'desktop-assist-actions.sqlite'), 100)
      wBad.close()
      const badBundle = await createFakeSealedBundle(badDir, nativeEventsHelperScript)
      const badEvents: Array<Record<string, unknown>> = []
      const badSvc = new DesktopAssistService({}, [], makeHostOps(badBundle.nodePath, badDir, badAppData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(badDir).ops,
      }))
      const badOut = await badSvc.launchTask(makeLaunchRequest(badBundle.fixtureDocPath, {
        mode: bc.mode,
        taskText: bc.taskText,
        onEvent: (ev) => { badEvents.push({ ...ev }) },
      }))
      if (bc.expectLaunchFail) {
        expect(badOut.ok, `badMode=${bc.taskText}`).toBe(false)
      } else {
        expect(badOut.ok, `badMode=${bc.taskText}`).toBe(true)
        if (badOut.ok) {
          const res = await badOut.result
          expect(res?.outcome, `badMode=${bc.taskText}`).toBe('failed')
          expect((await badOut.stop()).confirmed, `badMode=${bc.taskText}`).toBe(true)
          await badOut.exited
        }
      }
      if (bc.forbidEvent !== undefined) {
        expect(badEvents.some(e => e.type === bc.forbidEvent), `badMode=${bc.taskText}`).toBe(false)
      }
    }
  }, 20_000)

  it('preserves bound teardown proof in cleanupPartial on phase-3 disposal/write-rejection (live or exited) and aborts synchronous burst worker_result duplicates (audit40)', async () => {
    const partialHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Partial Cleanup Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'exit-4-before-ready'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'exit-4-before-ready') {
      setTimeout(() => {
        __clearMarker()
        process.exit(4)
      }, 15)
    } else if (mode === 'burst-results') {
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 1, summary: 'first' })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'failed', verifiedEdits: 0, summary: 'second' })
    }
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    /* 1. Dispose during phase-3 helper-published write (both while child is live AND after child exits 4):
       cleanupPartial MUST run bound-owner proof handoff, confirming ONLY bound own row and leaving other-session false! */
    for (const scenario of ['dispose-live', 'dispose-exited', 'reject-write-exited'] as const) {
      const dir = await makeTempDir(`assist-partial-${scenario}-`)
      const appData = join(dir, 'app-data')
      await mkdir(appData, { recursive: true })
      const dbPath = join(dir, 'desktop-assist-actions.sqlite')
      const w = await AssistActionsWriter.open(dbPath, 100)
      w.recordTaskStart({
        sessionId: 'other-session',
        createdAtMs: 1000,
        appDisplayName: 'Unrelated Foreign Task',
        mode: 'edit',
        teardownConfirmed: false,
      })
      w.close()

      const bundle = await createFakeSealedBundle(dir, partialHelperScript)
      const ctx = await createPresetContext()
      let releaseGate!: () => void
      const writeGate = new Promise<void>((r) => { releaseGate = r })
      let hitPhase3!: () => void
      const atPhase3 = new Promise<void>((r) => { hitPhase3 = r })
      let phase3Seen = false

      const svc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(dir, {
          writeTempAndFsync: async (tempPath, content) => {
            if (!phase3Seen && content.includes('"phase": "helper-published"')) {
              phase3Seen = true
              if (scenario === 'reject-write-exited') {
                throw new Error('simulated phase-3 publish write failure')
              }
              hitPhase3()
              await writeGate
            }
            await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
          },
        }).ops,
      }))
      svc.mountOnContext(ctx)

      const launchP = svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, {
        mode: 'edit',
        taskText: scenario === 'dispose-live' ? 'stay-live' : 'exit-4-before-ready',
      }))

      if (scenario !== 'reject-write-exited') {
        await atPhase3
        if (scenario === 'dispose-exited') {
          await new Promise(r => setTimeout(r, 40))
        }
        const disposeP = ctx.fiber.dispose()
        releaseGate()
        await disposeP
      }

      const outcome = await launchP
      expect(outcome.ok, scenario).toBe(false)

      const overview = await svc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(overview.status, scenario).toBe('ok')
      if (overview.status === 'ok') {
        const foreign = overview.tasks.find(t => t.sessionId === 'other-session')
        const own = overview.tasks.find(t => t.sessionId !== 'other-session')
        expect(foreign?.teardownConfirmed, `${scenario}: foreign row stays false`).toBe(false)
        expect(own?.teardownConfirmed, `${scenario}: bound own row MUST confirm via cleanupPartial`).toBe(true)
      }
    }

    /* 2. Synchronous burst of duplicate worker_result lines while handshake persistence is pending MUST abort both! */
    const burstDir = await makeTempDir('assist-burst-results-')
    const burstAppData = join(burstDir, 'app-data')
    await mkdir(burstAppData, { recursive: true })
    const wBurst = await AssistActionsWriter.open(join(burstDir, 'desktop-assist-actions.sqlite'), 100)
    wBurst.recordTaskStart({
      sessionId: 'other-session',
      createdAtMs: 1000,
      appDisplayName: 'Unrelated Foreign Task',
      mode: 'edit',
      teardownConfirmed: false,
    })
    wBurst.close()
    const burstBundle = await createFakeSealedBundle(burstDir, partialHelperScript)
    const forwardedResults: string[] = []
    const burstSvc = new DesktopAssistService({}, [], makeHostOps(burstBundle.nodePath, burstDir, burstAppData, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(burstDir).ops,
    }))
    const burstOut = await burstSvc.launchTask(makeLaunchRequest(burstBundle.fixtureDocPath, {
      mode: 'edit',
      taskText: 'burst-results',
      onEvent: (ev) => {
        if (ev.type === 'worker_result') forwardedResults.push(ev.sessionId)
      },
    }))
    expect(burstOut.ok).toBe(true)
    if (burstOut.ok) {
      const burstRes = await burstOut.result
      expect(burstRes?.outcome).toBe('failed')
      expect(forwardedResults).toEqual([])
      expect((await burstOut.stop()).confirmed).toBe(true)
      await burstOut.exited
    }
    const burstOverview = await burstSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(burstOverview.status).toBe('ok')
    if (burstOverview.status === 'ok') {
      expect(burstOverview.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed).toBe(false)
      expect(burstOverview.tasks.find(t => t.sessionId !== 'other-session')?.teardownConfirmed).toBe(true)
    }
  })

  const probeRealFlockFree = async (lockPath: string): Promise<boolean> => {
    try {
      const lease = await acquireDesktopLease(lockPath)
      await lease.release()
      return true
    } catch {
      return false
    }
  }

  it('retains unresolved partial-cleanup lease/sentinel across failed proof and delayed exit and recovers on same and fresh service with real flock (audit45)', async () => {
    const delayedHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Audit45 Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

let ignoreStop = false
ctrl.on('end', () => { if (!ignoreStop) __cleanExit(0) })
ctrl.on('close', () => { if (!ignoreStop) __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'ok'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    if (mode === 'fail-delay') {
      ignoreStop = true
      /* Stay alive well past cleanupPartial's wait + teardown budget (~410ms), then exit 4 cleanly after ~850ms! */
      setTimeout(() => { __clearMarker(); process.exit(4) }, 850)
    }
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'ok') {
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 0, summary: 'ok' })
    } else if (mode === 'fail-proof') {
      setTimeout(() => { __clearMarker(); process.exit(4) }, 10)
    }
  } else if (msg.type === 'stop') {
    if (!ignoreStop) __cleanExit(0)
  }
})
`
    const realFlockProbe = probeRealFlockFree

    /* 1. fail-proof: pending-confirmations/<runId>.json temporarily obstructed by a directory ->
       lease MUST stay held, active-teardown.json MUST stay on disk, both rows stay false,
       same-service retry fails closed while obstructed, and recovers cleanly once obstruction clears! */
    const dir1 = await makeTempDir('assist-audit45-proof-')
    const appData1 = join(dir1, 'app-data')
    await mkdir(appData1, { recursive: true })
    const w1 = await AssistActionsWriter.open(join(dir1, 'desktop-assist-actions.sqlite'), 100)
    w1.recordTaskStart({
      sessionId: 'other-session',
      createdAtMs: 1000,
      appDisplayName: 'Unrelated Foreign Task',
      mode: 'edit',
      teardownConfirmed: false,
    })
    w1.close()
    const bundle1 = await createFakeSealedBundle(dir1, delayedHelperScript)
    let failProofRunId = ''
    let obstructedProofPath = ''
    let blockedPhase3 = false
    const svc1 = new DesktopAssistService({}, [], makeHostOps(bundle1.nodePath, dir1, appData1, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(dir1, {
        probeFlockFree: realFlockProbe,
        writeTempAndFsync: async (tempPath, content) => {
          if (!blockedPhase3 && content.includes('"phase": "helper-published"')) {
            blockedPhase3 = true
            const parsedRec = JSON.parse(content) as { readonly runId: string }
            failProofRunId = parsedRec.runId
            obstructedProofPath = join(appData1, 'assist-runs', 'pending-confirmations', `${failProofRunId}.json`)
            await mkdir(obstructedProofPath, { recursive: true })
            throw new Error('simulated phase-3 publish failure')
          }
          await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
        },
      }).ops,
    }))
    const fail1 = await svc1.launchTask(makeLaunchRequest(bundle1.fixtureDocPath, { mode: 'edit', taskText: 'fail-proof' }))
    expect(fail1.ok).toBe(false)
    expect(failProofRunId.length).toBeGreaterThan(0)
    /* While obstructed: active-teardown.json retained, real flock STILL held, both rows false, same-service retry refuses! */
    expect(await posixFsTeardownOps.readFileUtf8(activeTeardownPath(appData1))).toBeDefined()
    expect(await realFlockProbe(lockFilePath(appData1))).toBe(false)
    expect(await svc1.launchTask(makeLaunchRequest(bundle1.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))).toMatchObject({
      ok: false,
      code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
    })
    const midOverview1 = await svc1.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(midOverview1.status).toBe('ok')
    if (midOverview1.status === 'ok') {
      expect(midOverview1.tasks.every(t => !t.teardownConfirmed)).toBe(true)
    }
    /* Clear directory obstruction -> same service immediately recovers, confirms ONLY first bound row, and launches next run! */
    await rm(obstructedProofPath, { recursive: true, force: true })
    const next1 = await svc1.launchTask(makeLaunchRequest(bundle1.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
    expect(next1.ok).toBe(true)
    if (next1.ok) {
      expect((await next1.handshakeReady).ok).toBe(true)
      expect((await next1.stop()).confirmed).toBe(true)
      await next1.exited
    }
    expect(await realFlockProbe(lockFilePath(appData1))).toBe(true)
    const after1 = await svc1.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(after1.status).toBe('ok')
    if (after1.status === 'ok') {
      expect(after1.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed).toBe(false)
      const ownRows = after1.tasks.filter(t => t.sessionId !== 'other-session')
      expect(ownRows.length).toBe(2)
      expect(ownRows.every(t => t.teardownConfirmed)).toBe(true)
    }

    /* 2. fail-delay: child refuses kill during cleanupPartial and exits 4 after ~450ms ->
       lease MUST stay held while child is alive, then late-exit auto-completes teardown, confirms ONLY bound row,
       releases real flock without GC, and lets a FRESH service launch cleanly! */
    const dir2 = await makeTempDir('assist-audit45-delay-')
    const appData2 = join(dir2, 'app-data')
    await mkdir(appData2, { recursive: true })
    const w2 = await AssistActionsWriter.open(join(dir2, 'desktop-assist-actions.sqlite'), 100)
    w2.recordTaskStart({
      sessionId: 'other-session',
      createdAtMs: 1000,
      appDisplayName: 'Unrelated Foreign Task',
      mode: 'edit',
      teardownConfirmed: false,
    })
    w2.close()
    const bundle2 = await createFakeSealedBundle(dir2, delayedHelperScript)
    let blockedDelayPhase3 = false
    const isTrackedChildAlive = (pid: number): boolean => {
      const child = childGuard.spawnedChildren.find(c => c.pid === pid)
      return child !== undefined && child.exitCode === null && child.signalCode === null
    }
    const simDelay = makeSimulatedTeardownOps(dir2, {
      probeFlockFree: realFlockProbe,
      signalProcess: () => 'ok',
      probeProcessGroupAlive: pgid => isTrackedChildAlive(pgid),
      waitpidNoHang: pid => (isTrackedChildAlive(pid) ? 'running' : 'echild'),
      writeTempAndFsync: async (tempPath, content) => {
        if (!blockedDelayPhase3 && content.includes('"phase": "helper-published"')) {
          blockedDelayPhase3 = true
          throw new Error('simulated phase-3 publish failure on delayed child')
        }
        await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
      },
    })
    /* Prevent child.kill('SIGKILL') inside cleanupPartial from killing the real child prematurely so it exits at 450ms! */
    const origChildSpawn = childGuard.spawnedChildren.length
    const svc2 = new DesktopAssistService({}, [], makeHostOps(bundle2.nodePath, dir2, appData2, {
      shellLivenessChannel: createFakeShellChannel(),
      sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 60, helperHeartbeatMissLimit: 2, helperShutdownGraceMs: 40 }),
      teardownOps: simDelay.ops,
    }))
    /* Intercept child.kill once spawned to simulate kill refusal while letting the child exit naturally at 450ms. */
    const delayLaunchP = svc2.launchTask(makeLaunchRequest(bundle2.fixtureDocPath, { mode: 'edit', taskText: 'fail-delay' }))
    await expect.poll(() => childGuard.spawnedChildren.length > origChildSpawn, { timeout: 1_000 }).toBe(true)
    const delayedChild = childGuard.spawnedChildren[childGuard.spawnedChildren.length - 1]
    if (delayedChild !== undefined) {
      delayedChild.kill = () => false
    }
    const fail2 = await delayLaunchP
    expect(fail2.ok).toBe(false)
    expect(delayedChild?.exitCode).toBeNull()
    /* While delayed child is still alive: real flock stays held and active-teardown.json stays on disk! */
    expect(await realFlockProbe(lockFilePath(appData2))).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(activeTeardownPath(appData2))).toBeDefined()

    /* Once delayed child exits at ~1200ms, retained owner auto-completes teardown and releases real flock! */
    await expect.poll(async () => realFlockProbe(lockFilePath(appData2)), { timeout: 3_500 }).toBe(true)

    /* A FRESH DesktopAssistService in the same process can immediately reconcile and launch cleanly! */
    const freshSvc2 = new DesktopAssistService({}, [], makeHostOps(bundle2.nodePath, dir2, appData2, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(dir2, { probeFlockFree: realFlockProbe }).ops,
    }))
    const next2 = await freshSvc2.launchTask(makeLaunchRequest(bundle2.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
    expect(next2.ok).toBe(true)
    if (next2.ok) {
      expect((await next2.handshakeReady).ok).toBe(true)
      expect((await next2.stop()).confirmed).toBe(true)
      await next2.exited
    }
    const after2 = await freshSvc2.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(after2.status).toBe('ok')
    if (after2.status === 'ok') {
      expect(after2.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed).toBe(false)
      const ownRows = after2.tasks.filter(t => t.sessionId !== 'other-session')
      expect(ownRows.length).toBe(2)
      expect(ownRows.every(t => t.teardownConfirmed)).toBe(true)
    }
  }, 20_000)

  it('recovers retained owner via fresh service after disposal, timer exhaustion, and post-unlink dir fsync fault with real canonical+legacy flocks (lease2)', async () => {
    const helperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Lease2 Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'ok'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'ok') {
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 0, summary: 'ok' })
    } else {
      setTimeout(() => { __clearMarker(); process.exit(4) }, 10)
    }
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    const probeLockFree = probeRealFlockFree

    /* 1 & 2. Proof obstruction past disposal AND past 24-tick timer exhaustion, both with canonical + 2 legacy real flocks ->
       fresh service joins retained owner for exact canonicalAppDataDir, releases all 3 flocks once, confirms ONLY bound row! */
    for (const kind of ['past-disposal', 'past-timer-exhaustion'] as const) {
      const dir = await makeTempDir(`assist-lease2-${kind}-`)
      const appData = join(dir, 'app-data')
      const leg1 = join(dir, 'legacy-1.lock')
      const leg2 = join(dir, 'legacy-2.lock')
      await mkdir(appData, { recursive: true })
      const w = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
      w.recordTaskStart({
        sessionId: 'other-session',
        createdAtMs: 1000,
        appDisplayName: 'Unrelated Foreign Task',
        mode: 'edit',
        teardownConfirmed: false,
      })
      w.close()
      const bundle = await createFakeSealedBundle(dir, helperScript)
      let obstructedProofPath = ''
      let blockedPhase3 = false
      const svc = new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        sealedPolicy: makeEnabledPolicy({
          helperHeartbeatMs: 60,
          helperHeartbeatMissLimit: 2,
          helperShutdownGraceMs: kind === 'past-timer-exhaustion' ? 20 : 40,
        }),
        teardownOps: makeSimulatedTeardownOps(dir, {
          probeFlockFree: probeLockFree,
          writeTempAndFsync: async (tempPath, content) => {
            if (!blockedPhase3 && content.includes('"phase": "helper-published"')) {
              blockedPhase3 = true
              const rec = JSON.parse(content) as { runId: string }
              obstructedProofPath = join(appData, 'assist-runs', 'pending-confirmations', `${rec.runId}.json`)
              await mkdir(obstructedProofPath, { recursive: true })
              throw new Error(`simulated phase-3 publish failure (${kind})`)
            }
            await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
          },
        }).ops,
      }))
      const ctx = await createPresetContext()
      svc.mountOnContext(ctx)

      const fail1 = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'fail-proof' }))
      expect(fail1.ok, kind).toBe(false)
      expect(obstructedProofPath.length, kind).toBeGreaterThan(0)
      /* Canonical + both legacy flocks remain held while obstructed. */
      expect(await probeLockFree(lockFilePath(appData)), kind).toBe(false)
      expect(await probeLockFree(leg1), kind).toBe(false)
      expect(await probeLockFree(leg2), kind).toBe(false)

      if (kind === 'past-disposal') {
        await ctx.fiber.dispose()
      } else {
        /* Wait past all 24 × 20 ms ticks (~480 ms) so retry timer genuinely exhausts! */
        await new Promise((r) => { setTimeout(r, 700) })
      }
      /* All 3 locks STILL held and both rows STILL false before clearing obstruction. */
      expect(await probeLockFree(lockFilePath(appData)), kind).toBe(false)
      expect(await probeLockFree(leg1), kind).toBe(false)
      expect(await probeLockFree(leg2), kind).toBe(false)

      /* Remove obstruction and recover via a FRESH DesktopAssistService (never touching old svc!). */
      await rm(obstructedProofPath, { recursive: true, force: true })
      const freshSvc = new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(dir, { probeFlockFree: probeLockFree }).ops,
      }))
      const next = await freshSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
      expect(next.ok, kind).toBe(true)
      if (next.ok) {
        expect((await next.handshakeReady).ok, kind).toBe(true)
        expect((await next.stop()).confirmed, kind).toBe(true)
        await next.exited
      }
      expect(await probeLockFree(lockFilePath(appData)), kind).toBe(true)
      expect(await probeLockFree(leg1), kind).toBe(true)
      expect(await probeLockFree(leg2), kind).toBe(true)
      const hist = await freshSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(hist.status, kind).toBe('ok')
      if (hist.status === 'ok') {
        expect(hist.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed, kind).toBe(false)
        const own = hist.tasks.filter(t => t.sessionId !== 'other-session')
        expect(own.length, kind).toBe(2)
        expect(own.every(t => t.teardownConfirmed), kind).toBe(true)
      }
      if (kind !== 'past-disposal') {
        await ctx.fiber.dispose()
      }
    }

    /* 3. Single post-unlink fsyncDirectory fault after durable bound proof -> retains exclusion until dir fsync
       succeeds, then recovers via BOTH same service and fresh service without stranding locks or confirming foreign rows! */
    for (const recoverVia of ['same-service', 'fresh-service'] as const) {
      const dir = await makeTempDir(`assist-lease2-fsync-${recoverVia}-`)
      const appData = join(dir, 'app-data')
      const leg1 = join(dir, 'legacy-1.lock')
      const leg2 = join(dir, 'legacy-2.lock')
      await mkdir(appData, { recursive: true })
      const w = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
      w.recordTaskStart({
        sessionId: 'other-session',
        createdAtMs: 1000,
        appDisplayName: 'Unrelated Foreign Task',
        mode: 'edit',
        teardownConfirmed: false,
      })
      w.close()
      const bundle = await createFakeSealedBundle(dir, helperScript)
      let blockedPhase3 = false
      let recordUnlinked = false
      let failedPostUnlinkFsyncOnce = false
      const svc = new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 1000, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 40 }),
        teardownOps: makeSimulatedTeardownOps(dir, {
          probeFlockFree: probeLockFree,
          writeTempAndFsync: async (tempPath, content) => {
            if (!blockedPhase3 && content.includes('"phase": "helper-published"')) {
              blockedPhase3 = true
              throw new Error('simulated phase-3 publish failure (post-unlink fsync)')
            }
            await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
          },
          unlinkIfExists: async (p) => {
            await posixFsTeardownOps.unlinkIfExists(p)
            if (p.endsWith('active-teardown.json')) {
              recordUnlinked = true
            }
          },
          fsyncDirectory: async (d) => {
            if (recordUnlinked && !failedPostUnlinkFsyncOnce && d === join(appData, 'assist-runs')) {
              failedPostUnlinkFsyncOnce = true
              throw new Error('EIO simulated single post-unlink dir fsync fault')
            }
            await posixFsTeardownOps.fsyncDirectory(d)
          },
        }).ops,
      }))

      const fail = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'fail-fsync' }))
      expect(fail.ok, recoverVia).toBe(false)
      expect(failedPostUnlinkFsyncOnce, recoverVia).toBe(true)
      /* Active record was unlinked, yet locks MUST remain held until trailing dir fsync completes! */
      expect(await posixFsTeardownOps.readFileUtf8(activeTeardownPath(appData)), recoverVia).toBeUndefined()

      const targetSvc = recoverVia === 'same-service'
        ? svc
        : new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
          shellLivenessChannel: createFakeShellChannel(),
          teardownOps: makeSimulatedTeardownOps(dir, { probeFlockFree: probeLockFree }).ops,
        }))

      const rec = await targetSvc.reconcilePendingRun()
      expect(rec.confirmed, recoverVia).toBe(true)
      expect(await probeLockFree(lockFilePath(appData)), recoverVia).toBe(true)
      expect(await probeLockFree(leg1), recoverVia).toBe(true)
      expect(await probeLockFree(leg2), recoverVia).toBe(true)

      const next = await targetSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
      expect(next.ok, recoverVia).toBe(true)
      if (next.ok) {
        expect((await next.handshakeReady).ok, recoverVia).toBe(true)
        expect((await next.stop()).confirmed, recoverVia).toBe(true)
        await next.exited
      }
      const hist = await targetSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(hist.status, recoverVia).toBe('ok')
      if (hist.status === 'ok') {
        expect(hist.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed, recoverVia).toBe(false)
        const own = hist.tasks.filter(t => t.sessionId !== 'other-session')
        expect(own.length, recoverVia).toBe(2)
        expect(own.every(t => t.teardownConfirmed), recoverVia).toBe(true)
      }
    }
  }, 25_000)

  it('rejects malformed, wrong-session, or stale-run pending proofs before lock release and blocks mounted foreign-home proof consumption (lease3)', async () => {
    const helperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Lease3 Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'ok'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    if (mode === 'ok' || mode === 'active-stop') {
      emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
      if (mode === 'ok') {
        emit({ type: 'worker_result', sessionId: ownSid, outcome: 'completed', verifiedEdits: 0, summary: 'ok' })
      }
    } else {
      setTimeout(() => { __clearMarker(); process.exit(4) }, 10)
    }
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    /* 1. Mutated proofs (truncated JSON, same-run wrong-session, different-run same-session) across BOTH
       cleanupPartial and active stop() transfer MUST fail closed before release, never confirm other-session,
       and recover cleanly once valid matching proof is restored! */
    const mutationMatrix: Array<{
      readonly label: string
      readonly origin: 'partial' | 'active-stop'
      readonly mutation: 'truncated' | 'wrong-session' | 'wrong-run'
    }> = [
      { label: 'partial-truncated', origin: 'partial', mutation: 'truncated' },
      { label: 'partial-wrong-session', origin: 'partial', mutation: 'wrong-session' },
      { label: 'partial-wrong-run', origin: 'partial', mutation: 'wrong-run' },
      { label: 'active-truncated', origin: 'active-stop', mutation: 'truncated' },
      { label: 'active-wrong-session', origin: 'active-stop', mutation: 'wrong-session' },
    ]

    for (const tc of mutationMatrix) {
      const dir = await makeTempDir(`assist-lease3-${tc.label}-`)
      const appData = join(dir, 'app-data')
      const leg1 = join(dir, 'legacy-1.lock')
      const leg2 = join(dir, 'legacy-2.lock')
      await mkdir(appData, { recursive: true })
      const w = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
      w.recordTaskStart({
        sessionId: 'other-session',
        createdAtMs: 1000,
        appDisplayName: 'Unrelated Foreign Task',
        mode: 'edit',
        teardownConfirmed: false,
      })
      w.close()
      const bundle = await createFakeSealedBundle(dir, helperScript)
      let blockedPhase3 = false
      let recordUnlinked = false
      let failDirFsync = true
      const svc = new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 1000, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 40 }),
        teardownOps: makeSimulatedTeardownOps(dir, {
          probeFlockFree: probeRealFlockFree,
          writeTempAndFsync: async (tempPath, content) => {
            if (tc.origin === 'partial' && !blockedPhase3 && content.includes('"phase": "helper-published"')) {
              blockedPhase3 = true
              throw new Error('simulated phase-3 publish failure')
            }
            await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
          },
          unlinkIfExists: async (p) => {
            await posixFsTeardownOps.unlinkIfExists(p)
            if (p.endsWith('active-teardown.json')) recordUnlinked = true
          },
          fsyncDirectory: async (d) => {
            if (recordUnlinked && failDirFsync && d === join(appData, 'assist-runs')) {
              throw new Error('simulated trailing dir fsync fault')
            }
            await posixFsTeardownOps.fsyncDirectory(d)
          },
        }).ops,
      }))
      const ctx = await createPresetContext()
      svc.mountOnContext(ctx)

      if (tc.origin === 'partial') {
        const out = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'fail-partial' }))
        expect(out.ok, tc.label).toBe(false)
      } else {
        const out = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'active-stop' }))
        expect(out.ok, tc.label).toBe(true)
        if (out.ok) {
          expect((await out.handshakeReady).ok, tc.label).toBe(true)
          const stopRes = await out.stop()
          expect(stopRes.confirmed, tc.label).toBe(false)
          await out.exited
        }
      }
      await ctx.fiber.dispose()
      expect(await probeRealFlockFree(lockFilePath(appData)), tc.label).toBe(false)
      expect(await probeRealFlockFree(leg1), tc.label).toBe(false)
      expect(await probeRealFlockFree(leg2), tc.label).toBe(false)

      const pendingDir = join(appData, 'assist-runs', 'pending-confirmations')
      const { readdir: readDirFs, writeFile: writeFileFs } = await import('node:fs/promises')
      const proofNames = (await readDirFs(pendingDir)).filter(f => f.endsWith('.json'))
      expect(proofNames.length, tc.label).toBe(1)
      const proofFile = join(pendingDir, proofNames[0]!)
      const originalRaw = await readFile(proofFile, 'utf8')
      const originalObj = JSON.parse(originalRaw) as {
        runId: string
        sessionId: string
        physicalTeardownConfirmedAtMs: number
        dshHome?: string
      }

      if (tc.mutation === 'truncated') {
        await writeFileFs(proofFile, '{"schemaVersion":1,"runId":', 'utf8')
      } else if (tc.mutation === 'wrong-session') {
        await writeFileFs(proofFile, `${JSON.stringify({ ...originalObj, sessionId: 'other-session' })}\n`, 'utf8')
      } else {
        await writeFileFs(proofFile, `${JSON.stringify({ ...originalObj, runId: 'assist_stale_wrong_run' })}\n`, 'utf8')
      }

      failDirFsync = false
      const freshSvc = new DesktopAssistService({}, [leg1, leg2], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: createFakeShellChannel(),
        teardownOps: makeSimulatedTeardownOps(dir, { probeFlockFree: probeRealFlockFree }).ops,
      }))
      const blockedLaunch = await freshSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
      expect(blockedLaunch.ok, tc.label).toBe(false)
      if (!blockedLaunch.ok) expect(blockedLaunch.code, tc.label).toBe('PRIOR_RUN_RECONCILIATION_BLOCKED')
      /* All 3 locks MUST remain held and BOTH rows MUST remain false while proof is corrupt/mismatched! */
      expect(await probeRealFlockFree(lockFilePath(appData)), tc.label).toBe(false)
      expect(await probeRealFlockFree(leg1), tc.label).toBe(false)
      expect(await probeRealFlockFree(leg2), tc.label).toBe(false)
      const midHist = await freshSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(midHist.status, tc.label).toBe('ok')
      if (midHist.status === 'ok') {
        expect(midHist.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed, tc.label).toBe(false)
        expect(midHist.tasks.find(t => t.sessionId === originalObj.sessionId)?.teardownConfirmed, tc.label).toBe(false)
      }

      /* Restore valid matching proof -> fresh service immediately completes fsync, releases locks ONCE, confirms ONLY bound row! */
      await writeFileFs(proofFile, originalRaw, 'utf8')
      const recoveredLaunch = await freshSvc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
      expect(recoveredLaunch.ok, tc.label).toBe(true)
      if (recoveredLaunch.ok) {
        expect((await recoveredLaunch.handshakeReady).ok, tc.label).toBe(true)
        expect((await recoveredLaunch.stop()).confirmed, tc.label).toBe(true)
        await recoveredLaunch.exited
      }
      expect(await probeRealFlockFree(lockFilePath(appData)), tc.label).toBe(true)
      expect(await probeRealFlockFree(leg1), tc.label).toBe(true)
      expect(await probeRealFlockFree(leg2), tc.label).toBe(true)
      const endHist = await freshSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
      expect(endHist.status, tc.label).toBe('ok')
      if (endHist.status === 'ok') {
        expect(endHist.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed, tc.label).toBe(false)
        const ownRows = endHist.tasks.filter(t => t.sessionId !== 'other-session')
        expect(ownRows.length, tc.label).toBe(2)
        expect(ownRows.every(t => t.teardownConfirmed), tc.label).toBe(true)
      }
    }

    /* 2. Mounted foreign-home replacement on same canonicalAppDataDir with colliding sessionId key MUST NOT
       consume the valid proof or confirm foreign DB across repeated startup/retry intervals! */
    const homeA = await makeTempDir('assist-lease3-homeA-')
    const homeB = await makeTempDir('assist-lease3-homeB-')
    const sharedAppData = join(homeA, 'shared-app-data')
    const legA1 = join(homeA, 'legacy-1.lock')
    const legA2 = join(homeA, 'legacy-2.lock')
    await mkdir(sharedAppData, { recursive: true })
    const wA = await AssistActionsWriter.open(join(homeA, 'desktop-assist-actions.sqlite'), 100)
    wA.recordTaskStart({
      sessionId: 'other-session',
      createdAtMs: 1000,
      appDisplayName: 'HomeA Foreign',
      mode: 'edit',
      teardownConfirmed: false,
    })
    wA.close()
    const bundleA = await createFakeSealedBundle(homeA, helperScript)
    let blockedA = false
    let unlinkedA = false
    let failFsyncA = true
    const svcA = new DesktopAssistService({}, [legA1, legA2], makeHostOps(bundleA.nodePath, homeA, sharedAppData, {
      shellLivenessChannel: createFakeShellChannel(),
      sealedPolicy: makeEnabledPolicy({
        helperHeartbeatMs: 60,
        helperHeartbeatMissLimit: 2,
        helperShutdownGraceMs: 40,
        actionBusyTimeoutMs: 40,
      }),
      teardownOps: makeSimulatedTeardownOps(homeA, {
        probeFlockFree: probeRealFlockFree,
        writeTempAndFsync: async (tempPath, content) => {
          if (!blockedA && content.includes('"phase": "helper-published"')) {
            blockedA = true
            throw new Error('simulated phase-3 publish failure (homeA)')
          }
          await posixFsTeardownOps.writeTempAndFsync(tempPath, content)
        },
        unlinkIfExists: async (p) => {
          await posixFsTeardownOps.unlinkIfExists(p)
          if (p.endsWith('active-teardown.json')) unlinkedA = true
        },
        fsyncDirectory: async (d) => {
          if (unlinkedA && failFsyncA && d === join(sharedAppData, 'assist-runs')) {
            throw new Error('simulated trailing dir fsync fault (homeA)')
          }
          await posixFsTeardownOps.fsyncDirectory(d)
        },
      }).ops,
    }))
    const ctxA = await createPresetContext()
    svcA.mountOnContext(ctxA)
    const failA = await svcA.launchTask(makeLaunchRequest(bundleA.fixtureDocPath, { mode: 'edit', taskText: 'fail-homeA' }))
    expect(failA.ok).toBe(false)
    await ctxA.fiber.dispose()

    const { readdir: readDirFs2 } = await import('node:fs/promises')
    const proofDirA = join(sharedAppData, 'assist-runs', 'pending-confirmations')
    const proofFilesA = (await readDirFs2(proofDirA)).filter(f => f.endsWith('.json'))
    expect(proofFilesA.length).toBe(1)
    const proofObjA = JSON.parse(await readFile(join(proofDirA, proofFilesA[0]!), 'utf8')) as { sessionId: string }

    /* Seed homeB DB with the EXACT SAME sessionId key! */
    const wB = await AssistActionsWriter.open(join(homeB, 'desktop-assist-actions.sqlite'), 100)
    wB.recordTaskStart({
      sessionId: proofObjA.sessionId,
      createdAtMs: 2000,
      appDisplayName: 'HomeB Colliding Task',
      mode: 'edit',
      teardownConfirmed: false,
    })
    wB.close()

    const svcB = new DesktopAssistService({}, [legA1, legA2], makeHostOps(bundleA.nodePath, homeB, sharedAppData, {
      shellLivenessChannel: createFakeShellChannel(),
      sealedPolicy: makeEnabledPolicy({ actionBusyTimeoutMs: 40 }),
      teardownOps: makeSimulatedTeardownOps(homeB, { probeFlockFree: probeRealFlockFree }).ops,
    }))
    /* Direct call refuses different dshHome; mounted service + repeated retry windows MUST NOT touch homeB or remove proof! */
    expect((await svcB.reconcilePendingRun()).confirmed).toBe(false)
    const ctxB = await createPresetContext()
    svcB.mountOnContext(ctxB)
    await new Promise((r) => { setTimeout(r, 450) })
    await ctxB.fiber.dispose()

    expect(existsSync(join(proofDirA, proofFilesA[0]!))).toBe(true)
    const histB = await svcB.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(histB.status).toBe('ok')
    if (histB.status === 'ok') {
      expect(histB.tasks.find(t => t.sessionId === proofObjA.sessionId)?.teardownConfirmed).toBe(false)
    }

    /* Restore sync and recover via fresh HomeA service -> confirms ONLY HomeA's bound row, leaving HomeB & other-session false! */
    failFsyncA = false
    const freshA = new DesktopAssistService({}, [legA1, legA2], makeHostOps(bundleA.nodePath, homeA, sharedAppData, {
      shellLivenessChannel: createFakeShellChannel(),
      teardownOps: makeSimulatedTeardownOps(homeA, { probeFlockFree: probeRealFlockFree }).ops,
    }))
    const nextA = await freshA.launchTask(makeLaunchRequest(bundleA.fixtureDocPath, { mode: 'edit', taskText: 'ok' }))
    expect(nextA.ok).toBe(true)
    if (nextA.ok) {
      expect((await nextA.handshakeReady).ok).toBe(true)
      expect((await nextA.stop()).confirmed).toBe(true)
      await nextA.exited
    }
    const histAAfter = await freshA.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(histAAfter.status).toBe('ok')
    if (histAAfter.status === 'ok') {
      expect(histAAfter.tasks.find(t => t.sessionId === 'other-session')?.teardownConfirmed).toBe(false)
      expect(histAAfter.tasks.find(t => t.sessionId === proofObjA.sessionId)?.teardownConfirmed).toBe(true)
    }
    const histBAfter = await svcB.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(histBAfter.status).toBe('ok')
    if (histBAfter.status === 'ok') {
      expect(histBAfter.tasks.find(t => t.sessionId === proofObjA.sessionId)?.teardownConfirmed).toBe(false)
    }
  }, 30_000)

  it('stamps authoritative Host run/session/PID correlation on opt-in qualification telemetry and keeps default/public launches inert', async () => {
    const telHelperScript = `
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const SYNTHETIC_HELPER_PID = ${String(SYNTHETIC_HELPER_PID)}
const SYNTHETIC_WORKER_PID = ${String(SYNTHETIC_WORKER_PID)}
const ctrl = createReadStream('', { fd: 3, encoding: 'utf8', autoClose: true })
const status = createWriteStream('', { fd: 4, encoding: 'utf8', autoClose: true })
const emit = (obj) => { status.write(JSON.stringify(obj) + '\\n') }
const rl = createInterface({ input: ctrl, crlfDelay: Infinity })

const seedTask = (dshHome, sessionId) => {
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT OR REPLACE INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      sessionId,
      JSON.stringify({
        schemaRevision: 4,
        sessionId,
        createdAtMs: Date.now(),
        appDisplayName: 'Telemetry Fixture',
        mode: 'guide',
        teardownConfirmed: false,
      }),
    )
  } finally {
    db.close()
  }
}

ctrl.on('end', () => { __cleanExit(0) })
ctrl.on('close', () => { __cleanExit(0) })

let postHandshakePending = false

rl.on('line', (line) => {
  if (!line.trim()) return
  __recordControl(line)
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const mode = msg.helperConfig?.taskText || 'opt-in'
    const ticketId = msg.helperConfig?.ticketId || ''
    const ownSid = 'sess_' + ticketId
    seedTask(msg.helperConfig?.dshHome || '', ownSid)
    emit({
      type: 'helper_published',
      helperPid: SYNTHETIC_HELPER_PID,
      helperPgid: SYNTHETIC_HELPER_PID,
      helperPath: '/Applications/Fake.app/Contents/Helpers/octopus-assist-helper',
    })
    emit({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
    /* Pre-handshake observer_status (spoofed foreign tags MUST be ignored and identityBound MUST be false!). */
    emit({
      type: 'observer_status',
      runId: 'spoofed-foreign-run',
      sessionId: 'spoofed-foreign-session',
      helperPid: 999999,
      workerPid: 888888,
      monotonicNs: '110',
      controlGeneration: 1,
      observerDisabled: false,
      observerDegradedOrStopped: false,
      editBlocked: false,
    })
    /* Malformed '0' timestamp MUST be dropped silently! */
    emit({
      type: 'observer_status',
      monotonicNs: '0',
      controlGeneration: 1,
      observerDisabled: true,
      observerDegradedOrStopped: true,
      editBlocked: true,
    })
    postHandshakePending = mode !== 'stall'
    emit({ type: 'handshake_ready', workerPid: SYNTHETIC_WORKER_PID, ticketId, sessionId: ownSid })
  } else if (msg.type === 'shell_pong' && postHandshakePending) {
    postHandshakePending = false
    emit({
      type: 'observation_sanitized',
      runId: 'spoofed-run',
      sessionId: 'spoofed-session',
      monotonicNs: '200',
      controlGeneration: 1,
      titlesSuppressed: true,
      maskedCropEmitted: false,
      ambiguousTitleRefusal: false,
    })
    emit({
      type: 'shell_liveness_telemetry',
      kind: 'downstream_heartbeat',
      monotonicNs: '210',
    })
  } else if (msg.type === 'stop') {
    __cleanExit(0)
  }
})
`
    /* 1. Default-off (omitted) and public-developer-id MUST emit ZERO telemetry events! */
    for (const offCase of [
      { label: 'default-off', signingMode: 'internal-adhoc' as const, optIn: undefined },
      { label: 'public-denied', signingMode: 'public-developer-id' as const, optIn: true },
    ]) {
      const dir = await makeTempDir(`assist-tel-${offCase.label}-`)
      const appData = join(dir, 'app-data')
      await mkdir(appData, { recursive: true })
      const w = await AssistActionsWriter.open(join(dir, 'desktop-assist-actions.sqlite'), 100)
      w.close()
      const bundle = await createFakeSealedBundle(dir, telHelperScript)
      const events: Array<Record<string, unknown>> = []
      const shell = createFakeShellChannel()
      const svc = new DesktopAssistService({}, [], makeHostOps(bundle.nodePath, dir, appData, {
        shellLivenessChannel: shell,
        teardownOps: makeSimulatedTeardownOps(dir).ops,
      }))
      const out = await svc.launchTask(makeLaunchRequest(bundle.fixtureDocPath, {
        mode: 'guide',
        taskText: 'opt-in',
        signingMode: offCase.signingMode,
        ...(offCase.signingMode === 'public-developer-id' ? { expectedTeamId: 'TEAM123456' } : {}),
        ...(offCase.optIn === undefined ? {} : { internalQualificationTelemetry: offCase.optIn }),
        onEvent: (ev) => { events.push({ ...ev }) },
      }))
      expect(out.ok, offCase.label).toBe(true)
      if (out.ok) {
        expect((await out.handshakeReady).ok, offCase.label).toBe(true)
        shell.emitPong()
        await new Promise(r => setTimeout(r, 80))
        expect((await out.stop()).confirmed, offCase.label).toBe(true)
        await out.exited
      }
      expect(events.filter(e => (
        e.type === 'observer_status' || e.type === 'observation_sanitized' || e.type === 'shell_liveness_telemetry'
      )), offCase.label).toEqual([])
    }

    /* 2. Opt-in internal-adhoc stamps exact Host runId/helperPid, leaves pre-handshake identityBound=false without sessionId/workerPid,
       and binds sessionId + workerPid ONLY once handshake settles (overwriting any spoofed tags)! */
    const dirOn = await makeTempDir('assist-tel-opt-in-')
    const appDataOn = join(dirOn, 'app-data')
    await mkdir(appDataOn, { recursive: true })
    const wOn = await AssistActionsWriter.open(join(dirOn, 'desktop-assist-actions.sqlite'), 100)
    wOn.close()
    const bundleOn = await createFakeSealedBundle(dirOn, telHelperScript)
    const eventsOn: Array<Record<string, unknown>> = []
    const shellOn = createFakeShellChannel()
    const svcOn = new DesktopAssistService({}, [], makeHostOps(bundleOn.nodePath, dirOn, appDataOn, {
      shellLivenessChannel: shellOn,
      teardownOps: makeSimulatedTeardownOps(dirOn).ops,
    }))
    const outOn = await svcOn.launchTask(makeLaunchRequest(bundleOn.fixtureDocPath, {
      mode: 'guide',
      taskText: 'opt-in',
      internalQualificationTelemetry: true,
      onEvent: (ev) => { eventsOn.push({ ...ev }) },
    }))
    expect(outOn.ok).toBe(true)
    if (outOn.ok) {
      const hs = await outOn.handshakeReady
      expect(hs.ok).toBe(true)
      shellOn.emitPong()
      await expect.poll(() => eventsOn.some(e => e.type === 'shell_liveness_telemetry'), { timeout: 2_000 }).toBe(true)
      expect((await outOn.stop()).confirmed).toBe(true)
      await outOn.exited

      const preObs = eventsOn.find(e => e.type === 'observer_status')
      expect(preObs).toMatchObject({
        type: 'observer_status',
        runId: outOn.runId,
        identityBound: false,
        controlGeneration: 1,
        helperPid: SYNTHETIC_HELPER_PID,
        monotonicNs: '110',
        observerDisabled: false,
        observerDegradedOrStopped: false,
        editBlocked: false,
      })
      expect(preObs?.sessionId).toBeUndefined()
      expect(preObs?.workerPid).toBeUndefined()

      const postSan = eventsOn.find(e => e.type === 'observation_sanitized')
      expect(postSan).toMatchObject({
        type: 'observation_sanitized',
        runId: outOn.runId,
        identityBound: true,
        sessionId: hs.sessionId,
        workerPid: SYNTHETIC_WORKER_PID,
        helperPid: SYNTHETIC_HELPER_PID,
        controlGeneration: 1,
        monotonicNs: '200',
        titlesSuppressed: true,
        maskedCropEmitted: false,
        ambiguousTitleRefusal: false,
      })

      const postHb = eventsOn.find(e => e.type === 'shell_liveness_telemetry' && e.kind === 'downstream_heartbeat')
      expect(postHb).toMatchObject({
        type: 'shell_liveness_telemetry',
        kind: 'downstream_heartbeat',
        runId: outOn.runId,
        identityBound: true,
        sessionId: hs.sessionId,
        workerPid: SYNTHETIC_WORKER_PID,
        helperPid: SYNTHETIC_HELPER_PID,
        monotonicNs: '210',
      })
    }

    /* 3. Host watchdog stall emits shell_stall_detected -> watchdog_revoked -> watchdog_terminated with measured teardown! */
    const dirStall = await makeTempDir('assist-tel-stall-')
    const appDataStall = join(dirStall, 'app-data')
    await mkdir(appDataStall, { recursive: true })
    const wStall = await AssistActionsWriter.open(join(dirStall, 'desktop-assist-actions.sqlite'), 100)
    wStall.close()
    const bundleStall = await createFakeSealedBundle(dirStall, telHelperScript)
    const stallEvents: Array<Record<string, unknown>> = []
    const shellStall = createFakeShellChannel()
    const svcStall = new DesktopAssistService({}, [], makeHostOps(bundleStall.nodePath, dirStall, appDataStall, {
      shellLivenessChannel: shellStall,
      sealedPolicy: makeEnabledPolicy({ helperHeartbeatMs: 180, helperHeartbeatMissLimit: 2, helperShutdownGraceMs: 40 }),
      teardownOps: makeSimulatedTeardownOps(dirStall, { probeFlockFree: probeRealFlockFree }).ops,
    }))
    const preHsPong = setInterval(() => { shellStall.emitPong() }, 60)
    let outStall: Awaited<ReturnType<DesktopAssistService['launchTask']>>
    try {
      outStall = await svcStall.launchTask(makeLaunchRequest(bundleStall.fixtureDocPath, {
        mode: 'guide',
        taskText: 'stall',
        internalQualificationTelemetry: true,
        onEvent: (ev) => { stallEvents.push({ ...ev }) },
      }))
      expect(outStall.ok).toBe(true)
      if (outStall.ok) {
        expect((await outStall.handshakeReady).ok).toBe(true)
      }
    } finally {
      clearInterval(preHsPong)
    }
    if (outStall.ok) {
      await outStall.exited
      await expect.poll(
        () => stallEvents.some(e => e.type === 'shell_liveness_telemetry' && e.kind === 'watchdog_terminated'),
        { timeout: 2_500 },
      ).toBe(true)
      const livenessKinds = stallEvents
        .filter(e => e.type === 'shell_liveness_telemetry')
        .map(e => e.kind)
      expect(livenessKinds).toEqual(['shell_stall_detected', 'watchdog_revoked', 'watchdog_terminated'])
      const termEv = stallEvents.find(e => e.type === 'shell_liveness_telemetry' && e.kind === 'watchdog_terminated')
      expect(termEv?.runId).toBe(outStall.runId)
      expect(termEv?.survivingTokenHolderCount).toBe(0)
      expect(termEv?.flockFreeAfterTeardown).toBe(true)
      expect(termEv?.replacementReconcileConfirmed).toBeUndefined()
    }
  }, 20_000)
})

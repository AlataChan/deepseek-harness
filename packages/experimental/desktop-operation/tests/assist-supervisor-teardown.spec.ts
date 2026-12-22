import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveBackend } from '../src/assets.ts'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  canonicalizeAndValidateEndpoint,
  DEFAULT_ASSIST_POLICY_CONFIG,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_JSON,
  computeChannelAuthDigest,
  decodeMessageHeader,
  decodeReadyFrame,
  encodeMessageFrame,
  encodeReadyFrame,
  MonotonicChannelSequencer,
  scrubSecretBuffer,
} from '../src/assist-protocol.ts'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  parseActiveTeardownRecord,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  reconcileReplacementTeardown,
  teardownLiveAssistRun,
  type ActiveTeardownRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
  type TokenHolderProbe,
} from '../src/assist-teardown.ts'
import {
  ChainLivenessWatchdog,
  launchSupervisedAssistHelper,
} from '../src/assist-supervisor.ts'
import { acquireDesktopLease, acquireDesktopLeaseSet, DesktopLeaseBusyError } from '../src/lease.ts'
import { desktopMcpLaunch } from '../src/preset.ts'
import { resolveCanonicalAndLegacyLockPaths, resolveCanonicalAssistAppDataDirectory } from '../src/state-directory.ts'
import { executeSupervisorCli } from '../src/supervisor.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('assist-config policy validation, immutability, and route derivation', () => {
  it('keeps P0 defaults disabled and validates boundary timing budgets', () => {
    const def = resolveAssistPolicyConfig()
    expect(def.guideEnabled).toBe(false)
    expect(def.editEnabled).toBe(false)
    expect(def.imageAssistEnabled).toBe(false)
    expect(def.editAllowlist).toEqual([])

    const maxValid = resolveAssistPolicyConfig({
      helperHandshakeTimeoutMs: 3000,
      helperHeartbeatMs: 1000,
      helperHeartbeatMissLimit: 3,
      helperShutdownGraceMs: 1500,
    })
    expect(maxValid.helperHandshakeTimeoutMs).toBe(3000)

    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3001, helperShutdownGraceMs: 1000 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 4000, helperShutdownGraceMs: 500 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHeartbeatMs: 1001, helperHeartbeatMissLimit: 3 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3000, helperShutdownGraceMs: 1501 })).toThrow(/combined shutdown/)
    expect(() => resolveAssistPolicyConfig({
      helperHeartbeatMs: 1000,
      helperHeartbeatMissLimit: 3,
      helperShutdownGraceMs: 2500,
    })).toThrow(/combined shutdown/)

    expect(() => resolveAssistPolicyConfig({ editEnabled: true, guideEnabled: false })).toThrow(/guideEnabled/)
    expect(() => resolveAssistPolicyConfig({ editEnabled: true, guideEnabled: true, editAllowlist: [] })).toThrow(/editAllowlist/)
    expect(() => resolveAssistPolicyConfig({ imageAssistEnabled: true, guideEnabled: false })).toThrow(/guideEnabled/)
    expect(() => resolveAssistPolicyConfig({ inputQuietMs: 0 })).toThrow(/positive integer/)
  })

  it('enforces endpoint TLS rules, deep-freezes resolved routes against caller mutation, and rejects untrusted overrides', () => {
    expect(() => canonicalizeAndValidateEndpoint('http://api.deepseek.com/v1/messages', true)).toThrow(/non-loopback/)
    expect(() => canonicalizeAndValidateEndpoint('http://127.0.0.1:18080/v1/messages', false)).toThrow(/allowLoopbackHttp/)
    expect(canonicalizeAndValidateEndpoint('http://127.0.0.1:18080/v1/messages/', true)).toEqual({
      canonicalUrl: 'http://127.0.0.1:18080/v1/messages',
      isLoopbackHttp: true,
    })

    const mutableRoute = {
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      endpointUrl: 'http://127.0.0.1:18080/one/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      allowLoopbackHttp: true,
    }
    const policyOne = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [mutableRoute],
    })
    /* Mutating the caller's original catalog object MUST NOT alter the resolved immutable route! */
    mutableRoute.endpointUrl = 'http://127.0.0.1:18080/two/v1/messages'
    const r1 = deriveVerifiedRoute(policyOne, { preferTextOnly: true })
    expect(r1.route.canonicalEndpointUrl).toBe('http://127.0.0.1:18080/one/v1/messages')
    expect(r1.effectiveImageAssist).toBe(false)

    expect(() => deriveVerifiedRoute(policyOne, { baseURL: 'https://evil.example' })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { headers: { 'x-extra': '1' } })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { adapterId: 'llm-pi-ai' })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { editEnabled: true })).toThrow(/cannot enable editEnabled/)
    expect(() => deriveVerifiedRoute(policyOne, { providerId: 'openai', modelId: 'gpt-5' })).toThrow(/unapproved route/)
  })
})

describe('assist-protocol READY, strict frame types, and monotonic framing', () => {
  it('validates READY frames, rejects unknown frame type 99, enforces monotonic sequences, and scrubs secret buffers', () => {
    const ready = encodeReadyFrame()
    expect(ready.length).toBe(32)
    expect(decodeReadyFrame(ready)).toEqual({ protocolVersion: 1, seq: 1n, flags: 0 })
    expect(() => decodeReadyFrame(ready.subarray(0, 12))).toThrow(/invalid READY frame length/)
    expect(() => decodeReadyFrame(encodeReadyFrame(2, 1n, 0))).toThrow(/incompatible READY protocol version/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 2n, 0))).toThrow(/unexpected READY sequence/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 1n, 1))).toThrow(/unexpected READY flags/)

    /* Unknown frame type 99 MUST be rejected on both encode and decode. */
    expect(() => encodeMessageFrame(1n, 99, Buffer.alloc(0))).toThrow(/unsupported frame type 99/)
    const badHeader = Buffer.alloc(ASSIST_FRAME_HEADER_SIZE)
    Buffer.from('OCFR', 'ascii').copy(badHeader, 0)
    badHeader.writeBigUInt64BE(1n, 4)
    badHeader.writeUInt16BE(99, 12)
    badHeader.writeUInt32BE(0, 14)
    expect(() => decodeMessageHeader(badHeader, 1n)).toThrow(/unsupported frame type 99/)

    const tx = new MonotonicChannelSequencer(1n, 2n)
    const rx = new MonotonicChannelSequencer(2n, 1n)
    const frame1 = tx.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{"a":1}'))
    const frame2 = tx.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{"a":2}'))

    expect(rx.acceptHeader(frame1.subarray(0, 18)).seq).toBe(1n)
    expect(() => rx.acceptHeader(frame1.subarray(0, 18))).toThrow(/sequence mismatch/)
    expect(rx.acceptHeader(frame2.subarray(0, 18)).seq).toBe(2n)
    const frameGap = encodeMessageFrame(5n, ASSIST_FRAME_TYPE_JSON, Buffer.from('{}'))
    expect(() => rx.acceptHeader(frameGap.subarray(0, 18))).toThrow(/sequence mismatch/)

    const secret = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
    const digest = computeChannelAuthDigest(secret)
    expect(digest).toHaveLength(64)
    scrubSecretBuffer(secret)
    expect(secret.every(b => b === 0)).toBe(true)
  })
})

describe('canonical and legacy override lock exclusion across agent-desktop and cua-driver', () => {
  it('requires canonical OCTOPUS_APP_DATA for assistance and excludes BOTH lock orders through resolveBackend -> desktopMcpLaunch -> supervisor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'octopus-canon-lock-'))
    try {
      expect(resolveCanonicalAssistAppDataDirectory({})).toBeUndefined()
      const canonicalDir = join(root, 'canonical')
      const overrideDir = join(root, 'override')
      expect(resolveCanonicalAssistAppDataDirectory({ OCTOPUS_APP_DATA: canonicalDir })).toBe(canonicalDir)

      const resolved = resolveCanonicalAndLegacyLockPaths(overrideDir, { OCTOPUS_APP_DATA: canonicalDir })
      expect(resolved).toEqual({
        canonicalLockPath: join(canonicalDir, 'agent-desktop.lock'),
        legacyOverrideLockPaths: [join(overrideDir, 'agent-desktop.lock')],
      })

      /* Exercise BOTH existing drivers (agent-desktop and cua-driver) through full launch wiring. */
      for (const backend of ['agent-desktop', 'cua-driver'] as const) {
        const spec = resolveBackend({
          backend,
          assetDirectory: root,
          appDataDirectory: overrideDir,
          platform: 'darwin',
          arch: 'arm64',
          moduleUrl: import.meta.url,
          env: { OCTOPUS_APP_DATA: canonicalDir },
        })
        const launch = desktopMcpLaunch({
          platform: 'darwin',
          arch: 'arm64',
          backend,
          home: spec.stateHome,
          lockPath: spec.lockPath,
          legacyLockPaths: spec.legacyOverrideLockPaths,
          binary: process.execPath,
          helper: spec.helper,
          mcpArgs: ['-e', 'process.exit(0)'],
          childEnv: spec.childEnv,
          supervisor: join(REPO_ROOT, 'packages/experimental/desktop-operation/src/supervisor.ts'),
          node: process.execPath,
        }, [])
        expect(launch).toBeDefined()
        const cliArgs = launch!.args.slice(1)
        const stderr = { chunks: [] as string[], write(c: string) { this.chunks.push(c) } }

        /* Order 1: override lock held first -> supervisor MUST exit 2 without launching child! */
        const overrideLease = await acquireDesktopLease(resolved!.legacyOverrideLockPaths[0]!)
        const code1 = await executeSupervisorCli(cliArgs, {
          platform: 'darwin',
          arch: 'arm64',
          env: launch!.env,
          stderr,
        })
        expect(code1).toBe(2)
        await overrideLease.release()

        /* Order 2: canonical lock held first -> supervisor MUST exit 2 without launching child! */
        const canonicalLease = await acquireDesktopLease(resolved!.canonicalLockPath)
        const code2 = await executeSupervisorCli(cliArgs, {
          platform: 'darwin',
          arch: 'arm64',
          env: launch!.env,
          stderr,
        })
        expect(code2).toBe(2)
        await canonicalLease.release()

        /* Order 3: neither held -> supervisor acquires BOTH, runs child cleanly, exits 0! */
        const code3 = await executeSupervisorCli(cliArgs, {
          platform: 'darwin',
          arch: 'arm64',
          env: launch!.env,
          stderr,
        })
        expect(code3).toBe(0)
      }

      /* Order 4: inherited lock FDs stay held by child even after parent process releases its own copy! */
      const leaseSet = await acquireDesktopLeaseSet(resolved!.canonicalLockPath, resolved!.legacyOverrideLockPaths)
      const holderChild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 15000)'], {
        stdio: ['ignore', 'ignore', 'ignore', ...leaseSet.fds],
      })
      try {
        await leaseSet.release()
        await expect(acquireDesktopLease(resolved!.canonicalLockPath)).rejects.toBeInstanceOf(DesktopLeaseBusyError)
        await expect(acquireDesktopLease(resolved!.legacyOverrideLockPaths[0]!)).rejects.toBeInstanceOf(DesktopLeaseBusyError)
      } finally {
        holderChild.kill('SIGKILL')
        await new Promise((r) => { holderChild.once('exit', r) })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('durable 3-phase publication, live teardown, and replacement reconciliation', () => {
  function makeMockOps(overrides: Partial<TeardownPlatformOps> = {}): TeardownPlatformOps & {
    readonly files: Map<string, string>
    now: number
  } {
    const files = new Map<string, string>()
    const state: TeardownPlatformOps & { readonly files: Map<string, string>; now: number } = {
      files,
      now: 1000,
      async mkdir() {},
      async writeTempAndFsync(p: string, c: string) { files.set(p, c) },
      async renameAtomic(from: string, to: string) {
        const val = files.get(from)
        if (val === undefined) throw new Error('ENOENT')
        files.set(to, val)
        files.delete(from)
      },
      async fsyncDirectory() {},
      async readFileUtf8(p: string) { return files.get(p) },
      async unlinkIfExists(p: string) { files.delete(p) },
      async statPath() { return { dev: '1', ino: '2' } },
      probeProcessGroupAlive: () => false,
      inspectProcess: () => undefined,
      waitpidNoHang: () => 'exited',
      signalProcess: () => 'ok',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
      nowMs() { return state.now },
      async sleep(ms: number) { state.now += ms },
      ...overrides,
    }
    return state
  }

  const baseRecord: ActiveTeardownRecord = {
    schemaVersion: 1,
    runId: 'run-1',
    phase: 'helper-published',
    createdAtMs: 1000,
    canonicalLockPath: '/tmp/app/agent-desktop.lock',
    legacyLockPaths: [],
    tokenPath: '/tmp/app/assist-runs/run-1.token',
    tokenDev: '10',
    tokenInode: '20',
    supervisorPid: 200,
    supervisorPgid: 200,
    supervisorStartTime: 't-sup',
    supervisorPath: '/app/node',
    helperPid: 300,
    helperPgid: 300,
    helperStartTime: 't-hlp',
    helperPath: '/app/helper',
  }

  it('creates run tokens exclusively (EEXIST on duplicate) and handles 3-phase publication faults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octopus-teardown-fs-'))
    try {
      const recPath = activeTeardownPath(dir)
      const tokPath = launchTokenPath(dir, 'run-real')
      const tok = await createRunTokenFile(tokPath)
      try {
        expect((await stat(tokPath)).isFile()).toBe(true)
        /* Duplicate creation at the same token path MUST fail with EEXIST (never reopen existing inode). */
        await expect(createRunTokenFile(tokPath)).rejects.toMatchObject({ code: 'EEXIST' })

        const realRec: ActiveTeardownRecord = {
          ...baseRecord,
          runId: 'run-real',
          tokenPath: tokPath,
          tokenDev: tok.dev,
          tokenInode: tok.ino,
        }
        await publishActiveTeardownRecord(recPath, realRec, posixFsTeardownOps)
        const parsed = parseActiveTeardownRecord(await posixFsTeardownOps.readFileUtf8(recPath))
        expect(parsed?.runId).toBe('run-real')
      } finally {
        await tok.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    const ops = makeMockOps()
    const path = '/app/assist-runs/active-teardown.json'
    await publishActiveTeardownRecord(path, baseRecord, ops)

    const failWrite = makeMockOps({
      ...ops,
      writeTempAndFsync: async () => { throw new Error('disk full') },
    })
    failWrite.files.set(path, ops.files.get(path)!)
    await expect(publishActiveTeardownRecord(path, { ...baseRecord, runId: 'run-2' }, failWrite)).rejects.toThrow(/disk full/)
    expect(parseActiveTeardownRecord(failWrite.files.get(path))?.runId).toBe('run-1')

    const failDirFsync = makeMockOps({
      fsyncDirectory: async () => { throw new Error('EIO dir fsync') },
    })
    failDirFsync.files.set(path, ops.files.get(path)!)
    await expect(publishActiveTeardownRecord(path, { ...baseRecord, runId: 'run-3' }, failDirFsync)).rejects.toMatchObject({
      name: 'PostRenameFsyncError',
    })
    expect(parseActiveTeardownRecord(failDirFsync.files.get(path))?.runId).toBe('run-3')
  })

  it('rejects malformed/phase-incomplete records, preserves concurrently replaced run-2, and enforces PGID, retirement, WIFSTOPPED, incomplete-scan, and deadline guards', async () => {
    const path = '/app/assist-runs/active-teardown.json'

    /* 1. Malformed "{" MUST return confirmed: false (NEVER confirmed: true like ENOENT!). */
    const badJsonOps = makeMockOps()
    badJsonOps.files.set(path, '{')
    const badJsonRes = await reconcileReplacementTeardown(path, 500, badJsonOps)
    expect(badJsonRes.confirmed).toBe(false)
    expect(badJsonOps.files.has(path)).toBe(true)

    /* 2. helper-published missing helperStartTime/helperPgid MUST fail closed and NOT be removed. */
    const incompleteOps = makeMockOps()
    incompleteOps.files.set(path, JSON.stringify({ ...baseRecord, helperStartTime: undefined, helperPgid: undefined }))
    const incompleteRes = await reconcileReplacementTeardown(path, 500, incompleteOps)
    expect(incompleteRes.confirmed).toBe(false)
    expect(incompleteOps.files.has(path)).toBe(true)

    /* 3. Replacing run-1 with run-2 during token unlink MUST preserve run-2 and return confirmed: false! */
    const raceOps = makeMockOps()
    await publishActiveTeardownRecord(path, baseRecord, raceOps)
    const origUnlink = raceOps.unlinkIfExists.bind(raceOps)
    raceOps.unlinkIfExists = async (p: string) => {
      if (p === baseRecord.tokenPath) {
        raceOps.files.set(path, JSON.stringify({ ...baseRecord, runId: 'run-2' }))
      }
      await origUnlink(p)
    }
    const raceRes = await reconcileReplacementTeardown(path, 500, raceOps)
    expect(raceRes.confirmed).toBe(false)
    expect(raceRes.removedRecord).toBe(false)
    expect(parseActiveTeardownRecord(raceOps.files.get(path))?.runId).toBe('run-2')

    /* 4. Fresh process in PGID 700 while recorded PGID is 600 -> ZERO signals sent to -600! */
    const stalePgidRec: ActiveTeardownRecord = { ...baseRecord, helperPid: 600, helperPgid: 600 }
    const stalePgidOps = makeMockOps({
      probeProcessGroupAlive: pgid => pgid === 600,
      inspectProcess: (pid): ProcessIdentityProbe | undefined => pid === 600
        ? { alive: true, pid: 600, pgid: 700, startTime: 't-hlp', executablePath: '/app/helper', codeSignValid: true, holdsLeaseFd: true, holdsTokenFd: true }
        : undefined,
    })
    await publishActiveTeardownRecord(path, stalePgidRec, stalePgidOps)
    const stalePgidRes = await reconcileReplacementTeardown(path, 100, stalePgidOps)
    expect(stalePgidRes.confirmed).toBe(false)
    expect(stalePgidRes.signalsSent).toEqual([])

    /* 5. Group first observed absent (ESRCH) and later present MUST remain retired (ZERO escalation signals)! */
    let helperProbeCount = 0
    const retiredOps = makeMockOps({
      probeProcessGroupAlive: (pgid) => {
        if (pgid !== 300) return false
        helperProbeCount += 1
        return helperProbeCount > 1
      },
      inspectProcess: (pid): ProcessIdentityProbe | undefined => pid === 300
        ? { alive: true, pid: 300, pgid: 300, startTime: 't-hlp', executablePath: '/app/helper', codeSignValid: true }
        : undefined,
    })
    await publishActiveTeardownRecord(path, baseRecord, retiredOps)
    const retiredRes = await teardownLiveAssistRun(path, baseRecord, { deadlineMs: 5000, shutdownGraceMs: 50 }, retiredOps)
    expect(retiredRes.signalsSent).toEqual([])

    /* 6. Unconfirmed supervisor SIGSTOP (waitpidNoHang stays 'running') MUST NOT escalate to -supervisorPgid SIGKILL! */
    const noStopOps = makeMockOps({
      probeProcessGroupAlive: pgid => pgid === 200,
      inspectProcess: (pid): ProcessIdentityProbe | undefined => pid === 200
        ? { alive: true, pid: 200, pgid: 200, startTime: 't-sup', executablePath: '/app/node', codeSignValid: true }
        : undefined,
      waitpidNoHang: () => 'running',
    })
    const supRec: ActiveTeardownRecord = {
      schemaVersion: 1,
      runId: baseRecord.runId,
      phase: 'supervisor-spawned',
      createdAtMs: baseRecord.createdAtMs,
      canonicalLockPath: baseRecord.canonicalLockPath,
      legacyLockPaths: baseRecord.legacyLockPaths,
      tokenPath: baseRecord.tokenPath,
      tokenDev: baseRecord.tokenDev,
      tokenInode: baseRecord.tokenInode,
      supervisorPid: 200,
      supervisorPgid: 200,
      supervisorStartTime: 't-sup',
      supervisorPath: '/app/node',
    }
    await publishActiveTeardownRecord(path, supRec, noStopOps)
    const noStopRes = await teardownLiveAssistRun(path, supRec, { deadlineMs: 1300, shutdownGraceMs: 50 }, noStopOps)
    expect(noStopRes.confirmed).toBe(false)
    expect(noStopRes.signalsSent.some(s => s.signal === 'SIGKILL')).toBe(false)

    /* 7. Incomplete holder scan MUST NOT signal any process group! */
    const incompleteScanOps = makeMockOps({
      probeProcessGroupAlive: pgid => pgid === 300,
      inspectProcess: (pid): ProcessIdentityProbe | undefined => pid === 300
        ? { alive: true, pid: 300, pgid: 300, startTime: 't-hlp', executablePath: '/app/helper', codeSignValid: true, holdsLeaseFd: true, holdsTokenFd: true }
        : undefined,
      scanTokenHolders: async () => ({ complete: false, holders: [] }),
    })
    await publishActiveTeardownRecord(path, baseRecord, incompleteScanOps)
    const incompleteScanRes = await reconcileReplacementTeardown(path, 60, incompleteScanOps)
    expect(incompleteScanRes.confirmed).toBe(false)
    expect(incompleteScanRes.signalsSent).toEqual([])

    /* 8. A 500 ms blocking scan against a 10 ms budget MUST return confirmed: false and keep the record! */
    const slowOps = makeMockOps()
    slowOps.scanTokenHolders = async () => {
      slowOps.now += 500
      return { complete: true, holders: [] }
    }
    await publishActiveTeardownRecord(path, baseRecord, slowOps)
    const slowRes = await reconcileReplacementTeardown(path, 10, slowOps)
    expect(slowRes.confirmed).toBe(false)
    expect(slowRes.removedRecord).toBe(false)
    expect(slowOps.files.has(path)).toBe(true)

    /* 9. Ambiguous same-UID tokenFd reader receives ZERO signals and keeps admission blocked fail-closed. */
    const ambiguousReader: TokenHolderProbe = {
      pid: 999,
      pgid: 999,
      startTime: 't-other',
      executablePath: '/usr/bin/cat',
      verifiedAssistBinary: false,
      holdsLeaseFd: false,
    }
    const ambigOps = makeMockOps({
      scanTokenHolders: async () => ({ complete: true, holders: [ambiguousReader] }),
    })
    await publishActiveTeardownRecord(path, supRec, ambigOps)
    const ambigRes = await reconcileReplacementTeardown(path, 500, ambigOps)
    expect(ambigRes.confirmed).toBe(false)
    expect(ambigRes.ambiguousHoldersDetected).toBe(true)
    expect(ambigRes.signalsSent).toEqual([])
    expect(ambigOps.files.has(path)).toBe(true)
  })
})

describe('ChainLivenessWatchdog, real subordinate PGID shell-hang enforcement, and closure checks', () => {
  it('rejects late pongs past deadline and keeps termination pending until actual exit is observed', () => {
    let now = 10_000
    let revokedReason = ''
    let forceKillCount = 0
    let childExited = false

    const watchdog = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 10, helperHeartbeatMissLimit: 1, helperShutdownGraceMs: 10 },
      {
        nowMs: () => now,
        onRevoke: (reason) => { revokedReason = reason },
        onForceKill: () => { forceKillCount += 1 },
        isChildExited: () => childExited,
      },
    )

    /* Late pong at +11 ms MUST trigger shell-hang revocation instead of resetting the baseline! */
    now = 10_011
    expect(watchdog.recordShellPong()).toBe(false)
    expect(revokedReason).toBe('shell-hang')
    expect(watchdog.isTerminated()).toBe(false)
    expect(watchdog.getReport()?.confirmed).toBe(false)

    /* Even after grace expires at +22 ms, if isChildExited() is STILL false, termination stays unconfirmed! */
    now = 10_022
    watchdog.evaluate()
    expect(forceKillCount).toBe(1)
    expect(watchdog.isTerminated()).toBe(false)
    expect(watchdog.getReport()?.confirmed).toBe(false)

    /* Only once actual exit is observed does termination become confirmed! */
    now = 10_025
    childExited = true
    watchdog.evaluate()
    expect(watchdog.isTerminated()).toBe(true)
    expect(watchdog.getReport()?.confirmed).toBe(true)
    expect(watchdog.getReport()?.lossToTerminationMs).toBe(25)
    watchdog.dispose()
  })

  it('defers downstream heartbeat timeout while awaiting human consent, while still revoking on upstream shell-hang', () => {
    let now = 20_000
    let revokedReason = ''
    let childExited = false

    const watchdog = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 100 },
      {
        nowMs: () => now,
        onRevoke: (reason) => { revokedReason = reason },
        onForceKill: () => {},
        isChildExited: () => childExited,
      },
    )

    /* During human Start consent (>2.5 s), continuous upstream shell pongs keep the helper alive! */
    watchdog.setAwaitingConsent(true)
    for (let step = 1; step <= 30; step += 1) {
      now += 100
      expect(watchdog.recordShellPong()).toBe(true)
      watchdog.evaluate()
      expect(revokedReason).toBe('')
    }

    /* Even while awaiting consent, stopping upstream shell pongs MUST still revoke as shell-hang! */
    now += 350
    watchdog.evaluate()
    expect(revokedReason).toBe('shell-hang')
    childExited = true
    watchdog.evaluate()
    expect(watchdog.isTerminated()).toBe(true)
    watchdog.dispose()
  })

  it('refuses default-off launch and unverified signature, and terminates a real hung-shell child in its own subordinate PGID within budget', async () => {
    /* Default-off policy (guideEnabled: false) MUST refuse to launch. */
    expect(() => launchSupervisedAssistHelper({
      helperPath: process.execPath,
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: DEFAULT_ASSIST_POLICY_CONFIG,
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => 0,
        isProcessGroupAlive: () => false,
        killTarget: () => {},
      },
    })).toThrow(/guideEnabled is false/)

    /* Tampered signature MUST refuse to launch. */
    expect(() => launchSupervisedAssistHelper({
      helperPath: '/nonexistent/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: resolveAssistPolicyConfig({ guideEnabled: true }),
      ops: {
        verifyHelperSignature: () => ({ ok: false, error: 'tampered signature' }),
        nowMs: () => 0,
        isProcessGroupAlive: () => false,
        killTarget: () => {},
      },
    })).toThrow(/refusing to launch unverified helper/)

    /* Real OS subordinate PGID + hung upstream shell test (with continuous healthy downstream heartbeats!). */
    const fastPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      helperHeartbeatMs: 100,
      helperHeartbeatMissLimit: 3, // 300 ms revocation ceiling
      helperShutdownGraceMs: 200, // 500 ms combined forced-kill ceiling
    })
    const launched = launchSupervisedAssistHelper({
      helperPath: process.execPath,
      /* Child ignores SIGTERM so forced -pgid SIGKILL path is exercised on real OS processes! */
      helperArgs: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      signingMode: 'internal-adhoc',
      policy: fastPolicy,
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => Math.trunc(performance.now()),
        isProcessGroupAlive(pgid: number) {
          try { process.kill(-pgid, 0); return true } catch { return false }
        },
        killTarget(target: number, sig: NodeJS.Signals) {
          try { process.kill(target, sig) } catch { /* exited */ }
        },
      },
    })
    /* Verify child runs in its own subordinate PGID distinct from parent! */
    expect(launched.helperPid).toBeGreaterThan(0)
    expect(launched.helperPgid).toBe(launched.helperPid)
    expect(launched.helperPgid).not.toBe(process.pid)

    /* Pump healthy downstream heartbeats every 50 ms while upstream shell hangs (zero shell pongs)! */
    const downstreamPump = setInterval(() => {
      launched.watchdog.recordDownstreamHeartbeat()
    }, 50)
    try {
      await launched.exited
    } finally {
      clearInterval(downstreamPump)
      launched.watchdog.dispose()
    }
    const rep = launched.watchdog.getReport()
    expect(rep).toBeDefined()
    expect(rep!.triggeredBy).toBe('shell-hang')
    expect(rep!.confirmed).toBe(true)
    expect(rep!.lossToRevocationMs).toBeLessThanOrEqual(3000)
    expect(rep!.lossToTerminationMs!).toBeLessThanOrEqual(4500)
  }, 15_000)

  it('resolves @deepseek-ai/dsh-storage-sqlite in runtime dependency closure even when IM is excluded from collection roots', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'octopus-closure-check-'))
    try {
      const { readFile } = await import('node:fs/promises')
      const cliPkg = JSON.parse(await readFile(join(REPO_ROOT, 'apps/cli/package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect(cliPkg.dependencies['@deepseek-ai/dsh-storage-sqlite']).toBe('workspace:*')
      expect(cliPkg.dependencies['@deepseek-ai/dsh-experimental-desktop-operation']).toBe('workspace:*')

      const res = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, 'scripts/collect-runtime-deps.mjs'),
          join(REPO_ROOT, 'packages/experimental/desktop-operation/package.json'),
          outDir,
        ],
        { encoding: 'utf8', timeout: 60_000 },
      )
      expect(res.status, res.stderr).toBe(0)
      expect(existsSync(join(outDir, '@deepseek-ai/dsh-storage-sqlite/package.json'))).toBe(true)
      expect(existsSync(join(outDir, '@deepseek-ai/dsh-experimental-im-feishu/package.json'))).toBe(false)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, 60_000)
})

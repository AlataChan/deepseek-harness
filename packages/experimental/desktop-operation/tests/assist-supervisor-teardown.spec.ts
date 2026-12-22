import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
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
  ASSIST_FRAME_TYPE_JSON,
  computeChannelAuthDigest,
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
import { resolveCanonicalAndLegacyLockPaths } from '../src/state-directory.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('assist-config policy validation and route derivation', () => {
  it('keeps P0 defaults disabled and validates boundary timing budgets', () => {
    const def = resolveAssistPolicyConfig()
    expect(def.guideEnabled).toBe(false)
    expect(def.editEnabled).toBe(false)
    expect(def.imageAssistEnabled).toBe(false)
    expect(def.editAllowlist).toEqual([])

    /* Accept exact 3000 ms revocation + 1500 ms grace = 4500 ms combined ceiling. */
    const maxValid = resolveAssistPolicyConfig({
      helperHandshakeTimeoutMs: 3000,
      helperHeartbeatMs: 1000,
      helperHeartbeatMissLimit: 3,
      helperShutdownGraceMs: 1500,
    })
    expect(maxValid.helperHandshakeTimeoutMs).toBe(3000)

    /* Reject 3001 ms or 4000+500 ms late revocation, and 4501 or 5500 ms combined. */
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3001, helperShutdownGraceMs: 1000 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 4000, helperShutdownGraceMs: 500 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHeartbeatMs: 1001, helperHeartbeatMissLimit: 3 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3000, helperShutdownGraceMs: 1501 })).toThrow(/combined shutdown/)
    expect(() => resolveAssistPolicyConfig({
      helperHeartbeatMs: 1000,
      helperHeartbeatMissLimit: 3,
      helperShutdownGraceMs: 2500,
    })).toThrow(/combined shutdown/)

    /* Mode dependencies and non-positive integers fail loud. */
    expect(() => resolveAssistPolicyConfig({ editEnabled: true, guideEnabled: false })).toThrow(/guideEnabled/)
    expect(() => resolveAssistPolicyConfig({ editEnabled: true, guideEnabled: true, editAllowlist: [] })).toThrow(/editAllowlist/)
    expect(() => resolveAssistPolicyConfig({ imageAssistEnabled: true, guideEnabled: false })).toThrow(/guideEnabled/)
    expect(() => resolveAssistPolicyConfig({ inputQuietMs: 0 })).toThrow(/positive integer/)
  })

  it('enforces endpoint TLS rules, approved route catalog, and rejects untrusted overrides', () => {
    expect(() => canonicalizeAndValidateEndpoint('http://api.deepseek.com/v1/messages', true)).toThrow(/non-loopback/)
    expect(() => canonicalizeAndValidateEndpoint('http://127.0.0.1:18080/v1/messages', false)).toThrow(/allowLoopbackHttp/)
    expect(canonicalizeAndValidateEndpoint('http://127.0.0.1:18080/v1/messages/', true)).toEqual({
      canonicalUrl: 'http://127.0.0.1:18080/v1/messages',
      isLoopbackHttp: true,
    })

    const policyOne = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:18080/one/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const policyTwo = resolveAssistPolicyConfig({
      guideEnabled: true,
      imageAssistEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:18080/two/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })

    const r1 = deriveVerifiedRoute(policyOne, { preferTextOnly: true })
    const r2 = deriveVerifiedRoute(policyTwo, {})
    expect(r1.effectiveImageAssist).toBe(false)
    expect(r2.effectiveImageAssist).toBe(true)
    expect(r1.route.routeDigest).not.toBe(r2.route.routeDigest)

    expect(() => deriveVerifiedRoute(policyOne, { baseURL: 'https://evil.example' })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { headers: { 'x-extra': '1' } })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { adapterId: 'llm-pi-ai' })).toThrow(/untrusted selector/)
    expect(() => deriveVerifiedRoute(policyOne, { editEnabled: true })).toThrow(/cannot enable editEnabled/)
    expect(() => deriveVerifiedRoute(policyOne, { providerId: 'openai', modelId: 'gpt-5' })).toThrow(/unapproved route/)
  })
})

describe('assist-protocol READY and monotonic framing', () => {
  it('validates READY frames, monotonic sequences, and scrubs secret buffers', () => {
    const ready = encodeReadyFrame()
    expect(ready.length).toBe(32)
    expect(decodeReadyFrame(ready)).toEqual({ protocolVersion: 1, seq: 1n, flags: 0 })
    expect(() => decodeReadyFrame(ready.subarray(0, 12))).toThrow(/invalid READY frame length/)
    expect(() => decodeReadyFrame(encodeReadyFrame(2, 1n, 0))).toThrow(/incompatible READY protocol version/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 2n, 0))).toThrow(/unexpected READY sequence/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 1n, 1))).toThrow(/unexpected READY flags/)

    const tx = new MonotonicChannelSequencer(1n, 2n)
    const rx = new MonotonicChannelSequencer(2n, 1n)
    const frame1 = tx.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{"a":1}'))
    const frame2 = tx.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{"a":2}'))

    expect(rx.acceptHeader(frame1.subarray(0, 18)).seq).toBe(1n)
    /* Replay of seq 1 must fail. */
    expect(() => rx.acceptHeader(frame1.subarray(0, 18))).toThrow(/sequence mismatch/)
    expect(rx.acceptHeader(frame2.subarray(0, 18)).seq).toBe(2n)
    /* Gap (seq 5) must fail. */
    const frameGap = encodeMessageFrame(5n, ASSIST_FRAME_TYPE_JSON, Buffer.from('{}'))
    expect(() => rx.acceptHeader(frameGap.subarray(0, 18))).toThrow(/sequence mismatch/)

    const secret = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
    const digest = computeChannelAuthDigest(secret)
    expect(digest).toHaveLength(64)
    scrubSecretBuffer(secret)
    expect(secret.every(b => b === 0)).toBe(true)
  })
})

describe('canonical and legacy override lock exclusion', () => {
  it('acquires canonical OCTOPUS_APP_DATA lock alongside distinct appDataDirectory override lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'octopus-canon-lock-'))
    try {
      const canonicalDir = join(root, 'canonical')
      const overrideDir = join(root, 'override')
      const resolved = resolveCanonicalAndLegacyLockPaths(overrideDir, { OCTOPUS_APP_DATA: canonicalDir })
      expect(resolved).toEqual({
        canonicalLockPath: join(canonicalDir, 'agent-desktop.lock'),
        legacyOverrideLockPaths: [join(overrideDir, 'agent-desktop.lock')],
      })

      /* Case A: older driver holds override lock first -> new assistance MUST fail closed and release canonical lock. */
      const legacyHolder = await acquireDesktopLease(resolved!.legacyOverrideLockPaths[0]!)
      await expect(
        acquireDesktopLeaseSet(resolved!.canonicalLockPath, resolved!.legacyOverrideLockPaths),
      ).rejects.toBeInstanceOf(DesktopLeaseBusyError)
      /* Canonical lock must have been released cleanly when override lock contended. */
      const probeCanon = await acquireDesktopLease(resolved!.canonicalLockPath)
      await probeCanon.release()
      await legacyHolder.release()

      /* Case B: new assistance acquires both locks -> both canonical and override locks reject contenders. */
      const leaseSet = await acquireDesktopLeaseSet(resolved!.canonicalLockPath, resolved!.legacyOverrideLockPaths)
      expect(leaseSet.fds.length).toBe(2)
      await expect(acquireDesktopLease(resolved!.canonicalLockPath)).rejects.toBeInstanceOf(DesktopLeaseBusyError)
      await expect(acquireDesktopLease(resolved!.legacyOverrideLockPaths[0]!)).rejects.toBeInstanceOf(DesktopLeaseBusyError)
      await leaseSet.release()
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
    const state = {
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
      waitpidNoHang: () => 'exited' as const,
      signalProcess: () => 'ok' as const,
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

  it('handles all 4 durable publication failure steps accurately on real filesystem and injected faults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octopus-teardown-fs-'))
    try {
      const recPath = activeTeardownPath(dir)
      const tokPath = launchTokenPath(dir, 'run-real')
      const tok = await createRunTokenFile(tokPath)
      try {
        expect((await stat(tokPath)).isFile()).toBe(true)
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

    /* Pre-rename failure preserves prior record; post-rename fsync failure throws PostRenameFsyncError with new record on disk. */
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
    /* Post-rename record IS on disk for reconciliation despite withheld ACK. */
    expect(parseActiveTeardownRecord(failDirFsync.files.get(path))?.runId).toBe('run-3')
  })

  it('rejects recycled PIDs, preserves ambiguous same-UID readers without signalling, and enforces sentinelReadFd EOF', async () => {
    const path = '/app/assist-runs/active-teardown.json'

    /* Case 1: Recycled PID (startTime mismatch) receives ZERO signals. */
    const recycledOps = makeMockOps({
      probeProcessGroupAlive: pgid => pgid === 300,
      inspectProcess: (pid): ProcessIdentityProbe | undefined => pid === 300
        ? { alive: true, pid: 300, pgid: 300, startTime: 'RECYCLED-DIFFERENT', executablePath: '/app/helper', codeSignValid: true }
        : undefined,
    })
    await publishActiveTeardownRecord(path, baseRecord, recycledOps)
    const recycledRes = await teardownLiveAssistRun(path, baseRecord, { deadlineMs: 5000, shutdownGraceMs: 100 }, recycledOps)
    expect(recycledRes.confirmed).toBe(false)
    expect(recycledRes.signalsSent).toEqual([])

    /* Case 2: Ambiguous same-UID tokenFd reader receives ZERO signals and keeps admission blocked fail-closed. */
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
    await publishActiveTeardownRecord(path, { ...baseRecord, phase: 'supervisor-spawned' }, ambigOps)
    const ambigRes = await reconcileReplacementTeardown(path, 500, ambigOps)
    expect(ambigRes.confirmed).toBe(false)
    expect(ambigRes.ambiguousHoldersDetected).toBe(true)
    expect(ambigRes.signalsSent).toEqual([])
    expect(ambigOps.files.has(path)).toBe(true)

    /* Case 3: Retained sentinelWriteFd (sentinelReadFd EOF = false) blocks live cleanup. */
    const noEofOps = makeMockOps({
      probeSentinelEof: async () => false,
    })
    await publishActiveTeardownRecord(path, baseRecord, noEofOps)
    const noEofRes = await teardownLiveAssistRun(path, baseRecord, { deadlineMs: 5000, shutdownGraceMs: 100 }, noEofOps)
    expect(noEofRes.confirmed).toBe(false)
    expect(noEofRes.removedRecord).toBe(false)

    /* Case 4: pending-spawn without supervisorPgid clears via zero-holder quiescence + clean flock. */
    const pendingRec: ActiveTeardownRecord = {
      ...baseRecord,
      phase: 'pending-spawn',
      supervisorPid: undefined,
      supervisorPgid: undefined,
      helperPid: undefined,
      helperPgid: undefined,
    }
    const pendingOps = makeMockOps()
    await publishActiveTeardownRecord(path, pendingRec, pendingOps)
    const pendingRes = await reconcileReplacementTeardown(path, 500, pendingOps)
    expect(pendingRes.confirmed).toBe(true)
    expect(pendingRes.removedRecord).toBe(true)
    expect(pendingRes.unpublishedQuiescent).toBe(true)
  })
})

describe('ChainLivenessWatchdog and closure dependency checks', () => {
  it('detects hung Tauri shell over open pipe despite healthy downstream heartbeats within <= 3 s revoke and <= 4.5 s kill', () => {
    let now = 10_000
    let revokedReason = ''
    let forceKilled = false
    let childExited = false

    const watchdog = new ChainLivenessWatchdog(DEFAULT_ASSIST_POLICY_CONFIG, {
      nowMs: () => now,
      onRevoke: (reason) => { revokedReason = reason },
      onForceKill: () => { forceKilled = true; childExited = true },
      isChildExited: () => childExited,
    })

    /* Downstream heartbeats stay healthy every 500 ms, while Tauri shell hangs (no shell pong). */
    now = 10_500; watchdog.recordDownstreamHeartbeat(); watchdog.evaluate()
    expect(revokedReason).toBe('')
    now = 11_500; watchdog.recordDownstreamHeartbeat(); watchdog.evaluate()
    expect(revokedReason).toBe('')
    now = 12_250; watchdog.recordDownstreamHeartbeat(); watchdog.evaluate()
    expect(revokedReason).toBe('shell-hang')

    const report = watchdog.getReport()!
    expect(report.lossToRevocationMs).toBeLessThanOrEqual(3000)
    expect(report.lossToRevocationMs).toBe(2250)

    /* Clean exit cancels pending SIGKILL. */
    now = 12_800
    childExited = true
    watchdog.markChildExited()
    expect(forceKilled).toBe(false)
    expect(watchdog.getReport()!.lossToTerminationMs).toBeLessThanOrEqual(4500)
    watchdog.dispose()
  })

  it('refuses to launch helper when pre-launch signature check fails', () => {
    expect(() => launchSupervisedAssistHelper({
      helperPath: '/nonexistent/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: DEFAULT_ASSIST_POLICY_CONFIG,
      ops: {
        verifyHelperSignature: () => ({ ok: false, error: 'tampered signature' }),
        nowMs: () => 0,
        isProcessGroupAlive: () => false,
        killTarget: () => {},
      },
    })).toThrow(/refusing to launch unverified helper/)
  })

  it('resolves @deepseek-ai/dsh-storage-sqlite in runtime dependency closure even when IM is excluded from collection roots', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'octopus-closure-check-'))
    try {
      const { readFile } = await import('node:fs/promises')
      const cliPkg = JSON.parse(await readFile(join(REPO_ROOT, 'apps/cli/package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      /* Verify apps/cli directly declares @deepseek-ai/dsh-storage-sqlite in production dependencies. */
      expect(cliPkg.dependencies['@deepseek-ai/dsh-storage-sqlite']).toBe('workspace:*')
      expect(cliPkg.dependencies['@deepseek-ai/dsh-experimental-desktop-operation']).toBe('workspace:*')

      /* Collect directly from desktop-operation package manifest (completely excluding IM from collection roots). */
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

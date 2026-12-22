/**
 * Deterministic, wholly in-memory behavior coverage for `DesktopAssistService` lifecycle,
 * cold history mounting, durable confirmation retries, recovery actions & checks, unresolved
 * recovery ownership retention, bound teardown proof reconciliation, read-only session log
 * header scanning, and non-audit40 `runRecoveryHelperProcess` edge paths in `src/assist-host.ts`.
 *
 * Strict safety: `node:child_process` and `process.kill` are completely intercepted in memory;
 * zero real child processes, zero OS signals, zero `/bin/ps` / `/usr/sbin/lsof` / `codesign`,
 * and zero real apps, credentials, or user state are ever accessed.
 */
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import { resolveAssistPolicyConfig, type DesktopAssistPolicyConfig } from '../src/assist-config.ts'
import {
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  runRecoveryHelperProcess,
  type DesktopAssistHostOps,
  type RecoveryHelperChildHandle,
} from '../src/assist-host.ts'
import { DESKTOP_ASSIST_PRESET_ID } from '../src/assist-service.ts'
import {
  activeTeardownPath,
  listPendingTeardownConfirmations,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  publishPendingTeardownConfirmation,
  type ActiveTeardownRecord,
  type TeardownPlatformOps,
} from '../src/assist-teardown.ts'
import { acquireDesktopLease } from '../src/lease.ts'
import { lockFilePath } from '../src/state-directory.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-host-coverage-lifecycle safety guard: unexpected child_process.${name}()`)
  }
  return {
    ...actual,
    spawnSync: forbid('spawnSync') as typeof actual.spawnSync,
    spawn: forbid('spawn') as typeof actual.spawn,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-host-coverage-lifecycle safety guard: real process.kill is forbidden')
  })
})

afterEach(async () => {
  vi.useRealTimers()
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

async function makeTempDir(prefix = 'assist-host-cov-lc-'): Promise<string> {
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

function makeQuiescentTeardownOps(overrides: Partial<TeardownPlatformOps> = {}): TeardownPlatformOps {
  let clockMs = 1_700_000_000_000
  return {
    ...posixFsTeardownOps,
    nowMs: () => clockMs,
    sleep: async (ms: number) => { clockMs += ms },
    inspectProcess: () => undefined,
    probeProcessGroupAlive: () => false,
    signalProcess: () => {
      throw new Error('quiescent test teardown ops must not emit signals')
    },
    waitpidNoHang: () => 'exited',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    ...overrides,
  }
}

function makePolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: false,
    actionBusyTimeoutMs: 50,
    confirmationTimeoutMs: 500,
    axMessagingTimeoutMs: 250,
    replacementReconcileAttemptMs: 500,
    ...overrides,
  })
}

async function createEnvFixture(baseDir: string): Promise<{
  readonly appDataDir: string
  readonly dshHome: string
  readonly dbPath: string
  readonly sessionsDir: string
  readonly sealedNodePath: string
  readonly docPath: string
  readonly docUri: string
  readonly workDir: string
}> {
  const appDataDir = join(baseDir, 'app-data')
  const dshHome = join(baseDir, 'dsh-home')
  const sessionsDir = join(dshHome, 'sessions')
  const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
  const sealedNodePath = join(baseDir, 'FakeOctopus.app/Contents/Resources/resources/node')
  const docPath = join(baseDir, 'doc.txt')
  const workDir = join(baseDir, 'work')
  await mkdir(appDataDir, { recursive: true })
  await mkdir(sessionsDir, { recursive: true })
  await writeFile(docPath, 'synthetic private document\n', 'utf8')
  return {
    appDataDir,
    dshHome,
    dbPath,
    sessionsDir,
    sealedNodePath,
    docPath,
    docUri: pathToFileURL(docPath).href,
    workDir,
  }
}

function createCountedRecoveryRunner(
  reply: { readonly exitCode: number; readonly stdout: string; readonly exited?: boolean; readonly overflow?: boolean } = {
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: true })}\n`,
    exited: true,
    overflow: false,
  },
): {
  readonly runRecoveryHelper: NonNullable<DesktopAssistHostOps['runRecoveryHelper']>
  readonly calls: () => number
} {
  let count = 0
  return {
    runRecoveryHelper: async () => {
      count += 1
      return reply
    },
    calls: () => count,
  }
}

async function waitForLeaseReleased(lockPath: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const lease = await acquireDesktopLease(lockPath)
      await lease.release()
      return
    } catch {
      await new Promise<void>((r) => { setImmediate(r) })
    }
  }
  throw new Error(`lease at ${lockPath} did not release within bounded attempts`)
}

function createFakeRecoveryChild(options: {
  readonly pid?: number | undefined
  readonly getExitCode?: () => number | null
  readonly exitCode?: number | null
  readonly signalCode?: NodeJS.Signals | null
  readonly stdout?: PassThrough | null
  readonly stderr?: PassThrough | null
  readonly onKill?: (sig: NodeJS.Signals | number | undefined) => boolean
} = {}): {
  readonly handle: RecoveryHelperChildHandle
  readonly ee: EventEmitter
  readonly stdout: PassThrough | null
  readonly stderr: PassThrough | null
} {
  const ee = new EventEmitter()
  const stdout = options.stdout === undefined ? new PassThrough() : options.stdout
  const stderr = options.stderr === undefined ? null : options.stderr
  const handle: RecoveryHelperChildHandle = {
    pid: options.pid,
    get exitCode() {
      return options.getExitCode !== undefined ? options.getExitCode() : (options.exitCode ?? null)
    },
    signalCode: options.signalCode ?? null,
    stdout,
    stderr,
    kill: sig => (options.onKill !== undefined ? options.onKill(sig) : true),
    on(event, listener) {
      ee.on(event, listener)
      return ee
    },
    once(event, listener) {
      ee.once(event, listener)
      return ee
    },
  }
  return { handle, ee, stdout, stderr }
}

function makeService(
  fixture: {
    readonly appDataDir: string
    readonly dshHome: string
    readonly sealedNodePath: string
  },
  opsOverrides: Partial<DesktopAssistHostOps> = {},
  policyOverrides: Partial<DesktopAssistPolicyConfig> = {},
): DesktopAssistService {
  const policy = makePolicy(policyOverrides)
  return new DesktopAssistService(policy, [], {
    execPath: () => fixture.sealedNodePath,
    env: () => ({ OCTOPUS_APP_DATA: fixture.appDataDir }),
    dshHome: () => fixture.dshHome,
    platform: () => 'darwin',
    arch: () => 'arm64',
    sealedPolicy: policy,
    teardownOps: makeQuiescentTeardownOps(),
    verifyCarrierAncestry: () => true,
    ...opsOverrides,
  })
}

async function seedRecoveryAction(
  dbPath: string,
  options: {
    readonly sessionId: string
    readonly actionId: string
    readonly teardownConfirmed: boolean
    readonly documentId?: string
    readonly controlIdentifier?: string
    readonly phase?: 'prepared' | 'possibly-submitted' | 'unknown' | 'verified'
  },
): Promise<void> {
  const writer = await AssistActionsWriter.open(dbPath, 50)
  try {
    writer.recordTaskStart({
      sessionId: options.sessionId,
      createdAtMs: 1_700_000_000_000,
      appDisplayName: 'Target App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: {
        pid: 2_000_009_001,
        startTimeMs: 1_699_999_000_000,
        bundleId: 'com.example.target',
      },
    })
    writer.persistPrepared({
      actionId: options.actionId,
      sessionId: options.sessionId,
      toolCallId: `tc_${options.actionId}`,
      fieldLabel: 'Title Field',
      windowRef: 'win-0',
      controlRef: 'ctrl-0',
      ...(options.documentId === undefined ? {} : { documentId: options.documentId }),
      ...(options.controlIdentifier === undefined ? {} : { controlIdentifier: options.controlIdentifier }),
      sanitizedEvidence: 'synthetic prepared',
      createdAtMs: 1_700_000_000_010,
      updatedAtMs: 1_700_000_000_010,
    })
    if (options.phase !== undefined && options.phase !== 'prepared') {
      writer.persistFinalPhase(options.actionId, options.phase, `finalized ${options.phase}`, 1_700_000_000_020)
    }
    if (options.teardownConfirmed) {
      writer.markTaskTeardownConfirmed(options.sessionId)
    }
  } finally {
    writer.close()
  }
}

describe('DesktopAssistService mountOnContext, onHistoryChanged, and pending confirmation retry', () => {
  it('enforces ReservedPresetError, evaluates sync/async cold history policies with signal, and handles missing OCTOPUS_APP_DATA & startupReconcile rejection', async () => {
    const baseDir = await makeTempDir('assist-mount-')
    const fixture = await createEnvFixture(baseDir)

    // 1. Mount without OCTOPUS_APP_DATA (canonicalAtMount === undefined)
    const ctx1 = await createPresetContext()
    const svc1 = makeService(fixture, { env: () => ({}) })
    svc1.mountOnContext(ctx1)

    // ReservedPresetError guard registered on ctx.agentPresets
    await expect(ctx1.agentPresets.resolve(DESKTOP_ASSIST_PRESET_ID)).rejects.toMatchObject({
      name: 'ReservedPresetError',
    })

    // Sync evaluator when DB is absent (`snap.status !== 'ok'`) -> hidden
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: SessionId('sess_mount_1'),
      createdAt: 1_700_000_000_000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
    }
    const policyReg = ctx1.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)
    expect(policyReg).toBeDefined()
    expect(policyReg!.evaluateHeader(header).visible).toBe(false)

    // prepareOperation without signal and with AbortSignal when DB is absent
    const evalNoSig = await policyReg!.prepareOperation!()
    expect(evalNoSig.evaluateHeader(header).visible).toBe(false)
    const ac1 = new AbortController()
    const evalEmpty = await policyReg!.prepareOperation!(ac1.signal)
    expect(evalEmpty.evaluateHeader(header).visible).toBe(false)

    // Seed confirmed task in SQLite -> prepareOperation with signal populates map and makes header visible
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_mount_1',
      actionId: 'act_m1',
      teardownConfirmed: true,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-title',
    })
    const evalOk = await policyReg!.prepareOperation!(ac1.signal)
    expect(evalOk.evaluateHeader(header).visible).toBe(true)
    expect(policyReg!.evaluateHeader(header).visible).toBe(true)
    await ctx1.fiber.dispose()

    // 2. Mount when startupReconcile rejects unexpectedly (handled via `.then(..., () => undefined)`)
    const ctx2 = await createPresetContext()
    let resolveReadAttempt!: () => void
    const readAttempted = new Promise<void>((r) => { resolveReadAttempt = r })
    const svc2 = makeService(fixture, {
      teardownOps: makeQuiescentTeardownOps({
        readFileUtf8: async () => {
          resolveReadAttempt()
          throw new Error('simulated startup read failure')
        },
      }),
    })
    svc2.mountOnContext(ctx2)
    await readAttempted
    await ctx2.fiber.dispose()
  })

  it('retries pending DB confirmations across missing DB / missing row errors, isolates throwing onHistoryChanged listeners, and commits once row exists', async () => {
    const baseDir = await makeTempDir('assist-retry-db-')
    const fixture = await createEnvFixture(baseDir)
    const service = makeService(fixture, {}, { actionBusyTimeoutMs: 40 })

    // readColdHistoryOverview with omitted options uses default hasAssistSessionTraces=false
    const coldEmpty = await service.readColdHistoryOverview()
    expect(coldEmpty.status).toBe('empty-first-use')

    // Publish a pending confirmation while SQLite DB is still absent
    await publishPendingTeardownConfirmation(fixture.appDataDir, {
      schemaVersion: 1,
      runId: 'run_retry_1',
      sessionId: 'sess_retry_1',
      physicalTeardownConfirmedAtMs: 1_700_000_000_000,
    })

    // First reconcilePendingRun: DB missing -> retries with 25ms backoff, fails closed, schedules retry timer
    const r1 = await service.reconcilePendingRun()
    expect(r1.confirmed).toBe(false)
    expect(r1.reason).toContain('desktop-assist-actions.sqlite is missing')

    // Second reconcilePendingRun while retry timer is already pending hits `pendingRetryTimer !== undefined` guard
    const r2 = await service.reconcilePendingRun()
    expect(r2.confirmed).toBe(false)

    // Create DB WITHOUT the task row -> reconcilePendingRun hits SQLite `requireExistingRow` catch branch deterministically
    const writer = await AssistActionsWriter.open(fixture.dbPath, 50)
    writer.close()

    // Subscribe two onHistoryChanged listeners (one throws, one resolves observable promise) + one unsubscribed listener
    let notified = 0
    let unsubscribedCalls = 0
    let resolveNotified!: () => void
    const notifiedDone = new Promise<void>((r) => { resolveNotified = r })
    service.onHistoryChanged(() => { throw new Error('subscriber failure must be isolated') })
    service.onHistoryChanged(() => {
      notified += 1
      resolveNotified()
    })
    const disposeUnsub = service.onHistoryChanged(() => { unsubscribedCalls += 1 })
    disposeUnsub()

    const r3 = await service.reconcilePendingRun()
    expect(r3.confirmed).toBe(false)
    expect(r3.reason).toContain('is missing while confirming teardown')
    expect(notified).toBe(0)
    expect((await listPendingTeardownConfirmations(fixture.appDataDir)).length).toBe(1)

    // Now insert the task row; the scheduled background retry commits confirmation and resolves notifiedDone
    const writer2 = await AssistActionsWriter.open(fixture.dbPath, 50)
    try {
      writer2.recordTaskStart({
        sessionId: 'sess_retry_1',
        createdAtMs: 1_700_000_000_000,
        appDisplayName: 'Target App',
        mode: 'guide',
        teardownConfirmed: false,
      })
    } finally {
      writer2.close()
    }

    await notifiedDone
    expect(notified).toBe(1)
    expect(unsubscribedCalls).toBe(0)
    expect((await listPendingTeardownConfirmations(fixture.appDataDir)).length).toBe(0)
  })
})

describe('DesktopAssistService recovery actions, capability gates, check validation, and unresolved ownership retention', () => {
  it('proves positive recovery eligibility first, then enforces platform, arch, sealed execPath, appData, ancestry, and missing-helper gates', async () => {
    const baseDir = await makeTempDir('assist-cap-')
    const fixture = await createEnvFixture(baseDir)
    const sid = 'sess_cap_1'
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: sid,
      actionId: 'act_cap_1',
      teardownConfirmed: true,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-1',
      phase: 'possibly-submitted',
    })

    // 1. Positive control: all gates satisfied with inert counted runner -> recoveryEligible MUST be true
    const counted = createCountedRecoveryRunner()
    const eligibleSvc = makeService(fixture, { runRecoveryHelper: counted.runRecoveryHelper })
    const positiveRes = await eligibleSvc.readRecoveryActions({ kind: 'session', sessionId: SessionId(sid) })
    expect(positiveRes.status).toBe('ok')
    if (positiveRes.status === 'ok') {
      expect(positiveRes.actions.length).toBe(1)
      expect(positiveRes.actions[0]!.recoveryEligible).toBe(true)
    }
    expect(counted.calls()).toBe(0)

    // 2. Negative variants each flip recoveryEligible to false (never invoking runner)
    const variants: ReadonlyArray<{ readonly name: string; readonly ops: Partial<DesktopAssistHostOps> }> = [
      { name: 'non-darwin', ops: { platform: () => 'linux', runRecoveryHelper: counted.runRecoveryHelper } },
      { name: 'non-arm64', ops: { arch: () => 'x64', runRecoveryHelper: counted.runRecoveryHelper } },
      { name: 'unsealed execPath', ops: { execPath: () => '/usr/local/bin/node', runRecoveryHelper: counted.runRecoveryHelper } },
      { name: 'missing OCTOPUS_APP_DATA', ops: { env: () => ({}), runRecoveryHelper: counted.runRecoveryHelper } },
      { name: 'unverified carrier ancestry', ops: { verifyCarrierAncestry: () => false, runRecoveryHelper: counted.runRecoveryHelper } },
      { name: 'absent executable helper without injected runner', ops: {} },
    ]
    for (const v of variants) {
      const svc = makeService(fixture, v.ops)
      const res = await svc.readRecoveryActions({ kind: 'session', sessionId: SessionId(sid) })
      expect(res.status, v.name).toBe('ok')
      if (res.status === 'ok') {
        expect(res.actions.length, v.name).toBe(1)
        expect(res.actions[0]!.recoveryEligible, v.name).toBe(false)
      }
    }
    expect(counted.calls()).toBe(0)
  })

  it('covers readRecoveryActions and runRecoveryCheck eligibility, field validation, header policy, mid-abort hook, and valid invocation', async () => {
    const baseDir = await makeTempDir('assist-rec-paths-')
    const fixture = await createEnvFixture(baseDir)
    const counted = createCountedRecoveryRunner({
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: true })}\n`,
      exited: true,
      overflow: false,
    })
    const service = makeService(fixture, { runRecoveryHelper: counted.runRecoveryHelper })

    // Pre-aborted signal on readRecoveryActions
    const preAborted = new AbortController()
    preAborted.abort()
    expect(await service.readRecoveryActions({ kind: 'orphaned' }, preAborted.signal)).toEqual({ status: 'unavailable' })

    // Seed unconfirmed task and confirmed tasks (missing doc, missing controlId, valid) using private fixture.docUri
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_unconf',
      actionId: 'act_unconf',
      teardownConfirmed: false,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-1',
    })
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_nodoc',
      actionId: 'act_nodoc',
      teardownConfirmed: true,
      controlIdentifier: 'ctrl-1',
    })
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_noctrl',
      actionId: 'act_noctrl',
      teardownConfirmed: true,
      documentId: fixture.docUri,
    })
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_valid',
      actionId: 'act_valid',
      teardownConfirmed: true,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-ok',
      phase: 'possibly-submitted',
    })

    // Establish positive eligibility first on valid session without session file on disk (`sessionFile === undefined` fallback)
    const acLive = new AbortController()
    const noFileRes = await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_valid') }, acLive.signal)
    expect(noFileRes.status).toBe('ok')
    if (noFileRes.status === 'ok') {
      expect(noFileRes.actions[0]!.recoveryEligible).toBe(true)
    }

    // Unconfirmed & missing task on readRecoveryActions / runRecoveryCheck
    expect(await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_unconf') })).toEqual({
      status: 'unavailable',
    })
    expect(await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_missing') })).toEqual({
      status: 'unavailable',
    })
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_unconf'), actionId: 'act_unconf' })).toEqual({
      status: 'unavailable',
    })
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_valid'), actionId: 'act_missing' })).toEqual({
      status: 'unavailable',
    })

    // Missing documentId / missing controlIdentifier on eligible service -> manual-inspection (helper never invoked)
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_nodoc'), actionId: 'act_nodoc' })).toEqual({
      status: 'manual-inspection',
    })
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_noctrl'), actionId: 'act_noctrl' })).toEqual({
      status: 'manual-inspection',
    })

    // Valid session WITH a present header rejected by read-only history policy (non-assist preset) -> unavailable
    await writeFile(
      join(fixture.sessionsDir, 'sess_valid.jsonl'),
      `${JSON.stringify({
        version: SESSION_FORMAT_VERSION,
        id: 'sess_valid',
        createdAt: 1_700_000_000_000,
        isSeeded: true,
        agentPreset: 'standard',
      })}\n`,
      'utf8',
    )
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_valid'), actionId: 'act_valid' })).toEqual({
      status: 'unavailable',
    })
    expect(counted.calls()).toBe(0)

    // Replace with valid desktop-assist header -> policy passes and invokes counted runRecoveryHelper once
    await writeFile(
      join(fixture.sessionsDir, 'sess_valid.jsonl'),
      `${JSON.stringify({
        version: SESSION_FORMAT_VERSION,
        id: 'sess_valid',
        createdAt: 1_700_000_000_000,
        isSeeded: false,
        agentPreset: DESKTOP_ASSIST_PRESET_ID,
      })}\n`,
      'utf8',
    )
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_valid'), actionId: 'act_valid' })).toEqual({
      status: 'checked',
      empty: true,
    })
    expect(counted.calls()).toBe(1)

    // Missing header for target session + unreadable sibling log -> both readRecoveryActions and runRecoveryCheck fail closed
    await writeFile(join(fixture.sessionsDir, 'corrupt-other.jsonl'), 'not-json\n', 'utf8')
    expect(await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_nodoc') })).toEqual({
      status: 'unavailable',
    })
    expect(await service.runRecoveryCheck({ sessionId: SessionId('sess_nodoc'), actionId: 'act_nodoc' })).toEqual({
      status: 'unavailable',
    })
    expect(counted.calls()).toBe(1)

    // Abort mid-call during reconcilePendingRun on eligible service -> abort hook fires, returns cancelled, 0 helper calls
    const acMid = new AbortController()
    let abortHookFired = false
    const midCounted = createCountedRecoveryRunner()
    const svcMidAbort = makeService(fixture, {
      runRecoveryHelper: midCounted.runRecoveryHelper,
      teardownOps: makeQuiescentTeardownOps({
        readFileUtf8: async (p) => {
          abortHookFired = true
          acMid.abort()
          return posixFsTeardownOps.readFileUtf8(p)
        },
      }),
    })
    expect(await svcMidAbort.runRecoveryCheck({ sessionId: SessionId('sess_valid'), actionId: 'act_valid' }, acMid.signal)).toEqual({
      status: 'cancelled',
    })
    expect(abortHookFired).toBe(true)
    expect(midCounted.calls()).toBe(0)
  })

  it('retains unresolved recovery ownership across 20 retryKill ticks, releases on lateExit, and cleans up on ctx dispose', async () => {
    vi.useFakeTimers()
    const baseDir = await makeTempDir('assist-unres-')
    const fixture = await createEnvFixture(baseDir)
    const canonicalLock = lockFilePath(fixture.appDataDir)
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_unres',
      actionId: 'act_unres',
      teardownConfirmed: true,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-unres',
      phase: 'possibly-submitted',
    })

    let resolveLateExit!: () => void
    const lateExit = new Promise<void>((r) => { resolveLateExit = r })
    let retryKillCalls = 0
    let helperAttempt = 0

    const service = makeService(fixture, {
      runRecoveryHelper: async () => {
        helperAttempt += 1
        if (helperAttempt === 1) {
          return {
            exitCode: -1,
            stdout: '',
            exited: false,
            overflow: true,
            lateExit,
            retryKill: () => {
              retryKillCalls += 1
              if (retryKillCalls === 1) throw new Error('simulated transient ESRCH')
            },
          }
        }
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`,
          exited: true,
          overflow: false,
        }
      },
    })

    // 1. First recovery check fails to confirm exit -> retains unresolved ownership & lease
    const res1 = await service.runRecoveryCheck({ sessionId: SessionId('sess_unres'), actionId: 'act_unres' })
    expect(res1).toEqual({ status: 'unavailable' })

    // While unresolvedRecovery is active, recovery is blocked (isRecoveryCurrentlyBlocked -> true)
    const actionsWhileBlocked = await service.readRecoveryActions({
      kind: 'session',
      sessionId: SessionId('sess_unres'),
    })
    expect(actionsWhileBlocked.status).toBe('ok')
    if (actionsWhileBlocked.status === 'ok') {
      expect(actionsWhileBlocked.actions[0]!.recoveryEligible).toBe(false)
    }

    // Advance 25 * 250ms = 6250ms: retryTimer caps at exactly 20 invocations and clears itself
    await vi.advanceTimersByTimeAsync(6_250)
    expect(retryKillCalls).toBe(20)

    // Resolving lateExit releases lease asynchronously; observe actual lock release before re-invoking recovery
    vi.useRealTimers()
    resolveLateExit()
    await waitForLeaseReleased(canonicalLock)

    const res2 = await service.runRecoveryCheck({ sessionId: SessionId('sess_unres'), actionId: 'act_unres' })
    expect(res2).toEqual({ status: 'checked', empty: false })

    // 2. Disposing mounted context while unresolvedRecovery is active clears retryTimer and calls throwing retryKill
    const ctx = await createPresetContext()
    let disposeKillCalls = 0
    let resolveDisposeLateExit!: () => void
    const disposeLateExit = new Promise<void>((r) => { resolveDisposeLateExit = r })
    const svcDispose = makeService(fixture, {
      runRecoveryHelper: async () => ({
        exitCode: -1,
        stdout: '',
        exited: false,
        overflow: true,
        lateExit: disposeLateExit,
        retryKill: () => {
          disposeKillCalls += 1
          throw new Error('simulated dispose retryKill error')
        },
      }),
    })
    svcDispose.mountOnContext(ctx)
    expect(await svcDispose.runRecoveryCheck({ sessionId: SessionId('sess_unres'), actionId: 'act_unres' })).toEqual({
      status: 'unavailable',
    })
    await ctx.fiber.dispose()
    expect(disposeKillCalls).toBeGreaterThanOrEqual(1)
    // Release lease handle cleanly and verify lock is actually released (no FileHandle left for GC)
    resolveDisposeLateExit()
    await waitForLeaseReleased(canonicalLock)

    // 3. Unresolved recovery WITHOUT retryKill (retryTimer === undefined) cleans up cleanly on lateExit and dispose
    const ctxNoRetry = await createPresetContext()
    let resolveNoRetryLate!: () => void
    const noRetryLate = new Promise<void>((r) => { resolveNoRetryLate = r })
    const svcNoRetry = makeService(fixture, {
      runRecoveryHelper: async () => ({
        exitCode: -1,
        stdout: '',
        exited: false,
        overflow: true,
        lateExit: noRetryLate,
      }),
    })
    svcNoRetry.mountOnContext(ctxNoRetry)
    expect(await svcNoRetry.runRecoveryCheck({ sessionId: SessionId('sess_unres'), actionId: 'act_unres' })).toEqual({
      status: 'unavailable',
    })
    await ctxNoRetry.fiber.dispose()
    resolveNoRetryLate()
    await waitForLeaseReleased(canonicalLock)
  })
})

describe('publishBoundTeardownProofBeforeUnlink cold reconciliation matrix', () => {
  async function writeRecordAndReconcile(
    baseDir: string,
    recordOverrides: Omit<
      ActiveTeardownRecord,
      'tokenPath' | 'tokenDev' | 'tokenInode' | 'supervisorPid' | 'supervisorPgid' | 'supervisorStartTime' | 'supervisorPath'
      | 'helperPid' | 'helperPgid' | 'helperStartTime' | 'helperPath'
    >,
    setup?: (fixture: Awaited<ReturnType<typeof createEnvFixture>>) => Promise<void>,
  ): Promise<{
    readonly confirmed: boolean
    readonly reason: string
    readonly pendingCount: number
  }> {
    const fixture = await createEnvFixture(baseDir)
    if (setup !== undefined) {
      await setup(fixture)
    }
    const baseRecord: ActiveTeardownRecord = {
      ...recordOverrides,
      tokenPath: join(fixture.appDataDir, 'assist-runs', `${recordOverrides.runId}.token`),
      tokenDev: '100',
      tokenInode: '200',
      ...(recordOverrides.phase === 'supervisor-spawned' || recordOverrides.phase === 'helper-published'
        ? {
          supervisorPid: 2_000_008_001,
          supervisorPgid: 2_000_008_001,
          supervisorStartTime: 'Mon Jan 1 00:00:00 2026',
          supervisorPath: fixture.sealedNodePath,
        }
        : {}),
      ...(recordOverrides.phase === 'helper-published'
        ? {
          helperPid: 2_000_008_002,
          helperPgid: 2_000_008_002,
          helperStartTime: 'Mon Jan 1 00:00:01 2026',
          helperPath: join(baseDir, 'FakeOctopus.app/Contents/Helpers/octopus-assist-helper'),
        }
        : {}),
    }
    await publishActiveTeardownRecord(activeTeardownPath(fixture.appDataDir), baseRecord, posixFsTeardownOps)
    const service = makeService(fixture)
    const res = await service.reconcilePendingRun()
    const pending = await listPendingTeardownConfirmations(fixture.appDataDir)
    return { confirmed: res.confirmed, reason: res.reason, pendingCount: pending.length }
  }

  it('handles DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER when active-teardown.json is absent (sealed and unsealed)', async () => {
    const baseDir = await makeTempDir('assist-reconcile-def-')
    const fixture = await createEnvFixture(baseDir)
    const sealedSvc = makeService(fixture, { teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER })
    expect((await sealedSvc.reconcilePendingRun()).confirmed).toBe(true)

    const unsealedSvc = makeService(fixture, {
      execPath: () => '/usr/local/bin/node',
      teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
    })
    expect((await unsealedSvc.reconcilePendingRun()).confirmed).toBe(true)
  })

  it('rejects conflicting boundSessionId/sessionId and startConfirmed without session identity fail-closed', async () => {
    const d1 = await makeTempDir('assist-rec-conflict-')
    const fixture1 = await createEnvFixture(d1)
    await mkdir(join(fixture1.appDataDir, 'assist-runs'), { recursive: true })
    await writeFile(
      activeTeardownPath(fixture1.appDataDir),
      `${JSON.stringify({
        schemaVersion: 1,
        runId: 'run_conflict',
        boundSessionId: 'sess_bound_a',
        sessionId: 'sess_other_b',
        phase: 'helper-published',
        createdAtMs: 1_700_000_000_000,
        canonicalLockPath: join(d1, 'app-data/desktop-assist.lock'),
        legacyLockPaths: [],
        tokenPath: join(fixture1.appDataDir, 'assist-runs/run_conflict.token'),
        tokenDev: '100',
        tokenInode: '200',
        supervisorPid: 2_000_008_001,
        supervisorPgid: 2_000_008_001,
        supervisorStartTime: 'Mon Jan 1 00:00:00 2026',
        supervisorPath: fixture1.sealedNodePath,
        helperPid: 2_000_008_002,
        helperPgid: 2_000_008_002,
        helperStartTime: 'Mon Jan 1 00:00:01 2026',
        helperPath: join(d1, 'FakeOctopus.app/Contents/Helpers/octopus-assist-helper'),
      })}\n`,
      'utf8',
    )
    const r1 = await makeService(fixture1).reconcilePendingRun()
    expect(r1.confirmed).toBe(false)
    expect(r1.reason).toContain('malformed or phase-incomplete')

    const d2 = await makeTempDir('assist-rec-noid-')
    const r2 = await writeRecordAndReconcile(d2, {
      schemaVersion: 1,
      runId: 'run_noid',
      startConfirmed: true,
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d2, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    })
    expect(r2.confirmed).toBe(false)
    expect(r2.reason).toContain('lacks bound session identity')
  })

  it('covers legacy unbound post-spawn records (unreadable sessions fail-closed vs empty-first-use clean removal)', async () => {
    const d1 = await makeTempDir('assist-rec-leg-unrd-')
    const r1 = await writeRecordAndReconcile(d1, {
      schemaVersion: 1,
      runId: 'run_leg_1',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d1, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      await writeFile(join(fixture.sessionsDir, 'bad.jsonl'), '{broken', 'utf8')
    })
    expect(r1.confirmed).toBe(false)
    expect(r1.reason).toContain('unable to inspect sessions directory')

    const d2 = await makeTempDir('assist-rec-leg-empty-')
    const r2 = await writeRecordAndReconcile(d2, {
      schemaVersion: 1,
      runId: 'run_leg_2',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d2, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    })
    expect(r2.confirmed).toBe(true)
    expect(r2.pendingCount).toBe(0)
  })

  it('covers all bound cold-record branches with DB ok and DB absent (unreadable, confirmed, trace-missing, pre-start, fail-closed)', async () => {
    const writeAssistSessionFile = async (sessionsDir: string, sid: string): Promise<void> => {
      await writeFile(
        join(sessionsDir, `${sid}.jsonl`),
        `${JSON.stringify({
          version: SESSION_FORMAT_VERSION,
          id: sid,
          createdAt: 1_700_000_000_000,
          isSeeded: true,
          agentPreset: DESKTOP_ASSIST_PRESET_ID,
        })}\n`,
        'utf8',
      )
    }

    // 1. Bound record + unreadable sessions dir -> fail-closed
    const d1 = await makeTempDir('assist-bnd-1-')
    const r1 = await writeRecordAndReconcile(d1, {
      schemaVersion: 1,
      runId: 'run_b1',
      boundSessionId: 'sess_b1',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d1, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      await writeFile(join(fixture.sessionsDir, 'bad.jsonl'), '{broken', 'utf8')
    })
    expect(r1.confirmed).toBe(false)
    expect(r1.reason).toContain('reconciling bound active-teardown record')

    // 2. DB ok + ownTask already teardownConfirmed -> clean removal without pending file
    const d2 = await makeTempDir('assist-bnd-2-')
    const r2 = await writeRecordAndReconcile(d2, {
      schemaVersion: 1,
      runId: 'run_b2',
      boundSessionId: 'sess_b2',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d2, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      await seedRecoveryAction(fixture.dbPath, {
        sessionId: 'sess_b2',
        actionId: 'act_b2',
        teardownConfirmed: true,
      })
    })
    expect(r2.confirmed).toBe(true)
    expect(r2.pendingCount).toBe(0)

    // 3. DB ok + ownTask missing + v4 trace present -> fail-closed
    const d3 = await makeTempDir('assist-bnd-3-')
    const r3 = await writeRecordAndReconcile(d3, {
      schemaVersion: 1,
      runId: 'run_b3',
      boundSessionId: 'sess_b3',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d3, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      const w = await AssistActionsWriter.open(fixture.dbPath, 50)
      w.close()
      await writeAssistSessionFile(fixture.sessionsDir, 'sess_b3')
    })
    expect(r3.confirmed).toBe(false)
    expect(r3.reason).toContain('missing despite v4 session trace')

    // 4. DB ok + ownTask missing + NO trace: supervisor-spawned and startConfirmed=false -> clean removal; helper-published -> fail-closed
    const d4a = await makeTempDir('assist-bnd-4a-')
    const r4a = await writeRecordAndReconcile(d4a, {
      schemaVersion: 1,
      runId: 'run_b4a',
      boundSessionId: 'sess_b4a',
      phase: 'supervisor-spawned',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d4a, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      const w = await AssistActionsWriter.open(fixture.dbPath, 50)
      w.close()
    })
    expect(r4a.confirmed).toBe(true)

    const d4b = await makeTempDir('assist-bnd-4b-')
    const r4b = await writeRecordAndReconcile(d4b, {
      schemaVersion: 1,
      runId: 'run_b4b',
      boundSessionId: 'sess_b4b',
      phase: 'helper-published',
      startConfirmed: false,
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d4b, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      const w = await AssistActionsWriter.open(fixture.dbPath, 50)
      w.close()
    })
    expect(r4b.confirmed).toBe(true)

    const d4c = await makeTempDir('assist-bnd-4c-')
    const r4c = await writeRecordAndReconcile(d4c, {
      schemaVersion: 1,
      runId: 'run_b4c',
      boundSessionId: 'sess_b4c',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d4c, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      const w = await AssistActionsWriter.open(fixture.dbPath, 50)
      w.close()
    })
    expect(r4c.confirmed).toBe(false)
    expect(r4c.reason).toContain('lacks confirmation row; retaining fail-closed')

    // 5. DB absent (`empty-first-use`): trace -> fail-closed;
    // supervisor-spawned or startConfirmed=false -> clean; helper-published -> fail-closed
    const d5a = await makeTempDir('assist-bnd-5a-')
    const r5a = await writeRecordAndReconcile(d5a, {
      schemaVersion: 1,
      runId: 'run_b5a',
      boundSessionId: 'sess_b5a',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d5a, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    }, async (fixture) => {
      await writeAssistSessionFile(fixture.sessionsDir, 'sess_b5a')
    })
    expect(r5a.confirmed).toBe(false)
    // DB absent with assist trace triggers readAssistActionsSnapshotNonBlocking unavailable (`missing-with-existing-traces`)
    expect(r5a.reason).toContain('desktop_assist_actions unavailable')

    // Non-assist v4 trace for boundSid (hasAssistLogs=false, hasBoundTrace=true): DB absent triggers missing-with-existing-traces too,
    // while supervisor-spawned without trace returns confirmed=true!
    const d5b = await makeTempDir('assist-bnd-5b-')
    const r5b = await writeRecordAndReconcile(d5b, {
      schemaVersion: 1,
      runId: 'run_b5b',
      boundSessionId: 'sess_b5b',
      phase: 'supervisor-spawned',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d5b, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    })
    expect(r5b.confirmed).toBe(true)

    const d5c = await makeTempDir('assist-bnd-5c-')
    const r5c = await writeRecordAndReconcile(d5c, {
      schemaVersion: 1,
      runId: 'run_b5c',
      boundSessionId: 'sess_b5c',
      phase: 'helper-published',
      startConfirmed: false,
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d5c, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    })
    expect(r5c.confirmed).toBe(true)

    const d5d = await makeTempDir('assist-bnd-5d-')
    const r5d = await writeRecordAndReconcile(d5d, {
      schemaVersion: 1,
      runId: 'run_b5d',
      boundSessionId: 'sess_b5d',
      phase: 'helper-published',
      createdAtMs: 1_700_000_000_000,
      canonicalLockPath: join(d5d, 'app-data/desktop-assist.lock'),
      legacyLockPaths: [],
    })
    expect(r5d.confirmed).toBe(false)
    expect(r5d.reason).toContain('desktop_assist_actions missing while reconciling helper-published record')
  })
})

describe('readFirstLineBounded, parseSessionHeaderForPolicy, and scanExistingSessionLogsReadOnly edge cases', () => {
  it('handles empty, whitespace, oversized, unreadable, non-object, missing-id, malformed-header, rich-header, and ENOTDIR session scans', async () => {
    const baseDir = await makeTempDir('assist-scan-')
    const fixture = await createEnvFixture(baseDir)
    const service = makeService(fixture)

    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_rich',
      actionId: 'act_rich',
      teardownConfirmed: true,
      documentId: fixture.docUri,
      controlIdentifier: 'ctrl-r',
      phase: 'possibly-submitted',
    })
    await seedRecoveryAction(fixture.dbPath, {
      sessionId: 'sess_badver',
      actionId: 'act_badver',
      teardownConfirmed: true,
    })

    // Rich valid header exercising omitted isSeeded, non-string cwd/parentSession, origin, delegationDepth, omitted agentPreset
    await writeFile(
      join(fixture.sessionsDir, 'sess_rich.jsonl'),
      `${JSON.stringify({
        version: SESSION_FORMAT_VERSION,
        id: 'sess_rich',
        createdAt: 1_700_000_000_000,
        cwd: 42,
        parentSession: 99,
        origin: 'subagent',
        delegationDepth: 2,
      })}\n`,
      'utf8',
    )
    // Header with string cwd & parentSession (no trailing newline -> nlIndex === -1 & bytesRead < maxBytes)
    await writeFile(
      join(fixture.sessionsDir, 'sess_str.jsonl'),
      JSON.stringify({
        version: SESSION_FORMAT_VERSION,
        id: 'sess_str',
        createdAt: 1_700_000_000_000,
        isSeeded: false,
        cwd: fixture.workDir,
        parentSession: 'sess_parent',
        agentPreset: DESKTOP_ASSIST_PRESET_ID,
      }),
      'utf8',
    )
    // Non-.jsonl file is ignored
    await writeFile(join(fixture.sessionsDir, 'notes.txt'), 'ignore me', 'utf8')
    // Empty file (bytesRead === 0)
    await writeFile(join(fixture.sessionsDir, 'empty.jsonl'), '', 'utf8')
    // Whitespace-only line (line.length === 0)
    await writeFile(join(fixture.sessionsDir, 'ws.jsonl'), '   \t  \n', 'utf8')
    // Oversized first line (> 8192 bytes without newline)
    await writeFile(join(fixture.sessionsDir, 'huge.jsonl'), 'a'.repeat(9_000), 'utf8')
    // Whitespace-only stem filename ` .jsonl` (`stem.length === 0`)
    await writeFile(join(fixture.sessionsDir, ' .jsonl'), 'not-json', 'utf8')
    // JSON primitives / array / null / missing id
    await writeFile(join(fixture.sessionsDir, 'arr.jsonl'), '[1, 2, 3]\n', 'utf8')
    await writeFile(join(fixture.sessionsDir, 'null.jsonl'), 'null\n', 'utf8')
    await writeFile(join(fixture.sessionsDir, 'noid.jsonl'), '{"version":4}\n', 'utf8')
    // Valid JSON id but invalid header fields (wrong version, non-finite createdAt)
    await writeFile(
      join(fixture.sessionsDir, 'sess_badver.jsonl'),
      `${JSON.stringify({ version: 999, id: 'sess_badver', createdAt: 1_700_000_000_000 })}\n`,
      'utf8',
    )
    await writeFile(
      join(fixture.sessionsDir, 'sess_badtime.jsonl'),
      `${JSON.stringify({ version: SESSION_FORMAT_VERSION, id: 'sess_badtime', createdAt: 'not-a-number' })}\n`,
      'utf8',
    )
    // Unreadable file (chmod 0o000 -> open() catch & handle === undefined)
    const unreadablePath = join(fixture.sessionsDir, 'unreadable.jsonl')
    await writeFile(unreadablePath, '{}\n', 'utf8')
    await chmod(unreadablePath, 0o000)
    cleanups.push(async () => {
      try { await chmod(unreadablePath, 0o600) } catch { /* removed */ }
    })

    // Orphaned query fails closed because unreadable logs exist
    expect(await service.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'unavailable' })
    // Conflicting/malformed header session ID fails closed
    expect(await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_badver') })).toEqual({
      status: 'unavailable',
    })
    // Rich header session is parsed (hidden by policy because parentSession/non-assist, returning ok or unavailable cleanly)
    const richRes = await service.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess_rich') })
    expect(richRes.status).toBe('unavailable')

    await chmod(unreadablePath, 0o600)

    // ENOTDIR when `sessions` path is a regular file (`scanExistingSessionLogsReadOnly` non-ENOENT error)
    const enotdirDir = await makeTempDir('assist-enotdir-')
    const enotdirHome = join(enotdirDir, 'dsh-home')
    await mkdir(enotdirHome, { recursive: true })
    await writeFile(join(enotdirHome, 'sessions'), 'not a directory', 'utf8')
    const svcEnotdir = makeService({
      appDataDir: join(enotdirDir, 'app-data'),
      dshHome: enotdirHome,
      sealedNodePath: fixture.sealedNodePath,
    })
    expect(await svcEnotdir.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'unavailable' })
  })
})

describe('runRecoveryHelperProcess non-audit40 edge paths (inert in-memory child handles)', () => {
  it('handles pre-aborted signal, synchronous spawn throw, null stdout, spawn event, string chunks, overflow, already-exited terminate, and hardJoinTimer with exitCode set', async () => {
    const baseDir = await makeTempDir('assist-rhp-')
    const sealed = deriveSealedAppBundlePaths(join(baseDir, 'Octopus.app/Contents/Resources/resources/node'))!

    // 1. Pre-aborted signal resolves immediately without invoking spawnProcess
    const preAborted = new AbortController()
    preAborted.abort()
    let spawnCalled = false
    const r1 = await runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 500, preAborted.signal, () => {
      spawnCalled = true
      throw new Error('must not be called')
    })
    expect(spawnCalled).toBe(false)
    expect(r1).toEqual({ exitCode: -1, stdout: '', exited: true, overflow: false })

    // 2. Synchronous throw from spawnProcess
    const r2 = await runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 500, undefined, () => {
      throw new Error('simulated ENOENT sync throw')
    })
    expect(r2).toEqual({ exitCode: -1, stdout: '', exited: true, overflow: false })

    // 3. child.stdout === null completes cleanly on exit
    const r3 = await runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 500, undefined, () => {
      const child = createFakeRecoveryChild({ pid: 2_000_005_001, stdout: null })
      queueMicrotask(() => { child.ee.emit('exit', 0) })
      return child.handle
    })
    expect(r3).toEqual({ exitCode: 0, stdout: '', exited: true, overflow: false })

    // 4. child.once('spawn'), string stdout chunk, >32KiB overflow, then post-spawn error triggers terminateAndAwaitExit
    const r4 = await runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 500, undefined, () => {
      const child = createFakeRecoveryChild({
        pid: undefined,
        stderr: new PassThrough(),
        onKill: () => {
          queueMicrotask(() => {
            child.stdout!.end()
            child.ee.emit('exit', 1)
          })
          return true
        },
      })
      queueMicrotask(() => {
        child.ee.emit('spawn')
        child.stdout!.emit('data', 'small-string-chunk')
        child.stdout!.emit('data', 'x'.repeat(33 * 1024))
        child.stdout!.emit('data', 'ignored-after-overflow')
        child.ee.emit('error', new Error('simulated post-spawn stream error'))
      })
      return child.handle
    })
    expect(r4.exited).toBe(true)
    expect(r4.overflow).toBe(true)
    expect(r4.stdout).toBe('small-string-chunk')

    // 5. terminateAndAwaitExit when child.signalCode !== null (exitCode === null) & stdout already closed
    const ac5 = new AbortController()
    let r5StdoutEnded!: () => void
    const r5Ended = new Promise<void>((r) => { r5StdoutEnded = r })
    const r5Promise = runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 5_000, ac5.signal, () => {
      const child = createFakeRecoveryChild({
        pid: 2_000_005_002,
        exitCode: null,
        signalCode: 'SIGKILL',
      })
      child.stdout!.once('end', () => { r5StdoutEnded() })
      queueMicrotask(() => { child.stdout!.end() })
      return child.handle
    })
    await r5Ended
    ac5.abort()
    const r5 = await r5Promise
    expect(r5).toEqual({ exitCode: -1, stdout: '', exited: true, overflow: true })

    // 5b. terminateAndAwaitExit when child.exitCode !== null & stdout still open (destroys stdout)
    const ac5b = new AbortController()
    let stdoutDestroyed = false
    const r5bPromise = runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 5_000, ac5b.signal, () => {
      const stdout = new PassThrough()
      const origDestroy = stdout.destroy.bind(stdout)
      stdout.destroy = (...args) => {
        stdoutDestroyed = true
        return origDestroy(...args)
      }
      return createFakeRecoveryChild({ pid: 2_000_005_004, exitCode: 0, stdout }).handle
    })
    ac5b.abort()
    const r5b = await r5bPromise
    expect(stdoutDestroyed).toBe(true)
    expect(r5b).toEqual({ exitCode: -1, stdout: '', exited: true, overflow: true })

    // 6. hardJoinTimer firing after child.exitCode transitions to non-null, plus repeated post-spawn error (persistent child.on('error'))
    vi.useFakeTimers()
    let mutableExitCode: number | null = null
    let r6ErrorEmitter: EventEmitter | undefined
    const r6Promise = runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 50, undefined, () => {
      const child = createFakeRecoveryChild({
        pid: 2_000_005_003,
        getExitCode: () => mutableExitCode,
        onKill: (sig) => {
          if (sig === 'SIGKILL') {
            mutableExitCode = 137
          }
          return true
        },
      })
      r6ErrorEmitter = child.ee
      return child.handle
    })
    // Trigger timeout (50ms) then repeated post-spawn errors while terminateStarted is already true (must not throw unhandled)
    await vi.advanceTimersByTimeAsync(60)
    r6ErrorEmitter!.emit('error', new Error('duplicate post-terminate error 1'))
    r6ErrorEmitter!.emit('error', new Error('duplicate post-terminate error 2'))
    await vi.advanceTimersByTimeAsync(1_800)
    const r6 = await r6Promise
    expect(r6).toEqual({ exitCode: -1, stdout: '', exited: true, overflow: true })

    // 7. stdout ends BEFORE child exits (`if (!exited) return`), plus retryKill no-op once exitCode becomes non-null
    let r7ExitCode: number | null = null
    const r7Kills: string[] = []
    const ac7 = new AbortController()
    const r7Promise = runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 5_000, ac7.signal, () => {
      const child = createFakeRecoveryChild({
        pid: 2_000_005_005,
        getExitCode: () => r7ExitCode,
        onKill: (sig) => {
          r7Kills.push(String(sig ?? 'SIGTERM'))
          return true
        },
      })
      queueMicrotask(() => {
        // stdout closes BEFORE exit -> hits checkComplete() `if (!exited || !stdoutClosed) return`
        child.stdout!.end()
      })
      return child.handle
    })
    await vi.advanceTimersByTimeAsync(10)
    ac7.abort()
    await vi.advanceTimersByTimeAsync(1_600)
    const r7 = await r7Promise
    expect(r7.exited).toBe(false)
    expect(r7Kills).toEqual(['SIGTERM', 'SIGKILL'])
    r7ExitCode = 0
    r7.retryKill?.()
    expect(r7Kills).toEqual(['SIGTERM', 'SIGKILL'])

    // 8. killGraceTimer skips SIGKILL when child.exitCode transitions to non-null before 250ms
    let r8ExitCode: number | null = null
    const r8Kills: string[] = []
    const ac8 = new AbortController()
    const r8Promise = runRecoveryHelperProcess(sealed, ['--recovery-check'], [], 5_000, ac8.signal, () => {
      const child = createFakeRecoveryChild({
        pid: 2_000_005_006,
        getExitCode: () => r8ExitCode,
        onKill: (sig) => {
          r8Kills.push(String(sig ?? 'SIGTERM'))
          r8ExitCode = 0
          return true
        },
      })
      return child.handle
    })
    ac8.abort()
    await vi.advanceTimersByTimeAsync(1_600)
    const r8 = await r8Promise
    expect(r8.exited).toBe(true)
    expect(r8Kills).toEqual(['SIGTERM'])
  })
})

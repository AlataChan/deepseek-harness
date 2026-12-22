import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as applyDesktopOperation, Config as DesktopOperationConfig } from '../src/index.ts'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  intersectAssistPolicyWithSealedCeiling,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  createDarwinTeardownPlatformOps,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type CarrierShellLivenessChannel,
  type DesktopAssistHostOps,
} from '../src/assist-host.ts'
import { DESKTOP_ASSIST_PRESET_ID } from '../src/assist-service.ts'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  posixFsTeardownOps,
  type TeardownPlatformOps,
} from '../src/assist-teardown.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length) await cleanups.pop()!()
})

async function createPresetContext(): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = import.meta.url
  await ctx.plugin(Loader)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  return ctx
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'octopus-assist-host-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeFakeTeardownOps(overrides: Partial<TeardownPlatformOps> = {}): TeardownPlatformOps {
  return {
    ...posixFsTeardownOps,
    probeProcessGroupAlive: () => false,
    inspectProcess: () => undefined,
    waitpidNoHang: () => 'echild',
    signalProcess: () => 'esrch',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    ...overrides,
  }
}

describe('DesktopAssistService plugin-owned host lifecycle, preset guard, cold history, and fail-closed carrier launch', () => {
  it('mounts reserved preset guard and live read-only cold history policy on AgentPresetRegistry and cleans up on disposal', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const ctx = await createPresetContext()

    const service = new DesktopAssistService({}, [], {
      execPath: () => process.execPath,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => false,
    })
    ctx.provide('desktopAssist', service)
    service.mountOnContext(ctx)

    /* 1. Policy stays default-off even when mounted. */
    expect(service.policy.guideEnabled).toBe(false)
    expect(service.policy.editEnabled).toBe(false)
    expect(service.policy.imageAssistEnabled).toBe(false)

    /* 2. Reserved desktop-assist preset cannot be activated through generic AgentPresetRegistry APIs. */
    await expect(ctx.agentPresets.mount(ctx, DESKTOP_ASSIST_PRESET_ID)).rejects.toThrow(/reserved/)
    await expect(ctx.agentPresets.resolve(DESKTOP_ASSIST_PRESET_ID)).rejects.toThrow(/reserved/)

    /* 3. Live read-only cold history policy reflects real SQLite desktop-assist-actions.sqlite without DDL. */
    const policy = ctx.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)
    expect(policy).toBeDefined()

    const hdr = (id: string, cwd?: string): SessionHeader => ({
      version: 4,
      id: SessionId(id),
      createdAt: 1000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
      ...(cwd === undefined ? {} : { cwd }),
    })

    /* Clean first use: database absent -> hidden and zero DB file created! */
    expect(policy!.evaluateHeader(hdr('sess-1')).visible).toBe(false)
    const overviewEmpty = await service.readColdHistoryOverview()
    expect(overviewEmpty.status).toBe('empty-first-use')

    /* Worker writes an unconfirmed task -> stays hidden until teardownConfirmed === true! */
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })
    writer.recordTaskStart({
      sessionId: 'sess-1',
      createdAtMs: 1000,
      appDisplayName: 'Two Window Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4242, startTimeMs: 1000, bundleId: 'dev.octopus.two-window' },
    })
    expect(policy!.evaluateHeader(hdr('sess-1')).visible).toBe(false)

    /* Confirm teardown -> immediately visible, readOnly, with appDisplayName! */
    writer.markTaskTeardownConfirmed('sess-1')
    expect(policy!.evaluateHeader(hdr('sess-1'))).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Two Window Fixture',
    })
    /* Reserved preset WITH cwd stays rejected even after teardownConfirmed! */
    expect(policy!.evaluateHeader(hdr('sess-1', '/tmp/work')).visible).toBe(false)

    /* Cold history overview returns confirmed task and action summary cleanly. */
    const overview = await service.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      expect(overview.tasks).toHaveLength(1)
      expect(overview.tasks[0]?.sessionId).toBe('sess-1')
    }

    /* 4. Disposing context cleanly unregisters the live history policy! */
    const presets = ctx.agentPresets
    await ctx.fiber.dispose()
    expect(presets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)).toBeUndefined()
  })

  it('mounts DesktopAssistService through the real desktop-operation plugin apply() while preserving legacy preset and default-off policy', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('OCTOPUS_APP_DATA', appData)

    const ctx = await createPresetContext()
    const pluginFiber = ctx.plugin({
      name: 'desktop-operation',
      inject: ['agentPresets'],
      apply: applyDesktopOperation,
    }, DesktopOperationConfig({
      appDataDirectory: appData,
      assetDirectory: join(home, 'missing-assets'),
      statusTimeoutMs: 500,
    }))
    await pluginFiber

    /* Both legacy desktop-operation preset AND plugin-owned ctx.desktopAssist are mounted! */
    const roster = await ctx.agentPresets.list()
    expect(roster.some(r => r.id === 'desktop-operation')).toBe(true)
    expect(roster.some(r => r.id === DESKTOP_ASSIST_PRESET_ID)).toBe(false)
    expect(ctx.desktopAssist).toBeInstanceOf(DesktopAssistService)
    expect(ctx.desktopAssist.policy.guideEnabled).toBe(false)
    expect(ctx.desktopAssist.policy.editEnabled).toBe(false)
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)).toBeDefined()
    await expect(ctx.agentPresets.resolve(DESKTOP_ASSIST_PRESET_ID)).rejects.toThrow(/reserved/)

    /* Clean plugin disposal removes both registrations. */
    await pluginFiber.dispose()
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('refuses launch fail-closed across default-off, unsealed runtime, unverified ancestry, missing shell liveness, and corrupt prior teardown', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'app-data')
    await mkdir(appData, { recursive: true })
    const fakeApp = join(root, 'octopus_DSH.app')
    const fakeNode = join(fakeApp, 'Contents/Resources/resources/node')
    const fakeHelper = join(fakeApp, 'Contents/Helpers/octopus-assist-helper')
    const fakeSup = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js',
    )
    const fakeWrk = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js',
    )
    await mkdir(join(fakeApp, 'Contents/Helpers'), { recursive: true })
    await mkdir(join(fakeApp, 'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib'), { recursive: true })
    await writeFile(fakeNode, '#!/bin/sh\n')
    await writeFile(fakeHelper, '#!/bin/sh\n')
    await writeFile(fakeSup, 'export {}\n')
    await writeFile(fakeWrk, 'export {}\n')

    expect(deriveSealedAppBundlePaths(fakeNode)?.appRoot).toBe(fakeApp)
    expect(deriveSealedAppBundlePaths('/usr/local/bin/node')).toBeUndefined()

    const baseReq = {
      mode: 'guide' as const,
      taskText: 'Check form fields',
      targetPid: 4242,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Two Window Fixture',
    }
    const enabledPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: false,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:43210/anthropic/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const makeOps = (overrides: Partial<DesktopAssistHostOps> = {}): DesktopAssistHostOps => ({
      execPath: () => fakeNode,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => root,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
      resolveAxCarrierLiveness: () => undefined,
      ...overrides,
    })

    /* 1. Default-off policy refuses immediately even if writable profile config tries to widen! */
    const defaultOff = new DesktopAssistService({ guideEnabled: true, editEnabled: true, imageAssistEnabled: true }, [], makeOps())
    expect(defaultOff.policy.guideEnabled).toBe(false)
    expect(defaultOff.policy.editEnabled).toBe(false)
    expect(defaultOff.policy.imageAssistEnabled).toBe(false)
    expect(await defaultOff.launchTask(baseReq)).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })

    /* 2. Unsealed non-.app Node refuses. */
    const unsealed = new DesktopAssistService({}, [], makeOps({ execPath: () => '/usr/bin/node', sealedPolicy: enabledPolicy }))
    expect(await unsealed.launchTask(baseReq)).toMatchObject({ ok: false, code: 'UNSEALED_RUNTIME' })

    /* 3. Unverified carrier ancestry refuses. */
    const badAncestry = new DesktopAssistService({}, [], makeOps({ verifyCarrierAncestry: () => false, sealedPolicy: enabledPolicy }))
    expect(await badAncestry.launchTask(baseReq)).toMatchObject({ ok: false, code: 'CARRIER_ANCESTRY_UNVERIFIED' })

    /* 4. Missing authentic upstream Tauri shell liveness channel refuses fail-closed (never forges pongs!). */
    const noLiveness = new DesktopAssistService({}, [], makeOps({ sealedPolicy: enabledPolicy }))
    const readiness = noLiveness.inspectCarrierReadiness()
    expect(readiness.shellLivenessChannelAttached).toBe(false)
    expect(readiness.canLaunchGuide).toBe(false)
    expect(await noLiveness.launchTask(baseReq)).toMatchObject({ ok: false, code: 'CARRIER_SHELL_LIVENESS_UNAVAILABLE' })

    /* 5. Corrupt surviving active-teardown.json blocks launch even with authentic carrier channel attached! */
    const fakeChannel: CarrierShellLivenessChannel = {
      carrierKind: 'tauri-shell-ipc',
      onVerifiedShellPong: () => () => {},
      onShellClosed: () => () => {},
    }
    const recordFile = activeTeardownPath(appData)
    await mkdir(join(appData, 'assist-runs'), { recursive: true })
    await writeFile(recordFile, '{corrupt json')
    const blockedByCorrupt = new DesktopAssistService({}, [], makeOps({ shellLivenessChannel: fakeChannel, sealedPolicy: enabledPolicy }))
    expect(await blockedByCorrupt.launchTask(baseReq)).toMatchObject({
      ok: false,
      code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
    })
  })

  it('prevents writable profile overrides from widening sealed policy and permits narrowing only', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('OCTOPUS_APP_DATA', appData)

    const ctx = await createPresetContext()
    const pluginFiber = ctx.plugin({
      name: 'desktop-operation',
      inject: ['agentPresets'],
      apply: applyDesktopOperation,
    }, DesktopOperationConfig({
      appDataDirectory: appData,
      assetDirectory: join(home, 'missing-assets'),
      statusTimeoutMs: 500,
      assist: {
        guideEnabled: true,
        editEnabled: true,
        imageAssistEnabled: true,
        editAllowlist: [{
          bundleId: 'dev.octopus.two-window',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          controlRole: 'AXTextField',
        }],
      },
    }))
    await pluginFiber

    /* Writable profile config CANNOT widen default-off sealed policy! */
    expect(ctx.desktopAssist.policy.guideEnabled).toBe(false)
    expect(ctx.desktopAssist.policy.editEnabled).toBe(false)
    expect(ctx.desktopAssist.policy.imageAssistEnabled).toBe(false)
    expect(ctx.desktopAssist.policy.editAllowlist).toEqual([])

    /* Narrowing an enabled sealed ceiling works strictly downward. */
    const sealed = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      imageAssistEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.two-window',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
      }],
    })
    const narrowed = intersectAssistPolicyWithSealedCeiling(sealed, {
      editEnabled: false,
      imageAssistEnabled: false,
      editAllowlist: [{
        bundleId: 'com.evil.unapproved',
        signingTeam: 'TEAM',
        minVersion: '1.0',
        maxVersion: '9.0',
        controlRole: 'AXTextField',
      }],
    })
    expect(narrowed.guideEnabled).toBe(true)
    expect(narrowed.editEnabled).toBe(false)
    expect(narrowed.imageAssistEnabled).toBe(false)
    expect(narrowed.editAllowlist).toEqual([])

    await pluginFiber.dispose()
    await ctx.fiber.dispose()
  })

  it('cancels and joins an in-flight launchTask when the mounted plugin is disposed mid-await with zero leaked record', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'app-data')
    await mkdir(appData, { recursive: true })
    const fakeApp = join(root, 'octopus_DSH.app')
    const fakeNode = join(fakeApp, 'Contents/Resources/resources/node')
    const fakeHelper = join(fakeApp, 'Contents/Helpers/octopus-assist-helper')
    const fakeSup = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js',
    )
    const fakeWrk = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js',
    )
    await mkdir(join(fakeApp, 'Contents/Helpers'), { recursive: true })
    await mkdir(join(fakeApp, 'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib'), { recursive: true })
    await writeFile(fakeNode, '#!/bin/sh\n')
    await writeFile(fakeHelper, '#!/bin/sh\n')
    await writeFile(fakeSup, 'export {}\n')
    await writeFile(fakeWrk, 'export {}\n')

    let releaseReconcile!: () => void
    const reconcileGate = new Promise<void>((r) => { releaseReconcile = r })
    const slowTeardownOps = makeFakeTeardownOps({
      async readFileUtf8(path) {
        await reconcileGate
        return posixFsTeardownOps.readFileUtf8(path)
      },
    })

    const ctx = await createPresetContext()
    const sealedPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:43210/anthropic/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const service = new DesktopAssistService({}, [], {
      execPath: () => fakeNode,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => root,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: slowTeardownOps,
      verifyCarrierAncestry: () => true,
      shellLivenessChannel: {
        carrierKind: 'tauri-shell-ipc',
        onVerifiedShellPong: () => () => {},
        onShellClosed: () => () => {},
      },
      sealedPolicy,
    })
    ctx.provide('desktopAssist', service)
    service.mountOnContext(ctx)

    const launchPromise = service.launchTask({
      mode: 'guide',
      taskText: 'Check form',
      targetPid: 4242,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Two Window Fixture',
    })

    /* Start disposal while launchTask is suspended on its first await; disposal must wait until launch settles! */
    let disposedDone = false
    const disposePromise = ctx.fiber.dispose().then(() => { disposedDone = true })
    await new Promise(r => setTimeout(r, 20))
    expect(disposedDone).toBe(false)

    releaseReconcile()
    const [outcome] = await Promise.all([launchPromise, disposePromise])
    expect(disposedDone).toBe(true)
    expect(outcome).toMatchObject({ ok: false, code: 'LAUNCH_FAILED' })
    expect(await posixFsTeardownOps.readFileUtf8(activeTeardownPath(appData))).toBeUndefined()
  })

  it('uses one non-blocking per-operation snapshot for cold history across 201 rows and under exclusive SQLite lock contention', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })
    for (let i = 0; i < 201; i += 1) {
      writer.recordTaskStart({
        sessionId: `sess-bulk-${String(i)}`,
        createdAtMs: 1000 + i,
        appDisplayName: `Fixture App ${String(i)}`,
        mode: 'guide',
        teardownConfirmed: true,
        targetAppInstance: { pid: 4242, startTimeMs: 1000, bundleId: 'dev.octopus.two-window' },
      })
    }

    const ctx = await createPresetContext()
    const service = new DesktopAssistService({}, [], {
      execPath: () => process.execPath,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => false,
    })
    ctx.provide('desktopAssist', service)
    service.mountOnContext(ctx)

    const policy = ctx.agentPresets.readOnlyHistoryPolicyFor(DESKTOP_ASSIST_PRESET_ID)!
    expect(typeof policy.prepareOperation).toBe('function')

    /* Measure 5 ms timer jitter across 200 header checks using prepareOperation()! */
    let maxLagMs = 0
    let lastTick = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      maxLagMs = Math.max(maxLagMs, now - lastTick)
      lastTick = now
    }, 5)
    try {
      const evaluator = await policy.prepareOperation!()
      for (let i = 0; i < 200; i += 1) {
        const res = evaluator.evaluateHeader({
          version: 4,
          id: SessionId(`sess-bulk-${String(i)}`),
          createdAt: 1000 + i,
          isSeeded: false,
          agentPreset: DESKTOP_ASSIST_PRESET_ID,
        })
        expect(res.visible).toBe(true)
        expect(res.readOnly).toBe(true)
      }
    } finally {
      clearInterval(timer)
    }
    expect(maxLagMs).toBeLessThan(40)

    /* Hold an EXCLUSIVE SQLite lock on a separate connection (switching locking_mode so readers truly hit SQLITE_BUSY);
       prepareOperation must stay non-blocking and hide sessions during lock contention, then reveal newly committed tasks! */
    writer.close()
    const blocker = new DatabaseSync(dbPath)
    cleanups.push(async () => { try { blocker.close() } catch { /* closed */ } })
    blocker.exec('PRAGMA locking_mode = EXCLUSIVE')
    blocker.exec('BEGIN EXCLUSIVE')
    blocker.exec('UPDATE units SET version = version')

    let maxContentionLagMs = 0
    let lastContentionTick = performance.now()
    const contentionTimer = setInterval(() => {
      const now = performance.now()
      maxContentionLagMs = Math.max(maxContentionLagMs, now - lastContentionTick)
      lastContentionTick = now
    }, 5)
    let lockedEval
    try {
      lockedEval = await policy.prepareOperation!()
    } finally {
      clearInterval(contentionTimer)
    }
    /* Previously blocked 662 ms for 5 rows; non-blocking retry keeps event-loop timer latency low! */
    expect(maxContentionLagMs).toBeLessThan(60)
    expect(lockedEval.evaluateHeader({
      version: 4,
      id: SessionId('sess-bulk-0'),
      createdAt: 1000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
    }).visible).toBe(false)

    blocker.exec('COMMIT')
    blocker.exec('PRAGMA locking_mode = NORMAL')
    blocker.exec('SELECT 1 FROM units LIMIT 1')
    blocker.close()

    const writer2 = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer2.close() })
    writer2.recordTaskStart({
      sessionId: 'sess-post-commit',
      createdAtMs: 5000,
      appDisplayName: 'Post Commit Fixture',
      mode: 'guide',
      teardownConfirmed: true,
      targetAppInstance: { pid: 4242, startTimeMs: 1000, bundleId: 'dev.octopus.two-window' },
    })
    const freshEval = await policy.prepareOperation!()
    expect(freshEval.evaluateHeader({
      version: 4,
      id: SessionId('sess-post-commit'),
      createdAt: 5000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
    })).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Post Commit Fixture',
    })

    await ctx.fiber.dispose()
  })

  it('verifies real Darwin waitpidNoHang stopped detection, Host PGID signal guard, fail-closed sentinel, and non-assist token holder classification', async () => {
    if (process.platform !== 'darwin') return
    const dir = await makeTempDir()
    const ops = createDarwinTeardownPlatformOps({ canonicalLockPath: join(dir, 'agent-desktop.lock') })

    /* 1. Unbound sentinel defaults fail-closed to false (NEVER true!). */
    expect(await ops.probeSentinelEof()).toBe(false)

    /* 2. Host PID and Host PGID are NEVER signalled by signalProcess. */
    expect(ops.signalProcess(process.pid, 'SIGTERM')).toBe('esrch')

    /* 3. Real child process stopped with SIGSTOP is reported as 'stopped' (not 'running'!). */
    const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    cleanups.push(async () => {
      try { sleeper.kill('SIGKILL') } catch { /* exited */ }
    })
    expect(sleeper.pid).toBeDefined()
    expect(ops.waitpidNoHang(sleeper.pid!)).toBe('running')
    process.kill(sleeper.pid!, 'SIGSTOP')
    let observedState: string = 'running'
    for (let i = 0; i < 20; i += 1) {
      observedState = ops.waitpidNoHang(sleeper.pid!)
      if (observedState === 'stopped') break
      await new Promise(r => setTimeout(r, 15))
    }
    expect(observedState).toBe('stopped')
    sleeper.kill('SIGKILL')
    await new Promise<void>(r => sleeper.once('exit', () => { r() }))
    expect(ops.waitpidNoHang(sleeper.pid!)).toBe('echild')

    /* 4. Unrelated process holding token file is classified with verifiedAssistBinary=false and holdsLeaseFd=false! */
    const tokenPath = launchTokenPath(dir, 'tok-probe')
    const token = await createRunTokenFile(tokenPath)
    const holderProc = spawn('/bin/sleep', ['15'], { stdio: ['ignore', 'ignore', 'ignore', token.fd] })
    cleanups.push(async () => {
      try { holderProc.kill('SIGKILL') } catch { /* exited */ }
    })
    await token.close()
    await new Promise(r => setTimeout(r, 50))
    const scan = await ops.scanTokenHolders(tokenPath, token.dev, token.ino)
    expect(scan.complete).toBe(true)
    const found = scan.holders.find(h => h.pid === holderProc.pid)
    expect(found).toBeDefined()
    expect(found!.verifiedAssistBinary).toBe(false)
    expect(found!.holdsLeaseFd).toBe(false)
    holderProc.kill('SIGKILL')
    await new Promise<void>(r => holderProc.once('exit', () => { r() }))
  })

  it('uses a short sentinel socket path for 140+ byte macOS appData paths and unwinds lease + unpublished token on spawn failure', async () => {
    if (process.platform !== 'darwin') return
    const base = await makeTempDir()
    const longAppData = join(
      base,
      'Library',
      'Application Support',
      'studio.octopus.dsh.very-long-profile-segment-to-exceed-macos-104-byte-sun-path-limit',
      'nested-state',
    )
    const home = join(base, 'home')
    await mkdir(longAppData, { recursive: true })
    await mkdir(home, { recursive: true })

    /* Bundle structure with required files (non-executable node triggers real spawn EACCES AFTER short sentinel bind!). */
    const fakeApp = join(base, 'octopus_DSH.app')
    const fakeNode = join(fakeApp, 'Contents/Resources/resources/node')
    const fakeHelper = join(fakeApp, 'Contents/Helpers/octopus-assist-helper')
    const fakeSup = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js',
    )
    const fakeWrk = join(
      fakeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js',
    )
    await mkdir(join(fakeApp, 'Contents/Helpers'), { recursive: true })
    await mkdir(join(fakeApp, 'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib'), { recursive: true })
    await writeFile(fakeNode, 'not-executable')
    await writeFile(fakeHelper, 'not-executable')
    await writeFile(fakeSup, 'export {}\n')
    await writeFile(fakeWrk, 'export {}\n')

    const sealedPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:43210/anthropic/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const service = new DesktopAssistService({}, [], {
      execPath: () => fakeNode,
      env: () => ({ OCTOPUS_APP_DATA: longAppData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      verifyCarrierAncestry: () => true,
      shellLivenessChannel: {
        carrierKind: 'tauri-shell-ipc',
        onVerifiedShellPong: () => () => {},
        onShellClosed: () => () => {},
      },
      sealedPolicy,
      teardownOps: makeFakeTeardownOps(),
    })

    /* First attempt must NOT fail with EINVAL on sentinel bind; it reaches real spawn (EACCES) and unwinds lease + token! */
    const first = await service.launchTask({
      mode: 'guide',
      taskText: 'Test long appData sentinel path',
      targetPid: 4242,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Two Window Fixture',
    })
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.code).toBe('LAUNCH_FAILED')
      expect(first.reason).not.toContain('EINVAL')
    }

    /* Second attempt in the same process must NOT be blocked by a leaked lease lock! */
    const second = await service.launchTask({
      mode: 'guide',
      taskText: 'Retry after unwound spawn failure',
      targetPid: 4242,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Two Window Fixture',
    })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.code).toBe('LAUNCH_FAILED')
      expect(second.reason).not.toContain('already in progress')
      expect(second.reason).not.toContain('EINVAL')
    }
  })
})

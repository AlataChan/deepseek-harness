import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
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
  createDarwinAxCarrierLivenessChannel,
  createDarwinTeardownPlatformOps,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  parseLsofDescriptorOutput,
  runRecoveryHelperProcess,
  type CarrierShellLivenessChannel,
  type DesktopAssistHostOps,
  type LivenessProbeChildHandle,
  type RecoveryHelperChildHandle,
} from '../src/assist-host.ts'
import {
  canonicalizeDocumentScopeIdentity,
  DESKTOP_ASSIST_PRESET_ID,
  loadAssistManagedCredential,
} from '../src/assist-service.ts'
import { createSocketHelperBridge } from '../src/assist-worker.ts'
import { MonotonicChannelSequencer } from '../src/assist-protocol.ts'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  listPendingTeardownConfirmations,
  parseActiveTeardownRecord,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  publishPendingTeardownConfirmation,
  reconcileReplacementTeardown,
  type ProcessIdentityProbe,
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
      allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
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

    /* 6. Empty, omitted, bare-basename, and window-title document scopes MUST fail closed! */
    const cleanScopeSvc = new DesktopAssistService({}, [], makeOps({ shellLivenessChannel: fakeChannel, sealedPolicy: enabledPolicy }))
    const { allowedDocuments: _omittedAllowedDocuments, ...baseReqWithoutDocs } = baseReq
    for (const badDocs of [undefined, [], ['fixtureA'], ['报名表草稿'], ['relative/doc.txt']]) {
      expect(await cleanScopeSvc.launchTask(
        badDocs === undefined ? baseReqWithoutDocs : { ...baseReqWithoutDocs, allowedDocuments: badDocs },
      )).toMatchObject({
        ok: false,
        code: 'INVALID_DOCUMENT_SCOPE',
      })
    }
    expect(canonicalizeDocumentScopeIdentity('file:///different/fixtureA'))
      .not.toBe(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA'))
    expect(canonicalizeDocumentScopeIdentity('fixtureA')).toBeUndefined()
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
      allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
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
      allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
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
      allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
    })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.code).toBe('LAUNCH_FAILED')
      expect(second.reason).not.toContain('already in progress')
      expect(second.reason).not.toContain('EINVAL')
    }
  })

  it('bounds async lsof scans without blocking the event loop and fails closed on timeout, error, truncation, or fatal stderr', async () => {
    const dir = await makeTempDir()
    const tokenPath = launchTokenPath(dir, 'tok-bounded')
    const token = await createRunTokenFile(tokenPath)
    await token.close()

    /* 1. Slow async scan must not block timers, and timeout must return complete: false. */
    const calls: string[][] = []
    let timerFired = false
    const slowOps = createDarwinTeardownPlatformOps({
      lsofTimeoutMs: 80,
      runLsof: async (args) => {
        calls.push([...args])
        await new Promise(r => setTimeout(r, 40))
        return { ok: false, timedOut: true, truncated: false, status: null, stdout: '', stderr: '' }
      },
    })
    const t = setTimeout(() => { timerFired = true }, 10)
    const timedOutRes = await slowOps.scanTokenHolders(tokenPath, token.dev, token.ino)
    clearTimeout(t)
    expect(timerFired).toBe(true)
    expect(timedOutRes).toEqual({ complete: false, holders: [] })
    expect(calls[0]).toEqual(['-n', '-P', '-l', '-F', 'pDni', '--', tokenPath])

    /* 2. Truncated output, fatal stderr, and non-1 error exit codes fail closed (never prove zero holders). */
    for (const badResult of [
      { ok: true, timedOut: false, truncated: true, status: 0, stdout: '', stderr: '' },
      { ok: true, timedOut: false, truncated: false, status: 1, stdout: '', stderr: 'lsof: WARNING: ignored\nlsof: status error on token' },
      { ok: true, timedOut: false, truncated: false, status: 2, stdout: '', stderr: '' },
      { ok: false, timedOut: false, truncated: false, status: null, stdout: '', stderr: 'ENOENT' },
    ]) {
      const badOps = createDarwinTeardownPlatformOps({
        runLsof: async () => badResult,
      })
      expect(await badOps.scanTokenHolders(tokenPath, token.dev, token.ino)).toEqual({
        complete: false,
        holders: [],
      })
    }

    /* 3. Unlinked token fallback uses -n -P -l -F pDni -u <uid>, requires BOTH dev AND inode, and fails closed on non-zero exit. */
    const unlinkedCalls: string[][] = []
    const unlinkedOps = createDarwinTeardownPlatformOps({
      runLsof: async (args) => {
        unlinkedCalls.push([...args])
        return { ok: true, timedOut: false, truncated: false, status: 1, stdout: 'p123\nD0x1\ni999\n', stderr: '' }
      },
    })
    expect(await unlinkedOps.scanTokenHolders(join(dir, 'missing.token'), '1', '999')).toEqual({
      complete: false,
      holders: [],
    })
    expect(unlinkedCalls[0]?.slice(0, 6)).toEqual(['-n', '-P', '-l', '-F', 'pDni', '-u'])

    /* 4. Same inode on a DIFFERENT device MUST NOT match as a token holder! */
    const diffDevOps = createDarwinTeardownPlatformOps({
      runLsof: async () => ({
        ok: true,
        timedOut: false,
        truncated: false,
        status: 0,
        stdout: 'p7777\nf4\nD0x2\ni999\n',
        stderr: '',
      }),
      inspectProcess: () => { throw new Error('must not inspect different-device inode collision') },
    })
    expect(await diffDevOps.scanTokenHolders(join(dir, 'missing.token'), '1', '999')).toEqual({
      complete: true,
      holders: [],
    })

    /* 5. Exact (dev, ino) match whose ps inspection returns undefined MUST fail closed (complete: false) and preserve record + token! */
    const appData = join(dir, 'app-data')
    const recPath = activeTeardownPath(appData)
    const tokFile = launchTokenPath(appData, 'run-unresolved-ps')
    const createdTok = await createRunTokenFile(tokFile)
    await createdTok.close()
    await publishActiveTeardownRecord(recPath, {
      schemaVersion: 1,
      runId: 'run-unresolved-ps',
      phase: 'supervisor-spawned',
      createdAtMs: 1000,
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      legacyLockPaths: [],
      tokenPath: tokFile,
      tokenDev: createdTok.dev,
      tokenInode: createdTok.ino,
      supervisorPid: 40001,
      supervisorPgid: 40001,
      supervisorStartTime: 'Mon Jan  1 00:00:00 2026',
      supervisorPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
    }, posixFsTeardownOps)
    const unresolvedPsOps = createDarwinTeardownPlatformOps({
      runLsof: async () => ({
        ok: true,
        timedOut: false,
        truncated: false,
        status: 0,
        stdout: `p40001\nf4\nD${createdTok.dev}\ni${createdTok.ino}\n`,
        stderr: '',
      }),
      inspectProcess: () => undefined,
    })
    const unresolvedScan = await unresolvedPsOps.scanTokenHolders(tokFile, createdTok.dev, createdTok.ino)
    expect(unresolvedScan).toEqual({ complete: false, holders: [] })

    const signalsSentInTest: number[] = []
    const injectedReconcileOps: TeardownPlatformOps = {
      ...unresolvedPsOps,
      probeProcessGroupAlive: () => false,
      signalProcess: (target) => { signalsSentInTest.push(target); return 'esrch' },
      probeFlockFree: async () => true,
      nowMs: (() => { let tNow = 0; return () => (tNow += 40) })(),
      sleep: async () => {},
    }
    const recRes = await reconcileReplacementTeardown(recPath, 100, injectedReconcileOps)
    expect(recRes.confirmed).toBe(false)
    expect(signalsSentInTest).toEqual([])
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()
    expect(await posixFsTeardownOps.statPath(tokFile)).toBeDefined()

    /* 6. Per-PID lsof returning status 2 + fatal stderr with partial stdout MUST return complete: false! */
    let lsofCallCount = 0
    const partialPerPidOps = createDarwinTeardownPlatformOps({
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      runLsof: async () => {
        lsofCallCount += 1
        if (lsofCallCount === 1) {
          return {
            ok: true,
            timedOut: false,
            truncated: false,
            status: 0,
            stdout: `p${String(process.pid)}\nf4\nD${createdTok.dev}\ni${createdTok.ino}\n`,
            stderr: '',
          }
        }
        return {
          ok: true,
          timedOut: false,
          truncated: false,
          status: 2,
          stdout: `f4\nD${createdTok.dev}\ni${createdTok.ino}\n`,
          stderr: 'lsof: fatal descriptor read error',
        }
      },
    })
    expect(await partialPerPidOps.scanTokenHolders(tokFile, createdTok.dev, createdTok.ino)).toEqual({
      complete: false,
      holders: [],
    })

    /* 7. Fresh inspectProcess receives record (tokenDev, tokenInode) so verified recovery checks bind holdsTokenFd + holdsLeaseFd! */
    const seenExpectedTokens: Array<{ readonly tokenDev: string; readonly tokenInode: string } | undefined> = []
    let killedGroup = false
    const verifiedRecoveryOps: TeardownPlatformOps = {
      ...posixFsTeardownOps,
      probeProcessGroupAlive: pgid => pgid === 40001 && !killedGroup,
      inspectProcess: (pid, expectedToken) => {
        seenExpectedTokens.push(expectedToken)
        if (pid !== 40001 || killedGroup) return undefined
        return {
          alive: true,
          pid: 40001,
          pgid: 40001,
          startTime: 'Mon Jan  1 00:00:00 2026',
          executablePath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
          codeSignValid: true,
          holdsLeaseFd: true,
          holdsTokenFd: expectedToken?.tokenDev === createdTok.dev && expectedToken?.tokenInode === createdTok.ino,
        }
      },
      waitpidNoHang: () => 'echild',
      signalProcess: (target, sig) => {
        if (target === -40001 && sig === 'SIGKILL') {
          killedGroup = true
          return 'ok'
        }
        return 'esrch'
      },
      scanTokenHolders: async () => killedGroup
        ? { complete: true, holders: [] }
        : {
          complete: true,
          holders: [{
            pid: 40001,
            pgid: 40001,
            startTime: 'Mon Jan  1 00:00:00 2026',
            executablePath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
            verifiedAssistBinary: true,
            holdsLeaseFd: true,
          }],
        },
      probeSentinelEof: async () => true,
      probeFlockFree: async () => killedGroup,
      nowMs: (() => { let tNow = 0; return () => (tNow += 10) })(),
      sleep: async () => {},
    }
    const verifiedRes = await reconcileReplacementTeardown(recPath, 500, verifiedRecoveryOps)
    expect(verifiedRes.confirmed).toBe(true)
    expect(verifiedRes.signalsSent).toEqual([{ target: -40001, signal: 'SIGKILL' }])
    expect(seenExpectedTokens.some(t => t?.tokenDev === createdTok.dev && t?.tokenInode === createdTok.ino)).toBe(true)
  })

  it('resolves DEEPSEEK_API_KEY solely via LocalCredentialProvider (watch: false, empty launch env) and rejects env-only or missing keys', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-env-should-be-ignored')
    await writeFile(join(home, '.env'), 'DEEPSEEK_API_KEY=dotenv-should-be-ignored\n', { mode: 0o600 })
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF))
      .rejects.toThrow(/missing or empty|ENOENT|DEEPSEEK_API_KEY/i)

    const credPath = join(home, '.credentials.yaml')
    await writeFile(credPath, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "   "\n', { mode: 0o600 })
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/missing or empty|DEEPSEEK_API_KEY/i)

    await writeFile(credPath, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: synthetic-file-key-001\n', { mode: 0o600 })
    const resolved = await loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)
    expect(resolved.apiKey).toBe('synthetic-file-key-001')
    expect(resolved.source).toBe('file')
  })

  it('returns rejected promises with EBADF instead of synchronous throws on a closed createSocketHelperBridge descriptor', async () => {
    const dir = await makeTempDir()
    const closedFd = openSync(join(dir, 'closed-bridge.fd'), 'w+')
    closeSync(closedFd)
    const bridge = createSocketHelperBridge(closedFd, new MonotonicChannelSequencer(1n, 1n))
    const p1 = bridge.observeApp(process.pid)
    const p2 = bridge.pointToControl({ windowIndex: 0, controlIdentifier: 'f1', controlTitle: 'F1', label: 'Fill' })
    const p3 = bridge.proposeEdit({
      targetPid: process.pid,
      controlIdentifier: 'f1',
      controlTitle: 'F1',
      windowIndex: 0,
      expectedWindowTitle: 'W1',
      expectedDocument: 'file:///tmp/a.txt',
      expectedPrevSha256: '0'.repeat(64),
      newValue: 'abc',
      expectedRevocationSeq: 1,
    })
    expect(p1).toBeInstanceOf(Promise)
    expect(p2).toBeInstanceOf(Promise)
    expect(p3).toBeInstanceOf(Promise)
    await expect(p1).rejects.toThrow(/EBADF/)
    await expect(p2).rejects.toThrow(/EBADF/)
    await expect(p3).rejects.toThrow(/EBADF/)
  })

  it('retains durable owner proof across SQLite BEGIN IMMEDIATE contention and recovers visible history after lock release and restart', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: 'sess-busy-recover-1',
      createdAtMs: 1000,
      appDisplayName: 'Busy Recovery Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4242, startTimeMs: 1000, bundleId: 'dev.octopus.two-window' },
    })
    writer.close()

    /* Publish owner proof of completed physical teardown (simulating stop() finishing physical teardown). */
    await publishPendingTeardownConfirmation(appData, {
      schemaVersion: 1,
      runId: 'run-busy-1',
      sessionId: 'sess-busy-recover-1',
      physicalTeardownConfirmedAtMs: Date.now(),
    })

    /* Hold a private SQLite BEGIN IMMEDIATE lock while reconciling. */
    const locker = new DatabaseSync(dbPath)
    cleanups.push(async () => { try { locker.close() } catch { /* closed */ } })
    locker.exec('BEGIN IMMEDIATE')

    const makeSvc = () => new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => false,
    })

    /* 1. While locked, reconcilePendingRun MUST fail closed (confirmed=false), retain durable proof, and NOT prematurely confirm! */
    const svc1 = makeSvc()
    const busyRes = await svc1.reconcilePendingRun()
    expect(busyRes.confirmed).toBe(false)
    expect(busyRes.reason).toContain('SQLite')
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(1)

    /* Release the lock and simulate a full Companion Host restart with a fresh DesktopAssistService instance! */
    locker.exec('COMMIT')
    locker.close()

    const restartedSvc = makeSvc()
    const recoveredRes = await restartedSvc.reconcilePendingRun()
    expect(recoveredRes.confirmed).toBe(true)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(0)

    const overview = await restartedSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      const row = overview.tasks.find(t => t.sessionId === 'sess-busy-recover-1')
      expect(row?.teardownConfirmed).toBe(true)
      expect(row?.appDisplayName).toBe('Busy Recovery Fixture')
    }
  })

  it('preserves trailing whitespace in canonical document identity, rejects symlink parent traversal (..), and rejects remote file:// authorities and queries', async () => {
    const plain = canonicalizeDocumentScopeIdentity('/tmp/fixtureA')
    const trailingSpace = canonicalizeDocumentScopeIdentity('/tmp/fixtureA ')
    expect(plain).toBe('file:///private/tmp/fixtureA')
    expect(trailingSpace).toBe('file:///private/tmp/fixtureA%20')
    expect(plain).not.toBe(trailingSpace)

    /* Localhost authority is equivalent to local file://, while remote authority MUST be rejected. */
    expect(canonicalizeDocumentScopeIdentity('file://localhost/tmp/fixtureA')).toBe(plain)
    expect(canonicalizeDocumentScopeIdentity('file://remote.example/tmp/fixtureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file://192.168.1.50/tmp/fixtureA')).toBeUndefined()

    /* Unencoded whitespace, control chars (tab/CR/LF), backslashes, empty or populated ?/# delimiters,
       credentials, or NUL in file:// URIs MUST fail closed identically to native assist_ax.m! */
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA ')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity(' file:///tmp/fixtureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA?x=1')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA?')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA#top')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fixtureA#')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fix\ttureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fix\\tureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fix%09tureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('file:///tmp/fix%5ctureA')).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity('/tmp/fixtureA\0bad')).toBeUndefined()

    /* Symlink parent traversal (`scope/jump/../fixtureA`) MUST NEVER collapse onto `scope/fixtureA`! */
    const root = await makeTempDir()
    const scopeDir = join(root, 'scope')
    const realSub = join(root, 'real', 'sub')
    await mkdir(scopeDir, { recursive: true })
    await mkdir(realSub, { recursive: true })
    await writeFile(join(scopeDir, 'fixtureA'), 'authorized')
    await writeFile(join(root, 'real', 'fixtureA'), 'unauthorized')
    await symlink(realSub, join(scopeDir, 'jump'))
    expect(canonicalizeDocumentScopeIdentity(join(scopeDir, 'fixtureA'))).toBeDefined()
    expect(canonicalizeDocumentScopeIdentity(`${scopeDir}/jump/../fixtureA`)).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity(`file://${scopeDir}/jump/../fixtureA`)).toBeUndefined()
    expect(canonicalizeDocumentScopeIdentity(`file://${scopeDir}/jump/%2e%2e/fixtureA`)).toBeUndefined()
  })

  it('round-trips sessionId in parseActiveTeardownRecord and writes pending proof BEFORE unlinking active-teardown.json', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: 'sess-handoff-1',
      createdAtMs: 2000,
      appDisplayName: 'Handoff Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 5151, startTimeMs: 2000, bundleId: 'dev.octopus.two-window' },
    })
    writer.close()

    const recPath = activeTeardownPath(appData)
    const tokenPath = launchTokenPath(appData, 'run-handoff-1')
    const rec = {
      schemaVersion: 1 as const,
      runId: 'run-handoff-1',
      sessionId: 'sess-handoff-1',
      phase: 'helper-published' as const,
      createdAtMs: Date.now(),
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      legacyLockPaths: [],
      tokenPath,
      tokenDev: '1',
      tokenInode: '2',
      supervisorPid: 9101,
      supervisorPgid: 9101,
      supervisorStartTime: 'Mon Dec 22 00:00:00 2026',
      supervisorPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      helperPid: 9102,
      helperPgid: 9102,
      helperStartTime: 'Mon Dec 22 00:00:00 2026',
      helperPath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
    }
    const decoded = parseActiveTeardownRecord(JSON.stringify(rec))
    expect(decoded?.sessionId).toBe('sess-handoff-1')
    expect(parseActiveTeardownRecord(JSON.stringify({ ...rec, sessionId: '   ' }))).toBeUndefined()

    const baseFs = posixFsTeardownOps
    await publishActiveTeardownRecord(recPath, rec, baseFs)

    /* Verify ordering: pending-confirmations/<runId>.json MUST exist BEFORE active-teardown.json is unlinked! */
    let pendingExistedBeforeUnlink = false
    const orderedOps: TeardownPlatformOps = {
      ...baseFs,
      nowMs: () => Date.now(),
      sleep: () => Promise.resolve(),
      inspectProcess: () => undefined,
      probeProcessGroupAlive: () => false,
      signalProcess: () => 'esrch',
      waitpidNoHang: () => 'exited',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
      unlinkIfExists: async (p: string) => {
        if (p === recPath) {
          const pendingNow = await listPendingTeardownConfirmations(appData)
          pendingExistedBeforeUnlink = pendingNow.some(item => item.record.sessionId === 'sess-handoff-1')
        }
        await baseFs.unlinkIfExists(p)
      },
    }

    const svc = new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: orderedOps,
      verifyCarrierAncestry: () => false,
    })

    const res = await svc.reconcilePendingRun()
    expect(res.confirmed).toBe(true)
    expect(pendingExistedBeforeUnlink).toBe(true)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(0)
    const snap = await svc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks.find(t => t.sessionId === 'sess-handoff-1')?.teardownConfirmed).toBe(true)
    }
  })

  it('retains pending confirmation proof when DB is missing, task row is absent, or SQLite trigger blocks UPDATE', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    await publishPendingTeardownConfirmation(appData, {
      schemaVersion: 1,
      runId: 'run-missing-db-1',
      sessionId: 'sess-missing-db-1',
      physicalTeardownConfirmedAtMs: Date.now(),
    })

    const makeProofSvc = (dshHomeDir: string) => new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => dshHomeDir,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => false,
    })

    /* 1. Missing SQLite DB MUST retain proof and return confirmed=false. */
    const missingDbRes = await makeProofSvc(home).reconcilePendingRun()
    expect(missingDbRes.confirmed).toBe(false)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(1)

    /* 2. Present DB but missing task row MUST retain proof and return confirmed=false. */
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.close()
    const missingRowRes = await makeProofSvc(home).reconcilePendingRun()
    expect(missingRowRes.confirmed).toBe(false)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(1)

    /* 3. Task row exists, but BEFORE UPDATE RAISE(IGNORE) trigger blocks commit -> MUST retain proof! */
    const writer2 = await AssistActionsWriter.open(dbPath, 100)
    writer2.recordTaskStart({
      sessionId: 'sess-missing-db-1',
      createdAtMs: 3000,
      appDisplayName: 'Trigger Fixture',
      mode: 'edit',
      teardownConfirmed: false,
    })
    writer2.close()

    const rawDb = new DatabaseSync(dbPath)
    cleanups.push(async () => { try { rawDb.close() } catch { /* closed */ } })
    rawDb.exec(`
      CREATE TRIGGER block_teardown_update
      BEFORE UPDATE ON "u_desktop_assist_actions_tasks"
      BEGIN
        SELECT RAISE(IGNORE);
      END
    `)

    const triggerRes = await makeProofSvc(home).reconcilePendingRun()
    expect(triggerRes.confirmed).toBe(false)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(1)

    /* 4. Drop blocker trigger -> reconcilePendingRun commits durably and cleans up proof. */
    rawDb.exec('DROP TRIGGER block_teardown_update')
    rawDb.close()

    const okRes = await makeProofSvc(home).reconcilePendingRun()
    expect(okRes.confirmed).toBe(true)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(0)
  })

  it('implements agreed readRecoveryActions and runRecoveryCheck with strict sanitization, orphaned isolation, and lease enforcement', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    const sessionsDir = join(home, 'sessions', '_no-cwd')
    await mkdir(appData, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    /* Seed one present session JSONL using REAL v4 tool/result + turn/end schema:
       - tc-ver succeeds in turn 1 even though turn 1 later ends aborted (per-call evidence MUST stay verified!)
       - tc-repaired-unknown has TOOL_OUTCOME_UNKNOWN in turn 1 (MUST stay verified-unavailable despite turn abort!)
       - tc-cancel has explicit AbortError / ABORTED in turn 2 (MUST classify as verified-cancelled!) */
    const presentSessionId = SessionId('sess-rec-present-1')
    const orphanedSessionId = SessionId('sess-rec-orphan-1')
    await writeFile(
      join(sessionsDir, `${presentSessionId}.jsonl`),
      [
        JSON.stringify({ version: 4, id: presentSessionId, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID }),
        JSON.stringify({
          type: 'tool/result',
          seq: 1,
          time: 1010,
          data: {
            turn: 1,
            step: 1,
            message: {
              role: 'tool',
              source: { kind: 'tool', callId: 'tc-ver' },
              toolCallId: 'tc-ver',
              content: [{ type: 'text', text: '{"status":"verified"}' }],
              isError: false,
            },
          },
          surfaceOp: 'append',
        }),
        JSON.stringify({
          type: 'tool/result',
          seq: 2,
          time: 1012,
          data: {
            turn: 1,
            step: 2,
            message: {
              role: 'tool',
              source: { kind: 'tool', callId: 'tc-repaired-unknown' },
              toolCallId: 'tc-repaired-unknown',
              content: [{ type: 'text', text: 'Error: tool outcome unknown' }],
              isError: true,
            },
            error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
          },
          surfaceOp: 'append',
        }),
        JSON.stringify({ type: 'turn/end', seq: 3, time: 1015, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }),
        JSON.stringify({
          type: 'tool/result',
          seq: 4,
          time: 1020,
          data: {
            turn: 2,
            step: 1,
            message: {
              role: 'tool',
              source: { kind: 'tool', callId: 'tc-cancel' },
              toolCallId: 'tc-cancel',
              content: [{ type: 'text', text: 'Error: tool call aborted' }],
              isError: true,
            },
            error: { name: 'AbortError', code: 'ABORTED' },
          },
          surfaceOp: 'append',
        }),
        JSON.stringify({ type: 'turn/end', seq: 5, time: 1025, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } }),
      ].join('\n') + '\n',
    )

    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: presentSessionId,
      createdAtMs: 1000,
      appDisplayName: 'Recovery Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4444, startTimeMs: 123456, bundleId: 'dev.octopus.two-window' },
    })
    writer.persistPrepared({
      actionId: 'act-ver',
      sessionId: presentSessionId,
      toolCallId: 'tc-ver',
      fieldLabel: 'Department\nLabel',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/fixtureA',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 1001,
      updatedAtMs: 1001,
    })
    writer.persistFinalPhase('act-ver', 'verified', 'ok', 1002)

    writer.persistPrepared({
      actionId: 'act-repaired',
      sessionId: presentSessionId,
      toolCallId: 'tc-repaired-unknown',
      fieldLabel: 'Email',
      windowRef: 'win_0_r2',
      controlRef: 'ctrl_1b',
      documentId: 'file:///tmp/fixtureA',
      controlIdentifier: 'email-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 1002,
      updatedAtMs: 1002,
    })
    writer.persistFinalPhase('act-repaired', 'verified', 'ok', 1003)

    writer.persistPrepared({
      actionId: 'act-cancel',
      sessionId: presentSessionId,
      toolCallId: 'tc-cancel',
      fieldLabel: 'Contact',
      windowRef: 'win_1_r1',
      controlRef: 'ctrl_2',
      documentId: 'file:///tmp/fixtureB',
      controlIdentifier: 'contact-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 1003,
      updatedAtMs: 1003,
    })
    writer.persistFinalPhase('act-cancel', 'verified', 'ok', 1004)

    writer.persistPrepared({
      actionId: 'act-unresolved',
      sessionId: presentSessionId,
      toolCallId: 'tc-unresolved',
      fieldLabel: 'Notes\tField',
      windowRef: 'win_1_r2',
      controlRef: 'ctrl_3',
      documentId: '/tmp/fixtureB',
      controlIdentifier: 'notes-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 1005,
      updatedAtMs: 1005,
    })

    writer.recordTaskStart({
      sessionId: orphanedSessionId,
      createdAtMs: 2000,
      appDisplayName: 'Orphaned Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 5555, startTimeMs: 234567, bundleId: 'dev.octopus.two-window' },
    })
    writer.persistPrepared({
      actionId: 'act-orphan-1',
      sessionId: orphanedSessionId,
      toolCallId: 'tc-orphan-1',
      fieldLabel: 'Orphaned Field',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_9',
      documentId: 'file:///tmp/orphan.draft',
      controlIdentifier: 'orphan-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 2001,
      updatedAtMs: 2001,
    })
    writer.markTaskTeardownConfirmed(presentSessionId)
    writer.markTaskTeardownConfirmed(orphanedSessionId)
    writer.close()

    let capturedHelperArgs: readonly string[] = []
    let capturedLeaseFdCount = 0
    let helperReply: { readonly exitCode: number; readonly stdout: string; readonly exited?: boolean } = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, status: 'checked', empty: false }) + '\n',
      exited: true,
    }
    const svc = new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
      runRecoveryHelper: async (_paths, args, leaseFds) => {
        capturedHelperArgs = args
        capturedLeaseFdCount = leaseFds.length
        return helperReply
      },
    })

    /* 1. Session-scoped readRecoveryActions preserves per-call v4 evidence even when turn 1 ended aborted! */
    const sessRec = await svc.readRecoveryActions({ kind: 'session', sessionId: presentSessionId })
    expect(sessRec.status).toBe('ok')
    if (sessRec.status === 'ok') {
      expect(sessRec.actions).toEqual([
        { sessionId: presentSessionId, actionId: 'act-ver', fieldLabel: 'Department Label', outcome: 'verified', recoveryEligible: false },
        { sessionId: presentSessionId, actionId: 'act-repaired', fieldLabel: 'Email', outcome: 'verified-unavailable', recoveryEligible: false },
        { sessionId: presentSessionId, actionId: 'act-cancel', fieldLabel: 'Contact', outcome: 'verified-cancelled', recoveryEligible: false },
        { sessionId: presentSessionId, actionId: 'act-unresolved', fieldLabel: 'Notes Field', outcome: 'unresolved', recoveryEligible: true },
      ])
    }

    /* 2. Orphaned readRecoveryActions selects ONLY truly missing-log confirmed unresolved rows. */
    const orphanRec = await svc.readRecoveryActions({ kind: 'orphaned' })
    expect(orphanRec.status).toBe('ok')
    if (orphanRec.status === 'ok') {
      expect(orphanRec.actions).toEqual([
        { sessionId: orphanedSessionId, actionId: 'act-orphan-1', fieldLabel: 'Orphaned Field', outcome: 'unresolved', recoveryEligible: true },
      ])
    }

    /* 3. runRecoveryCheck refuses already-verified action and wrong sessionId membership. */
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-ver' }))
      .toEqual({ status: 'unavailable' })
    expect(await svc.runRecoveryCheck({ sessionId: orphanedSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })

    /* 4. runRecoveryCheck acquires lease, uses SQLite identity, and returns sanitized checked result ONLY on exitCode=0 && ok=true. */
    const checkRes = await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' })
    expect(checkRes).toEqual({ status: 'checked', empty: false })
    expect(capturedLeaseFdCount).toBe(1)
    expect(capturedHelperArgs).toContain('--recovery-check')
    expect(capturedHelperArgs).toContain('--require-native-confirm')
    expect(capturedHelperArgs).toContain('--confirmed-terminated')
    expect(capturedHelperArgs).toContain('4444')
    expect(capturedHelperArgs).toContain('notes-field')
    expect(capturedHelperArgs).toContain('file:///private/tmp/fixtureB')

    /* Non-zero exit, ok:false, malformed, multi-line/conflicting stdout, or unexited child MUST NEVER report checked! */
    helperReply = { exitCode: 9, stdout: JSON.stringify({ ok: false, status: 'checked', empty: false }) + '\n', exited: true }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
    helperReply = { exitCode: 0, stdout: JSON.stringify({ ok: false, status: 'checked', empty: false }) + '\n', exited: true }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
    helperReply = { exitCode: 0, stdout: 'not-json\n', exited: true }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
    helperReply = {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: false })}\nnot-json\n`,
      exited: true,
    }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
    helperReply = {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n${JSON.stringify({ ok: false, status: 'checked', empty: false })}\n`,
      exited: true,
    }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
    helperReply = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, status: 'checked', empty: false }) + '\n',
      exited: false,
    }
    expect(await svc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })

    /* 5. Unverified carrier ancestry fails closed as unavailable. */
    const unverifiedSvc = new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => false,
    })
    expect(await unverifiedSvc.runRecoveryCheck({ sessionId: presentSessionId, actionId: 'act-unresolved' }))
      .toEqual({ status: 'unavailable' })
  })

  it('fails closed on malformed/conflicting path-specific lsof device, rejects wrong canonical lease inode, and sends zero signals after deadline', async () => {
    const dir = await makeTempDir()
    const tokenPath = join(dir, 'run.token')
    const lockPath = join(dir, 'agent-desktop.lock')
    const tok = await createRunTokenFile(tokenPath)
    cleanups.push(async () => { await tok.close() })
    await writeFile(lockPath, 'lock')
    const lockStat = await posixFsTeardownOps.statPath(lockPath)
    expect(lockStat).toBeDefined()

    /* 1. Path-specific lsof with empty-zero, missing/malformed/conflicting dev, or mixed entry fails closed. */
    const tokDevHexPre = `0x${BigInt(tok.dev).toString(16)}`
    for (const badStdout of [
      '',
      `p9999\nf5\ni${tok.ino}\nn${tokenPath}\n`,
      `p9999\nf5\nDnot-hex\ni${tok.ino}\nn${tokenPath}\n`,
      `p9999\nf5\nD0x999999\ni${tok.ino}\nn${tokenPath}\n`,
      `p9999\nf5\nD${tokDevHexPre}\ni${tok.ino}\nn${tokenPath}\nf6\nn${tokenPath}\n`,
      'p9999\n',
    ]) {
      const ops = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        runLsof: async () => ({ ok: true, timedOut: false, status: 0, stdout: badStdout, stderr: '' }),
      })
      const scan = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
      expect(scan.complete).toBe(false)
      expect(scan.holders).toEqual([])
    }

    /* 2. Descriptor matching canonical lock path name & device but DIFFERENT inode MUST NOT satisfy holdsLeaseFd! */
    if (lockStat === undefined) throw new Error('expected lockStat')
    const badLeaseIno = String(BigInt(lockStat.ino) + 999n)
    const devHex = `0x${BigInt(lockStat.dev).toString(16)}`
    const tokDevHex = `0x${BigInt(tok.dev).toString(16)}`
    const badLeaseStdout = [
      'f5', `D${tokDevHex}`, `i${tok.ino}`, `n${tokenPath}`,
      'f7', `D${devHex}`, `i${badLeaseIno}`, `n${lockPath}`,
    ].join('\n') + '\n'
    expect(parseLsofDescriptorOutput(badLeaseStdout, lockStat.dev, lockStat.ino, tok.dev, tok.ino)).toEqual({
      holdsLeaseFd: false,
      holdsTokenFd: true,
      inconclusive: false,
    })
    const exactLeaseStdout = [
      'f5', `D${tokDevHex}`, `i${tok.ino}`, `n${tokenPath}`,
      'f7', `D${devHex}`, `i${lockStat.ino}`, `n${lockPath}`,
    ].join('\n') + '\n'
    expect(parseLsofDescriptorOutput(exactLeaseStdout, lockStat.dev, lockStat.ino, tok.dev, tok.ino)).toEqual({
      holdsLeaseFd: true,
      holdsTokenFd: true,
      inconclusive: false,
    })
    expect(parseLsofDescriptorOutput(exactLeaseStdout, undefined, lockStat.ino, tok.dev, tok.ino).inconclusive).toBe(true)

    const badLeaseOps = createDarwinTeardownPlatformOps({
      canonicalLockPath: lockPath,
      runLsof: async () => ({
        ok: true,
        timedOut: false,
        status: 0,
        stdout: `p42424\nf5\nD${tokDevHex}\ni${tok.ino}\nn${tokenPath}\n`,
        stderr: '',
      }),
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: pid,
        startTime: 'Mon Dec 22 00:00:00 2026',
        executablePath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
        codeSignValid: true,
        holdsLeaseFd: false,
        holdsTokenFd: true,
      }),
    })
    const scanWithBadLease = await badLeaseOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(scanWithBadLease.complete).toBe(true)
    expect(scanWithBadLease.holders.length).toBe(1)
    expect(scanWithBadLease.holders[0]?.holdsLeaseFd).toBe(false)

    /* 3. Replacement reconciliation where clock advances past deadline during inspectProcess MUST issue ZERO signals! */
    const recPath = activeTeardownPath(dir)
    const rec = {
      schemaVersion: 1 as const,
      runId: 'run-deadline-check',
      phase: 'helper-published' as const,
      createdAtMs: 1000,
      canonicalLockPath: lockPath,
      legacyLockPaths: [],
      tokenPath,
      tokenDev: tok.dev,
      tokenInode: tok.ino,
      supervisorPid: 8001,
      supervisorPgid: 8001,
      supervisorStartTime: 'Mon Dec 22 00:00:00 2026',
      supervisorPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      helperPid: 8002,
      helperPgid: 8002,
      helperStartTime: 'Mon Dec 22 00:00:00 2026',
      helperPath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
    }
    await publishActiveTeardownRecord(recPath, rec, posixFsTeardownOps)

    let virtualNow = 0
    const recordedSignals: Array<{ target: number; signal: string }> = []
    const deadlineOps: TeardownPlatformOps = {
      ...posixFsTeardownOps,
      nowMs: () => virtualNow,
      sleep: async (ms: number) => { virtualNow += ms },
      probeProcessGroupAlive: () => true,
      waitpidNoHang: () => 'running',
      scanTokenHolders: async () => ({
        complete: true,
        holders: [{
          pid: 8002,
          pgid: 8002,
          startTime: 'Mon Dec 22 00:00:00 2026',
          executablePath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
          verifiedAssistBinary: true,
          holdsLeaseFd: true,
        }],
      }),
      inspectProcess: (pid) => {
        /* Advance simulated clock past the 80 ms budget during fresh inspection! */
        virtualNow = 100
        return {
          alive: true,
          pid,
          pgid: pid,
          startTime: 'Mon Dec 22 00:00:00 2026',
          executablePath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
          codeSignValid: true,
          holdsLeaseFd: true,
          holdsTokenFd: true,
        }
      },
      signalProcess: (target, signal) => {
        recordedSignals.push({ target, signal })
        return 'ok'
      },
      probeSentinelEof: async () => false,
      probeFlockFree: async () => false,
    }

    const deadlineRes = await reconcileReplacementTeardown(recPath, 80, deadlineOps)
    expect(deadlineRes.confirmed).toBe(false)
    expect(deadlineRes.removedRecord).toBe(false)
    expect(recordedSignals).toEqual([])
  })

  it('enforces exact single-session boundSessionId linkage without bulk-confirming unrelated rows or dropping missing DB/row proofs', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    const sessionsDir = join(home, 'sessions', '_no-cwd')
    await mkdir(appData, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const ownSession = 'sess-bound-own-1'
    const otherSession = 'sess-unrelated-guide-2'
    await writeFile(
      join(sessionsDir, `${ownSession}.jsonl`),
      `${JSON.stringify({ version: 4, id: ownSession, createdAt: 4000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )

    const recPath = activeTeardownPath(appData)
    const tokenPath = launchTokenPath(appData, 'run-bound-1')
    const baseRecord = {
      schemaVersion: 1 as const,
      runId: 'run-bound-1',
      phase: 'helper-published' as const,
      createdAtMs: Date.now(),
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      legacyLockPaths: [],
      tokenPath,
      tokenDev: '1',
      tokenInode: '2',
      supervisorPid: 9301,
      supervisorPgid: 9301,
      supervisorStartTime: 'Mon Dec 22 00:00:00 2026',
      supervisorPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      helperPid: 9302,
      helperPgid: 9302,
      helperStartTime: 'Mon Dec 22 00:00:00 2026',
      helperPath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
    }

    const quietOps: TeardownPlatformOps = {
      ...posixFsTeardownOps,
      nowMs: () => Date.now(),
      sleep: () => Promise.resolve(),
      inspectProcess: () => undefined,
      probeProcessGroupAlive: () => false,
      signalProcess: () => 'esrch',
      waitpidNoHang: () => 'exited',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
    }
    const makeRecSvc = (rootHome: string) => new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => rootHome,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: quietOps,
      verifyCarrierAncestry: () => false,
    })

    /* 1. Missing DB while v4 Assist header exists for boundSessionId MUST fail closed and retain active-teardown.json! */
    await publishActiveTeardownRecord(recPath, { ...baseRecord, boundSessionId: ownSession }, posixFsTeardownOps)
    expect((await makeRecSvc(home).reconcilePendingRun()).confirmed).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 2. DB exists with unrelated Guide row ONLY (ownSession row missing while v4 trace exists) -> MUST fail closed! */
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: otherSession,
      createdAtMs: 4100,
      appDisplayName: 'Unrelated Guide Task',
      mode: 'guide',
      teardownConfirmed: false,
    })
    writer.close()
    expect((await makeRecSvc(home).reconcilePendingRun()).confirmed).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 3. Post-spawn record with NEITHER sessionId NOR boundSessionId while store exists -> MUST fail closed (no bulk confirm)! */
    await publishActiveTeardownRecord(recPath, baseRecord, posixFsTeardownOps)
    expect((await makeRecSvc(home).reconcilePendingRun()).confirmed).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 4. Restore ownSession row and boundSessionId -> confirms ONLY ownSession and leaves otherSession untouched! */
    const writer2 = await AssistActionsWriter.open(dbPath, 100)
    writer2.recordTaskStart({
      sessionId: ownSession,
      createdAtMs: 4000,
      appDisplayName: 'Bound Edit Task',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 6161, startTimeMs: 4000, bundleId: 'dev.octopus.two-window' },
    })
    writer2.close()

    await publishActiveTeardownRecord(recPath, { ...baseRecord, boundSessionId: ownSession }, posixFsTeardownOps)
    expect((await makeRecSvc(home).reconcilePendingRun()).confirmed).toBe(true)
    const snap = await makeRecSvc(home).readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks.find(t => t.sessionId === ownSession)?.teardownConfirmed).toBe(true)
      expect(snap.tasks.find(t => t.sessionId === otherSession)?.teardownConfirmed).toBe(false)
    }
  })

  it('enforces cold history policy on conflicting headers, keeps reads strictly write-free and bounded, emits onHistoryChanged on commits, and gates recoveryEligible on local capability', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    const sessionsDir = join(home, 'sessions', '_no-cwd')
    const dupDir = join(home, 'sessions', 'dup-dir')
    await mkdir(appData, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(dupDir, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')

    const validSid = SessionId('sess-policy-valid-1')
    const ordinarySid = SessionId('sess-policy-ordinary-1')
    const cwdSid = SessionId('sess-policy-cwd-1')
    const seededSid = SessionId('sess-policy-seeded-1')
    const parentedSid = SessionId('sess-policy-parented-1')
    const subagentSid = SessionId('sess-policy-subagent-1')
    const dupSid = SessionId('sess-policy-dup-1')
    const orphanSid = SessionId('sess-policy-orphan-1')
    const zeroEditGuideSid = SessionId('sess-policy-guide-zero-edit-1')

    await writeFile(
      join(sessionsDir, `${validSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: validSid, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${ordinarySid}.jsonl`),
      `${JSON.stringify({ version: 4, id: ordinarySid, createdAt: 1000, isSeeded: false, agentPreset: 'standard' })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${cwdSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: cwdSid, createdAt: 1000, isSeeded: false, cwd: '/tmp', agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${seededSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: seededSid, createdAt: 1000, isSeeded: true, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${parentedSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: parentedSid, createdAt: 1000, isSeeded: false, parentSession: 'p-1', agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${subagentSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: subagentSid, createdAt: 1000, isSeeded: false, origin: 'subagent', agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(sessionsDir, `${dupSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: dupSid, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    await writeFile(
      join(dupDir, `${dupSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: dupSid, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    /* Unrelated 128 KB ordinary transcript body to verify bounded first-line-only scan never calls full readFile on it. */
    const bigUnrelatedPath = join(sessionsDir, 'sess-big-ordinary.jsonl')
    await writeFile(
      bigUnrelatedPath,
      `${JSON.stringify({ version: 4, id: 'sess-big-ordinary', createdAt: 900, isSeeded: false, agentPreset: 'standard' })}\n`
      + `${'x'.repeat(131_072)}\n`,
    )

    const writer = await AssistActionsWriter.open(dbPath, 100)
    const allConfirmedSids = [validSid, ordinarySid, cwdSid, seededSid, parentedSid, subagentSid, dupSid, orphanSid]
    for (const sid of allConfirmedSids) {
      writer.recordTaskStart({
        sessionId: sid,
        createdAtMs: 1000,
        appDisplayName: `Task ${sid}`,
        mode: 'edit',
        teardownConfirmed: false,
        targetAppInstance: { pid: 4444, startTimeMs: 123456, bundleId: 'dev.octopus.two-window' },
      })
      writer.persistPrepared({
        actionId: `act-${sid}`,
        sessionId: sid,
        toolCallId: `tc-${sid}`,
        fieldLabel: 'Field',
        windowRef: 'win_0_r1',
        controlRef: 'ctrl_1',
        documentId: 'file:///tmp/fixtureA',
        controlIdentifier: 'field-id',
        sanitizedEvidence: 'prep',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })
      writer.markTaskTeardownConfirmed(sid)
    }
    /* Zero-edit Guide task awaiting owner confirmation proof (to test read-only no-write + onHistoryChanged). */
    writer.recordTaskStart({
      sessionId: zeroEditGuideSid,
      createdAtMs: 2000,
      appDisplayName: 'Zero-Edit Guide Task',
      mode: 'guide',
      teardownConfirmed: false,
    })
    writer.close()

    await publishPendingTeardownConfirmation(appData, {
      schemaVersion: 1,
      runId: 'run-zero-edit-1',
      sessionId: zeroEditGuideSid,
      physicalTeardownConfirmedAtMs: Date.now(),
    })

    let helperInvokedCount = 0
    const makeSvc = (carrierVerified: boolean, execPath = '/Applications/octopus_DSH.app/Contents/Resources/resources/node') => (
      new DesktopAssistService({}, [], {
        execPath: () => execPath,
        env: () => ({ OCTOPUS_APP_DATA: appData }),
        dshHome: () => home,
        platform: () => 'darwin',
        arch: () => 'arm64',
        teardownOps: makeFakeTeardownOps(),
        verifyCarrierAncestry: () => carrierVerified,
        runRecoveryHelper: async () => {
          helperInvokedCount += 1
          return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: true })}\n`, exited: true }
        },
      })
    )

    const verifiedSvc = makeSvc(true)
    const unverifiedSvc = makeSvc(false)
    const unsealedSvc = makeSvc(true, '/usr/local/bin/node')

    /* Item 4: All read paths perform zero SQLite writes and preserve pending confirmation proofs on disk. */
    let changeEvents = 0
    const unsubscribe = verifiedSvc.onHistoryChanged(() => { changeEvents += 1 })
    const overviewBefore = await verifiedSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(overviewBefore.status).toBe('ok')
    if (overviewBefore.status === 'ok') {
      expect(overviewBefore.tasks.find(t => t.sessionId === zeroEditGuideSid)?.teardownConfirmed).toBe(false)
    }

    /* Item 3: Conflicting ordinary/cwd/seeded/parented/subagent/duplicate headers return unavailable on readRecoveryActions. */
    for (const badSid of [ordinarySid, cwdSid, seededSid, parentedSid, subagentSid, dupSid]) {
      expect(await verifiedSvc.readRecoveryActions({ kind: 'session', sessionId: badSid })).toEqual({ status: 'unavailable' })
    }

    /* Item 3 + Item 8: Orphaned query returns only absent-log orphanSid and gates recoveryEligible on capability. */
    const orphanVerified = await verifiedSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(orphanVerified).toEqual({
      status: 'ok',
      actions: [{
        sessionId: orphanSid,
        actionId: `act-${orphanSid}`,
        fieldLabel: 'Field',
        outcome: 'unresolved',
        recoveryEligible: true,
      }],
    })
    const orphanUnverified = await unverifiedSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(orphanUnverified.status).toBe('ok')
    if (orphanUnverified.status === 'ok') {
      expect(orphanUnverified.actions[0]?.recoveryEligible).toBe(false)
    }
    const validUnsealed = await unsealedSvc.readRecoveryActions({ kind: 'session', sessionId: validSid })
    expect(validUnsealed.status).toBe('ok')
    if (validUnsealed.status === 'ok') {
      expect(validUnsealed.actions[0]?.recoveryEligible).toBe(false)
    }
    await verifiedSvc.readRecoveryActions({ kind: 'session', sessionId: validSid })

    /* Still zero writes to SQLite, pending confirmation untouched, and zero onHistoryChanged notifications! */
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(1)
    expect(changeEvents).toBe(0)
    const overviewStillUnconfirmed = await verifiedSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(overviewStillUnconfirmed.status).toBe('ok')
    if (overviewStillUnconfirmed.status === 'ok') {
      expect(overviewStillUnconfirmed.tasks.find(t => t.sessionId === zeroEditGuideSid)?.teardownConfirmed).toBe(false)
    }

    /* Item 7: onHistoryChanged fires once when lifecycle reconcilePendingRun commits zero-edit Guide confirmation, and unsubscribes. */
    const recConfirm = await verifiedSvc.reconcilePendingRun()
    expect(recConfirm.confirmed).toBe(true)
    expect(changeEvents).toBe(1)
    expect((await listPendingTeardownConfirmations(appData)).length).toBe(0)

    const overviewAfter = await verifiedSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(overviewAfter.status).toBe('ok')
    if (overviewAfter.status === 'ok') {
      expect(overviewAfter.tasks.find(t => t.sessionId === zeroEditGuideSid)?.teardownConfirmed).toBe(true)
    }

    unsubscribe()
    await publishPendingTeardownConfirmation(appData, {
      schemaVersion: 1,
      runId: 'run-zero-edit-2',
      sessionId: zeroEditGuideSid,
      physicalTeardownConfirmedAtMs: Date.now(),
    })
    await verifiedSvc.reconcilePendingRun()
    expect(changeEvents).toBe(1)

    /* Item 3: Conflicting headers also return unavailable on runRecoveryCheck without ever launching the helper. */
    for (const badSid of [ordinarySid, cwdSid, seededSid, parentedSid, subagentSid, dupSid]) {
      expect(await verifiedSvc.runRecoveryCheck({ sessionId: badSid, actionId: `act-${badSid}` })).toEqual({ status: 'unavailable' })
    }
    expect(helperInvokedCount).toBe(0)

    /* Item 3 & 4: Corrupt/unreadable .jsonl file MUST NOT be silently ignored — orphaned and absent-log recovery fail closed! */
    await writeFile(join(sessionsDir, 'corrupt-session.jsonl'), '{not-valid-json\n')
    expect(await verifiedSvc.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'unavailable' })
    expect(await verifiedSvc.runRecoveryCheck({ sessionId: orphanSid, actionId: `act-${orphanSid}` })).toEqual({ status: 'unavailable' })
    /* Valid present assist session still passes when unrelated file is corrupt, while corrupt stem itself fails closed. */
    expect((await verifiedSvc.readRecoveryActions({ kind: 'session', sessionId: validSid })).status).toBe('ok')
  })

  it('rejects conflicting bound/reported durable records, retains unavailable bound-only cold proofs, and allows provably pre-Start cleanup', async () => {
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const recPath = activeTeardownPath(appData)
    const tokenPath = launchTokenPath(appData, 'run-cold-link')
    const baseRecord = {
      schemaVersion: 1 as const,
      runId: 'run-cold-link',
      phase: 'helper-published' as const,
      createdAtMs: Date.now(),
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      legacyLockPaths: [],
      tokenPath,
      tokenDev: '1',
      tokenInode: '2',
      supervisorPid: 9401,
      supervisorPgid: 9401,
      supervisorStartTime: 'Mon Dec 22 00:00:00 2026',
      supervisorPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      helperPid: 9402,
      helperPgid: 9402,
      helperStartTime: 'Mon Dec 22 00:00:00 2026',
      helperPath: '/Applications/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
    }

    /* 1. parseActiveTeardownRecord MUST reject conflicting boundSessionId vs sessionId, while preserving legacy sessionId-only! */
    expect(parseActiveTeardownRecord(JSON.stringify({
      ...baseRecord,
      boundSessionId: 'sess-own-1',
      sessionId: 'sess-foreign-2',
    }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({
      ...baseRecord,
      sessionId: 'sess-legacy-1',
    }))?.sessionId).toBe('sess-legacy-1')

    const quietOps: TeardownPlatformOps = {
      ...posixFsTeardownOps,
      nowMs: () => Date.now(),
      sleep: () => Promise.resolve(),
      inspectProcess: () => undefined,
      probeProcessGroupAlive: () => false,
      signalProcess: () => 'esrch',
      waitpidNoHang: () => 'exited',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
    }
    const makeSvc = () => new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: quietOps,
      verifyCarrierAncestry: () => false,
    })

    /* 2. bound-missing-traces: helper-published with boundSessionId (not marked startConfirmed:false) + missing DB fails closed! */
    await publishActiveTeardownRecord(recPath, { ...baseRecord, boundSessionId: 'sess-own-cold' }, posixFsTeardownOps)
    expect((await makeSvc().reconcilePendingRun()).confirmed).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 3. bound-missing-extra: DB exists with ONLY unrelated row -> still fails closed and retains record! */
    const w1 = await AssistActionsWriter.open(dbPath, 100)
    w1.recordTaskStart({
      sessionId: 'sess-unrelated-cold',
      createdAtMs: 1000,
      appDisplayName: 'Unrelated',
      mode: 'edit',
      teardownConfirmed: false,
    })
    w1.close()
    expect((await makeSvc().reconcilePendingRun()).confirmed).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 4. Restore own row -> reconcilePendingRun recovers and confirms ONLY sess-own-cold! */
    const w2 = await AssistActionsWriter.open(dbPath, 100)
    w2.recordTaskStart({
      sessionId: 'sess-own-cold',
      createdAtMs: 1000,
      appDisplayName: 'Own Cold',
      mode: 'edit',
      teardownConfirmed: false,
    })
    w2.close()
    expect((await makeSvc().reconcilePendingRun()).confirmed).toBe(true)
    const snap = await makeSvc().readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks.find(t => t.sessionId === 'sess-own-cold')?.teardownConfirmed).toBe(true)
      expect(snap.tasks.find(t => t.sessionId === 'sess-unrelated-cold')?.teardownConfirmed).toBe(false)
    }

    /* 5. Provably pre-Start crash (startConfirmed: false, no row, no trace) recovers cleanly without lockout! */
    await publishActiveTeardownRecord(recPath, {
      ...baseRecord,
      runId: 'run-pre-start-empty',
      boundSessionId: 'sess-never-started',
      startConfirmed: false,
    }, posixFsTeardownOps)
    expect((await makeSvc().reconcilePendingRun()).confirmed).toBe(true)
  })

  it('guards recovery child runner against pre-abort, post-spawn errors, overflow, delayed stdout close, and retains lease ownership until late exit', async () => {
    const sealed = deriveSealedAppBundlePaths('/Applications/octopus_DSH.app/Contents/Resources/resources/node')
    expect(sealed).toBeDefined()
    if (sealed === undefined) return

    class InertChild extends EventEmitter implements RecoveryHelperChildHandle {
      readonly stdout = new PassThrough()
      readonly stderr = new PassThrough()
      readonly signals: string[] = []
      pid: number | undefined
      exitCode: number | null = null
      signalCode: NodeJS.Signals | null = null
      private readonly onKillCb: ((sig: string, handle: InertChild) => void) | undefined

      constructor(opts?: {
        readonly pid?: number | undefined
        readonly onKill?: (sig: string, handle: InertChild) => void
      }) {
        super()
        this.pid = opts && 'pid' in opts ? opts.pid : 98001
        this.onKillCb = opts?.onKill
      }

      kill(sig?: NodeJS.Signals | number): boolean {
        const name = String(sig ?? 'SIGTERM')
        this.signals.push(name)
        this.onKillCb?.(name, this)
        return true
      }

      finishExit(code: number | null, sig: NodeJS.Signals | null = null): void {
        this.exitCode = code
        this.signalCode = sig
        this.emit('exit', code, sig)
      }

      finishClose(code: number | null): void {
        this.exitCode = code
        this.stdout.end()
        this.emit('close', code, null)
      }
    }

    const createInertChild = (opts?: {
      readonly pid?: number | undefined
      readonly onKill?: (sig: string, handle: InertChild) => void
    }) => {
      const child = new InertChild(opts)
      return {
        child,
        stdout: child.stdout,
        signals: child.signals,
        finishExit: (code: number | null, sig?: NodeJS.Signals | null) => { child.finishExit(code, sig) },
        finishClose: (code: number | null) => { child.finishClose(code) },
      }
    }

    /* 1. Pre-aborted AbortSignal returns cleanly with zero ReferenceError and never spawns! */
    const preCtrl = new AbortController()
    preCtrl.abort()
    let preSpawned = false
    const preRes = await runRecoveryHelperProcess(sealed, [], [], 200, preCtrl.signal, () => {
      preSpawned = true
      return createInertChild().child
    })
    expect(preSpawned).toBe(false)
    expect(preRes).toMatchObject({ exited: true, exitCode: -1, overflow: false })

    /* 2. Delayed exit after SIGTERM waits for actual exit rather than resolving prematurely. */
    const delayChild = createInertChild({
      onKill: (sig, h) => {
        if (sig === 'SIGTERM') {
          setTimeout(() => { h.finishExit(null, 'SIGTERM') }, 35)
        }
      },
    })
    const delayCtrl = new AbortController()
    const delayPromise = runRecoveryHelperProcess(sealed, [], [], 500, delayCtrl.signal, () => delayChild.child)
    delayCtrl.abort()
    const delayRes = await delayPromise
    expect(delayRes.exited).toBe(true)
    expect(delayChild.signals).toEqual(['SIGTERM'])

    /* 3. Post-spawn child error with null exitCode/signalCode MUST NOT claim exited=true! */
    const errChild = createInertChild({
      onKill: (sig, h) => {
        if (sig === 'SIGTERM') {
          h.emit('error', new Error('simulated kill error'))
        }
      },
    })
    const errCtrl = new AbortController()
    const errPromise = runRecoveryHelperProcess(sealed, [], [], 500, errCtrl.signal, () => errChild.child)
    errCtrl.abort()
    const errRes = await errPromise
    expect(errRes.exited).toBe(false)
    expect(errChild.signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(errRes.lateExit).toBeDefined()

    /* 4. Late malformed chunk emitted AFTER exit and BEFORE stdout close is captured (never ignored)! */
    const lateOutChild = createInertChild()
    const lateOutPromise = runRecoveryHelperProcess(sealed, [], [], 500, undefined, () => lateOutChild.child)
    lateOutChild.stdout.write(`${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    lateOutChild.finishExit(0)
    setTimeout(() => {
      lateOutChild.stdout.write('trailing-garbage\n')
      lateOutChild.stdout.end()
    }, 15)
    const lateOutRes = await lateOutPromise
    expect(lateOutRes.exited).toBe(true)
    expect(lateOutRes.stdout).toContain('trailing-garbage')

    /* 5. Stdout overflow (> 32 KiB padding before valid JSON) explicitly sets overflow=true! */
    const overChild = createInertChild()
    const overPromise = runRecoveryHelperProcess(sealed, [], [], 500, undefined, () => overChild.child)
    overChild.stdout.write(`${' '.repeat(33_000)}${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    overChild.finishClose(0)
    const overRes = await overPromise
    expect(overRes.exited).toBe(true)
    expect(overRes.overflow).toBe(true)

    /* 6. Premature stdout close (silent destroy before end), stdout read error (zero unhandled error),
       and repeated async child errors (no throw) MUST reject incomplete output cleanly! */
    const silentPremature = createInertChild()
    const silentPrematureP = runRecoveryHelperProcess(sealed, [], [], 500, undefined, () => silentPremature.child)
    silentPremature.stdout.write(`${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    silentPremature.finishExit(0)
    silentPremature.stdout.destroy()
    const silentPrematureRes = await silentPrematureP
    expect(silentPrematureRes.exited).toBe(true)
    expect(silentPrematureRes.overflow).toBe(true)

    const errStreamChild = createInertChild()
    const errStreamP = runRecoveryHelperProcess(sealed, [], [], 500, undefined, () => errStreamChild.child)
    errStreamChild.stdout.write(`${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    errStreamChild.finishExit(0)
    errStreamChild.stdout.destroy(new Error('simulated EIO read error'))
    const errStreamRes = await errStreamP
    expect(errStreamRes.exited).toBe(true)
    expect(errStreamRes.overflow).toBe(true)

    const repeatErrChild = createInertChild({
      onKill: (sig, h) => {
        if (sig === 'SIGTERM') {
          h.emit('error', new Error('first synthetic async error'))
          h.emit('error', new Error('second synthetic async error'))
        }
      },
    })
    const repeatErrAc = new AbortController()
    const repeatErrP = runRecoveryHelperProcess(sealed, [], [], 500, repeatErrAc.signal, () => repeatErrChild.child)
    repeatErrAc.abort()
    const repeatErrRes = await repeatErrP
    expect(repeatErrRes.exited).toBe(false)
    expect(repeatErrChild.signals).toEqual(['SIGTERM', 'SIGKILL'])

    const cleanEndChild = createInertChild()
    const cleanEndP = runRecoveryHelperProcess(sealed, [], [], 500, undefined, () => cleanEndChild.child)
    cleanEndChild.stdout.write(`${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    cleanEndChild.stdout.end()
    cleanEndChild.finishExit(0)
    const cleanEndRes = await cleanEndP
    expect(cleanEndRes.exited).toBe(true)
    expect(cleanEndRes.overflow).toBe(false)
    expect(cleanEndRes.exitCode).toBe(0)

    /* 7. Delayed stdout close after exit hits shared deadline -> exited=true (lease releasable) & overflow=true (output rejected). */
    const hungOutChild = createInertChild()
    const hungOutPromise = runRecoveryHelperProcess(sealed, [], [], 60, undefined, () => hungOutChild.child)
    hungOutChild.stdout.write(`${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`)
    hungOutChild.finishExit(0)
    const hungOutRes = await hungOutPromise
    expect(hungOutRes.exited).toBe(true)
    expect(hungOutRes.overflow).toBe(true)

    /* 7. Host runRecoveryCheck retains lease ownership while unresolved child is live and releases ONLY on lateExit! */
    const home = await makeTempDir()
    const appData = join(home, 'app-data')
    await mkdir(appData, { recursive: true })
    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const sid = SessionId('sess-rec-retain-1')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: sid,
      createdAtMs: 1000,
      appDisplayName: 'Retain Ownership Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4444, startTimeMs: 123456, bundleId: 'dev.octopus.two-window' },
    })
    writer.persistPrepared({
      actionId: 'act-retain-1',
      sessionId: sid,
      toolCallId: 'tc-retain-1',
      fieldLabel: 'Notes',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/fixtureA',
      controlIdentifier: 'notes-field',
      sanitizedEvidence: 'prep',
      createdAtMs: 1001,
      updatedAtMs: 1001,
    })
    writer.markTaskTeardownConfirmed(sid)
    writer.close()

    let resolveLate!: () => void
    let lateExitPromise = new Promise<void>((r) => { resolveLate = r })
    let retryCount = 0
    let runnerMode: 'hang' | 'overflow' | 'ok' = 'hang'
    const svc = new DesktopAssistService({}, [], {
      execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
      runRecoveryHelper: async () => {
        if (runnerMode === 'hang') {
          return {
            exitCode: -1,
            stdout: '',
            exited: false,
            overflow: true,
            lateExit: lateExitPromise,
            retryKill: () => { retryCount += 1 },
          }
        }
        if (runnerMode === 'overflow') {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: false })}\n`,
            exited: true,
            overflow: true,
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

    /* Deterministic fake-clock proof: bounded retry count before cap, hard cap at 20, lease held until lateExit,
       and zero retries after lateExit (msg_a2782e77dc51). Keep setImmediate real so real fs.close() finishes cleanly. */
    const flushRealIo = async (): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((r) => { setImmediate(r) })
      }
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: 'act-retain-1' })).toEqual({ status: 'unavailable' })
      expect(retryCount).toBe(0)

      /* Count before cap (4 ticks at 250 ms = 1000 ms) while lease remains held and blocks overlapping recovery. */
      await vi.advanceTimersByTimeAsync(1_000)
      expect(retryCount).toBe(4)
      runnerMode = 'ok'
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: 'act-retain-1' })).toEqual({ status: 'unavailable' })

      /* Bounded retry cap stops strictly at 20 retries and never grows past cap. */
      await vi.advanceTimersByTimeAsync(5_000)
      expect(retryCount).toBe(20)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(retryCount).toBe(20)

      /* Lease releases only once lateExit resolves and real fs.close finishes. */
      resolveLate()
      await flushRealIo()

      /* Second hang run proves lateExit stops retries immediately with zero further retries afterward. */
      retryCount = 0
      lateExitPromise = new Promise<void>((r) => { resolveLate = r })
      runnerMode = 'hang'
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: 'act-retain-1' })).toEqual({ status: 'unavailable' })
      await vi.advanceTimersByTimeAsync(500)
      expect(retryCount).toBe(2)
      resolveLate()
      await flushRealIo()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(retryCount).toBe(2)

      runnerMode = 'overflow'
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: 'act-retain-1' })).toEqual({ status: 'unavailable' })
      runnerMode = 'ok'
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: 'act-retain-1' })).toEqual({ status: 'checked', empty: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cleans up both stdin listeners symmetrically before callbacks across end, close, failed reinspection, and pending-probe disposal', async () => {
    const sealed = deriveSealedAppBundlePaths('/Applications/octopus_DSH.app/Contents/Resources/resources/node')
    expect(sealed).toBeDefined()
    if (sealed === undefined) return

    class MockProbeChild extends EventEmitter implements LivenessProbeChildHandle {
      readonly stdout = new PassThrough()
      readonly kills: string[] = []
      exitCode: number | null = null
      signalCode: NodeJS.Signals | null = null

      kill(sig?: NodeJS.Signals | number): boolean {
        this.kills.push(String(sig ?? 'SIGTERM'))
        this.signalCode = 'SIGKILL'
        return true
      }

      emitExit(code: number): void {
        this.exitCode = code
        this.emit('exit', code, null)
      }
    }

    const makeMockProbeChild = () => {
      const child = new MockProbeChild()
      return {
        child,
        stdout: child.stdout,
        kills: child.kills,
        emitExit: (code: number) => { child.emitExit(code) },
      }
    }

    const createChannel = (opts?: {
      readonly stdin?: EventEmitter
      readonly spawnProbe?: () => LivenessProbeChildHandle
      readonly inspectAncestor?: () => ProcessIdentityProbe | undefined
      readonly heartbeatMs?: number
    }) => {
      const stdin = opts?.stdin ?? new EventEmitter()
      const ch = createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, opts?.heartbeatMs ?? 200, {
        findAncestor: () => ({ pid: 7777, startTime: 'Mon Dec 22 00:00:00 2026' }),
        helperExists: () => true,
        runInitialProbe: () => ({ status: 0, stdout: JSON.stringify({ ok: true, pid: 7777 }) }),
        spawnProbe: () => (opts?.spawnProbe ? opts.spawnProbe() : makeMockProbeChild().child),
        inspectAncestor: () => (opts?.inspectAncestor
          ? opts.inspectAncestor()
          : {
            alive: true,
            pid: 7777,
            pgid: 7777,
            startTime: 'Mon Dec 22 00:00:00 2026',
            executablePath: sealed.tauriExecutablePath,
            codeSignValid: true,
          }),
        stdin,
      })
      return { ch, stdin }
    }

    /* 1. stdin 'end' removes BOTH 'end' and 'close' listeners BEFORE close callback runs and fires exactly once! */
    const endCase = createChannel()
    expect(endCase.ch).toBeDefined()
    expect(endCase.stdin.listenerCount('end')).toBe(1)
    expect(endCase.stdin.listenerCount('close')).toBe(1)
    let endCloses = 0
    let listenersDuringEndCb = -1
    endCase.ch?.onShellClosed(() => {
      endCloses += 1
      listenersDuringEndCb = endCase.stdin.listenerCount('end') + endCase.stdin.listenerCount('close')
    })
    endCase.stdin.emit('end')
    endCase.stdin.emit('close')
    endCase.ch?.dispose?.()
    expect(endCloses).toBe(1)
    expect(listenersDuringEndCb).toBe(0)
    expect(endCase.stdin.listenerCount('end')).toBe(0)
    expect(endCase.stdin.listenerCount('close')).toBe(0)

    /* 2. stdin 'close' removes BOTH 'end' and 'close' listeners BEFORE close callback runs and fires exactly once! */
    const closeCase = createChannel()
    let closeCloses = 0
    let listenersDuringCloseCb = -1
    closeCase.ch?.onShellClosed(() => {
      closeCloses += 1
      listenersDuringCloseCb = closeCase.stdin.listenerCount('end') + closeCase.stdin.listenerCount('close')
    })
    closeCase.stdin.emit('close')
    closeCase.stdin.emit('end')
    closeCase.ch?.dispose?.()
    expect(closeCloses).toBe(1)
    expect(listenersDuringCloseCb).toBe(0)
    expect(closeCase.stdin.listenerCount('end')).toBe(0)
    expect(closeCase.stdin.listenerCount('close')).toBe(0)

    /* 3. Failed reinspection after probe exit removes BOTH listeners BEFORE close callback and fires once! */
    const reinspectProbe = makeMockProbeChild()
    const reinspectCase = createChannel({
      heartbeatMs: 100,
      spawnProbe: () => reinspectProbe.child,
      inspectAncestor: () => undefined,
    })
    let reinspectCloses = 0
    let listenersDuringReinspectCb = -1
    reinspectCase.ch?.onShellClosed(() => {
      reinspectCloses += 1
      listenersDuringReinspectCb = reinspectCase.stdin.listenerCount('end') + reinspectCase.stdin.listenerCount('close')
    })
    await new Promise(r => setTimeout(r, 130))
    reinspectProbe.emitExit(1)
    reinspectCase.ch?.dispose?.()
    expect(reinspectCloses).toBe(1)
    expect(listenersDuringReinspectCb).toBe(0)
    expect(reinspectCase.stdin.listenerCount('end')).toBe(0)
    expect(reinspectCase.stdin.listenerCount('close')).toBe(0)

    /* 4. dispose() with pending probe kills pending probe, removes BOTH listeners, fires 0 close events, and ignores late exit! */
    const pendingProbe = makeMockProbeChild()
    const disposeCase = createChannel({
      heartbeatMs: 100,
      spawnProbe: () => pendingProbe.child,
    })
    let disposeCloses = 0
    disposeCase.ch?.onShellClosed(() => { disposeCloses += 1 })
    await new Promise(r => setTimeout(r, 130))
    disposeCase.ch?.dispose?.()
    pendingProbe.emitExit(1)
    expect(pendingProbe.kills).toEqual(['SIGKILL'])
    expect(disposeCloses).toBe(0)
    expect(disposeCase.stdin.listenerCount('end')).toBe(0)
    expect(disposeCase.stdin.listenerCount('close')).toBe(0)
  })

  it('requires locally available executable production helper before reporting selected or orphan recoveryEligible (round2 finding 2)', async () => {
    const root = await makeTempDir()
    const home = join(root, 'home')
    const appData = join(root, 'app-data')
    const sessionsDir = join(home, 'sessions', '_no-cwd')
    const appRoot = join(root, 'OctopusAvail.app')
    const nodePath = join(appRoot, 'Contents/Resources/resources/node')
    const helperPath = join(appRoot, 'Contents/Helpers/octopus-assist-helper')
    await mkdir(appData, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(join(appRoot, 'Contents/Resources/resources'), { recursive: true })
    await writeFile(nodePath, '#!/bin/sh\nexit 0\n', 'utf8')

    const presentSid = SessionId('sess-avail-present-1')
    const orphanSid = SessionId('sess-avail-orphan-1')
    await writeFile(
      join(sessionsDir, `${presentSid}.jsonl`),
      `${JSON.stringify({ version: 4, id: presentSid, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID })}\n`,
    )
    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    for (const sid of [presentSid, orphanSid]) {
      writer.recordTaskStart({
        sessionId: sid,
        createdAtMs: 1000,
        appDisplayName: `Avail ${sid}`,
        mode: 'edit',
        teardownConfirmed: false,
        targetAppInstance: { pid: 4444, startTimeMs: 123456, bundleId: 'dev.octopus.two-window' },
      })
      writer.persistPrepared({
        actionId: `act-${sid}`,
        sessionId: sid,
        toolCallId: `tc-${sid}`,
        fieldLabel: 'Amount',
        windowRef: 'win_0_r1',
        controlRef: 'ctrl_1',
        documentId: 'file:///tmp/fixtureA',
        controlIdentifier: 'amount-field',
        sanitizedEvidence: 'prep',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })
      writer.markTaskTeardownConfirmed(sid)
    }
    writer.close()

    /* Production path (no runRecoveryHelper override) with verified ancestry! */
    const prodSvc = new DesktopAssistService({}, [], {
      execPath: () => nodePath,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
    })

    /* 1. Missing helper -> BOTH selected and orphan return recoveryEligible: false, runRecoveryCheck returns unavailable! */
    const missingSel = await prodSvc.readRecoveryActions({ kind: 'session', sessionId: presentSid })
    const missingOrph = await prodSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(missingSel.status === 'ok' && missingSel.actions[0]?.recoveryEligible).toBe(false)
    expect(missingOrph.status === 'ok' && missingOrph.actions[0]?.recoveryEligible).toBe(false)
    expect(await prodSvc.runRecoveryCheck({ sessionId: presentSid, actionId: `act-${presentSid}` }))
      .toEqual({ status: 'unavailable' })

    /* 2. Directory at helperPath -> recoveryEligible: false on both! */
    await mkdir(helperPath, { recursive: true })
    const dirSel = await prodSvc.readRecoveryActions({ kind: 'session', sessionId: presentSid })
    const dirOrph = await prodSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(dirSel.status === 'ok' && dirSel.actions[0]?.recoveryEligible).toBe(false)
    expect(dirOrph.status === 'ok' && dirOrph.actions[0]?.recoveryEligible).toBe(false)
    await rm(helperPath, { recursive: true, force: true })

    /* 3. Non-executable regular file (0o644) -> recoveryEligible: false on both and runRecoveryCheck unavailable! */
    await writeFile(helperPath, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    const nonExecSel = await prodSvc.readRecoveryActions({ kind: 'session', sessionId: presentSid })
    const nonExecOrph = await prodSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(nonExecSel.status === 'ok' && nonExecSel.actions[0]?.recoveryEligible).toBe(false)
    expect(nonExecOrph.status === 'ok' && nonExecOrph.actions[0]?.recoveryEligible).toBe(false)
    expect(await prodSvc.runRecoveryCheck({ sessionId: presentSid, actionId: `act-${presentSid}` }))
      .toEqual({ status: 'unavailable' })

    /* 4. Executable regular file (0o755) -> recoveryEligible: true on BOTH selected and orphaned! */
    await chmod(helperPath, 0o755)
    const execSel = await prodSvc.readRecoveryActions({ kind: 'session', sessionId: presentSid })
    const execOrph = await prodSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(execSel.status === 'ok' && execSel.actions[0]?.recoveryEligible).toBe(true)
    expect(execOrph.status === 'ok' && execOrph.actions[0]?.recoveryEligible).toBe(true)

    /* 5. Injected test runner remains possible without an on-disk helper binary! */
    await rm(helperPath, { force: true })
    const injectedSvc = new DesktopAssistService({}, [], {
      execPath: () => nodePath,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => home,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
      runRecoveryHelper: async () => ({
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, status: 'checked', empty: true })}\n`,
        exited: true,
      }),
    })
    const injSel = await injectedSvc.readRecoveryActions({ kind: 'session', sessionId: presentSid })
    expect(injSel.status === 'ok' && injSel.actions[0]?.recoveryEligible).toBe(true)
    expect(await injectedSvc.runRecoveryCheck({ sessionId: presentSid, actionId: `act-${presentSid}` }))
      .toEqual({ status: 'checked', empty: true })
  })
})

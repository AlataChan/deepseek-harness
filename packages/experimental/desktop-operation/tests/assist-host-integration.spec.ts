import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
} from '../src/assist-config.ts'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type CarrierShellLivenessChannel,
  type DesktopAssistHostOps,
} from '../src/assist-host.ts'
import { DESKTOP_ASSIST_PRESET_ID } from '../src/assist-service.ts'
import {
  activeTeardownPath,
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
    const enabledPolicy = {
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
    }
    const makeOps = (overrides: Partial<DesktopAssistHostOps> = {}): DesktopAssistHostOps => ({
      execPath: () => fakeNode,
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => root,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: makeFakeTeardownOps(),
      verifyCarrierAncestry: () => true,
      ...overrides,
    })

    /* 1. Default-off policy refuses immediately. */
    const defaultOff = new DesktopAssistService({}, [], makeOps())
    expect(await defaultOff.launchTask(baseReq)).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })

    /* 2. Unsealed non-.app Node refuses. */
    const unsealed = new DesktopAssistService(enabledPolicy, [], makeOps({ execPath: () => '/usr/bin/node' }))
    expect(await unsealed.launchTask(baseReq)).toMatchObject({ ok: false, code: 'UNSEALED_RUNTIME' })

    /* 3. Unverified carrier ancestry refuses. */
    const badAncestry = new DesktopAssistService(enabledPolicy, [], makeOps({ verifyCarrierAncestry: () => false }))
    expect(await badAncestry.launchTask(baseReq)).toMatchObject({ ok: false, code: 'CARRIER_ANCESTRY_UNVERIFIED' })

    /* 4. Missing authentic upstream Tauri shell liveness channel refuses fail-closed (never forges pongs!). */
    const noLiveness = new DesktopAssistService(enabledPolicy, [], makeOps())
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
    const blockedByCorrupt = new DesktopAssistService(enabledPolicy, [], makeOps({ shellLivenessChannel: fakeChannel }))
    expect(await blockedByCorrupt.launchTask(baseReq)).toMatchObject({
      ok: false,
      code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
    })
  })
})

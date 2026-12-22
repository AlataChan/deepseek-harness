import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  evaluateInteractiveAssistScenarios,
  inspectInstalledBuildIdentity,
  launchOwnedDisposableTwoWindowFixture,
  parseAssistVerifyCliArgs,
  parseDisplayTopologyJson,
  QUALIFICATION_FIXTURE_APP_NAME,
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_FIXTURE_DOCUMENTS,
  QUALIFICATION_SCENARIO_IDS,
  type OwnedFixtureChildLike,
} from './assist-p0-qualification-runner.mjs'
import { buildAssistHelper, createReadinessManifestMetadata } from './build-assist-helper.mjs'
import {
  INTERACTIVE_ASSIST_CASE_IDS,
  NONINTERACTIVE_ASSIST_CASE_IDS,
} from './verify-desktop-operation-macos-installed.mjs'

const VALID_CDHASH = '0123456789abcdef0123456789abcdef01234567'

function makeOwnedChild(
  pid: number,
  onKill?: (sig: string) => void,
): {
  readonly child: OwnedFixtureChildLike
  readonly stdout: EventEmitter
  readonly emitter: EventEmitter
  readonly setExitCode: (code: number) => void
} {
  const emitter = new EventEmitter()
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const state: { exitCode: number | null; signalCode: string | null } = {
    exitCode: null,
    signalCode: null,
  }
  const once: OwnedFixtureChildLike['once'] = (
    event: 'error' | 'exit',
    listener: ((err: Error) => void) | ((code: number | null, signal: string | null) => void),
  ) => emitter.once(event, listener)
  const child: OwnedFixtureChildLike = {
    pid,
    stdout,
    stderr,
    get exitCode() { return state.exitCode },
    get signalCode() { return state.signalCode },
    once,
    kill(sig = 'SIGTERM') {
      state.signalCode = sig
      onKill?.(sig)
      queueMicrotask(() => { emitter.emit('exit', null, sig) })
      return true
    },
  }
  return {
    child,
    stdout,
    emitter,
    setExitCode: (code: number) => { state.exitCode = code },
  }
}

describe('Octopus P0 operator qualification runner & readiness manifest inputs', () => {
  const scratchDirs: string[] = []

  afterAll(() => {
    for (const d of scratchDirs) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('preserves exact 14 smoke IDs and 6 interactive line-266 IDs', () => {
    expect(NONINTERACTIVE_ASSIST_CASE_IDS).toHaveLength(14)
    expect(INTERACTIVE_ASSIST_CASE_IDS).toHaveLength(6)
    expect([...INTERACTIVE_ASSIST_CASE_IDS]).toEqual([...QUALIFICATION_SCENARIO_IDS])
  })

  it('parses CLI flags strictly and rejects unknown, mock, or incompatible options', () => {
    const firstScenarioId = QUALIFICATION_SCENARIO_IDS[0]
    expect(firstScenarioId).toBeDefined()
    if (firstScenarioId === undefined) throw new Error('expected at least one scenario ID')

    expect(parseAssistVerifyCliArgs(['/tmp/octopus_DSH.app'])).toEqual({
      mode: 'cua',
      appTarget: '/tmp/octopus_DSH.app',
      fixtureSigningTeam: 'adhoc',
    })
    expect(parseAssistVerifyCliArgs(['--assist-smoke', '/tmp/octopus_DSH.app'])).toEqual({
      mode: 'assist-smoke',
      appTarget: '/tmp/octopus_DSH.app',
      fixtureSigningTeam: 'adhoc',
    })
    expect(parseAssistVerifyCliArgs(['--assist-only', '/tmp/octopus_DSH.app'])).toEqual({
      mode: 'assist-only',
      appTarget: '/tmp/octopus_DSH.app',
      fixtureSigningTeam: 'adhoc',
    })
    expect(
      parseAssistVerifyCliArgs([
        '--assist-qualify',
        '--scenario',
        'line266-human-origin-native-start-and-two-window-edit',
        '--fixture-signing-team',
        'TEAM123456',
        '/tmp/octopus_DSH.app',
      ]),
    ).toEqual({
      mode: 'assist-qualify',
      appTarget: '/tmp/octopus_DSH.app',
      scenarioId: 'line266-human-origin-native-start-and-two-window-edit',
      fixtureSigningTeam: 'TEAM123456',
    })

    expect(() => parseAssistVerifyCliArgs(['--assist-smoke', '--assist-only', '/tmp/a.app'])).toThrow(/Incompatible flags/)
    expect(() => parseAssistVerifyCliArgs(['--assist-only', '--assist-qualify', '/tmp/a.app'])).toThrow(/Incompatible flags/)
    expect(() => parseAssistVerifyCliArgs(['--assist-only', '--scenario', firstScenarioId, '/tmp/a.app'])).toThrow(/only valid with --assist-qualify/)
    expect(() => parseAssistVerifyCliArgs(['--assist-qualify', '--scenario', 'fake', '/tmp/a.app'])).toThrow(/Invalid --scenario/)
    expect(() => parseAssistVerifyCliArgs(['--assist-qualify', '--mock-pass', '/tmp/a.app'])).toThrow(/Unknown or unsupported option/)
    expect(() => parseAssistVerifyCliArgs(['--assist-qualify', '--events-file', '/tmp/e.jsonl', '/tmp/a.app'])).toThrow(/Unknown or unsupported option/)
    expect(() => parseAssistVerifyCliArgs(['--assist-qualify'])).toThrow(/Usage:/)
  })

  it('builds immutable readiness manifest metadata pinned to disposable fixture and forbids combining with --allow-test-harness', () => {
    const meta = createReadinessManifestMetadata('adhoc')
    expect(meta.sealedDiagnosticProfile).toBe('p0-two-window-fixture-v1')
    expect(meta.sealedPolicy.guideEnabled).toBe(true)
    expect(meta.sealedPolicy.editEnabled).toBe(true)
    expect(meta.sealedPolicy.imageAssistEnabled).toBe(false)
    expect(meta.sealedPolicy.editAllowlist.every(r => r.bundleId === QUALIFICATION_FIXTURE_BUNDLE_ID && r.minVersion === '1.0' && r.maxVersion === '1.0')).toBe(true)
    expect(meta.sealedPolicy.approvedRoutes).toEqual([
      {
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        allowLoopbackHttp: false,
      },
    ])

    expect(() => createReadinessManifestMetadata('')).toThrow(/non-empty/)
    expect(() => buildAssistHelper('/tmp/unused', [], '/tmp/unused', {
      allowTestHarness: true,
      readinessDiagnosticSealedPolicy: true,
    })).toThrow(/Cannot combine --readiness-diagnostic-sealed-policy with --allow-test-harness/)
  })

  it('parses macOS SPDisplaysDataType JSON topology accurately without manufacturing displays', () => {
    const dual = parseDisplayTopologyJson(JSON.stringify({
      SPDisplaysDataType: [{
        spdisplays_ndrvs: [
          { _spdisplays_displayID: '1', _spdisplays_pixels: '3024 x 1964' },
          { _name: 'Studio Display', _spdisplays_resolution: '5120 x 2880' },
        ],
      }],
    }))
    expect(dual).toEqual([
      { displayId: '1', width: 3024, height: 1964 },
      { displayId: 'Studio Display#2', width: 5120, height: 2880 },
    ])
    expect(parseDisplayTopologyJson('not-json')).toEqual([])
  })

  it('inspects installed build identity from Info.plist, codesign CDHash, seal output, and manifest', () => {
    const runSync = vi.fn((cmd: string) => {
      if (cmd === '/usr/bin/codesign') {
        return { status: 0, stdout: '', stderr: `Executable=/tmp/helper\nCDHash=${VALID_CDHASH}\n` }
      }
      return {
        status: 0,
        stdout: JSON.stringify({ ok: true, manifestOk: true, allowTestHarness: false }),
        stderr: '',
      }
    })
    const readText = vi.fn((p: string) => {
      if (p.endsWith('Info.plist')) {
        return '<key>CFBundleShortVersionString</key><string>0.2.1</string><key>CFBundleVersion</key><string>99</string>'
      }
      return JSON.stringify({ schemaVersion: 1, sealedDiagnosticProfile: 'p0-two-window-fixture-v1', files: {} })
    })

    const identity = inspectInstalledBuildIdentity({
      appPath: '/tmp/octopus_DSH.app',
      helperBin: '/tmp/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
      manifestPath: '/tmp/octopus_DSH.app/Contents/Resources/resources/assist/manifest.json',
      signingMode: 'internal-adhoc',
      runSync,
      readText,
    })
    expect(identity).toEqual({
      appVersion: '0.2.1 (99)',
      signingMode: 'internal-adhoc',
      helperCdHash: VALID_CDHASH,
      allowTestHarness: false,
      manifestVerified: true,
      readinessProfilePresent: true,
    })
  })

  it('keeps unattended --assist-only skipping all 6 scenarios truthfully and gates --assist-qualify fail-closed', async () => {
    const baseCtx = {
      app: '/tmp/octopus_DSH.app',
      helperBin: '/tmp/octopus_DSH.app/Contents/Helpers/octopus-assist-helper',
      manifestPath: '/tmp/octopus_DSH.app/Contents/Resources/resources/assist/manifest.json',
      harnessNm: '/tmp/octopus_DSH.app/Contents/Resources/resources/harness/node_modules',
      signingMode: 'internal-adhoc' as const,
      probe: { ok: true, permissions: { accessibility: true, inputMonitoring: true, screenRecording: false } },
      probeDisplays: () => [{ displayId: '1', width: 2560, height: 1440 }],
    }

    const unattended = await evaluateInteractiveAssistScenarios({ ...baseCtx, operatorQualification: false })
    expect(unattended).toHaveLength(6)
    expect(unattended.every(r => r.status === 'skipped' && r.required)).toBe(true)
    expect(unattended[0]?.detail).toContain('field_write')
    expect(unattended[5]?.detail).toContain('manual_user_edit')
    expect(JSON.stringify(unattended)).not.toContain('conditional_write_applied')

    const harnessBuild = await evaluateInteractiveAssistScenarios({
      ...baseCtx,
      operatorQualification: true,
      isInteractiveTty: true,
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: true,
        manifestVerified: true,
        readinessProfilePresent: true,
      }),
    })
    expect(harnessBuild.every(r => r.status === 'failed')).toBe(true)

    const nonTty = await evaluateInteractiveAssistScenarios({
      ...baseCtx,
      operatorQualification: true,
      isInteractiveTty: false,
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: false,
        manifestVerified: true,
        readinessProfilePresent: true,
      }),
    })
    expect(nonTty.every(r => r.status === 'skipped')).toBe(true)

    const prodDefaultOff = await evaluateInteractiveAssistScenarios({
      ...baseCtx,
      operatorQualification: true,
      isInteractiveTty: true,
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: false,
        manifestVerified: true,
        readinessProfilePresent: false,
      }),
    })
    expect(prodDefaultOff.every(r => r.status === 'skipped' && r.detail.includes('default-off production manifest'))).toBe(true)

    const runController = vi.fn(async ({ scenarioIds }: { scenarioIds: readonly string[] }) =>
      scenarioIds.map(id => ({ id, required: true as const, status: 'passed' as const, detail: 'verified' })),
    )
    const qualified = await evaluateInteractiveAssistScenarios({
      ...baseCtx,
      operatorQualification: true,
      scenarioId: 'line266-human-origin-native-start-and-two-window-edit',
      isInteractiveTty: true,
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: false,
        manifestVerified: true,
        readinessProfilePresent: true,
      }),
      runController,
    })
    expect(runController).toHaveBeenCalledTimes(1)
    expect(qualified).toEqual([
      {
        id: 'line266-human-origin-native-start-and-two-window-edit',
        required: true,
        status: 'passed',
        detail: 'verified',
      },
    ])
  })

  it('bounds fixture args, parses segmented READY matching child.pid, verifies codesign/lipo/state, and always reaps', async () => {
    await expect(launchOwnedDisposableTwoWindowFixture({ delayedAxMs: -1 })).rejects.toThrow(/Invalid delayedAxMs/)
    await expect(launchOwnedDisposableTwoWindowFixture({ delayedAxMs: 5001 })).rejects.toThrow(/Invalid delayedAxMs/)

    const makeSpawnSyncMock = (teamLine = 'TeamIdentifier=not set') => vi.fn((cmd: string, args: readonly string[]) => {
      if (cmd === 'swiftc') {
        const outIdx = args.indexOf('-o')
        const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined
        if (outPath !== undefined) {
          writeFileSync(outPath, '#!/bin/sh\n')
        }
        return { status: 0, stdout: '', stderr: '' }
      }
      if (cmd === '/usr/bin/lipo') {
        return { status: 0, stdout: 'arm64\n', stderr: '' }
      }
      if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
        return {
          status: 0,
          stdout: '',
          stderr: `Identifier=${QUALIFICATION_FIXTURE_BUNDLE_ID}\n${teamLine}\n`,
        }
      }
      if (cmd === '/bin/ps') {
        return { status: 0, stdout: 'Mon Dec 22 11:00:00 2026\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    })

    /* 1. Segmented READY chunks ("READY 32" + "10\n") match child.pid=3210; real codesign team & live state.json populated. */
    const signalsSent: string[] = []
    let capturedArgs: readonly string[] = []
    const spawnSegmented = vi.fn((_exe: string, args: readonly string[]) => {
      capturedArgs = args
      const stateIdx = args.indexOf('--state-file')
      const statePath = stateIdx >= 0 ? args[stateIdx + 1] : undefined
      if (statePath !== undefined) {
        writeFileSync(statePath, JSON.stringify({
          pid: 3210,
          secureReadCounter: 0,
          deptValue: '',
          contactValue: '',
          documents: [...QUALIFICATION_FIXTURE_DOCUMENTS],
        }))
      }
      const handle = makeOwnedChild(3210, (sig) => { signalsSent.push(sig) })
      queueMicrotask(() => {
        handle.stdout.emit('data', Buffer.from('READY 32'))
        handle.stdout.emit('data', Buffer.from('10\n'))
      })
      return handle.child
    })

    const handle = await launchOwnedDisposableTwoWindowFixture({
      delayedAxMs: 150,
      spawnSyncFn: makeSpawnSyncMock('TeamIdentifier=not set'),
      spawnFn: spawnSegmented,
    })
    expect(handle.pid).toBe(3210)
    expect(handle.probe.arch).toBe('arm64')
    expect(handle.probe.bundleId).toBe(QUALIFICATION_FIXTURE_BUNDLE_ID)
    expect(handle.probe.signingTeam).toBe('adhoc')
    expect(handle.probe.codeSignValid).toBe(true)
    expect(handle.probe.documents).toEqual([...QUALIFICATION_FIXTURE_DOCUMENTS])
    expect(await handle.readState()).toEqual({
      pid: 3210,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [...QUALIFICATION_FIXTURE_DOCUMENTS],
    })
    expect(capturedArgs).toContain('--delayed-ax-ms')
    expect(capturedArgs).toContain('150')

    const eventDir = handle.eventLogPath
    await handle.terminateAndJoin(100)
    expect(signalsSent).toEqual(['SIGTERM'])
    expect(existsSync(eventDir)).toBe(false)

    /* 2. Mismatched READY PID (child.pid=3210 vs "READY 8765\n") fails closed and kills child! */
    const mismatchKills: string[] = []
    await expect(
      launchOwnedDisposableTwoWindowFixture({
        spawnSyncFn: makeSpawnSyncMock(),
        spawnFn: () => {
          const mismatch = makeOwnedChild(3210, (sig) => { mismatchKills.push(sig) })
          queueMicrotask(() => { mismatch.stdout.emit('data', Buffer.from('READY 8765\n')) })
          return mismatch.child
        },
      }),
    ).rejects.toThrow(/READY PID 8765 does not match child\.pid 3210/)
    expect(mismatchKills).toEqual(['SIGKILL'])

    /* 3. Pre-built fixtureAppPath + missing state.json returns undefined (NEVER 0) and empty documents. */
    const prebuiltRoot = mkdtempSync(join(tmpdir(), 'octopus-prebuilt-fixture-'))
    scratchDirs.push(prebuiltRoot)
    const prebuiltApp = join(prebuiltRoot, `${QUALIFICATION_FIXTURE_APP_NAME}.app`)
    mkdirSync(join(prebuiltApp, 'Contents/MacOS'), { recursive: true })
    const prebuiltHandle = await launchOwnedDisposableTwoWindowFixture({
      fixtureAppPath: prebuiltApp,
      spawnSyncFn: makeSpawnSyncMock('TeamIdentifier=TEAM999999'),
      spawnFn: () => {
        const owned = makeOwnedChild(4444)
        queueMicrotask(() => { owned.stdout.emit('data', Buffer.from('READY 4444\n')) })
        return owned.child
      },
    })
    expect(prebuiltHandle.probe.signingTeam).toBe('TEAM999999')
    expect(prebuiltHandle.probe.documents).toEqual([])
    expect(await prebuiltHandle.readState()).toBeUndefined()
    await prebuiltHandle.terminateAndJoin(100)

    /* 4. Failure during early fixture exit still cleans up scratch cleanly. */
    const failingSpawn = vi.fn(() => {
      const owned = makeOwnedChild(5555)
      queueMicrotask(() => {
        owned.setExitCode(2)
        owned.emitter.emit('exit', 2, null)
      })
      return owned.child
    })
    await expect(
      launchOwnedDisposableTwoWindowFixture({
        spawnSyncFn: makeSpawnSyncMock(),
        spawnFn: failingSpawn,
      }),
    ).rejects.toThrow(/exited early/)

    /* 5. Verify standalone CLI default path against missing harness fails closed cleanly. */
    const emptyApp = mkdtempSync(join(tmpdir(), 'octopus-empty-app-'))
    scratchDirs.push(emptyApp)
    mkdirSync(join(emptyApp, 'Contents'), { recursive: true })
    const missingHarness = await evaluateInteractiveAssistScenarios({
      app: emptyApp,
      helperBin: join(emptyApp, 'Contents/Helpers/octopus-assist-helper'),
      manifestPath: join(emptyApp, 'Contents/Resources/resources/assist/manifest.json'),
      harnessNm: join(emptyApp, 'Contents/Resources/resources/harness/node_modules'),
      signingMode: 'internal-adhoc',
      probe: { ok: true, permissions: { accessibility: true, inputMonitoring: true, screenRecording: true } },
      operatorQualification: true,
      isInteractiveTty: true,
      probeDisplays: () => [],
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: false,
        manifestVerified: true,
        readinessProfilePresent: true,
      }),
    })
    expect(missingHarness.every(r => r.status === 'failed' && r.detail.includes('missing sealed desktop-operation library'))).toBe(true)

    /* 6. Verify default --assist-qualify loads installed library and invokes createReadinessQualificationController. */
    const wiredApp = mkdtempSync(join(tmpdir(), 'octopus-wired-app-'))
    scratchDirs.push(wiredApp)
    const wiredPkgLib = join(
      wiredApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
    )
    mkdirSync(wiredPkgLib, { recursive: true })
    writeFileSync(
      join(wiredPkgLib, 'index.js'),
      [
        'export const DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER = { marker: true }',
        'export const verifyDarwinCarrierAncestry = () => true',
        'export const createDarwinAxCarrierLivenessChannel = () => undefined',
        'export class DesktopAssistService {',
        '  constructor(_cfg, _legacy, ops) { this.ops = ops }',
        '}',
        'export function createReadinessQualificationController(service, opts) {',
        '  return {',
        '    async runScenario(id) {',
        '      return {',
        '        id,',
        '        required: true,',
        '        status: "skipped",',
        '        detail: `wired:${String(service.ops.verifyCarrierAncestry === verifyDarwinCarrierAncestry)}:${opts.signingMode}`,',
        '      }',
        '    },',
        '  }',
        '}',
        '',
      ].join('\n'),
    )
    const wiredRes = await evaluateInteractiveAssistScenarios({
      app: wiredApp,
      helperBin: join(wiredApp, 'Contents/Helpers/octopus-assist-helper'),
      manifestPath: join(wiredApp, 'Contents/Resources/resources/assist/manifest.json'),
      harnessNm: join(wiredApp, 'Contents/Resources/resources/harness/node_modules'),
      signingMode: 'internal-adhoc',
      scenarioId: 'line266-human-origin-native-start-and-two-window-edit',
      probe: { ok: true, permissions: { accessibility: true, inputMonitoring: true, screenRecording: true } },
      operatorQualification: true,
      isInteractiveTty: true,
      probeDisplays: () => [],
      inspectBuild: () => ({
        appVersion: '0.2.1',
        signingMode: 'internal-adhoc',
        helperCdHash: VALID_CDHASH,
        allowTestHarness: false,
        manifestVerified: true,
        readinessProfilePresent: true,
      }),
    })
    expect(wiredRes).toEqual([
      {
        id: 'line266-human-origin-native-start-and-two-window-edit',
        required: true,
        status: 'skipped',
        detail: 'wired:true:internal-adhoc',
      },
    ])
  })
})

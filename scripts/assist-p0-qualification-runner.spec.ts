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
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_SCENARIO_IDS,
} from './assist-p0-qualification-runner.mjs'
import { buildAssistHelper, createReadinessManifestMetadata } from './build-assist-helper.mjs'
import {
  INTERACTIVE_ASSIST_CASE_IDS,
  NONINTERACTIVE_ASSIST_CASE_IDS,
} from './verify-desktop-operation-macos-installed.mjs'

const VALID_CDHASH = '0123456789abcdef0123456789abcdef01234567'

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
    expect(() => parseAssistVerifyCliArgs(['--assist-only', '--scenario', QUALIFICATION_SCENARIO_IDS[0], '/tmp/a.app'])).toThrow(/only valid with --assist-qualify/)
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

    /* Unattended --assist-only returns all 6 skipped and references actual fixture events (NOT conditional_write_applied). */
    const unattended = await evaluateInteractiveAssistScenarios({ ...baseCtx, operatorQualification: false })
    expect(unattended).toHaveLength(6)
    expect(unattended.every(r => r.status === 'skipped' && r.required)).toBe(true)
    expect(unattended[0]?.detail).toContain('field_write')
    expect(unattended[5]?.detail).toContain('manual_user_edit')
    expect(JSON.stringify(unattended)).not.toContain('conditional_write_applied')

    /* --assist-qualify with --allow-test-harness build MUST fail closed! */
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

    /* --assist-qualify without interactive TTY MUST skip (never manufacture pass). */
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

    /* --assist-qualify against ordinary default-off production manifest MUST skip cleanly. */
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

    /* --assist-qualify with readiness manifest delegates to injected controller cleanly. */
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

  it('bounds disposable fixture args and always joins/reaps its owned child handle without raw process.kill', async () => {
    await expect(launchOwnedDisposableTwoWindowFixture({ delayedAxMs: -1 })).rejects.toThrow(/Invalid delayedAxMs/)
    await expect(launchOwnedDisposableTwoWindowFixture({ delayedAxMs: 5001 })).rejects.toThrow(/Invalid delayedAxMs/)

    const spawnSyncMock = vi.fn((cmd: string, args: readonly string[]) => {
      if (cmd === 'swiftc') {
        const outIdx = args.indexOf('-o')
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1], '#!/bin/sh\n')
        }
        return { status: 0, stdout: '', stderr: '' }
      }
      if (cmd === '/bin/ps') {
        return { status: 0, stdout: 'Mon Dec 22 11:00:00 2026\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    })

    const signalsSent: string[] = []
    let capturedArgs: readonly string[] = []
    const spawnMock = vi.fn((_exe: string, args: readonly string[]) => {
      capturedArgs = args
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill(sig: string) {
          signalsSent.push(sig)
          child.signalCode = sig
          queueMicrotask(() => child.emit('exit', null, sig))
          return true
        },
      })
      queueMicrotask(() => child.stdout.emit('data', Buffer.from('READY 4444\n')))
      return child
    })

    const handle = await launchOwnedDisposableTwoWindowFixture({
      delayedAxMs: 150,
      spawnSyncFn: spawnSyncMock,
      spawnFn: spawnMock,
    })
    expect(handle.pid).toBe(4444)
    expect(handle.probe.bundleId).toBe(QUALIFICATION_FIXTURE_BUNDLE_ID)
    expect(handle.probe.codeSignValid).toBe(true)
    expect(capturedArgs).toContain('--delayed-ax-ms')
    expect(capturedArgs).toContain('150')

    const eventDir = handle.eventLogPath
    await handle.terminateAndJoin(100)
    expect(signalsSent).toEqual(['SIGTERM'])
    expect(existsSync(eventDir)).toBe(false)

    /* Failure during early fixture exit still cleans up scratch cleanly. */
    const failingSpawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill: vi.fn(),
      })
      queueMicrotask(() => {
        child.exitCode = 2
        child.emit('exit', 2, null)
      })
      return child
    })
    await expect(
      launchOwnedDisposableTwoWindowFixture({
        spawnSyncFn: spawnSyncMock,
        spawnFn: failingSpawn,
      }),
    ).rejects.toThrow(/exited early/)

    /* Verify standalone CLI default path against missing harness fails closed cleanly. */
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
  })
})

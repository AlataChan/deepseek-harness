/**
 * Unit tests for `DesktopAssistRemote` (`desktopAssist` Typert Remote namespace)
 * and the on-demand setup, running-app probe grouping, window outline preview,
 * System Settings navigation, Finder reveal, active-run status/stop, and interactive
 * launch methods on `DesktopAssistService`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_ASSIST_POLICY_CONFIG } from '../src/assist-config.ts'
import {
  applyAssistHostEventToRunView,
  DesktopAssistService,
  inferQuickAppTargetFromTask,
  parseCodesignDisplayIdentity,
  type DesktopAssistHostOps,
} from '../src/assist-host.ts'
import { DesktopAssistRemote } from '../src/assist-remote.ts'
import { posixFsTeardownOps, type TeardownPlatformOps, type TeardownResult } from '../src/assist-teardown.ts'

function makeStubTeardownOps(): TeardownPlatformOps {
  return {
    ...posixFsTeardownOps,
    probeProcessGroupAlive: () => false,
    inspectProcess: () => undefined,
    waitpidNoHang: () => 'echild',
    signalProcess: () => 'esrch',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
  }
}

function makeHostOps(overrides: Partial<DesktopAssistHostOps> = {}): DesktopAssistHostOps {
  return {
    execPath: () => '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
    env: () => ({ OCTOPUS_APP_DATA: '/tmp/octopus-assist-remote-test' }),
    dshHome: () => '/tmp/dsh-assist-remote-test',
    platform: () => 'darwin',
    arch: () => 'arm64',
    teardownOps: makeStubTeardownOps(),
    verifyCarrierAncestry: () => true,
    shellLivenessChannel: {
      carrierKind: 'tauri-ax-probe',
      onVerifiedShellPong: () => () => {},
      onShellClosed: () => () => {},
    },
    inspectResponsibleBuild: paths => ({
      sealedBundleDetected: true,
      appBundlePath: paths.appRoot,
      signingMode: 'internal-adhoc',
      cdHash: 'abcdef0123456789',
    }),
    inspectTargetApp: () => ({ signingTeam: 'adhoc', version: '1.0' }),
    runHelperCli: (_helperPath, args) => {
      if (args[0] === '--probe') {
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            permissions: {
              accessibility: true,
              inputMonitoring: false,
              screenRecording: false,
            },
            windows: [
              {
                windowId: 101,
                pid: 4242,
                appName: 'TextEdit',
                bundleId: 'com.apple.TextEdit',
                title: '',
                order: 0,
                bounds: { x: 100, y: 80, width: 640, height: 420 },
              },
              {
                windowId: 102,
                pid: 4242,
                appName: 'TextEdit',
                bundleId: 'com.apple.TextEdit',
                title: '',
                order: 1,
                bounds: { x: 200, y: 120, width: 500, height: 340 },
              },
              {
                windowId: 103,
                pid: 4243,
                appName: 'octopus-assist-helper',
                bundleId: 'com.octopus.dsh.assist-helper',
                title: 'Helper',
                order: 2,
                bounds: { x: 10, y: 10, width: 200, height: 60 },
              },
              {
                windowId: 104,
                pid: process.pid,
                appName: 'node',
                bundleId: 'org.nodejs.node',
                title: 'Self',
                order: 3,
                bounds: { x: 0, y: 0, width: 500, height: 500 },
              },
              {
                windowId: 105,
                pid: 4244,
                appName: 'Tiny',
                bundleId: 'dev.tiny',
                title: 'Tiny',
                order: 4,
                bounds: { x: 0, y: 0, width: 10, height: 10 },
              },
              'not-an-object',
            ],
          }),
        }
      }
      if (args[0] === '--highlight-window') {
        return { status: 0, stdout: JSON.stringify({ ok: true }) }
      }
      return { status: 1, stdout: '' }
    },
    runOpenCommand: () => ({ status: 0 }),
    sealedPolicy: DEFAULT_ASSIST_POLICY_CONFIG,
    ...overrides,
  }
}

describe('parseCodesignDisplayIdentity', () => {
  it('parses Developer ID, ad-hoc, Apple software signing, and unverified outputs', () => {
    const devId = parseCodesignDisplayIdentity([
      'Executable=/Applications/octopus_DSH.app/Contents/MacOS/dsh-desktop',
      'Authority=Developer ID Application: Example Org (TEAM123456)',
      'TeamIdentifier=TEAM123456',
      'CDHash=112233aabbcc',
    ].join('\n'))
    expect(devId).toEqual({
      signingMode: 'public-developer-id',
      cdHash: '112233aabbcc',
      teamId: 'TEAM123456',
      isAppleSigned: false,
    })

    const adhoc = parseCodesignDisplayIdentity([
      'Signature=adhoc',
      'TeamIdentifier=not set',
      'CDHash=deadbeef',
    ].join('\n'))
    expect(adhoc).toEqual({
      signingMode: 'internal-adhoc',
      cdHash: 'deadbeef',
      isAppleSigned: false,
    })

    const apple = parseCodesignDisplayIdentity([
      'Authority=Software Signing',
      'CDHash=cafe0001',
    ].join('\n'))
    expect(apple.isAppleSigned).toBe(true)
    expect(apple.signingMode).toBe('internal-adhoc')

    const unverified = parseCodesignDisplayIdentity('code object is not signed at all')
    expect(unverified).toEqual({
      signingMode: 'unverified',
      isAppleSigned: false,
    })
  })
})

describe('DesktopAssistService setup & DesktopAssistRemote', () => {
  it('inspectSetup runs zero probes when includeProbe is false and groups running apps when true', async () => {
    const defaultCli = makeHostOps().runHelperCli
    const cliSpy = vi.fn((helperPath: string, args: readonly string[], timeoutMs: number) => (
      defaultCli === undefined ? { status: 1, stdout: '' } : defaultCli(helperPath, args, timeoutMs)
    ))
    const svc = new DesktopAssistService({}, [], makeHostOps({ runHelperCli: cliSpy }))
    const ctx = new Context()
    const fiber = ctx.plugin(DesktopAssistRemote, { service: svc })
    await fiber.await()
    const remote = ctx.get('desktopAssistRemote')!

    const idleSnap = await remote.getSetupSnapshot({ probeApps: false })
    expect(cliSpy).not.toHaveBeenCalled()
    expect(idleSnap.platformSupported).toBe(true)
    expect(idleSnap.guideEnabled).toBe(false)
    expect(idleSnap.editEnabled).toBe(false)
    expect(idleSnap.permissions).toBeUndefined()
    expect(idleSnap.runningApps).toEqual([])
    expect(idleSnap.responsibleBuild.cdHash).toBe('abcdef0123456789')

    const probedSnap = await remote.getSetupSnapshot({ probeApps: true })
    expect(cliSpy).toHaveBeenCalledTimes(1)
    expect(probedSnap.permissions).toEqual({
      accessibility: true,
      inputMonitoring: false,
      screenRecording: false,
    })
    expect(probedSnap.runningApps).toHaveLength(1)
    expect(probedSnap.runningApps[0]?.pid).toBe(4242)
    expect(probedSnap.runningApps[0]?.windows).toHaveLength(2)
    expect(probedSnap.runningApps[0]?.titlesSuppressed).toBe(true)
    expect(probedSnap.runningApps[0]?.ambiguousTitles).toBe(true)

    await fiber.dispose()
  })

  it('handles unsealed runtimes, malformed probe output, and fallback app labels gracefully', () => {
    const unsealedSvc = new DesktopAssistService({}, [], makeHostOps({
      execPath: () => '/usr/local/bin/node',
    }))
    const unsealed = unsealedSvc.inspectSetup({ includeProbe: true })
    expect(unsealed.responsibleBuild).toEqual({
      sealedBundleDetected: false,
      signingMode: 'unverified',
    })
    expect(unsealed.runningApps).toEqual([])

    const weirdStdoutSvc = new DesktopAssistService({}, [], makeHostOps({
      runHelperCli: () => ({
        status: 0,
        stdout: [
          'not-json-log-line',
          '{invalid-json',
          JSON.stringify(['array']),
          JSON.stringify({ ok: false }),
          JSON.stringify({
            ok: true,
            windows: [
              {
                windowId: 200,
                pid: 5000,
                appName: '',
                bundleId: '',
                title: 'Doc A',
                order: 0,
                bounds: { x: 0, y: 0, width: 300, height: 200 },
              },
            ],
          }),
        ].join('\n'),
      }),
    }))
    const weirdSnap = weirdStdoutSvc.inspectSetup({ includeProbe: true })
    expect(weirdSnap.permissions).toBeUndefined()
    expect(weirdSnap.runningApps[0]?.appName).toBe('PID 5000')

    const failedProbeSvc = new DesktopAssistService({}, [], makeHostOps({
      runHelperCli: () => ({ status: 0, stdout: 'only-text\n' }),
    }))
    expect(failedProbeSvc.inspectSetup({ includeProbe: true }).runningApps).toEqual([])
  })

  it('highlights windows, opens privacy settings, and reveals sealed app in Finder', async () => {
    const openCalls: string[][] = []
    const svc = new DesktopAssistService({}, [], makeHostOps({
      runOpenCommand: (args) => {
        openCalls.push([...args])
        return { status: 0 }
      },
    }))
    const ctx = new Context()
    const fiber = ctx.plugin(DesktopAssistRemote, { service: svc })
    await fiber.await()
    const remote = ctx.get('desktopAssistRemote')!

    expect(await remote.highlightWindow({ pid: 4242, windowId: 101, durationMs: 5000 })).toEqual({
      ok: true,
      detail: 'highlighted',
    })
    expect(await remote.highlightWindow({ pid: 1, windowId: 101 })).toEqual({
      ok: false,
      detail: 'invalid_window_target',
    })

    expect(await remote.openPrivacySettings({ pane: 'accessibility' })).toEqual({
      ok: true,
      detail: 'accessibility',
    })
    expect(await remote.openPrivacySettings({ pane: 'input-monitoring' })).toEqual({
      ok: true,
      detail: 'input-monitoring',
    })
    expect(await remote.openPrivacySettings({ pane: 'screen-recording' })).toEqual({
      ok: true,
      detail: 'screen-recording',
    })
    expect(await remote.revealResponsibleApp()).toEqual({
      ok: true,
      detail: '/Applications/octopus_DSH.app',
    })
    expect(openCalls).toEqual([
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
      ['-R', '/Applications/octopus_DSH.app'],
    ])

    await fiber.dispose()
  })

  it('handles highlight, settings, and reveal error/platform paths', () => {
    const winSvc = new DesktopAssistService({}, [], makeHostOps({ platform: () => 'win32', arch: () => 'x64' }))
    expect(winSvc.highlightTargetWindow({ pid: 4242, windowId: 101 })).toEqual({ ok: false, detail: 'unsupported_platform' })
    expect(winSvc.openPrivacySettings('accessibility')).toEqual({ ok: false, detail: 'unsupported_platform' })
    expect(winSvc.revealAppInFinder()).toEqual({ ok: false, detail: 'unsupported_platform' })

    const unsealedSvc = new DesktopAssistService({}, [], makeHostOps({ execPath: () => '/usr/bin/node' }))
    expect(unsealedSvc.highlightTargetWindow({ pid: 4242, windowId: 101 })).toEqual({ ok: false, detail: 'unsealed_runtime' })
    expect(unsealedSvc.revealAppInFinder()).toEqual({ ok: false, detail: 'unsealed_runtime' })

    const failSvc = new DesktopAssistService({}, [], makeHostOps({
      runHelperCli: () => ({ status: 1, stdout: '' }),
      runOpenCommand: () => ({ status: 1, stderr: 'open error' }),
    }))
    expect(failSvc.highlightTargetWindow({ pid: 4242, windowId: 101 })).toEqual({ ok: false, detail: 'highlight_failed' })
    expect(failSvc.openPrivacySettings('accessibility')).toEqual({ ok: false, detail: 'open error' })
    expect(failSvc.revealAppInFinder()).toEqual({ ok: false, detail: 'open error' })

    const failEmptyStderr = new DesktopAssistService({}, [], makeHostOps({
      runOpenCommand: () => ({ status: 1 }),
    }))
    expect(failEmptyStderr.openPrivacySettings('accessibility')).toEqual({ ok: false, detail: 'open_settings_failed' })
    expect(failEmptyStderr.revealAppInFinder()).toEqual({ ok: false, detail: 'reveal_failed' })
  })

  it('requests native microphone authorization when not-determined and falls back to System Settings otherwise', async () => {
    const openCalls: string[][] = []
    let micRequestCalls = 0
    let requestOutcome: { status: number | null; stdout: string } = {
      status: 0,
      stdout: '[octopus-assist-helper][macos-compat] {}\n{"ok":true,"microphone":"authorized"}\n',
    }
    let probedMic: 'not-determined' | 'denied' | 'authorized' = 'not-determined'
    let probeStatus = 0
    const svc = new DesktopAssistService({}, [], makeHostOps({
      runHelperCli: (_helper, args) => {
        expect(args).toEqual(['--probe-permissions'])
        return {
          status: probeStatus,
          stdout: probeStatus === 0
            ? JSON.stringify({
              ok: true,
              permissions: {
                accessibility: true,
                inputMonitoring: true,
                screenRecording: true,
                microphone: probedMic,
              },
            })
            : '',
        }
      },
      requestMicrophoneCli: async () => {
        micRequestCalls += 1
        return requestOutcome
      },
      runOpenCommand: (args) => {
        openCalls.push([...args])
        return { status: 0 }
      },
    }))

    const ctx = new Context()
    const fiber = ctx.plugin(DesktopAssistRemote, { service: svc })
    await fiber.await()
    const remote = ctx.get('desktopAssistRemote')!

    /* Undetermined -> native prompt succeeds -> returns authorized directly without opening System Settings. */
    expect(await remote.openPrivacySettings({ pane: 'microphone' })).toEqual({ ok: true, detail: 'authorized' })
    expect(micRequestCalls).toBe(1)
    expect(openCalls).toEqual([])

    /* Undetermined -> user declines or helper returns malformed/non-object JSON -> falls back to System Settings. */
    for (const reply of [
      { status: 0, stdout: '{"ok":true,"microphone":"denied"}\n' },
      { status: 0, stdout: 'not-json\n{bad-json\nnull\n{"ok":true}\n' },
      { status: 1, stdout: '' },
    ]) {
      requestOutcome = reply
      expect(await remote.openPrivacySettings({ pane: 'microphone' })).toEqual({ ok: true, detail: 'microphone' })
    }
    expect(openCalls).toHaveLength(3)
    expect(openCalls.every(a => a[0] === 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')).toBe(true)

    /* Already denied -> skips --request-microphone and opens System Settings directly. */
    const callsBeforeDenied = micRequestCalls
    probedMic = 'denied'
    expect(await remote.openPrivacySettings({ pane: 'microphone' })).toEqual({ ok: true, detail: 'microphone' })
    expect(micRequestCalls).toBe(callsBeforeDenied)

    /* Probe failure -> opens System Settings directly. */
    probeStatus = 1
    expect(await remote.openPrivacySettings({ pane: 'microphone' })).toEqual({ ok: true, detail: 'microphone' })
    expect(micRequestCalls).toBe(callsBeforeDenied)

    /* Unsealed runtime -> falls back cleanly to System Settings. */
    const unsealedOpens: string[][] = []
    const unsealedSvc = new DesktopAssistService({}, [], makeHostOps({
      execPath: () => '/usr/bin/node',
      runOpenCommand: (args) => {
        unsealedOpens.push([...args])
        return { status: 0 }
      },
    }))
    expect(await unsealedSvc.openOrRequestPrivacySettings('microphone')).toEqual({ ok: true, detail: 'microphone' })
    expect(unsealedOpens).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']])

    /* Non-macOS -> returns unsupported_platform. */
    const winSvc = new DesktopAssistService({}, [], makeHostOps({ platform: () => 'win32', arch: () => 'x64' }))
    expect(await winSvc.openOrRequestPrivacySettings('microphone')).toEqual({ ok: false, detail: 'unsupported_platform' })

    await fiber.dispose()
  })

  it('validates startInteractiveTask inputs, relays policy refusals, and tracks active run stop', async () => {
    const svc = new DesktopAssistService({}, [], makeHostOps())
    const ctx = new Context()
    const fiber = ctx.plugin(DesktopAssistRemote, { service: svc })
    await fiber.await()
    const remote = ctx.get('desktopAssistRemote')!

    expect(svc.getActiveRunView()).toBeUndefined()
    expect(await remote.stopActiveTask()).toEqual({ ok: true, detail: 'no_active_run' })

    expect(await remote.startTask({
      mode: 'guide',
      taskText: '   ',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.0',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'zh',
    })).toEqual({
      ok: false,
      code: 'INVALID_TASK',
      reason: 'Task description cannot be empty',
    })

    expect(await remote.startTask({
      mode: 'guide',
      taskText: 'Help me fill this draft',
      targetPid: 1,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.0',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'zh',
    })).toEqual({
      ok: false,
      code: 'POLICY_DISABLED',
      reason: 'Guide me assistance mode is disabled by default-off sealed policy',
    })

    const policyRefusal = await remote.startTask({
      mode: 'guide',
      taskText: 'Help me fill this draft',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.0',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(policyRefusal.ok).toBe(false)
    expect(policyRefusal.code).toBe('POLICY_DISABLED')

    const editPolicyRefusal = await remote.startTask({
      mode: 'edit',
      taskText: 'Fill this draft',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.0',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'en',
    })
    expect(editPolicyRefusal.ok).toBe(false)
    expect(editPolicyRefusal.code).toBe('POLICY_DISABLED')

    /* Enabled service: synthesize canonical octopus-app:// / octopus-window:// scope for non-file windows
       (e.g. Notes or untitled TextEdit) instead of rejecting them, while non-darwin without docs still fails closed. */
    const nonFileSvc = new DesktopAssistService({}, [], makeHostOps({
      sealedPolicy: {
        ...DEFAULT_ASSIST_POLICY_CONFIG,
        guideEnabled: true,
        editEnabled: true,
        editAllowlist: [{
          bundleId: '*',
          signingTeam: '*',
          minVersion: '0.0',
          maxVersion: '9999.99',
          controlRole: 'AXTextArea',
        }],
      },
      runHelperCli: () => ({ status: 0, stdout: JSON.stringify({ ok: true, windows: [], documents: [] }) }),
    }))
    const nonFileDocs: Array<readonly string[] | undefined> = []
    vi.spyOn(nonFileSvc, 'launchTask').mockImplementation(async (req) => {
      nonFileDocs.push(req.allowedDocuments)
      return { ok: false, code: 'POLICY_DISABLED', reason: 'stubbed' }
    })
    await nonFileSvc.startInteractiveTask({
      mode: 'guide',
      taskText: '帮我填表',
      targetPid: 4242,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      startingWindowId: 77,
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(nonFileDocs[0]).toEqual(['octopus-window://4242/77', 'octopus-app://4242'])

    await nonFileSvc.startInteractiveTask({
      mode: 'guide',
      taskText: 'Help fill form',
      targetPid: 4242,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      preferTextOnly: true,
      locale: 'en',
    })
    expect(nonFileDocs[1]).toEqual(['octopus-app://4242'])
    expect(await nonFileSvc.startInteractiveTask({
      mode: 'guide',
      taskText: 'Help fill form',
      targetPid: 1,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      preferTextOnly: true,
      locale: 'zh',
    })).toEqual({
      ok: false,
      code: 'INVALID_TARGET',
      reason: 'Select a running local application first',
    })

    const winNoDocSvc = new DesktopAssistService({}, [], makeHostOps({
      platform: () => 'win32',
      arch: () => 'x64',
      sealedPolicy: {
        ...DEFAULT_ASSIST_POLICY_CONFIG,
        guideEnabled: true,
      },
    }))
    expect((await winNoDocSvc.startInteractiveTask({
      mode: 'guide',
      taskText: 'Help fill form',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'en',
    })).code).toBe('INVALID_DOCUMENT_SCOPE')
    expect((await winNoDocSvc.startInteractiveTask({
      mode: 'guide',
      taskText: '帮我填表',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'zh',
    })).code).toBe('INVALID_DOCUMENT_SCOPE')

    const pilotSvc = new DesktopAssistService({}, [], makeHostOps({
      sealedPolicy: {
        ...DEFAULT_ASSIST_POLICY_CONFIG,
        guideEnabled: true,
        editEnabled: true,
        editAllowlist: [{
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '2.99',
          controlRole: 'AXTextArea',
        }],
      },
      runHelperCli: (_bin, args) => {
        if (args.includes('--probe')) {
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              permissions: { accessibility: true, inputMonitoring: true, screenRecording: true },
              windows: [
                {
                  windowId: 101,
                  pid: 4242,
                  appName: 'TextEdit',
                  bundleId: 'com.apple.TextEdit',
                  title: 'draft.txt',
                  order: 0,
                  bounds: { x: 10, y: 20, width: 500, height: 400 },
                  document: 'file:///tmp/draft.txt',
                },
                {
                  windowId: 102,
                  pid: 9999,
                  appName: 'octopus_DSH',
                  bundleId: 'studio.octopus.dsh',
                  title: 'octopus_DSH',
                  order: 1,
                  bounds: { x: 0, y: 0, width: 1280, height: 800 },
                },
              ],
              documents: ['file:///tmp/draft.txt', 'file:///tmp/second.txt'],
            }),
          }
        }
        return { status: 0, stdout: '{"ok":true}' }
      },
    }))
    const pilotSnap = pilotSvc.inspectSetup({ includeProbe: true })
    expect(pilotSnap.runningApps.map(a => a.bundleId)).toEqual(['com.apple.TextEdit'])
    expect(pilotSnap.runningApps[0]?.windows[0]?.document).toBe('file:///tmp/draft.txt')

    /* Exercise startInteractiveTask active-run event updates and stopActiveTask via stubbed launchTask. */
    const teardownOk: TeardownResult = {
      confirmed: true,
      removedRecord: true,
      unpublishedQuiescent: true,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'stopped',
    }
    const teardownFail: TeardownResult = {
      ...teardownOk,
      confirmed: false,
      reason: 'still-alive',
    }
    const observedDocs: Array<readonly string[] | undefined> = []
    const launchSpy = vi.spyOn(pilotSvc, 'launchTask').mockImplementation(async (req) => {
      observedDocs.push(req.allowedDocuments)
      req.onEvent?.({ type: 'native_start_confirmed', monotonicNs: '1', revocationSeq: 1 })
      req.onEvent?.({ type: 'control_event', action: 'takeover', monotonicNs: '2', revocationSeq: 2 })
      req.onEvent?.({ type: 'control_event', action: 'resume', monotonicNs: '3', revocationSeq: 3 })
      req.onEvent?.({ type: 'step_guidance', label: 'Dept', instruction: 'Fill department' })
      req.onEvent?.({
        type: 'worker_result',
        sessionId: 'sess-123',
        outcome: 'completed',
        verifiedEdits: 1,
        summary: 'done',
      })
      return {
        ok: true,
        runId: 'run-1',
        route: {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'abc',
        },
        supervisorPid: 9000,
        helperPid: 9001,
        helperPgid: 9001,
        handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess-123', workerPid: 9002 }),
        result: Promise.resolve(undefined),
        stop: async () => teardownOk,
        exited: Promise.resolve(0),
      }
    })

    const pilotCtx = new Context()
    const pilotFiber = pilotCtx.plugin(DesktopAssistRemote, { service: pilotSvc })
    await pilotFiber.await()
    const pilotRemote = pilotCtx.get('desktopAssistRemote')!

    const started = await pilotRemote.startTask({
      mode: 'guide',
      taskText: 'Guide me through draft',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      startingWindowId: 101,
      preferTextOnly: true,
      locale: 'en',
    })
    expect(started).toEqual({ ok: true, runId: 'run-1', sessionId: 'sess-123' })
    expect(observedDocs[0]).toEqual(['file:///tmp/draft.txt'])
    expect(pilotSvc.inspectSetup({ includeProbe: false }).lastCompletedRun).toMatchObject({
      sessionId: 'sess-123',
      appDisplayName: 'TextEdit',
      mode: 'guide',
      outcome: 'completed',
      verifiedEdits: 1,
      summary: 'done',
    })

    launchSpy.mockResolvedValueOnce({
      ok: true,
      runId: 'run-2',
      route: {
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        isLoopbackHttp: false,
        routeDigest: 'abc',
      },
      supervisorPid: 9010,
      helperPid: 9011,
      helperPgid: 9011,
      handshakeReady: Promise.resolve({ ok: false }),
      result: Promise.resolve(undefined),
      stop: async () => teardownFail,
      exited: Promise.resolve(1),
    })
    const cancelled = await pilotRemote.startTask({
      mode: 'guide',
      taskText: 'Guide me again',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      preferTextOnly: true,
      locale: 'en',
    })
    expect(cancelled).toEqual({
      ok: false,
      runId: 'run-2',
      code: 'HANDSHAKE_FAILED',
      reason: 'Native confirmation was cancelled or failed',
    })

    const explicitDocsStart = await pilotRemote.startTask({
      mode: 'edit',
      taskText: 'Edit explicit doc',
      targetPid: 4242,
      targetBundleId: 'com.apple.TextEdit',
      targetSigningTeam: 'apple',
      targetVersion: '1.20',
      appDisplayName: 'TextEdit',
      allowedDocuments: ['file:///tmp/explicit.txt'],
      preferTextOnly: true,
      locale: 'en',
    })
    expect(explicitDocsStart.ok).toBe(true)
    expect(observedDocs.at(-1)).toEqual(['file:///tmp/explicit.txt'])
    await pilotFiber.dispose()

    /* Cover applyAssistHostEventToRunView transitions across all event kinds. */
    const baseView = {
      runId: 'run-9',
      mode: 'edit' as const,
      appDisplayName: 'TextEdit',
      targetPid: 4242,
      status: 'awaiting-confirm' as const,
    }
    const s1 = applyAssistHostEventToRunView(baseView, { type: 'native_start_confirmed', monotonicNs: '1', revocationSeq: 1 })
    expect(s1.status).toBe('running')
    const s2 = applyAssistHostEventToRunView(s1, { type: 'control_event', action: 'observer_pause', monotonicNs: '2', revocationSeq: 2 })
    expect(s2.status).toBe('paused')
    const s3 = applyAssistHostEventToRunView(s2, { type: 'control_event', action: 'resume', monotonicNs: '3', revocationSeq: 3 })
    expect(s3.status).toBe('running')
    expect(applyAssistHostEventToRunView(s3, { type: 'control_event', action: 'next', monotonicNs: '4', revocationSeq: 4 })).toEqual(s3)
    expect(applyAssistHostEventToRunView(s3, { type: 'step_guidance', label: 'Dept', instruction: '' }).lastGuidance).toBe('Dept')
    expect(applyAssistHostEventToRunView(s3, { type: 'step_guidance', label: '', instruction: '' })).toEqual(s3)
    expect(applyAssistHostEventToRunView(s3, { type: 'worker_result', sessionId: 'sess-9', outcome: 'done', verifiedEdits: 0, summary: 'ok' }).sessionId).toBe('sess-9')
    expect(applyAssistHostEventToRunView(s3, { type: 'worker_result', sessionId: '', outcome: 'done', verifiedEdits: 0, summary: 'ok' })).toEqual(s3)
    expect(applyAssistHostEventToRunView(s3, { type: 'turn_completed', sessionId: 'sess-10', turnSeq: 1, outcome: 'completed', verifiedEdits: 1, verifiedActions: 1, summary: 'done' }).sessionId).toBe('sess-10')
    expect(applyAssistHostEventToRunView(s3, { type: 'turn_completed', sessionId: '', turnSeq: 1, outcome: 'completed', verifiedEdits: 0, verifiedActions: 0, summary: '' })).toEqual(s3)

    await fiber.dispose()
  })

  it('infers quick app intent, prepares TextEdit draft / Notes via DesktopAssistRemote, and auto-prepares on startTask', async () => {
    expect(inferQuickAppTargetFromTask('   ')).toBeUndefined()
    expect(inferQuickAppTargetFromTask('打开记事本，新建一个文档，写入“我今天非常的开心”', 'com.apple.Notes')).toBe('textedit-new')
    expect(inferQuickAppTargetFromTask('新建 TextEdit 文档写入内容', 'com.apple.TextEdit')).toBe('textedit-new')
    expect(inferQuickAppTargetFromTask('在 TextEdit 里修改第一行', 'com.apple.TextEdit')).toBeUndefined()
    expect(inferQuickAppTargetFromTask('打开备忘录写一段话', 'com.apple.TextEdit')).toBe('notes')
    expect(inferQuickAppTargetFromTask('在备忘录写一段话', 'com.apple.Notes')).toBeUndefined()

    const tempDraftDir = mkdtempSync(join(tmpdir(), 'octopus-assist-draft-test-'))
    try {
      const openedArgs: string[][] = []
      const prepSvc = new DesktopAssistService({}, [], makeHostOps({
        draftDir: () => tempDraftDir,
        sleepMs: async () => {},
        inspectTargetApp: () => ({ signingTeam: 'apple', version: '1.20' }),
        runOpenCommand: (args) => {
          openedArgs.push([...args])
          return { status: 0 }
        },
        runHelperCli: (_bin, args) => {
          if (args[0] === '--probe') {
            return {
              status: 0,
              stdout: JSON.stringify({
                ok: true,
                permissions: { accessibility: true, inputMonitoring: true, screenRecording: true },
                windows: [
                  {
                    windowId: 501,
                    pid: 8801,
                    appName: 'TextEdit',
                    bundleId: 'com.apple.TextEdit',
                    title: 'draft.txt',
                    order: 0,
                    bounds: { x: 0, y: 0, width: 500, height: 400 },
                  },
                  {
                    windowId: 502,
                    pid: 8802,
                    appName: 'Notes',
                    bundleId: 'com.apple.Notes',
                    title: 'Notes',
                    order: 1,
                    bounds: { x: 40, y: 40, width: 600, height: 480 },
                  },
                ],
              }),
            }
          }
          return { status: 0, stdout: '{"ok":true}' }
        },
        sealedPolicy: {
          ...DEFAULT_ASSIST_POLICY_CONFIG,
          guideEnabled: true,
          editEnabled: true,
          editAllowlist: [{
            bundleId: '*',
            signingTeam: '*',
            minVersion: '0.0',
            maxVersion: '9999.99',
            controlRole: 'AXTextArea',
          }],
        },
      }))
      const ctx = new Context()
      const fiber = ctx.plugin(DesktopAssistRemote, { service: prepSvc })
      await fiber.await()
      const remote = ctx.get('desktopAssistRemote')!

      const teRes = await remote.prepareQuickApp({ target: 'textedit-new' })
      expect(teRes).toMatchObject({
        ok: true,
        pid: 8801,
        bundleId: 'com.apple.TextEdit',
        windowId: 501,
      })
      expect(teRes.document).toMatch(/^file:\/\//)
      expect(openedArgs[0]?.slice(0, 3)).toEqual(['-g', '-a', 'TextEdit'])

      const notesRes = await remote.prepareQuickApp({ target: 'notes' })
      expect(notesRes).toMatchObject({
        ok: true,
        pid: 8802,
        bundleId: 'com.apple.Notes',
        windowId: 502,
      })
      expect(openedArgs[1]).toEqual(['-g', '-a', 'Notes'])

      /* Auto-prepare TextEdit draft even when caller had Notes selected or targetPid === 0. */
      const launchedReqs: Array<{ targetPid: number; targetBundleId: string; allowedDocuments?: readonly string[] | undefined }> = []
      vi.spyOn(prepSvc, 'launchTask').mockImplementation(async (req) => {
        launchedReqs.push({
          targetPid: req.targetPid,
          targetBundleId: req.targetBundleId,
          allowedDocuments: req.allowedDocuments,
        })
        return { ok: false, code: 'POLICY_DISABLED', reason: 'stubbed' }
      })
      await remote.startTask({
        mode: 'edit',
        taskText: '打开记事本，新建一个文档，写入“我今天非常的开心”',
        targetPid: 0,
        targetBundleId: '',
        targetSigningTeam: '',
        targetVersion: '',
        appDisplayName: '',
        preferTextOnly: true,
        locale: 'zh',
      })
      expect(launchedReqs[0]?.targetPid).toBe(8801)
      expect(launchedReqs[0]?.targetBundleId).toBe('com.apple.TextEdit')
      expect(launchedReqs[0]?.allowedDocuments?.[0]).toMatch(/^file:\/\//)

      await fiber.dispose()

      /* Error branches for prepareQuickApp. */
      const winSvc = new DesktopAssistService({}, [], makeHostOps({ platform: () => 'win32', arch: () => 'x64' }))
      expect(await winSvc.prepareQuickApp('notes')).toEqual({ ok: false, reason: 'unsupported_platform' })
      const unsealedSvc = new DesktopAssistService({}, [], makeHostOps({ execPath: () => '/usr/bin/node' }))
      expect(await unsealedSvc.prepareQuickApp('notes')).toEqual({ ok: false, reason: 'unsealed_runtime' })
      const openFailSvc = new DesktopAssistService({}, [], makeHostOps({
        draftDir: () => tempDraftDir,
        runOpenCommand: () => ({ status: 1, stderr: 'open failed' }),
      }))
      expect(await openFailSvc.prepareQuickApp('textedit-new')).toEqual({ ok: false, reason: 'open failed' })
      expect(await openFailSvc.prepareQuickApp('notes')).toEqual({ ok: false, reason: 'open failed' })
      const timeoutSvc = new DesktopAssistService({}, [], makeHostOps({
        draftDir: () => tempDraftDir,
        sleepMs: async () => {},
        runHelperCli: () => ({ status: 0, stdout: JSON.stringify({ ok: true, windows: [] }) }),
      }))
      expect(await timeoutSvc.prepareQuickApp('textedit-new')).toEqual({ ok: false, reason: 'textedit_window_timeout' })
      expect(await timeoutSvc.prepareQuickApp('notes')).toEqual({ ok: false, reason: 'notes_window_timeout' })
    } finally {
      rmSync(tempDraftDir, { recursive: true, force: true })
    }
  })

  it('forwards DesktopAssistRemote voice status, preparation, cancellation, and transcription methods', async () => {
    const svc = new DesktopAssistService({}, [], makeHostOps())
    const ctx = new Context()
    const fiber = ctx.plugin(DesktopAssistRemote, { service: svc })
    await fiber.await()
    const remote = ctx.get('desktopAssistRemote')!

    const status = await remote.getVoiceStatus()
    expect(status.voiceInputEnabled).toBe(false)
    expect(status.phase).toBe('disabled')

    const prep = await remote.prepareVoiceModel({ downloadSource: 'https://hf-mirror.com' })
    expect(prep).toEqual({ ok: false, detail: 'VOICE_DISABLED' })

    const cancel = await remote.cancelVoicePreparation()
    expect(cancel).toEqual({ ok: false, detail: 'VOICE_DISABLED' })

    const tr = await remote.transcribeSetupAudio(
      { audioBase64: 'AAAA', language: 'zh' },
      new AbortController().signal,
    )
    expect(tr.ok).toBe(false)
    expect(tr.code).toBe('VOICE_DISABLED')

    await fiber.dispose()
  })

  it('populates lastCompletedRun from launch.result when a post-handshake failure settles without a worker_result event', async () => {
    const editAllowlist = [{
      bundleId: '*',
      signingTeam: '*',
      minVersion: '0.0',
      maxVersion: '9999.99',
      controlRole: 'AXTextArea' as const,
    }]
    const svc = new DesktopAssistService({ guideEnabled: true, editEnabled: true, editAllowlist }, [], makeHostOps({
      sealedPolicy: {
        ...DEFAULT_ASSIST_POLICY_CONFIG,
        guideEnabled: true,
        editEnabled: true,
        editAllowlist,
      },
    }))
    let resolveTermResult!: (v: {
      readonly sessionId?: string
      readonly outcome: string
      readonly verifiedEdits: number
      readonly summary: string
      readonly error?: string
    }) => void
    const termPromise = new Promise<{
      readonly sessionId?: string
      readonly outcome: string
      readonly verifiedEdits: number
      readonly summary: string
      readonly error?: string
    }>((r) => { resolveTermResult = r })
    svc.launchTask = async () => ({
      ok: true,
      runId: 'run-post-err',
      route: {
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        isLoopbackHttp: false,
        routeDigest: 'abc',
      },
      supervisorPid: 1001,
      helperPid: 1002,
      helperPgid: 1001,
      handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess-post-err' }),
      result: termPromise,
      stop: async () => ({
        confirmed: true,
        removedRecord: true,
        unpublishedQuiescent: true,
        ambiguousHoldersDetected: false,
        signalsSent: [],
        reason: 'stopped',
      }),
      exited: Promise.resolve(1),
    })

    const res = await svc.startInteractiveTask({
      mode: 'edit',
      taskText: 'Write note',
      targetPid: 58265,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      allowedDocuments: ['octopus-app://58265'],
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(res).toEqual({ ok: true, runId: 'run-post-err', sessionId: 'sess-post-err' })

    resolveTermResult({
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'observation exceeded budget',
    })
    await termPromise
    await Promise.resolve()

    const snap = svc.inspectSetup({ includeProbe: false })
    expect(snap.lastCompletedRun).toEqual({
      runId: 'run-post-err',
      sessionId: 'sess-post-err',
      appDisplayName: 'Notes',
      mode: 'edit',
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'observation exceeded budget',
    })

    /* Multi-turn turn_completed populates lastCompletedRun even when user stops the floating bar without worker_result. */
    let capturedOnEvent: ((ev: import('../src/assist-host.ts').DesktopAssistHostEvent) => void) | undefined
    vi.spyOn(svc, 'launchTask').mockImplementationOnce(async (req) => {
      capturedOnEvent = req.onEvent
      return {
        ok: true,
        runId: 'run-multiturn-stop',
        route: {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'abc',
        },
        supervisorPid: 1003,
        helperPid: 1004,
        helperPgid: 1003,
        handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess-mt-1' }),
        result: Promise.resolve(undefined),
        stop: async () => ({
          confirmed: true,
          removedRecord: true,
          unpublishedQuiescent: true,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'stopped',
        }),
        exited: Promise.resolve(0),
      }
    })
    const mtRes = await svc.startInteractiveTask({
      mode: 'edit',
      taskText: 'Create note and write hello',
      targetPid: 58265,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      allowedDocuments: ['octopus-app://58265'],
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(mtRes).toEqual({ ok: true, runId: 'run-multiturn-stop', sessionId: 'sess-mt-1' })
    capturedOnEvent?.({
      type: 'turn_completed',
      sessionId: 'sess-mt-1',
      turnSeq: 1,
      outcome: 'completed',
      verifiedEdits: 1,
      verifiedActions: 1,
      summary: '已新建备忘录并写入“我准备好了”。',
    })
    await Promise.resolve()
    const mtSnap = svc.inspectSetup({ includeProbe: false })
    expect(mtSnap.lastCompletedRun).toEqual({
      runId: 'completed',
      sessionId: 'sess-mt-1',
      appDisplayName: 'Notes',
      mode: 'edit',
      outcome: 'completed',
      verifiedEdits: 1,
      summary: '已新建备忘录并写入“我准备好了”。',
    })

    capturedOnEvent?.({
      type: 'turn_completed',
      sessionId: '',
      turnSeq: 2,
      outcome: 'completed',
      verifiedEdits: 1,
      verifiedActions: 1,
      summary: 'no-sid',
    })
    expect(svc.inspectSetup({ includeProbe: false }).lastCompletedRun).toEqual({
      runId: 'completed',
      appDisplayName: 'Notes',
      mode: 'edit',
      outcome: 'completed',
      verifiedEdits: 1,
      summary: 'no-sid',
    })

    capturedOnEvent?.({
      type: 'worker_result',
      sessionId: 'sess-mt-1',
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'boom',
    })
    expect(svc.inspectSetup({ includeProbe: false }).lastCompletedRun?.error).toBe('boom')

    /* Fallback launch.result branch with explicit sessionId and no error. */
    vi.spyOn(svc, 'launchTask').mockResolvedValueOnce({
      ok: true,
      runId: 'run-explicit-sid',
      route: {
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        isLoopbackHttp: false,
        routeDigest: 'abc',
      },
      supervisorPid: 1005,
      helperPid: 1006,
      helperPgid: 1005,
      handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess-hs' }),
      result: Promise.resolve({
        sessionId: 'sess-explicit',
        outcome: 'completed',
        verifiedEdits: 1,
        summary: 'done',
      }),
      stop: async () => ({
        confirmed: true,
        removedRecord: true,
        unpublishedQuiescent: true,
        ambiguousHoldersDetected: false,
        signalsSent: [],
        reason: 'stopped',
      }),
      exited: Promise.resolve(0),
    })
    const expRes = await svc.startInteractiveTask({
      mode: 'edit',
      taskText: 'Write note again',
      targetPid: 58265,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      allowedDocuments: ['octopus-app://58265'],
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(expRes.ok).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(svc.inspectSetup({ includeProbe: false }).lastCompletedRun).toEqual({
      runId: 'run-explicit-sid',
      sessionId: 'sess-explicit',
      appDisplayName: 'Notes',
      mode: 'edit',
      outcome: 'completed',
      verifiedEdits: 1,
      summary: 'done',
    })

    /* A crash settling launch.result after turn_completed (without worker_result) MUST still update lastCompletedRun. */
    let crashOnEvent: ((ev: import('../src/assist-host.ts').DesktopAssistHostEvent) => void) | undefined
    let resolveCrashResult!: (res: import('../src/assist-host.ts').DesktopAssistTerminalResult | undefined) => void
    const crashResultPromise = new Promise<import('../src/assist-host.ts').DesktopAssistTerminalResult | undefined>((r) => {
      resolveCrashResult = r
    })
    vi.spyOn(svc, 'launchTask').mockImplementationOnce(async (req) => {
      crashOnEvent = req.onEvent
      return {
        ok: true,
        runId: 'run-post-turn-crash',
        route: {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          canonicalEndpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'abc',
        },
        supervisorPid: 1007,
        helperPid: 1008,
        helperPgid: 1007,
        handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess-crash-1' }),
        result: crashResultPromise,
        stop: async () => ({
          confirmed: true,
          removedRecord: true,
          unpublishedQuiescent: true,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'stopped',
        }),
        exited: Promise.resolve(1),
      }
    })
    const crashStart = await svc.startInteractiveTask({
      mode: 'edit',
      taskText: 'Multi turn then crash',
      targetPid: 58265,
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      appDisplayName: 'Notes',
      allowedDocuments: ['octopus-app://58265'],
      preferTextOnly: true,
      locale: 'zh',
    })
    expect(crashStart.ok).toBe(true)
    crashOnEvent?.({
      type: 'turn_completed',
      sessionId: 'sess-crash-1',
      turnSeq: 1,
      outcome: 'completed',
      verifiedEdits: 1,
      verifiedActions: 0,
      summary: 'turn 1 ok',
    })
    resolveCrashResult({
      sessionId: 'sess-crash-1',
      outcome: 'error',
      verifiedEdits: 1,
      summary: '',
      error: 'worker died on turn 2',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(svc.inspectSetup({ includeProbe: false }).lastCompletedRun).toEqual({
      runId: 'run-post-turn-crash',
      sessionId: 'sess-crash-1',
      appDisplayName: 'Notes',
      mode: 'edit',
      outcome: 'error',
      verifiedEdits: 1,
      summary: '',
      error: 'worker died on turn 2',
    })
  })
})

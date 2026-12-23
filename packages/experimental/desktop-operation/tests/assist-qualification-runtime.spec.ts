import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime, { CommandId } from '@deepseek-ai/dsh-commands'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
  ASSIST_READINESS_DIAGNOSTIC_PROFILE,
  DEFAULT_ASSIST_POLICY_CONFIG,
} from '../src/assist-config.ts'
import {
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type DesktopAssistHostOps,
  type SealedAssistBundlePaths,
} from '../src/assist-host.ts'
import {
  createReadinessDiagnosticSealedPolicy,
  QUALIFICATION_FIXTURE_APP_NAME,
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_FIXTURE_DOCUMENTS,
  QUALIFICATION_FIXTURE_VERSION,
  type QualificationHostService,
} from '../src/assist-qualification.ts'
import {
  ASSIST_QUALIFY_COMMAND_DEFINITION_ID,
  createDarwinQualificationRuntimeOps,
  createDefaultQualificationOsEdge,
  createReadinessQualificationController,
  inspectSealedBuildIdentity,
  mountReadinessQualificationHook,
  parseDisposableFixtureStateJson,
  parseQualificationDisplayTopologyJson,
  SEALED_FIXTURE_APP_REL_PATH,
  SEALED_FIXTURE_EXE_REL_PATH,
  SEALED_FIXTURE_PLIST_REL_PATH,
  verifySealedFixtureApp,
  type QualificationOsEdge,
  type QualificationOwnedChildProcess,
} from '../src/assist-qualification-runtime.ts'

const VALID_CDHASH = '0123456789abcdef0123456789abcdef01234567'
const SAMPLE_FIXTURE_PLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<plist version="1.0"><dict>',
  `  <key>CFBundleExecutable</key><string>${QUALIFICATION_FIXTURE_APP_NAME}</string>`,
  `  <key>CFBundleIdentifier</key><string>${QUALIFICATION_FIXTURE_BUNDLE_ID}</string>`,
  `  <key>CFBundleShortVersionString</key><string>${QUALIFICATION_FIXTURE_VERSION}</string>`,
  '</dict></plist>',
  '',
].join('\n')
const SAMPLE_FIXTURE_PLIST_SHA = createHash('sha256').update(SAMPLE_FIXTURE_PLIST, 'utf8').digest('hex')
const SAMPLE_FIXTURE_EXE = Buffer.from('#!/bin/sh\n# synthetic signed arm64 fixture bytes\n', 'utf8')
const SAMPLE_FIXTURE_EXE_SHA = createHash('sha256').update(SAMPLE_FIXTURE_EXE).digest('hex')

function makeSealedAppLayout(
  root: string,
  name: string,
  options: {
    readonly readiness?: boolean
    readonly includeFixtureApp?: boolean
    readonly omitFixtureExe?: boolean
    readonly omitExeShaFromManifest?: boolean
    readonly tamperFixturePlist?: boolean
    readonly tamperFixtureExe?: boolean
    readonly infoPlist?: string
  } = {},
): {
  readonly appRoot: string
  readonly sealed: SealedAssistBundlePaths
  readonly appDataDir: string
  readonly dshHome: string
} {
  const appRoot = join(root, `${name}.app`)
  const nodePath = join(appRoot, 'Contents/Resources/resources/node')
  const helperPath = join(appRoot, 'Contents/Helpers/octopus-assist-helper')
  const assistDir = join(appRoot, 'Contents/Resources/resources/assist')
  const harnessLib = join(
    appRoot,
    'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
  )
  const appDataDir = join(root, `${name}-appdata`)
  const dshHome = join(root, `${name}-home`)

  mkdirSync(join(appRoot, 'Contents/Helpers'), { recursive: true })
  mkdirSync(join(assistDir, 'fixture'), { recursive: true })
  mkdirSync(harnessLib, { recursive: true })
  mkdirSync(appDataDir, { recursive: true })
  mkdirSync(dshHome, { recursive: true })

  writeFileSync(nodePath, '')
  writeFileSync(helperPath, '')
  writeFileSync(join(harnessLib, 'assist-supervisor.js'), '')
  writeFileSync(join(harnessLib, 'assist-worker.js'), '')
  writeFileSync(
    join(appRoot, 'Contents/Info.plist'),
    options.infoPlist ?? [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleShortVersionString</key><string>0.2.1</string>',
      '  <key>CFBundleVersion</key><string>77</string>',
      '</dict></plist>',
    ].join('\n'),
  )

  const files: Record<string, string> = {}
  if (options.includeFixtureApp !== false) {
    const fixtureAppDir = join(assistDir, SEALED_FIXTURE_APP_REL_PATH)
    mkdirSync(join(fixtureAppDir, 'Contents/MacOS'), { recursive: true })
    if (options.omitFixtureExe !== true) {
      writeFileSync(
        join(assistDir, SEALED_FIXTURE_EXE_REL_PATH),
        options.tamperFixtureExe === true ? Buffer.from('tampered-bytes', 'utf8') : SAMPLE_FIXTURE_EXE,
      )
    }
    writeFileSync(
      join(assistDir, SEALED_FIXTURE_PLIST_REL_PATH),
      options.tamperFixturePlist === true ? '<plist><dict></dict></plist>' : SAMPLE_FIXTURE_PLIST,
    )
    files[SEALED_FIXTURE_PLIST_REL_PATH] = SAMPLE_FIXTURE_PLIST_SHA
    if (options.omitExeShaFromManifest !== true) {
      files[SEALED_FIXTURE_EXE_REL_PATH] = SAMPLE_FIXTURE_EXE_SHA
    }
  }

  const manifest = options.readiness === true
    ? {
      schemaVersion: 1,
      sealedDiagnosticProfile: ASSIST_READINESS_DIAGNOSTIC_PROFILE,
      sealedPolicy: createReadinessDiagnosticSealedPolicy('adhoc'),
      files,
    }
    : { schemaVersion: 1, files }
  writeFileSync(join(assistDir, 'manifest.json'), JSON.stringify(manifest))

  const sealed = deriveSealedAppBundlePaths(nodePath)
  if (sealed === undefined) throw new Error('expected sealed bundle paths')
  return { appRoot, sealed, appDataDir, dshHome }
}

function makeFakeEdge(
  overrides: Partial<QualificationOsEdge> = {},
  options: { readonly fixtureExePath?: string; readonly helperProbeCalls?: string[][] } = {},
): QualificationOsEdge {
  return {
    ...createDefaultQualificationOsEdge(),
    nowMonotonicNs: () => 2_000_000_000,
    spawnSync: (cmd, args) => {
      if (cmd === '/usr/bin/lipo') {
        return { status: 0, stdout: 'arm64\n', stderr: '' }
      }
      if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
        const target = args[args.length - 1] ?? ''
        if (target.endsWith(`${QUALIFICATION_FIXTURE_APP_NAME}.app`)) {
          return {
            status: 0,
            stdout: '',
            stderr: `Identifier=${QUALIFICATION_FIXTURE_BUNDLE_ID}\nTeamIdentifier=not set\n`,
          }
        }
        return { status: 0, stdout: '', stderr: `CDHash=${VALID_CDHASH}\n` }
      }
      if (cmd === '/usr/bin/codesign') {
        return { status: 0, stdout: '', stderr: '' }
      }
      if (cmd.endsWith('/octopus-assist-helper') && args.includes('--verify-seal')) {
        return { status: 0, stdout: JSON.stringify({ ok: true, manifestOk: true, allowTestHarness: false }), stderr: '' }
      }
      if (cmd.endsWith('/octopus-assist-helper') && args.includes('--probe-permissions')) {
        options.helperProbeCalls?.push([...args])
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            permissions: { accessibility: true, inputMonitoring: true, screenRecording: true },
          }),
          stderr: '',
        }
      }
      if (cmd === '/usr/sbin/system_profiler') {
        return {
          status: 0,
          stdout: JSON.stringify({
            SPDisplaysDataType: [{
              spdisplays_ndrvs: [
                { _spdisplays_displayID: 'disp-1', _spdisplays_pixels: '2560 x 1440' },
                { _spdisplays_displayID: 'disp-2', _spdisplays_pixels: '3840 x 2160' },
              ],
            }],
          }),
          stderr: '',
        }
      }
      if (cmd === '/bin/ps') {
        if (args.includes('comm=')) {
          if (args[0] !== '-ww') {
            return { status: 1, stdout: '', stderr: 'expected -ww for untruncated BSD ps comm= output' }
          }
          return { status: 0, stdout: `${options.fixtureExePath ?? ''}\n`, stderr: '' }
        }
        return { status: 0, stdout: 'Mon Dec 22 12:00:00 2026\n', stderr: '' }
      }
      if (cmd === '/usr/bin/osascript') {
        return { status: 0, stdout: '9999\n', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: 'unexpected command' }
    },
    ...overrides,
  }
}

describe('Octopus Desktop Assistance P0 real Host command & concrete Darwin qualification runtime', () => {
  const scratchDirs: string[] = []

  afterAll(() => {
    for (const dir of scratchDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers /assist-p0-qualify on real CommandRuntime via optional ctx.inject and executes real production controller through sealed pre-built fixture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'assist-qual-real-cmd-'))
    scratchDirs.push(root)
    const { sealed, dshHome } = makeSealedAppLayout(root, 'readiness', { readiness: true })

    const sessionDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent('sess_real_cmd_1'))
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(
      join(sessionDir, 'session.v4.jsonl'),
      [
        JSON.stringify({ version: 4, id: 'sess_real_cmd_1', agentPreset: 'desktop-assist' }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'step/start', data: {} }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'c0', name: 'observe_app' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c0', status: 'ok' } }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'c1', name: 'propose_edit' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c1', status: 'ok' } }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'c2', name: 'propose_edit' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c2', status: 'ok' } }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      ].join('\n'),
    )

    let clockNs = 1_000_000_000
    const nextClock = (): number => {
      clockNs += 10_000_000
      return clockNs
    }

    const helperProbeCalls: string[][] = []
    const expectedFixtureExe = join(sealed.appRoot, 'Contents/Resources/resources/assist', SEALED_FIXTURE_EXE_REL_PATH)
    const reapedSignals: string[] = []
    let capturedEventLog = ''
    let capturedStateFile = ''
    const fakeEdge = makeFakeEdge({
      nowMonotonicNs: nextClock,
      spawn: (_exe, args) => {
        const logIdx = args.indexOf('--event-log')
        const stateIdx = args.indexOf('--state-file')
        capturedEventLog = logIdx >= 0 ? (args[logIdx + 1] ?? '') : ''
        capturedStateFile = stateIdx >= 0 ? (args[stateIdx + 1] ?? '') : ''
        /* Fixture writes startup state.json and fixture_ready BEFORE emitting READY on stdout. */
        writeFileSync(
          capturedStateFile,
          JSON.stringify({
            pid: 5150,
            secureReadCounter: 0,
            focusGainedCount: 0,
            windowCount: 2,
            deptValue: 'Community Services',
            contactValue: 'Lin',
            documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
          }),
        )
        writeFileSync(
          capturedEventLog,
          [
            JSON.stringify({
              type: 'fixture_ready',
              pid: 5150,
              monotonicNs: 1_045_000_000,
              windows: 2,
              documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
            }),
            JSON.stringify({
              type: 'field_write',
              pid: 5150,
              monotonicNs: 1_085_000_000,
              field: 'department',
              requestedValue: 'Community Services',
              finalValue: 'Community Services',
              incarnation: 1,
              source: 'ax-cas-set',
              overwroteManualEdit: false,
              writeCounter: 1,
            }),
            JSON.stringify({
              type: 'field_write',
              pid: 5150,
              monotonicNs: 1_090_000_000,
              field: 'contact',
              requestedValue: 'Lin',
              finalValue: 'Lin',
              incarnation: 1,
              source: 'ax-cas-set',
              overwroteManualEdit: false,
              writeCounter: 2,
            }),
          ].join('\n'),
        )
        const ee = new EventEmitter()
        const stdout = new EventEmitter()
        const child: QualificationOwnedChildProcess = {
          pid: 5150,
          stdout,
          stderr: new EventEmitter(),
          exitCode: null,
          signalCode: null,
          once(ev, listener) { return ee.once(ev, listener) },
          kill(sig) {
            reapedSignals.push(sig ?? 'SIGTERM')
            Object.assign(child, { signalCode: sig ?? 'SIGTERM' })
            queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGTERM') })
            return true
          },
        }
        /* Segmented READY framing ("READY 51" + "50\n") must parse complete line and match child.pid. */
        queueMicrotask(() => {
          stdout.emit('data', Buffer.from('READY 51'))
          stdout.emit('data', Buffer.from('50\n'))
        })
        return child
      },
    }, { fixtureExePath: expectedFixtureExe, helperProbeCalls })

    const launchTaskSpy = vi.fn<QualificationHostService['launchTask']>(async (req) => {
      expect(req.targetBundleId).toBe(QUALIFICATION_FIXTURE_BUNDLE_ID)
      expect(req.targetVersion).toBe(QUALIFICATION_FIXTURE_VERSION)
      expect(req.targetPid).toBe(5150)
      expect(req.preferTextOnly).toBe(true)
      if (req.onEvent !== undefined) {
        Reflect.apply(req.onEvent, undefined, [{
          type: 'native_start_confirmed',
          monotonicNs: String(clockNs),
          revocationSeq: 0,
        }])
      }
      req.onEvent?.({ type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-dept-field', detail: 'ok' })
      req.onEvent?.({ type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-contact-field', detail: 'ok' })
      return {
        ok: true,
        runId: 'assist_real_cmd_run',
        route: {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'e'.repeat(64),
        },
        supervisorPid: 3100,
        helperPid: 3200,
        helperPgid: 3200,
        handshakeReady: Promise.resolve({ ok: true, workerPid: 3300, sessionId: 'sess_real_cmd_1' }),
        result: Promise.resolve({
          sessionId: 'sess_real_cmd_1',
          outcome: 'completed',
          verifiedEdits: 2,
          summary: 'Department and contact filled in.',
        }),
        stop: async () => ({
          confirmed: true,
          removedRecord: true,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'confirmed',
        }),
        exited: Promise.resolve(0),
      }
    })

    const service: QualificationHostService = {
      policy: createReadinessDiagnosticSealedPolicy('adhoc'),
      inspectCarrierReadiness: () => ({
        platformSupported: true,
        policy: createReadinessDiagnosticSealedPolicy('adhoc'),
        sealedBundleDetected: true,
        canonicalAppDataDir: join(root, 'readiness-appdata'),
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        canLaunchGuide: true,
        canLaunchEdit: true,
        blockers: [],
      }),
      launchTask: launchTaskSpy,
      readColdHistoryOverview: async () => ({
        status: 'ok',
        unitVersion: 3,
        tasks: [{
          sessionId: 'sess_real_cmd_1',
          createdAtMs: 1000,
          appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
          mode: 'edit',
          teardownConfirmed: true,
          schemaRevision: 4,
        }],
        actions: [],
        standaloneRecoveryActions: [],
      }),
      runInstalledDiagnostic: () => ({
        ok: true,
        readiness: {
          platformSupported: true,
          policy: createReadinessDiagnosticSealedPolicy('adhoc'),
          sealedBundleDetected: true,
          canonicalAppDataDir: join(root, 'readiness-appdata'),
          carrierAncestryVerified: true,
          shellLivenessChannelAttached: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
          blockers: [],
        },
        diagnostic: { executed: 15, passed: 15, failed: 0 },
      }),
    }

    const ctx = new Context()
    const mounted = mountReadinessQualificationHook(ctx, service, {
      execPath: sealed.nodePath,
      dshHome: () => dshHome,
      osEdge: fakeEdge,
    })
    expect(mounted).toBe(true)

    const cmdFiber = ctx.plugin(CommandRuntime)
    await cmdFiber

    const fakeAgent = { id: 'agent_qual_test' } as Agent
    const registered = ctx.commands.find(fakeAgent, 'assist-p0-qualify')
    expect(registered).toBeDefined()
    expect(registered?.definitionId).toBe(ASSIST_QUALIFY_COMMAND_DEFINITION_ID)
    expect(registered?.recordInput).toBe(false)

    const invoke = async (rawInput: string, signal?: AbortSignal) => registered!.handler({
      commandId: CommandId('cmd_1'),
      agent: fakeAgent,
      rawInput,
      attachments: [],
      signal: signal ?? new AbortController().signal,
    })

    /* 1. Status & summary subcommands return real inspected build identity, readiness, and in-memory aggregate counts. */
    const statusRes = await invoke('status')
    expect(statusRes.kind).toBe('success')
    const statusJson = JSON.parse(statusRes.text ?? '{}') as {
      readonly profile?: string
      readonly buildIdentity?: { readonly appVersion?: string; readonly helperCdHash?: string }
      readonly summary?: { readonly releaseQualificationEligible?: boolean; readonly notRun?: number }
    }
    expect(statusJson.profile).toBe(ASSIST_READINESS_DIAGNOSTIC_PROFILE)
    expect(statusJson.buildIdentity?.appVersion).toBe('0.2.1 (77)')
    expect(statusJson.buildIdentity?.helperCdHash).toBe(VALID_CDHASH)
    expect(statusJson.summary?.releaseQualificationEligible).toBe(false)
    expect(statusJson.summary?.notRun).toBe(6)

    const summaryResBefore = await invoke('summary')
    expect(summaryResBefore.kind).toBe('success')
    const summaryBefore = JSON.parse(summaryResBefore.text ?? '{}') as {
      readonly executed?: number
      readonly requiredSkipped?: number
      readonly releaseQualificationEligible?: boolean
    }
    expect(summaryBefore.executed).toBe(0)
    expect(summaryBefore.requiredSkipped).toBe(6)
    expect(summaryBefore.releaseQualificationEligible).toBe(false)

    /* 2. Arbitrary/unknown target fails closed. */
    const badRes = await invoke('com.apple.TextEdit')
    expect(badRes.kind).toBe('error')

    /* 3. Real scenario invokes real production controller -> --probe-permissions -> sealed fixture -> launchTask -> reap! */
    const editRes = await invoke('line266-human-origin-native-start-and-two-window-edit')
    expect(editRes.kind, editRes.text).toBe('success')
    const verdict = JSON.parse(editRes.text ?? '{}') as { readonly status?: string; readonly id?: string }
    expect(verdict.status).toBe('passed')
    expect(helperProbeCalls).toEqual([['--probe-permissions']])
    expect(launchTaskSpy).toHaveBeenCalledTimes(1)
    expect(reapedSignals).toEqual(['SIGTERM'])
    expect(existsSync(capturedEventLog)).toBe(false)

    /* 3b. Pre-aborted invocation fails closed immediately with ZERO probes, spawn, or launch! */
    const preAbortedRes = await invoke('line266-human-origin-native-start-and-two-window-edit', AbortSignal.abort())
    expect(preAbortedRes.kind).toBe('error')
    expect(launchTaskSpy).toHaveBeenCalledTimes(1)
    expect(helperProbeCalls).toHaveLength(1)

    /* 4. Unmet scenario returns error kind with truthful skipped verdict. */
    const tccRes = await invoke('line266-tcc-permission-permutations-and-revocation')
    expect(tccRes.kind).toBe('error')
    expect(JSON.parse(tccRes.text ?? '{}')).toMatchObject({ status: 'skipped' })

    /* 5. Disposing context cleanly aborts any active readiness command and unregisters it. */
    await ctx.fiber.dispose()
  })

  it('stays a complete no-op on ordinary production builds or non-readiness policy and respects real DesktopAssistService ancestry refusal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'assist-qual-real-prod-'))
    scratchDirs.push(root)
    const prod = makeSealedAppLayout(root, 'prod', { readiness: false })
    const ready = makeSealedAppLayout(root, 'ready', { readiness: true })

    const noopTeardownOps: DesktopAssistHostOps['teardownOps'] = {
      mkdir: async () => {},
      writeTempAndFsync: async () => {},
      renameAtomic: async () => {},
      fsyncDirectory: async () => {},
      readFileUtf8: async () => undefined,
      unlinkIfExists: async () => {},
      statPath: async () => undefined,
      probeProcessGroupAlive: () => false,
      inspectProcess: () => undefined,
      waitpidNoHang: () => 'exited',
      signalProcess: () => 'ok',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
      nowMs: () => 1000,
      sleep: async () => {},
    }

    const realReadyService = new DesktopAssistService(
      {},
      [],
      {
        execPath: () => ready.sealed.nodePath,
        env: () => ({ OCTOPUS_APP_DATA: ready.appDataDir }),
        dshHome: () => ready.dshHome,
        platform: () => 'darwin',
        arch: () => 'arm64',
        teardownOps: noopTeardownOps,
        verifyCarrierAncestry: () => false,
      },
    )

    const ctx = new Context()
    await ctx.plugin(CommandRuntime)

    expect(mountReadinessQualificationHook(ctx, realReadyService, {
      execPath: '/usr/local/bin/node',
      dshHome: () => ready.dshHome,
    })).toBe(false)

    expect(mountReadinessQualificationHook(ctx, realReadyService, {
      execPath: prod.sealed.nodePath,
      dshHome: () => prod.dshHome,
    })).toBe(false)

    const defaultOffService: QualificationHostService = {
      policy: DEFAULT_ASSIST_POLICY_CONFIG,
      inspectCarrierReadiness: () => realReadyService.inspectCarrierReadiness(),
      launchTask: async () => ({ ok: false, code: 'POLICY_DISABLED', reason: 'off' }),
      readColdHistoryOverview: async () => ({ status: 'empty-first-use', tasks: [], actions: [] }),
      runInstalledDiagnostic: () => ({ ok: false, readiness: realReadyService.inspectCarrierReadiness() }),
    }
    expect(mountReadinessQualificationHook(ctx, defaultOffService, {
      execPath: ready.sealed.nodePath,
      dshHome: () => ready.dshHome,
    })).toBe(false)

    const spawnSpy = vi.fn()
    expect(mountReadinessQualificationHook(ctx, realReadyService, {
      execPath: ready.sealed.nodePath,
      dshHome: () => ready.dshHome,
      osEdge: makeFakeEdge({ spawn: spawnSpy }),
    })).toBe(true)
    await new Promise(resolveTick => setTimeout(resolveTick, 0))

    const fakeAgent = { id: 'agent_no_ancestry' } as Agent
    const def = ctx.commands.find(fakeAgent, 'assist-p0-qualify')
    expect(def).toBeDefined()
    const res = await def!.handler({
      commandId: CommandId('cmd_2'),
      agent: fakeAgent,
      rawInput: 'line266-human-origin-native-start-and-two-window-edit',
      attachments: [],
      signal: new AbortController().signal,
    })
    expect(res.kind).toBe('error')
    expect(JSON.parse(res.text ?? '{}')).toMatchObject({ status: 'skipped' })
    expect(spawnSpy).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('covers display parsing, build identity probes, sealed fixture app verification, READY framing, state parsing, and OS edge errors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'assist-qual-edge-'))
    scratchDirs.push(root)
    const { sealed, dshHome } = makeSealedAppLayout(root, 'edge', {
      readiness: true,
      infoPlist: '<key>CFBundleShortVersionString</key><string>1.2.3</string><key>CFBundleVersion</key><string>1.2.3</string>',
    })

    /* Display topology parser branches. */
    expect(parseQualificationDisplayTopologyJson('not-json')).toEqual([])
    expect(parseQualificationDisplayTopologyJson('[]')).toEqual([])
    expect(parseQualificationDisplayTopologyJson(JSON.stringify({
      SPDisplaysDataType: [
        'skip',
        {
          spdisplays_ndrvs: [
            'skip',
            { _spdisplays_displayID: 'id-1', _spdisplays_pixels: '1920 x 1080' },
            { _name: 'External', _spdisplays_resolution: '2560 x 1440' },
            { _spdisplays_resolution: 'unparseable' },
            {},
          ],
        },
        {},
      ],
    }))).toEqual([
      { displayId: 'id-1', width: 1920, height: 1080 },
      { displayId: 'External#2', width: 2560, height: 1440 },
      { displayId: 'display-3', width: 0, height: 0 },
      { displayId: 'display-4', width: 0, height: 0 },
    ])
    expect(parseQualificationDisplayTopologyJson(JSON.stringify({}))).toEqual([])

    /* parseDisposableFixtureStateJson branches (NEVER defaults malformed/missing state to 0). */
    expect(parseDisposableFixtureStateJson('{bad')).toBeUndefined()
    expect(parseDisposableFixtureStateJson('[]')).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({ pid: 'bad' }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [123],
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: 'A',
      contactValue: 'B',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: [{ windowTitle: 'Form Draft', displayId: 'disp-1' }],
    }))).toEqual({
      pid: 42,
      secureReadCounter: 0,
      deptValue: 'A',
      contactValue: 'B',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: [{ windowTitle: 'Form Draft', displayId: 'disp-1' }],
    })
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: 'A',
      contactValue: 'B',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      focusGainedCount: 0,
      windowCount: 2,
      windowDisplays: [{ windowNumber: 101, windowTitle: 'Form Draft', displayId: 'disp-1' }],
    }))).toEqual({
      pid: 42,
      secureReadCounter: 0,
      deptValue: 'A',
      contactValue: 'B',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      focusGainedCount: 0,
      windowCount: 2,
      windowDisplays: [{ windowNumber: 101, windowTitle: 'Form Draft', displayId: 'disp-1' }],
    })
    /* Malformed optional focusGainedCount, windowCount, or windowDisplays fail closed as undefined. */
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      focusGainedCount: -1,
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowCount: -1,
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: [{ windowNumber: 0, windowTitle: 'Form Draft', displayId: 'disp-1' }],
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: 'not-array',
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: ['bad'],
    }))).toBeUndefined()
    expect(parseDisposableFixtureStateJson(JSON.stringify({
      pid: 42,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form],
      windowDisplays: [{ windowTitle: 123, displayId: 'disp-1' }],
    }))).toBeUndefined()

    /* inspectSealedBuildIdentity positive & negative branches. */
    expect(inspectSealedBuildIdentity(sealed, 'public-developer-id', 'TEAM999999', makeFakeEdge())).toEqual({
      appVersion: '1.2.3',
      signingMode: 'public-developer-id',
      teamId: 'TEAM999999',
      helperCdHash: VALID_CDHASH,
      allowTestHarness: false,
      manifestVerified: true,
    })
    const failingIdentity = inspectSealedBuildIdentity(sealed, 'internal-adhoc', undefined, {
      existsSync: () => true,
      readFileUtf8: () => { throw new Error('unreadable plist') },
      spawnSync: cmd => (cmd === '/usr/bin/codesign'
        ? { status: 0, stdout: 'no-hash', stderr: '' }
        : { status: 0, stdout: '{bad-json', stderr: '' }),
    })
    expect(failingIdentity.appVersion).toBe('')
    expect(failingIdentity.helperCdHash).toBe('')
    expect(failingIdentity.manifestVerified).toBe(false)
    expect(failingIdentity.allowTestHarness).toBe(true)

    const nonObjSeal = inspectSealedBuildIdentity(sealed, 'internal-adhoc', undefined, {
      existsSync: () => false,
      spawnSync: cmd => (cmd === '/usr/bin/codesign'
        ? { status: 1, stdout: '', stderr: '' }
        : { status: 0, stdout: '[]', stderr: '' }),
    })
    expect(nonObjSeal.manifestVerified).toBe(false)
    const emptyPlist = makeSealedAppLayout(root, 'empty-plist', {
      readiness: true,
      infoPlist: '<plist version="1.0"><dict></dict></plist>',
    })
    expect(inspectSealedBuildIdentity(emptyPlist.sealed, 'internal-adhoc', undefined, makeFakeEdge()).appVersion).toBe('')
    const nonzeroSeal = inspectSealedBuildIdentity(sealed, 'internal-adhoc', undefined, {
      existsSync: () => false,
      spawnSync: () => ({ status: 1, stdout: '', stderr: '' }),
    })
    expect(nonzeroSeal.manifestVerified).toBe(false)

    /* verifySealedFixtureApp branches (manifest, SHA, binary presence, lipo arm64, codesign verify + display). */
    const verifiedApp = verifySealedFixtureApp(sealed, makeFakeEdge())
    expect(verifiedApp).toEqual({
      ok: true,
      artifact: {
        appDir: join(sealed.appRoot, 'Contents/Resources/resources/assist', SEALED_FIXTURE_APP_REL_PATH),
        exePath: join(
          sealed.appRoot,
          'Contents/Resources/resources/assist',
          SEALED_FIXTURE_APP_REL_PATH,
          'Contents/MacOS',
          QUALIFICATION_FIXTURE_APP_NAME,
        ),
        arch: 'arm64',
        bundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
        signingTeam: 'adhoc',
        version: QUALIFICATION_FIXTURE_VERSION,
        codeSignValid: true,
      },
    })
    /* Non-adhoc TeamIdentifier parsing. */
    const teamVerified = verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: (cmd, args) => {
        if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
          return { status: 0, stdout: '', stderr: `Identifier=${QUALIFICATION_FIXTURE_BUNDLE_ID}\nTeamIdentifier=TEAM777777\n` }
        }
        return makeFakeEdge().spawnSync(cmd, args, { encoding: 'utf8' })
      },
    }))
    expect(teamVerified).toMatchObject({ ok: true, artifact: { signingTeam: 'TEAM777777' } })

    expect(verifySealedFixtureApp(sealed, { existsSync: () => false }).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, { readFileUtf8: () => '{bad' }).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, { readFileUtf8: () => '[]' }).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, { readFileUtf8: () => JSON.stringify({ files: 'nope' }) }).ok).toBe(false)

    const noFixture = makeSealedAppLayout(root, 'nofix', { readiness: true, includeFixtureApp: false })
    expect(verifySealedFixtureApp(noFixture.sealed, makeFakeEdge()).ok).toBe(false)

    const missingPlist = makeSealedAppLayout(root, 'missplist', { readiness: true })
    rmSync(join(missingPlist.appRoot, 'Contents/Resources/resources/assist', SEALED_FIXTURE_PLIST_REL_PATH))
    expect(verifySealedFixtureApp(missingPlist.sealed, makeFakeEdge()).ok).toBe(false)

    const missingExe = makeSealedAppLayout(root, 'missexe', { readiness: true, omitFixtureExe: true })
    expect(verifySealedFixtureApp(missingExe.sealed, makeFakeEdge()).ok).toBe(false)

    const tampered = makeSealedAppLayout(root, 'tamper', { readiness: true, tamperFixturePlist: true })
    expect(verifySealedFixtureApp(tampered.sealed, makeFakeEdge()).ok).toBe(false)

    /* Missing or mismatched signed fixture executable SHA-256 fails closed (never silently refreshes). */
    const noExeSha = makeSealedAppLayout(root, 'noexesha', { readiness: true, omitExeShaFromManifest: true })
    expect(verifySealedFixtureApp(noExeSha.sealed, makeFakeEdge()).ok).toBe(false)
    const tamperedExe = makeSealedAppLayout(root, 'tamperexe', { readiness: true, tamperFixtureExe: true })
    const tamperedExeRes = verifySealedFixtureApp(tamperedExe.sealed, makeFakeEdge())
    expect(tamperedExeRes.ok).toBe(false)

    /* Verify default OS edge resolution (no edge arg) on absent manifest path. */
    expect(verifySealedFixtureApp({ ...sealed, manifestPath: join(root, 'no-such-manifest.json') }).ok).toBe(false)

    /* Wrong/missing bundleId & version inside an otherwise SHA-valid Info.plist fails closed. */
    const wrongPlist = '<plist version="1.0"><dict></dict></plist>'
    const wrongPlistApp = makeSealedAppLayout(root, 'wrong-plist', { readiness: true })
    const wrongAssistDir = join(wrongPlistApp.appRoot, 'Contents/Resources/resources/assist')
    writeFileSync(join(wrongAssistDir, SEALED_FIXTURE_PLIST_REL_PATH), wrongPlist)
    writeFileSync(join(wrongAssistDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      files: {
        [SEALED_FIXTURE_PLIST_REL_PATH]: createHash('sha256').update(wrongPlist, 'utf8').digest('hex'),
        [SEALED_FIXTURE_EXE_REL_PATH]: SAMPLE_FIXTURE_EXE_SHA,
      },
    }))
    expect(verifySealedFixtureApp(wrongPlistApp.sealed, makeFakeEdge()).ok).toBe(false)

    /* Universal (fat) binary or non-arm64 binary fails closed. */
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: cmd => (cmd === '/usr/bin/lipo'
        ? { status: 0, stdout: 'arm64 x86_64\n', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }),
    })).ok).toBe(false)

    /* lipo non-arm64 or failure fails closed. */
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: cmd => (cmd === '/usr/bin/lipo'
        ? { status: 1, stdout: '', stderr: 'lipo err' }
        : { status: 0, stdout: '', stderr: '' }),
    })).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: cmd => (cmd === '/usr/bin/lipo'
        ? { status: 0, stdout: 'x86_64\n', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }),
    })).ok).toBe(false)

    /* codesign --verify or --display failures fail closed. */
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: (cmd, args) => {
        if (cmd === '/usr/bin/codesign' && args.includes('--verify')) {
          return { status: 1, stdout: '', stderr: 'invalid signature' }
        }
        return makeFakeEdge().spawnSync(cmd, args, { encoding: 'utf8' })
      },
    })).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: (cmd, args) => {
        if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
          return { status: 1, stdout: '', stderr: 'display err' }
        }
        return makeFakeEdge().spawnSync(cmd, args, { encoding: 'utf8' })
      },
    })).ok).toBe(false)
    expect(verifySealedFixtureApp(sealed, makeFakeEdge({
      spawnSync: (cmd, args) => {
        if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
          return { status: 0, stdout: '', stderr: 'no identifier or team\n' }
        }
        return makeFakeEdge().spawnSync(cmd, args, { encoding: 'utf8' })
      },
    })).ok).toBe(false)

    /* Runtime ops edge branches: probePermissions (--probe-permissions), probeDisplays, readSessionJsonl, checkFocusStolenToFixture. */
    const errOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: {
        spawnSync: () => ({ status: 1, stdout: '', stderr: '' }),
      },
    })
    const failedProbeShape = { ok: false, accessibility: false, inputMonitoring: false, screenRecording: false }
    expect(await errOps.probePermissions()).toMatchObject(failedProbeShape)
    expect(await errOps.probeDisplays()).toEqual([])
    expect(await errOps.checkFocusStolenToFixture!(123)).toMatchObject({ ok: false })
    expect(await errOps.readSessionJsonl('missing-sess')).toBeUndefined()

    const badProbeJsonOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: {
        spawnSync: vi.fn()
          .mockReturnValueOnce({ status: 0, stdout: '{bad', stderr: '' })
          .mockReturnValueOnce({ status: 0, stdout: '[]', stderr: '' })
          .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ ok: false }), stderr: '' })
          .mockReturnValueOnce({
            status: 0,
            stdout: JSON.stringify({ ok: true, permissions: { accessibility: 'yes', inputMonitoring: false, screenRecording: false } }),
            stderr: '',
          })
          .mockReturnValueOnce({ status: 0, stdout: 'not-a-pid\n', stderr: '' })
          .mockReturnValueOnce({ status: 0, stdout: '5150\n', stderr: '' })
          .mockReturnValueOnce({ status: 0, stdout: '9999\n', stderr: '' }),
      },
    })
    expect(await badProbeJsonOps.probePermissions()).toMatchObject(failedProbeShape)
    expect(await badProbeJsonOps.probePermissions()).toMatchObject(failedProbeShape)
    expect(await badProbeJsonOps.probePermissions()).toMatchObject(failedProbeShape)
    expect(await badProbeJsonOps.probePermissions()).toMatchObject(failedProbeShape)
    expect(await badProbeJsonOps.checkFocusStolenToFixture!(5150)).toMatchObject({ ok: false })
    expect(await badProbeJsonOps.checkFocusStolenToFixture!(5150)).toEqual({ ok: true, frontmostPid: 5150, focusStolen: true })
    expect(await badProbeJsonOps.checkFocusStolenToFixture!(5150)).toEqual({ ok: true, frontmostPid: 9999, focusStolen: false })

    const emptySessDir = join(dshHome, 'sessions', '_no-cwd', 'empty-sess')
    mkdirSync(emptySessDir, { recursive: true })
    expect(await errOps.readSessionJsonl('empty-sess')).toBeUndefined()
    const throwReadOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: {
        existsSync: () => true,
        readdirSync: () => { throw new Error('EACCES') },
      },
    })
    expect(await throwReadOps.readSessionJsonl('empty-sess')).toBeUndefined()

    /* Pre-aborted and mid-READY aborted spawn fail closed cleanly without stale timers. */
    await expect(
      errOps.spawnDisposableFixture({ delayedAxMs: 0, signal: AbortSignal.abort() }),
    ).rejects.toThrow(/cancelled before spawning/)

    const readyAbortAc = new AbortController()
    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          spawn: () => {
            const ee = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              pid: 7009,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill(sig) {
                Object.assign(child, { signalCode: sig ?? 'SIGKILL' })
                queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGKILL') })
                return true
              },
            }
            setTimeout(() => { readyAbortAc.abort() }, 10)
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0, signal: readyAbortAc.signal }),
    ).rejects.toThrow(/READY cancelled/)

    /* spawnDisposableFixture error, mismatched READY PID, timeout, stubborn SIGKILL reap, revalidateProbe, and state-read branches. */
    await expect(errOps.spawnDisposableFixture({ delayedAxMs: -1 })).rejects.toThrow(/invalid delayedAxMs/)
    await expect(
      createDarwinQualificationRuntimeOps(tampered.sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge(),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/SHA-256 mismatch/)

    /* Missing child PID fails closed before READY wait. */
    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          spawn: () => {
            const ee = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill(sig) {
                Object.assign(child, { signalCode: sig ?? 'SIGKILL' })
                queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGKILL') })
                return true
              },
            }
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/valid child PID/)

    /* Mismatched READY PID (child.pid=3210 vs "READY 8765\n") fails closed & kills child. */
    const mismatchKilled = vi.fn()
    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          spawn: () => {
            const ee = new EventEmitter()
            const stdout = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              pid: 3210,
              stdout,
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill(sig) {
                mismatchKilled(sig)
                Object.assign(child, { signalCode: sig ?? 'SIGKILL' })
                queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGKILL') })
                return true
              },
            }
            queueMicrotask(() => { stdout.emit('data', Buffer.from('READY 8765\n')) })
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/READY pid \(8765\) does not match owned child\.pid \(3210\)/)
    expect(mismatchKilled).toHaveBeenCalledWith('SIGKILL')

    /* Early exit & spawn error & timeout during READY wait. */
    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          spawn: () => {
            const ee = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              pid: 7001,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill: () => true,
            }
            queueMicrotask(() => {
              Object.assign(child, { exitCode: 2 })
              ee.emit('exit', 2, null)
            })
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/exited early/)

    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          spawn: () => {
            const ee = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              pid: 7002,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill: () => true,
            }
            queueMicrotask(() => { ee.emit('error', new Error('ENOENT')) })
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/ENOENT/)

    const killOnTimeout = vi.fn()
    await expect(
      createDarwinQualificationRuntimeOps(sealed, {
        dshHome: () => dshHome,
        osEdge: makeFakeEdge({
          readyTimeoutMs: 25,
          spawn: () => {
            const ee = new EventEmitter()
            const child: QualificationOwnedChildProcess = {
              pid: 7003,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null,
              signalCode: null,
              once(ev, listener) { return ee.once(ev, listener) },
              kill(sig) {
                killOnTimeout(sig)
                Object.assign(child, { signalCode: sig ?? 'SIGKILL' })
                queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGKILL') })
                return true
              },
            }
            return child
          },
        }),
      }).spawnDisposableFixture({ delayedAxMs: 0 }),
    ).rejects.toThrow(/READY timeout/)
    expect(killOnTimeout).toHaveBeenCalledWith('SIGKILL')

    /* Stubborn child ignores SIGTERM -> escalates to SIGKILL; rmSync failure contained; bad state -> undefined. */
    const stubbornSignals: string[] = []
    let psFails = true
    const stubbornOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        rmSync: () => { throw new Error('EPERM') },
        spawnSync: (cmd, args) => {
          if (cmd === '/bin/ps' && psFails) return { status: 1, stdout: '', stderr: '' }
          return makeFakeEdge().spawnSync(cmd, args, { encoding: 'utf8' })
        },
        spawn: (_exe, args) => {
          expect(args).toContain('--delayed-ax-ms')
          const ee = new EventEmitter()
          const stdout = new EventEmitter()
          const child: QualificationOwnedChildProcess = {
            pid: 6161,
            stdout,
            stderr: new EventEmitter(),
            exitCode: null,
            signalCode: null,
            once(ev, listener) { return ee.once(ev, listener) },
            kill(sig) {
              stubbornSignals.push(sig ?? 'SIGTERM')
              if (sig === 'SIGKILL') {
                Object.assign(child, { signalCode: 'SIGKILL' })
                queueMicrotask(() => { ee.emit('exit', null, 'SIGKILL') })
              }
              return true
            },
          }
          queueMicrotask(() => {
            stdout.emit('data', Buffer.from('booting...\r\n'))
            stdout.emit('data', Buffer.from('READY 6161\n'))
          })
          return child
        },
      }),
    })
    const handle = await stubbornOps.spawnDisposableFixture({ delayedAxMs: 150 })
    expect(await handle.readEventLog()).toBe('')
    expect(await handle.readState()).toBeUndefined()
    expect(handle.probe.documents).toEqual([])

    /* Write valid state.json + allow ps to succeed, then revalidateProbe refreshes startTime & documents. */
    psFails = false
    writeFileSync(handle.stateFilePath, JSON.stringify({
      pid: 6161,
      secureReadCounter: 0,
      deptValue: '',
      contactValue: '',
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
    }))
    const refreshed = await handle.revalidateProbe?.()
    expect(refreshed?.startTime).toBe('Mon Dec 22 12:00:00 2026')
    expect(refreshed?.documents).toEqual([QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact])

    /* Corrupt state.json returns undefined rather than fabricating 0. */
    writeFileSync(handle.stateFilePath, '{bad')
    expect(await handle.readState()).toBeUndefined()

    const reapOk = await handle.terminateAndJoin(50)
    expect(reapOk).toEqual({ reaped: true })
    expect(stubbornSignals).toEqual(['SIGTERM', 'SIGKILL'])
    /* Revalidating after exit reports alive: false fail-closed. */
    expect((await handle.revalidateProbe?.())?.alive).toBe(false)
    expect(await handle.terminateAndJoin(50)).toEqual({ reaped: true })

    /* Unreapable child that ignores both SIGTERM and SIGKILL returns { reaped: false } within reapTimeoutMs,
       and a late exit emitted after timeout is safely ignored by waitExitBounded. */
    let lateStuckEmitter: EventEmitter | undefined
    const stuckOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        reapTimeoutMs: 40,
        spawn: () => {
          const ee = new EventEmitter()
          lateStuckEmitter = ee
          const stdout = new EventEmitter()
          const child: QualificationOwnedChildProcess = {
            pid: 6363,
            stdout,
            stderr: new EventEmitter(),
            exitCode: null,
            signalCode: null,
            once(ev, listener) { return ee.once(ev, listener) },
            kill: () => true,
          }
          queueMicrotask(() => { stdout.emit('data', Buffer.from('READY 6363\n')) })
          return child
        },
      }),
    })
    const stuckHandle = await stuckOps.spawnDisposableFixture({ delayedAxMs: 0 })
    const stuckReap = await stuckHandle.terminateAndJoin(20)
    expect(stuckReap).toMatchObject({ reaped: false })
    lateStuckEmitter?.emit('exit', null, 'SIGKILL')

    /* Tampering manifest between spawn and revalidateProbe degrades probe fail-closed. */
    const recheckTamperedOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        existsSync: p => (recheckTampered && p === sealed.manifestPath ? false : existsSync(p)),
        spawn: () => {
          const ee = new EventEmitter()
          const stdout = new EventEmitter()
          const child: QualificationOwnedChildProcess = {
            pid: 6262,
            stdout,
            stderr: new EventEmitter(),
            exitCode: null,
            signalCode: null,
            once(ev, listener) { return ee.once(ev, listener) },
            kill(sig) {
              Object.assign(child, { signalCode: sig ?? 'SIGTERM' })
              queueMicrotask(() => { ee.emit('exit', null, sig ?? 'SIGTERM') })
              return true
            },
          }
          queueMicrotask(() => { stdout.emit('data', Buffer.from('READY 6262\n')) })
          return child
        },
      }),
    })
    let recheckTampered = false
    const recheckHandle = await recheckTamperedOps.spawnDisposableFixture({ delayedAxMs: 0 })
    recheckTampered = true
    const degraded = await recheckHandle.revalidateProbe?.()
    expect(degraded?.arch).toBe('unknown')
    expect(degraded?.codeSignValid).toBe(false)
    await recheckHandle.terminateAndJoin(50)

    /* createReadinessQualificationController non-bundle & valid paths + createDefaultQualificationOsEdge smoke. */
    const dummyService: QualificationHostService = {
      policy: DEFAULT_ASSIST_POLICY_CONFIG,
      inspectCarrierReadiness: () => ({
        platformSupported: false,
        policy: DEFAULT_ASSIST_POLICY_CONFIG,
        sealedBundleDetected: false,
        canonicalAppDataDir: undefined,
        carrierAncestryVerified: false,
        shellLivenessChannelAttached: false,
        canLaunchGuide: false,
        canLaunchEdit: false,
        blockers: [],
      }),
      launchTask: async () => ({ ok: false, code: 'POLICY_DISABLED', reason: 'off' }),
      readColdHistoryOverview: async () => ({ status: 'empty-first-use', tasks: [], actions: [] }),
      runInstalledDiagnostic: () => ({
        ok: false,
        readiness: {
          platformSupported: false,
          policy: DEFAULT_ASSIST_POLICY_CONFIG,
          sealedBundleDetected: false,
          canonicalAppDataDir: undefined,
          carrierAncestryVerified: false,
          shellLivenessChannelAttached: false,
          canLaunchGuide: false,
          canLaunchEdit: false,
          blockers: [],
        },
      }),
    }
    expect(createReadinessQualificationController(dummyService, {
      execPath: '/usr/local/bin/node',
      dshHome: () => dshHome,
    })).toBeUndefined()
    expect(createReadinessQualificationController(dummyService, {
      execPath: sealed.nodePath,
      dshHome: () => dshHome,
      fixtureSigningTeam: 'adhoc',
      locale: 'en',
      osEdge: makeFakeEdge(),
    })).toBeDefined()
    expect(createReadinessQualificationController(dummyService, {
      execPath: sealed.nodePath,
      dshHome: () => dshHome,
      signingMode: 'public-developer-id',
      expectedTeamId: 'TEAM123456',
      osEdge: makeFakeEdge(),
    })).toBeDefined()

    const defaultEdge = createDefaultQualificationOsEdge()
    expect(defaultEdge.pid()).toBe(process.pid)
    const liveMono = defaultEdge.nowMonotonicNs()
    expect(typeof liveMono).toBe('bigint')
    expect(liveMono > 0n).toBe(true)

    /* Audit47 Finding 1 & 2: default multi-frame v4 zstd readback, corrupt zstd rejection, non-canonical filename rejection,
       and killError (error event without exit) returning reaped=false while retaining scratch directory! */
    const zstdSessDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent('sess_zstd_multi'))
    mkdirSync(zstdSessDir, { recursive: true })
    const zstdOpts = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
    const frame1 = zstdCompressSync(
      Buffer.from(`${JSON.stringify({ version: 4, id: 'sess_zstd_multi', agentPreset: 'desktop-assist' })}\n`),
      zstdOpts,
    )
    const frame2 = zstdCompressSync(
      Buffer.from(`${JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } })}\n`),
      zstdOpts,
    )
    const frameLarge = zstdCompressSync(Buffer.from(`{"type":"meta","pad":"${'x'.repeat(300)}"}\n`))
    const frameTwoBlocks = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x02, 0x08, 0x00, 0x00, 0x41, 0x09, 0x00, 0x00, 0x42])
    const frameNoChecksum = zstdCompressSync(Buffer.from('{"type":"step/start","data":{}}\n'))
    writeFileSync(join(zstdSessDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frameNoChecksum, frameLarge, frame2]))
    const zstdOps = createDarwinQualificationRuntimeOps(sealed, { dshHome: () => dshHome })
    const decodedMulti = await zstdOps.readSessionJsonl('sess_zstd_multi')
    expect(decodedMulti).toContain('"id":"sess_zstd_multi"')
    expect(decodedMulti).toContain('"step/start"')
    expect(decodedMulti).toContain('"completed"')

    const twoBlkDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent('sess_two_blk'))
    mkdirSync(twoBlkDir, { recursive: true })
    writeFileSync(join(twoBlkDir, 'session.v4.jsonl.zstd'), frameTwoBlocks)
    expect(await zstdOps.readSessionJsonl('sess_two_blk')).toBe('AB')

    /* Empty zstd file, arbitrary non-canonical .jsonl filename, and corrupt zstd frames fail closed. */
    const emptyZstdDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent('sess_empty_zstd'))
    mkdirSync(emptyZstdDir, { recursive: true })
    writeFileSync(join(emptyZstdDir, 'session.v4.jsonl.zstd'), Buffer.alloc(0))
    expect(await zstdOps.readSessionJsonl('sess_empty_zstd')).toBe('')

    const nonCanonDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent('sess_noncanon'))
    mkdirSync(nonCanonDir, { recursive: true })
    writeFileSync(join(nonCanonDir, 'arbitrary.jsonl'), '{"id":"sess_noncanon"}\n')
    expect(await zstdOps.readSessionJsonl('sess_noncanon')).toBeUndefined()

    const badCsum = Buffer.from(frame1)
    badCsum[badCsum.length - 1] = (badCsum[badCsum.length - 1] ?? 0) ^ 0xff
    const corruptCases: Buffer[] = [
      Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x18]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x07, 0x00, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x81, 0x00, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x00, 0x01, 0x00, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x01, 0x0b, 0x00, 0x00, 0x41, 0x00, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x03, 0x00, 0x00, 0x00]),
      badCsum,
    ]
    for (const [idx, buf] of corruptCases.entries()) {
      const cDir = join(dshHome, 'sessions', '_no-cwd', encodeURIComponent(`sess_bad_z_${String(idx)}`))
      mkdirSync(cDir, { recursive: true })
      writeFileSync(join(cDir, 'session.v4.jsonl.zstd'), buf)
      expect(await zstdOps.readSessionJsonl(`sess_bad_z_${String(idx)}`)).toBeUndefined()
    }

    /* Audit47 Finding 2: error event without exit is NOT reaped and retains scratch! */
    const killErrOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        reapTimeoutMs: 90,
        spawn: () => {
          const ee = new EventEmitter()
          const stdout = new EventEmitter()
          const child: QualificationOwnedChildProcess = {
            pid: 5199,
            stdout,
            stderr: new EventEmitter(),
            exitCode: null,
            signalCode: null,
            once: (ev, fn) => ee.once(ev, fn),
            kill: (sig) => {
              if (sig === 'SIGTERM') {
                queueMicrotask(() => { ee.emit('error', new Error('synthetic termination denial')) })
                throw new Error('EPERM')
              }
              return false
            },
          }
          queueMicrotask(() => { stdout.emit('data', Buffer.from('READY 5199\n')) })
          return child
        },
      }),
    })
    const killErrHandle = await killErrOps.spawnDisposableFixture({ delayedAxMs: 0 })
    writeFileSync(killErrHandle.eventLogPath, 'retained\n')
    const killErrReap = await killErrHandle.terminateAndJoin(10)
    expect(killErrReap?.reaped).toBe(false)
    expect(killErrReap?.reason).toContain('synthetic termination denial')
    expect(killErrReap?.reason).toContain('kill signal failed')
    expect(existsSync(killErrHandle.eventLogPath)).toBe(true)
    rmSync(join(killErrHandle.eventLogPath, '..'), { recursive: true, force: true })

    /* Audit47 Finding 6: hex _spdisplays_displayID normalizes to decimal NSScreenNumber string. */
    const hexDisplays = parseQualificationDisplayTopologyJson(JSON.stringify({
      SPDisplaysDataType: [{
        spdisplays_ndrvs: [
          { _spdisplays_displayID: '0x1b567890', _spdisplays_pixels: '2560 x 1440' },
          { _spdisplays_displayID: '0x00000001', _spdisplays_pixels: '1920 x 1080' },
          { _spdisplays_displayID: '0x1ffffffff', _spdisplays_pixels: '1280 x 720' },
        ],
      }],
    }))
    expect(hexDisplays.map(d => d.displayId)).toEqual(['458651792', '1', '0x1ffffffff'])

    /* Audit47 Finding 4: mounted build drift clears accumulator and refuses status/summary/scenario! */
    let liveCdHash = VALID_CDHASH
    const driftReadiness = {
      platformSupported: true,
      policy: createReadinessDiagnosticSealedPolicy('adhoc'),
      sealedBundleDetected: true,
      canonicalAppDataDir: '/tmp/app-data',
      carrierAncestryVerified: true,
      shellLivenessChannelAttached: true,
      canLaunchGuide: true,
      canLaunchEdit: true,
      blockers: [],
    }
    const driftSvc: QualificationHostService = {
      policy: createReadinessDiagnosticSealedPolicy('adhoc'),
      inspectCarrierReadiness: () => driftReadiness,
      runInstalledDiagnostic: () => ({
        ok: true,
        readiness: driftReadiness,
        diagnostic: { executed: 15, passed: 15, failed: 0 },
      }),
      launchTask: async () => ({ ok: false, code: 'POLICY_DISABLED', reason: 'unused in drift test' }),
      readColdHistoryOverview: async () => ({ status: 'ok', unitVersion: 3, tasks: [], actions: [], standaloneRecoveryActions: [] }),
    }
    const driftCtx = new Context()
    const driftMounted = mountReadinessQualificationHook(driftCtx, driftSvc, {
      execPath: sealed.nodePath,
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        spawnSync: (cmd, args) => {
          if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
            return { status: 0, stdout: '', stderr: `CDHash=${liveCdHash}\n` }
          }
          if (cmd === '/usr/bin/codesign') return { status: 0, stdout: '', stderr: '' }
          return { status: 0, stdout: 'arm64\n', stderr: '' }
        },
      }),
    })
    expect(driftMounted).toBe(true)
    await driftCtx.plugin(CommandRuntime)
    const driftAgent = { id: 'agent_drift_test' } as Agent
    const driftCmd = driftCtx.commands.find(driftAgent, 'assist-p0-qualify')
    expect(driftCmd).toBeDefined()
    const invokeDrift = (rawInput: string) => driftCmd!.handler({
      commandId: CommandId(`cmd_drift_${rawInput}`),
      agent: driftAgent,
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    })
    const driftBefore = await invokeDrift('summary')
    expect(driftBefore.kind).toBe('success')
    liveCdHash = 'b'.repeat(40)
    const driftAfterSummary = await invokeDrift('summary')
    expect(driftAfterSummary.kind).toBe('error')
    expect(driftAfterSummary.text).toContain('drifted')
    const driftAfterStatus = await invokeDrift('status')
    expect(driftAfterStatus.kind).toBe('error')
    expect(driftAfterStatus.text).toContain('drifted')
    await driftCtx.fiber.dispose()

    /* Targeted checkProcessAliveCount uses `/bin/ps -o pid= -p <pid>` only on owned valid PIDs. */
    const psAliveCalls: string[][] = []
    const aliveOps = createDarwinQualificationRuntimeOps(sealed, {
      dshHome: () => dshHome,
      osEdge: makeFakeEdge({
        spawnSync: (cmd, args) => {
          psAliveCalls.push([cmd, ...args])
          if (cmd === '/bin/ps' && args[3] === '2200') return { status: 0, stdout: '  2200\n', stderr: '' }
          return { status: 1, stdout: '', stderr: '' }
        },
      }),
    })
    expect(await aliveOps.checkProcessAliveCount!([2200, 2200, 2201, 1, -5])).toBe(1)
    expect(psAliveCalls).toEqual([
      ['/bin/ps', '-o', 'pid=', '-p', '2200'],
      ['/bin/ps', '-o', 'pid=', '-p', '2201'],
    ])
    const tmpEdgeDir = defaultEdge.mkdtempSync(join(defaultEdge.tmpdir(), 'assist-edge-default-'))
    const f1 = join(tmpEdgeDir, 'a.txt')
    writeFileSync(f1, 'ok')
    expect(defaultEdge.existsSync(f1)).toBe(true)
    expect(defaultEdge.realpathSync?.(f1)).toBeTruthy()
    expect(defaultEdge.readFileUtf8(f1)).toBe('ok')
    expect(Buffer.from(defaultEdge.readFileBytes(f1)).toString('utf8')).toBe('ok')
    expect(defaultEdge.readdirSync(tmpEdgeDir)).toContain('a.txt')
    expect(defaultEdge.spawnSync(process.execPath, ['-v'], { encoding: 'utf8', timeout: 5_000 }).status).toBe(0)
    expect(defaultEdge.spawnSync(process.execPath, ['-e', 'process.exit(1)'], { encoding: 'utf8', timeout: 5_000 }).status).toBe(1)
    const nodeChild = defaultEdge.spawn(process.execPath, ['-v'], { stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise<void>((resolveExit) => { nodeChild.once('exit', () => { resolveExit() }) })
    defaultEdge.rmSync(tmpEdgeDir, { recursive: true, force: true })
  })
})

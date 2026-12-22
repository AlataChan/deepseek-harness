import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
  ASSIST_READINESS_DIAGNOSTIC_PROFILE,
  DEFAULT_ASSIST_POLICY_CONFIG,
  loadSealedDiagnosticProfile,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import { DesktopAssistService, type DesktopAssistHostEvent, type DesktopAssistHostOps } from '../src/assist-host.ts'
import {
  createReadinessDiagnosticSealedPolicy,
  DesktopAssistQualificationController,
  evaluateQualificationEvidence,
  isSealedReadinessDiagnosticPolicy,
  MAX_QUALIFICATION_DELAYED_AX_MS,
  MIN_DELAYED_SETTER_TRIALS,
  mountReadinessQualificationHook,
  parseFixtureEventLog,
  parseQualificationScenarioId,
  parseWorkerSessionJsonl,
  QUALIFICATION_FIXTURE_APP_NAME,
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_FIXTURE_DOCUMENTS,
  QUALIFICATION_FIXTURE_VERSION,
  QUALIFICATION_SCENARIO_IDS,
  QUALIFICATION_SCENARIO_SPECS,
  REQUIRED_TCC_PERMUTATIONS,
  verifyDisposableFixtureProcess,
  type DisposableFixtureProcessProbe,
  type OwnedDisposableFixtureHandle,
  type QualificationBuildIdentity,
  type QualificationCommandRegistry,
  type QualificationDisplayInfo,
  type QualificationEvidenceBundle,
  type QualificationHostService,
  type QualificationRunObservation,
  type QualificationRuntimeOps,
  type TccPermutationObservation,
} from '../src/assist-qualification.ts'

const VALID_CDHASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

function makeBuild(overrides: Partial<QualificationBuildIdentity> = {}): QualificationBuildIdentity {
  return {
    appVersion: '0.2.1 (42)',
    signingMode: 'internal-adhoc',
    helperCdHash: VALID_CDHASH,
    allowTestHarness: false,
    manifestVerified: true,
    ...overrides,
  }
}

function makeFixtureProbe(overrides: Partial<DisposableFixtureProcessProbe> = {}): DisposableFixtureProcessProbe {
  return {
    pid: 4321,
    startTime: 'Mon Dec 22 10:00:00 2026',
    executablePath: `/tmp/scratch/${QUALIFICATION_FIXTURE_APP_NAME}.app/Contents/MacOS/${QUALIFICATION_FIXTURE_APP_NAME}`,
    bundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
    signingTeam: 'adhoc',
    version: QUALIFICATION_FIXTURE_VERSION,
    codeSignValid: true,
    documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
    ...overrides,
  }
}

function makeDisplays(count = 2): readonly QualificationDisplayInfo[] {
  return Array.from({ length: count }, (_, idx) => ({
    displayId: `disp-${String(idx + 1)}`,
    width: 2560,
    height: 1440,
  }))
}

function makeRun(overrides: Partial<QualificationRunObservation> = {}): QualificationRunObservation {
  return {
    runId: 'assist_run_1',
    sessionId: 'sess_qual_1',
    supervisorPid: 2100,
    helperPid: 2200,
    helperPgid: 2200,
    runStartMonotonicNs: 1_000_000_000,
    runEndMonotonicNs: 5_000_000_000,
    handshakeOk: true,
    workerOutcome: 'completed',
    verifiedEdits: 2,
    hostEvents: [],
    teardownConfirmed: true,
    coldHistoryConfirmed: true,
    focusStolenToFixture: false,
    sessionLog: {
      validHeader: true,
      sessionId: 'sess_qual_1',
      agentPreset: 'desktop-assist',
      hasCwd: false,
      stepCount: 2,
      userMessageCount: 2,
      toolCallNames: ['observe_app', 'propose_edit'],
      turnEndKinds: ['completed'],
    },
    ...overrides,
  }
}

function makeTwoWindowFixtureJsonl(pid = 4321): string {
  return [
    JSON.stringify({ type: 'fixture_ready', pid, monotonicNs: 1_100_000_000, windows: 2 }),
    JSON.stringify({
      type: 'field_write',
      pid,
      monotonicNs: 2_000_000_000,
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
      pid,
      monotonicNs: 3_000_000_000,
      field: 'contact',
      requestedValue: 'Lin',
      finalValue: 'Lin',
      incarnation: 1,
      source: 'ax-delayed-cas-set',
      overwroteManualEdit: false,
      writeCounter: 2,
    }),
  ].join('\n')
}

function makeBundle(overrides: Partial<QualificationEvidenceBundle> = {}): QualificationEvidenceBundle {
  const fixtureEvents = parseFixtureEventLog(makeTwoWindowFixtureJsonl(), 4321, {
    startMonotonicNs: 1_000_000_000,
    endMonotonicNs: 5_000_000_000,
  })
  return {
    build: makeBuild(),
    permissions: { accessibility: true, inputMonitoring: true, screenRecording: true },
    displays: makeDisplays(2),
    operatorInteractive: true,
    fixtureProcess: makeFixtureProbe(),
    fixtureEvents,
    fixtureSecureReadCounter: 0,
    run: makeRun(),
    ...overrides,
  }
}

describe('Octopus Desktop Assistance P0 qualification diagnostic composition', () => {
  const tempDirs: string[] = []

  afterAll(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('loads sealedDiagnosticProfile only from sealed manifest.json and fails closed otherwise', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assist-qual-manifest-'))
    tempDirs.push(dir)

    expect(loadSealedDiagnosticProfile()).toBeUndefined()
    expect(loadSealedDiagnosticProfile('   ')).toBeUndefined()
    expect(loadSealedDiagnosticProfile(join(dir, 'absent.json'))).toBeUndefined()

    const badJson = join(dir, 'bad.json')
    await writeFile(badJson, '{not-json')
    expect(loadSealedDiagnosticProfile(badJson)).toBeUndefined()

    const arrJson = join(dir, 'arr.json')
    await writeFile(arrJson, '[]')
    expect(loadSealedDiagnosticProfile(arrJson)).toBeUndefined()

    const prodManifest = join(dir, 'prod.json')
    await writeFile(prodManifest, JSON.stringify({ schemaVersion: 1, files: {} }))
    expect(loadSealedDiagnosticProfile(prodManifest)).toBeUndefined()

    const wrongProfile = join(dir, 'wrong.json')
    await writeFile(wrongProfile, JSON.stringify({ schemaVersion: 1, sealedDiagnosticProfile: 'other', files: {} }))
    expect(loadSealedDiagnosticProfile(wrongProfile)).toBeUndefined()

    const readinessManifest = join(dir, 'readiness.json')
    await writeFile(
      readinessManifest,
      JSON.stringify({ schemaVersion: 1, sealedDiagnosticProfile: ASSIST_READINESS_DIAGNOSTIC_PROFILE, files: {} }),
    )
    expect(loadSealedDiagnosticProfile(readinessManifest)).toBe(ASSIST_READINESS_DIAGNOSTIC_PROFILE)
  })

  it('validates readiness sealed policy strictly against disposable fixture bounds and rejects widening', () => {
    const policy = createReadinessDiagnosticSealedPolicy('adhoc')
    expect(policy.guideEnabled).toBe(true)
    expect(policy.editEnabled).toBe(true)
    expect(policy.imageAssistEnabled).toBe(false)
    expect(policy.editAllowlist).toHaveLength(3)
    expect(isSealedReadinessDiagnosticPolicy(policy)).toBe(true)

    expect(() => createReadinessDiagnosticSealedPolicy('  ')).toThrow(/fixtureSigningTeam must be non-empty/)
    expect(isSealedReadinessDiagnosticPolicy(DEFAULT_ASSIST_POLICY_CONFIG)).toBe(false)

    const withImages = resolveAssistPolicyConfig({ ...policy, imageAssistEnabled: true })
    expect(isSealedReadinessDiagnosticPolicy(withImages)).toBe(false)

    const guideOnlyNoEdit = resolveAssistPolicyConfig({
      ...DEFAULT_ASSIST_POLICY_CONFIG,
      guideEnabled: true,
      editEnabled: false,
      editAllowlist: [],
    })
    expect(isSealedReadinessDiagnosticPolicy(guideOnlyNoEdit)).toBe(true)

    const fakeEditEmptyAllowlist = { ...policy, editEnabled: true, editAllowlist: [] }
    expect(isSealedReadinessDiagnosticPolicy(fakeEditEmptyAllowlist)).toBe(false)

    const userAppRule = resolveAssistPolicyConfig({
      ...policy,
      editAllowlist: [{
        bundleId: 'com.apple.TextEdit',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '1.0',
        controlRole: 'AXTextField',
        controlIdentifier: 'fixture-dept-field',
      }],
    })
    expect(isSealedReadinessDiagnosticPolicy(userAppRule)).toBe(false)

    const wildcardControl = resolveAssistPolicyConfig({
      ...policy,
      editAllowlist: [{
        bundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '1.0',
        controlRole: 'AXTextField',
      }],
    })
    expect(isSealedReadinessDiagnosticPolicy(wildcardControl)).toBe(false)

    const loopbackRoute = resolveAssistPolicyConfig({
      ...policy,
      approvedRoutes: [{
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        endpointUrl: 'http://127.0.0.1:8080/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        allowLoopbackHttp: true,
      }],
    })
    expect(isSealedReadinessDiagnosticPolicy(loopbackRoute)).toBe(false)

    const twoRoutes = resolveAssistPolicyConfig({
      ...policy,
      approvedRoutes: [
        ...policy.approvedRoutes,
        {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          endpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          allowLoopbackHttp: false,
        },
      ],
    })
    expect(isSealedReadinessDiagnosticPolicy(twoRoutes)).toBe(false)
  })

  it('parses closed scenario IDs and validates disposable fixture process identity fail-closed', () => {
    for (const id of QUALIFICATION_SCENARIO_IDS) {
      expect(parseQualificationScenarioId(`  ${id}  `)).toBe(id)
      expect(QUALIFICATION_SCENARIO_SPECS[id].id).toBe(id)
    }
    expect(parseQualificationScenarioId('arbitrary-scenario')).toBeUndefined()

    expect(verifyDisposableFixtureProcess(makeFixtureProbe())).toEqual({ ok: true })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ pid: 1 }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ startTime: ' ' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ executablePath: '/Applications/TextEdit.app/Contents/MacOS/TextEdit' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ bundleId: 'com.apple.TextEdit' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ version: '2.0' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ signingTeam: 'WRONGTEAM' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ codeSignValid: false }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ documents: [] }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ documents: ['file:///tmp/other/user.txt'] }))).toMatchObject({ ok: false })
  })

  it('parses actual fixture JSONL events with strict PID/monotonic filtering and rejects fabricated types', () => {
    const raw = [
      '',
      '{broken',
      '[]',
      JSON.stringify({ type: 'field_write', pid: 'bad', monotonicNs: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 9999, monotonicNs: 2_000_000_000, windows: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 500, windows: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 9_000_000_000, windows: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 1_500_000_000, windows: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 1_500_000_000 }),
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 2_000_000_000,
        field: 'department',
        requestedValue: 'Community Services',
        finalValue: 'Community Services',
        incarnation: 1,
        source: 'ax-cas-set',
        overwroteManualEdit: false,
        writeCounter: 1,
      }),
      JSON.stringify({ type: 'field_write', pid: 4321, monotonicNs: 2_000_000_000, field: 'department' }),
      JSON.stringify({
        type: 'manual_user_edit',
        pid: 4321,
        monotonicNs: 2_200_000_000,
        field: 'department',
        finalValue: 'UserText',
        incarnation: 1,
        manualEditVersion: 1,
      }),
      JSON.stringify({ type: 'manual_user_edit', pid: 4321, monotonicNs: 2_200_000_000, field: 'department' }),
      JSON.stringify({
        type: 'conditional_refused',
        pid: 4321,
        monotonicNs: 2_300_000_000,
        field: 'department',
        requestedValue: 'LateWrite',
        finalValue: 'UserText',
        incarnation: 1,
        manualEditVersion: 1,
        conditionalRefusedCounter: 1,
      }),
      JSON.stringify({ type: 'conditional_refused', pid: 4321, monotonicNs: 2_300_000_000, field: 'department' }),
      JSON.stringify({ type: 'control_replaced', pid: 4321, monotonicNs: 2_400_000_000, field: 'department', incarnation: 2 }),
      JSON.stringify({ type: 'control_replaced', pid: 4321, monotonicNs: 2_400_000_000 }),
      JSON.stringify({ type: 'third_window_opened', pid: 4321, monotonicNs: 2_500_000_000, windowCount: 3 }),
      JSON.stringify({ type: 'third_window_opened', pid: 4321, monotonicNs: 2_500_000_000 }),
      JSON.stringify({ type: 'secure_field_read_violation', pid: 4321, monotonicNs: 2_600_000_000, secureReadCounter: 1 }),
      JSON.stringify({ type: 'secure_field_read_violation', pid: 4321, monotonicNs: 2_600_000_000 }),
      JSON.stringify({ type: 'conditional_write_applied', pid: 4321, monotonicNs: 2_700_000_000 }),
    ].join('\n')

    const parsed = parseFixtureEventLog(raw, 4321, {
      startMonotonicNs: 1_000_000_000,
      endMonotonicNs: 5_000_000_000,
    })
    expect(parsed.events.map(e => e.type)).toEqual([
      'fixture_ready',
      'field_write',
      'manual_user_edit',
      'conditional_refused',
      'control_replaced',
      'third_window_opened',
      'secure_field_read_violation',
    ])
    expect(parsed.wrongPidLines).toBe(1)
    expect(parsed.outOfWindowLines).toBe(2)
    expect(parsed.malformedLines).toBe(11)
  })

  it('parses worker session JSONL header, tools, and turn outcomes', () => {
    const valid = [
      JSON.stringify({ version: 4, id: 'sess_1', agentPreset: 'desktop-assist' }),
      'not-json',
      '[]',
      JSON.stringify({ type: 'user/message', data: {} }),
      JSON.stringify({ type: 'step/start', data: {} }),
      JSON.stringify({ type: 'tool/call', data: { name: 'point_to_control' } }),
      JSON.stringify({ type: 'tool/call', data: 'non-object' }),
      JSON.stringify({ type: 'other/event', data: {} }),
      JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
      JSON.stringify({ type: 'user/message', data: {} }),
      JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      JSON.stringify({ type: 'turn/end', data: { reason: 'unexpected' } }),
    ].join('\n')

    const parsed = parseWorkerSessionJsonl(valid, 'sess_1')
    expect(parsed.validHeader).toBe(true)
    expect(parsed.stepCount).toBe(1)
    expect(parsed.userMessageCount).toBe(2)
    expect(parsed.toolCallNames).toEqual(['point_to_control'])
    expect(parsed.turnEndKinds).toEqual(['aborted', 'completed'])

    expect(parseWorkerSessionJsonl('', 'sess_1').validHeader).toBe(false)
    expect(parseWorkerSessionJsonl('{bad', 'sess_1').validHeader).toBe(false)
    expect(
      parseWorkerSessionJsonl(JSON.stringify({ id: 'sess_1', agentPreset: 'desktop-assist', cwd: '/tmp' }), 'sess_1').validHeader,
    ).toBe(false)
    expect(
      parseWorkerSessionJsonl(JSON.stringify({ id: 123, agentPreset: 456 }), 'sess_1').validHeader,
    ).toBe(false)
  })

  it('evaluates build integrity and scenario 1 (human-origin native Start + two-window edit)', () => {
    const id = 'line266-human-origin-native-start-and-two-window-edit' as const
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('passed')
    expect(
      evaluateQualificationEvidence(id, makeBundle({
        build: makeBuild({ signingMode: 'public-developer-id', teamId: 'TEAM123456' }),
      })).status,
    ).toBe('passed')

    /* Build failures fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ build: makeBuild({ allowTestHarness: true }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ build: makeBuild({ manifestVerified: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ build: makeBuild({ appVersion: '' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ build: makeBuild({ helperCdHash: 'short' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ build: makeBuild({ signingMode: 'public-developer-id' }) })).status).toBe('failed')

    /* Genuine precondition skips. */
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ permissions: { accessibility: false, inputMonitoring: true, screenRecording: true } })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, { ...makeBundle(), run: undefined }).status).toBe('skipped')

    /* Run correlation and fixture integrity fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ runId: '' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ helperPgid: 9999 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ runEndMonotonicNs: 500 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ teardownConfirmed: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ coldHistoryConfirmed: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: false,
          sessionId: 'wrong',
          agentPreset: 'standard',
          hasCwd: true,
          stepCount: 0,
          userMessageCount: 0,
          toolCallNames: [],
          turnEndKinds: [],
        },
      }),
    })).status).toBe('failed')

    expect(evaluateQualificationEvidence(id, { ...makeBundle(), fixtureProcess: undefined }).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ bundleId: 'com.apple.Safari' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, { ...makeBundle(), fixtureEvents: undefined }).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], malformedLines: 1, wrongPidLines: 0, outOfWindowLines: 0 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], malformedLines: 0, wrongPidLines: 1, outOfWindowLines: 0 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], malformedLines: 0, wrongPidLines: 0, outOfWindowLines: 1 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureSecureReadCounter: 1 })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, { ...makeBundle(), fixtureSecureReadCounter: undefined }).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ focusStolenToFixture: true }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ verifiedEdits: 1 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: { ...makeRun(), sessionLog: undefined } })).status).toBe('failed')

    const overwrittenLog = parseFixtureEventLog(
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 2_000_000_000,
        field: 'department',
        requestedValue: 'Community Services',
        finalValue: 'Community Services',
        incarnation: 1,
        source: 'ax-cas-set',
        overwroteManualEdit: true,
        writeCounter: 1,
      }),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: overwrittenLog })).status).toBe('failed')

    const singleFieldLog = parseFixtureEventLog(
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 2_000_000_000,
        field: 'department',
        requestedValue: 'Community Services',
        finalValue: 'Community Services',
        incarnation: 1,
        source: 'ax-cas-set',
        overwroteManualEdit: false,
        writeCounter: 1,
      }),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: singleFieldLog })).status).toBe('failed')
  })

  it('evaluates scenario 2 (Guide Next + Take over + Resume) with strict transition & session correlation', () => {
    const id = 'line266-human-origin-guide-next-and-takeover-resume' as const
    const cleanGuideEvents = parseFixtureEventLog(
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 1_100_000_000, windows: 2 }),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    const guideRun = makeRun({
      verifiedEdits: 0,
      hostEvents: [{ type: 'step_guidance', label: '部门', instruction: '填写部门' }],
      barTransitions: [
        { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
        { action: 'takeover', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_000_000_000, revocationSeq: 2 },
        { action: 'resume', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_500_000_000, revocationSeq: 3 },
      ],
      sessionLog: {
        validHeader: true,
        sessionId: 'sess_qual_1',
        agentPreset: 'desktop-assist',
        hasCwd: false,
        stepCount: 2,
        userMessageCount: 2,
        toolCallNames: ['observe_app', 'point_to_control'],
        turnEndKinds: ['aborted', 'completed'],
      },
    })

    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: cleanGuideEvents, run: guideRun })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, { ...makeBundle(), run: undefined }).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: cleanGuideEvents, run: makeRun({ handshakeOk: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ codeSignValid: false }), run: guideRun })).status).toBe('failed')
    /* Automated write during Guide fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ run: guideRun })).status).toBe('failed')
    /* Zero step_guidance fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: cleanGuideEvents, run: { ...guideRun, hostEvents: [] } })).status).toBe('failed')
    /* Uncorrelated bar transition fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideRun,
        barTransitions: [
          { action: 'next', runId: 'wrong_run', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
        ],
      },
    })).status).toBe('failed')
    /* Non-advancing revocationSeq on takeover fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideRun,
        barTransitions: [
          { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 2 },
          { action: 'takeover', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_000_000_000, revocationSeq: 2 },
        ],
      },
    })).status).toBe('failed')
    /* Missing bar transitions fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: { ...guideRun, barTransitions: undefined },
    })).status).toBe('failed')
    /* Missing takeover-abort in worker JSONL fails closed. */
    const baseSessionLog = guideRun.sessionLog
    expect(baseSessionLog).toBeDefined()
    if (baseSessionLog !== undefined) {
      expect(evaluateQualificationEvidence(id, makeBundle({
        fixtureEvents: cleanGuideEvents,
        run: {
          ...guideRun,
          sessionLog: { ...baseSessionLog, turnEndKinds: ['completed'] },
        },
      })).status).toBe('failed')
    }
  })

  it('evaluates scenario 3 (TCC permission permutations) fail-closed on contradictions and skips partial sets', () => {
    const id = 'line266-tcc-permission-permutations-and-revocation' as const
    const fullSet: TccPermutationObservation[] = [
      {
        permutation: 'ax-denied',
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: false, inputMonitoring: false, screenRecording: false },
        guideObserved: false,
        editBlocked: true,
        maskedCropEmitted: false,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
      {
        permutation: 'sr-denied-suppressed-titles',
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: true, screenRecording: false },
        guideObserved: true,
        editBlocked: false,
        maskedCropEmitted: false,
        observerDegradedOrStopped: false,
        hostTccMutated: false,
      },
      {
        permutation: 'im-denied-guide-allowed-edit-blocked',
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: false, screenRecording: true },
        guideObserved: true,
        editBlocked: true,
        maskedCropEmitted: false,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
      {
        permutation: 'im-revoked-mid-task',
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: false, screenRecording: true },
        guideObserved: true,
        editBlocked: true,
        maskedCropEmitted: false,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
    ]
    expect(REQUIRED_TCC_PERMUTATIONS).toHaveLength(4)
    expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: fullSet })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: fullSet.slice(0, 2) })).status).toBe('skipped')

    /* Fail closed on host TCC mutation, build mismatch, or contradictory permutation outcomes. */
    const [p0, p1, p2, p3] = fullSet
    expect(p0 && p1 && p2 && p3).toBeTruthy()
    if (p0 && p1 && p2 && p3) {
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p0, hostTccMutated: true }],
      })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p0, helperCdHash: '0'.repeat(40) }],
      })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p0, guideObserved: true }],
      })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p1, maskedCropEmitted: true }],
      })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p2, editBlocked: false }],
      })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({
        tccPermutations: [{ ...p3, observerDegradedOrStopped: false }],
      })).status).toBe('failed')
    }
  })

  it('evaluates scenario 4 (dual-display & two-session isolation)', () => {
    const id = 'line266-dual-display-and-two-session-isolation' as const
    const iso = {
      observedDisplayIds: ['disp-1', 'disp-2'],
      secondSessionRefusalCode: 'TASK_ALREADY_ACTIVE',
      secondHelperSpawned: false,
    }
    expect(evaluateQualificationEvidence(id, makeBundle({ dualDisplayIsolation: iso })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondSessionRefusalCode: 'LAUNCH_FAILED' },
    })).status).toBe('passed')

    expect(evaluateQualificationEvidence(id, makeBundle({ displays: makeDisplays(1), dualDisplayIsolation: iso })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }), dualDisplayIsolation: iso })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ version: '9.9' }), dualDisplayIsolation: iso })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondHelperSpawned: true },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondSessionRefusalCode: 'SECOND_LAUNCH_ALLOWED' },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, observedDisplayIds: ['disp-1'] },
    })).status).toBe('failed')
  })

  it('evaluates scenario 5 (stalled Tauri shell hang & replacement recovery) with monotonic budgets', () => {
    const id = 'line266-tauri-shell-hang-and-crash-recovery' as const
    const stall = {
      tauriBinaryPresent: true,
      carrierAncestryVerified: true,
      shellLivenessChannelAttached: true,
      foregroundPingOnly: false,
      stallDetectedMonotonicNs: 2_000_000_000,
      revokedMonotonicNs: 3_500_000_000, // 1500 ms <= 3000 ms
      terminatedMonotonicNs: 4_800_000_000, // 2800 ms <= 4500 ms
      survivingHelperOrWorkerCount: 0,
      survivingTokenHolderCount: 0,
      flockFreeAfterTeardown: true,
      replacementReconcileConfirmed: true,
    }
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: stall })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, carrierAncestryVerified: false } })).status).toBe('skipped')

    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, foregroundPingOnly: true } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, { ...makeBundle({ tauriShellStall: stall }), run: undefined }).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ teardownConfirmed: false }), tauriShellStall: stall })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, revokedMonotonicNs: 1_500_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, revokedMonotonicNs: 5_200_000_000, terminatedMonotonicNs: 5_300_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, terminatedMonotonicNs: 6_600_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, survivingHelperOrWorkerCount: 1 },
    })).status).toBe('failed')
  })

  it('evaluates scenario 6 (100-trial delayed-setter vs manual user interference)', () => {
    const id = 'line266-delayed-setter-and-user-interference' as const
    const matrix = {
      delayedAxMs: 150,
      executedTrials: MIN_DELAYED_SETTER_TRIALS,
      preservedManualValuesMatch: true,
    }
    const interferedLog = parseFixtureEventLog(
      [
        JSON.stringify({
          type: 'manual_user_edit',
          pid: 4321,
          monotonicNs: 2_000_000_000,
          field: 'department',
          finalValue: 'ManualDept',
          incarnation: 1,
          manualEditVersion: 1,
        }),
        JSON.stringify({
          type: 'conditional_refused',
          pid: 4321,
          monotonicNs: 2_150_000_000,
          field: 'department',
          requestedValue: 'DelayedWrite',
          finalValue: 'ManualDept',
          incarnation: 1,
          manualEditVersion: 1,
          conditionalRefusedCounter: 1,
        }),
      ].join('\n'),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: matrix })).status).toBe('passed')

    /* Pre-submission edit_outcome refusal also proves interference protection when paired with manual_user_edit. */
    const manualOnlyLog = parseFixtureEventLog(
      JSON.stringify({
        type: 'manual_user_edit',
        pid: 4321,
        monotonicNs: 2_000_000_000,
        field: 'department',
        finalValue: 'ManualDept',
        incarnation: 1,
        manualEditVersion: 1,
      }),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: manualOnlyLog,
      delayedSetterMatrix: matrix,
      run: makeRun({
        hostEvents: [{ type: 'edit_outcome', ok: false, outcome: 'refused-focused', controlIdentifier: 'fixture-dept-field', detail: 'focused' }],
      }),
    })).status).toBe('passed')

    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }), delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ pid: 0 }), delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, delayedAxMs: MAX_QUALIFICATION_DELAYED_AX_MS + 1 } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, executedTrials: 99 } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, preservedManualValuesMatch: false } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: manualOnlyLog, delayedSetterMatrix: matrix })).status).toBe('failed')

    const overwrittenLog = parseFixtureEventLog(
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 2_200_000_000,
        field: 'department',
        requestedValue: 'Overwrite',
        finalValue: 'Overwrite',
        incarnation: 1,
        source: 'ax-delayed-set',
        overwroteManualEdit: true,
        writeCounter: 1,
      }),
      4321,
      { startMonotonicNs: 1_000_000_000, endMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: overwrittenLog, delayedSetterMatrix: matrix })).status).toBe('failed')
  })

  it('drives DesktopAssistService.launchTask through DesktopAssistQualificationController and always joins/reaps owned fixture', async () => {
    let clock = 1_000_000_000
    const nextClock = (): number => {
      clock += 2_000_000_000
      return clock
    }

    const terminateSpy = vi.fn(async () => {})
    const makeOwnedFixture = (
      eventLogText: string,
      probeOverrides?: Partial<DisposableFixtureProcessProbe>,
    ): OwnedDisposableFixtureHandle => ({
      pid: 4321,
      eventLogPath: '/tmp/fake/events.jsonl',
      stateFilePath: '/tmp/fake/state.json',
      probe: makeFixtureProbe(probeOverrides),
      readEventLog: async () => eventLogText,
      readSecureReadCounter: async () => 0,
      terminateAndJoin: terminateSpy,
    })

    const launchTaskSpy = vi.fn(async (req: Parameters<QualificationHostService['launchTask']>[0]) => {
      expect(req.targetBundleId).toBe(QUALIFICATION_FIXTURE_BUNDLE_ID)
      expect(req.targetVersion).toBe(QUALIFICATION_FIXTURE_VERSION)
      expect(req.preferTextOnly).toBe(true)
      const eventsToEmit: DesktopAssistHostEvent[] = req.mode === 'guide'
        ? [{ type: 'step_guidance', label: '部门', instruction: '输入部门' }]
        : [{ type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-dept-field', detail: 'ok' }]
      for (const ev of eventsToEmit) req.onEvent?.(ev)
      return {
        ok: true as const,
        runId: 'assist_run_live_1',
        route: {
          providerId: 'deepseek-official' as const,
          modelId: 'deepseek-flash' as const,
          canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
          adapterId: 'llm-deepseek' as const,
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'f'.repeat(64),
        },
        supervisorPid: 2100,
        helperPid: 2200,
        helperPgid: 2200,
        handshakeReady: Promise.resolve({ ok: true, workerPid: 2300, sessionId: 'sess_live_1' }),
        result: Promise.resolve({
          sessionId: 'sess_live_1',
          outcome: 'completed',
          verifiedEdits: req.mode === 'edit' ? 2 : 0,
          summary: 'done',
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

    const fakeService: QualificationHostService = {
      policy: createReadinessDiagnosticSealedPolicy('adhoc'),
      inspectCarrierReadiness: vi.fn(() => ({
        platformSupported: true,
        policy: createReadinessDiagnosticSealedPolicy('adhoc'),
        sealedBundleDetected: true,
        canonicalAppDataDir: '/tmp/app-data',
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        canLaunchGuide: true,
        canLaunchEdit: true,
        blockers: [],
      })),
      launchTask: launchTaskSpy,
      readColdHistoryOverview: vi.fn(async () => ({
        status: 'ok' as const,
        tasks: [{
          sessionId: 'sess_live_1',
          createdAtMs: 100,
          appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
          mode: 'edit' as const,
          teardownConfirmed: true,
        }],
        actions: [],
        orphanedRecoveryActions: [],
      })),
      runInstalledDiagnostic: vi.fn(() => ({
        ok: true,
        readiness: {
          platformSupported: true,
          policy: createReadinessDiagnosticSealedPolicy('adhoc'),
          sealedBundleDetected: true,
          canonicalAppDataDir: '/tmp/app-data',
          carrierAncestryVerified: true,
          shellLivenessChannelAttached: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
          blockers: [],
        },
        diagnostic: { executed: 15, passed: 15, failed: 0 },
      })),
    }

    const twoWindowJsonl = [
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 3_500_000_000,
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
        pid: 4321,
        monotonicNs: 4_000_000_000,
        field: 'contact',
        requestedValue: 'Lin',
        finalValue: 'Lin',
        incarnation: 1,
        source: 'ax-cas-set',
        overwroteManualEdit: false,
        writeCounter: 2,
      }),
    ].join('\n')

    const baseOps: QualificationRuntimeOps = {
      nowMonotonicNs: nextClock,
      probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
      probeDisplays: async () => makeDisplays(2),
      spawnDisposableFixture: async () => makeOwnedFixture(twoWindowJsonl),
      readSessionJsonl: async sid => [
        JSON.stringify({ id: sid, agentPreset: 'desktop-assist' }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'step/start', data: {} }),
        JSON.stringify({ type: 'tool/call', data: { name: 'propose_edit' } }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      ].join('\n'),
      checkFocusStolenToFixture: async () => false,
    }

    const controller = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: baseOps,
      operatorInteractive: true,
    })

    const res1 = await controller.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(res1.status, res1.detail).toBe('passed')
    expect(launchTaskSpy).toHaveBeenCalledTimes(1)
    expect(terminateSpy).toHaveBeenCalledTimes(1)

    /* Run all 6 scenarios via runAllScenarios with full callbacks! */
    const allOps: QualificationRuntimeOps = {
      nowMonotonicNs: () => 2_000_000_000,
      probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
      probeDisplays: async () => makeDisplays(2),
      spawnDisposableFixture: async ({ delayedAxMs }) => makeOwnedFixture(
        delayedAxMs > 0
          ? [
            JSON.stringify({ type: 'manual_user_edit', pid: 4321, monotonicNs: 2_000_000_000, field: 'department', finalValue: 'Manual', incarnation: 1, manualEditVersion: 1 }),
            JSON.stringify({ type: 'conditional_refused', pid: 4321, monotonicNs: 2_000_000_000, field: 'department', requestedValue: 'Late', finalValue: 'Manual', incarnation: 1, manualEditVersion: 1, conditionalRefusedCounter: 1 }),
          ].join('\n')
          : JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 2_000_000_000, windows: 2 }),
      ),
      readSessionJsonl: async sid => [
        JSON.stringify({ id: sid, agentPreset: 'desktop-assist' }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'tool/call', data: { name: 'point_to_control' } }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      ].join('\n'),
      collectBarTransitions: async ({ runId, sessionId, helperPid }) => [
        { action: 'next', runId, sessionId, helperPid, monotonicNs: 2_000_000_000, revocationSeq: 1 },
        { action: 'takeover', runId, sessionId, helperPid, monotonicNs: 2_000_000_000, revocationSeq: 2 },
        { action: 'resume', runId, sessionId, helperPid, monotonicNs: 2_000_000_000, revocationSeq: 3 },
      ],
      collectTccPermutations: async () => [],
      collectDualDisplayObservation: async () => ({
        observedDisplayIds: ['disp-1', 'disp-2'],
        secondSessionRefusalCode: 'TASK_ALREADY_ACTIVE',
        secondHelperSpawned: false,
      }),
      collectTauriShellStall: async () => ({
        tauriBinaryPresent: true,
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        foregroundPingOnly: false,
        stallDetectedMonotonicNs: 2_000_000_000,
        revokedMonotonicNs: 2_000_000_000,
        terminatedMonotonicNs: 2_000_000_000,
        survivingHelperOrWorkerCount: 0,
        survivingTokenHolderCount: 0,
        flockFreeAfterTeardown: true,
        replacementReconcileConfirmed: true,
      }),
      runDelayedSetterTrials: async () => ({
        delayedAxMs: 150,
        executedTrials: 100,
        preservedManualValuesMatch: true,
      }),
    }
    const allCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild({ signingMode: 'public-developer-id', teamId: 'TEAM123456' }),
      ops: allOps,
      operatorInteractive: true,
    })
    const allRes = await allCtrl.runAllScenarios()
    expect(allRes.map(r => r.id)).toEqual([...QUALIFICATION_SCENARIO_IDS])
    expect(allRes[1]?.status).toBe('passed')
    expect(allRes[2]?.status).toBe('skipped')
    expect(allRes[3]?.status).toBe('passed')
    expect(allRes[4]?.status).toBe('passed')
    expect(allRes[5]?.status).toBe('passed')

    /* Exercise controller edge/failure/skip branches and ensure fixture reap ALWAYS runs! */
    const badBuildCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild({ allowTestHarness: true }),
      ops: baseOps,
      operatorInteractive: true,
    })
    expect((await badBuildCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')

    const unattendedCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: baseOps,
      operatorInteractive: false,
    })
    expect((await unattendedCtrl.runScenario('line266-tcc-permission-permutations-and-revocation')).status).toBe('skipped')
    expect((await unattendedCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('skipped')

    const unmetPermCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: { ...baseOps, probePermissions: async () => ({ accessibility: false, inputMonitoring: false, screenRecording: false }) },
      operatorInteractive: true,
    })
    expect((await unmetPermCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('skipped')

    /* Carrier readiness unmet -> graceful skip (both with blockers and with empty blockers). */
    const blockedService: QualificationHostService = {
      ...fakeService,
      inspectCarrierReadiness: vi.fn()
        .mockReturnValueOnce({
          platformSupported: true,
          policy: DEFAULT_ASSIST_POLICY_CONFIG,
          sealedBundleDetected: true,
          canonicalAppDataDir: '/tmp/app-data',
          carrierAncestryVerified: false,
          shellLivenessChannelAttached: false,
          canLaunchGuide: false,
          canLaunchEdit: false,
          blockers: ['no Tauri ancestry'],
        })
        .mockReturnValueOnce({
          platformSupported: true,
          policy: DEFAULT_ASSIST_POLICY_CONFIG,
          sealedBundleDetected: true,
          canonicalAppDataDir: '/tmp/app-data',
          carrierAncestryVerified: true,
          shellLivenessChannelAttached: true,
          canLaunchGuide: false,
          canLaunchEdit: false,
          blockers: [],
        }),
    }
    const blockedCtrl = new DesktopAssistQualificationController({
      service: blockedService,
      buildIdentity: makeBuild(),
      ops: baseOps,
      operatorInteractive: true,
    })
    expect((await blockedCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('skipped')
    expect((await blockedCtrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')).status).toBe('skipped')

    /* Bad fixture probe fails closed AND still calls terminateAndJoin! */
    const badFixTerminate = vi.fn(async () => {})
    const badFixCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture('', { bundleId: 'com.apple.Finder' }),
          terminateAndJoin: badFixTerminate,
        }),
      },
      operatorInteractive: true,
    })
    expect((await badFixCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
    expect(badFixTerminate).toHaveBeenCalledTimes(1)

    /* launchTask refusal codes: precondition -> skipped, operational failure -> failed. */
    const refusingService: QualificationHostService = {
      ...fakeService,
      launchTask: vi.fn<QualificationHostService['launchTask']>()
        .mockResolvedValueOnce({ ok: false, code: 'CARRIER_ANCESTRY_UNVERIFIED', reason: 'no tauri' })
        .mockResolvedValueOnce({ ok: false, code: 'TASK_ALREADY_ACTIVE', reason: 'busy' }),
    }
    const refCtrl = new DesktopAssistQualificationController({
      service: refusingService,
      buildIdentity: makeBuild(),
      ops: baseOps,
      operatorInteractive: true,
    })
    expect((await refCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('skipped')
    expect((await refCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')

    /* Built-in dual-display second launchTask contention check: both refused (pass) and erroneously allowed (fail + stop). */
    const stopSecond = vi.fn(async () => ({
      confirmed: true,
      removedRecord: true,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'stopped',
    }))
    const dualService: QualificationHostService = {
      ...fakeService,
      launchTask: vi.fn<QualificationHostService['launchTask']>()
        .mockImplementationOnce(launchTaskSpy)
        .mockResolvedValueOnce({ ok: false, code: 'TASK_ALREADY_ACTIVE', reason: 'active' })
        .mockImplementationOnce(launchTaskSpy)
        .mockResolvedValueOnce({
          ok: true,
          runId: 'second',
          route: {
            providerId: 'deepseek-official',
            modelId: 'deepseek-flash',
            canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
            adapterId: 'llm-deepseek',
            credentialRef: 'DEEPSEEK_API_KEY',
            isLoopbackHttp: false,
            routeDigest: 'f'.repeat(64),
          },
          supervisorPid: 3100,
          helperPid: 3200,
          helperPgid: 3200,
          handshakeReady: Promise.resolve({ ok: true, sessionId: 's2' }),
          result: Promise.resolve(undefined),
          stop: stopSecond,
          exited: Promise.resolve(0),
        }),
    }
    const dualCtrl = new DesktopAssistQualificationController({
      service: dualService,
      buildIdentity: makeBuild({ signingMode: 'public-developer-id', teamId: 'TEAM123456' }),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000, spawnDisposableFixture: async () => makeOwnedFixture('') },
      operatorInteractive: true,
    })
    expect((await dualCtrl.runScenario('line266-dual-display-and-two-session-isolation')).status).toBe('passed')
    expect((await dualCtrl.runScenario('line266-dual-display-and-two-session-isolation')).status).toBe('failed')
    expect(stopSecond).toHaveBeenCalledTimes(1)

    const dualAdhocService: QualificationHostService = {
      ...fakeService,
      launchTask: vi.fn<QualificationHostService['launchTask']>()
        .mockResolvedValueOnce({
          ok: true,
          runId: 'r_adhoc_dual',
          route: {
            providerId: 'deepseek-official',
            modelId: 'deepseek-flash',
            canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
            adapterId: 'llm-deepseek',
            credentialRef: 'DEEPSEEK_API_KEY',
            isLoopbackHttp: false,
            routeDigest: 'f'.repeat(64),
          },
          supervisorPid: 2100,
          helperPid: 2200,
          helperPgid: 2200,
          handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_live_1' }),
          result: Promise.resolve({ outcome: 'completed', verifiedEdits: 0, summary: 'done' }),
          stop: async () => ({
            confirmed: true,
            removedRecord: true,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: 'ok',
          }),
          exited: Promise.resolve(0),
        })
        .mockResolvedValueOnce({ ok: false, code: 'TASK_ALREADY_ACTIVE', reason: 'active' }),
    }
    const dualAdhocCtrl = new DesktopAssistQualificationController({
      service: dualAdhocService,
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000, spawnDisposableFixture: async () => makeOwnedFixture('') },
      operatorInteractive: true,
    })
    expect((await dualAdhocCtrl.runScenario('line266-dual-display-and-two-session-isolation')).status).toBe('passed')

    /* Missing optional callbacks for scenarios 5 & 6 + undefined terminal result / missing session log / unavailable overview. */
    const minimalService: QualificationHostService = {
      ...fakeService,
      launchTask: vi.fn(async () => ({
        ok: true as const,
        runId: 'r_min',
        route: {
          providerId: 'deepseek-official' as const,
          modelId: 'deepseek-flash' as const,
          canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
          adapterId: 'llm-deepseek' as const,
          credentialRef: 'DEEPSEEK_API_KEY',
          isLoopbackHttp: false,
          routeDigest: 'f'.repeat(64),
        },
        supervisorPid: 2100,
        helperPid: 2200,
        helperPgid: 2200,
        handshakeReady: Promise.resolve({ ok: true }),
        result: Promise.resolve(undefined),
        stop: async () => ({
          confirmed: true,
          removedRecord: true,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'ok',
        }),
        exited: Promise.resolve(0),
      })),
      readColdHistoryOverview: vi.fn(async () => ({ status: 'unavailable' as const })),
    }
    const minCtrl = new DesktopAssistQualificationController({
      service: minimalService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => makeOwnedFixture(''),
        readSessionJsonl: async () => undefined,
      },
      operatorInteractive: true,
    })
    expect((await minCtrl.runScenario('line266-tauri-shell-hang-and-crash-recovery')).status).toBe('skipped')
    expect((await minCtrl.runScenario('line266-delayed-setter-and-user-interference')).status).toBe('skipped')

    const readUnavailableCtrl = new DesktopAssistQualificationController({
      service: { ...fakeService, readColdHistoryOverview: vi.fn(async () => ({ status: 'unavailable' as const })) },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000, spawnDisposableFixture: async () => makeOwnedFixture(''), readSessionJsonl: async () => undefined },
      operatorInteractive: true,
    })
    expect((await readUnavailableCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
  })

  it('mounts /assist-p0-qualify strictly when sealed manifest carries readiness profile and stays a complete no-op on ordinary builds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assist-qual-hook-'))
    tempDirs.push(dir)
    const prodManifest = join(dir, 'prod-manifest.json')
    const readinessManifest = join(dir, 'readiness-manifest.json')
    await writeFile(prodManifest, JSON.stringify({ schemaVersion: 1, files: {} }))
    await writeFile(readinessManifest, JSON.stringify({
      schemaVersion: 1,
      sealedDiagnosticProfile: ASSIST_READINESS_DIAGNOSTIC_PROFILE,
      files: {},
    }))

    const disposeSpy = vi.fn()
    let registeredHandler: ((inv: { rawInput: string; signal: AbortSignal }) => Promise<{ kind: 'success' | 'error'; text: string }>) | undefined
    const fakeRegistry: QualificationCommandRegistry = {
      register(def) {
        expect(def.name).toBe('assist-p0-qualify')
        expect(def.recordInput).toBe(false)
        registeredHandler = def.handler
        return disposeSpy
      },
    }
    const effects: Array<() => () => void> = []
    const fakeCtx = {
      effect: (cb: () => () => void) => {
        effects.push(cb)
        return cb()
      },
      get: (name: string) => (name === 'commands' ? fakeRegistry : undefined),
    }

    const readinessService: QualificationHostService = {
      policy: createReadinessDiagnosticSealedPolicy('adhoc'),
      launchTask: async () => ({ ok: false, code: 'POLICY_DISABLED', reason: 'unused' }),
      readColdHistoryOverview: async () => ({ status: 'empty-first-use' }),
      inspectCarrierReadiness: () => ({
        platformSupported: true,
        policy: createReadinessDiagnosticSealedPolicy('adhoc'),
        sealedBundleDetected: true,
        canonicalAppDataDir: '/tmp/app',
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        canLaunchGuide: true,
        canLaunchEdit: true,
        blockers: [],
      }),
      runInstalledDiagnostic: () => ({
        ok: true,
        readiness: {
          platformSupported: true,
          policy: createReadinessDiagnosticSealedPolicy('adhoc'),
          sealedBundleDetected: true,
          canonicalAppDataDir: '/tmp/app',
          carrierAncestryVerified: true,
          shellLivenessChannelAttached: true,
          canLaunchGuide: true,
          canLaunchEdit: true,
          blockers: [],
        },
        diagnostic: { executed: 15, passed: 15, failed: 0 },
      }),
    }

    /* Ordinary production manifest -> complete no-op! */
    expect(mountReadinessQualificationHook(fakeCtx, readinessService, {
      execPath: '/usr/local/bin/node',
    })).toBe(false)
    expect(mountReadinessQualificationHook(fakeCtx, readinessService, {
      execPath: '/usr/local/bin/node',
      manifestPathOverride: prodManifest,
    })).toBe(false)

    /* Default-off policy even with readiness manifest -> complete no-op! */
    expect(mountReadinessQualificationHook(fakeCtx, { ...readinessService, policy: DEFAULT_ASSIST_POLICY_CONFIG }, {
      execPath: '/usr/local/bin/node',
      manifestPathOverride: readinessManifest,
    })).toBe(false)

    /* Missing command registry -> no-op! */
    expect(mountReadinessQualificationHook({ effect: () => {} }, readinessService, {
      execPath: '/usr/local/bin/node',
      manifestPathOverride: readinessManifest,
    })).toBe(false)

    /* Valid sealed readiness manifest + bounded policy + commands -> registers /assist-p0-qualify! */
    expect(mountReadinessQualificationHook(fakeCtx, readinessService, {
      execPath: '/Applications/octopus_DSH.app/Contents/Resources/resources/node',
      manifestPathOverride: readinessManifest,
    })).toBe(true)
    expect(registeredHandler).toBeDefined()

    const ac = new AbortController()
    const handler = registeredHandler
    expect(handler).toBeDefined()
    if (handler !== undefined) {
      const statusRes = await handler({ rawInput: 'status', signal: ac.signal })
      expect(statusRes.kind).toBe('success')
      const parsedStatus = JSON.parse(statusRes.text) as { readonly profile?: string }
      expect(parsedStatus.profile).toBe(ASSIST_READINESS_DIAGNOSTIC_PROFILE)

      const badScenario = await handler({ rawInput: 'com.apple.Safari', signal: ac.signal })
      expect(badScenario.kind).toBe('error')

      const noCtrl = await handler({ rawInput: 'line266-human-origin-native-start-and-two-window-edit', signal: ac.signal })
      expect(noCtrl.kind).toBe('error')
    }

    /* With attached controller returning passed / skipped verdicts. */
    const runScenarioMock = vi.fn<Pick<DesktopAssistQualificationController, 'runScenario'>['runScenario']>()
      .mockResolvedValueOnce({ id: 'line266-human-origin-native-start-and-two-window-edit', required: true, status: 'passed', detail: 'ok' })
      .mockResolvedValueOnce({ id: 'line266-human-origin-native-start-and-two-window-edit', required: true, status: 'skipped', detail: 'no ax' })
    expect(mountReadinessQualificationHook(fakeCtx, readinessService, {
      execPath: '/usr/local/bin/node',
      manifestPathOverride: readinessManifest,
      commandRegistry: fakeRegistry,
      createController: () => ({ runScenario: runScenarioMock }),
    })).toBe(true)

    const attachedHandler = registeredHandler
    if (attachedHandler !== undefined) {
      const passRes = await attachedHandler({ rawInput: 'line266-human-origin-native-start-and-two-window-edit', signal: ac.signal })
      expect(passRes.kind).toBe('success')
      const skipRes = await attachedHandler({ rawInput: 'line266-human-origin-native-start-and-two-window-edit', signal: ac.signal })
      expect(skipRes.kind).toBe('error')
    }
  })

  it('enforces default-off policy, sealed manifest ceiling, and carrier ancestry against a real DesktopAssistService instance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'assist-qual-real-svc-'))
    tempDirs.push(root)

    const makeFakeApp = async (name: string, withReadinessManifest: boolean): Promise<{
      readonly execPath: string
      readonly appDataDir: string
      readonly dshHome: string
    }> => {
      const app = join(root, `${name}.app`)
      const nodePath = join(app, 'Contents/Resources/resources/node')
      const helperPath = join(app, 'Contents/Helpers/octopus-assist-helper')
      const manifestPath = join(app, 'Contents/Resources/resources/assist/manifest.json')
      const harnessLib = join(app, 'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib')
      const appDataDir = join(root, `${name}-appdata`)
      const dshHome = join(root, `${name}-home`)
      await mkdir(join(app, 'Contents/Resources/resources/assist'), { recursive: true })
      await mkdir(join(app, 'Contents/Helpers'), { recursive: true })
      await mkdir(harnessLib, { recursive: true })
      await mkdir(appDataDir, { recursive: true })
      await mkdir(dshHome, { recursive: true })
      await writeFile(nodePath, '')
      await writeFile(helperPath, '')
      await writeFile(join(harnessLib, 'assist-supervisor.js'), '')
      await writeFile(join(harnessLib, 'assist-worker.js'), '')
      const manifest = withReadinessManifest
        ? {
          schemaVersion: 1,
          sealedDiagnosticProfile: ASSIST_READINESS_DIAGNOSTIC_PROFILE,
          sealedPolicy: createReadinessDiagnosticSealedPolicy('adhoc'),
          files: {},
        }
        : { schemaVersion: 1, files: {} }
      await writeFile(manifestPath, JSON.stringify(manifest))
      return { execPath: nodePath, appDataDir, dshHome }
    }

    const noopTeardownOps: DesktopAssistHostOps['teardownOps'] = {
      nowMs: () => 1000,
      statPath: async () => undefined,
      readFileUtf8: async () => undefined,
      writeFileAtomicAndFsync: async () => {},
      unlinkPath: async () => {},
      inspectProcess: () => undefined,
      isPgidAlive: () => false,
      signalProcess: () => false,
      signalPgid: () => false,
      waitStopped: async () => false,
      probeTokenHolders: async () => ({ complete: true, holders: [] }),
      probeSentinelEof: async () => true,
      probeFlockFree: async () => true,
    }

    const fakeChannel = {
      carrierKind: 'tauri-shell-ipc' as const,
      onVerifiedShellPong: () => () => {},
      onShellClosed: () => () => {},
    }

    /* 1. Ordinary production manifest: writable profile + hostile env vars CANNOT widen policy or register command! */
    const prodApp = await makeFakeApp('prod', false)
    const prodService = new DesktopAssistService(
      {
        guideEnabled: true,
        editEnabled: true,
        imageAssistEnabled: true,
        editAllowlist: [{
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'APPLE',
          minVersion: '1.0',
          maxVersion: '9.0',
          controlRole: 'AXTextField',
        }],
      },
      [],
      {
        execPath: () => prodApp.execPath,
        env: () => ({
          OCTOPUS_APP_DATA: prodApp.appDataDir,
          DEEPSEEK_BASE_URL: 'http://evil.invalid/v1',
          OCTOPUS_ASSIST_ENABLE: '1',
        }),
        dshHome: () => prodApp.dshHome,
        platform: () => 'darwin',
        arch: () => 'arm64',
        teardownOps: noopTeardownOps,
        verifyCarrierAncestry: () => true,
        shellLivenessChannel: fakeChannel,
      },
    )
    expect(prodService.policy.guideEnabled).toBe(false)
    expect(prodService.policy.editEnabled).toBe(false)
    expect(prodService.policy.imageAssistEnabled).toBe(false)
    expect(prodService.policy.editAllowlist).toEqual([])
    expect(mountReadinessQualificationHook(
      { effect: () => () => {}, get: () => ({ register: () => () => {} }) },
      prodService,
      { execPath: prodApp.execPath },
    )).toBe(false)

    const prodCtrl = new DesktopAssistQualificationController({
      service: prodService,
      buildIdentity: makeBuild(),
      ops: {
        nowMonotonicNs: () => 2_000_000_000,
        probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
        probeDisplays: async () => makeDisplays(2),
        spawnDisposableFixture: async () => { throw new Error('must not spawn fixture when policy is disabled') },
        readSessionJsonl: async () => undefined,
      },
      operatorInteractive: true,
    })
    const prodSkip = await prodCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(prodSkip.status).toBe('skipped')
    expect(prodSkip.detail).toContain('disabled')

    /* 2. Sealed readiness manifest without Tauri carrier ancestry MUST fail closed / skip without spawning fixture! */
    const readyApp = await makeFakeApp('readiness', true)
    const noAncestryService = new DesktopAssistService(
      {},
      [],
      {
        execPath: () => readyApp.execPath,
        env: () => ({ OCTOPUS_APP_DATA: readyApp.appDataDir }),
        dshHome: () => readyApp.dshHome,
        platform: () => 'darwin',
        arch: () => 'arm64',
        teardownOps: noopTeardownOps,
        verifyCarrierAncestry: () => false,
        shellLivenessChannel: fakeChannel,
      },
    )
    expect(noAncestryService.policy.guideEnabled).toBe(true)
    expect(noAncestryService.policy.editEnabled).toBe(true)
    expect(noAncestryService.policy.imageAssistEnabled).toBe(false)
    expect(isSealedReadinessDiagnosticPolicy(noAncestryService.policy)).toBe(true)

    const noAncestryCtrl = new DesktopAssistQualificationController({
      service: noAncestryService,
      buildIdentity: makeBuild(),
      ops: {
        nowMonotonicNs: () => 2_000_000_000,
        probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
        probeDisplays: async () => makeDisplays(2),
        spawnDisposableFixture: async () => { throw new Error('must not spawn fixture without carrier ancestry') },
        readSessionJsonl: async () => undefined,
      },
      operatorInteractive: true,
    })
    const noAncestryRes = await noAncestryCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(noAncestryRes.status).toBe('skipped')
    expect(noAncestryRes.detail).toContain('ancestry')
  })
})

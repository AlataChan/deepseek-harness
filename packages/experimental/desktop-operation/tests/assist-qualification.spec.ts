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
  createPinnedReadinessHostService,
  createReadinessDiagnosticSealedPolicy,
  decodeQualificationControlHostEvent,
  DesktopAssistQualificationController,
  evaluateQualificationEvidence,
  isSealedReadinessDiagnosticPolicy,
  MAX_QUALIFICATION_DELAYED_AX_MS,
  MIN_DELAYED_SETTER_TRIALS,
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
  type DisposableFixtureStateSnapshot,
  type OwnedDisposableFixtureHandle,
  type QualificationBuildIdentity,
  type QualificationDisplayInfo,
  type QualificationEvidenceBundle,
  type QualificationHostService,
  type QualificationRunObservation,
  type QualificationRuntimeOps,
  type TccPermutationObservation,
} from '../src/assist-qualification.ts'
import { mountReadinessQualificationHook } from '../src/assist-qualification-runtime.ts'

const VALID_CDHASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

function omitKey<T extends object, K extends keyof T>(obj: T, key: K): Omit<T, K> {
  const { [key]: _removed, ...rest } = obj
  return rest
}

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
    arch: 'arm64',
    bundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
    signingTeam: 'adhoc',
    version: QUALIFICATION_FIXTURE_VERSION,
    codeSignValid: true,
    documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
    ...overrides,
  }
}

function makeFixtureState(overrides: Partial<DisposableFixtureStateSnapshot> = {}): DisposableFixtureStateSnapshot {
  return {
    pid: 4321,
    secureReadCounter: 0,
    focusGainedCount: 0,
    windowCount: 2,
    deptValue: 'Community Services',
    contactValue: 'Lin',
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
    nativeStartConfirmed: true,
    workerOutcome: 'completed',
    verifiedEdits: 2,
    hostEvents: [
      { type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-dept-field', detail: 'ok' },
      { type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-contact-field', detail: 'ok' },
    ],
    teardownConfirmed: true,
    fixtureReapConfirmed: true,
    coldHistoryConfirmed: true,
    focusChecksPerformed: 2,
    focusStolenToFixture: false,
    independentForegroundPids: [9999, 9999],
    sessionLog: {
      validHeader: true,
      sessionId: 'sess_qual_1',
      agentPreset: 'desktop-assist',
      hasCwd: false,
      stepCount: 2,
      userMessageCount: 2,
      toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
      completedToolNames: ['observe_app', 'propose_edit', 'propose_edit'],
      failedToolResultCount: 0,
      abortedToolResultCount: 0,
      turnEndKinds: ['completed'],
    },
    ...overrides,
  }
}

function makeTwoWindowFixtureJsonl(pid = 4321, readyNs = 900_000_000): string {
  return [
    JSON.stringify({
      type: 'fixture_ready',
      pid,
      monotonicNs: readyNs,
      windows: 2,
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
    }),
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

function make100TrialInterferenceJsonl(pid = 4321, count = MIN_DELAYED_SETTER_TRIALS, withRefusals = true): string {
  const lines: string[] = [
    JSON.stringify({
      type: 'fixture_ready',
      pid,
      monotonicNs: 900_000_000,
      windows: 2,
      documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
    }),
  ]
  for (let i = 1; i <= count; i += 1) {
    lines.push(JSON.stringify({
      type: 'manual_user_edit',
      pid,
      monotonicNs: 1_500_000_000 + i * 1_000_000,
      field: 'department',
      finalValue: `ManualDept-${String(i)}`,
      incarnation: 1,
      manualEditVersion: i,
    }))
    if (withRefusals) {
      lines.push(JSON.stringify({
        type: 'conditional_refused',
        pid,
        monotonicNs: 1_500_500_000 + i * 1_000_000,
        field: 'department',
        requestedValue: 'DelayedWrite',
        finalValue: `ManualDept-${String(i)}`,
        incarnation: 1,
        manualEditVersion: i,
        conditionalRefusedCounter: i,
      }))
    }
  }
  return lines.join('\n')
}

function makeBundle(overrides: Partial<QualificationEvidenceBundle> = {}): QualificationEvidenceBundle {
  const fixtureEvents = parseFixtureEventLog(makeTwoWindowFixtureJsonl(), 4321, {
    fixtureSpawnMonotonicNs: 800_000_000,
    runStartMonotonicNs: 1_000_000_000,
    runEndMonotonicNs: 5_000_000_000,
  })
  return {
    build: makeBuild(),
    permissions: { accessibility: true, inputMonitoring: true, screenRecording: true },
    displays: makeDisplays(2),
    operatorInteractive: true,
    fixtureProcess: makeFixtureProbe(),
    fixtureEvents,
    fixtureState: makeFixtureState(),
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

  it('validates readiness sealed policy strictly against disposable fixture bounds and pins Guide & Edit launches', async () => {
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

    /* createPinnedReadinessHostService pins fixture identity, docs, task scope, and preferTextOnly for Guide & Edit. */
    const delegateSpy = vi.fn<QualificationHostService['launchTask']>(async () => ({
      ok: false,
      code: 'LAUNCH_FAILED',
      reason: 'stub',
    }))
    const baseSvc: QualificationHostService = {
      policy,
      inspectCarrierReadiness: () => ({
        platformSupported: true,
        policy,
        sealedBundleDetected: true,
        canonicalAppDataDir: '/tmp/app',
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        canLaunchGuide: true,
        canLaunchEdit: true,
        blockers: [],
      }),
      launchTask: delegateSpy,
      readColdHistoryOverview: async () => ({ status: 'empty-first-use', tasks: [], actions: [] }),
      runInstalledDiagnostic: () => ({ ok: true, readiness: baseSvc.inspectCarrierReadiness() }),
    }
    const pinned = createPinnedReadinessHostService(baseSvc, 'adhoc')
    const validReq = {
      mode: 'guide' as const,
      taskText: QUALIFICATION_SCENARIO_SPECS['line266-human-origin-guide-next-and-takeover-resume'].taskText,
      targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
      targetSigningTeam: 'adhoc',
      targetVersion: QUALIFICATION_FIXTURE_VERSION,
      targetPid: 4321,
      appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
      allowedDocuments: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
      preferTextOnly: true,
    }
    expect(await pinned.launchTask({ ...validReq, targetBundleId: 'com.apple.TextEdit' })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask({ ...validReq, targetSigningTeam: 'OTHER' })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask({ ...validReq, targetVersion: '2.0' })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask({ ...validReq, appDisplayName: 'Notes' })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask({ ...validReq, targetPid: 1 })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask(omitKey(validReq, 'allowedDocuments'))).toMatchObject({ ok: false, code: 'INVALID_DOCUMENT_SCOPE' })
    expect(await pinned.launchTask({ ...validReq, allowedDocuments: [QUALIFICATION_FIXTURE_DOCUMENTS.form] })).toMatchObject({ ok: false, code: 'INVALID_DOCUMENT_SCOPE' })
    expect(await pinned.launchTask({ ...validReq, allowedDocuments: ['file:///tmp/user.txt', QUALIFICATION_FIXTURE_DOCUMENTS.contact] })).toMatchObject({ ok: false, code: 'INVALID_DOCUMENT_SCOPE' })
    expect(await pinned.launchTask({ ...validReq, taskText: 'arbitrary user task' })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(await pinned.launchTask({ ...validReq, preferTextOnly: false })).toMatchObject({ ok: false, code: 'POLICY_DISABLED' })
    expect(delegateSpy).not.toHaveBeenCalled()

    await pinned.launchTask(validReq)
    expect(delegateSpy).toHaveBeenCalledTimes(1)
    expect(pinned.inspectCarrierReadiness()).toBeDefined()
    expect(await pinned.readColdHistoryOverview()).toEqual({ status: 'empty-first-use', tasks: [], actions: [] })
    expect(pinned.runInstalledDiagnostic().ok).toBe(true)
  })

  it('parses closed scenario IDs and validates disposable fixture process identity (arm64 + both canonical documents) fail-closed', () => {
    for (const id of QUALIFICATION_SCENARIO_IDS) {
      expect(parseQualificationScenarioId(`  ${id}  `)).toBe(id)
      expect(QUALIFICATION_SCENARIO_SPECS[id].id).toBe(id)
    }
    expect(parseQualificationScenarioId('arbitrary-scenario')).toBeUndefined()

    expect(verifyDisposableFixtureProcess(makeFixtureProbe())).toEqual({ ok: true })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ alive: false }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({
      initialStartTime: 'Mon Dec 22 10:00:00 2026',
      startTime: 'Wed Dec 23 10:00:00 2026',
    }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ pid: 1 }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ startTime: ' ' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ arch: 'x86_64' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ executablePath: '/Applications/TextEdit.app/Contents/MacOS/TextEdit' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ bundleId: 'com.apple.TextEdit' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ version: '2.0' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ signingTeam: 'WRONGTEAM' }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ codeSignValid: false }))).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ documents: [] }))).toMatchObject({ ok: false })
    /* 1-document subset MUST fail closed! */
    expect(
      verifyDisposableFixtureProcess(makeFixtureProbe({ documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form] })),
    ).toMatchObject({ ok: false })
    expect(verifyDisposableFixtureProcess(makeFixtureProbe({ documents: ['file:///tmp/other/user.txt'] }))).toMatchObject({ ok: false })
  })

  it('parses actual fixture JSONL events with separate startup fixture_ready vs action bounds and rejects fabricated types', () => {
    const raw = [
      '',
      '{broken',
      '[]',
      JSON.stringify({ type: 'field_write', pid: 'bad', monotonicNs: 2 }),
      JSON.stringify({ type: 'fixture_ready', pid: 9999, monotonicNs: 2_000_000_000, windows: 2 }),
      /* fixture_ready before fixtureSpawnMonotonicNs -> out of window */
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 500, windows: 2 }),
      /* fixture_ready between fixtureSpawnMonotonicNs (800M) and runStartMonotonicNs (1000M) -> VALID startup ready! */
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 900_000_000, windows: 2, documents: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact] }),
      /* field_write before runStartMonotonicNs -> out of window! */
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
        monotonicNs: 950_000_000,
        field: 'department',
        requestedValue: 'Pre',
        finalValue: 'Pre',
        incarnation: 1,
        source: 'ax-cas-set',
        overwroteManualEdit: false,
        writeCounter: 1,
      }),
      /* event after runEndMonotonicNs -> out of window! */
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 9_000_000_000, windows: 2 }),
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
      JSON.stringify({ type: 'fixture_focus_gained', pid: 4321, monotonicNs: 2_550_000_000, focusGainedCount: 1 }),
      JSON.stringify({ type: 'fixture_focus_gained', pid: 4321, monotonicNs: 2_550_000_000, focusGainedCount: 0 }),
      JSON.stringify({ type: 'secure_field_read_violation', pid: 4321, monotonicNs: 2_600_000_000, secureReadCounter: 1 }),
      JSON.stringify({ type: 'secure_field_read_violation', pid: 4321, monotonicNs: 2_600_000_000 }),
      JSON.stringify({ type: 'conditional_write_applied', pid: 4321, monotonicNs: 2_700_000_000 }),
    ].join('\n')

    const parsed = parseFixtureEventLog(raw, 4321, {
      fixtureSpawnMonotonicNs: 800_000_000,
      runStartMonotonicNs: 1_000_000_000,
      runEndMonotonicNs: 5_000_000_000,
    })
    expect(parsed.fixtureReadySeen).toBe(true)
    expect(parsed.events.map(e => e.type)).toEqual([
      'fixture_ready',
      'field_write',
      'manual_user_edit',
      'conditional_refused',
      'control_replaced',
      'third_window_opened',
      'fixture_focus_gained',
      'secure_field_read_violation',
    ])
    expect(parsed.wrongPidLines).toBe(1)
    expect(parsed.outOfWindowLines).toBe(3)
    expect(parsed.malformedLines).toBe(12)

    /* decodeQualificationControlHostEvent strictly validates native_start_confirmed & control_event. */
    expect(decodeQualificationControlHostEvent({ type: 'native_start_confirmed', monotonicNs: 1_500_000_000, revocationSeq: 0 })).toEqual({
      type: 'native_start_confirmed',
      monotonicNs: 1_500_000_000,
      revocationSeq: 0,
    })
    expect(decodeQualificationControlHostEvent({
      type: 'control_event',
      action: 'observer_pause',
      monotonicNs: 1_600_000_000,
      revocationSeq: 1,
    })).toEqual({
      type: 'control_event',
      action: 'observer_pause',
      monotonicNs: 1_600_000_000,
      revocationSeq: 1,
    })
    expect(decodeQualificationControlHostEvent(null)).toBeUndefined()
    expect(decodeQualificationControlHostEvent([])).toBeUndefined()
    expect(decodeQualificationControlHostEvent({ type: 'step_guidance', label: 'x', instruction: 'y' })).toBeUndefined()
    expect(decodeQualificationControlHostEvent({ type: 'native_start_confirmed', monotonicNs: 1.5, revocationSeq: 0 })).toBeUndefined()
    expect(decodeQualificationControlHostEvent({ type: 'control_event', action: 'bogus', monotonicNs: 100, revocationSeq: 1 })).toBeUndefined()
  })

  it('parses worker session JSONL header, tools, tool results, and turn outcomes', () => {
    const valid = [
      JSON.stringify({ version: 4, id: 'sess_1', agentPreset: 'desktop-assist' }),
      'not-json',
      '[]',
      JSON.stringify({ type: 'user/message', data: {} }),
      JSON.stringify({ type: 'step/start', data: {} }),
      JSON.stringify({ type: 'tool/call', data: { callId: 'c1', name: 'point_to_control' } }),
      JSON.stringify({ type: 'tool/call', data: { toolCallId: 'c2', name: 'observe_app' } }),
      JSON.stringify({ type: 'tool/call', data: { id: 'c3', name: 'propose_edit' } }),
      JSON.stringify({ type: 'tool/call', data: { toolCallId: 'c4', name: 'observe_app' } }),
      JSON.stringify({ type: 'tool/result', data: { callId: 'c1', status: 'ok' } }),
      JSON.stringify({ type: 'tool/result', data: { toolCallId: 'c4', status: 'ok' } }),
      JSON.stringify({ type: 'tool/result', data: { toolCallId: 'c2', status: 'aborted' } }),
      JSON.stringify({ type: 'tool/result', data: { callId: 'c3', isError: true } }),
      JSON.stringify({ type: 'tool/result', data: { name: 'propose_edit', status: 'ok' } }),
      JSON.stringify({ type: 'tool/result', data: { status: 'ok' } }),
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
    expect(parsed.toolCallNames).toEqual(['point_to_control', 'observe_app', 'propose_edit', 'observe_app'])
    expect(parsed.completedToolNames).toEqual(['point_to_control', 'observe_app', 'propose_edit'])
    expect(parsed.abortedToolResultCount).toBe(1)
    expect(parsed.failedToolResultCount).toBe(1)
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

  it('evaluates build integrity and scenario 1 (human-origin native Start + two-window edit) closing every loophole', () => {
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
    expect(evaluateQualificationEvidence(id, omitKey(makeBundle(), 'run')).status).toBe('skipped')

    /* Run correlation and fixture integrity fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ runId: '' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ helperPgid: 9999 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ runEndMonotonicNs: 500 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ nativeStartConfirmed: false }) })).status).toBe('failed')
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

    expect(evaluateQualificationEvidence(id, omitKey(makeBundle(), 'fixtureProcess')).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ bundleId: 'com.apple.Safari' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, omitKey(makeBundle(), 'fixtureEvents')).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], fixtureReadySeen: true, malformedLines: 1, wrongPidLines: 0, outOfWindowLines: 0 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], fixtureReadySeen: true, malformedLines: 0, wrongPidLines: 1, outOfWindowLines: 0 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], fixtureReadySeen: true, malformedLines: 0, wrongPidLines: 0, outOfWindowLines: 1 },
    })).status).toBe('failed')
    /* Missing fixture_ready fails closed! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: { events: [], fixtureReadySeen: false, malformedLines: 0, wrongPidLines: 0, outOfWindowLines: 0 },
    })).status).toBe('failed')
    /* Missing fixture state.json or wrong PID or nonzero secureReadCounter fails closed! */
    expect(evaluateQualificationEvidence(id, omitKey(makeBundle(), 'fixtureState')).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureState: makeFixtureState({ pid: 9999 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureState: makeFixtureState({ secureReadCounter: 1 }) })).status).toBe('failed')

    /* Group 1 Audit35 closures: aborted-only session log, inconclusive focus, newly opened window, bad tool results, unreaped fixture. */
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ fixtureReapConfirmed: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ focusCheckFailedReason: 'osascript denied' }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ focusChecksPerformed: 0 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ focusStolenToFixture: true }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ independentForegroundPids: [] }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ independentForegroundPids: [4321] }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureState: makeFixtureState({ focusGainedCount: 1 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureState: makeFixtureState({ windowCount: 3 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ verifiedEdits: 1 }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: omitKey(makeRun(), 'sessionLog') })).status).toBe('failed')
    /* 01-aborted-only contradicting completed workerOutcome MUST fail closed! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          turnEndKinds: ['aborted'],
        },
      }),
    })).status).toBe('failed')
    /* Missing observe_app or failed/aborted tool results or < 2 completed propose_edit results fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['propose_edit', 'propose_edit'],
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 1,
          userMessageCount: 1,
          toolCallNames: ['observe_app', 'propose_edit'],
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureState: omitKey(makeFixtureState(), 'focusGainedCount') })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          turnEndKinds: [],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          abortedToolResultCount: 1,
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          completedToolNames: ['observe_app', 'propose_edit'],
          failedToolResultCount: 1,
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit', 'propose_edit'],
          completedToolNames: ['observe_app', 'propose_edit'],
          failedToolResultCount: 0,
          abortedToolResultCount: 0,
          turnEndKinds: ['completed'],
        },
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({
        hostEvents: [{ type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-dept-field', detail: 'ok' }],
      }),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureState: makeFixtureState({ contactValue: 'Wrong' }),
    })).status).toBe('failed')

    const overwrittenLog = parseFixtureEventLog(
      [
        JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 900_000_000, windows: 2 }),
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
      ].join('\n'),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: overwrittenLog })).status).toBe('failed')

    const singleFieldLog = parseFixtureEventLog(
      [
        JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 900_000_000, windows: 2 }),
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
      ].join('\n'),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: singleFieldLog })).status).toBe('failed')
  })

  it('evaluates scenario 2 (Guide Next + separate Edit Take over/Resume or Guide observer_pause/Resume)', () => {
    const id = 'line266-human-origin-guide-next-and-takeover-resume' as const
    const cleanGuideEvents = parseFixtureEventLog(
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 900_000_000, windows: 2 }),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    const guideNextRun = makeRun({
      verifiedEdits: 0,
      hostEvents: [
        { type: 'step_guidance', label: '部门', instruction: '填写部门' },
        { type: 'step_guidance', label: '联系人', instruction: '填写联系人' },
      ],
      barTransitions: [
        { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
      ],
      sessionLog: {
        validHeader: true,
        sessionId: 'sess_qual_1',
        agentPreset: 'desktop-assist',
        hasCwd: false,
        stepCount: 2,
        userMessageCount: 2,
        toolCallNames: ['observe_app', 'point_to_control'],
        turnEndKinds: ['completed'],
      },
    })
    const separateEditTakeoverRun = makeRun({
      runId: 'assist_run_edit_2',
      sessionId: 'sess_qual_edit_2',
      helperPid: 2400,
      helperPgid: 2400,
      runStartMonotonicNs: 6_000_000_000,
      runEndMonotonicNs: 9_000_000_000,
      barTransitions: [
        { action: 'takeover', runId: 'assist_run_edit_2', sessionId: 'sess_qual_edit_2', helperPid: 2400, monotonicNs: 7_000_000_000, revocationSeq: 1 },
        { action: 'resume', runId: 'assist_run_edit_2', sessionId: 'sess_qual_edit_2', helperPid: 2400, monotonicNs: 8_000_000_000, revocationSeq: 2 },
      ],
      sessionLog: {
        validHeader: true,
        sessionId: 'sess_qual_edit_2',
        agentPreset: 'desktop-assist',
        hasCwd: false,
        stepCount: 2,
        userMessageCount: 2,
        toolCallNames: ['observe_app', 'propose_edit'],
        turnEndKinds: ['aborted', 'completed'],
      },
    })
    const guideObserverPauseRun = makeRun({
      ...guideNextRun,
      barTransitions: [
        { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
        { action: 'observer_pause', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_000_000_000, revocationSeq: 2 },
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

    /* Path A: Guide Next + separate eligible Edit Take over -> Resume passes. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: separateEditTakeoverRun,
    })).status).toBe('passed')
    /* Path B: Guide Next + real observer_pause -> Resume passes. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideObserverPauseRun,
    })).status).toBe('passed')

    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, omitKey(makeBundle(), 'run')).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: cleanGuideEvents, run: makeRun({ handshakeOk: false }) })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ codeSignValid: false }), run: guideNextRun })).status).toBe('failed')
    /* Automated writes during Guide fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({ run: guideNextRun, takeoverResumeRun: separateEditTakeoverRun })).status).toBe('failed')
    /* Fewer than 2 distinct step_guidance events, failed worker, missing observe_app, or no post-Next guidance fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: { ...guideNextRun, workerOutcome: 'failed' },
      takeoverResumeRun: separateEditTakeoverRun,
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideNextRun,
        hostEvents: [
          { type: 'step_guidance', label: '部门', instruction: '重复' },
          { type: 'step_guidance', label: '部门', instruction: '重复' },
        ],
      },
      takeoverResumeRun: separateEditTakeoverRun,
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: { ...guideNextRun, guidanceTimestampsNs: [1_100_000_000, 1_200_000_000] },
      takeoverResumeRun: separateEditTakeoverRun,
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideNextRun,
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_qual_1',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['point_to_control'],
          turnEndKinds: ['completed'],
        },
      },
      takeoverResumeRun: separateEditTakeoverRun,
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: { ...separateEditTakeoverRun, workerOutcome: 'failed' },
    })).status).toBe('failed')
    /* Manufactured takeover event in Guide MUST fail closed (Plan L38 & L168-184)! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideNextRun,
        barTransitions: [
          { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
          { action: 'takeover', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_000_000_000, revocationSeq: 2 },
        ],
      },
    })).status).toBe('failed')
    /* Uncorrelated or non-advancing Guide bar transitions fail closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideNextRun,
        barTransitions: [
          { action: 'next', runId: 'wrong_run', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 1 },
        ],
      },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: {
        ...guideNextRun,
        barTransitions: [
          { action: 'next', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 1_500_000_000, revocationSeq: 2 },
          { action: 'observer_pause', runId: 'assist_run_1', sessionId: 'sess_qual_1', helperPid: 2200, monotonicNs: 2_000_000_000, revocationSeq: 2 },
        ],
      },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: omitKey(guideNextRun, 'barTransitions'),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: omitKey(guideNextRun, 'sessionLog'),
    })).status).toBe('failed')
    /* Guide-only without separate Edit takeover/resume or Guide observer_pause fails closed. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
    })).status).toBe('failed')

    /* Separate Edit takeover/resume run validations: distinct IDs, correlation, monotonic seq, order, worker turns. */
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: { ...separateEditTakeoverRun, runId: guideNextRun.runId },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: { ...separateEditTakeoverRun, nativeStartConfirmed: false },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: {
        ...separateEditTakeoverRun,
        barTransitions: [
          { action: 'takeover', runId: 'wrong', sessionId: 'sess_qual_edit_2', helperPid: 2400, monotonicNs: 7_000_000_000, revocationSeq: 1 },
        ],
      },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: {
        ...separateEditTakeoverRun,
        barTransitions: [
          { action: 'takeover', runId: 'assist_run_edit_2', sessionId: 'sess_qual_edit_2', helperPid: 2400, monotonicNs: 7_000_000_000, revocationSeq: 2 },
          { action: 'resume', runId: 'assist_run_edit_2', sessionId: 'sess_qual_edit_2', helperPid: 2400, monotonicNs: 8_000_000_000, revocationSeq: 2 },
        ],
      },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: omitKey(separateEditTakeoverRun, 'barTransitions'),
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: cleanGuideEvents,
      run: guideNextRun,
      takeoverResumeRun: omitKey(separateEditTakeoverRun, 'sessionLog'),
    })).status).toBe('failed')
    const editLog = separateEditTakeoverRun.sessionLog
    if (editLog !== undefined) {
      expect(evaluateQualificationEvidence(id, makeBundle({
        fixtureEvents: cleanGuideEvents,
        run: guideNextRun,
        takeoverResumeRun: { ...separateEditTakeoverRun, sessionLog: { ...editLog, turnEndKinds: ['completed', 'aborted'] } },
      })).status).toBe('failed')
    }
  })

  it('evaluates scenario 3 (TCC permission permutations) with per-run probe correlation and observer checks', () => {
    const id = 'line266-tcc-permission-permutations-and-revocation' as const
    const fullSet: TccPermutationObservation[] = [
      {
        permutation: 'ax-denied',
        runId: 'tcc_run_1',
        fixturePid: 4321,
        probedAtMonotonicNs: 1_100_000_000,
        probeOk: true,
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: false, inputMonitoring: false, screenRecording: false },
        guideObserved: false,
        editBlocked: true,
        titlesSuppressedObserved: false,
        maskedCropEmitted: false,
        observerDisabledObserved: true,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
      {
        permutation: 'sr-denied-suppressed-titles',
        runId: 'tcc_run_2',
        fixturePid: 4321,
        probedAtMonotonicNs: 1_200_000_000,
        probeOk: true,
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: true, screenRecording: false },
        guideObserved: true,
        editBlocked: false,
        titlesSuppressedObserved: true,
        maskedCropEmitted: false,
        observerDisabledObserved: false,
        observerDegradedOrStopped: false,
        hostTccMutated: false,
      },
      {
        permutation: 'im-denied-guide-allowed-edit-blocked',
        runId: 'tcc_run_3',
        fixturePid: 4321,
        probedAtMonotonicNs: 1_300_000_000,
        probeOk: true,
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: false, screenRecording: true },
        guideObserved: true,
        editBlocked: true,
        titlesSuppressedObserved: false,
        maskedCropEmitted: false,
        observerDisabledObserved: true,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
      {
        permutation: 'im-revoked-mid-task',
        runId: 'tcc_run_4',
        fixturePid: 4321,
        probedAtMonotonicNs: 1_400_000_000,
        probeOk: true,
        helperCdHash: VALID_CDHASH,
        appVersion: '0.2.1 (42)',
        signingMode: 'internal-adhoc',
        permissions: { accessibility: true, inputMonitoring: false, screenRecording: true },
        guideObserved: true,
        editBlocked: true,
        titlesSuppressedObserved: false,
        maskedCropEmitted: false,
        observerDisabledObserved: true,
        observerDegradedOrStopped: true,
        hostTccMutated: false,
      },
    ]
    expect(REQUIRED_TCC_PERMUTATIONS).toHaveLength(4)
    expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: fullSet })).status).toBe('passed')
    /* Non-interactive MUST skip even if a full permutation array is provided! */
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false, tccPermutations: fullSet })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: fullSet.slice(0, 2) })).status).toBe('skipped')

    const [p0, p1, p2, p3] = fullSet
    expect(p0 && p1 && p2 && p3).toBeTruthy()
    if (p0 && p1 && p2 && p3) {
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p0, hostTccMutated: true }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p0, helperCdHash: '0'.repeat(40) }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p0, probeOk: false }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p0, guideObserved: true }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p1, titlesSuppressedObserved: false }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p1, maskedCropEmitted: true }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p2, observerDisabledObserved: false }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p2, editBlocked: false }] })).status).toBe('failed')
      expect(evaluateQualificationEvidence(id, makeBundle({ tccPermutations: [{ ...p3, observerDegradedOrStopped: false }] })).status).toBe('failed')
    }
  })

  it('evaluates scenario 4 (dual-display window bindings & two-session isolation)', () => {
    const id = 'line266-dual-display-and-two-session-isolation' as const
    const iso = {
      windowDisplayBindings: [
        { windowTitle: 'Form Draft', displayId: 'disp-1' },
        { windowTitle: 'Contact Draft', displayId: 'disp-2' },
      ],
      secondSessionRefusalCode: 'TASK_ALREADY_ACTIVE',
      secondHelperSpawned: false,
      observedHelperProcessCount: 1,
    }
    expect(evaluateQualificationEvidence(id, makeBundle({ dualDisplayIsolation: iso })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureState: makeFixtureState({
        windowDisplays: [
          { windowTitle: '报名表草稿', displayId: 'disp-1' },
          { windowTitle: '联系人草稿', displayId: 'disp-2' },
        ],
      }),
      dualDisplayIsolation: iso,
    })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondSessionRefusalCode: 'SHARED_DESKTOP_LEASE_HELD' },
    })).status).toBe('passed')

    expect(evaluateQualificationEvidence(id, makeBundle({ displays: makeDisplays(1), dualDisplayIsolation: iso })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }), dualDisplayIsolation: iso })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ version: '9.9' }), dualDisplayIsolation: iso })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondHelperSpawned: true },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, observedHelperProcessCount: 2 },
    })).status).toBe('failed')
    /* Generic LAUNCH_FAILED is no longer accepted as lease-exclusivity proof! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: { ...iso, secondSessionRefusalCode: 'LAUNCH_FAILED' },
    })).status).toBe('failed')
    /* Both windows bound to same display or unknown display fails closed! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: {
        ...iso,
        windowDisplayBindings: [
          { windowTitle: 'Form Draft', displayId: 'disp-1' },
          { windowTitle: 'Contact Draft', displayId: 'disp-1' },
        ],
      },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      dualDisplayIsolation: {
        ...iso,
        windowDisplayBindings: [
          { windowTitle: 'Form Draft', displayId: 'disp-1' },
          { windowTitle: 'Contact Draft', displayId: 'unprobed-disp' },
        ],
      },
    })).status).toBe('failed')
  })

  it('evaluates scenario 5 (stalled Tauri shell hang & replacement recovery) with run-bounded monotonic budgets', () => {
    const id = 'line266-tauri-shell-hang-and-crash-recovery' as const
    const stall = {
      tauriBinaryPresent: true,
      carrierAncestryVerified: true,
      shellLivenessChannelAttached: true,
      foregroundPingOnly: false,
      pipeRemainedOpenDuringStall: true,
      downstreamHeartbeatsHealthyBeforeStall: true,
      stallDetectedMonotonicNs: 2_000_000_000,
      revokedMonotonicNs: 3_500_000_000,
      terminatedMonotonicNs: 4_800_000_000,
      survivingHelperOrWorkerCount: 0,
      survivingTokenHolderCount: 0,
      flockFreeAfterTeardown: true,
      replacementReconcileConfirmed: true,
      replacementDbRowConfirmed: true,
    }
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: stall })).status).toBe('passed')
    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, carrierAncestryVerified: false } })).status).toBe('skipped')

    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, foregroundPingOnly: true } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, pipeRemainedOpenDuringStall: false } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, downstreamHeartbeatsHealthyBeforeStall: false } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ tauriShellStall: { ...stall, replacementDbRowConfirmed: false } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, omitKey(makeBundle({ tauriShellStall: stall }), 'run')).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ teardownConfirmed: false }), tauriShellStall: stall })).status).toBe('failed')
    /* Stall timestamps outside active run window fail closed! */
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, stallDetectedMonotonicNs: 500_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, terminatedMonotonicNs: 5_500_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, revokedMonotonicNs: 1_500_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({ runEndMonotonicNs: 9_000_000_000 }),
      tauriShellStall: { ...stall, revokedMonotonicNs: 5_200_000_000, terminatedMonotonicNs: 5_300_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      run: makeRun({ runEndMonotonicNs: 9_000_000_000 }),
      tauriShellStall: { ...stall, terminatedMonotonicNs: 6_600_000_000 },
    })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({
      tauriShellStall: { ...stall, survivingHelperOrWorkerCount: 1 },
    })).status).toBe('failed')
  })

  it('evaluates scenario 6 (100-trial delayed-setter vs manual user interference) requiring >= 100 distinct manual edits & refusals', () => {
    const id = 'line266-delayed-setter-and-user-interference' as const
    const matrix = {
      delayedAxMs: 150,
      executedTrials: MIN_DELAYED_SETTER_TRIALS,
      preservedManualValuesMatch: true,
    }
    const interferedLog = parseFixtureEventLog(
      make100TrialInterferenceJsonl(4321, MIN_DELAYED_SETTER_TRIALS, true),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: matrix })).status).toBe('passed')

    /* Pre-submission edit_outcome refusals combined with 100 distinct manual edits also pass. */
    const manual100OnlyLog = parseFixtureEventLog(
      make100TrialInterferenceJsonl(4321, MIN_DELAYED_SETTER_TRIALS, false),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    const hundredRefusalEvents: DesktopAssistHostEvent[] = Array.from({ length: MIN_DELAYED_SETTER_TRIALS }, () => ({
      type: 'edit_outcome' as const,
      ok: false,
      outcome: 'refused-focused' as const,
      controlIdentifier: 'fixture-dept-field',
      detail: 'focused',
    }))
    expect(evaluateQualificationEvidence(id, makeBundle({
      fixtureEvents: manual100OnlyLog,
      delayedSetterMatrix: matrix,
      run: makeRun({ hostEvents: hundredRefusalEvents }),
    })).status).toBe('passed')

    /* Single manual edit with executedTrials=100 MUST fail closed! */
    const singleManualLog = parseFixtureEventLog(
      make100TrialInterferenceJsonl(4321, 1, true),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: singleManualLog, delayedSetterMatrix: matrix })).status).toBe('failed')

    expect(evaluateQualificationEvidence(id, makeBundle({ operatorInteractive: false })).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle()).status).toBe('skipped')
    expect(evaluateQualificationEvidence(id, makeBundle({ run: makeRun({ handshakeOk: false }), delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureProcess: makeFixtureProbe({ pid: 0 }), delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, delayedAxMs: MAX_QUALIFICATION_DELAYED_AX_MS + 1 } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, executedTrials: 99 } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: interferedLog, delayedSetterMatrix: { ...matrix, preservedManualValuesMatch: false } })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ delayedSetterMatrix: matrix })).status).toBe('failed')
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: manual100OnlyLog, delayedSetterMatrix: matrix })).status).toBe('failed')

    const overwrittenLog = parseFixtureEventLog(
      [
        JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 900_000_000, windows: 2 }),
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
      ].join('\n'),
      4321,
      { fixtureSpawnMonotonicNs: 800_000_000, runStartMonotonicNs: 1_000_000_000, runEndMonotonicNs: 5_000_000_000 },
    )
    expect(evaluateQualificationEvidence(id, makeBundle({ fixtureEvents: overwrittenLog, delayedSetterMatrix: matrix })).status).toBe('failed')
  })

  it('drives DesktopAssistService.launchTask through controller, handles abort/timeouts/PID-session mismatches, and always reaps', async () => {
    let clock = 1_000_000_000
    const nextClock = (): number => {
      clock += 10_000_000
      return clock
    }

    const terminateSpy = vi.fn(async () => ({ reaped: true as const }))
    const makeOwnedFixture = (
      eventLogText: string,
      options: {
        readonly probeOverrides?: Partial<DisposableFixtureProcessProbe>
        readonly stateOverride?: DisposableFixtureStateSnapshot | undefined
        readonly pidOverride?: number
      } = {},
    ): OwnedDisposableFixtureHandle => {
      const probe = makeFixtureProbe(options.probeOverrides)
      return {
        pid: options.pidOverride ?? probe.pid,
        eventLogPath: '/tmp/fake/events.jsonl',
        stateFilePath: '/tmp/fake/state.json',
        probe,
        readEventLog: async () => eventLogText,
        readState: async () => ('stateOverride' in options ? options.stateOverride : makeFixtureState()),
        revalidateProbe: async () => probe,
        terminateAndJoin: terminateSpy,
      }
    }

    const emitRawEvent = (onEvent: ((ev: DesktopAssistHostEvent) => void) | undefined, payload: Record<string, unknown>): void => {
      if (onEvent !== undefined) Reflect.apply(onEvent, undefined, [payload])
    }

    const eventClock: { overrideNs?: number } = {}
    const launchTaskSpy = vi.fn(async (req: Parameters<QualificationHostService['launchTask']>[0]) => {
      expect(req.targetBundleId).toBe(QUALIFICATION_FIXTURE_BUNDLE_ID)
      expect(req.targetVersion).toBe(QUALIFICATION_FIXTURE_VERSION)
      expect(req.preferTextOnly).toBe(true)
      const nowNs = eventClock.overrideNs ?? clock
      emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: nowNs, revocationSeq: 0 })
      const eventsToEmit: DesktopAssistHostEvent[] = req.mode === 'guide'
        ? [
          { type: 'step_guidance', label: '部门', instruction: '输入部门' },
          { type: 'step_guidance', label: '联系人', instruction: '输入联系人' },
        ]
        : [
          { type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-dept-field', detail: 'ok' },
          { type: 'edit_outcome', ok: true, outcome: 'verified', controlIdentifier: 'fixture-contact-field', detail: 'ok' },
        ]
      for (const ev of eventsToEmit) req.onEvent?.(ev)
      if (req.mode === 'guide') {
        emitRawEvent(req.onEvent, { type: 'control_event', action: 'next', monotonicNs: nowNs, revocationSeq: 1 })
      }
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
        unitVersion: 3,
        tasks: [{
          sessionId: 'sess_live_1',
          createdAtMs: 100,
          appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
          mode: 'edit' as const,
          teardownConfirmed: true,
          schemaRevision: 3,
        }],
        actions: [],
        standaloneRecoveryActions: [],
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
      JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 1_045_000_000, windows: 2 }),
      JSON.stringify({
        type: 'field_write',
        pid: 4321,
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
        pid: 4321,
        monotonicNs: 1_090_000_000,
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
        JSON.stringify({ type: 'tool/call', data: { callId: 'c0', name: 'observe_app' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c0', status: 'ok' } }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'c1', name: 'propose_edit' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c1', status: 'ok' } }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'c2', name: 'propose_edit' } }),
        JSON.stringify({ type: 'tool/result', data: { callId: 'c2', status: 'ok' } }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      ].join('\n'),
      checkFocusStolenToFixture: async () => ({ ok: true, frontmostPid: 9999, focusStolen: false }),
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

    /* Run all 6 scenarios via runAllScenarios with real Host events & separate Edit Take over/Resume! */
    const allOps: QualificationRuntimeOps = {
      nowMonotonicNs: () => 2_000_000_000,
      probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
      probeDisplays: async () => makeDisplays(2),
      spawnDisposableFixture: async ({ delayedAxMs }) => makeOwnedFixture(
        delayedAxMs > 0
          ? make100TrialInterferenceJsonl(4321, MIN_DELAYED_SETTER_TRIALS, true).replaceAll('900000000', '2000000000').replace(/"monotonicNs":\d+/g, '"monotonicNs":2000000000')
          : JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 2_000_000_000, windows: 2 }),
      ),
      readSessionJsonl: async sid => [
        JSON.stringify({ id: sid, agentPreset: 'desktop-assist' }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'step/start', data: {} }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'g0', name: 'observe_app' } }),
        JSON.stringify({ type: 'tool/call', data: { callId: 'g1', name: 'point_to_control' } }),
        JSON.stringify({ type: 'user/message', data: {} }),
        JSON.stringify({ type: 'step/start', data: {} }),
        JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
      ].join('\n'),
      checkFocusStolenToFixture: async () => ({ ok: true, frontmostPid: 9999, focusStolen: false }),
      collectTakeoverResumeRun: async () => makeRun({
        runId: 'assist_run_edit_separate',
        sessionId: 'sess_edit_separate',
        helperPid: 2500,
        helperPgid: 2500,
        barTransitions: [
          { action: 'takeover', runId: 'assist_run_edit_separate', sessionId: 'sess_edit_separate', helperPid: 2500, monotonicNs: 2_000_000_000, revocationSeq: 1 },
          { action: 'resume', runId: 'assist_run_edit_separate', sessionId: 'sess_edit_separate', helperPid: 2500, monotonicNs: 3_000_000_000, revocationSeq: 2 },
        ],
        sessionLog: {
          validHeader: true,
          sessionId: 'sess_edit_separate',
          agentPreset: 'desktop-assist',
          hasCwd: false,
          stepCount: 2,
          userMessageCount: 2,
          toolCallNames: ['observe_app', 'propose_edit'],
          turnEndKinds: ['aborted', 'completed'],
        },
      }),
      collectTccPermutations: async () => [],
      collectDualDisplayObservation: async () => ({
        windowDisplayBindings: [
          { windowTitle: 'Form Draft', displayId: 'disp-1' },
          { windowTitle: 'Contact Draft', displayId: 'disp-2' },
        ],
        secondSessionRefusalCode: 'TASK_ALREADY_ACTIVE',
        secondHelperSpawned: false,
        observedHelperProcessCount: 1,
      }),
      collectTauriShellStall: async () => ({
        tauriBinaryPresent: true,
        carrierAncestryVerified: true,
        shellLivenessChannelAttached: true,
        foregroundPingOnly: false,
        pipeRemainedOpenDuringStall: true,
        downstreamHeartbeatsHealthyBeforeStall: true,
        stallDetectedMonotonicNs: 2_000_000_000,
        revokedMonotonicNs: 2_000_000_000,
        terminatedMonotonicNs: 2_000_000_000,
        survivingHelperOrWorkerCount: 0,
        survivingTokenHolderCount: 0,
        flockFreeAfterTeardown: true,
        replacementReconcileConfirmed: true,
        replacementDbRowConfirmed: true,
      }),
      runDelayedSetterTrials: async () => ({
        delayedAxMs: 150,
        executedTrials: MIN_DELAYED_SETTER_TRIALS,
        preservedManualValuesMatch: true,
      }),
    }
    eventClock.overrideNs = 2_000_000_000
    const allCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild({ signingMode: 'public-developer-id', teamId: 'TEAM123456' }),
      ops: allOps,
      operatorInteractive: true,
    })
    const allRes = await allCtrl.runAllScenarios()
    expect(allRes.map(r => r.id)).toEqual([...QUALIFICATION_SCENARIO_IDS])
    expect(allRes[1]?.status, allRes[1]?.detail).toBe('passed')
    expect(allRes[2]?.status).toBe('skipped')
    expect(allRes[3]?.status, allRes[3]?.detail).toBe('passed')
    expect(allRes[4]?.status, allRes[4]?.detail).toBe('passed')
    expect(allRes[5]?.status, allRes[5]?.detail).toBe('passed')

    /* Group 2 Path B end-to-end through controller (Guide Next + observer_pause + Resume without separate Edit run). */
    const guidePauseCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          req.onEvent?.({ type: 'step_guidance', label: '部门', instruction: '输入部门' })
          emitRawEvent(req.onEvent, { type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 })
          emitRawEvent(req.onEvent, { type: 'control_event', action: 'observer_pause', monotonicNs: 2_000_000_000, revocationSeq: 2 })
          emitRawEvent(req.onEvent, { type: 'control_event', action: 'resume', monotonicNs: 2_000_000_000, revocationSeq: 3 })
          req.onEvent?.({ type: 'step_guidance', label: '联系人', instruction: '输入联系人' })
          return {
            ok: true,
            runId: 'r_guide_obs_pause',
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
            result: Promise.resolve({ sessionId: 'sess_live_1', outcome: 'completed', verifiedEdits: 0, summary: 'done' }),
            stop: async () => ({
              confirmed: true,
              removedRecord: true,
              unpublishedQuiescent: false,
              ambiguousHoldersDetected: false,
              signalsSent: [],
              reason: 'ok',
            }),
            exited: Promise.resolve(0),
          }
        },
      },
      buildIdentity: makeBuild(),
      ops: {
        ...omitKey(allOps, 'collectTakeoverResumeRun'),
        readSessionJsonl: async sid => [
          JSON.stringify({ id: sid, agentPreset: 'desktop-assist' }),
          JSON.stringify({ type: 'user/message', data: {} }),
          JSON.stringify({ type: 'step/start', data: {} }),
          JSON.stringify({ type: 'tool/call', data: { name: 'observe_app' } }),
          JSON.stringify({ type: 'tool/call', data: { name: 'point_to_control' } }),
          JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
          JSON.stringify({ type: 'user/message', data: {} }),
          JSON.stringify({ type: 'step/start', data: {} }),
          JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
        ].join('\n'),
      },
      operatorInteractive: true,
    })
    const guidePauseRes = await guidePauseCtrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')
    expect(guidePauseRes.status, guidePauseRes.detail).toBe('passed')

    /* Group 2 Path A end-to-end natively wired (no collectTakeoverResumeRun: controller launches distinct Edit trial!). */
    let g2LaunchIdx = 0
    const nativeG2Ctrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          g2LaunchIdx += 1
          if (g2LaunchIdx === 1) {
            expect(req.mode).toBe('guide')
            emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
            req.onEvent?.({ type: 'step_guidance', label: '部门', instruction: '输入部门' })
            emitRawEvent(req.onEvent, { type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 })
            req.onEvent?.({ type: 'step_guidance', label: '联系人', instruction: '输入联系人' })
            return {
              ok: true,
              runId: 'r_g2_guide',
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
              handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_g2_guide' }),
              result: Promise.resolve({ sessionId: 'sess_g2_guide', outcome: 'completed', verifiedEdits: 0, summary: 'done' }),
              stop: async () => ({
                confirmed: true,
                removedRecord: true,
                unpublishedQuiescent: false,
                ambiguousHoldersDetected: false,
                signalsSent: [],
                reason: 'ok',
              }),
              exited: Promise.resolve(0),
            }
          }
          expect(req.mode).toBe('edit')
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          emitRawEvent(req.onEvent, { type: 'control_event', action: 'takeover', monotonicNs: 2_000_000_000, revocationSeq: 1 })
          emitRawEvent(req.onEvent, { type: 'control_event', action: 'resume', monotonicNs: 2_000_000_000, revocationSeq: 2 })
          return {
            ok: true,
            runId: 'r_g2_edit',
            route: {
              providerId: 'deepseek-official',
              modelId: 'deepseek-flash',
              canonicalEndpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
              adapterId: 'llm-deepseek',
              credentialRef: 'DEEPSEEK_API_KEY',
              isLoopbackHttp: false,
              routeDigest: 'f'.repeat(64),
            },
            supervisorPid: 2101,
            helperPid: 2201,
            helperPgid: 2201,
            handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_g2_edit' }),
            result: Promise.resolve({ sessionId: 'sess_g2_edit', outcome: 'completed', verifiedEdits: 0, summary: 'done' }),
            stop: async () => ({
              confirmed: true,
              removedRecord: true,
              unpublishedQuiescent: false,
              ambiguousHoldersDetected: false,
              signalsSent: [],
              reason: 'ok',
            }),
            exited: Promise.resolve(0),
          }
        },
        readColdHistoryOverview: async () => ({
          status: 'ok',
          unitVersion: 3,
          tasks: [
            { sessionId: 'sess_g2_guide', createdAtMs: 100, appDisplayName: QUALIFICATION_FIXTURE_APP_NAME, mode: 'guide', teardownConfirmed: true, schemaRevision: 3 },
            { sessionId: 'sess_g2_edit', createdAtMs: 200, appDisplayName: QUALIFICATION_FIXTURE_APP_NAME, mode: 'edit', teardownConfirmed: true, schemaRevision: 3 },
          ],
          actions: [],
          standaloneRecoveryActions: [],
        }),
      },
      buildIdentity: makeBuild(),
      ops: {
        ...omitKey(allOps, 'collectTakeoverResumeRun'),
        readSessionJsonl: async sid => [
          JSON.stringify({ id: sid, agentPreset: 'desktop-assist' }),
          JSON.stringify({ type: 'user/message', data: {} }),
          JSON.stringify({ type: 'step/start', data: {} }),
          JSON.stringify({ type: 'tool/call', data: { name: 'observe_app' } }),
          JSON.stringify({ type: 'tool/call', data: { name: 'point_to_control' } }),
          JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
          JSON.stringify({ type: 'user/message', data: {} }),
          JSON.stringify({ type: 'step/start', data: {} }),
          JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
        ].join('\n'),
      },
      operatorInteractive: true,
    })
    const nativeG2Res = await nativeG2Ctrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')
    expect(nativeG2Res.status, nativeG2Res.detail).toBe('passed')
    expect(g2LaunchIdx).toBe(2)

    /* Bound Host event tracker anomalies fail closed (missing start, malformed, duplicate, non-monotonic, > bound, post-terminal). */
    const makeTrackerTestCtrl = (events: readonly Record<string, unknown>[], clockFn = () => 2_000_000_000) =>
      new DesktopAssistQualificationController({
        service: {
          ...fakeService,
          launchTask: async (req) => {
            for (const ev of events) emitRawEvent(req.onEvent, ev)
            return {
              ok: true,
              runId: 'r_trk',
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
              handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_trk' }),
              result: Promise.resolve({ sessionId: 'sess_trk', outcome: 'completed', verifiedEdits: 2, summary: 'ok' }),
              stop: async () => ({
                confirmed: true,
                removedRecord: true,
                unpublishedQuiescent: false,
                ambiguousHoldersDetected: false,
                signalsSent: [],
                reason: 'ok',
              }),
              exited: Promise.resolve(0),
            }
          },
        },
        buildIdentity: makeBuild(),
        ops: { ...baseOps, nowMonotonicNs: clockFn, collectBarTransitions: async () => [] },
        operatorInteractive: true,
      })
    expect((await makeTrackerTestCtrl([]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('missing validated native_start_confirmed')
    expect((await makeTrackerTestCtrl([{ type: 'control_event', action: 'next', monotonicNs: 1.5, revocationSeq: 0 }]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('malformed')
    expect((await makeTrackerTestCtrl([
      { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 },
      { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 1 },
    ]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('duplicate native_start_confirmed')
    expect((await makeTrackerTestCtrl([
      { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 2 },
      { type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 },
    ]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('non-monotonic')
    expect((await makeTrackerTestCtrl([
      { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 },
      { type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 },
      { type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 },
    ]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('duplicate control_event')
    expect((await makeTrackerTestCtrl([
      { type: 'native_start_confirmed', monotonicNs: 3_000_000_000, revocationSeq: 0 },
    ]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('exceeded run/terminal bound')
    expect((await makeTrackerTestCtrl([
      { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 },
      { type: 'control_event', action: 'next', monotonicNs: 3_000_000_000, revocationSeq: 1 },
    ]).runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('exceeded run/terminal bound')

    /* Post-terminal control_event and post-terminal step_guidance arriving during stop() fail closed! */
    const postTerminalCtrl = (ev: Record<string, unknown>) => new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          return {
            ok: true,
            runId: 'r_post_term',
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
            handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_pt' }),
            result: Promise.resolve({ sessionId: 'sess_pt', outcome: 'completed', verifiedEdits: 2, summary: 'ok' }),
            stop: async () => {
              emitRawEvent(req.onEvent, ev)
              return {
                confirmed: true,
                removedRecord: true,
                unpublishedQuiescent: false,
                ambiguousHoldersDetected: false,
                signalsSent: [],
                reason: 'ok',
              }
            },
            exited: Promise.resolve(0),
          }
        },
      },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
    })
    expect(
      (await postTerminalCtrl({ type: 'control_event', action: 'next', monotonicNs: 2_000_000_000, revocationSeq: 1 })
        .runScenario('line266-human-origin-native-start-and-two-window-edit')).detail,
    ).toContain('post-terminal')
    expect(
      (await postTerminalCtrl({ type: 'step_guidance', label: 'late', instruction: 'late' })
        .runScenario('line266-human-origin-native-start-and-two-window-edit')).detail,
    ).toContain('post-terminal')

    /* Missing collectors for scenarios 4/5/6 skip cleanly BEFORE spawning fixture (never fabricating booleans!). */
    const spawnNever = vi.fn(async () => makeOwnedFixture(''))
    const noCollectorCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        nowMonotonicNs: () => 2_000_000_000,
        probePermissions: async () => ({ accessibility: true, inputMonitoring: true, screenRecording: true }),
        probeDisplays: async () => makeDisplays(2),
        spawnDisposableFixture: spawnNever,
        readSessionJsonl: async () => undefined,
      },
      operatorInteractive: true,
    })
    expect((await noCollectorCtrl.runScenario('line266-dual-display-and-two-session-isolation')).status).toBe('skipped')
    expect((await noCollectorCtrl.runScenario('line266-tauri-shell-hang-and-crash-recovery')).status).toBe('skipped')
    expect((await noCollectorCtrl.runScenario('line266-delayed-setter-and-user-interference')).status).toBe('skipped')
    expect(spawnNever).not.toHaveBeenCalled()

    /* Audit35 replay 3 & 4: pre-abort causes ZERO probes/spawn/launch; changed birth startTime blocks launchTask;
       stalled launch settles within one monotonic budget + stops late resolution + reaps fixture; READY throw -> named failed result! */
    const preAbortSpawnSpy = vi.fn(async () => makeOwnedFixture(''))
    const preAbortLaunchSpy = vi.fn(async () => ({ ok: false as const, code: 'LAUNCH_FAILED' as const, reason: 'must not run' }))
    const preAbortCtrl = new DesktopAssistQualificationController({
      service: { ...fakeService, launchTask: preAbortLaunchSpy },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, spawnDisposableFixture: preAbortSpawnSpy },
      operatorInteractive: true,
    })
    const preAbortRes = await preAbortCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit', { signal: AbortSignal.abort() })
    expect(preAbortRes.status).toBe('failed')
    expect(preAbortRes.detail).toContain('cancelled before')
    expect(preAbortSpawnSpy).not.toHaveBeenCalled()
    expect(preAbortLaunchSpy).not.toHaveBeenCalled()

    /* Changed birth startTime (PID reuse / restarted process) blocks launchTask and reaps fixture! */
    const changedStartLaunchSpy = vi.fn(async () => ({ ok: false as const, code: 'LAUNCH_FAILED' as const, reason: 'must not run' }))
    const changedStartReapSpy = vi.fn(async () => ({ reaped: true }))
    const changedStartCtrl = new DesktopAssistQualificationController({
      service: { ...fakeService, launchTask: changedStartLaunchSpy },
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture(''),
          revalidateProbe: async () => makeFixtureProbe({ startTime: 'Wed Dec 23 10:00:00 2026' }),
          terminateAndJoin: changedStartReapSpy,
        }),
      },
      operatorInteractive: true,
    })
    const changedStartRes = await changedStartCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(changedStartRes.status).toBe('failed')
    expect(changedStartRes.detail).toContain('birth startTime changed')
    expect(changedStartLaunchSpy).not.toHaveBeenCalled()
    expect(changedStartReapSpy).toHaveBeenCalledTimes(1)

    /* READY rejection / spawn error returns named failed result (never escapes as unhandled throw)! */
    const spawnErrCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => { throw new Error('disposable fixture READY pid (8765) does not match owned child.pid (3210)') },
      },
      operatorInteractive: true,
    })
    const spawnErrRes = await spawnErrCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(spawnErrRes.status).toBe('failed')
    expect(spawnErrRes.detail).toContain('READY pid (8765)')

    /* Stalled never-resolving launchTask settles within runTimeoutMs, reaps fixture, and cleans up late resolution! */
    let resolveLateLaunch: ((outcome: Awaited<ReturnType<QualificationHostService['launchTask']>>) => void) | undefined
    const lateStopSpy = vi.fn(async () => ({
      confirmed: true,
      removedRecord: true,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'late-stopped',
    }))
    const stalledReapSpy = vi.fn(async () => ({ reaped: true }))
    const stalledLaunchCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: () => new Promise((r) => { resolveLateLaunch = r }),
      },
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({ ...makeOwnedFixture(''), terminateAndJoin: stalledReapSpy }),
      },
      operatorInteractive: true,
      runTimeoutMs: 25,
      teardownTimeoutMs: 50,
    })
    const stalledRes = await stalledLaunchCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(stalledRes.status).toBe('failed')
    expect(stalledRes.detail).toContain('timed out')
    expect(stalledReapSpy).toHaveBeenCalledTimes(1)
    resolveLateLaunch?.({
      ok: true,
      runId: 'r_late_launch',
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
      handshakeReady: Promise.resolve({ ok: true }),
      result: Promise.resolve(undefined),
      stop: lateStopSpy,
      exited: Promise.resolve(0),
    })
    await new Promise(r => setTimeout(r, 10))
    expect(lateStopSpy).toHaveBeenCalledTimes(1)

    /* Unreapable fixture ({ reaped: false }) & hanging stop() fail closed as unconfirmed teardown! */
    const unreapCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          return {
            ok: true,
            runId: 'r_unreap',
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
            result: Promise.resolve({ sessionId: 'sess_live_1', outcome: 'completed', verifiedEdits: 2, summary: 'ok' }),
            stop: () => new Promise(() => {}),
            exited: Promise.resolve(0),
          }
        },
      },
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture(twoWindowJsonl),
          terminateAndJoin: async () => ({ reaped: false, reason: 'stuck child' }),
        }),
      },
      operatorInteractive: true,
      teardownTimeoutMs: 20,
    })
    const unreapRes = await unreapCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(unreapRes.status).toBe('failed')
    expect(unreapRes.detail).toContain('unconfirmed disposable fixture teardown')

    /* AbortSignal cancellation stops launched task AND reaps owned fixture! */
    const abortStopSpy = vi.fn(async () => ({
      confirmed: true,
      removedRecord: true,
      unpublishedQuiescent: false,
      ambiguousHoldersDetected: false,
      signalsSent: [],
      reason: 'aborted',
    }))
    const abortReapSpy = vi.fn(async () => ({ reaped: true }))
    const hangingService: QualificationHostService = {
      ...fakeService,
      launchTask: async () => ({
        ok: true,
        runId: 'r_hang',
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
        handshakeReady: new Promise(() => {}),
        result: new Promise(() => {}),
        stop: abortStopSpy,
        exited: Promise.resolve(0),
      }),
    }
    const hangCtrl = new DesktopAssistQualificationController({
      service: hangingService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({ ...makeOwnedFixture(''), terminateAndJoin: abortReapSpy }),
      },
      operatorInteractive: true,
      runTimeoutMs: 30,
    })

    /* Live abort mid-wait triggers stop + reap; late promise settle after abort hits settled guard cleanly. */
    let resolveLateHandshake: ((v: { ok: boolean }) => void) | undefined
    const lateSettleCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async () => ({
          ok: true,
          runId: 'r_late',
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
          handshakeReady: new Promise((resolveHs) => { resolveLateHandshake = resolveHs }),
          result: new Promise(() => {}),
          stop: abortStopSpy,
          exited: Promise.resolve(0),
        }),
      },
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({ ...makeOwnedFixture(''), terminateAndJoin: abortReapSpy }),
      },
      operatorInteractive: true,
      runTimeoutMs: 30,
    })
    const midAbort = new AbortController()
    setTimeout(() => {
      midAbort.abort()
      resolveLateHandshake?.({ ok: true })
    }, 10)
    expect(
      (await lateSettleCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit', { signal: midAbort.signal })).status,
    ).toBe('failed')
    expect(abortStopSpy).toHaveBeenCalledTimes(1)
    expect(abortReapSpy).toHaveBeenCalledTimes(1)

    /* Rejected handshakeReady (Error and non-Error) + non-Error collector throw fail closed cleanly. */
    const rejectingSvc: QualificationHostService = {
      ...fakeService,
      launchTask: vi.fn<QualificationHostService['launchTask']>()
        .mockResolvedValueOnce({
          ok: true,
          runId: 'r_rej1',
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
          handshakeReady: Promise.reject(new Error('hs boom')),
          result: Promise.resolve(undefined),
          stop: abortStopSpy,
          exited: Promise.resolve(0),
        })
        .mockResolvedValueOnce({
          ok: true,
          runId: 'r_rej2',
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
          handshakeReady: (async () => { throw 'raw rejection' })(),
          result: Promise.resolve(undefined),
          stop: abortStopSpy,
          exited: Promise.resolve(0),
        })
        .mockResolvedValueOnce({
          ok: true,
          runId: 'r_nonerr',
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
          handshakeReady: Promise.resolve({ ok: true }),
          result: Promise.resolve({ sessionId: 'sess_terminal_only', outcome: 'completed', verifiedEdits: 0, summary: 'ok' }),
          stop: abortStopSpy,
          exited: Promise.resolve(0),
        }),
    }
    const rejCtrl = new DesktopAssistQualificationController({
      service: rejectingSvc,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => omitKey(makeOwnedFixture(''), 'revalidateProbe'),
        checkFocusStolenToFixture: async () => ({ ok: true, frontmostPid: 4321, focusStolen: true }),
        collectBarTransitions: async () => { throw 'raw bar error' },
      },
      operatorInteractive: true,
    })
    expect((await rejCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('hs boom')
    expect((await rejCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('raw rejection')
    expect((await rejCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('raw bar error')

    /* Run without checkFocusStolenToFixture and without sessionId covers both optional omission paths. */
    const noFocusNoSessCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async () => ({
          ok: true,
          runId: 'r_nofocus',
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
          handshakeReady: Promise.resolve({ ok: false }),
          result: Promise.resolve({ outcome: 'completed', verifiedEdits: 0, summary: 'ok' }),
          stop: abortStopSpy,
          exited: Promise.resolve(0),
        }),
      },
      buildIdentity: makeBuild(),
      ops: omitKey(baseOps, 'checkFocusStolenToFixture'),
      operatorInteractive: true,
    })
    expect((await noFocusNoSessCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')

    /* Monotonic timeout triggers stop + reap. */
    expect((await hangCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
    expect(abortStopSpy).toHaveBeenCalledTimes(6)
    expect(abortReapSpy).toHaveBeenCalledTimes(2)

    /* Failed focus probe (osascript denied) produces inconclusive failure rather than crediting focus check! */
    const deniedFocusCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => makeOwnedFixture(
          JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 2_000_000_000, windows: 2 }),
        ),
        checkFocusStolenToFixture: async () => ({ ok: false, reason: 'osascript permission denied' }),
      },
      operatorInteractive: true,
    })
    const deniedFocusRes = await deniedFocusCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(deniedFocusRes.status).toBe('failed')
    expect(deniedFocusRes.detail).toContain('inconclusive foreground focus observation')

    /* Remaining controller error/budget/abort branches for 100% coverage without exemptions. */
    /* 1. probePermissions throwing & collectTccPermutations throwing & mid-preflight abort/budget exhaustion. */
    const preflightErrCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: { ...baseOps, probePermissions: () => { throw 'raw sync probe boom' } },
      operatorInteractive: true,
    })
    expect((await preflightErrCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('raw sync probe boom')

    const tccErrCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000, collectTccPermutations: async () => { throw new Error('tcc boom') } },
      operatorInteractive: true,
    })
    expect((await tccErrCtrl.runScenario('line266-tcc-permission-permutations-and-revocation')).detail).toContain('tcc boom')

    const midPreflightAc = new AbortController()
    const midPreflightAbortCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        probePermissions: async () => {
          midPreflightAc.abort()
          return { accessibility: true, inputMonitoring: true, screenRecording: true }
        },
      },
      operatorInteractive: true,
    })
    expect(
      (await midPreflightAbortCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit', { signal: midPreflightAc.signal })).detail,
    ).toContain('cancelled while waiting for probePermissions')

    const betweenStepsAc = new AbortController()
    const betweenStepsAbortCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        probePermissions: () => {
          const p = Promise.resolve({ accessibility: true, inputMonitoring: true, screenRecording: true })
          void p.then(() => { queueMicrotask(() => { betweenStepsAc.abort() }) })
          return p
        },
      },
      operatorInteractive: true,
    })
    expect(
      (await betweenStepsAbortCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit', { signal: betweenStepsAc.signal })).detail,
    ).toContain('cancelled before probeDisplays')

    let jumpClock = 1_000_000_000
    const budgetExhaustCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => {
          jumpClock += 100_000_000
          return jumpClock
        },
      },
      operatorInteractive: true,
      runTimeoutMs: 10,
    })
    expect((await budgetExhaustCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('budget exhausted')

    /* 2. revalidateProbe throwing, launchTask budget exhausted, launchTask async rejection, readColdHistoryOverview throwing. */
    const revalThrowCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture(''),
          revalidateProbe: async () => { throw new Error('reval boom') },
        }),
      },
      operatorInteractive: true,
    })
    expect((await revalThrowCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('reval boom')

    let launchBudgetClock = 1_000_000_000
    let launchClockCalls = 0
    const launchBudgetCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => {
          launchClockCalls += 1
          if (launchClockCalls >= 7) launchBudgetClock += 500_000_000
          return launchBudgetClock
        },
      },
      operatorInteractive: true,
      runTimeoutMs: 50,
    })
    expect((await launchBudgetCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('budget exhausted')

    const launchRejectCtrl = new DesktopAssistQualificationController({
      service: { ...fakeService, launchTask: async () => { throw new Error('launch rejected') } },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
    })
    expect((await launchRejectCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('launch rejected')

    const lateRefusedCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: () => new Promise((r) => {
          setTimeout(() => { r({ ok: false, code: 'LAUNCH_FAILED', reason: 'late refused' }) }, 25)
        }),
      },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
      runTimeoutMs: 10,
    })
    expect((await lateRefusedCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
    await new Promise(r => setTimeout(r, 35))

    const coldThrowCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        readColdHistoryOverview: async () => { throw new Error('sqlite read boom') },
      },
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
    })
    expect((await coldThrowCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('sqlite read boom')

    /* 3. fixture.readEventLog throwing, collectTakeoverResumeRun throwing, Group 2 with canLaunchEdit=false & failing Edit trial,
          terminateAndJoin throwing & { reaped: false } without reason, and handshakeOk=true without checkFocusStolenToFixture. */
    const readLogThrowCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture(''),
          readEventLog: async () => { throw new Error('event log read boom') },
          terminateAndJoin: async () => { throw new Error('reap boom') },
        }),
      },
      operatorInteractive: true,
    })
    expect((await readLogThrowCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).detail).toContain('reap boom')

    const collectTrThrowCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...allOps,
        collectTakeoverResumeRun: async () => { throw new Error('tr collect boom') },
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture(JSON.stringify({ type: 'fixture_ready', pid: 4321, monotonicNs: 2_000_000_000, windows: 2 })),
          terminateAndJoin: async () => ({ reaped: false }),
        }),
      },
      operatorInteractive: true,
    })
    expect((await collectTrThrowCtrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')).detail).toContain('did not exit within teardown bound')

    const g2NoEditReadyCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          return {
            ok: true,
            runId: 'r_g2_no_ctrl',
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
            result: Promise.resolve({ sessionId: 'sess_live_1', outcome: 'completed', verifiedEdits: 0, summary: 'done' }),
            stop: async () => ({
              confirmed: true,
              removedRecord: true,
              unpublishedQuiescent: false,
              ambiguousHoldersDetected: false,
              signalsSent: [],
              reason: 'ok',
            }),
            exited: Promise.resolve(0),
          }
        },
        inspectCarrierReadiness: () => ({
          platformSupported: true,
          policy: createReadinessDiagnosticSealedPolicy('adhoc'),
          sealedBundleDetected: true,
          canonicalAppDataDir: '/tmp/app-data',
          carrierAncestryVerified: true,
          shellLivenessChannelAttached: true,
          canLaunchGuide: true,
          canLaunchEdit: false,
          blockers: [],
        }),
      },
      buildIdentity: makeBuild(),
      ops: omitKey(allOps, 'collectTakeoverResumeRun'),
      operatorInteractive: true,
    })
    expect((await g2NoEditReadyCtrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')).status).toBe('failed')

    let g2FailIdx = 0
    const g2EditFailCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: async (req) => {
          g2FailIdx += 1
          if (g2FailIdx === 1) return launchTaskSpy(req)
          return { ok: false, code: 'LAUNCH_FAILED', reason: 'second edit denied' }
        },
      },
      buildIdentity: makeBuild(),
      ops: omitKey(allOps, 'collectTakeoverResumeRun'),
      operatorInteractive: true,
    })
    expect((await g2EditFailCtrl.runScenario('line266-human-origin-guide-next-and-takeover-resume')).detail).toContain('separate Edit Take over/Resume trial failed')

    const noFocusOkHsCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: { ...omitKey(baseOps, 'checkFocusStolenToFixture'), nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
    })
    expect((await noFocusOkHsCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')

    /* Fixture PID mismatch (handle.pid !== probe.pid) fails closed and reaps. */
    const pidMismatchReap = vi.fn(async () => {})
    const pidMismatchCtrl = new DesktopAssistQualificationController({
      service: fakeService,
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        spawnDisposableFixture: async () => ({
          ...makeOwnedFixture('', { pidOverride: 9999 }),
          terminateAndJoin: pidMismatchReap,
        }),
      },
      operatorInteractive: true,
    })
    expect((await pidMismatchCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
    expect(pidMismatchReap).toHaveBeenCalledTimes(1)

    /* Session ID mismatch between handshakeReady and worker result fails closed! */
    const mismatchSessService: QualificationHostService = {
      ...fakeService,
      launchTask: async () => ({
        ok: true,
        runId: 'r_mismatch_sess',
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
        handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_A' }),
        result: Promise.resolve({ sessionId: 'sess_B', outcome: 'completed', verifiedEdits: 2, summary: 'done' }),
        stop: async () => ({
          confirmed: true,
          removedRecord: true,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'ok',
        }),
        exited: Promise.resolve(0),
      }),
    }
    const mismatchSessCtrl = new DesktopAssistQualificationController({
      service: mismatchSessService,
      buildIdentity: makeBuild(),
      ops: { ...baseOps, nowMonotonicNs: () => 2_000_000_000 },
      operatorInteractive: true,
    })
    const mismatchSessRes = await mismatchSessCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')
    expect(mismatchSessRes.status).toBe('failed')
    expect(mismatchSessRes.detail).toContain('sessionId disagreed')

    /* Exercise remaining controller edge/failure/skip branches and ensure fixture reap ALWAYS runs! */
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
      ops: { ...allOps },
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
          ...makeOwnedFixture('', { probeOverrides: { bundleId: 'com.apple.Finder' } }),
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

    /* Dual-display collector absent -> skips; dual-display collector present with second launch allowed -> fails + stops. */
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
      buildIdentity: makeBuild(),
      ops: {
        ...allOps,
        collectDualDisplayObservation: async ({ fixturePid }) => {
          const second = await dualService.launchTask({
            mode: 'edit',
            taskText: QUALIFICATION_SCENARIO_SPECS['line266-dual-display-and-two-session-isolation'].taskText,
            targetPid: fixturePid,
            targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
            targetSigningTeam: 'adhoc',
            targetVersion: QUALIFICATION_FIXTURE_VERSION,
            appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
            allowedDocuments: [QUALIFICATION_FIXTURE_DOCUMENTS.form, QUALIFICATION_FIXTURE_DOCUMENTS.contact],
            preferTextOnly: true,
          })
          if (second.ok) await second.stop()
          return {
            windowDisplayBindings: [
              { windowTitle: 'Form Draft', displayId: 'disp-1' },
              { windowTitle: 'Contact Draft', displayId: 'disp-2' },
            ],
            secondSessionRefusalCode: second.ok ? 'SECOND_LAUNCH_ALLOWED' : second.code,
            secondHelperSpawned: second.ok,
            observedHelperProcessCount: second.ok ? 2 : 1,
          }
        },
      },
      operatorInteractive: true,
    })
    expect((await dualCtrl.runScenario('line266-dual-display-and-two-session-isolation')).status).toBe('failed')
    expect(stopSecond).toHaveBeenCalledTimes(1)

    /* Unavailable cold history & missing session log + missing state.json fail closed. */
    const readUnavailableCtrl = new DesktopAssistQualificationController({
      service: {
        ...fakeService,
        launchTask: vi.fn<QualificationHostService['launchTask']>(async (req) => {
          emitRawEvent(req.onEvent, { type: 'native_start_confirmed', monotonicNs: 2_000_000_000, revocationSeq: 0 })
          return {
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
            handshakeReady: Promise.resolve({ ok: true, sessionId: 'sess_unavailable_1' }),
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
          }
        }),
        readColdHistoryOverview: vi.fn(async () => ({
          status: 'unavailable' as const,
          reason: 'busy' as const,
          detail: 'db busy',
        })),
      },
      buildIdentity: makeBuild(),
      ops: {
        ...baseOps,
        nowMonotonicNs: () => 2_000_000_000,
        spawnDisposableFixture: async () => makeOwnedFixture('', { stateOverride: undefined }),
        readSessionJsonl: async () => undefined,
      },
      operatorInteractive: true,
    })
    expect((await readUnavailableCtrl.runScenario('line266-human-origin-native-start-and-two-window-edit')).status).toBe('failed')
  })

  it('keeps public ctx.desktopAssist default-off even on readiness builds while enforcing sealed ceiling & ancestry on real DesktopAssistService', async () => {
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
    const { Context } = await import('@deepseek-ai/cordis')
    const prodCtx = new Context()
    expect(mountReadinessQualificationHook(
      prodCtx,
      prodService,
      { execPath: prodApp.execPath, dshHome: () => prodApp.dshHome },
    )).toBe(false)
    await prodCtx.fiber.dispose()

    /* 2. Sealed readiness manifest: public DesktopAssistService stays default-off when sealedPolicy=DEFAULT_ASSIST_POLICY_CONFIG,
          while private readiness DesktopAssistService has sealed fixture policy and enforces carrier ancestry! */
    const readyApp = await makeFakeApp('readiness', true)
    const publicOnReadiness = new DesktopAssistService(
      { guideEnabled: true, editEnabled: true },
      [],
      {
        execPath: () => readyApp.execPath,
        env: () => ({ OCTOPUS_APP_DATA: readyApp.appDataDir }),
        dshHome: () => readyApp.dshHome,
        platform: () => 'darwin',
        arch: () => 'arm64',
        teardownOps: noopTeardownOps,
        sealedPolicy: DEFAULT_ASSIST_POLICY_CONFIG,
        verifyCarrierAncestry: () => true,
        shellLivenessChannel: fakeChannel,
      },
    )
    expect(publicOnReadiness.policy.guideEnabled).toBe(false)
    expect(publicOnReadiness.policy.editEnabled).toBe(false)
    expect(publicOnReadiness.policy.imageAssistEnabled).toBe(false)
    expect(publicOnReadiness.policy.editAllowlist).toEqual([])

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

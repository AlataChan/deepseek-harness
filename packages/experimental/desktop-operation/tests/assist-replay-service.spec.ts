import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from '../src/assist-config.ts'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  createAssistReadOnlyHistoryPolicy,
  DesktopAssistRuntime,
  loadAssistManagedCredential,
  readAssistAnonymousUserId,
  type AssistAttachmentPort,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperEditExecutionResult,
  type HelperWindowRecord,
} from '../src/assist-service.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-service-replay-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const ENDPOINT_URL = 'http://127.0.0.1:43210/anthropic/v1/messages'

function requireObserved(
  obs: Awaited<ReturnType<DesktopAssistRuntime['executeObserveApp']>>,
): Extract<Awaited<ReturnType<DesktopAssistRuntime['executeObserveApp']>>, { readonly status: 'observed' }> {
  expect(obs.status).toBe('observed')
  if (obs.status !== 'observed') throw new Error(`expected observed, got ${obs.status}`)
  return obs
}

function makePolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: true,
    imageAssistEnabled: true,
    editAllowlist: [{
      bundleId: 'dev.octopus.fixture',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
      controlIdentifier: 'dept-field',
    }],
    approvedRoutes: [{
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      endpointUrl: ENDPOINT_URL,
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      allowLoopbackHttp: true,
    }],
    ...overrides,
  })
}

function makeTicket(
  policy: DesktopAssistPolicyConfig,
  overrides: Partial<AssistLaunchTicket> = {},
): AssistLaunchTicket {
  const taskText = overrides.taskText ?? 'Fill department field'
  const { route } = deriveVerifiedRoute(policy, {
    preferTextOnly: overrides.imagePolicy === 'text-only',
  })
  return {
    ticketId: 'ticket-1',
    issuedAtMs: 1_000,
    taskText,
    taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
    targetPid: 4242,
    targetStartTimeMs: 500,
    targetBundleId: 'dev.octopus.fixture',
    targetSigningTeam: 'adhoc',
    targetVersion: '1.5',
    appDisplayName: 'Training App',
    mode: 'edit',
    imagePolicy: 'masked',
    route,
    observerHealthy: true,
    channelAuthDigest: 'digest',
    ...overrides,
  }
}

function makeDefaultWindows(): HelperWindowRecord[] {
  return [{
    windowIndex: 0,
    title: 'Form',
    document: 'form.draft',
    controls: [{
      windowIndex: 0,
      role: 'AXTextField',
      identifier: 'dept-field',
      staticLabel: 'Department',
      enabled: true,
      focused: false,
      editable: true,
      isEmpty: true,
      localValueSha256: createHash('sha256').update('', 'utf8').digest('hex'),
    }],
  }]
}

function makeValidHeaders(sessionId = 'sess-1'): Record<string, string> {
  return {
    'user-agent': 'octopus-assist/1.0',
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
    'x-api-key': 'managed-key',
    'x-deepseek-harness-user-id': VALID_ANON_ID,
    'x-deepseek-harness-session-id': sessionId,
  }
}

describe('assist-service anonymous ID, managed credentials, and read-only policy helpers', () => {
  it('fails closed on missing or invalid anonymous user ID and malformed credential YAML', async () => {
    const dir = await makeTempDir()

    expect(() => readAssistAnonymousUserId(dir)).toThrow(/missing or unreadable/)
    await writeFile(join(dir, '.anonymous-user-id'), 'not-a-uuid\n')
    expect(() => readAssistAnonymousUserId(dir)).toThrow(/valid UUID/)
    await writeFile(join(dir, '.anonymous-user-id'), `${VALID_ANON_ID}\n`)
    expect(readAssistAnonymousUserId(dir)).toBe(VALID_ANON_ID)

    await writeFile(join(dir, '.credentials.yaml'), ':\n  - [\nbad yaml', { mode: 0o600 })
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/parse|malformed|syntax|YAML/i)

    await writeFile(join(dir, '.credentials.yaml'), '"just-a-string"\n', { mode: 0o600 })
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/mapping|object/i)

    await writeFile(join(dir, '.credentials.yaml'), 'version: 1\nrefs: "not-a-map"\n', { mode: 0o600 })
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/refs|mapping|object/i)

    await writeFile(join(dir, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: 12345\n`, { mode: 0o600 })
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/string|missing or empty/i)

    /* Non-desktop-assist preset header is rejected by read-only history policy. */
    const policy = createAssistReadOnlyHistoryPolicy(() => undefined)
    const otherHeader: SessionHeader = {
      version: 4,
      id: SessionId('sess-other'),
      createdAt: 1000,
      isSeeded: false,
      agentPreset: 'standard',
    }
    expect(policy.evaluateHeader(otherHeader)).toEqual({ visible: false, readOnly: true })
  })
})

describe('DesktopAssistRuntime ticket consumption, state transitions, observation, pointing, edits, and attachments', () => {
  it('enforces ticket validation, replay prevention, mode ceilings, guide Next, pause/resume, and deferred teardown confirmation', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'actions.sqlite'))
    cleanups.push(async () => { writer.close() })

    const helper: AssistHelperBridge = {
      async observeApp() {
        return { ok: true, revocationSeq: 3, secureReadsAttempted: 0, windows: makeDefaultWindows() }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'ok' }
      },
      async proposeEdit() {
        return { outcome: 'verified', detail: 'ok' }
      },
    }

    let now = 20_000
    const editPolicy = makePolicy()
    const rt = new DesktopAssistRuntime(editPolicy, helper, writer, undefined, () => now)

    expect(rt.admittedToolNames()).toEqual([])
    expect(rt.getLastObservedRevocationSeq()).toBe(1)
    expect(rt.getTransitionSeq()).toBe(0)
    rt.markModelStepDispatched()

    /* Expired ticket rejected. */
    expect(() => rt.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-exp', issuedAtMs: 0 }),
      'agent-1',
      'sess-exp',
    )).toThrow(/expired/)
    now = 1_500

    /* Mode disabled rejections. */
    const disabledRt = new DesktopAssistRuntime({}, helper, writer, undefined, () => now)
    expect(() => disabledRt.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-g', mode: 'guide', imagePolicy: 'text-only' }),
      'agent-1',
      'sess-g',
    )).toThrow(/guide mode is disabled/)
    expect(() => disabledRt.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-e', mode: 'edit' }),
      'agent-1',
      'sess-e',
    )).toThrow(/edit mode is disabled/)

    /* Unhealthy observer rejected for edit mode. */
    expect(() => rt.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-obs', observerHealthy: false }),
      'agent-1',
      'sess-obs',
    )).toThrow(/healthy Input Monitoring/)

    /* taskTextDigest mismatch rejected. */
    expect(() => rt.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-dig', taskTextDigest: 'bad-digest' }),
      'agent-1',
      'sess-dig',
    )).toThrow(/taskTextDigest mismatch/)

    /* Route mismatch rejected. */
    const baseTicket = makeTicket(editPolicy, { ticketId: 't-route' })
    expect(() => rt.consumeTicketForAgentSetup(
      { ...baseTicket, route: { ...baseTicket.route, routeDigest: 'tampered-digest' } },
      'agent-1',
      'sess-route',
    )).toThrow(/canonical route and digest/)

    /* Masked image policy rejected when imageAssistEnabled is false. */
    const textOnlyPolicy = makePolicy({ imageAssistEnabled: false })
    const textOnlyRt = new DesktopAssistRuntime(textOnlyPolicy, helper, writer, undefined, () => now)
    expect(() => textOnlyRt.consumeTicketForAgentSetup(
      makeTicket(textOnlyPolicy, { ticketId: 't-img', imagePolicy: 'masked' }),
      'agent-1',
      'sess-img',
    )).toThrow(/masked image policy requested/)

    /* Valid Guide ticket -> commit() is idempotent, duplicate ticketId rejected, grantNativeNext works. */
    const { targetStartTimeMs: _omittedStart, ...guideTicket } = makeTicket(editPolicy, {
      ticketId: 't-guide-ok',
      mode: 'guide',
      imagePolicy: 'text-only',
    })
    const prepared = rt.consumeTicketForAgentSetup(guideTicket, 'agent-1', 'sess-guide-ok')
    prepared.commit()
    prepared.commit()
    expect(rt.getState()).toBe('active')
    expect(rt.getTransitionSeq()).toBe(1)
    expect(rt.admittedToolNames()).toEqual(['observe_app', 'point_to_control'])

    expect(() => rt.consumeTicketForAgentSetup(guideTicket, 'agent-1', 'sess-guide-dup'))
      .toThrow(/already been consumed/)

    /* grantNativeNext works in active Guide mode. */
    rt.grantNativeNext()

    /* resumeFromNative rejected while active. */
    expect(() => { rt.resumeFromNative() }).toThrow(/cannot resume from state 'active'/)

    /* Pause + resume without seq and with seq. */
    rt.revokeAndPause(4)
    expect(rt.getLastObservedRevocationSeq()).toBe(4)
    expect(() => { rt.grantNativeNext() }).toThrow(/requires active Guide me task/)
    rt.resumeFromNative()
    expect(rt.getState()).toBe('active')
    rt.revokeAndPause()
    rt.resumeFromNative(5)
    expect(rt.getLastObservedRevocationSeq()).toBe(5)

    /* confirmTeardown on active runtime revokes and confirms; repeated revokeAndTerminate confirms cleanly. */
    rt.confirmTeardown()
    expect(rt.getState()).toBe('terminated')
    rt.revokeAndPause(9) // no-op when terminated
    rt.revokeAndTerminate({ markTeardownConfirmed: true })

    /* Commit after termination throws. */
    const rt2 = new DesktopAssistRuntime(editPolicy, helper, writer, undefined, () => now)
    const prep2 = rt2.consumeTicketForAgentSetup(
      makeTicket(editPolicy, { ticketId: 't-cancel-before-commit', mode: 'guide', imagePolicy: 'text-only' }),
      'agent-2',
      'sess-cancel-before-commit',
    )
    rt2.revokeAndTerminate({ markTeardownConfirmed: false })
    expect(() => { prep2.commit() }).toThrow(/cancelled before Agent publication/)
  })

  it('covers tool caller guards, observe_app error/security/size limits, point_to_control races, and deferred teardown during in-flight calls', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'actions.sqlite'))
    cleanups.push(async () => { writer.close() })

    let obsResponse: Awaited<ReturnType<AssistHelperBridge['observeApp']>> = {
      ok: true,
      revocationSeq: 1,
      secureReadsAttempted: 0,
      windows: makeDefaultWindows(),
    }
    let onObserveHook: (() => void) | undefined
    let onPointHook: (() => void) | undefined

    const helper: AssistHelperBridge = {
      async observeApp() {
        onObserveHook?.()
        return obsResponse
      },
      async pointToControl() {
        onPointHook?.()
        return { ok: true, fallbackToText: false, detail: 'highlighted' }
      },
      async proposeEdit() {
        return { outcome: 'verified', detail: 'ok' }
      },
    }

    const policy = makePolicy({ maxObservationBytes: 2_048 })
    const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rt.consumeTicketForAgentSetup(
      makeTicket(policy, { ticketId: 't-obs-1', mode: 'guide', imagePolicy: 'text-only' }),
      'agent-owner',
      'sess-obs-1',
    ).commit()

    /* Agentless, foreign agent, and guide-mode propose_edit rejections. */
    await expect(rt.executeObserveApp(undefined)).rejects.toThrow(/agentless/)
    await expect(rt.executeObserveApp('')).rejects.toThrow(/agentless/)
    await expect(rt.executeObserveApp('agent-other')).rejects.toThrow(/non-owning Agent/)
    await expect(rt.executeProposeEdit('agent-owner', {
      toolCallId: 'tc-guide',
      controlRef: 'ctrl_x',
      requestedValue: 'v',
    })).rejects.toThrow(/not registered or permitted in Guide me/)

    /* Unknown controlRef returns fallbackToText without calling helper. */
    expect(await rt.executePointToControl('agent-owner', {
      controlRef: 'ctrl_unknown',
      instruction: 'click',
    })).toEqual({ ok: false, fallbackToText: true, detail: 'stale or unknown controlRef' })

    /* Valid observe -> point_to_control happy path, then revoked mid-call + confirmTeardown deferred to finally. */
    const obs1 = requireObserved(await rt.executeObserveApp('agent-owner'))
    const ctrlRef = obs1.windows[0]!.controls[0]!.controlRef
    expect(await rt.executePointToControl('agent-owner', {
      controlRef: ctrlRef,
      instruction: 'look here first',
    })).toEqual({ ok: true, fallbackToText: false, detail: 'highlighted' })

    /* Concurrent nested tool call is rejected while observeApp is in flight. */
    rt.grantNativeNext()
    let releaseSlow!: () => void
    const slowObsPromise = new Promise<void>((r) => { releaseSlow = r })
    const helperConcurrent: AssistHelperBridge = {
      ...helper,
      async observeApp() {
        await slowObsPromise
        return obsResponse
      },
    }
    const rtNested = new DesktopAssistRuntime(policy, helperConcurrent, writer, undefined, () => 1_500)
    rtNested.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-nest', mode: 'guide', imagePolicy: 'text-only' }), 'a1', 's-nest').commit()
    const inFlight = rtNested.executeObserveApp('a1')
    await expect(rtNested.executeObserveApp('a1')).rejects.toThrow(/nested or concurrent/)
    releaseSlow()
    await inFlight

    /* Inactive (paused) state rejects tool calls. */
    rtNested.revokeAndPause(2)
    await expect(rtNested.executeObserveApp('a1')).rejects.toThrow(/no active task grant/)

    onPointHook = () => {
      rt.revokeAndTerminate({ markTeardownConfirmed: false })
      rt.confirmTeardown()
    }
    const pointRes = await rt.executePointToControl('agent-owner', {
      controlRef: ctrlRef,
      instruction: 'look here',
    })
    onPointHook = undefined
    expect(pointRes).toEqual({ ok: false, fallbackToText: true, detail: 'revoked during point_to_control' })

    /* Helper observeApp error (`ok: false`). */
    const rtErr = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtErr.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-err', mode: 'guide', imagePolicy: 'text-only' }), 'a1', 's-err').commit()
    obsResponse = { ok: false, revocationSeq: 1, secureReadsAttempted: 0, windows: [], error: 'ax denied' }
    await expect(rtErr.executeObserveApp('a1')).rejects.toThrow(/helper observation failed: ax denied/)

    /* Helper secureReadsAttempted > 0 -> immediate security termination. */
    const rtSec = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtSec.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-sec', mode: 'guide', imagePolicy: 'text-only' }), 'a1', 's-sec').commit()
    obsResponse = { ok: true, revocationSeq: 1, secureReadsAttempted: 1, windows: makeDefaultWindows() }
    await expect(rtSec.executeObserveApp('a1')).rejects.toThrow(/secure field read attempted/)
    expect(rtSec.getState()).toBe('terminated')

    /* Revoked mid-observeApp + deferred teardownConfirmed + nested concurrent call rejection. */
    const rtRace = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtRace.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-race', mode: 'guide', imagePolicy: 'text-only' }), 'a1', 's-race').commit()
    obsResponse = { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: makeDefaultWindows() }
    onObserveHook = () => {
      rtRace.revokeAndTerminate({ markTeardownConfirmed: true })
    }
    expect(await rtRace.executeObserveApp('a1')).toEqual({ status: 'waiting' })
    onObserveHook = undefined

    /* Trim low-priority unlabeled non-actionable controls to fit a tight maxObservationBytes while preserving actionable ones. */
    const densePolicy = makePolicy({
      editEnabled: true,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      maxObservationBytes: 900,
      uiActionAllowlist: [{
        bundleId: 'com.apple.Notes',
        signingTeam: 'apple',
        minVersion: '1.0',
        maxVersion: '9999.99',
        action: 'press',
        controlRole: 'AXMenuItem',
        expectedEffect: 'in-window-item-created',
        expectedTargetIdentifier: 'Note Body Text View',
        match: { exactStaticLabels: ['File > New Note'] },
      }],
    })
    expect(() => resolveAssistPolicyConfig({
      ...densePolicy,
      uiActionAllowlist: [{
        bundleId: 'com.apple.Notes',
        signingTeam: 'apple',
        minVersion: '1.0',
        maxVersion: '9999.99',
        action: 'press',
        controlRole: 'AXMenuItem',
        expectedEffect: 'in-window-item-created',
        match: { exactStaticLabels: ['File > New Note'] },
      }],
    })).toThrow(/expectedTargetIdentifier/)
    const denseControls = [
      {
        windowIndex: 0,
        role: 'AXTextArea',
        identifier: 'Note Body Text View',
        staticLabel: '',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
      },
      {
        windowIndex: 0,
        role: 'AXMenuItem',
        identifier: 'menubar:File>New Note',
        staticLabel: 'File > New Note',
        enabled: true,
        focused: false,
        editable: false,
        isEmpty: true,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        windowIndex: 0,
        role: 'AXRow',
        identifier: '',
        staticLabel: '',
        enabled: true,
        focused: false,
        editable: false,
        isEmpty: true,
        elementToken: `tok_row_${String(idx)}`,
      })),
      ...Array.from({ length: 6 }, (_, idx) => ({
        windowIndex: 0,
        role: 'AXMenuItem',
        identifier: `menubar:Edit>Item${String(idx)}`,
        staticLabel: `Edit > Unrelated Item ${String(idx)}`,
        enabled: true,
        focused: false,
        editable: false,
        isEmpty: true,
      })),
    ]
    obsResponse = {
      ok: true,
      revocationSeq: 1,
      secureReadsAttempted: 0,
      windows: [{ windowIndex: 0, title: 'Notes', document: 'octopus-app://58265', controls: denseControls }],
    }
    const rtDense = new DesktopAssistRuntime(densePolicy, helper, writer, undefined, () => 1_500)
    rtDense.consumeTicketForAgentSetup(makeTicket(densePolicy, {
      ticketId: 't-dense',
      mode: 'edit',
      targetBundleId: 'com.apple.Notes',
      targetSigningTeam: 'apple',
      targetVersion: '4.13',
      allowedDocuments: ['octopus-app://58265'],
      imagePolicy: 'text-only',
    }), 'a1', 's-dense').commit()
    const denseObs = await rtDense.executeObserveApp('a1')
    expect(denseObs.status).toBe('observed')
    if (denseObs.status === 'observed') {
      expect(Buffer.byteLength(JSON.stringify(denseObs.windows), 'utf8')).toBeLessThanOrEqual(900)
      const roles = denseObs.windows[0]!.controls.map(c => c.role)
      expect(roles).toContain('AXTextArea')
      expect(denseObs.windows[0]!.controls.some(c => c.staticLabel === 'File > New Note' && c.uiActionQualified === true)).toBe(true)
    }

    /* maxObservationBytes exceeded throws when even minimal output cannot fit. */
    const tinyPolicy = makePolicy({ maxObservationBytes: 20 })
    const rtTiny = new DesktopAssistRuntime(tinyPolicy, helper, writer, undefined, () => 1_500)
    rtTiny.consumeTicketForAgentSetup(makeTicket(tinyPolicy, { ticketId: 't-tiny', mode: 'guide', imagePolicy: 'text-only' }), 'a1', 's-tiny').commit()
    await expect(rtTiny.executeObserveApp('a1')).rejects.toThrow(/exceeds maxObservationBytes/)
  })

  it('covers executeProposeEdit allowlist, awaiting-delivery, abort, late prepared/verified commits, refusals, helper throw, and attachMaskedView', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'edits.sqlite'))
    cleanups.push(async () => { writer.close() })

    let windows = makeDefaultWindows()
    let nextEditResult: HelperEditExecutionResult = { outcome: 'verified', detail: 'ok' }
    let editHook: (() => void) | undefined

    const helper: AssistHelperBridge = {
      async observeApp() {
        return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'ok' }
      },
      async proposeEdit() {
        editHook?.()
        return nextEditResult
      },
    }

    const stored = new Map<string, Buffer>()
    const attachments: AssistAttachmentPort = {
      async saveMaskedPng(bytes) {
        const id = `att_${String(stored.size + 1)}`
        stored.set(id, bytes)
        return id
      },
      async deleteAttachment(id) {
        stored.delete(id)
      },
    }

    const policy = makePolicy({ maxCropPixels: 100, maxCropBytes: 32 })
    const rt = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)

    /* attachMaskedView before active task -> rejected. */
    expect(await rt.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2, 3]),
      width: 5,
      height: 5,
      maskedVerified: true,
      expectedGeneration: 0,
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'no active task' })

    rt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-ed-1' }), 'a1', 's-ed-1').commit()

    /* attachMaskedView guards: mask unverified, generation mismatch, pixel/byte cap, revoked before log, log throw. */
    expect(await rt.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2, 3]),
      width: 5,
      height: 5,
      maskedVerified: false,
      expectedGeneration: rt.getGrantGeneration(),
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'mask verification failed' })

    expect(await rt.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2, 3]),
      width: 5,
      height: 5,
      maskedVerified: true,
      expectedGeneration: 999,
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'grant revoked or generation changed' })

    expect(await rt.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.alloc(64),
      width: 20,
      height: 20,
      maskedVerified: true,
      expectedGeneration: rt.getGrantGeneration(),
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'crop exceeds pixel or byte limit' })

    /* No attachment port configured -> attachment store unavailable. */
    const noAttachRt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    noAttachRt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-no-att' }), 'a1', 's-no-att').commit()
    expect(await noAttachRt.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2]),
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: noAttachRt.getGrantGeneration(),
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'attachment store unavailable' })

    /* Revoked between saveMaskedPng and logReference -> orphan cleaned. */
    const rtOrphan = new DesktopAssistRuntime(policy, helper, writer, {
      async saveMaskedPng(bytes) {
        stored.set('att_orphan', bytes)
        rtOrphan.revokeAndPause()
        return 'att_orphan'
      },
      async deleteAttachment(id) {
        stored.delete(id)
      },
    }, () => 1_500)
    rtOrphan.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-orphan' }), 'a1', 's-orphan').commit()
    const orphanRes = await rtOrphan.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2]),
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: rtOrphan.getGrantGeneration(),
      logReference: async () => {},
    })
    expect(orphanRes.stored).toBe(false)
    expect(orphanRes.reason).toMatch(/orphan cleaned/)
    expect(stored.has('att_orphan')).toBe(false)

    /* Unknown controlRef rejected; awaitingModelDeliveryAfterEdit blocks second edit before pre-dispatch guard runs. */
    rt.createPreDispatchGuard(VALID_ANON_ID)
    const obs1 = requireObserved(await rt.executeObserveApp('a1'))
    const ref1 = obs1.windows[0]!.controls[0]!.controlRef
    expect(await rt.executeProposeEdit('a1', { toolCallId: 'tc-bad-ref', controlRef: 'ctrl_bad', requestedValue: 'x' }))
      .toMatchObject({ status: 'rejected', render: 'Edit declined' })

    /* Pre-aborted signal returns not-submitted without touching writer/helper. */
    const preAborted = new AbortController()
    preAborted.abort()
    expect(await rt.executeProposeEdit('a1', {
      toolCallId: 'tc-preabort',
      controlRef: ref1,
      requestedValue: 'x',
      signal: preAborted.signal,
    })).toMatchObject({ status: 'not-submitted', render: 'Edit not submitted' })

    /* Subsequent edit while awaitingModelDeliveryAfterEdit is rejected until model step dispatches. */
    expect(await rt.executeProposeEdit('a1', {
      toolCallId: 'tc-awaiting',
      controlRef: 'ctrl_any',
      requestedValue: 'x',
    })).toMatchObject({ status: 'rejected', render: 'Edit declined' })
    rt.markModelStepDispatched()

    /* Control NOT matching editAllowlist (wrong identifier) -> Edit declined. */
    windows = [{
      windowIndex: 0,
      title: 'Form',
      document: 'form.draft',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: 'other-disallowed-field',
        staticLabel: 'Other',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
      }],
    }]
    const rtAllow = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtAllow.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-allow' }), 'a1', 's-allow').commit()
    const obsAllow = requireObserved(await rtAllow.executeObserveApp('a1'))
    expect(await rtAllow.executeProposeEdit('a1', {
      toolCallId: 'tc-disallow',
      controlRef: obsAllow.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'x',
    })).toMatchObject({ status: 'rejected', render: 'Edit declined' })
    windows = makeDefaultWindows()

    /* Refusal outcomes: refused-quiet-period returns to active; refused-focused pauses; failed finalization leaves unresolved/unknown. */
    const rtRefuse = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtRefuse.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-ref' }), 'a1', 's-ref').commit()
    const obsRef = requireObserved(await rtRefuse.executeObserveApp('a1'))
    nextEditResult = { outcome: 'refused-quiet-period', detail: 'quiet window active' }
    expect(await rtRefuse.executeProposeEdit('a1', {
      toolCallId: 'tc-quiet',
      controlRef: obsRef.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'not-submitted', render: 'Edit not submitted' })
    expect(rtRefuse.getState()).toBe('active')

    /* refused-focused pauses runtime and returns focus-specific prompt. */
    const rtFocused = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtFocused.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-foc' }), 'a1', 's-foc').commit()
    const obsFoc = requireObserved(await rtFocused.executeObserveApp('a1'))
    nextEditResult = { outcome: 'refused-focused', detail: 'focused' }
    expect(await rtFocused.executeProposeEdit('a1', {
      toolCallId: 'tc-foc',
      controlRef: obsFoc.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'not-submitted', render: 'Finish editing this field, then select Resume' })
    expect(rtFocused.getState()).toBe('paused')

    /* Refusal when final SQLite persistFinalPhase fails -> unresolved / unknown. */
    const rtRefFail = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtRefFail.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-reffail' }), 'a1', 's-reffail').commit()
    const obsRefFail = requireObserved(await rtRefFail.executeObserveApp('a1'))
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('disk full') })
    nextEditResult = { outcome: 'refused-value-changed', detail: 'changed' }
    expect(await rtRefFail.executeProposeEdit('a1', {
      toolCallId: 'tc-reffail',
      controlRef: obsRefFail.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'unknown', render: 'Result unknown. Check the field' })
    expect(rtRefFail.getState()).toBe('unresolved')
    vi.restoreAllMocks()

    /* persistPrepared throws after late commit on disk -> finalized as not-submitted; if finalization also fails -> unknown. */
    const rtLatePrep = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtLatePrep.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-lateprep' }), 'a1', 's-lateprep').commit()
    const obsLP = requireObserved(await rtLatePrep.executeObserveApp('a1'))
    const realPersistPrepared = writer.persistPrepared.bind(writer)
    vi.spyOn(writer, 'persistPrepared').mockImplementationOnce((rec) => {
      realPersistPrepared(rec)
      throw new Error('deadline exceeded after commit')
    })
    expect(await rtLatePrep.executeProposeEdit('a1', {
      toolCallId: 'tc-lateprep',
      controlRef: obsLP.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'not-submitted', render: 'Edit not submitted' })

    const rtLatePrepFail = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtLatePrepFail.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-lateprep2' }), 'a1', 's-lateprep2').commit()
    const obsLP2 = requireObserved(await rtLatePrepFail.executeObserveApp('a1'))
    vi.spyOn(writer, 'persistPrepared').mockImplementationOnce((rec) => {
      realPersistPrepared(rec)
      throw new Error('deadline exceeded after commit')
    })
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('sqlite busy') })
    expect(await rtLatePrepFail.executeProposeEdit('a1', {
      toolCallId: 'tc-lateprep2',
      controlRef: obsLP2.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'unknown', render: 'Result unknown. Check the field' })
    vi.restoreAllMocks()

    /* persistFinalPhase throws on verified AFTER late commit on disk -> recovers verified! */
    const rtLateVer = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtLateVer.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-latever' }), 'a1', 's-latever').commit()
    const obsLV = requireObserved(await rtLateVer.executeObserveApp('a1'))
    nextEditResult = { outcome: 'verified', detail: 'ok' }
    const realPersistFinal = writer.persistFinalPhase.bind(writer)
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce((id, phase, ev, ts) => {
      realPersistFinal(id, phase, ev, ts)
      throw new Error('deadline exceeded after verified commit')
    })
    expect(await rtLateVer.executeProposeEdit('a1', {
      toolCallId: 'tc-latever',
      controlRef: obsLV.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'verified', render: 'Edit verified', value: { verifiedCount: 1 } })
    vi.restoreAllMocks()

    /* persistFinalPhase throws on verified WITHOUT commit -> falls back to unknown + unresolved. */
    const rtVerFail = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtVerFail.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-verfail' }), 'a1', 's-verfail').commit()
    const obsVF = requireObserved(await rtVerFail.executeObserveApp('a1'))
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('write failed') })
    expect(await rtVerFail.executeProposeEdit('a1', {
      toolCallId: 'tc-verfail',
      controlRef: obsVF.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'unknown', render: 'Result unknown. Check the field' })
    expect(rtVerFail.getState()).toBe('unresolved')
    vi.restoreAllMocks()

    /* Helper proposeEdit throws after preparedCommitted + deferred teardownConfirmed in finally. */
    const rtThrow = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)
    rtThrow.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-throw' }), 'a1', 's-throw').commit()
    const obsTh = requireObserved(await rtThrow.executeObserveApp('a1'))
    editHook = () => {
      rtThrow.revokeAndTerminate({ markTeardownConfirmed: true })
      throw new Error('socket closed mid-edit')
    }
    expect(await rtThrow.executeProposeEdit('a1', {
      toolCallId: 'tc-throw',
      controlRef: obsTh.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'v',
    })).toMatchObject({ status: 'unknown', render: 'Result unknown. Check the field' })
    editHook = undefined
  })

  it('exercises every createPreDispatchGuard rejection branch', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'guard.sqlite'))
    cleanups.push(async () => { writer.close() })

    const helper: AssistHelperBridge = {
      async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: makeDefaultWindows() } },
      async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
      async proposeEdit() { return { outcome: 'verified', detail: 'ok' } },
    }
    const policy = makePolicy()
    const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-guard' }), 'a1', 'sess-1').commit()

    const allowedImg = Buffer.from('pngbytes').toString('base64')
    const guard = rt.createPreDispatchGuard(VALID_ANON_ID, {
      expectedApiKey: 'managed-key',
      expectedSystemPrompt: 'SYS',
      expectedTaskText: 'Fill department field',
      allowedImageBase64s: new Set([allowedImg]),
    })

    const basePayload = {
      model: ASSIST_APPROVED_MODEL_ID,
      system: 'SYS',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Fill department field\n\nObservation:\n[]' },
          { type: 'image', source: { type: 'base64', data: allowedImg } },
          { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: allowedImg } }] },
        ],
      }],
      tools: [
        {
          name: 'observe_app',
          description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
          input_schema: { type: 'object', properties: {}, additionalProperties: false },
        },
        {
          name: 'point_to_control',
          description: 'Point to a control by opaque controlRef to guide the user.',
          input_schema: {
            type: 'object',
            properties: {
              controlRef: { type: 'string' },
              instruction: { type: 'string' },
            },
            required: ['controlRef', 'instruction'],
            additionalProperties: false,
          },
        },
        {
          name: 'propose_edit',
          description: 'Submit one serialized background edit to an allowlisted non-focused text field by opaque controlRef.',
          input_schema: {
            type: 'object',
            properties: {
              controlRef: { type: 'string' },
              requestedValue: { type: 'string' },
            },
            required: ['controlRef', 'requestedValue'],
            additionalProperties: false,
          },
        },
      ],
    }
    const baseReq = {
      provider: ASSIST_APPROVED_PROVIDER_ID,
      model: ASSIST_APPROVED_MODEL_ID,
      url: ENDPOINT_URL,
      method: 'POST' as const,
      attempt: 1,
      sessionId: 'sess-1',
      headers: makeValidHeaders('sess-1'),
      payload: JSON.stringify(basePayload),
    }

    /* Valid request passes cleanly. */
    expect(() => { guard(baseReq) }).not.toThrow()

    /* Wrong provider/model, URL, sessionId, blank anonymousUserId. */
    expect(() => { guard({ ...baseReq, provider: 'other' }) }).toThrow(/unapproved provider\/model/)
    expect(() => { guard({ ...baseReq, url: 'http://127.0.0.1:43210/other/v1/messages' }) }).toThrow(/mismatched endpoint/)
    expect(() => { guard({ ...baseReq, sessionId: 'sess-other' }) }).toThrow(/missing or foreign session ID/)

    const blankAnonGuard = rt.createPreDispatchGuard('   ')
    expect(() => { blankAnonGuard(baseReq) }).toThrow(/missing or invalid existing anonymous user ID/)

    /* Forbidden header, unallowlisted header, missing required header, mismatched API key. */
    expect(() => { guard({ ...baseReq, headers: { ...baseReq.headers, 'anthropic-beta': 'files' } }) }).toThrow(/forbidden header/)
    expect(() => { guard({ ...baseReq, headers: { ...baseReq.headers, 'x-custom': '1' } }) }).toThrow(/unallowlisted header/)
    expect(() => {
      guard({ ...baseReq, headers: { ...baseReq.headers, accept: 'application/json' } })
    }).toThrow(/missing or mismatched required HTTP headers/)
    expect(() => { guard({ ...baseReq, headers: { ...baseReq.headers, 'x-api-key': 'wrong-key' } }) }).toThrow(/mismatched API key/)

    /* Invalid JSON, unallowlisted body key, payload model mismatch, unauthorized system prompt. */
    expect(() => { guard({ ...baseReq, payload: '{bad-json' }) }).toThrow(/invalid serialized JSON/)
    expect(() => { guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, dsh_session_log: true }) }) })
      .toThrow(/unapproved request extension field/)
    expect(() => { guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, model: 'other' }) }) })
      .toThrow(/payload model mismatch/)
    expect(() => { guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, system: 'EVIL' }) }) })
      .toThrow(/unauthorized system prompt/)

    /* Tool schema violations: unapproved tool, missing tool, duplicate tool, missing input_schema, extra tool field, file_id. */
    expect(() => {
      guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, tools: [basePayload.tools[0]!] }) })
    }).toThrow(/inventory|missing|tool/i)
    expect(() => {
      guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, tools: [...basePayload.tools, basePayload.tools[0]!] }) })
    }).toThrow(/duplicate|inventory|tool/i)
    expect(() => {
      guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, tools: [{ name: 'bash', description: '', input_schema: {} }] }) })
    }).toThrow(/unapproved tool/)
    expect(() => {
      guard({ ...baseReq, payload: JSON.stringify({ ...basePayload, tools: [{ name: 'observe_app', description: 'x' }] }) })
    }).toThrow(/invalid tool input_schema/)
    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          tools: [{ ...basePayload.tools[0]!, extra_flag: true }],
        }),
      })
    }).toThrow(/extra tool field/)
    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Fill department field' },
              { type: 'image', source: { type: 'file', file_id: 'f1' } },
            ],
          }],
        }),
      })
    }).toThrow(/file_id/)

    /* Image validation: non-base64 source, unlogged bytes, text-only image refusal. */
    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Fill department field' },
              { type: 'image', source: { type: 'url', url: 'https://x' } },
            ],
          }],
        }),
      })
    }).toThrow(/non-base64 image source/)

    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Fill department field' },
              { type: 'image', source: { type: 'base64', data: 'UNAUTHORIZED' } },
            ],
          }],
        }),
      })
    }).toThrow(/unlogged or unauthorized image bytes/)

    /* Trailing malformed observation payload & missing task text. */
    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Fill department field\n\nObservation:\n{}' }] }],
        }),
      })
    }).toThrow(/altered or trailing text/)

    expect(() => {
      guard({
        ...baseReq,
        payload: JSON.stringify({
          ...basePayload,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'completely unrelated task' }] }],
        }),
      })
    }).toThrow(/missing authorized task text/)

    /* Text-only task refuses any image block and refuses attachMaskedView. */
    const rtText = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtText.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-text', imagePolicy: 'text-only' }), 'a1', 'sess-text').commit()
    expect(await rtText.attachMaskedView({
      observationId: 'obs1',
      pngBytes: Buffer.from([1, 2]),
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: rtText.getGrantGeneration(),
      logReference: async () => {},
    })).toEqual({ stored: false, reason: 'text-only mode' })
    const textGuard = rtText.createPreDispatchGuard(VALID_ANON_ID, {
      expectedTaskText: 'Fill department field',
      expectedInitialUserText: 'Fill department field\n\nObservation:\n[]',
    })
    /* Exact initial user text match passes; altered initial text is blocked; non-object entries safely skipped. */
    expect(() => {
      textGuard({
        ...baseReq,
        sessionId: 'sess-text',
        headers: makeValidHeaders('sess-text'),
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: basePayload.tools,
          messages: [
            null,
            { role: 'user', content: [null, { type: 'text', text: 'Fill department field\n\nObservation:\n[]' }] },
          ],
        }),
      })
    }).not.toThrow()
    expect(() => {
      textGuard({
        ...baseReq,
        sessionId: 'sess-text',
        headers: makeValidHeaders('sess-text'),
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: basePayload.tools,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'TAMPERED' }] }],
        }),
      })
    }).toThrow(/altered initial observation\/task payload/)
    expect(() => {
      textGuard({
        ...baseReq,
        sessionId: 'sess-text',
        headers: makeValidHeaders('sess-text'),
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: basePayload.tools,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Fill department field\n\nObservation:\n[]' },
              { type: 'image', source: { type: 'base64', data: allowedImg } },
            ],
          }],
        }),
      })
    }).toThrow(/while task is text-only/)

    /* Grant generation change invalidates previously created guard. */
    rt.revokeAndPause(2)
    rt.resumeFromNative(2)
    expect(() => { guard(baseReq) }).toThrow(/grant generation changed/)
  })
})

import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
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
import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  readAssistActionsSnapshotSync,
  reconcileAssistActionOutcome,
  type AssistTaskRecord,
} from '../src/assist-actions-store.ts'
import {
  canonicalizeDocumentScopeIdentity,
  createAssistReadOnlyHistoryPolicy,
  DesktopAssistRuntime,
  loadAssistManagedCredential,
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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-service-events-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function requireObserved(
  obs: Awaited<ReturnType<DesktopAssistRuntime['executeObserveApp']>>,
): Extract<Awaited<ReturnType<DesktopAssistRuntime['executeObserveApp']>>, { readonly status: 'observed' }> {
  expect(obs.status).toBe('observed')
  if (obs.status !== 'observed') throw new Error(`expected observed, got ${obs.status}`)
  return obs
}

const VALID_ANON_ID = '12345678-1234-4123-8123-123456789abc'
const ENDPOINT_URL = 'http://127.0.0.1:43210/anthropic/v1/messages'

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
    ticketId: 'ticket-ev-1',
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

function makeEditTools(omitAdditionalProperties = false): Array<Record<string, unknown>> {
  const maybeAddProps = omitAdditionalProperties ? {} : { additionalProperties: false }
  return [
    {
      name: 'observe_app',
      description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
      input_schema: { type: 'object', properties: {}, ...maybeAddProps },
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
        ...maybeAddProps,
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
        ...maybeAddProps,
      },
    },
  ]
}

describe('assist-service document scope canonicalization, managed credentials, and cold history policy', () => {
  it('canonicalizes valid local file URLs and POSIX paths while rejecting traversal, controls, remote hosts, and ambiguous names', async () => {
    const dir = await makeTempDir()
    const realDir = await realpath(dir)
    const targetFile = join(dir, 'draft.txt')
    await writeFile(targetFile, 'hello')
    const linkFile = join(dir, 'alias.txt')
    await symlink(targetFile, linkFile)

    const expectedHref = pathToFileURL(join(realDir, 'draft.txt')).href
    expect(canonicalizeDocumentScopeIdentity(targetFile)).toBe(expectedHref)
    expect(canonicalizeDocumentScopeIdentity(linkFile)).toBe(expectedHref)
    expect(canonicalizeDocumentScopeIdentity(pathToFileURL(targetFile).href)).toBe(expectedHref)
    expect(canonicalizeDocumentScopeIdentity(`file://localhost${targetFile}`)).toBe(expectedHref)
    expect(canonicalizeDocumentScopeIdentity('/')).toBe('file:///')

    /* Non-existent paths under /tmp and /var normalize to /private on macOS; other missing paths keep lexical normalization. */
    const missingTmp = canonicalizeDocumentScopeIdentity('/tmp/octopus-missing-doc-ev/form.txt')
    expect(missingTmp).toBe('file:///private/tmp/octopus-missing-doc-ev/form.txt')
    const missingVar = canonicalizeDocumentScopeIdentity('/var/octopus-missing-doc-ev/form.txt')
    expect(missingVar).toBe('file:///private/var/octopus-missing-doc-ev/form.txt')
    const missingOther = canonicalizeDocumentScopeIdentity('/nonexistent-octopus-ev//dir/doc.txt')
    expect(missingOther).toBe('file:///nonexistent-octopus-ev/dir/doc.txt')

    /* Trailing whitespace in raw POSIX path stays distinct from trimmed filename. */
    const withTrailing = canonicalizeDocumentScopeIdentity('/nonexistent-octopus-ev/doc ')
    const withoutTrailing = canonicalizeDocumentScopeIdentity('/nonexistent-octopus-ev/doc')
    expect(withTrailing).toBeDefined()
    expect(withTrailing).not.toBe(withoutTrailing)

    /* Rejections: empty, NUL, bare basename, non-file scheme, traversal, control chars, query/fragment, remote host, malformed URL. */
    const rejected = [
      '',
      '/tmp/a\0b',
      'form.draft',
      'https://example.com/form.draft',
      '/tmp/./a',
      '/tmp/a/../b',
      'file:///tmp/a ',
      ' file:///tmp/a',
      'file:///tmp/a\tb',
      'file:///tmp/a\x7fb',
      'file:///tmp/a\\b',
      'file:///tmp/a?k=1',
      'file:///tmp/a#frag',
      'file://localhost',
      'file:///tmp/%2e%2e/secret',
      'file:///tmp/a%2fb',
      'file:///tmp/a%5cb',
      'file:///tmp/a%00b',
      'file:///tmp/a%09b',
      'file:///tmp/a%0ab',
      'file:///tmp/a%0db',
      'file:///tmp/a/../b',
      'file://remote.example/tmp/a',
      'file://user:pass@localhost/tmp/a',
    ]
    for (const candidate of rejected) {
      expect(canonicalizeDocumentScopeIdentity(candidate), `expected reject for ${JSON.stringify(candidate)}`).toBeUndefined()
    }
  })

  it('loads managed file-only credentials and rejects missing or whitespace-only entries', async () => {
    const dir = await makeTempDir()

    /* Missing file -> fails closed. */
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF))
      .rejects.toThrow(/missing or empty/)

    /* Whitespace-only managed value -> fails closed. */
    await writeFile(
      join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: "   "\n`,
      { mode: 0o600 },
    )
    await expect(loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF))
      .rejects.toThrow(/missing or empty/)

    /* Valid file entry -> trims value and returns empty launch environment snapshot. */
    await writeFile(
      join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: "  sk-test-managed-123  "\n`,
      { mode: 0o600 },
    )
    const loaded = await loadAssistManagedCredential(dir, ASSIST_APPROVED_CREDENTIAL_REF)
    expect(loaded.apiKey).toBe('sk-test-managed-123')
    expect(loaded.source).toBe('file')
    expect(loaded.launchEnvSnapshot.getFrom(ASSIST_APPROVED_CREDENTIAL_REF, ['process'])).toBeUndefined()
  })

  it('enforces every cold read-only history header and task-row admission invariant', () => {
    const tasks = new Map<string, AssistTaskRecord>()
    const policy = createAssistReadOnlyHistoryPolicy(id => tasks.get(id))

    const baseHeader: SessionHeader = {
      version: 4,
      id: SessionId('sess-ro-1'),
      createdAt: 1_000,
      isSeeded: false,
      agentPreset: 'desktop-assist',
    }

    /* Missing task row -> hidden. */
    expect(policy.evaluateHeader(baseHeader)).toEqual({ visible: false, readOnly: true })

    /* Unconfirmed teardown -> hidden. */
    tasks.set('sess-ro-1', {
      sessionId: 'sess-ro-1',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'guide',
      teardownConfirmed: false,
      schemaRevision: 4,
    })
    expect(policy.evaluateHeader(baseHeader)).toEqual({ visible: false, readOnly: true })

    /* Mismatched task.sessionId -> hidden. */
    tasks.set('sess-ro-1', {
      sessionId: 'sess-other',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'guide',
      teardownConfirmed: true,
      schemaRevision: 4,
    })
    expect(policy.evaluateHeader(baseHeader)).toEqual({ visible: false, readOnly: true })

    /* Confirmed matching task row -> visible read-only with appDisplayName title. */
    tasks.set('sess-ro-1', {
      sessionId: 'sess-ro-1',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'guide',
      teardownConfirmed: true,
      schemaRevision: 4,
    })
    expect(policy.evaluateHeader(baseHeader)).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training App',
    })

    /* Inconsistent reserved headers (cwd, seeded, parentSession, origin) are always hidden. */
    expect(policy.evaluateHeader({ ...baseHeader, cwd: '/tmp' })).toEqual({ visible: false, readOnly: true })
    expect(policy.evaluateHeader({ ...baseHeader, isSeeded: true })).toEqual({ visible: false, readOnly: true })
    expect(policy.evaluateHeader({ ...baseHeader, parentSession: SessionId('parent-1') })).toEqual({ visible: false, readOnly: true })
    expect(policy.evaluateHeader({
      ...baseHeader,
      origin: 'subagent',
    })).toEqual({ visible: false, readOnly: true })
  })
})

describe('DesktopAssistRuntime observation scoping, authority changes, and fault regressions', () => {
  it('filters observations by allowedDocuments, enforces node caps, rejects duplicate permits, and keeps helperRevocationSeq monotonic', async () => {
    const dir = await makeTempDir()
    const allowedDoc = join(dir, 'allowed.txt')
    const deniedDoc = join(dir, 'denied.txt')
    await writeFile(allowedDoc, 'a')
    await writeFile(deniedDoc, 'b')
    const writer = await AssistActionsWriter.open(join(dir, 'obs.sqlite'))
    cleanups.push(async () => { writer.close() })

    let helperSeq = 6
    let nextWindows: HelperWindowRecord[] = [
      {
        windowIndex: 0,
        title: 'Allowed Form',
        document: allowedDoc,
        controls: [
          {
            windowIndex: 0,
            role: 'AXTextField',
            identifier: 'dept-field',
            staticLabel: 'Department',
            enabled: true,
            focused: false,
            editable: true,
            isEmpty: true,
            elementToken: 'tok-1',
            editRevision: 'rev-1',
          },
          {
            windowIndex: 0,
            role: 'AXTextField',
            identifier: 'extra-field',
            staticLabel: 'Extra',
            enabled: true,
            focused: false,
            editable: true,
            isEmpty: true,
          },
        ],
      },
      {
        windowIndex: 1,
        title: 'Denied Form',
        document: deniedDoc,
        controls: [],
      },
      {
        windowIndex: 2,
        title: 'Untitled',
        document: 'ambiguous-basename',
        controls: [],
      },
    ]

    const helper: AssistHelperBridge = {
      async observeApp() {
        return { ok: true, revocationSeq: helperSeq, secureReadsAttempted: 0, windows: nextWindows }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'ok' }
      },
      async proposeEdit() {
        return { outcome: 'verified', detail: 'ok' }
      },
    }

    /* Use default nowMs argument (exercises default parameter). */
    const policy = makePolicy({ maxObservationNodes: 1 })
    const rt = new DesktopAssistRuntime(policy, helper, writer)
    const now = Date.now()
    rt.consumeTicketForAgentSetup(
      makeTicket(policy, {
        ticketId: 't-scope-1',
        issuedAtMs: now,
        allowedDocuments: [allowedDoc, 'not-a-valid-doc'],
      }),
      'agent-1',
      'sess-scope-1',
    ).commit()

    const sig1 = rt.getRevocationSignal()
    expect(sig1.aborted).toBe(false)

    /* First observation admits only allowedDoc and caps controls to maxObservationNodes=1. */
    const obs1 = requireObserved(await rt.executeObserveApp('agent-1'))
    expect(obs1.windows).toHaveLength(1)
    expect(obs1.windows[0]!.controls).toHaveLength(1)
    expect(obs1.windows[0]!.controls[0]!.staticLabel).toBe('Department')
    expect(rt.getLastObservedRevocationSeq()).toBe(6)

    /* Duplicate observation without fresh permit returns waiting without re-reading. */
    expect(await rt.executeObserveApp('agent-1')).toEqual({ status: 'waiting' })

    /* Pause at seq=6: duplicate revokeAndPause(6) coalesces; newer seq=7 advances while already aborted; stale Resume(6) rejected. */
    const genBeforePause = rt.getGrantGeneration()
    rt.revokeAndPause(6)
    expect(sig1.aborted).toBe(true)
    const genAfterFirstPause = rt.getGrantGeneration()
    expect(genAfterFirstPause).toBe(genBeforePause + 1)
    rt.revokeAndPause(6)
    expect(rt.getGrantGeneration()).toBe(genAfterFirstPause)
    rt.revokeAndPause(7)
    expect(rt.getGrantGeneration()).toBe(genAfterFirstPause + 1)
    expect(() => { rt.resumeFromNative(6) }).toThrow(/rejected stale native Resume/)

    /* Resume with monotonic seq=7: regressive helper seq=2 MUST be rejected without binding stale controls! */
    rt.resumeFromNative(7)
    expect(rt.getRevocationSignal().aborted).toBe(false)
    helperSeq = 2
    nextWindows = [nextWindows[0]!]
    await expect(rt.executeObserveApp('agent-1')).rejects.toThrow(/regressive revocationSeq/)
    expect(rt.getLastObservedRevocationSeq()).toBe(7)
    /* Rejected stale observation did NOT reuse old control bindings or grant a new permit. */
    expect(await rt.executePointToControl('agent-1', {
      controlRef: obs1.windows[0]!.controls[0]!.controlRef,
      instruction: 'should not reuse stale ref',
    })).toEqual({ ok: false, fallbackToText: true, detail: 'stale or unknown controlRef' })
    expect(await rt.executeObserveApp('agent-1')).toEqual({ status: 'waiting' })

    /* Positive control: fresh pause + monotonic Resume seq=8 + observation seq=8 with typed sparse control slot succeeds cleanly. */
    rt.revokeAndPause(8)
    rt.resumeFromNative(8)
    helperSeq = 8
    const sparseControls: HelperWindowRecord['controls'][number][] = []
    sparseControls[1] = nextWindows[0]!.controls[0]!
    nextWindows = [{ ...nextWindows[0]!, controls: sparseControls }]
    const obs2 = requireObserved(await rt.executeObserveApp('agent-1'))
    expect(obs2.windows).toHaveLength(1)
    expect(obs2.windows[0]!.controls).toHaveLength(1)
    expect(rt.getLastObservedRevocationSeq()).toBe(8)

    /* RevokeAndPause then revokeAndTerminate (already aborted signal + default markTeardownConfirmed=true). */
    rt.revokeAndPause(9)
    rt.revokeAndTerminate()
    expect(rt.getState()).toBe('terminated')
  })

  it('handles Defect S2 regressions: enforces secureReadsAttempted even when ok=false, returns waiting on revoked_during_observation, and throws unknown on active ok=false without error', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'obs-defects.sqlite'))
    cleanups.push(async () => { writer.close() })

    const policy = makePolicy()
    let onObserve: (() => void) | undefined
    let resp: Awaited<ReturnType<AssistHelperBridge['observeApp']>> = {
      ok: false,
      revocationSeq: 2,
      secureReadsAttempted: 1,
      windows: [],
      error: 'blocked_after_secure_read',
    }
    const helper: AssistHelperBridge = {
      async observeApp() {
        onObserve?.()
        return resp
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'ok' }
      },
      async proposeEdit() {
        return { outcome: 'verified', detail: 'ok' }
      },
    }

    /* 1. ok=false WITH secureReadsAttempted > 0 must still terminate and throw security invariant violation. */
    const rtSec = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtSec.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-s2-sec' }), 'a1', 's-s2-sec').commit()
    await expect(rtSec.executeObserveApp('a1')).rejects.toThrow(/secure field read attempted/)
    expect(rtSec.getState()).toBe('terminated')

    /* 2. Native-style revoked_during_observation after takeover/pause returns waiting instead of throwing,
       and stale aborted windows returned during pause are discarded without granting bindings or authority. */
    const rtRev = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtRev.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-s2-rev' }), 'a1', 's-s2-rev').commit()
    resp = {
      ok: false,
      revocationSeq: 3,
      secureReadsAttempted: 0,
      windows: [],
      error: 'revoked_during_observation',
    }
    onObserve = () => { rtRev.revokeAndPause(3) }
    expect(await rtRev.executeObserveApp('a1')).toEqual({ status: 'waiting' })
    expect(rtRev.getState()).toBe('paused')
    onObserve = undefined

    /* Late positive observation payload arriving after pause is discarded and never reusable after Resume. */
    rtRev.resumeFromNative(4)
    resp = {
      ok: true,
      revocationSeq: 4,
      secureReadsAttempted: 0,
      windows: [{
        windowIndex: 0,
        title: 'Stale Form',
        document: 'file:///tmp/stale-obs.txt',
        controls: [{
          windowIndex: 0,
          role: 'AXTextField',
          identifier: 'dept-field',
          staticLabel: 'Department',
          enabled: true,
          focused: false,
          editable: true,
          isEmpty: true,
        }],
      }],
    }
    onObserve = () => { rtRev.revokeAndPause(5) }
    expect(await rtRev.executeObserveApp('a1')).toEqual({ status: 'waiting' })
    expect(rtRev.getState()).toBe('paused')
    onObserve = undefined
    /* Resuming does not inherit any discarded bindings; a fresh observation is required. */
    rtRev.resumeFromNative(5)
    expect(await rtRev.executeProposeEdit('a1', {
      toolCallId: 'tc-no-stale-reuse',
      controlRef: 'ctrl_stale',
      requestedValue: 'nope',
    })).toMatchObject({ status: 'rejected', render: 'Edit declined' })

    /* 3. Active ok=false with omitted error field still throws with fallback 'unknown'. */
    const rtUnknownErr = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtUnknownErr.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-s2-unk' }), 'a1', 's-s2-unk').commit()
    resp = {
      ok: false,
      revocationSeq: 1,
      secureReadsAttempted: 0,
      windows: [],
    }
    await expect(rtUnknownErr.executeObserveApp('a1')).rejects.toThrow(/helper observation failed: unknown/)

    /* 4. Pre-commit revokeAndTerminate and confirmTeardown do not throw when no task is bound. */
    const rtUnbound = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtUnbound.revokeAndTerminate({ markTeardownConfirmed: true })
    rtUnbound.revokeAndTerminate({ markTeardownConfirmed: false })
    rtUnbound.confirmTeardown()
    expect(rtUnbound.getState()).toBe('terminated')
  })

  it('synchronously revokes, aborts, and invalidates dispatch guard and bindings when native revoked_during_observation or revoked_or_paused arrives before control callback', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'obs-order.sqlite'))
    cleanups.push(async () => { writer.close() })
    const policy = makePolicy()

    for (const nativeErr of ['revoked_during_observation', 'revoked_or_paused'] as const) {
      let obsFn: AssistHelperBridge['observeApp'] = async () => ({
        ok: true,
        revocationSeq: 3,
        secureReadsAttempted: 0,
        windows: [{
          windowIndex: 1,
          title: 'Fixture',
          document: 'file:///tmp/order-fixture.txt',
          controls: [{
            windowIndex: 1,
            role: 'AXTextField',
            identifier: 'dept-field',
            staticLabel: 'Department',
            enabled: true,
            focused: false,
            editable: true,
            isEmpty: true,
            elementToken: 'elem-ord',
            editRevision: 'rev-1',
          }],
        }],
      })
      const helper: AssistHelperBridge = {
        observeApp: pid => obsFn(pid),
        async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
        async proposeEdit() { return { outcome: 'verified', detail: 'ok' } },
      }

      const sid = `sess-ord-${nativeErr}`
      const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
      rt.consumeTicketForAgentSetup(
        makeTicket(policy, { ticketId: `t-${nativeErr}` }),
        sid,
        sid,
      ).commit()

      const initial = requireObserved(await rt.executeObserveApp(sid))
      const userText = `Fill department field\n\nObservation:\n${JSON.stringify(initial.windows)}`
      const guard = rt.createPreDispatchGuard(VALID_ANON_ID, {
        expectedApiKey: 'managed-key',
        expectedSystemPrompt: 'fixture',
        expectedTaskText: 'Fill department field',
        authorizedUserTexts: new Set([userText]),
      })
      const req = {
        provider: ASSIST_APPROVED_PROVIDER_ID,
        model: ASSIST_APPROVED_MODEL_ID,
        url: ENDPOINT_URL,
        method: 'POST' as const,
        attempt: 1,
        sessionId: sid,
        headers: makeValidHeaders(sid),
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          system: 'fixture',
          tools: makeEditTools(),
          messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
        }),
      }
      expect(() => { guard(req) }).not.toThrow()

      /* One verified edit issues a fresh observation permit under the same active generation. */
      const edit1 = await rt.executeProposeEdit(sid, {
        toolCallId: 'tc-ord-1',
        controlRef: initial.windows[0]!.controls[0]!.controlRef,
        requestedValue: 'Fixture',
      })
      expect(edit1.status).toBe('verified')

      const originalSignal = rt.getRevocationSignal()
      const genBeforeReply = rt.getGrantGeneration()

      /* Reply-first ordering: native revocation reply arrives BEFORE any control callback. */
      obsFn = async () => ({
        ok: false,
        revocationSeq: 4,
        secureReadsAttempted: 0,
        windows: [],
        error: nativeErr,
      })
      expect(await rt.executeObserveApp(sid)).toEqual({ status: 'waiting' })
      expect(rt.getState()).toBe('paused')
      expect(originalSignal.aborted).toBe(true)
      expect(rt.getLastObservedRevocationSeq()).toBe(4)
      expect(rt.getGrantGeneration()).toBe(genBeforeReply + 1)

      /* Old guard is IMMEDIATELY rejected BEFORE any control callback arrives. */
      expect(() => { guard(req) }).toThrow(/blocked dispatch/)
      /* Stale resume (seq=3 < 4) is rejected; actual user Resume is still required. */
      expect(() => { rt.resumeFromNative(3) }).toThrow(/rejected stale native Resume/)
      await expect(rt.executeObserveApp(sid)).rejects.toThrow(/no active task grant \(state=paused\)/)

      /* Delayed duplicate control callback for seq=4 coalesces without disturbing generation/state. */
      const genAfterReply = rt.getGrantGeneration()
      rt.revokeAndPause(4)
      expect(rt.getGrantGeneration()).toBe(genAfterReply)
      expect(rt.getState()).toBe('paused')

      /* Valid user Resume restores active state; delayed stale callback seq=4 MUST NOT revoke resumed generation! */
      rt.resumeFromNative(4)
      const resumedSignal = rt.getRevocationSignal()
      const resumedGen = rt.getGrantGeneration()
      rt.revokeAndPause(4)
      expect(rt.getState()).toBe('active')
      expect(resumedSignal.aborted).toBe(false)
      expect(rt.getGrantGeneration()).toBe(resumedGen)

      /* Same-seq live revoked_or_paused reply in the resumed generation STILL pauses synchronously! */
      const resumedGuard = rt.createPreDispatchGuard(VALID_ANON_ID, {
        expectedApiKey: 'managed-key',
        expectedSystemPrompt: 'fixture',
        expectedTaskText: 'Fill department field',
        authorizedUserTexts: new Set([userText]),
      })
      expect(() => { resumedGuard(req) }).not.toThrow()
      obsFn = async () => ({
        ok: false,
        revocationSeq: 4,
        secureReadsAttempted: 0,
        windows: [],
        error: 'revoked_or_paused',
      })
      expect(await rt.executeObserveApp(sid)).toEqual({ status: 'waiting' })
      expect(rt.getState()).toBe('paused')
      expect(resumedSignal.aborted).toBe(true)
      expect(() => { resumedGuard(req) }).toThrow(/blocked dispatch/)

      /* Regressive seq on a native revocation reply in a fresh resumed generation (seq=5 -> reply seq=3) is rejected. */
      rt.resumeFromNative(5)
      obsFn = async () => ({
        ok: false,
        revocationSeq: 3,
        secureReadsAttempted: 0,
        windows: [],
        error: nativeErr,
      })
      await expect(rt.executeObserveApp(sid)).rejects.toThrow(/regressive revocationSeq/)
      expect(rt.getLastObservedRevocationSeq()).toBe(5)

      /* Stale reply from an earlier generation arriving after pause+resume does NOT revoke the newer resumed generation. */
      rt.revokeAndPause(6)
      rt.resumeFromNative(6)
      let newerSignal!: AbortSignal
      obsFn = async () => {
        rt.revokeAndPause(7)
        rt.resumeFromNative(7)
        newerSignal = rt.getRevocationSignal()
        return {
          ok: false,
          revocationSeq: 6,
          secureReadsAttempted: 0,
          windows: [],
          error: nativeErr,
        }
      }
      expect(await rt.executeObserveApp(sid)).toEqual({ status: 'waiting' })
      expect(rt.getState()).toBe('active')
      expect(newerSignal.aborted).toBe(false)
      expect(rt.getLastObservedRevocationSeq()).toBe(7)
    }
  })

  it('honors a genuine same-sequence takeover with observedPaused=true after Resume while coalescing paused duplicates and ignoring lower or non-paused delayed callbacks', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'same-seq-pause.sqlite'))
    cleanups.push(async () => { writer.close() })
    const policy = makePolicy()

    let helperSeq = 1
    let observeCalls = 0
    const helper: AssistHelperBridge = {
      async observeApp() {
        observeCalls += 1
        return {
          ok: true,
          revocationSeq: helperSeq,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 1,
            title: 'Fixture',
            document: 'file:///tmp/same-seq-fixture.txt',
            controls: [{
              windowIndex: 1,
              role: 'AXTextField',
              identifier: 'dept-field',
              staticLabel: 'Department',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: true,
              elementToken: 'elem-ss',
              editRevision: 'rev-1',
            }],
          }],
        }
      },
      async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
      async proposeEdit() { return { outcome: 'verified', detail: 'ok' } },
    }

    const sid = 'sess-same-seq-1'
    const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-same-seq-1' }), sid, sid).commit()

    /* Initial observation at seq=1 succeeds and establishes baseline. */
    const obs1 = requireObserved(await rt.executeObserveApp(sid))
    expect(observeCalls).toBe(1)
    const userText = `Fill department field\n\nObservation:\n${JSON.stringify(obs1.windows)}`
    const makeReq = () => ({
      provider: ASSIST_APPROVED_PROVIDER_ID,
      model: ASSIST_APPROVED_MODEL_ID,
      url: ENDPOINT_URL,
      method: 'POST' as const,
      attempt: 1,
      sessionId: sid,
      headers: makeValidHeaders(sid),
      payload: JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        system: 'fixture',
        tools: makeEditTools(),
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      }),
    })
    const makeGuard = () => rt.createPreDispatchGuard(VALID_ANON_ID, {
      expectedApiKey: 'managed-key',
      expectedSystemPrompt: 'fixture',
      expectedTaskText: 'Fill department field',
      authorizedUserTexts: new Set([userText]),
    })
    const initialGuard = makeGuard()
    expect(() => { initialGuard(makeReq()) }).not.toThrow()

    /* 1. Shared-snapshot queued Take over (seq=4, paused=true) pauses cleanly. */
    const sigGen1 = rt.getRevocationSignal()
    rt.revokeAndPause(4, true)
    expect(rt.getState()).toBe('paused')
    expect(sigGen1.aborted).toBe(true)
    expect(rt.getLastObservedRevocationSeq()).toBe(4)
    expect(() => { initialGuard(makeReq()) }).toThrow(/blocked dispatch/)

    /* 2. Duplicate still-paused snapshot at same seq=4 while ALREADY paused coalesces (no generation or transition bump). */
    const genWhilePaused = rt.getGrantGeneration()
    const seqWhilePaused = rt.getTransitionSeq()
    rt.revokeAndPause(4, true)
    rt.revokeAndPause(4, false)
    rt.revokeAndPause(4)
    expect(rt.getGrantGeneration()).toBe(genWhilePaused)
    expect(rt.getTransitionSeq()).toBe(seqWhilePaused)
    expect(rt.getState()).toBe('paused')

    /* 3. Intervening Resume at seq=4 activates a new generation; delayed equal-seq callbacks WITHOUT observedPaused=true are ignored. */
    rt.resumeFromNative(4)
    const sigResumed1 = rt.getRevocationSignal()
    const genResumed1 = rt.getGrantGeneration()
    const guardResumed1 = makeGuard()
    expect(() => { guardResumed1(makeReq()) }).not.toThrow()

    /* Delayed duplicate with observedPaused=false or omitted (legacy 1-arg caller) MUST NOT pause active resumed generation. */
    rt.revokeAndPause(4, false)
    rt.revokeAndPause(4)
    expect(rt.getState()).toBe('active')
    expect(sigResumed1.aborted).toBe(false)
    expect(rt.getGrantGeneration()).toBe(genResumed1)
    expect(() => { guardResumed1(makeReq()) }).not.toThrow()

    /* Stale lower-seq callbacks (seq=3 < 4) are ignored EVEN when observedPaused=true. */
    rt.revokeAndPause(3, true)
    rt.revokeAndPause(3, false)
    rt.revokeAndPause(3)
    expect(rt.getState()).toBe('active')
    expect(sigResumed1.aborted).toBe(false)
    expect(rt.getGrantGeneration()).toBe(genResumed1)
    expect(() => { guardResumed1(makeReq()) }).not.toThrow()

    /* 4. Genuine same-seq Take over (seq=4, observedPaused=true) after intervening Resume MUST pause immediately! */
    rt.revokeAndPause(4, true)
    expect(rt.getState()).toBe('paused')
    expect(sigResumed1.aborted).toBe(true)
    expect(rt.getGrantGeneration()).toBe(genResumed1 + 1)
    expect(() => { guardResumed1(makeReq()) }).toThrow(/blocked dispatch/)
    /* Zero premature reads or stale control reuse permitted while paused. */
    await expect(rt.executeObserveApp(sid)).rejects.toThrow(/no active task grant \(state=paused\)/)
    await expect(rt.executeProposeEdit(sid, {
      toolCallId: 'tc-blocked-paused',
      controlRef: obs1.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Blocked',
    })).rejects.toThrow(/no active task grant \(state=paused\)/)
    expect(observeCalls).toBe(1)

    /* Duplicate same-seq Take over again while paused coalesces without bumping generation/transition. */
    const genSecondPause = rt.getGrantGeneration()
    const trSecondPause = rt.getTransitionSeq()
    rt.revokeAndPause(4, true)
    expect(rt.getGrantGeneration()).toBe(genSecondPause)
    expect(rt.getTransitionSeq()).toBe(trSecondPause)

    /* 5. Final valid user Resume at seq=5 restores active state, allows one fresh observation,
       and rejects stale seq=4 even with observedPaused=true. */
    rt.resumeFromNative(5)
    const sigFinal = rt.getRevocationSignal()
    const genFinal = rt.getGrantGeneration()
    rt.revokeAndPause(4, true)
    expect(rt.getState()).toBe('active')
    expect(sigFinal.aborted).toBe(false)
    expect(rt.getGrantGeneration()).toBe(genFinal)

    helperSeq = 5
    const obsFinal = await rt.executeObserveApp(sid)
    expect(obsFinal.status).toBe('observed')
    expect(observeCalls).toBe(2)
    expect(rt.getLastObservedRevocationSeq()).toBe(5)
    /* Single-use permit consumed: repeated observation without Resume/verified edit returns waiting. */
    expect(await rt.executeObserveApp(sid)).toEqual({ status: 'waiting' })
    expect(observeCalls).toBe(2)
  })
})

describe('DesktopAssistRuntime edit outcomes, recovery eligibility, attachments, and pre-dispatch gate', () => {
  it('covers verified edits with token/revision forwarding, allowlist version comparisons, sticky termination/pause, and Defects S1 & S3', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'edit-events.sqlite'))
    cleanups.push(async () => { writer.close() })

    let capturedEditInput: Parameters<AssistHelperBridge['proposeEdit']>[0] | undefined
    let editHook: (() => void) | undefined
    let editOutcome: HelperEditExecutionResult = { outcome: 'verified', detail: 'matched' }
    let windows: HelperWindowRecord[] = [{
      windowIndex: 0,
      title: 'Form',
      document: '',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: '',
        staticLabel: 'Department',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
        elementToken: 'elem-tok-9',
        editRevision: 'ed-rev-4',
      }],
    }]

    const helper: AssistHelperBridge = {
      async observeApp() {
        return { ok: true, revocationSeq: 2, secureReadsAttempted: 0, windows }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'ok' }
      },
      async proposeEdit(input) {
        capturedEditInput = input
        editHook?.()
        return editOutcome
      },
    }

    /* Allowlist without controlIdentifier; tests equal dotted versions with differing segment counts (1.5 <= 1.5.0 <= 1.5.0.0). */
    const policy = makePolicy({
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'adhoc',
        minVersion: '1.5',
        maxVersion: '1.5.0.0',
        controlRole: 'AXTextField',
      }],
    })
    const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rt.consumeTicketForAgentSetup(
      makeTicket(policy, { ticketId: 't-ed-ver', targetVersion: '1.5.0' }),
      'a1',
      's-ed-ver',
    ).commit()

    /* Normal verified edit forwards elementToken/editRevision, succeeds with verifiedCount=1, and issues a new permit. */
    const obs1 = requireObserved(await rt.executeObserveApp('a1'))
    const edit1 = await rt.executeProposeEdit('a1', {
      toolCallId: 'tc-ver-1',
      controlRef: obs1.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Community Services',
    })
    expect(edit1).toMatchObject({
      status: 'verified',
      render: 'Edit verified',
      value: { verifiedCount: 1 },
      presentationMeta: { fieldLabel: 'Department', recoveryEligible: false },
    })
    expect(capturedEditInput?.elementToken).toBe('elem-tok-9')
    expect(capturedEditInput?.expectedEditRevision).toBe('ed-rev-4')

    /* Clean persistPrepared failure (getAction returns undefined) returns not-submitted without invoking helper. */
    windows = [{
      windowIndex: 0,
      title: 'Form',
      document: 'file:///tmp/doc-ev.txt',
      controls: [{
        windowIndex: 0,
        role: 'AXTextField',
        identifier: 'dept-field',
        staticLabel: '',
        enabled: true,
        focused: false,
        editable: true,
        isEmpty: true,
      }],
    }]
    const obs2 = requireObserved(await rt.executeObserveApp('a1'))
    capturedEditInput = undefined
    vi.spyOn(writer, 'persistPrepared').mockImplementationOnce(() => { throw new Error('clean sqlite busy') })
    const cleanPrepFail = await rt.executeProposeEdit('a1', {
      toolCallId: 'tc-prep-clean-fail',
      controlRef: obs2.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    expect(cleanPrepFail).toMatchObject({
      status: 'not-submitted',
      render: 'Edit not submitted',
      presentationMeta: { fieldLabel: 'dept-field', recoveryEligible: false },
    })
    expect(capturedEditInput).toBeUndefined()
    vi.restoreAllMocks()

    /* Defect S3 regression: both persistPrepared AND follow-up getAction throw -> fails closed to unknown/unresolved,
       never calls helper, and locks runtime terminal unresolved (blocks resume, tools, and dispatch). */
    const rtS3 = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtS3.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-s3', targetVersion: '1.5' }), 'a1', 's-s3').commit()
    const guardS3 = rtS3.createPreDispatchGuard(VALID_ANON_ID)
    const obsS3 = requireObserved(await rtS3.executeObserveApp('a1'))
    capturedEditInput = undefined
    vi.spyOn(writer, 'persistPrepared').mockImplementationOnce(() => { throw new Error('deadline exceeded') })
    vi.spyOn(writer, 'getAction').mockImplementationOnce(() => { throw new Error('disk unreadable') })
    const resS3 = await rtS3.executeProposeEdit('a1', {
      toolCallId: 'tc-s3',
      controlRef: obsS3.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    expect(capturedEditInput).toBeUndefined()
    expect(resS3).toMatchObject({
      status: 'unknown',
      render: 'Result unknown. Check the field',
      presentationMeta: {
        actionId: resS3.actionId,
        status: 'unknown',
        fieldLabel: 'dept-field',
        windowRef: obsS3.windows[0]!.windowRef,
        recoveryEligible: false,
      },
    })
    expect(rtS3.getState()).toBe('unresolved')
    rtS3.revokeAndPause(9)
    expect(rtS3.getState()).toBe('unresolved')
    expect(() => { rtS3.resumeFromNative(9) }).toThrow(/cannot resume from state 'unresolved'/)
    await expect(rtS3.executeObserveApp('a1')).rejects.toThrow(/no active task grant \(state=unresolved\)/)
    expect(() => {
      guardS3({
        provider: ASSIST_APPROVED_PROVIDER_ID,
        model: ASSIST_APPROVED_MODEL_ID,
        url: ENDPOINT_URL,
        method: 'POST',
        attempt: 1,
        sessionId: 's-s3',
        headers: makeValidHeaders('s-s3'),
        payload: '{}',
      })
    }).toThrow(/blocked dispatch while state=unresolved/)
    vi.restoreAllMocks()

    /* Defect S1 regression: revokeAndTerminate({ markTeardownConfirmed: false })
       during in-flight edit MUST NOT set recoveryEligible=true before durable teardown!
       Verify exact status/meta/eligibility BEFORE and AFTER confirmTeardown(). */
    const dbPath = join(dir, 'edit-events.sqlite')
    const rtS1 = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtS1.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-s1', targetVersion: '1.5' }), 'a1', 's-s1').commit()
    const obsS1 = requireObserved(await rtS1.executeObserveApp('a1'))
    editOutcome = { outcome: 'revoked-after-submission', detail: 'stop during readback' }
    editHook = () => { rtS1.revokeAndTerminate({ markTeardownConfirmed: false }) }
    const resS1 = await rtS1.executeProposeEdit('a1', {
      toolCallId: 'tc-s1',
      controlRef: obsS1.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    editHook = undefined
    expect(resS1).toEqual({
      actionId: resS1.actionId,
      status: 'unknown',
      render: 'Result unknown. Check the field',
      presentationMeta: {
        actionId: resS1.actionId,
        status: 'unknown',
        fieldLabel: 'dept-field',
        windowRef: obsS1.windows[0]!.windowRef,
        recoveryEligible: false,
      },
    })
    expect(rtS1.getState()).toBe('terminated')

    /* Before durable confirmTeardown(): SQLite task has teardownConfirmed=false, recoveryEligible=false, history hidden. */
    const snapBefore = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
    expect(snapBefore.status).toBe('ok')
    if (snapBefore.status === 'ok') {
      const taskBefore = snapBefore.tasks.find(t => t.sessionId === 's-s1')
      const actionBefore = snapBefore.actions.find(a => a.actionId === resS1.actionId)
      expect(taskBefore?.teardownConfirmed).toBe(false)
      expect(actionBefore?.phase).toBe('possibly-submitted')
      const recBefore = reconcileAssistActionOutcome(
        actionBefore!,
        'aborted',
        taskBefore!.teardownConfirmed,
        taskBefore?.targetAppInstance !== undefined,
      )
      expect(recBefore).toEqual({
        actionId: resS1.actionId,
        durablePhase: 'possibly-submitted',
        effectivePhase: 'possibly-submitted',
        label: 'Result unknown. Check the field',
        recoveryEligible: false,
      })
      const histBefore = createAssistReadOnlyHistoryPolicy(id => snapBefore.tasks.find(t => t.sessionId === id))
      expect(histBefore.evaluateHeader({
        version: 4,
        id: SessionId('s-s1'),
        createdAt: 1_500,
        isSeeded: false,
        agentPreset: 'desktop-assist',
      })).toEqual({ visible: false, readOnly: true })
    }

    /* After durable confirmTeardown(): SQLite task has teardownConfirmed=true, recoveryEligible=true, history visible! */
    rtS1.confirmTeardown()
    const snapAfter = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
    expect(snapAfter.status).toBe('ok')
    if (snapAfter.status === 'ok') {
      const taskAfter = snapAfter.tasks.find(t => t.sessionId === 's-s1')
      const actionAfter = snapAfter.actions.find(a => a.actionId === resS1.actionId)
      expect(taskAfter?.teardownConfirmed).toBe(true)
      const recAfter = reconcileAssistActionOutcome(
        actionAfter!,
        'aborted',
        taskAfter!.teardownConfirmed,
        taskAfter?.targetAppInstance !== undefined,
      )
      expect(recAfter).toEqual({
        actionId: resS1.actionId,
        durablePhase: 'possibly-submitted',
        effectivePhase: 'possibly-submitted',
        label: 'Result unknown. Check the field',
        recoveryEligible: true,
      })
      const histAfter = createAssistReadOnlyHistoryPolicy(id => snapAfter.tasks.find(t => t.sessionId === id))
      expect(histAfter.evaluateHeader({
        version: 4,
        id: SessionId('s-s1'),
        createdAt: 1_500,
        isSeeded: false,
        agentPreset: 'desktop-assist',
      })).toEqual({ visible: true, readOnly: true, displayTitle: 'Training App' })
    }

    /* Readback mismatch while active transitions to unresolved and keeps recoveryEligible=false. */
    const rtMis = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtMis.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-mis', targetVersion: '1.5' }), 'a1', 's-mis').commit()
    const obsMis = requireObserved(await rtMis.executeObserveApp('a1'))
    editOutcome = { outcome: 'readback-mismatch', detail: 'unexpected text' }
    const resMis = await rtMis.executeProposeEdit('a1', {
      toolCallId: 'tc-mis',
      controlRef: obsMis.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    expect(resMis).toMatchObject({ status: 'unknown', presentationMeta: { recoveryEligible: false } })
    expect(rtMis.getState()).toBe('unresolved')

    /* Helper throws while active (not terminated) -> transitions to unresolved and returns unknown. */
    const rtActThrow = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtActThrow.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-athr', targetVersion: '1.5' }), 'a1', 's-athr').commit()
    const obsAT = requireObserved(await rtActThrow.executeObserveApp('a1'))
    editHook = () => { throw new Error('helper pipe closed') }
    const resAT = await rtActThrow.executeProposeEdit('a1', {
      toolCallId: 'tc-athr',
      controlRef: obsAT.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    editHook = undefined
    expect(resAT).toMatchObject({ status: 'unknown', presentationMeta: { recoveryEligible: false } })
    expect(rtActThrow.getState()).toBe('unresolved')

    /* Sticky pause on late refusal + sticky terminated on refusal with failed persistFinalPhase. */
    const rtStickyPause = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtStickyPause.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-sp', targetVersion: '1.5' }), 'a1', 's-sp').commit()
    const obsSP = requireObserved(await rtStickyPause.executeObserveApp('a1'))
    editOutcome = { outcome: 'refused-quiet-period', detail: 'quiet' }
    editHook = () => { rtStickyPause.revokeAndPause(4) }
    const resSP = await rtStickyPause.executeProposeEdit('a1', {
      toolCallId: 'tc-sp',
      controlRef: obsSP.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    editHook = undefined
    expect(resSP).toMatchObject({ status: 'not-submitted' })
    expect(rtStickyPause.getState()).toBe('paused')

    const rtRefTermFail = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtRefTermFail.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-rtf', targetVersion: '1.5' }), 'a1', 's-rtf').commit()
    const obsRTF = requireObserved(await rtRefTermFail.executeObserveApp('a1'))
    editOutcome = { outcome: 'refused-revoked', detail: 'revoked' }
    editHook = () => { rtRefTermFail.revokeAndTerminate({ markTeardownConfirmed: false }) }
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('sqlite busy') })
    const resRTF = await rtRefTermFail.executeProposeEdit('a1', {
      toolCallId: 'tc-rtf',
      controlRef: obsRTF.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
    })
    editHook = undefined
    expect(resRTF).toMatchObject({ status: 'unknown', presentationMeta: { recoveryEligible: false } })
    expect(rtRefTermFail.getState()).toBe('terminated')
    vi.restoreAllMocks()

    /* Helper reports verified AFTER signal aborts -> refuses verified, persists possibly-submitted, returns unknown. */
    const rtLateAbort = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtLateAbort.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-la', targetVersion: '1.5' }), 'a1', 's-la').commit()
    const obsLA = requireObserved(await rtLateAbort.executeObserveApp('a1'))
    const abortCtrl = new AbortController()
    editOutcome = { outcome: 'verified', detail: 'late match' }
    editHook = () => { abortCtrl.abort() }
    const resLA = await rtLateAbort.executeProposeEdit('a1', {
      toolCallId: 'tc-la',
      controlRef: obsLA.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'Val',
      signal: abortCtrl.signal,
    })
    editHook = undefined
    expect(resLA).toMatchObject({ status: 'unknown', presentationMeta: { recoveryEligible: false } })
    expect(rtLateAbort.getState()).toBe('unresolved')

    /* Unlabeled control (staticLabel='') falls back to identifier across verified, late-verified,
       verified-write-failed, and late-prepared-unfinalized outcomes. */
    editOutcome = { outcome: 'verified', detail: 'ok' }
    const rtUnlab1 = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtUnlab1.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-ul-1', targetVersion: '1.5' }), 'a1', 's-ul-1').commit()
    const obsUl1 = requireObserved(await rtUnlab1.executeObserveApp('a1'))
    expect(await rtUnlab1.executeProposeEdit('a1', {
      toolCallId: 'tc-ul-1',
      controlRef: obsUl1.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'V1',
    })).toMatchObject({ status: 'verified', presentationMeta: { fieldLabel: 'dept-field' } })

    const realPersistFinal = writer.persistFinalPhase.bind(writer)
    const obsUl2 = requireObserved(await rtUnlab1.executeObserveApp('a1'))
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce((id, phase, ev, ts) => {
      realPersistFinal(id, phase, ev, ts)
      throw new Error('late verified deadline')
    })
    expect(await rtUnlab1.executeProposeEdit('a1', {
      toolCallId: 'tc-ul-2',
      controlRef: obsUl2.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'V2',
    })).toMatchObject({ status: 'verified', presentationMeta: { fieldLabel: 'dept-field' } })
    vi.restoreAllMocks()

    const obsUl3 = requireObserved(await rtUnlab1.executeObserveApp('a1'))
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(await rtUnlab1.executeProposeEdit('a1', {
      toolCallId: 'tc-ul-3',
      controlRef: obsUl3.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'V3',
    })).toMatchObject({ status: 'unknown', presentationMeta: { fieldLabel: 'dept-field' } })
    vi.restoreAllMocks()

    const rtUnlab4 = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
    rtUnlab4.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-ul-4', targetVersion: '1.5' }), 'a1', 's-ul-4').commit()
    const obsUl4 = requireObserved(await rtUnlab4.executeObserveApp('a1'))
    const realPersistPrepared = writer.persistPrepared.bind(writer)
    vi.spyOn(writer, 'persistPrepared').mockImplementationOnce((rec) => {
      realPersistPrepared(rec)
      throw new Error('late prepared deadline')
    })
    vi.spyOn(writer, 'persistFinalPhase').mockImplementationOnce(() => { throw new Error('sqlite busy') })
    expect(await rtUnlab4.executeProposeEdit('a1', {
      toolCallId: 'tc-ul-4',
      controlRef: obsUl4.windows[0]!.controls[0]!.controlRef,
      requestedValue: 'V4',
    })).toMatchObject({ status: 'unknown', presentationMeta: { fieldLabel: 'dept-field' } })
    vi.restoreAllMocks()
  })

  it('enforces masked image lifecycle (store, generation-race orphan cleanup, log-failure orphan cleanup) and complete pre-dispatch gate validation', async () => {
    const dir = await makeTempDir()
    const writer = await AssistActionsWriter.open(join(dir, 'att-guard.sqlite'))
    cleanups.push(async () => { writer.close() })

    const helper: AssistHelperBridge = {
      async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
      async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
      async proposeEdit() { return { outcome: 'verified', detail: 'ok' } },
    }
    const stored = new Map<string, Buffer>()
    let onSavePng: (() => void) | undefined
    const attachments: AssistAttachmentPort = {
      async saveMaskedPng(bytes) {
        const id = `att_${String(stored.size + 1)}`
        stored.set(id, bytes)
        onSavePng?.()
        return id
      },
      async deleteAttachment(id) {
        stored.delete(id)
      },
    }

    const policy = makePolicy()
    const rt = new DesktopAssistRuntime(policy, helper, writer, attachments, () => 1_500)

    /* Guard created before commit blocks while state=starting. */
    const preCommitGuard = rt.createPreDispatchGuard(VALID_ANON_ID)
    expect(() => {
      preCommitGuard({
        provider: ASSIST_APPROVED_PROVIDER_ID,
        model: ASSIST_APPROVED_MODEL_ID,
        url: ENDPOINT_URL,
        method: 'POST',
        attempt: 1,
        sessionId: 'sess-att-1',
        headers: makeValidHeaders('sess-att-1'),
        payload: '{}',
      })
    }).toThrow(/blocked dispatch while state=starting/)

    rt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: 't-att-1' }), 'a1', 'sess-att-1').commit()

    /* 1. Happy path attachMaskedView stores image and registers base64 for default guard. */
    const pngBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3])
    const saved = await rt.attachMaskedView({
      observationId: 'obs-1',
      pngBytes,
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: rt.getGrantGeneration(),
      logReference: async () => {},
    })
    expect(saved).toEqual({ stored: true, attachmentId: 'att_1' })
    expect(stored.has('att_1')).toBe(true)

    /* 2. logReference failure cleans up orphan attachment. */
    const logFail = await rt.attachMaskedView({
      observationId: 'obs-2',
      pngBytes: Buffer.from([9, 8, 7]),
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: rt.getGrantGeneration(),
      logReference: async () => { throw new Error('disk full') },
    })
    expect(logFail).toEqual({ stored: false, reason: 'session reference logging failed (orphan cleaned)' })
    expect(stored.size).toBe(1)

    /* 3. Pause + Resume during saveMaskedPng (state active again, generation incremented) cleans up orphan! */
    const genBefore = rt.getGrantGeneration()
    onSavePng = () => {
      rt.revokeAndPause(2)
      rt.resumeFromNative(2)
    }
    const genRace = await rt.attachMaskedView({
      observationId: 'obs-3',
      pngBytes: Buffer.from([4, 5, 6]),
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: genBefore,
      logReference: async () => {},
    })
    onSavePng = undefined
    expect(genRace).toEqual({ stored: false, reason: 'revoked before session reference logging (orphan cleaned)' })
    expect(stored.size).toBe(1)

    /* 4. Default createPreDispatchGuard (no authorized arg) admits runtime-logged image & omitted additionalProperties! */
    const defaultGuard = rt.createPreDispatchGuard(VALID_ANON_ID)
    const baseReq = {
      provider: ASSIST_APPROVED_PROVIDER_ID,
      model: ASSIST_APPROVED_MODEL_ID,
      url: ENDPOINT_URL,
      method: 'POST' as const,
      attempt: 1,
      sessionId: 'sess-att-1',
      headers: makeValidHeaders('sess-att-1'),
      payload: JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        tools: makeEditTools(true),
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Fill department field' },
            { type: 'image', source: { type: 'base64', data: pngBytes.toString('base64') } },
          ],
        }],
      }),
    }
    expect(() => { defaultGuard(baseReq) }).not.toThrow()

    /* 5. Required header checks (each header individually). */
    const badHeaderVariants: Array<Record<string, string>> = [
      { ...makeValidHeaders('sess-att-1'), 'content-type': 'text/plain' },
      { ...makeValidHeaders('sess-att-1'), 'anthropic-version': '2020-01-01' },
      { ...makeValidHeaders('sess-att-1'), 'x-deepseek-harness-user-id': 'wrong-user' },
      { ...makeValidHeaders('sess-att-1'), 'x-deepseek-harness-session-id': 'wrong-sess' },
      { ...makeValidHeaders('sess-att-1'), 'user-agent': '' },
      { ...makeValidHeaders('sess-att-1'), 'x-api-key': '' },
    ]
    for (const headers of badHeaderVariants) {
      expect(() => { defaultGuard({ ...baseReq, headers }) }).toThrow(/missing or mismatched required HTTP headers/)
    }

    /* 6. Tool inventory, non-object/non-string tool, description, and schema canonicalization rejections. */
    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: 'not-array', messages: [] }) })
    }).toThrow(/missing required mode-specific tool inventory/)

    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: [null], messages: [] }) })
    }).toThrow(/unapproved tool/)

    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: [{ name: 42 }], messages: [] }) })
    }).toThrow(/unapproved tool/)

    const toolsBadDesc = makeEditTools(false)
    toolsBadDesc[0] = { ...toolsBadDesc[0]!, description: 'Altered description' }
    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: toolsBadDesc, messages: [] }) })
    }).toThrow(/altered tool description/)

    const toolsBadSchema = makeEditTools(false)
    toolsBadSchema[0] = {
      ...toolsBadSchema[0]!,
      input_schema: { type: 'object', properties: null, additionalProperties: true },
    }
    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: toolsBadSchema, messages: [] }) })
    }).toThrow(/altered tool input_schema/)

    /* 7. Non-array messages, non-array content, null image source, and authorizedUserTexts allow/block. */
    expect(() => {
      defaultGuard({ ...baseReq, payload: JSON.stringify({ model: ASSIST_APPROVED_MODEL_ID, tools: makeEditTools(false), messages: 'bad' }) })
    }).toThrow(/missing authorized task text/)

    expect(() => {
      defaultGuard({
        ...baseReq,
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: makeEditTools(false),
          messages: [{ role: 'user', content: 'raw-string-content' }],
        }),
      })
    }).toThrow(/missing authorized task text/)

    expect(() => {
      defaultGuard({
        ...baseReq,
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: makeEditTools(false),
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Fill department field' },
              { type: 'image', source: null },
            ],
          }],
        }),
      })
    }).toThrow(/non-base64 image source/)

    const strictTextGuard = rt.createPreDispatchGuard(VALID_ANON_ID, {
      authorizedUserTexts: new Set(['Fill department field\n\nObservation:\n[]']),
    })
    expect(() => {
      strictTextGuard({
        ...baseReq,
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: makeEditTools(false),
          messages: [{
            role: 'user',
            content: [{ type: 'text', text: 'Fill department field\n\nObservation:\n[]' }],
          }],
        }),
      })
    }).not.toThrow()
    expect(() => {
      strictTextGuard({
        ...baseReq,
        payload: JSON.stringify({
          model: ASSIST_APPROVED_MODEL_ID,
          tools: makeEditTools(false),
          messages: [{
            role: 'user',
            content: [{ type: 'text', text: 'Injected user prompt' }],
          }],
        }),
      })
    }).toThrow(/altered observation\/task payload in user message/)
  })

  it('prevents helper submission on ignored/mutated prepared inserts and blocks continuation on reverted verification triggers', async () => {
    const actionsTable = `u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions`
    const policy = makePolicy()
    const modes = ['ignored-insert', 'wrong-payload-insert', 'busy', 'closed', 'reverted-final', 'failed-final', 'verified'] as const

    for (const mode of modes) {
      const dir = await makeTempDir()
      const dbPath = join(dir, `fault-${mode}.sqlite`)
      const writer = await AssistActionsWriter.open(dbPath, 15)
      cleanups.push(async () => { writer.close() })
      const conn = new DatabaseSync(dbPath)
      cleanups.push(async () => { conn.close() })

      let submissions = 0
      const helper: AssistHelperBridge = {
        async observeApp() {
          return {
            ok: true,
            revocationSeq: 3,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 1,
              title: 'Fixture',
              document: 'file:///tmp/storage-fault-fixture.txt',
              controls: [{
                windowIndex: 1,
                role: 'AXTextField',
                identifier: 'dept-field',
                staticLabel: 'Department',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: true,
                elementToken: 'elem-sf',
                editRevision: 'rev-1',
              }],
            }],
          }
        },
        async pointToControl() { return { ok: true, fallbackToText: false, detail: 'ok' } },
        async proposeEdit() {
          submissions += 1
          return { outcome: 'verified', detail: 'ok' }
        },
      }

      const sid = `sess-sf-${mode}`
      const rt = new DesktopAssistRuntime(policy, helper, writer, undefined, () => 1_500)
      rt.consumeTicketForAgentSetup(makeTicket(policy, { ticketId: `t-sf-${mode}` }), sid, sid).commit()
      const obs = await rt.executeObserveApp(sid)
      expect(obs.status).toBe('observed')

      if (mode === 'busy') conn.exec('BEGIN IMMEDIATE')
      if (mode === 'closed') writer.close()
      if (mode === 'ignored-insert') {
        conn.exec(`CREATE TRIGGER skip_ins BEFORE INSERT ON "${actionsTable}" BEGIN SELECT RAISE(IGNORE); END`)
      }
      if (mode === 'wrong-payload-insert') {
        conn.exec(
          `CREATE TRIGGER mut_ins AFTER INSERT ON "${actionsTable}"
           BEGIN UPDATE "${actionsTable}" SET value = replace(NEW.value, '"prepared"', '"verified"') WHERE key = NEW.key; END`,
        )
      }
      if (mode === 'reverted-final') {
        conn.exec(
          `CREATE TRIGGER rev_fin AFTER UPDATE ON "${actionsTable}"
           BEGIN UPDATE "${actionsTable}" SET value = OLD.value WHERE key = OLD.key; END`,
        )
      }
      if (mode === 'failed-final') {
        conn.exec(`CREATE TRIGGER skip_fin BEFORE UPDATE ON "${actionsTable}" BEGIN SELECT RAISE(IGNORE); END`)
      }

      const res = await rt.executeProposeEdit(sid, {
        toolCallId: 'tc-sf-1',
        controlRef: requireObserved(obs).windows[0]!.controls[0]!.controlRef,
        requestedValue: 'Fixture',
      })
      if (mode === 'busy') conn.exec('ROLLBACK')

      const row = conn.prepare(`SELECT value FROM "${actionsTable}" WHERE key = ?`).get(res.actionId) as
        | { value: string }
        | undefined
      const storedPhase = row === undefined ? 'absent' : (JSON.parse(row.value) as { phase: string }).phase
      expect(res.presentationMeta.recoveryEligible).toBe(false)

      if (mode === 'ignored-insert' || mode === 'wrong-payload-insert' || mode === 'busy') {
        expect(submissions).toBe(0)
        expect(res.status).toBe('not-submitted')
        expect(storedPhase).toBe('absent')
      } else if (mode === 'closed') {
        expect(submissions).toBe(0)
        expect(res.status).toBe('unknown')
        expect(rt.getState()).toBe('unresolved')
        expect(storedPhase).toBe('absent')
      } else if (mode === 'reverted-final' || mode === 'failed-final') {
        expect(submissions).toBe(1)
        expect(res.status).toBe('unknown')
        expect(res.render).toBe('Result unknown. Check the field')
        expect(rt.getState()).toBe('unresolved')
        expect(storedPhase).toBe('prepared')
        /* Reverted/failed verification MUST NOT issue a new permit or allow another edit. */
        await expect(rt.executeObserveApp(sid)).rejects.toThrow(/no active task grant \(state=unresolved\)/)
        await expect(rt.executeProposeEdit(sid, {
          toolCallId: 'tc-sf-2',
          controlRef: requireObserved(obs).windows[0]!.controls[0]!.controlRef,
          requestedValue: 'Second',
        })).rejects.toThrow(/no active task grant \(state=unresolved\)/)
        /* Durable recovery eligibility becomes true ONLY after confirmTeardown(). */
        const beforeSnap = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
        expect(beforeSnap.status).toBe('ok')
        if (beforeSnap.status === 'ok') {
          expect(reconcileAssistActionOutcome(beforeSnap.actions[0]!, 'aborted', false, true).recoveryEligible).toBe(false)
        }
        rt.confirmTeardown()
        const afterSnap = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
        expect(afterSnap.status).toBe('ok')
        if (afterSnap.status === 'ok') {
          expect(afterSnap.tasks[0]?.teardownConfirmed).toBe(true)
          expect(reconcileAssistActionOutcome(afterSnap.actions[0]!, 'aborted', true, true).recoveryEligible).toBe(true)
        }
      } else {
        /* Positive control: verified edit commits durably, stays active, and grants a fresh observation permit. */
        expect(submissions).toBe(1)
        expect(res.status).toBe('verified')
        expect(storedPhase).toBe('verified')
        expect(rt.getState()).toBe('active')
        expect((await rt.executeObserveApp(sid)).status).toBe('observed')
      }
    }
  })
})

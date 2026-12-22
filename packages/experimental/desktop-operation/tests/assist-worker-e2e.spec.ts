import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  DISALLOWED_IM_AGENT_PRESETS,
  isDisallowedImAgentPreset,
} from '../../im-feishu/src/session-provider.ts'
import { classifyLocalOnlyCapability } from '../../im-feishu/src/cloud-release.ts'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  createAssistReadOnlyHistoryPolicy,
  DESKTOP_ASSIST_PRESET_ID,
  DesktopAssistRuntime,
  loadAssistManagedCredential,
  type AssistAttachmentPort,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperEditExecutionResult,
} from '../src/assist-service.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length) await cleanups.pop()!()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'octopus-assist-worker-e2e-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('local-only IM, cloud release, and read-only cold history isolation', () => {
  it('blocks desktop-assist in IM admission and classifies preset + all 3 tools as LOCAL_DESKTOP_CONTROL in cloud release', () => {
    expect(DISALLOWED_IM_AGENT_PRESETS.has(DESKTOP_ASSIST_PRESET_ID)).toBe(true)
    expect(isDisallowedImAgentPreset(DESKTOP_ASSIST_PRESET_ID)).toBe(true)

    for (const id of ['desktop-assist', 'observe_app', 'point_to_control', 'propose_edit']) {
      expect(classifyLocalOnlyCapability(id)?.code).toBe('LOCAL_DESKTOP_CONTROL')
    }
  })

  it('evaluates read-only cold history strictly (requires cwd===undefined, unseeded top-level, task row, and confirmed teardown)', () => {
    const tasks = new Map([
      ['sess-ok', {
        sessionId: 'sess-ok',
        createdAtMs: 1000,
        appDisplayName: 'Training Fixture',
        mode: 'edit' as const,
        teardownConfirmed: true,
        schemaRevision: 3,
      }],
      ['sess-live', {
        sessionId: 'sess-live',
        createdAtMs: 1000,
        appDisplayName: 'Training Fixture',
        mode: 'edit' as const,
        teardownConfirmed: false,
        schemaRevision: 3,
      }],
    ])
    const policy = createAssistReadOnlyHistoryPolicy(id => tasks.get(id))

    const baseHeader = (overrides: Partial<SessionHeader> = {}): SessionHeader => ({
      version: 4,
      id: SessionId('sess-ok'),
      createdAt: 1000,
      isSeeded: false,
      agentPreset: DESKTOP_ASSIST_PRESET_ID,
      ...overrides,
    })

    /* Valid cold desktop-assist record -> visible, readOnly, app display title. */
    expect(policy.evaluateHeader(baseHeader())).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training Fixture',
    })
    /* Reserved preset WITH cwd -> inconsistent -> rejected! */
    expect(policy.evaluateHeader(baseHeader({ cwd: '/tmp/workspace' })).visible).toBe(false)
    /* Seeded or subagent -> rejected! */
    expect(policy.evaluateHeader(baseHeader({ isSeeded: true })).visible).toBe(false)
    expect(policy.evaluateHeader(baseHeader({ origin: 'subagent' })).visible).toBe(false)
    /* Live unconfirmed teardown -> hidden until teardown confirms! */
    expect(policy.evaluateHeader(baseHeader({ id: SessionId('sess-live') })).visible).toBe(false)
    /* Missing task row -> rejected! */
    expect(policy.evaluateHeader(baseHeader({ id: SessionId('sess-missing') })).visible).toBe(false)
  })
})

describe('managed credentials isolation (no ambient fallback)', () => {
  it('loads approved key strictly from $DSH_HOME/.credentials.yaml with empty launch env snapshot', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-env-key-must-be-ignored')
    vi.stubEnv('DEEPSEEK_BASE_URL', 'https://evil.example/v1')

    /* Missing managed file MUST fail despite ambient DEEPSEEK_API_KEY. */
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/missing or unreadable/)

    /* Legacy flat format MUST fail (requires version: 1 + refs:). */
    await writeFile(join(home, '.credentials.yaml'), `${ASSIST_APPROVED_CREDENTIAL_REF}: flat-legacy-key\n`)
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/version: 1/)

    /* Empty managed entry under version 1 refs MUST fail. */
    await writeFile(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: ""\n`)
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/missing or empty/)

    /* Valid official version 1 refs entry succeeds with source: 'file' and empty launch snapshot. */
    await writeFile(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-test-key-42\n`)
    const loaded = await loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)
    expect(loaded.apiKey).toBe('managed-test-key-42')
    expect(loaded.source).toBe('file')
    expect(loaded.launchEnvSnapshot.get('DEEPSEEK_API_KEY')).toBeUndefined()
    expect(loaded.launchEnvSnapshot.get('DEEPSEEK_BASE_URL')).toBeUndefined()
  })
})

describe('DesktopAssistRuntime end-to-end two-window flow, cancellation, masked images, and HTTP gate', () => {
  it('runs sequential two-window background edits, auto-continues, enforces pre-dispatch HTTP gate, and handles interruption + masked images', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })

    /* Local mock DeepSeek Messages loopback endpoint. */
    const receivedRequests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = []
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        receivedRequests.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        res.setHeader('content-type', 'text/event-stream')
        const events = [
          { type: 'message_start', message: { id: 'msg_1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Department and contact filled in. Form not submitted.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
          { type: 'message_stop' },
        ]
        res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      })
    })
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(() => new Promise<void>((resolve) => { httpServer.close(() => resolve()) }))
    const addr = httpServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('missing port')
    const baseURL = `http://127.0.0.1:${String(addr.port)}/anthropic`
    const canonicalEndpointUrl = `${baseURL}/v1/messages`

    let nextEditOutcome: HelperEditExecutionResult = { outcome: 'verified', detail: 'readback matched' }
    const helperEdits: Array<{ windowIndex: number; controlIdentifier: string; newValue: string }> = []
    const helperBridge: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [
            {
              windowIndex: 0,
              title: '报名表草稿',
              document: 'form.draft',
              controls: [{
                windowIndex: 0,
                role: 'AXTextField',
                identifier: 'fixture-dept-field',
                staticLabel: '部门',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: true,
                localValueSha256: createHash('sha256').update('').digest('hex'),
              }],
            },
            {
              windowIndex: 1,
              title: '联系人草稿',
              document: 'contact.draft',
              controls: [{
                windowIndex: 1,
                role: 'AXTextField',
                identifier: 'fixture-contact-field',
                staticLabel: '联系人',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: true,
                localValueSha256: createHash('sha256').update('').digest('hex'),
              }],
            },
          ],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'highlighted' }
      },
      async proposeEdit(input) {
        helperEdits.push({
          windowIndex: input.windowIndex,
          controlIdentifier: input.controlIdentifier,
          newValue: input.newValue,
        })
        return nextEditOutcome
      },
    }

    const storedAttachments = new Map<string, Buffer>()
    const attachments: AssistAttachmentPort = {
      async saveMaskedPng(bytes) {
        const id = `att_${String(storedAttachments.size + 1)}`
        storedAttachments.set(id, bytes)
        return id
      },
      async deleteAttachment(id) {
        storedAttachments.delete(id)
      },
    }

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      imageAssistEnabled: true,
      editAllowlist: [
        {
          bundleId: 'dev.octopus.two-window',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          controlRole: 'AXTextField',
          controlIdentifier: 'fixture-dept-field',
        },
        {
          bundleId: 'dev.octopus.two-window',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          controlRole: 'AXTextField',
          controlIdentifier: 'fixture-contact-field',
        },
      ],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: canonicalEndpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    const taskText = 'Fill Community Services in Department and Lin in Contact'
    const ticket: AssistLaunchTicket = {
      ticketId: 'ticket-1',
      issuedAtMs: Date.now(),
      taskText,
      taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      imagePolicy: 'masked',
      route,
      observerHealthy: true,
      channelAuthDigest: 'abc',
    }

    const runtime = new DesktopAssistRuntime(policy, helperBridge, writer, attachments)

    /* Consume ticket inside unpublished Agent setup; replay of same ticket MUST fail! */
    const setupCommit = runtime.consumeTicketForAgentSetup(ticket, 'agent-owner-1', 'sess-assist-e2e')
    expect(() => runtime.consumeTicketForAgentSetup(ticket, 'agent-owner-2', 'sess-2')).toThrow(/already been consumed/)
    setupCommit.commit()
    expect(runtime.admittedToolNames()).toEqual(['observe_app', 'point_to_control', 'propose_edit'])

    /* Agentless and foreign-Agent calls MUST be rejected! */
    await expect(runtime.executeObserveApp(undefined)).rejects.toThrow(/agentless/)
    await expect(runtime.executeObserveApp('foreign-agent')).rejects.toThrow(/non-owning Agent/)

    /* 1. First observation across both windows; duplicate poll returns waiting without re-reading. */
    const obs1 = await runtime.executeObserveApp('agent-owner-1')
    expect(obs1.status).toBe('observed')
    expect(obs1.windows?.length).toBe(2)
    expect((await runtime.executeObserveApp('agent-owner-1')).status).toBe('waiting')

    /* 2. Edit Window 1 (Department) -> durable verified + automatic fresh observation permit! */
    const deptRef = obs1.windows![0]!.controls[0]!.controlRef
    const edit1 = await runtime.executeProposeEdit('agent-owner-1', {
      toolCallId: 'tc-1',
      controlRef: deptRef,
      requestedValue: 'Community Services',
    })
    expect(edit1.status).toBe('verified')
    expect(edit1.value?.verifiedCount).toBe(1)

    /* 3. Automatic continuation without extra confirmation -> fresh observation + Window 2 edit (Contact)! */
    const obs2 = await runtime.executeObserveApp('agent-owner-1')
    expect(obs2.status).toBe('observed')
    const contactRef = obs2.windows![1]!.controls[0]!.controlRef
    const edit2 = await runtime.executeProposeEdit('agent-owner-1', {
      toolCallId: 'tc-2',
      controlRef: contactRef,
      requestedValue: 'Lin',
    })
    expect(edit2.status).toBe('verified')
    expect(edit2.value?.verifiedCount).toBe(2)
    expect(helperEdits).toEqual([
      { windowIndex: 0, controlIdentifier: 'fixture-dept-field', newValue: 'Community Services' },
      { windowIndex: 1, controlIdentifier: 'fixture-contact-field', newValue: 'Lin' },
    ])

    /* 4. Masked image attachment: stores on active grant, cleans orphan on failed reference log! */
    const attachOk = await runtime.attachMaskedView({
      observationId: obs2.windows![0]!.observationId,
      pngBytes: Buffer.from([137, 80, 78, 71]),
      width: 100,
      height: 100,
      maskedVerified: true,
      expectedGeneration: runtime.getGrantGeneration(),
      logReference: async () => {},
    })
    expect(attachOk.stored).toBe(true)
    expect(storedAttachments.size).toBe(1)

    const attachOrphan = await runtime.attachMaskedView({
      observationId: obs2.windows![0]!.observationId,
      pngBytes: Buffer.from([137, 80, 78, 71]),
      width: 100,
      height: 100,
      maskedVerified: true,
      expectedGeneration: runtime.getGrantGeneration(),
      logReference: async () => { throw new Error('session log write failed') },
    })
    expect(attachOrphan.stored).toBe(false)
    expect(storedAttachments.size).toBe(1)

    /* 5. Real DeepSeekAdapter HTTP dispatch with pre-dispatch authorization guard! */
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL,
        models: [{ id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'managed-test-key-42' } }),
      resolveUserId: () => 'anon-id-e2e' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: runtime.createPreDispatchGuard('anon-id-e2e'),
    })
    const outChunks: string[] = []
    for await (const chunk of llm.stream({
      provider: ASSIST_APPROVED_PROVIDER_ID,
      model: ASSIST_APPROVED_MODEL_ID,
      sessionId: SessionId('sess-assist-e2e'),
      system: 'Sealed desktop assistance prompt.',
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: taskText }] })],
    })) {
      if (chunk.type === 'text-delta') outChunks.push(chunk.text)
    }
    expect(outChunks.join('')).toBe('Department and contact filled in. Form not submitted.')
    expect(receivedRequests.length).toBe(1)

    /* 6. Revocation after submission during readback -> durable possibly-submitted + schema-valid unknown result!
       Before teardown completes, recoveryEligible is false (plan line 228). */
    const obs3 = await runtime.executeObserveApp('agent-owner-1')
    nextEditOutcome = { outcome: 'revoked-after-submission', detail: 'user intervened during readback' }
    const edit3 = await runtime.executeProposeEdit('agent-owner-1', {
      toolCallId: 'tc-3',
      controlRef: obs3.windows![0]!.controls[0]!.controlRef,
      requestedValue: 'Late Value',
    })
    expect(edit3.status).toBe('unknown')
    expect(edit3.render).toBe('Result unknown. Check the field')
    expect(edit3.presentationMeta.recoveryEligible).toBe(false)

    /* 7. Termination blocks all subsequent HTTP dispatches cleanly (0 additional requests sent). */
    runtime.revokeAndTerminate()
    await expect(async () => {
      for await (const _c of llm.stream({
        provider: ASSIST_APPROVED_PROVIDER_ID,
        model: ASSIST_APPROVED_MODEL_ID,
        sessionId: SessionId('sess-assist-e2e'),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'after stop' }] })],
      })) { /* consume */ }
    }).rejects.toThrow(/blocked dispatch/)
    expect(receivedRequests.length).toBe(1)
  })
})

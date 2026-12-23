import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
  DeepSeekAdapter,
  resolveAdapterOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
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
import { AssistActionsWriter, readAssistActionsSnapshot } from '../src/assist-actions-store.ts'
import { createLocalAssistAttachmentPort } from '../src/assist-masked-attachments.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import {
  buildAssistToolSchemas,
  callHelperJson,
  createAsyncSocketHelperBridge,
  runSealedAssistWorkerSession,
} from '../src/assist-worker.ts'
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
        schemaRevision: 4,
      }],
      ['sess-live', {
        sessionId: 'sess-live',
        createdAtMs: 1000,
        appDisplayName: 'Training Fixture',
        mode: 'edit' as const,
        teardownConfirmed: false,
        schemaRevision: 4,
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
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/missing or empty/)

    /* Non-owner-only permissions (0o644) MUST be rejected by LocalCredentialProvider even under umask 077. */
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: unsafe-perms-key\n`,
      { mode: 0o644 },
    )
    await chmod(join(home, '.credentials.yaml'), 0o644)
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/readable beyond its owner/)

    /* Empty managed entry under version 1 refs MUST fail. */
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: ""\n`,
      { mode: 0o600 },
    )
    await chmod(join(home, '.credentials.yaml'), 0o600)
    await expect(loadAssistManagedCredential(home, ASSIST_APPROVED_CREDENTIAL_REF)).rejects.toThrow(/empty/)

    /* Valid official version 1 refs entry succeeds with source: 'file' and empty launch snapshot. */
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-test-key-42\n`,
      { mode: 0o600 },
    )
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
    cleanups.push(() => new Promise<void>((resolve) => { httpServer.close(() => { resolve() }) }))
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

    const attachCtx = new Context()
    await attachCtx.plugin(LocalAttachmentStore, { dshHome: dir })
    cleanups.push(() => attachCtx.fiber.dispose())
    if (!(attachCtx.attachments instanceof LocalAttachmentStore)) {
      throw new Error('expected LocalAttachmentStore')
    }
    const localAttachmentsStore = attachCtx.attachments
    const attachments: AssistAttachmentPort = createLocalAssistAttachmentPort(
      localAttachmentsStore,
      { id: ASSIST_APPROVED_MODEL_ID, inputModalities: ['text', 'image'], maxTokens: 4096 },
      {
        maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
        maxInlineRequestImageBytes: DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,
      },
      dir,
    )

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
    if (obs1.status !== 'observed') throw new Error('expected observed')
    expect(obs1.windows.length).toBe(2)
    expect((await runtime.executeObserveApp('agent-owner-1')).status).toBe('waiting')

    /* 2. Edit Window 1 (Department) -> durable verified + automatic fresh observation permit! */
    const deptRef = obs1.windows[0]!.controls[0]!.controlRef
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
    if (obs2.status !== 'observed') throw new Error('expected observed')
    const contactRef = obs2.windows[1]!.controls[0]!.controlRef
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

    /* 4. Masked image attachment: stores normalized content-addressed object on active grant,
       and records orphan without deleting shared object on failed reference log! */
    const syntheticPng1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const attachOk = await runtime.attachMaskedView({
      observationId: obs2.windows[0]!.observationId,
      pngBytes: syntheticPng1x1,
      width: 1,
      height: 1,
      maskedVerified: true,
      expectedGeneration: runtime.getGrantGeneration(),
      logReference: async () => {},
    })
    expect(attachOk.stored).toBe(true)
    expect(attachOk.attachmentId).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(runtime.getOrphanAttachmentIds()).toEqual([])
    if (attachOk.attachmentId !== undefined) {
      const sha = attachOk.attachmentId.slice('sha256:'.length)
      const onDisk = await readFile(join(dir, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha))
      const readBack = await localAttachmentsStore.readImage({
        attachmentId: AttachmentId(attachOk.attachmentId),
        mediaType: 'image/webp',
        width: 1,
        height: 1,
        bytes: onDisk.length,
      })
      expect(Buffer.from(readBack.data).equals(onDisk)).toBe(true)
    }

    const syntheticPng2x2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGNQ6o77D8IMMAYARKYIKSA1ob0AAAAASUVORK5CYII=',
      'base64',
    )
    const attachOrphan = await runtime.attachMaskedView({
      observationId: obs2.windows[0]!.observationId,
      pngBytes: syntheticPng2x2,
      width: 2,
      height: 2,
      maskedVerified: true,
      expectedGeneration: runtime.getGrantGeneration(),
      logReference: async () => { throw new Error('session log write failed') },
    })
    expect(attachOrphan.stored).toBe(false)
    expect(runtime.getOrphanAttachmentIds()).toHaveLength(1)
    expect(runtime.getOrphanAttachmentIds()[0]).toMatch(/^sha256:[0-9a-f]{64}$/)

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
      tools: buildAssistToolSchemas('edit'),
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: taskText }] })],
    })) {
      if (chunk.type === 'text-delta') outChunks.push(chunk.text)
    }
    expect(outChunks.join('')).toBe('Department and contact filled in. Form not submitted.')
    expect(receivedRequests.length).toBe(1)

    /* 6. Revocation after submission during readback -> durable possibly-submitted + schema-valid unknown result!
       Before teardown completes, recoveryEligible is false (plan line 228). */
    const obs3 = await runtime.executeObserveApp('agent-owner-1')
    if (obs3.status !== 'observed') throw new Error('expected observed')
    nextEditOutcome = { outcome: 'revoked-after-submission', detail: 'user intervened during readback' }
    const edit3 = await runtime.executeProposeEdit('agent-owner-1', {
      toolCallId: 'tc-3',
      controlRef: obs3.windows[0]!.controls[0]!.controlRef,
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

  it('executes multi-turn DeepSeekAdapter tool loop across two windows with expectedWindowTitle/Document and defers teardownConfirmed until after Stop ACK', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-multiturn-key\n`,
      { mode: 0o600 },
    )
    await writeFile(join(home, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n')

    const seenToolNamesPerTurn: string[][] = []
    let turnNum = 0
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ name: string }>
          messages?: Array<{ role: string; content: unknown }>
        }
        seenToolNamesPerTurn.push((parsed.tools ?? []).map(t => t.name))
        turnNum += 1
        res.setHeader('content-type', 'text/event-stream')

        const sendEvents = (events: Array<Record<string, unknown>>) => {
          res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
        }

        const extractAllRefs = (): string[] => {
          const raw = JSON.stringify(parsed.messages ?? [])
          return [...raw.matchAll(/controlRef\\*":\\*"(ctrl_[0-9a-f]+)/g)].map(m => m[1]!)
        }

        if (turnNum === 1) {
          /* Turn 1: emit propose_edit for Window 0 using the actual opaque controlRef delivered in the initial observation! */
          const ref0 = extractAllRefs()[0] ?? ''
          sendEvents([
            { type: 'message_start', message: { id: 'msg_t1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'propose_edit', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: ref0, requestedValue: 'Community Services' }) } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ])
        } else if (turnNum === 2) {
          /* Turn 2: call observe_app to refresh permits & control refs after verified Window 0 edit. */
          sendEvents([
            { type: 'message_start', message: { id: 'msg_t2', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_2', name: 'observe_app', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ])
        } else if (turnNum === 3) {
          /* Turn 3: emit propose_edit for Window 1 using the fresh opaque controlRef from Turn 2's observe_app tool_result! */
          const allRefs = extractAllRefs()
          const ref1 = allRefs.at(-1) ?? ''
          sendEvents([
            { type: 'message_start', message: { id: 'msg_t3', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_3', name: 'propose_edit', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: ref1, requestedValue: 'Lin' }) } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ])
        } else {
          /* Turn 4: final assistant answer with no tool calls. */
          sendEvents([
            { type: 'message_start', message: { id: 'msg_t4', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Both fields updated and verified.' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ])
        }
      })
    })
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(() => new Promise<void>((resolve) => { httpServer.close(() => { resolve() }) }))
    const addr = httpServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('missing port')
    const canonicalEndpointUrl = `http://127.0.0.1:${String(addr.port)}/anthropic/v1/messages`

    const receivedEdits: Array<{
      windowIndex: number
      expectedWindowTitle: string
      expectedDocument: string
      controlIdentifier: string
      newValue: string
    }> = []
    const helper: AssistHelperBridge = {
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
        return { ok: true, fallbackToText: true, detail: 'text fallback' }
      },
      async proposeEdit(input) {
        receivedEdits.push({
          windowIndex: input.windowIndex,
          expectedWindowTitle: input.expectedWindowTitle,
          expectedDocument: input.expectedDocument,
          controlIdentifier: input.controlIdentifier,
          newValue: input.newValue,
        })
        return { outcome: 'verified', detail: 'readback matched' }
      },
    }

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.two-window',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
      }],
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
    const taskText = 'Fill both fixture fields'
    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    let teardownConfirmedBeforeStopAck: boolean | undefined

    const res = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-multiturn-1',
      agentId: 'agent-multiturn-1',
      policy,
      ticket: {
        ticketId: 'ticket-mt-1',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'Two Window Fixture',
        mode: 'edit',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper,
      onBeforeConfirmTeardown: async () => {
        /* While awaiting helper Stop ACK, teardownConfirmed MUST still be false on disk! */
        const snap = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
        teardownConfirmedBeforeStopAck = snap.status === 'ok'
          ? snap.tasks.find(t => t.sessionId === 'sess-multiturn-1')?.teardownConfirmed
          : undefined
      },
    })

    expect(res.text).toBe('Both fields updated and verified.')
    expect(res.verifiedEdits).toBe(2)
    expect(res.turns).toBe(4)
    expect(seenToolNamesPerTurn[0]).toEqual(['observe_app', 'point_to_control', 'propose_edit'])
    expect(receivedEdits).toEqual([
      {
        windowIndex: 0,
        expectedWindowTitle: '报名表草稿',
        expectedDocument: 'form.draft',
        controlIdentifier: 'fixture-dept-field',
        newValue: 'Community Services',
      },
      {
        windowIndex: 1,
        expectedWindowTitle: '联系人草稿',
        expectedDocument: 'contact.draft',
        controlIdentifier: 'fixture-contact-field',
        newValue: 'Lin',
      },
    ])
    expect(teardownConfirmedBeforeStopAck).toBe(false)
    const finalSnap = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
    expect(finalSnap.status).toBe('ok')
    if (finalSnap.status === 'ok') {
      expect(finalSnap.tasks.find(t => t.sessionId === 'sess-multiturn-1')?.teardownConfirmed).toBe(true)
    }

    /* Prove the real JsonlSessionPersistence log exists under _no-cwd/ and is readable by standard DSH APIs! */
    const readerCtx = new Context()
    await readerCtx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
    try {
      const listed = await readerCtx.sessionPersistence.list()
      expect(listed.some(entry => entry.header.id === 'sess-multiturn-1')).toBe(true)
      const handle = await readerCtx.sessionPersistence.open(SessionId('sess-multiturn-1'), 'read')
      try {
        expect(handle.header.agentPreset).toBe(DESKTOP_ASSIST_PRESET_ID)
        expect(handle.header.cwd).toBeUndefined()
        const { events } = await handle.read()
        expect(events.some(e => e.type === 'turn/start')).toBe(true)
        expect(events.some(e => e.type === 'tool/call')).toBe(true)
        const toolResults = events.filter(e => e.type === 'tool/result')
        expect(toolResults.length).toBeGreaterThanOrEqual(2)
        expect(toolResults.some(e => e.type === 'tool/result' && e.data.meta !== undefined)).toBe(true)
        expect(events.some(e => e.type === 'assistant/message')).toBe(true)
        expect(events.some(e => e.type === 'turn/end')).toBe(true)
      } finally {
        await handle.close()
      }
    } finally {
      await readerCtx.fiber.dispose()
    }

    /* Regression: truncated SSE stream MUST report ok: false (outcome: 'error'), NEVER ok: true! */
    const truncServer = createServer((_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m_t","model":"deepseek-flash","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
      res.end()
    })
    truncServer.listen(0, '127.0.0.1')
    await once(truncServer, 'listening')
    cleanups.push(() => new Promise<void>((resolve) => { truncServer.close(() => { resolve() }) }))
    const truncAddr = truncServer.address()
    if (truncAddr === null || typeof truncAddr === 'string') throw new Error('missing port')
    const truncEndpoint = `http://127.0.0.1:${String(truncAddr.port)}/anthropic/v1/messages`
    const truncPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: false,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: truncEndpoint,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route: truncRoute } = deriveVerifiedRoute(truncPolicy, {})
    const truncRes = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-trunc-1',
      policy: truncPolicy,
      ticket: {
        ticketId: 'ticket-trunc-1',
        issuedAtMs: Date.now(),
        taskText: 'Check truncated stream',
        taskTextDigest: createHash('sha256').update('Check truncated stream', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'Two Window Fixture',
        mode: 'guide',
        imagePolicy: 'text-only',
        route: truncRoute,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper,
    })
    expect(truncRes.ok).toBe(false)
    expect(truncRes.outcome).toBe('error')

    /* Verify callHelperJson refuses heartbeat and shutdown frames cleanly without parsing them as JSON replies. */
    const { open } = await import('node:fs/promises')
    const reqLen = new MonotonicChannelSequencer(2n, 1n)
      .encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify({ op: 'observe_app' }), 'utf8')).length

    const hbFile = join(home, 'hb-frame.bin')
    const seqHelper = new MonotonicChannelSequencer(1n, 1n)
    const hbFrame = seqHelper.encodeNext(ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from('{"ok":true,"windows":[]}'))
    await writeFile(hbFile, Buffer.concat([Buffer.alloc(reqLen), hbFrame]))
    const hbHandle = await open(hbFile, 'r+')
    cleanups.push(() => hbHandle.close())
    const workerSeq = new MonotonicChannelSequencer(2n, 1n)
    expect(() => callHelperJson(hbHandle.fd, workerSeq, { op: 'observe_app' })).toThrow(/heartbeat frame/)

    const sdFile = join(home, 'sd-frame.bin')
    const seqHelper2 = new MonotonicChannelSequencer(1n, 1n)
    const sdFrame = seqHelper2.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.from('{"ok":true,"windows":[]}'))
    await writeFile(sdFile, Buffer.concat([Buffer.alloc(reqLen), sdFrame]))
    const sdHandle = await open(sdFile, 'r+')
    cleanups.push(() => sdHandle.close())
    let shutdownNotified = false
    const workerSeq2 = new MonotonicChannelSequencer(2n, 1n)
    expect(() => callHelperJson(sdHandle.fd, workerSeq2, { op: 'observe_app' }, () => { shutdownNotified = true }))
      .toThrow(/shutdown frame/)
    expect(shutdownNotified).toBe(true)
  })

  it('blocks second model request and second edit immediately when session JSONL persistence flush fails after edit 1 (logloss12)', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-logloss-key\n`,
      { mode: 0o600 },
    )
    await writeFile(join(home, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n')

    let httpCalls = 0
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        const refMatch = /controlRef\\*":\\*"(ctrl_[0-9a-f]+)/.exec(bodyStr)
        const targetRef = refMatch?.[1] ?? 'ctrl_missing'
        httpCalls += 1
        res.setHeader('content-type', 'text/event-stream')
        const sendEvents = (events: Array<Record<string, unknown>>) => {
          res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
        }
        /* Emit BOTH propose_edit AND observe_app in the same response to verify multi-loss blocks post-failure reads too! */
        sendEvents([
          { type: 'message_start', message: { id: `msg_ll_${String(httpCalls)}`, model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_ll_${String(httpCalls)}`, name: 'propose_edit', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: targetRef, requestedValue: `Val-${String(httpCalls)}` }) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: `toolu_obs_${String(httpCalls)}`, name: 'observe_app', input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
          { type: 'content_block_stop', index: 1 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
          { type: 'message_stop' },
        ])
      })
    })
    await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', () => { r() }))
    cleanups.push(() => new Promise<void>(r => httpServer.close(() => { r() })))
    const port = (httpServer.address() as { port: number }).port
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.two-window',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
      }],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})

    let editCalls = 0
    let observeCalls = 0
    const helper: AssistHelperBridge = {
      async observeApp() {
        observeCalls += 1
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Case A',
            document: 'doc-a',
            isMain: true,
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'departmentField',
              staticLabel: 'Department',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: true,
              localValueSha256: createHash('sha256').update('', 'utf8').digest('hex'),
            }],
          }],
        }
      },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: 'text' } },
      async proposeEdit() {
        editCalls += 1
        if (editCalls === 1) {
          /* Sabotage sessions storage immediately after edit 1 so durable JSONL flush MUST fail before any 2nd request/edit! */
          await rm(join(home, 'sessions'), { recursive: true, force: true })
          await writeFile(join(home, 'sessions'), 'not-a-directory')
        }
        return { outcome: 'verified', detail: 'ok' }
      },
    }

    const res = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-logloss12',
      policy,
      ticket: {
        ticketId: 'ticket-logloss12',
        issuedAtMs: Date.now(),
        taskText: 'Fill Department and Contact',
        taskTextDigest: createHash('sha256').update('Fill Department and Contact', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'Two Window Fixture',
        mode: 'edit',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper,
    })

    expect(res.ok).toBe(false)
    expect(httpCalls).toBe(1)
    expect(editCalls).toBe(1)
    /* Must NOT issue a second observe_app after ENOTDIR even inside the same multi-call response! */
    expect(observeCalls).toBe(1)
  })

  it('enforces exact canonical tool schema equality in pre-dispatch guard and completes Pause + stale-seq-rejected + valid-seq Resume continuation', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-resume-key\n`,
      { mode: 0o600 },
    )
    await writeFile(join(home, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n')

    let httpTurn = 0
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        const refMatch = /controlRef\\*":\\*"(ctrl_[0-9a-f]+)/.exec(bodyStr)
        const targetRef = refMatch?.[1] ?? 'ctrl_missing'
        httpTurn += 1
        res.setHeader('content-type', 'text/event-stream')
        const sendEvents = (events: Array<Record<string, unknown>>) => {
          res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
        }
        if (httpTurn === 1) {
          /* First turn invokes point_to_control during which native Take over pauses the run. */
          sendEvents([
            { type: 'message_start', message: { id: 'msg_pr_1', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 10, output_tokens: 5 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_pr_1', name: 'point_to_control', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: targetRef, instruction: 'Look at this field' }) } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ])
          return
        }
        /* Resumed turn finishes cleanly with assistant guidance text! */
        sendEvents([
          { type: 'message_start', message: { id: 'msg_pr_2', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 15, output_tokens: 6 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Resumed and completed guidance.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } },
          { type: 'message_stop' },
        ])
      })
    })
    await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', () => { r() }))
    cleanups.push(() => new Promise<void>(r => httpServer.close(() => { r() })))
    const port = (httpServer.address() as { port: number }).port
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: false,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})

    /* 1. Exact canonical tool schema equality check in pre-dispatch guard (0 POSTs on mutated description/additionalProperties/enum). */
    const writer = await AssistActionsWriter.open(join(home, 'schema-guard.sqlite'), 100)
    cleanups.push(async () => { writer.close() })
    const dummyHelper: AssistHelperBridge = {
      async observeApp() { return { ok: true, revocationSeq: 1, secureReadsAttempted: 0, windows: [] } },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: 'ok' } },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: 'guide' } },
    }
    const rt = new DesktopAssistRuntime(policy, dummyHelper, writer)
    rt.consumeTicketForAgentSetup({
      ticketId: 't-schema',
      issuedAtMs: Date.now(),
      taskText: 'Check schema',
      taskTextDigest: createHash('sha256').update('Check schema', 'utf8').digest('hex'),
      targetPid: 4242,
      targetStartTimeMs: 1000,
      targetBundleId: 'dev.octopus.two-window',
      targetSigningTeam: 'adhoc',
      targetVersion: '1.0',
      appDisplayName: 'Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      route,
      observerHealthy: true,
      channelAuthDigest: 'digest',
    }, 'agent-schema', 'sess-schema').commit()
    const guard = rt.createPreDispatchGuard('12345678-1234-4123-8123-123456789abc', {
      expectedApiKey: 'managed-resume-key',
    })
    const validHeaders = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-api-key': 'managed-resume-key',
      'anthropic-version': '2023-06-01',
      'x-deepseek-harness-user-id': '12345678-1234-4123-8123-123456789abc',
      'x-deepseek-harness-session-id': 'sess-schema',
      'user-agent': 'octopus-assist-test/1.0',
    }
    const mutatedToolsBodies = [
      /* Altered description */
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
        tools: [
          { name: 'observe_app', description: 'MUTATED DESCRIPTION', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
          { name: 'point_to_control', description: 'Point to a control by opaque controlRef to guide the user.', input_schema: { type: 'object', properties: { controlRef: { type: 'string' }, instruction: { type: 'string' } }, required: ['controlRef', 'instruction'], additionalProperties: false } },
        ],
      }),
      /* additionalProperties: true */
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
        tools: [
          { name: 'observe_app', description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.', input_schema: { type: 'object', properties: {}, additionalProperties: true } },
          { name: 'point_to_control', description: 'Point to a control by opaque controlRef to guide the user.', input_schema: { type: 'object', properties: { controlRef: { type: 'string' }, instruction: { type: 'string' } }, required: ['controlRef', 'instruction'], additionalProperties: false } },
        ],
      }),
      /* Extra JSON-schema keyword (`enum`) */
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
        tools: [
          { name: 'observe_app', description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.', input_schema: { type: 'object', properties: {}, additionalProperties: false, enum: [{}] } },
          { name: 'point_to_control', description: 'Point to a control by opaque controlRef to guide the user.', input_schema: { type: 'object', properties: { controlRef: { type: 'string' }, instruction: { type: 'string' } }, required: ['controlRef', 'instruction'], additionalProperties: false } },
        ],
      }),
    ]
    for (const payload of mutatedToolsBodies) {
      expect(() => {
        guard({
          provider: ASSIST_APPROVED_PROVIDER_ID,
          model: ASSIST_APPROVED_MODEL_ID,
          url: endpointUrl,
          method: 'POST',
          attempt: 1,
          sessionId: 'sess-schema',
          headers: validHeaders,
          payload,
        })
      }).toThrow(/blocked altered tool (description|input_schema)/)
    }
    /* Reject missing tools, incomplete inventory (only observe_app), and duplicate tool names! */
    const inventoryMutations = [
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
      }),
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
        tools: [
          { name: 'observe_app', description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
        ],
      }),
      JSON.stringify({
        model: ASSIST_APPROVED_MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check schema' }] }],
        tools: [
          { name: 'observe_app', description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
          { name: 'observe_app', description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
        ],
      }),
    ]
    for (const payload of inventoryMutations) {
      expect(() => {
        guard({
          provider: ASSIST_APPROVED_PROVIDER_ID,
          model: ASSIST_APPROVED_MODEL_ID,
          url: endpointUrl,
          method: 'POST',
          attempt: 1,
          sessionId: 'sess-schema',
          headers: validHeaders,
          payload,
        })
      }).toThrow(/missing required mode-specific tool inventory|incomplete tool inventory|duplicate tool/)
    }

    /* 2. Pause -> stale Resume seq rejected -> valid Resume seq completes turn! */
    let capturedRuntime: DesktopAssistRuntime | undefined
    let staleResumeRejected = false
    let currentRevSeq = 1
    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: currentRevSeq,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Fixture Window',
            document: 'doc-a',
            isMain: true,
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'fixture-dept-field',
              staticLabel: 'Department',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: true,
              localValueSha256: createHash('sha256').update('', 'utf8').digest('hex'),
            }],
          }],
        }
      },
      async pointToControl() {
        if (capturedRuntime !== undefined && currentRevSeq === 1) {
          /* Native Take over pauses mid-tool at revSeq=2, stale revSeq=1 is rejected, then valid revSeq=2 resumes! */
          currentRevSeq = 2
          capturedRuntime.revokeAndPause(2)
          try {
            capturedRuntime.resumeFromNative(1)
          } catch {
            staleResumeRejected = true
          }
          setTimeout(() => {
            capturedRuntime?.resumeFromNative(2)
          }, 30)
        }
        return { ok: true, fallbackToText: true, detail: 'ok' }
      },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: 'guide' } },
    }

    const res = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-pause-resume',
      policy,
      ticket: {
        ticketId: 'ticket-pr-1',
        issuedAtMs: Date.now(),
        taskText: 'Guide me through the fixture',
        taskTextDigest: createHash('sha256').update('Guide me through the fixture', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'Two Window Fixture',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper,
      onRuntimeReady: (activeRt) => { capturedRuntime = activeRt },
    })

    expect(staleResumeRejected).toBe(true)
    expect(res.ok).toBe(true)
    expect(res.outcome).toBe('completed')
    expect(res.text).toBe('Resumed and completed guidance.')
    expect(httpTurn).toBe(2)
  })

  it('survives two Take over + Resume cycles during pending HTTP requests (immediate + delayed) with coalesced user observations and keeps teardownConfirmed false when owner-deferred', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.credentials.yaml'),
      `version: 1\nrefs:\n  ${ASSIST_APPROVED_CREDENTIAL_REF}: managed-http-resume-key\n`,
      { mode: 0o600 },
    )
    await writeFile(join(home, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n')

    let capturedRuntime: DesktopAssistRuntime | undefined
    let httpCalls = 0
    let currentRevSeq = 1

    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        httpCalls += 1
        if (httpCalls === 1) {
          /* Cycle 1: Pause AND IMMEDIATE Resume while HTTP #1 is still in-flight (before any assistant response!). */
          currentRevSeq = 2
          capturedRuntime?.revokeAndPause(2)
          capturedRuntime?.resumeFromNative(2)
          req.once('close', () => { if (!res.writableEnded) res.end() })
          return
        }
        if (httpCalls === 2) {
          /* Cycle 2: Pause AND DELAYED (80 ms) Resume while HTTP #2 is in-flight! */
          currentRevSeq = 3
          capturedRuntime?.revokeAndPause(3)
          setTimeout(() => {
            capturedRuntime?.resumeFromNative(3)
          }, 80)
          req.once('close', () => { if (!res.writableEnded) res.end() })
          return
        }
        /* Cycle 3: Completes cleanly after both adjacent coalesced observations! */
        res.setHeader('content-type', 'text/event-stream')
        const events: Array<Record<string, unknown>> = [
          { type: 'message_start', message: { id: 'msg_hr_3', model: ASSIST_APPROVED_MODEL_ID, usage: { input_tokens: 20, output_tokens: 8 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Completed after two HTTP pause-resume cycles.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
          { type: 'message_stop' },
        ]
        res.end(events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
      })
    })
    await new Promise<void>((r) => { httpServer.listen(0, '127.0.0.1', () => { r() }) })
    cleanups.push(() => new Promise<void>((r) => { httpServer.close(() => { r() }) }))
    const port = (httpServer.address() as { port: number }).port
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    const policy = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: false,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    const { route } = deriveVerifiedRoute(policy, {})
    let observeCalls = 0
    const helper: AssistHelperBridge = {
      async observeApp() {
        observeCalls += 1
        return {
          ok: true,
          revocationSeq: currentRevSeq,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: `Window obs ${String(observeCalls)}`,
            document: 'doc-a',
            controls: [],
          }],
        }
      },
      async pointToControl() { return { ok: true, fallbackToText: true, detail: 'ok' } },
      async proposeEdit() { return { outcome: 'refused-revoked', detail: 'guide' } },
    }

    const res = await runSealedAssistWorkerSession({
      dshHome: home,
      sessionId: 'sess-http-pause-resume',
      policy,
      deferTeardownConfirmationToOwner: true,
      ticket: {
        ticketId: 'ticket-http-pr',
        issuedAtMs: Date.now(),
        taskText: 'Guide across HTTP interruptions',
        taskTextDigest: createHash('sha256').update('Guide across HTTP interruptions', 'utf8').digest('hex'),
        targetPid: 4242,
        targetStartTimeMs: 1000,
        targetBundleId: 'dev.octopus.two-window',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        appDisplayName: 'Fixture',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'digest',
      },
      helper,
      onRuntimeReady: (rt) => { capturedRuntime = rt },
    })

    expect(res.ok).toBe(true)
    expect(res.outcome).toBe('completed')
    expect(res.text).toBe('Completed after two HTTP pause-resume cycles.')
    expect(observeCalls).toBe(3)
    expect(httpCalls).toBe(3)

    /* Because deferTeardownConfirmationToOwner=true, worker Stop ACK alone MUST NOT mark teardownConfirmed=true! */
    const snap = await readAssistActionsSnapshot(join(home, 'desktop-assist-actions.sqlite'), { hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks.find(t => t.sessionId === 'sess-http-pause-resume')?.teardownConfirmed).toBe(false)
    }
  })

  it('delivers worker_result BEFORE Stop on async socket bridge, bounds unresponsive peers, and lets post-revocation Stop win immediately', async () => {
    const dir = await makeTempDir()
    const sockPath = join(dir, 'bridge-order.sock')
    const { createServer: createNetServer, createConnection } = await import('node:net')
    const { openSync } = await import('node:fs')
    const seenOps: string[] = []
    let mode: 'ack-all' | 'silent' | 'shutdown-race' = 'ack-all'
    const srv = createNetServer((peer) => {
      const peerSeq = new MonotonicChannelSequencer(1n, 1n)
      let buf: Buffer = Buffer.alloc(0)
      peer.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
          const payloadLen = buf.readUInt32BE(14)
          if (buf.length < ASSIST_FRAME_HEADER_SIZE + payloadLen) return
          const meta = peerSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
          const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + payloadLen)
          buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + payloadLen)
          if (meta.frameType !== ASSIST_FRAME_TYPE_JSON) continue
          const req = JSON.parse(payload.toString('utf8')) as { op: string }
          seenOps.push(req.op)
          if (mode === 'silent') return
          if (mode === 'shutdown-race') {
            peer.write(peerSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0)))
            return
          }
          const reply = req.op === 'stop'
            ? { ok: true, revocationSeq: 2 }
            : { ok: true }
          peer.write(peerSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(reply), 'utf8')))
        }
      })
    })
    await new Promise<void>(r => srv.listen(sockPath, r))
    cleanups.push(() => new Promise<void>(r => srv.close(() => { r() })))

    const runWithRealSocket = async (
      scenario: 'ack-all' | 'silent' | 'shutdown-race',
      fn: (bridge: ReturnType<typeof createAsyncSocketHelperBridge>) => Promise<void>,
    ): Promise<void> => {
      mode = scenario
      const client = createConnection(sockPath)
      await new Promise<void>((res, rej) => {
        client.once('connect', res)
        client.once('error', rej)
      })
      const handle: unknown = Reflect.get(client, '_handle')
      const clientFd: unknown = typeof handle === 'object' && handle !== null ? Reflect.get(handle, 'fd') : undefined
      expect(typeof clientFd === 'number' && clientFd >= 0).toBe(true)
      const dupFd = openSync(`/dev/fd/${String(clientFd)}`, 'r+')
      client.destroy()
      const bridge = createAsyncSocketHelperBridge(dupFd, new MonotonicChannelSequencer(1n, 1n))
      try {
        await fn(bridge)
      } finally {
        bridge.close()
      }
    }

    /* 1. Normal completion delivers worker_result BEFORE stop and receives ACK on both! */
    seenOps.length = 0
    await runWithRealSocket('ack-all', async (bridge) => {
      await bridge.notifyWorkerResult({
        sessionId: 'sess-order-1',
        outcome: 'completed',
        verifiedEdits: 2,
        summary: 'Done',
      }, 500)
      const ack = await bridge.sendStopAndAwaitAck(500, 1)
      expect(ack.ok).toBe(true)
    })
    expect(seenOps).toEqual(['worker_result', 'stop'])

    /* 2. Silent unresponsive peer fails notifyWorkerResult within bounded timeout (never hangs 30s!). */
    const t0 = performance.now()
    await runWithRealSocket('silent', async (bridge) => {
      await expect(bridge.notifyWorkerResult({
        sessionId: 'sess-silent-1',
        outcome: 'completed',
        verifiedEdits: 0,
        summary: 'Silent peer',
      }, 120)).rejects.toThrow(/timed out/i)
    })
    expect(performance.now() - t0).toBeLessThan(1500)

    /* 3. Post-revocation FRAME_TYPE_SHUTDOWN immediately wins over pending notifyWorkerResult! */
    const t1 = performance.now()
    await runWithRealSocket('shutdown-race', async (bridge) => {
      await expect(bridge.notifyWorkerResult({
        sessionId: 'sess-stop-wins-1',
        outcome: 'completed',
        verifiedEdits: 0,
        summary: 'Late result',
      }, 2000)).rejects.toThrow(/shutdown/i)
    })
    expect(performance.now() - t1).toBeLessThan(500)
  })
})

/**
 * Keyless recorded-session replay suite for Octopus Desktop Assistance.
 * Every scenario executes the real restricted Cordis composition (`runSealedAssistWorkerSession`)
 * against a local loopback HTTP SSE model server driven from committed `session.v4.jsonl` fixtures
 * and deterministic temporary local helper fixtures — zero real credentials, zero real OS grants,
 * and zero hardcoded substitute implementations.
 * @module snapshots/desktop-assist/desktop-assist.snapshot
 */

import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { parseSessionLog, prepareSessionSnapshotFixtureForComparison } from '@deepseek-ai/dsh-llm-replay'
import { SessionId } from '@deepseek-ai/dsh-session'
import { streamSessionLogZip } from '@deepseek-ai/dsh-session-log-export'
import {
  fixtureContext,
  formatSystemPromptSnapshot,
  formatToolSchemasSnapshot,
  normalizeSessionSnapshots,
  normalizedSystemPrompts,
  normalizedToolSchemas,
  parseSnapshotManifest,
  redactSessionSnapshotIds,
  scrubSessionSnapshot,
  sessionFixtureName,
  sessionFixtureNames,
  sessionHeaderVersion,
} from '@deepseek-ai/dsh-session-snapshot'
import {
  ASSIST_APPROVED_MODEL_ID,
} from '../../packages/experimental/desktop-operation/src/assist-config.ts'
import {
  reconcileAssistActionOutcome,
} from '../../packages/experimental/desktop-operation/src/assist-actions-store.ts'
import {
  DESKTOP_ASSIST_PRESET_ID,
  type AssistHelperBridge,
  type DesktopAssistRuntime,
} from '../../packages/experimental/desktop-operation/src/assist-service.ts'
import {
  createTurnsFromCommittedSession,
  extractLiveControlRefs,
  extractRecordedTaskText,
  REPLAY_ANONYMOUS_USER_ID,
  REPLAY_MANAGED_API_KEY,
  runDesktopAssistReplayScenario,
  type DesktopAssistReplayRun,
  type RecordedModelTurn,
} from './replay-harness.ts'

const suiteRoot = fileURLToPath(new URL('./', import.meta.url))
const mode = process.env.DSH_SNAPSHOT ?? 'replay'

if (!['replay', 'refresh', 'record'].includes(mode)) {
  throw new Error(`Unknown desktop-assist snapshot mode: ${mode}`)
}

const RAW_SECRET_DEPT = 'SECRET-RAW-DEPT-VALUE-DO-NOT-LEAK'
const RAW_SECRET_CONTACT = 'SECRET-RAW-CONTACT-VALUE-DO-NOT-LEAK'
const REPLAY_PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const REPLAY_PNG_2X2_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAH3RFWHRDb21tZW50AEhFTFBFUi1NRVRBLVNUUklQLUNIRUNLraTTnAAAABFJREFUeJxjUOqO+w/CDDAGAESmCCkgNaG9AAAAAElFTkSuQmCC'

function extractInlineRequestImages(requestBody: string): Array<{ readonly media_type: string; readonly data: string }> {
  const out: Array<{ readonly media_type: string; readonly data: string }> = []
  JSON.parse(requestBody, (_k, val: unknown) => {
    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>
      if (rec.type === 'image' && typeof rec.source === 'object' && rec.source !== null) {
        const src = rec.source as Record<string, unknown>
        if (src.type === 'base64' && typeof src.media_type === 'string' && typeof src.data === 'string') {
          out.push({ media_type: src.media_type, data: src.data })
        }
      }
    }
    return val
  })
  return out
}

function extractZipMediaEntries(zipBytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(zipBytes)
  const entries = new Map<string, Buffer>()
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('desktop-assist replay: invalid ZIP (missing EOCD)')
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  let pos = cdOffset
  while (pos < cdOffset + cdSize) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('desktop-assist replay: invalid ZIP central directory')
    const compression = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (!name.startsWith('media/')) continue
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize)
    entries.set(name, compression === 0 ? Buffer.from(rawSlice) : inflateRawSync(rawSlice))
  }
  return entries
}

function sseMessage(
  turnId: number,
  blocks: readonly (
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'tool_use'; readonly name: string; readonly input: Record<string, unknown> }
  )[],
  outputTokens = 18,
): RecordedModelTurn {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: {
        id: `msg_script_${String(turnId)}`,
        model: ASSIST_APPROVED_MODEL_ID,
        usage: { input_tokens: 120, output_tokens: 1 },
      },
    },
  ]
  let hasTool = false
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
      events.push({ type: 'content_block_stop', index })
    } else {
      hasTool = true
      events.push({
        type: 'content_block_start',
        index,
        content_block: {
          type: 'tool_use',
          id: `toolu_script_${String(turnId)}_${String(index + 1)}`,
          name: block.name,
          input: {},
        },
      })
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      })
      events.push({ type: 'content_block_stop', index })
    }
  })
  events.push({
    type: 'message_delta',
    delta: { stop_reason: hasTool ? 'tool_use' : 'end_turn' },
    usage: { output_tokens: outputTokens },
  })
  events.push({ type: 'message_stop' })
  return { kind: 'sse', events }
}

function assertStrictWireInvariants(run: DesktopAssistReplayRun, sessionId: string, expectTextOnly: boolean): void {
  expect(run.capturedRequests.length).toBeGreaterThan(0)
  for (const req of run.capturedRequests) {
    expect(req.method).toBe('POST')
    expect(req.url).toBe('/anthropic/v1/messages')
    expect(req.headers['content-type']).toBe('application/json')
    expect(req.headers.accept).toBe('text/event-stream')
    expect(req.headers['anthropic-version']).toBe('2023-06-01')
    expect(req.headers['x-api-key']).toBe(REPLAY_MANAGED_API_KEY)
    expect(req.headers['x-deepseek-harness-user-id']).toBe(REPLAY_ANONYMOUS_USER_ID)
    expect(req.headers['x-deepseek-harness-session-id']).toBe(sessionId)
    expect(req.headers['anthropic-beta']).toBeUndefined()
    expect(req.headers['x-deepseek-harness-compact']).toBeUndefined()
    expect(req.body).not.toContain('"file_id"')
    expect(req.body).not.toContain(RAW_SECRET_DEPT)
    expect(req.body).not.toContain(RAW_SECRET_CONTACT)
    if (expectTextOnly) {
      expect(req.body).not.toContain('"type":"image"')
    }
  }
  expect(run.rawSessionLog).not.toContain(RAW_SECRET_DEPT)
  expect(run.rawSessionLog).not.toContain(RAW_SECRET_CONTACT)
  expect(run.rawSessionLog).not.toContain(REPLAY_MANAGED_API_KEY)
}

async function verifyOrRefreshSnapshot(options: {
  readonly scenarioName: string
  readonly headerPinScenario: string
  readonly run: DesktopAssistReplayRun
}): Promise<void> {
  const dir = join(suiteRoot, options.scenarioName)
  const pinDir = join(suiteRoot, options.headerPinScenario)
  const manifest = parseSnapshotManifest(await readFile(join(dir, 'snapshot.yml'), 'utf8'))
  const pinManifest = parseSnapshotManifest(await readFile(join(pinDir, 'snapshot.yml'), 'utf8'))
  const promptDir = join(suiteRoot, pinManifest.header?.systemPromptSource ?? options.headerPinScenario)
  const schemaDir = join(suiteRoot, pinManifest.header?.toolSchemasSource ?? options.headerPinScenario)
  expect(manifest.scenario).toBe(options.scenarioName)
  expect(manifest.profile).toBe('headless')

  const context = fixtureContext(options.run.stabilizedSessionLog)
  const prompts = normalizedSystemPrompts(options.run.stabilizedSessionLog, context)
  const schemas = normalizedToolSchemas(options.run.stabilizedSessionLog, context)
  expect(prompts.length).toBe(1)
  expect(schemas.length).toBe(1)
  const promptSnapshot = formatSystemPromptSnapshot(prompts[0]!)
  const schemaSnapshot = formatToolSchemasSnapshot(schemas[0]!)

  if (mode === 'refresh') {
    const prepared = scrubSessionSnapshot(prepareSessionSnapshotFixtureForComparison(options.run.stabilizedSessionLog))
    const redacted = redactSessionSnapshotIds([prepared])[0]
    if (redacted === undefined) {
      throw new Error(`desktop-assist snapshot: failed to redact ${options.scenarioName}`)
    }
    const version = sessionHeaderVersion(options.run.stabilizedSessionLog, 'desktop-assist writer')
    await writeFile(join(dir, sessionFixtureName(0, version)), redacted)
    if (manifest.header?.pin === true) {
      if (manifest.header.systemPromptSource === undefined) {
        await writeFile(join(dir, 'system-prompt.expected.md'), promptSnapshot)
      }
      if (manifest.header.toolSchemasSource === undefined) {
        await writeFile(join(dir, 'tool-schemas.expected.json'), schemaSnapshot)
      }
    }
  }

  const selected = sessionFixtureNames(await readdir(dir))
  expect(selected).toHaveLength(1)
  const fixture = await readFile(join(dir, selected[0]!), 'utf8')
  expect(
    normalizeSessionSnapshots([options.run.stabilizedSessionLog], context, { nativeWriterOutput: true }),
  ).toEqual(
    normalizeSessionSnapshots([fixture], fixtureContext(fixture), { nativeWriterOutput: true }),
  )
  expect(promptSnapshot).toBe(await readFile(join(promptDir, 'system-prompt.expected.md'), 'utf8'))
  expect(schemaSnapshot).toBe(await readFile(join(schemaDir, 'tool-schemas.expected.json'), 'utf8'))
}

async function resolveReplayInputs(
  scenarioName: string,
  defaultTask: string,
  refreshTurnProvider: (turnIndex: number, liveRequestBody: string) => RecordedModelTurn,
): Promise<{
  readonly taskText: string
  readonly turnProvider: (turnIndex: number, liveRequestBody: string) => RecordedModelTurn
}> {
  if (mode === 'refresh') {
    return { taskText: defaultTask, turnProvider: refreshTurnProvider }
  }
  const dir = join(suiteRoot, scenarioName)
  const selected = sessionFixtureNames(await readdir(dir))
  expect(selected, `${scenarioName}: missing committed session fixture`).toHaveLength(1)
  const fixture = await readFile(join(dir, selected[0]!), 'utf8')
  return {
    taskText: extractRecordedTaskText(fixture),
    turnProvider: createTurnsFromCommittedSession(fixture),
  }
}

describe.skipIf(mode === 'record')('desktop-assist keyless recorded-session replay', () => {
  it('replays Guide me single-Start flow with point_to_control, native Next, zero edits, and read-only reopen', async () => {
    const scenarioName = 'guide-me'
    let runtime: DesktopAssistRuntime | undefined
    let observeCount = 0
    let pointedCount = 0

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Where do I enter my department in the registration form?',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'point_to_control',
            input: { controlRef: refs[0] ?? 'ctrl_missing', instruction: 'Type your department here' },
          }])
        }
        if (turnIndex === 1) {
          return sseMessage(2, [{
            type: 'tool_use',
            name: 'observe_app',
            input: {},
          }])
        }
        return sseMessage(3, [{
          type: 'text',
          text: 'Department field is filled. Review the registration form before submitting.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        observeCount += 1
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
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
              isEmpty: observeCount === 1,
              localValueSha256: createHash('sha256').update(observeCount === 1 ? '' : RAW_SECRET_DEPT, 'utf8').digest('hex'),
            }],
          }],
        }
      },
      async pointToControl() {
        pointedCount += 1
        /* Simulate user pressing native Next on the helper bar after filling the highlighted field. */
        runtime?.grantNativeNext()
        return { ok: true, fallbackToText: false, detail: 'arrow highlight drawn on Department field' }
      },
      async proposeEdit() {
        throw new Error('proposeEdit must never be invoked in Guide me mode')
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-guide-me',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      helper,
      turnProvider,
      onRuntimeReady: (rt) => { runtime = rt },
      checkReadOnlyBeforeConfirm: true,
    })

    expect(run.result.ok).toBe(true)
    expect(run.result.outcome).toBe('completed')
    expect(run.result.verifiedEdits).toBe(0)
    expect(observeCount).toBe(2)
    expect(pointedCount).toBe(1)
    assertStrictWireInvariants(run, 'sess-replay-guide-me', true)

    /* Read-only history stays hidden before teardown confirmation and becomes visible read-only afterward. */
    expect(run.reopenBeforeConfirm?.policyResult.visible).toBe(false)
    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.header.agentPreset).toBe(DESKTOP_ASSIST_PRESET_ID)
    expect(run.reopenAfterConfirm.policyResult).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training Fixture',
    })
    expect(run.reopenAfterConfirm.sqliteSnapshot.status).toBe('ok')
    if (run.reopenAfterConfirm.sqliteSnapshot.status === 'ok') {
      expect(run.reopenAfterConfirm.sqliteSnapshot.tasks).toHaveLength(1)
      expect(run.reopenAfterConfirm.sqliteSnapshot.tasks[0]?.mode).toBe('guide')
      expect(run.reopenAfterConfirm.sqliteSnapshot.actions).toHaveLength(0)
    }

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'guide-me', run })
  })

  it('replays Do it for me single-Start two-window background edits with auto-continue and read-only reopen', async () => {
    const scenarioName = 'two-window-edit'
    let deptValue = RAW_SECRET_DEPT
    let contactValue = RAW_SECRET_CONTACT
    const appliedEdits: Array<{ windowIndex: number; controlIdentifier: string; newValue: string }> = []

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Enter Community Services on the form and Lin as the contact in the other window.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: refs[0] ?? 'ctrl_missing', requestedValue: 'Community Services' },
          }])
        }
        if (turnIndex === 1) {
          return sseMessage(2, [{
            type: 'tool_use',
            name: 'observe_app',
            input: {},
          }])
        }
        if (turnIndex === 2) {
          return sseMessage(3, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: refs[3] ?? 'ctrl_missing', requestedValue: 'Lin' },
          }])
        }
        return sseMessage(4, [{
          type: 'text',
          text: 'Department and contact filled in. Form not submitted.',
        }])
      },
    )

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
                isEmpty: deptValue === RAW_SECRET_DEPT,
                localValueSha256: createHash('sha256').update(deptValue, 'utf8').digest('hex'),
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
                isEmpty: contactValue === RAW_SECRET_CONTACT,
                localValueSha256: createHash('sha256').update(contactValue, 'utf8').digest('hex'),
              }],
            },
          ],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: false, detail: 'highlighted' }
      },
      async proposeEdit(input) {
        appliedEdits.push({
          windowIndex: input.windowIndex,
          controlIdentifier: input.controlIdentifier,
          newValue: input.newValue,
        })
        if (input.windowIndex === 0) deptValue = input.newValue
        if (input.windowIndex === 1) contactValue = input.newValue
        return { outcome: 'verified', detail: 'readback matched without focus change' }
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-two-window-edit',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      imagePolicy: 'text-only',
      helper,
      turnProvider,
      checkReadOnlyBeforeConfirm: true,
    })

    expect(run.result.ok).toBe(true)
    expect(run.result.outcome).toBe('completed')
    expect(run.result.verifiedEdits).toBe(2)
    expect(run.result.text).toBe('Department and contact filled in. Form not submitted.')
    expect(appliedEdits).toEqual([
      { windowIndex: 0, controlIdentifier: 'fixture-dept-field', newValue: 'Community Services' },
      { windowIndex: 1, controlIdentifier: 'fixture-contact-field', newValue: 'Lin' },
    ])
    assertStrictWireInvariants(run, 'sess-replay-two-window-edit', true)

    expect(run.reopenBeforeConfirm?.policyResult.visible).toBe(false)
    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.policyResult).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training Fixture',
    })
    expect(run.reopenAfterConfirm.sqliteSnapshot.status).toBe('ok')
    if (run.reopenAfterConfirm.sqliteSnapshot.status === 'ok') {
      expect(run.reopenAfterConfirm.sqliteSnapshot.actions).toHaveLength(2)
      expect(run.reopenAfterConfirm.sqliteSnapshot.actions.every(a => a.phase === 'verified')).toBe(true)
    }

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'two-window-edit', run })
  })

  it('replays focused-field refusal, takeover pause, stale Resume rejection, valid native Resume, and stale controlRef refusal', async () => {
    const scenarioName = 'refusal-and-interruption'
    let runtime: DesktopAssistRuntime | undefined
    let currentRevSeq = 1
    let staleResumeRejected = false
    let editAttempts = 0

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Fill Department with Community Services if unfocused.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          /* First attempt hits a focused field -> refused-focused -> pauses runtime. */
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: refs[0] ?? 'ctrl_missing', requestedValue: 'Community Services' },
          }])
        }
        if (turnIndex === 1) {
          /* After valid native Resume, attempt an intentionally stale ref first to prove rejection. */
          return sseMessage(2, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: 'ctrl_stale_ref', requestedValue: 'Should Be Declined' },
          }])
        }
        return sseMessage(3, [{
          type: 'text',
          text: 'Manual edit preserved. Task completed without overwriting your input.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: currentRevSeq,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: '报名表草稿',
            document: 'form.draft',
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'fixture-dept-field',
              staticLabel: '部门',
              enabled: true,
              focused: currentRevSeq === 1,
              editable: true,
              isEmpty: currentRevSeq === 1,
              localValueSha256: createHash('sha256').update(currentRevSeq === 1 ? '' : 'User Manual Entry', 'utf8').digest('hex'),
            }],
          }],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: true, detail: 'text' }
      },
      async proposeEdit() {
        editAttempts += 1
        /* Schedule native Resume after focused refusal pauses the task; first verify stale seq is rejected. */
        currentRevSeq = 2
        setTimeout(() => {
          if (runtime === undefined) return
          try {
            runtime.resumeFromNative(0)
          } catch {
            staleResumeRejected = true
          }
          runtime.resumeFromNative(2)
        }, 25)
        return { outcome: 'refused-focused', detail: 'target control has keyboard focus' }
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-refusal-interruption',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      imagePolicy: 'text-only',
      helper,
      turnProvider,
      onRuntimeReady: (rt) => { runtime = rt },
    })

    expect(run.result.ok).toBe(true)
    expect(run.result.outcome).toBe('completed')
    expect(run.result.verifiedEdits).toBe(0)
    expect(editAttempts).toBe(1)
    expect(staleResumeRejected).toBe(true)
    assertStrictWireInvariants(run, 'sess-replay-refusal-interruption', true)
    expect(run.rawSessionLog).toContain('Finish editing this field, then select Resume')
    expect(run.rawSessionLog).toContain('Edit declined')

    expect(run.reopenAfterConfirm.sqliteSnapshot.status).toBe('ok')
    if (run.reopenAfterConfirm.sqliteSnapshot.status === 'ok') {
      expect(run.reopenAfterConfirm.sqliteSnapshot.actions).toHaveLength(1)
      const action = run.reopenAfterConfirm.sqliteSnapshot.actions[0]!
      expect(action.phase).toBe('not-submitted')
      expect(reconcileAssistActionOutcome(action, 'succeeded', true, true)).toMatchObject({
        label: 'Edit not submitted',
        recoveryEligible: false,
      })
    }

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'two-window-edit', run })
  })

  it('replays revoked-after-submission unknown outcome, unconfirmed teardown hiding history, and recovery eligibility', async () => {
    const scenarioName = 'missing-ack-and-unknown'

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Enter Community Services in Department.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: refs[0] ?? 'ctrl_missing', requestedValue: 'Community Services' },
          }])
        }
        return sseMessage(2, [{
          type: 'text',
          text: 'The edit outcome is unknown because interruption arrived after submission. Please check the field.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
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
              localValueSha256: createHash('sha256').update('', 'utf8').digest('hex'),
            }],
          }],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: true, detail: 'text' }
      },
      async proposeEdit() {
        return { outcome: 'revoked-after-submission', detail: 'takeover arrived after AX setter submission' }
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-missing-ack-unknown',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      imagePolicy: 'text-only',
      helper,
      turnProvider,
    })

    /* Unresolved outcome keeps ok=false and omits confirmTeardown -> history stays hidden until confirmed! */
    expect(run.result.ok).toBe(false)
    expect(run.result.outcome).toBe('unresolved')
    expect(run.result.verifiedEdits).toBe(0)
    assertStrictWireInvariants(run, 'sess-replay-missing-ack-unknown', true)
    expect(run.rawSessionLog).toContain('Result unknown. Check the field')

    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.policyResult.visible).toBe(false)
    expect(run.reopenAfterConfirm.sqliteSnapshot.status).toBe('ok')
    if (run.reopenAfterConfirm.sqliteSnapshot.status === 'ok') {
      expect(run.reopenAfterConfirm.sqliteSnapshot.tasks[0]?.teardownConfirmed).toBe(false)
      expect(run.reopenAfterConfirm.sqliteSnapshot.actions).toHaveLength(1)
      const action = run.reopenAfterConfirm.sqliteSnapshot.actions[0]!
      expect(action.phase).toBe('possibly-submitted')
      expect(reconcileAssistActionOutcome(action, 'succeeded', false, true)).toMatchObject({
        label: 'Result unknown. Check the field',
        recoveryEligible: false,
      })
      expect(reconcileAssistActionOutcome(action, 'succeeded', true, true)).toMatchObject({
        label: 'Result unknown. Check the field',
        recoveryEligible: true,
      })
    }

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'two-window-edit', run })
  })

  it('replays text-only fallback when highlight space is too tight and image assistance is withheld', async () => {
    const scenarioName = 'text-only-fallback'
    let runtime: DesktopAssistRuntime | undefined

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Show me how to create a pivot table in the spreadsheet toolbar.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'point_to_control',
            input: { controlRef: refs[0] ?? 'ctrl_missing', instruction: 'Select Insert -> PivotTable' },
          }])
        }
        return sseMessage(2, [{
          type: 'text',
          text: 'Space is too tight for an overlay arrow. Open the Insert tab in the workbook window and choose PivotTable.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: '预算表.xlsx',
            document: 'budget.xlsx',
            controls: [{
              windowIndex: 0,
              role: 'AXButton',
              identifier: 'ribbon-insert-tab',
              staticLabel: 'Insert',
              enabled: true,
              focused: false,
              editable: false,
              isEmpty: false,
            }],
          }],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: true, detail: 'insufficient margin for arrow placement; text fallback' }
      },
      async proposeEdit() {
        throw new Error('proposeEdit forbidden in guide text-only fallback')
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-text-only-fallback',
      taskText,
      appDisplayName: 'Spreadsheet Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      policyOverrides: { imageAssistEnabled: true },
      helper,
      turnProvider,
      onRuntimeReady: (rt) => { runtime = rt },
    })

    expect(run.result.ok).toBe(true)
    expect(run.result.outcome).toBe('completed')
    assertStrictWireInvariants(run, 'sess-replay-text-only-fallback', true)

    /* Verify masked image attachment is refused under text-only task policy even when sealed policy allows images. */
    expect(runtime).toBeDefined()
    const attachAttempt = await runtime!.attachMaskedView({
      observationId: 'obs_text_only',
      pngBytes: Buffer.from([137, 80, 78, 71]),
      width: 10,
      height: 10,
      maskedVerified: true,
      expectedGeneration: runtime!.getGrantGeneration(),
      logReference: async () => {},
    })
    expect(attachAttempt.stored).toBe(false)
    expect(attachAttempt.reason).toBe('text-only mode')
    expect(run.reopenAfterConfirm.policyResult).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Spreadsheet Fixture',
    })

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'guide-me', run })
  })

  it('replays context-limit termination cleanly with zero retries or auxiliary title inference', async () => {
    const scenarioName = 'context-limit-end'

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Review all fields across the long registration form.',
      () => ({
        kind: 'http-error',
        status: 400,
        body: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'prompt is too long: maximum context length exceeded',
          },
        },
      }),
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: '长表单草稿',
            document: 'long-form.draft',
            controls: [{
              windowIndex: 0,
              role: 'AXTextField',
              identifier: 'fixture-dept-field',
              staticLabel: '部门',
              enabled: true,
              focused: false,
              editable: true,
              isEmpty: true,
            }],
          }],
        }
      },
      async pointToControl() {
        return { ok: true, fallbackToText: true, detail: 'text' }
      },
      async proposeEdit() {
        throw new Error('proposeEdit forbidden in guide mode')
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-context-limit-end',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'guide',
      imagePolicy: 'text-only',
      helper,
      turnProvider,
    })

    expect(run.result.ok).toBe(false)
    expect(run.result.outcome).toBe('error')
    expect(run.result.error).toMatch(/context length/i)
    /* Exactly 1 HTTP attempt — zero retries and zero auxiliary title-generation calls! */
    expect(run.capturedRequests).toHaveLength(1)
    assertStrictWireInvariants(run, 'sess-replay-context-limit-end', true)
    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.policyResult.visible).toBe(false)

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'guide-me', run })
  })

  it('replays single-Start masked-view two-crop guide flow with inline HTTP, LocalAttachmentStore, ZIP export, and read-only reopen byte equality', async () => {
    const scenarioName = 'masked-view-two-crops'
    let runtime: DesktopAssistRuntime | undefined
    let observeCount = 0
    const seenLimits: Array<{ readonly maxCropBytes: number; readonly maxCropPixels: number } | undefined> = []
    let storeImageBuffers: Buffer[] = []
    let storeImageMediaTypes: string[] = []
    let zipMediaBuffers: Buffer[] = []
    let requestImagesCacheFiles: string[] = []

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Check both masked views of the form and confirm which control is ready.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'point_to_control',
            input: { controlRef: refs[0] ?? 'ctrl_missing', instruction: 'Review step 1 cue' },
          }])
        }
        if (turnIndex === 1) {
          return sseMessage(2, [{
            type: 'tool_use',
            name: 'observe_app',
            input: {},
          }])
        }
        return sseMessage(3, [{
          type: 'text',
          text: 'Both masked views were verified under the single Start grant.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp(_targetPid, observeOpts) {
        observeCount += 1
        seenLimits.push(observeOpts?.imageLimits)
        const isFirst = observeCount === 1
        return {
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: '报名表草稿',
            document: 'masked-form.draft',
            controls: [{
              windowIndex: 0,
              role: 'AXButton',
              identifier: isFirst ? 'fixture-cue-1' : 'fixture-cue-2',
              staticLabel: isFirst ? '第一步提示' : '第二步提示',
              enabled: true,
              focused: false,
              editable: false,
              isEmpty: false,
            }],
          }],
          maskedView: {
            windowIndex: 0,
            revocationSeq: 1,
            width: isFirst ? 1 : 2,
            height: isFirst ? 1 : 2,
            pngBase64: isFirst ? REPLAY_PNG_1X1_B64 : REPLAY_PNG_2X2_B64,
          },
        }
      },
      async pointToControl() {
        runtime?.grantNativeNext()
        return { ok: true, fallbackToText: false, detail: 'highlighted cue 1' }
      },
      async proposeEdit() {
        throw new Error('proposeEdit must never be invoked in Guide me masked-view mode')
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-masked-two-crops',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'guide',
      imagePolicy: 'masked',
      policyOverrides: {
        imageAssistEnabled: true,
        maxCropBytes: 65_536,
        maxCropPixels: 16_384,
      },
      helper,
      turnProvider,
      onRuntimeReady: (rt) => { runtime = rt },
      onBeforeCleanup: async (dshHome, rawSessionLog) => {
        const homeFiles = await readdir(dshHome, { recursive: true })
        requestImagesCacheFiles = homeFiles.filter(f => f.includes('request-images'))
        const loggedRefs: ImageAttachmentRef[] = []
        for (const ev of parseSessionLog(rawSessionLog)) {
          if (ev.type === 'user/message') {
            for (const block of ev.data.content) {
              if (block.type === 'image') loggedRefs.push(block.attachment)
            }
          } else if (ev.type === 'tool/result') {
            for (const block of ev.data.message.content) {
              if (block.type === 'image') loggedRefs.push(block.attachment)
            }
          }
        }
        const exportCtx = new Context()
        await exportCtx.plugin(LocalAttachmentStore, { dshHome })
        try {
          storeImageBuffers = []
          storeImageMediaTypes = []
          for (const ref of loggedRefs) {
            const img = await exportCtx.attachments.readImage(ref)
            storeImageBuffers.push(Buffer.from(img.data))
            storeImageMediaTypes.push(ref.mediaType)
          }
          const zipStream = streamSessionLogZip(
            {
              sessionQuery: { traceSession: async () => { throw new Error('no descendants') } } as never,
              sessionPersistence: { open: async () => { throw new Error('no descendants') } } as never,
              attachments: exportCtx.attachments,
              sessions: undefined,
            },
            rawSessionLog,
            SessionId('sess-replay-masked-two-crops'),
            false,
            6,
            new AbortController().signal,
          )
          const zipBytes = new Uint8Array(await new Response(zipStream).arrayBuffer())
          zipMediaBuffers = [...extractZipMediaEntries(zipBytes).values()]
        } finally {
          await exportCtx.fiber.dispose()
        }
      },
    })

    expect(run.result.ok).toBe(true)
    expect(run.result.outcome).toBe('completed')
    expect(observeCount).toBe(2)
    expect(seenLimits).toEqual([
      { maxCropBytes: 65_536, maxCropPixels: 16_384 },
      { maxCropBytes: 65_536, maxCropPixels: 16_384 },
    ])
    expect(requestImagesCacheFiles).toEqual([])
    assertStrictWireInvariants(run, 'sess-replay-masked-two-crops', false)

    for (const req of run.capturedRequests) {
      expect(req.body).not.toContain(REPLAY_PNG_1X1_B64)
      expect(req.body).not.toContain(REPLAY_PNG_2X2_B64)
      expect(req.body).not.toContain('sha256:')
    }
    const req1Images = extractInlineRequestImages(run.capturedRequests[0]?.body ?? '')
    const req3Images = extractInlineRequestImages(run.capturedRequests[2]?.body ?? '')
    expect(req1Images).toHaveLength(1)
    expect(req3Images).toHaveLength(2)
    expect(req1Images[0]?.media_type).toMatch(/^image\/(webp|png)$/)
    expect(req3Images[0]?.data).toBe(req1Images[0]?.data)
    expect(req3Images[1]?.media_type).toMatch(/^image\/(webp|png)$/)
    expect(req3Images[1]?.data).not.toBe(req3Images[0]?.data)

    /* Verify exact byte equality across LocalAttachmentStore, ZIP export, and loopback HTTP wire payloads. */
    expect(storeImageBuffers).toHaveLength(2)
    expect(zipMediaBuffers).toHaveLength(2)
    for (let i = 0; i < 2; i += 1) {
      const httpImg = req3Images[i]
      const storedBuf = storeImageBuffers[i]
      expect(httpImg).toBeDefined()
      expect(storedBuf).toBeDefined()
      if (httpImg === undefined || storedBuf === undefined) throw new Error('missing image comparison buffer')
      expect(httpImg.media_type).toBe(storeImageMediaTypes[i])
      const httpBuf = Buffer.from(httpImg.data, 'base64')
      expect(storedBuf.equals(httpBuf)).toBe(true)
      expect(storedBuf.toString('latin1')).not.toContain('HELPER-META-STRIP-CHECK')
      expect(zipMediaBuffers.some(buf => buf.equals(httpBuf))).toBe(true)
    }

    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.header.agentPreset).toBe(DESKTOP_ASSIST_PRESET_ID)
    expect(run.reopenAfterConfirm.policyResult).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training Fixture',
    })

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: 'guide-me', run })
  })

  it('replays multi-turn voice follow-up with barge-in drain during verified edit, qualified perform_ui_action toggle, and high-impact requires-user-click refusal', async () => {
    const scenarioName = 'multi-turn-voice-ui-actions'
    let runtime: DesktopAssistRuntime | undefined
    let taskControls: {
      readonly triggerBargeInDrain: (turnSeq: number) => void
      readonly submitFollowupTurn: (event: {
        readonly turnSeq: number
        readonly supersedesTurnSeq?: number
        readonly text: string
        readonly inputModality: 'voice' | 'bar-text'
        readonly expectedRevocationSeq: number
        readonly resumeFromPaused: boolean
      }) => void
    } | undefined
    let deptFilled = false
    let optInChecked = false
    let uiActionClicks = 0
    let pointedCount = 0
    let settledEvents = 0
    let completedTurns = 0

    const { taskText, turnProvider } = await resolveReplayInputs(
      scenarioName,
      'Enter Outreach in the department field.',
      (turnIndex, body) => {
        const refs = extractLiveControlRefs(body)
        if (turnIndex === 0) {
          /* Turn 1: propose_edit on dept field (refs[0]) while barge-in drain fires mid-edit. */
          return sseMessage(1, [{
            type: 'tool_use',
            name: 'propose_edit',
            input: { controlRef: refs[0] ?? 'ctrl_missing', requestedValue: 'Outreach' },
          }])
        }
        if (turnIndex === 1) {
          /* Turn 2 step 1: toggle qualified checkbox (latest observation has 3 controls: dept, checkbox, submit -> refs[4]). */
          return sseMessage(2, [{
            type: 'tool_use',
            name: 'perform_ui_action',
            input: { controlRef: refs[4] ?? 'ctrl_missing', action: 'toggle', desiredChecked: true },
          }])
        }
        if (turnIndex === 2) {
          /* Turn 2 step 2: fresh observe_app after verified toggle. */
          return sseMessage(3, [{
            type: 'tool_use',
            name: 'observe_app',
            input: {},
          }])
        }
        if (turnIndex === 3) {
          /* Turn 2 step 3: attempt Submit button (refs[8]) -> firewall forces requires-user-click! */
          return sseMessage(4, [{
            type: 'tool_use',
            name: 'perform_ui_action',
            input: { controlRef: refs[8] ?? 'ctrl_missing', action: 'press' },
          }])
        }
        return sseMessage(5, [{
          type: 'text',
          text: 'Department filled and newsletter opt-in enabled. Submit requires your click and is highlighted.',
        }])
      },
    )

    const helper: AssistHelperBridge = {
      async observeApp() {
        return {
          ok: true,
          revocationSeq: settledEvents > 0 ? 2 : 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: '报名表草稿',
            document: 'file:///tmp/form.draft',
            controls: [
              {
                windowIndex: 0,
                role: 'AXTextField',
                identifier: 'fixture-dept-field',
                staticLabel: '部门',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: !deptFilled,
                localValueSha256: createHash('sha256').update(deptFilled ? RAW_SECRET_DEPT : '', 'utf8').digest('hex'),
              },
              {
                windowIndex: 0,
                role: 'AXCheckBox',
                identifier: 'fixture-optin-checkbox',
                staticLabel: 'Newsletter opt-in',
                enabled: true,
                focused: false,
                editable: false,
                isEmpty: true,
                checked: optInChecked,
                elementToken: 'el_cb_1',
              },
              {
                windowIndex: 0,
                role: 'AXButton',
                identifier: 'fixture-submit-btn',
                staticLabel: 'Submit',
                enabled: true,
                focused: false,
                editable: false,
                isEmpty: true,
                elementToken: 'el_sub_1',
              },
            ],
          }],
        }
      },
      async pointToControl() {
        pointedCount += 1
        return { ok: true, fallbackToText: false, detail: 'highlighted Submit button for user click' }
      },
      async proposeEdit() {
        /* Trigger non-revoking barge-in drain while edit is in flight -> edit MUST still verify cleanly! */
        taskControls?.triggerBargeInDrain(1)
        deptFilled = true
        return { outcome: 'verified', detail: 'department field verified before barge-in drain settled' }
      },
      async performUiAction(input) {
        uiActionClicks += 1
        expect(input.controlIdentifier).toBe('fixture-optin-checkbox')
        expect(input.action).toBe('toggle')
        expect(input.desiredChecked).toBe(true)
        optInChecked = true
        return { outcome: 'verified', detail: 'checkbox state verified as checked' }
      },
      async notifyTurnSettled(ev) {
        settledEvents += 1
        expect(ev.turnSeq).toBe(1)
        expect(ev.settledState).toBe('paused')
        expect(ev.settledReason).toBe('clean')
        runtime?.revokeAndPause(2, true)
        taskControls?.submitFollowupTurn({
          turnSeq: 2,
          supersedesTurnSeq: 1,
          text: 'Enable newsletter opt-in and click Submit.',
          inputModality: 'voice',
          expectedRevocationSeq: 2,
          resumeFromPaused: true,
        })
      },
      async notifyTurnCompleted(ev) {
        completedTurns += 1
        expect(ev.turnSeq).toBe(2)
        expect(ev.verifiedEdits).toBe(1)
        expect(ev.verifiedActions).toBe(1)
        runtime?.revokeAndTerminate()
      },
    }

    const run = await runDesktopAssistReplayScenario({
      sessionId: 'sess-replay-multi-turn-voice-ui',
      taskText,
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      imagePolicy: 'text-only',
      policyOverrides: {
        multiTurnEnabled: true,
        voiceInputEnabled: true,
        spokenFeedbackEnabled: true,
        uiActionsEnabled: true,
        uiActionAllowlist: [{
          bundleId: 'dev.octopus.two-window',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          action: 'toggle',
          controlRole: 'AXCheckBox',
          match: { controlIdentifier: 'fixture-optin-checkbox' },
        }],
      },
      helper,
      turnProvider,
      onRuntimeReady: (rt) => { runtime = rt },
      onTaskControlReady: (ctrls) => { taskControls = ctrls },
    })

    expect(run.result.verifiedEdits).toBe(1)
    expect(uiActionClicks).toBe(1)
    expect(pointedCount).toBe(1)
    expect(settledEvents).toBe(1)
    expect(completedTurns).toBe(1)
    assertStrictWireInvariants(run, 'sess-replay-multi-turn-voice-ui', true)

    const sqlite = run.reopenAfterConfirm.sqliteSnapshot
    expect(sqlite.status).toBe('ok')
    if (sqlite.status === 'ok') {
      expect(sqlite.unitVersion).toBe(4)
      expect(sqlite.actions).toHaveLength(3)
      const editRow = sqlite.actions.find(a => a.actionKind === 'edit')
      const verifiedUi = sqlite.actions.find(a => a.actionKind === 'ui_action' && a.phase === 'verified')
      const refusedUi = sqlite.actions.find(a => a.actionKind === 'ui_action' && a.phase === 'requires-user-click')
      expect(editRow?.phase).toBe('verified')
      expect(verifiedUi?.uiActionType).toBe('toggle')
      expect(verifiedUi?.desiredChecked).toBe(true)
      expect(refusedUi?.uiActionType).toBe('press')
      expect(reconcileAssistActionOutcome(refusedUi!, 'succeeded', true, true)).toMatchObject({
        label: 'Action requires your click',
        recoveryEligible: false,
      })
    }

    expect(run.reopenAfterConfirm.header.cwd).toBeUndefined()
    expect(run.reopenAfterConfirm.header.agentPreset).toBe(DESKTOP_ASSIST_PRESET_ID)
    expect(run.reopenAfterConfirm.policyResult).toEqual({
      visible: true,
      readOnly: true,
      displayTitle: 'Training Fixture',
    })

    await verifyOrRefreshSnapshot({ scenarioName, headerPinScenario: scenarioName, run })
  })
})

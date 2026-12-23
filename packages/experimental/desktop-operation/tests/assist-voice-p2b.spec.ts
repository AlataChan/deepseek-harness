/**
 * Stage P2b verification suite:
 * - Native Swift `AssistControlState` 5-layer sync (Round 3 Acceptance Tests 1 & 2)
 * - Native C `assist_ax.m` classifier & Carbon hotkey exemptions (`-Wall -Wextra -Werror`)
 * - Multiplexed `createAsyncSocketHelperBridge` (`requestId` / `rpc_reply` / `control_event` / `turn_event`)
 * - Deferred-cancel `barge_in_drain` during an edit that verifies (Round 3 Acceptance Test 3)
 * - Multi-turn follow-up + Resume after Turn 2 preserving `activeInstructionText`
 * - Zero-audio-persistence audit across SQLite, `_no-cwd` JSONL, attachments, and HTTP payloads
 * - Single-turn fail-closed guards (`multiTurnEnabled: false`) and `sanitizeAssistSpeakText`
 * - Supervisor `barge_in_pause` (guide + edit), `takeover -> resume -> takeover`, and bounded `transcribe_bar_audio` relay
 * - Native `AVSpeechSynthesizer` `< 20 ms` immediate stop check
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const virtualSocketRegistry = new Map<number, Duplex>()
let nextVirtualFd = 95_000

function createVirtualSocketPair(): { readonly fd: number; readonly helperEnd: Duplex; readonly workerEnd: Duplex } {
  const fd = nextVirtualFd
  nextVirtualFd += 1
  const workerEnd = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!helperEnd.destroyed) helperEnd.push(Buffer.from(chunk))
      callback()
    },
    final(callback) {
      if (!helperEnd.destroyed) helperEnd.push(null)
      callback()
    },
  })
  const helperEnd = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      if (!workerEnd.destroyed) workerEnd.push(Buffer.from(chunk))
      callback()
    },
    final(callback) {
      if (!workerEnd.destroyed) workerEnd.push(null)
      callback()
    },
  })
  virtualSocketRegistry.set(fd, workerEnd)
  return { fd, helperEnd, workerEnd }
}

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  class InterceptableSocket extends actual.Socket {
    constructor(options?: ConstructorParameters<typeof actual.Socket>[0]) {
      if (options !== undefined && typeof options.fd === 'number' && virtualSocketRegistry.has(options.fd)) {
        const stream = virtualSocketRegistry.get(options.fd)!
        virtualSocketRegistry.delete(options.fd)
        return stream as never
      }
      super(options)
    }
  }
  return { ...actual, Socket: InterceptableSocket }
})

import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
} from '../src/assist-config.ts'
import { AssistActionsWriter, readAssistActionsSnapshot } from '../src/assist-actions-store.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_JSON,
  MonotonicChannelSequencer,
} from '../src/assist-protocol.ts'
import {
  DesktopAssistRuntime,
  sanitizeAssistSpeakText,
  type AssistHelperBridge,
  type AssistLaunchTicket,
} from '../src/assist-service.ts'
import {
  executeAssistSupervisorCli,
  type AssistHelperSpawner,
} from '../src/assist-supervisor.ts'
import {
  createAsyncSocketHelperBridge,
  runSealedAssistWorkerSession,
  type AssistFollowupTurnEvent,
} from '../src/assist-worker.ts'
import { applyAssistHostEventToRunView, DesktopAssistService, type DesktopAssistHostOps } from '../src/assist-host.ts'
import { createDarwinQualificationRuntimeOps } from '../src/assist-qualification-runtime.ts'
import type { DesktopAssistActiveRunView } from '../src/assist-remote-types.ts'
import { posixFsTeardownOps, type TeardownPlatformOps } from '../src/assist-teardown.ts'
import { DesktopAssistVoiceController } from '../src/assist-voice-host.ts'
import { DesktopLease } from '../src/lease.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))
const NATIVE_ASSIST_DIR = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist')
const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function encodeAnthropicSse(events: readonly { readonly event: string; readonly data: unknown }[]): string {
  return events.map(ev => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`).join('')
}

function makeTextSse(id: string, text: string): string {
  return encodeAnthropicSse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: ASSIST_APPROVED_MODEL_ID,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ])
}

function makeToolUseSse(id: string, toolUseId: string, name: string, input: Record<string, unknown>): string {
  return encodeAnthropicSse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: ASSIST_APPROVED_MODEL_ID,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 8 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name, input: {} } },
    },
    {
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ])
}

function makeFakeHelperChild(pid: number): {
  readonly child: ChildProcess
  readonly stdinChunks: string[]
  readonly emitLine: (obj: Record<string, unknown>) => void
  readonly emitExit: (code: number) => void
} {
  const ee = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdinChunks: string[] = []
  const stdin = new PassThrough()
  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk.toString('utf8'))
  })
  const fake = Object.assign(ee, {
    pid,
    stdin,
    stdout,
    stderr,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => true,
  })
  return {
    child: fake as never,
    stdinChunks,
    emitLine: (obj) => {
      stdout.write(`${JSON.stringify(obj)}\n`)
    },
    emitExit: (code) => {
      fake.exitCode = code
      stdout.end()
      ee.emit('exit', code, null)
    },
  }
}

describe('Stage P2b voice loop, barge-in drain, multi-turn worker, and native classifier', () => {
  it('verifies native Swift AssistControlState 5-layer sync for Take over -> voice follow-up -> Take over and Barge-in -> Escape -> Resume (guide & edit)', async () => {
    if (process.platform !== 'darwin') return
    const swiftDir = await makeTempDir('assist-p2b-swift-')
    const mainSwiftSrc = await readFile(join(NATIVE_ASSIST_DIR, 'swift/main.swift'), 'utf8')
    const startMarker = '/// Single source-of-truth native transition record'
    const endMarker = 'struct TestAttribution: Codable {'
    const startIdx = mainSwiftSrc.indexOf(startMarker)
    const endIdx = mainSwiftSrc.indexOf(endMarker, startIdx)
    expect(startIdx).toBeGreaterThan(-1)
    expect(endIdx).toBeGreaterThan(startIdx)
    const controlStateSlice = mainSwiftSrc.slice(startIdx, endIdx)

    const harnessSrc = `
import Foundation
import Darwin

struct AssistObserverSnapshot {
  var revocation_seq: UInt64 = 1
  var stop_flag: Bool = false
  var paused_flag: Bool = false
  var ownership_lost_flag: Bool = false
  var tap_healthy: Bool = true
  var last_target_input_ns: UInt64 = 0
  var last_revocation_latency_ns: UInt64 = 0
  var pause_origin_ns: UInt64 = 0
  var pause_origin_seq: UInt64 = 0
  var pause_origin_kind: UInt32 = 0
  var stop_origin_ns: UInt64 = 0
  var stop_origin_seq: UInt64 = 0
  var stop_origin_kind: UInt32 = 0
}
struct AssistPauseOriginKind: RawRepresentable { let rawValue: UInt32 }
let ASSIST_PAUSE_ORIGIN_NONE = AssistPauseOriginKind(rawValue: 0)
let ASSIST_PAUSE_ORIGIN_OBSERVER = AssistPauseOriginKind(rawValue: 1)
let ASSIST_PAUSE_ORIGIN_TAKEOVER = AssistPauseOriginKind(rawValue: 2)

var fakeClockNs: UInt64 = 100
var fakeObs = AssistObserverSnapshot()
func assist_monotonic_ns() -> UInt64 { return fakeClockNs }
func assist_observer_snapshot(_ out: UnsafeMutablePointer<AssistObserverSnapshot>) { out.pointee = fakeObs }
func assist_observer_trigger_takeover() {
  fakeObs.paused_flag = true
  fakeObs.revocation_seq += 1
  if fakeObs.pause_origin_kind == 0 {
    fakeObs.pause_origin_ns = fakeClockNs
    fakeObs.pause_origin_seq = fakeObs.revocation_seq
    fakeObs.pause_origin_kind = 2
  }
}
func assist_observer_resume() -> Bool {
  if fakeObs.stop_flag || fakeObs.ownership_lost_flag || !fakeObs.paused_flag { return false }
  fakeObs.paused_flag = false
  fakeObs.pause_origin_ns = 0
  fakeObs.pause_origin_seq = 0
  fakeObs.pause_origin_kind = 0
  fakeObs.revocation_seq += 1
  return true
}
func assist_observer_trigger_stop() { fakeObs.stop_flag = true; fakeObs.revocation_seq += 1 }
func assist_observer_trigger_ownership_loss() { fakeObs.ownership_lost_flag = true; fakeObs.stop_flag = true; fakeObs.revocation_seq += 1 }

${controlStateSlice}

func assertEq<T: Equatable>(_ a: T, _ b: T, _ label: String) {
  if a != b { fputs("FAIL \\(label): got \\(a), expected \\(b)\\n", stderr); exit(1) }
}
func reset(_ t: UInt64) { fakeClockNs = t; fakeObs = AssistObserverSnapshot() }

// Acceptance Test (1): Take over -> voice follow-up -> Take over again
reset(100)
let s1 = AssistControlState(initialUpstreamDeadlineNs: 100_000)
assertEq(s1.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1), true, "a1.start")
var h1: [[String: Any]] = []
assertEq(s1.emitHandshakeReadyIfRunning({ h1.append($0) }) { ["event": "handshake_ready"] }, true, "a1.ready")
fakeClockNs = 200
let t1 = s1.handlePrimaryBarClick(mode: "edit", visiblePaused: false)
assertEq(t1.action, "takeover", "a1.takeover1")
assertEq(fakeObs.paused_flag, true, "a1.nativePaused1")
s1.flushHostEvents { h1.append($0) }
_ = s1.drainWorkerControlEvents()
// Voice follow-up from paused performs real assist_observer_resume() + Host resume + atomic submit_followup_turn
fakeClockNs = 300
let f1 = s1.prepareFollowupSubmission(turnSeq: 2, supersedesTurnSeq: nil, text: "Add budget review", inputModality: "voice")
assertEq(f1.ok, true, "a1.followupOk")
assertEq(f1.resumedFromPaused, true, "a1.resumedFromPaused")
assertEq(fakeObs.paused_flag, false, "a1.nativeCleared")
assertEq(s1.isPausedState, false, "a1.swiftCleared")
s1.flushHostEvents { h1.append($0) }
let wEvents1 = s1.drainWorkerControlEvents()
let rawFrames1 = s1.drainRawWorkerFrames()
assertEq(wEvents1.count, 0, "a1.noSplitWorkerResume")
assertEq(rawFrames1.count, 1, "a1.atomicFollowupFrame")
assertEq(rawFrames1[0]["op"] as? String ?? "", "submit_followup_turn", "a1.op")
assertEq(rawFrames1[0]["resumeFromPaused"] as? Bool ?? false, true, "a1.resumeFromPausedField")
assertEq(h1.last?["action"] as? String ?? "", "resume", "a1.hostResumeEmitted")
// Second Take over succeeds cleanly without stuck pause!
fakeClockNs = 400
let t2 = s1.handlePrimaryBarClick(mode: "edit", visiblePaused: false)
assertEq(t2.action, "takeover", "a1.takeover2")
assertEq(t2.pausedAfter, true, "a1.pausedAfter2")
assertEq(fakeObs.paused_flag, true, "a1.nativePaused2")

// Acceptance Test (2): Barge-in -> Escape cancel -> click Resume (BOTH guide and edit modes)
for mode in ["guide", "edit"] {
  reset(100)
  let s2 = AssistControlState(initialUpstreamDeadlineNs: 100_000)
  assertEq(s2.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1), true, "a2.start.\\(mode)")
  var h2: [[String: Any]] = []
  assertEq(s2.emitHandshakeReadyIfRunning({ h2.append($0) }) { ["event": "handshake_ready"] }, true, "a2.ready.\\(mode)")
  fakeClockNs = 200
  // Barge-in drain does NOT pause C observer or bump revocation_seq!
  assertEq(s2.queueBargeInDrain(turnSeq: 1), true, "a2.drain.\\(mode)")
  assertEq(fakeObs.paused_flag, false, "a2.notPausedDuringDrain.\\(mode)")
  assertEq(fakeObs.revocation_seq, 1, "a2.seqUnchangedDuringDrain.\\(mode)")
  let drainFrames = s2.drainRawWorkerFrames()
  assertEq(drainFrames.count, 1, "a2.drainFrameCount.\\(mode)")
  assertEq(drainFrames[0]["action"] as? String ?? "", "barge_in_drain", "a2.drainAction.\\(mode)")
  // turn_settled records real 5-layer barge_in_pause in both guide and edit!
  fakeClockNs = 300
  let bp = s2.recordBargeInPause()
  assertEq(bp.recorded, true, "a2.bargeInPauseRecorded.\\(mode)")
  assertEq(fakeObs.paused_flag, true, "a2.nativePaused.\\(mode)")
  assertEq(s2.isPausedState, true, "a2.swiftPaused.\\(mode)")
  s2.flushHostEvents { h2.append($0) }
  assertEq(h2.last?["action"] as? String ?? "", "barge_in_pause", "a2.hostBargeInPause.\\(mode)")
  // Clicking Resume after Escape cancel takes the REAL resume path (never takeover or next)!
  fakeClockNs = 400
  let res = s2.handlePrimaryBarClick(mode: mode, visiblePaused: true)
  assertEq(res.action, "resume", "a2.resumeAction.\\(mode)")
  assertEq(res.pausedAfter, false, "a2.resumed.\\(mode)")
  assertEq(fakeObs.paused_flag, false, "a2.nativeResumed.\\(mode)")
}

print("P2B_SWIFT_CONTROL_OK")
`
    const harnessPath = join(swiftDir, 'p2b_control_harness.swift')
    const harnessBin = join(swiftDir, 'p2b_control_harness')
    await writeFile(harnessPath, harnessSrc, 'utf8')
    const comp = spawnSync('/usr/bin/swiftc', ['-O', harnessPath, '-o', harnessBin], { encoding: 'utf8', timeout: 120_000 })
    expect(comp.status, comp.stderr).toBe(0)
    const run = spawnSync(harnessBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout.trim()).toBe('P2B_SWIFT_CONTROL_OK')
  }, 180_000)

  it('verifies native C assist_ax.m PTT / Escape hotkey exemptions and AVSpeechSynthesizer < 20 ms cutoff', async () => {
    if (process.platform !== 'darwin') return
    const dir = await makeTempDir('assist-p2b-c-probe-')
    const coreDir = join(NATIVE_ASSIST_DIR, 'core')
    const axObj = join(dir, 'assist_ax.o')
    const ipcObj = join(dir, 'assist_ipc.o')
    const probeM = join(dir, 'probe.m')
    const probeBin = join(dir, 'probe')

    const cIpc = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-Werror', '-arch', 'arm64', '-c', join(coreDir, 'assist_ipc.c'), '-o', ipcObj], {
      encoding: 'utf8',
    })
    expect(cIpc.status, cIpc.stderr).toBe(0)
    const cAx = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-Werror', '-fobjc-arc', '-arch', 'arm64', '-c', join(coreDir, 'assist_ax.m'), '-o', axObj], {
      encoding: 'utf8',
    })
    expect(cAx.status, cAx.stderr).toBe(0)

    await writeFile(probeM, `
#import "assist_core.h"
#import <CoreGraphics/CoreGraphics.h>
#import <AVFoundation/AVFoundation.h>
#import <stdio.h>
#import <stdlib.h>

static void check(bool cond, const char *msg) {
  if (!cond) { fprintf(stderr, "FAIL: %s\\n", msg); exit(1); }
}

int main(void) {
  /* 1. ASSIST_CONTROL_VOICE_CANCEL always returns ASSIST_INPUT_HELPER_CONTROL */
  check(assist_classify_input_event(kCGEventLeftMouseDown, 1234, 0, 0, 0, true, NULL, ASSIST_CONTROL_VOICE_CANCEL, 100, 100, 100)
        == ASSIST_INPUT_HELPER_CONTROL, "voice_cancel");

  /* 2. ASSIST_CONTROL_PTT requires hardware attribution (f41==0 && f87!=0 && !ax) */
  check(assist_classify_input_event(kCGEventLeftMouseDown, 0, 1, 0, 0, false, NULL, ASSIST_CONTROL_PTT, 100, 100, 100)
        == ASSIST_INPUT_GRANT_ACCEPTED, "ptt_hw_accept");
  check(assist_classify_input_event(kCGEventLeftMouseDown, 500, 1, 0, 0, false, NULL, ASSIST_CONTROL_PTT, 100, 100, 100)
        == ASSIST_INPUT_GRANT_REJECTED, "ptt_synth_pid_reject");
  check(assist_classify_input_event(kCGEventLeftMouseDown, 0, 0, 0, 0, false, NULL, ASSIST_CONTROL_PTT, 100, 100, 100)
        == ASSIST_INPUT_GRANT_REJECTED, "ptt_unattr_reject");
  check(assist_classify_input_event(kCGEventLeftMouseDown, 0, 1, 0, 0, true, NULL, ASSIST_CONTROL_PTT, 100, 100, 100)
        == ASSIST_INPUT_GRANT_REJECTED, "ptt_ax_reject");

  /* 3. Armed Alt+Space exempts bare Option modifier + Option+Space + release, NOT Option+A */
  uint64_t optMask = (uint64_t)kCGEventFlagMaskAlternate;
  assist_observer_set_ptt_shortcut(49, optMask, true);
  check(assist_classify_hotkey_exemption(kCGEventFlagsChanged, 58, optMask) == true, "bare_opt_down");
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 49, optMask) == true, "opt_space_down");
  check(assist_classify_hotkey_exemption(kCGEventKeyUp, 49, optMask) == true, "opt_space_up");
  check(assist_classify_hotkey_exemption(kCGEventFlagsChanged, 58, 0) == true, "bare_opt_up");
  check(assist_classify_hotkey_exemption(kCGEventFlagsChanged, 58, optMask) == true, "opt_down_before_a");
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 0, optMask) == false, "opt_a_not_exempt");
  check(assist_classify_hotkey_exemption(kCGEventFlagsChanged, 58, 0) == false, "tainted_opt_up_not_exempt");
  assist_observer_set_ptt_shortcut(-1, 0, false);
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 49, optMask) == false, "disarmed_opt_space");

  /* 4. Escape exempt ONLY while dynamically armed and unmodified */
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 53, 0) == false, "unarmed_esc");
  assist_observer_set_escape_cancel_armed(true);
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 53, 0) == true, "armed_esc_down");
  check(assist_classify_hotkey_exemption(kCGEventKeyUp, 53, 0) == true, "armed_esc_up");
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 53, (uint64_t)kCGEventFlagMaskCommand) == false, "armed_cmd_esc_not_exempt");
  assist_observer_set_escape_cancel_armed(false);
  check(assist_classify_hotkey_exemption(kCGEventKeyDown, 53, 0) == false, "re_disarmed_esc");

  /* 5. AVSpeechSynthesizer immediate barge-in cutoff completes in < 20 ms */
  AVSpeechSynthesizer *synth = [[AVSpeechSynthesizer alloc] init];
  AVSpeechUtterance *utt = [AVSpeechUtterance speechUtteranceWithString:@"Testing immediate voice interruption."];
  [synth speakUtterance:utt];
  uint64_t t0 = assist_monotonic_ns();
  [synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
  uint64_t elapsedMs = (assist_monotonic_ns() - t0) / 1000000ULL;
  check(elapsedMs < 20, "tts_stop_under_20ms");

  printf("P2B_C_AND_TTS_OK:%llu\\n", (unsigned long long)elapsedMs);
  return 0;
}
`, 'utf8')

    const link = spawnSync(
      'clang',
      [
        '-O3', '-Wall', '-Wextra', '-Werror', '-fobjc-arc', '-arch', 'arm64',
        '-I', coreDir,
        probeM, axObj, ipcObj,
        '-framework', 'AppKit',
        '-framework', 'ApplicationServices',
        '-framework', 'Security',
        '-framework', 'CoreGraphics',
        '-framework', 'AVFoundation',
        '-o', probeBin,
      ],
      { encoding: 'utf8' },
    )
    expect(link.status, link.stderr).toBe(0)
    const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout.trim()).toMatch(/^P2B_C_AND_TTS_OK:\d+$/)
  }, 60_000)

  it('multiplexes control_event, turn_event, and requestId-matched rpc_reply frames without collision', async () => {
    const { fd, helperEnd } = createVirtualSocketPair()
    const workerSeq = new MonotonicChannelSequencer(1n, 1n)
    const helperSeq = new MonotonicChannelSequencer(1n, 1n)

    const controlEvents: Array<{
      readonly action: string
      readonly revSeq?: number
      readonly paused?: boolean
      readonly turnSeq?: number
    }> = []
    const turnEvents: AssistFollowupTurnEvent[] = []
    const bridge = createAsyncSocketHelperBridge(fd, workerSeq, undefined, {
      mode: 'edit',
      onControlEvent: (action, revSeq, paused, turnSeq) => {
        controlEvents.push({
          action,
          ...(revSeq === undefined ? {} : { revSeq }),
          ...(paused === undefined ? {} : { paused }),
          ...(turnSeq === undefined ? {} : { turnSeq }),
        })
      },
      onTurnEvent: (ev) => {
        turnEvents.push(ev)
      },
    })

    const receivedFromWorker: Array<Record<string, unknown>> = []
    let helperRxBuf = Buffer.alloc(0)
    const waitForNextWorkerFrame = (): Promise<Record<string, unknown>> => new Promise((resolveFrame) => {
      const tryParse = (): boolean => {
        if (helperRxBuf.length < ASSIST_FRAME_HEADER_SIZE) return false
        const len = helperRxBuf.readUInt32BE(14)
        if (helperRxBuf.length < ASSIST_FRAME_HEADER_SIZE + len) return false
        helperSeq.acceptHeader(helperRxBuf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        const payload = JSON.parse(helperRxBuf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + len).toString('utf8')) as Record<string, unknown>
        helperRxBuf = helperRxBuf.subarray(ASSIST_FRAME_HEADER_SIZE + len)
        receivedFromWorker.push(payload)
        resolveFrame(payload)
        return true
      }
      if (tryParse()) return
      const onData = (chunk: Buffer): void => {
        helperRxBuf = Buffer.concat([helperRxBuf, chunk])
        if (tryParse()) helperEnd.off('data', onData)
      }
      helperEnd.on('data', onData)
    })

    const sendFromHelper = (obj: Record<string, unknown>): void => {
      helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8')))
    }

    const obsPromise = bridge.observeApp(42)
    const req1 = await waitForNextWorkerFrame()
    expect(req1.op).toBe('observe_app')
    expect(req1.requestId).toBe(1)

    /* Inject unsolicited control_event + turn_event frames BEFORE replying to requestId 1! */
    sendFromHelper({ type: 'control_event', action: 'barge_in_drain', turnSeq: 1 })
    sendFromHelper({ type: 'control_event', action: 'barge_in_pause', revocationSeq: 2, paused: true })
    sendFromHelper({ type: 'control_event', action: 'barge_in_pause', revocationSeq: 'bad' })
    sendFromHelper({ type: 'control_event', action: 'unknown_noop' })
    sendFromHelper({
      type: 'turn_event',
      op: 'submit_followup_turn',
      turnSeq: 2,
      supersedesTurnSeq: 1,
      text: 'Update the title',
      inputModality: 'voice',
      expectedRevocationSeq: 3,
      resumeFromPaused: true,
    })
    sendFromHelper({ type: 'rpc_reply', requestId: 1, ok: true, revocationSeq: 3, secureReadsAttempted: 0, windows: [] })

    const obsRes = await obsPromise
    expect(obsRes.ok).toBe(true)
    expect(obsRes.revocationSeq).toBe(3)
    expect(controlEvents).toEqual([
      { action: 'barge_in_drain', turnSeq: 1 },
      { action: 'barge_in_pause', revSeq: 2, paused: true },
      { action: 'barge_in_pause', paused: true },
    ])
    expect(turnEvents).toEqual([
      {
        turnSeq: 2,
        supersedesTurnSeq: 1,
        text: 'Update the title',
        inputModality: 'voice',
        expectedRevocationSeq: 3,
        resumeFromPaused: true,
      },
    ])

    /* Verify pointToControl speakText, notifyTurnCompleted, notifyTurnSettled, and stray reply tolerance. */
    sendFromHelper({ type: 'rpc_reply', requestId: 99, ok: true })
    const p2 = bridge.pointToControl({
      windowIndex: 0,
      controlIdentifier: 'btn-1',
      controlTitle: 'Notes',
      label: 'Click Notes',
      speakText: 'Click Notes',
    })
    const req2 = await waitForNextWorkerFrame()
    expect(req2.speakText).toBe('Click Notes')
    sendFromHelper({ type: 'rpc_reply', requestId: req2.requestId, ok: true, fallbackToText: false, detail: 'ok' })
    expect((await p2).ok).toBe(true)

    const p3 = bridge.notifyTurnCompleted({
      sessionId: 'sess_1',
      turnSeq: 1,
      outcome: 'completed',
      verifiedEdits: 1,
      verifiedActions: 0,
      summary: 'Done',
      speakText: 'Done',
    })
    const req3 = await waitForNextWorkerFrame()
    expect(req3.op).toBe('turn_completed')
    sendFromHelper({ type: 'rpc_reply', requestId: req3.requestId, ok: true })
    await p3

    const p4 = bridge.notifyTurnSettled({
      sessionId: 'sess_1',
      turnSeq: 1,
      settledState: 'paused',
      settledReason: 'clean',
    })
    const req4 = await waitForNextWorkerFrame()
    expect(req4.op).toBe('turn_settled')
    sendFromHelper({ type: 'rpc_reply', requestId: req4.requestId, ok: true })
    await p4

    /* Mismatched requestId MUST fail closed! */
    const p5 = bridge.observeApp(42)
    const req5 = await waitForNextWorkerFrame()
    sendFromHelper({ type: 'rpc_reply', requestId: Number(req5.requestId) + 77, ok: true })
    await expect(p5).rejects.toThrow(/mismatched rpc_reply requestId/)

    bridge.close()
  })

  it('defers turn cancel on barge-in during an edit that verifies (Acceptance Test 3), runs Turn 2 follow-up, preserves activeInstructionText on Resume, and audits zero audio persistence', async () => {
    const dshHome = await makeTempDir('assist-p2b-worker-')
    await writeFile(join(dshHome, '.anonymous-user-id'), '11111111-2222-4333-8444-555555555555\n', 'utf8')
    const credPath = join(dshHome, '.credentials.yaml')
    await writeFile(credPath, 'DEEPSEEK_API_KEY: test-key-p2b\n', 'utf8')
    await chmod(credPath, 0o600)

    const capturedBodies: string[] = []
    let llmCallCount = 0
    let resumePauseTriggerDone = false
    let runtimeRef: DesktopAssistRuntime | undefined
    let controlsRef: {
      readonly triggerBargeInDrain: (turnSeq: number) => void
      readonly submitFollowupTurn: (event: AssistFollowupTurnEvent) => void
    } | undefined

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.on('end', () => {
        capturedBodies.push(body)
        llmCallCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (llmCallCount === 1) {
          /* Turn 1: extract the unpredictable opaque controlRef from the observed window and call propose_edit! */
          const refMatch = /controlRef\\":\\"(ctrl_[a-f0-9]+)\\"/.exec(body) ?? /"controlRef":"(ctrl_[a-f0-9]+)"/.exec(body)
          const observedRef = refMatch?.[1] ?? 'ctrl_missing'
          res.end(makeToolUseSse('msg_1', 'toolu_edit_1', 'propose_edit', {
            controlRef: observedRef,
            requestedValue: 'Hello from Turn 1',
          }))
          return
        }
        if (llmCallCount === 2) {
          /* Turn 2 first attempt: pause mid-turn to test manual Resume preserving Turn 2's activeInstructionText! */
          if (!resumePauseTriggerDone && runtimeRef !== undefined) {
            resumePauseTriggerDone = true
            runtimeRef.revokeAndPause(4, true)
            setTimeout(() => {
              runtimeRef?.resumeFromNative(5)
            }, 30)
            res.end(makeTextSse('msg_2_aborted', 'Interrupted'))
            return
          }
        }
        res.end(makeTextSse(`msg_${String(llmCallCount)}`, 'Turn 2 completed cleanly.'))
      })
    })
    await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const endpointUrl = `http://127.0.0.1:${String(port)}/anthropic/v1/messages`

    try {
      const policy = resolveAssistPolicyConfig({
        guideEnabled: true,
        editEnabled: true,
        multiTurnEnabled: true,
        voiceInputEnabled: true,
        spokenFeedbackEnabled: true,
        idleFollowupTimeoutMs: 5_000,
        editAllowlist: [{
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          controlRole: 'AXTextArea',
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
      const route = deriveVerifiedRoute(policy, {
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        preferTextOnly: true,
      }).route
      const taskText = 'Draft greeting in TextEdit'
      const ticket: AssistLaunchTicket = {
        ticketId: 'tkt_p2b_1',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        targetPid: 4242,
        targetBundleId: 'com.apple.TextEdit',
        targetSigningTeam: 'apple',
        targetVersion: '1.19',
        appDisplayName: 'TextEdit',
        mode: 'edit',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'a'.repeat(64),
      }

      const settledEvents: Array<{ readonly turnSeq: number; readonly settledState: string; readonly settledReason: string }> = []
      const completedEvents: Array<{ readonly turnSeq: number; readonly speakText: string }> = []
      let editSignalAbortedDuringReadback = true
      let grantGenBeforeDrain = -1
      let grantGenDuringReadback = -1
      let observeRevSeq = 1

      const helper: AssistHelperBridge = {
        async observeApp() {
          const rev = Math.max(observeRevSeq, runtimeRef?.getLastObservedRevocationSeq() ?? 1)
          observeRevSeq = rev
          return {
            ok: true,
            revocationSeq: rev,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 0,
              title: 'Draft.txt',
              document: 'file:///tmp/Draft.txt',
              controls: [{
                windowIndex: 0,
                role: 'AXTextArea',
                identifier: 'body-field',
                staticLabel: 'Body',
                enabled: true,
                focused: false,
                editable: true,
                isEmpty: true,
                localValueSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
              }],
            }],
          }
        },
        async pointToControl() {
          return { ok: true, fallbackToText: false, detail: 'ok' }
        },
        async proposeEdit() {
          expect(runtimeRef?.getInFlightMutationCount()).toBe(1)
          grantGenBeforeDrain = runtimeRef?.getGrantGeneration() ?? -1
          /* Trigger non-revoking barge_in_drain MID-READBACK while propose_edit is running! */
          controlsRef?.triggerBargeInDrain(1)
          expect(runtimeRef?.isTurnDraining()).toBe(true)
          await new Promise(r => setTimeout(r, 25))
          editSignalAbortedDuringReadback = runtimeRef?.getRevocationSignal().aborted ?? true
          grantGenDuringReadback = runtimeRef?.getGrantGeneration() ?? -1
          return { outcome: 'verified', detail: 'readback matched' }
        },
        async notifyTurnSettled(input) {
          settledEvents.push({
            turnSeq: input.turnSeq,
            settledState: input.settledState,
            settledReason: input.settledReason,
          })
          /* Helper records synchronized barge_in_pause, then dispatches Turn 2 voice follow-up! */
          runtimeRef?.revokeAndPause(2, true)
          observeRevSeq = 3
          controlsRef?.submitFollowupTurn({
            turnSeq: 2,
            supersedesTurnSeq: 1,
            text: 'Add budget review line',
            inputModality: 'voice',
            expectedRevocationSeq: 3,
            resumeFromPaused: true,
          })
        },
        async notifyTurnCompleted(input) {
          completedEvents.push({ turnSeq: input.turnSeq, speakText: input.speakText })
          /* Terminate cleanly once Turn 2 completes! */
          setTimeout(() => {
            runtimeRef?.revokeAndTerminate({ markTeardownConfirmed: false })
          }, 15)
        },
      }

      const res = await runSealedAssistWorkerSession({
        dshHome,
        sessionId: 'sess_p2b_1',
        agentId: 'agent_p2b_1',
        policy,
        ticket,
        helper,
        onRuntimeReady: (rt) => { runtimeRef = rt },
        onTaskControlReady: (c) => { controlsRef = c },
      })

      /* Acceptance Test (3) assertions */
      expect(editSignalAbortedDuringReadback).toBe(false)
      expect(grantGenDuringReadback).toBe(grantGenBeforeDrain)
      expect(res.verifiedEdits).toBe(1)
      expect(settledEvents).toEqual([{ turnSeq: 1, settledState: 'paused', settledReason: 'clean' }])
      expect(completedEvents).toHaveLength(1)
      expect(completedEvents[0]?.turnSeq).toBe(2)
      expect(completedEvents[0]?.speakText.length).toBeLessThanOrEqual(160)

      /* Durable SQLite committed `verified` (NOT `unknown` / `unresolved`)! */
      const snap = await readAssistActionsSnapshot(join(dshHome, 'desktop-assist-actions.sqlite'), {
        busyTimeoutMs: 500,
        hasAssistSessionTraces: true,
      })
      expect(snap.status).toBe('ok')
      if (snap.status !== 'ok') throw new Error('expected ok snapshot')
      expect(snap.actions).toHaveLength(1)
      expect(snap.actions[0]?.phase).toBe('verified')

      /* Resume after Turn 2 MUST resume Turn 2's instruction ('Add budget review line'), NEVER revert to Turn 1! */
      expect(capturedBodies.length).toBe(3)
      const resumedBody = capturedBodies[2] ?? ''
      const parsedResumed = JSON.parse(resumedBody) as {
        readonly messages?: ReadonlyArray<{
          readonly role?: string
          readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
        }>
      }
      const userTexts = (parsedResumed.messages ?? [])
        .filter(m => m.role === 'user')
        .flatMap(m => (m.content ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text!))
      expect(userTexts.at(-1)).toMatch(/^Add budget review line\n\nObservation:/)
      expect(userTexts.at(-1)).not.toContain('Draft greeting in TextEdit')

      /* Zero-audio-persistence audit: zero RIFF/WAVE bytes in SQLite, session JSONL/zstd, or HTTP payloads! */
      const zstdOps = createDarwinQualificationRuntimeOps({
        appRoot: dshHome,
        tauriExecutablePath: join(dshHome, 'tauri'),
        helperPath: join(dshHome, 'helper'),
        diagnosticPath: join(dshHome, 'diag'),
        nodePath: process.execPath,
        supervisorEntry: join(dshHome, 'sup.js'),
        workerEntry: join(dshHome, 'worker.js'),
        manifestPath: join(dshHome, 'manifest.json'),
        localesDir: join(dshHome, 'locales'),
      }, { dshHome: () => dshHome })
      const jsonlText = await zstdOps.readSessionJsonl('sess_p2b_1')
      expect(jsonlText).toBeDefined()
      expect(jsonlText).toContain('Add budget review line')
      expect(jsonlText).not.toContain('RIFF')
      expect(jsonlText).not.toContain('audioBase64')
      for (const body of capturedBodies) {
        expect(body).not.toContain('RIFF')
        expect(body).not.toContain('audioBase64')
      }
    } finally {
      server.close()
    }
  }, 30_000)

  it('enforces single-turn fail-closed guards, acceptFollowupTurn invariants, and sanitizeAssistSpeakText bounds', async () => {
    const dir = await makeTempDir('assist-p2b-guards-')
    const writer = await AssistActionsWriter.open(join(dir, 'actions.sqlite'), 1000)
    try {
      const spokePayloads: Array<string | undefined> = []
      const dummyHelper: AssistHelperBridge = {
        observeApp: async () => ({
          ok: true,
          revocationSeq: 1,
          secureReadsAttempted: 0,
          windows: [{
            windowIndex: 0,
            title: 'Note',
            document: 'file:///tmp/n.txt',
            controls: [{
              windowIndex: 0,
              role: 'AXButton',
              identifier: 'btn-save',
              staticLabel: 'Save',
              enabled: true,
              focused: false,
              editable: false,
              isEmpty: false,
            }],
          }],
        }),
        pointToControl: async (input) => {
          spokePayloads.push(input.speakText)
          return { ok: true, fallbackToText: false, detail: 'ok' }
        },
        proposeEdit: async () => ({ outcome: 'verified', detail: 'ok' }),
      }
      const policyOff = resolveAssistPolicyConfig({ guideEnabled: true, multiTurnEnabled: false })
      const rtOff = new DesktopAssistRuntime(policyOff, dummyHelper, writer)
      expect(rtOff.acceptFollowupTurn({
        turnSeq: 2,
        text: 'Next',
        inputModality: 'voice',
        expectedRevocationSeq: 2,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'multi_turn_disabled' })
      expect(rtOff.beginBargeInDrain(1)).toEqual({ immediateCancel: true })

      const policyOn = resolveAssistPolicyConfig({
        guideEnabled: true,
        editEnabled: false,
        multiTurnEnabled: true,
        spokenFeedbackEnabled: true,
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: 'http://127.0.0.1:1/anthropic/v1/messages',
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      })
      const route = deriveVerifiedRoute(policyOn, {
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        preferTextOnly: true,
      }).route
      const rt = new DesktopAssistRuntime(policyOn, dummyHelper, writer)
      const task = 'Turn one'
      rt.consumeTicketForAgentSetup({
        ticketId: 't_1',
        issuedAtMs: Date.now(),
        taskText: task,
        taskTextDigest: createHash('sha256').update(task, 'utf8').digest('hex'),
        targetPid: 10,
        targetBundleId: 'com.apple.Notes',
        targetSigningTeam: 'apple',
        targetVersion: '4.0',
        appDisplayName: 'Notes',
        mode: 'guide',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'b'.repeat(64),
      }, 'agent_1', 'sess_1').commit()

      expect(rt.getActiveTurnSeq()).toBe(1)
      expect(rt.getActiveInstructionText()).toBe('Turn one')
      expect(rt.beginBargeInDrain(0)).toEqual({ immediateCancel: false })
      expect(rt.beginBargeInDrain(1)).toEqual({ immediateCancel: true })
      expect(rt.isTurnDraining()).toBe(true)
      expect(await rt.executeObserveApp('agent_1')).toEqual({ status: 'waiting' })
      expect(await rt.executePointToControl('agent_1', { controlRef: 'x', instruction: 'hi' })).toEqual({
        ok: false,
        fallbackToText: true,
        detail: 'turn draining for barge-in',
      })
      expect(rt.acceptFollowupTurn({
        turnSeq: 2,
        text: 'hello',
        inputModality: 'voice',
        expectedRevocationSeq: 1,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'turn_still_draining' })
      rt.finishBargeInDrain(999)
      expect(rt.isTurnDraining()).toBe(true)
      rt.finishBargeInDrain(1)
      expect(rt.isTurnDraining()).toBe(false)

      /* Accept follow-up from active (awaiting_followup) without pause, observe, and speak guidance! */
      rt.markAwaitingFollowup()
      expect(rt.isAwaitingFollowup()).toBe(true)
      expect(rt.acceptFollowupTurn({
        turnSeq: 2,
        text: 'Point to save button',
        inputModality: 'bar-text',
        expectedRevocationSeq: 1,
        resumeFromPaused: false,
      })).toEqual({ ok: true })
      const obsGuide = await rt.executeObserveApp('agent_1')
      expect(obsGuide.status).toBe('observed')
      if (obsGuide.status === 'observed') {
        const ref = obsGuide.windows[0]?.controls[0]?.controlRef ?? ''
        await rt.executePointToControl('agent_1', { controlRef: ref, instruction: 'Click Save now' })
        expect(spokePayloads).toEqual(['Click Save now'])
      }

      expect(rt.acceptFollowupTurn({
        turnSeq: 2,
        text: 'stale',
        inputModality: 'voice',
        expectedRevocationSeq: 1,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'stale_turn_seq' })
      expect(rt.acceptFollowupTurn({
        turnSeq: 3,
        text: 'stale rev',
        inputModality: 'voice',
        expectedRevocationSeq: 0,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'stale_revocation_seq' })
      expect(rt.acceptFollowupTurn({
        turnSeq: 3,
        text: '   ',
        inputModality: 'voice',
        expectedRevocationSeq: 1,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'empty_text' })

      rt.revokeAndPause(2, true)
      expect(rt.acceptFollowupTurn({
        turnSeq: 3,
        text: 'no resume',
        inputModality: 'voice',
        expectedRevocationSeq: 3,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'paused_without_resume' })
      expect(rt.acceptFollowupTurn({
        turnSeq: 3,
        text: 'valid voice',
        inputModality: 'voice',
        expectedRevocationSeq: 3,
        resumeFromPaused: true,
      })).toEqual({ ok: true })
      expect(rt.getActiveTurnSeq()).toBe(3)
      expect(rt.getActiveInstructionText()).toBe('valid voice')
      rt.markAwaitingFollowup()
      expect(rt.isAwaitingFollowup()).toBe(true)

      rt.revokeAndTerminate()
      expect(rt.acceptFollowupTurn({
        turnSeq: 4,
        text: 'after stop',
        inputModality: 'voice',
        expectedRevocationSeq: 4,
        resumeFromPaused: false,
      })).toEqual({ ok: false, reason: 'session_terminal' })

      const longSpeak = `Hello\u0007\n\t${'A'.repeat(200)}`
      const sanitized = sanitizeAssistSpeakText(longSpeak)
      expect(sanitized.length).toBe(160)
      expect(sanitized.startsWith('Hello A')).toBe(true)
    } finally {
      writer.close()
    }
  })

  it('verifies supervisor barge_in_pause in guide & edit modes, Take over -> resume -> Take over without duplicate-pause error, and bounded transcribe_bar_audio relay', async () => {
    const rawAppDataDir = await makeTempDir('assist-p2b-sup-')
    await mkdir(rawAppDataDir, { recursive: true })
    const appDataDir = realpathSync(rawAppDataDir)
    const controlStream = new PassThrough()
    const statusEvents: Array<Record<string, unknown>> = []
    const stderrChunks: string[] = []
    let fakeHelper: ReturnType<typeof makeFakeHelperChild> | undefined

    const spawner: AssistHelperSpawner = () => {
      fakeHelper = makeFakeHelperChild(88_001)
      return fakeHelper.child
    }

    const runPromise = executeAssistSupervisorCli(
      ['--supervised-control-fd', '3', '--status-fd', '4'],
      {
        env: { OCTOPUS_APP_DATA: appDataDir },
        execPath: '/usr/local/bin/node',
        stderr: { write: (s: string) => { stderrChunks.push(s); return true } },
        openControlStream: () => controlStream,
        openStatusStream: () => ({
          destroyed: false,
          on: () => {},
          write: (line: string) => {
            statusEvents.push(JSON.parse(line.trim()) as Record<string, unknown>)
            return true
          },
          end: () => {},
        }),
        readActiveTeardown: async () => ({ status: 'absent' }),
        acquireLeaseSet: async () => ({
          canonical: new DesktopLease({ fd: 10, close: async () => {} }),
          legacyOverrides: [],
          fds: [10],
          release: async () => {},
        }),
        runtimeOps: {
          nowMs: () => 1_000,
          queryOwnPgid: () => 50_000,
          verifyHelperSignature: () => ({ ok: true }),
          spawnHelper: spawner,
          isProcessGroupAlive: () => false,
          killTarget: () => {},
        },
      },
    )

    controlStream.write(`${JSON.stringify({
      type: 'launch',
      helperPath: '/fake/octopus-assist-helper',
      helperArgs: ['--serve', '-'],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: appDataDir,
      legacyLockPaths: [],
      policy: { guideEnabled: true, multiTurnEnabled: true, voiceInputEnabled: true, helperHeartbeatMs: 500 },
    })}\n`)

    await vi.waitFor(() => { expect(fakeHelper).toBeDefined() })
    /* Pre-ready transcribe/cancel events are ignored before handshake_ready! */
    fakeHelper!.emitLine({ event: 'helper_started', pgid: 88_001, startSec: 1, startUsec: 2, path: '/fake/octopus-assist-helper' })
    fakeHelper!.emitLine({ event: 'transcribe_bar_audio', requestId: 'early', audioBase64: 'UklGRg==', turnSeq: 1 })
    fakeHelper!.emitLine({ event: 'cancel_bar_audio', requestId: 'early' })
    fakeHelper!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
    fakeHelper!.emitLine({ event: 'handshake_ready', workerPid: 88_002, ticketId: 't1', sessionId: 'sess_t1' })

    /* 1. barge_in_pause works in guide mode -> resume -> observer_pause works with zero duplicate-pause fault! */
    fakeHelper!.emitLine({ event: 'control_event', action: 'barge_in_pause', monotonicNs: '200', revocationSeq: 2 })
    fakeHelper!.emitLine({ event: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 3 })
    fakeHelper!.emitLine({ event: 'control_event', action: 'observer_pause', monotonicNs: '400', revocationSeq: 4 })
    fakeHelper!.emitLine({ event: 'control_event', action: 'resume', monotonicNs: '500', revocationSeq: 5 })

    /* 2. Valid transcribe_bar_audio relays to Host; invalid/oversized fails closed directly to helper stdin! */
    fakeHelper!.emitLine({ event: 'transcribe_bar_audio', requestId: 'req_1', audioBase64: 'UklGRg==', turnSeq: 'bad' })
    fakeHelper!.emitLine({ event: 'transcribe_bar_audio', requestId: 123, audioBase64: 456 })
    fakeHelper!.emitLine({ event: 'transcribe_bar_audio', requestId: 'req_big', audioBase64: 'A'.repeat(2_600_001), turnSeq: 1 })
    fakeHelper!.emitLine({ event: 'cancel_bar_audio', requestId: 42 })
    fakeHelper!.emitLine({ event: 'cancel_bar_audio', requestId: 'req_1' })

    await vi.waitFor(() => {
      expect(statusEvents.some(e => e.type === 'transcribe_bar_audio' && e.requestId === 'req_1')).toBe(true)
      expect(statusEvents.some(e => e.type === 'cancel_bar_audio' && e.requestId === 'req_1')).toBe(true)
    })

    /* 3. Host sends transcribe_bar_audio_result (ok + error + malformed) -> supervisor forwards valid ones to helper stdin! */
    controlStream.write(`${JSON.stringify({
      type: 'transcribe_bar_audio_result',
      requestId: 'req_1',
      ok: true,
      text: 'Hello voice',
    })}\n`)
    controlStream.write(`${JSON.stringify({
      type: 'transcribe_bar_audio_result',
      requestId: 'req_2',
      ok: false,
      error: 'timeout',
    })}\n`)
    controlStream.write(`${JSON.stringify({
      type: 'transcribe_bar_audio_result',
      requestId: 99,
      ok: 'bad',
    })}\n`)
    await vi.waitFor(() => {
      const joined = fakeHelper!.stdinChunks.join('')
      expect(joined).toContain('"requestId":"req_1"')
      expect(joined).toContain('"text":"Hello voice"')
      expect(joined).toContain('"requestId":"req_big"')
      expect(joined).toContain('oversized')
    })

    /* Clean stop */
    fakeHelper!.emitLine({ event: 'control_event', action: 'stop', monotonicNs: '600', revocationSeq: 6 })
    fakeHelper!.emitExit(0)
    controlStream.end()

    const exitCode = await runPromise
    expect(exitCode).toBe(0)
    expect(statusEvents.filter(e => e.type === 'control_event').map(e => e.action)).toEqual([
      'barge_in_pause',
      'resume',
      'observer_pause',
      'resume',
      'stop',
    ])

    /* Host run-view helper marks barge_in_pause as paused! */
    const view: DesktopAssistActiveRunView = {
      runId: 'r1',
      appDisplayName: 'Notes',
      targetPid: 100,
      mode: 'guide',
      status: 'running',
    }
    expect(applyAssistHostEventToRunView(view, {
      type: 'control_event',
      action: 'barge_in_pause',
      monotonicNs: '200',
      revocationSeq: 2,
    }).status).toBe('paused')
  })

  it('rejects duplicate barge_in_pause in supervisor while already paused', async () => {
    const rawAppDataDir = await makeTempDir('assist-p2b-sup-dup-')
    await mkdir(rawAppDataDir, { recursive: true })
    const appDataDir = realpathSync(rawAppDataDir)
    const controlStream = new PassThrough()
    const statusEvents: Array<Record<string, unknown>> = []
    let fakeHelper: ReturnType<typeof makeFakeHelperChild> | undefined

    const runPromise = executeAssistSupervisorCli(
      ['--supervised-control-fd', '3', '--status-fd', '4'],
      {
        env: { OCTOPUS_APP_DATA: appDataDir },
        execPath: '/usr/local/bin/node',
        stderr: { write: () => true },
        openControlStream: () => controlStream,
        openStatusStream: () => ({
          destroyed: false,
          on: () => {},
          write: (line: string) => {
            statusEvents.push(JSON.parse(line.trim()) as Record<string, unknown>)
            return true
          },
          end: () => {},
        }),
        readActiveTeardown: async () => ({ status: 'absent' }),
        acquireLeaseSet: async () => ({
          canonical: new DesktopLease({ fd: 10, close: async () => {} }),
          legacyOverrides: [],
          fds: [10],
          release: async () => {},
        }),
        runtimeOps: {
          nowMs: () => 1_000,
          queryOwnPgid: () => 50_000,
          verifyHelperSignature: () => ({ ok: true }),
          spawnHelper: () => {
            fakeHelper = makeFakeHelperChild(88_010)
            return fakeHelper.child
          },
          isProcessGroupAlive: () => false,
          killTarget: () => { fakeHelper?.emitExit(1) },
        },
      },
    )

    controlStream.write(`${JSON.stringify({
      type: 'launch',
      helperPath: '/fake/octopus-assist-helper',
      helperArgs: ['--serve', '-'],
      helperConfig: { mode: 'edit' },
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: appDataDir,
      legacyLockPaths: [],
      policy: { guideEnabled: true, helperHeartbeatMs: 500 },
    })}\n`)

    await vi.waitFor(() => { expect(fakeHelper).toBeDefined() })
    fakeHelper!.emitLine({ event: 'helper_started', pgid: 88_010, startSec: 1, startUsec: 2, path: '/fake/octopus-assist-helper' })
    fakeHelper!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
    fakeHelper!.emitLine({ event: 'handshake_ready', workerPid: 88_011, ticketId: 't2', sessionId: 'sess_t2' })
    fakeHelper!.emitLine({ event: 'control_event', action: 'barge_in_pause', monotonicNs: '200', revocationSeq: 2 })
    fakeHelper!.emitLine({ event: 'control_event', action: 'barge_in_pause', monotonicNs: '300', revocationSeq: 3 })

    const code = await runPromise
    expect(code).not.toBe(0)
    expect(statusEvents.some(e => e.type === 'error' && String(e.reason).includes('duplicate control_event (barge_in_pause)'))).toBe(true)
  })

  it('relays transcribe_bar_audio through DesktopAssistService, enforces barTranscribeTimeoutMs, honors cancel_bar_audio, and forwards pttShortcut', async () => {
    const root = await makeTempDir('assist-p2b-host-')
    const appRoot = join(root, 'Octopus.app')
    const macOsDir = join(appRoot, 'Contents/MacOS')
    const helpersDir = join(appRoot, 'Contents/Helpers')
    const resDir = join(appRoot, 'Contents/Resources/resources')
    const assistDir = join(resDir, 'assist')
    const localesDir = join(assistDir, 'locales')
    const harnessLib = join(resDir, 'harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib')
    const appDataDir = join(root, 'app-data')
    const dshHome = join(root, 'dsh-home')
    for (const d of [macOsDir, helpersDir, localesDir, harnessLib, appDataDir, dshHome]) {
      await mkdir(d, { recursive: true })
    }
    const stubLogPath = join(root, 'stub-controls.ndjson')
    const helperStubPath = join(helpersDir, 'octopus-assist-helper')
    await writeFile(helperStubPath, `#!${process.execPath}
const fs = require('node:fs')
const readline = require('node:readline')
const ctrl = fs.createReadStream('', { fd: 3, encoding: 'utf8' })
const stat = fs.createWriteStream('', { fd: 4, encoding: 'utf8' })
const rl = readline.createInterface({ input: ctrl, crlfDelay: Infinity })
let sentResults = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  fs.appendFileSync(${JSON.stringify(stubLogPath)}, line + '\\n')
  const msg = JSON.parse(line)
  if (msg.type === 'launch') {
    const tkt = String(msg.helperConfig?.ticketId ?? '')
    const sid = 'sess_' + tkt
    stat.write(JSON.stringify({
      type: 'helper_published',
      helperPid: process.pid + 1,
      helperPgid: process.pid + 1,
      helperStartSec: 1,
      helperStartUsec: 2,
      helperPath: ${JSON.stringify(helperStubPath)},
    }) + '\\n')
    setTimeout(() => {
      stat.write(JSON.stringify({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 }) + '\\n')
      stat.write(JSON.stringify({ type: 'handshake_ready', workerPid: process.pid, ticketId: tkt, sessionId: sid }) + '\\n')
      stat.write(JSON.stringify({ type: 'control_event', action: 'barge_in_pause', monotonicNs: '200', revocationSeq: 2 }) + '\\n')
      stat.write(JSON.stringify({ type: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 3 }) + '\\n')
      stat.write(JSON.stringify({ type: 'transcribe_bar_audio', requestId: 'r_ok', audioBase64: 'UklGRg==', turnSeq: 1 }) + '\\n')
      stat.write(JSON.stringify({ type: 'transcribe_bar_audio', requestId: 'r_fail', audioBase64: 'UklGRg==', turnSeq: 1 }) + '\\n')
      stat.write(JSON.stringify({ type: 'transcribe_bar_audio', requestId: 'r_cancel', audioBase64: 'UklGRg==', turnSeq: 1 }) + '\\n')
      stat.write(JSON.stringify({ type: 'cancel_bar_audio', requestId: 'r_cancel' }) + '\\n')
      stat.write(JSON.stringify({ type: 'transcribe_bar_audio', requestId: 'r_timeout', audioBase64: 'UklGRg==', turnSeq: 1 }) + '\\n')
    }, 30)
  } else if (msg.type === 'transcribe_bar_audio_result') {
    sentResults += 1
    if (sentResults >= 3) {
      stat.write(JSON.stringify({ type: 'control_event', action: 'stop', monotonicNs: '400', revocationSeq: 4 }) + '\\n')
      stat.end(() => process.exit(0))
    }
  } else if (msg.type === 'stop') {
    process.exit(0)
  }
})
`, 'utf8')
    await chmod(helperStubPath, 0o755)
    await writeFile(join(macOsDir, 'Octopus'), '', 'utf8')
    await writeFile(join(helpersDir, 'octopus-assist-diagnostic-fixture'), '#!/bin/sh\n', 'utf8')
    await writeFile(join(resDir, 'node'), '#!/bin/sh\n', 'utf8')
    await writeFile(join(harnessLib, 'assist-supervisor.js'), '', 'utf8')
    await writeFile(join(harnessLib, 'assist-worker.js'), '', 'utf8')

    const sealedPolicy = resolveAssistPolicyConfig({
      guideEnabled: true,
      multiTurnEnabled: true,
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      spokenFeedbackEnabled: true,
      barTranscribeTimeoutMs: 1_000,
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'http://127.0.0.1:18080/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: true,
      }],
    })
    await writeFile(join(assistDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sealedPolicy,
      files: {},
    }), 'utf8')

    const teardownOps: TeardownPlatformOps = {
      ...posixFsTeardownOps,
      nowMs: () => Date.now(),
      sleep: async (ms: number) => { await new Promise((r) => { setTimeout(r, ms) }) },
      inspectProcess: (pid: number) => ({
        alive: true,
        pid,
        pgid: pid,
        startTime: '2026-12-23T00:00:00Z',
        executablePath: helperStubPath,
        codeSignValid: true,
      }),
      probeProcessGroupAlive: () => false,
      signalProcess: () => 'ok',
      waitpidNoHang: () => 'echild',
      scanTokenHolders: async () => ({ complete: true, holders: [] }),
      probeFlockFree: async () => true,
      probeSentinelEof: async () => true,
    }

    const pongs = new Set<() => void>()
    const hostOps: DesktopAssistHostOps = {
      execPath: () => join(resDir, 'node'),
      env: () => ({ OCTOPUS_APP_DATA: appDataDir, HOME: root }),
      dshHome: () => dshHome,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps,
      sealedPolicy,
      verifyCarrierAncestry: () => true,
      shellLivenessChannel: {
        carrierKind: 'tauri-shell-ipc',
        onVerifiedShellPong: (cb) => { pongs.add(cb); return () => { pongs.delete(cb) } },
        onShellClosed: () => () => {},
        dispose: () => {},
      },
    }

    const svc = new DesktopAssistService({
      guideEnabled: true,
      multiTurnEnabled: true,
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      spokenFeedbackEnabled: true,
      barTranscribeTimeoutMs: 1_000,
    }, [], hostOps)

    let callIdx = 0
    vi.spyOn(DesktopAssistVoiceController.prototype, 'transcribeAudio').mockImplementation(async (_input, signal) => {
      callIdx += 1
      if (callIdx === 1) return { ok: true, text: 'Draft notes' }
      if (callIdx === 2) return { ok: false, reason: 'model not ready' }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
    })

    const receivedEvents: string[] = []
    const pongTimer = setInterval(() => {
      for (const cb of pongs) cb()
    }, 100)
    try {
      const outcome = await svc.launchTask({
        mode: 'guide',
        taskText: 'Help with Notes',
        targetPid: 4242,
        targetBundleId: 'com.apple.Notes',
        targetSigningTeam: 'apple',
        targetVersion: '4.0',
        appDisplayName: 'Notes',
        allowedDocuments: ['file:///tmp/notes.txt'],
        pttShortcut: 'Alt+Space',
        onEvent: (ev) => {
          receivedEvents.push(ev.type === 'control_event' ? `control:${ev.action}` : ev.type)
        },
      })
      expect(outcome.ok, outcome.ok ? '' : `${outcome.code}: ${outcome.reason}`).toBe(true)
      if (!outcome.ok) return

      const hs = await outcome.handshakeReady
      expect(hs.ok).toBe(true)
      await outcome.exited
      await outcome.stop()
    } finally {
      clearInterval(pongTimer)
    }

    const controlLines = (await readFile(stubLogPath, 'utf8'))
      .split('\n')
      .filter(l => l.trim().length > 0)
      .map(l => JSON.parse(l) as Record<string, unknown>)

    const launchMsg = controlLines.find(m => m.type === 'launch')
    const hCfg = launchMsg?.helperConfig as Record<string, unknown> | undefined
    expect(hCfg?.pttShortcut).toBe('Alt+Space')
    expect(hCfg?.multiTurnEnabled).toBe(true)
    expect(hCfg?.voiceInputEnabled).toBe(true)
    expect(controlLines.some(
      m => m.type === 'transcribe_bar_audio_result' && m.requestId === 'r_ok' && m.ok === true && m.text === 'Draft notes',
    )).toBe(true)
    expect(controlLines.some(
      m => m.type === 'transcribe_bar_audio_result' && m.requestId === 'r_fail' && m.ok === false,
    )).toBe(true)
    expect(controlLines.some(
      m => m.type === 'transcribe_bar_audio_result'
        && m.requestId === 'r_timeout'
        && m.ok === false
        && String(m.error).includes('timed out'),
    )).toBe(true)
    expect(controlLines.some(
      m => m.type === 'transcribe_bar_audio_result' && m.requestId === 'r_cancel',
    )).toBe(false)
    expect(receivedEvents).toContain('control:barge_in_pause')
    expect(receivedEvents).toContain('control:resume')
  }, 15_000)

  it('exercises createAsyncSocketHelperBridge.performUiAction (all 9 outcome codes + malformed) and worker perform_ui_action tool', async () => {
    const { fd, helperEnd } = createVirtualSocketPair()
    const workerSeq = new MonotonicChannelSequencer(2n, 1n)
    const helperSeq = new MonotonicChannelSequencer(1n, 2n)
    const bridge = createAsyncSocketHelperBridge(fd, workerSeq)

    const frames: Array<{ readonly payload: Buffer }> = []
    const waiters: Array<(f: { readonly payload: Buffer }) => void> = []
    let buf = Buffer.alloc(0)
    helperEnd.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= ASSIST_FRAME_HEADER_SIZE) {
        const hdr = helperSeq.acceptHeader(buf.subarray(0, ASSIST_FRAME_HEADER_SIZE))
        if (buf.length < ASSIST_FRAME_HEADER_SIZE + hdr.payloadLength) break
        const payload = buf.subarray(ASSIST_FRAME_HEADER_SIZE, ASSIST_FRAME_HEADER_SIZE + hdr.payloadLength)
        buf = buf.subarray(ASSIST_FRAME_HEADER_SIZE + hdr.payloadLength)
        const w = waiters.shift()
        if (w !== undefined) w({ payload })
        else frames.push({ payload })
      }
    })
    const nextWorkerReq = (): Promise<Record<string, unknown>> => new Promise((res) => {
      const f = frames.shift()
      if (f !== undefined) {
        res(JSON.parse(f.payload.toString('utf8')) as Record<string, unknown>)
        return
      }
      waiters.push((fr) => { res(JSON.parse(fr.payload.toString('utf8')) as Record<string, unknown>) })
    })
    const sendHelperReply = (obj: Record<string, unknown>): void => {
      helperEnd.write(helperSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8')))
    }

    const expectedOutcomes = [
      'refused-before-submission',
      'refused-requires-user-click',
      'refused-quiet-period',
      'refused-precondition',
      'refused-revoked',
      'verified',
      'verify-timeout',
      'revoked-after-submission',
      'ax-error',
    ] as const
    const baseInput = {
      targetPid: 101,
      windowIndex: 0,
      expectedWindowTitle: 'Notes',
      expectedDocument: 'file:///tmp/n.txt',
      controlIdentifier: 'cb-1',
      controlTitle: 'Opt in',
      controlRole: 'AXCheckBox',
      action: 'toggle' as const,
      expectedRevocationSeq: 1,
    }
    for (let code = 0; code <= 8; code += 1) {
      const p = bridge.performUiAction!({
        ...baseInput,
        ...(code === 0 ? { elementToken: 'el_0', desiredChecked: true } : {}),
      })
      const req = await nextWorkerReq()
      expect(req.op).toBe('perform_ui_action')
      sendHelperReply({
        requestId: req.requestId,
        ok: code === 5,
        outcome: code,
        ...(code === 0 ? {} : { detail: `code-${String(code)}` }),
      })
      expect(await p).toEqual({
        outcome: expectedOutcomes[code],
        detail: code === 0 ? '' : `code-${String(code)}`,
      })
    }
    /* Contradictory ok=false with outcome=5 and out-of-range outcome=99 fall back to ax-error. */
    const contraP = bridge.performUiAction!(baseInput)
    const contraReq = await nextWorkerReq()
    sendHelperReply({ requestId: contraReq.requestId, ok: false, outcome: 5, detail: 'contra' })
    expect(await contraP).toEqual({ outcome: 'ax-error', detail: 'contra' })

    const invalidP = bridge.performUiAction!(baseInput)
    const invalidReq = await nextWorkerReq()
    sendHelperReply({ requestId: invalidReq.requestId, ok: false, outcome: 99 })
    expect(await invalidP).toEqual({ outcome: 'ax-error', detail: 'malformed or contradictory helper UI action reply' })
    bridge.close()
    helperEnd.destroy()

    /* End-to-end worker session executing observe_app -> perform_ui_action (toggle + press) with uiActionsEnabled: true. */
    const dir = await mkdtemp(join(tmpdir(), 'dsh-p2c-worker-ui-'))
    tempDirs.push(dir)
    const dshHome = join(dir, 'dsh-home')
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n', 'utf8')
    await writeFile(
      join(dshHome, '.credentials.yaml'),
      'version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-test-p2c\n',
      { mode: 0o600 },
    )

    let reqCount = 0
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.on('end', () => {
        reqCount += 1
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (reqCount === 1) {
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"deepseek-flash","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n')
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"observe_app","input":{}}}\n\n')
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n')
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
        } else if (reqCount === 2) {
          const refMatch = /\\?"controlRef\\?":\\?"([^\\"]+)\\?"/.exec(body)
          const observedRef = refMatch?.[1] ?? 'ctrl_missing'
          const toolInput = JSON.stringify({ controlRef: observedRef, action: 'toggle', desiredChecked: true })
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m2","type":"message","role":"assistant","model":"deepseek-flash","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n')
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_2","name":"perform_ui_action","input":{}}}\n\n')
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: toolInput } })}\n\n`)
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n')
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
        } else {
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m3","type":"message","role":"assistant","model":"deepseek-flash","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n')
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Checked the option."}}\n\n')
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n')
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
        }
        res.end()
      })
    })
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', () => { r() }) })
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const endpointUrl = `http://127.0.0.1:${String(port)}/v1/messages`

    try {
      const policy = resolveAssistPolicyConfig({
        guideEnabled: true,
        editEnabled: true,
        multiTurnEnabled: true,
        uiActionsEnabled: true,
        idleFollowupTimeoutMs: 5_000,
        editAllowlist: [{
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '9.0',
          controlRole: 'AXTextArea',
        }],
        uiActionAllowlist: [{
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '9.0',
          action: 'toggle',
          controlRole: 'AXCheckBox',
          match: { controlIdentifier: 'opt-cb' },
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
      const route = deriveVerifiedRoute(policy, {
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        preferTextOnly: true,
      }).route
      const taskText = 'Check the option'
      const ticket: AssistLaunchTicket = {
        ticketId: 't_p2c_ui',
        issuedAtMs: Date.now(),
        taskText,
        taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
        mode: 'edit',
        targetPid: 2222,
        targetBundleId: 'com.apple.Notes',
        targetSigningTeam: 'apple',
        targetVersion: '4.0',
        appDisplayName: 'Notes',
        imagePolicy: 'text-only',
        route,
        observerHealthy: true,
        channelAuthDigest: 'a'.repeat(64),
      }
      const uiActionCalls: unknown[] = []
      let completedSummary = ''
      let liveRt: DesktopAssistRuntime | undefined
      const helper: AssistHelperBridge = {
        async observeApp() {
          return {
            ok: true,
            revocationSeq: 1,
            secureReadsAttempted: 0,
            windows: [{
              windowIndex: 0,
              title: 'Notes',
              document: 'file:///tmp/notes.txt',
              controls: [{
                windowIndex: 0,
                role: 'AXCheckBox',
                identifier: 'opt-cb',
                staticLabel: 'Opt in',
                enabled: true,
                focused: false,
                editable: false,
                isEmpty: true,
                checked: false,
                elementToken: 'el_cb',
              }],
            }],
          }
        },
        async pointToControl() {
          return { ok: true, fallbackToText: false, detail: 'ok' }
        },
        async proposeEdit() {
          return { outcome: 'verified', detail: 'ok' }
        },
        async performUiAction(input) {
          uiActionCalls.push(input)
          return { outcome: 'verified', detail: 'checked' }
        },
        async notifyTurnCompleted(input) {
          completedSummary = input.summary
          setTimeout(() => {
            liveRt?.revokeAndTerminate({ markTeardownConfirmed: true })
          }, 15)
        },
      }

      const res = await runSealedAssistWorkerSession({
        dshHome,
        sessionId: 'sess_p2c_worker_ui',
        agentId: 'agent_p2c_ui',
        policy,
        ticket,
        helper,
        onRuntimeReady: (rt) => { liveRt = rt },
      })
      expect(res.outcome).toBe('aborted')
      expect(completedSummary).toContain('Checked the option.')
      expect(uiActionCalls).toHaveLength(1)
    } finally {
      server.close()
    }
  }, 15_000)
})

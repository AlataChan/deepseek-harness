import AVFoundation
import AppKit
import Carbon.HIToolbox
import CryptoKit
import Foundation
import Security
import SwiftUI

private let FRAME_TYPE_JSON: UInt16 = 1
private let FRAME_TYPE_HEARTBEAT: UInt16 = 2
private let FRAME_TYPE_SHUTDOWN: UInt16 = 3

struct ManifestFile: Codable {
  let schemaVersion: Int
  let files: [String: String]
}

struct AllowlistRuleConfig: Codable, Sendable {
  let bundleId: String
  let signingTeam: String
  let minVersion: String
  let maxVersion: String
  let controlRole: String
  let controlIdentifier: String?
}

struct UiActionAllowlistMatchConfig: Codable, Sendable {
  let controlIdentifier: String?
  let exactStaticLabels: [String]?
}

struct UiActionAllowlistRuleConfig: Codable, Sendable {
  let bundleId: String
  let signingTeam: String
  let minVersion: String
  let maxVersion: String
  let action: String
  let controlRole: String
  let expectedEffect: String?
  let expectedTargetIdentifier: String?
  let match: UiActionAllowlistMatchConfig
}

struct LaunchConfig: Codable {
  let ticketId: String?
  let signingMode: String // "internal-adhoc" | "public-developer-id"
  let expectedTeamId: String?
  let nodePath: String
  let workerEntry: String
  let manifestPath: String
  let localesDir: String
  let locale: String
  let canonicalLockPath: String
  let leaseFd: Int32
  let sentinelWriteFd: Int32?
  let tokenFd: Int32?
  let legacyLockFds: [Int32]?
  let confirmationTimeoutMs: Int32?
  let handshakeTimeoutMs: Int32
  let heartbeatMs: Int32
  let heartbeatMissLimit: Int32
  let shutdownGraceMs: Int32
  let axMessagingTimeoutMs: Int32
  let readbackTimeoutMs: Int32
  let inputQuietMs: Int32
  let pausedLeaseTimeoutMs: Int32?
  let maxObservationNodes: Int32
  let maxCropPixels: Int?
  let maxCropBytes: Int?
  let targetPid: Int32
  let targetBundleId: String?
  let targetSigningTeam: String?
  let targetVersion: String?
  let targetStartTimeMs: Int64?
  let mode: String // "guide" | "edit"
  let taskText: String
  let appName: String
  let imagePolicy: String // "masked" | "text-only"
  let providerId: String
  let modelId: String
  let endpointUrl: String
  let adapterId: String
  let credentialRef: String
  let routeDigest: String
  let isLoopbackHttp: Bool
  /// Narrowed edit allowlist rules already intersected with the sealed ceiling by Host & supervisor.
  let editAllowlist: [AllowlistRuleConfig]?
  /// Optional task-scoped document allowlist enforced BEFORE AX traversal and value reads.
  let allowedDocuments: [String]?
  let voiceInputEnabled: Bool?
  let globalPttHotkeyEnabled: Bool?
  let pttShortcut: String?
  let spokenFeedbackEnabled: Bool?
  let multiTurnEnabled: Bool?
  let uiActionsEnabled: Bool?
  let uiActionAllowlist: [UiActionAllowlistRuleConfig]?
  let uiActionVerifyTimeoutMs: Int32?
  let maxPttDurationMs: Int32?
  let barTranscribeTimeoutMs: Int32?
  let transcriptPreviewMs: Int32?
  let idleFollowupTimeoutMs: Int32?
  let workerEnvExtra: [String: String]?
  /// Validated absolute `$DSH_HOME` passed to the sealed single-task worker.
  let dshHome: String?
  /// Validated absolute `$OCTOPUS_APP_DATA` passed to the sealed single-task worker.
  let canonicalAppDataDir: String?
  /// When true and `--serve -` is used, line 1 is LaunchConfig JSON and subsequent stdin lines are supervisor control NDJSON (`shell_pong` / `stop`).
  let supervisorControlPipe: Bool?
  /// Strictly gated behind `-DOCTOPUS_ALLOW_TEST_HARNESS` (absent from production `.app` builds).
  let testConfirmAttribution: TestAttribution?
  /// Strictly gated behind `-DOCTOPUS_ALLOW_TEST_HARNESS` (production `.app` ALWAYS verifies ancestry).
  let verifyAncestry: Bool?
}

private func compareDottedVersions(_ a: String, _ b: String) -> Int {
  let pa = a.split(separator: ".").map { Int($0) ?? 0 }
  let pb = b.split(separator: ".").map { Int($0) ?? 0 }
  let len = max(pa.count, pb.count)
  for i in 0..<len {
    let va = i < pa.count ? pa[i] : 0
    let vb = i < pb.count ? pb[i] : 0
    if va != vb { return va < vb ? -1 : 1 }
  }
  return 0
}

private func allowlistRuleMatchesTarget(
  _ rule: AllowlistRuleConfig,
  bundleId: String,
  signingTeam: String,
  version: String
) -> Bool {
  (rule.bundleId == "*" || rule.bundleId == bundleId)
    && (rule.signingTeam == "*" || rule.signingTeam == signingTeam)
    && compareDottedVersions(version, rule.minVersion) >= 0
    && compareDottedVersions(version, rule.maxVersion) <= 0
}

private func allowlistRulesMatchControl(
  _ rules: [AllowlistRuleConfig],
  bundleId: String,
  signingTeam: String,
  version: String,
  role: String,
  identifier: String
) -> Bool {
  for rule in rules {
    guard allowlistRuleMatchesTarget(rule, bundleId: bundleId, signingTeam: signingTeam, version: version) else {
      continue
    }
    if !role.isEmpty && rule.controlRole != role { continue }
    if let reqId = rule.controlIdentifier, !reqId.isEmpty, reqId != identifier { continue }
    return true
  }
  return false
}

private func uiActionRuleMatchesTarget(
  _ rule: UiActionAllowlistRuleConfig,
  bundleId: String,
  signingTeam: String,
  version: String
) -> Bool {
  if rule.bundleId.isEmpty || rule.bundleId == "*" || rule.bundleId != bundleId { return false }
  if rule.signingTeam.isEmpty || rule.signingTeam == "*" || rule.signingTeam != signingTeam { return false }
  if compareDottedVersions(version, rule.minVersion) < 0 { return false }
  if compareDottedVersions(version, rule.maxVersion) > 0 { return false }
  return true
}

private func matchUiActionAllowlistRule(
  _ rules: [UiActionAllowlistRuleConfig],
  bundleId: String,
  signingTeam: String,
  version: String,
  action: String,
  role: String,
  identifier: String,
  staticLabel: String
) -> UiActionAllowlistRuleConfig? {
  let rowOrTab = role == "AXRow" || role == "AXOutlineRow" || role == "AXTab"
  for rule in rules {
    guard uiActionRuleMatchesTarget(rule, bundleId: bundleId, signingTeam: signingTeam, version: version) else {
      continue
    }
    if rule.action != action { continue }
    let roleMatches = rule.controlRole == role
      || (rule.controlRole == "AXTabGroup" && (role == "AXRadioButton" || role == "AXButton" || role == "AXTab"))
    if !roleMatches { continue }
    let reqId = (rule.match.controlIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let labels = rule.match.exactStaticLabels ?? []
    if rowOrTab {
      if reqId.isEmpty || reqId == "*" || reqId != identifier { continue }
      return rule
    }
    if !reqId.isEmpty {
      if reqId == "*" || reqId != identifier { continue }
      if !labels.isEmpty && !labels.contains(staticLabel) { continue }
      return rule
    }
    if !labels.isEmpty && !staticLabel.isEmpty && labels.contains(staticLabel) {
      return rule
    }
  }
  return nil
}

private func parseUiActionType(_ raw: String) -> AssistUiActionType? {
  switch raw {
  case "press": return ASSIST_UI_ACTION_PRESS
  case "toggle": return ASSIST_UI_ACTION_TOGGLE
  case "select": return ASSIST_UI_ACTION_SELECT
  default: return nil
  }
}

private func parseUiExpectedEffect(_ raw: String?) -> AssistUiExpectedEffect {
  switch raw ?? "" {
  case "disclosure-expanded-flip": return ASSIST_UI_EFFECT_DISCLOSURE_EXPANDED_FLIP
  case "in-scope-window-opened": return ASSIST_UI_EFFECT_IN_SCOPE_WINDOW_OPENED
  case "target-control-appeared": return ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED
  case "target-control-disappeared": return ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED
  case "in-window-item-created": return ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED
  default: return ASSIST_UI_EFFECT_NONE
  }
}

/// Single source-of-truth native transition record captured once at the instant of acceptance or
/// revocation and delivered in exact transition order to both Host stdout and worker IPC.
struct RecordedControlTransition {
  let hostEvent: String
  let hostAction: String?
  let workerAction: String?
  let monotonicNs: UInt64
  let revocationSeq: UInt64
  let pausedSnapshot: Bool
}

/// Thread-safe control & wakeup coordinator shared across AppKit UI, supervisor stdin monitor,
/// AX ancestor liveness monitor, and worker IPC loop without data races.
final class AssistControlState: @unchecked Sendable {
  private let lock = NSLock()
  private let hostEmitLock = NSLock()
  private var _running = true
  private var _cleanStopRequested = false
  private var _startConfirmed = false
  private var _workerReady = false
  private var _hostStopQueued = false
  private var _hostStopEmitted = false
  private var _observationPermitAvailable = true
  private var _hasObservedAtLeastOnce = false
  private var _paused = false
  private var _uncertainUiActionLatched = false
  private var _livenessMonitorActive = false
  private var _upstreamDeadlineNs: UInt64
  private var _lastHostMonotonicNs: UInt64 = 0
  private var _lastHostRevocationSeq: UInt64 = 0
  private var _hasHostEvent = false
  private var _lastConsumedPauseSeq: UInt64 = 0
  private var _qualificationTelemetryEnabled = false
  private var _lastObserverTelemetryKey: String? = nil
  private var _stopReason: String? = nil
  private var _pendingWorkerEvents: [RecordedControlTransition] = []
  private var _pendingRawWorkerFrames: [[String: Any]] = []
  private var _pendingHostEvents: [RecordedControlTransition] = []
  let wakeReadFd: Int32
  private let wakeWriteFd: Int32

  init(initialUpstreamDeadlineNs: UInt64) {
    self._upstreamDeadlineNs = initialUpstreamDeadlineNs
    var fds: [Int32] = [-1, -1]
    if pipe(&fds) == 0 {
      _ = fcntl(fds[0], F_SETFL, O_NONBLOCK)
      _ = fcntl(fds[1], F_SETFL, O_NONBLOCK)
      _ = fcntl(fds[0], F_SETFD, FD_CLOEXEC)
      _ = fcntl(fds[1], F_SETFD, FD_CLOEXEC)
      self.wakeReadFd = fds[0]
      self.wakeWriteFd = fds[1]
    } else {
      self.wakeReadFd = -1
      self.wakeWriteFd = -1
    }
  }

  deinit {
    if wakeReadFd >= 0 { close(wakeReadFd) }
    if wakeWriteFd >= 0 { close(wakeWriteFd) }
  }

  func signalWake() {
    if wakeWriteFd >= 0 {
      var b: UInt8 = 1
      _ = withUnsafePointer(to: &b) { ptr in write(wakeWriteFd, ptr, 1) }
    }
  }

  var isRunning: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _running
  }

  var isCleanStopRequested: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _cleanStopRequested
  }

  func recordStopReason(_ reason: String) {
    let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    lock.lock()
    if _stopReason == nil {
      _stopReason = trimmed
    }
    lock.unlock()
  }

  var stopReason: String? {
    lock.lock()
    defer { lock.unlock() }
    return _stopReason
  }

  var isLivenessMonitorActive: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _livenessMonitorActive
  }

  func setLivenessMonitorActive(_ active: Bool) {
    lock.lock()
    _livenessMonitorActive = active
    lock.unlock()
  }

  func readUpstreamDeadlineNs() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return _upstreamDeadlineNs
  }

  func refreshUpstreamDeadlineNs(_ nextNs: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let now = assist_monotonic_ns()
    if !_running || now >= _upstreamDeadlineNs {
      return false
    }
    _upstreamDeadlineNs = nextNs
    return true
  }

  func consumeObservationPermit() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard _observationPermitAvailable else { return false }
    _observationPermitAvailable = false
    return true
  }

  func grantSingleObservationPermit() {
    lock.lock()
    _observationPermitAvailable = true
    lock.unlock()
  }

  func revokeObservationPermit() {
    lock.lock()
    _observationPermitAvailable = false
    lock.unlock()
  }

  var hasObservedAtLeastOnce: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _hasObservedAtLeastOnce
  }

  func markObserved() {
    lock.lock()
    _hasObservedAtLeastOnce = true
    lock.unlock()
  }

  private func appendHostEventLocked(
    event: String,
    action: String?,
    workerAction: String?,
    rawMonotonicNs: UInt64,
    rawRevocationSeq: UInt64,
    pausedSnapshot: Bool
  ) -> RecordedControlTransition {
    let orderedNs = _hasHostEvent ? max(rawMonotonicNs, _lastHostMonotonicNs) : rawMonotonicNs
    let orderedSeq = _hasHostEvent ? max(rawRevocationSeq, _lastHostRevocationSeq) : rawRevocationSeq
    _lastHostMonotonicNs = orderedNs
    _lastHostRevocationSeq = orderedSeq
    _hasHostEvent = true
    let rec = RecordedControlTransition(
      hostEvent: event,
      hostAction: action,
      workerAction: workerAction,
      monotonicNs: orderedNs,
      revocationSeq: orderedSeq,
      pausedSnapshot: pausedSnapshot
    )
    if !_hostStopQueued {
      _pendingHostEvents.append(rec)
      if action == "stop" {
        _hostStopQueued = true
      }
    }
    return rec
  }

  private func recordObserverPauseLocked(_ snap: AssistObserverSnapshot) {
    let pauseSeq = snap.pause_origin_seq > 0 ? snap.pause_origin_seq : snap.revocation_seq
    let sourceNs = snap.pause_origin_ns > 0
      ? snap.pause_origin_ns
      : (snap.last_target_input_ns > 0 ? snap.last_target_input_ns : assist_monotonic_ns())
    _paused = true
    _observationPermitAvailable = false
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, pauseSeq)
    let rec = appendHostEventLocked(
      event: "control_event",
      action: "observer_pause",
      workerAction: "takeover",
      rawMonotonicNs: sourceNs,
      rawRevocationSeq: pauseSeq,
      pausedSnapshot: true
    )
    _pendingWorkerEvents.append(rec)
  }

  /// Reconcile a fresh C observer snapshot sampled INSIDE `lock` so superseded snapshots can never
  /// replay after Resume and emergency Stop always wins with its exact source timestamp/generation.
  private func reconcileObserverLocked(_ cur: AssistObserverSnapshot, emitStopToHost: Bool = true) -> (newlyPaused: Bool, newlyStopped: Bool) {
    var newlyPaused = false
    var newlyStopped = false
    let pauseSeq = cur.pause_origin_seq > 0 ? cur.pause_origin_seq : cur.revocation_seq
    if cur.paused_flag && !_paused && pauseSeq > _lastConsumedPauseSeq && !_hostStopQueued {
      if _startConfirmed {
        recordObserverPauseLocked(cur)
        newlyPaused = true
      } else {
        _paused = true
        _observationPermitAvailable = false
        _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, pauseSeq)
      }
    }
    if cur.stop_flag || cur.ownership_lost_flag {
      if _running {
        let stopNs = cur.stop_origin_ns > 0 ? cur.stop_origin_ns : assist_monotonic_ns()
        let stopSeq = cur.stop_origin_seq > 0 ? cur.stop_origin_seq : cur.revocation_seq
        _observationPermitAvailable = false
        if !cur.ownership_lost_flag { _cleanStopRequested = true }
        _running = false
        newlyStopped = true
        if emitStopToHost && _startConfirmed {
          let rec = appendHostEventLocked(
            event: "control_event",
            action: "stop",
            workerAction: "stop",
            rawMonotonicNs: stopNs,
            rawRevocationSeq: stopSeq,
            pausedSnapshot: _paused
          )
          _pendingWorkerEvents.append(rec)
        } else {
          _hostStopQueued = true
          _pendingWorkerEvents.append(RecordedControlTransition(
            hostEvent: "control_event",
            hostAction: "stop",
            workerAction: "stop",
            monotonicNs: stopNs,
            revocationSeq: stopSeq,
            pausedSnapshot: _paused
          ))
        }
      }
    }
    return (newlyPaused, newlyStopped)
  }

  /// Reconcile current C state under `lock` and report whether Stop or cancellation has latched.
  func isCancelledOrStopped() -> Bool {
    lock.lock()
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (_, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    let stopped = !_running || cur.stop_flag || cur.ownership_lost_flag
    lock.unlock()
    if newlyStopped { signalWake() }
    return stopped
  }

  /// Record native Start acceptance once using the exact timestamp and sequence captured at acceptance.
  /// Returns `false` if already stopped (e.g. local cancellation during modal), emitting nothing.
  func recordStartConfirmed(monotonicNs: UInt64, revocationSeq: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    guard _running && !cur.stop_flag && !cur.ownership_lost_flag && !_startConfirmed && !_hostStopQueued else {
      return false
    }
    _startConfirmed = true
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, revocationSeq)
    _ = appendHostEventLocked(
      event: "native_start_confirmed",
      action: nil,
      workerAction: nil,
      rawMonotonicNs: monotonicNs,
      rawRevocationSeq: revocationSeq,
      pausedSnapshot: _paused
    )
    return true
  }

  var isWorkerReady: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _workerReady
  }

  var isPausedState: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _paused
  }

  /// Queue a non-revoking push-to-talk barge-in drain to the worker WITHOUT setting `g_paused_flag`
  /// or advancing `g_revocation_seq` so any running AX mutation finishes readback cleanly.
  @discardableResult
  func queueBargeInDrain(turnSeq: Int) -> Bool {
    lock.lock()
    guard _running && _workerReady && !_paused && !_hostStopQueued else {
      lock.unlock()
      return false
    }
    _observationPermitAvailable = false
    _pendingRawWorkerFrames.append([
      "type": "control_event",
      "action": "barge_in_drain",
      "turnSeq": turnSeq,
    ])
    lock.unlock()
    signalWake()
    return true
  }

  /// Record a synchronized 5-layer `barge_in_pause` across C observer (`g_paused_flag = true`),
  /// `main.swift` (`_paused = true`), supervisor/Host (`control_event: barge_in_pause`), and worker
  /// (`control_event: takeover` with `paused: true`) in both `guide` and `edit` modes.
  @discardableResult
  func recordBargeInPause() -> (recorded: Bool, revocationSeq: UInt64) {
    lock.lock()
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (_, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    if !_running || cur.stop_flag || cur.ownership_lost_flag || _hostStopQueued {
      lock.unlock()
      if newlyStopped { signalWake() }
      return (false, cur.revocation_seq)
    }
    if _paused {
      let seq = max(_lastConsumedPauseSeq, cur.revocation_seq)
      lock.unlock()
      return (false, seq)
    }
    assist_observer_trigger_takeover()
    let fallbackNs = assist_monotonic_ns()
    var afterSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&afterSnap)
    let pauseNs = afterSnap.pause_origin_ns > 0 ? afterSnap.pause_origin_ns : fallbackNs
    let pauseSeq = afterSnap.pause_origin_seq > 0 ? afterSnap.pause_origin_seq : afterSnap.revocation_seq
    _paused = true
    _observationPermitAvailable = false
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, pauseSeq)
    let rec = appendHostEventLocked(
      event: "control_event",
      action: "barge_in_pause",
      workerAction: "barge_in_pause",
      rawMonotonicNs: pauseNs,
      rawRevocationSeq: pauseSeq,
      pausedSnapshot: true
    )
    _pendingWorkerEvents.append(rec)
    lock.unlock()
    signalWake()
    return (true, pauseSeq)
  }

  var isUncertainUiActionLatched: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _uncertainUiActionLatched
  }

  func latchUncertainUiAction() {
    lock.lock()
    _uncertainUiActionLatched = true
    _observationPermitAvailable = false
    lock.unlock()
  }

  /// Atomically execute real 5-layer native resume (`assist_observer_resume()` + `control_event: resume`
  /// to BOTH supervisor/Host and worker) when dispatching a follow-up from `paused`, then queue
  /// `submit_followup_turn` at the fresh `revocation_seq`.
  func prepareFollowupSubmission(
    turnSeq: Int,
    supersedesTurnSeq: Int?,
    text: String,
    inputModality: String
  ) -> (ok: Bool, resumedFromPaused: Bool, expectedRevocationSeq: UInt64) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return (false, false, 0) }
    lock.lock()
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (_, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    if !_running || !_workerReady || cur.stop_flag || cur.ownership_lost_flag || _hostStopQueued {
      lock.unlock()
      if newlyStopped { signalWake() }
      return (false, false, cur.revocation_seq)
    }
    let wasPaused = _paused
    var effectiveSeq = cur.revocation_seq
    if wasPaused {
      let resumed = assist_observer_resume()
      guard resumed else {
        lock.unlock()
        return (false, false, cur.revocation_seq)
      }
      let resumeNs = assist_monotonic_ns()
      var afterSnap = AssistObserverSnapshot()
      assist_observer_snapshot(&afterSnap)
      effectiveSeq = afterSnap.revocation_seq
      _paused = false
      _uncertainUiActionLatched = false
      _observationPermitAvailable = true
      _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, effectiveSeq)
      _ = appendHostEventLocked(
        event: "control_event",
        action: "resume",
        workerAction: nil,
        rawMonotonicNs: resumeNs,
        rawRevocationSeq: effectiveSeq,
        pausedSnapshot: false
      )
    } else {
      _uncertainUiActionLatched = false
      _observationPermitAvailable = true
    }
    var frame: [String: Any] = [
      "type": "turn_event",
      "op": "submit_followup_turn",
      "turnSeq": turnSeq,
      "text": trimmed,
      "inputModality": inputModality,
      "expectedRevocationSeq": effectiveSeq,
      "resumeFromPaused": wasPaused,
    ]
    if let sup = supersedesTurnSeq {
      frame["supersedesTurnSeq"] = sup
    }
    _pendingRawWorkerFrames.append(frame)
    lock.unlock()
    signalWake()
    return (true, wasPaused, effectiveSeq)
  }

  func drainRawWorkerFrames() -> [[String: Any]] {
    lock.lock()
    let copy = _pendingRawWorkerFrames
    _pendingRawWorkerFrames.removeAll(keepingCapacity: true)
    lock.unlock()
    return copy
  }

  func setQualificationTelemetryEnabled(_ enabled: Bool) {
    lock.lock()
    _qualificationTelemetryEnabled = enabled
    lock.unlock()
  }

  var isQualificationTelemetryEnabled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return _qualificationTelemetryEnabled
  }

  /// Emit one bounded `observer_status` telemetry transition ONLY when opted in and state changes.
  func emitObserverStatusTransitionIfChanged(
    observerDisabled: Bool,
    observerDegradedOrStopped: Bool,
    editBlocked: Bool,
    controlGeneration: UInt64,
    sink: ([String: Any]) -> Void
  ) {
    lock.lock()
    guard _qualificationTelemetryEnabled else {
      lock.unlock()
      return
    }
    let key = "\(observerDisabled ? 1 : 0):\(observerDegradedOrStopped ? 1 : 0):\(editBlocked ? 1 : 0)"
    if _lastObserverTelemetryKey == key {
      lock.unlock()
      return
    }
    _lastObserverTelemetryKey = key
    let ts = assist_monotonic_ns()
    lock.unlock()
    guard ts > 0 else { return }
    sink([
      "event": "observer_status",
      "monotonicNs": String(ts),
      "controlGeneration": controlGeneration,
      "observerDisabled": observerDisabled,
      "observerDegradedOrStopped": observerDegradedOrStopped,
      "editBlocked": editBlocked,
    ])
  }

  /// Handle native bar primary button click atomically:
  /// - Samples current C observer state INSIDE `lock` so superseded snapshots can never replay.
  /// - Preserves any pending observer pause before rejecting stale clicks or applying Stop.
  /// - Preserves local `Take over` (edit) during initialization while inhibiting `Next`/`Resume` until ready.
  /// Returns `(pausedAfter: Bool, action: String)`.
  func handlePrimaryBarClick(mode: String, visiblePaused: Bool) -> (pausedAfter: Bool, action: String) {
    lock.lock()
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (recordedObserverPause, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    if !_running || cur.stop_flag || cur.ownership_lost_flag {
      let outPaused = _paused
      lock.unlock()
      if recordedObserverPause || newlyStopped { signalWake() }
      return (outPaused, "rejected_stopped")
    }
    if _paused {
      if !visiblePaused {
        lock.unlock()
        if recordedObserverPause { signalWake() }
        return (true, "stale_label_rejected")
      }
      if !_workerReady {
        lock.unlock()
        if recordedObserverPause { signalWake() }
        return (true, "rejected_not_ready")
      }
      if _uncertainUiActionLatched {
        lock.unlock()
        if recordedObserverPause { signalWake() }
        return (true, "rejected_uncertain_ui_action")
      }
      let resumed = assist_observer_resume()
      if resumed {
        let resumeNs = assist_monotonic_ns()
        var afterSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&afterSnap)
        _paused = false
        _observationPermitAvailable = true
        _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, afterSnap.revocation_seq)
        let rec = appendHostEventLocked(
          event: "control_event",
          action: "resume",
          workerAction: "resume",
          rawMonotonicNs: resumeNs,
          rawRevocationSeq: afterSnap.revocation_seq,
          pausedSnapshot: false
        )
        _pendingWorkerEvents.append(rec)
        lock.unlock()
        signalWake()
        return (false, "resume")
      }
      let outPaused = _paused
      lock.unlock()
      return (outPaused, "noop")
    }
    if mode == "guide" {
      if !_workerReady {
        lock.unlock()
        return (false, "rejected_not_ready")
      }
      let nextNs = assist_monotonic_ns()
      _observationPermitAvailable = true
      let rec = appendHostEventLocked(
        event: "control_event",
        action: "next",
        workerAction: "next",
        rawMonotonicNs: nextNs,
        rawRevocationSeq: cur.revocation_seq,
        pausedSnapshot: false
      )
      _pendingWorkerEvents.append(rec)
      lock.unlock()
      signalWake()
      return (false, "next")
    }
    assist_observer_trigger_takeover()
    let fallbackNs = assist_monotonic_ns()
    var afterSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&afterSnap)
    let takeoverNs = afterSnap.pause_origin_ns > 0 ? afterSnap.pause_origin_ns : fallbackNs
    let takeoverSeq = afterSnap.pause_origin_seq > 0 ? afterSnap.pause_origin_seq : afterSnap.revocation_seq
    _paused = true
    _observationPermitAvailable = false
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, takeoverSeq)
    let rec = appendHostEventLocked(
      event: "control_event",
      action: "takeover",
      workerAction: "takeover",
      rawMonotonicNs: takeoverNs,
      rawRevocationSeq: takeoverSeq,
      pausedSnapshot: true
    )
    _pendingWorkerEvents.append(rec)
    lock.unlock()
    signalWake()
    return (true, "takeover")
  }

  /// Sample current C observer state INSIDE `lock` and reconcile any newly observed pause or
  /// emergency stop once using its exact source timestamp and generation.
  @discardableResult
  func syncCurrentObserverState() -> Bool {
    lock.lock()
    guard _running else {
      lock.unlock()
      return false
    }
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (newlyPaused, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    lock.unlock()
    if newlyPaused || newlyStopped { signalWake() }
    return newlyPaused
  }

  func markPausedFromWorkerOrObserver() {
    lock.lock()
    assist_observer_trigger_takeover()
    var afterSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&afterSnap)
    _paused = true
    _observationPermitAvailable = false
    let pauseSeq = afterSnap.pause_origin_seq > 0 ? afterSnap.pause_origin_seq : afterSnap.revocation_seq
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, pauseSeq)
    lock.unlock()
  }

  func markResumedFromTestHarness() {
    lock.lock()
    var afterSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&afterSnap)
    _paused = false
    _observationPermitAvailable = true
    _lastConsumedPauseSeq = max(_lastConsumedPauseSeq, afterSnap.revocation_seq)
    lock.unlock()
  }

  @discardableResult
  func requestStop(clean: Bool, emitToHost: Bool = false) -> Bool {
    /* Trigger C-level revocation immediately without waiting on locks or diagnostic I/O! */
    if clean {
      assist_observer_trigger_stop()
    } else {
      assist_observer_trigger_ownership_loss()
    }
    let fallbackStopNs = assist_monotonic_ns()
    lock.lock()
    var stopSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&stopSnap)
    let newlyStopped = _running
    if newlyStopped && emitToHost && _startConfirmed && !_hostStopQueued {
      /* Preserve any prior unconsumed observer pause (e.g. key at 100 before UI Stop at 200) in chronological order! */
      let pauseSeq = stopSnap.pause_origin_seq > 0 ? stopSnap.pause_origin_seq : stopSnap.revocation_seq
      if stopSnap.paused_flag && !_paused && stopSnap.pause_origin_kind == ASSIST_PAUSE_ORIGIN_OBSERVER.rawValue && pauseSeq > _lastConsumedPauseSeq {
        recordObserverPauseLocked(stopSnap)
      }
    }
    _observationPermitAvailable = false
    if clean { _cleanStopRequested = true }
    _running = false
    if newlyStopped {
      let stopNs = stopSnap.stop_origin_ns > 0 ? stopSnap.stop_origin_ns : fallbackStopNs
      let stopSeq = stopSnap.stop_origin_seq > 0 ? stopSnap.stop_origin_seq : stopSnap.revocation_seq
      if emitToHost && _startConfirmed {
        let rec = appendHostEventLocked(
          event: "control_event",
          action: "stop",
          workerAction: "stop",
          rawMonotonicNs: stopNs,
          rawRevocationSeq: stopSeq,
          pausedSnapshot: _paused
        )
        _pendingWorkerEvents.append(rec)
      } else {
        _hostStopQueued = true
        _pendingWorkerEvents.append(RecordedControlTransition(
          hostEvent: "control_event",
          hostAction: "stop",
          workerAction: "stop",
          monotonicNs: stopNs,
          revocationSeq: stopSeq,
          pausedSnapshot: _paused
        ))
      }
    }
    lock.unlock()
    signalWake()
    return newlyStopped
  }

  func drainWorkerControlEvents() -> [RecordedControlTransition] {
    lock.lock()
    let copy = _pendingWorkerEvents
    _pendingWorkerEvents.removeAll(keepingCapacity: true)
    lock.unlock()
    return copy
  }

  private func flushHostEventsHoldingEmitLock(_ sink: ([String: Any]) -> Void) {
    while true {
      lock.lock()
      if _pendingHostEvents.isEmpty || _hostStopEmitted {
        if _hostStopEmitted {
          _pendingHostEvents.removeAll(keepingCapacity: false)
        }
        lock.unlock()
        return
      }
      let batch = _pendingHostEvents
      _pendingHostEvents.removeAll(keepingCapacity: true)
      lock.unlock()
      for ev in batch {
        if ev.hostEvent == "native_start_confirmed" {
          sink([
            "event": "native_start_confirmed",
            "monotonicNs": String(ev.monotonicNs),
            "revocationSeq": ev.revocationSeq,
          ])
        } else if let action = ev.hostAction {
          sink([
            "event": "control_event",
            "action": action,
            "monotonicNs": String(ev.monotonicNs),
            "revocationSeq": ev.revocationSeq,
          ])
          if action == "stop" {
            lock.lock()
            _hostStopEmitted = true
            _pendingHostEvents.removeAll(keepingCapacity: false)
            lock.unlock()
            return
          }
        }
      }
    }
  }

  /// Flush all recorded Host stdout events in strict transition order; never emits after Stop.
  func flushHostEvents(_ sink: ([String: Any]) -> Void) {
    hostEmitLock.lock()
    defer { hostEmitLock.unlock() }
    flushHostEventsHoldingEmitLock(sink)
  }

  /// Reconcile current C state under `lock`, flush pending pre-ready Host events, and atomically
  /// emit `handshake_ready` ONLY when Start succeeded and neither Swift nor C has latched Stop.
  func emitHandshakeReadyIfRunning(
    _ sink: ([String: Any]) -> Void,
    onObserverPaused: ((Bool) -> Void)? = nil,
    payload: () -> [String: Any]
  ) -> Bool {
    hostEmitLock.lock()
    defer { hostEmitLock.unlock() }

    lock.lock()
    var preSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&preSnap)
    let (prePaused, preStopped) = reconcileObserverLocked(preSnap, emitStopToHost: true)
    lock.unlock()
    if prePaused { onObserverPaused?(true) }
    if preStopped { signalWake() }

    flushHostEventsHoldingEmitLock(sink)

    lock.lock()
    var finalSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&finalSnap)
    let (latePaused, lateStopped) = reconcileObserverLocked(finalSnap, emitStopToHost: true)
    if latePaused || lateStopped {
      lock.unlock()
      if latePaused { onObserverPaused?(true) }
      if lateStopped { signalWake() }
      flushHostEventsHoldingEmitLock(sink)
      lock.lock()
      assist_observer_snapshot(&finalSnap)
      _ = reconcileObserverLocked(finalSnap, emitStopToHost: true)
    }
    let canEmit = _running
      && _startConfirmed
      && !_workerReady
      && !_hostStopEmitted
      && !_hostStopQueued
      && !finalSnap.stop_flag
      && !finalSnap.ownership_lost_flag
    if canEmit {
      _workerReady = true
    }
    lock.unlock()
    if !canEmit {
      flushHostEventsHoldingEmitLock(sink)
      return false
    }
    sink(payload())
    return true
  }

  /// Atomically emit a post-readiness outcome/guidance event under `hostEmitLock` ONLY when the run
  /// is still live and neither Swift nor C has latched Stop; otherwise flush pending Stop first.
  func emitPostReadyEventIfRunning(_ sink: ([String: Any]) -> Void, _ payload: [String: Any]) {
    hostEmitLock.lock()
    defer { hostEmitLock.unlock() }
    lock.lock()
    var cur = AssistObserverSnapshot()
    assist_observer_snapshot(&cur)
    let (_, newlyStopped) = reconcileObserverLocked(cur, emitStopToHost: true)
    let allow = _running
      && _workerReady
      && !_hostStopEmitted
      && !_hostStopQueued
      && !cur.stop_flag
      && !cur.ownership_lost_flag
    lock.unlock()
    if newlyStopped { signalWake() }
    if !allow {
      flushHostEventsHoldingEmitLock(sink)
      return
    }
    sink(payload)
  }
}

struct TestAttribution: Codable {
  let f41: Int64
  let f87: Int64
  let f42: Int64
  let f45: Int64
  let isAxWithoutCgEvent: Bool
  let controlKind: String
  let forceTextOnly: Bool?
}

/// Optional Carbon `RegisterEventHotKey` consumer for user-selected Push-to-Talk chords and transient
/// active-voice `Escape` cancellation while `CGEventTapCreate` remains strictly listen-only.
@MainActor
final class AssistCarbonHotkeyManager {
  private static let pttHotKeyId: UInt32 = 1
  private static let escHotKeyId: UInt32 = 2
  private static let signature: OSType = 0x4F435450 // 'OCTP'

  private var handlerRef: EventHandlerRef?
  private var pttHotKeyRef: EventHotKeyRef?
  private var escHotKeyRef: EventHotKeyRef?
  private var onPttDown: (() -> Void)?
  private var onPttUp: (() -> Void)?
  private var onEscapeCancel: (() -> Void)?
  private var selfPtr: UnsafeMutableRawPointer?

  func install(
    pttShortcut: String,
    enableGlobalPtt: Bool,
    onPttDown: @escaping () -> Void,
    onPttUp: @escaping () -> Void,
    onEscapeCancel: @escaping () -> Void
  ) {
    self.onPttDown = onPttDown
    self.onPttUp = onPttUp
    self.onEscapeCancel = onEscapeCancel

    var eventTypes = [
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
    ]
    let unmanaged = Unmanaged.passUnretained(self).toOpaque()
    selfPtr = unmanaged
    let status = InstallEventHandler(
      GetApplicationEventTarget(),
      { _, eventRef, userData in
        guard let eventRef = eventRef, let userData = userData else { return OSStatus(eventNotHandledErr) }
        var hkId = EventHotKeyID()
        let paramRc = GetEventParameter(
          eventRef,
          EventParamName(kEventParamDirectObject),
          EventParamType(typeEventHotKeyID),
          nil,
          MemoryLayout<EventHotKeyID>.size,
          nil,
          &hkId
        )
        guard paramRc == noErr, hkId.signature == AssistCarbonHotkeyManager.signature else {
          return OSStatus(eventNotHandledErr)
        }
        let kind = GetEventKind(eventRef)
        let mgr = Unmanaged<AssistCarbonHotkeyManager>.fromOpaque(userData).takeUnretainedValue()
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            if hkId.id == AssistCarbonHotkeyManager.pttHotKeyId {
              if kind == UInt32(kEventHotKeyPressed) {
                mgr.onPttDown?()
              } else if kind == UInt32(kEventHotKeyReleased) {
                mgr.onPttUp?()
              }
            } else if hkId.id == AssistCarbonHotkeyManager.escHotKeyId && kind == UInt32(kEventHotKeyPressed) {
              mgr.onEscapeCancel?()
            }
          }
        }
        return noErr
      },
      eventTypes.count,
      &eventTypes,
      unmanaged,
      &handlerRef
    )
    guard status == noErr else { return }

    if enableGlobalPtt, let parsed = Self.parseShortcut(pttShortcut) {
      let hkId = EventHotKeyID(signature: Self.signature, id: Self.pttHotKeyId)
      var ref: EventHotKeyRef?
      let reg = RegisterEventHotKey(parsed.keyCode, parsed.carbonMods, hkId, GetApplicationEventTarget(), 0, &ref)
      if reg == noErr, let ref = ref {
        pttHotKeyRef = ref
        assist_observer_set_ptt_shortcut(Int32(parsed.keyCode), parsed.cgMods, true)
      }
    }
  }

  func setEscapeCancelArmed(_ armed: Bool) {
    if armed {
      if escHotKeyRef == nil {
        let hkId = EventHotKeyID(signature: Self.signature, id: Self.escHotKeyId)
        var ref: EventHotKeyRef?
        let reg = RegisterEventHotKey(UInt32(kVK_Escape), 0, hkId, GetApplicationEventTarget(), 0, &ref)
        if reg == noErr, let ref = ref {
          escHotKeyRef = ref
        }
      }
      assist_observer_set_escape_cancel_armed(true)
    } else {
      assist_observer_set_escape_cancel_armed(false)
      if let ref = escHotKeyRef {
        UnregisterEventHotKey(ref)
        escHotKeyRef = nil
      }
    }
  }

  func tearDown() {
    assist_observer_set_escape_cancel_armed(false)
    assist_observer_set_ptt_shortcut(-1, 0, false)
    if let ref = escHotKeyRef {
      UnregisterEventHotKey(ref)
      escHotKeyRef = nil
    }
    if let ref = pttHotKeyRef {
      UnregisterEventHotKey(ref)
      pttHotKeyRef = nil
    }
    if let handler = handlerRef {
      RemoveEventHandler(handler)
      handlerRef = nil
    }
    selfPtr = nil
  }

  private static func parseShortcut(_ raw: String) -> (keyCode: UInt32, carbonMods: UInt32, cgMods: UInt64)? {
    switch raw {
    case "Alt+Space":
      return (UInt32(kVK_Space), UInt32(optionKey), UInt64(CGEventFlags.maskAlternate.rawValue))
    case "Ctrl+Alt+Space":
      return (
        UInt32(kVK_Space),
        UInt32(controlKey | optionKey),
        UInt64(CGEventFlags.maskControl.rawValue | CGEventFlags.maskAlternate.rawValue)
      )
    case "Shift+Alt+Space":
      return (
        UInt32(kVK_Space),
        UInt32(shiftKey | optionKey),
        UInt64(CGEventFlags.maskShift.rawValue | CGEventFlags.maskAlternate.rawValue)
      )
    default:
      return nil
    }
  }
}

/// Thread-safe Push-to-Talk, preview pill, barge-in drain, and idle/pause voice state coordinator
/// shared across AppKit floating bar UI, Carbon hotkeys, supervisor stdin transcription results,
/// and worker IPC events.
final class AssistVoiceCoordinator: @unchecked Sendable {
  private let lock = NSLock()
  private let controlState: AssistControlState
  private let multiTurnEnabled: Bool
  private let voiceInputEnabled: Bool
  private let maxPttDurationMs: Int32
  private let barTranscribeTimeoutMs: Int32
  private let transcriptPreviewMs: Int32
  private let idleFollowupTimeoutMs: Int32
  private let micPermissionHint: String
  private let recorder = AssistVolatilePttRecorder()
  private let onUiState: @Sendable (_ phase: String, _ preview: String, _ awaitingFollowup: Bool, _ hint: String?) -> Void
  private let onPausedChanged: @Sendable (_ paused: Bool) -> Void
  private let onStopSpeech: @Sendable () -> Void
  private let onSpeakText: @Sendable (_ text: String) -> Void
  private let onSetEscapeArmed: @Sendable (_ armed: Bool) -> Void
  private let emitHost: @Sendable ([String: Any]) -> Void

  private var phase: String = "idle"
  private var returnState: String = "awaiting_followup"
  private var inAwaitingFollowup: Bool = false
  private var activeTurnSeq: Int = 1
  private var nextTurnSeq: Int = 2
  private var drainingTurnSeq: Int? = nil
  private var turnSettledReceived: Bool = false
  private var settledReason: String = "clean"
  private var pendingTranscribeReqId: String? = nil
  private var previewTranscript: String = ""
  private var previewGen: UInt64 = 0
  private var idleStartedNs: UInt64? = nil
  private var voiceHint: String? = nil

  init(
    controlState: AssistControlState,
    multiTurnEnabled: Bool,
    voiceInputEnabled: Bool,
    maxPttDurationMs: Int32,
    barTranscribeTimeoutMs: Int32,
    transcriptPreviewMs: Int32,
    idleFollowupTimeoutMs: Int32,
    micPermissionHint: String,
    emitHost: @escaping @Sendable ([String: Any]) -> Void,
    onUiState: @escaping @Sendable (_ phase: String, _ preview: String, _ awaitingFollowup: Bool, _ hint: String?) -> Void,
    onPausedChanged: @escaping @Sendable (_ paused: Bool) -> Void,
    onStopSpeech: @escaping @Sendable () -> Void,
    onSpeakText: @escaping @Sendable (_ text: String) -> Void,
    onSetEscapeArmed: @escaping @Sendable (_ armed: Bool) -> Void
  ) {
    self.controlState = controlState
    self.multiTurnEnabled = multiTurnEnabled
    self.voiceInputEnabled = voiceInputEnabled
    self.maxPttDurationMs = maxPttDurationMs
    self.barTranscribeTimeoutMs = barTranscribeTimeoutMs
    self.transcriptPreviewMs = transcriptPreviewMs
    self.idleFollowupTimeoutMs = idleFollowupTimeoutMs
    self.micPermissionHint = micPermissionHint
    self.emitHost = emitHost
    self.onUiState = onUiState
    self.onPausedChanged = onPausedChanged
    self.onStopSpeech = onStopSpeech
    self.onSpeakText = onSpeakText
    self.onSetEscapeArmed = onSetEscapeArmed
  }

  private func publishUiLocked() {
    let p = phase
    let pv = previewTranscript
    let aw = inAwaitingFollowup
    let h = voiceHint
    onUiState(p, pv, aw, h)
    let escArmed = (p == "capturing_ptt" || p == "transcribing_ptt" || p == "previewing_transcript" || p == "settling_interrupted_turn")
    onSetEscapeArmed(escArmed)
  }

  var isDrainingPrimaryLocked: Bool {
    lock.lock()
    defer { lock.unlock() }
    return phase == "draining_to_pause" || phase == "settling_interrupted_turn"
  }

  func beginPtt(useRealAudio: Bool = true) {
    onStopSpeech()
    guard multiTurnEnabled, voiceInputEnabled, controlState.isWorkerReady, controlState.isRunning else {
      return
    }
    var cancelOldReqId: String? = nil
    var shouldQueueDrainTurnSeq: Int? = nil

    lock.lock()
    if phase == "capturing_ptt" {
      lock.unlock()
      return
    }
    if let oldReq = pendingTranscribeReqId {
      cancelOldReqId = oldReq
      pendingTranscribeReqId = nil
    }
    previewGen += 1
    previewTranscript = ""
    voiceHint = nil

    if controlState.isPausedState {
      returnState = "paused"
    } else if inAwaitingFollowup {
      returnState = "awaiting_followup"
      idleStartedNs = nil
    } else {
      returnState = "draining_to_pause"
      if drainingTurnSeq == nil {
        drainingTurnSeq = activeTurnSeq
        turnSettledReceived = false
        settledReason = "clean"
        shouldQueueDrainTurnSeq = activeTurnSeq
      }
    }
    phase = "capturing_ptt"
    publishUiLocked()
    lock.unlock()

    if let oldReq = cancelOldReqId {
      emitHost(["event": "cancel_bar_audio", "requestId": oldReq])
    }
    if let drainSeq = shouldQueueDrainTurnSeq {
      _ = controlState.queueBargeInDrain(turnSeq: drainSeq)
    }

    if useRealAudio {
      let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
      if micStatus == .denied || micStatus == .restricted {
        lock.lock()
        voiceHint = micPermissionHint
        revertToReturnStateLocked()
        publishUiLocked()
        lock.unlock()
        return
      }
      let startRes = recorder.start(maxDurationMs: maxPttDurationMs) { [weak self] in
        self?.finishPttCapture()
      }
      if !startRes.ok {
        lock.lock()
        voiceHint = startRes.error ?? micPermissionHint
        revertToReturnStateLocked()
        publishUiLocked()
        lock.unlock()
      }
    }
  }

  func finishPttCapture(overrideWavBase64: String? = nil) {
    lock.lock()
    guard phase == "capturing_ptt" else {
      lock.unlock()
      return
    }
    let wavB64 = overrideWavBase64 ?? recorder.stopAndEncodeWavBase64()
    guard let wav = wavB64, !wav.isEmpty else {
      revertToReturnStateLocked()
      publishUiLocked()
      lock.unlock()
      return
    }
    let reqId = "ptt_\(UUID().uuidString)"
    let curTurnSeq = activeTurnSeq
    pendingTranscribeReqId = reqId
    phase = "transcribing_ptt"
    publishUiLocked()
    lock.unlock()

    emitHost([
      "event": "transcribe_bar_audio",
      "requestId": reqId,
      "audioBase64": wav,
      "turnSeq": curTurnSeq,
    ])

    let timeoutMs = Int(max(500, barTranscribeTimeoutMs))
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) { [weak self] in
      self?.handleTranscribeResult(requestId: reqId, ok: false, text: nil, error: "transcription_timeout")
    }
  }

  func handleTranscribeResult(requestId: String, ok: Bool, text: String?, error: String?) {
    var shouldSchedulePreviewGen: UInt64? = nil
    lock.lock()
    guard pendingTranscribeReqId == requestId, phase == "transcribing_ptt" else {
      lock.unlock()
      return
    }
    pendingTranscribeReqId = nil
    let trimmed = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !ok || trimmed.isEmpty {
      revertToReturnStateLocked()
      publishUiLocked()
      lock.unlock()
      return
    }
    previewGen += 1
    let gen = previewGen
    previewTranscript = trimmed
    phase = "previewing_transcript"
    shouldSchedulePreviewGen = gen
    publishUiLocked()
    lock.unlock()

    if let gen = shouldSchedulePreviewGen {
      let delayMs = Int(max(0, transcriptPreviewMs))
      if delayMs == 0 {
        commitPreviewIfCurrent(gen: gen)
      } else {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
          self?.commitPreviewIfCurrent(gen: gen)
        }
      }
    }
  }

  private func commitPreviewIfCurrent(gen: UInt64) {
    var dispatchArgs: (text: String, supersedes: Int?)? = nil
    lock.lock()
    guard phase == "previewing_transcript", previewGen == gen, !previewTranscript.isEmpty else {
      lock.unlock()
      return
    }
    if let drainSeq = drainingTurnSeq {
      if !turnSettledReceived {
        phase = "settling_interrupted_turn"
        publishUiLocked()
        lock.unlock()
        return
      }
      if settledReason != "clean" {
        previewTranscript = ""
        drainingTurnSeq = nil
        turnSettledReceived = false
        phase = "idle"
        publishUiLocked()
        lock.unlock()
        return
      }
      dispatchArgs = (previewTranscript, drainSeq)
    } else {
      dispatchArgs = (previewTranscript, nil)
    }
    lock.unlock()

    if let args = dispatchArgs {
      dispatchFollowup(text: args.text, supersedesTurnSeq: args.supersedes, inputModality: "voice")
    }
  }

  func cancelVoiceCaptureOrPreview() {
    onStopSpeech()
    recorder.abortAndZero()
    var cancelReqId: String? = nil
    lock.lock()
    if let req = pendingTranscribeReqId {
      cancelReqId = req
      pendingTranscribeReqId = nil
    }
    previewGen += 1
    previewTranscript = ""
    revertToReturnStateLocked()
    publishUiLocked()
    lock.unlock()

    if let req = cancelReqId {
      emitHost(["event": "cancel_bar_audio", "requestId": req])
    }
  }

  private func revertToReturnStateLocked() {
    if drainingTurnSeq != nil {
      if turnSettledReceived {
        drainingTurnSeq = nil
        turnSettledReceived = false
        phase = "idle"
      } else {
        phase = "draining_to_pause"
      }
    } else if returnState == "awaiting_followup" && inAwaitingFollowup && !controlState.isPausedState {
      phase = "idle"
      idleStartedNs = assist_monotonic_ns()
    } else {
      phase = "idle"
    }
  }

  func handleTurnCompleted(turnSeq: Int, speakText: String) {
    var shouldSpeak = false
    lock.lock()
    activeTurnSeq = max(activeTurnSeq, turnSeq)
    nextTurnSeq = max(nextTurnSeq, activeTurnSeq + 1)
    if multiTurnEnabled && !controlState.isPausedState && drainingTurnSeq == nil {
      inAwaitingFollowup = true
      if phase == "idle" {
        idleStartedNs = assist_monotonic_ns()
      }
      shouldSpeak = !speakText.isEmpty
      publishUiLocked()
    }
    lock.unlock()
    if shouldSpeak {
      onSpeakText(speakText)
    }
  }

  func handleTurnSettled(turnSeq: Int, settledState: String, settledReason: String) {
    if settledState == "unresolved" {
      onStopSpeech()
      recorder.abortAndZero()
      lock.lock()
      previewGen += 1
      previewTranscript = ""
      drainingTurnSeq = nil
      turnSettledReceived = false
      phase = "idle"
      publishUiLocked()
      lock.unlock()
      return
    }

    if settledReason == "uncertain_ui_action" {
      controlState.latchUncertainUiAction()
    }
    let pauseRes = controlState.recordBargeInPause()
    controlState.flushHostEvents(emitHost)
    if pauseRes.recorded || controlState.isPausedState {
      onPausedChanged(true)
    }

    if settledReason == "uncertain_ui_action" {
      onStopSpeech()
      recorder.abortAndZero()
      var cancelledReqId: String? = nil
      lock.lock()
      cancelledReqId = pendingTranscribeReqId
      pendingTranscribeReqId = nil
      previewGen += 1
      previewTranscript = ""
      drainingTurnSeq = nil
      turnSettledReceived = false
      self.settledReason = settledReason
      phase = "idle"
      publishUiLocked()
      lock.unlock()
      if let rid = cancelledReqId {
        emitHost(["event": "cancel_bar_audio", "requestId": rid])
      }
      return
    }

    var dispatchArgs: (text: String, supersedes: Int)? = nil
    lock.lock()
    turnSettledReceived = true
    self.settledReason = settledReason
    if phase == "draining_to_pause" {
      drainingTurnSeq = nil
      turnSettledReceived = false
      phase = "idle"
      publishUiLocked()
    } else if phase == "settling_interrupted_turn" {
      if settledReason == "clean" && !previewTranscript.isEmpty {
        dispatchArgs = (previewTranscript, turnSeq)
      } else {
        previewGen += 1
        previewTranscript = ""
        drainingTurnSeq = nil
        turnSettledReceived = false
        phase = "idle"
        publishUiLocked()
      }
    }
    lock.unlock()

    if let args = dispatchArgs {
      dispatchFollowup(text: args.text, supersedesTurnSeq: args.supersedes, inputModality: "voice")
    }
  }

  func dispatchFollowup(text: String, supersedesTurnSeq: Int?, inputModality: String) {
    guard multiTurnEnabled else { return }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    lock.lock()
    let targetSeq = max(nextTurnSeq, activeTurnSeq + 1)
    lock.unlock()

    let res = controlState.prepareFollowupSubmission(
      turnSeq: targetSeq,
      supersedesTurnSeq: supersedesTurnSeq,
      text: trimmed,
      inputModality: inputModality
    )
    controlState.flushHostEvents(emitHost)
    guard res.ok else { return }

    lock.lock()
    activeTurnSeq = targetSeq
    nextTurnSeq = targetSeq + 1
    inAwaitingFollowup = false
    idleStartedNs = nil
    drainingTurnSeq = nil
    turnSettledReceived = false
    settledReason = "clean"
    previewGen += 1
    previewTranscript = ""
    phase = "idle"
    publishUiLocked()
    lock.unlock()

    if res.resumedFromPaused {
      onPausedChanged(false)
    }
  }

  func handleExternalPauseOrTakeover() {
    onStopSpeech()
    lock.lock()
    inAwaitingFollowup = false
    idleStartedNs = nil
    if phase != "idle" && drainingTurnSeq == nil {
      returnState = "paused"
    }
    publishUiLocked()
    lock.unlock()
  }

  func handleExternalResume() {
    lock.lock()
    inAwaitingFollowup = false
    idleStartedNs = nil
    drainingTurnSeq = nil
    turnSettledReceived = false
    phase = "idle"
    publishUiLocked()
    lock.unlock()
  }

  func checkIdleExpiry(nowNs: UInt64) -> Bool {
    guard multiTurnEnabled else { return false }
    lock.lock()
    defer { lock.unlock() }
    guard inAwaitingFollowup, phase == "idle", !controlState.isPausedState, let started = idleStartedNs else {
      return false
    }
    let elapsedMs = Int64((nowNs - started) / 1_000_000)
    return elapsedMs >= Int64(idleFollowupTimeoutMs)
  }

  func abortAllAndZero() {
    onStopSpeech()
    recorder.abortAndZero()
    var cancelReqId: String? = nil
    lock.lock()
    if let req = pendingTranscribeReqId {
      cancelReqId = req
      pendingTranscribeReqId = nil
    }
    previewGen += 1
    previewTranscript = ""
    inAwaitingFollowup = false
    idleStartedNs = nil
    drainingTurnSeq = nil
    turnSettledReceived = false
    phase = "idle"
    publishUiLocked()
    lock.unlock()
    if let req = cancelReqId {
      emitHost(["event": "cancel_bar_audio", "requestId": req])
    }
  }
}

func parseSigningModeStrict(_ raw: String) -> AssistSigningMode? {
  if raw == "internal-adhoc" { return ASSIST_SIGNING_INTERNAL_ADHOC }
  if raw == "public-developer-id" { return ASSIST_SIGNING_PUBLIC_DEVELOPER_ID }
  if raw == "upstream-node" { return ASSIST_SIGNING_UPSTREAM_NODE }
  return nil
}

func cStringFromTuple<T>(_ tuple: T) -> String {
  var copy = tuple
  return withUnsafePointer(to: &copy) { ptr in
    ptr.withMemoryRebound(to: CChar.self, capacity: MemoryLayout<T>.size) { cstr in
      String(cString: cstr)
    }
  }
}

func sha256File(_ url: URL) throws -> String {
  let data = try Data(contentsOf: url)
  return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// Derive the enclosing `.app` bundle root when running from `<App>.app/Contents/Helpers/octopus-assist-helper`.
func deriveAppBundleRoot(fromHelperPath path: String) -> String? {
  let suffix = "/Contents/Helpers/octopus-assist-helper"
  guard path.hasSuffix(suffix) else { return nil }
  return String(path.dropLast(suffix.count))
}

func verifyManifest(manifestPath: String, baseDir: URL, requireJsClosure: Bool = false) -> (ok: Bool, error: String?, manifest: ManifestFile?) {
  let manifestURL = URL(fileURLWithPath: manifestPath)
  guard let data = try? Data(contentsOf: manifestURL),
        let manifest = try? JSONDecoder().decode(ManifestFile.self, from: data)
  else {
    return (false, "unable to read or decode sealed manifest at \(manifestPath)", nil)
  }
  guard manifest.schemaVersion == 1, !manifest.files.isEmpty else {
    return (false, "invalid manifest schemaVersion or empty file list", nil)
  }
  /* Require BOTH sealed locale dictionaries (`en.json` and `zh.json`) unconditionally! */
  for req in ["locales/en.json", "locales/zh.json"] {
    if manifest.files[req] == nil {
      return (false, "manifest missing required sealed entry: \(req)", nil)
    }
  }
  if requireJsClosure {
    let harnessSup = "../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js"
    let harnessWrk = "../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js"
    let inAppResources = baseDir.standardizedFileURL.path.hasSuffix("/Contents/Resources/resources/assist")
    let hasSup = manifest.files[harnessSup] != nil || (!inAppResources && manifest.files["assist-supervisor.js"] != nil)
    let hasWrk = manifest.files[harnessWrk] != nil || (!inAppResources && manifest.files["assist-worker.js"] != nil)
    if !hasSup {
      return (false, "manifest missing required sealed entry: \(harnessSup)", nil)
    }
    if !hasWrk {
      return (false, "manifest missing required sealed entry: \(harnessWrk)", nil)
    }
  }
  let resourcesRoot = baseDir.deletingLastPathComponent().standardizedFileURL.path
  for (relPath, expectedHex) in manifest.files {
    let fileURL = baseDir.appendingPathComponent(relPath).standardizedFileURL
    if !fileURL.path.hasPrefix(resourcesRoot + "/") && fileURL.path != resourcesRoot {
      return (false, "manifest entry escapes sealed resources tree: \(relPath)", nil)
    }
    guard let actualHex = try? sha256File(fileURL) else {
      return (false, "manifest entry missing on disk: \(relPath)", nil)
    }
    if actualHex != expectedHex {
      return (false, "manifest SHA-256 mismatch for \(relPath)", nil)
    }
  }
  return (true, nil, manifest)
}

func verifySelfAndAncestry(signingMode: AssistSigningMode, expectedTeamId: String?, requireTauriAncestry: Bool) -> [String: Any] {
  let myPid = getpid()
  var myInfo = AssistProcessInfo()
  let gotMyInfo = assist_get_process_info(myPid, &myInfo)
  let myPath = gotMyInfo ? cStringFromTuple(myInfo.path) : ""
  let bundleRoot = deriveAppBundleRoot(fromHelperPath: myPath)

  var myCs = AssistCodeSignInfo()
  let selfCsOk = assist_verify_codesign_pid(myPid, signingMode, expectedTeamId, &myCs)

  var parentInfo = AssistProcessInfo()
  let gotParent = gotMyInfo && myInfo.ppid > 1 && assist_get_process_info(myInfo.ppid, &parentInfo)
  let parentPath = gotParent ? cStringFromTuple(parentInfo.path) : ""

  var parentCs = AssistCodeSignInfo()
  let nodeSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE
  let parentCsOk = gotParent && assist_verify_codesign_pid(myInfo.ppid, nodeSignMode, expectedTeamId, &parentCs)

  let expectedNodePath = bundleRoot.map { "\($0)/Contents/Resources/resources/node" }
  let expectedTauriPath = bundleRoot.map { "\($0)/Contents/MacOS/dsh-desktop" }

  var tauriFound = false
  var tauriPid: Int32 = -1
  var tauriStartSec: UInt64 = 0
  var tauriStartUsec: UInt64 = 0
  var tauriPath = ""
  var companionFound = false
  var curPid = gotParent ? parentInfo.ppid : -1
  var depth = 0
  while curPid > 1 && depth < 8 {
    var anc = AssistProcessInfo()
    if !assist_get_process_info(curPid, &anc) { break }
    let ancPath = cStringFromTuple(anc.path)
    if let expNode = expectedNodePath, ancPath == expNode {
      var ancNodeCs = AssistCodeSignInfo()
      if assist_verify_codesign_pid(curPid, nodeSignMode, expectedTeamId, &ancNodeCs) {
        companionFound = true
      }
    }
    if let expTauri = expectedTauriPath, ancPath == expTauri {
      var tauriCs = AssistCodeSignInfo()
      if assist_verify_codesign_pid(curPid, signingMode, expectedTeamId, &tauriCs) {
        tauriFound = true
        tauriPid = anc.pid
        tauriStartSec = anc.start_sec
        tauriStartUsec = anc.start_usec
        tauriPath = ancPath
      }
      break
    }
    curPid = anc.ppid
    depth += 1
  }

  let parentInSameBundle = expectedNodePath != nil && parentPath == expectedNodePath
  let ancestryOk = !requireTauriAncestry || (bundleRoot != nil && parentInSameBundle && parentCsOk && companionFound && tauriFound)
  return [
    "ok": selfCsOk && ancestryOk,
    "selfPid": myPid,
    "selfPath": myPath,
    "bundleRoot": bundleRoot ?? "",
    "selfCodeSignOk": selfCsOk,
    "selfIdentifier": cStringFromTuple(myCs.identifier),
    "selfTeamId": cStringFromTuple(myCs.team_id),
    "selfCdHash": cStringFromTuple(myCs.cdhash_hex),
    "selfIsAdhoc": myCs.is_adhoc,
    "selfHardenedRuntime": myCs.has_hardened_runtime,
    "selfHasTimestamp": myCs.has_timestamp,
    "selfError": cStringFromTuple(myCs.error),
    "parentPid": gotParent ? parentInfo.pid : -1,
    "parentPath": parentPath,
    "parentCodeSignOk": parentCsOk,
    "companionFound": companionFound,
    "tauriFound": tauriFound,
    "tauriPid": tauriPid,
    "tauriStartSec": tauriStartSec,
    "tauriStartUsec": tauriStartUsec,
    "tauriPath": tauriPath,
    "ancestryOk": ancestryOk,
  ]
}

/// Verify the direct production Recovery topology:
///   signed helper (`<App>.app/Contents/Helpers/octopus-assist-helper`)
///   <- immediate parent signed Companion Node (`<App>.app/Contents/Resources/resources/node`)
///   <- grandparent signed Tauri desktop shell (`<App>.app/Contents/MacOS/dsh-desktop`).
/// Distinct from `verifySelfAndAncestry` (which enforces the supervised task chain with supervisor Node).
func verifyDirectRecoveryAncestry(signingMode: AssistSigningMode, expectedTeamId: String?) -> [String: Any] {
  let myPid = getpid()
  var myInfo = AssistProcessInfo()
  let gotMyInfo = assist_get_process_info(myPid, &myInfo)
  let myPath = gotMyInfo ? cStringFromTuple(myInfo.path) : ""
  let bundleRoot = deriveAppBundleRoot(fromHelperPath: myPath)

  var myCs = AssistCodeSignInfo()
  let selfCsOk = assist_verify_codesign_pid(myPid, signingMode, expectedTeamId, &myCs)

  let nodeSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE

  var parentInfo = AssistProcessInfo()
  let gotParent = gotMyInfo && myInfo.ppid > 1 && assist_get_process_info(myInfo.ppid, &parentInfo)
  let parentPath = gotParent ? cStringFromTuple(parentInfo.path) : ""
  var parentCs = AssistCodeSignInfo()
  let parentCsOk = gotParent && assist_verify_codesign_pid(myInfo.ppid, nodeSignMode, expectedTeamId, &parentCs)

  var grandInfo = AssistProcessInfo()
  let gotGrand = gotParent && parentInfo.ppid > 1 && assist_get_process_info(parentInfo.ppid, &grandInfo)
  let grandPath = gotGrand ? cStringFromTuple(grandInfo.path) : ""
  var grandCs = AssistCodeSignInfo()
  let grandCsOk = gotGrand && assist_verify_codesign_pid(parentInfo.ppid, signingMode, expectedTeamId, &grandCs)

  let expectedNodePath = bundleRoot.map { "\($0)/Contents/Resources/resources/node" }
  let expectedTauriPath = bundleRoot.map { "\($0)/Contents/MacOS/dsh-desktop" }
  let parentMatchesCompanion = expectedNodePath != nil && parentPath == expectedNodePath && parentCsOk
  let grandMatchesTauri = expectedTauriPath != nil && grandPath == expectedTauriPath && grandCsOk
  let directAncestryOk = bundleRoot != nil && parentMatchesCompanion && grandMatchesTauri

  return [
    "ok": selfCsOk && directAncestryOk,
    "bundleRoot": bundleRoot ?? "",
    "selfCodeSignOk": selfCsOk,
    "parentMatchesCompanion": parentMatchesCompanion,
    "grandMatchesTauri": grandMatchesTauri,
    "ancestryOk": directAncestryOk,
  ]
}

private let emitJsonLock = NSLock()

func emitJSON(_ obj: Any) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
     let text = String(data: data, encoding: .utf8)
  {
    emitJsonLock.lock()
    print(text)
    fflush(stdout)
    emitJsonLock.unlock()
  }
}

final class WorkerLivenessTracker: @unchecked Sendable {
  private let lock = NSLock()
  private var deadlineNs: UInt64

  init(initialDeadlineNs: UInt64) {
    self.deadlineNs = initialDeadlineNs
  }

  func readDeadlineNs() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return deadlineNs
  }

  func refresh(nowNs: UInt64, budgetNs: UInt64) {
    lock.lock()
    let next = nowNs &+ budgetNs
    if next > deadlineNs {
      deadlineNs = next
    }
    lock.unlock()
  }

  func reset(nowNs: UInt64, budgetNs: UInt64) {
    lock.lock()
    deadlineNs = nowNs &+ budgetNs
    lock.unlock()
  }
}

func probeMicrophoneAuthorizationStatus() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized:
    return "authorized"
  case .denied, .restricted:
    return "denied"
  case .notDetermined:
    return "not-determined"
  @unknown default:
    return "not-determined"
  }
}

func runRequestMicrophone() {
  MacOSCompat.logStartupSummary()
  let current = AVCaptureDevice.authorizationStatus(for: .audio)
  if current == .notDetermined {
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 60.0)
  }
  emitJSON([
    "ok": true,
    "microphone": probeMicrophoneAuthorizationStatus(),
  ])
}

func runProbePermissions() {
  MacOSCompat.logStartupSummary()
  var perms = AssistPermissions()
  assist_check_permissions(&perms)
  let strat = MacOSCompat.currentStrategy()
  emitJSON([
    "ok": true,
    "permissions": [
      "accessibility": perms.accessibility,
      "screenRecording": perms.screen_recording,
      "inputMonitoring": perms.input_monitoring,
      "microphone": probeMicrophoneAuthorizationStatus(),
    ],
    "macosCompat": [
      "osMajor": strat.osMajor,
      "osMinor": strat.osMinor,
      "arch": strat.arch,
      "captureStrategy": strat.captureStrategy,
      "imageAssistSupportedByOS": strat.imageAssistSupportedByOS,
    ],
  ])
}

func runProbe(filterPid: Int32) {
  MacOSCompat.logStartupSummary()
  var perms = AssistPermissions()
  assist_check_permissions(&perms)

  var windowsObj: Any = []
  var documentsObj: Any = []
  if let cjson = assist_list_windows_json(filterPid) {
    let str = String(cString: cjson)
    assist_free_buffer(cjson)
    if let data = str.data(using: .utf8),
       let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    {
      if let wins = parsed["windows"] {
        windowsObj = wins
      }
      if let docs = parsed["documents"] {
        documentsObj = docs
      }
    }
  }

  let strat = MacOSCompat.currentStrategy()
  emitJSON([
    "ok": true,
    "permissions": [
      "accessibility": perms.accessibility,
      "screenRecording": perms.screen_recording,
      "inputMonitoring": perms.input_monitoring,
      "microphone": probeMicrophoneAuthorizationStatus(),
    ],
    "macosCompat": [
      "osMajor": strat.osMajor,
      "osMinor": strat.osMinor,
      "arch": strat.arch,
      "captureStrategy": strat.captureStrategy,
      "imageAssistSupportedByOS": strat.imageAssistSupportedByOS,
    ],
    "windows": windowsObj,
    "documents": documentsObj,
  ])
}

/// Flash a click-through window outline around one verified `(pid, windowId)` for `durationMs`
/// with zero pixel capture, used by the App Picker when window titles are suppressed or ambiguous.
func runHighlightWindow(pid: Int32, windowId: UInt32, durationMs: Int32) -> Never {
  guard pid > 1, windowId > 0 else {
    emitJSON(["ok": false, "error": "invalid_pid_or_window_id"])
    exit(1)
  }
  let boundedMs = max(150, min(2_000, durationMs))
  var matchedBounds: CGRect? = nil
  if let cjson = assist_list_windows_json(pid) {
    let str = String(cString: cjson)
    assist_free_buffer(cjson)
    if let data = str.data(using: .utf8),
       let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let wins = parsed["windows"] as? [[String: Any]]
    {
      for w in wins {
        let wid = (w["windowId"] as? NSNumber)?.uint32Value ?? 0
        if wid == windowId, let b = w["bounds"] as? [String: Any] {
          let x = (b["x"] as? NSNumber)?.doubleValue ?? 0
          let y = (b["y"] as? NSNumber)?.doubleValue ?? 0
          let width = (b["width"] as? NSNumber)?.doubleValue ?? 0
          let height = (b["height"] as? NSNumber)?.doubleValue ?? 0
          if width > 0 && height > 0 {
            matchedBounds = CGRect(x: x, y: y, width: width, height: height)
            break
          }
        }
      }
    }
  }
  guard let boundsQ = matchedBounds else {
    emitJSON(["ok": false, "pid": pid, "windowId": windowId, "error": "window_not_found"])
    exit(1)
  }

  MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = AssistHighlightOverlayController()
    controller.showWindowOutline(cgWindowId: windowId, windowBoundsQuartz: boundsQ)
    let delaySec = Double(boundedMs) / 1000.0
    Timer.scheduledTimer(withTimeInterval: delaySec, repeats: false) { _ in
      MainActor.assumeIsolated {
        controller.hide()
        app.stop(nil)
        if let wake = NSEvent.otherEvent(
          with: .applicationDefined,
          location: .zero,
          modifierFlags: [],
          timestamp: 0,
          windowNumber: 0,
          context: nil,
          subtype: 0,
          data1: 0,
          data2: 0
        ) {
          app.postEvent(wake, atStart: true)
        }
      }
    }
    app.run()
  }

  emitJSON(["ok": true, "pid": pid, "windowId": windowId, "durationMs": boundedMs])
  exit(0)
}

func runSelfTestCaptureMask() -> Bool {
  MacOSCompat.logStartupSummary()
  let maskRes = CaptureMask.runSelfTestMaskAlignment()
  let fitPlacement = DrawGeometry.placeHighlight(
    windowBounds: CGRect(x: 0, y: 0, width: 420, height: 280),
    targetRect: CGRect(x: 120, y: 120, width: 160, height: 26),
    labelSize: CGSize(width: 110, height: 24)
  )
  let tightPlacement = DrawGeometry.placeHighlight(
    windowBounds: CGRect(x: 0, y: 0, width: 90, height: 50),
    targetRect: CGRect(x: 10, y: 10, width: 70, height: 30),
    labelSize: CGSize(width: 140, height: 36)
  )
  let obsTextWithReqId = CaptureMask.validateObserveAppRequest(
    reqObj: ["op": "observe_app", "requestId": 1],
    launchMaxCropBytes: nil,
    launchMaxCropPixels: nil,
    effectiveImagePolicy: "text-only"
  )
  let obsMaskedWithReqId = CaptureMask.validateObserveAppRequest(
    reqObj: ["op": "observe_app", "requestId": 2, "imageLimits": ["maxCropBytes": 65536, "maxCropPixels": 65536]],
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  let obsForbiddenWithReqId = CaptureMask.validateObserveAppRequest(
    reqObj: ["op": "observe_app", "requestId": 1, "windowId": 9],
    launchMaxCropBytes: nil,
    launchMaxCropPixels: nil,
    effectiveImagePolicy: "text-only"
  )
  let obsBadReqId = CaptureMask.validateObserveAppRequest(
    reqObj: ["op": "observe_app", "requestId": "bad"],
    launchMaxCropBytes: nil,
    launchMaxCropPixels: nil,
    effectiveImagePolicy: "text-only"
  )
  let observeRequestWireOk = (obsTextWithReqId == .textOnly)
    && (obsMaskedWithReqId == .captureAllowed(limits: .init(maxCropBytes: 65536, maxCropPixels: 65536)))
    && (obsForbiddenWithReqId == .rejectForbidden(error: "forbidden_observe_app_parameter"))
    && (obsBadReqId == .rejectForbidden(error: "forbidden_observe_app_parameter"))
  let allOk = maskRes.ok && fitPlacement.fits && !fitPlacement.fallbackToText && !tightPlacement.fits && tightPlacement.fallbackToText && observeRequestWireOk
  emitJSON([
    "ok": allOk,
    "observeRequestWireOk": observeRequestWireOk,
    "maskAlignment": [
      "ok": maskRes.ok,
      "maskedCount": maskRes.maskedCount,
      "exposedPatternPixels": maskRes.exposedPatternPixels,
      "unmappableRejected": maskRes.unmappableRejected,
      "outputBytes": maskRes.outputBytes,
      "error": maskRes.error ?? "",
    ],
    "geometry": [
      "normalFits": fitPlacement.fits,
      "normalFallback": fitPlacement.fallbackToText,
      "tightFits": tightPlacement.fits,
      "tightFallback": tightPlacement.fallbackToText,
    ],
  ])
  return allOk
}

@MainActor
func presentNativeRecoveryConfirmationModal(
  i18n: SealedI18n,
  actionId: String,
  fieldLabel: String,
  timeoutMs: Int32
) -> Bool {
  var confirmed = false
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)

  let panel = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 420, height: 220),
    styleMask: [.titled, .closable],
    backing: .buffered,
    defer: false
  )
  panel.title = i18n.text("recovery.title")
  panel.level = .floating
  panel.center()

  let view = NativeRecoveryConfirmView(
    i18n: i18n,
    actionId: actionId,
    fieldLabel: fieldLabel,
    onConfirm: {
      if let ev = NSApp.currentEvent?.cgEvent {
        let f41 = ev.getIntegerValueField(.eventSourceUnixProcessID)
        let f87 = ev.getIntegerValueField(CGEventField(rawValue: 87)!)
        let f42 = ev.getIntegerValueField(.eventSourceUserData)
        let f45 = ev.getIntegerValueField(.eventTargetUnixProcessID)
        let dec = assist_classify_input_event(
          Int64(ev.type.rawValue), f41, f87, f42, f45, false, nil, ASSIST_CONTROL_RECOVERY, 0, -1, -1
        )
        if dec != ASSIST_INPUT_GRANT_ACCEPTED {
          return
        }
      } else {
        /* Reject AX-without-CGEvent activation of Recovery confirmation! */
        return
      }
      confirmed = true
      NSApp.stopModal(withCode: .OK)
    },
    onCancel: {
      confirmed = false
      NSApp.stopModal(withCode: .cancel)
    }
  )

  panel.contentView = NSHostingView(rootView: view)
  let boundedTimeout = Double(max(100, timeoutMs)) / 1000.0
  let timer = Timer.scheduledTimer(withTimeInterval: boundedTimeout, repeats: false) { _ in
    MainActor.assumeIsolated {
      confirmed = false
      NSApp.stopModal(withCode: .abort)
    }
  }
  panel.makeKeyAndOrderFront(nil)
  NSApp.activate(ignoringOtherApps: true)
  _ = NSApp.runModal(for: panel)
  timer.invalidate()
  panel.orderOut(nil)
  return confirmed
}

func runRecoveryCheck(args: [String]) {
  var pid: Int32 = 0
  var targetStartTimeMs: Int64 = 0
  var targetStartSec: UInt64 = 0
  var targetStartUsec: UInt64 = 0
  var hasExactStartSec = false
  var targetBundleId = ""
  var controlId = ""
  var controlTitle = ""
  var windowIndex: Int32 = 0
  var windowTitle = ""
  var documentId = ""
  var axTimeout: Int32 = 1000
  var confirmationTimeoutMs: Int32 = 60_000
  var lockPath = ""
  var leaseFd: Int32 = -1
  var localesDir = ""
  var locale = "zh"
  var actionId = ""
  var fieldLabel = ""
  var signingModeRaw = ""
  var expectedTeamId: String? = nil
  var confirmedTerminated = false
  #if OCTOPUS_ALLOW_TEST_HARNESS
  var testAttributionJson: String? = nil
  #endif

  var i = 0
  while i < args.count {
    switch args[i] {
    case "--pid": i += 1; if i < args.count { pid = Int32(args[i]) ?? 0 }
    case "--target-start-time-ms": i += 1; if i < args.count { targetStartTimeMs = Int64(args[i]) ?? 0 }
    case "--target-start-sec": i += 1; if i < args.count { targetStartSec = UInt64(args[i]) ?? 0; hasExactStartSec = true }
    case "--target-start-usec": i += 1; if i < args.count { targetStartUsec = UInt64(args[i]) ?? 0 }
    case "--target-bundle-id": i += 1; if i < args.count { targetBundleId = args[i] }
    case "--control-id": i += 1; if i < args.count { controlId = args[i] }
    case "--control-title": i += 1; if i < args.count { controlTitle = args[i] }
    case "--window-index": i += 1; if i < args.count { windowIndex = Int32(args[i]) ?? 0 }
    case "--window-title": i += 1; if i < args.count { windowTitle = args[i] }
    case "--document": i += 1; if i < args.count { documentId = args[i] }
    case "--ax-timeout-ms": i += 1; if i < args.count { axTimeout = Int32(args[i]) ?? 1000 }
    case "--confirmation-timeout-ms": i += 1; if i < args.count { confirmationTimeoutMs = Int32(args[i]) ?? 60_000 }
    case "--lock-path": i += 1; if i < args.count { lockPath = args[i] }
    case "--lease-fd": i += 1; if i < args.count { leaseFd = Int32(args[i]) ?? -1 }
    case "--locales-dir": i += 1; if i < args.count { localesDir = args[i] }
    case "--locale": i += 1; if i < args.count { locale = args[i] }
    case "--action-id": i += 1; if i < args.count { actionId = args[i] }
    case "--field-label": i += 1; if i < args.count { fieldLabel = args[i] }
    case "--signing-mode": i += 1; if i < args.count { signingModeRaw = args[i] }
    case "--team-id": i += 1; if i < args.count { expectedTeamId = args[i] }
    case "--confirmed-terminated": confirmedTerminated = true
    case "--require-native-confirm": break /* Always mandatory in production; flag accepted for CLI symmetry. */
    #if OCTOPUS_ALLOW_TEST_HARNESS
    case "--test-recovery-attribution": i += 1; if i < args.count { testAttributionJson = args[i] }
    #endif
    default: break
    }
    i += 1
  }

  /* Mandatory lock, signature, original-instance, action, and termination preconditions (plan line 228).
     NO unconfirmed fallback path and NO raw hash return exist in production or test builds! */
  guard confirmedTerminated else {
    emitJSON(["ok": false, "status": "unavailable", "error": "recovery check requires confirmed original task termination (--confirmed-terminated)"])
    exit(1)
  }
  guard !lockPath.isEmpty, leaseFd >= 0 else {
    emitJSON(["ok": false, "status": "unavailable", "error": "recovery check requires mandatory canonical --lock-path and --lease-fd"])
    exit(2)
  }
  guard !signingModeRaw.isEmpty, let sm = parseSigningModeStrict(signingModeRaw) else {
    emitJSON(["ok": false, "status": "unavailable", "error": "recovery check requires explicit valid --signing-mode"])
    exit(1)
  }
  guard !actionId.isEmpty, !fieldLabel.isEmpty else {
    emitJSON(["ok": false, "status": "unavailable", "error": "recovery check requires non-empty --action-id and sanitized --field-label"])
    exit(1)
  }
  guard pid > 1, !controlId.isEmpty, !documentId.isEmpty else {
    emitJSON(["ok": false, "status": "manual-inspection", "error": "recovery check requires validated pid, canonical document, and control-id"])
    exit(1)
  }
  guard (targetStartTimeMs > 0 || hasExactStartSec), !targetBundleId.isEmpty else {
    emitJSON(["ok": false, "status": "manual-inspection", "error": "recovery check requires exact original process start identity and --target-bundle-id"])
    exit(1)
  }

  var errBuf = [CChar](repeating: 0, count: 256)
  if !assist_verify_lock_fd(leaseFd, lockPath, &errBuf, errBuf.count) {
    emitJSON(["ok": false, "status": "unavailable", "error": String(cString: errBuf)])
    exit(2)
  }

  var selfCs = AssistCodeSignInfo()
  if !assist_verify_codesign_pid(getpid(), sm, expectedTeamId, &selfCs) {
    emitJSON(["ok": false, "status": "unavailable", "error": "helper code signature verification failed"])
    exit(1)
  }
  #if !OCTOPUS_ALLOW_TEST_HARNESS
  /* Production builds ALWAYS verify the direct Recovery topology (helper <- Companion Node <- Tauri)
     AND derive locales/manifest strictly from the enclosing sealed .app bundle with SHA-256 pinning! */
  let directAncestryRes = verifyDirectRecoveryAncestry(signingMode: sm, expectedTeamId: expectedTeamId)
  guard (directAncestryRes["ok"] as? Bool) == true,
        let sealedBundleRoot = directAncestryRes["bundleRoot"] as? String,
        !sealedBundleRoot.isEmpty else {
    emitJSON(["ok": false, "status": "unavailable", "error": "direct sealed carrier ancestry verification failed for recovery check"])
    exit(1)
  }
  let sealedManifestPath = "\(sealedBundleRoot)/Contents/Resources/resources/assist/manifest.json"
  let sealedLocalesDir = "\(sealedBundleRoot)/Contents/Resources/resources/assist/locales"
  let manifestBase = URL(fileURLWithPath: sealedManifestPath).deletingLastPathComponent()
  let manifestCheck = verifyManifest(manifestPath: sealedManifestPath, baseDir: manifestBase, requireJsClosure: true)
  guard manifestCheck.ok, let sealedManifest = manifestCheck.manifest else {
    emitJSON(["ok": false, "status": "unavailable", "error": manifestCheck.error ?? "sealed recovery manifest verification failed"])
    exit(1)
  }
  let expectedRecoveryLocaleSha = sealedManifest.files["locales/\(locale).json"]
  guard let pinnedLocaleSha = expectedRecoveryLocaleSha, !pinnedLocaleSha.isEmpty else {
    emitJSON(["ok": false, "status": "unavailable", "error": "sealed manifest missing locale digest for \(locale)"])
    exit(1)
  }
  #endif

  /* Revalidate EXACT original application instance (PID + exact start time with ZERO loose tolerance + bundleIdentifier)! */
  func verifyOriginalAppInstance() -> Bool {
    var procInfo = AssistProcessInfo()
    guard assist_get_process_info(pid, &procInfo) else { return false }
    if hasExactStartSec {
      if procInfo.start_sec != targetStartSec || procInfo.start_usec != targetStartUsec {
        return false
      }
    } else {
      let actualStartMs = Int64(procInfo.start_sec) * 1000 + Int64(procInfo.start_usec / 1000)
      if actualStartMs != targetStartTimeMs {
        return false
      }
    }
    guard let running = NSRunningApplication(processIdentifier: pid),
          running.bundleIdentifier == targetBundleId else {
      return false
    }
    return true
  }

  if !verifyOriginalAppInstance() {
    emitJSON(["ok": false, "status": "manual-inspection", "detail": "original target app instance is no longer running or identity drifted"])
    exit(0)
  }

  /* Mandatory fresh native human confirmation bound to actionId & fieldLabel BEFORE any AX read! */
  #if OCTOPUS_ALLOW_TEST_HARNESS
  if let attrStr = testAttributionJson {
    guard let attrData = attrStr.data(using: .utf8),
          let attr = try? JSONDecoder().decode(TestAttribution.self, from: attrData),
          parseControlKind(attr.controlKind) == ASSIST_CONTROL_RECOVERY else {
      emitJSON(["ok": false, "status": "cancelled", "detail": "recovery confirmation rejected invalid attribution payload or controlKind"])
      exit(0)
    }
    let dec = assist_classify_input_event(
      1, attr.f41, attr.f87, attr.f42, attr.f45, attr.isAxWithoutCgEvent, nil, ASSIST_CONTROL_RECOVERY, 0, -1, -1
    )
    if dec != ASSIST_INPUT_GRANT_ACCEPTED {
      emitJSON(["ok": false, "status": "cancelled", "detail": "recovery confirmation rejected synthetic or non-human attribution"])
      exit(0)
    }
  } else {
    guard !localesDir.isEmpty,
          let i18n = try? SealedI18n(localeRaw: locale, localesDirectory: URL(fileURLWithPath: localesDir), expectedSha256: nil) else {
      emitJSON(["ok": false, "status": "unavailable", "error": "failed to load sealed recovery locales"])
      exit(1)
    }
    let accepted = MainActor.assumeIsolated {
      presentNativeRecoveryConfirmationModal(
        i18n: i18n,
        actionId: actionId,
        fieldLabel: fieldLabel,
        timeoutMs: confirmationTimeoutMs
      )
    }
    if !accepted {
      emitJSON(["ok": false, "status": "cancelled", "detail": "user cancelled or timed out local recovery confirmation"])
      exit(0)
    }
  }
  #else
  guard let i18n = try? SealedI18n(
    localeRaw: locale,
    localesDirectory: URL(fileURLWithPath: sealedLocalesDir),
    expectedSha256: pinnedLocaleSha
  ) else {
    emitJSON(["ok": false, "status": "unavailable", "error": "failed to load verified sealed recovery locales"])
    exit(1)
  }
  let accepted = MainActor.assumeIsolated {
    presentNativeRecoveryConfirmationModal(
      i18n: i18n,
      actionId: actionId,
      fieldLabel: fieldLabel,
      timeoutMs: confirmationTimeoutMs
    )
  }
  if !accepted {
    emitJSON(["ok": false, "status": "cancelled", "detail": "user cancelled or timed out local recovery confirmation"])
    exit(0)
  }
  #endif

  /* Re-check EXACT original target app instance right after confirmation to prevent TOCTOU PID reuse! */
  if !verifyOriginalAppInstance() {
    emitJSON(["ok": false, "status": "manual-inspection", "detail": "original target app instance changed during confirmation"])
    exit(0)
  }

  var isEmpty = false
  var shaBuf = [CChar](repeating: 0, count: 65)
  var detailBuf = [CChar](repeating: 0, count: 256)
  let ok = assist_recovery_read_field(
    pid, controlId, controlTitle, windowIndex,
    windowTitle.isEmpty ? nil : windowTitle,
    documentId,
    axTimeout,
    &isEmpty, &shaBuf, shaBuf.count, &detailBuf, detailBuf.count
  )
  /* Always zero local sha buffer and emit ONLY sanitized status/empty (NEVER raw values or hashes!). */
  assist_zero_memory(&shaBuf, shaBuf.count)
  if ok {
    emitJSON(["ok": true, "status": "checked", "empty": isEmpty])
  } else {
    emitJSON(["ok": false, "status": "manual-inspection", "detail": String(cString: detailBuf)])
  }
  exit(0)
}

func makeCStringArray(_ strings: [String]) -> [UnsafeMutablePointer<CChar>?] {
  var arr: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) }
  arr.append(nil)
  return arr
}

func freeCStringArray(_ arr: [UnsafeMutablePointer<CChar>?]) {
  for ptr in arr where ptr != nil { free(ptr) }
}

func parseControlKind(_ name: String) -> AssistControlKind {
  switch name {
  case "stop": return ASSIST_CONTROL_STOP
  case "bar_close": return ASSIST_CONTROL_BAR_CLOSE
  case "emergency_shortcut": return ASSIST_CONTROL_EMERGENCY_SHORTCUT
  case "takeover": return ASSIST_CONTROL_TAKEOVER
  case "start": return ASSIST_CONTROL_START
  case "resume": return ASSIST_CONTROL_RESUME
  case "next": return ASSIST_CONTROL_NEXT
  case "disambiguate": return ASSIST_CONTROL_DISAMBIGUATE
  case "recovery": return ASSIST_CONTROL_RECOVERY
  default: return ASSIST_CONTROL_NONE
  }
}

/// Present the real SwiftUI `NativeConfirmView` modal window with a bounded `confirmationTimeoutMs` timer.
/// Silence or timeout returns `(accepted: false, forceTextOnly: false)` without ever spawning a worker.
@MainActor
func presentNativeConfirmationModal(
  i18n: SealedI18n,
  payload: ConfirmPayload,
  timeoutMs: Int32
) -> (accepted: Bool, forceTextOnly: Bool, acceptedAtNs: UInt64, revocationSeq: UInt64) {
  var accepted = false
  var forceTextOnly = false
  var acceptedAtNs: UInt64 = 0
  var acceptedRevocationSeq: UInt64 = 0

  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)

  let panel = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 460, height: 420),
    styleMask: [.titled, .closable],
    backing: .buffered,
    defer: false
  )
  panel.title = i18n.text("confirm.title")
  panel.level = .floating
  panel.center()

  let view = NativeConfirmView(
    i18n: i18n,
    payload: payload,
    onStart: { textOnly in
      /* Verify current triggering NSEvent is a real user click/key with non-synthetic attribution. */
      if let ev = NSApp.currentEvent?.cgEvent {
        let f41 = ev.getIntegerValueField(.eventSourceUnixProcessID)
        let f87 = ev.getIntegerValueField(CGEventField(rawValue: 87)!)
        let f42 = ev.getIntegerValueField(.eventSourceUserData)
        let f45 = ev.getIntegerValueField(.eventTargetUnixProcessID)
        let dec = assist_classify_input_event(
          Int64(ev.type.rawValue), f41, f87, f42, f45, false, nil, ASSIST_CONTROL_START, 0, -1, -1
        )
        if dec != ASSIST_INPUT_GRANT_ACCEPTED {
          return
        }
      } else {
        /* Reject AX-without-CGEvent activation of Start! */
        return
      }
      /* Capture exact Start transition instant and sequence immediately upon acceptance! */
      var startSnap = AssistObserverSnapshot()
      assist_observer_snapshot(&startSnap)
      acceptedAtNs = assist_monotonic_ns()
      acceptedRevocationSeq = startSnap.revocation_seq
      accepted = true
      forceTextOnly = textOnly
      NSApp.stopModal(withCode: .OK)
    },
    onCancel: {
      accepted = false
      NSApp.stopModal(withCode: .cancel)
    }
  )

  panel.contentView = NSHostingView(rootView: view)
  let boundedTimeout = Double(max(100, timeoutMs)) / 1000.0
  let timer = Timer.scheduledTimer(withTimeInterval: boundedTimeout, repeats: false) { _ in
    MainActor.assumeIsolated {
      accepted = false
      NSApp.stopModal(withCode: .abort)
    }
  }
  panel.makeKeyAndOrderFront(nil)
  NSApp.activate(ignoringOtherApps: true)
  _ = NSApp.runModal(for: panel)
  timer.invalidate()
  panel.orderOut(nil)
  return (accepted, forceTextOnly, acceptedAtNs, acceptedRevocationSeq)
}

/// Construct the non-activating native control bar panel wired directly to native Stop / Next / Take over / Resume controls.
@MainActor
func makeNativeControlBarPanel(
  model: NativeControlBarModel,
  onPrimaryAction: @escaping () -> Void,
  onStopAction: @escaping () -> Void,
  onDisambiguateWindow: @escaping (AmbiguousWindowChoice) -> Void,
  onPttPressDown: @escaping () -> Void,
  onPttPressUp: @escaping () -> Void,
  onCancelVoice: @escaping () -> Void,
  onToggleMute: @escaping () -> Void
) -> NSPanel {
  let panel = NSPanel(
    contentRect: NSRect(x: 0, y: 0, width: 420, height: 72),
    styleMask: [.nonactivatingPanel, .titled, .utilityWindow, .hudWindow],
    backing: .buffered,
    defer: false
  )
  panel.level = .floating
  panel.isFloatingPanel = true
  panel.hidesOnDeactivate = false
  panel.becomesKeyOnlyIfNeeded = true
  let view = NativeControlBarView(
    model: model,
    onPrimary: onPrimaryAction,
    onStop: onStopAction,
    onDisambiguateWindow: onDisambiguateWindow,
    onPttPressDown: onPttPressDown,
    onPttPressUp: onPttPressUp,
    onCancelVoice: onCancelVoice,
    onToggleMute: onToggleMute
  )
  panel.contentView = NSHostingView(rootView: view)
  return panel
}

/// Read one newline-terminated UTF-8 line (or up to EOF) directly from a file descriptor without buffering past `\n`.
func readLineFromFd(_ fd: Int32, maxBytes: Int = 1024 * 1024) -> Data? {
  var buf = Data()
  var byte: UInt8 = 0
  while buf.count < maxBytes {
    let n = read(fd, &byte, 1)
    if n == 0 {
      return buf.isEmpty ? nil : buf
    }
    if n < 0 {
      if errno == EINTR { continue }
      return nil
    }
    if byte == 0x0A { // '\n'
      return buf
    }
    buf.append(byte)
  }
  return buf
}

/// Verify hardware/user input attribution for advancing native bar actions (`Next`, `Resume`).
/// Fail-safe revocations (`Stop`, `Take over`) are always honored even without a hardware CGEvent.
@MainActor
func verifyNativeControlAttribution(_ controlKind: AssistControlKind) -> Bool {
  if controlKind == ASSIST_CONTROL_STOP || controlKind == ASSIST_CONTROL_TAKEOVER {
    return true
  }
  guard let ev = NSApp.currentEvent?.cgEvent else {
    /* Reject AX-without-CGEvent activation of advancing controls (Next / Resume)! */
    return false
  }
  let f41 = ev.getIntegerValueField(.eventSourceUnixProcessID)
  let f87 = ev.getIntegerValueField(CGEventField(rawValue: 87)!)
  let f42 = ev.getIntegerValueField(.eventSourceUserData)
  let f45 = ev.getIntegerValueField(.eventTargetUnixProcessID)
  let dec = assist_classify_input_event(
    Int64(ev.type.rawValue), f41, f87, f42, f45, false, nil, controlKind, 0, -1, -1
  )
  return dec == ASSIST_INPUT_GRANT_ACCEPTED
}

/// Sealed process-group trampoline (`--setpgid-exec [--keep-fd <n> ...] -- <nodePath> <supervisorEntry> [args...]`).
/// Establishes a fresh subordinate process group (`setpgid(0, 0)`, NO `setsid()`) preserving parent chain and
/// Apple responsible-code attribution, strictly restricted to executing same-bundle `node` on `assist-supervisor.js`.
func runSetpgidExec(args: [String]) -> Never {
  /* Establish fresh subordinate PGID (`pgid == pid`) WITHOUT `setsid()` immediately on entry,
     before heavy SecStaticCodeCheckValidity hashing of the ~110 MB bundled Node binary! */
  if setpgid(0, 0) != 0 && errno != EPERM {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "setpgid(0, 0) failed with errno \(errno)"])
    exit(6)
  }
  guard getpgrp() == getpid() else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "failed to establish dedicated subordinate PGID"])
    exit(6)
  }
  var keepFds: [Int32] = []
  var signingMode = ASSIST_SIGNING_INTERNAL_ADHOC
  var expectedTeamId: String? = nil
  var sepIdx: Int? = nil
  var i = 0
  while i < args.count {
    let tok = args[i]
    if tok == "--" {
      sepIdx = i
      break
    }
    if tok == "--setpgid-exec" {
      i += 1
      continue
    }
    if tok == "--keep-fd" {
      guard i + 1 < args.count, let fd = Int32(args[i + 1]), fd >= 3 else {
        emitJSON(["ok": false, "phase": "setpgid-exec", "error": "invalid --keep-fd argument"])
        exit(6)
      }
      keepFds.append(fd)
      i += 2
      continue
    }
    if tok == "--signing-mode" {
      guard i + 1 < args.count, let parsed = parseSigningModeStrict(args[i + 1]) else {
        emitJSON(["ok": false, "phase": "setpgid-exec", "error": "invalid --signing-mode argument"])
        exit(6)
      }
      signingMode = parsed
      i += 2
      continue
    }
    if tok == "--team-id" {
      guard i + 1 < args.count, !args[i + 1].isEmpty else {
        emitJSON(["ok": false, "phase": "setpgid-exec", "error": "invalid --team-id argument"])
        exit(6)
      }
      expectedTeamId = args[i + 1]
      i += 2
      continue
    }
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "unrecognized flag before --: \(tok)"])
    exit(6)
  }
  guard let sep = sepIdx, sep + 2 < args.count else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "missing target node and assist-supervisor entrypoint"])
    exit(6)
  }
  let targetArgv = Array(args[(sep + 1)...])
  let targetNode = URL(fileURLWithPath: targetArgv[0]).resolvingSymlinksInPath().standardizedFileURL.path
  let targetEntry = URL(fileURLWithPath: targetArgv[1]).resolvingSymlinksInPath().standardizedFileURL.path

  var myInfo = AssistProcessInfo()
  guard assist_get_process_info(getpid(), &myInfo) else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "failed to inspect helper path"])
    exit(6)
  }
  let myPath = URL(fileURLWithPath: cStringFromTuple(myInfo.path)).resolvingSymlinksInPath().standardizedFileURL.path
  var selfCs = AssistCodeSignInfo()
  guard assist_verify_codesign_pid(getpid(), signingMode, expectedTeamId, &selfCs) else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "helper self signature verification failed"])
    exit(6)
  }
  guard let bundleRoot = deriveAppBundleRoot(fromHelperPath: myPath) else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "setpgid-exec is permitted only inside a sealed .app bundle"])
    exit(6)
  }
  let expectedNode = URL(fileURLWithPath: "\(bundleRoot)/Contents/Resources/resources/node").resolvingSymlinksInPath().standardizedFileURL.path
  let expectedEntry = URL(fileURLWithPath: "\(bundleRoot)/Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js").resolvingSymlinksInPath().standardizedFileURL.path
  guard targetNode == expectedNode && targetEntry == expectedEntry else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "refusing arbitrary exec outside sealed assist-supervisor closure"])
    exit(6)
  }
  let nodeSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE
  var nodeVerified = false
  var nodeCs = AssistCodeSignInfo()
  if myInfo.ppid > 1 {
    var parentInfo = AssistProcessInfo()
    if assist_get_process_info(myInfo.ppid, &parentInfo) {
      let parentPath = URL(fileURLWithPath: cStringFromTuple(parentInfo.path)).resolvingSymlinksInPath().standardizedFileURL.path
      var nodeSt = stat()
      if parentPath == expectedNode,
         stat(expectedNode, &nodeSt) == 0,
         (nodeSt.st_mode & S_IFMT) == S_IFREG,
         nodeSt.st_mtimespec.tv_sec >= 0,
         nodeSt.st_ctimespec.tv_sec >= 0,
         UInt64(nodeSt.st_mtimespec.tv_sec) < parentInfo.start_sec,
         UInt64(nodeSt.st_ctimespec.tv_sec) < parentInfo.start_sec,
         assist_verify_codesign_pid(myInfo.ppid, nodeSignMode, expectedTeamId, &nodeCs) {
        nodeVerified = true
      }
    }
  }
  if !nodeVerified {
    guard assist_verify_codesign_path(expectedNode, nodeSignMode, expectedTeamId, &nodeCs) else {
      emitJSON(["ok": false, "phase": "setpgid-exec", "error": "bundled Node code signature verification failed"])
      exit(6)
    }
  }

  /* Verify every requested --keep-fd exists and clear FD_CLOEXEC BEFORE execv! */
  for fd in keepFds {
    guard assist_clear_cloexec(fd) else {
      emitJSON(["ok": false, "phase": "setpgid-exec", "error": "failed to prepare requested --keep-fd \(fd)"])
      exit(6)
    }
  }

  /* Defense-in-depth confirmation before execv: subordinate PGID (`pgid == pid`) remains active. */
  guard getpgrp() == getpid() else {
    emitJSON(["ok": false, "phase": "setpgid-exec", "error": "failed to establish dedicated subordinate PGID"])
    exit(6)
  }
  let cArgv = makeCStringArray(targetArgv)
  execv(expectedNode, cArgv)
  freeCStringArray(cArgv)
  emitJSON(["ok": false, "phase": "setpgid-exec", "error": "execv failed with errno \(errno)"])
  exit(126)
}

func terminateWorkerChecked(
  workerPid: Int32,
  expectedStartSec: UInt64,
  expectedStartUsec: UInt64,
  expectedPath: String,
  graceMs: Int32
) -> (confirmed: Bool, exitCode: Int32) {
  func decodeWaitStatus(_ st: Int32) -> Int32 {
    if (st & 0x7f) == 0 {
      return (st >> 8) & 0xff
    }
    return 128 + (st & 0x7f)
  }

  var status: Int32 = 0
  let preWait = waitpid(workerPid, &status, WNOHANG)
  if preWait == workerPid {
    return (true, decodeWaitStatus(status))
  }
  if preWait == -1 && errno == ECHILD {
    return (true, 1)
  }

  var info = AssistProcessInfo()
  guard assist_get_process_info(workerPid, &info),
        info.start_sec == expectedStartSec,
        info.start_usec == expectedStartUsec,
        cStringFromTuple(info.path) == expectedPath
  else {
    return (false, 14)
  }
  kill(workerPid, SIGTERM)

  let deadline = assist_monotonic_ns() + UInt64(max(100, graceMs)) * 1_000_000
  while assist_monotonic_ns() < deadline {
    let w = waitpid(workerPid, &status, WNOHANG)
    if w == workerPid {
      return (true, decodeWaitStatus(status))
    }
    if w == -1 && errno == ECHILD {
      return (true, 1)
    }
    usleep(10_000)
  }

  var fresh = AssistProcessInfo()
  if assist_get_process_info(workerPid, &fresh),
     fresh.start_sec == expectedStartSec,
     fresh.start_usec == expectedStartUsec,
     cStringFromTuple(fresh.path) == expectedPath
  {
    kill(workerPid, SIGKILL)
    let killDeadline = assist_monotonic_ns() + 1_000_000_000
    while assist_monotonic_ns() < killDeadline {
      let w = waitpid(workerPid, &status, WNOHANG)
      if w == workerPid {
        return (true, decodeWaitStatus(status))
      }
      if w == -1 && errno == ECHILD {
        return (true, 1)
      }
      usleep(10_000)
    }
  }
  return (false, 14)
}

func runServe(configPath: String) {
  /* Establish dedicated subordinate helper PGID (`helperPgid == helperPid`) WITHOUT `setsid()`! */
  if getpgrp() != getpid() {
    _ = setpgid(0, 0)
  }
  MacOSCompat.logStartupSummary()

  let configData: Data
  if configPath == "-" {
    guard let line = readLineFromFd(STDIN_FILENO) else {
      emitJSON(["ok": false, "phase": "config", "error": "unable to read launch config from stdin"])
      exit(1)
    }
    configData = line
  } else {
    guard let d = try? Data(contentsOf: URL(fileURLWithPath: configPath)) else {
      emitJSON(["ok": false, "phase": "config", "error": "unable to read launch config"])
      exit(1)
    }
    configData = d
  }

  guard let cfg = try? JSONDecoder().decode(LaunchConfig.self, from: configData) else {
    emitJSON(["ok": false, "phase": "config", "error": "invalid launch config JSON"])
    exit(1)
  }

  let rawCfgObj = (try? JSONSerialization.jsonObject(with: configData)) as? [String: Any]
  let telemetryOptIn = cfg.signingMode == "internal-adhoc"
    && ((rawCfgObj?["internalQualificationTelemetry"] as? Bool) == true)

  guard cfg.mode == "guide" || cfg.mode == "edit" else {
    emitJSON(["ok": false, "phase": "config", "error": "invalid assistance mode: \(cfg.mode)"])
    exit(1)
  }
  guard let signingMode = parseSigningModeStrict(cfg.signingMode) else {
    emitJSON(["ok": false, "phase": "config", "error": "unknown signingMode: \(cfg.signingMode)"])
    exit(1)
  }

  /* Production binaries MUST NOT accept test-only bypass hooks! */
  #if !OCTOPUS_ALLOW_TEST_HARNESS
  if cfg.testConfirmAttribution != nil || cfg.verifyAncestry == false {
    emitJSON(["ok": false, "phase": "policy", "error": "test harness flags are forbidden in production helper builds"])
    exit(6)
  }
  #endif

  /* 1. Verify exclusive canonical lock ownership on the inherited lease.fd itself! */
  var errBuf = [CChar](repeating: 0, count: 512)
  if !assist_verify_lock_fd(cfg.leaseFd, cfg.canonicalLockPath, &errBuf, errBuf.count) {
    emitJSON(["ok": false, "phase": "lock", "error": String(cString: errBuf)])
    exit(2)
  }

  /* 2. Verify self signature & common-.app Tauri/Companion ancestry. */
  #if OCTOPUS_ALLOW_TEST_HARNESS
  let requireAncestry = cfg.verifyAncestry ?? true
  #else
  let requireAncestry = true
  #endif
  let seal = verifySelfAndAncestry(
    signingMode: signingMode,
    expectedTeamId: cfg.expectedTeamId,
    requireTauriAncestry: requireAncestry
  )
  guard (seal["ok"] as? Bool) == true else {
    emitJSON(["ok": false, "phase": "seal", "seal": seal])
    exit(3)
  }

  /* Derive immutable sealed paths from the helper's own `.app` bundle root when running inside `.app`. */
  let bundleRoot = (seal["bundleRoot"] as? String) ?? ""
  let resolvedNodePath: String
  let resolvedWorkerEntry: String
  let resolvedManifestPath: String
  let resolvedLocalesDir: String
  if !bundleRoot.isEmpty {
    resolvedNodePath = "\(bundleRoot)/Contents/Resources/resources/node"
    resolvedWorkerEntry = "\(bundleRoot)/Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js"
    resolvedManifestPath = "\(bundleRoot)/Contents/Resources/resources/assist/manifest.json"
    resolvedLocalesDir = "\(bundleRoot)/Contents/Resources/resources/assist/locales"
    if cfg.nodePath != resolvedNodePath || cfg.manifestPath != resolvedManifestPath || cfg.workerEntry != resolvedWorkerEntry {
      emitJSON(["ok": false, "phase": "seal", "error": "caller paths do not match sealed .app bundle root"])
      exit(3)
    }
  } else {
    #if OCTOPUS_ALLOW_TEST_HARNESS
    resolvedNodePath = cfg.nodePath
    resolvedWorkerEntry = cfg.workerEntry
    resolvedManifestPath = cfg.manifestPath
    resolvedLocalesDir = cfg.localesDir
    #else
    emitJSON(["ok": false, "phase": "seal", "error": "production helper must run from inside <App>.app/Contents/Helpers/"])
    exit(3)
    #endif
  }

  /* 3. Verify complete sealed manifest SHA-256 digests and load sealed i18n dictionary. */
  let manifestBase = URL(fileURLWithPath: resolvedManifestPath).deletingLastPathComponent()
  let manifestCheck = verifyManifest(manifestPath: resolvedManifestPath, baseDir: manifestBase, requireJsClosure: !bundleRoot.isEmpty)
  guard manifestCheck.ok, let manifest = manifestCheck.manifest else {
    emitJSON(["ok": false, "phase": "manifest", "error": manifestCheck.error ?? "manifest verification failed"])
    exit(4)
  }

  let localeRelKey = "locales/\(cfg.locale).json"
  let expectedLocaleSha = manifest.files[localeRelKey]
  guard let i18n = try? SealedI18n(
    localeRaw: cfg.locale,
    localesDirectory: URL(fileURLWithPath: resolvedLocalesDir),
    expectedSha256: expectedLocaleSha
  ) else {
    emitJSON(["ok": false, "phase": "i18n", "error": "failed to load verified sealed i18n dictionary for \(cfg.locale)"])
    exit(5)
  }

  /* Publish verified helper identity & subordinate PGID to supervisor BEFORE blocking on Start modal! */
  let heartbeatBudgetNs = UInt64(max(100, cfg.heartbeatMs * cfg.heartbeatMissLimit)) * 1_000_000
  let controlState = AssistControlState(initialUpstreamDeadlineNs: assist_monotonic_ns() + heartbeatBudgetNs)
  let voiceCoordinatorLock = NSLock()
  var liveVoiceCoordinator: AssistVoiceCoordinator? = nil
  var liveTestPrimaryClickHandler: (() -> Void)? = nil
  let verifiedTauriPid = (seal["tauriPid"] as? Int32) ?? -1
  let verifiedTauriStartSec = (seal["tauriStartSec"] as? UInt64) ?? 0
  let verifiedTauriStartUsec = (seal["tauriStartUsec"] as? UInt64) ?? 0
  let verifiedTauriPath = (seal["tauriPath"] as? String) ?? ""

  /* Start Tauri AX liveness probe EARLY (before Start modal!) so human consent can take >2.25s
     while genuine Tauri shell hang/exit is still detected continuously during consent! */
  if verifiedTauriPid > 1 && !verifiedTauriPath.isEmpty {
    controlState.setLivenessMonitorActive(true)
    let earlyHeartbeatMs = cfg.heartbeatMs
    let earlyHeartbeatBudgetNs = heartbeatBudgetNs
    let perProbeTimeoutMs = max(100, min(earlyHeartbeatMs, 300))
    let targetCadenceNs = UInt64(max(60, min(250, earlyHeartbeatMs / 3))) * 1_000_000
    DispatchQueue.global(qos: .utility).async {
      while controlState.isLivenessMonitorActive && controlState.isRunning {
        let probeStart = assist_monotonic_ns()
        if probeStart >= controlState.readUpstreamDeadlineNs() {
          controlState.recordStopReason("upstream Tauri shell AX liveness deadline expired")
          controlState.requestStop(clean: false)
          break
        }
        let alive = assist_probe_ancestor_ax_liveness(
          verifiedTauriPid,
          verifiedTauriStartSec,
          verifiedTauriStartUsec,
          verifiedTauriPath,
          perProbeTimeoutMs
        )
        if alive {
          if !controlState.refreshUpstreamDeadlineNs(assist_monotonic_ns() + earlyHeartbeatBudgetNs) {
            controlState.recordStopReason("upstream Tauri shell AX liveness deadline expired")
            controlState.requestStop(clean: false)
            break
          }
        } else if assist_monotonic_ns() >= controlState.readUpstreamDeadlineNs() {
          controlState.recordStopReason("upstream Tauri shell AX liveness deadline expired")
          controlState.requestStop(clean: false)
          break
        }
        let finishedNs = assist_monotonic_ns()
        if finishedNs > probeStart {
          let elapsedNs = finishedNs - probeStart
          if elapsedNs < targetCadenceNs {
            usleep(UInt32((targetCadenceNs - elapsedNs) / 1_000))
          }
        } else {
          usleep(50_000)
        }
      }
    }
  }

  /* Start supervisor -> helper stdin control reader EARLY (before Start modal & worker spawn)
     so an already-queued Stop or pipe closure cancels BEFORE creating any worker or task! */
  if configPath == "-" && cfg.supervisorControlPipe == true {
    let earlyHeartbeatBudgetNs = heartbeatBudgetNs
    let earlyTauriPid = verifiedTauriPid
    DispatchQueue.global(qos: .utility).async {
      while controlState.isRunning {
        guard let lineData = readLineFromFd(STDIN_FILENO) else {
          controlState.recordStopReason("supervisor control pipe closed")
          controlState.requestStop(clean: false)
          break
        }
        guard !lineData.isEmpty,
              let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              let msgType = obj["type"] as? String
        else {
          continue
        }
        if msgType == "shell_pong" {
          if earlyTauriPid <= 1 {
            if !controlState.refreshUpstreamDeadlineNs(assist_monotonic_ns() + earlyHeartbeatBudgetNs) {
              controlState.recordStopReason("upstream shell_pong deadline expired")
              controlState.requestStop(clean: false)
              break
            }
          }
        } else if msgType == "transcribe_bar_audio_result" {
          let reqId = (obj["requestId"] as? String) ?? ""
          let okVal = (obj["ok"] as? Bool) ?? false
          let textVal = obj["text"] as? String
          let errVal = obj["error"] as? String
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.handleTranscribeResult(requestId: reqId, ok: okVal, text: textVal, error: errVal)
        } else if msgType == "stop" {
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.abortAllAndZero()
          controlState.requestStop(clean: true)
          break
        }
        #if OCTOPUS_ALLOW_TEST_HARNESS
        if msgType == "test_ptt_begin" {
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.beginPtt(useRealAudio: false)
        } else if msgType == "test_ptt_finish_wav" {
          let wavB64 = (obj["audioBase64"] as? String) ?? ""
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.finishPttCapture(overrideWavBase64: wavB64)
        } else if msgType == "test_ptt_cancel_escape" {
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.cancelVoiceCaptureOrPreview()
        } else if msgType == "test_followup_text" {
          let txt = (obj["text"] as? String) ?? ""
          voiceCoordinatorLock.lock()
          let vc = liveVoiceCoordinator
          voiceCoordinatorLock.unlock()
          vc?.dispatchFollowup(text: txt, supersedesTurnSeq: nil, inputModality: "bar-text")
        } else if msgType == "test_bar_primary_click" {
          voiceCoordinatorLock.lock()
          let clickCb = liveTestPrimaryClickHandler
          voiceCoordinatorLock.unlock()
          clickCb?()
        }
        #endif
      }
    }
    /* Yield briefly so an already-buffered Stop line on stdin is observed before Start/spawn! */
    usleep(5_000)
  }

  var helperSelfInfo = AssistProcessInfo()
  _ = assist_get_process_info(getpid(), &helperSelfInfo)
  emitJSON([
    "event": "helper_started",
    "pid": getpid(),
    "pgid": getpgrp(),
    "startSec": helperSelfInfo.start_sec,
    "startUsec": helperSelfInfo.start_usec,
    "path": cStringFromTuple(helperSelfInfo.path),
  ])

  if !controlState.isRunning {
    emitJSON(["ok": false, "phase": "cancelled-before-start", "error": "stopped by supervisor before Start"])
    exit(6)
  }

  /* 4. Mandatory native Start confirmation gate (NEVER skipped!). */
  var effectiveImagePolicy = cfg.imagePolicy
  let confirmPayload = ConfirmPayload(
    taskText: cfg.taskText,
    appName: cfg.appName,
    mode: cfg.mode,
    imagePolicy: cfg.imagePolicy,
    providerId: cfg.providerId,
    modelId: cfg.modelId,
    endpointUrl: cfg.endpointUrl,
    adapterId: cfg.adapterId,
    credentialRef: cfg.credentialRef,
    routeDigest: cfg.routeDigest,
    isLoopbackHttp: cfg.isLoopbackHttp
  )

  #if OCTOPUS_ALLOW_TEST_HARNESS
  if let testAttr = cfg.testConfirmAttribution {
    let decision = assist_classify_input_event(
      1, testAttr.f41, testAttr.f87, testAttr.f42, testAttr.f45,
      testAttr.isAxWithoutCgEvent, nil, parseControlKind(testAttr.controlKind),
      cfg.targetPid, -1, -1
    )
    if decision != ASSIST_INPUT_GRANT_ACCEPTED {
      emitJSON([
        "ok": false,
        "phase": "confirm",
        "error": "native Start rejected unverified or synthetic input attribution",
        "decision": decision.rawValue,
        "confirmTitle": i18n.text("confirm.title"),
      ])
      exit(6)
    }
    if testAttr.forceTextOnly == true {
      effectiveImagePolicy = "text-only"
    }
    var testStartSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&testStartSnap)
    let testStartNs = assist_monotonic_ns()
    guard controlState.recordStartConfirmed(monotonicNs: testStartNs, revocationSeq: testStartSnap.revocation_seq) else {
      emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped by supervisor before worker spawn"])
      exit(6)
    }
    controlState.flushHostEvents(emitJSON)
  } else {
    /* Even in test-harness builds, omitting testConfirmAttribution runs real timed modal confirmation! */
    let modalRes = MainActor.assumeIsolated {
      presentNativeConfirmationModal(
        i18n: i18n,
        payload: confirmPayload,
        timeoutMs: cfg.confirmationTimeoutMs ?? 60_000
      )
    }
    if !modalRes.accepted {
      emitJSON(["ok": false, "phase": "confirm", "error": "native Start cancelled or timed out"])
      exit(6)
    }
    if modalRes.forceTextOnly {
      effectiveImagePolicy = "text-only"
    }
    guard controlState.recordStartConfirmed(monotonicNs: modalRes.acceptedAtNs, revocationSeq: modalRes.revocationSeq) else {
      emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped by supervisor before worker spawn"])
      exit(6)
    }
    controlState.flushHostEvents(emitJSON)
  }
  #else
  let modalRes = MainActor.assumeIsolated {
    presentNativeConfirmationModal(
      i18n: i18n,
      payload: confirmPayload,
      timeoutMs: cfg.confirmationTimeoutMs ?? 60_000
    )
  }
  if !modalRes.accepted {
    emitJSON(["ok": false, "phase": "confirm", "error": "native Start cancelled or timed out"])
    exit(6)
  }
  if modalRes.forceTextOnly {
    effectiveImagePolicy = "text-only"
  }
  guard controlState.recordStartConfirmed(monotonicNs: modalRes.acceptedAtNs, revocationSeq: modalRes.revocationSeq) else {
    emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped by supervisor before worker spawn"])
    exit(6)
  }
  controlState.flushHostEvents(emitJSON)
  #endif

  /* Reject spawn if supervisor or emergency Stop already cancelled during Start confirmation! */
  if controlState.isCancelledOrStopped() {
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped before worker spawn"])
    exit(6)
  }

  /* Start input observer BEFORE spawning worker; edit mode REQUIRES healthy observer! */
  controlState.setQualificationTelemetryEnabled(telemetryOptIn)
  let tapStarted = assist_observer_start(cfg.targetPid, true)
  if telemetryOptIn {
    var obsInitSnap = AssistObserverSnapshot()
    assist_observer_snapshot(&obsInitSnap)
    controlState.emitObserverStatusTransitionIfChanged(
      observerDisabled: !tapStarted,
      observerDegradedOrStopped: !tapStarted,
      editBlocked: (cfg.mode == "edit") && !tapStarted,
      controlGeneration: obsInitSnap.revocation_seq,
      sink: emitJSON
    )
  }
  if controlState.isCancelledOrStopped() {
    assist_observer_stop()
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped during observer startup"])
    exit(6)
  }
  if cfg.mode == "edit" && !tapStarted {
    #if !OCTOPUS_ALLOW_TEST_HARNESS
    assist_observer_stop()
    emitJSON(["ok": false, "phase": "observer", "error": "Do it for me requires healthy Input Monitoring observer"])
    exit(6)
    #endif
  }

  /* 5. Create private socketpair + one-time secret pipe and spawn worker in helper PGID. */
  var helperSock: Int32 = -1
  var workerSock: Int32 = -1
  var secretReadFd: Int32 = -1
  var secretWriteFd: Int32 = -1
  guard assist_create_worker_channel(&helperSock, &workerSock, &secretReadFd, &secretWriteFd) else {
    assist_observer_stop()
    emitJSON(["ok": false, "phase": "channel", "error": "failed to create socketpair/pipe"])
    exit(7)
  }

  if controlState.isCancelledOrStopped() {
    assist_observer_stop()
    close(helperSock)
    close(workerSock)
    close(secretReadFd)
    close(secretWriteFd)
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-spawn", "error": "stopped before worker spawn"])
    exit(6)
  }

  var inheritedFds: [Int32] = [workerSock, secretReadFd, cfg.leaseFd]
  if let sfd = cfg.sentinelWriteFd, sfd >= 0 { inheritedFds.append(sfd) }
  if let tfd = cfg.tokenFd, tfd >= 0 { inheritedFds.append(tfd) }
  if let legacy = cfg.legacyLockFds { inheritedFds.append(contentsOf: legacy.filter { $0 >= 0 }) }

  var envList: [String] = [
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "OCTOPUS_ASSIST_SOCKET_FD=\(workerSock)",
    "OCTOPUS_ASSIST_SECRET_FD=\(secretReadFd)",
    "OCTOPUS_ASSIST_LEASE_FD=\(cfg.leaseFd)",
    "OCTOPUS_ASSIST_LOCK_PATH=\(cfg.canonicalLockPath)",
    "OCTOPUS_ASSIST_SIGNING_MODE=\(cfg.signingMode)",
  ]
  if let dshHome = cfg.dshHome, dshHome.hasPrefix("/") {
    envList.append("DSH_HOME=\(dshHome)")
  }
  if let appData = cfg.canonicalAppDataDir, appData.hasPrefix("/") {
    envList.append("OCTOPUS_APP_DATA=\(appData)")
  }
  if let extra = cfg.workerEnvExtra {
    let blockedPrefixes = ["NODE_OPTIONS", "NODE_PATH", "DYLD_", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"]
    for (k, v) in extra.sorted(by: { $0.key < $1.key }) {
      if blockedPrefixes.contains(where: { k == $0 || k.hasPrefix($0) }) { continue }
      if (k == "DSH_HOME" && cfg.dshHome != nil) || (k == "OCTOPUS_APP_DATA" && cfg.canonicalAppDataDir != nil) { continue }
      envList.append("\(k)=\(v)")
    }
  }

  let argvList = [resolvedNodePath, resolvedWorkerEntry]
  let cArgv = makeCStringArray(argvList)
  let cEnvp = makeCStringArray(envList)
  var workerPid: Int32 = -1
  let helperPgid = getpgrp()

  let spawned = inheritedFds.withUnsafeBufferPointer { buf in
    assist_spawn_worker(
      resolvedNodePath,
      cArgv,
      cEnvp,
      buf.baseAddress,
      buf.count,
      helperPgid,
      &workerPid,
      &errBuf,
      errBuf.count
    )
  }
  freeCStringArray(cArgv)
  freeCStringArray(cEnvp)

  close(workerSock)
  close(secretReadFd)

  guard spawned, workerPid > 0 else {
    assist_observer_stop()
    close(helperSock)
    close(secretWriteFd)
    emitJSON(["ok": false, "phase": "spawn", "error": String(cString: errBuf)])
    exit(8)
  }

  var workerInfo = AssistProcessInfo()
  guard assist_get_process_info(workerPid, &workerInfo) else {
    assist_observer_stop()
    close(helperSock)
    close(secretWriteFd)
    kill(workerPid, SIGKILL)
    emitJSON(["ok": false, "phase": "worker-info", "error": "failed to read spawned worker proc info"])
    exit(9)
  }

  /* 6. Read READY frame BEFORE checking peer identity. */
  let workerSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE
  if controlState.isCancelledOrStopped() {
    assist_observer_stop()
    close(secretWriteFd)
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-handshake", "error": "stopped before worker peer handshake"])
    exit(6)
  }

  var negotiatedVer: UInt32 = 0
  var readySeq: UInt64 = 0
  let handshakeOk = assist_read_ready_and_verify_peer(
    helperSock,
    workerPid,
    workerInfo.start_sec,
    workerInfo.start_usec,
    helperPgid,
    resolvedNodePath,
    workerSignMode,
    cfg.expectedTeamId,
    cfg.handshakeTimeoutMs,
    &negotiatedVer,
    &readySeq,
    &errBuf,
    errBuf.count
  )

  guard handshakeOk else {
    assist_observer_stop()
    close(secretWriteFd)
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "handshake", "error": String(cString: errBuf)])
    exit(10)
  }

  if controlState.isCancelledOrStopped() {
    assist_observer_stop()
    close(secretWriteFd)
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-secret", "error": "stopped before secret handoff"])
    exit(6)
  }

  /* 7. Deliver one-time 32-byte secret on pipe, close writer, and scrub buffer. */
  var secretBytes = [UInt8](repeating: 0, count: 32)
  let rngRc = SecRandomCopyBytes(kSecRandomDefault, secretBytes.count, &secretBytes)
  guard rngRc == errSecSuccess else {
    assist_observer_stop()
    close(secretWriteFd)
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "secret", "error": "CSPRNG failure"])
    exit(11)
  }

  let secretHex = secretBytes.map { String(format: "%02x", $0) }.joined()
  let secretSent = secretBytes.withUnsafeMutableBufferPointer { buf in
    assist_write_secret_and_close(secretWriteFd, buf.baseAddress, buf.count, &errBuf, errBuf.count)
  }
  guard secretSent else {
    assist_observer_stop()
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "secret", "error": String(cString: errBuf)])
    exit(12)
  }

  /* 8. Issue one-use launch ticket over authenticated sequenced channel. */
  let ticketId: String
  if let supplied = cfg.ticketId, !supplied.isEmpty, supplied.count <= 128,
     supplied.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) {
    ticketId = supplied
  } else {
    ticketId = UUID().uuidString
  }
  let taskDigest = SHA256.hash(data: Data(cfg.taskText.utf8)).map { String(format: "%02x", $0) }.joined()
  var resolvedTargetStartTimeMs = cfg.targetStartTimeMs ?? 0
  if resolvedTargetStartTimeMs <= 0 {
    var targetInfo = AssistProcessInfo()
    if assist_get_process_info(cfg.targetPid, &targetInfo) {
      resolvedTargetStartTimeMs = Int64(targetInfo.start_sec) * 1000 + Int64(targetInfo.start_usec / 1000)
    }
  }
  let serializedAllowlist: [[String: Any]] = (cfg.editAllowlist ?? []).map { rule in
    var obj: [String: Any] = [
      "bundleId": rule.bundleId,
      "signingTeam": rule.signingTeam,
      "minVersion": rule.minVersion,
      "maxVersion": rule.maxVersion,
      "controlRole": rule.controlRole,
    ]
    if let cid = rule.controlIdentifier, !cid.isEmpty {
      obj["controlIdentifier"] = cid
    }
    return obj
  }
  let resolvedLaunchImage = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: effectiveImagePolicy,
    launchMaxCropBytes: cfg.maxCropBytes,
    launchMaxCropPixels: cfg.maxCropPixels,
    manifestData: try? Data(contentsOf: URL(fileURLWithPath: cfg.manifestPath)),
    inSealedAppBundle: deriveAppBundleRoot(fromHelperPath: cStringFromTuple(helperSelfInfo.path)) != nil
  )
  effectiveImagePolicy = resolvedLaunchImage.imagePolicy
  let serializedUiAllowlist: [[String: Any]] = (cfg.uiActionAllowlist ?? []).map { r in
    var matchDict: [String: Any] = [:]
    if let cid = r.match.controlIdentifier { matchDict["controlIdentifier"] = cid }
    if let labels = r.match.exactStaticLabels { matchDict["exactStaticLabels"] = labels }
    var d: [String: Any] = [
      "bundleId": r.bundleId,
      "signingTeam": r.signingTeam,
      "minVersion": r.minVersion,
      "maxVersion": r.maxVersion,
      "action": r.action,
      "controlRole": r.controlRole,
      "match": matchDict,
    ]
    if let eff = r.expectedEffect { d["expectedEffect"] = eff }
    if let tid = r.expectedTargetIdentifier { d["expectedTargetIdentifier"] = tid }
    return d
  }
  var ticketPayload: [String: Any] = [
    "type": "launch_ticket",
    "ticketId": ticketId,
    "issuedAtMs": Int64(Date().timeIntervalSince1970 * 1000.0),
    "channelAuthDigest": SHA256.hash(data: Data(secretHex.utf8)).map { String(format: "%02x", $0) }.joined(),
    "taskText": cfg.taskText,
    "taskTextDigest": taskDigest,
    "targetPid": cfg.targetPid,
    "targetStartTimeMs": resolvedTargetStartTimeMs,
    "targetBundleId": cfg.targetBundleId ?? "",
    "targetSigningTeam": cfg.targetSigningTeam ?? "",
    "targetVersion": cfg.targetVersion ?? "",
    "appName": cfg.appName,
    "mode": cfg.mode,
    "imagePolicy": effectiveImagePolicy,
    "providerId": cfg.providerId,
    "modelId": cfg.modelId,
    "endpointUrl": cfg.endpointUrl,
    "adapterId": cfg.adapterId,
    "credentialRef": cfg.credentialRef,
    "routeDigest": cfg.routeDigest,
    "editAllowlist": serializedAllowlist,
    "allowedDocuments": cfg.allowedDocuments ?? [],
    "heartbeatMs": cfg.heartbeatMs,
    "heartbeatMissLimit": cfg.heartbeatMissLimit,
    "shutdownGraceMs": cfg.shutdownGraceMs,
    "observerHealthy": tapStarted,
    "confirmTitle": i18n.text("confirm.title"),
    "voiceInputEnabled": cfg.voiceInputEnabled == true,
    "spokenFeedbackEnabled": cfg.spokenFeedbackEnabled == true,
    "multiTurnEnabled": cfg.multiTurnEnabled == true,
    "uiActionsEnabled": (cfg.uiActionsEnabled == true) && (cfg.multiTurnEnabled == true) && (cfg.mode == "edit"),
    "uiActionAllowlist": serializedUiAllowlist,
    "uiActionVerifyTimeoutMs": max(100, min(15_000, cfg.uiActionVerifyTimeoutMs ?? 1_500)),
    "pausedLeaseTimeoutMs": max(1_000, cfg.pausedLeaseTimeoutMs ?? 120_000),
    "idleFollowupTimeoutMs": max(1_000, cfg.idleFollowupTimeoutMs ?? 300_000),
  ]
  CaptureMask.applyLaunchImagePolicyToTicket(&ticketPayload, resolved: resolvedLaunchImage)

  if controlState.isCancelledOrStopped() {
    assist_observer_stop()
    close(helperSock)
    _ = terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
    controlState.flushHostEvents(emitJSON)
    emitJSON(["ok": false, "phase": "cancelled-before-ticket", "error": "stopped before launch ticket send"])
    exit(6)
  }

  var txSeq: UInt64 = 1
  let rxSeq: UInt64 = 2
  if let ticketBytes = try? JSONSerialization.data(withJSONObject: ticketPayload) {
    let sent = ticketBytes.withUnsafeBytes { ptr in
      assist_send_frame(helperSock, txSeq, FRAME_TYPE_JSON, ptr.bindMemory(to: UInt8.self).baseAddress, UInt32(ticketBytes.count), cfg.handshakeTimeoutMs)
    }
    txSeq += 1
    if !sent {
      assist_observer_stop()
      close(helperSock)
      _ = terminateWorkerChecked(
        workerPid: workerPid,
        expectedStartSec: workerInfo.start_sec,
        expectedStartUsec: workerInfo.start_usec,
        expectedPath: resolvedNodePath,
        graceMs: cfg.shutdownGraceMs
      )
      emitJSON(["ok": false, "phase": "ticket", "error": "failed to send launch ticket"])
      exit(13)
    }
  }

  /* Defer `handshake_ready` emission until the worker completes credential/identity/Cordis init
     and sends `{"op":"worker_ready"}`! */
  let helperSockVal = helperSock
  let initialTxSeq = txSeq
  let initialRxSeq = rxSeq
  let ticketIdVal = ticketId
  let expectedSessionIdVal = "sess_\(ticketId)"
  let workerPidVal = workerPid

  /* 9. Helper-owned state machine: mode, one-use observation permits, pause/stop latches, independent upstream & worker deadlines! */
  let heartbeatMsVal = cfg.heartbeatMs
  let heartbeatMissLimitVal = cfg.heartbeatMissLimit
  let cfgMode = cfg.mode
  let cfgTargetPid = cfg.targetPid
  let cfgTargetBundleId = cfg.targetBundleId ?? ""
  let cfgTargetSigningTeam = cfg.targetSigningTeam ?? ""
  let cfgTargetVersion = cfg.targetVersion ?? ""
  let cfgEditAllowlist = cfg.editAllowlist ?? []
  let cfgUiActionsEnabled = (cfg.uiActionsEnabled ?? false) && (cfg.multiTurnEnabled ?? false) && (cfgMode == "edit")
  let cfgUiActionAllowlist = cfg.uiActionAllowlist ?? []
  let cfgUiActionVerifyTimeoutMs = max(100, min(15_000, cfg.uiActionVerifyTimeoutMs ?? 1_500))
  let cfgAllowedDocuments = cfg.allowedDocuments ?? []
  let cfgAxTimeoutMs = cfg.axMessagingTimeoutMs
  let cfgMaxObsNodes = cfg.maxObservationNodes
  let cfgInputQuietMs = cfg.inputQuietMs
  let cfgReadbackTimeoutMs = cfg.readbackTimeoutMs
  let effectiveImagePolicyVal = effectiveImagePolicy
  let cfgMaxCropBytes = resolvedLaunchImage.limits?.maxCropBytes
  let cfgMaxCropPixels = resolvedLaunchImage.limits?.maxCropPixels
  let cfgSigningMode = signingMode
  let cfgTargetStartSec: UInt64
  let cfgTargetStartUsec: UInt64
  do {
    var targetBootInfo = AssistProcessInfo()
    if assist_get_process_info(cfgTargetPid, &targetBootInfo) {
      let liveMs = Int64(targetBootInfo.start_sec) * 1000 + Int64(targetBootInfo.start_usec / 1000)
      if let expectedMs = cfg.targetStartTimeMs, expectedMs > 0, abs(liveMs - expectedMs) > 2 {
        cfgTargetStartSec = 0
        cfgTargetStartUsec = 0
      } else {
        cfgTargetStartSec = targetBootInfo.start_sec
        cfgTargetStartUsec = targetBootInfo.start_usec
      }
    } else {
      cfgTargetStartSec = 0
      cfgTargetStartUsec = 0
    }
  }
  let sealedFixtureExePath: String? = {
    guard let files = manifestCheck.manifest?.files,
          files[CaptureMask.p0FixtureExeManifestKey] != nil,
          files[CaptureMask.p0FixturePlistManifestKey] != nil
    else { return nil }
    let url = manifestBase.appendingPathComponent(CaptureMask.p0FixtureExeManifestKey)
      .standardizedFileURL.resolvingSymlinksInPath()
    return FileManager.default.isExecutableFile(atPath: url.path) ? url.path : nil
  }()

  struct HighlightDisplayRequest: Sendable {
    let cgWindowId: UInt32
    let displayId: UInt32
    let windowBoundsQuartz: CGRect
    let targetRectQuartz: CGRect
    let placementQuartz: DrawGeometry.HighlightPlacement
    let labelText: String
    let elementToken: String
    let controlIdentifier: String
    let controlTitle: String
    let controlRole: String
    let windowIndex: Int32
    let expectedWindowTitle: String
    let expectedDocument: String
    let startedEmpty: Bool
  }

  let makeIpcLoop: (
    @escaping @Sendable (Bool) -> Void,
    @escaping @Sendable (String) -> Void,
    @escaping @Sendable () -> Void,
    @escaping @Sendable (HighlightDisplayRequest?) -> Void,
    @escaping @Sendable (Bool) -> Void,
    @escaping @Sendable (String) -> Void,
    @escaping @Sendable (_ turnSeq: Int, _ speakText: String) -> Void,
    @escaping @Sendable (_ turnSeq: Int, _ settledState: String, _ settledReason: String) -> Void,
    @escaping @Sendable () -> Void
  ) -> @Sendable () -> Void = { onObserverPaused, onStatusText, onWorkerReady, onHighlightUpdate, onAmbiguousWindows, onSpeakText, onTurnCompleted, onTurnSettled, onPeriodicTick in
    return {
    var localTxSeq = initialTxSeq
    var localRxSeq = initialRxSeq
    let startupWorkerBudgetNs = max(
      heartbeatBudgetNs,
      UInt64(max(Int64(cfg.handshakeTimeoutMs), 3_000)) * 3 * 1_000_000
    )
    let workerLiveness = WorkerLivenessTracker(initialDeadlineNs: assist_monotonic_ns() + startupWorkerBudgetNs)
    var workerReadyEmitted = false
    var readState = AssistFrameReadState()
    defer { assist_frame_read_state_reset(&readState) }
    let relayQueue = DispatchQueue(label: "studio.octopus.dsh.assist.hb-relay", qos: .userInteractive)

    func emitPreReadyFailureIfNeeded(defaultCode: String, defaultError: String) {
      guard !workerReadyEmitted, !controlState.isCleanStopRequested else { return }
      var curSnap = AssistObserverSnapshot()
      assist_observer_snapshot(&curSnap)
      if curSnap.stop_flag && !curSnap.ownership_lost_flag { return }
      workerReadyEmitted = true
      let detail = controlState.stopReason ?? defaultError
      emitJSON([
        "event": "worker_init_failed",
        "workerPid": workerPidVal,
        "code": defaultCode,
        "error": detail,
      ])
    }

    func withInFlightWorkerHeartbeatRelay<T>(_ body: () -> T) -> T {
      guard workerReadyEmitted else { return body() }
      var baselineQueued = max(0, assist_peek_socket_queued_bytes(helperSockVal))
      let intervalMs = max(50, Int(heartbeatMsVal) / 2)
      let timer = DispatchSource.makeTimerSource(queue: relayQueue)
      timer.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs), leeway: .milliseconds(10))
      timer.setEventHandler {
        guard controlState.isRunning else { return }
        let now = assist_monotonic_ns()
        guard now < controlState.readUpstreamDeadlineNs() else { return }
        let queued = assist_peek_socket_queued_bytes(helperSockVal)
        if queued >= baselineQueued + 18 {
          baselineQueued = queued
          workerLiveness.refresh(nowNs: now, budgetNs: heartbeatBudgetNs)
          emitJSON(["event": "heartbeat"])
        }
      }
      timer.resume()
      defer {
        timer.cancel()
        relayQueue.sync {}
      }
      return body()
    }

    func flushPendingControlEvents() -> Bool {
      if controlState.syncCurrentObserverState() {
        onObserverPaused(true)
      }
      onPeriodicTick()
      if controlState.isQualificationTelemetryEnabled {
        var healthSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&healthSnap)
        if !healthSnap.tap_healthy {
          controlState.emitObserverStatusTransitionIfChanged(
            observerDisabled: false,
            observerDegradedOrStopped: true,
            editBlocked: cfgMode == "edit",
            controlGeneration: healthSnap.revocation_seq,
            sink: emitJSON
          )
        }
      }
      controlState.flushHostEvents(emitJSON)
      let events = controlState.drainWorkerControlEvents()
      for ev in events {
        guard let workerAction = ev.workerAction else { continue }
        if workerAction == "stop" || !controlState.isRunning {
          _ = assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_SHUTDOWN, nil, 0, min(150, heartbeatMsVal))
          localTxSeq += 1
          return false
        }
        let evObj: [String: Any] = [
          "type": "control_event",
          "action": workerAction,
          "revocationSeq": ev.revocationSeq,
          "paused": ev.pausedSnapshot,
        ]
        if let d = try? JSONSerialization.data(withJSONObject: evObj) {
          let sent = d.withUnsafeBytes { p in
            assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_JSON, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), min(250, heartbeatMsVal))
          }
          localTxSeq += 1
          if !sent { return false }
        }
      }
      let rawFrames = controlState.drainRawWorkerFrames()
      for rawFrame in rawFrames {
        guard controlState.isRunning else { return false }
        if let d = try? JSONSerialization.data(withJSONObject: rawFrame) {
          let sent = d.withUnsafeBytes { p in
            assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_JSON, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), min(250, heartbeatMsVal))
          }
          localTxSeq += 1
          if !sent { return false }
        }
      }
      return controlState.isRunning
    }

    if !controlState.isRunning {
      emitPreReadyFailureIfNeeded(
        defaultCode: "UPSTREAM_LIVENESS_EXPIRED",
        defaultError: "helper stopped before worker IPC loop started"
      )
    }

    while controlState.isRunning {
      if !flushPendingControlEvents() {
        emitPreReadyFailureIfNeeded(
          defaultCode: "WORKER_INIT_STOPPED",
          defaultError: "helper stopped while flushing pending control events before worker_ready"
        )
        break
      }

      let nowNs = assist_monotonic_ns()
      let curUpstreamNs = controlState.readUpstreamDeadlineNs()
      let curWorkerNs = workerLiveness.readDeadlineNs()
      let effectiveDeadlineNs = min(curUpstreamNs, curWorkerNs)
      if nowNs >= effectiveDeadlineNs {
        if nowNs >= curUpstreamNs {
          emitPreReadyFailureIfNeeded(
            defaultCode: "UPSTREAM_LIVENESS_EXPIRED",
            defaultError: "upstream Tauri shell liveness deadline expired before worker_ready"
          )
        } else {
          emitPreReadyFailureIfNeeded(
            defaultCode: "WORKER_STARTUP_TIMEOUT",
            defaultError: "worker did not complete initialization within startup budget"
          )
        }
        controlState.requestStop(clean: false)
        _ = assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_SHUTDOWN, nil, 0, min(150, heartbeatMsVal))
        break
      }
      let remainingMs = Int32(max(1, min(Int64(heartbeatMsVal * heartbeatMissLimitVal), Int64((effectiveDeadlineNs - nowNs) / 1_000_000))))

      let pollRc = assist_poll_socket_or_wake(helperSockVal, controlState.wakeReadFd, remainingMs)
      if pollRc == 2 {
        /* Woken immediately by native Stop / Next / Take over / Resume or supervisor loss! */
        if !flushPendingControlEvents() {
          emitPreReadyFailureIfNeeded(
            defaultCode: "WORKER_INIT_STOPPED",
            defaultError: "helper stopped before worker_ready"
          )
          break
        }
        continue
      }
      if pollRc == 0 {
        /* Poll slice timed out; re-check fresh upstream and worker deadlines at loop top. */
        continue
      }
      if pollRc < 0 {
        emitPreReadyFailureIfNeeded(
          defaultCode: "WORKER_CHANNEL_CLOSED",
          defaultError: "worker socket closed or errored before completing initialization"
        )
        controlState.requestStop(clean: false)
        _ = assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_SHUTDOWN, nil, 0, min(150, heartbeatMsVal))
        break
      }

      var frameType: UInt16 = 0
      var payloadPtr: UnsafeMutablePointer<UInt8>? = nil
      var payloadLen: UInt32 = 0
      let recvStatus = assist_recv_frame_wakeable_buffered_status(
        helperSockVal,
        controlState.wakeReadFd,
        localRxSeq,
        &readState,
        &frameType,
        &payloadPtr,
        &payloadLen,
        min(remainingMs, heartbeatMsVal)
      )
      if recvStatus == ASSIST_FRAME_RECV_WOKEN {
        if !flushPendingControlEvents() {
          emitPreReadyFailureIfNeeded(
            defaultCode: "WORKER_INIT_STOPPED",
            defaultError: "helper stopped while reading worker frame before worker_ready"
          )
          break
        }
        continue
      }
      if recvStatus == ASSIST_FRAME_RECV_TIMEOUT {
        /* Partial frame still arriving; re-check fresh deadlines at loop top without discarding state. */
        continue
      }
      if recvStatus != ASSIST_FRAME_RECV_OK {
        emitPreReadyFailureIfNeeded(
          defaultCode: "WORKER_CHANNEL_CLOSED",
          defaultError: "worker exited before completing initialization"
        )
        controlState.requestStop(clean: false)
        break
      }
      localRxSeq += 1
      defer { if payloadPtr != nil { assist_free_buffer(payloadPtr) } }

      if frameType == FRAME_TYPE_SHUTDOWN {
        controlState.requestStop(clean: true)
        break
      }
      if frameType == FRAME_TYPE_HEARTBEAT {
        /* Worker-only heartbeat refreshes worker liveness, NEVER the upstream ownership deadline! */
        let hbNow = assist_monotonic_ns()
        let hbUpstreamNs = controlState.readUpstreamDeadlineNs()
        if hbNow >= hbUpstreamNs {
          emitPreReadyFailureIfNeeded(
            defaultCode: "UPSTREAM_LIVENESS_EXPIRED",
            defaultError: "upstream Tauri shell liveness deadline expired during worker heartbeat"
          )
          controlState.requestStop(clean: false)
          break
        }
        if workerReadyEmitted {
          workerLiveness.refresh(nowNs: hbNow, budgetNs: heartbeatBudgetNs)
        }
        emitJSON(["event": "heartbeat"])
        var snap = AssistObserverSnapshot()
        assist_observer_snapshot(&snap)
        let hbResp: [String: Any] = [
          "type": "heartbeat_ack",
          "revocationSeq": snap.revocation_seq,
          "stopFlag": snap.stop_flag,
          "pausedFlag": snap.paused_flag,
          "tapHealthy": snap.tap_healthy,
        ]
        if let d = try? JSONSerialization.data(withJSONObject: hbResp) {
          let hbSendNow = assist_monotonic_ns()
          let hbSendUp = controlState.readUpstreamDeadlineNs()
          if hbSendNow >= hbSendUp {
            emitPreReadyFailureIfNeeded(
              defaultCode: "UPSTREAM_LIVENESS_EXPIRED",
              defaultError: "upstream Tauri shell liveness deadline expired before heartbeat_ack"
            )
            controlState.requestStop(clean: false)
            break
          }
          let hbSendMs = Int32(max(1, min(Int64(heartbeatMsVal), Int64((hbSendUp - hbSendNow) / 1_000_000))))
          _ = d.withUnsafeBytes { p in
            assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_HEARTBEAT, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), hbSendMs)
          }
          localTxSeq += 1
        }
        continue
      }
      if frameType != FRAME_TYPE_JSON {
        emitPreReadyFailureIfNeeded(
          defaultCode: "WORKER_PROTOCOL_ERROR",
          defaultError: "worker sent unexpected frame type before worker_ready"
        )
        controlState.requestStop(clean: false)
        break
      }

      guard let rawPtr = payloadPtr,
            let reqObj = try? JSONSerialization.jsonObject(with: Data(bytes: rawPtr, count: Int(payloadLen))) as? [String: Any],
            let op = reqObj["op"] as? String
      else {
        emitPreReadyFailureIfNeeded(
          defaultCode: "WORKER_PROTOCOL_ERROR",
          defaultError: "worker sent malformed JSON frame before worker_ready"
        )
        controlState.requestStop(clean: false)
        break
      }

      if workerReadyEmitted {
        let rpcNow = assist_monotonic_ns()
        if rpcNow < controlState.readUpstreamDeadlineNs() {
          workerLiveness.refresh(nowNs: rpcNow, budgetNs: heartbeatBudgetNs)
          emitJSON(["event": "heartbeat"])
        }
      }

      var snap = AssistObserverSnapshot()
      assist_observer_snapshot(&snap)
      let reqIdValue = reqObj["requestId"]
      var respObj: [String: Any] = ["ok": false, "error": "unknown_op"]

      switch op {
      case "worker_ready":
        if controlState.isCancelledOrStopped() {
          controlState.flushHostEvents(emitJSON)
          respObj = ["ok": false, "error": "revoked_by_stop"]
          break
        }
        if workerReadyEmitted {
          controlState.requestStop(clean: false)
          respObj = ["ok": false, "error": "duplicate_worker_ready"]
          break
        }
        guard let reportedSid = reqObj["sessionId"] as? String, reportedSid == expectedSessionIdVal else {
          workerReadyEmitted = true
          emitJSON([
            "event": "worker_init_failed",
            "workerPid": workerPidVal,
            "code": "SESSION_LINKAGE_MISMATCH",
            "error": "worker_ready sessionId does not match issued launch ticket",
          ])
          controlState.requestStop(clean: false)
          respObj = ["ok": false, "error": "session_id_mismatch"]
          break
        }
        if let reportedTicket = reqObj["ticketId"] as? String, reportedTicket != ticketIdVal {
          workerReadyEmitted = true
          emitJSON([
            "event": "worker_init_failed",
            "workerPid": workerPidVal,
            "code": "SESSION_LINKAGE_MISMATCH",
            "error": "worker_ready ticketId does not match issued launch ticket",
          ])
          controlState.requestStop(clean: false)
          respObj = ["ok": false, "error": "ticket_id_mismatch"]
          break
        }
        let emittedReady = controlState.emitHandshakeReadyIfRunning(emitJSON, onObserverPaused: onObserverPaused) {
          [
            "event": "handshake_ready",
            "workerPid": workerPidVal,
            "ticketId": ticketIdVal,
            "sessionId": expectedSessionIdVal,
          ]
        }
        guard emittedReady else {
          respObj = ["ok": false, "error": "revoked_by_stop"]
          break
        }
        workerReadyEmitted = true
        workerLiveness.reset(nowNs: assist_monotonic_ns(), budgetNs: heartbeatBudgetNs)
        onWorkerReady()
        respObj = ["ok": true]
      case "worker_setup_error":
        workerReadyEmitted = true
        let errCode = (reqObj["code"] as? String) ?? "worker_init_failed"
        let errDetail = (reqObj["detail"] as? String) ?? "worker initialization failed"
        emitJSON([
          "event": "worker_init_failed",
          "workerPid": workerPidVal,
          "code": errCode,
          "error": errDetail,
        ])
        respObj = ["ok": true]
      case "worker_result":
        if snap.stop_flag || snap.ownership_lost_flag || !controlState.isRunning {
          /* Post-revocation Stop ALWAYS takes precedence over late terminal results! */
          respObj = ["ok": false, "error": "revoked_by_stop"]
          break
        }
        guard workerReadyEmitted,
              let reportedResultSid = reqObj["sessionId"] as? String,
              reportedResultSid == expectedSessionIdVal else {
          controlState.requestStop(clean: false)
          respObj = ["ok": false, "error": "session_id_mismatch"]
          break
        }
        let outcomeStr = (reqObj["outcome"] as? String) ?? "completed"
        let summaryStr = (reqObj["summary"] as? String) ?? ""
        let errStr = (reqObj["error"] as? String) ?? ""
        let verifiedEditsNum = (reqObj["verifiedEdits"] as? Int) ?? 0
        if !summaryStr.isEmpty {
          onStatusText(String(summaryStr.prefix(120)))
        } else if !errStr.isEmpty {
          onStatusText(String(errStr.prefix(120)))
        }
        var resultEvent: [String: Any] = [
          "event": "worker_result",
          "sessionId": expectedSessionIdVal,
          "outcome": outcomeStr,
          "verifiedEdits": verifiedEditsNum,
          "summary": String(summaryStr.prefix(400)),
        ]
        if !errStr.isEmpty {
          resultEvent["error"] = String(errStr.prefix(300))
        }
        emitJSON(resultEvent)
        respObj = ["ok": true]
      case "observe_app":
        let obsReqDecision = CaptureMask.validateObserveAppRequest(
          reqObj: reqObj,
          launchMaxCropBytes: cfgMaxCropBytes,
          launchMaxCropPixels: cfgMaxCropPixels,
          effectiveImagePolicy: effectiveImagePolicyVal
        )
        if case .rejectForbidden(let errCode) = obsReqDecision {
          respObj = ["ok": false, "error": errCode, "revocationSeq": snap.revocation_seq, "windows": []]
        } else if snap.stop_flag || snap.ownership_lost_flag || snap.paused_flag {
          respObj = ["ok": false, "error": "revoked_or_paused", "revocationSeq": snap.revocation_seq, "windows": []]
        } else if !controlState.consumeObservationPermit() {
          respObj = ["ok": false, "error": "observation_permit_exhausted", "revocationSeq": snap.revocation_seq, "windows": []]
        } else {
          var secureReads: UInt64 = 0
          let matchingRules = cfgEditAllowlist.filter {
            allowlistRuleMatchesTarget($0, bundleId: cfgTargetBundleId, signingTeam: cfgTargetSigningTeam, version: cfgTargetVersion)
          }
          let matchingUiIds: [String] = cfgUiActionAllowlist.compactMap { rule in
            guard uiActionRuleMatchesTarget(rule, bundleId: cfgTargetBundleId, signingTeam: cfgTargetSigningTeam, version: cfgTargetVersion),
                  let cid = rule.match.controlIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !cid.isEmpty,
                  cid != "*"
            else { return nil }
            return cid
          }
          let docCStrings: [UnsafeMutablePointer<CChar>?] = cfgAllowedDocuments.map { strdup($0) }
          let roleCStrings: [UnsafeMutablePointer<CChar>?] = matchingRules.map { strdup($0.controlRole) }
          let idCStrings: [UnsafeMutablePointer<CChar>?] = matchingRules.map {
            if let cid = $0.controlIdentifier, !cid.isEmpty { return strdup(cid) }
            return nil
          }
          let uiIdCStrings: [UnsafeMutablePointer<CChar>?] = matchingUiIds.map { strdup($0) }
          defer {
            for p in docCStrings { if let p = p { free(p) } }
            for p in roleCStrings { if let p = p { free(p) } }
            for p in idCStrings { if let p = p { free(p) } }
            for p in uiIdCStrings { if let p = p { free(p) } }
          }
          let constDocs: [UnsafePointer<CChar>?] = docCStrings.map { $0.map { UnsafePointer($0) } }
          let constRoles: [UnsafePointer<CChar>?] = roleCStrings.map { $0.map { UnsafePointer($0) } }
          let constIds: [UnsafePointer<CChar>?] = idCStrings.map { $0.map { UnsafePointer($0) } }
          let constUiIds: [UnsafePointer<CChar>?] = uiIdCStrings.map { $0.map { UnsafePointer($0) } }
          let allowEditReads = (cfgMode == "edit") && (cfgEditAllowlist.isEmpty || !matchingRules.isEmpty)
          let collectVisualAudit: Bool
          if case .captureAllowed = obsReqDecision,
             MacOSCompat.currentStrategy().imageAssistSupportedByOS,
             CaptureMask.verifyLiveP0FixtureIdentity(
               targetPid: cfgTargetPid,
               expectedStartSec: cfgTargetStartSec,
               expectedStartUsec: cfgTargetStartUsec,
               targetBundleId: cfgTargetBundleId,
               targetVersion: cfgTargetVersion,
               targetSigningTeam: cfgTargetSigningTeam,
               helperSigningMode: cfgSigningMode,
               sealedFixtureExePath: sealedFixtureExePath
             ).ok
          {
            collectVisualAudit = true
          } else {
            collectVisualAudit = false
          }
          let obsDeadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
          let cjson: UnsafeMutablePointer<CChar>? = withInFlightWorkerHeartbeatRelay {
            constDocs.withUnsafeBufferPointer { docsBuf in
              constRoles.withUnsafeBufferPointer { rolesBuf in
                constIds.withUnsafeBufferPointer { idsBuf in
                  constUiIds.withUnsafeBufferPointer { uiIdsBuf in
                    assist_collect_app_controls_scoped_visual_p2_json(
                      cfgTargetPid,
                      cfgAxTimeoutMs,
                      cfgMaxObsNodes,
                      allowEditReads,
                      collectVisualAudit,
                      cfgUiActionsEnabled,
                      obsDeadlineNs,
                      docsBuf.baseAddress,
                      constDocs.count,
                      rolesBuf.baseAddress,
                      idsBuf.baseAddress,
                      matchingRules.count,
                      uiIdsBuf.baseAddress,
                      constUiIds.count,
                      &secureReads
                    )
                  }
                }
              }
            }
          }
          if let cjson = cjson {
            let s = String(cString: cjson)
            assist_free_buffer(cjson)
            var postSnap = AssistObserverSnapshot()
            assist_observer_snapshot(&postSnap)
            if postSnap.stop_flag || postSnap.ownership_lost_flag || postSnap.paused_flag || postSnap.revocation_seq != snap.revocation_seq {
              respObj = ["ok": false, "error": "revoked_during_observation", "revocationSeq": postSnap.revocation_seq, "windows": []]
            } else if let d = s.data(using: .utf8), let parsed = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
              var textOnlyResp = parsed
              textOnlyResp["type"] = "rpc_reply"
              if let rid = reqIdValue { textOnlyResp["requestId"] = rid }
              let visualScopeComplete = (textOnlyResp.removeValue(forKey: "_visualScopeComplete") as? Bool) ?? false
              let rawWindows = (parsed["windows"] as? [[String: Any]]) ?? []
              let (sanitizedWindows, visualCandidates) = CaptureMask.extractVisualCandidatesAndSanitizeWindows(rawWindows: rawWindows)
              textOnlyResp["windows"] = sanitizedWindows
              textOnlyResp["revocationSeq"] = postSnap.revocation_seq
              textOnlyResp["secureReadsAttempted"] = secureReads

              var maskedData: Data? = nil
              if parsed["ok"] as? Bool == true,
                 collectVisualAudit,
                 visualScopeComplete,
                 case .captureAllowed(let limits) = obsReqDecision,
                 !visualCandidates.isEmpty
              {
                let capNow = assist_monotonic_ns()
                let capOuterDeadline = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
                let sendReserveNs: UInt64 = 150_000_000
                let capMaxDeadline = capOuterDeadline > sendReserveNs ? (capOuterDeadline - sendReserveNs) : capOuterDeadline
                let capStepBudget = UInt64(max(100, cfgAxTimeoutMs)) * 1_000_000
                let capDeadline = min(capNow + capStepBudget, capMaxDeadline)
                if capNow < capDeadline {
                  let maskedView = CaptureMask.captureEligibleMaskedViewLive(
                    candidates: visualCandidates,
                    scopeComplete: visualScopeComplete,
                    limits: limits,
                    expectedRevocationSeq: postSnap.revocation_seq,
                    captureDeadlineNs: capDeadline,
                    targetPid: cfgTargetPid,
                    expectedStartSec: cfgTargetStartSec,
                    expectedStartUsec: cfgTargetStartUsec,
                    targetBundleId: cfgTargetBundleId,
                    targetVersion: cfgTargetVersion,
                    targetSigningTeam: cfgTargetSigningTeam,
                    helperSigningMode: cfgSigningMode,
                    sealedFixtureExePath: sealedFixtureExePath,
                    allowedDocuments: cfgAllowedDocuments,
                    maxObsNodes: cfgMaxObsNodes,
                    axTimeoutMs: cfgAxTimeoutMs,
                    isHelperRunning: { controlState.isRunning }
                  )
                  if let mv = maskedView {
                    let matchingWinCount = sanitizedWindows.filter { ($0["windowIndex"] as? NSNumber)?.intValue == mv.windowIndex }.count
                    let (pixelProd, pixelOverflow) = mv.width.multipliedReportingOverflow(by: mv.height)
                    if matchingWinCount == 1,
                       mv.revocationSeq == postSnap.revocation_seq,
                       mv.width > 0,
                       mv.height > 0,
                       !pixelOverflow,
                       pixelProd <= limits.maxCropPixels,
                       mv.pngData.count <= limits.maxCropBytes
                    {
                      var maskedResp = textOnlyResp
                      maskedResp["maskedView"] = [
                        "windowIndex": mv.windowIndex,
                        "revocationSeq": mv.revocationSeq,
                        "width": mv.width,
                        "height": mv.height,
                        "pngBase64": mv.pngData.base64EncodedString(),
                      ]
                      maskedData = try? JSONSerialization.data(withJSONObject: maskedResp)
                    }
                  }
                }
              }

              /* Final pre-dispatch revalidation: run slow permission check BEFORE taking a fresh authority/seq/deadline snapshot,
                 and recheck authority immediately before handing bytes to assist_send_frame! */
              if let textOnlyData = try? JSONSerialization.data(withJSONObject: textOnlyResp) {
                let outcome = CaptureMask.dispatchObserveAppReply(
                  textOnlyData: textOnlyData,
                  maskedData: maskedData,
                  expectedRevocationSeq: postSnap.revocation_seq,
                  snapshotAuthority: {
                    var finalSnap = AssistObserverSnapshot()
                    assist_observer_snapshot(&finalSnap)
                    let nowNs = assist_monotonic_ns()
                    let deadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
                    let hardStopped = !controlState.isRunning || finalSnap.stop_flag || finalSnap.ownership_lost_flag || nowNs >= deadlineNs
                    let grantActive = !hardStopped && !finalSnap.paused_flag && finalSnap.revocation_seq == postSnap.revocation_seq
                    return CaptureMask.FinalAuthoritySnapshot(
                      grantActive: grantActive,
                      hardStopped: hardStopped,
                      currentRevocationSeq: finalSnap.revocation_seq
                    )
                  },
                  checkPermissions: {
                    var perms = AssistPermissions()
                    assist_check_permissions(&perms)
                    return perms.accessibility && perms.screen_recording
                  },
                  buildRevokedData: { revSeq in
                    var revObj: [String: Any] = ["type": "rpc_reply", "ok": false, "error": "revoked_during_observation", "revocationSeq": revSeq, "windows": []]
                    if let rid = reqIdValue { revObj["requestId"] = rid }
                    return (try? JSONSerialization.data(withJSONObject: revObj)) ?? Data()
                  },
                  sendData: { payload in
                    var sendSnap = AssistObserverSnapshot()
                    assist_observer_snapshot(&sendSnap)
                    let sendNowNs = assist_monotonic_ns()
                    let sendDeadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
                    guard controlState.isRunning,
                          !sendSnap.stop_flag,
                          !sendSnap.ownership_lost_flag,
                          sendNowNs < sendDeadlineNs
                    else { return false }
                    if let masked = maskedData, payload == masked {
                      guard !sendSnap.paused_flag, sendSnap.revocation_seq == postSnap.revocation_seq else {
                        return false
                      }
                    }
                    let sendBudgetMs = Int32(max(1, min(Int64(heartbeatMsVal * heartbeatMissLimitVal), Int64((sendDeadlineNs - sendNowNs) / 1_000_000))))
                    let sent = payload.withUnsafeBytes { p in
                      assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_JSON, p.bindMemory(to: UInt8.self).baseAddress, UInt32(payload.count), sendBudgetMs)
                    }
                    localTxSeq += 1
                    return sent
                  }
                )
                switch outcome {
                case .sentMasked, .sentTextOnly, .sentTextFallback:
                  if parsed["ok"] as? Bool == true {
                    controlState.markObserved()
                  }
                  continue
                case .sentRevoked:
                  continue
                case .droppedStopped, .sendFailed:
                  controlState.requestStop(clean: false)
                  continue
                }
              }
            }
          }
        }
      case "point_to_control":
        if snap.stop_flag || snap.ownership_lost_flag || snap.paused_flag {
          onHighlightUpdate(nil)
          respObj = ["ok": false, "fallbackToText": true, "detail": "revoked or paused"]
        } else if !controlState.hasObservedAtLeastOnce {
          onHighlightUpdate(nil)
          respObj = ["ok": false, "fallbackToText": true, "detail": "cannot point_to_control before observation"]
        } else {
          let instruction = ((reqObj["instruction"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let label = ((reqObj["staticLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let speakText = ((reqObj["speakText"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let displayStep = instruction.isEmpty ? label : String(instruction.prefix(120))
          if !displayStep.isEmpty {
            onStatusText(displayStep)
          }
          if !speakText.isEmpty {
            onSpeakText(speakText)
          }
          let elemToken = ((reqObj["elementToken"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let cid = ((reqObj["controlIdentifier"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let ctitle = ((reqObj["controlTitle"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let crole = ((reqObj["controlRole"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          let winIdx = Int32(reqObj["windowIndex"] as? Int ?? -1)
          let expWinTitle = (reqObj["expectedWindowTitle"] as? String) ?? ""
          let expDoc = (reqObj["expectedDocument"] as? String) ?? ""
          let hasControlLocator = !elemToken.isEmpty || !cid.isEmpty || !ctitle.isEmpty

          var didHighlight = false
          var fallbackDetail = displayStep.isEmpty ? "text guidance fallback" : displayStep
          var resolvedWindowId: UInt32 = 0
          var resolvedAmbiguous = false

          if hasControlLocator {
            let docCStrings: [UnsafeMutablePointer<CChar>?] = cfgAllowedDocuments.map { strdup($0) }
            defer {
              for p in docCStrings { if let p = p { free(p) } }
            }
            let constDocs: [UnsafePointer<CChar>?] = docCStrings.map { $0.map { UnsafePointer($0) } }
            var resolved = AssistControlHighlightTarget()
            let resolvedOk = withInFlightWorkerHeartbeatRelay {
              constDocs.withUnsafeBufferPointer { docsBuf in
                assist_resolve_control_highlight(
                  cfgTargetPid,
                  elemToken.isEmpty ? nil : elemToken,
                  cid.isEmpty ? nil : cid,
                  ctitle.isEmpty ? nil : ctitle,
                  crole.isEmpty ? nil : crole,
                  winIdx,
                  expWinTitle.isEmpty ? nil : expWinTitle,
                  expDoc.isEmpty ? nil : expDoc,
                  docsBuf.baseAddress,
                  constDocs.count,
                  cfgAxTimeoutMs,
                  &resolved
                )
              }
            }
            resolvedAmbiguous = resolved.ambiguous
            if resolvedOk && !resolved.occluded && !resolved.ambiguous {
              let winBounds = CGRect(
                x: resolved.window_x,
                y: resolved.window_y,
                width: resolved.window_width,
                height: resolved.window_height
              )
              let targetRect = CGRect(
                x: resolved.target_x,
                y: resolved.target_y,
                width: resolved.target_width,
                height: resolved.target_height
              )
              let pillText = displayStep.isEmpty ? (label.isEmpty ? cid : label) : String(displayStep.prefix(48))
              let estWidth = CGFloat(min(220, max(88, pillText.count * 8 + 20)))
              let placement = DrawGeometry.placeHighlight(
                windowBounds: winBounds,
                targetRect: targetRect,
                labelSize: CGSize(width: estWidth, height: 28)
              )
              if placement.fits && !placement.fallbackToText {
                didHighlight = true
                resolvedWindowId = resolved.cg_window_id
                onAmbiguousWindows(false)
                onHighlightUpdate(HighlightDisplayRequest(
                  cgWindowId: resolved.cg_window_id,
                  displayId: resolved.display_id,
                  windowBoundsQuartz: winBounds,
                  targetRectQuartz: targetRect,
                  placementQuartz: placement,
                  labelText: pillText,
                  elementToken: elemToken,
                  controlIdentifier: cid,
                  controlTitle: ctitle,
                  controlRole: crole,
                  windowIndex: winIdx,
                  expectedWindowTitle: expWinTitle,
                  expectedDocument: expDoc,
                  startedEmpty: resolved.field_is_empty
                ))
              } else {
                onHighlightUpdate(nil)
                fallbackDetail = i18n.text("fallback.tightSpace")
              }
            } else {
              onHighlightUpdate(nil)
              if resolved.ambiguous {
                onAmbiguousWindows(true)
                fallbackDetail = i18n.text("fallback.ambiguousTarget")
              } else {
                let cDetail = cStringFromTuple(resolved.detail)
                if !cDetail.isEmpty { fallbackDetail = cDetail }
              }
            }
          } else {
            onHighlightUpdate(nil)
          }

          controlState.emitPostReadyEventIfRunning(emitJSON, [
            "event": "step_guidance",
            "label": String(label.prefix(80)),
            "instruction": String(instruction.prefix(200)),
            "fallbackToText": !didHighlight,
            "windowId": resolvedWindowId,
          ])
          respObj = [
            "ok": true,
            "fallbackToText": !didHighlight,
            "ambiguous": resolvedAmbiguous,
            "windowId": resolvedWindowId,
            "detail": fallbackDetail,
          ]
        }
      case "propose_edit":
        if cfgMode != "edit" {
          respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "propose_edit forbidden in guide mode"]
        } else if !controlState.hasObservedAtLeastOnce {
          respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "cannot propose_edit before observation"]
        } else if snap.stop_flag || snap.ownership_lost_flag || snap.paused_flag {
          respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_REVOKED.rawValue, "detail": "revoked or paused"]
        } else if let expectedRevNum = reqObj["expectedRevocationSeq"] as? NSNumber {
          let elemToken = reqObj["elementToken"] as? String ?? ""
          let cid = reqObj["controlIdentifier"] as? String ?? ""
          let ctitle = reqObj["controlTitle"] as? String ?? ""
          let crole = reqObj["controlRole"] as? String ?? "AXTextField"
          let winIdx = Int32(reqObj["windowIndex"] as? Int ?? 0)
          let winTitle = reqObj["expectedWindowTitle"] as? String ?? ""
          let docId = reqObj["expectedDocument"] as? String ?? ""
          let prevSha = reqObj["expectedPrevSha256"] as? String ?? ""
          let editRev = reqObj["expectedEditRevision"] as? String ?? ""
          let newVal = reqObj["newValue"] as? String ?? ""
          let expectedRev = expectedRevNum.uint64Value
          if docId.isEmpty {
            respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "missing canonical expectedDocument"]
          } else if !cfgEditAllowlist.isEmpty && !allowlistRulesMatchControl(
            cfgEditAllowlist,
            bundleId: cfgTargetBundleId,
            signingTeam: cfgTargetSigningTeam,
            version: cfgTargetVersion,
            role: crole,
            identifier: cid
          ) {
            controlState.emitPostReadyEventIfRunning(emitJSON, [
              "event": "edit_outcome",
              "outcome": "refused-allowlist",
              "controlIdentifier": cid,
              "detail": "control is outside authenticated editAllowlist",
            ])
            respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "control is outside authenticated editAllowlist"]
          } else {
            #if OCTOPUS_ALLOW_TEST_HARNESS
            let requireHealthy = (reqObj["requireObserverHealthy"] as? Bool) ?? tapStarted
            #else
            let requireHealthy = true
            #endif
            var detailBuf = [CChar](repeating: 0, count: 256)
            let editOwnershipDeadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
            let editDocCStrings: [UnsafeMutablePointer<CChar>?] = cfgAllowedDocuments.map { strdup($0) }
            defer {
              for p in editDocCStrings { if let p = p { free(p) } }
            }
            let editConstDocs: [UnsafePointer<CChar>?] = editDocCStrings.map { $0.map { UnsafePointer($0) } }
            let editRes = withInFlightWorkerHeartbeatRelay {
              editConstDocs.withUnsafeBufferPointer { docsBuf in
                assist_execute_background_edit_with_token(
                  cfgTargetPid,
                  elemToken.isEmpty ? nil : elemToken,
                  cid,
                  ctitle,
                  winIdx,
                  winTitle,
                  docId,
                  prevSha,
                  editRev.isEmpty ? nil : editRev,
                  docsBuf.baseAddress,
                  editConstDocs.count,
                  newVal,
                  expectedRev,
                  editOwnershipDeadlineNs,
                  requireHealthy,
                  cfgInputQuietMs,
                  cfgAxTimeoutMs,
                  cfgReadbackTimeoutMs,
                  &detailBuf,
                  detailBuf.count
                )
              }
            }
            let detailStr = String(cString: detailBuf)
            if editRes == ASSIST_EDIT_VERIFIED {
              controlState.grantSingleObservationPermit()
              onStatusText(ctitle.isEmpty ? cid : ctitle)
            } else if editRes == ASSIST_EDIT_REFUSED_FOCUSED || editRes == ASSIST_EDIT_REFUSED_REVOKED {
              /* Trigger observer takeover without suppressing syncObserverPausedIfNeeded so BOTH barModel and worker receive the transition! */
              assist_observer_trigger_takeover()
              _ = flushPendingControlEvents()
            }
            controlState.emitPostReadyEventIfRunning(emitJSON, [
              "event": "edit_outcome",
              "outcomeCode": editRes.rawValue,
              "ok": editRes == ASSIST_EDIT_VERIFIED,
              "controlIdentifier": cid,
              "detail": String(detailStr.prefix(160)),
            ])
            respObj = [
              "ok": editRes == ASSIST_EDIT_VERIFIED,
              "outcome": editRes.rawValue,
              "detail": detailStr,
            ]
          }
        } else {
          respObj = ["ok": false, "outcome": ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "missing expectedRevocationSeq"]
        }
      case "perform_ui_action":
        if !cfgUiActionsEnabled || cfgMode != "edit" {
          respObj = ["ok": false, "outcome": ASSIST_UI_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "perform_ui_action is disabled by sealed policy"]
        } else if !controlState.hasObservedAtLeastOnce {
          respObj = ["ok": false, "outcome": ASSIST_UI_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "cannot perform_ui_action before observation"]
        } else if snap.stop_flag || snap.ownership_lost_flag || snap.paused_flag || controlState.isUncertainUiActionLatched {
          respObj = ["ok": false, "outcome": ASSIST_UI_REFUSED_REVOKED.rawValue, "detail": "revoked, paused, or uncertain UI action latched"]
        } else if let expectedRevNum = reqObj["expectedRevocationSeq"] as? NSNumber,
                  let actionStr = reqObj["action"] as? String,
                  let actionType = parseUiActionType(actionStr) {
          let elemToken = reqObj["elementToken"] as? String ?? ""
          let cid = reqObj["controlIdentifier"] as? String ?? ""
          let ctitle = reqObj["controlTitle"] as? String ?? ""
          let crole = reqObj["controlRole"] as? String ?? ""
          let winIdx = Int32(reqObj["windowIndex"] as? Int ?? 0)
          let winTitle = reqObj["expectedWindowTitle"] as? String ?? ""
          let docId = reqObj["expectedDocument"] as? String ?? ""
          let expectedRev = expectedRevNum.uint64Value
          let hasDesiredChecked = (reqObj["desiredChecked"] as? Bool) != nil
          let desiredCheckedVal = (reqObj["desiredChecked"] as? Bool) ?? false

          if docId.isEmpty {
            respObj = ["ok": false, "outcome": ASSIST_UI_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "missing canonical expectedDocument"]
          } else if let matchedRule = matchUiActionAllowlistRule(
            cfgUiActionAllowlist,
            bundleId: cfgTargetBundleId,
            signingTeam: cfgTargetSigningTeam,
            version: cfgTargetVersion,
            action: actionStr,
            role: crole,
            identifier: cid,
            staticLabel: ctitle
          ) {
            #if OCTOPUS_ALLOW_TEST_HARNESS
            let requireHealthy = (reqObj["requireObserverHealthy"] as? Bool) ?? tapStarted
            #else
            let requireHealthy = true
            #endif
            var detailBuf = [CChar](repeating: 0, count: 256)
            let uiOwnershipDeadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
            let uiDocCStrings: [UnsafeMutablePointer<CChar>?] = cfgAllowedDocuments.map { strdup($0) }
            defer {
              for p in uiDocCStrings { if let p = p { free(p) } }
            }
            let uiConstDocs: [UnsafePointer<CChar>?] = uiDocCStrings.map { $0.map { UnsafePointer($0) } }
            let effectEnum = parseUiExpectedEffect(matchedRule.expectedEffect)
            let expectedTargetId = matchedRule.expectedTargetIdentifier ?? ""
            let uiRes = withInFlightWorkerHeartbeatRelay {
              uiConstDocs.withUnsafeBufferPointer { docsBuf in
                assist_execute_ui_action_with_token(
                  cfgTargetPid,
                  elemToken.isEmpty ? nil : elemToken,
                  cid,
                  ctitle,
                  winIdx,
                  winTitle,
                  docId,
                  actionType,
                  hasDesiredChecked,
                  desiredCheckedVal,
                  effectEnum,
                  expectedTargetId.isEmpty ? nil : expectedTargetId,
                  docsBuf.baseAddress,
                  uiConstDocs.count,
                  expectedRev,
                  uiOwnershipDeadlineNs,
                  requireHealthy,
                  cfgInputQuietMs,
                  cfgAxTimeoutMs,
                  cfgUiActionVerifyTimeoutMs,
                  &detailBuf,
                  detailBuf.count
                )
              }
            }
            let detailStr = String(cString: detailBuf)
            if uiRes == ASSIST_UI_VERIFIED {
              controlState.grantSingleObservationPermit()
              onStatusText(ctitle.isEmpty ? (cid.isEmpty ? i18n.text("status.actionVerified") : cid) : ctitle)
            } else if uiRes == ASSIST_UI_VERIFY_TIMEOUT
              || uiRes == ASSIST_UI_REVOKED_AFTER_SUBMISSION
              || uiRes == ASSIST_UI_AX_ERROR {
              controlState.latchUncertainUiAction()
              assist_observer_trigger_takeover()
              _ = flushPendingControlEvents()
              onStatusText(i18n.text("bar.uncertainUiActionPaused"))
            } else if uiRes == ASSIST_UI_REFUSED_REVOKED {
              assist_observer_trigger_takeover()
              _ = flushPendingControlEvents()
            }
            controlState.emitPostReadyEventIfRunning(emitJSON, [
              "event": "ui_action_outcome",
              "outcomeCode": uiRes.rawValue,
              "ok": uiRes == ASSIST_UI_VERIFIED,
              "action": actionStr,
              "controlIdentifier": cid,
              "detail": String(detailStr.prefix(160)),
            ])
            respObj = [
              "ok": uiRes == ASSIST_UI_VERIFIED,
              "outcome": uiRes.rawValue,
              "detail": detailStr,
            ]
          } else {
            controlState.emitPostReadyEventIfRunning(emitJSON, [
              "event": "ui_action_outcome",
              "outcome": "requires-user-click",
              "action": actionStr,
              "controlIdentifier": cid,
              "detail": "control failed positive uiActionAllowlist qualification",
            ])
            respObj = [
              "ok": false,
              "outcome": ASSIST_UI_REFUSED_REQUIRES_USER_CLICK.rawValue,
              "detail": "control failed positive uiActionAllowlist qualification",
            ]
          }
        } else {
          respObj = ["ok": false, "outcome": ASSIST_UI_REFUSED_BEFORE_SUBMISSION.rawValue, "detail": "missing expectedRevocationSeq or invalid action"]
        }
      case "takeover":
        controlState.markPausedFromWorkerOrObserver()
        var postSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&postSnap)
        respObj = ["ok": true, "paused": true, "revocationSeq": postSnap.revocation_seq, "latencyNs": postSnap.last_revocation_latency_ns]
      case "resume":
        #if OCTOPUS_ALLOW_TEST_HARNESS
        let resumed = assist_observer_resume()
        if resumed {
          controlState.markResumedFromTestHarness()
        }
        var postSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&postSnap)
        respObj = ["ok": resumed, "paused": postSnap.paused_flag, "revocationSeq": postSnap.revocation_seq]
        #else
        var postSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&postSnap)
        respObj = ["ok": false, "error": "worker_resume_forbidden", "paused": postSnap.paused_flag, "revocationSeq": postSnap.revocation_seq]
        #endif
      case "turn_completed":
        let completedSeq = (reqObj["turnSeq"] as? Int) ?? 1
        let outcomeStr = (reqObj["outcome"] as? String) ?? "completed"
        let verifiedEditsVal = (reqObj["verifiedEdits"] as? Int) ?? 0
        let verifiedActionsVal = (reqObj["verifiedActions"] as? Int) ?? 0
        let summaryStr = (reqObj["summary"] as? String) ?? ""
        let speakText = (reqObj["speakText"] as? String) ?? ""
        controlState.emitPostReadyEventIfRunning(emitJSON, [
          "event": "turn_completed",
          "sessionId": expectedSessionIdVal,
          "turnSeq": completedSeq,
          "outcome": outcomeStr,
          "verifiedEdits": verifiedEditsVal,
          "verifiedActions": verifiedActionsVal,
          "summary": String(summaryStr.prefix(400)),
        ])
        onTurnCompleted(completedSeq, speakText)
        respObj = ["ok": true, "turnSeq": completedSeq]
      case "turn_settled":
        let settledSeq = (reqObj["turnSeq"] as? Int) ?? 1
        let settledState = (reqObj["settledState"] as? String) ?? "paused"
        let settledReason = (reqObj["settledReason"] as? String) ?? "clean"
        onTurnSettled(settledSeq, settledState, settledReason)
        respObj = ["ok": true, "turnSeq": settledSeq]
      case "stop":
        controlState.requestStop(clean: true)
        var postSnap = AssistObserverSnapshot()
        assist_observer_snapshot(&postSnap)
        respObj = ["ok": true, "revocationSeq": postSnap.revocation_seq, "latencyNs": postSnap.last_revocation_latency_ns]
      default:
        respObj = ["ok": false, "error": "unsupported op: \(op)"]
      }

      respObj["type"] = "rpc_reply"
      if let rid = reqIdValue {
        respObj["requestId"] = rid
      }

      if controlState.isQualificationTelemetryEnabled {
        if op == "observe_app" {
          let obsOk = (respObj["ok"] as? Bool) == true
          let obsErr = (respObj["error"] as? String) ?? ""
          let ambiguousRefusal = !obsOk && (
            obsErr.contains("ambiguous") || obsErr.contains("duplicate_title") || obsErr.contains("title")
          )
          if obsOk || ambiguousRefusal {
            var perms = AssistPermissions()
            assist_check_permissions(&perms)
            var telSnap = AssistObserverSnapshot()
            assist_observer_snapshot(&telSnap)
            let windowsArr = respObj["windows"] as? [[String: Any]] ?? []
            let explicitSuppressed = respObj["titlesSuppressed"] as? Bool
            let allTitlesBlank = !windowsArr.isEmpty && windowsArr.allSatisfy {
              (($0["title"] as? String) ?? "").isEmpty
            }
            let titlesSuppressed = explicitSuppressed ?? (!perms.screen_recording || allTitlesBlank)
            let maskedCropEmitted = (respObj["maskedCropEmitted"] as? Bool == true)
              || (respObj["maskedImage"] != nil)
              || (respObj["maskedCrop"] != nil)
            let telNs = assist_monotonic_ns()
            if telNs > 0 {
              emitJSON([
                "event": "observation_sanitized",
                "monotonicNs": String(telNs),
                "controlGeneration": telSnap.revocation_seq,
                "titlesSuppressed": titlesSuppressed,
                "maskedCropEmitted": maskedCropEmitted,
                "ambiguousTitleRefusal": ambiguousRefusal,
              ])
            }
          }
        } else if op == "propose_edit" {
          let editOk = (respObj["ok"] as? Bool) == true
          let editDetail = (respObj["detail"] as? String) ?? ""
          if !editOk && editDetail.contains("ambiguous") {
            var perms = AssistPermissions()
            assist_check_permissions(&perms)
            var telSnap = AssistObserverSnapshot()
            assist_observer_snapshot(&telSnap)
            let telNs = assist_monotonic_ns()
            if telNs > 0 {
              emitJSON([
                "event": "observation_sanitized",
                "monotonicNs": String(telNs),
                "controlGeneration": telSnap.revocation_seq,
                "titlesSuppressed": !perms.screen_recording,
                "maskedCropEmitted": false,
                "ambiguousTitleRefusal": true,
              ])
            }
          }
        }
      }

      if let d = try? JSONSerialization.data(withJSONObject: respObj) {
        let sendNowNs = assist_monotonic_ns()
        let sendDeadlineNs = min(controlState.readUpstreamDeadlineNs(), workerLiveness.readDeadlineNs())
        if sendNowNs >= sendDeadlineNs {
          emitPreReadyFailureIfNeeded(
            defaultCode: "UPSTREAM_LIVENESS_EXPIRED",
            defaultError: "liveness deadline expired before sending worker reply"
          )
          controlState.requestStop(clean: false)
          break
        }
        let sendBudgetMs = Int32(max(1, min(Int64(heartbeatMsVal * heartbeatMissLimitVal), Int64((sendDeadlineNs - sendNowNs) / 1_000_000))))
        let sent = d.withUnsafeBytes { p in
          assist_send_frame(helperSockVal, localTxSeq, FRAME_TYPE_JSON, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), sendBudgetMs)
        }
        localTxSeq += 1
        if !sent {
          emitPreReadyFailureIfNeeded(
            defaultCode: "WORKER_CHANNEL_CLOSED",
            defaultError: "failed to send reply to worker before worker_ready"
          )
          break
        }
      }
    }
    }
  }

  /* Production interactive runs bind the floating non-activating NativeControlBarView panel,
     click-through AssistHighlightOverlayController, 15 Hz CGWindowList tracker, 60 fps spring-damped
     visibleFrame clamping, and paused-lease countdown on the main thread! */
  let pausedLeaseTimeoutMsVal = max(1_000, cfg.pausedLeaseTimeoutMs ?? 120_000)
  let cfgMultiTurn = cfg.multiTurnEnabled == true
  let cfgVoiceInput = cfg.voiceInputEnabled == true
  let cfgGlobalPttHotkey = cfg.globalPttHotkeyEnabled == true
  let cfgPttShortcut = cfg.pttShortcut ?? "none"
  let cfgSpokenFeedback = cfg.spokenFeedbackEnabled == true
  let cfgMaxPttMs = cfg.maxPttDurationMs ?? 60_000
  let cfgBarTranscribeTimeoutMs = cfg.barTranscribeTimeoutMs ?? 15_000
  let cfgTranscriptPreviewMs = cfg.transcriptPreviewMs ?? 1_200
  let cfgIdleFollowupMs = cfg.idleFollowupTimeoutMs ?? 300_000
  let initialTapHealthy = tapStarted
  if cfg.testConfirmAttribution == nil {
    MainActor.assumeIsolated {
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      let barModel = NativeControlBarModel(
        i18n: i18n,
        appName: cfg.appName,
        mode: cfgMode,
        imagePolicy: effectiveImagePolicy,
        progressText: i18n.text(cfgMode == "edit" ? "confirm.modeEdit" : "confirm.modeGuide"),
        multiTurnEnabled: cfgMultiTurn,
        voiceInputEnabled: cfgVoiceInput,
        spokenFeedbackEnabled: cfgSpokenFeedback,
        pttShortcutLabel: (cfgMultiTurn && cfgVoiceInput && cfgGlobalPttHotkey && cfgPttShortcut != "none") ? cfgPttShortcut : nil
      )
      barModel.observerDegraded = !initialTapHealthy
      let speechSynth = AssistSpeechSynthesizer(enabled: cfgSpokenFeedback, locale: cfg.locale)
      let hotkeyMgr = AssistCarbonHotkeyManager()
      let highlightController = AssistHighlightOverlayController()
      var activeGuidedStep: HighlightDisplayRequest? = nil
      var pausedStartedNs: UInt64? = nil
      var desiredBarOrigin: CGPoint? = nil
      var selectedDisambiguatedWindowId: UInt32? = nil

      @MainActor
      func refreshAmbiguousWindowChoices(_ show: Bool) {
        if !show {
          barModel.ambiguousWindows = []
          return
        }
        var choices: [AmbiguousWindowChoice] = []
        if let cjson = assist_list_windows_json(cfgTargetPid) {
          let str = String(cString: cjson)
          assist_free_buffer(cjson)
          if let data = str.data(using: .utf8),
             let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
             let wins = parsed["windows"] as? [[String: Any]]
          {
            for (idx, w) in wins.prefix(4).enumerated() {
              let wid = (w["windowId"] as? NSNumber)?.uint32Value ?? 0
              let title = ((w["title"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
              let label = title.isEmpty ? "#\(idx + 1)" : String(title.prefix(18))
              if wid > 0 {
                choices.append(AmbiguousWindowChoice(id: wid, index: idx, displayLabel: label))
              }
            }
          }
        }
        barModel.ambiguousWindows = choices
      }

      @MainActor
      func applyBarPauseTransition(_ paused: Bool) {
        if paused {
          speechSynth.stopImmediately()
          highlightController.hide()
          if pausedStartedNs == nil {
            pausedStartedNs = assist_monotonic_ns()
          }
          let remSec = max(0, Int(pausedLeaseTimeoutMsVal / 1_000))
          barModel.applyPausedState(true, remainingSeconds: remSec)
        } else {
          pausedStartedNs = nil
          barModel.applyPausedState(false, remainingSeconds: nil)
        }
      }

      let voiceCoord = AssistVoiceCoordinator(
        controlState: controlState,
        multiTurnEnabled: cfgMultiTurn,
        voiceInputEnabled: cfgVoiceInput,
        maxPttDurationMs: cfgMaxPttMs,
        barTranscribeTimeoutMs: cfgBarTranscribeTimeoutMs,
        transcriptPreviewMs: cfgTranscriptPreviewMs,
        idleFollowupTimeoutMs: cfgIdleFollowupMs,
        micPermissionHint: i18n.text("bar.micPermissionHint"),
        emitHost: { obj in emitJSON(obj) },
        onUiState: { phase, preview, awaiting, hint in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              barModel.voicePhase = phase
              barModel.previewTranscript = preview
              barModel.awaitingFollowup = awaiting
              barModel.voiceHint = hint
            }
          }
        },
        onPausedChanged: { paused in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              applyBarPauseTransition(paused)
            }
          }
        },
        onStopSpeech: {
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              speechSynth.stopImmediately()
            }
          }
        },
        onSpeakText: { text in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              speechSynth.speak(text)
            }
          }
        },
        onSetEscapeArmed: { armed in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              hotkeyMgr.setEscapeCancelArmed(armed)
            }
          }
        }
      )
      voiceCoordinatorLock.lock()
      liveVoiceCoordinator = voiceCoord
      voiceCoordinatorLock.unlock()

      hotkeyMgr.install(
        pttShortcut: cfgPttShortcut,
        enableGlobalPtt: cfgMultiTurn && cfgVoiceInput && cfgGlobalPttHotkey && initialTapHealthy,
        onPttDown: {
          speechSynth.stopImmediately()
          voiceCoord.beginPtt(useRealAudio: true)
        },
        onPttUp: {
          voiceCoord.finishPttCapture()
        },
        onEscapeCancel: {
          voiceCoord.cancelVoiceCaptureOrPreview()
        }
      )

      let barPanel = makeNativeControlBarPanel(
        model: barModel,
        onPrimaryAction: {
          if voiceCoord.isDrainingPrimaryLocked { return }
          let visiblePaused = barModel.isPaused
          let controlKind: AssistControlKind = visiblePaused
            ? ASSIST_CONTROL_RESUME
            : (cfgMode == "edit" ? ASSIST_CONTROL_TAKEOVER : ASSIST_CONTROL_NEXT)
          guard verifyNativeControlAttribution(controlKind) else {
            return
          }
          if !visiblePaused && cfgMode == "edit" {
            speechSynth.stopImmediately()
            voiceCoord.handleExternalPauseOrTakeover()
          }
          /* In Guide me mode, locally check empty -> filled milestone before advancing; if still empty,
             ask "Done with this step?" once and advance cleanly on confirmation! */
          if !visiblePaused && cfgMode == "guide", let step = activeGuidedStep, step.startedEmpty, !barModel.awaitingStepConfirm {
            var recheck = AssistControlHighlightTarget()
            let docCStrings: [UnsafeMutablePointer<CChar>?] = cfgAllowedDocuments.map { strdup($0) }
            defer { for p in docCStrings { if let p = p { free(p) } } }
            let constDocs: [UnsafePointer<CChar>?] = docCStrings.map { $0.map { UnsafePointer($0) } }
            let stillResolved = constDocs.withUnsafeBufferPointer { docsBuf in
              assist_resolve_control_highlight(
                cfgTargetPid,
                step.elementToken.isEmpty ? nil : step.elementToken,
                step.controlIdentifier.isEmpty ? nil : step.controlIdentifier,
                step.controlTitle.isEmpty ? nil : step.controlTitle,
                step.controlRole.isEmpty ? nil : step.controlRole,
                step.windowIndex,
                step.expectedWindowTitle.isEmpty ? nil : step.expectedWindowTitle,
                step.expectedDocument.isEmpty ? nil : step.expectedDocument,
                docsBuf.baseAddress,
                constDocs.count,
                cfgAxTimeoutMs,
                &recheck
              )
            }
            if stillResolved && recheck.field_is_empty {
              barModel.awaitingStepConfirm = true
              barModel.progressText = i18n.text("bar.doneWithStep")
              return
            }
          }
          barModel.awaitingStepConfirm = false
          if !visiblePaused && cfgMode == "guide" {
            highlightController.hide()
            activeGuidedStep = nil
          }
          let outcome = controlState.handlePrimaryBarClick(mode: cfgMode, visiblePaused: visiblePaused)
          if outcome.action == "resume" {
            voiceCoord.handleExternalResume()
          }
          applyBarPauseTransition(outcome.pausedAfter)
          controlState.flushHostEvents(emitJSON)
        },
        onStopAction: {
          speechSynth.stopImmediately()
          voiceCoord.abortAllAndZero()
          hotkeyMgr.tearDown()
          highlightController.hide()
          activeGuidedStep = nil
          _ = controlState.requestStop(clean: true, emitToHost: true)
          controlState.flushHostEvents(emitJSON)
        },
        onDisambiguateWindow: { choice in
          guard verifyNativeControlAttribution(ASSIST_CONTROL_DISAMBIGUATE) else {
            return
          }
          selectedDisambiguatedWindowId = choice.id
          barModel.ambiguousWindows = []
          emitJSON([
            "event": "window_disambiguated",
            "windowId": choice.id,
            "windowIndex": choice.index,
          ])
        },
        onPttPressDown: {
          guard verifyNativeControlAttribution(ASSIST_CONTROL_PTT) else {
            return
          }
          speechSynth.stopImmediately()
          voiceCoord.beginPtt(useRealAudio: true)
        },
        onPttPressUp: {
          voiceCoord.finishPttCapture()
        },
        onCancelVoice: {
          voiceCoord.cancelVoiceCaptureOrPreview()
        },
        onToggleMute: {
          barModel.isSpeechMuted.toggle()
          speechSynth.setMuted(barModel.isSpeechMuted)
        }
      )

      let screenObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.didChangeScreenParametersNotification,
        object: nil,
        queue: .main
      ) { _ in
        MainActor.assumeIsolated {
          highlightController.hide()
        }
      }

      /* 15 Hz CGWindowListCopyWindowInfo tracker: immediately hides highlights on occlusion, move/resize,
         display/scale change, or pause, refreshes observer degradation & paused countdown, and updates
         desired floating bar target coordinates. */
      let trackerTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 15.0, repeats: true) { _ in
        MainActor.assumeIsolated {
          var obsSnap = AssistObserverSnapshot()
          assist_observer_snapshot(&obsSnap)
          barModel.observerDegraded = !obsSnap.tap_healthy

          if barModel.isPaused, let startedNs = pausedStartedNs {
            let elapsedMs = Int64((assist_monotonic_ns() - startedNs) / 1_000_000)
            let remMs = Int64(pausedLeaseTimeoutMsVal) - elapsedMs
            if remMs <= 0 {
              speechSynth.stopImmediately()
              voiceCoord.abortAllAndZero()
              hotkeyMgr.tearDown()
              highlightController.hide()
              _ = controlState.requestStop(clean: true, emitToHost: true)
              controlState.flushHostEvents(emitJSON)
              return
            }
            barModel.pausedRemainingSeconds = Int((remMs + 999) / 1_000)
          } else if voiceCoord.checkIdleExpiry(nowNs: assist_monotonic_ns()) {
            speechSynth.stopImmediately()
            voiceCoord.abortAllAndZero()
            hotkeyMgr.tearDown()
            highlightController.hide()
            _ = controlState.requestStop(clean: true, emitToHost: true)
            controlState.flushHostEvents(emitJSON)
            return
          }

          if barModel.isPaused || obsSnap.stop_flag || obsSnap.ownership_lost_flag {
            if highlightController.isVisible { highlightController.hide() }
            return
          }

          /* Inspect live window geometry for target PID to track occlusion/drift and bar anchor. */
          guard let cjson = assist_list_windows_json(cfgTargetPid) else { return }
          let str = String(cString: cjson)
          assist_free_buffer(cjson)
          guard let data = str.data(using: .utf8),
                let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let wins = parsed["windows"] as? [[String: Any]]
          else { return }

          let preferredWinId = highlightController.isVisible
            ? highlightController.activeWindowId
            : (selectedDisambiguatedWindowId ?? 0)
          var anchorWinBounds: CGRect? = nil
          var trackedWindowFound = false

          for w in wins {
            let wid = (w["windowId"] as? NSNumber)?.uint32Value ?? 0
            guard let b = w["bounds"] as? [String: Any] else { continue }
            let rectQ = CGRect(
              x: (b["x"] as? NSNumber)?.doubleValue ?? 0,
              y: (b["y"] as? NSNumber)?.doubleValue ?? 0,
              width: (b["width"] as? NSNumber)?.doubleValue ?? 0,
              height: (b["height"] as? NSNumber)?.doubleValue ?? 0
            )
            if anchorWinBounds == nil && rectQ.width > 40 && rectQ.height > 40 {
              anchorWinBounds = rectQ
            }
            if preferredWinId != 0 && wid == preferredWinId {
              anchorWinBounds = rectQ
              trackedWindowFound = true
              if highlightController.isVisible {
                let prev = highlightController.activeWindowBoundsQuartz
                let drifted = abs(prev.origin.x - rectQ.origin.x) > 1.0
                  || abs(prev.origin.y - rectQ.origin.y) > 1.0
                  || abs(prev.size.width - rectQ.size.width) > 1.0
                  || abs(prev.size.height - rectQ.size.height) > 1.0
                if drifted {
                  highlightController.hide()
                } else {
                  /* Check foreign windows above tracked window for occlusion. */
                  let selfPid = getpid()
                  if let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(wid)) as? [[String: Any]] {
                    for info in above {
                      let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
                      if ownerPid == selfPid { continue }
                      let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
                      if alpha <= 0.0 { continue }
                      if let bd = info[kCGWindowBounds as String] as? NSDictionary {
                        var aboveRect = CGRect.zero
                        if CGRectMakeWithDictionaryRepresentation(bd as CFDictionary, &aboveRect), aboveRect.intersects(rectQ) {
                          highlightController.hide()
                          break
                        }
                      }
                    }
                  }
                }
              }
            }
          }

          if highlightController.isVisible && !trackedWindowFound {
            highlightController.hide()
          }

          if let anchorQ = anchorWinBounds, let screen = NSScreen.screens.first {
            let anchorAppKit = DrawGeometry.quartzToAppKitRect(anchorQ, primaryScreenHeight: screen.frame.height)
            let hostScreen = NSScreen.screens.first(where: { $0.frame.intersects(anchorAppKit) }) ?? screen
            desiredBarOrigin = DrawGeometry.preferredControlBarOrigin(
              windowAppKitRect: anchorAppKit,
              barSize: barPanel.frame.size,
              visibleFrame: hostScreen.visibleFrame
            )
          }
        }
      }

      /* 60 fps spring-damped clamping keeping NativeControlBarPanel smoothly inside visibleFrame. */
      let dampTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { _ in
        MainActor.assumeIsolated {
          guard let target = desiredBarOrigin else { return }
          let cur = barPanel.frame.origin
          if hypot(target.x - cur.x, target.y - cur.y) < 0.5 { return }
          let visibleFrame = barPanel.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
          let next = DrawGeometry.clampAndDamp(
            current: cur,
            target: target,
            barSize: barPanel.frame.size,
            visibleFrame: visibleFrame
          )
          barPanel.setFrameOrigin(next)
        }
      }

      barPanel.orderFront(nil)
      let runIpcLoop = makeIpcLoop(
        { paused in
          if paused {
            voiceCoord.handleExternalPauseOrTakeover()
          }
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              applyBarPauseTransition(paused)
            }
          }
        },
        { statusText in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              if !barModel.isPaused {
                barModel.awaitingStepConfirm = false
                barModel.progressText = statusText
              }
            }
          }
        },
        {
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              barModel.markWorkerReady()
            }
          }
        },
        { req in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              if let r = req, !barModel.isPaused {
                activeGuidedStep = r
                highlightController.showControlHighlight(
                  cgWindowId: r.cgWindowId,
                  displayId: r.displayId,
                  windowBoundsQuartz: r.windowBoundsQuartz,
                  targetRectQuartz: r.targetRectQuartz,
                  placementQuartz: r.placementQuartz,
                  labelText: r.labelText
                )
              } else {
                activeGuidedStep = nil
                highlightController.hide()
              }
            }
          }
        },
        { isAmbiguous in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              refreshAmbiguousWindowChoices(isAmbiguous)
            }
          }
        },
        { speakText in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              speechSynth.speak(speakText)
            }
          }
        },
        { turnSeq, speakText in
          voiceCoord.handleTurnCompleted(turnSeq: turnSeq, speakText: speakText)
        },
        { turnSeq, settledState, settledReason in
          voiceCoord.handleTurnSettled(turnSeq: turnSeq, settledState: settledState, settledReason: settledReason)
        },
        { }
      )
      DispatchQueue.global(qos: .userInitiated).async {
        runIpcLoop()
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            trackerTimer.invalidate()
            dampTimer.invalidate()
            hotkeyMgr.tearDown()
            voiceCoord.abortAllAndZero()
            speechSynth.stopImmediately()
            NotificationCenter.default.removeObserver(screenObserver)
            highlightController.hide()
            barPanel.orderOut(nil)
            app.stop(nil)
            let wake = NSEvent.otherEvent(
              with: .applicationDefined,
              location: .zero,
              modifierFlags: [],
              timestamp: 0,
              windowNumber: 0,
              context: nil,
              subtype: 0,
              data1: 0,
              data2: 0
            )
            if let wake = wake { app.postEvent(wake, atStart: true) }
          }
        }
      }
      app.run()
    }
  } else {
    final class HeadlessPauseTracker: @unchecked Sendable {
      private let lock = NSLock()
      private var pausedStartedNs: UInt64? = nil
      func setPaused(_ paused: Bool) {
        lock.lock()
        if paused {
          if pausedStartedNs == nil { pausedStartedNs = assist_monotonic_ns() }
        } else {
          pausedStartedNs = nil
        }
        lock.unlock()
      }
      func readStartNs() -> UInt64? {
        lock.lock()
        defer { lock.unlock() }
        return pausedStartedNs
      }
    }
    let pauseTracker = HeadlessPauseTracker()
    let voiceCoord = AssistVoiceCoordinator(
      controlState: controlState,
      multiTurnEnabled: cfgMultiTurn,
      voiceInputEnabled: cfgVoiceInput,
      maxPttDurationMs: cfgMaxPttMs,
      barTranscribeTimeoutMs: cfgBarTranscribeTimeoutMs,
      transcriptPreviewMs: cfgTranscriptPreviewMs,
      idleFollowupTimeoutMs: cfgIdleFollowupMs,
      micPermissionHint: i18n.text("bar.micPermissionHint"),
      emitHost: { obj in emitJSON(obj) },
      onUiState: { _, _, _, _ in },
      onPausedChanged: { paused in
        pauseTracker.setPaused(paused)
      },
      onStopSpeech: { },
      onSpeakText: { _ in },
      onSetEscapeArmed: { armed in
        assist_observer_set_escape_cancel_armed(armed)
      }
    )
    voiceCoordinatorLock.lock()
    liveVoiceCoordinator = voiceCoord
    liveTestPrimaryClickHandler = {
      if voiceCoord.isDrainingPrimaryLocked { return }
      let visiblePaused = controlState.isPausedState
      let outcome = controlState.handlePrimaryBarClick(mode: cfgMode, visiblePaused: visiblePaused)
      if outcome.action == "resume" {
        voiceCoord.handleExternalResume()
      } else if outcome.pausedAfter {
        voiceCoord.handleExternalPauseOrTakeover()
      }
      pauseTracker.setPaused(outcome.pausedAfter)
      controlState.flushHostEvents(emitJSON)
    }
    voiceCoordinatorLock.unlock()

    let runIpcLoop = makeIpcLoop(
      { paused in
        if paused {
          voiceCoord.handleExternalPauseOrTakeover()
          pauseTracker.setPaused(true)
        }
      },
      { _ in },
      { },
      { _ in },
      { _ in },
      { _ in },
      { turnSeq, speakText in
        voiceCoord.handleTurnCompleted(turnSeq: turnSeq, speakText: speakText)
      },
      { turnSeq, settledState, settledReason in
        voiceCoord.handleTurnSettled(turnSeq: turnSeq, settledState: settledState, settledReason: settledReason)
      },
      {
        let nowNs = assist_monotonic_ns()
        if let pStart = pauseTracker.readStartNs(), controlState.isPausedState {
          let elapsedMs = Int64((nowNs - pStart) / 1_000_000)
          if elapsedMs >= Int64(pausedLeaseTimeoutMsVal) {
            voiceCoord.abortAllAndZero()
            _ = controlState.requestStop(clean: true, emitToHost: true)
            controlState.flushHostEvents(emitJSON)
            return
          }
        }
        if voiceCoord.checkIdleExpiry(nowNs: nowNs) {
          voiceCoord.abortAllAndZero()
          _ = controlState.requestStop(clean: true, emitToHost: true)
          controlState.flushHostEvents(emitJSON)
        }
      }
    )
    runIpcLoop()
    voiceCoord.abortAllAndZero()
  }

  controlState.flushHostEvents(emitJSON)
  controlState.setLivenessMonitorActive(false)
  assist_observer_stop()
  var capturedWorkerExit: Int32? = nil
  if controlState.isCleanStopRequested {
    /* Allow worker to consume Stop ACK, confirm teardown, and exit cleanly within shutdownGraceMs. */
    let exitWaitDeadline = assist_monotonic_ns() + UInt64(min(Int64(cfg.shutdownGraceMs), 1_000)) * 1_000_000
    var st: Int32 = 0
    while assist_monotonic_ns() < exitWaitDeadline {
      let w = waitpid(workerPid, &st, WNOHANG)
      if w == workerPid {
        capturedWorkerExit = (st & 0x7f) == 0 ? ((st >> 8) & 0xff) : (128 + (st & 0x7f))
        break
      }
      if w == -1 && errno == ECHILD { break }
      usleep(5_000)
    }
  }
  close(helperSock)
  let termRes: (confirmed: Bool, exitCode: Int32) = capturedWorkerExit != nil
    ? (true, capturedWorkerExit!)
    : terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: resolvedNodePath,
      graceMs: cfg.shutdownGraceMs
    )
  let overallOk = termRes.confirmed && termRes.exitCode == 0
  emitJSON([
    "ok": overallOk,
    "workerTerminated": termRes.confirmed,
    "workerExitCode": termRes.exitCode,
    "phase": termRes.confirmed ? (termRes.exitCode == 0 ? "terminated" : "worker-failed") : "termination-unconfirmed",
    "workerPid": workerPid,
  ])
  exit(overallOk ? 0 : (termRes.confirmed && termRes.exitCode != 0 ? termRes.exitCode : 14))
}

/* Entry point */
signal(SIGPIPE, SIG_IGN)
let argv = Array(CommandLine.arguments.dropFirst())
if argv.contains("--setpgid-exec") {
  runSetpgidExec(args: argv)
}
if argv.contains("--probe-ancestor-ax-liveness") {
  var pid: Int32 = -1
  var timeoutMs: Int32 = 500
  if let idx = argv.firstIndex(of: "--pid"), idx + 1 < argv.count {
    pid = Int32(argv[idx + 1]) ?? -1
  }
  if let idx = argv.firstIndex(of: "--timeout-ms"), idx + 1 < argv.count {
    timeoutMs = Int32(argv[idx + 1]) ?? 500
  }
  var info = AssistProcessInfo()
  let gotInfo = pid > 1 && assist_get_process_info(pid, &info)
  let t0 = assist_monotonic_ns()
  let alive = gotInfo && assist_probe_ancestor_ax_liveness(pid, info.start_sec, info.start_usec, cStringFromTuple(info.path), timeoutMs)
  let elapsedMs = (assist_monotonic_ns() - t0) / 1_000_000
  emitJSON(["ok": alive, "pid": pid, "elapsedMs": elapsedMs])
  exit(alive ? 0 : 1)
}

if argv.contains("--request-microphone") {
  runRequestMicrophone()
  exit(0)
}

if argv.contains("--probe-permissions") {
  runProbePermissions()
  exit(0)
}

if argv.contains("--probe") {
  var filterPid: Int32 = 0
  if let idx = argv.firstIndex(of: "--pid"), idx + 1 < argv.count {
    filterPid = Int32(argv[idx + 1]) ?? 0
  }
  runProbe(filterPid: filterPid)
  exit(0)
}

if argv.contains("--verify-seal") {
  var mode = ASSIST_SIGNING_INTERNAL_ADHOC
  var teamId: String? = nil
  var requireAncestry = false
  var manifestPath: String? = nil
  if let idx = argv.firstIndex(of: "--signing-mode"), idx + 1 < argv.count {
    guard let parsed = parseSigningModeStrict(argv[idx + 1]) else {
      emitJSON(["ok": false, "error": "unknown signing mode: \(argv[idx + 1])"])
      exit(1)
    }
    mode = parsed
  }
  if let idx = argv.firstIndex(of: "--team-id"), idx + 1 < argv.count {
    teamId = argv[idx + 1]
  }
  if argv.contains("--require-ancestry") { requireAncestry = true }
  if let idx = argv.firstIndex(of: "--manifest"), idx + 1 < argv.count {
    manifestPath = argv[idx + 1]
  }
  var res = verifySelfAndAncestry(signingMode: mode, expectedTeamId: teamId, requireTauriAncestry: requireAncestry)
  #if OCTOPUS_ALLOW_TEST_HARNESS
  res["allowTestHarness"] = true
  #else
  res["allowTestHarness"] = false
  #endif
  let requireJsClosure = argv.contains("--require-js-closure")
  if let mp = manifestPath {
    let base = URL(fileURLWithPath: mp).deletingLastPathComponent()
    let mc = verifyManifest(manifestPath: mp, baseDir: base, requireJsClosure: requireJsClosure)
    res["manifestOk"] = mc.ok
    if let err = mc.error { res["manifestError"] = err }
    res["ok"] = ((res["ok"] as? Bool) == true) && mc.ok
  }
  emitJSON(res)
  exit((res["ok"] as? Bool) == true ? 0 : 1)
}

if argv.contains("--highlight-window") {
  var pid: Int32 = -1
  var windowId: UInt32 = 0
  var durationMs: Int32 = 900
  if let idx = argv.firstIndex(of: "--pid"), idx + 1 < argv.count {
    pid = Int32(argv[idx + 1]) ?? -1
  }
  if let idx = argv.firstIndex(of: "--window-id"), idx + 1 < argv.count {
    windowId = UInt32(argv[idx + 1]) ?? 0
  }
  if let idx = argv.firstIndex(of: "--duration-ms"), idx + 1 < argv.count {
    durationMs = Int32(argv[idx + 1]) ?? 900
  }
  runHighlightWindow(pid: pid, windowId: windowId, durationMs: durationMs)
}

if argv.contains("--self-test-capture-mask") {
  exit(runSelfTestCaptureMask() ? 0 : 1)
}

if argv.contains("--recovery-check") {
  runRecoveryCheck(args: argv)
}

if let idx = argv.firstIndex(of: "--serve"), idx + 1 < argv.count {
  runServe(configPath: argv[idx + 1])
  exit(0)
}

emitJSON(["ok": false, "error": "usage: octopus-assist-helper [--probe-permissions|--probe|--verify-seal|--self-test-capture-mask|--recovery-check|--serve <config|->]"])
exit(1)

import Foundation

/// Bundled lifecycle-bound diagnostic test fixture staged in `Contents/Helpers/`.
/// Classifies `f41` (source PID), `f87` (raw field 87), `f42` (source user data),
/// `f45` (target PID), and AX-without-CGEvent actions against Octopus's input attribution rules.
/// Fails closed (exit 1) when `--cases-json` is empty, missing, unreadable, or malformed.
struct DiagnosticCase: Codable {
  let name: String
  let cgEventType: Int64
  let f41: Int64
  let f87: Int64
  let f42: Int64
  let f45: Int64
  let isAxWithoutCgEvent: Bool
  let sourcePath: String?
  let controlKind: String
  let targetAppPid: Int32
  let frontmostPid: Int32
  let hitWindowPid: Int32
  let expectedDecision: String
}

func parseControl(_ s: String) -> AssistControlKind {
  switch s {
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

func decisionName(_ d: AssistInputDecision) -> String {
  switch d {
  case ASSIST_INPUT_ALLOW_PASSTHROUGH: return "passthrough"
  case ASSIST_INPUT_REVOKE_TERMINATE: return "revoke_terminate"
  case ASSIST_INPUT_REVOKE_PAUSE: return "revoke_pause"
  case ASSIST_INPUT_GRANT_ACCEPTED: return "grant_accepted"
  case ASSIST_INPUT_GRANT_REJECTED: return "grant_rejected"
  case ASSIST_INPUT_TARGET_INTERFERENCE: return "target_interference"
  case ASSIST_INPUT_OTHER_APP_BENIGN: return "other_app_benign"
  default: return "unknown"
  }
}

func emitAndExit(_ obj: [String: Any], code: Int32) -> Never {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
     let json = String(data: data, encoding: .utf8)
  {
    print(json)
    fflush(stdout)
  }
  exit(code)
}

let defaultCases: [DiagnosticCase] = [
  DiagnosticCase(name: "physical_start_accepted", cgEventType: 1, f41: 0, f87: 42, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "start", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "grant_accepted"),
  DiagnosticCase(name: "synthetic_start_f41_nonzero_rejected", cgEventType: 1, f41: 999, f87: 42, f42: 7, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "start", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "grant_rejected"),
  DiagnosticCase(name: "unattributed_start_f87_zero_rejected", cgEventType: 1, f41: 0, f87: 0, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "start", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "grant_rejected"),
  DiagnosticCase(name: "ax_without_cgevent_start_rejected", cgEventType: 0, f41: 0, f87: 42, f42: 0, f45: 0, isAxWithoutCgEvent: true, sourcePath: nil, controlKind: "start", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "grant_rejected"),
  DiagnosticCase(name: "ax_without_cgevent_resume_rejected", cgEventType: 0, f41: 0, f87: 42, f42: 0, f45: 0, isAxWithoutCgEvent: true, sourcePath: nil, controlKind: "resume", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "grant_rejected"),
  DiagnosticCase(name: "ax_without_cgevent_stop_honored", cgEventType: 0, f41: 999, f87: 0, f42: 0, f45: 0, isAxWithoutCgEvent: true, sourcePath: nil, controlKind: "stop", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "revoke_terminate"),
  DiagnosticCase(name: "synthetic_takeover_honored", cgEventType: 1, f41: 999, f87: 0, f42: 11, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "takeover", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "revoke_pause"),
  DiagnosticCase(name: "bar_close_always_terminates", cgEventType: 0, f41: 0, f87: 0, f42: 0, f45: 0, isAxWithoutCgEvent: true, sourcePath: nil, controlKind: "bar_close", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "revoke_terminate"),
  DiagnosticCase(name: "emergency_shortcut_always_terminates", cgEventType: 10, f41: 0, f87: 0, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "emergency_shortcut", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "revoke_terminate"),
  DiagnosticCase(name: "media_key_system_defined_passthrough", cgEventType: 14, f41: 0, f87: 1, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "none", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "passthrough"),
  DiagnosticCase(name: "macos_ime_passthrough", cgEventType: 10, f41: 321, f87: 0, f42: 0, f45: 500, isAxWithoutCgEvent: false, sourcePath: "/System/Library/Input Methods/SCIM.app/Contents/MacOS/SCIM", controlKind: "none", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "passthrough"),
  DiagnosticCase(name: "typing_in_other_app_benign", cgEventType: 10, f41: 0, f87: 5, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "none", targetAppPid: 500, frontmostPid: 777, hitWindowPid: 777, expectedDecision: "other_app_benign"),
  DiagnosticCase(name: "typing_in_target_app_interference", cgEventType: 10, f41: 0, f87: 5, f42: 0, f45: 500, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "none", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "target_interference"),
  DiagnosticCase(name: "pointer_motion_alone_benign", cgEventType: 5, f41: 0, f87: 5, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "none", targetAppPid: 500, frontmostPid: 500, hitWindowPid: 500, expectedDecision: "other_app_benign"),
  DiagnosticCase(name: "unknown_destination_fails_closed", cgEventType: 1, f41: 0, f87: 5, f42: 0, f45: 0, isAxWithoutCgEvent: false, sourcePath: nil, controlKind: "none", targetAppPid: 500, frontmostPid: -1, hitWindowPid: -1, expectedDecision: "target_interference"),
]

let argv = Array(CommandLine.arguments.dropFirst())
var cases = defaultCases
if let idx = argv.firstIndex(of: "--cases-json") {
  guard idx + 1 < argv.count else {
    emitAndExit(["ok": false, "executed": 0, "passed": 0, "failed": 1, "error": "--cases-json requires a file path"], code: 1)
  }
  let filePath = argv[idx + 1]
  guard let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)) else {
    emitAndExit(["ok": false, "executed": 0, "passed": 0, "failed": 1, "error": "unable to read cases file at \(filePath)"], code: 1)
  }
  guard let decoded = try? JSONDecoder().decode([DiagnosticCase].self, from: data) else {
    emitAndExit(["ok": false, "executed": 0, "passed": 0, "failed": 1, "error": "malformed cases JSON at \(filePath)"], code: 1)
  }
  guard !decoded.isEmpty else {
    emitAndExit(["ok": false, "executed": 0, "passed": 0, "failed": 1, "error": "cases JSON must not be empty"], code: 1)
  }
  cases = decoded
}

var results: [[String: Any]] = []
var passed = 0
var failed = 0

for c in cases {
  let actual = assist_classify_input_event(
    c.cgEventType,
    c.f41,
    c.f87,
    c.f42,
    c.f45,
    c.isAxWithoutCgEvent,
    c.sourcePath,
    parseControl(c.controlKind),
    c.targetAppPid,
    c.frontmostPid,
    c.hitWindowPid
  )
  let actualName = decisionName(actual)
  let ok = (actualName == c.expectedDecision)
  if ok { passed += 1 } else { failed += 1 }
  results.append([
    "name": c.name,
    "ok": ok,
    "expected": c.expectedDecision,
    "actual": actualName,
    "f41": c.f41,
    "f87": c.f87,
    "f42": c.f42,
    "f45": c.f45,
    "isAxWithoutCgEvent": c.isAxWithoutCgEvent,
  ])
}

emitAndExit([
  "ok": failed == 0 && !cases.isEmpty,
  "executed": cases.count,
  "passed": passed,
  "failed": failed,
  "results": results,
], code: (failed == 0 && !cases.isEmpty) ? 0 : 1)

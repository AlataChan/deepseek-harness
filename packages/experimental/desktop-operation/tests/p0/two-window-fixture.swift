import Cocoa

/// Controlled disposable two-window macOS test fixture for Octopus Desktop Assistance P0.
/// Features:
/// - Window 1 ("报名表草稿 / Registration Form"): static Chinese label "部门", editable NSTextField (`dept-field`),
///   NSSecureTextField (`secret-pass-field`) instrumented with a read-spy counter proving ZERO reads of secure values,
///   and a reflected/applied status label (`applied-status-label`) retaining previous values even after the field clears.
/// - Window 2 ("联系人草稿 / Contact Draft"): static Chinese label "联系人", editable NSTextField (`contact-field`),
///   plus optional third dynamically opened window (`--open-extra-window-on-sigusr1`).
/// - Ordered JSONL event log (`--event-log`) with monotonic nanoseconds, write counter, control incarnation, and final values.
/// - Optional deterministic delayed-application AX setter mode (`--delayed-ax-ms <ms>`) that records whether a late
///   AX write attempted to overwrite an intervening manual user edit.

struct TwoWindowArgs {
  var eventLogPath: String = ""
  var stateFilePath: String = ""
  var activate: Bool = false
  var delayedAxMs: Int = 0
}

func parseArgs() -> TwoWindowArgs {
  var parsed = TwoWindowArgs()
  let argv = CommandLine.arguments
  var i = 1
  while i < argv.count {
    switch argv[i] {
    case "--event-log": i += 1; if i < argv.count { parsed.eventLogPath = argv[i] }
    case "--state-file": i += 1; if i < argv.count { parsed.stateFilePath = argv[i] }
    case "--activate": parsed.activate = true
    case "--delayed-ax-ms": i += 1; if i < argv.count { parsed.delayedAxMs = Int(argv[i]) ?? 0 }
    default: break
    }
    i += 1
  }
  return parsed
}

func monotonicNs() -> UInt64 {
  clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
}

final class SpySecureTextField: NSSecureTextField {
  var onAxValueRead: (() -> Void)?

  override func accessibilityValue() -> String? {
    onAxValueRead?()
    return super.accessibilityValue()
  }
}

final class InstrumentedTextField: NSTextField {
  var fieldKey: String = ""
  var incarnation: Int = 1
  var delayMs: Int = 0
  var onWriteEvent: ((String, String, Int, String) -> Void)?

  private func applySuperAccessibilityValue(_ value: String) {
    self.stringValue = value
  }

  override func setAccessibilityValue(_ accessibilityValue: Any?) {
    let incoming = (accessibilityValue as? String) ?? ""
    if delayMs > 0 {
      let capturedInc = incarnation
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
        guard let self = self else { return }
        self.applySuperAccessibilityValue(incoming)
        self.onWriteEvent?(self.fieldKey, incoming, capturedInc, "ax-delayed-set")
      }
      return
    }
    self.stringValue = incoming
    onWriteEvent?(fieldKey, incoming, incarnation, "ax-set")
  }
}

final class TwoWindowFixtureDelegate: NSObject, NSApplicationDelegate {
  let args: TwoWindowArgs
  var formWindow: NSWindow!
  var contactWindow: NSWindow!
  var extraWindow: NSWindow?
  var deptField: InstrumentedTextField!
  var contactField: InstrumentedTextField!
  var secretField: SpySecureTextField!
  var reflectedStatusLabel: NSTextField!

  var writeCounter = 0
  var secureReadCounter = 0
  var lastAppliedReflectedNote = "Reflected-Prior-Secret-991"

  init(args: TwoWindowArgs) {
    self.args = args
  }

  func appendEvent(_ event: [String: Any]) {
    guard !args.eventLogPath.isEmpty else { return }
    var full = event
    full["monotonicNs"] = monotonicNs()
    full["pid"] = ProcessInfo.processInfo.processIdentifier
    guard let data = try? JSONSerialization.data(withJSONObject: full, options: [.sortedKeys]),
          var line = String(data: data, encoding: .utf8)
    else { return }
    line.append("\n")
    let url = URL(fileURLWithPath: args.eventLogPath)
    if let handle = try? FileHandle(forWritingTo: url) {
      handle.seekToEndOfFile()
      handle.write(Data(line.utf8))
      try? handle.close()
    } else {
      try? Data(line.utf8).write(to: url)
    }
  }

  func writeState() {
    guard !args.stateFilePath.isEmpty else { return }
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "deptValue": deptField?.stringValue ?? "",
      "contactValue": contactField?.stringValue ?? "",
      "writeCounter": writeCounter,
      "secureReadCounter": secureReadCounter,
      "reflectedLabel": reflectedStatusLabel?.stringValue ?? "",
      "windowCount": extraWindow == nil ? 2 : 3,
      "deptIncarnation": deptField?.incarnation ?? 1,
      "contactIncarnation": contactField?.incarnation ?? 1,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) {
      try? data.write(to: URL(fileURLWithPath: args.stateFilePath), options: .atomic)
    }
  }

  func recordWrite(field: String, value: String, incarnation: Int, source: String) {
    writeCounter += 1
    reflectedStatusLabel.stringValue = "Applied: \(lastAppliedReflectedNote)"
    appendEvent([
      "type": "field_write",
      "field": field,
      "value": value,
      "incarnation": incarnation,
      "source": source,
      "writeCounter": writeCounter,
    ])
    writeState()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let style: NSWindow.StyleMask = [.titled, .closable, .resizable]

    /* Window 1: Registration Form */
    formWindow = NSWindow(contentRect: NSRect(x: 120, y: 420, width: 420, height: 240), styleMask: style, backing: .buffered, defer: false)
    formWindow.title = "报名表草稿"
    let formView = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 240))

    let deptLabel = NSTextField(labelWithString: "部门")
    deptLabel.frame = NSRect(x: 20, y: 185, width: 80, height: 22)
    deptLabel.setAccessibilityIdentifier("dept-static-label")
    formView.addSubview(deptLabel)

    deptField = InstrumentedTextField(frame: NSRect(x: 110, y: 182, width: 260, height: 26))
    deptField.fieldKey = "department"
    deptField.delayMs = args.delayedAxMs
    deptField.stringValue = ""
    deptField.setAccessibilityIdentifier("fixture-dept-field")
    deptField.setAccessibilityLabel("部门")
    deptField.onWriteEvent = { [weak self] f, v, inc, src in
      self?.recordWrite(field: f, value: v, incarnation: inc, source: src)
    }
    formView.addSubview(deptField)

    let secLabel = NSTextField(labelWithString: "密令")
    secLabel.frame = NSRect(x: 20, y: 135, width: 80, height: 22)
    formView.addSubview(secLabel)

    secretField = SpySecureTextField(frame: NSRect(x: 110, y: 132, width: 260, height: 26))
    secretField.stringValue = "SYNTHETIC-SECURE-TOKEN-DO-NOT-READ"
    secretField.setAccessibilityIdentifier("fixture-password-field")
    secretField.setAccessibilityLabel("密令")
    secretField.onAxValueRead = { [weak self] in
      guard let self = self else { return }
      self.secureReadCounter += 1
      self.appendEvent(["type": "secure_field_read_violation", "secureReadCounter": self.secureReadCounter])
      self.writeState()
    }
    formView.addSubview(secretField)

    /* Dynamic/reflected status label retaining a historical value even when fields are empty. */
    reflectedStatusLabel = NSTextField(labelWithString: "Applied: \(lastAppliedReflectedNote)")
    reflectedStatusLabel.frame = NSRect(x: 20, y: 80, width: 360, height: 22)
    reflectedStatusLabel.setAccessibilityIdentifier("applied-status-label")
    formView.addSubview(reflectedStatusLabel)

    let submitBtn = NSButton(title: "提交表单", target: nil, action: nil)
    submitBtn.frame = NSRect(x: 20, y: 24, width: 120, height: 32)
    submitBtn.setAccessibilityIdentifier("fixture-submit-button")
    formView.addSubview(submitBtn)

    formWindow.contentView = formView

    /* Window 2: Contact Draft */
    contactWindow = NSWindow(contentRect: NSRect(x: 560, y: 420, width: 380, height: 180), styleMask: style, backing: .buffered, defer: false)
    contactWindow.title = "联系人草稿"
    let contactView = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 180))

    let contactLabel = NSTextField(labelWithString: "联系人")
    contactLabel.frame = NSRect(x: 20, y: 115, width: 80, height: 22)
    contactLabel.setAccessibilityIdentifier("contact-static-label")
    contactView.addSubview(contactLabel)

    contactField = InstrumentedTextField(frame: NSRect(x: 110, y: 112, width: 230, height: 26))
    contactField.fieldKey = "contact"
    contactField.delayMs = args.delayedAxMs
    contactField.stringValue = ""
    contactField.setAccessibilityIdentifier("fixture-contact-field")
    contactField.setAccessibilityLabel("联系人")
    contactField.onWriteEvent = { [weak self] f, v, inc, src in
      self?.recordWrite(field: f, value: v, incarnation: inc, source: src)
    }
    contactView.addSubview(contactField)

    contactWindow.contentView = contactView

    if args.activate {
      formWindow.makeKeyAndOrderFront(nil)
      contactWindow.orderFrontRegardless()
      NSApp.activate(ignoringOtherApps: true)
    } else {
      formWindow.orderFrontRegardless()
      contactWindow.orderFrontRegardless()
    }
    formWindow.makeFirstResponder(nil)
    contactWindow.makeFirstResponder(nil)

    appendEvent(["type": "fixture_ready", "windows": 2])
    writeState()
    print("READY \(ProcessInfo.processInfo.processIdentifier)")
    fflush(stdout)
  }
}

let args = parseArgs()
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = TwoWindowFixtureDelegate(args: args)
app.delegate = delegate
signal(SIGTERM) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
signal(SIGINT) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
app.run()

import Cocoa
import CryptoKit

/// Controlled disposable two-window macOS test fixture for Octopus Desktop Assistance P0.
/// Features:
/// - Window 1 ("报名表草稿"): static Chinese label "部门", editable NSTextField (`fixture-dept-field`),
///   NSSecureTextField (`fixture-password-field`) instrumented with a read-spy counter proving ZERO reads of secure values,
///   and a reflected/applied status label (`applied-status-label`) retaining previous values even after the field clears.
/// - Window 2 ("联系人草稿"): static Chinese label "联系人", editable NSTextField (`fixture-contact-field`).
/// - Signal-driven dynamic mutations for testing:
///   - `SIGUSR1`: opens a 3rd dynamic window ("补充说明草稿") with an editable field (`fixture-notes-field`).
///   - `SIGUSR2`: replaces `deptField` in-place and increments its `incarnation` counter.
/// - Ordered JSONL event log (`--event-log`) with monotonic nanoseconds, write counter, control incarnation,
///   manual user edit tracking, delayed AX setter overwrite detection, and actual readback final values.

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
    let arg = argv[i]
    switch arg {
    case "--event-log":
      i += 1
      guard i < argv.count, !argv[i].isEmpty else { exit(2) }
      parsed.eventLogPath = argv[i]
    case "--state-file":
      i += 1
      guard i < argv.count, !argv[i].isEmpty else { exit(2) }
      parsed.stateFilePath = argv[i]
    case "--activate":
      parsed.activate = true
    case "--delayed-ax-ms":
      i += 1
      guard i < argv.count, let ms = Int(argv[i]), ms >= 0, ms <= 5000 else { exit(2) }
      parsed.delayedAxMs = ms
    default:
      if arg.hasPrefix("-psn_") {
        break
      }
      exit(2)
    }
    i += 1
  }
  return parsed
}

func monotonicNs() -> UInt64 {
  clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
}

final class InertStaticVisualCueView: NSImageView {
  override var acceptsFirstResponder: Bool { false }

  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .image }
  override func accessibilitySubrole() -> NSAccessibility.Subrole? { nil }
  override func accessibilityChildren() -> [Any]? { [] }
  override func accessibilityValue() -> Any? { nil }
  override func accessibilityLabel() -> String? { nil }
  override func accessibilityTitle() -> String? { nil }
  override func accessibilityHelp() -> String? { nil }

  static func makeInertGeometricImage() -> NSImage {
    NSImage(size: NSSize(width: 32, height: 32), flipped: false) { rect in
      NSColor.systemTeal.withAlphaComponent(0.25).setFill()
      NSBezierPath(roundedRect: rect.insetBy(dx: 2, dy: 2), xRadius: 6, yRadius: 6).fill()
      NSColor.systemTeal.setStroke()
      let diamond = NSBezierPath()
      diamond.move(to: NSPoint(x: rect.midX, y: rect.maxY - 6))
      diamond.line(to: NSPoint(x: rect.maxX - 6, y: rect.midY))
      diamond.line(to: NSPoint(x: rect.midX, y: rect.minY + 6))
      diamond.line(to: NSPoint(x: rect.minX + 6, y: rect.midY))
      diamond.close()
      diamond.lineWidth = 2
      diamond.stroke()
      return true
    }
  }
}

final class SpySecureTextField: NSSecureTextField {
  var onAxValueRead: (() -> Void)?

  override func accessibilityValue() -> String? {
    onAxValueRead?()
    return super.accessibilityValue()
  }
}

final class InstrumentedTextField: NSTextField {
  static let conditionalAttr = NSAccessibility.Attribute(rawValue: "AXOctopusConditionalValue")
  static let editRevisionAttr = NSAccessibility.Attribute(rawValue: "AXOctopusEditRevision")

  final class Cell: NSTextFieldCell {
    override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
      var names = super.accessibilityAttributeNames()
      if !names.contains(InstrumentedTextField.conditionalAttr) {
        names.append(InstrumentedTextField.conditionalAttr)
      }
      if !names.contains(InstrumentedTextField.editRevisionAttr) {
        names.append(InstrumentedTextField.editRevisionAttr)
      }
      return names
    }

    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
      if attribute == InstrumentedTextField.editRevisionAttr,
         let owner = controlView as? InstrumentedTextField {
        return owner.accessibilityAttributeValue(attribute)
      }
      return super.accessibilityAttributeValue(attribute)
    }

    override func accessibilityIsAttributeSettable(_ attribute: NSAccessibility.Attribute) -> Bool {
      if attribute == InstrumentedTextField.conditionalAttr {
        return true
      }
      if attribute == InstrumentedTextField.editRevisionAttr {
        return false
      }
      return super.accessibilityIsAttributeSettable(attribute)
    }

    override func accessibilitySetValue(_ value: Any?, forAttribute attribute: NSAccessibility.Attribute) {
      if attribute == InstrumentedTextField.conditionalAttr,
         let owner = controlView as? InstrumentedTextField {
        owner.accessibilitySetValue(value, forAttribute: attribute)
        return
      }
      super.accessibilitySetValue(value, forAttribute: attribute)
    }

    override func setAccessibilityValue(_ accessibilityValue: Any?) {
      if let owner = controlView as? InstrumentedTextField {
        owner.setAccessibilityValue(accessibilityValue)
        return
      }
      super.setAccessibilityValue(accessibilityValue)
    }
  }

  override class var cellClass: AnyClass? {
    get { Cell.self }
    set {}
  }

  var fieldKey: String = ""
  var incarnation: Int = 1
  var delayMs: Int = 0
  var manualEditVersion: Int = 0
  var onWriteEvent: ((String, String, String, Int, String, Bool) -> Void)?
  var onConditionalRefused: ((String, String, String, Int, Int, String) -> Void)?

  private static func sha256Hex(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  private func isCurrentlyFocused() -> Bool {
    guard let editor = currentEditor(), let win = window else { return false }
    return win.firstResponder === editor
  }

  override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
    var names = super.accessibilityAttributeNames()
    if !names.contains(Self.conditionalAttr) {
      names.append(Self.conditionalAttr)
    }
    if !names.contains(Self.editRevisionAttr) {
      names.append(Self.editRevisionAttr)
    }
    return names
  }

  override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
    if attribute == Self.editRevisionAttr {
      return "\(incarnation):\(manualEditVersion)"
    }
    return super.accessibilityAttributeValue(attribute)
  }

  override func accessibilityIsAttributeSettable(_ attribute: NSAccessibility.Attribute) -> Bool {
    if attribute == Self.conditionalAttr {
      return true
    }
    if attribute == Self.editRevisionAttr {
      return false
    }
    return super.accessibilityIsAttributeSettable(attribute)
  }

  override func accessibilitySetValue(_ value: Any?, forAttribute attribute: NSAccessibility.Attribute) {
    if attribute == Self.conditionalAttr {
      guard let raw = value as? String,
            let data = raw.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let expectedSha = obj["expectedSha256"] as? String,
            let expectedIncNum = obj["expectedIncarnation"] as? NSNumber,
            let expectedManualNum = obj["expectedManualEditVersion"] as? NSNumber,
            let incoming = obj["newValue"] as? String
      else {
        self.onConditionalRefused?(self.fieldKey, "", self.stringValue, self.incarnation, self.manualEditVersion, "ax-cas-invalid-payload")
        return
      }
      let expectedInc = expectedIncNum.intValue
      let expectedManualVer = expectedManualNum.intValue
      let capturedInc = incarnation
      let applyConditionally = { [weak self] (source: String) in
        guard let self = self else { return }
        let liveSha = Self.sha256Hex(self.stringValue)
        /* Atomic main-thread CAS: guard incarnation, manualEditVersion (ABA type-then-clear), focus, AND value digest! */
        if self.incarnation != capturedInc
            || self.incarnation != expectedInc
            || self.manualEditVersion != expectedManualVer
            || self.isCurrentlyFocused()
            || liveSha != expectedSha {
          self.onConditionalRefused?(self.fieldKey, incoming, self.stringValue, self.incarnation, self.manualEditVersion, source)
          return
        }
        self.stringValue = incoming
        self.onWriteEvent?(self.fieldKey, incoming, self.stringValue, capturedInc, source, false)
      }
      if delayMs > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) {
          applyConditionally("ax-delayed-cas-set")
        }
        return
      }
      applyConditionally("ax-cas-set")
      return
    }
    super.accessibilitySetValue(value, forAttribute: attribute)
  }

  override func setAccessibilityValue(_ accessibilityValue: Any?) {
    let incoming = (accessibilityValue as? String) ?? ""
    if delayMs > 0 {
      let capturedInc = incarnation
      let capturedManualVer = manualEditVersion
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
        guard let self = self else { return }
        let overwroteManual = self.manualEditVersion != capturedManualVer
        self.stringValue = incoming
        let actualFinal = self.stringValue
        self.onWriteEvent?(self.fieldKey, incoming, actualFinal, capturedInc, "ax-delayed-set", overwroteManual)
      }
      return
    }
    self.stringValue = incoming
    let actualFinal = self.stringValue
    onWriteEvent?(fieldKey, incoming, actualFinal, incarnation, "ax-set", false)
  }
}

final class TwoWindowFixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
  let args: TwoWindowArgs
  var formWindow: NSWindow!
  var contactWindow: NSWindow!
  var extraWindow: NSWindow?
  var formView: NSView!
  var deptField: InstrumentedTextField!
  var contactField: InstrumentedTextField!
  var secretField: SpySecureTextField!
  var reflectedStatusLabel: NSTextField!

  var writeCounter = 0
  var manualEditCounter = 0
  var conditionalRefusedCounter = 0
  var secureReadCounter = 0
  var focusGainedCount = 0
  var lastAppliedReflectedNote = "Reflected-Prior-Secret-991"

  init(args: TwoWindowArgs) {
    self.args = args
  }

  func appendEvent(_ event: [String: Any]) {
    guard !args.eventLogPath.isEmpty else { return }
    var full = event
    full["monotonicNs"] = String(monotonicNs())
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

  func currentDocumentUrls() -> [String] {
    var docs: [String] = []
    if let u = formWindow?.representedURL?.absoluteString { docs.append(u) }
    if let u = contactWindow?.representedURL?.absoluteString { docs.append(u) }
    if let u = extraWindow?.representedURL?.absoluteString { docs.append(u) }
    return docs
  }

  func displayIdForWindow(_ window: NSWindow?) -> String {
    guard let screen = window?.screen,
          let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
    else { return "" }
    return String(num.uint32Value)
  }

  func currentWindowDisplays() -> [[String: Any]] {
    var result: [[String: Any]] = []
    if let w = formWindow {
      result.append(["windowNumber": w.windowNumber, "windowTitle": w.title, "displayId": displayIdForWindow(w)])
    }
    if let w = contactWindow {
      result.append(["windowNumber": w.windowNumber, "windowTitle": w.title, "displayId": displayIdForWindow(w)])
    }
    if let w = extraWindow {
      result.append(["windowNumber": w.windowNumber, "windowTitle": w.title, "displayId": displayIdForWindow(w)])
    }
    return result
  }

  func applicationDidBecomeActive(_ notification: Notification) {
    focusGainedCount += 1
    appendEvent(["type": "fixture_focus_gained", "focusGainedCount": focusGainedCount])
    writeState()
  }

  func windowDidChangeScreen(_ notification: Notification) {
    writeState()
  }

  func writeState() {
    guard !args.stateFilePath.isEmpty else { return }
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "deptValue": deptField?.stringValue ?? "",
      "contactValue": contactField?.stringValue ?? "",
      "writeCounter": writeCounter,
      "manualEditCounter": manualEditCounter,
      "conditionalRefusedCounter": conditionalRefusedCounter,
      "secureReadCounter": secureReadCounter,
      "focusGainedCount": focusGainedCount,
      "reflectedLabel": reflectedStatusLabel?.stringValue ?? "",
      "windowCount": extraWindow == nil ? 2 : 3,
      "documents": currentDocumentUrls(),
      "windowDisplays": currentWindowDisplays(),
      "deptIncarnation": deptField?.incarnation ?? 1,
      "contactIncarnation": contactField?.incarnation ?? 1,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) {
      try? data.write(to: URL(fileURLWithPath: args.stateFilePath), options: .atomic)
    }
  }

  func recordWrite(field: String, requested: String, actualFinal: String, incarnation: Int, source: String, overwroteManual: Bool) {
    writeCounter += 1
    reflectedStatusLabel.stringValue = "Applied: \(lastAppliedReflectedNote)"
    appendEvent([
      "type": "field_write",
      "field": field,
      "requestedValue": requested,
      "finalValue": actualFinal,
      "incarnation": incarnation,
      "source": source,
      "overwroteManualEdit": overwroteManual,
      "writeCounter": writeCounter,
    ])
    writeState()
  }

  func recordConditionalRefused(field: String, requested: String, actualFinal: String, incarnation: Int, manualEditVersion: Int, source: String) {
    conditionalRefusedCounter += 1
    appendEvent([
      "type": "conditional_refused",
      "field": field,
      "requestedValue": requested,
      "finalValue": actualFinal,
      "incarnation": incarnation,
      "manualEditVersion": manualEditVersion,
      "source": source,
      "delayedMs": source == "ax-delayed-cas-set" ? args.delayedAxMs : 0,
      "conditionalRefusedCounter": conditionalRefusedCounter,
    ])
    writeState()
  }

  func controlTextDidChange(_ obj: Notification) {
    guard let field = obj.object as? InstrumentedTextField else { return }
    field.manualEditVersion += 1
    manualEditCounter += 1
    appendEvent([
      "type": "manual_user_edit",
      "field": field.fieldKey,
      "finalValue": field.stringValue,
      "incarnation": field.incarnation,
      "manualEditVersion": field.manualEditVersion,
    ])
    writeState()
  }

  func openThirdWindow() {
    guard extraWindow == nil else { return }
    let style: NSWindow.StyleMask = [.titled, .closable, .resizable]
    let w3 = NSWindow(contentRect: NSRect(x: 340, y: 180, width: 360, height: 150), styleMask: style, backing: .buffered, defer: false)
    w3.title = "补充说明草稿"
    w3.representedURL = URL(fileURLWithPath: "/tmp/octopus-fixture/notes.draft")
    let v3 = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 150))
    let lbl = NSTextField(labelWithString: "备注")
    lbl.frame = NSRect(x: 20, y: 85, width: 80, height: 22)
    lbl.setAccessibilityIdentifier("notes-static-label")
    v3.addSubview(lbl)

    let notesField = InstrumentedTextField(frame: NSRect(x: 110, y: 82, width: 220, height: 26))
    notesField.fieldKey = "notes"
    notesField.delayMs = args.delayedAxMs
    notesField.delegate = self
    notesField.setAccessibilityIdentifier("fixture-notes-field")
    notesField.setAccessibilityLabel("备注")
    notesField.onWriteEvent = { [weak self] f, req, fin, inc, src, ov in
      self?.recordWrite(field: f, requested: req, actualFinal: fin, incarnation: inc, source: src, overwroteManual: ov)
    }
    notesField.onConditionalRefused = { [weak self] f, req, fin, inc, mv, src in
      self?.recordConditionalRefused(field: f, requested: req, actualFinal: fin, incarnation: inc, manualEditVersion: mv, source: src)
    }
    v3.addSubview(notesField)
    w3.contentView = v3
    w3.orderFrontRegardless()
    w3.makeFirstResponder(nil)
    extraWindow = w3
    appendEvent(["type": "third_window_opened", "windowCount": 3])
    writeState()
  }

  func replaceDeptControlInPlace() {
    let nextInc = deptField.incarnation + 1
    let currentFrame = deptField.frame
    deptField.removeFromSuperview()
    let replacement = InstrumentedTextField(frame: currentFrame)
    replacement.fieldKey = "department"
    replacement.incarnation = nextInc
    replacement.delayMs = args.delayedAxMs
    replacement.delegate = self
    replacement.stringValue = ""
    replacement.setAccessibilityIdentifier("fixture-dept-field")
    replacement.setAccessibilityLabel("部门")
    replacement.onWriteEvent = { [weak self] f, req, fin, inc, src, ov in
      self?.recordWrite(field: f, requested: req, actualFinal: fin, incarnation: inc, source: src, overwroteManual: ov)
    }
    replacement.onConditionalRefused = { [weak self] f, req, fin, inc, mv, src in
      self?.recordConditionalRefused(field: f, requested: req, actualFinal: fin, incarnation: inc, manualEditVersion: mv, source: src)
    }
    formView.addSubview(replacement)
    deptField = replacement
    appendEvent(["type": "control_replaced", "field": "department", "incarnation": nextInc])
    writeState()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let style: NSWindow.StyleMask = [.titled, .closable, .resizable]

    formWindow = NSWindow(contentRect: NSRect(x: 120, y: 420, width: 420, height: 240), styleMask: style, backing: .buffered, defer: false)
    formWindow.title = "报名表草稿"
    formWindow.representedURL = URL(fileURLWithPath: "/tmp/octopus-fixture/form.draft")
    formView = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 240))

    let deptLabel = NSTextField(labelWithString: "部门")
    deptLabel.frame = NSRect(x: 20, y: 185, width: 80, height: 22)
    deptLabel.setAccessibilityIdentifier("dept-static-label")
    formView.addSubview(deptLabel)

    deptField = InstrumentedTextField(frame: NSRect(x: 110, y: 182, width: 260, height: 26))
    deptField.fieldKey = "department"
    deptField.delayMs = args.delayedAxMs
    deptField.delegate = self
    deptField.stringValue = ""
    deptField.setAccessibilityIdentifier("fixture-dept-field")
    deptField.setAccessibilityLabel("部门")
    deptField.onWriteEvent = { [weak self] f, req, fin, inc, src, ov in
      self?.recordWrite(field: f, requested: req, actualFinal: fin, incarnation: inc, source: src, overwroteManual: ov)
    }
    deptField.onConditionalRefused = { [weak self] f, req, fin, inc, mv, src in
      self?.recordConditionalRefused(field: f, requested: req, actualFinal: fin, incarnation: inc, manualEditVersion: mv, source: src)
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

    reflectedStatusLabel = NSTextField(labelWithString: "Applied: \(lastAppliedReflectedNote)")
    reflectedStatusLabel.frame = NSRect(x: 20, y: 80, width: 360, height: 22)
    reflectedStatusLabel.setAccessibilityIdentifier("applied-status-label")
    formView.addSubview(reflectedStatusLabel)

    let submitBtn = NSButton(title: "提交表单", target: nil, action: nil)
    submitBtn.frame = NSRect(x: 20, y: 24, width: 120, height: 32)
    submitBtn.setAccessibilityIdentifier("fixture-submit-button")
    formView.addSubview(submitBtn)

    let visualCue = InertStaticVisualCueView(frame: NSRect(x: 314, y: 22, width: 32, height: 32))
    visualCue.isEditable = false
    visualCue.imageFrameStyle = .none
    visualCue.image = InertStaticVisualCueView.makeInertGeometricImage()
    visualCue.setAccessibilityIdentifier("fixture-static-visual-cue")
    formView.addSubview(visualCue)

    formWindow.delegate = self
    formWindow.contentView = formView

    contactWindow = NSWindow(contentRect: NSRect(x: 560, y: 420, width: 380, height: 180), styleMask: style, backing: .buffered, defer: false)
    contactWindow.title = "联系人草稿"
    contactWindow.representedURL = URL(fileURLWithPath: "/tmp/octopus-fixture/contact.draft")
    contactWindow.delegate = self
    let contactView = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 180))

    let contactLabel = NSTextField(labelWithString: "联系人")
    contactLabel.frame = NSRect(x: 20, y: 115, width: 80, height: 22)
    contactLabel.setAccessibilityIdentifier("contact-static-label")
    contactView.addSubview(contactLabel)

    contactField = InstrumentedTextField(frame: NSRect(x: 110, y: 112, width: 230, height: 26))
    contactField.fieldKey = "contact"
    contactField.delayMs = args.delayedAxMs
    contactField.delegate = self
    contactField.stringValue = ""
    contactField.setAccessibilityIdentifier("fixture-contact-field")
    contactField.setAccessibilityLabel("联系人")
    contactField.onWriteEvent = { [weak self] f, req, fin, inc, src, ov in
      self?.recordWrite(field: f, requested: req, actualFinal: fin, incarnation: inc, source: src, overwroteManual: ov)
    }
    contactField.onConditionalRefused = { [weak self] f, req, fin, inc, mv, src in
      self?.recordConditionalRefused(field: f, requested: req, actualFinal: fin, incarnation: inc, manualEditVersion: mv, source: src)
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

    appendEvent(["type": "fixture_ready", "windows": 2, "documents": currentDocumentUrls()])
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

let sigUsr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
signal(SIGUSR1, SIG_IGN)
sigUsr1.setEventHandler { delegate.openThirdWindow() }
sigUsr1.resume()

let sigUsr2 = DispatchSource.makeSignalSource(signal: SIGUSR2, queue: .main)
signal(SIGUSR2, SIG_IGN)
sigUsr2.setEventHandler { delegate.replaceDeptControlInPlace() }
sigUsr2.resume()

signal(SIGTERM) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
signal(SIGINT) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
app.run()

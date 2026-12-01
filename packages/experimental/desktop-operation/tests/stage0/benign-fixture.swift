import Cocoa
import WebKit

struct FixtureArgs {
  var mode: String = "native-controls"
  var stateFile: String = ""
  var activate: Bool = false
}

func parseFixtureArgs() -> FixtureArgs {
  var parsed = FixtureArgs()
  let argv = CommandLine.arguments
  var index = 1
  while index < argv.count {
    switch argv[index] {
    case "--mode":
      if index + 1 < argv.count {
        parsed.mode = argv[index + 1]
        index += 1
      }
    case "--state-file":
      if index + 1 < argv.count {
        parsed.stateFile = argv[index + 1]
        index += 1
      }
    case "--activate":
      parsed.activate = true
    default:
      break
    }
    index += 1
  }
  return parsed
}

func writeFixtureState(_ path: String, _ payload: [String: Any]) {
  guard !path.isEmpty else { return }
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) {
    try? data.write(to: URL(fileURLWithPath: path), options: .atomic)
  }
}

final class Stage0FixtureDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
  let args: FixtureArgs
  var window: NSWindow!
  var counter = 0
  var archiveOn = false
  var appliedNote = ""
  var noteField: NSTextField?
  var counterLabel: NSTextField?
  var archiveLabel: NSTextField?
  var appliedLabel: NSTextField?
  var archiveCheck: NSButton?
  var textView: NSTextView?
  var editorStatusLabel: NSTextField?
  var webView: WKWebView?

  init(args: FixtureArgs) {
    self.args = args
  }

  func syncControlsState() {
    counterLabel?.stringValue = "Counter: \(counter)"
    archiveLabel?.stringValue = "Archive: \(archiveOn ? "ON" : "OFF")"
    appliedLabel?.stringValue = "Applied: \(appliedNote.isEmpty ? "(empty)" : appliedNote)"
    writeFixtureState(args.stateFile, [
      "mode": "native-controls",
      "counter": counter,
      "archiveOn": archiveOn,
      "appliedNote": appliedNote,
      "fieldText": noteField?.stringValue ?? "",
      "pid": ProcessInfo.processInfo.processIdentifier,
    ])
  }

  func syncEditorState() {
    let body = textView?.string ?? ""
    let words = body.split { $0.isWhitespace || $0.isNewline }.count
    let preview = body.isEmpty ? "(empty)" : body
    editorStatusLabel?.stringValue = "Words: \(words) | Body: \(preview)"
    writeFixtureState(args.stateFile, [
      "mode": "native-editor",
      "words": words,
      "body": body,
      "pid": ProcessInfo.processInfo.processIdentifier,
    ])
  }

  @objc func onIncrement(_ sender: Any?) {
    counter += 1
    syncControlsState()
  }

  @objc func onToggleArchive(_ sender: NSButton) {
    archiveOn = (sender.state == .on)
    syncControlsState()
  }

  @objc func onApplyNote(_ sender: Any?) {
    appliedNote = noteField?.stringValue ?? ""
    syncControlsState()
  }

  @objc func onReset(_ sender: Any?) {
    counter = 0
    archiveOn = false
    appliedNote = ""
    noteField?.stringValue = ""
    archiveCheck?.state = .off
    syncControlsState()
  }

  @objc func onCountWords(_ sender: Any?) {
    syncEditorState()
  }

  @objc func onClearText(_ sender: Any?) {
    textView?.string = ""
    syncEditorState()
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    if let body = message.body as? [String: Any] {
      writeFixtureState(args.stateFile, [
        "mode": "webview-form",
        "loaded": true,
        "count": body["count"] ?? 0,
        "flag": body["flag"] ?? false,
        "note": body["note"] ?? "",
        "pid": ProcessInfo.processInfo.processIdentifier,
      ])
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    writeFixtureState(args.stateFile, [
      "mode": "webview-form",
      "loaded": true,
      "count": 0,
      "flag": false,
      "note": "",
      "pid": ProcessInfo.processInfo.processIdentifier,
    ])
    print("READY \(ProcessInfo.processInfo.processIdentifier)")
    fflush(stdout)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let style: NSWindow.StyleMask = [.titled, .closable, .resizable]
    switch args.mode {
    case "focus-holder":
      window = NSWindow(
        contentRect: NSRect(x: 60, y: 520, width: 320, height: 140),
        styleMask: style,
        backing: .buffered,
        defer: false
      )
      window.title = "Octopus Stage0 Focus Holder"
      let content = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: 140))
      let label = NSTextField(labelWithString: "Focus Holder Active")
      label.frame = NSRect(x: 20, y: 60, width: 280, height: 24)
      content.addSubview(label)
      window.contentView = content
      writeFixtureState(args.stateFile, [
        "mode": "focus-holder",
        "pid": ProcessInfo.processInfo.processIdentifier,
      ])
      window.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      print("READY \(ProcessInfo.processInfo.processIdentifier)")
      fflush(stdout)

    case "native-controls":
      window = NSWindow(
        contentRect: NSRect(x: 420, y: 500, width: 420, height: 250),
        styleMask: style,
        backing: .buffered,
        defer: false
      )
      window.title = "Octopus Stage0 Controls"
      let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 250))

      let note = NSTextField(frame: NSRect(x: 20, y: 195, width: 240, height: 26))
      note.placeholderString = "Fixture Note"
      note.setAccessibilityLabel("Fixture Note")
      note.setAccessibilityIdentifier("fixture-note-input")
      content.addSubview(note)
      noteField = note

      let applyBtn = NSButton(title: "Apply Note", target: self, action: #selector(onApplyNote(_:)))
      applyBtn.frame = NSRect(x: 270, y: 192, width: 120, height: 32)
      applyBtn.bezelStyle = .rounded
      content.addSubview(applyBtn)

      let incBtn = NSButton(title: "Increment Counter", target: self, action: #selector(onIncrement(_:)))
      incBtn.frame = NSRect(x: 20, y: 145, width: 170, height: 32)
      incBtn.bezelStyle = .rounded
      content.addSubview(incBtn)

      let resetBtn = NSButton(title: "Reset Fixture", target: self, action: #selector(onReset(_:)))
      resetBtn.frame = NSRect(x: 200, y: 145, width: 130, height: 32)
      resetBtn.bezelStyle = .rounded
      content.addSubview(resetBtn)

      let chk = NSButton(checkboxWithTitle: "Enable Archive Mode", target: self, action: #selector(onToggleArchive(_:)))
      chk.frame = NSRect(x: 20, y: 105, width: 220, height: 24)
      content.addSubview(chk)
      archiveCheck = chk

      let cLbl = NSTextField(labelWithString: "Counter: 0")
      cLbl.frame = NSRect(x: 20, y: 70, width: 360, height: 20)
      content.addSubview(cLbl)
      counterLabel = cLbl

      let aLbl = NSTextField(labelWithString: "Archive: OFF")
      aLbl.frame = NSRect(x: 20, y: 45, width: 360, height: 20)
      content.addSubview(aLbl)
      archiveLabel = aLbl

      let apLbl = NSTextField(labelWithString: "Applied: (empty)")
      apLbl.frame = NSRect(x: 20, y: 20, width: 360, height: 20)
      content.addSubview(apLbl)
      appliedLabel = apLbl

      window.contentView = content
      syncControlsState()
      showWindow()
      print("READY \(ProcessInfo.processInfo.processIdentifier)")
      fflush(stdout)

    case "native-editor":
      window = NSWindow(
        contentRect: NSRect(x: 420, y: 220, width: 420, height: 240),
        styleMask: style,
        backing: .buffered,
        defer: false
      )
      window.title = "Octopus Stage0 Editor"
      let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 240))

      let scroll = NSScrollView(frame: NSRect(x: 20, y: 95, width: 380, height: 125))
      scroll.hasVerticalScroller = true
      scroll.borderType = .bezelBorder
      let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 365, height: 125))
      editor.string = "Initial draft"
      editor.isEditable = true
      editor.isRichText = false
      editor.setAccessibilityLabel("Document Editor")
      scroll.documentView = editor
      content.addSubview(scroll)
      textView = editor

      let countBtn = NSButton(title: "Count Words", target: self, action: #selector(onCountWords(_:)))
      countBtn.frame = NSRect(x: 20, y: 52, width: 130, height: 32)
      countBtn.bezelStyle = .rounded
      content.addSubview(countBtn)

      let clearBtn = NSButton(title: "Clear Text", target: self, action: #selector(onClearText(_:)))
      clearBtn.frame = NSRect(x: 160, y: 52, width: 120, height: 32)
      clearBtn.bezelStyle = .rounded
      content.addSubview(clearBtn)

      let status = NSTextField(labelWithString: "Words: 2 | Body: Initial draft")
      status.frame = NSRect(x: 20, y: 20, width: 380, height: 20)
      content.addSubview(status)
      editorStatusLabel = status

      window.contentView = content
      syncEditorState()
      showWindow()
      print("READY \(ProcessInfo.processInfo.processIdentifier)")
      fflush(stdout)

    case "webview-form":
      window = NSWindow(
        contentRect: NSRect(x: 420, y: 20, width: 440, height: 240),
        styleMask: style,
        backing: .buffered,
        defer: false
      )
      window.title = "Octopus Stage0 WebView"
      let config = WKWebViewConfiguration()
      config.websiteDataStore = .nonPersistent()
      config.userContentController.add(self, name: "stage0")
      let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 440, height: 240), configuration: config)
      view.navigationDelegate = self
      webView = view
      window.contentView = view
      let html = """
      <!doctype html>
      <html><body style="font-family:-apple-system;padding:16px;">
        <div><label for="note">Web Note:</label> <input id="note" aria-label="Web Note" type="text" value="" /></div>
        <div style="margin-top:8px;"><label><input id="flag" type="checkbox" aria-label="Approve Web Flag" /> Approve Web Flag</label></div>
        <div style="margin-top:8px;"><button id="submit" type="button">Submit Web Form</button></div>
        <div id="status" role="status" style="margin-top:12px;">WebStatus: count=0 flag=OFF note=empty</div>
        <script>
          let count = 0;
          function push() {
            const flag = document.getElementById('flag').checked;
            const note = document.getElementById('note').value;
            document.getElementById('status').textContent = 'WebStatus: count=' + count + ' flag=' + (flag ? 'ON' : 'OFF') + ' note=' + (note || 'empty');
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.stage0) {
              window.webkit.messageHandlers.stage0.postMessage({ count, flag, note });
            }
          }
          document.getElementById('flag').addEventListener('change', push);
          document.getElementById('submit').addEventListener('click', () => { count += 1; push(); });
        </script>
      </body></html>
      """
      showWindow()
      view.loadHTMLString(html, baseURL: nil)

    default:
      fputs("stage0-fixture: unknown mode \(args.mode)\n", stderr)
      exit(2)
    }
  }

  private func showWindow() {
    if args.activate {
      window.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
    } else {
      window.orderFrontRegardless()
    }
  }
}

let parsedArgs = parseFixtureArgs()
let application = NSApplication.shared
application.setActivationPolicy(.regular)
let fixtureDelegate = Stage0FixtureDelegate(args: parsedArgs)
application.delegate = fixtureDelegate
signal(SIGTERM) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
signal(SIGINT) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
application.run()

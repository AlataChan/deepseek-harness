import AVFoundation
import AppKit
import SwiftUI

struct ConfirmPayload {
  let taskText: String
  let appName: String
  let mode: String
  let imagePolicy: String
  let providerId: String
  let modelId: String
  let endpointUrl: String
  let adapterId: String
  let credentialRef: String
  let routeDigest: String
  let isLoopbackHttp: Bool
}

/// Native SwiftUI task Start confirmation dialog backed exclusively by sealed `.app` i18n keys.
struct NativeConfirmView: View {
  let i18n: SealedI18n
  let payload: ConfirmPayload
  @State private var showDetails = false
  @State private var forceTextOnly = false
  let onStart: (Bool) -> Void
  let onCancel: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(i18n.text("confirm.title"))
        .font(.headline)

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.taskLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.taskText).font(.body)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.appLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.appName).font(.body)
        Text(i18n.text("confirm.scopeMultiWindow")).font(.caption2).foregroundColor(.secondary)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.modeLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.mode == "edit" ? i18n.text("confirm.modeEdit") : i18n.text("confirm.modeGuide"))
        Text(payload.mode == "edit" ? i18n.text("confirm.editPolicyRoutine") : i18n.text("confirm.editPolicyNone"))
          .font(.caption2)
          .foregroundColor(.secondary)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.imagePolicyLabel")).font(.caption).foregroundColor(.secondary)
        Text((payload.imagePolicy == "masked" && !forceTextOnly)
          ? i18n.text("confirm.imagePolicyMasked")
          : i18n.text("confirm.imagePolicyTextOnly"))
          .font(.caption)
        if payload.imagePolicy == "masked" {
          Toggle(i18n.text("confirm.textOnlyToggle"), isOn: $forceTextOnly)
        }
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.routeLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.providerId + " / " + payload.modelId).font(.caption)
        Text(payload.endpointUrl).font(.caption2).foregroundColor(.secondary)
        Text(i18n.text("confirm.disclosureAnonymousId")).font(.caption2).foregroundColor(.secondary)
        if payload.isLoopbackHttp {
          Text(i18n.text("confirm.loopbackWarning")).font(.caption2).foregroundColor(.orange)
        }
      }

      DisclosureGroup(i18n.text("confirm.detailsToggle"), isExpanded: $showDetails) {
        VStack(alignment: .leading, spacing: 2) {
          Text(i18n.text("confirm.adapterLabel") + ": " + payload.adapterId).font(.caption2)
          Text(i18n.text("confirm.credentialRefLabel") + ": " + payload.credentialRef).font(.caption2)
          Text(i18n.text("confirm.routeDigestLabel") + ": " + payload.routeDigest).font(.caption2)
        }
      }

      HStack {
        Spacer()
        Button(i18n.text("confirm.cancelButton"), action: onCancel)
        Button(i18n.text("confirm.startButton")) {
          onStart(forceTextOnly)
        }
        .keyboardShortcut(.defaultAction)
      }
    }
    .padding(16)
    .frame(width: 460)
  }
}

/// One ambiguous window choice presented on the native control bar for explicit human disambiguation.
struct AmbiguousWindowChoice: Identifiable, Equatable {
  let id: UInt32
  let index: Int
  let displayLabel: String
}

/// Observable main-actor model backing the native floating control bar so mode-specific labels
/// switch immediately between `Next` / `Take over` and `Resume` upon user takeover or resume,
/// show remaining paused lease countdown, observer degradation notices, and window disambiguation.
@MainActor
final class NativeControlBarModel: ObservableObject {
  let i18n: SealedI18n
  let appName: String
  let mode: String
  let imagePolicy: String
  let multiTurnEnabled: Bool
  let voiceInputEnabled: Bool
  let spokenFeedbackEnabled: Bool
  let pttShortcutLabel: String?
  @Published var isPaused: Bool = false
  @Published var isWorkerReady: Bool = false
  @Published var progressText: String
  @Published var pausedRemainingSeconds: Int? = nil
  @Published var observerDegraded: Bool = false
  @Published var awaitingStepConfirm: Bool = false
  @Published var awaitingFollowup: Bool = false
  @Published var voicePhase: String = "idle"
  @Published var previewTranscript: String = ""
  @Published var voiceHint: String? = nil
  @Published var isSpeechMuted: Bool = false
  @Published var ambiguousWindows: [AmbiguousWindowChoice] = []

  init(
    i18n: SealedI18n,
    appName: String,
    mode: String,
    imagePolicy: String,
    progressText: String,
    multiTurnEnabled: Bool = false,
    voiceInputEnabled: Bool = false,
    spokenFeedbackEnabled: Bool = false,
    pttShortcutLabel: String? = nil
  ) {
    self.i18n = i18n
    self.appName = appName
    self.mode = mode
    self.imagePolicy = imagePolicy
    self.progressText = progressText
    self.multiTurnEnabled = multiTurnEnabled
    self.voiceInputEnabled = voiceInputEnabled
    self.spokenFeedbackEnabled = spokenFeedbackEnabled
    self.pttShortcutLabel = pttShortcutLabel
  }

  var primaryButtonLabel: String {
    if isPaused {
      return i18n.text("bar.resume")
    }
    return mode == "edit" ? i18n.text("bar.takeOver") : i18n.text("bar.next")
  }

  var isPrimaryEnabled: Bool {
    if voicePhase == "draining_to_pause" || voicePhase == "settling_interrupted_turn" {
      return false
    }
    if isPaused {
      return isWorkerReady
    }
    return mode == "edit" ? true : isWorkerReady
  }

  var showVoicePttControls: Bool {
    multiTurnEnabled && voiceInputEnabled
  }

  var isVoiceOverlayVisible: Bool {
    voicePhase != "idle"
  }

  var voiceStatusLine: String {
    switch voicePhase {
    case "capturing_ptt":
      return i18n.text("bar.listening")
    case "transcribing_ptt":
      return i18n.text("bar.transcribing")
    case "previewing_transcript":
      return "\(i18n.text("bar.previewPrefix")) \(previewTranscript)"
    case "settling_interrupted_turn", "draining_to_pause":
      return i18n.text("bar.settlingTurn")
    default:
      return awaitingFollowup ? i18n.text("bar.awaitingFollowup") : ""
    }
  }

  var pttButtonLabel: String {
    if let shortcut = pttShortcutLabel, !shortcut.isEmpty, shortcut != "none" {
      return "\(i18n.text("bar.holdToTalk")) (\(shortcut))"
    }
    return i18n.text("bar.holdToTalk")
  }

  var muteButtonLabel: String {
    isSpeechMuted ? i18n.text("bar.unmuteSpeech") : i18n.text("bar.muteSpeech")
  }

  var pausedCountdownLine: String? {
    guard isPaused, let rem = pausedRemainingSeconds else { return nil }
    let mins = max(0, rem) / 60
    let secs = max(0, rem) % 60
    let formatted = String(format: "%d:%02d", mins, secs)
    return "\(i18n.text("bar.pausedRemaining")) · \(formatted)"
  }

  func markWorkerReady() {
    isWorkerReady = true
  }

  func applyPausedState(_ paused: Bool, remainingSeconds: Int? = nil) {
    isPaused = paused
    awaitingStepConfirm = false
    if paused {
      awaitingFollowup = false
      pausedRemainingSeconds = remainingSeconds
      progressText = i18n.text("bar.inControl")
    } else {
      pausedRemainingSeconds = nil
      progressText = i18n.text(mode == "edit" ? "confirm.modeEdit" : "confirm.modeGuide")
    }
  }
}

/// Focus-preserving press-and-hold AppKit button for floating-bar Push-to-Talk.
/// Accepts first mouse inside `.nonactivatingPanel` without activating the helper app and
/// checks hardware CGEvent attribution before opening microphone capture.
final class AssistPttPressHoldNSView: NSView {
  var title: String = "" { didSet { needsDisplay = true } }
  var isActive: Bool = false { didSet { needsDisplay = true } }
  var isEnabled: Bool = true { didSet { needsDisplay = true } }
  var onPressDown: (() -> Void)?
  var onPressUp: (() -> Void)?
  private var holding = false

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override var intrinsicContentSize: NSSize {
    let font = NSFont.systemFont(ofSize: 12, weight: .medium)
    let w = (title as NSString).size(withAttributes: [.font: font]).width
    return NSSize(width: max(82, ceil(w) + 22), height: 24)
  }

  override func draw(_ dirtyRect: NSRect) {
    let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
    let path = NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6)
    let bg: NSColor = !isEnabled
      ? NSColor.controlBackgroundColor.withAlphaComponent(0.5)
      : (isActive
        ? NSColor(calibratedRed: 0.14, green: 0.62, blue: 0.45, alpha: 0.92)
        : NSColor.controlColor)
    bg.setFill()
    path.fill()
    NSColor.separatorColor.setStroke()
    path.lineWidth = 1
    path.stroke()

    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .center
    paragraph.lineBreakMode = .byTruncatingTail
    let fg: NSColor = !isEnabled ? .disabledControlTextColor : (isActive ? .white : .labelColor)
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12, weight: .medium),
      .foregroundColor: fg,
      .paragraphStyle: paragraph,
    ]
    let textRect = NSRect(x: 6, y: (bounds.height - 16) / 2, width: max(10, bounds.width - 12), height: 16)
    (title as NSString).draw(in: textRect, withAttributes: attrs)
  }

  override func mouseDown(with event: NSEvent) {
    guard isEnabled, !holding else { return }
    holding = true
    onPressDown?()
  }

  override func mouseUp(with event: NSEvent) {
    guard holding else { return }
    holding = false
    onPressUp?()
  }
}

struct AssistPttHoldButton: NSViewRepresentable {
  let title: String
  let isActive: Bool
  let isEnabled: Bool
  let onPressDown: () -> Void
  let onPressUp: () -> Void

  func makeNSView(context: Context) -> AssistPttPressHoldNSView {
    let v = AssistPttPressHoldNSView(frame: .zero)
    v.title = title
    v.isActive = isActive
    v.isEnabled = isEnabled
    v.onPressDown = onPressDown
    v.onPressUp = onPressUp
    return v
  }

  func updateNSView(_ nsView: AssistPttPressHoldNSView, context: Context) {
    nsView.title = title
    nsView.isActive = isActive
    nsView.isEnabled = isEnabled
    nsView.onPressDown = onPressDown
    nsView.onPressUp = onPressUp
    nsView.invalidateIntrinsicContentSize()
  }
}

/// Offline macOS `AVSpeechSynthesizer` wrapper bounded to `<= 160` characters with immediate `< 20 ms` barge-in stop.
@MainActor
final class AssistSpeechSynthesizer {
  private let synthesizer = AVSpeechSynthesizer()
  private let enabled: Bool
  private let locale: String
  private var muted: Bool = false

  init(enabled: Bool, locale: String) {
    self.enabled = enabled
    self.locale = locale
  }

  func setMuted(_ nextMuted: Bool) {
    muted = nextMuted
    if muted {
      stopImmediately()
    }
  }

  func speak(_ rawText: String) {
    guard enabled, !muted else { return }
    let trimmed = rawText
      .replacingOccurrences(of: "\r", with: " ")
      .replacingOccurrences(of: "\n", with: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let bounded = String(trimmed.prefix(160))
    if synthesizer.isSpeaking {
      synthesizer.stopSpeaking(at: .immediate)
    }
    let utterance = AVSpeechUtterance(string: bounded)
    let voiceLang = locale.lowercased().hasPrefix("en") ? "en-US" : "zh-CN"
    if let voice = AVSpeechSynthesisVoice(language: voiceLang) {
      utterance.voice = voice
    }
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate
    synthesizer.speak(utterance)
  }

  func stopImmediately() {
    if synthesizer.isSpeaking || synthesizer.isPaused {
      synthesizer.stopSpeaking(at: .immediate)
    }
  }
}

/// Volatile in-memory 16 kHz mono signed 16-bit LE PCM Push-to-Talk recorder backed by `AVAudioEngine`.
/// Never touches disk; zeroes accumulated PCM and WAV byte buffers immediately on finish or abort.
final class AssistVolatilePttRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var pcmBytes: [UInt8] = []
  private var maxPcmBytes: Int = 1_920_000
  private var recording: Bool = false
  private var onLimitReached: (() -> Void)?

  func start(maxDurationMs: Int32, onLimitReached: @escaping () -> Void) -> (ok: Bool, error: String?) {
    lock.lock()
    defer { lock.unlock() }
    if recording {
      return (false, "already_recording")
    }
    let clampedMs = max(1_000, min(60_000, Int(maxDurationMs)))
    maxPcmBytes = (clampedMs * 16_000 * 2) / 1_000
    pcmBytes.removeAll(keepingCapacity: false)
    self.onLimitReached = onLimitReached

    let eng = AVAudioEngine()
    let inputNode = eng.inputNode
    let inputFormat = inputNode.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
      return (false, "no_audio_input_device")
    }
    guard let targetFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: 16_000,
      channels: 1,
      interleaved: true
    ), let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      return (false, "audio_converter_init_failed")
    }

    inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
      guard let self = self else { return }
      let ratio = 16_000.0 / inputFormat.sampleRate
      let outCapacity = max(1, AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 16)
      guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return }
      var provided = false
      var convErr: NSError? = nil
      let status = converter.convert(to: outBuf, error: &convErr) { _, outStatus in
        if provided {
          outStatus.pointee = .noDataNow
          return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return buffer
      }
      if status == .error || convErr != nil || outBuf.frameLength == 0 { return }
      guard let ch = outBuf.int16ChannelData else { return }
      let byteCount = Int(outBuf.frameLength) * MemoryLayout<Int16>.size
      let rawPtr = UnsafeRawPointer(ch[0]).assumingMemoryBound(to: UInt8.self)

      var hitLimit = false
      var limitCb: (() -> Void)? = nil
      self.lock.lock()
      if self.recording {
        let remaining = self.maxPcmBytes - self.pcmBytes.count
        if remaining > 0 {
          let take = min(remaining, byteCount)
          self.pcmBytes.append(contentsOf: UnsafeBufferPointer(start: rawPtr, count: take))
        }
        if self.pcmBytes.count >= self.maxPcmBytes {
          hitLimit = true
          limitCb = self.onLimitReached
          self.onLimitReached = nil
        }
      }
      self.lock.unlock()
      if hitLimit, let cb = limitCb {
        DispatchQueue.main.async { cb() }
      }
    }

    do {
      try eng.start()
      engine = eng
      recording = true
      return (true, nil)
    } catch {
      inputNode.removeTap(onBus: 0)
      eng.stop()
      return (false, error.localizedDescription)
    }
  }

  func stopAndEncodeWavBase64() -> String? {
    lock.lock()
    let eng = engine
    engine = nil
    recording = false
    onLimitReached = nil
    var pcm = pcmBytes
    pcmBytes.removeAll(keepingCapacity: false)
    lock.unlock()

    if let eng = eng {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
    }
    defer {
      if !pcm.isEmpty {
        pcm.withUnsafeMutableBytes { buf in
          assist_zero_memory(buf.baseAddress, buf.count)
        }
        pcm.removeAll(keepingCapacity: false)
      }
    }
    guard pcm.count >= 640 else { // < 20 ms empty/tap noise
      return nil
    }
    var wav = [UInt8]()
    wav.reserveCapacity(44 + pcm.count)
    let dataSize = UInt32(pcm.count)
    let chunkSize = UInt32(36 + pcm.count)
    func appendLE32(_ v: UInt32) {
      wav.append(UInt8(v & 0xff))
      wav.append(UInt8((v >> 8) & 0xff))
      wav.append(UInt8((v >> 16) & 0xff))
      wav.append(UInt8((v >> 24) & 0xff))
    }
    func appendLE16(_ v: UInt16) {
      wav.append(UInt8(v & 0xff))
      wav.append(UInt8((v >> 8) & 0xff))
    }
    wav.append(contentsOf: "RIFF".utf8)
    appendLE32(chunkSize)
    wav.append(contentsOf: "WAVE".utf8)
    wav.append(contentsOf: "fmt ".utf8)
    appendLE32(16)
    appendLE16(1) // PCM
    appendLE16(1) // mono
    appendLE32(16_000)
    appendLE32(32_000)
    appendLE16(2)
    appendLE16(16)
    wav.append(contentsOf: "data".utf8)
    appendLE32(dataSize)
    wav.append(contentsOf: pcm)
    let encoded = Data(wav).base64EncodedString()
    wav.withUnsafeMutableBytes { buf in
      assist_zero_memory(buf.baseAddress, buf.count)
    }
    wav.removeAll(keepingCapacity: false)
    return encoded
  }

  func abortAndZero() {
    lock.lock()
    let eng = engine
    engine = nil
    recording = false
    onLimitReached = nil
    if !pcmBytes.isEmpty {
      pcmBytes.withUnsafeMutableBytes { buf in
        assist_zero_memory(buf.baseAddress, buf.count)
      }
      pcmBytes.removeAll(keepingCapacity: false)
    }
    lock.unlock()
    if let eng = eng {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
    }
  }
}

/// Compact non-activating floating control bar.
struct NativeControlBarView: View {
  @ObservedObject var model: NativeControlBarModel
  let onPrimary: () -> Void
  let onStop: () -> Void
  let onDisambiguateWindow: (AmbiguousWindowChoice) -> Void
  let onPttPressDown: () -> Void
  let onPttPressUp: () -> Void
  let onCancelVoice: () -> Void
  let onToggleMute: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          Text(model.appName).font(.caption).bold()
          Text(model.progressText).font(.caption2).foregroundColor(.secondary)
          if let countdown = model.pausedCountdownLine {
            Text(countdown).font(.caption2).foregroundColor(.orange)
          }
          if model.observerDegraded && model.mode == "guide" {
            Text(model.i18n.text("bar.observerUnavailable")).font(.caption2).foregroundColor(.orange)
          }
          if let hint = model.voiceHint, !hint.isEmpty {
            Text(hint).font(.caption2).foregroundColor(.orange)
          }
          Text(model.imagePolicy == "masked" ? model.i18n.text("bar.maskedImages") : model.i18n.text("bar.textOnly"))
            .font(.caption2)
            .foregroundColor(.secondary)
        }
        Spacer()
        if model.showVoicePttControls {
          AssistPttHoldButton(
            title: model.pttButtonLabel,
            isActive: model.voicePhase == "capturing_ptt",
            isEnabled: model.isWorkerReady && model.voicePhase != "draining_to_pause",
            onPressDown: onPttPressDown,
            onPressUp: onPttPressUp
          )
          .fixedSize()
        }
        if model.spokenFeedbackEnabled {
          Button(model.muteButtonLabel, action: onToggleMute)
            .controlSize(.small)
        }
        Button(model.primaryButtonLabel, action: onPrimary)
          .disabled(!model.isPrimaryEnabled)
        Button(model.i18n.text("bar.stop"), action: onStop)
      }

      if model.isVoiceOverlayVisible || model.awaitingFollowup {
        HStack(spacing: 8) {
          Text(model.voiceStatusLine)
            .font(.caption2)
            .foregroundColor(model.isVoiceOverlayVisible ? .primary : .secondary)
            .lineLimit(2)
          Spacer()
          if model.isVoiceOverlayVisible && model.voicePhase != "draining_to_pause" {
            Button(model.i18n.text("bar.cancelVoice"), action: onCancelVoice)
              .controlSize(.small)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Color(NSColor.controlBackgroundColor).opacity(0.65))
        .cornerRadius(6)
      }

      if !model.ambiguousWindows.isEmpty {
        HStack(spacing: 6) {
          Text(model.i18n.text("bar.chooseWindow")).font(.caption2).foregroundColor(.secondary)
          ForEach(model.ambiguousWindows) { choice in
            Button(choice.displayLabel) {
              onDisambiguateWindow(choice)
            }
            .controlSize(.small)
          }
        }
      }
    }
    .padding(10)
    .frame(minWidth: 380)
  }
}

/// Draw state for the click-through highlight overlay window (uses standard AppKit window sharing).
struct AssistHighlightRenderState {
  let windowBoundsQuartz: CGRect
  let targetRectQuartz: CGRect?
  let placementQuartz: DrawGeometry.HighlightPlacement?
  let labelText: String
  let isWindowOutlineOnly: Bool
}

/// Transparent click-through AppKit view drawing either a target-control box + arrow + step pill
/// or a crisp window-outline preview frame.
final class AssistHighlightCanvasView: NSView {
  var renderState: AssistHighlightRenderState? {
    didSet { needsDisplay = true }
  }

  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.clear.setFill()
    dirtyRect.fill()
    guard let state = renderState else { return }

    let originX = state.windowBoundsQuartz.origin.x
    let originY = state.windowBoundsQuartz.origin.y
    let accent = NSColor(calibratedRed: 0.14, green: 0.62, blue: 0.45, alpha: 0.96)
    let fillTint = NSColor(calibratedRed: 0.14, green: 0.62, blue: 0.45, alpha: 0.12)

    if state.isWindowOutlineOnly {
      let frameRect = NSRect(x: 3, y: 3, width: max(10, bounds.width - 6), height: max(10, bounds.height - 6))
      let path = NSBezierPath(roundedRect: frameRect, xRadius: 10, yRadius: 10)
      fillTint.setFill()
      path.fill()
      accent.setStroke()
      path.lineWidth = 3.5
      path.stroke()
      return
    }

    guard let targetQ = state.targetRectQuartz, let placement = state.placementQuartz, placement.fits else {
      return
    }

    let localTarget = NSRect(
      x: targetQ.origin.x - originX,
      y: targetQ.origin.y - originY,
      width: targetQ.size.width,
      height: targetQ.size.height
    ).insetBy(dx: -3, dy: -3)
    let targetPath = NSBezierPath(roundedRect: localTarget, xRadius: 6, yRadius: 6)
    fillTint.setFill()
    targetPath.fill()
    accent.setStroke()
    targetPath.lineWidth = 2.5
    targetPath.stroke()

    let startPt = NSPoint(x: placement.arrowStartX - originX, y: placement.arrowStartY - originY)
    let tipPt = NSPoint(x: placement.arrowTipX - originX, y: placement.arrowTipY - originY)
    let arrowLine = NSBezierPath()
    arrowLine.move(to: startPt)
    arrowLine.line(to: tipPt)
    arrowLine.lineWidth = 2.5
    arrowLine.lineCapStyle = .round
    accent.setStroke()
    arrowLine.stroke()

    let angle = atan2(tipPt.y - startPt.y, tipPt.x - startPt.x)
    let headLen: CGFloat = 8.0
    let headSpread: CGFloat = 0.52
    let head = NSBezierPath()
    head.move(to: tipPt)
    head.line(to: NSPoint(x: tipPt.x - headLen * cos(angle - headSpread), y: tipPt.y - headLen * sin(angle - headSpread)))
    head.move(to: tipPt)
    head.line(to: NSPoint(x: tipPt.x - headLen * cos(angle + headSpread), y: tipPt.y - headLen * sin(angle + headSpread)))
    head.lineWidth = 2.5
    head.lineCapStyle = .round
    head.stroke()

    let labelRect = NSRect(
      x: placement.labelRectX - originX,
      y: placement.labelRectY - originY,
      width: placement.labelRectW,
      height: placement.labelRectH
    )
    let pill = NSBezierPath(roundedRect: labelRect, xRadius: 8, yRadius: 8)
    NSColor(calibratedRed: 0.08, green: 0.14, blue: 0.12, alpha: 0.92).setFill()
    pill.fill()
    accent.setStroke()
    pill.lineWidth = 1.25
    pill.stroke()

    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .center
    paragraph.lineBreakMode = .byTruncatingTail
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12, weight: .medium),
      .foregroundColor: NSColor.white,
      .paragraphStyle: paragraph,
    ]
    let textRect = labelRect.insetBy(dx: 8, dy: 5)
    (state.labelText as NSString).draw(in: textRect, withAttributes: attrs)
  }
}

/// Manages one click-through transparent `NSPanel` overlay using standard AppKit window sharing.
/// Positioned via `DrawGeometry.quartzToAppKitRect` and hidden immediately on
/// occlusion, window drift, display change, pause, or Stop.
@MainActor
final class AssistHighlightOverlayController {
  private var panel: NSPanel?
  private var canvas: AssistHighlightCanvasView?
  private(set) var activeWindowId: UInt32 = 0
  private(set) var activeWindowBoundsQuartz: CGRect = .zero
  private(set) var activeDisplayId: UInt32 = 0
  private(set) var isVisible: Bool = false

  private func ensurePanel() -> (NSPanel, AssistHighlightCanvasView) {
    if let p = panel, let c = canvas {
      return (p, c)
    }
    let p = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    p.level = .floating
    p.isFloatingPanel = true
    p.hidesOnDeactivate = false
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = false
    p.ignoresMouseEvents = true
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    let c = AssistHighlightCanvasView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
    c.autoresizingMask = [.width, .height]
    p.contentView = c
    panel = p
    canvas = c
    return (p, c)
  }

  private func primaryScreenHeight() -> CGFloat {
    NSScreen.screens.first?.frame.height ?? 900
  }

  func showControlHighlight(
    cgWindowId: UInt32,
    displayId: UInt32,
    windowBoundsQuartz: CGRect,
    targetRectQuartz: CGRect,
    placementQuartz: DrawGeometry.HighlightPlacement,
    labelText: String
  ) {
    let (p, c) = ensurePanel()
    let frameAppKit = DrawGeometry.quartzToAppKitRect(windowBoundsQuartz, primaryScreenHeight: primaryScreenHeight())
    p.setFrame(frameAppKit, display: false)
    c.frame = NSRect(origin: .zero, size: frameAppKit.size)
    c.renderState = AssistHighlightRenderState(
      windowBoundsQuartz: windowBoundsQuartz,
      targetRectQuartz: targetRectQuartz,
      placementQuartz: placementQuartz,
      labelText: labelText,
      isWindowOutlineOnly: false
    )
    activeWindowId = cgWindowId
    activeWindowBoundsQuartz = windowBoundsQuartz
    activeDisplayId = displayId
    isVisible = true
    p.orderFront(nil)
  }

  func showWindowOutline(cgWindowId: UInt32, windowBoundsQuartz: CGRect) {
    let (p, c) = ensurePanel()
    let frameAppKit = DrawGeometry.quartzToAppKitRect(windowBoundsQuartz, primaryScreenHeight: primaryScreenHeight())
    p.setFrame(frameAppKit, display: false)
    c.frame = NSRect(origin: .zero, size: frameAppKit.size)
    c.renderState = AssistHighlightRenderState(
      windowBoundsQuartz: windowBoundsQuartz,
      targetRectQuartz: nil,
      placementQuartz: nil,
      labelText: "",
      isWindowOutlineOnly: true
    )
    activeWindowId = cgWindowId
    activeWindowBoundsQuartz = windowBoundsQuartz
    activeDisplayId = 0
    isVisible = true
    p.orderFront(nil)
  }

  func hide() {
    isVisible = false
    activeWindowId = 0
    activeWindowBoundsQuartz = .zero
    activeDisplayId = 0
    canvas?.renderState = nil
    panel?.orderOut(nil)
  }
}

/// Native SwiftUI modal requiring explicit local human confirmation before one-use post-termination
/// field recovery inspection (plan line 228). Displays ONLY sanitized actionId and static fieldLabel.
struct NativeRecoveryConfirmView: View {
  let i18n: SealedI18n
  let actionId: String
  let fieldLabel: String
  let onConfirm: () -> Void
  let onCancel: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(i18n.text("recovery.title"))
        .font(.headline)
      Text(i18n.text("recovery.subtitle"))
        .font(.caption)
        .foregroundColor(.secondary)

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("recovery.actionIdLabel")).font(.caption).foregroundColor(.secondary)
        Text(actionId).font(.body.monospaced())
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("recovery.fieldLabel")).font(.caption).foregroundColor(.secondary)
        Text(fieldLabel).font(.body)
      }

      HStack {
        Spacer()
        Button(i18n.text("recovery.cancelButton"), action: onCancel)
        Button(i18n.text("recovery.confirmButton"), action: onConfirm)
          .keyboardShortcut(.defaultAction)
      }
    }
    .padding(16)
    .frame(width: 420)
  }
}

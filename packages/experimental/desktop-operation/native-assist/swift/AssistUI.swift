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
  @Published var isPaused: Bool = false
  @Published var isWorkerReady: Bool = false
  @Published var progressText: String
  @Published var pausedRemainingSeconds: Int? = nil
  @Published var observerDegraded: Bool = false
  @Published var awaitingStepConfirm: Bool = false
  @Published var ambiguousWindows: [AmbiguousWindowChoice] = []

  init(i18n: SealedI18n, appName: String, mode: String, imagePolicy: String, progressText: String) {
    self.i18n = i18n
    self.appName = appName
    self.mode = mode
    self.imagePolicy = imagePolicy
    self.progressText = progressText
  }

  var primaryButtonLabel: String {
    if isPaused {
      return i18n.text("bar.resume")
    }
    return mode == "edit" ? i18n.text("bar.takeOver") : i18n.text("bar.next")
  }

  var isPrimaryEnabled: Bool {
    if isPaused {
      return isWorkerReady
    }
    return mode == "edit" ? true : isWorkerReady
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
      pausedRemainingSeconds = remainingSeconds
      progressText = i18n.text("bar.inControl")
    } else {
      pausedRemainingSeconds = nil
      progressText = i18n.text(mode == "edit" ? "confirm.modeEdit" : "confirm.modeGuide")
    }
  }
}

/// Compact non-activating floating control bar.
struct NativeControlBarView: View {
  @ObservedObject var model: NativeControlBarModel
  let onPrimary: () -> Void
  let onStop: () -> Void
  let onDisambiguateWindow: (AmbiguousWindowChoice) -> Void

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
          Text(model.imagePolicy == "masked" ? model.i18n.text("bar.maskedImages") : model.i18n.text("bar.textOnly"))
            .font(.caption2)
            .foregroundColor(.secondary)
        }
        Spacer()
        Button(model.primaryButtonLabel, action: onPrimary)
          .disabled(!model.isPrimaryEnabled)
        Button(model.i18n.text("bar.stop"), action: onStop)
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
    .frame(minWidth: 360)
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

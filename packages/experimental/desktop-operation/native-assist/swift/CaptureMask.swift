import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

/// Coordinate-mapped outward-rounded masking, P0 fixture visual-cue selection,
/// exact pixel/layout continuity verification, and ScreenCaptureKit single-window capture.
enum CaptureMask {
  static let p0FixtureBundleId = "dev.octopus.assist.two-window-fixture"
  static let p0FixtureVersion = "1.0"
  static let p0FixtureExeManifestKey = "fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture"
  static let p0FixturePlistManifestKey = "fixture/OctopusTwoWindowFixture.app/Contents/Info.plist"
  static let p0VisualCueIdentifier = "fixture-static-visual-cue"
  static let p0VisualCueRole = "AXImage"

  static let hardMaxCropBytes = 4 * 1024 * 1024
  static let hardMaxCropPixels = 4_194_304
  static let defaultSealedMaxCropBytes = 524_288
  static let defaultSealedMaxCropPixels = 1_048_576
  static let hardMaxWindowCapturePixels = 16_777_216
  static let minVisualCuePoints = 16.0

  private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
  private static let allowedObserveAppKeys: Set<String> = ["op", "imageLimits", "requestId"]
  private static let allowedImageLimitsKeys: Set<String> = ["maxCropBytes", "maxCropPixels"]

  struct EffectiveLaunchImagePolicy: Equatable, Sendable {
    let imagePolicy: String
    let limits: ImageLimits?
  }

  private static func parseStrictBool(_ raw: Any?) -> Bool? {
    guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else {
      return nil
    }
    return num.boolValue
  }

  /// Resolve effective launch image policy and narrowed crop caps by intersecting Host
  /// `LaunchConfig` caps with the sealed `manifest.json` policy ceiling (when present) and
  /// hard helper bounds. Widening above the sealed ceiling or hard bounds is never permitted;
  /// missing/malformed caps or disabled sealed policy fail closed to `"text-only"` with nil caps.
  static func resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: String,
    launchMaxCropBytes: Int?,
    launchMaxCropPixels: Int?,
    manifestData: Data?,
    inSealedAppBundle: Bool
  ) -> EffectiveLaunchImagePolicy {
    let textOnly = EffectiveLaunchImagePolicy(imagePolicy: "text-only", limits: nil)
    guard requestedImagePolicy == "masked" else {
      return textOnly
    }
    guard let launchBytes = launchMaxCropBytes,
          let launchPixels = launchMaxCropPixels,
          launchBytes >= 1,
          launchBytes <= hardMaxCropBytes,
          launchPixels >= 1,
          launchPixels <= hardMaxCropPixels
    else {
      return textOnly
    }

    var sealedBytes = hardMaxCropBytes
    var sealedPixels = hardMaxCropPixels

    if let data = manifestData {
      guard let rootObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return textOnly
      }
      if let rawSealed = rootObj["sealedPolicy"] {
        guard let sealedObj = rawSealed as? [String: Any],
              parseStrictBool(sealedObj["guideEnabled"]) == true,
              parseStrictBool(sealedObj["imageAssistEnabled"]) == true
        else {
          return textOnly
        }
        if let rawBytes = sealedObj["maxCropBytes"] {
          guard let parsedBytes = parseStrictPositiveInt(rawBytes, upperBound: hardMaxCropBytes) else {
            return textOnly
          }
          sealedBytes = parsedBytes
        } else {
          sealedBytes = defaultSealedMaxCropBytes
        }
        if let rawPixels = sealedObj["maxCropPixels"] {
          guard let parsedPixels = parseStrictPositiveInt(rawPixels, upperBound: hardMaxCropPixels) else {
            return textOnly
          }
          sealedPixels = parsedPixels
        } else {
          sealedPixels = defaultSealedMaxCropPixels
        }
      } else if inSealedAppBundle {
        /* Inside a sealed `.app`, missing `sealedPolicy` defaults to strict default-off. */
        return textOnly
      }
    } else if inSealedAppBundle {
      return textOnly
    }

    let effBytes = min(launchBytes, sealedBytes)
    let effPixels = min(launchPixels, sealedPixels)
    guard effBytes >= 1, effBytes <= hardMaxCropBytes, effPixels >= 1, effPixels <= hardMaxCropPixels else {
      return textOnly
    }
    return EffectiveLaunchImagePolicy(
      imagePolicy: "masked",
      limits: ImageLimits(maxCropBytes: effBytes, maxCropPixels: effPixels)
    )
  }

  /// Apply effective launch image policy and narrowed crop caps to the authenticated
  /// `launch_ticket` dictionary using exact Worker field names (`imagePolicy`, `maxCropBytes`, `maxCropPixels`).
  static func applyLaunchImagePolicyToTicket(
    _ ticket: inout [String: Any],
    resolved: EffectiveLaunchImagePolicy
  ) {
    ticket["imagePolicy"] = resolved.imagePolicy
    if resolved.imagePolicy == "masked", let limits = resolved.limits {
      ticket["maxCropBytes"] = limits.maxCropBytes
      ticket["maxCropPixels"] = limits.maxCropPixels
    } else {
      ticket.removeValue(forKey: "maxCropBytes")
      ticket.removeValue(forKey: "maxCropPixels")
    }
  }

  struct MaskRect: Codable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let reason: String
  }

  struct RectSpec: Codable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var cgRect: CGRect {
      CGRect(x: x, y: y, width: width, height: height)
    }

    var isValidPositive: Bool {
      x.isFinite && y.isFinite && width.isFinite && height.isFinite && width > 0 && height > 0
    }
  }

  struct CaptureTransform: Codable, Sendable {
    let windowOriginX: Double
    let windowOriginY: Double
    let contentOriginOffsetX: Double
    let contentOriginOffsetY: Double
    let pointPixelScale: Double
    let cropOriginX: Double
    let cropOriginY: Double
    let outputWidth: Int
    let outputHeight: Int
  }

  struct MaskAlignmentResult: Codable {
    let ok: Bool
    let maskedCount: Int
    let exposedPatternPixels: Int
    let unmappableRejected: Bool
    let outputBytes: Int
    let error: String?
  }

  struct ImageLimits: Equatable, Sendable {
    let maxCropBytes: Int
    let maxCropPixels: Int
  }

  enum ObserveAppRequestDecision: Equatable, Sendable {
    case rejectForbidden(error: String)
    case textOnly
    case captureAllowed(limits: ImageLimits)
  }

  struct VisualCueCandidate: Codable, Sendable {
    let identifier: String
    let role: String
    let subrole: String
    let bounds: RectSpec
  }

  struct WindowVisualCandidate: Codable, Sendable {
    let windowIndex: Int
    let cgWindowId: UInt32
    let title: String
    let document: String
    let windowBounds: RectSpec
    let enumerationComplete: Bool
    let unknownChildEncountered: Bool
    let missingMaskGeometry: Bool
    let hasSheetsOrOverlays: Bool
    let layoutDigest: String
    let layoutRevision: String
    let visualCues: [VisualCueCandidate]
    let maskRects: [MaskRect]
  }

  struct SelectedCropPlan: Sendable {
    let windowIndex: Int
    let cgWindowId: UInt32
    let title: String
    let document: String
    let layoutDigest: String
    let layoutRevision: String
    let windowBounds: CGRect
    let cropGlobalRect: CGRect
    let maskRects: [MaskRect]
  }

  struct CapturedWindowFrame {
    let image: CGImage
    let scWindowFrame: CGRect
    let contentRect: CGRect
    let pointPixelScale: Double
  }

  struct MaskedViewOutput: Sendable {
    let windowIndex: Int
    let revocationSeq: UInt64
    let width: Int
    let height: Int
    let pngData: Data
  }

  struct FixtureIdentityVerification: Sendable {
    let ok: Bool
    let cdHash: String
  }

  struct WindowValidationResult: Sendable {
    let ok: Bool
    let displayId: UInt32
    let pointPixelScale: Double
    let layoutDigest: String
    let layoutRevision: String
    let windowBounds: CGRect
  }

  struct CapturePipelineDependencies {
    let isOsSupported: () -> Bool
    let checkPermissions: () -> (accessibility: Bool, screenRecording: Bool)
    let isActiveAndUnrevoked: (UInt64) -> Bool
    let verifyTargetFixtureIdentity: () -> FixtureIdentityVerification
    let validateWindowForCapture: (SelectedCropPlan, UInt32, String, String) -> WindowValidationResult
    let captureRawWindow: (SelectedCropPlan, UInt32, UInt64, @escaping @Sendable () -> Bool) -> CapturedWindowFrame?
  }

  struct FinalAuthoritySnapshot: Sendable {
    let grantActive: Bool
    let hardStopped: Bool
    let currentRevocationSeq: UInt64
  }

  enum ObserveAppDispatchOutcome: Equatable, Sendable {
    case sentMasked
    case sentTextOnly
    case sentTextFallback
    case sentRevoked
    case droppedStopped
    case sendFailed
  }

  private static func isCanonicalPositiveDecimal(_ s: String, maxDigits: Int = 20) -> Bool {
    guard !s.isEmpty, s.count <= maxDigits, let first = s.first, first >= "1", first <= "9" else {
      return false
    }
    return s.allSatisfy { $0 >= "0" && $0 <= "9" }
  }

  /// Validate canonical positive UInt64 fixture layout revision `"<windowIncarnation>:<monotonicLayoutSeq>"`.
  static func isValidLayoutRevision(_ raw: String) -> Bool {
    let parts = raw.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return false }
    let incStr = String(parts[0])
    let seqStr = String(parts[1])
    guard isCanonicalPositiveDecimal(incStr), isCanonicalPositiveDecimal(seqStr),
          let inc = UInt64(incStr), inc > 0,
          let seq = UInt64(seqStr), seq > 0
    else { return false }
    return true
  }

  private static let maxSafeJsonInt = 9_007_199_254_740_991

  /// Parse a JSON numeric value strictly as an exact positive safe integer within
  /// `[1, min(upperBound, 2^53 - 1)]` without relying on IEEE-754 Double rounding.
  /// Rejects booleans, non-numbers, preserved decimal fractions in `NSDecimalNumber`,
  /// float `CFNumber` values, scientific notation, non-finite values, leading zeros,
  /// negatives, and overflowing/unsafe values without ever trapping.
  static func parseStrictPositiveInt(_ raw: Any?, upperBound: Int) -> Int? {
    guard upperBound >= 1, let num = raw as? NSNumber else { return nil }
    if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
    if !(num is NSDecimalNumber) && CFNumberIsFloatType(num) { return nil }
    let effectiveUpper = min(upperBound, maxSafeJsonInt)
    let canonicalStr = num.stringValue
    guard isCanonicalPositiveDecimal(canonicalStr),
          let exact = Int(canonicalStr),
          exact >= 1,
          exact <= effectiveUpper,
          num.int64Value == Int64(exact)
    else { return nil }
    return exact
  }

  private static func checkedPixelProduct(_ w: Int, _ h: Int, maxPixels: Int) -> Int? {
    guard w > 0, h > 0, maxPixels >= 1 else { return nil }
    let (product, overflow) = w.multipliedReportingOverflow(by: h)
    guard !overflow, product > 0, product <= maxPixels else { return nil }
    return product
  }

  static func rectExactEqual(_ a: CGRect, _ b: CGRect) -> Bool {
    a.origin.x == b.origin.x
      && a.origin.y == b.origin.y
      && a.size.width == b.size.width
      && a.size.height == b.size.height
  }

  /// Validate authenticated `observe_app` request keys and optional narrowing `imageLimits`.
  /// - Rejects any unknown/forbidden targeting keys (e.g. `path`, `windowId`, `target`, `cropRect`, `reuseView`) with zero side effects.
  /// - Falls back to `.textOnly` whenever `effectiveImagePolicy != "masked"`, LaunchConfig caps are missing/invalid,
  ///   or `imageLimits` is absent, malformed, non-integer, non-positive, overflowing, or widens LaunchConfig caps.
  static func validateObserveAppRequest(
    reqObj: [String: Any],
    launchMaxCropBytes: Int?,
    launchMaxCropPixels: Int?,
    effectiveImagePolicy: String
  ) -> ObserveAppRequestDecision {
    for key in reqObj.keys {
      if !allowedObserveAppKeys.contains(key) {
        return .rejectForbidden(error: "forbidden_observe_app_parameter")
      }
    }
    if let rawReqId = reqObj["requestId"],
       parseStrictPositiveInt(rawReqId, upperBound: Int.max) == nil {
      return .rejectForbidden(error: "forbidden_observe_app_parameter")
    }
    guard effectiveImagePolicy == "masked" else {
      return .textOnly
    }
    guard let launchBytes = launchMaxCropBytes,
          let launchPixels = launchMaxCropPixels,
          launchBytes >= 1,
          launchBytes <= hardMaxCropBytes,
          launchPixels >= 1,
          launchPixels <= hardMaxCropPixels
    else {
      return .textOnly
    }
    guard let rawLimits = reqObj["imageLimits"] as? [String: Any] else {
      return .textOnly
    }
    guard Set(rawLimits.keys) == allowedImageLimitsKeys,
          let reqBytes = parseStrictPositiveInt(rawLimits["maxCropBytes"], upperBound: hardMaxCropBytes),
          let reqPixels = parseStrictPositiveInt(rawLimits["maxCropPixels"], upperBound: hardMaxCropPixels)
    else {
      return .textOnly
    }
    /* Reject widening: request caps may narrow but never elevate LaunchConfig caps. */
    guard reqBytes <= launchBytes, reqPixels <= launchPixels else {
      return .textOnly
    }
    return .captureAllowed(limits: ImageLimits(maxCropBytes: reqBytes, maxCropPixels: reqPixels))
  }

  private static func parseRectSpec(_ dict: [String: Any]?) -> RectSpec? {
    guard let dict = dict,
          let x = (dict["x"] as? NSNumber)?.doubleValue,
          let y = (dict["y"] as? NSNumber)?.doubleValue,
          let w = (dict["width"] as? NSNumber)?.doubleValue,
          let h = (dict["height"] as? NSNumber)?.doubleValue
    else { return nil }
    let spec = RectSpec(x: x, y: y, width: w, height: h)
    return spec.isValidPositive ? spec : nil
  }

  /// Extract private `_visualAudit` metadata from raw AX observation windows and strip all
  /// capture-only fields (`_visualAudit`, `maskRects`) before windows cross into Node.
  static func extractVisualCandidatesAndSanitizeWindows(
    rawWindows: [[String: Any]]
  ) -> (sanitizedWindows: [[String: Any]], candidates: [WindowVisualCandidate]) {
    var sanitized: [[String: Any]] = []
    var candidates: [WindowVisualCandidate] = []
    sanitized.reserveCapacity(rawWindows.count)

    for raw in rawWindows {
      var cleanWin = raw
      let audit = cleanWin.removeValue(forKey: "_visualAudit") as? [String: Any]
      _ = cleanWin.removeValue(forKey: "maskRects")
      sanitized.append(cleanWin)

      guard let audit = audit,
            let winIdx = (raw["windowIndex"] as? NSNumber)?.intValue,
            let winBounds = parseRectSpec(raw["bounds"] as? [String: Any])
      else { continue }

      let cgWindowId = (audit["cgWindowId"] as? NSNumber)?.uint32Value ?? 0
      let enumerationComplete = (audit["enumerationComplete"] as? Bool) ?? false
      let unknownChildEncountered = (audit["unknownChildEncountered"] as? Bool) ?? true
      let missingMaskGeometry = (audit["missingMaskGeometry"] as? Bool) ?? true
      let hasSheetsOrOverlays = (audit["hasSheetsOrOverlays"] as? Bool) ?? true
      let layoutDigest = (audit["layoutDigest"] as? String) ?? ""
      let layoutRevision = (audit["layoutRevision"] as? String) ?? ""
      let title = (raw["title"] as? String) ?? ""
      let document = (raw["document"] as? String) ?? ""

      var cues: [VisualCueCandidate] = []
      if let rawCues = audit["visualCues"] as? [[String: Any]] {
        for c in rawCues {
          guard let cid = c["identifier"] as? String,
                let crole = c["role"] as? String,
                let cbounds = parseRectSpec(c["bounds"] as? [String: Any])
          else { continue }
          let csub = (c["subrole"] as? String) ?? ""
          cues.append(VisualCueCandidate(identifier: cid, role: crole, subrole: csub, bounds: cbounds))
        }
      }

      var masks: [MaskRect] = []
      if let rawMasks = audit["visualMaskRects"] as? [[String: Any]] {
        for m in rawMasks {
          guard let rect = parseRectSpec(m),
                let reason = m["reason"] as? String
          else {
            masks.append(MaskRect(x: .nan, y: .nan, width: 0, height: 0, reason: "malformed"))
            continue
          }
          masks.append(MaskRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height, reason: reason))
        }
      }

      candidates.append(WindowVisualCandidate(
        windowIndex: winIdx,
        cgWindowId: cgWindowId,
        title: title,
        document: document,
        windowBounds: winBounds,
        enumerationComplete: enumerationComplete,
        unknownChildEncountered: unknownChildEncountered,
        missingMaskGeometry: missingMaskGeometry,
        hasSheetsOrOverlays: hasSheetsOrOverlays,
        layoutDigest: layoutDigest,
        layoutRevision: layoutRevision,
        visualCues: cues,
        maskRects: masks
      ))
    }

    return (sanitized, candidates)
  }

  /// Select the single unambiguous P0 static visual cue crop when sanitized text is insufficient.
  /// Requires `scopeComplete == true` (no unreadable/unresolved sibling window during enumeration)
  /// and checks completeness + canonical `AXOctopusLayoutRevision` on ALL in-scope windows before
  /// skipping any cue-less window. Never falls back to whole-window capture.
  static func selectEligibleVisualCrop(
    windows: [WindowVisualCandidate],
    scopeComplete: Bool = true
  ) -> SelectedCropPlan? {
    guard scopeComplete else { return nil }
    var selected: SelectedCropPlan? = nil

    for w in windows {
      /* Verify completeness and valid monotonic layout revision on EVERY in-scope window before skipping cue-less windows. */
      guard w.windowIndex >= 0,
            w.enumerationComplete,
            !w.unknownChildEncountered,
            !w.missingMaskGeometry,
            !w.hasSheetsOrOverlays,
            w.windowBounds.isValidPositive,
            isValidLayoutRevision(w.layoutRevision)
      else {
        return nil
      }

      guard !w.visualCues.isEmpty else { continue }
      guard w.cgWindowId != 0,
            !w.layoutDigest.isEmpty,
            w.visualCues.count == 1
      else {
        return nil
      }

      let cue = w.visualCues[0]
      guard cue.role == p0VisualCueRole,
            cue.identifier == p0VisualCueIdentifier,
            cue.subrole.isEmpty || cue.subrole == "AXStaticVisualCue",
            cue.bounds.isValidPositive,
            cue.bounds.width >= minVisualCuePoints,
            cue.bounds.height >= minVisualCuePoints
      else {
        return nil
      }

      let winRect = w.windowBounds.cgRect
      let cueRect = cue.bounds.cgRect
      /* Exact containment inside window bounds with zero slack. */
      guard winRect.contains(cueRect) else { return nil }

      /* No generic whole-window fallback: cue must be strictly smaller than the full window. */
      guard cueRect.width < winRect.width || cueRect.height < winRect.height else {
        return nil
      }

      /* Validate every collected mask rect lies within the observed window bounds (zero drift slack). */
      for m in w.maskRects {
        guard m.x.isFinite, m.y.isFinite, m.width.isFinite, m.height.isFinite,
              m.width > 0, m.height > 0
        else { return nil }
        let mr = CGRect(x: m.x, y: m.y, width: m.width, height: m.height)
        guard winRect.intersects(mr) else { return nil }
      }

      /* Reject ambiguity across multiple windows having visual cues. */
      if selected != nil { return nil }

      selected = SelectedCropPlan(
        windowIndex: w.windowIndex,
        cgWindowId: w.cgWindowId,
        title: w.title,
        document: w.document,
        layoutDigest: w.layoutDigest,
        layoutRevision: w.layoutRevision,
        windowBounds: winRect,
        cropGlobalRect: cueRect,
        maskRects: w.maskRects
      )
    }

    return selected
  }

  /// Map a global AX point rect into output pixel coordinates, rounding strictly outward
  /// and clipping to `[0, outputWidth] x [0, outputHeight]`. Returns nil if transform or
  /// rect is invalid or fails to intersect the output frame.
  static func mapGlobalAxRectToPixels(rect: MaskRect, transform: CaptureTransform) -> CGRect? {
    guard transform.pointPixelScale.isFinite,
          transform.pointPixelScale > 0,
          transform.windowOriginX.isFinite,
          transform.windowOriginY.isFinite,
          transform.contentOriginOffsetX.isFinite,
          transform.contentOriginOffsetY.isFinite,
          transform.cropOriginX.isFinite,
          transform.cropOriginY.isFinite,
          transform.outputWidth > 0,
          transform.outputHeight > 0,
          rect.x.isFinite,
          rect.y.isFinite,
          rect.width.isFinite,
          rect.height.isFinite,
          rect.width > 0,
          rect.height > 0
    else { return nil }

    let localMinX = (rect.x - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMinY = (rect.y - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale
    let localMaxX = (rect.x + rect.width - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMaxY = (rect.y + rect.height - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale

    /* Reject any mask rect whose mapped coordinates fall completely outside the captured image. */
    if localMaxX <= 0.0 || localMaxY <= 0.0
      || localMinX >= Double(transform.outputWidth)
      || localMinY >= Double(transform.outputHeight)
    {
      return nil
    }

    /* Round outward so fractional crops / mixed DPI never expose edge pixels. */
    let outMinX = max(0.0, floor(localMinX))
    let outMinY = max(0.0, floor(localMinY))
    let outMaxX = min(Double(transform.outputWidth), ceil(localMaxX))
    let outMaxY = min(Double(transform.outputHeight), ceil(localMaxY))

    if outMaxX <= outMinX || outMaxY <= outMinY {
      return nil
    }
    return CGRect(x: outMinX, y: outMinY, width: outMaxX - outMinX, height: outMaxY - outMinY)
  }

  /// Map a global AX visual-cue crop rect into pixel coordinates, rounding strictly INWARD
  /// and clipping to `[0, outputWidth] x [0, outputHeight]` so outside neighbor pixels never leak in.
  static func mapGlobalAxCropRectInward(rect: CGRect, transform: CaptureTransform) -> CGRect? {
    guard transform.pointPixelScale.isFinite,
          transform.pointPixelScale > 0,
          transform.windowOriginX.isFinite,
          transform.windowOriginY.isFinite,
          transform.contentOriginOffsetX.isFinite,
          transform.contentOriginOffsetY.isFinite,
          transform.cropOriginX.isFinite,
          transform.cropOriginY.isFinite,
          transform.outputWidth > 0,
          transform.outputHeight > 0,
          rect.origin.x.isFinite,
          rect.origin.y.isFinite,
          rect.size.width.isFinite,
          rect.size.height.isFinite,
          rect.size.width > 0,
          rect.size.height > 0
    else { return nil }

    let localMinX = (Double(rect.origin.x) - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMinY = (Double(rect.origin.y) - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale
    let localMaxX = (Double(rect.origin.x + rect.size.width) - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMaxY = (Double(rect.origin.y + rect.size.height) - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale

    let inMinX = max(0.0, ceil(localMinX))
    let inMinY = max(0.0, ceil(localMinY))
    let inMaxX = min(Double(transform.outputWidth), floor(localMaxX))
    let inMaxY = min(Double(transform.outputHeight), floor(localMaxY))

    if inMaxX <= inMinX || inMaxY <= inMinY {
      return nil
    }
    return CGRect(x: inMinX, y: inMinY, width: inMaxX - inMinX, height: inMaxY - inMinY)
  }

  /// Apply opaque masks in private memory before any resize or encoding.
  /// FAILS CLOSED (returns nil) if ANY required mask rect cannot be mapped accurately onto the image
  /// or if `shouldContinue` signals revocation/timeout.
  static func applyMasksToImage(
    image: CGImage,
    maskRects: [MaskRect],
    transform: CaptureTransform,
    shouldContinue: () -> Bool = { true }
  ) -> (maskedImage: CGImage, maskedCount: Int)? {
    guard shouldContinue() else { return nil }
    let w = image.width
    let h = image.height
    guard w == transform.outputWidth, h == transform.outputHeight else {
      return nil
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    ctx.setFillColor(red: 0.08, green: 0.09, blue: 0.11, alpha: 1.0)

    var applied = 0
    for rect in maskRects {
      guard shouldContinue() else { return nil }
      /* Fail closed: never skip an unmappable mask rect (shifted origin / stale geometry -> discard image!). */
      guard let px = mapGlobalAxRectToPixels(rect: rect, transform: transform) else {
        return nil
      }
      /* CoreGraphics Y origin is bottom-left; AX global Y origin is top-left. */
      let flippedY = Double(h) - (px.origin.y + px.size.height)
      ctx.fill(CGRect(x: px.origin.x, y: flippedY, width: px.size.width, height: px.size.height))
      applied += 1
    }

    guard applied == maskRects.count, shouldContinue() else {
      return nil
    }
    guard let out = ctx.makeImage() else { return nil }
    return (out, applied)
  }

  static func encodePNG(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
      return nil
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
  }

  static func verifyDecodedPNG(_ pngData: Data, expectedWidth: Int, expectedHeight: Int) -> Bool {
    guard pngData.count >= pngSignature.count else { return false }
    let header = [UInt8](pngData.prefix(pngSignature.count))
    guard header == pngSignature else { return false }
    guard let src = CGImageSourceCreateWithData(pngData as CFData, nil),
          let decoded = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else { return false }
    return decoded.width == expectedWidth && decoded.height == expectedHeight
  }

  /// Check whether at least one pixel inside `cropPx` remains uncovered by `maskedPxRects`.
  /// Aborts promptly when `shouldContinue()` becomes false.
  private static func hasUnmaskedUsefulPixels(
    cropPx: CGRect,
    maskedPxRects: [CGRect],
    shouldContinue: () -> Bool
  ) -> Bool {
    guard shouldContinue() else { return false }
    let x0 = Int(cropPx.origin.x)
    let y0 = Int(cropPx.origin.y)
    let cw = Int(cropPx.size.width)
    let ch = Int(cropPx.size.height)
    guard cw > 0, ch > 0 else { return false }

    var clipped: [CGRect] = []
    for m in maskedPxRects {
      let inter = m.intersection(cropPx)
      if !inter.isNull && inter.width > 0 && inter.height > 0 {
        if inter.origin.x <= cropPx.origin.x
            && inter.origin.y <= cropPx.origin.y
            && inter.maxX >= cropPx.maxX
            && inter.maxY >= cropPx.maxY {
          return false
        }
        clipped.append(inter)
      }
    }
    if clipped.isEmpty { return true }

    for py in y0..<(y0 + ch) {
      if !shouldContinue() { return false }
      let cy = Double(py) + 0.5
      for px in x0..<(x0 + cw) {
        let cx = Double(px) + 0.5
        let pt = CGPoint(x: cx, y: cy)
        var covered = false
        for r in clipped {
          if r.contains(pt) {
            covered = true
            break
          }
        }
        if !covered { return true }
      }
    }
    return false
  }

  /// Private-memory frame processing: enforce EXACT zero-tolerance window/content/scale/output-size
  /// alignment, apply outward-rounded masks to ALL protected rects first, crop inward strictly to
  /// the allowlisted visual cue, encode PNG, enforce byte/pixel limits, and re-decode PNG to verify
  /// integrity and exact dimensions. Aborts promptly if `shouldContinue()` becomes false.
  static func processCapturedFrame(
    frame: CapturedWindowFrame,
    expectedWindowBounds: CGRect,
    expectedDisplayId: UInt32,
    capturedDisplayId: UInt32,
    expectedPointPixelScale: Double,
    cropGlobalRect: CGRect,
    maskRects: [MaskRect],
    maxPixels: Int,
    maxBytes: Int,
    shouldContinue: () -> Bool = { true }
  ) -> (width: Int, height: Int, pngData: Data)? {
    guard shouldContinue(),
          maxPixels >= 1,
          maxPixels <= hardMaxCropPixels,
          maxBytes >= 1,
          maxBytes <= hardMaxCropBytes,
          expectedDisplayId != 0,
          capturedDisplayId == expectedDisplayId,
          expectedPointPixelScale.isFinite,
          expectedPointPixelScale > 0,
          frame.pointPixelScale.isFinite,
          frame.pointPixelScale > 0,
          frame.pointPixelScale == expectedPointPixelScale,
          frame.contentRect.origin.x.isFinite,
          frame.contentRect.origin.y.isFinite,
          frame.contentRect.size.width.isFinite,
          frame.contentRect.size.height.isFinite,
          frame.contentRect.origin.x >= 0,
          frame.contentRect.origin.y >= 0,
          frame.contentRect.size.width > 0,
          frame.contentRect.size.height > 0
    else { return nil }

    /* Zero tolerance: reject ANY window movement or resize (including subpixel or 1pt drift). */
    guard rectExactEqual(frame.scWindowFrame, expectedWindowBounds) else {
      return nil
    }
    guard frame.contentRect.maxX <= frame.scWindowFrame.size.width,
          frame.contentRect.maxY <= frame.scWindowFrame.size.height
    else { return nil }

    /* Zero pixel-dimension drift: captured output width/height MUST exactly match contentRect * scale. */
    guard let exactW = Int(exactly: Double(frame.contentRect.size.width) * frame.pointPixelScale),
          let exactH = Int(exactly: Double(frame.contentRect.size.height) * frame.pointPixelScale),
          frame.image.width == exactW,
          frame.image.height == exactH,
          checkedPixelProduct(exactW, exactH, maxPixels: hardMaxWindowCapturePixels) != nil
    else { return nil }

    let fullTransform = CaptureTransform(
      windowOriginX: Double(frame.scWindowFrame.origin.x),
      windowOriginY: Double(frame.scWindowFrame.origin.y),
      contentOriginOffsetX: Double(frame.contentRect.origin.x),
      contentOriginOffsetY: Double(frame.contentRect.origin.y),
      pointPixelScale: frame.pointPixelScale,
      cropOriginX: 0,
      cropOriginY: 0,
      outputWidth: frame.image.width,
      outputHeight: frame.image.height
    )

    let contentGlobalRect = CGRect(
      x: frame.scWindowFrame.origin.x + frame.contentRect.origin.x,
      y: frame.scWindowFrame.origin.y + frame.contentRect.origin.y,
      width: frame.contentRect.size.width,
      height: frame.contentRect.size.height
    )
    /* Visual cue crop MUST lie strictly within the captured content rect (zero slack). */
    guard contentGlobalRect.contains(cropGlobalRect) else {
      return nil
    }

    var contentMaskRects: [MaskRect] = []
    var mappedMaskPx: [CGRect] = []
    contentMaskRects.reserveCapacity(maskRects.count)
    mappedMaskPx.reserveCapacity(maskRects.count)
    for rect in maskRects {
      guard shouldContinue(),
            rect.x.isFinite, rect.y.isFinite, rect.width.isFinite, rect.height.isFinite,
            rect.width > 0, rect.height > 0
      else { return nil }
      let mr = CGRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
      /* Fail closed on any shifted/out-of-window mask rect (zero drift slack). */
      guard frame.scWindowFrame.intersects(mr) else { return nil }
      if contentGlobalRect.intersects(mr) {
        guard let px = mapGlobalAxRectToPixels(rect: rect, transform: fullTransform) else {
          return nil
        }
        contentMaskRects.append(rect)
        mappedMaskPx.append(px)
      }
    }

    guard let cropPx = mapGlobalAxCropRectInward(rect: cropGlobalRect, transform: fullTransform) else {
      return nil
    }
    let cropW = Int(cropPx.size.width)
    let cropH = Int(cropPx.size.height)
    guard checkedPixelProduct(cropW, cropH, maxPixels: maxPixels) != nil else {
      return nil
    }
    guard hasUnmaskedUsefulPixels(cropPx: cropPx, maskedPxRects: mappedMaskPx, shouldContinue: shouldContinue) else {
      return nil
    }

    /* Mask ALL protected/editable/secure/dynamic/ambiguous/interactive rects intersecting content BEFORE cropping or encoding. */
    guard let (maskedFull, appliedCount) = applyMasksToImage(
      image: frame.image,
      maskRects: contentMaskRects,
      transform: fullTransform,
      shouldContinue: shouldContinue
    ), appliedCount == contentMaskRects.count, shouldContinue() else {
      return nil
    }

    /* CGImage.cropping(to:) uses top-left pixel origin, matching AX global Y direction. */
    guard let cropped = maskedFull.cropping(to: cropPx),
          cropped.width == cropW,
          cropped.height == cropH,
          checkedPixelProduct(cropped.width, cropped.height, maxPixels: maxPixels) != nil,
          shouldContinue()
    else { return nil }

    guard let png = encodePNG(cropped),
          png.count > pngSignature.count,
          png.count <= maxBytes,
          shouldContinue(),
          verifyDecodedPNG(png, expectedWidth: cropW, expectedHeight: cropH),
          shouldContinue()
    else { return nil }

    return (cropW, cropH, png)
  }

  /// Final pre-dispatch handoff gate for `observe_app` replies.
  /// Runs slow permission checks BEFORE taking a fresh authority/sequence/deadline snapshot
  /// directly before submission, so Pause/Stop/ownership-loss/seq-advance occurring DURING
  /// the last permission check can NEVER publish obsolete masked bytes. Permission loss alone
  /// under an active unchanged grant preserves the text-only fallback cleanly.
  static func dispatchObserveAppReply(
    textOnlyData: Data,
    maskedData: Data?,
    expectedRevocationSeq: UInt64,
    snapshotAuthority: () -> FinalAuthoritySnapshot,
    checkPermissions: () -> Bool,
    buildRevokedData: (UInt64) -> Data,
    sendData: (Data) -> Bool
  ) -> ObserveAppDispatchOutcome {
    let pre = snapshotAuthority()
    if !pre.grantActive || pre.currentRevocationSeq != expectedRevocationSeq {
      if pre.hardStopped {
        return .droppedStopped
      }
      let revData = buildRevokedData(pre.currentRevocationSeq)
      let afterBuild = snapshotAuthority()
      if afterBuild.hardStopped { return .droppedStopped }
      return sendData(revData) ? .sentRevoked : .sendFailed
    }
    if let masked = maskedData {
      /* Perform synchronous permission check first, THEN take a fresh authority snapshot! */
      let permsOk = checkPermissions()
      let post = snapshotAuthority()
      if !post.grantActive || post.currentRevocationSeq != expectedRevocationSeq {
        if post.hardStopped {
          return .droppedStopped
        }
        let revData = buildRevokedData(post.currentRevocationSeq)
        let afterBuild = snapshotAuthority()
        if afterBuild.hardStopped { return .droppedStopped }
        return sendData(revData) ? .sentRevoked : .sendFailed
      }
      if !permsOk {
        /* Grant and sequence remain active after permission check; fall back to text-only reply. */
        return sendData(textOnlyData) ? .sentTextFallback : .sendFailed
      }
      return sendData(masked) ? .sentMasked : .sendFailed
    }
    return sendData(textOnlyData) ? .sentTextOnly : .sendFailed
  }

  /// Deterministic injectable pipeline for P0 masked visual-cue delivery.
  /// Enforces OS support, active non-revoked grant, permissions, target fixture identity (including
  /// CDHash stability), single-cue selection across complete in-scope windows, pre- and post-capture
  /// exact window/display/scale/child-layout/monotonic-revision continuity, private-memory masking/cropping, and PNG decode.
  static func captureEligibleMaskedView(
    candidates: [WindowVisualCandidate],
    scopeComplete: Bool = true,
    limits: ImageLimits,
    expectedRevocationSeq: UInt64,
    captureDeadlineNs: UInt64,
    deps: CapturePipelineDependencies
  ) -> MaskedViewOutput? {
    guard expectedRevocationSeq > 0,
          scopeComplete,
          deps.isOsSupported(),
          deps.isActiveAndUnrevoked(expectedRevocationSeq)
    else { return nil }

    let prePerms = deps.checkPermissions()
    guard prePerms.accessibility && prePerms.screenRecording else { return nil }

    let preIdentity = deps.verifyTargetFixtureIdentity()
    guard preIdentity.ok, !preIdentity.cdHash.isEmpty else { return nil }

    guard let plan = selectEligibleVisualCrop(windows: candidates, scopeComplete: scopeComplete) else {
      return nil
    }

    let preWin = deps.validateWindowForCapture(plan, 0, plan.layoutDigest, plan.layoutRevision)
    guard preWin.ok,
          preWin.displayId != 0,
          preWin.pointPixelScale.isFinite,
          preWin.pointPixelScale > 0,
          rectExactEqual(preWin.windowBounds, plan.windowBounds),
          !preWin.layoutDigest.isEmpty,
          preWin.layoutDigest == plan.layoutDigest,
          isValidLayoutRevision(preWin.layoutRevision),
          preWin.layoutRevision == plan.layoutRevision
    else { return nil }

    guard deps.isActiveAndUnrevoked(expectedRevocationSeq) else { return nil }

    let stillActive: @Sendable () -> Bool = {
      deps.isActiveAndUnrevoked(expectedRevocationSeq)
    }
    guard let rawFrame = deps.captureRawWindow(plan, preWin.displayId, captureDeadlineNs, stillActive) else {
      return nil
    }

    /* Post-capture revalidation BEFORE processing or returning any bytes. */
    guard deps.isActiveAndUnrevoked(expectedRevocationSeq) else { return nil }

    let postPerms = deps.checkPermissions()
    guard postPerms.accessibility && postPerms.screenRecording else { return nil }

    let postIdentity = deps.verifyTargetFixtureIdentity()
    guard postIdentity.ok, postIdentity.cdHash == preIdentity.cdHash else { return nil }

    let postWin = deps.validateWindowForCapture(plan, preWin.displayId, plan.layoutDigest, plan.layoutRevision)
    guard postWin.ok,
          postWin.displayId == preWin.displayId,
          postWin.pointPixelScale == preWin.pointPixelScale,
          rectExactEqual(postWin.windowBounds, preWin.windowBounds),
          postWin.layoutDigest == plan.layoutDigest,
          isValidLayoutRevision(postWin.layoutRevision),
          postWin.layoutRevision == preWin.layoutRevision
    else { return nil }

    guard let processed = processCapturedFrame(
      frame: rawFrame,
      expectedWindowBounds: preWin.windowBounds,
      expectedDisplayId: preWin.displayId,
      capturedDisplayId: postWin.displayId,
      expectedPointPixelScale: preWin.pointPixelScale,
      cropGlobalRect: plan.cropGlobalRect,
      maskRects: plan.maskRects,
      maxPixels: limits.maxCropPixels,
      maxBytes: limits.maxCropBytes,
      shouldContinue: stillActive
    ) else { return nil }

    guard deps.isActiveAndUnrevoked(expectedRevocationSeq) else { return nil }

    return MaskedViewOutput(
      windowIndex: plan.windowIndex,
      revocationSeq: expectedRevocationSeq,
      width: processed.width,
      height: processed.height,
      pngData: processed.pngData
    )
  }

  /// Verify live P0 disposable fixture process identity (`dev.octopus.assist.two-window-fixture` v1.0),
  /// exact sealed executable path, original process birth time, and fixture signing identity
  /// (never substituting carrier team ID for fixture signing team).
  static func verifyLiveP0FixtureIdentity(
    targetPid: Int32,
    expectedStartSec: UInt64,
    expectedStartUsec: UInt64,
    targetBundleId: String,
    targetVersion: String,
    targetSigningTeam: String,
    helperSigningMode: AssistSigningMode,
    sealedFixtureExePath: String?
  ) -> FixtureIdentityVerification {
    guard targetPid > 0,
          expectedStartSec > 0,
          targetBundleId == p0FixtureBundleId,
          targetVersion == p0FixtureVersion,
          !targetSigningTeam.isEmpty,
          let expectedExe = sealedFixtureExePath,
          !expectedExe.isEmpty
    else {
      return FixtureIdentityVerification(ok: false, cdHash: "")
    }

    var procInfo = AssistProcessInfo()
    guard assist_get_process_info(targetPid, &procInfo),
          procInfo.start_sec == expectedStartSec,
          procInfo.start_usec == expectedStartUsec
    else {
      return FixtureIdentityVerification(ok: false, cdHash: "")
    }

    let livePath = withUnsafeBytes(of: procInfo.path) { raw in
      String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
    }
    let canonLive = URL(fileURLWithPath: livePath).standardizedFileURL.resolvingSymlinksInPath().path
    guard canonLive == expectedExe else {
      return FixtureIdentityVerification(ok: false, cdHash: "")
    }

    var cs = AssistCodeSignInfo()
    let csOk: Bool
    if targetSigningTeam == "adhoc" {
      /* Ad-hoc fixture is permitted ONLY in internal-adhoc signing mode. */
      guard helperSigningMode == ASSIST_SIGNING_INTERNAL_ADHOC else {
        return FixtureIdentityVerification(ok: false, cdHash: "")
      }
      csOk = assist_verify_codesign_pid(targetPid, ASSIST_SIGNING_INTERNAL_ADHOC, nil, &cs) && cs.is_adhoc
    } else {
      /* Developer ID fixture uses its own targetSigningTeam, never the carrier's team. */
      csOk = targetSigningTeam.withCString { teamPtr in
        assist_verify_codesign_pid(targetPid, ASSIST_SIGNING_PUBLIC_DEVELOPER_ID, teamPtr, &cs)
      }
    }
    guard csOk, cs.valid else {
      return FixtureIdentityVerification(ok: false, cdHash: "")
    }

    let csIdentifier = withUnsafeBytes(of: cs.identifier) { raw in
      String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
    }
    let csCdHash = withUnsafeBytes(of: cs.cdhash_hex) { raw in
      String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
    }
    guard csIdentifier == p0FixtureBundleId, !csCdHash.isEmpty else {
      return FixtureIdentityVerification(ok: false, cdHash: "")
    }
    return FixtureIdentityVerification(ok: true, cdHash: csCdHash)
  }

  /// Async-safe synchronous mutex box so NSLock is never called directly from an async context.
  private final class LockedFrameBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: CapturedWindowFrame? = nil

    func store(_ frame: CapturedWindowFrame) {
      lock.lock()
      value = frame
      lock.unlock()
    }

    func load() -> CapturedWindowFrame? {
      lock.lock()
      let out = value
      lock.unlock()
      return out
    }
  }

  /// Bounded synchronous wrapper around ScreenCaptureKit `SCScreenshotManager.captureImage`
  /// on macOS 14+ that respects `captureDeadlineNs` and `isStillActive` without blocking Stop
  /// or leaving unowned timers.
  static func captureSingleWindowBoundedSCK(
    windowId: CGWindowID,
    expectedWindowBounds: CGRect,
    captureDeadlineNs: UInt64,
    isStillActive: @escaping @Sendable () -> Bool
  ) -> CapturedWindowFrame? {
    guard MacOSCompat.currentStrategy().imageAssistSupportedByOS, isStillActive() else {
      return nil
    }
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
      let box = LockedFrameBox()
      let done = DispatchSemaphore(value: 0)
      let task = Task {
        defer { done.signal() }
        guard !Task.isCancelled, isStillActive() else { return }
        do {
          let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
          guard !Task.isCancelled, isStillActive() else { return }
          guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else {
            return
          }
          guard rectExactEqual(scWindow.frame, expectedWindowBounds) else {
            return
          }
          let filter = SCContentFilter(desktopIndependentWindow: scWindow)
          let contentRect = filter.contentRect
          let scale = Double(filter.pointPixelScale)
          guard scale.isFinite, scale > 0,
                contentRect.origin.x.isFinite, contentRect.origin.y.isFinite,
                contentRect.origin.x >= 0, contentRect.origin.y >= 0,
                contentRect.width.isFinite, contentRect.height.isFinite,
                contentRect.width > 0, contentRect.height > 0,
                let outW = Int(exactly: Double(contentRect.width) * scale),
                let outH = Int(exactly: Double(contentRect.height) * scale),
                checkedPixelProduct(outW, outH, maxPixels: hardMaxWindowCapturePixels) != nil
          else { return }

          let config = SCStreamConfiguration()
          config.showsCursor = false
          config.ignoreShadowsSingleWindow = true
          config.width = outW
          config.height = outH

          let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
          guard !Task.isCancelled, isStillActive() else { return }
          box.store(CapturedWindowFrame(
            image: image,
            scWindowFrame: scWindow.frame,
            contentRect: contentRect,
            pointPixelScale: scale
          ))
        } catch {
          return
        }
      }

      while true {
        if done.wait(timeout: .now() + .milliseconds(25)) == .success {
          break
        }
        if !isStillActive() || assist_monotonic_ns() >= captureDeadlineNs {
          task.cancel()
          return nil
        }
      }

      guard isStillActive(), assist_monotonic_ns() < captureDeadlineNs else {
        return nil
      }
      return box.load()
    }
    #endif
    return nil
  }

  /// Production `observe_app` entry point wired with real macOS permission, process, codesign,
  /// AX/CG exact window+layout+revision revalidation, and bounded ScreenCaptureKit single-window capture.
  static func captureEligibleMaskedViewLive(
    candidates: [WindowVisualCandidate],
    scopeComplete: Bool,
    limits: ImageLimits,
    expectedRevocationSeq: UInt64,
    captureDeadlineNs: UInt64,
    targetPid: Int32,
    expectedStartSec: UInt64,
    expectedStartUsec: UInt64,
    targetBundleId: String,
    targetVersion: String,
    targetSigningTeam: String,
    helperSigningMode: AssistSigningMode,
    sealedFixtureExePath: String?,
    allowedDocuments: [String],
    maxObsNodes: Int32,
    axTimeoutMs: Int32,
    isHelperRunning: @escaping @Sendable () -> Bool
  ) -> MaskedViewOutput? {
    let deps = CapturePipelineDependencies(
      isOsSupported: {
        MacOSCompat.currentStrategy().imageAssistSupportedByOS
      },
      checkPermissions: {
        var perms = AssistPermissions()
        assist_check_permissions(&perms)
        return (perms.accessibility, perms.screen_recording)
      },
      isActiveAndUnrevoked: { expectedSeq in
        guard isHelperRunning(), assist_monotonic_ns() < captureDeadlineNs else { return false }
        var cur = AssistObserverSnapshot()
        assist_observer_snapshot(&cur)
        return !cur.stop_flag
          && !cur.paused_flag
          && !cur.ownership_lost_flag
          && cur.revocation_seq == expectedSeq
      },
      verifyTargetFixtureIdentity: {
        verifyLiveP0FixtureIdentity(
          targetPid: targetPid,
          expectedStartSec: expectedStartSec,
          expectedStartUsec: expectedStartUsec,
          targetBundleId: targetBundleId,
          targetVersion: targetVersion,
          targetSigningTeam: targetSigningTeam,
          helperSigningMode: helperSigningMode,
          sealedFixtureExePath: sealedFixtureExePath
        )
      },
      validateWindowForCapture: { plan, expectedDispId, expectedDigest, expectedRev in
        let docCStrings: [UnsafeMutablePointer<CChar>?] = allowedDocuments.map { strdup($0) }
        defer {
          for p in docCStrings { if let p = p { free(p) } }
        }
        let constDocs: [UnsafePointer<CChar>?] = docCStrings.map { $0.map { UnsafePointer($0) } }
        var validation = AssistCaptureWindowValidation()
        let ok = constDocs.withUnsafeBufferPointer { docsBuf in
          plan.title.withCString { titlePtr in
            plan.document.withCString { docPtr in
              expectedDigest.withCString { digestPtr in
                expectedRev.withCString { revPtr in
                  assist_validate_window_for_capture(
                    targetPid,
                    Int32(plan.windowIndex),
                    plan.cgWindowId,
                    titlePtr,
                    docPtr,
                    digestPtr,
                    revPtr,
                    docsBuf.baseAddress,
                    constDocs.count,
                    Double(plan.cropGlobalRect.origin.x),
                    Double(plan.cropGlobalRect.origin.y),
                    Double(plan.cropGlobalRect.size.width),
                    Double(plan.cropGlobalRect.size.height),
                    Double(plan.windowBounds.origin.x),
                    Double(plan.windowBounds.origin.y),
                    Double(plan.windowBounds.size.width),
                    Double(plan.windowBounds.size.height),
                    expectedDispId,
                    maxObsNodes,
                    expectedRevocationSeq,
                    captureDeadlineNs,
                    axTimeoutMs,
                    &validation
                  )
                }
              }
            }
          }
        }
        let digestOut = withUnsafeBytes(of: validation.layout_digest) { raw in
          String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
        }
        let revOut = withUnsafeBytes(of: validation.layout_revision) { raw in
          String(cString: raw.bindMemory(to: CChar.self).baseAddress!)
        }
        let bounds = CGRect(
          x: validation.window_x,
          y: validation.window_y,
          width: validation.window_width,
          height: validation.window_height
        )
        return WindowValidationResult(
          ok: ok && validation.ok,
          displayId: validation.display_id,
          pointPixelScale: validation.point_pixel_scale,
          layoutDigest: digestOut,
          layoutRevision: revOut,
          windowBounds: bounds
        )
      },
      captureRawWindow: { plan, _, deadlineNs, stillActive in
        captureSingleWindowBoundedSCK(
          windowId: CGWindowID(plan.cgWindowId),
          expectedWindowBounds: plan.windowBounds,
          captureDeadlineNs: deadlineNs,
          isStillActive: stillActive
        )
      }
    )

    return captureEligibleMaskedView(
      candidates: candidates,
      scopeComplete: scopeComplete,
      limits: limits,
      expectedRevocationSeq: expectedRevocationSeq,
      captureDeadlineNs: captureDeadlineNs,
      deps: deps
    )
  }

  /// Deterministic self-test: paints a known red pattern (R=255, G=0, B=0) inside protected field
  /// edges at fractional coordinates on 1x and 2x scales (with non-zero content origin offsets),
  /// verifies ZERO exposed pattern pixels after PNG decode, and verifies shifted/unmappable masks
  /// fail closed (returning nil).
  static func runSelfTestMaskAlignment() -> MaskAlignmentResult {
    let scales: [Double] = [1.0, 2.0]
    let origins: [(Double, Double, Double, Double)] = [
      (0.0, 0.0, 0.0, 0.0),
      (-1440.0, -30.5, 4.0, 28.0),
    ]
    var totalMasked = 0
    var totalBytes = 0
    var unmappableRejected = false

    for scale in scales {
      for (winX, winY, offX, offY) in origins {
        let widthPt = 320.0
        let heightPt = 200.0
        let outW = Int(widthPt * scale)
        let outH = Int(heightPt * scale)
        let fieldRect = MaskRect(
          x: winX + offX + 20.3,
          y: winY + offY + 42.7,
          width: 180.4,
          height: 26.6,
          reason: "protected_pattern_test"
        )
        let transform = CaptureTransform(
          windowOriginX: winX,
          windowOriginY: winY,
          contentOriginOffsetX: offX,
          contentOriginOffsetY: offY,
          pointPixelScale: scale,
          cropOriginX: 0,
          cropOriginY: 0,
          outputWidth: outW,
          outputHeight: outH
        )

        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
          data: nil,
          width: outW,
          height: outH,
          bitsPerComponent: 8,
          bytesPerRow: outW * 4,
          space: cs,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
          return MaskAlignmentResult(ok: false, maskedCount: 0, exposedPatternPixels: -1, unmappableRejected: false, outputBytes: 0, error: "CGContext init failed")
        }

        ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))

        ctx.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        let minX = (fieldRect.x - winX - offX) * scale
        let minY = (fieldRect.y - winY - offY) * scale
        let maxX = (fieldRect.x + fieldRect.width - winX - offX) * scale
        let maxY = (fieldRect.y + fieldRect.height - winY - offY) * scale
        let flippedY = Double(outH) - maxY
        ctx.fill(CGRect(x: minX, y: flippedY, width: maxX - minX, height: maxY - minY))

        guard let rawImg = ctx.makeImage(),
              let (maskedImg, count) = applyMasksToImage(image: rawImg, maskRects: [fieldRect], transform: transform),
              let pngData = encodePNG(maskedImg),
              let src = CGImageSourceCreateWithData(pngData as CFData, nil),
              let decoded = CGImageSourceCreateImageAtIndex(src, 0, nil)
        else {
          return MaskAlignmentResult(ok: false, maskedCount: 0, exposedPatternPixels: -1, unmappableRejected: false, outputBytes: 0, error: "mask/encode/decode pipeline failed")
        }

        /* Negative control: shifted transform where mask falls outside frame MUST return nil (fail closed). */
        let shifted = CaptureTransform(
          windowOriginX: winX + 2000.0,
          windowOriginY: winY + 2000.0,
          contentOriginOffsetX: offX,
          contentOriginOffsetY: offY,
          pointPixelScale: scale,
          cropOriginX: 0,
          cropOriginY: 0,
          outputWidth: outW,
          outputHeight: outH
        )
        if applyMasksToImage(image: rawImg, maskRects: [fieldRect], transform: shifted) == nil {
          unmappableRejected = true
        } else {
          return MaskAlignmentResult(ok: false, maskedCount: totalMasked, exposedPatternPixels: -1, unmappableRejected: false, outputBytes: totalBytes, error: "shifted unmappable mask was NOT rejected")
        }

        totalMasked += count
        totalBytes += pngData.count

        var rawBytes = [UInt8](repeating: 0, count: outW * outH * 4)
        guard let verifyCtx = CGContext(
          data: &rawBytes,
          width: outW,
          height: outH,
          bitsPerComponent: 8,
          bytesPerRow: outW * 4,
          space: cs,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
          return MaskAlignmentResult(ok: false, maskedCount: totalMasked, exposedPatternPixels: -1, unmappableRejected: unmappableRejected, outputBytes: totalBytes, error: "verify context failed")
        }
        verifyCtx.draw(decoded, in: CGRect(x: 0, y: 0, width: outW, height: outH))

        var exposed = 0
        for i in stride(from: 0, to: rawBytes.count, by: 4) {
          let r = rawBytes[i]
          let g = rawBytes[i + 1]
          let b = rawBytes[i + 2]
          if r > 200 && g < 50 && b < 50 {
            exposed += 1
          }
        }
        if exposed > 0 {
          return MaskAlignmentResult(
            ok: false,
            maskedCount: totalMasked,
            exposedPatternPixels: exposed,
            unmappableRejected: unmappableRejected,
            outputBytes: totalBytes,
            error: "exposed \(exposed) sentinel pixels at scale \(scale)"
          )
        }
      }
    }

    return MaskAlignmentResult(
      ok: unmappableRejected,
      maskedCount: totalMasked,
      exposedPatternPixels: 0,
      unmappableRejected: unmappableRejected,
      outputBytes: totalBytes,
      error: nil
    )
  }

  /// Capture a single window using ScreenCaptureKit on macOS 14+ (returns nil on macOS 13 -> text-only).
  /// Revalidates exact window bounds, `contentRect`, `pointPixelScale`, and caller-supplied identity/revision
  /// before AND after capture; discards capture cleanly (nil -> text-only fallback) on any drift or unmappable mask.
  static func captureWindowPNG(
    windowId: CGWindowID,
    expectedWindowBounds: CGRect,
    contentOriginOffset: CGPoint,
    maskRects: [MaskRect],
    maxPixels: Int,
    maxBytes: Int,
    revalidateIdentity: () -> Bool
  ) async -> Data? {
    guard MacOSCompat.currentStrategy().imageAssistSupportedByOS, revalidateIdentity() else {
      return nil
    }
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else {
          return nil
        }
        guard rectExactEqual(scWindow.frame, expectedWindowBounds) else {
          return nil
        }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let contentRect = filter.contentRect
        let scale = Double(filter.pointPixelScale)
        guard scale.isFinite, scale > 0,
              contentRect.origin.x.isFinite, contentRect.origin.y.isFinite,
              contentRect.origin.x >= 0, contentRect.origin.y >= 0,
              contentRect.width.isFinite, contentRect.height.isFinite,
              contentRect.width > 0, contentRect.height > 0,
              let outW = Int(exactly: Double(contentRect.width) * scale),
              let outH = Int(exactly: Double(contentRect.height) * scale),
              checkedPixelProduct(outW, outH, maxPixels: maxPixels) != nil
        else { return nil }

        let config = SCStreamConfiguration()
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        config.width = outW
        config.height = outH

        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard revalidateIdentity(), image.width == outW, image.height == outH else { return nil }

        let transform = CaptureTransform(
          windowOriginX: Double(scWindow.frame.origin.x),
          windowOriginY: Double(scWindow.frame.origin.y),
          contentOriginOffsetX: Double(contentOriginOffset.x + contentRect.origin.x),
          contentOriginOffsetY: Double(contentOriginOffset.y + contentRect.origin.y),
          pointPixelScale: scale,
          cropOriginX: 0,
          cropOriginY: 0,
          outputWidth: image.width,
          outputHeight: image.height
        )
        guard let (masked, appliedCount) = applyMasksToImage(image: image, maskRects: maskRects, transform: transform),
              appliedCount == maskRects.count,
              let png = encodePNG(masked),
              png.count <= maxBytes,
              verifyDecodedPNG(png, expectedWidth: image.width, expectedHeight: image.height)
        else {
          return nil
        }
        return png
      } catch {
        return nil
      }
    }
    #endif
    return nil
  }
}

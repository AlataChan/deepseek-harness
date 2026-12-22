import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

/// Coordinate-mapped outward-rounded masking and ScreenCaptureKit single-window capture.
enum CaptureMask {
  struct MaskRect: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let reason: String
  }

  struct CaptureTransform: Codable {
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

  /// Apply opaque masks in private memory before any resize or encoding.
  /// FAILS CLOSED (returns nil) if ANY required mask rect cannot be mapped accurately onto the image!
  static func applyMasksToImage(
    image: CGImage,
    maskRects: [MaskRect],
    transform: CaptureTransform
  ) -> (maskedImage: CGImage, maskedCount: Int)? {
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
      /* Fail closed: never skip an unmappable mask rect (shifted origin / stale geometry -> discard image!). */
      guard let px = mapGlobalAxRectToPixels(rect: rect, transform: transform) else {
        return nil
      }
      /* CoreGraphics Y origin is bottom-left; AX global Y origin is top-left. */
      let flippedY = Double(h) - (px.origin.y + px.size.height)
      ctx.fill(CGRect(x: px.origin.x, y: flippedY, width: px.size.width, height: px.size.height))
      applied += 1
    }

    guard applied == maskRects.count else {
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
  /// Revalidates window bounds and caller-supplied identity/revision before AND after capture;
  /// discards capture cleanly (nil -> text-only fallback) on any geometry drift or unmappable mask.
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
        /* Reject capture if window moved or resized compared to classified AX bounds. */
        if abs(scWindow.frame.origin.x - expectedWindowBounds.origin.x) > 1.5
          || abs(scWindow.frame.origin.y - expectedWindowBounds.origin.y) > 1.5
          || abs(scWindow.frame.width - expectedWindowBounds.width) > 1.5
          || abs(scWindow.frame.height - expectedWindowBounds.height) > 1.5
        {
          return nil
        }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let config = SCStreamConfiguration()
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let scale = Double(filter.pointPixelScale)
        guard scale.isFinite, scale > 0 else { return nil }
        let outW = max(1, Int(round(Double(scWindow.frame.width) * scale)))
        let outH = max(1, Int(round(Double(scWindow.frame.height) * scale)))
        guard outW * outH <= maxPixels else { return nil }
        config.width = outW
        config.height = outH

        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard revalidateIdentity() else { return nil }

        let transform = CaptureTransform(
          windowOriginX: Double(scWindow.frame.origin.x),
          windowOriginY: Double(scWindow.frame.origin.y),
          contentOriginOffsetX: Double(contentOriginOffset.x),
          contentOriginOffsetY: Double(contentOriginOffset.y),
          pointPixelScale: scale,
          cropOriginX: 0,
          cropOriginY: 0,
          outputWidth: image.width,
          outputHeight: image.height
        )
        guard let (masked, appliedCount) = applyMasksToImage(image: image, maskRects: maskRects, transform: transform),
              appliedCount == maskRects.count,
              let png = encodePNG(masked),
              png.count <= maxBytes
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

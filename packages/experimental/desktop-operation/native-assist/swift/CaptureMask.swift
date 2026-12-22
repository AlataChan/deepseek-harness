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
    let outputBytes: Int
    let error: String?
  }

  /// Map a global AX point rect into output pixel coordinates, rounding strictly outward
  /// and clipping to `[0, outputWidth] x [0, outputHeight]`.
  static func mapGlobalAxRectToPixels(rect: MaskRect, transform: CaptureTransform) -> CGRect? {
    guard transform.pointPixelScale > 0,
          transform.outputWidth > 0,
          transform.outputHeight > 0,
          rect.width > 0,
          rect.height > 0
    else { return nil }

    let localMinX = (rect.x - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMinY = (rect.y - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale
    let localMaxX = (rect.x + rect.width - transform.windowOriginX - transform.contentOriginOffsetX - transform.cropOriginX) * transform.pointPixelScale
    let localMaxY = (rect.y + rect.height - transform.windowOriginY - transform.contentOriginOffsetY - transform.cropOriginY) * transform.pointPixelScale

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
      guard let px = mapGlobalAxRectToPixels(rect: rect, transform: transform) else { continue }
      /* CoreGraphics Y origin is bottom-left; AX global Y origin is top-left. */
      let flippedY = Double(h) - (px.origin.y + px.size.height)
      ctx.fill(CGRect(x: px.origin.x, y: flippedY, width: px.size.width, height: px.size.height))
      applied += 1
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
  /// edges at fractional coordinates on 1x and 2x scales and verifies ZERO exposed pattern pixels
  /// after outward-rounded masking and PNG decode.
  static func runSelfTestMaskAlignment() -> MaskAlignmentResult {
    let scales: [Double] = [1.0, 2.0]
    let origins: [(Double, Double)] = [(0.0, 0.0), (-1440.0, -30.5)]
    var totalMasked = 0
    var totalBytes = 0

    for scale in scales {
      for (winX, winY) in origins {
        let widthPt = 320.0
        let heightPt = 200.0
        let outW = Int(widthPt * scale)
        let outH = Int(heightPt * scale)
        let fieldRect = MaskRect(
          x: winX + 20.3,
          y: winY + 42.7,
          width: 180.4,
          height: 26.6,
          reason: "protected_pattern_test"
        )
        let transform = CaptureTransform(
          windowOriginX: winX,
          windowOriginY: winY,
          contentOriginOffsetX: 0,
          contentOriginOffsetY: 0,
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
          return MaskAlignmentResult(ok: false, maskedCount: 0, exposedPatternPixels: -1, outputBytes: 0, error: "CGContext init failed")
        }

        ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))

        /* Paint pure red sentinel pixels across the exact fractional field bounds. */
        ctx.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        let minX = (fieldRect.x - winX) * scale
        let minY = (fieldRect.y - winY) * scale
        let maxX = (fieldRect.x + fieldRect.width - winX) * scale
        let maxY = (fieldRect.y + fieldRect.height - winY) * scale
        let flippedY = Double(outH) - maxY
        ctx.fill(CGRect(x: minX, y: flippedY, width: maxX - minX, height: maxY - minY))

        guard let rawImg = ctx.makeImage(),
              let (maskedImg, count) = applyMasksToImage(image: rawImg, maskRects: [fieldRect], transform: transform),
              let pngData = encodePNG(maskedImg),
              let src = CGImageSourceCreateWithData(pngData as CFData, nil),
              let decoded = CGImageSourceCreateImageAtIndex(src, 0, nil)
        else {
          return MaskAlignmentResult(ok: false, maskedCount: 0, exposedPatternPixels: -1, outputBytes: 0, error: "mask/encode/decode pipeline failed")
        }

        totalMasked += count
        totalBytes += pngData.count

        /* Decode pixels and verify zero red sentinel pixels survived. */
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
          return MaskAlignmentResult(ok: false, maskedCount: totalMasked, exposedPatternPixels: -1, outputBytes: totalBytes, error: "verify context failed")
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
            outputBytes: totalBytes,
            error: "exposed \(exposed) sentinel pixels at scale \(scale)"
          )
        }
      }
    }

    return MaskAlignmentResult(
      ok: true,
      maskedCount: totalMasked,
      exposedPatternPixels: 0,
      outputBytes: totalBytes,
      error: nil
    )
  }

  /// Capture a single window using ScreenCaptureKit on macOS 14+ (returns nil on macOS 13 -> text-only).
  static func captureWindowPNG(
    windowId: CGWindowID,
    maskRects: [MaskRect],
    maxPixels: Int,
    maxBytes: Int
  ) async -> Data? {
    guard MacOSCompat.currentStrategy().imageAssistSupportedByOS else {
      return nil
    }
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else {
          return nil
        }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let config = SCStreamConfiguration()
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let scale = Double(filter.pointPixelScale)
        let outW = max(1, Int(round(Double(scWindow.frame.width) * scale)))
        let outH = max(1, Int(round(Double(scWindow.frame.height) * scale)))
        guard outW * outH <= maxPixels else { return nil }
        config.width = outW
        config.height = outH

        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        let transform = CaptureTransform(
          windowOriginX: Double(scWindow.frame.origin.x),
          windowOriginY: Double(scWindow.frame.origin.y),
          contentOriginOffsetX: 0,
          contentOriginOffsetY: 0,
          pointPixelScale: scale,
          cropOriginX: 0,
          cropOriginY: 0,
          outputWidth: image.width,
          outputHeight: image.height
        )
        guard let (masked, _) = applyMasksToImage(image: image, maskRects: maskRects, transform: transform),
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

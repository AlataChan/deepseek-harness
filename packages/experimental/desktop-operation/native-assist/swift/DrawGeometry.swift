import AppKit
import CoreGraphics
import Foundation

/// Geometry calculations for click-through highlights, arrow shortening without covering target,
/// text fallback when space is tight, and 15 Hz tracker + 60 fps spring-damped clamping.
enum DrawGeometry {
  struct HighlightPlacement: Codable {
    let fits: Bool
    let fallbackToText: Bool
    let arrowStartX: Double
    let arrowStartY: Double
    let arrowTipX: Double
    let arrowTipY: Double
    let labelRectX: Double
    let labelRectY: Double
    let labelRectW: Double
    let labelRectH: Double
  }

  /// Compute an arrow + label placement inside `windowBounds` that never overlaps `targetRect`.
  /// Shortens the arrow down to `minArrowLength` before falling back to text-only guidance.
  static func placeHighlight(
    windowBounds: CGRect,
    targetRect: CGRect,
    labelSize: CGSize,
    preferredArrowLength: CGFloat = 56,
    minArrowLength: CGFloat = 18,
    margin: CGFloat = 8
  ) -> HighlightPlacement {
    let paddedTarget = targetRect.insetBy(dx: -4, dy: -4)
    let directions: [(CGFloat, CGFloat)] = [(0, -1), (0, 1), (1, 0), (-1, 0)]

    var length = preferredArrowLength
    while length >= minArrowLength {
      for (dx, dy) in directions {
        let tip = CGPoint(
          x: dx > 0 ? paddedTarget.maxX : (dx < 0 ? paddedTarget.minX : paddedTarget.midX),
          y: dy > 0 ? paddedTarget.maxY : (dy < 0 ? paddedTarget.minY : paddedTarget.midY)
        )
        let start = CGPoint(x: tip.x + dx * length, y: tip.y + dy * length)
        let labelOrigin = CGPoint(
          x: dx > 0 ? start.x : (dx < 0 ? start.x - labelSize.width : start.x - labelSize.width / 2),
          y: dy > 0 ? start.y : (dy < 0 ? start.y - labelSize.height : start.y - labelSize.height / 2)
        )
        let labelRect = CGRect(origin: labelOrigin, size: labelSize)
        let safeWindow = windowBounds.insetBy(dx: margin, dy: margin)

        if safeWindow.contains(labelRect)
          && safeWindow.contains(tip)
          && safeWindow.contains(start)
          && !labelRect.intersects(paddedTarget)
        {
          return HighlightPlacement(
            fits: true,
            fallbackToText: false,
            arrowStartX: Double(start.x),
            arrowStartY: Double(start.y),
            arrowTipX: Double(tip.x),
            arrowTipY: Double(tip.y),
            labelRectX: Double(labelRect.origin.x),
            labelRectY: Double(labelRect.origin.y),
            labelRectW: Double(labelRect.size.width),
            labelRectH: Double(labelRect.size.height)
          )
        }
      }
      length -= 8
    }

    return HighlightPlacement(
      fits: false,
      fallbackToText: true,
      arrowStartX: 0,
      arrowStartY: 0,
      arrowTipX: 0,
      arrowTipY: 0,
      labelRectX: 0,
      labelRectY: 0,
      labelRectW: 0,
      labelRectH: 0
    )
  }

  /// Spring-damped position step clamped inside `visibleFrame` at 60 fps.
  static func clampAndDamp(
    current: CGPoint,
    target: CGPoint,
    barSize: CGSize,
    visibleFrame: CGRect,
    stiffness: CGFloat = 0.25
  ) -> CGPoint {
    let clampedTargetX = min(max(target.x, visibleFrame.minX + 8), max(visibleFrame.minX + 8, visibleFrame.maxX - barSize.width - 8))
    let clampedTargetY = min(max(target.y, visibleFrame.minY + 8), max(visibleFrame.minY + 8, visibleFrame.maxY - barSize.height - 8))
    return CGPoint(
      x: current.x + (clampedTargetX - current.x) * stiffness,
      y: current.y + (clampedTargetY - current.y) * stiffness
    )
  }
}

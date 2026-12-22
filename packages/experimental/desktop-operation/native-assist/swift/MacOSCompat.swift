import Foundation

/// Centralizes macOS 13-26+ capability and runtime strategy differences.
enum MacOSCompat {
  struct StrategySummary: Codable {
    let osMajor: Int
    let osMinor: Int
    let osPatch: Int
    let arch: String
    let captureStrategy: String
    let imageAssistSupportedByOS: Bool
    let windowTrackerHz: Int
    let springClampFps: Int
    let activationPolicy: String
  }

  static func currentStrategy() -> StrategySummary {
    let ver = ProcessInfo.processInfo.operatingSystemVersion
    let supportsSCK = ver.majorVersion >= 14
    #if arch(arm64)
    let archName = "arm64"
    #else
    let archName = "x86_64"
    #endif
    return StrategySummary(
      osMajor: ver.majorVersion,
      osMinor: ver.minorVersion,
      osPatch: ver.patchVersion,
      arch: archName,
      captureStrategy: supportsSCK
        ? "SCScreenshotManager(desktopIndependentWindow,showsCursor=false,ignoreShadowsSingleWindow=true)"
        : "text-only-macos-13",
      imageAssistSupportedByOS: supportsSCK,
      windowTrackerHz: 15,
      springClampFps: 60,
      activationPolicy: "accessory"
    )
  }

  static func logStartupSummary() {
    let s = currentStrategy()
    if let data = try? JSONEncoder().encode(s), let json = String(data: data, encoding: .utf8) {
      fputs("[octopus-assist-helper][macos-compat] \(json)\n", stderr)
    }
  }
}

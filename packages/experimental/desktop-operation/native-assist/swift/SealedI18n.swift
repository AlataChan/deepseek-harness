import CryptoKit
import Foundation

/// Loads native consent, bar, warning, and fallback copy strictly from sealed `.app` locale JSON files.
final class SealedI18n {
  enum LocaleCode: String {
    case en
    case zh
  }

  private let strings: [String: String]
  let locale: LocaleCode

  init(localeRaw: String, localesDirectory: URL, expectedSha256: String?) throws {
    guard let validated = LocaleCode(rawValue: localeRaw) else {
      throw NSError(domain: "OctopusAssistI18n", code: 1, userInfo: [
        NSLocalizedDescriptionKey: "Unsupported locale code: \(localeRaw)",
      ])
    }
    self.locale = validated
    let fileURL = localesDirectory.appendingPathComponent("\(validated.rawValue).json")
    let data = try Data(contentsOf: fileURL)
    if let expected = expectedSha256, !expected.isEmpty {
      let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard actual == expected else {
        throw NSError(domain: "OctopusAssistI18n", code: 2, userInfo: [
          NSLocalizedDescriptionKey: "Sealed i18n dictionary digest mismatch for \(validated.rawValue).json",
        ])
      }
    }
    guard let dict = try JSONSerialization.jsonObject(with: data) as? [String: String] else {
      throw NSError(domain: "OctopusAssistI18n", code: 3, userInfo: [
        NSLocalizedDescriptionKey: "Sealed i18n dictionary must be a flat string map",
      ])
    }
    self.strings = dict
  }

  func text(_ key: String) -> String {
    strings[key] ?? key
  }
}

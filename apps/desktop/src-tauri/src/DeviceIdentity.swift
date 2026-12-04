import CryptoKit
import Foundation
import LocalAuthentication
import Security

// CryptoKit's dataRepresentation for a Secure Enclave key is wrapped for this
// device. Signing requires the access control stored with the key on creation.
@_cdecl("dsh_device_identity")
public func deviceIdentity(_ wrappedUTF8: UnsafePointer<CChar>, _ challengeUTF8: UnsafePointer<CChar>,
                           _ reasonUTF8: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    do {
        guard SecureEnclave.isAvailable else { throw IdentityError.unavailable }
        let wrapped = String(cString: wrappedUTF8)
        let challenge = String(cString: challengeUTF8)
        let context = LAContext()
        context.localizedReason = String(cString: reasonUTF8)
        let key: SecureEnclave.P256.Signing.PrivateKey
        if wrapped.isEmpty {
            guard challenge.isEmpty else { throw IdentityError.invalid }
            var error: Unmanaged<CFError>?
            guard let acl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                            [.privateKeyUsage, .userPresence], &error) else {
                if let error { throw error.takeRetainedValue() }
                throw IdentityError.unavailable
            }
            key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: acl, authenticationContext: context)
        } else {
            guard let data = Data(base64Encoded: wrapped) else { throw IdentityError.invalid }
            key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
        }
        let fingerprint = SHA256.hash(data: key.publicKey.derRepresentation).map { String(format: "%02x", $0) }.joined()
        var result = ["wrapped": key.dataRepresentation.base64EncodedString(),
                      "publicKeyPem": key.publicKey.pemRepresentation, "publicKeyFingerprint": fingerprint]
        if !challenge.isEmpty {
            result["signatureBase64"] = try key.signature(for: Data(challenge.utf8)).derRepresentation.base64EncodedString()
        }
        let data = try JSONSerialization.data(withJSONObject: result)
        return strdup(String(decoding: data, as: UTF8.self))
    } catch {
        let data = try? JSONSerialization.data(withJSONObject: ["error": error.localizedDescription])
        return data.flatMap { strdup(String(decoding: $0, as: UTF8.self)) }
    }
}

private enum IdentityError: LocalizedError {
    case unavailable, invalid
    var errorDescription: String? {
        switch self {
        case .unavailable: return "This Mac cannot create a Secure Enclave device key."
        case .invalid: return "The device key for this organization is unavailable."
        }
    }
}

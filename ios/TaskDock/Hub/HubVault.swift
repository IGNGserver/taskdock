import Foundation
#if canImport(Security)
import Security
#endif

/// Exactly one Keychain item per active connection. An unfinished rotation must
/// always be resumed with the same proposed secret, even after a cold start.
struct HubJournal: Codable, Equatable, Sendable {
    let identity: HubIdentity
    let refreshToken: String
    var nextRefreshToken: String?

    static func successor() -> String {
        var random = SystemRandomNumberGenerator()
        return Data((0..<48).map { _ in UInt8.random(in: .min ... .max, using: &random) })
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
    }

    static func validSecret(_ value: String) -> Bool {
        value.wholeMatch(of: /^[a-zA-Z0-9_-]{64,128}$/) != nil
    }
}

protocol HubVault: Sendable {
    func load() throws -> HubJournal?
    func replace(_ expected: HubJournal?, with journal: HubJournal?) throws
}

struct KeychainHubVault: HubVault {
    #if canImport(Security)
    // Serializes read/compare/update if more than one scene tries to sign in.
    // Only the app owns the item. The widget has no credential access.
    private static let lock = NSLock()
    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "com.igng.taskdock",
            kSecAttrAccount as String: "native-session"
        ]
    }
    #endif

    func load() throws -> HubJournal? {
        #if canImport(Security)
        var request = query
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = result as? Data,
              let journal = try? JSONDecoder().decode(HubJournal.self, from: bytes)
        else { throw HubError("KEYCHAIN") }
        return journal
        #else
        throw HubError("KEYCHAIN")
        #endif
    }

    func replace(_ expected: HubJournal?, with journal: HubJournal?) throws {
        #if canImport(Security)
        try Self.lock.withLock {
            guard try load() == expected else {
                throw HubError(expected == nil ? "ALREADY_CONNECTED" : "SIGNED_OUT")
            }
            guard let journal else {
                let status = SecItemDelete(query as CFDictionary)
                guard status == errSecSuccess || status == errSecItemNotFound else { throw HubError("KEYCHAIN") }
                return
            }
            let attributes: [String: Any] = [
                kSecValueData as String: try JSONEncoder().encode(journal),
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            ]
            let status = expected == nil
                ? SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
                : SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            guard status == errSecSuccess else { throw HubError("KEYCHAIN") }
        }
        #else
        throw HubError("KEYCHAIN")
        #endif
    }
}

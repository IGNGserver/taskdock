import Foundation

/// Keep server details available for conflict handling, but never present or log
/// untrusted response text, full request URLs or underlying URL errors.
struct HubError: LocalizedError, CustomStringConvertible, Sendable {
    let code: String
    let status: Int?
    let details: JSON

    init(_ code: String, status: Int? = nil, details: JSON = .null) {
        self.code = code
        self.status = status
        self.details = details
    }

    var isRevoked: Bool { status == 401 && code == "AUTH_SESSION_REVOKED" }
    var isAuthenticationRequired: Bool {
        isRevoked || (status == 401 && code == "AUTH_REQUIRED") || code == "SIGNED_OUT"
    }
    var isIncompatible: Bool {
        ["HUB_CHANGED", "CLIENT_UPGRADE_REQUIRED", "SYNC_PROTOCOL_UNSUPPORTED"].contains(code)
    }
    var isTransient: Bool {
        status == 429 || status == 408 || (500...599).contains(status ?? 0)
            || ["TIMEOUT", "NETWORK", "LOCAL_NETWORK"].contains(code)
    }
    var retryAfterSeconds: Int? {
        guard let delay = details["retryAfterSeconds"].int, delay > 0 else { return nil }
        return delay
    }

    private var messageKey: String {
        switch code {
        case "INVALID_ORIGIN": "invalidOrigin"
        case "HUB_UNINITIALIZED": "uninitialized"
        case "REDIRECT": "redirect"
        case "BAD_RESPONSE": "invalidResponse"
        case "PROXY_HTML": "proxy"
        case "AUTH_INVALID_CREDENTIALS": "credentials"
        case "AUTH_REQUIRED", "AUTH_SESSION_REVOKED", "SIGNED_OUT": "session"
        case "AUTH_CHALLENGE_INVALID", "MISSING_NATIVE_TOKEN": "nativeExchange"
        case "HUB_CHANGED": "identity"
        case "SYNC_PROTOCOL_UNSUPPORTED": "incompatible"
        case "CLIENT_UPGRADE_REQUIRED": "upgrade"
        case "ALREADY_CONNECTED": "active"
        case "KEYCHAIN": "keychain"
        case "NETWORK": "network"
        case "LOCAL_NETWORK": "localNetwork"
        case "TIMEOUT": "timeout"
        case "TLS": "tls"
        case "RATE_LIMITED": "rate"
        case "SYNC_CURSOR_EXPIRED", "DELETE_CONFIRMATION_REQUIRED": "expired"
        case "ENTITY_NOT_FOUND": "missing"
        case "VERSION_CONFLICT", "SUBTREE_CHANGED": "conflict"
        case "VALIDATION_FAILED": "invalidRequest"
        case "LOGOUT_UNCONFIRMED": "logout"
        default: status == 403 ? "denied" : "failure"
        }
    }

    var description: String { NSLocalizedString(messageKey, tableName: "Hub", comment: "Connection error") }
    var errorDescription: String? { description }
}

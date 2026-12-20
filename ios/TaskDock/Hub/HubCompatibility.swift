import Foundation

/// Match the mobile SemVer policy, including prerelease precedence. Build metadata
/// does not affect compatibility. Keep numeric identifiers exact even above Int.max.
private struct HubVersion: Comparable {
    let core: [Substring]
    let prerelease: [Substring]

    init?(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = text.wholeMatch(
            of: /^[vV]?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
        ) else { return nil }
        core = [match.1, match.2, match.3]
        prerelease = match.4?.split(separator: ".") ?? []
        guard !prerelease.contains(where: { $0.count > 1 && $0.first == "0" && $0.allSatisfy(\.isNumber) })
        else { return nil }
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        if lhs.core != rhs.core { return lhs.core.lexicographicallyPrecedes(rhs.core, by: less) }
        if lhs.prerelease.isEmpty != rhs.prerelease.isEmpty { return rhs.prerelease.isEmpty }
        return lhs.prerelease.lexicographicallyPrecedes(rhs.prerelease, by: less)
    }

    private static func less(_ lhs: Substring, _ rhs: Substring) -> Bool {
        let leftNumeric = lhs.allSatisfy(\.isNumber)
        let rightNumeric = rhs.allSatisfy(\.isNumber)
        if leftNumeric != rightNumeric { return leftNumeric }
        if leftNumeric && lhs.count != rhs.count { return lhs.count < rhs.count }
        return lhs < rhs
    }
}

enum HubCompatibility {
    static var productVersion: String {
        #if os(Linux)
        "2.1.0"
        #else
        Bundle.main.object(forInfoDictionaryKey: "TaskDockVersion") as? String ?? ""
        #endif
    }

    static func check(_ response: JSON, version: String) throws {
        guard response["schemaVersion"] == 2,
              response["supportedApiVersions"].array?.contains(2) == true,
              response["supportedSyncProtocols"].array?.contains(2) == true,
              let minimum = response["minClientVersion"].string.flatMap(HubVersion.init),
              let installed = HubVersion(version)
        else { throw HubError("SYNC_PROTOCOL_UNSUPPORTED") }
        guard installed >= minimum else { throw HubError("CLIENT_UPGRADE_REQUIRED") }
    }

    static func capabilities(
        _ response: JSON, hubID: String, version: String, legacy: Bool
    ) throws -> JSON {
        guard response["hubId"].string == hubID else { throw HubError("HUB_CHANGED") }
        try check(response, version: version)
        if legacy {
            guard response["sync"]["protocolVersion"] == 2 else { throw HubError("SYNC_PROTOCOL_UNSUPPORTED") }
            var capabilities = response
            capabilities["protocolVersion"] = 2
            capabilities["pagedSnapshot"] = false
            capabilities["preview"] = false
            capabilities["directoryPaging"] = false
            return capabilities
        }
        guard response["protocolVersion"] == 2 else { throw HubError("SYNC_PROTOCOL_UNSUPPORTED") }
        if response["pagedSnapshot"] == true && (response["pageSize"].int ?? 0) < 1 {
            throw HubError("BAD_RESPONSE")
        }
        return response
    }
}

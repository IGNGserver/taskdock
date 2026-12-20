import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private struct HubExchange {
    let access: String
    let journal: HubJournal

    init(_ reply: JSON, transport: HubTransport, deviceID: String) throws {
        guard let secret = reply["refreshToken"].string, HubJournal.validSecret(secret) else {
            throw HubError("MISSING_NATIVE_TOKEN")
        }
        guard let token = reply["accessToken"].string, !token.isEmpty,
              token.wholeMatch(of: /^[A-Za-z0-9._-]+$/) != nil,
              let hubID = reply["hubId"].string, UUID(uuidString: hubID) != nil,
              let ownerID = reply["user"]["id"].string, UUID(uuidString: ownerID) != nil,
              let username = reply["user"]["username"].string, !username.isEmpty,
              reply["device"]["id"].string == deviceID, reply["device"]["platform"] == "ios"
        else { throw HubError("BAD_RESPONSE") }
        let identity = HubIdentity(
            hubID: hubID, ownerID: ownerID, clientID: transport.clientID,
            deviceID: deviceID, username: username, origin: transport.endpoint.origin
        )
        access = token
        journal = HubJournal(identity: identity, refreshToken: secret)
    }
}

private extension HubTransport {
    func probe() async throws {
        let version = try await send("version")
        let state = try await send("api/v1/bootstrap/status")
        guard let initialized = state["initialized"].bool else { throw HubError("BAD_RESPONSE") }
        guard initialized else { throw HubError("HUB_UNINITIALIZED") }
        try HubCompatibility.check(version, version: HubCompatibility.productVersion)
        try HubCompatibility.check(state, version: HubCompatibility.productVersion)
    }

    func exchange(_ action: String, fields: JSON, deviceID: String) async throws -> HubExchange {
        for attempt in 0...1 {
            let nonce = try await send("api/v1/auth/native/challenge", method: "POST", body: JSON.object([:]).encoded())
            guard let challenge = nonce["challenge"].string, UUID(uuidString: challenge) != nil else {
                throw HubError("AUTH_CHALLENGE_INVALID")
            }
            var body = fields
            body["nativeChallenge"] = .string(challenge)
            do {
                let response = try await send("api/v1/auth/\(action)", method: "POST", body: body.encoded())
                return try HubExchange(response, transport: self, deviceID: deviceID)
            } catch let error as HubError where attempt == 0 && error.code == "AUTH_CHALLENGE_INVALID" {
                continue
            }
        }
        throw HubError("AUTH_CHALLENGE_INVALID")
    }

    func verify(hubID: String, access: String) async throws -> JSON {
        let response: JSON
        let legacy: Bool
        do {
            response = try await send("api/v2/sync/capabilities", access: access)
            legacy = false
        } catch let error as HubError where error.status == 404 && ["NOT_FOUND", "HTTP_ERROR"].contains(error.code) {
            response = try await send("api/v2/status", access: access)
            legacy = true
        }
        return try HubCompatibility.capabilities(
            response, hubID: hubID, version: HubCompatibility.productVersion, legacy: legacy
        )
    }

    func logout(_ secret: String) async throws {
        let body: JSON = ["refreshToken": .string(secret)]
        let result = try await send("api/v1/auth/logout", method: "POST", body: body.encoded())
        guard result["ok"] == true else { throw HubError("LOGOUT_UNCONFIRMED") }
    }
}

actor HubClient: HubServing {
    nonisolated let identity: HubIdentity
    private let transport: HubTransport
    private let vault: any HubVault
    private var journal: HubJournal?
    private var access: String?
    private var refreshFlight: Task<String, Error>?
    private var socket: URLSessionWebSocketTask?

    private init(transport: HubTransport, vault: any HubVault, journal: HubJournal, access: String? = nil) {
        self.transport = transport
        self.vault = vault
        self.journal = journal
        self.access = access
        identity = journal.identity
    }

    static func probe(origin: String, allowLoopback: Bool = false) async throws -> String {
        let endpoint = try HubEndpoint(origin, allowLoopback: allowLoopback)
        let transport = HubTransport(endpoint, clientID: UUID().uuidString.lowercased())
        try await transport.probe()
        return endpoint.origin
    }

    static func login(
        origin: String, username: String, password: String,
        vault: any HubVault = KeychainHubVault(), allowLoopback: Bool = false
    ) async throws -> HubClient {
        guard try vault.load() == nil else { throw HubError("ALREADY_CONNECTED") }
        let endpoint = try HubEndpoint(origin, allowLoopback: allowLoopback)
        let transport = HubTransport(endpoint, clientID: UUID().uuidString.lowercased())
        try await transport.probe()
        let deviceID = UUID().uuidString.lowercased()
        let result = try await transport.exchange("login", fields: [
            "username": .string(username), "password": .string(password), "platform": "ios",
            "deviceId": .string(deviceID), "deviceName": "TaskDock iOS"
        ], deviceID: deviceID)
        do {
            _ = try await transport.verify(hubID: result.journal.identity.hubID, access: result.access)
            try Task.checkCancellation()
            try vault.replace(nil, with: result.journal)
        } catch {
            try? await transport.logout(result.journal.refreshToken)
            throw error
        }
        return HubClient(transport: transport, vault: vault, journal: result.journal, access: result.access)
    }

    /// Restore offline. The first online operation resumes any unfinished rotation.
    static func restore(
        vault: any HubVault = KeychainHubVault(), allowLoopback: Bool = false
    ) throws -> HubClient? {
        guard let journal = try vault.load() else { return nil }
        let identity = journal.identity
        let endpoint = try HubEndpoint(identity.origin, allowLoopback: allowLoopback)
        guard endpoint.origin == identity.origin,
              [identity.clientID, identity.deviceID, identity.hubID, identity.ownerID].allSatisfy({
                  UUID(uuidString: $0) != nil
              }), HubJournal.validSecret(journal.refreshToken),
              journal.nextRefreshToken.map(HubJournal.validSecret) ?? true
        else { throw HubError("KEYCHAIN") }
        let transport = HubTransport(endpoint, clientID: identity.clientID)
        return HubClient(transport: transport, vault: vault, journal: journal)
    }

    private func requireActive() throws {
        guard journal != nil else { throw HubError("SIGNED_OUT") }
        try Task.checkCancellation()
    }

    private func clear() throws {
        guard let previous = journal else { return }
        access = nil
        refreshFlight?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        try vault.replace(previous, with: nil)
        journal = nil
    }

    func logout() async throws {
        guard let journal else { return }
        try clear()
        do {
            try await transport.logout(journal.refreshToken)
        } catch {
            throw HubError("LOGOUT_UNCONFIRMED")
        }
    }

    private func bearer() async throws -> String {
        try requireActive()
        if let access { return access }
        if let flight = refreshFlight { return try await flight.value }
        let flight = Task {
            defer { refreshFlight = nil }
            return try await rotate()
        }
        refreshFlight = flight
        return try await flight.value
    }

    private func rotate() async throws -> String {
        guard let previous = journal else { throw HubError("SIGNED_OUT") }
        var pending = previous
        let next = pending.nextRefreshToken ?? HubJournal.successor()
        pending.nextRefreshToken = next
        // Persist before the first byte leaves the device. A dropped response,
        // interrupted verification or failed final save leaves this exact pair.
        try vault.replace(previous, with: pending)
        journal = pending
        do {
            let result = try await transport.exchange("refresh", fields: [
                "refreshToken": .string(pending.refreshToken), "nextRefreshToken": .string(next)
            ], deviceID: identity.deviceID)
            try requireActive()
            guard result.journal.identity == identity else { throw HubError("HUB_CHANGED") }
            guard result.journal.refreshToken == next else { throw HubError("BAD_RESPONSE") }
            _ = try await transport.verify(hubID: identity.hubID, access: result.access)
            try requireActive()
            try vault.replace(pending, with: result.journal)
            journal = result.journal
            access = result.access
            return result.access
        } catch let error as HubError where error.isRevoked {
            try clear()
            throw error
        }
    }

    private func authorized<T: Sendable>(_ operation: (String) async throws -> T) async throws -> T {
        for attempt in 0...1 {
            let token = try await bearer()
            try requireActive()
            do {
                let result = try await operation(token)
                try requireActive()
                return result
            } catch let error as HubError where error.isRevoked {
                try clear()
                throw error
            } catch let error as HubError where error.status == 401 && error.code == "AUTH_REQUIRED" {
                if token == access { access = nil }
                if attempt == 1 { throw error }
            }
        }
        throw HubError("AUTH_REQUIRED", status: 401)
    }

    private func request(
        _ path: String, method: String = "GET", query: [String: String] = [:],
        body: Data? = nil, mutationID: String? = nil
    ) async throws -> JSON {
        try await authorized { token in
            try await transport.send(
                path, method: method, query: query, body: body, access: token, mutationID: mutationID
            )
        }
    }

    private func id(_ raw: String) throws -> String {
        guard UUID(uuidString: raw) != nil else { throw HubError("VALIDATION_FAILED") }
        return raw
    }

    func capabilities() async throws -> JSON {
        try await authorized { token in
            try await transport.verify(hubID: identity.hubID, access: token)
        }
    }

    func status() async throws -> JSON {
        let response = try await request("api/v2/status")
        _ = try HubCompatibility.capabilities(
            response, hubID: identity.hubID, version: HubCompatibility.productVersion, legacy: true
        )
        return response["sync"]
    }

    func preview(localDate: String, parentFolderID: String?) async throws -> JSON {
        try await request("api/v2/sync/preview", query: [
            "localDate": localDate, "parentFolderId": parentFolderID ?? "root"
        ])
    }

    func today(localDate: String) async throws -> JSON {
        try await request("api/v2/today", query: ["localDate": localDate])
    }

    func children(parentFolderID: String?, cursor: String?) async throws -> JSON {
        var query = ["parentFolderId": parentFolderID ?? "root", "limit": "100"]
        query["cursor"] = cursor
        return try await request("api/v2/tree/children", query: query)
    }

    func detail(taskID: String) async throws -> JSON {
        try await request("api/v2/tasks/\(id(taskID))")
    }

    func search(query: String) async throws -> JSON {
        try await request("api/v2/tasks", query: ["q": query])
    }

    func bootstrap(localDate: String) async throws -> JSON {
        let body: JSON = ["localDate": .string(localDate)]
        return try await request("api/v2/sync/bootstrap", method: "POST", body: body.encoded())
    }

    func page(snapshotID: String, page: Int) async throws -> JSON {
        try await request("api/v2/sync/bootstrap/\(id(snapshotID))", query: ["page": String(page)])
    }

    func snapshot() async throws -> JSON {
        try await request("api/v2/sync/snapshot")
    }

    func pull(cursor: String) async throws -> JSON {
        try await request("api/v2/sync/pull", query: ["cursor": cursor, "limit": "500", "maxBytes": "524288"])
    }

    func push(_ body: Data) async throws -> JSON {
        try await request("api/v2/sync/push", method: "POST", body: body)
    }

    func deletePreview(folderID: String) async throws -> JSON {
        try await request("api/v2/folders/\(id(folderID))/delete-preview", method: "POST", body: JSON.object([:]).encoded())
    }

    func deleteTree(folderID: String, confirmationToken: String, mutationID: String) async throws -> JSON {
        let body: JSON = ["confirmationToken": .string(confirmationToken)]
        return try await request(
            "api/v2/folders/\(id(folderID))/tree", method: "DELETE", body: body.encoded(), mutationID: mutationID
        )
    }

    func deleteTask(taskID: String, baseVersion: Int, mutationID: String) async throws -> JSON {
        let body: JSON = ["baseVersion": .int(baseVersion)]
        return try await request(
            "api/v2/tasks/\(id(taskID))", method: "DELETE", body: body.encoded(), mutationID: mutationID
        )
    }

    func rollover(localDate: String, mutationID: String) async throws -> JSON {
        guard localDate.wholeMatch(of: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/) != nil else {
            throw HubError("VALIDATION_FAILED")
        }
        return try await request(
            "api/v2/dates/\(localDate)/rollover", method: "POST", body: JSON.object([:]).encoded(), mutationID: mutationID
        )
    }

    func undoRollover(placementIDs: [String], mutationID: String) async throws -> JSON {
        let body: JSON = ["placementIds": .array(placementIDs.map(JSON.string))]
        return try await request("api/v2/rollovers/undo", method: "POST", body: body.encoded(), mutationID: mutationID)
    }

    func devices() async throws -> JSON {
        try await request("api/v1/devices")
    }

    func revoke(deviceID: String) async throws -> JSON {
        let result = try await request("api/v1/devices/\(id(deviceID))", method: "DELETE")
        guard result["ok"] == true else { throw HubError("BAD_RESPONSE") }
        if deviceID == identity.deviceID { try clear() }
        return result
    }

    func watch(_ onHint: @escaping @Sendable () async -> Void) async throws {
        try await authorized { token in
            socket?.cancel(with: .goingAway, reason: nil)
            let channel = try transport.openSocket()
            socket = channel
            defer {
                channel.cancel(with: .goingAway, reason: nil)
                if socket === channel { socket = nil }
            }
            let auth: JSON = ["type": "auth", "accessToken": .string(token)]
            let frame = String(decoding: try auth.encoded(), as: UTF8.self)
            try await withTaskCancellationHandler {
                do {
                    channel.resume()
                    try await channel.send(.string(frame))
                    while !Task.isCancelled {
                        let message = try await channel.receive()
                        guard case .string(let text) = message,
                              let value = try? JSON(data: Data(text.utf8)) else { continue }
                        try requireActive()
                        if value["type"] == "ready" || value["type"] == "sync.required" { await onHint() }
                    }
                } catch {
                    if channel.closeCode == .policyViolation && channel.closeReason == Data("AUTH_REQUIRED".utf8) {
                        throw HubError("AUTH_REQUIRED", status: 401)
                    }
                    throw HubTransport.failure(error)
                }
            } onCancel: {
                channel.cancel(with: .goingAway, reason: nil)
            }
        }
    }
}

import Foundation

struct HubIdentity: Codable, Equatable, Sendable {
    let hubID: String
    let ownerID: String
    let clientID: String
    let deviceID: String
    let username: String
    let origin: String
}

/// One verified connection. A socket hint requests reconciliation and can never advance a cursor.
protocol HubServing: Sendable {
    var identity: HubIdentity { get }

    func capabilities() async throws -> JSON
    func status() async throws -> JSON
    func preview(localDate: String, parentFolderID: String?) async throws -> JSON
    func today(localDate: String) async throws -> JSON
    func children(parentFolderID: String?, cursor: String?) async throws -> JSON
    func detail(taskID: String) async throws -> JSON
    func search(query: String) async throws -> JSON
    func bootstrap(localDate: String) async throws -> JSON
    func page(snapshotID: String, page: Int) async throws -> JSON
    func snapshot() async throws -> JSON
    func pull(cursor: String) async throws -> JSON
    func push(_ body: Data) async throws -> JSON
    func watch(_ onHint: @escaping @Sendable () async -> Void) async throws

    func deletePreview(folderID: String) async throws -> JSON
    func deleteTree(folderID: String, confirmationToken: String, mutationID: String) async throws -> JSON
    func deleteTask(taskID: String, baseVersion: Int, mutationID: String) async throws -> JSON
    func rollover(localDate: String, mutationID: String) async throws -> JSON
    func undoRollover(placementIDs: [String], mutationID: String) async throws -> JSON

    func devices() async throws -> JSON
    func revoke(deviceID: String) async throws -> JSON
    func logout() async throws
}

extension HubServing {
    func preview(localDate: String) async throws -> JSON {
        try await preview(localDate: localDate, parentFolderID: nil)
    }

    func children(parentFolderID: String?) async throws -> JSON {
        try await children(parentFolderID: parentFolderID, cursor: nil)
    }
}

import Foundation
import XCTest
@testable import TaskDock

struct HubFixture: Decodable, Sendable {
    let url: String
    let username: String
    let password: String

    static func load() throws -> Self {
        #if SWIFT_PACKAGE
        guard let path = ProcessInfo.processInfo.environment["TASKDOCK_IOS_FIXTURE"] else {
            throw XCTSkip("Start the disposable hub and set TASKDOCK_IOS_FIXTURE to run loopback tests.")
        }
        let resource = URL(fileURLWithPath: path)
        #else
        let bundle = Bundle(for: HubLoopbackTests.self)
        let resource = try XCTUnwrap(bundle.url(forResource: "TaskDockHub", withExtension: "json"))
        #endif
        let fixture = try JSONDecoder().decode(Self.self, from: Data(contentsOf: resource))
        guard let endpoint = URL(string: fixture.url), endpoint.scheme == "http",
              endpoint.host == "127.0.0.1", endpoint.port != nil else { throw HubError("INVALID_ORIGIN") }
        return fixture
    }

    func login(_ vault: MemoryHubVault = MemoryHubVault()) async throws -> HubClient {
        func start() async throws -> HubClient {
            try await HubClient.login(
                origin: url, username: username, password: password, vault: vault, allowLoopback: true
            )
        }
        do {
            return try await start()
        } catch let error as HubError where error.code == "NETWORK" || error.code == "TIMEOUT" {
            // Only restart disposable fixture setup, with a fresh challenge and
            // client ID. Never replay a POST or replace a committed session.
            guard vault.load() == nil, error.status == nil else { throw error }
            try await Task.sleep(for: .seconds(1))
            return try await start()
        }
    }
}

final class MemoryHubVault: HubVault, @unchecked Sendable {
    private let lock = NSLock()
    private var record: HubJournal?
    private var writeCount = 0
    private var failNextCommit = false

    func load() -> HubJournal? { lock.withLock { record } }
    var writes: Int { lock.withLock { writeCount } }
    func interruptRotation() { lock.withLock { failNextCommit = true } }

    func replace(_ expected: HubJournal?, with journal: HubJournal?) throws {
        try lock.withLock {
            guard record == expected else { throw HubError("SIGNED_OUT") }
            if failNextCommit && expected?.nextRefreshToken != nil && journal?.nextRefreshToken == nil {
                failNextCommit = false
                throw HubError("KEYCHAIN")
            }
            record = journal
            writeCount += 1
        }
    }

    func restore() throws -> HubClient {
        try XCTUnwrap(HubClient.restore(vault: self, allowLoopback: true))
    }
}

final class HubLoopbackTests: XCTestCase, @unchecked Sendable {
    func testInterruptedRotationAndLogoutRevokeTheChain() async throws {
        let fixture = try HubFixture.load()
        let origin = try await HubClient.probe(origin: fixture.url + "/", allowLoopback: true)
        XCTAssertTrue(origin == fixture.url)
        let vault = MemoryHubVault()
        let client = try await fixture.login(vault)
        XCTAssertTrue(client.identity.username == fixture.username)
        let initial = try XCTUnwrap(vault.load())
        let encoded = try JSONEncoder().encode(initial)
        let persisted = try JSON(data: encoded)
        XCTAssertTrue(persisted["accessToken"] == .null && persisted["password"] == .null)

        // Simulate a crash after the hub consumed the secret and before the
        // client could durably commit its successor. Cold start must resume it.
        vault.interruptRotation()
        do {
            _ = try await vault.restore().status()
            XCTFail("Accepted refresh without a durable commit")
        } catch let error as HubError {
            XCTAssertEqual(error.code, "KEYCHAIN")
        }
        let pending = try XCTUnwrap(vault.load())
        XCTAssertTrue(pending.refreshToken == initial.refreshToken)
        let next = try XCTUnwrap(pending.nextRefreshToken)
        XCTAssertTrue(HubJournal.validSecret(next))
        let resumed = try vault.restore()
        async let capabilities = resumed.capabilities()
        async let status = resumed.status()
        let (features, head) = try await (capabilities, status)
        XCTAssertEqual(features["protocolVersion"], 2)
        XCTAssertEqual(head["protocolVersion"], 2)
        XCTAssertEqual(vault.writes, 4, "One login, one interrupted rotation and one shared retry")
        let current = try XCTUnwrap(vault.load())
        XCTAssertTrue(current.refreshToken == next && current.nextRefreshToken == nil)

        let date = "2026-12-19"
        let manifest = try await resumed.bootstrap(localDate: date)
        XCTAssertEqual(manifest["protocolVersion"], 2)
        _ = try await resumed.page(snapshotID: XCTUnwrap(manifest["snapshotId"].string), page: 0)
        _ = try await resumed.preview(localDate: date)
        _ = try await resumed.today(localDate: date)
        _ = try await resumed.children(parentFolderID: nil)
        _ = try await resumed.pull(cursor: XCTUnwrap(manifest["cursor"].string))
        _ = try await resumed.search(query: "✅ + a&b#?q=x")
        let devices = try await resumed.devices()
        XCTAssertTrue(devices.array?.contains {
            $0["current"] == true && $0["id"].string == resumed.identity.deviceID
        } == true)

        // A real rejected refresh for the same client is required by the CI marker.
        let revoked = MemoryHubVault()
        try revoked.replace(nil, with: current)
        try await resumed.logout()
        XCTAssertTrue(vault.load() == nil)
        do {
            _ = try await revoked.restore().capabilities()
            XCTFail("Signed-out session was restored")
        } catch let error as HubError {
            XCTAssertTrue(error.isRevoked)
        }
        XCTAssertTrue(revoked.load() == nil)
    }

    func testDeviceRevocationInvalidatesExistingBearer() async throws {
        let fixture = try HubFixture.load()
        let vault = MemoryHubVault()
        let revoked = try await fixture.login(vault)
        let second = try await fixture.login()
        _ = try await second.revoke(deviceID: revoked.identity.deviceID)
        do {
            _ = try await revoked.status()
            XCTFail("Revoked bearer was accepted")
        } catch let error as HubError {
            XCTAssertTrue(error.isRevoked)
        }
        XCTAssertTrue(vault.load() == nil)
        XCTAssertEqual(vault.writes, 2, "Revocation must clear credentials without trying to rotate")
        try await verifyWriteAndReplay(second)
        try await second.logout()
    }

    private func verifyWriteAndReplay(_ client: HubClient) async throws {
        func id() -> String { UUID().uuidString.lowercased() }
        let title = "A+B & q=中 # " + id()
        let taskID = id()
        let mutation: JSON = [
            "mutationId": .string(id()), "entityId": .string(taskID), "command": "task.create",
            "baseVersion": nil, "occurredAt": .string(Date().ISO8601Format()),
            "payload": ["title": .string(title), "parentFolderId": nil, "noteId": .string(id())]
        ]
        let batch: JSON = [
            "protocolVersion": 2, "clientId": .string(client.identity.clientID), "mutations": [mutation]
        ]
        let body = try batch.encoded()
        _ = try await client.push(body)
        let replay = try await client.push(body)
        XCTAssertEqual(replay["results"].array?.first?["replayed"], true)
        let found = try await client.search(query: title)
        XCTAssertEqual(found["items"].array?.count, 1)
        let detail = try await client.detail(taskID: taskID)
        XCTAssertTrue(detail["task"]["title"].string == title)
        let version = try XCTUnwrap(detail["task"]["version"].int)
        let deletion = id()
        _ = try await client.deleteTask(taskID: taskID, baseVersion: version, mutationID: deletion)
        _ = try await client.deleteTask(taskID: taskID, baseVersion: version, mutationID: deletion)
        let deleted = try await client.search(query: title)
        XCTAssertEqual(deleted["items"].array?.count, 0)
    }

    #if canImport(Darwin)
    func testSocketReadyAndCancellation() async throws {
        let client = try await HubFixture.load().login()
        let ready = expectation(description: "Authenticated socket received ready")
        ready.assertForOverFulfill = false
        let watcher = Task { try await client.watch { ready.fulfill() } }
        await fulfillment(of: [ready], timeout: 10)
        watcher.cancel()
        do { try await watcher.value } catch is CancellationError {}
        try await client.logout()
    }
    #endif
}

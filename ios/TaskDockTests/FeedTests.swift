import Foundation
import XCTest
@testable import TaskDock

final class FeedTests: XCTestCase, @unchecked Sendable {
    private let identity = HubIdentity(hubID: newID(), ownerID: newID(), clientID: newID(),
                                       deviceID: newID(), username: "fixture", origin: "https://example.test")
    private let id = newID()
    private let position = "18446744073709551616"
    private let next = "18446744073709551617"

    private func directory() -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(newID())
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    private var settings: JSON {
        ["ownerId": .string(identity.ownerID), "version": 1, "timezone": "UTC",
         "weekStartsOn": 1, "defaultCaptureTarget": "ROOT"]
    }

    private var task: JSON {
        ["id": .string(id), "version": 1, "rank": .string(position), "title": "Prepare",
         "status": "TODO", "parentFolderId": nil]
    }

    private func change(_ kind: RecordKind, row: JSON, seq: String) -> JSON {
        ["seq": .string(seq), "entityType": .string(kind.rawValue),
         "entityId": row[kind == .settings ? "ownerId" : "id"], "entityVersion": row["version"],
         "operation": row["deletedAt"] == .null ? "upsert" : "delete", "snapshot": row]
    }

    private var legacy: JSON {
        var payload: JSON = ["cursor": .string(position)]
        for kind in RecordKind.allCases { payload[kind.collection] = [] }
        payload["settings"] = settings
        payload["tasks"] = [task]
        return payload
    }

    func testPagedCheckpointSurvivesRestartAndRejectsMismatchedPages() async throws {
        let root = directory()
        let store = try WorkspaceStore(identity: identity, directory: root)
        let manifest = try Manifest([
            "protocolVersion": 2, "cursor": .string(position), "snapshotId": .string(newID()),
            "expiresAt": .string(timestamp(Date().addingTimeInterval(600))), "pageCount": 2
        ])
        try await store.start(manifest)
        var page = manifest.raw
        page["page"] = 0
        page["nextPage"] = 1
        page["changes"] = [change(.settings, row: settings, seq: position)]
        try await store.mergePage(page, manifest: manifest, index: 0, pageSize: 1)
        await store.close()
        let resumed = try WorkspaceStore(identity: identity, directory: root)
        let saved = await resumed.metadata()
        XCTAssertEqual(saved.nextPage, 1)
        XCTAssertNil(saved.cursor)
        page["page"] = 1
        page["nextPage"] = .null
        page["changes"] = [change(.task, row: task, seq: position)]
        var invalid = page
        invalid["snapshotId"] = .string(newID())
        do {
            try await resumed.mergePage(invalid, manifest: manifest, index: 1, pageSize: 1)
            XCTFail("Accepted the wrong snapshot")
        } catch WorkspaceError.invalidResponse {}
        try await resumed.mergePage(page, manifest: manifest, index: 1, pageSize: 1)
        let view = await resumed.view()
        XCTAssertTrue(view.complete)
        XCTAssertEqual(view.tasks.first?.rank, position)
        XCTAssertNil(view.lastChecked)
    }

    func testMalformedChangeRollsBackRowsAndCursorAndGuardedDeletesKeepEdits() async throws {
        let store = try WorkspaceStore(identity: identity, directory: directory())
        try await store.mergeSnapshot(legacy, minimum: position)
        let initial = await store.view()
        let current = try XCTUnwrap(initial.tasks.first)
        try await store.apply([.task(current, title: "Local", status: nil)])
        var deleted = task
        deleted["version"] = 2
        deleted["deletedAt"] = .string(timestamp())
        let removal = change(.task, row: deleted, seq: next)
        var invalid: JSON = ["protocolVersion": 2, "nextCursor": .string(next),
                             "hasMore": false, "changes": [removal, removal]]
        do {
            _ = try await store.mergePull(invalid, from: position, target: next)
            XCTFail("Accepted duplicate incremental sequence")
        } catch WorkspaceError.invalidResponse {}
        let old = await store.metadata()
        XCTAssertEqual(old.cursor, position)
        XCTAssertNil(old.lastChecked)
        invalid["changes"] = [removal]
        _ = try await store.mergePull(invalid, from: position, target: next)
        let view = await store.view()
        XCTAssertEqual(view.tasks.first?.title, "Local")
        XCTAssertTrue(view.tasks.first?.pending == true)
        XCTAssertNotNil(view.lastChecked)
        let cursor = await store.cursor()
        XCTAssertEqual(cursor, next)
    }

    func testCanonicalRowsRejectForeignOwnersUnknownStatesAndNumericRanks() throws {
        var state = WorkspaceState()
        state.meta.ownerID = identity.ownerID
        for (key, value) in [("ownerId", JSON.string(newID())), ("status", "FUTURE"), ("rank", 123)] {
            var invalid = task
            invalid[key] = value
            XCTAssertThrowsError(try state.accept(invalid, kind: .task))
        }
        XCTAssertTrue(state.remote.isEmpty)
    }

    func testTodayIsUncappedAndDirectoryPagesDoNotAdvanceSyncCursor() async throws {
        let store = try WorkspaceStore(identity: identity, directory: directory())
        let pointID = newID()
        let day = "2026-12-19"
        let point: JSON = ["id": .string(pointID), "type": "DATE", "localDate": .string(day),
                           "rank": "1024", "version": 1]
        var items = [JSON]()
        for index in 1...101 {
            var member = task
            member["id"] = .string(newID())
            items.append(["id": .string(newID()), "taskId": member["id"], "task": member,
                          "timePointId": .string(pointID), "rank": .string(String(index)), "version": 1])
        }
        try await store.merge(today: ["point": point, "items": .array(items)], day: day)
        let firstPage: JSON = ["items": [["kind": "TASK", "task": task]],
                               "parentFolderId": nil, "nextCursor": "opaque"]
        try await store.merge(children: firstPage, parentID: nil)
        let view = await store.view()
        XCTAssertEqual(view.agenda(day: day).count, 101)
        XCTAssertTrue(view.moreChildren(parentID: nil))
        do {
            try await store.merge(children: ["items": [], "parentFolderId": nil, "nextCursor": nil],
                                  parentID: nil, cursor: "wrong")
            XCTFail("A different directory page was accepted")
        } catch WorkspaceError.interrupted {}
        let metadata = await store.metadata()
        XCTAssertEqual(metadata.childCursors[""], "opaque")
        XCTAssertNil(metadata.cursor)
        XCTAssertNil(metadata.lastChecked)
    }

    func testExpiryAndIncompleteRelationshipsPreservePriorBaseline() async throws {
        let store = try WorkspaceStore(identity: identity, directory: directory())
        try await store.mergeSnapshot(legacy, minimum: position)
        let expired = try Manifest([
            "protocolVersion": 2, "cursor": .string(next), "snapshotId": .string(newID()),
            "expiresAt": .string(timestamp(Date().addingTimeInterval(-60))), "pageCount": 1
        ])
        do {
            try await store.start(expired)
            XCTFail("Accepted an expired manifest")
        } catch WorkspaceError.expired {}
        var invalid = legacy
        invalid["cursor"] = .string(next)
        invalid["placements"] = [["id": .string(newID()), "version": 1, "rank": "1",
                                   "taskId": .string(id), "timePointId": .string(newID())]]
        do {
            try await store.mergeSnapshot(invalid, minimum: position)
            XCTFail("Accepted a placement with a missing destination")
        } catch WorkspaceError.invalidResponse {}
        let metadata = await store.metadata()
        XCTAssertEqual(metadata.cursor, position)
        XCTAssertNil(metadata.manifest)
        let current = await store.view()
        XCTAssertTrue(current.complete)
        XCTAssertEqual(current.tasks.first?.title, "Prepare")
    }

    func testLoopbackPreviewTodayAndPullDoNotConfuseCoverage() async throws {
        let client = try await HubFixture.load().login()
        let store = try WorkspaceStore(identity: client.identity, directory: directory())
        let feed = Feed(hub: client, store: store)
        let day = "2026-12-19"
        try await store.merge(preview: client.preview(localDate: day), day: day)
        let partial = await store.view()
        XCTAssertFalse(partial.complete)
        XCTAssertFalse(partial.dayCovered(day))
        try await feed.today(localDate: day)
        let today = await store.view()
        XCTAssertTrue(today.dayCovered(day))
        XCTAssertFalse(today.complete)
        try await feed.children(parentID: nil, cursor: nil)
        try await feed.refresh(localDate: day)
        let complete = await store.view()
        XCTAssertTrue(complete.complete)
        XCTAssertNotNil(complete.lastChecked)
        try await store.commit { $0.meta.cursor = "999999999999999999999999" }
        do {
            try await feed.refresh(localDate: day)
            XCTFail("An ahead cursor must never be overwritten")
        } catch WorkspaceError.history {}
        let frozen = await store.metadata()
        XCTAssertTrue(frozen.frozen)
        XCTAssertNil(frozen.lastChecked)
        try await client.logout()
    }
}

import XCTest
@testable import TaskDock

final class WorkspaceTests: XCTestCase, @unchecked Sendable {
    private func root() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent(newID(), isDirectory: true)
    }

    private func identity() -> HubIdentity {
        HubIdentity(hubID: newID(), ownerID: newID(), clientID: newID(), deviceID: newID(),
                    username: "Test", origin: "https://example.invalid")
    }

    func testAtomicSaveAndRecovery() async throws {
        let directory = root()
        let owner = identity()
        let store = try WorkspaceStore(identity: owner, directory: directory)
        let capture = Edit.capture(title: "Check indexes", note: "#缓存 https://example.invalid/#ignore",
                                   folderID: nil, schedule: .day("2026-12-21"))
        do {
            try await store.apply([capture, .folder(title: " ", parentID: nil)])
            XCTFail("Invalid second edit must roll back the first")
        } catch WorkspaceError.invalid {}
        let empty = await store.view()
        XCTAssertTrue(empty.tasks.isEmpty)
        XCTAssertTrue(empty.queue.isEmpty)
        try await store.apply([capture])
        try await store.saveDraft("scene1", value: "Unsaved")
        await store.close()
        let restored = try WorkspaceStore(identity: owner, directory: directory)
        let view = await restored.view()
        XCTAssertEqual(view.tasks.count, 1)
        XCTAssertNil(view.tasks.first?.referenceID)
        XCTAssertEqual(view.agenda(day: "2026-12-21").count, 1)
        XCTAssertFalse(view.dayCovered("2026-12-21"))
        XCTAssertEqual(view.queue.map(\.command), ["task.create", "note.update"])
        XCTAssertTrue(view.queue[1].blocked)
        XCTAssertEqual(view.tagged("缓存").count, 1)
        XCTAssertTrue(view.tagged("#ignore").isEmpty)
        XCTAssertEqual(view.search("缓存").count, 1)
        let draft = await restored.draft("scene1")
        XCTAssertEqual(draft, "Unsaved")
        XCTAssertThrowsError(try WorkspaceStore(identity: identity(), directory: directory))
    }

    func testReceiptSetIsAtomicAndRetriesAreIdentical() async throws {
        let store = try WorkspaceStore(identity: identity(), directory: root())
        try await store.seedComplete()
        try await store.apply([.folder(title: "One", parentID: nil), .folder(title: "Two", parentID: nil)])
        let prepared = try await store.prepare()
        let batch = try XCTUnwrap(prepared)
        XCTAssertEqual(batch.ids.count, 2)
        let invalid: JSON = ["mutationId": .string(batch.ids[0]), "status": "rejected", "error": ["code": "INVALID"]]
        do {
            try await store.receive(["protocolVersion": 2, "results": [invalid, invalid]], for: batch)
            XCTFail("Duplicate results must roll back")
        } catch WorkspaceError.invalidResponse {}
        let retried = try await store.prepare()
        XCTAssertEqual(retried?.body, batch.body)
        let queue = await store.view().queue
        XCTAssertEqual(queue.count, 2)
        XCTAssertTrue(queue.allSatisfy { $0.reason == nil })
    }

    func testByteBudgetAndDecimalOrder() async throws {
        let store = try WorkspaceStore(identity: identity(), directory: root())
        try await store.seedComplete()
        do {
            try await store.apply([.capture(title: "Large", note: String(repeating: "中", count: 310_000),
                                            folderID: nil, schedule: nil)])
            XCTFail("An oversize note must not leave a task behind")
        } catch WorkspaceError.tooLarge {}
        let queue = await store.view().queue
        XCTAssertTrue(queue.isEmpty)
        XCTAssertTrue(DecimalKey.less("9007199254740992", "9007199254740993"))
        XCTAssertTrue(DecimalKey.less("0999", "1000"))
        XCTAssertFalse(DecimalKey.less("0003", "3"))
        let day = CalendarDay(try XCTUnwrap(TimeZone(identifier: "America/New_York")))
        let spring = try XCTUnwrap(day.date("2026-03-08"))
        XCTAssertEqual(day.nextMidnight(after: spring).timeIntervalSince(day.calendar.startOfDay(for: spring)), 23 * 3600)
        XCTAssertNil(day.date("2026-02-29"))
    }

    @MainActor
    func testPrivatePublicationAndRevocation() async throws {
        let store = try WorkspaceStore(identity: identity(), directory: root())
        try await store.seedComplete()
        try await store.apply([.capture(title: "Private title", note: "Secret note", folderID: nil, schedule: nil)])
        let folder = root()
        let counts = try await store.snapshot()
        try WidgetPublisher.publish(counts, to: folder)
        let shared = try XCTUnwrap(WidgetSnapshot.read(named: true, from: folder))
        let summary = String(decoding: try JSONEncoder().encode(shared), as: UTF8.self)
        XCTAssertFalse(summary.contains("Private title"))
        XCTAssertFalse(summary.contains("Secret note"))
        XCTAssertEqual(shared.slices.first { $0.id == "open" }?.openCount, 1)
        var preferences = LocalPreferences()
        preferences.widgetPrivacy = .interactive
        try await store.preferences(preferences)
        let named = try await store.snapshot()
        try WidgetPublisher.publish(named, to: folder)
        let snapshot = try XCTUnwrap(WidgetSnapshot.read(named: true, from: folder))
        let row = try XCTUnwrap(snapshot.slices.flatMap(\.rows).first)
        XCTAssertNil(row.nonce, "Never act on a pending row")
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self).contains("Secret note"))
        let route = try XCTUnwrap(URL(string: "taskdock://task/\(snapshot.scopeEpoch)/\(row.id)"))
        let resolved = await store.link(route)
        let item = await store.view().tasks[0]
        XCTAssertEqual(resolved, .task(item.id))
        XCTAssertNil(WidgetSnapshot.read(named: true, at: snapshot.validUntil, from: folder))
        preferences.widgetPrivacy = .hidden
        try await store.preferences(preferences)
        let revoked = await store.link(route)
        XCTAssertEqual(revoked, .unavailable)
        try WidgetPublisher.publish(nil, to: folder)
        XCTAssertNil(WidgetSnapshot.read(named: true, from: folder))
    }

    func testRelationshipsAndCascadesAgainstHub() async throws {
        let hub = try await HubFixture.load().login()
        let store = try WorkspaceStore(identity: hub.identity, directory: root())
        let engine = SyncEngine(hub: hub, store: store)
        try await engine.run()
        let title = newID()
        try await store.apply([.folder(title: title, parentID: nil), .workflow(name: title), .event(title: title)])
        let created = await store.view()
        let folder = try XCTUnwrap(created.folders.first { $0.title == title })
        let workflow = try XCTUnwrap(created.workflows.first { $0.title == title })
        let stage = try XCTUnwrap(created.stages.first { $0.workflowID == workflow.id })
        let event = try XCTUnwrap(created.points.first { $0.title == title })
        try await store.apply([.capture(title: title, note: "", folderID: folder.id, schedule: .point(event.id))])
        let before = await store.view()
        let task = try XCTUnwrap(before.tasks.first { $0.title == title })
        try await store.apply([.join(taskID: task.id, stageID: stage.id),
                               .addStep(taskID: task.id, title: "Review", markdown: "Later"),
                               .stage(workflowID: workflow.id, name: "Later")])
        try await engine.run()
        let after = await store.view()
        XCTAssertTrue(after.queue.isEmpty)
        let current = try XCTUnwrap(after.task(task.id))
        let step = try XCTUnwrap(after.steps.first { $0.taskID == task.id })
        let member = try XCTUnwrap(after.memberships.first { $0.taskID == task.id })
        let second = try XCTUnwrap(after.stages.first { $0.workflowID == workflow.id && $0.id != stage.id })
        let link = try XCTUnwrap(after.placements.first { $0.taskID == task.id })
        let point = try XCTUnwrap(after.points.first { $0.id == event.id })
        try await store.apply([.move(member, parentID: second.id), .move(current, parentID: nil),
                               .step(step, title: nil, markdown: nil, status: .done),
                               .reschedule(link, target: .day(after.today), copy: true), .reach(point, true)])
        try await engine.run()
        let updated = await store.view()
        XCTAssertTrue(updated.queue.isEmpty)
        XCTAssertEqual(updated.placements.filter { $0.taskID == task.id }.count, 2)
        XCTAssertNil(updated.task(task.id)?.parentFolderID)
        XCTAssertEqual(updated.steps.first { $0.id == step.id }?.status, .done)
        XCTAssertEqual(updated.memberships.first { $0.id == member.id }?.stageID, second.id)
        try await store.merge(detail: hub.detail(taskID: task.id), taskID: task.id)
        try await store.apply([.remove(try XCTUnwrap(updated.points.first { $0.id == event.id })),
                               .remove(try XCTUnwrap(updated.workflows.first { $0.id == workflow.id }))])
        try await engine.run()
        let final = await store.view()
        XCTAssertTrue(final.queue.isEmpty)
        XCTAssertEqual(final.placements.filter { $0.taskID == task.id }.count, 1)
        XCTAssertFalse(final.memberships.contains { $0.taskID == task.id })
        XCTAssertNotNil(final.task(task.id))
        try await hub.logout()
    }

    func testCaptureLostResponseAndWidgetConflictAgainstHub() async throws {
        let fixture = try HubFixture.load()
        let hub = try await fixture.login()
        let other = try await fixture.login()
        let directory = root()
        let store = try WorkspaceStore(identity: hub.identity, directory: directory)
        let second = try WorkspaceStore(identity: other.identity, directory: root())
        let peer = SyncEngine(hub: other, store: second)
        let initial = SyncEngine(hub: hub, store: store)
        try await initial.run()
        try await peer.run()
        let day = await store.view().today
        let title = newID()
        try await store.apply([.capture(title: title, note: "Indexes", folderID: nil, schedule: .day(day))])
        try await second.apply([.capture(title: "Another", note: "", folderID: nil, schedule: .day(day))])
        try await peer.run()
        try await Feed(hub: hub, store: store).refresh(onProgress: {})
        let firstAttempt = try await store.prepare()
        let batch = try XCTUnwrap(firstAttempt)
        _ = try await hub.push(batch.body) // simulate an accepted write whose response was lost
        await store.close()
        let restarted = try WorkspaceStore(identity: hub.identity, directory: directory)
        let engine = SyncEngine(hub: hub, store: restarted)
        try await Feed(hub: hub, store: restarted).refresh(onProgress: {})
        let secondAttempt = try await restarted.prepare()
        let replay = try XCTUnwrap(secondAttempt)
        XCTAssertEqual(batch.body, replay.body)
        let reply = try await hub.push(replay.body)
        XCTAssertEqual(reply["results"].array?.first?["replayed"], true)
        try await restarted.receive(reply, for: replay)
        try await engine.run()
        try await peer.run()
        let synced = await second.view()
        XCTAssertEqual(synced.agenda(day: day).filter { $0.title == title }.count, 1)
        let remote = try XCTUnwrap(synced.tasks.first { $0.title == title })
        XCTAssertNotNil(remote.referenceID)
        XCTAssertEqual(synced.note(for: remote.id)?.markdown, "Indexes")

        var preferences = LocalPreferences()
        preferences.widgetPrivacy = .interactive
        try await restarted.preferences(preferences)
        let published = try await restarted.snapshot()
        let snapshot = try XCTUnwrap(published)
        let row = try XCTUnwrap(snapshot.slices.flatMap(\.rows).first { $0.title == title })
        let action = WidgetAction(epoch: snapshot.scopeEpoch, handle: row.id, nonce: try XCTUnwrap(row.nonce),
                                  generation: snapshot.generation, version: row.version, revision: row.revision,
                                  expected: row.status, done: true)
        try await restarted.complete(action)
        try await restarted.complete(action)
        let pending = await restarted.view()
        XCTAssertEqual(pending.queue.count, 1)
        XCTAssertEqual(pending.task(remote.id)?.status, .done)
        try await second.apply([.task(remote, title: "Changed remotely", status: .inProgress)])
        try await peer.run()
        try await engine.run()
        let conflict = await restarted.view()
        let issue = try XCTUnwrap(conflict.queue.first)
        XCTAssertTrue(issue.canRetry)
        XCTAssertEqual(conflict.task(remote.id)?.title, "Changed remotely")
        XCTAssertEqual(conflict.task(remote.id)?.status, .done)
        try await restarted.resolve(issue, .keepMine)
        let rebased = await restarted.view()
        XCTAssertNotEqual(rebased.queue.first?.id, issue.id)
        try await engine.run()
        try await peer.run()
        let verified = await second.view()
        XCTAssertEqual(verified.task(remote.id)?.status, .done)
        XCTAssertEqual(verified.task(remote.id)?.title, "Changed remotely")
        XCTAssertTrue(verified.queue.isEmpty)
        try await hub.logout()
        try await other.logout()
    }
}

private extension WorkspaceStore {
    func seedComplete() throws {
        try commit {
            $0.meta.cursor = "0"
            $0.meta.lastChecked = Date()
        }
    }
}

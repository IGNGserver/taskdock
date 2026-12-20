import Foundation
import XCTest
@testable import TaskDock

final class PresentationTests: XCTestCase {
    func testRoutesSurviveCollapseAndRestoreOnlyInSelectedWorkspace() {
        var route = SceneRoute(workspaceID: "one")
        route.push(.task("a"))
        route.tab = .browse
        route.push(.directory)
        route.push(.folder("child"))
        route.push(.task("b"))
        XCTAssertEqual(route.collectionPath, [.directory, .folder("child")])
        XCTAssertEqual(route.taskID, "b")
        XCTAssertEqual(route[.today], [.task("a")])
        route.push(.task("c"))
        XCTAssertEqual(route[.browse], [.directory, .folder("child"), .task("c")])
        let saved = route.encoded() ?? ""
        XCTAssertEqual(SceneRoute.restore(saved, workspaceID: "one"), route)
        XCTAssertEqual(SceneRoute.restore(saved, workspaceID: "two"), SceneRoute(workspaceID: "two"))
        XCTAssertEqual(SceneRoute.restore("corrupt", workspaceID: "one"), SceneRoute(workspaceID: "one"))
        route.select(.workflow("board"))
        XCTAssertEqual(route.tab, .workflows)
        XCTAssertNil(route.taskID)
    }

    func testValidationUsesServerUTF16LengthAndNormalizesUnicodeTags() {
        let title = String(repeating: "📋", count: 250)
        XCTAssertEqual(EditorRules.title(" \n" + title), title)
        XCTAssertNil(EditorRules.title(title + "a"))
        XCTAssertNil(EditorRules.title(" \t  "))
        XCTAssertEqual(EditorRules.hashtag(" #发布_é "), "#发布_é")
        XCTAssertEqual(EditorRules.hashtag("cafe\u{301}"), "#café")
        XCTAssertNil(EditorRules.hashtag("a b"))
        XCTAssertNil(EditorRules.hashtag("##"))
        XCTAssertNil(EditorRules.hashtag("https://example.org/#task"))
    }

    func testMarkdownNeverOpensCommandsOrCredentials() throws {
        for raw in ["javascript:alert(1)", "taskdock://capture", "http://example.org", "https://user@example.org"] {
            XCTAssertFalse(EditorRules.canOpen(try XCTUnwrap(URL(string: raw))))
        }
        XCTAssertTrue(EditorRules.canOpen(try XCTUnwrap(URL(string: "https://example.org/path"))))
    }

    func testUnknownNoteDoesNotBecomeAnEmptyEdit() {
        var draft = EditorDraft(title: "Task", status: .todo, markdown: nil)
        XCTAssertNil(draft.note)
        draft.title.value = "Edited"
        draft.refresh(title: "Task", status: .done, markdown: "Downloaded")
        XCTAssertEqual(draft.note?.value, "Downloaded")
        XCTAssertEqual(draft.status.value, .done)
        XCTAssertEqual(draft.title.value, "Edited")
        XCTAssertFalse(draft.collides(title: "Task", status: .done, markdown: "Downloaded"))
        XCTAssertTrue(draft.collides(title: "Elsewhere", status: .done, markdown: "Downloaded"))
    }

    func testPendingSaveRetainsNewerKeystrokesAndCompetingNotes() {
        var draft = EditorDraft(title: "Task", status: .inProgress, markdown: "Start")
        draft.title.value = "  First  "
        draft.note?.value = "Part"
        let submitted = draft
        draft.note?.value = "Part two"
        draft.saved(submitted)
        XCTAssertEqual(draft.title.value, "First")
        XCTAssertFalse(draft.title.changed)
        XCTAssertEqual(draft.note?.value, "Part two")
        XCTAssertTrue(draft.changed)
        XCTAssertFalse(draft.collides(title: "First", status: .done, markdown: "Part"))
        XCTAssertTrue(draft.collides(title: "First", status: .done, markdown: "Other window"))
        XCTAssertTrue(draft.collides(title: "First", status: .done, markdown: nil))
        draft.refresh(title: "First", status: .done, markdown: "Part two")
        XCTAssertFalse(draft.changed)
    }

    func testManualOrderUsesExactlyOneExistingNeighbor() throws {
        let list = ["a", "b", "c", "d"]
        let first = try XCTUnwrap(OrderedMove(list, from: IndexSet(integer: 3), to: 0))
        XCTAssertEqual(first.ordered, ["d", "a", "b", "c"])
        XCTAssertNil(first.after)
        XCTAssertEqual(first.before, "a")
        let last = try XCTUnwrap(OrderedMove(list, from: IndexSet(integer: 1), to: 4))
        XCTAssertEqual(last.ordered, ["a", "c", "d", "b"])
        XCTAssertNil(last.before)
        XCTAssertEqual(last.after, "d")
        XCTAssertNil(OrderedMove(list, from: IndexSet(integer: 2), to: 3))
        XCTAssertNil(OrderedMove(list, from: IndexSet(integersIn: 1...2), to: 4))
        XCTAssertNil(OrderedMove(list, from: IndexSet(integer: 9), to: 4))
    }
}

extension PresentationTests {
    private func item(_ id: String, kind: RecordKind = .task, data: JSON = [:], revision: Int = 1) -> WorkItem {
        WorkItem(key: RecordKey(kind, id), revision: revision, pending: false, needsReview: false, data: data)
    }

    private func fixture(complete: Bool = true) -> WorkspaceView {
        let tasks = [
            item("a", data: ["title": "Schedule", "status": "IN_PROGRESS"]),
            item("b", data: ["title": "Inbox"]),
            item("c", data: ["title": "Done", "status": "DONE", "parentFolderId": "child"])
        ]
        let folders = [item("parent", kind: .folder), item("child", kind: .folder, data: ["parentFolderId": "parent"])]
        let points = [item("event", kind: .timePoint, data: ["type": "EVENT"])]
        let placements = [item("placement", kind: .placement, data: ["taskId": "a", "timePointId": "event"])]
        return WorkspaceView(
            workspaceID: "test", tasks: tasks, folders: folders, notes: [], steps: [], points: points,
            placements: placements, workflows: [], stages: [], memberships: [], settings: nil,
            timezone: .current, weekStartsOn: 1, useRecentFolder: true, today: "2026-12-19",
            complete: complete, lastChecked: nil, preferences: LocalPreferences(recentFolderID: "child"), queue: []
        )
    }

    func testCaptureSeparatesSourceFolderAndCalendarDay() {
        let ws = fixture()
        XCTAssertNil(ws.captureSeed(in: .inbox, day: ws.today).folderID)
        XCTAssertNil(ws.captureSeed(in: .browse, day: ws.today).schedule)
        XCTAssertEqual(ws.captureSeed(in: .today, day: nil).folderID, "child")
        XCTAssertEqual(ws.captureSeed(in: .today, day: "2026-12-01").schedule, .day(ws.today))
        XCTAssertEqual(ws.captureSeed(in: .plan, day: "2026-12-01").schedule, .day("2026-12-01"))
        XCTAssertEqual(ws.captureSeed(in: .event("event"), day: nil).schedule, .point("event"))
        XCTAssertEqual(ws.captureSeed(in: .folder("parent"), day: nil).folderID, "parent")
        XCTAssertNil(ws.captureSeed(in: .folder("missing"), day: nil).folderID)
    }

    func testDirectoryAncestorsProgressAndCycleProtection() {
        let ws = fixture()
        let index = DirectoryIndex(ws.folders)
        XCTAssertEqual(index.counts(for: ws.tasks)["parent"]?.completed, 1)
        XCTAssertFalse(index.canMove(ws.folders[0], to: "child"))
        XCTAssertTrue(index.canMove(ws.folders[1], to: nil))
        XCTAssertFalse(index.canMove(ws.tasks[0], to: "missing"))
        XCTAssertEqual(ws.parents(for: "child"), [.directory, .folder("parent")])
        let bad = DirectoryIndex([item("x", kind: .folder, data: ["parentFolderId": "x"])])
        XCTAssertNil(bad.path(to: "x"))
    }

    func testRootTasksStayInInboxAndUnscheduledRequiresCoverage() {
        let ws = fixture()
        XCTAssertEqual(ws.tasks(in: .inbox).map(\.id), ["a", "b"])
        XCTAssertEqual(ws.tasks(in: .unscheduled).map(\.id), ["b"])
        XCTAssertEqual(ws.tasks(in: .completed).map(\.id), ["c"])
        XCTAssertTrue(fixture(complete: false).tasks(in: .unscheduled).isEmpty)
        XCTAssertFalse(fixture(complete: false).canReorder(ws.tasks))
        XCTAssertFalse(ws.canReorder(Array(repeating: ws.tasks[0], count: 1_001)))
    }

    func testInternalDragContainsNoTaskTextAndRejectsStaleRevisions() throws {
        let ws = fixture()
        let ref = DragReference(ws.tasks[0], scope: ws.workspaceID)
        let data = try JSONEncoder().encode(ref)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("Schedule"))
        XCTAssertEqual(ref.resolve(in: ws), ws.tasks[0])
        XCTAssertNil(DragReference(ws.tasks[0], scope: "other").resolve(in: ws))
        XCTAssertNil(DragReference(item("a", revision: 2), scope: ws.workspaceID).resolve(in: ws))
    }

    func testNotePreviewAndExplicitFieldMerge() {
        let markdown = "<script>run()</script>**Hello** ![pic](https://example.com/test)"
        XCTAssertEqual(EditorRules.preview(markdown), "**Hello** pic")
        var draft = EditorDraft(title: "Before", status: .todo, markdown: "Base")
        draft.note?.value = "Mine"
        draft.rebase(on: EditorDraft(title: "New title", status: .done, markdown: "Hub"))
        XCTAssertEqual(draft.title.value, "New title")
        XCTAssertEqual(draft.status.value, .done)
        XCTAssertEqual(draft.note?.value, "Mine")
        XCTAssertEqual(draft.note?.base, "Hub")
        XCTAssertTrue(draft.changed)
        let delta = LineChange(from: "a\nb\nc", to: "a\nx\ny\nc")
        XCTAssertEqual(delta.added, 2)
        XCTAssertEqual(delta.removed, 1)
    }
}

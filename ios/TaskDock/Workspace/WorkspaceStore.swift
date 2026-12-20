import Foundation

typealias Records = [RecordKey: JSON]

struct Metadata: Codable {
    var workspaceID = newID()
    var ownerID = ""
    var hubID = ""
    var cursor: String?
    var manifest: JSON?
    var nextPage = 0
    var lastChecked: Date?
    var frozen = false
    var dayMembers: [String: Set<String>]?
    var childMembers: [String: Set<RecordKey>]?
    var previewCoverage: JSON?
    var detailMembers: [String: Set<RecordKey>]?
    var coveredDays = Set<String>()
    var childCursors = [String: String]()
    var preferences = LocalPreferences()
    var serial = 0
    var publication = Publication()
}

struct WorkspaceState {
    var meta = Metadata()
    var drafts = [String: String]()
    var queue = [Command]()
    var remoteChanged = false
    var stageChanged = false
    var remote = Records() { didSet { remoteChanged = true } }
    var stage = Records() { didSet { stageChanged = true } }

    var complete: Bool { meta.cursor != nil && meta.manifest == nil && !meta.frozen }

    /// Canonical values remain separate from field-level overlays. A remote
    /// title change is visible even when a local status change is in conflict.
    func projection() -> [RecordKey: WorkItem] {
        var rows = [RecordKey: WorkItem]()
        for (key, row) in remote where row["deletedAt"] == .null {
            rows[key] = WorkItem(key: key, revision: row["version"].int ?? 0,
                                 pending: false, needsReview: false, data: row)
        }
        let failed = Set(queue.filter { $0.reason != nil }.map(\.id))
        for op in queue {
            for (key, patch) in op.patches {
                var row = rows[key]?.data ?? op.originals[key] ?? [:]
                for (name, value) in patch.object ?? [:] { row[name] = value }
                if row["deletedAt"] != .null { rows[key] = nil; continue }
                let review = op.reason != nil || !failed.isDisjoint(with: op.dependencies)
                rows[key] = WorkItem(key: key, revision: -op.serial, pending: true,
                                     needsReview: review, data: row)
            }
        }
        return rows
    }

    func view(at now: Date = Date()) -> WorkspaceView {
        let visible = projection()
        let groups = Dictionary(grouping: visible.values.filter { row in
            guard !complete && !row.pending else { return true }
            if let task = row.taskID, [.placement, .taskStep, .workflowTaskMembership].contains(row.kind),
               let members = meta.detailMembers?[task], !members.contains(row.key) { return false }
            if row.kind == .placement, let point = row.timePointID,
               let day = visible[RecordKey(.timePoint, point)]?.localDate,
               let members = meta.dayMembers?[day] { return members.contains(row.id) }
            return true
        }, by: \.kind)
        func items(_ kind: RecordKind) -> [WorkItem] {
            (groups[kind] ?? []).sorted(by: WorkItem.ranked)
        }
        let tasks = items(.task).sorted { $0.status.order < $1.status.order }
        let settings = items(.settings).first
        let zone = settings?.data["timezone"].string.flatMap(TimeZone.init(identifier:)) ?? .current
        return WorkspaceView(
            workspaceID: meta.workspaceID, tasks: tasks, folders: items(.folder), notes: items(.note),
            steps: items(.taskStep), points: items(.timePoint), placements: items(.placement),
            workflows: items(.workflow), stages: items(.workflowStage), memberships: items(.workflowTaskMembership),
            settings: settings, timezone: zone, weekStartsOn: settings?.data["weekStartsOn"].int ?? 1,
            useRecentFolder: settings?.data["defaultCaptureTarget"] == "RECENT_FOLDER",
            today: CalendarDay(zone).string(now), complete: complete, lastChecked: meta.lastChecked,
            preferences: meta.preferences, queue: queue.map { $0.review(in: self) },
            coveredDays: meta.coveredDays, childCursors: meta.childCursors,
            childMembers: complete ? nil : meta.childMembers
        )
    }
}

actor WorkspaceStore {
    let identity: HubIdentity
    private let db: Database
    private(set) var state: WorkspaceState
    private var active = true

    init(identity: HubIdentity, directory: URL) throws {
        self.identity = identity
        let database = try Database(directory: directory)
        db = database
        var loaded = try database.load()
        let old = loaded
        if loaded.meta.hubID.isEmpty {
            loaded.meta.hubID = identity.hubID
            loaded.meta.ownerID = identity.ownerID
        }
        guard identity.hubID == loaded.meta.hubID, identity.ownerID == loaded.meta.ownerID else {
            throw WorkspaceError.inactive
        }
        try database.save(loaded, replacing: old)
        state = loaded
    }

    func commit<T>(dirty: Bool = true, _ body: (inout WorkspaceState) throws -> T) throws -> T {
        guard active else { throw WorkspaceError.inactive }
        var next = state
        next.remoteChanged = false
        next.stageChanged = false
        let result = try body(&next)
        if dirty { next.meta.publication.dirty = true }
        try db.save(next, replacing: state)
        state = next
        return result
    }

    func view() -> WorkspaceView { state.view() }

    func close() {
        try? commit { $0.meta.publication = Publication() }
        active = false
    }

    func apply(_ edits: [Edit]) throws {
        try commit { state in
            for edit in edits { try state.enqueue(edit, client: identity.clientID) }
        }
    }

    func preferences(_ value: LocalPreferences) throws {
        try commit {
            if value.widgetPrivacy != $0.meta.preferences.widgetPrivacy || value.pins != $0.meta.preferences.pins {
                $0.meta.publication = Publication()
            }
            $0.meta.preferences = value
        }
    }

    func draft(_ key: String) -> String? { state.drafts[key] }

    func saveDraft(_ key: String, value: String?) throws {
        try commit(dirty: false) { $0.drafts[key] = value }
    }

    func recoveryExport() throws -> Data {
        struct Recovery: Encodable {
            let drafts: [String: String]
            let edits: [Command]
        }
        return try JSONEncoder().encode(Recovery(drafts: state.drafts, edits: state.queue))
    }
}

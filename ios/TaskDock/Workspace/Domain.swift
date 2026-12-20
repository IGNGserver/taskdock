import Foundation

func newID() -> String { UUID().uuidString.lowercased() }

func timestamp(_ date: Date = Date()) -> String {
    date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
}

func instant(_ value: String?) -> Date? {
    guard let value else { return nil }
    return (try? Date(value, strategy: .iso8601)) ??
        (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
}

/// Rank and feed positions are unbounded decimal strings, including above 2^53.
enum DecimalKey {
    static func valid(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { (48...57).contains($0) }
    }

    static func normalized(_ value: String) -> String {
        let digits = value.drop { $0 == "0" }
        return digits.isEmpty ? "0" : String(digits)
    }

    static func less(_ lhs: String, _ rhs: String) -> Bool {
        let a = normalized(lhs), b = normalized(rhs)
        return a.utf8.count == b.utf8.count ? a < b : a.utf8.count < b.utf8.count
    }
}

enum RecordKind: String, Codable, CaseIterable, Sendable {
    case task, folder, note, taskStep, placement, timePoint, workflow
    case workflowStage, workflowTaskMembership, settings

    var collection: String {
        switch self {
        case .workflowStage: "workflowStages"
        case .workflowTaskMembership: "workflowTaskMemberships"
        case .timePoint: "timePoints"
        case .taskStep: "taskSteps"
        case .settings: "settings"
        default: rawValue + "s"
        }
    }
}

struct RecordKey: Hashable, Codable, Sendable {
    let kind: RecordKind
    let id: String

    init(_ kind: RecordKind, _ id: String) {
        self.kind = kind
        self.id = id
    }

    var storage: String { "\(kind.rawValue)/\(id)" }
}

/// An immutable, revision-stamped row. Never pass a mutable database object to a
/// scene. Server versions are distinct from the optimistic revision used by Save.
struct WorkItem: Identifiable, Hashable, Sendable {
    let key: RecordKey
    let revision: Int
    let pending: Bool
    let needsReview: Bool
    let data: JSON

    var id: String { key.id }
    var kind: RecordKind { key.kind }
    var title: String { data["title"].string ?? data["name"].string ?? "" }
    var rank: String { data["rank"].string ?? "0" }
    var status: TaskStatus { data["status"].string.flatMap(TaskStatus.init) ?? .todo }
    var version: Int { data["version"].int ?? 0 }
    var markdown: String { data["contentMarkdown"].string ?? data["noteMarkdown"].string ?? "" }
    var parentFolderID: String? { data["parentFolderId"].string }
    var referenceID: String? { data["referenceId"].string }
    var taskID: String? { data["taskId"].string }
    var timePointID: String? { data["timePointId"].string }
    var workflowID: String? { data["workflowId"].string }
    var stageID: String? { data["stageId"].string }
    var hiddenTaskCount: Int { data["hiddenTaskCount"].int ?? 0 }
    var localDate: String? { data["localDate"].string }
    var completedAt: Date? { instant(data["completedAt"].string) }
    var reachedAt: Date? { instant(data["reachedAt"].string) }
    var createdAt: Date? { instant(data["createdAt"].string) }
    var updatedAt: Date? { instant(data["updatedAt"].string) }

    static func ranked(_ a: Self, _ b: Self) -> Bool {
        let lhs = DecimalKey.normalized(a.rank), rhs = DecimalKey.normalized(b.rank)
        return lhs == rhs ? a.id < b.id : DecimalKey.less(lhs, rhs)
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.key == rhs.key && lhs.revision == rhs.revision &&
        lhs.pending == rhs.pending && lhs.needsReview == rhs.needsReview && lhs.data == rhs.data
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(key)
        hasher.combine(revision)
    }
}

struct LocalPreferences: Codable, Equatable, Sendable {
    var pins = [String]()
    var tags = [String]()
    var recentFolderID: String?
    var widgetPrivacy: WidgetPrivacy = .counts
    var appearance = "system"
    var accent = "system"
    var collapseDone = true
    var reminderMinutes: Int?
}

struct WorkspaceView: Sendable {
    let workspaceID: String
    let tasks, folders, notes, steps, points, placements, workflows, stages, memberships: [WorkItem]
    let settings: WorkItem?
    let timezone: TimeZone
    let weekStartsOn: Int
    let useRecentFolder: Bool
    let today: String
    let complete: Bool
    let lastChecked: Date?
    let preferences: LocalPreferences
    let queue: [PendingEdit]

    var coveredDays = Set<String>()
    var childCursors = [String: String]()

    var childMembers: [String: Set<RecordKey>]?

    func isListed(_ row: WorkItem) -> Bool {
        row.pending || (childMembers?[row.parentFolderID ?? ""]?.contains(row.key) ?? true)
    }

    static func empty(workspaceID: String = "offline") -> Self {
        Self(workspaceID: workspaceID, tasks: [], folders: [], notes: [], steps: [], points: [], placements: [], workflows: [], stages: [], memberships: [], settings: nil, timezone: .current, weekStartsOn: 1, useRecentFolder: false, today: CalendarDay(.current).string(Date()), complete: false, lastChecked: nil, preferences: LocalPreferences(), queue: [])
    }

    func task(_ id: String) -> WorkItem? { tasks.first { $0.id == id } }
    func folder(_ id: String) -> WorkItem? { folders.first { $0.id == id } }
    func note(for taskID: String) -> WorkItem? { notes.first { $0.taskID == taskID } }
    func agenda(day: String) -> [WorkItem] {
        let pointIDs = Set(points.filter { $0.localDate == day && $0.data["type"].string == "DATE" }.map(\.id))
        let indexed = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
        var seen = Set<String>()
        let placed = placements.compactMap { placement -> WorkItem? in
            guard pointIDs.contains(placement.timePointID ?? ""), let id = placement.taskID,
                  seen.insert(id).inserted else { return nil }
            return indexed[id]
        }
        return placed.sorted { $0.status.order < $1.status.order }
    }

    func dayCovered(_ day: String) -> Bool { complete || coveredDays.contains(day) }
    func moreChildren(parentID: String?) -> Bool { childCursors[parentID ?? ""] != nil }
    func localDate(_ date: Date) -> String { CalendarDay(timezone).string(date) }
    func date(_ day: String) -> Date? { CalendarDay(timezone).date(day) }

    private func matching(_ matches: (String) -> Bool) -> [WorkItem] {
        let matched = Set(notes.filter { matches($0.markdown) }.compactMap(\.taskID))
        return tasks.filter { matches($0.title) || matched.contains($0.id) || matches($0.referenceID ?? "") }
    }

    func search(_ query: String) -> [WorkItem] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return needle.isEmpty ? tasks : matching { $0.localizedCaseInsensitiveContains(needle) }
    }

    func tagged(_ hashtag: String) -> [WorkItem] {
        let name = hashtag.hasPrefix("#") ? String(hashtag.dropFirst()) : hashtag
        guard !name.isEmpty else { return [] }
        let token = #"(?i)(?<![\p{L}\p{M}\p{N}_])#"# + NSRegularExpression.escapedPattern(for: name)
            + #"(?![\p{L}\p{M}\p{N}_-])"#
        return matching {
            let text = $0.replacingOccurrences(of: #"(?is)(?:```|~~~).*?(?:```|~~~|$)|https?://\S+"#, with: " ", options: .regularExpression)
            return text.range(of: token, options: .regularExpression) != nil
        }
    }
}

enum Schedule: Hashable, Codable, Sendable {
    case day(String), point(String)
}

enum Edit: Sendable {
    case capture(title: String, note: String, folderID: String?, schedule: Schedule?)
    case task(WorkItem, title: String?, status: TaskStatus?)
    case note(WorkItem, markdown: String)
    case addStep(taskID: String, title: String, markdown: String)
    case step(WorkItem, title: String?, markdown: String?, status: TaskStatus?)
    case folder(title: String, parentID: String?)
    case rename(WorkItem, String)
    case move(WorkItem, parentID: String?, beforeID: String? = nil, afterID: String? = nil)
    case event(title: String)
    case reach(WorkItem, Bool)
    case schedule(taskID: String, target: Schedule)
    case reschedule(WorkItem, target: Schedule, copy: Bool)
    case reorder([WorkItem])
    case workflow(name: String)
    case stage(workflowID: String, name: String)
    case join(taskID: String, stageID: String)
    case remove(WorkItem)
    case settings(timezone: String, weekStartsOn: Int, useRecentFolder: Bool)
}

struct PendingEdit: Identifiable, Sendable, Equatable {
    let id, entityID, command, title: String
    let occurredAt: Date
    let widget: Bool
    let reason: String?
    let base, mine, hub: [String: String]
    let dependentCount: Int
    let canRetry, blocked, canMerge: Bool
}

enum Resolution: Sendable {
    case useHub, keepMine, merge(field: String, value: String)
}

enum AppLink: Equatable, Sendable {
    case today, inbox, open, capture, sync, task(String), folder(String), unavailable
}

struct LinkedDevice: Identifiable, Sendable {
    let id, name, platform: String
    let lastSeenAt: Date?
    let revoked: Bool
}

struct DeletePreview: Identifiable, Sendable {
    let id, title: String
    let expiresAt: Date
    let folderCount, taskCount, noteCount, stepCount, placementCount, workflowMembershipCount: Int
    let token: String
}

struct Rollover: Sendable {
    let createdIDs: [String]
    let skipped: Int
    let targetDate: String
}

enum WorkspaceError: String, LocalizedError {
    case invalid = "Check the title, destination and date, then try again."
    case tooLarge = "This change is too large to sync. Shorten the note and try again."
    case missing = "This item is unavailable. Refresh the workspace."
    case changed = "This item changed. Review the latest version before saving."
    case cycle = "A folder cannot be moved inside itself."
    case duplicate = "This task is already in the destination."
    case lastStage = "Keep at least one stage in the workflow."
    case unsafe = "Connect and finish syncing changes before continuing."
    case expired = "This confirmation expired. Request a new preview."
    case incompatible = "Update TaskDock to open this workspace. The existing data is preserved."
    case storage = "TaskDock could not save the change. Check storage and unlock your device."
    case inactive = "Please sign in to this workspace again."
    case invalidResponse = "The hub sent unexpected data. No unconfirmed changes were discarded."
    case history = "This hub is behind your last sync. Verify its identity and backup before uploading."
    case incomplete = "Refresh this list to see all its items before making this change."
    case interrupted = "Sync paused. Open TaskDock or refresh to resume."
    case unknownOutcome = "The hub may have applied the change. Refresh and verify the result."
    case staleAction = "Open TaskDock to review this task."

    var errorDescription: String? {
        NSLocalizedString(rawValue, tableName: "Workspace", comment: "Workspace operation")
    }
}

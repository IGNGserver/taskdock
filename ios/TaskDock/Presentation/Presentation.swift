import Foundation

enum WorkbenchTab: String, CaseIterable, Codable, Identifiable {
    case today, browse, plan, workflows

    var id: Self { self }

    var root: Destination {
        switch self {
        case .today: .today
        case .browse: .browse
        case .plan: .plan
        case .workflows: .workflows
        }
    }
}

/// Scene restoration contains opaque identifiers, never a title, saved query or editor text.
enum Destination: Hashable, Codable {
    case today, browse, inbox, projects, directory, folder(String)
    case open, inProgress, unscheduled, completed, tags, savedSearch(Int)
    case plan, event(String), workflows, workflow(String), task(String)

    var tab: WorkbenchTab {
        switch self {
        case .today: .today
        case .plan, .event: .plan
        case .workflows, .workflow: .workflows
        default: .browse
        }
    }

    var folderID: String? {
        if case .folder(let id) = self { id } else { nil }
    }
}

struct SceneRoute: Codable, Equatable {
    let workspaceID: String
    var tab: WorkbenchTab = .today
    var day: String?
    var showingEvents = false
    var inspector = false
    private var paths: [WorkbenchTab: [Destination]] = [:]

    init(workspaceID: String) {
        self.workspaceID = workspaceID
    }

    subscript(_ tab: WorkbenchTab) -> [Destination] {
        get { paths[tab] ?? [] }
        set { paths[tab] = newValue }
    }

    var taskID: String? {
        if case .task(let id) = self[tab].last { id } else { nil }
    }

    /// The split view renders the selected task in its detail column.
    var collectionPath: [Destination] {
        if taskID != nil { Array(self[tab].dropLast()) } else { self[tab] }
    }

    var source: Destination {
        collectionPath.last ?? tab.root
    }

    mutating func select(_ source: Destination, parents: [Destination] = []) {
        tab = source.tab
        self[tab] = source == tab.root ? [] : parents + [source]
        inspector = false
    }

    mutating func push(_ destination: Destination) {
        self[tab] = collectionPath + [destination]
        inspector = false
    }

    mutating func deselectTask() {
        self[tab] = collectionPath
        inspector = false
    }

    func encoded() -> String? {
        try? String(decoding: JSONEncoder().encode(self), as: UTF8.self)
    }

    static func restore(_ encoded: String, workspaceID: String) -> SceneRoute {
        guard let parsed = try? JSONDecoder().decode(Self.self, from: Data(encoded.utf8)),
              parsed.workspaceID == workspaceID else { return Self(workspaceID: workspaceID) }
        return parsed
    }
}

enum EditorRules {
    static let markdownLimit = 1024 * 1024

    static func title(_ input: String, limit: Int = 500) -> String? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty || text.utf16.count > limit ? nil : text
    }

    static func hashtag(_ input: String) -> String? {
        guard var text = title(input, limit: 80) else { return nil }
        if text.hasPrefix("#") { text.removeFirst() }
        guard !text.isEmpty, text.unicodeScalars.allSatisfy({
            CharacterSet.alphanumerics.contains($0) || CharacterSet.nonBaseCharacters.contains($0)
                || $0 == "_" || $0 == "-"
        }) else { return nil }
        return "#" + text.precomposedStringWithCanonicalMapping
    }

    static func canOpen(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && url.host?.isEmpty == false && url.user == nil && url.password == nil
    }
}

struct CaptureDraft: Equatable, Codable {
    var title = ""
    var note = ""
    var folderID: String?
    var schedule: Schedule?

    var containsText: Bool { !title.isEmpty || !note.isEmpty }
    var valid: Bool { EditorRules.title(title) != nil && note.utf16.count <= EditorRules.markdownLimit }
}

/// Three-way field comparisons allow independent title/note edits in two windows.
/// An unknown note stays nil until the workspace has downloaded the actual note.
struct DraftField<Value: Codable & Equatable>: Codable, Equatable {
    private(set) var base: Value
    var value: Value
    var changed: Bool { value != base }

    init(_ value: Value) {
        base = value
        self.value = value
    }

    func collides(with current: Value) -> Bool {
        changed && current != base && current != value
    }

    mutating func refresh(_ current: Value) {
        if !changed || current == value { self = Self(current) }
    }

    mutating func saved(_ submitted: Value, as canonical: Value) {
        base = canonical
        if value == submitted { value = canonical }
    }
}

struct EditorDraft: Equatable, Codable {
    var title: DraftField<String>
    var status: DraftField<TaskStatus>
    var note: DraftField<String>?

    init(title: String, status: TaskStatus, markdown: String?) {
        self.title = DraftField(title)
        self.status = DraftField(status)
        note = markdown.map(DraftField.init)
    }

    var changed: Bool { title.changed || status.changed || note?.changed == true }
    var valid: Bool {
        EditorRules.title(title.value) != nil && (note?.value.utf16.count ?? 0) <= EditorRules.markdownLimit
    }

    func collides(title: String, status: TaskStatus, markdown: String?) -> Bool {
        if self.title.collides(with: title) || self.status.collides(with: status) { return true }
        guard let note, note.changed else { return false }
        guard let markdown else { return true }
        return note.collides(with: markdown)
    }

    mutating func refresh(title: String, status: TaskStatus, markdown: String?) {
        self.title.refresh(title)
        self.status.refresh(status)
        if let markdown {
            if note == nil { note = DraftField(markdown) }
            else { note?.refresh(markdown) }
        }
    }

    mutating func saved(_ submission: EditorDraft) {
        if submission.title.changed, let name = EditorRules.title(submission.title.value) {
            title.saved(submission.title.value, as: name)
        }
        if submission.status.changed {
            status.saved(submission.status.value, as: submission.status.value)
        }
        if let text = submission.note, text.changed {
            note?.saved(text.value, as: text.value)
        }
    }
}

/// SwiftUI reports insertion offsets with the source still present.
struct OrderedMove<Element> {
    let ordered: [Element]
    let item: Element
    let before: Element?
    let after: Element?

    init?(_ siblings: [Element], from offsets: IndexSet, to destination: Int) {
        guard offsets.count == 1, let index = offsets.first, siblings.indices.contains(index),
              (0...siblings.count).contains(destination) else { return nil }
        let insertion = index < destination ? destination - 1 : destination
        guard insertion != index else { return nil }
        var result = siblings
        item = result.remove(at: index)
        if insertion < result.count {
            before = result[insertion]
            after = nil
        } else {
            before = nil
            after = result.last
        }
        result.insert(item, at: insertion)
        ordered = result
    }
}

struct DirectoryIndex {
    struct Counts {
        var total = 0
        var completed = 0
    }

    private let byID: [String: WorkItem]
    private let children: [String?: [WorkItem]]

    init(_ folders: [WorkItem]) {
        byID = Dictionary(folders.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        children = Dictionary(grouping: folders, by: \.parentFolderID)
    }

    func folders(in parent: String?) -> [WorkItem] { children[parent] ?? [] }

    /// Returns nil for a cycle or an unknown parent in a partial snapshot.
    func path(to id: String?) -> [WorkItem]? {
        var next = id
        var result: [WorkItem] = []
        var visited: Set<String> = []
        while let current = next {
            guard visited.insert(current).inserted, let folder = byID[current] else { return nil }
            result.append(folder)
            next = folder.parentFolderID
        }
        return result.reversed()
    }

    func canMove(_ item: WorkItem, to parent: String?) -> Bool {
        guard item.kind == .task || item.kind == .folder, let path = path(to: parent) else { return false }
        return item.kind != .folder || !path.contains(where: { $0.id == item.id })
    }

    func counts(for tasks: [WorkItem]) -> [String: Counts] {
        var counts: [String: Counts] = [:]
        for task in tasks {
            guard let folderID = task.parentFolderID else { continue }
            counts[folderID, default: Counts()].total += 1
            if task.status == .done { counts[folderID, default: Counts()].completed += 1 }
        }
        var stack = folders(in: nil)
        var visited: [WorkItem] = []
        while let parent = stack.popLast() {
            visited.append(parent)
            stack.append(contentsOf: folders(in: parent.id))
        }
        for folder in visited.reversed() {
            if let parent = folder.parentFolderID, let contribution = counts[folder.id] {
                counts[parent, default: Counts()].total += contribution.total
                counts[parent, default: Counts()].completed += contribution.completed
            }
        }
        return counts
    }
}

extension WorkspaceView {
    var events: [WorkItem] { points.filter { $0.localDate == nil } }

    func parents(for id: String) -> [Destination] {
        let chain = DirectoryIndex(folders).path(to: id) ?? []
        return [.directory] + chain.dropLast().map { .folder($0.id) }
    }

    func captureSeed(in source: Destination, day: String?) -> CaptureDraft {
        var draft = CaptureDraft()
        let suggested = source.folderID ?? (useRecentFolder ? preferences.recentFolderID : nil)
        if source != .inbox, source != .directory, let suggested {
            draft.folderID = folder(suggested)?.id
        }
        switch source {
        case .today: draft.schedule = .day(today)
        case .plan: draft.schedule = .day(day ?? today)
        case .event(let id): draft.schedule = .point(id)
        default: break
        }
        return draft
    }

    func tasks(in source: Destination) -> [WorkItem] {
        switch source {
        case .directory, .folder: tasks.filter { $0.parentFolderID == source.folderID && isListed($0) }
        case .inbox: tasks.filter { $0.status != .done && $0.parentFolderID == nil }
        case .open: tasks.filter { $0.status != .done }
        case .inProgress: tasks.filter { $0.status == .inProgress }
        case .completed: tasks.filter { $0.status == .done }
        case .unscheduled: unscheduled
        case .savedSearch(let index) where preferences.tags.indices.contains(index): tagged(preferences.tags[index])
        case .today: agenda(day: today)
        default: []
        }
    }

    private var unscheduled: [WorkItem] {
        guard complete else { return [] }
        let scheduled = Set(placements.compactMap(\.taskID))
        return tasks.filter { $0.status != .done && !scheduled.contains($0.id) }
    }

    func point(for schedule: Schedule) -> WorkItem? {
        switch schedule {
        case .day(let day): points.first { $0.localDate == day }
        case .point(let id): events.first { $0.id == id }
        }
    }

    func activePlacements(for schedule: Schedule) -> [WorkItem] {
        guard let point = point(for: schedule) else { return [] }
        return placements.filter { $0.timePointID == point.id }.sorted(by: WorkItem.ranked)
    }

    func canReorder(_ items: [WorkItem]) -> Bool {
        complete && items.count > 1 && items.count <= 1_000 &&
            items.allSatisfy { !$0.needsReview && !$0.pending }
    }

    func eligibleStages(for taskID: String) -> [WorkItem] {
        let joined = Set(memberships.filter { $0.taskID == taskID }.compactMap(\.workflowID))
        return stages.filter { !joined.contains($0.workflowID ?? "") }
    }
}

struct DragReference: Codable, Sendable {
    let scope: String
    let key: RecordKey
    let revision: Int

    init(_ item: WorkItem, scope: String) {
        self.scope = scope
        key = item.key
        revision = item.revision
    }

    func resolve(in workspace: WorkspaceView) -> WorkItem? {
        guard workspace.workspaceID == scope else { return nil }
        let item: WorkItem?
        switch key.kind {
        case .folder: item = workspace.folder(key.id)
        case .task: item = workspace.task(key.id)
        case .workflowTaskMembership: item = workspace.memberships.first { $0.id == key.id }
        default: item = nil
        }
        guard item?.revision == revision else { return nil }
        return item
    }
}

extension EditorDraft {
    mutating func rebase(on latest: EditorDraft) {
        let mine = self
        self = latest
        if mine.title.changed { title.value = mine.title.value }
        if mine.status.changed { status.value = mine.status.value }
        if let edited = mine.note, edited.changed { note?.value = edited.value }
    }
}

extension EditorRules {
    /// Display only. The editor always stores the original source. Rendering uses
    /// SwiftUI Text without HTML, external attachments or an embedded browser.
    static func preview(_ markdown: String) -> String {
        markdown
            .replacingOccurrences(of: #"(?is)<script\b[^>]*>.*?(?:</script>|$)"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"<[^>]*>"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"!\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
    }
}

/// Counts the changed line range without a quadratic diff for long notes.
struct LineChange {
    let added: Int
    let removed: Int

    init(from before: String, to after: String) {
        let lhs = before.split(separator: "\n", omittingEmptySubsequences: false)
        let rhs = after.split(separator: "\n", omittingEmptySubsequences: false)
        let prefix = zip(lhs, rhs).prefix(while: ==).count
        let suffix = zip(lhs.dropFirst(prefix).reversed(), rhs.dropFirst(prefix).reversed()).prefix(while: ==).count
        added = rhs.count - prefix - suffix
        removed = lhs.count - prefix - suffix
    }
}

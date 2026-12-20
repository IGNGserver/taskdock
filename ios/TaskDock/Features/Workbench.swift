import SwiftUI

enum Panel: Identifiable {
    case capture(CaptureDraft), sync, settings, devices
    case move([WorkItem]), schedule([WorkItem]), reschedule(WorkItem, copy: Bool)
    case addExisting(Schedule), stage(WorkItem), member(WorkItem)
    case name(NameAction), step(taskID: String, original: WorkItem?)
    case deleteFolder(WorkItem), rollover(String), remove(WorkItem)

    var id: String {
        // A single presentation at a time. Replacements must have distinct IDs.
        switch self {
        case .capture: "capture"
        case .sync: "sync"
        case .settings: "settings"
        case .devices: "devices"
        case .move: "move"
        case .schedule: "schedule"
        case .reschedule: "reschedule"
        case .addExisting: "existing"
        case .member: "member"
        case .stage: "stage"
        case .name: "name"
        case .step: "step"
        case .deleteFolder: "delete"
        case .rollover: "rollover"
        case .remove: "remove"
        }
    }

    var hasDone: Bool {
        switch self {
        case .sync, .devices, .settings, .rollover: true
        default: false
        }
    }

    @MainActor @ViewBuilder var content: some View {
        switch self {
        case .capture(let draft): CaptureForm(seed: draft)
        case .sync: SyncView()
        case .settings: SettingsForm()
        case .devices: DeviceList()
        case .move(let tasks): MovePicker(items: tasks)
        case .schedule(let tasks): ScheduleForm(items: tasks)
        case .reschedule(let item, let copy): ScheduleForm(items: [item], copy: copy)
        case .addExisting(let target): ChooseTask(schedule: target)
        case .member(let item): StagePicker(item: item)
        case .stage(let item): ChooseTask(stage: item)
        case .name(let action): NameForm(action: action)
        case .step(let id, let original): StepForm(taskID: id, original: original)
        case .deleteFolder(let item): FolderDeletion(folder: item)
        case .rollover(let day): RolloverForm(day: day)
        case .remove(let item): RemoveForm(item: item)
        }
    }
}

@MainActor @Observable
final class Workbench {
    var route = SceneRoute(workspaceID: "")
    var sceneID = ""
    var ready = false
    var column = NavigationSplitViewColumn.content
    var visibility = NavigationSplitViewVisibility.automatic
    var panel: Panel?
    var error: String?
    var selection: Set<String>?
    var findRequest = 0
    var saved = false
    var undoStatus: (id: String, from: TaskStatus, to: TaskStatus)?
    @ObservationIgnored private var hideSave: Task<Void, Never>?
    @ObservationIgnored private var drafts: [String: String] = [:]
    @ObservationIgnored private var dirty: Set<String> = []
    @ObservationIgnored private var writes: [String: Task<Void, Never>] = [:]

    func select(_ source: Destination, parents: [Destination] = []) {
        route.select(source, parents: parents)
        focus(.content)
    }

    func push(_ destination: Destination) {
        route.push(destination)
        focus(route.taskID == nil ? .content : .detail)
    }

    private func focus(_ target: NavigationSplitViewColumn) {
        column = target
        if target == .content && visibility == .detailOnly { visibility = .doubleColumn }
    }

    func showSources() {
        route.inspector = false
        visibility = .all
        column = .sidebar
    }

    func find() {
        guard panel == nil else { return }
        route.deselectTask()
        focus(.content)
        findRequest += 1
    }

    func navigate(_ link: AppLink, _ workspace: WorkspaceView) {
        switch link {
        case .today: select(.today)
        case .open: select(.open)
        case .inbox: select(.inbox)
        case .folder(let id):
            select(.folder(id), parents: workspace.parents(for: id))
        case .task(let id): push(.task(id))
        case .sync: panel = .sync
        case .capture: panel = .capture(workspace.captureSeed(in: .browse, day: nil))
        case .unavailable:
            select(.today)
            error = String(localized: "This link is no longer available in this workspace.")
        }
    }

    func capture(_ workspace: WorkspaceView, title: String = "") {
        let source = route.source == .plan && route.showingEvents ? Destination.browse : route.source
        var seed = workspace.captureSeed(in: source, day: route.day)
        seed.title = title
        panel = .capture(seed)
    }

    func run(_ action: @escaping @MainActor () async throws -> Void) {
        Task {
            do { try await action() }
            catch is CancellationError {}
            catch { report(error) }
        }
    }

    func report(_ failure: Error) {
        error = failure.localizedDescription
        UIAccessibility.post(notification: .announcement, argument: error)
    }

    func edit(_ edit: Edit, _ model: AppModel) {
        run { try await model.apply(edit) }
    }

    func setPreferences(_ model: AppModel, _ change: (inout LocalPreferences) -> Void) {
        var prefs = model.workspace.preferences
        change(&prefs)
        run { try await model.setPreferences(prefs) }
    }

    func didSave() {
        saved = true
        UIAccessibility.post(notification: .announcement, argument: String(localized: "Saved on this device"))
        hideSave?.cancel()
        hideSave = Task {
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { saved = false }
        }
    }

    func status(_ task: WorkItem, to target: TaskStatus, model: AppModel, undo: UndoManager?) {
        guard task.status != target else { return }
        run {
            try await model.apply(.task(task, title: nil, status: target))
            self.undoStatus = (task.id, task.status, target)
            undo?.registerUndo(withTarget: self) { [weak model] desk in
                Task { @MainActor in
                    guard let model else { return }
                    desk.undo(id: task.id, from: task.status, to: target, model: model)
                }
            }
            UIAccessibility.post(notification: .announcement, argument: target.name)
        }
    }

    func undo(id: String, from: TaskStatus, to: TaskStatus, model: AppModel) {
        undoStatus = nil
        guard model.workspace.workspaceID == route.workspaceID,
              let item = model.workspace.task(id), item.status == to else { return }
        run {
            try await model.apply(.task(item, title: nil, status: from))
            UIAccessibility.post(notification: .announcement, argument: String(localized: "Undone"))
        }
    }

    // Retain the last typed value while its database write is still in flight.
    func restore<T: Decodable>(_ type: T.Type, key: String, model: AppModel) async -> T? {
        do {
            let qualified = sceneID + "/" + key
            let raw: String?
            if dirty.contains(key) { raw = drafts[key] }
            else { raw = try await model.draft(qualified) }
            guard let raw else { return nil }
            return try JSONDecoder().decode(type, from: Data(raw.utf8))
        } catch {
            report(error)
            return nil
        }
    }

    func persist<T: Encodable>(_ value: T?, key: String, model: AppModel, now: Bool = false) {
        do {
            drafts[key] = try value.map { String(decoding: try JSONEncoder().encode($0), as: UTF8.self) }
            dirty.insert(key)
            enqueue(key, model, now: now || value == nil)
        } catch { report(error) }
    }

    func flush(_ model: AppModel) {
        for key in dirty { enqueue(key, model, now: true) }
    }

    func flushAndWait(_ model: AppModel) async {
        flush(model)
        for write in Array(writes.values) { await write.value }
    }

    private func enqueue(_ key: String, _ model: AppModel, now: Bool) {
        writes[key]?.cancel()
        writes[key] = Task {
            if !now { try? await Task.sleep(for: .milliseconds(350)) }
            guard !Task.isCancelled, model.signedIn, model.workspace.workspaceID == route.workspaceID else { return }
            do {
                try await model.saveDraft(sceneID + "/" + key, value: drafts[key])
                guard !Task.isCancelled else { return }
                dirty.remove(key)
                drafts[key] = nil
                writes[key] = nil
            } catch {
                if !Task.isCancelled { report(error) }
            }
        }
    }
}

extension TaskStatus {
    var name: String {
        switch self {
        case .todo: String(localized: "To Do")
        case .inProgress: String(localized: "In Progress")
        case .done: String(localized: "Done")
        }
    }

    var symbol: String {
        switch self {
        case .todo: "circle"
        case .inProgress: "circle.lefthalf.filled"
        case .done: "checkmark.circle.fill"
        }
    }
}

extension Destination {
    var label: LocalizedStringKey {
        switch self {
        case .today: "Today"
        case .browse: "Browse"
        case .inbox: "Inbox"
        case .projects: "Projects"
        case .directory: "Directory"
        case .folder: "Folder"
        case .open: "Open"
        case .inProgress: "In Progress"
        case .unscheduled: "Unscheduled"
        case .completed: "Completed"
        case .tags, .savedSearch: "Tags"
        case .plan: "Plan"
        case .event: "Event"
        case .workflows: "Workflows"
        case .workflow: "Workflow"
        case .task: "Task"
        }
    }

    var icon: String {
        switch self {
        case .today: "sun.max"
        case .browse: "square.grid.2x2"
        case .inbox: "tray"
        case .projects: "folder"
        case .directory, .folder: "folder.badge.gearshape"
        case .open: "circle.dotted"
        case .inProgress: "circle.lefthalf.filled"
        case .unscheduled: "calendar.badge.minus"
        case .completed: "checkmark.circle"
        case .tags, .savedSearch: "number"
        case .plan: "calendar"
        case .event: "flag"
        case .workflows, .workflow: "rectangle.3.group"
        case .task: "list.bullet"
        }
    }
}

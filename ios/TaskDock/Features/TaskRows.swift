import SwiftUI
import UniformTypeIdentifiers

extension DragReference: Transferable {
    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "com.igng.taskdock.reference"))
            .visibility(.ownProcess)
    }
}

struct DropArea<Content: View>: View {
    enum Target {
        case folder(WorkItem?), schedule(Schedule), stage(WorkItem)
    }
    let target: Target
    @ViewBuilder let content: () -> Content
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var targeted = false

    var body: some View {
        VStack(alignment: .leading) {
            content()
            if targeted {
                switch target {
                case .folder: Label("Move here", systemImage: "folder")
                case .schedule: Label("Also schedule", systemImage: "calendar.badge.plus")
                case .stage: Label("Add to stage", systemImage: "rectangle.3.group")
                }
            }
        }
        .dropDestination(for: DragReference.self) { items, _ in
            guard items.count == 1, let ref = items.first, let item = ref.resolve(in: model.workspace) else { return false }
            let ws = model.workspace
            switch target {
            case .folder(let folder):
                guard DirectoryIndex(ws.folders).canMove(item, to: folder?.id),
                      item.parentFolderID != folder?.id else { return false }
                desk.edit(.move(item, parentID: folder?.id), model)
            case .schedule(let schedule):
                guard let id = item.kind == .task ? item.id : item.taskID else { return false }
                desk.edit(.schedule(taskID: id, target: schedule), model)
            case .stage(let stage):
                guard let id = item.kind == .task ? item.id : item.taskID,
                      ws.stages.contains(stage) else { return false }
                if let current = ws.memberships.first(where: { $0.taskID == id && $0.workflowID == stage.workflowID }) {
                    guard current.stageID != stage.id, item.kind == .task || item == current else { return false }
                    desk.edit(.move(current, parentID: stage.id), model)
                } else {
                    guard item.kind == .task else { return false }
                    desk.edit(.join(taskID: id, stageID: stage.id), model)
                }
            }
            return true
        } isTargeted: { targeted = $0 }
    }
}

struct TaskRow: View {
    let item: WorkItem
    var relation: WorkItem?
    var siblings: [WorkItem] = []
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.undoManager) private var undo
    @Environment(\.supportsMultipleWindows) private var multiple
    @Environment(\.openWindow) private var openWindow
    @Environment(\.dynamicTypeSize) private var size
    private var selected: Bool { desk.selection?.contains(item.id) ?? (desk.route.taskID == item.id) }
    private var disabled: Bool { item.needsReview || desk.selection != nil }

    var body: some View {
        HStack(spacing: 4) {
            if desk.selection == nil {
                Button { change(item.status == .done ? .todo : .done) } label: {
                    Image(systemName: item.status.symbol)
                        .font(.title2)
                        .frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless)
                .disabled(disabled)
                .accessibilityIdentifier("task-completion")
                .designHaptic(.lightImpact, trigger: item.status)
                .accessibilityLabel(item.status == .done ? Text("Reopen \(item.title)") : Text("Complete \(item.title)"))
            }
            Button(action: open) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.title).strikethrough(item.status == .done)
                    metadata.font(.subheadline).foregroundStyle(.secondary)
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(Text(item.status.name))
            .accessibilityAddTraits(selected ? .isSelected : [])
            .draggable(DragReference(relation?.kind == .workflowTaskMembership ? relation ?? item : item,
                                     scope: model.workspace.workspaceID)) {
                Label("Task", systemImage: "checklist")
            }
            if selected { Image(systemName: "checkmark").accessibilityHidden(true) }
            Menu { actions } label: {
                Label("Task actions", systemImage: "ellipsis.circle").labelStyle(.iconOnly)
                    .frame(minWidth: 44, minHeight: 44)
            }
        }
        .contextMenu { actions }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            Button(item.status == .done ? "Reopen" : "Start") {
                change(item.status == .done ? .todo : .inProgress)
            }
            .disabled(disabled || item.status == .inProgress)
        }
        .swipeActions(allowsFullSwipe: false) { moveAndSchedule }
    }

    private var metadata: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
        return layout {
            if let id = item.parentFolderID, let folder = model.workspace.folder(id) {
                Text(folder.title)
            }
            if let reference = item.referenceID { Text(reference) }
            if item.needsReview { Label("Needs Review", systemImage: "exclamationmark.triangle") }
            else if item.pending { Label("Queued", systemImage: "clock") }
        }
    }

    private func change(_ status: TaskStatus) {
        desk.status(item, to: status, model: model, undo: undo)
    }

    private func open() {
        if desk.selection != nil {
            if selected { desk.selection?.remove(item.id) }
            else { desk.selection?.insert(item.id) }
        } else {
            desk.push(.task(item.id))
        }
    }

    @ViewBuilder private var moveAndSchedule: some View {
        Button("Schedule", systemImage: "calendar") { desk.panel = .schedule([item]) }
        Button("Move", systemImage: "folder") { desk.panel = .move([item]) }
    }

    @ViewBuilder private var actions: some View {
        if multiple {
            Button("Open in New Window", systemImage: "plus.rectangle.on.rectangle") { openWindow(value: item.id) }
        }
        Picker("Status", selection: Binding(get: { item.status }, set: change)) {
            ForEach(TaskStatus.allCases, id: \.self) { Text($0.name).tag($0) }
        }
        .disabled(disabled)
        moveAndSchedule
        Button("Add to workflow") { desk.panel = .member(item) }
        if let relation { RelationActions(item: relation) }
        PositionActions(item: relation ?? item, siblings: siblings)
    }
}

struct RelationActions: View {
    let item: WorkItem
    @Environment(Workbench.self) private var desk

    var body: some View {
        if item.kind == .placement {
            Button("Move schedule") { desk.panel = .reschedule(item, copy: false) }
            Button("Copy schedule") { desk.panel = .reschedule(item, copy: true) }
            Button("Remove from schedule", role: .destructive) { desk.panel = .remove(item) }
        } else {
            Button("Move to stage") { desk.panel = .member(item) }
            Button("Remove from workflow", role: .destructive) { desk.panel = .remove(item) }
        }
    }
}

struct PositionActions: View {
    let item: WorkItem
    let siblings: [WorkItem]
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        if model.workspace.canReorder(siblings), let index = siblings.firstIndex(of: item) {
            Button("Move up", systemImage: "arrow.up") { move(index, index - 1) }.disabled(index == 0)
            Button("Move down", systemImage: "arrow.down") { move(index, index + 2) }.disabled(index == siblings.count - 1)
        }
    }

    private func move(_ index: Int, _ target: Int) {
        desk.reorder(siblings, IndexSet(integer: index), target, model)
    }
}

extension Workbench {
    func reorder(_ items: [WorkItem], _ offsets: IndexSet, _ destination: Int, _ model: AppModel) {
        guard model.workspace.canReorder(items), let move = OrderedMove(items, from: offsets, to: destination) else { return }
        let item = move.item
        if item.kind == .timePoint || item.kind == .placement { edit(.reorder(move.ordered), model) }
        else {
            edit(.move(item, parentID: item.stageID ?? item.parentFolderID,
                       beforeID: move.before?.id, afterID: move.after?.id), model)
        }
    }
}

struct TaskSections: View {
    let tasks: [WorkItem]
    var directory = false
    var placements: [WorkItem] = []
    var collapsible = false
    var covered = true
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        ForEach([TaskStatus.inProgress, .todo, .done], id: \.self) { status in
            let group = tasks.filter { $0.status == status }
            if !group.isEmpty {
                Section {
                    if collapsible && status == .done {
                        DisclosureGroup(isExpanded: Binding(
                            get: { !model.workspace.preferences.collapseDone },
                            set: { show in desk.setPreferences(model) { $0.collapseDone = !show } }
                        )) {
                            rows(group)
                        } label: {
                            if covered { Text("Completed (\(group.count))") }
                            else { Text("Completed") }
                        }
                    } else { rows(group) }
                } header: {
                    if !collapsible || status != .done { Text(status.name) }
                }
            }
        }
    }

    private func rows(_ group: [WorkItem]) -> some View {
        ForEach(group) { item in
            TaskRow(item: item, relation: placements.first { $0.taskID == item.id }, siblings: directory ? group : [])
        }
        .onMove { desk.reorder(group, $0, $1, model) }
        .moveDisabled(!directory || !model.workspace.canReorder(group))
    }
}

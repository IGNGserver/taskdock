import SwiftUI

struct FolderDeletion: View {
    let folder: WorkItem
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.dismiss) private var dismiss
    @State private var preview: DeletePreview?
    @State private var busy = false

    var body: some View {
        Form {
            if let preview {
                Section("Delete folder and contents?") {
                    LabeledContent("Folder", value: preview.title)
                    LabeledContent("Folders", value: "\(preview.folderCount)")
                    LabeledContent("Tasks", value: "\(preview.taskCount)")
                    LabeledContent("Notes", value: "\(preview.noteCount)")
                    LabeledContent("Steps", value: "\(preview.stepCount)")
                    LabeledContent("Schedules", value: "\(preview.placementCount)")
                    LabeledContent("Workflow memberships", value: "\(preview.workflowMembershipCount)")
                    Text("This cannot be undone from TaskDock.")
                }
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    if preview.expiresAt <= context.date {
                        Text("This confirmation expired. Request a new preview.")
                        Button("Refresh preview", action: load)
                    } else {
                        Text(preview.expiresAt, style: .timer)
                        Button("Delete folder and contents", role: .destructive) { delete(preview) }
                            .disabled(!model.reconciled)
                    }
                }
            } else if busy { ProgressView("Preparing preview") }
            else { Button("Refresh preview", action: load) }
        }
        .disabled(busy)
        .navigationTitle("Delete folder")
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) } }
        .interactiveDismissDisabled(busy)
        .task { load() }
    }

    private func load() {
        busy = true
        preview = nil
        desk.run {
            defer { busy = false }
            preview = try await model.previewDelete(folderID: folder.id)
        }
    }

    private func delete(_ confirmed: DeletePreview) {
        guard !busy else { return }
        preview = nil
        busy = true
        desk.run {
            defer { busy = false }
            try await model.deleteFolder(confirmed)
            if desk.route.source == .folder(folder.id) { desk.select(.directory) }
            dismiss()
        }
    }
}

struct RolloverForm: View {
    let day: String
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var result: Rollover?
    @State private var busy = false
    @State private var skipped: Int?

    var body: some View {
        Form {
            if let skipped { Text("\(skipped) skipped during undo") }
            else if let result {
                Text(result.targetDate)
                Text("\(result.createdIDs.count) copied, \(result.skipped) skipped.")
                Button("Undo copied schedules", role: .destructive) {
                    guard !busy else { return }
                    busy = true
                    desk.run {
                        defer { busy = false }
                        skipped = try await model.undoRollover(placementIDs: result.createdIDs)
                    }
                }
                .disabled(result.createdIDs.isEmpty)
            } else {
                Section {
                    Text(day)
                    Text("Copy remaining open tasks to the next calendar day.")
                    ForEach(model.workspace.agenda(day: day).filter { $0.status != .done }) { Text($0.title) }
                    Button("Copy to tomorrow") {
                        guard !busy else { return }
                        busy = true
                        desk.run {
                            defer { busy = false }
                            result = try await model.rollover(day: day)
                        }
                    }
                }
            }
        }
        .disabled(busy || !model.reconciled)
        .interactiveDismissDisabled(busy)
        .navigationTitle("Rollover")
    }
}

struct RemoveForm: View {
    let item: WorkItem
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false

    var body: some View {
        Form {
            if !item.title.isEmpty { Text(item.title) }
            if let id = item.taskID, let task = model.workspace.task(id) { Text(task.title) }
            switch item.kind {
            case .placement: Text("Remove this schedule from the task?")
            case .workflowTaskMembership: Text("Remove this task from the workflow?")
            case .taskStep: Text("Remove this step and its note?")
            case .timePoint: Text("Remove this event and its schedules?")
            case .workflow: Text("Remove this workflow and its stages?")
            default: Text("Remove this stage?")
            }
            Button("Remove", role: .destructive) {
                guard !busy else { return }
                busy = true
                desk.run {
                    defer { busy = false }
                    try await model.apply(.remove(item))
                    if item.kind == .workflow { desk.select(.workflows) }
                    dismiss()
                }
            }
        }
        .disabled(busy)
        .navigationTitle("Remove")
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
    }
}

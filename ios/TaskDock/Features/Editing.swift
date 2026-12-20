import SwiftUI

struct CaptureForm: View {
    let seed: CaptureDraft
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool
    @State private var draft = CaptureDraft()
    @State private var another = false
    @State private var busy = false
    @State private var loaded = false
    @State private var discard = false
    @State private var detent = PresentationDetent.medium

    var body: some View {
        Form {
            TextField("Task title", text: $draft.title)
                .accessibilityIdentifier("capture-title")
                .focused($focused)
                .submitLabel(.done)
                .onSubmit(save)
            FolderPicker(destination: $draft.folderID)
            SchedulePicker(target: $draft.schedule)
            TextField("Markdown note", text: $draft.note, axis: .vertical)
                .lineLimit(2...8)
            Toggle("Add another", isOn: $another)
            if draft.containsText && !draft.valid {
                Text("Enter a title of up to 500 characters and a shorter note.")
            }
        }
        .disabled(busy || !loaded)
        .navigationTitle("New Task")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") {
                    if draft.containsText { discard = true }
                    else { dismiss() }
                }
                .disabled(busy)
                .keyboardShortcut(.cancelAction)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Add", action: save)
                    .accessibilityIdentifier("capture-add")
                    .disabled(!loaded || !draft.valid || busy)
            }
        }
        .confirmationDialog("Keep this draft?", isPresented: $discard) {
            Button("Keep draft") {
                desk.persist(draft, key: "capture", model: model, now: true)
                dismiss()
            }
            Button("Discard draft", role: .destructive) {
                desk.persist(nil as CaptureDraft?, key: "capture", model: model)
                dismiss()
            }
        }
        .interactiveDismissDisabled(draft.containsText || busy)
        .presentationDetents([.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .task {
            guard !loaded else { return }
            draft = await desk.restore(CaptureDraft.self, key: "capture", model: model) ?? seed
            if let id = draft.folderID, model.workspace.folder(id) == nil { draft.folderID = nil }
            if size.isAccessibilitySize || !draft.note.isEmpty { detent = .large }
            loaded = true
            focused = true
        }
        .onChange(of: draft) {
            guard loaded, !busy else { return }
            if !draft.note.isEmpty { detent = .large }
            desk.persist(draft.containsText ? draft : nil, key: "capture", model: model)
        }
    }

    private func save() {
        guard loaded, !busy, draft.valid, let title = EditorRules.title(draft.title) else { return }
        busy = true
        desk.run {
            defer { busy = false }
            try await model.apply(.capture(title: title, note: draft.note, folderID: draft.folderID, schedule: draft.schedule))
            desk.persist(nil as CaptureDraft?, key: "capture", model: model)
            desk.didSave()
            if another {
                draft.title = ""
                draft.note = ""
                focused = true
            } else { dismiss() }
        }
    }
}

private struct FolderPicker: View {
    @Binding var destination: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        let index = DirectoryIndex(model.workspace.folders)
        Picker("Folder", selection: $destination) {
            Text("Root").tag(nil as String?)
            ForEach(model.workspace.folders) { folder in
                Text(index.path(to: folder.id)?.map(\.title).joined(separator: " / ") ?? folder.title)
                    .tag(Optional(folder.id))
            }
        }
    }
}

struct DayPicker: View {
    @Binding var day: String
    @Environment(AppModel.self) private var model
    @Environment(\.calendar) private var calendar
    var expanded = false

    var body: some View {
        let workspace = model.workspace
        let picker = DatePicker("Day", selection: Binding(
            get: { workspace.date(day) ?? Date() },
            set: { day = workspace.localDate($0) }
        ), displayedComponents: .date)
        Group {
            if expanded { picker.datePickerStyle(.graphical) }
            else { picker.datePickerStyle(.compact) }
        }
        .environment(\.calendar, displayCalendar)
        .environment(\.timeZone, workspace.timezone)
    }

    private var displayCalendar: Calendar {
        var value = calendar
        value.timeZone = model.workspace.timezone
        value.firstWeekday = model.workspace.weekStartsOn + 1
        return value
    }
}

private struct SchedulePicker: View {
    @Binding var target: Schedule?
    @Environment(AppModel.self) private var model

    var body: some View {
        let day = Binding<String>(get: {
            if case .day(let date) = target { return date }
            return model.workspace.today
        }, set: { target = .day($0) })
        Picker("Schedule", selection: $target) {
            Text("Unscheduled").tag(nil as Schedule?)
            Text("Calendar").tag(Optional(Schedule.day(day.wrappedValue)))
            ForEach(model.workspace.events) { event in
                Text(event.title).tag(Optional(Schedule.point(event.id)))
            }
        }
        if case .day = target { DayPicker(day: day) }
    }
}

enum NameAction {
    case folder(String?), event, workflow, stage(String), rename(WorkItem)

    var title: LocalizedStringKey {
        switch self {
        case .folder: "New folder"
        case .event: "New event"
        case .workflow: "New workflow"
        case .stage: "New stage"
        case .rename: "Rename"
        }
    }

    func edit(_ raw: String) -> Edit? {
        let folder: Bool
        switch self {
        case .folder: folder = true
        case .rename(let item): folder = item.kind == .folder
        default: folder = false
        }
        guard let name = EditorRules.title(raw, limit: folder ? 160 : 200) else { return nil }
        switch self {
        case .folder(let id): return .folder(title: name, parentID: id)
        case .event: return .event(title: name)
        case .workflow: return .workflow(name: name)
        case .stage(let id): return .stage(workflowID: id, name: name)
        case .rename(let item): return .rename(item, name)
        }
    }
}

struct NameForm: View {
    let action: NameAction
    @State private var title = ""

    var body: some View {
        EditorForm(title: action.title, edits: action.edit(title).map { [$0] } ?? [], dirty: !title.isEmpty) {
            TextField("Name", text: $title)
        }
        .onAppear { if case .rename(let item) = action { title = item.title } }
    }
}

struct StepForm: View {
    let taskID: String
    let original: WorkItem?
    @State private var title = ""
    @State private var markdown = ""
    @State private var status: TaskStatus = .todo
    @State private var loaded = false
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model

    private var key: String { "step/" + (original?.id ?? taskID) }
    private var draft: EditorDraft {
        var draft = EditorDraft(title: original?.title ?? "", status: original?.status ?? .todo, markdown: original?.markdown ?? "")
        draft.title.value = title
        draft.status.value = status
        draft.note?.value = markdown
        return draft
    }

    private var edits: [Edit] {
        guard loaded, draft.valid, draft.changed, let title = EditorRules.title(title) else { return [] }
        if let original {
            return [.step(original, title: draft.title.changed ? title : nil,
                          markdown: draft.note?.changed == true ? markdown : nil,
                          status: draft.status.changed ? status : nil)]
        }
        return [.addStep(taskID: taskID, title: title, markdown: markdown)]
    }

    var body: some View {
        EditorForm(title: "Step", edits: edits, dirty: draft.changed, draftKey: key) {
            TextField("Title", text: $title)
            if original != nil { StatusPicker(status: $status) }
            TextField("Markdown note", text: $markdown, axis: .vertical).lineLimit(4...12)
        }
        .disabled(!loaded)
        .task {
            guard !loaded else { return }
            let saved = await desk.restore(EditorDraft.self, key: key, model: model)
            title = saved?.title.value ?? original?.title ?? ""
            status = saved?.status.value ?? original?.status ?? .todo
            markdown = saved?.note?.value ?? original?.markdown ?? ""
            loaded = true
        }
        .onChange(of: draft) {
            if loaded { desk.persist(draft.changed ? draft : nil, key: key, model: model) }
        }
    }
}

struct StatusPicker: View {
    @Binding var status: TaskStatus
    var body: some View {
        Picker("Status", selection: $status) {
            ForEach(TaskStatus.allCases, id: \.self) { Label($0.name, systemImage: $0.symbol).tag($0) }
        }
    }
}

struct MovePicker: View {
    let items: [WorkItem]
    @Environment(AppModel.self) private var model
    @State private var folder: String?

    var body: some View {
        let index = DirectoryIndex(model.workspace.folders)
        let legal = items.allSatisfy { index.canMove($0, to: folder) }
        let edits = items.filter { $0.parentFolderID != folder }.map { Edit.move($0, parentID: folder) }
        EditorForm(title: "Move", edits: legal ? edits : []) {
            FolderPicker(destination: $folder)
            if !legal { Text("Choose a folder outside this folder.") }
            ForEach(items) { Text($0.title) }
        }
    }
}

struct ScheduleForm: View {
    let items: [WorkItem]
    var copy = false
    @State private var target: Schedule?

    private var edits: [Edit] {
        guard let target else { return [] }
        return items.map {
            if $0.kind == .placement { return .reschedule($0, target: target, copy: copy) }
            return .schedule(taskID: $0.id, target: target)
        }
    }

    var body: some View {
        EditorForm(title: "Schedule", edits: edits) {
            SchedulePicker(target: $target)
            ForEach(items.filter { $0.kind == .task }) { Text($0.title) }
        }
    }
}

struct StagePicker: View {
    let item: WorkItem
    @Environment(AppModel.self) private var model
    @State private var destination: String?

    var body: some View {
        let workspace = model.workspace
        let stages = item.kind == .task ? workspace.eligibleStages(for: item.id) :
            workspace.stages.filter { $0.workflowID == item.workflowID && $0.id != item.stageID }
        EditorForm(title: "Choose stage", edits: edits) {
            if stages.isEmpty { Text("No available stages") }
            ForEach(workspace.workflows) { workflow in
                let targets = stages.filter { $0.workflowID == workflow.id }
                if !targets.isEmpty {
                    Section {
                        ForEach(targets) { target in
                            Button { destination = target.id } label: {
                                HStack {
                                    Text(target.title)
                                    if destination == target.id { Image(systemName: "checkmark") }
                                }
                            }
                        }
                    } header: { Text(workflow.title) }
                }
            }
        }
    }

    private var edits: [Edit] {
        guard let destination else { return [] }
        return item.kind == .task ? [.join(taskID: item.id, stageID: destination)] : [.move(item, parentID: destination)]
    }
}

struct ChooseTask: View {
    var schedule: Schedule?
    var stage: WorkItem?
    @Environment(AppModel.self) private var model
    @State private var selected: String?
    @State private var query = ""

    var body: some View {
        let workspace = model.workspace
        let skip = Set(schedule.map { workspace.activePlacements(for: $0).compactMap(\.taskID) } ??
                       workspace.memberships.filter { $0.workflowID == stage?.workflowID }.compactMap(\.taskID))
        EditorForm(title: "Choose existing", edits: edits) {
            ForEach(workspace.search(query).filter { !skip.contains($0.id) }) { task in
                Button { selected = task.id } label: {
                    HStack {
                        Text(task.title)
                        if selected == task.id { Image(systemName: "checkmark") }
                    }
                }
            }
        }
        .searchable(text: $query)
    }

    private var edits: [Edit] {
        guard let selected else { return [] }
        if let schedule { return [.schedule(taskID: selected, target: schedule)] }
        if let stage { return [.join(taskID: selected, stageID: stage.id)] }
        return []
    }
}

struct EditorForm<Content: View>: View {
    let title: LocalizedStringKey
    let edits: [Edit]
    var dirty = false
    var draftKey: String?
    @ViewBuilder var content: () -> Content
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false
    @State private var discarding = false

    var body: some View {
        Form { content() }
            .disabled(busy)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(dirty || busy)
            .confirmationDialog("Discard changes?", isPresented: $discarding) {
                Button("Discard draft", role: .destructive) { finish() }
                if draftKey != nil { Button("Keep draft") { dismiss() } }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { if dirty { discarding = true } else { dismiss() } }
                        .disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        guard !busy else { return }
                        busy = true
                        desk.run {
                            defer { busy = false }
                            try await model.apply(edits)
                            desk.selection = nil
                            desk.didSave()
                            finish()
                        }
                    }
                    .disabled(edits.isEmpty || busy)
                    .keyboardShortcut("s")
                }
            }
    }

    private func finish() {
        if let draftKey { desk.persist(nil as EditorDraft?, key: draftKey, model: model) }
        dismiss()
    }
}

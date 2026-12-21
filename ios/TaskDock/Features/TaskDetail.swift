import SwiftUI

struct TaskDetail: View {
    let id: String
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var draft = EditorDraft(title: "", status: .todo, markdown: nil)
    @State private var ready = false
    @State private var saving = false
    @State private var preview = false
    @State private var failed = false
    @State private var confirmingDelete: WorkItem?
    @State private var discarding = false
    @State private var savedCount = 0
    private var key: String { "task/" + id }
    private var current: WorkItem? { model.workspace.task(id) }
    private var note: WorkItem? { model.workspace.note(for: id) }

    private var conflict: Bool {
        guard let current else { return true }
        return draft.collides(title: current.title, status: current.status, markdown: note?.markdown)
    }

    var body: some View {
        @Bindable var desk = desk
        Form {
            if ready, let current {
                if failed { retry }
                editor(current)
            } else if ready {
                missing
            } else { ProgressView() }
        }
        .navigationTitle("Task")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem {
                Button("Details", systemImage: "info.circle") { desk.route.inspector.toggle() }
            }
            PrimaryToolbar {
                Button("Save") { save() }
                    .keyboardShortcut("s")
                    .accessibilityIdentifier("save-task")
                    .disabled(!ready || saving || !draft.changed || !draft.valid || conflict)
            }
        }
        .inspector(isPresented: $desk.route.inspector) {
            if let current {
                Form { TaskProperties(task: current, history: true) }
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { desk.route.inspector = false }
                        }
                    }
            }
        }
        .confirmationDialog("Discard changes?", isPresented: $discarding) {
            Button("Discard draft", role: .destructive) {
                if let current { draft = snapshot(current) }
                else { draft = EditorDraft(title: "", status: .todo, markdown: nil) }
                desk.persist(nil as EditorDraft?, key: key, model: model)
            }
        }
        .confirmationDialog("Delete task and its note, steps, schedules and memberships?",
                            isPresented: Binding(get: { confirmingDelete != nil },
                                                 set: { if !$0 { confirmingDelete = nil } }),
                            presenting: confirmingDelete) { item in
            Button("Delete task", role: .destructive) {
                desk.run {
                    try await model.deleteTask(item)
                    desk.route.deselectTask()
                }
            }
        } message: { Text($0.title) }
        .task {
            guard !ready else { return }
            let saved = await desk.restore(EditorDraft.self, key: key, model: model)
            if let saved { draft = saved }
            else if let current { draft = snapshot(current) }
            ready = true
            refresh()
            if !model.offline { await load() }
        }
        .onChange(of: current) { refresh() }
        .onChange(of: note) { refresh() }
        .onChange(of: draft) {
            if ready { desk.persist(draft.changed ? draft : nil, key: key, model: model) }
        }
        .onDisappear { desk.flush(model) }
        .designHaptic(.success, trigger: savedCount)
    }

    private func snapshot(_ item: WorkItem) -> EditorDraft {
        EditorDraft(title: item.title, status: item.status, markdown: note?.markdown)
    }

    private func refresh() {
        guard ready, !saving, let current else { return }
        draft.refresh(title: current.title, status: current.status, markdown: note?.markdown)
    }

    private func load() async {
        do {
            try await model.loadDetail(taskID: id)
            failed = false
        } catch { failed = true }
    }

    private var retry: some View {
        Button("Reload task") { Task { await load() } }.disabled(model.offline)
    }

    @ViewBuilder private var missing: some View {
        ContentUnavailableView("Task unavailable", systemImage: "questionmark.folder")
        retry
        if draft.changed {
            Section("Local draft") {
                Text(draft.title.value).textSelection(.enabled)
                Text(draft.note?.value ?? "").textSelection(.enabled)
                Button("Create new task") {
                    desk.panel = .capture(CaptureDraft(title: draft.title.value, note: draft.note?.value ?? ""))
                }
                Button("Discard draft", role: .destructive) { discarding = true }
            }
        }
    }

    @ViewBuilder private func editor(_ task: WorkItem) -> some View {
        Section {
            TextField("Title", text: $draft.title.value, axis: .vertical)
                .font(.title3)
                .accessibilityIdentifier("task-title")
            StatusPicker(status: $draft.status.value)
            if let reference = task.referenceID { Text(reference).textSelection(.enabled) }
            Button { desk.panel = .move([task]) } label: {
                Label(model.workspace.pathTitle(task.parentFolderID), systemImage: "folder")
            }
            if task.needsReview || task.pending {
                Button(task.needsReview ? "Needs Review" : "Queued") { desk.panel = .sync }
            }
        }
        if draft.changed {
            Section("Local draft") {
                if conflict {
                    Text("Another window or the hub changed this field. Compare before saving.")
                    Text(task.title).textSelection(.enabled)
                    Text(task.status.name)
                    if let note { Text(note.markdown).textSelection(.enabled) }
                    Button("Keep my edited fields") {
                        draft.rebase(on: snapshot(task))
                    }
                    .disabled(note == nil && draft.note?.changed == true)
                }
                Button("Discard draft", role: .destructive) { discarding = true }
            }
        }
        StepList(taskID: id)
        Section("Notes") {
            if draft.note != nil {
                Toggle("Preview", isOn: $preview)
                if preview {
                    MarkdownPreview(markdown: draft.note?.value ?? "")
                } else {
                    TextEditor(text: Binding(
                        get: { draft.note?.value ?? "" },
                        set: { draft.note?.value = $0 }
                    ))
                    .frame(minHeight: 180)
                    .accessibilityLabel("Markdown note")
                    .accessibilityIdentifier("task-note")
                }
            } else {
                Text("Note not downloaded")
            }
        }
        TaskProperties(task: task)
        Section {
            Button("Delete task", role: .destructive) { confirmingDelete = task }
                .disabled(!model.reconciled || draft.changed)
        } footer: {
            Text("Deleting requires a connection and a fully synced workspace.")
        }
    }

    private func save() {
        guard !saving, let task = current, !conflict, draft.valid else { return }
        let submitted = draft
        var edits: [Edit] = []
        if submitted.title.changed || submitted.status.changed {
            edits.append(.task(task, title: submitted.title.changed ? EditorRules.title(submitted.title.value) : nil,
                               status: submitted.status.changed ? submitted.status.value : nil))
        }
        if let value = submitted.note, value.changed, let note { edits.append(.note(note, markdown: value.value)) }
        guard !edits.isEmpty else { return }
        saving = true
        desk.run {
            defer { saving = false; refresh() }
            try await model.apply(edits)
            draft.saved(submitted)
            desk.persist(draft.changed ? draft : nil, key: key, model: model, now: true)
            savedCount += 1
            desk.didSave()
        }
    }
}

extension WorkspaceView {
    func pathTitle(_ folderID: String?) -> String {
        guard let folderID else { return String(localized: "Root") }
        return DirectoryIndex(folders).path(to: folderID)?.map(\.title).joined(separator: " / ")
            ?? String(localized: "Folder not downloaded")
    }
}

private struct TaskProperties: View {
    let task: WorkItem
    var history = false
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    private var ws: WorkspaceView { model.workspace }

    var body: some View {
        if history {
            Section("Details") {
                Text(ws.pathTitle(task.parentFolderID))
                if let reference = task.referenceID { Text(reference).textSelection(.enabled) }
                if let updated = task.updatedAt { Text(updated, style: .date) }
                Text("Version \(task.version)")
            }
            Section("Sync") {
                ForEach(ws.queue.filter { $0.entityID == task.id }) { item in
                    Text(item.command)
                    Text(item.occurredAt, style: .relative)
                }
                Button("Sync") { desk.route.inspector = false; desk.panel = .sync }
            }
        }
        Section("Schedule") {
            ForEach(ws.placements.filter { $0.taskID == task.id }) { item in
                if let point = ws.points.first(where: { $0.id == item.timePointID }) {
                    Menu { RelationActions(item: item) } label: {
                        if let day = point.localDate, let date = ws.date(day) {
                            Text(date, style: .date).environment(\.timeZone, ws.timezone)
                        } else { Text(point.title) }
                    }
                }
            }
            Button("Schedule", systemImage: "calendar.badge.plus") { desk.panel = .schedule([task]) }
        }
        Section("Workflows") {
            ForEach(ws.memberships.filter { $0.taskID == task.id }) { item in
                if let stage = ws.stages.first(where: { $0.id == item.stageID }) {
                    Menu { RelationActions(item: item) } label: {
                        VStack(alignment: .leading) {
                            if let flow = ws.workflows.first(where: { $0.id == stage.workflowID }) { Text(flow.title) }
                            Text(stage.title)
                        }
                    }
                }
            }
            Button("Add to workflow", systemImage: "plus") { desk.panel = .member(task) }
        }
    }
}

private struct StepList: View {
    let taskID: String
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        let steps = model.workspace.steps.filter { $0.taskID == taskID }
        Section("Steps") {
            ForEach(steps) { step in
                HStack {
                    Button {
                        desk.edit(.step(step, title: nil, markdown: nil, status: step.status == .done ? .todo : .done), model)
                    } label: {
                        Image(systemName: step.status.symbol).frame(minWidth: 44, minHeight: 44)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(step.status == .done ? Text("Reopen \(step.title)") : Text("Complete \(step.title)"))
                    Button(step.title) { desk.panel = .step(taskID: taskID, original: step) }
                        .buttonStyle(.plain)
                    Spacer()
                    Menu("Step actions", systemImage: "ellipsis.circle") {
                        Button("Edit") { desk.panel = .step(taskID: taskID, original: step) }
                        PositionActions(item: step, siblings: steps)
                        Button("Remove step", role: .destructive) { desk.panel = .remove(step) }
                    }
                    .labelStyle(.iconOnly)
                }
            }
            .onMove { desk.reorder(steps, $0, $1, model) }
            .moveDisabled(!model.workspace.canReorder(steps))
            Button("Add step", systemImage: "plus") { desk.panel = .step(taskID: taskID, original: nil) }
        }
    }
}

private struct MarkdownPreview: View {
    let markdown: String
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var open
    @State private var external: URL?

    var body: some View {
        let safe = EditorRules.preview(markdown)
        let formatted = try? AttributedString(markdown: safe, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        Text(formatted ?? AttributedString(safe))
            .textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                guard EditorRules.canOpen(url) else { return .discarded }
                external = url
                return .handled
            })
            .confirmationDialog("Open external link?", isPresented: Binding(
                get: { external != nil }, set: { if !$0 { external = nil } }
            ), presenting: external) { url in
                Button("Open in browser") { open(url) }
            } message: { Text($0.absoluteString) }
        ForEach(model.workspace.tasks.filter { task in
            guard let reference = task.referenceID, !reference.isEmpty else { return false }
            return safe.contains(reference)
        }) { task in
            Button(task.title) { desk.push(.task(task.id)) }
        }
    }
}

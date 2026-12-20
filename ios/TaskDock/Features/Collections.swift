import SwiftUI

struct CollectionView: View {
    let source: Destination
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var query = ""
    @State private var debounced = ""
    @State private var searching = false
    @State private var remote: (query: String, rows: [WorkItem])?
    @State private var fetching = false

    private var ws: WorkspaceView { model.workspace }
    private var title: Text {
        let name: String?
        switch source {
        case .folder(let id): name = ws.folder(id)?.title
        case .event(let id): name = ws.events.first { $0.id == id }?.title
        case .workflow(let id): name = ws.workflows.first { $0.id == id }?.title
        case .savedSearch(let index) where ws.preferences.tags.indices.contains(index): name = ws.preferences.tags[index]
        default: name = nil
        }
        if let name { return Text(name) }
        return Text(source.label)
    }

    var body: some View {
        ScrollViewReader { proxy in
            List {
                SyncSummary()
                if let ids = desk.selection { bulk(ids) }
                if !query.isEmpty { searchResults }
                else { collection(proxy) }
            }
            .scrollDismissesKeyboard(.immediately)
            .navigationTitle(title)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Menu("More", systemImage: "ellipsis.circle") {
                        Button("Find", systemImage: "magnifyingglass") { searching = true }
                        Button("Show Sources", systemImage: "sidebar.left") { desk.showSources() }
                        if desk.selection == nil {
                            Button("Select tasks", systemImage: "checkmark.circle") { desk.selection = [] }
                        } else {
                            Button("Done") { desk.selection = nil }
                        }
                        if let change = desk.undoStatus {
                            Button("Undo status change", systemImage: "arrow.uturn.backward") {
                                desk.undo(id: change.id, from: change.from, to: change.to, model: model)
                            }
                        }
                    }
                    AccountMenu()
                }
                PrimaryToolbar { NewTaskButton() }
            }
            .searchable(text: $query, isPresented: $searching, prompt: "Search downloaded tasks")
            .onChange(of: desk.findRequest) {
                if desk.route.source == source { searching = true }
            }
            .task(id: query) {
                try? await Task.sleep(for: .milliseconds(250))
                if !Task.isCancelled { debounced = query.trimmingCharacters(in: .whitespacesAndNewlines) }
            }
            .refreshable { await model.sync() }
            .dropDestination(for: String.self) { strings, _ in
                guard strings.count == 1, let text = strings.first, let title = EditorRules.title(text) else { return false }
                desk.capture(ws, title: title)
                return true
            }
        }
    }

    @ViewBuilder private func collection(_ proxy: ScrollViewProxy) -> some View {
        switch source {
        case .browse: Sources(sidebar: false)
        case .projects, .directory, .folder: Directory(source: source)
        case .tags: TagList()
        case .today: Agenda(target: .day(ws.today), today: true)
        case .plan: Plan()
        case .event(let id): Agenda(target: .point(id))
        case .workflows: WorkflowList()
        case .workflow(let id): WorkflowBoard(id: id, proxy: proxy)
        case .completed:
            let groups = Dictionary(grouping: ws.tasks(in: .completed)) { $0.completedAt.map(ws.localDate) ?? "" }
            ForEach(groups.keys.sorted(by: >), id: \.self) { day in
                Section {
                    ForEach(groups[day] ?? []) { TaskRow(item: $0) }
                } header: {
                    if let date = ws.date(day) { Text(date, style: .date) }
                    else { Text("Completed") }
                }
            }
        default:
            if source == .inbox { Text("Open tasks outside folders").foregroundStyle(.secondary) }
            let tasks = ws.tasks(in: source)
            if tasks.isEmpty && ws.complete {
                ContentUnavailableView("No tasks", systemImage: source.icon)
            }
            TaskSections(tasks: tasks)
        }
    }

    private func bulk(_ ids: Set<String>) -> some View {
        let selected = ws.tasks.filter { ids.contains($0.id) }
        return Section {
            Button("Move") { desk.panel = .move(selected) }
            Button("Schedule") { desk.panel = .schedule(selected) }
        } header: { Text("\(ids.count) selected") }
        .disabled(selected.isEmpty || selected.count != ids.count)
    }

    @ViewBuilder private var searchResults: some View {
        if !debounced.isEmpty {
            let local = ws.search(debounced)
            let matches = Set(local.map(\.id))
            let extra = remote?.query == debounced ? remote?.rows.filter {
                !matches.contains($0.id) && ws.task($0.id) == nil
            } ?? [] : []
            Section {
                Button("Search Hub") {
                    fetching = true
                    let request = debounced
                    desk.run {
                        defer { fetching = false }
                        let result = try await model.searchHub(request)
                        if request == debounced { remote = (request, result) }
                    }
                }
                .disabled(model.offline || fetching || debounced != query.trimmingCharacters(in: .whitespacesAndNewlines))
            } footer: { Text("Search Hub sends the query in a URL. It may appear in server logs.") }
            Section("Downloaded tasks") {
                ForEach(local) { TaskRow(item: $0) }
            }
            if !extra.isEmpty {
                Section("Hub results") {
                    ForEach(extra) { item in
                        Button(item.title) { desk.push(.task(item.id)) }
                    }
                }
            }
            if local.isEmpty && extra.isEmpty { ContentUnavailableView.search(text: debounced) }
        }
    }
}

struct SyncSummary: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        let workspace = model.workspace
        Button {
            desk.panel = .sync
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                if desk.saved { Label("Saved on this device", systemImage: "checkmark") }
                if model.offline { Label("Offline", systemImage: "wifi.slash") }
                if model.syncing { Label("Syncing", systemImage: "arrow.triangle.2.circlepath") }
                if !workspace.complete { Text("Showing downloaded items") }
                if let issue = model.problem { Text(issue) }
                if !workspace.queue.isEmpty { Text("\(workspace.queue.count) queued") }
                if workspace.queue.contains(where: { $0.reason != nil }) {
                    Label("Needs Review", systemImage: "exclamationmark.triangle")
                }
                if let last = workspace.lastChecked { Text("Checked \(last, style: .relative) ago") }
                else if !model.syncing { Text("Sync") }
            }
            .font(.subheadline)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .accessibilityHint("Open Sync")
    }
}

struct Sources: View {
    let sidebar: Bool
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    private var ws: WorkspaceView { model.workspace }

    var body: some View {
        if sidebar {
            Section { link(.today); link(.plan); link(.workflows) }
        }
        Section("Browse") {
            link(.inbox)
            link(.open)
            link(.inProgress)
            link(.unscheduled)
            link(.completed)
            link(.tags)
            Button("Needs Review", systemImage: "exclamationmark.triangle") { desk.panel = .sync }
        }
        let pins = ws.preferences.pins.compactMap(ws.folder)
        if !pins.isEmpty {
            Section("Pinned") {
                ForEach(pins) { folder in
                    Button {
                        desk.select(.folder(folder.id), parents: ws.parents(for: folder.id))
                    } label: { Label(folder.title, systemImage: "pin") }
                    .contextMenu { PinButton(id: folder.id) }
                }
                .onMove { from, to in
                    var reordered = pins.map(\.id)
                    reordered.move(fromOffsets: from, toOffset: to)
                    desk.setPreferences(model) { $0.pins = reordered }
                }
            }
        }
        Section {
            link(.projects)
            DropArea(target: .folder(nil)) { link(.directory) }
            if sidebar {
                let index = DirectoryIndex(ws.folders.filter(ws.isListed))
                ForEach(index.folders(in: nil)) { folder in
                    FolderBranch(folder: folder, index: index)
                }
            }
        }
    }

    private func link(_ source: Destination) -> some View {
        Button {
            desk.select(source)
        } label: {
            Label(source.label, systemImage: source.icon)
        }
        .accessibilityAddTraits(desk.route.source == source ? .isSelected : [])
    }
}

private struct FolderBranch: View {
    let folder: WorkItem
    let index: DirectoryIndex
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model

    var body: some View {
        let children = index.folders(in: folder.id)
        if children.isEmpty { link }
        else {
            DisclosureGroup {
                ForEach(children) { child in FolderBranch(folder: child, index: index) }
            } label: { link }
        }
    }

    private var link: some View {
        DropArea(target: .folder(folder)) {
            Button {
                desk.select(.folder(folder.id), parents: model.workspace.parents(for: folder.id))
            } label: { Label(folder.title, systemImage: "folder") }
            .contextMenu { PinButton(id: folder.id) }
        }
    }
}

private struct PinButton: View {
    let id: String
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.workspace.preferences.pins.contains(id) {
            Button("Unpin", systemImage: "pin.slash") { desk.setPreferences(model) { $0.pins.removeAll { $0 == id } } }
        } else {
            Button("Pin", systemImage: "pin") { desk.setPreferences(model) { $0.pins.append(id) } }
        }
    }
}

private struct TagList: View {
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model
    @State private var name = ""

    var body: some View {
        let tags = model.workspace.preferences.tags
        Section("Saved on this device") {
            ForEach(tags.indices, id: \.self) { index in
                Button(tags[index]) { desk.push(.savedSearch(index)) }
            }
            .onDelete { indices in desk.setPreferences(model) { $0.tags.remove(atOffsets: indices) } }
        }
        TextField("#tag", text: $name)
            .textInputAutocapitalization(.never)
        Button("Save search") {
            guard let tag = EditorRules.hashtag(name), !tags.contains(tag) else { return }
            desk.setPreferences(model) { $0.tags.append(tag) }
            name = ""
        }
        .disabled(EditorRules.hashtag(name).map(tags.contains) ?? true)
    }
}

private struct Directory: View {
    let source: Destination
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model
    @State private var loading = false
    @State private var failed = false
    private var ws: WorkspaceView { model.workspace }
    private var parent: String? { source.folderID }

    var body: some View {
        let index = DirectoryIndex(ws.folders)
        let children = index.folders(in: parent).filter(ws.isListed)
        let progress = ws.complete ? index.counts(for: ws.tasks) : [:]
        if source == .projects { Text("Projects are top-level folders.").foregroundStyle(.secondary) }
        if let parent, let folder = ws.folder(parent) {
            Menu("Folder actions", systemImage: "folder") {
                actions(folder, siblings: ws.folders.filter { $0.parentFolderID == folder.parentFolderID })
                Section("Path") {
                    Button("Root") { desk.select(.directory) }
                    ForEach(index.path(to: parent) ?? []) { item in
                        Button(item.title) { desk.select(.folder(item.id), parents: ws.parents(for: item.id)) }
                    }
                }
            }
        }
        Button(source == .projects ? "New Project" : "New folder", systemImage: "folder.badge.plus") {
            desk.panel = .name(.folder(parent))
        }
        Section {
            ForEach(children) { folder in
                DropArea(target: .folder(folder)) {
                    HStack {
                        Button {
                            desk.push(.folder(folder.id))
                        } label: {
                            Label(folder.title, systemImage: "folder")
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .draggable(DragReference(folder, scope: ws.workspaceID)) { Image(systemName: "folder") }
                        if let count = progress[folder.id] { Text("\(count.completed) of \(count.total)") }
                        Menu("Folder actions", systemImage: "ellipsis.circle") { actions(folder, siblings: children) }
                            .labelStyle(.iconOnly)
                    }
                    .contextMenu { actions(folder, siblings: children) }
                }
            }
            .onMove { desk.reorder(children, $0, $1, model) }
            .moveDisabled(!ws.canReorder(children))
        }
        if source != .projects { TaskSections(tasks: ws.tasks(in: source), directory: true) }
        if failed || ws.moreChildren(parentID: parent) {
            Button(failed ? "Reload from Start" : "Load more from hub") { load(restart: failed) }
                .disabled(loading || model.offline)
        }
        Color.clear.frame(height: 0).accessibilityHidden(true).listRowInsets(EdgeInsets()).task(id: parent) {
            if !ws.complete && !model.offline { load(restart: false) }
        }
    }

    private func load(restart: Bool) {
        guard !loading else { return }
        loading = true
        desk.run {
            defer { loading = false }
            do {
                try await model.loadChildren(parentID: parent, restart: restart)
                failed = false
            } catch {
                failed = true
                throw error
            }
        }
    }

    @ViewBuilder private func actions(_ folder: WorkItem, siblings: [WorkItem]) -> some View {
        PinButton(id: folder.id)
        Button("Rename") { desk.panel = .name(.rename(folder)) }
        Button("Move") { desk.panel = .move([folder]) }
        PositionActions(item: folder, siblings: siblings)
        Button("Delete folder and contents", role: .destructive) { desk.panel = .deleteFolder(folder) }
            .disabled(!model.reconciled)
    }
}

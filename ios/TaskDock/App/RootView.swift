import SwiftUI

struct TaskDockRootView: View {
    @Environment(AppModel.self) private var model
    @State private var pendingURL: URL?
    var initialTaskID: String? = nil

    var body: some View {
        Group {
            if model.starting {
                ProgressView("Opening TaskDock")
            } else if model.signedIn {
                WorkspaceScene(initialTaskID: initialTaskID, pendingURL: $pendingURL)
                    .id(model.workspace.workspaceID)
            } else {
                ConnectForm()
            }
        }
        .onOpenURL { pendingURL = $0 }
        .preferredColorScheme(colorScheme)
        .designEnvironment(defaultAccent: .green, overrideAccentRaw: model.workspace.preferences.accent)
    }

    private var colorScheme: ColorScheme? {
        switch model.workspace.preferences.appearance {
        case "dark": .dark
        case "light": .light
        default: nil
        }
    }
}

private struct WorkspaceScene: View {
    let initialTaskID: String?
    @Binding var pendingURL: URL?
    @Environment(AppModel.self) private var model
    @Environment(\.supportsMultipleWindows) private var supportsWindows
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.scenePhase) private var phase
    // Leave room for the sources, task list and editor before adding a third column.
    @ScaledMetric(relativeTo: .body) private var threeColumnMinimum: CGFloat = 240 + 320 + 400
    @SceneStorage("route") private var savedRoute = ""
    @SceneStorage("sceneID") private var sceneID = ""
    @State private var desk = Workbench()

    var body: some View {
        @Bindable var desk = desk
        Group {
            if desk.ready {
                if supportsWindows || width == .regular {
                    GeometryReader { window in
                        if width == .regular && !textSize.isAccessibilitySize && window.size.width >= threeColumnMinimum {
                            split
                        } else {
                            narrowSplit
                        }
                    }
                } else {
                    tabs
                }
            } else {
                // Modifiers on Group apply to its members, so keep a member mounted
                // for onAppear to initialize the workbench.
                Color.clear
            }
        }
        .sheet(item: $desk.panel) { panel in
            NavigationStack {
                panel.content
                    .toolbar {
                        if panel.hasDone {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { desk.panel = nil }
                            }
                        }
                    }
            }
            .workbenchAlert(desk, inPanel: true)
        }
        .workbenchAlert(desk, inPanel: false)
        .environment(desk)
        .focusedSceneValue(\.workbench, desk)
        .onAppear {
            guard !desk.ready else { return }
            if sceneID.isEmpty { sceneID = newID() }
            desk.sceneID = sceneID
            desk.route = SceneRoute.restore(savedRoute, workspaceID: model.workspace.workspaceID)
            if let initialTaskID, savedRoute.isEmpty { desk.route.push(.task(initialTaskID)) }
            desk.column = desk.route.taskID == nil ? .content : .detail
            desk.ready = true
        }
        .onChange(of: desk.route) { old, route in
            savedRoute = route.encoded() ?? ""
            if route.source != old.source || route.tab != old.tab {
                desk.selection = nil
            }
            if route.inspector { desk.visibility = .doubleColumn }
        }
        .onChange(of: textSize, initial: true) {
            if textSize.isAccessibilitySize { desk.visibility = desk.route.taskID == nil ? .doubleColumn : .detailOnly }
        }
        .onChange(of: phase) {
            if phase != .active { desk.flush(model) }
        }
        .task(id: desk.ready && desk.panel == nil ? pendingURL : nil) {
            guard desk.ready, desk.panel == nil, let url = pendingURL else { return }
            let link = await model.resolveLink(url)
            guard !Task.isCancelled, url == pendingURL, desk.panel == nil else { return }
            pendingURL = nil
            desk.navigate(link, model.workspace)
        }
    }

    private var tabs: some View {
        @Bindable var desk = desk
        return TabView(selection: $desk.route.tab) {
            ForEach(WorkbenchTab.allCases) { tab in
                collectionStack(tab)
                    .tabItem { Label(tab.root.label, systemImage: tab.root.icon) }
                    .tag(tab)
            }
        }
    }

    private func collectionStack(_ tab: WorkbenchTab) -> some View {
        NavigationStack(path: Binding(get: { desk.route[tab] }, set: { path in
            guard path != desk.route[tab] else { return }
            desk.route[tab] = path
            if desk.route.tab == tab { desk.route.inspector = false }
        })) {
            CollectionView(source: tab.root)
                .navigationDestination(for: Destination.self) { destination in
                    if case .task(let id) = destination {
                        TaskDetail(id: id).id(id)
                    } else {
                        CollectionView(source: destination)
                    }
                }
        }
    }

    private var sources: some View {
        List { Sources(sidebar: true) }
            .navigationTitle("TaskDock")
            .listStyle(.sidebar)
            .toolbar { ToolbarItem { AccountMenu() } }
    }

    // A three-column split can hide the middle list behind an empty detail
    // pane. Keep the collection at the root of the visible stack instead.
    private var narrowSplit: some View {
        @Bindable var desk = desk
        let tab = desk.route.tab
        let column = Binding<NavigationSplitViewColumn>(
            get: { desk.column == .sidebar ? .sidebar : .detail },
            set: { desk.column = $0 == .sidebar ? .sidebar : (desk.route.taskID == nil ? .content : .detail) }
        )
        return NavigationSplitView(columnVisibility: $desk.visibility, preferredCompactColumn: column) {
            sources
        } detail: {
            collectionStack(tab)
                .id(tab)
        }
        .navigationSplitViewStyle(.balanced)
    }

    private var split: some View {
        @Bindable var desk = desk
        let tab = desk.route.tab
        return NavigationSplitView(columnVisibility: $desk.visibility, preferredCompactColumn: $desk.column) {
            sources
        } content: {
            NavigationStack(path: Binding(get: { desk.route.collectionPath }, set: { path in
                guard desk.route.tab == tab, path != desk.route.collectionPath else { return }
                desk.route[tab] = path
                desk.route.inspector = false
            })) {
                CollectionView(source: tab.root)
                    .navigationDestination(for: Destination.self) { CollectionView(source: $0) }
            }
            .id(tab)
        } detail: {
            NavigationStack {
                if let id = desk.route.taskID {
                    TaskDetail(id: id).id(id)
                } else {
                    ContentUnavailableView {
                        Label("Choose a task", systemImage: "checklist")
                    } actions: {
                        NewTaskButton(identifier: "capture-empty-detail")
                    }
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
    }
}

private struct WorkbenchKey: FocusedValueKey {
    typealias Value = Workbench
}

private extension FocusedValues {
    var workbench: Workbench? {
        get { self[WorkbenchKey.self] }
        set { self[WorkbenchKey.self] = newValue }
    }
}

struct TaskDockCommands: Commands {
    let model: AppModel
    @FocusedValue(\.workbench) private var desk

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Task") { desk?.capture(model.workspace) }
                .keyboardShortcut("n")
                .disabled(desk == nil || desk?.panel != nil)
        }
        CommandMenu("TaskDock") {
            Button("Find") { desk?.find() }.keyboardShortcut("f")
            Button("Show Sources") { desk?.showSources() }.keyboardShortcut("s", modifiers: [.command, .control])
            Button("Sync Now") { Task { await model.sync() } }.keyboardShortcut("r")
        }
    }
}

struct NewTaskButton: View {
    var identifier = "capture"
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model

    var body: some View {
        Button("New Task", systemImage: "plus") { desk.capture(model.workspace) }
            .accessibilityIdentifier(identifier)
    }
}

struct AccountMenu: View {
    @Environment(Workbench.self) private var desk
    var body: some View {
        Menu("Account", systemImage: "person.crop.circle") {
            Button("Sync", systemImage: "arrow.triangle.2.circlepath") { desk.panel = .sync }
            Button("Devices", systemImage: "desktopcomputer") { desk.panel = .devices }
            Button("Settings", systemImage: "gearshape") { desk.panel = .settings }
        }
    }
}

struct PrimaryToolbar<Content: View>: ToolbarContent {
    @ViewBuilder var content: () -> Content

    @ToolbarContentBuilder var body: some ToolbarContent {
        #if TASKDOCK_SDK_27
        if #available(iOS 27, *) {
            ToolbarItem(placement: .topBarPinnedTrailing) { content() }
                .visibilityPriority(.high)
        } else {
            ToolbarItem(placement: .topBarTrailing) { content() }
        }
        #else
        ToolbarItem(placement: .topBarTrailing) { content() }
        #endif
    }
}

private extension View {
    func workbenchAlert(_ desk: Workbench, inPanel: Bool) -> some View {
        alert("TaskDock", isPresented: Binding(
            get: { (desk.panel != nil) == inPanel && desk.error != nil },
            set: { if !$0 { desk.error = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(desk.error ?? "")
        }
    }
}

import SwiftUI
import UniformTypeIdentifiers

struct ConnectForm: View {
    @Environment(AppModel.self) private var model
    @State private var origin = ""
    @State private var username = ""
    @State private var password = ""
    @State private var busy = false
    @State private var destination: String?
    @State private var problem: String?
    @FocusState private var focused: Field?
    private enum Field { case origin, username, password }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Hub address", text: $origin)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .focused($focused, equals: .origin)
                        .onSubmit { probe() }
                        .onChange(of: origin) {
                            destination = nil
                            password = ""
                            problem = nil
                        }
                    if let destination {
                        Label(destination, systemImage: "lock.shield")
                        Text("HTTPS connection verified")
                    } else {
                        Button("Check connection", action: probe).disabled(origin.isEmpty)
                    }
                } header: { Text("Your TaskDock hub") } footer: {
                    Text("Include any path prefix. Allow local network access if your hub is on your Wi-Fi network.")
                }
                if let destination {
                    Section {
                        TextField("Username", text: $username)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .textContentType(.username)
                            .focused($focused, equals: .username)
                            .onSubmit { focused = .password }
                        SecureField("Password", text: $password)
                            .textContentType(.password)
                            .focused($focused, equals: .password)
                        Button("Connect") { login(destination) }
                            .disabled(username.isEmpty || password.isEmpty)
                    }
                }
                if busy { ProgressView() }
                if let message = problem ?? model.problem {
                    Section {
                        Text(message)
                        if destination == nil {
                            Button("Retry", action: probe).disabled(origin.isEmpty)
                        }
                    }
                }
            }
            .disabled(busy)
            .navigationTitle("TaskDock")
            .onAppear { origin = model.identity?.origin ?? "" }
        }
    }

    private func probe() {
        guard !busy, !origin.isEmpty else { return }
        busy = true
        problem = nil
        Task {
            defer { busy = false }
            do {
                destination = try await model.probe(origin: origin)
                focused = .username
            } catch { problem = error.localizedDescription }
        }
    }

    private func login(_ address: String) {
        busy = true
        problem = nil
        Task {
            defer { busy = false; password = "" }
            do { try await model.login(origin: address, username: username, password: password) }
            catch { problem = error.localizedDescription }
        }
    }
}

struct DeviceList: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var devices: [LinkedDevice] = []
    @State private var pending: LinkedDevice?
    @State private var loading = false

    var body: some View {
        List {
            if loading { ProgressView() }
            if devices.isEmpty && !loading {
                Button("Retry") { desk.run { try await load() } }
            }
            ForEach(devices) { device in
                VStack(alignment: .leading, spacing: 6) {
                    Text(device.name).font(.headline)
                    Text(device.platform)
                    if let last = device.lastSeenAt { Text(last, style: .relative) }
                    if device.revoked { Text("Revoked") }
                    else if model.identity?.deviceID == device.id { Text("This device") }
                    else { Button("Revoke", role: .destructive) { pending = device } }
                }
            }
        }
        .navigationTitle("Devices")
        .confirmationDialog("Revoke device?", isPresented: Binding(
            get: { pending != nil }, set: { if !$0 { pending = nil } }
        ), presenting: pending) { device in
            Button("Revoke \(device.name)", role: .destructive) {
                desk.run {
                    try await model.revoke(deviceID: device.id)
                    try await load()
                }
            }
        }
        .task { desk.run { try await load() } }
    }

    private func load() async throws {
        loading = true
        defer { loading = false }
        devices = try await model.devices()
    }
}

struct SettingsForm: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var timezone = ""
    @State private var weekStart = 1
    @State private var recent = false
    @State private var confirmLogout = false
    @State private var initialSettings: WorkItem?

    var body: some View {
        Form {
            Section("Connection") {
                if let identity = model.identity {
                    LabeledContent("Hub", value: identity.origin)
                    LabeledContent("Account", value: identity.username)
                    LabeledContent("Device", value: identity.deviceID)
                }
                if let problem = model.problem { Text(problem) }
                NavigationLink("Sync") { SyncView() }
                NavigationLink("Devices") { DeviceList() }
                RecoveryExport()
                Button("Sign out", role: .destructive) { confirmLogout = true }
            }
            workspaceSettings
            deviceSettings
            Section("About") {
                let version = Bundle.main.object(forInfoDictionaryKey: "TaskDockVersion") as? String ?? "—"
                LabeledContent("Version", value: version)
                LabeledContent("Protocol", value: "v2")
                LabeledContent("Minimum version", value: model.minimumVersion)
                if let url = URL(string: "https://github.com/IGNGserver/taskdock/releases") {
                    Link("Check for compatible builds", destination: url)
                }
            }
        }
        .navigationTitle("Settings")
        .confirmationDialog("Sign out on this device?", isPresented: $confirmLogout) {
            Button("Sign out", role: .destructive) {
                Task {
                    await desk.flushAndWait(model)
                    await model.logout()
                }
            }
        } message: {
            Text("Export unsent edits and drafts first if you need a backup. Signing out stops sync and hides your tasks.")
        }
        .task { if timezone.isEmpty { reloadSettings() } }
    }

    private var workspaceSettings: some View {
        Section {
            Picker("Time zone", selection: $timezone) {
                ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { Text($0).tag($0) }
            }
            .pickerStyle(.navigationLink)
            Picker("Week starts", selection: $weekStart) {
                Text("Sunday").tag(0)
                Text("Monday").tag(1)
            }
            Toggle("Use recent folder for capture", isOn: $recent)
            if initialSettings != model.workspace.settings {
                Button("Settings changed. Reload") { reloadSettings() }
            } else {
                Button("Save workspace settings") {
                    desk.run {
                        try await model.apply(.settings(timezone: timezone, weekStartsOn: weekStart, useRecentFolder: recent))
                        reloadSettings()
                        desk.didSave()
                    }
                }
                .disabled(TimeZone(identifier: timezone) == nil || initialSettings == nil)
            }
        } header: { Text("Workspace") } footer: {
            Text("Changing the time zone updates Today and daily reminders on your devices.")
        }
    }

    private func reloadSettings() {
        initialSettings = model.workspace.settings
        timezone = model.workspace.timezone.identifier
        weekStart = model.workspace.weekStartsOn
        recent = model.workspace.useRecentFolder
    }

    private func preference<Value>(_ key: WritableKeyPath<LocalPreferences, Value>) -> Binding<Value> {
        Binding(get: { model.workspace.preferences[keyPath: key] },
                set: { value in desk.setPreferences(model) { $0[keyPath: key] = value } })
    }

    @ViewBuilder private var deviceSettings: some View {
        Section("This device") {
            Picker("Appearance", selection: preference(\.appearance)) {
                Text("System").tag("system")
                Text("Light").tag("light")
                Text("Dark").tag("dark")
            }
            Picker("Accent", selection: preference(\.accent)) {
                Text("System").tag("system")
                Text("Green").tag("green")
            }
            Toggle("Collapse completed tasks", isOn: preference(\.collapseDone))
            ReminderSettings()
        }
        Section {
            Picker("Widget privacy", selection: preference(\.widgetPrivacy)) {
                Text("Hidden").tag(WidgetPrivacy.hidden)
                Text("Counts only").tag(WidgetPrivacy.counts)
                Text("Task names").tag(WidgetPrivacy.named)
                Text("Names and actions").tag(WidgetPrivacy.interactive)
            }
            if !model.widgetAvailable {
                Text("This installation cannot share data with widgets. Tasks remain available in the app.")
            } else {
                switch model.workspace.preferences.widgetPrivacy {
                case .hidden: Text("Widget hidden")
                case .counts: Text("Example · 2 open")
                case .named: Text("Example · Read a book")
                case .interactive: Label("Example · Read a book", systemImage: "circle")
                }
            }
        } header: { Text("Widgets") } footer: {
            Text("Anyone who can see a widget may see these details. Actions require a supported iOS 27 installation.")
        }
    }
}

private struct RecoveryDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    let data: Data
    init(_ data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws {
        guard let value = configuration.file.regularFileContents else { throw WorkspaceError.storage }
        data = value
    }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

struct RecoveryExport: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var document: RecoveryDocument?
    @State private var presenting = false
    @State private var confirm = false

    var body: some View {
        Button("Export recovery data", systemImage: "square.and.arrow.up") { confirm = true }
            .confirmationDialog("Export unsent edits and drafts?", isPresented: $confirm) {
                Button("Export") {
                    desk.run {
                        await desk.flushAndWait(model)
                        document = RecoveryDocument(try await model.recoveryExport())
                        presenting = true
                    }
                }
            } message: {
                Text("The JSON file may include private notes. Save it somewhere secure.")
            }
            .fileExporter(isPresented: $presenting, document: document, contentType: .json, defaultFilename: "TaskDock") { result in
                document = nil
                if case .failure(let error) = result { desk.report(error) }
            }
    }
}

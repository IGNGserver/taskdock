import Foundation
import Observation

@MainActor @Observable final class AppModel {
    static let shared = AppModel()
    private(set) var identity: HubIdentity?
    private(set) var starting = true
    private(set) var syncing = false
    private(set) var offline = true
    private(set) var workspace = WorkspaceView.empty()
    private(set) var problem: String?
    var signedIn: Bool { identity != nil }
    var widgetAvailable: Bool { WidgetSnapshot.directory != nil }
    var minimumVersion: String { "v2" }
    var reconciled: Bool {
        guard !offline, !syncing, workspace.queue.isEmpty, workspace.complete,
              let checked = workspace.lastChecked else { return false }
        return (0...120).contains(Date().timeIntervalSince(checked))
    }

    @ObservationIgnored private var hub: (any HubServing)?
    @ObservationIgnored private var store: WorkspaceStore?
    @ObservationIgnored private var launch: Task<Void, Never>?
    @ObservationIgnored private var writer: Task<Void, Never>?
    @ObservationIgnored private var socket: Task<Void, Never>?
    @ObservationIgnored private var cadence: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    private var foreground = false
    private var trailing = false
    private var editingOnline = false
    private var attempts = 0
    private var retryAt = Date.distantPast
    private var revision = 0

    init() {
        launch = Task { await self.restore() }
    }

    private func restore() async {
        defer { starting = false }
        do {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--ui-testing") {
                let defaults = UserDefaults.standard
                if ProcessInfo.processInfo.arguments.contains("--ui-testing-reset") || defaults.string(forKey: "uiScope") == nil {
                    defaults.set(newID(), forKey: "uiScope")
                }
                let scope = defaults.string(forKey: "uiScope") ?? newID()
                let test = HubIdentity(hubID: scope, ownerID: scope, clientID: scope, deviceID: scope,
                                       username: "Simulator", origin: "https://example.invalid")
                let local = try open(test)
                try await local.seedSimulator()
                store = local
                identity = test
                workspace = await local.view()
                return
            }
            #endif
            if let client = try HubClient.restore() {
                try await attach(client)
            } else if runsSystemServices {
                try WidgetPublisher.publish(nil)
            }
        } catch { problem = error.localizedDescription }
    }

    private var runsSystemServices: Bool {
        if WidgetPublisher.isTesting { return false }
        #if DEBUG && targetEnvironment(simulator)
        return !ProcessInfo.processInfo.arguments.contains("--ui-testing")
        #else
        return true
        #endif
    }

    private func open(_ id: HubIdentity) throws -> WorkspaceStore {
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                appropriateFor: nil, create: true)
        let folder = root.appendingPathComponent("TaskDock/workspaces/\(id.hubID)-\(id.ownerID)", isDirectory: true)
        return try WorkspaceStore(identity: id, directory: folder)
    }

    private func attach(_ client: HubClient) async throws {
        let local = try open(client.identity)
        let cached = await local.view()
        hub = client
        store = local
        identity = client.identity
        workspace = cached
        problem = nil
        if foreground { startListening() }
    }

    func probe(origin: String) async throws -> String { try await HubClient.probe(origin: origin) }

    func login(origin: String, username: String, password: String) async throws {
        let client = try await HubClient.login(origin: origin, username: username, password: password)
        do { try await attach(client) }
        catch { try? await client.logout(); throw error }
        await sync()
    }

    func logout() async {
        let previous = hub
        let local = store
        stopListening()
        writer?.cancel()
        writer = nil
        store = nil
        hub = nil
        identity = nil
        workspace = .empty()
        problem = nil
        offline = true
        syncing = false
        trailing = false
        retryAt = .distantPast
        attempts = 0
        await local?.close()
        do { try WidgetPublisher.publish(nil) } catch { problem = error.localizedDescription }
        #if TASKDOCK_HOST
        await TaskReminders.cancelAll()
        #endif
        do { try await previous?.logout() } catch { problem = error.localizedDescription }
    }

    func setForeground(_ value: Bool) {
        foreground = value
        if value { startListening() }
        else { stopListening() }
    }

    private func stopListening() {
        socket?.cancel()
        socket = nil
        cadence?.cancel()
        cadence = nil
        retry?.cancel()
        retry = nil
    }

    private func startListening() {
        guard let hub, let store, cadence == nil else { return }
        socket = Task {
            while !Task.isCancelled && self.store === store {
                do { try await hub.watch { [weak self] in await self?.requestSync(for: store) } }
                catch let error as HubError where error.isRevoked {
                    if self.store === store { await self.logout() }
                    return
                } catch {}
                try? await Task.sleep(for: .seconds(12))
            }
        }
        cadence = Task {
            while !Task.isCancelled && self.store === store {
                await self.sync()
                let midnight = CalendarDay(self.workspace.timezone).nextMidnight(after: Date())
                try? await Task.sleep(for: .seconds(min(60, max(1, midnight.timeIntervalSinceNow))))
                if !Task.isCancelled && self.workspace.today != self.workspace.localDate(Date()) {
                    await self.refresh(store)
                }
            }
        }
    }

    private func requestSync(for local: WorkspaceStore) {
        guard store === local, hub != nil else { return }
        if syncing { trailing = true }
        else { Task { if store === local { await sync() } } }
    }

    func sync() async {
        await launch?.value
        if let writer { await writer.value; return }
        guard let hub, let store, Date() >= retryAt, !Task.isCancelled else { return }
        syncing = true
        let engine = SyncEngine(hub: hub, store: store)
        let round = Task {
            do {
                repeat {
                    trailing = false
                    try await engine.run { await self.refresh(store, publish: false) }
                    guard self.store === store else { return }
                    offline = false
                    attempts = 0
                    problem = nil
                    await refresh(store)
                } while trailing && !Task.isCancelled
            } catch {
                guard self.store === store else { return }
                if let failure = error as? HubError, failure.isRevoked {
                    await logout()
                    problem = failure.localizedDescription
                    return
                }
                offline = true
                problem = error.localizedDescription
                await refresh(store)
                if let failure = error as? HubError, failure.isTransient {
                    attempts = min(8, attempts + 1)
                    let delay = max(Double(failure.retryAfterSeconds ?? 0),
                                    Double(1 << attempts) * Double.random(in: 0.8...1.2))
                    retryAt = Date().addingTimeInterval(delay)
                    if foreground {
                        retry?.cancel()
                        retry = Task {
                            try? await Task.sleep(for: .seconds(delay))
                            if !Task.isCancelled { self.requestSync(for: store) }
                        }
                    }
                }
            }
            if self.store === store { writer = nil; syncing = false }
        }
        writer = round
        let timeout = Task {
            try? await Task.sleep(for: .seconds(foreground ? 45 : 15))
            if !Task.isCancelled { round.cancel() }
        }
        await withTaskCancellationHandler { await round.value } onCancel: { round.cancel() }
        timeout.cancel()
    }

    private func refresh(_ local: WorkspaceStore, publish: Bool = true) async {
        guard store === local else { return }
        revision += 1
        let token = revision
        let latest = await local.view()
        guard store === local, revision == token else { return }
        workspace = latest
        if publish && runsSystemServices {
            if widgetAvailable {
                do {
                    let snapshot = try await local.snapshot()
                    guard store === local, revision == token else { return }
                    try WidgetPublisher.publish(snapshot)
                    if let snapshot { try await local.published(snapshot) }
                } catch { problem = error.localizedDescription }
            }
            #if TASKDOCK_HOST
            if store === local { await TaskReminders.reconcile(model: self) }
            #endif
        }
    }

    func apply(_ edit: Edit) async throws { try await apply([edit]) }

    func apply(_ edits: [Edit]) async throws {
        guard let store, !editingOnline else { throw WorkspaceError.unsafe }
        try await store.apply(edits)
        await refresh(store)
        requestSync(for: store)
    }

    func complete(_ action: WidgetAction) async throws {
        await launch?.value
        guard let store, widgetAvailable, !editingOnline else { throw WorkspaceError.staleAction }
        try await store.complete(action)
        await refresh(store)
        requestSync(for: store)
    }

    func resolve(_ item: PendingEdit, _ resolution: Resolution) async throws {
        guard let store else { throw WorkspaceError.inactive }
        try await store.resolve(item, resolution)
        await refresh(store)
        requestSync(for: store)
    }

    func setPreferences(_ value: LocalPreferences) async throws {
        guard let store else { throw WorkspaceError.inactive }
        if value.widgetPrivacy != workspace.preferences.widgetPrivacy || value.pins != workspace.preferences.pins {
            try WidgetPublisher.publish(nil)
        }
        try await store.preferences(value)
        await refresh(store)
    }

    func loadDetail(taskID: String) async throws {
        guard let hub, let store, workspace.task(taskID)?.version != 0 else { return }
        let data = try await hub.detail(taskID: taskID)
        try Task.checkCancellation()
        try await store.merge(detail: data, taskID: taskID)
        await refresh(store, publish: false)
    }

    func loadChildren(parentID: String?, restart: Bool = false) async throws {
        guard let hub, let store else { return }
        let cursor = restart ? nil : workspace.childCursors[parentID ?? ""]
        try await Feed(hub: hub, store: store).children(parentID: parentID, cursor: cursor)
        await refresh(store, publish: false)
    }

    func searchHub(_ query: String) async throws -> [WorkItem] {
        guard let hub, let store else { throw WorkspaceError.inactive }
        let data = try await hub.search(query: query)
        try Task.checkCancellation()
        let matches = try await store.merge(search: data)
        await refresh(store, publish: false)
        guard self.store === store else { throw WorkspaceError.inactive }
        return matches
    }

    func resolveLink(_ url: URL) async -> AppLink { await store?.link(url) ?? .unavailable }
    func draft(_ key: String) async throws -> String? { await store?.draft(key) }
    func saveDraft(_ key: String, value: String?) async throws {
        guard let store else { throw WorkspaceError.inactive }
        try await store.saveDraft(key, value: value)
    }

    func recoveryExport() async throws -> Data {
        guard let store else { throw WorkspaceError.inactive }
        return try await store.recoveryExport()
    }

    func devices() async throws -> [LinkedDevice] {
        guard let hub, let items = try await hub.devices().array else { throw WorkspaceError.invalidResponse }
        return try items.map {
            guard let id = $0["id"].string, let name = $0["name"].string, let platform = $0["platform"].string else {
                throw WorkspaceError.invalidResponse
            }
            return LinkedDevice(id: id, name: name, platform: platform, lastSeenAt: instant($0["lastSeenAt"].string),
                                revoked: $0["revokedAt"] != .null)
        }
    }

    func revoke(deviceID: String) async throws {
        guard let hub else { throw WorkspaceError.inactive }
        _ = try await hub.revoke(deviceID: deviceID)
        if deviceID == identity?.deviceID { await logout() }
    }

    func previewDelete(folderID: String) async throws -> DeletePreview {
        await sync()
        guard reconciled, let hub else { throw WorkspaceError.unsafe }
        let data = try await hub.deletePreview(folderID: folderID)
        guard data["rootFolderId"].string == folderID, let title = data["title"].string,
              let expiry = instant(data["expiresAt"].string), let token = data["confirmationToken"].string,
              let folders = data["folderCount"].int, let tasks = data["taskCount"].int,
              let notes = data["noteCount"].int, let steps = data["stepCount"].int,
              let placements = data["placementCount"].int, let memberships = data["workflowMembershipCount"].int else {
            throw WorkspaceError.invalidResponse
        }
        return DeletePreview(id: folderID, title: title, expiresAt: expiry, folderCount: folders, taskCount: tasks,
                             noteCount: notes, stepCount: steps, placementCount: placements,
                             workflowMembershipCount: memberships, token: token)
    }

    private func online(_ action: (any HubServing) async throws -> JSON) async throws -> JSON {
        guard !editingOnline, let store, let hub else { throw WorkspaceError.unsafe }
        editingOnline = true
        defer { editingOnline = false }
        await sync()
        guard self.store === store, reconciled else { throw WorkspaceError.unsafe }
        do {
            let response = try await action(hub)
            await sync()
            return response
        } catch let error as HubError where error.isTransient {
            await sync()
            throw WorkspaceError.unknownOutcome
        }
    }

    func deleteFolder(_ preview: DeletePreview) async throws {
        _ = try await online {
            guard preview.expiresAt > Date() else { throw WorkspaceError.expired }
            return try await $0.deleteTree(folderID: preview.id, confirmationToken: preview.token, mutationID: newID())
        }
    }

    func deleteTask(_ item: WorkItem) async throws {
        _ = try await online {
            guard workspace.task(item.id) == item else { throw WorkspaceError.changed }
            return try await $0.deleteTask(taskID: item.id, baseVersion: item.version, mutationID: newID())
        }
    }

    func rollover(day: String) async throws -> Rollover {
        let data = try await online { try await $0.rollover(localDate: day, mutationID: newID()) }
        guard let created = data["createdIds"].array, let skipped = data["skippedTaskIds"].array,
              let target = data["targetDate"].string else { throw WorkspaceError.invalidResponse }
        return Rollover(createdIDs: created.compactMap(\.string), skipped: skipped.count, targetDate: target)
    }

    func undoRollover(placementIDs: [String]) async throws -> Int {
        let data = try await online { try await $0.undoRollover(placementIDs: placementIDs, mutationID: newID()) }
        guard let skipped = data["skippedIds"].array else { throw WorkspaceError.invalidResponse }
        return skipped.count
    }
}

#if DEBUG && targetEnvironment(simulator)
private extension WorkspaceStore {
    func seedSimulator() throws {
        try commit {
            $0.meta.cursor = "0"
            $0.meta.lastChecked = Date()
        }
    }
}
#endif

import Foundation

struct Publication: Codable {
    var epoch = newID()
    var generation = 0
    var dirty = true
    var handles = [String: RecordKey]()
    var actions = [String: WidgetAction]()
    var completed = [WidgetAction]()
    var validUntil = Date.distantPast
    var day = ""
}

extension WorkspaceStore {
    func snapshot(at now: Date = Date()) throws -> WidgetSnapshot? {
        let view = state.view(at: now)
        let privacy = view.preferences.widgetPrivacy
        guard activeForPublication(view, at: now), let checked = view.lastChecked else { return nil }
        var publication = state.meta.publication
        let previous = Dictionary(uniqueKeysWithValues: publication.handles.map { ($1, $0) })
        publication.handles = [:]
        publication.actions = [:]
        publication.generation += 1
        publication.day = view.today
        publication.validUntil = min(checked.addingTimeInterval(3600), CalendarDay(view.timezone).nextMidnight(after: now))
        func handle(_ key: RecordKey) -> String {
            let value = previous[key] ?? publication.handles.first { $0.value == key }?.key ?? newID()
            publication.handles[value] = key
            return value
        }
        func slice(_ id: String, _ tasks: [WorkItem], name: String? = nil) -> WidgetSnapshot.Slice {
            let rows = tasks.prefix(privacy.showsNames ? 12 : 0).map { task in
                let handle = handle(task.key)
                if privacy == .interactive && !task.pending && !task.needsReview && task.version > 0 {
                    if publication.actions[handle] == nil {
                        publication.actions[handle] = WidgetAction(
                            epoch: publication.epoch, handle: handle, nonce: newID(), generation: publication.generation,
                            version: task.version, revision: task.revision, expected: task.status, done: task.status != .done
                        )
                    }
                }
                return WidgetSnapshot.Row(
                    id: handle, title: String(task.title.prefix(120)), status: task.status, pending: task.pending,
                    review: task.needsReview, version: task.version, revision: task.revision,
                    nonce: publication.actions[handle]?.nonce
                )
            }
            return WidgetSnapshot.Slice(
                id: id, name: name, openCount: tasks.filter { $0.status != .done }.count, total: tasks.count,
                pending: tasks.contains(where: \.pending), review: tasks.contains(where: \.needsReview), rows: rows
            )
        }
        let today = view.agenda(day: view.today)
        let open = view.tasks.filter { $0.status != .done }
        let next = today.first { $0.status != .done } ?? open.first
        var slices = [slice("today", today), slice("open", open),
                      slice("inbox", open.filter { $0.parentFolderID == nil }),
                      slice("next", next.map { [$0] } ?? [])]
        if privacy.showsNames {
            for id in view.preferences.pins.prefix(12) {
                guard let folder = view.folder(id) else { continue }
                slices.append(slice(handle(folder.key), view.tasks.filter { $0.parentFolderID == id },
                                    name: String(folder.title.prefix(100))))
            }
        }
        try commit { $0.meta.publication = publication }
        return WidgetSnapshot(
            schemaVersion: 1, scopeEpoch: publication.epoch, generation: publication.generation,
            generatedAt: now, lastConfirmedAt: checked, validUntil: publication.validUntil,
            timezone: view.timezone.identifier, localDate: view.today, privacy: privacy, slices: slices
        )
    }

    func published(_ snapshot: WidgetSnapshot) throws {
        guard state.meta.publication.generation == snapshot.generation,
              state.meta.publication.epoch == snapshot.scopeEpoch else { return }
        try commit(dirty: false) { $0.meta.publication.dirty = false }
    }

    private func activeForPublication(_ view: WorkspaceView, at now: Date) -> Bool {
        guard view.complete, view.preferences.widgetPrivacy != .hidden, let checked = view.lastChecked else { return false }
        return checked <= now && now.timeIntervalSince(checked) < 3600
    }

    func complete(_ action: WidgetAction, now: Date = Date()) throws {
        try commit { state in
            let pub = state.meta.publication
            if pub.completed.contains(action) { return }
            let view = state.view(at: now)
            guard view.preferences.widgetPrivacy == .interactive, view.complete,
                  pub.actions[action.handle] == action, pub.epoch == action.epoch, pub.generation == action.generation,
                  pub.day == view.today, now < pub.validUntil, let confirmed = view.lastChecked, confirmed <= now,
                  let key = pub.handles[action.handle], key.kind == .task, let task = view.task(key.id),
                  !task.needsReview, !task.pending, task.revision == action.revision, task.version == action.version,
                  task.status == action.expected, action.done == (task.status != .done) else {
                throw WorkspaceError.staleAction
            }
            try state.enqueue(.task(task, title: nil, status: action.done ? .done : .todo),
                              client: identity.clientID, widget: true)
            state.meta.publication.completed = Array((pub.completed + [action]).suffix(128))
        }
    }

    func link(_ url: URL) -> AppLink {
        guard url.scheme == "taskdock", url.user == nil, url.password == nil, url.port == nil,
              url.query == nil, url.fragment == nil, let host = url.host else { return .unavailable }
        let plain: [String: AppLink] = ["today": .today, "inbox": .inbox, "open": .open, "capture": .capture, "sync": .sync]
        if let route = plain[host], url.absoluteString == "taskdock://" + host { return route }
        let parts = url.pathComponents
        let pub = state.meta.publication
        guard parts.count == 3, parts[1] == pub.epoch, let key = pub.handles[parts[2]],
              url.absoluteString == "taskdock://\(host)/\(pub.epoch)/\(parts[2])",
              key.kind.rawValue == host, state.projection()[key] != nil else { return .unavailable }
        return key.kind == .task ? .task(key.id) : .folder(key.id)
    }
}

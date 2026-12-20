import Foundation

private func decimal(_ field: JSON) throws -> String {
    guard let value = field.string, DecimalKey.valid(value) else { throw WorkspaceError.invalidResponse }
    return value
}

struct Manifest {
    let raw: JSON
    let id: String
    let count: Int
    let cursor: String
    let expiry: Date

    init(_ response: JSON) throws {
        guard response["protocolVersion"] == 2,
              let id = response["snapshotId"].string, UUID(uuidString: id) != nil,
              let count = response["pageCount"].int, count > 0,
              let expiry = instant(response["expiresAt"].string) else { throw WorkspaceError.invalidResponse }
        self.raw = response
        self.id = id
        self.count = count
        self.cursor = try decimal(response["cursor"])
        self.expiry = expiry
    }
}

extension WorkspaceStore {
    func start(_ manifest: Manifest) throws {
        try commit(dirty: false) { state in
            guard !state.meta.frozen, manifest.expiry > Date() else { throw WorkspaceError.expired }
            if let cursor = state.meta.cursor, DecimalKey.less(manifest.cursor, cursor) {
                throw WorkspaceError.interrupted
            }
            state.discardStage()
            state.meta.manifest = manifest.raw
        }
    }

    func resetManifest() throws {
        try commit(dirty: false) { $0.discardStage() }
    }

    func mergePage(_ page: JSON, manifest: Manifest, index: Int, pageSize: Int) throws {
        let last = index == manifest.count - 1
        guard manifest.expiry > Date() else { throw WorkspaceError.expired }
        guard (0..<manifest.count).contains(index) else { throw WorkspaceError.invalidResponse }
        guard page["snapshotId"].string == manifest.id,
              page["protocolVersion"] == 2, page["cursor"].string == manifest.cursor,
              page["expiresAt"] == manifest.raw["expiresAt"], page["page"].int == index,
              page["pageCount"].int == manifest.count,
              page.object?["nextPage"] == (last ? .null : .int(index + 1)),
              let rows = page["changes"].array, !rows.isEmpty, rows.count <= pageSize
        else { throw WorkspaceError.invalidResponse }
        try commit(dirty: last) { state in
            guard state.meta.manifest == manifest.raw, state.meta.nextPage == index, !state.meta.frozen
            else { throw WorkspaceError.interrupted }
            for change in rows {
                let row = try FeedRow(change: change, owner: state.meta.ownerID, snapshot: true)
                guard change["seq"].string == manifest.cursor, state.stage[row.key] == nil
                else { throw WorkspaceError.invalidResponse }
                state.stage[row.key] = row.data
            }
            state.meta.nextPage += 1
            if last { try state.installStage(cursor: manifest.cursor) }
        }
    }

    func mergeSnapshot(_ result: JSON, minimum: String) throws {
        let cursor = try decimal(result["cursor"])
        guard !DecimalKey.less(cursor, minimum) else { throw WorkspaceError.history }
        guard !state.meta.frozen, !DecimalKey.less(cursor, state.meta.cursor ?? "0") else {
            throw WorkspaceError.interrupted
        }
        try commit { state in
            state.discardStage()
            for kind in RecordKind.allCases {
                let field = result[kind.collection]
                guard let rows = kind == .settings ? [field] : field.array else { throw WorkspaceError.invalidResponse }
                for item in rows {
                    let row = try FeedRow(item, kind: kind, owner: state.meta.ownerID)
                    guard state.stage[row.key] == nil else { throw WorkspaceError.invalidResponse }
                    state.stage[row.key] = row.data
                }
            }
            try state.installStage(cursor: cursor)
        }
    }

    func mergePull(_ page: JSON, from cursor: String, target: String) throws -> Bool {
        let next = try decimal(page["nextCursor"])
        guard page["protocolVersion"] == 2, let rows = page["changes"].array, rows.count <= 500,
              let more = page["hasMore"].bool, !DecimalKey.less(next, cursor),
              !more || !rows.isEmpty, more || !DecimalKey.less(next, target)
        else { throw WorkspaceError.invalidResponse }
        try commit { state in
            guard state.meta.cursor == cursor, state.complete else { throw WorkspaceError.interrupted }
            var previous = cursor
            for change in rows {
                let seq = try decimal(change["seq"])
                guard DecimalKey.less(previous, seq) else { throw WorkspaceError.invalidResponse }
                state.merge(try FeedRow(change: change, owner: state.meta.ownerID, snapshot: false))
                previous = seq
            }
            guard previous == next else { throw WorkspaceError.invalidResponse }
            state.meta.cursor = next
            state.meta.lastChecked = more ? nil : Date()
        }
        return more
    }

    func freeze() throws {
        try commit {
            $0.meta.frozen = true
            $0.meta.lastChecked = nil
        }
    }
}

struct Feed: Sendable {
    let hub: any HubServing
    let store: WorkspaceStore

    func refresh(localDate: String? = nil, onProgress: @Sendable () async -> Void = {}) async throws {
        guard hub.identity == store.identity else { throw WorkspaceError.inactive }
        let capabilities = try await hub.capabilities()
        let status = try await hub.status()
        guard capabilities["protocolVersion"] == 2, status["protocolVersion"] == 2,
              capabilities["hubId"].string == hub.identity.hubID else { throw WorkspaceError.incompatible }
        let head = try decimal(status["cursor"])
        let floor = try decimal(status["oldestCursor"])
        guard !DecimalKey.less(head, floor) else { throw WorkspaceError.invalidResponse }
        let saved = await store.metadata()
        guard !saved.frozen else { throw WorkspaceError.history }
        if let cursor = saved.cursor, !DecimalKey.valid(cursor) || DecimalKey.less(head, cursor) {
            try await store.freeze()
            throw WorkspaceError.history
        }
        let view = await store.view()
        let day = localDate ?? view.today
        let stale = saved.cursor.map { DecimalKey.less($0, floor) } ?? true
        if saved.cursor == nil || saved.manifest != nil || stale {
            if capabilities["preview"] == true {
                try await store.merge(preview: hub.preview(localDate: day), day: day)
                await onProgress()
                let updated = await store.view()
                let ownerDay = localDate ?? updated.today
                try await today(localDate: ownerDay)
                await onProgress()
            }
            try await bootstrap(day: day, features: capabilities, floor: floor, head: head, onProgress: onProgress)
        }
        var rebuilt = false
        while true {
            try Task.checkCancellation()
            guard let cursor = await store.cursor() else { throw WorkspaceError.interrupted }
            let response: JSON
            do {
                response = try await hub.pull(cursor: cursor)
            } catch let error as HubError where error.status == 410 && error.code == "SYNC_CURSOR_EXPIRED" {
                guard error.details["scope"] == "sync" else { throw error }
                switch error.details["reason"] {
                case "cursor_ahead":
                    try await store.freeze()
                    throw WorkspaceError.history
                case "history_expired" where !rebuilt:
                    rebuilt = true
                    try await bootstrap(day: day, features: capabilities, floor: head, head: head, onProgress: onProgress)
                    continue
                default: throw error
                }
            }
            let more = try await store.mergePull(response, from: cursor, target: head)
            await onProgress()
            if !more { return }
        }
    }

    private func bootstrap(day: String, features: JSON, floor: String, head: String,
                           onProgress: @Sendable () async -> Void) async throws {
        if features["pagedSnapshot"] == false {
            try await store.mergeSnapshot(hub.snapshot(), minimum: head)
            return
        }
        guard features["pagedSnapshot"] == true, let size = features["pageSize"].int,
              size > 0 else { throw WorkspaceError.incompatible }
        for attempt in 0...1 {
            let saved = await store.metadata()
            let manifest: Manifest
            var firstPage = 0
            if let raw = saved.manifest, let active = try? Manifest(raw),
               active.expiry > Date(), !DecimalKey.less(active.cursor, floor),
               !DecimalKey.less(head, active.cursor), (0..<active.count).contains(saved.nextPage) {
                manifest = active
                firstPage = saved.nextPage
            } else {
                manifest = try await Manifest(hub.bootstrap(localDate: day))
                guard !DecimalKey.less(manifest.cursor, head) else { throw WorkspaceError.history }
                try await store.start(manifest)
            }
            do {
                for page in firstPage..<manifest.count {
                    try Task.checkCancellation()
                    let result = try await hub.page(snapshotID: manifest.id, page: page)
                    try await store.mergePage(result, manifest: manifest, index: page, pageSize: size)
                    await onProgress()
                }
                return
            } catch let error as HubError where error.status == 410 && error.code == "SYNC_CURSOR_EXPIRED" {
                guard attempt == 0 else { throw error }
            } catch WorkspaceError.expired {
                guard attempt == 0 else { throw WorkspaceError.expired }
            }
            try await store.resetManifest()
        }
    }

    func children(parentID: String?, cursor: String?) async throws {
        guard hub.identity == store.identity else { throw WorkspaceError.inactive }
        do {
            let response = try await hub.children(parentFolderID: parentID, cursor: cursor)
            try await store.merge(children: response, parentID: parentID, cursor: cursor)
        } catch let error as HubError where cursor != nil && error.status == 410 &&
            error.code == "SYNC_CURSOR_EXPIRED" && error.details["scope"] == "directory" {
            try await store.merge(children: hub.children(parentFolderID: parentID), parentID: parentID)
        }
    }

    func today(localDate: String) async throws {
        guard hub.identity == store.identity else { throw WorkspaceError.inactive }
        try await store.merge(today: hub.today(localDate: localDate), day: localDate)
    }
}

extension WorkspaceStore {
    func metadata() -> Metadata { state.meta }
    func cursor() -> String? { state.meta.cursor }
    func isComplete() -> Bool { state.complete }

    /// A preview does not carry protocolVersion. Its seq is the snapshot cursor,
    /// not an incremental position. Today has a separate, uncapped projection.
    func merge(preview: JSON, day: String) throws {
        let cursor = try decimal(preview["cursor"])
        let coverage = preview["coverage"]
        guard preview["complete"] == false,
              coverage["localDate"].string == day, coverage["parentFolderId"] == .null,
              coverage["tasksHasMore"].bool != nil, coverage["foldersHasMore"].bool != nil,
              coverage["placementsHasMore"].bool != nil,
              let changes = preview["changes"].array else { throw WorkspaceError.invalidResponse }
        try commit { state in
            var seen = Set<RecordKey>()
            for change in changes {
                let row = try FeedRow(change: change, owner: state.meta.ownerID, snapshot: true)
                guard change["seq"].string == cursor, seen.insert(row.key).inserted else {
                    throw WorkspaceError.invalidResponse
                }
                state.merge(row)
            }
            guard seen.contains(RecordKey(.settings, state.meta.ownerID)) else {
                throw WorkspaceError.invalidResponse
            }
            state.meta.previewCoverage = coverage
        }
    }

    func merge(today: JSON, day: String) throws {
        guard let items = today["items"].array, let point = today.object?["point"] else {
            throw WorkspaceError.invalidResponse
        }
        try commit { state in
            if point != .null {
                guard point["type"] == "DATE", point["localDate"].string == day else {
                    throw WorkspaceError.invalidResponse
                }
                try state.accept(point, kind: .timePoint)
            } else if !items.isEmpty { throw WorkspaceError.invalidResponse }
            var ids = Set<String>()
            for item in items {
                guard item["taskId"] == item["task"]["id"], item["timePointId"] == point["id"],
                      let id = item["id"].string, ids.insert(id).inserted else {
                    throw WorkspaceError.invalidResponse
                }
                try state.accept(item["task"], kind: .task)
                try state.accept(item.removing("task"), kind: .placement)
            }
            state.meta.coveredDays.insert(day)
            if state.meta.dayMembers == nil { state.meta.dayMembers = [:] }
            state.meta.dayMembers?[day] = ids
        }
    }

    func merge(children page: JSON, parentID: String?, cursor: String? = nil) throws {
        let key = parentID ?? ""
        guard page.object?["parentFolderId"] == .optional(parentID), let items = page["items"].array,
              let next = page.object?["nextCursor"],
              next == .null || (next.string?.isEmpty == false && next.string != cursor && !items.isEmpty)
        else { throw WorkspaceError.invalidResponse }
        try commit { state in
            if let cursor, state.meta.childCursors[key] != cursor { throw WorkspaceError.interrupted }
            var members = cursor == nil ? [] : state.meta.childMembers?[key] ?? Set<RecordKey>()
            for item in items {
                let kind: RecordKind
                switch item["kind"] {
                case "FOLDER": kind = .folder
                case "TASK": kind = .task
                default: throw WorkspaceError.incompatible
                }
                let row = try FeedRow(item[kind.rawValue], kind: kind, owner: state.meta.ownerID)
                guard row.data["parentFolderId"] == .optional(parentID),
                      members.insert(row.key).inserted else { throw WorkspaceError.invalidResponse }
                state.merge(row)
            }
            if state.meta.childMembers == nil { state.meta.childMembers = [:] }
            state.meta.childMembers?[key] = members
            state.meta.childCursors[key] = next.string
        }
    }

    func merge(detail: JSON, taskID: String) throws {
        guard detail["task"]["id"].string == taskID, detail["note"]["taskId"].string == taskID else {
            throw WorkspaceError.invalidResponse
        }
        try commit { state in
            try state.accept(detail["task"], kind: .task)
            try state.accept(detail["note"], kind: .note)
            var members = Set<RecordKey>()
            let fields: [(String, RecordKind)] = [
                ("steps", .taskStep), ("placements", .placement),
                ("workflowMemberships", .workflowTaskMembership)
            ]
            for (name, kind) in fields {
                guard let items = detail[name].array else { throw WorkspaceError.invalidResponse }
                for item in items {
                    guard item["taskId"].string == taskID else { throw WorkspaceError.invalidResponse }
                    if kind == .placement {
                        guard item["timePoint"]["id"] == item["timePointId"] else {
                            throw WorkspaceError.invalidResponse
                        }
                        try state.accept(item["timePoint"], kind: .timePoint)
                    }
                    let row = try FeedRow(item.removing("timePoint", "stage", "workflow"),
                                          kind: kind, owner: state.meta.ownerID)
                    guard members.insert(row.key).inserted else { throw WorkspaceError.invalidResponse }
                    state.merge(row)
                }
            }
            if state.meta.detailMembers == nil { state.meta.detailMembers = [:] }
            state.meta.detailMembers?[taskID] = members
        }
    }

    func merge(search response: JSON) throws -> [WorkItem] {
        guard let items = response["items"].array else { throw WorkspaceError.invalidResponse }
        return try commit { state in
            var keys = [RecordKey]()
            for item in items {
                let row = try FeedRow(item, kind: .task, owner: state.meta.ownerID)
                state.merge(row)
                keys.append(row.key)
            }
            let projection = state.projection()
            return keys.compactMap { projection[$0] }
        }
    }
}

private extension JSON {
    func removing(_ fields: String...) -> JSON {
        var values = object ?? [:]
        for field in fields { values[field] = nil }
        return .object(values)
    }
}

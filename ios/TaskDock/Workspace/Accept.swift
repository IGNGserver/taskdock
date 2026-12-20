import Foundation

/// Validate wire rows at every ingress, including receipts and scoped reads.
/// Partial reads never delete data or advance the incremental cursor.
struct FeedRow {
    let key: RecordKey
    let data: JSON
    let version: Int

    init(_ row: JSON, kind: RecordKind, owner: String) throws {
        func identifier(_ field: String) throws -> String {
            guard let value = row[field].string, UUID(uuidString: value) != nil else {
                throw WorkspaceError.invalidResponse
            }
            return value
        }
        let id = try identifier(kind == .settings ? "ownerId" : "id")
        guard let revision = row["version"].int, revision > 0,
              (row["ownerId"] == .null || row["ownerId"].string == owner) else {
            throw WorkspaceError.invalidResponse
        }
        key = RecordKey(kind, id)
        version = revision
        data = row
        if row["deletedAt"] != .null {
            guard kind != .settings, instant(row["deletedAt"].string) != nil else {
                throw WorkspaceError.invalidResponse
            }
            return
        }
        if kind != .note && kind != .settings {
            guard let rank = row["rank"].string, DecimalKey.valid(rank) else {
                throw WorkspaceError.invalidResponse
            }
        }
        switch kind {
        case .task, .folder, .taskStep:
            guard let title = row["title"].string, !title.isEmpty else { throw WorkspaceError.invalidResponse }
            if kind != .folder {
                guard let status = row["status"].string, TaskStatus(rawValue: status) != nil else {
                    throw WorkspaceError.invalidResponse
                }
            }
            if kind == .taskStep {
                _ = try identifier("taskId")
                guard row["noteMarkdown"].string != nil else { throw WorkspaceError.invalidResponse }
            } else if row["parentFolderId"] != .null {
                _ = try identifier("parentFolderId")
            }
        case .note:
            _ = try identifier("taskId")
            guard row["contentMarkdown"].string != nil else { throw WorkspaceError.invalidResponse }
        case .placement:
            _ = try identifier("taskId")
            _ = try identifier("timePointId")
        case .timePoint:
            switch row["type"] {
            case "DATE":
                guard let day = row["localDate"].string, CalendarDay(.gmt).date(day) != nil else {
                    throw WorkspaceError.invalidResponse
                }
            case "EVENT":
                guard row["title"].string != nil else { throw WorkspaceError.invalidResponse }
            default: throw WorkspaceError.invalidResponse
            }
        case .workflow, .workflowStage:
            if kind == .workflowStage { _ = try identifier("workflowId") }
            guard row["name"].string != nil else { throw WorkspaceError.invalidResponse }
        case .workflowTaskMembership:
            _ = try identifier("taskId")
            _ = try identifier("workflowId")
            _ = try identifier("stageId")
        case .settings:
            guard let zone = row["timezone"].string, TimeZone(identifier: zone) != nil,
                  [0, 1].contains(row["weekStartsOn"]), ["ROOT", "RECENT_FOLDER"].contains(row["defaultCaptureTarget"])
            else { throw WorkspaceError.invalidResponse }
        }
    }

    init(change: JSON, owner: String, snapshot: Bool) throws {
        guard let raw = change["entityType"].string, let kind = RecordKind(rawValue: raw) else {
            throw WorkspaceError.incompatible
        }
        try self.init(change["snapshot"], kind: kind, owner: owner)
        let deleted = data["deletedAt"] != .null
        guard change["entityId"].string == key.id, change["entityVersion"].int == version,
              change["operation"] == (deleted && !snapshot ? "delete" : "upsert"),
              (!snapshot || !deleted || kind == .timePoint) else { throw WorkspaceError.invalidResponse }
    }
}

extension WorkspaceState {
    mutating func accept(_ data: JSON, kind: RecordKind) throws {
        merge(try FeedRow(data, kind: kind, owner: meta.ownerID))
    }

    // Remote rows are shadows. Command.originals and patches retain the local
    // base and intent, including across remote deletes and snapshot replacement.
    mutating func merge(_ row: FeedRow) {
        if let old = remote[row.key], let version = old["version"].int {
            if version > row.version || (version == row.version && old["deletedAt"] != .null) { return }
        }
        remote[row.key] = row.data
    }

    mutating func discardStage() {
        stage = [:]
        meta.manifest = nil
        meta.nextPage = 0
    }

    /// A page may contain relationships before either endpoint. Resolve these
    /// against the complete staged set before replacing any cached scope.
    mutating func installStage(cursor: String) throws {
        guard stage[RecordKey(.settings, meta.ownerID)] != nil else { throw WorkspaceError.invalidResponse }
        var unique = Set<String>()
        for (key, row) in stage where row["deletedAt"] == .null {
            func linked(_ field: String, _ kind: RecordKind) throws -> String {
                guard let id = row[field].string, let parent = stage[RecordKey(kind, id)],
                      parent["deletedAt"] == .null else { throw WorkspaceError.invalidResponse }
                return id
            }
            var constraint: String?
            switch key.kind {
            case .task, .folder:
                if row["parentFolderId"] != .null { _ = try linked("parentFolderId", .folder) }
            case .taskStep: _ = try linked("taskId", .task)
            case .note: constraint = try "note/" + linked("taskId", .task)
            case .placement:
                constraint = try "placement/" + linked("taskId", .task) + "/" + linked("timePointId", .timePoint)
            case .timePoint where row["type"] == "DATE":
                constraint = "date/" + (row["localDate"].string ?? "")
            case .workflowStage: _ = try linked("workflowId", .workflow)
            case .workflowTaskMembership:
                let stageID = try linked("stageId", .workflowStage)
                guard stage[RecordKey(.workflowStage, stageID)]?["workflowId"] == row["workflowId"] else {
                    throw WorkspaceError.invalidResponse
                }
                constraint = try "membership/" + linked("taskId", .task) + "/" + linked("workflowId", .workflow)
            default: break
            }
            if let constraint, !unique.insert(constraint).inserted { throw WorkspaceError.invalidResponse }
        }
        // An omitted row is no longer canonical. A guarded edit retains its own
        // originals, so discarding it cannot resurrect a server-deleted task.
        for (key, cached) in remote {
            if let value = stage[key] {
                if (cached["version"].int ?? 0) > (value["version"].int ?? 0) ||
                    (cached["version"] == value["version"] && cached["deletedAt"] != .null) {
                    stage[key] = cached
                }
            } else if cached["deletedAt"] != .null {
                stage[key] = cached
            }
        }
        remote = stage
        meta.cursor = cursor
        meta.lastChecked = nil
        meta.childCursors = [:]
        meta.childMembers = nil
        meta.dayMembers = nil
        meta.coveredDays = []
        meta.detailMembers = nil
        meta.previewCoverage = nil
        discardStage()
    }
}

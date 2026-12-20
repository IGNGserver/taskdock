import Foundation

struct SyncEngine: Sendable {
    let hub: any HubServing
    let store: WorkspaceStore

    /// One writer round, always ending at a terminal pull. A cancellation or
    /// dropped reply leaves durable attempts ready for byte-identical replay.
    func run(onProgress: @Sendable () async -> Void = {}) async throws {
        let feed = Feed(hub: hub, store: store)
        while true {
            try Task.checkCancellation()
            try await feed.refresh(onProgress: onProgress)
            try Task.checkCancellation()
            guard let batch = try await store.prepare() else { return }
            let reply = try await hub.push(batch.body)
            try await store.receive(reply, for: batch)
            await onProgress()
        }
    }
}

struct Batch: Sendable {
    var ids = [String]()
    var body: Data
}

extension WorkspaceStore {
    func prepare() throws -> Batch? {
        guard state.complete else { throw WorkspaceError.unsafe }
        guard let first = state.queue.first(where: { $0.reason == nil && $0.dependencies.isEmpty }),
              UUID(uuidString: first.client) != nil else { return nil }
        return try commit(dirty: false) { state in
            let header = #"{"protocolVersion":2,"clientId":"\#(first.client)","mutations":["#
            var batch = Batch(body: Data(header.utf8))
            for index in state.queue.indices {
                let op = state.queue[index]
                guard op.client == first.client, op.reason == nil, op.dependencies.isEmpty else { continue }
                if !batch.ids.isEmpty && op.isolated { break }
                guard op.base != 0 else { throw WorkspaceError.invalidResponse }
                let wire = try op.encoded()
                let size = batch.body.count + wire.count + (batch.ids.isEmpty ? 2 : 3)
                if !batch.ids.isEmpty && size > 256_000 { break }
                guard size <= 900_000 else { throw WorkspaceError.tooLarge }
                if !batch.ids.isEmpty { batch.body.append(44) }
                batch.body.append(wire)
                state.queue[index].wire = wire
                batch.ids.append(op.id)
                if op.isolated || batch.ids.count == 100 { break }
            }
            batch.body.append(contentsOf: "]}".utf8)
            return batch
        }
    }

    func receive(_ reply: JSON, for batch: Batch) throws {
        guard reply["protocolVersion"] == 2, let results = reply["results"].array,
              results.count == batch.ids.count,
              Set(results.compactMap { $0["mutationId"].string }) == Set(batch.ids) else {
            throw WorkspaceError.invalidResponse
        }
        // Any malformed result rolls back the complete batch, including remaps.
        try commit { state in
            for result in results {
                guard let id = result["mutationId"].string,
                      let i = state.queue.firstIndex(where: { $0.id == id && $0.wire != nil }) else {
                    throw WorkspaceError.invalidResponse
                }
                let op = state.queue[i]
                switch result["status"] {
                case "conflict", "rejected":
                    guard let code = result["error"]["code"].string, !code.isEmpty else {
                        throw WorkspaceError.invalidResponse
                    }
                    let server = result["error"]["details"]["server"]
                    if (server["id"].string ?? server["ownerId"].string) == op.target.id,
                       server["version"].int != nil {
                        try state.accept(server, kind: op.target.kind)
                    }
                    state.queue[i].reason = code
                case "applied":
                    guard result["replayed"].bool != nil else { throw WorkspaceError.invalidResponse }
                    try state.install(result["result"], command: op)
                    state.queue.remove(at: i)
                default: throw WorkspaceError.invalidResponse
                }
            }
        }
    }
}

extension WorkspaceState {
    mutating func install(_ result: JSON, command op: Command) throws {
        var accepted = Records()
        var aliases = [String: String]()
        func add(_ kind: RecordKind, _ row: JSON, id expected: String?, canonical: Bool = false) throws {
            guard let id = row[kind == .settings ? "ownerId" : "id"].string, let expected,
                  (row["version"].int ?? 0) > 0, canonical || id == expected else {
                throw WorkspaceError.invalidResponse
            }
            if id != expected { aliases[expected] = id }
            accepted[RecordKey(kind, id)] = row
        }
        let key = op.target
        let payload = op.payload
        switch op.name {
        case "task.create":
            try add(.task, result["task"], id: key.id)
            try add(.note, result["note"], id: payload["noteId"].string)
            guard result["note"]["taskId"].string == key.id else { throw WorkspaceError.invalidResponse }
            if let placement = payload["placementId"].string {
                let date = payload["datePointId"].string
                try add(.timePoint, result["point"], id: date ?? payload["timePointId"].string, canonical: date != nil)
                try add(.placement, result["placement"], id: placement, canonical: true)
                guard result["placement"]["timePointId"] == result["point"]["id"],
                      result["placement"]["taskId"].string == key.id,
                      date == nil || result["point"]["localDate"] == payload["localDate"] else {
                    throw WorkspaceError.invalidResponse
                }
            }
        case "timePoint.date.create":
            guard result["localDate"] == payload["localDate"] else { throw WorkspaceError.invalidResponse }
            try add(.timePoint, result, id: key.id, canonical: true)
        case "placement.create", "placement.copy", "placement.move":
            guard result["existed"].bool != nil, result["placement"]["timePointId"] == payload["timePointId"],
                  op.name != "placement.move" || result["sourcePlacementId"].string == key.id else {
                throw WorkspaceError.invalidResponse
            }
            try add(.placement, result["placement"], id: payload["targetPlacementId"].string ?? key.id, canonical: true)
        case "workflow.create":
            guard let stage = result["stages"].array?.first, stage["workflowId"].string == key.id else {
                throw WorkspaceError.invalidResponse
            }
            try add(.workflow, result, id: key.id)
            try add(.workflowStage, stage, id: payload["defaultStageId"].string)
        case "tree.move":
            try add(key.kind, result[key.kind.rawValue], id: key.id)
        case "placement.reorder", "timePoint.reorder":
            guard let rows = result.array, rows.count == op.patches.count else { throw WorkspaceError.invalidResponse }
            for row in rows { try add(key.kind, row, id: row["id"].string) }
            guard Set(accepted.keys) == Set(op.patches.keys) else { throw WorkspaceError.invalidResponse }
        default:
            try add(key.kind, result, id: key.id)
        }
        for (key, row) in accepted { try accept(row, kind: key.kind) }
        for i in queue.indices where queue[i].dependencies.contains(op.id) {
            guard queue[i].wire == nil else { throw WorkspaceError.invalidResponse }
            for (old, new) in aliases { queue[i].remap(old, to: new) }
            queue[i].dependencies.remove(op.id)
            let target = queue[i].target
            if let row = accepted[target], queue[i].base != nil {
                queue[i].base = row["version"].int
                queue[i].originals[target] = row
            }
        }
    }
}

private extension Command {
    mutating func remap(_ old: String, to new: String) {
        func key(_ key: RecordKey) -> RecordKey { key.id == old ? RecordKey(key.kind, new) : key }
        func rewrite(_ rows: Records) -> Records {
            var updated = Records()
            for (id, row) in rows { updated[key(id)] = row.remapping(old, to: new) }
            return updated
        }
        target = key(target)
        payload = payload.remapping(old, to: new)
        originals = rewrite(originals)
        patches = rewrite(patches)
    }
}

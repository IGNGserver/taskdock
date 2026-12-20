import Foundation

extension JSON {
    static func optional(_ value: String?) -> JSON { value.map(JSON.string) ?? .null }

    var identifiers: Set<String> {
        switch self {
        case .object(let map): return map.values.reduce(into: []) { $0.formUnion($1.identifiers) }
        case .array(let values): return values.reduce(into: []) { $0.formUnion($1.identifiers) }
        case .string(let value) where UUID(uuidString: value) != nil: return [value]
        default: return []
        }
    }

    func remapping(_ old: String, to new: String) -> JSON {
        guard let object else { return self }
        return .object(object.mapValues { value in
            if value.object != nil { return value.remapping(old, to: new) }
            return value
        }.reduce(into: [String: JSON]()) { result, entry in
            let (key, value) = entry
            if key == "ids", let ids = value.array {
                result[key] = .array(ids.map { $0.string == old ? .string(new) : $0 })
            } else if (key == "id" || key.hasSuffix("Id")) && value.string == old {
                result[key] = .string(new)
            } else { result[key] = value }
        })
    }
}

struct Command: Codable, Equatable, Sendable {
    var id = newID()
    let client: String
    var occurredAt = Date()
    let name: String
    var target: RecordKey
    var base: Int?
    var payload: JSON
    var originals: Records
    var patches: Records
    var dependencies: Set<String>
    var serial: Int
    let widget: Bool
    var wire: Data?
    var reason: String?

    var isolated: Bool {
        ["task.create", "timePoint.date.create", "placement.create", "placement.move", "placement.copy"].contains(name)
    }

    func encoded() throws -> Data {
        if let wire { return wire }
        let value: JSON = [
            "mutationId": .string(id), "command": .string(name), "entityId": .string(target.id),
            "baseVersion": base.map(JSON.int) ?? .null, "occurredAt": .string(timestamp(occurredAt)),
            "payload": payload
        ]
        return try value.encoded()
    }

    func review(in state: WorkspaceState) -> PendingEdit {
        func fields(_ data: JSON?) -> [String: String] {
            let keys = ["title", "name", "status", "noteMarkdown", "contentMarkdown", "timezone", "defaultCaptureTarget"]
            return (data?.object ?? [:]).filter { keys.contains($0.key) }.compactMapValues(\.string)
        }
        let mine = fields(patches[target])
        let original = fields(originals[target])
        let remote = state.remote[target]
        let allowed = ["task.update", "taskStep.update", "note.update", "folder.update",
                       "workflow.update", "workflowStage.update", "timePoint.update"]
        let retry = reason != nil && allowed.contains(name) && remote?["deletedAt"] == .null
        return PendingEdit(
            id: id, entityID: target.id, command: name,
            title: mine["title"] ?? mine["name"] ?? original["title"] ?? original["name"] ?? name,
            occurredAt: occurredAt, widget: widget, reason: reason, base: original, mine: mine,
            hub: fields(remote), dependentCount: state.queue.filter { $0.dependencies.contains(id) }.count,
            canRetry: retry, blocked: !dependencies.isEmpty,
            canMerge: retry && mine.keys.contains(where: { $0 != "status" })
        )
    }
}

extension WorkspaceStore {
    func resolve(_ item: PendingEdit, _ resolution: Resolution) throws {
        try commit { state in
            guard let i = state.queue.firstIndex(where: { $0.id == item.id }),
                  state.queue[i].review(in: state) == item, item.reason != nil else { throw WorkspaceError.changed }
            if case .useHub = resolution {
                state.queue.removeAll { $0.id == item.id || $0.dependencies.contains(item.id) }
                return
            }
            var op = state.queue[i]
            guard item.canRetry, let current = state.remote[op.target],
                  let version = current["version"].int else { throw WorkspaceError.missing }
            if case .merge(let field, let value) = resolution {
                guard field != "status", item.mine[field] != nil else { throw WorkspaceError.invalid }
                op.payload[field] = .string(value)
                op.patches[op.target]?[field] = .string(value)
            }
            op.originals[op.target] = current
            op.base = version
            op.id = newID()
            op.occurredAt = Date()
            op.wire = nil
            op.reason = nil
            state.meta.serial += 1
            op.serial = state.meta.serial
            guard try op.encoded().count < 899_900 else { throw WorkspaceError.tooLarge }
            state.queue[i] = op
            for j in state.queue.indices where state.queue[j].dependencies.remove(item.id) != nil {
                state.queue[j].dependencies.insert(op.id)
            }
        }
    }
}

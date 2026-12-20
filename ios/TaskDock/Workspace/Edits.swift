import Foundation

extension WorkspaceState {
    /// Build the wire command and its optimistic consequences together. Commands
    /// touching earlier unacknowledged rows wait for their canonical IDs/versions.
    mutating func enqueue(_ edit: Edit, client: String, widget: Bool = false) throws {
        let rows = projection()
        let stamp = timestamp()
        func existing(_ kind: RecordKind, _ id: String) throws -> WorkItem {
            guard let row = rows[RecordKey(kind, id)] else { throw WorkspaceError.missing }
            return row
        }
        func validate(_ row: WorkItem) throws {
            guard let current = rows[row.key], current.revision == row.revision, !current.needsReview else {
                throw WorkspaceError.changed
            }
        }
        func text(_ value: String, limit: Int = 500) throws -> JSON {
            let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, value.utf16.count <= limit else { throw WorkspaceError.invalid }
            return .string(value)
        }
        func fresh(_ key: RecordKey, _ fields: JSON) -> JSON {
            var data = fields
            data["id"] = .string(key.id)
            data["rank"] = .string("99999999999999999999\(meta.serial)")
            data["createdAt"] = .string(stamp)
            data["updatedAt"] = .string(stamp)
            data["version"] = 0
            return data
        }
        func destination(_ schedule: Schedule) throws -> RecordKey {
            switch schedule {
            case .point(let id): return try existing(.timePoint, id).key
            case .day(let day):
                guard CalendarDay(.gmt).date(day) != nil else { throw WorkspaceError.invalid }
                return rows.values.first { $0.kind == .timePoint && $0.localDate == day }?.key
                    ?? RecordKey(.timePoint, newID())
            }
        }
        func placement(_ taskID: String, _ point: RecordKey) throws -> JSON {
            _ = try existing(.task, taskID)
            guard !rows.values.contains(where: {
                $0.kind == .placement && $0.taskID == taskID && $0.timePointID == point.id
            }) else { throw WorkspaceError.duplicate }
            return ["taskId": .string(taskID), "timePointId": .string(point.id)]
        }

        var target = RecordKey(.task, newID())
        var name: String
        var payload: JSON = [:]
        var patches = Records()
        var followUp: (RecordKey, JSON)?
        var base: Int?
        let deleted: JSON = ["deletedAt": .string(stamp)]
        switch edit {
        case let .capture(title, note, folder, schedule):
            if let folder { _ = try existing(.folder, folder) }
            name = "task.create"
            let noteKey = RecordKey(.note, newID())
            payload = ["title": try text(title), "parentFolderId": .optional(folder)]
            patches[target] = fresh(target, payload)
            patches[target]?["status"] = "TODO"
            payload["noteId"] = .string(noteKey.id)
            patches[noteKey] = fresh(noteKey, ["taskId": .string(target.id), "contentMarkdown": ""])
            if !note.isEmpty { followUp = (noteKey, ["taskId": .string(target.id), "contentMarkdown": .string(note)]) }
            if let schedule {
                let point = try destination(schedule)
                let link = RecordKey(.placement, newID())
                if case .day(let day) = schedule, rows[point] == nil {
                    payload["localDate"] = .string(day)
                    payload["datePointId"] = .string(point.id)
                    patches[point] = fresh(point, ["type": "DATE", "localDate": .string(day)])
                } else { payload["timePointId"] = .string(point.id) }
                payload["placementId"] = .string(link.id)
                patches[link] = fresh(link, ["taskId": .string(target.id), "timePointId": .string(point.id)])
            }
            meta.preferences.recentFolderID = folder

        case let .task(row, title, status), let .step(row, title, _, status):
            try validate(row)
            target = row.key
            base = row.version
            name = row.kind == .task ? "task.update" : "taskStep.update"
            if let title { payload["title"] = try text(title) }
            if case .step(_, _, let markdown?, _) = edit { payload["noteMarkdown"] = .string(markdown) }
            if let status { payload["status"] = .string(status.rawValue) }
            patches[target] = payload
            if let status { patches[target]?["completedAt"] = status == .done ? .string(stamp) : .null }

        case let .note(row, markdown):
            try validate(row)
            guard let taskID = row.taskID else { throw WorkspaceError.invalid }
            target = row.key
            base = row.version
            name = "note.update"
            payload = ["taskId": .string(taskID), "contentMarkdown": .string(markdown)]

        case let .addStep(taskID, title, markdown):
            _ = try existing(.task, taskID)
            name = "taskStep.create"
            target = RecordKey(.taskStep, newID())
            payload = ["taskId": .string(taskID), "title": try text(title), "noteMarkdown": .string(markdown)]
            patches[target] = fresh(target, payload)
            patches[target]?["status"] = "TODO"

        case let .folder(title, parentID):
            if let parentID { _ = try existing(.folder, parentID) }
            target = RecordKey(.folder, newID())
            name = "folder.create"
            payload = ["title": try text(title, limit: 160), "parentFolderId": .optional(parentID)]

        case let .rename(row, title):
            try validate(row)
            target = row.key
            base = row.version
            name = row.kind.rawValue + ".update"
            let field = row.kind == .workflow || row.kind == .workflowStage ? "name" : "title"
            payload[field] = try text(title, limit: row.kind == .folder ? 160 : 200)

        case let .move(row, parent, before, after):
            try validate(row)
            guard before == nil || after == nil else { throw WorkspaceError.invalid }
            target = row.key
            base = row.version
            let anchor = try (before ?? after).map { try existing(row.kind, $0) }
            guard anchor?.id != row.id else { throw WorkspaceError.invalid }
            switch row.kind {
            case .folder, .task:
                var seen = Set([row.id])
                var current = parent
                while let id = current {
                    guard seen.insert(id).inserted else { throw WorkspaceError.cycle }
                    current = try existing(.folder, id).parentFolderID
                }
                name = "tree.move"
                let kind: JSON = row.kind == .task ? "TASK" : "FOLDER"
                payload = ["item": ["kind": kind, "id": .string(row.id)], "parentFolderId": .optional(parent)]
                if row.kind == .task { payload["expectedStatus"] = .string(row.status.rawValue) }
                if let anchor {
                    guard anchor.parentFolderID == parent, anchor.status == row.status else { throw WorkspaceError.invalid }
                    payload[before != nil ? "before" : "after"] = ["kind": kind, "id": .string(anchor.id)]
                }
                patches[target] = ["parentFolderId": .optional(parent)]
            case .workflowTaskMembership, .taskStep, .workflowStage:
                name = row.kind == .workflowTaskMembership ? "workflowTask.move" : row.kind.rawValue + ".move"
                if row.kind == .workflowTaskMembership {
                    guard let parent, try existing(.workflowStage, parent).workflowID == row.workflowID else {
                        throw WorkspaceError.invalid
                    }
                    payload["stageId"] = .string(parent)
                }
                if let anchor { payload[before != nil ? "beforeId" : "afterId"] = .string(anchor.id) }
                patches[target] = payload
            default: throw WorkspaceError.invalid
            }
            if let anchor, let rank = Decimal(string: anchor.rank) {
                patches[target]?["rank"] = .string("\(rank + (before == nil ? 1 : -1))")
            }

        case .event(let title):
            name = "timePoint.event.create"
            target = RecordKey(.timePoint, newID())
            payload = ["title": try text(title, limit: 200)]
            patches[target] = fresh(target, payload)
            patches[target]?["type"] = "EVENT"

        case let .reach(row, reached):
            try validate(row)
            target = row.key
            base = row.version
            name = reached ? "timePoint.reach" : "timePoint.unreach"
            patches[target] = ["reachedAt": reached ? .string(stamp) : .null]

        case let .schedule(_, schedule), let .reschedule(_, schedule, _):
            let point = try destination(schedule)
            if case .day(let day) = schedule, rows[point] == nil {
                let date: JSON = ["localDate": .string(day)]
                try append("timePoint.date.create", point, nil, date, [point: fresh(point, ["type": "DATE", "localDate": .string(day)])],
                           rows: rows, client: client)
            }
            let link = RecordKey(.placement, newID())
            if case .reschedule(let row, _, let copy) = edit {
                try validate(row)
                target = row.key
                base = row.version
                name = copy ? "placement.copy" : "placement.move"
                payload = ["timePointId": .string(point.id), "targetPlacementId": .string(link.id)]
                patches[link] = try fresh(link, placement(row.taskID ?? "", point))
                if !copy { patches[target] = deleted }
            } else if case .schedule(let id, _) = edit {
                target = link
                name = "placement.create"
                payload = try placement(id, point)
            } else { throw WorkspaceError.invalid }

        case .reorder(let ordered):
            guard complete, let first = ordered.first, ordered.count <= 1000 else { throw WorkspaceError.incomplete }
            let expected = rows.values.filter {
                first.kind == .timePoint ? $0.kind == .timePoint && $0.localDate == nil :
                    $0.kind == .placement && $0.timePointID == first.timePointID
            }
            guard expected.count == ordered.count, Set(expected.map(\.key)) == Set(ordered.map(\.key)) else {
                throw WorkspaceError.incomplete
            }
            name = first.kind.rawValue + ".reorder"
            target = first.key
            payload = ["ids": .array(ordered.map { .string($0.id) })]
            if let point = first.timePointID { payload["timePointId"] = .string(point) }
            for (index, row) in ordered.enumerated() {
                try validate(row)
                patches[row.key] = ["rank": .string(String((index + 1) * 1024))]
            }

        case .workflow(let title):
            target = RecordKey(.workflow, newID())
            let stage = RecordKey(.workflowStage, newID())
            name = "workflow.create"
            payload = ["name": try text(title, limit: 200), "defaultStageId": .string(stage.id)]
            patches[target] = fresh(target, payload)
            patches[stage] = fresh(stage, ["name": "阶段 1", "workflowId": .string(target.id)])

        case let .stage(workflowID, title):
            _ = try existing(.workflow, workflowID)
            target = RecordKey(.workflowStage, newID())
            name = "workflowStage.create"
            payload = ["name": try text(title, limit: 200), "workflowId": .string(workflowID)]

        case let .join(taskID, stageID):
            _ = try existing(.task, taskID)
            let stage = try existing(.workflowStage, stageID)
            guard let workflow = stage.workflowID else { throw WorkspaceError.invalid }
            guard !rows.values.contains(where: { $0.workflowID == workflow && $0.taskID == taskID }) else {
                throw WorkspaceError.duplicate
            }
            target = RecordKey(.workflowTaskMembership, newID())
            name = "workflowTask.add"
            payload = ["workflowId": .string(workflow), "stageId": .string(stageID), "taskId": .string(taskID)]

        case .remove(let row):
            try validate(row)
            target = row.key
            base = row.version
            switch row.kind {
            case .workflowTaskMembership: name = "workflowTask.remove"
            case .placement: name = "placement.remove"
            case .taskStep: name = "taskStep.delete"
            case .workflow, .workflowStage, .timePoint:
                guard complete, row.localDate == nil else { throw WorkspaceError.incomplete }
                if row.kind == .workflowStage && !rows.values.contains(where: {
                    $0.kind == .workflowStage && $0.workflowID == row.workflowID && $0.id != row.id
                }) { throw WorkspaceError.lastStage }
                name = row.kind.rawValue + ".delete"
                for item in rows.values where item.workflowID == row.id || item.stageID == row.id || item.timePointID == row.id {
                    patches[item.key] = deleted
                }
            default: throw WorkspaceError.invalid
            }
            patches[target] = deleted

        case let .settings(zone, week, recent):
            let row = try existing(.settings, meta.ownerID)
            guard TimeZone(identifier: zone) != nil, (0...1).contains(week) else { throw WorkspaceError.invalid }
            target = row.key
            base = row.version
            name = "settings.update"
            payload = ["timezone": .string(zone), "weekStartsOn": .int(week),
                       "defaultCaptureTarget": recent ? "RECENT_FOLDER" : "ROOT"]
        }

        if patches.isEmpty { patches[target] = base == nil ? fresh(target, payload) : payload }
        try append(name, target, base, payload, patches, rows: rows, client: client, widget: widget)
        if let (note, fields) = followUp {
            try append("note.update", note, 0, fields, [note: fields], rows: projection(), client: client)
        }
    }

    private mutating func append(_ name: String, _ key: RecordKey, _ base: Int?, _ payload: JSON,
                                 _ changes: Records, rows: [RecordKey: WorkItem], client: String,
                                 widget: Bool = false) throws {
        var refs = Set(changes.keys.map(\.id)).union(payload.identifiers)
        refs.insert(key.id)
        var dependencies = Set<String>()
        for op in queue where !refs.isDisjoint(with: op.patches.keys.map(\.id)) {
            dependencies.insert(op.id)
            dependencies.formUnion(op.dependencies)
        }
        var originals = Records()
        for target in changes.keys { originals[target] = rows[target]?.data }
        meta.serial += 1
        let op = Command(client: client, name: name, target: key, base: base, payload: payload,
                         originals: originals, patches: changes, dependencies: dependencies,
                         serial: meta.serial, widget: widget)
        guard try op.encoded().count < 899_900 else { throw WorkspaceError.tooLarge }
        queue.append(op)
    }
}

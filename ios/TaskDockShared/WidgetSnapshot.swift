import Foundation

/// The only data contract shared with the extension. All IDs are random handles.
struct WidgetSnapshot: Codable, Sendable {
    struct Row: Codable, Identifiable, Sendable {
        let id, title: String
        let status: TaskStatus
        let pending, review: Bool
        let version, revision: Int
        let nonce: String?
    }

    struct Slice: Codable, Identifiable, Sendable {
        let id: String // today, inbox, open, next or an opaque folder handle
        var name: String?
        let openCount, total: Int?
        let pending, review: Bool
        var rows: [Row]
    }

    let schemaVersion: Int
    let scopeEpoch: String
    let generation: Int
    let generatedAt, lastConfirmedAt, validUntil: Date
    let timezone, localDate: String
    let privacy: WidgetPrivacy
    var slices: [Slice]

    func isUsable(at date: Date) -> Bool {
        guard schemaVersion == 1, privacy != .hidden, UUID(uuidString: scopeEpoch) != nil,
              lastConfirmedAt <= generatedAt, generatedAt <= date, date < validUntil,
              validUntil.timeIntervalSince(lastConfirmedAt) <= 3600,
              let zone = TimeZone(identifier: timezone),
              CalendarDay(zone).string(date) == localDate else { return false }
        return slices.allSatisfy {
            $0.rows.count <= 12 && ($0.rows.isEmpty || privacy.showsNames)
                && $0.rows.allSatisfy { UUID(uuidString: $0.id) != nil }
        }
    }

    var summary: Self {
        var result = self
        for i in slices.indices {
            result.slices[i].name = nil
            result.slices[i].rows = []
        }
        return result
    }

    static var directory: URL? {
        #if os(iOS)
        guard let group = Bundle.main.object(forInfoDictionaryKey: "TaskDockAppGroup") as? String,
              group.hasPrefix("group.") else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
            .appendingPathComponent("Widgets", isDirectory: true)
        #else
        nil
        #endif
    }

    var file: String { "\(scopeEpoch)-\(generation).json" }

    static func read(named: Bool, at now: Date = Date(), from root: URL? = directory) -> Self? {
        guard let root else { return nil }
        func load(_ path: String) -> Self? {
            let url = root.appendingPathComponent(path)
            guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 1_048_576,
                  let data = try? Data(contentsOf: url),
                  let value = try? JSONDecoder().decode(Self.self, from: data),
                  value.isUsable(at: now) else { return nil }
            return value
        }
        for _ in 0..<2 {
            guard let index = load("index.json") else { return nil }
            if !named || !index.privacy.showsNames { return index.summary }
            if let value = load(index.file), value.scopeEpoch == index.scopeEpoch,
               value.generation == index.generation, value.privacy == index.privacy,
               load("index.json")?.file == index.file { return value }
        }
        return nil
    }
}

struct WidgetAction: Codable, Equatable, Sendable {
    let epoch, handle, nonce: String
    let generation, version, revision: Int
    let expected: TaskStatus
    let done: Bool
}

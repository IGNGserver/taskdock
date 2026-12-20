import Foundation
#if canImport(SQLite3)
import SQLite3
#else
import CSQLite
#endif

/// Owned exclusively by WorkspaceStore. SQL and the in-memory projection advance
/// together, even if a disk-full error happens at COMMIT.
final class Database {
    private let db: OpaquePointer

    init(directory: URL) throws {
        var directory = directory
        let files = FileManager.default
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        try files.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: directory.path)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        #endif
        var handle: OpaquePointer?
        guard sqlite3_open(directory.appendingPathComponent("workspace.sqlite").path, &handle) == SQLITE_OK,
              let handle else {
            sqlite3_close(handle)
            throw WorkspaceError.storage
        }
        db = handle
        sqlite3_busy_timeout(db, 3000)
        try execute("PRAGMA synchronous = FULL")
        try transaction {
            var version = -1
            try execute("PRAGMA user_version") { version = Int(sqlite3_column_int($0, 0)) }
            switch version {
            case 0:
                try execute("CREATE TABLE records (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID")
                try execute("PRAGMA user_version = 1")
            case 1: break
            default: throw WorkspaceError.incompatible
            }
        }
    }

    deinit { sqlite3_close(db) }

    private func execute(_ sql: String, key: String? = nil, data: Data? = nil,
                         row: (OpaquePointer) throws -> Void = { _ in }) throws {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw WorkspaceError.storage
        }
        defer { sqlite3_finalize(stmt) }
        let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        if let key, sqlite3_bind_text(stmt, 1, key, -1, copy) != SQLITE_OK { throw WorkspaceError.storage }
        if let data {
            let result = data.withUnsafeBytes { sqlite3_bind_blob(stmt, 2, $0.baseAddress, Int32($0.count), copy) }
            guard result == SQLITE_OK else { throw WorkspaceError.storage }
        }
        while true {
            switch sqlite3_step(stmt) {
            case SQLITE_DONE: return
            case SQLITE_ROW: try row(stmt)
            default: throw WorkspaceError.storage
            }
        }
    }

    private func transaction(_ body: () throws -> Void) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            try body()
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    func load() throws -> WorkspaceState {
        var state = WorkspaceState()
        let decoder = JSONDecoder()
        try execute("SELECT key, value FROM records") { stmt in
            let key = String(cString: sqlite3_column_text(stmt, 0))
            let data = Data(bytes: sqlite3_column_blob(stmt, 1), count: Int(sqlite3_column_bytes(stmt, 1)))
            switch key {
            case "meta": state.meta = try decoder.decode(Metadata.self, from: data)
            case "outbox": state.queue = try decoder.decode([Command].self, from: data)
            case "drafts": state.drafts = try decoder.decode([String: String].self, from: data)
            default:
                let parts = key.split(separator: "/")
                guard parts.count == 3, let kind = RecordKind(rawValue: String(parts[1])) else {
                    throw WorkspaceError.incompatible
                }
                let id = RecordKey(kind, String(parts[2]))
                if parts[0] == "remote" { state.remote[id] = try JSON(data: data) }
                else if parts[0] == "stage" { state.stage[id] = try JSON(data: data) }
                else { throw WorkspaceError.incompatible }
            }
        }
        return state
    }

    func save(_ next: WorkspaceState, replacing old: WorkspaceState) throws {
        let encoder = JSONEncoder()
        func write(_ key: String, _ data: Data) throws {
            try execute("INSERT OR REPLACE INTO records VALUES (?,?)", key: key, data: data)
        }
        func update(_ prefix: String, _ rows: Records, _ previous: Records) throws {
            for key in previous.keys where rows[key] == nil {
                try execute("DELETE FROM records WHERE key=?", key: prefix + key.storage)
            }
            for (key, value) in rows where previous[key] != value {
                try write(prefix + key.storage, value.encoded())
            }
        }
        try transaction {
            try write("meta", encoder.encode(next.meta))
            if next.queue != old.queue { try write("outbox", encoder.encode(next.queue)) }
            if next.drafts != old.drafts { try write("drafts", encoder.encode(next.drafts)) }
            if next.remoteChanged { try update("remote/", next.remote, old.remote) }
            if next.stageChanged { try update("stage/", next.stage, old.stage) }
        }
    }
}

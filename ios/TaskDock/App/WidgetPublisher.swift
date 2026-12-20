import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

/// The host is the sole publisher. Keep the previous index readable until the
/// new named file is protected on disk, then replace it with one atomic write.
@MainActor
enum WidgetPublisher {
    static var isTesting: Bool {
        NSClassFromString("XCTestCase") != nil
            || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || ProcessInfo.processInfo.environment["XCTestBundlePath"] != nil
    }

    static func publish(_ value: WidgetSnapshot?, to root: URL? = WidgetSnapshot.directory) throws {
        guard let root else { return }
        let files = FileManager.default
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        let index = root.appendingPathComponent("index.json")
        let encoder = JSONEncoder()
        var keep = Set<String>()
        if let value {
            var privateOptions: Data.WritingOptions = .atomic
            var summaryOptions: Data.WritingOptions = .atomic
            #if os(iOS)
            privateOptions.insert(.completeFileProtection)
            summaryOptions.insert(.completeFileProtectionUntilFirstUserAuthentication)
            #endif
            if value.privacy.showsNames {
                try encoder.encode(value).write(to: root.appendingPathComponent(value.file), options: privateOptions)
                keep.insert(value.file)
            }
            try encoder.encode(value.summary).write(to: index, options: summaryOptions)
            keep.insert("index.json")
        } else if files.fileExists(atPath: index.path) {
            try files.removeItem(at: index)
        }
        for file in try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
            where file.pathExtension == "json" && !keep.contains(file.lastPathComponent) {
            try files.removeItem(at: file)
        }
        #if canImport(WidgetKit)
        if !isTesting {
            if value == nil { WidgetCenter.shared.reloadAllTimelines() }
            else {
                WidgetCenter.shared.reloadTimelines(ofKind: "TaskDockList")
                WidgetCenter.shared.reloadTimelines(ofKind: "TaskDockGlance")
            }
        }
        #endif
    }
}

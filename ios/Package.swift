// swift-tools-version: 6.0
import PackageDescription

// Exercise the same sources against system SQLite on Linux. The shipping app and
// its extension use the checked-in Xcode project and Apple's system frameworks.
let package = Package(
    name: "TaskDock",
    platforms: [.iOS(.v17), .macOS(.v14)],
    targets: [
        .systemLibrary(name: "CSQLite", path: "Support/CSQLite", pkgConfig: "sqlite3"),
        .target(
            name: "TaskDock",
            dependencies: ["CSQLite"],
            path: ".",
            exclude: ["TaskDockWidgets", "TaskDock/Features", "TaskDock/App/TaskDockApp.swift",
                      "TaskDock/App/RootView.swift", "TaskDockTests",
                      "TaskDockUITests", "TaskDock.xcodeproj", "Config", "Support",
                      "TaskDock/en.lproj", "TaskDock/zh-Hans.lproj",
                      "TaskDock/Hub/en.lproj", "TaskDock/Hub/zh-Hans.lproj",
                      "TaskDockShared/en.lproj", "TaskDockShared/zh-Hans.lproj",
                      "TaskDock/Workspace/en.lproj", "TaskDock/Workspace/zh-Hans.lproj"],
            sources: ["TaskDock/App", "TaskDock/Workspace", "TaskDock/Sync", "TaskDock/Hub",
                      "TaskDock/Presentation", "TaskDockShared"]
        ),
        .testTarget(name: "TaskDockTests", dependencies: ["TaskDock"], path: "TaskDockTests"),
    ]
)

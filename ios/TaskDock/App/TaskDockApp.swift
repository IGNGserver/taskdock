import BackgroundTasks
import SwiftUI

@main
struct TaskDockApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var model = AppModel.shared
    @State private var updater = Updater()
    nonisolated private static let refreshID = (Bundle.main.bundleIdentifier ?? "") + ".refresh"

    init() { registerCompletion() }

    var body: some Scene {
        WindowGroup(for: String.self) { $taskID in
            TaskDockRootView(initialTaskID: taskID)
                .environment(model)
                .environment(updater)
        }
        .commands { TaskDockCommands(model: model) }
        .onChange(of: phase, initial: true) { _, next in
            model.setForeground(next == .active)
            if next == .active {
                Task { await updater.check(manual: false) }
            }
            if next == .background && model.signedIn { Self.schedule() }
        }
        .backgroundTask(.appRefresh(Self.refreshID)) {
            await AppModel.shared.sync()
            if await AppModel.shared.signedIn { Self.schedule() }
        }
    }

    nonisolated private static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}

import BackgroundTasks
import SwiftUI

@main
struct TaskDockApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var model = AppModel.shared
    nonisolated private static let refreshID = (Bundle.main.bundleIdentifier ?? "") + ".refresh"

    init() { registerCompletion() }

    var body: some Scene {
        WindowGroup(for: String.self) { $taskID in
            TaskDockRootView(initialTaskID: taskID).environment(model)
        }
        .commands { TaskDockCommands(model: model) }
        .onChange(of: phase, initial: true) { _, next in
            model.setForeground(next == .active)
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

import SwiftUI
@preconcurrency import UserNotifications

/// One generic, device-only nudge in the workspace time zone. It exposes no task data.
@MainActor enum TaskReminders {
    private static let id = "daily-review"

    static func cancelAll() async {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }

    @discardableResult
    static func reconcile(model: AppModel) async -> Bool {
        guard model.signedIn, let time = model.workspace.preferences.reminderMinutes else {
            await cancelAll()
            return true
        }
        let workspace = model.workspace
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else {
            await cancelAll()
            return false
        }
        guard model.signedIn, model.workspace.workspaceID == workspace.workspaceID,
              model.workspace.preferences.reminderMinutes == time else { return false }
        let content = UNMutableNotificationContent()
        content.title = "TaskDock"
        content.body = String(localized: "Review your day")
        let date = DateComponents(timeZone: workspace.timezone, hour: time / 60, minute: time % 60)
        let trigger = UNCalendarNotificationTrigger(dateMatching: date, repeats: true)
        do {
            try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
            if !model.signedIn || model.workspace.preferences.reminderMinutes == nil {
                await cancelAll()
                return false
            }
            return true
        } catch { return false }
    }
}

struct ReminderSettings: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var unavailable = false
    @State private var requesting = false
    private var time: Int? { model.workspace.preferences.reminderMinutes }
    private var calendar: Calendar { CalendarDay(model.workspace.timezone).calendar }

    var body: some View {
        Toggle("Daily reminder", isOn: Binding(
            get: { time != nil },
            set: { enabled in update(enabled ? 540 : nil) }
        ))
        .disabled(requesting)
        if let time {
            DatePicker("Reminder time", selection: Binding(
                get: { calendar.date(bySettingHour: time / 60, minute: time % 60, second: 0, of: Date()) ?? Date() },
                set: {
                    let parts = calendar.dateComponents([.hour, .minute], from: $0)
                    if let hour = parts.hour, let minute = parts.minute { update(hour * 60 + minute) }
                }
            ), displayedComponents: .hourAndMinute)
            .environment(\.timeZone, model.workspace.timezone)
            Text(model.workspace.timezone.identifier)
        }
        if unavailable {
            Text("Daily reminders are unavailable. Check notification permissions in Settings.")
        }
    }

    private func update(_ minutes: Int?) {
        requesting = true
        let scope = model.workspace.workspaceID
        desk.run {
            defer { requesting = false }
            if minutes != nil {
                let center = UNUserNotificationCenter.current()
                let settings = await center.notificationSettings()
                let allowed: Bool
                if settings.authorizationStatus == .notDetermined {
                    allowed = try await center.requestAuthorization(options: [.alert])
                } else {
                    allowed = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
                }
                guard allowed else { unavailable = true; return }
            }
            guard model.workspace.workspaceID == scope else { return }
            var preferences = model.workspace.preferences
            preferences.reminderMinutes = minutes
            try await model.setPreferences(preferences)
            unavailable = !(await TaskReminders.reconcile(model: model))
        }
    }
}

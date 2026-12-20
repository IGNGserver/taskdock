import Foundation

/// Wire dates always use the Gregorian calendar in the owner's time zone.
/// Never add 86400 seconds to pass midnight (DST gaps and folds).
struct CalendarDay: Sendable {
    let calendar: Calendar

    init(_ timezone: TimeZone) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timezone
        self.calendar = calendar
    }

    func string(_ date: Date) -> String {
        let parts = calendar.dateComponents([.day, .month, .year], from: date)
        return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
    }

    func date(_ day: String) -> Date? {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard day.utf8.count == 10, parts.count == 3,
              let value = calendar.date(from: DateComponents(
                  year: parts[0], month: parts[1], day: parts[2], hour: 12
              )), string(value) == day else { return nil }
        return value
    }

    func nextMidnight(after time: Date) -> Date {
        calendar.dateInterval(of: .day, for: time)?.end ?? time
    }
}

enum TaskStatus: String, Codable, Hashable, CaseIterable, Sendable {
    case todo = "TODO", inProgress = "IN_PROGRESS", done = "DONE"

    var order: Int {
        switch self {
        case .inProgress: 0
        case .todo: 1
        case .done: 2
        }
    }
}

enum WidgetPrivacy: String, Codable, Hashable, CaseIterable, Sendable {
    case hidden, counts, named, interactive

    var showsNames: Bool { self == .named || self == .interactive }
}

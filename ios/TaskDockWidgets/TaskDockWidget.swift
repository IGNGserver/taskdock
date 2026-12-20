import AppIntents
import SwiftUI
import WidgetKit

private func label(_ key: String.LocalizationValue) -> String {
    String(localized: key, table: "Widgets")
}

struct ListSource: AppEntity {
    static let typeDisplayRepresentation = TypeDisplayRepresentation(
        name: LocalizedStringResource("List", table: "Widgets")
    )
    static let defaultQuery = ListSourceQuery()
    static let smart = ["today", "open", "inbox", "next"]
    let id: String

    var displayRepresentation: DisplayRepresentation {
        let title = Self.smart.contains(id) ? name(nil) : name(.read(named: true))
        return DisplayRepresentation(title: "\(title)")
    }

    func slice(_ snapshot: WidgetSnapshot) -> WidgetSnapshot.Slice? {
        snapshot.slices.first { item in
            if Self.smart.contains(id) { return item.id == id }
            return UUID(uuidString: item.id) != nil && id == "\(snapshot.scopeEpoch)/\(item.id)"
        }
    }

    func name(_ snapshot: WidgetSnapshot?) -> String {
        switch id {
        case "today": label("Today")
        case "inbox": label("Inbox")
        case "next": label("Next")
        case "open": label("Open")
        default: snapshot.flatMap(slice)?.name ?? label("Choose folder")
        }
    }

    func destination(_ snapshot: WidgetSnapshot?) -> URL {
        if let snapshot, let slice = slice(snapshot) {
            if !Self.smart.contains(id) { return route("folder/\(id)") }
            if id == "next", let row = slice.rows.first {
                return route("task/\(snapshot.scopeEpoch)/\(row.id)")
            }
        }
        return route(id == "inbox" || id == "open" ? id : "today")
    }
}

private func route(_ path: String) -> URL {
    // Paths contain only fixed destinations or previously validated UUIDs.
    URL(string: "taskdock://\(path)") ?? URL(string: "taskdock://today")!
}

struct ListSourceQuery: EntityQuery {
    func defaultResult() async -> ListSource? { ListSource(id: "today") }

    func suggestedEntities() async throws -> [ListSource] {
        var choices = ListSource.smart.map(ListSource.init)
        if let snapshot = WidgetSnapshot.read(named: true) {
            for folder in snapshot.slices where UUID(uuidString: folder.id) != nil && folder.name != nil {
                choices.append(ListSource(id: "\(snapshot.scopeEpoch)/\(folder.id)"))
            }
        }
        return choices
    }

    func entities(for identifiers: [String]) async throws -> [ListSource] {
        // Keep an old selection identifiable. Never substitute a new account's folder.
        identifiers.map(ListSource.init)
    }
}

struct SelectList: WidgetConfigurationIntent {
    static var title: LocalizedStringResource { .init("TaskDock List", table: "Widgets") }
    @Parameter(title: LocalizedStringResource("List", table: "Widgets"))
    var source: ListSource?
}

private struct Entry: TimelineEntry {
    let date: Date
    let source: ListSource
    let snapshot: WidgetSnapshot?
    var expiredAt: Date?

    var slice: WidgetSnapshot.Slice? { snapshot.flatMap(source.slice) }
    var destination: URL { source.destination(snapshot) }

    static func sample(named: Bool) -> Self {
        let now = Date()
        let rows = [label("Prepare the agenda"), label("Review the outline")].map {
            WidgetSnapshot.Row(id: UUID().uuidString, title: $0, status: .todo, pending: false,
                               review: false, version: 1, revision: 1, nonce: nil)
        }
        let snapshot = WidgetSnapshot(
            schemaVersion: 1, scopeEpoch: UUID().uuidString, generation: 1,
            generatedAt: now, lastConfirmedAt: now, validUntil: now.addingTimeInterval(3600),
            timezone: TimeZone.current.identifier, localDate: CalendarDay(.current).string(now),
            privacy: named ? .named : .counts, slices: [
                .init(id: "today", openCount: 2, total: 3, pending: false,
                      review: false, rows: named ? rows : [])
            ]
        )
        return Entry(date: now, source: ListSource(id: "today"), snapshot: snapshot)
    }
}

private struct Provider: AppIntentTimelineProvider {
    let named: Bool

    func placeholder(in context: Context) -> Entry { .sample(named: named) }

    func snapshot(for configuration: SelectList, in context: Context) async -> Entry {
        context.isPreview ? .sample(named: named) : current(configuration)
    }

    private func current(_ configuration: SelectList) -> Entry {
        let now = Date()
        return Entry(date: now, source: configuration.source ?? ListSource(id: "today"),
                     snapshot: .read(named: named, at: now))
    }

    func timeline(for configuration: SelectList, in context: Context) async -> Timeline<Entry> {
        let entry = current(configuration)
        guard let snapshot = entry.snapshot else {
            return Timeline(entries: [entry], policy: .after(entry.date.addingTimeInterval(1800)))
        }
        // The terminal entry drops all rows even if the system defers the next reload.
        let expiry = Entry(date: snapshot.validUntil, source: entry.source, snapshot: nil,
                           expiredAt: snapshot.lastConfirmedAt)
        return Timeline(entries: [entry, expiry], policy: .after(snapshot.validUntil))
    }
}

private struct Cue: View {
    let entry: Entry

    var body: some View {
        if entry.slice?.review == true { Text(label("Open to review")) }
        else if entry.slice?.pending == true { Text(label("Queued")) }
        else if let time = entry.expiredAt ?? entry.snapshot?.lastConfirmedAt {
            Text(label("Checked \(time.formatted(date: .omitted, time: .shortened))"))
        }
    }
}

private struct Summary: View {
    let entry: Entry
    @Environment(\.widgetFamily) private var family

    private var title: String {
        guard entry.snapshot != nil else { return label("Open TaskDock") }
        // Summary families can appear on the Lock Screen. Never render a folder name.
        if ListSource.smart.contains(entry.source.id) { return entry.source.name(nil) }
        return entry.slice != nil ? label("List") : label("Choose folder")
    }

    private var count: String {
        if let count = entry.slice?.openCount { return label("\(count) open") }
        return entry.slice == nil ? "" : label("Some tasks available")
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryInline:
                Text(count.isEmpty ? title : "\(title) · \(count)")
            case .accessoryCircular:
                VStack(spacing: 0) {
                    Image(systemName: "checklist").widgetAccentable()
                    if let value = entry.slice?.openCount { Text(value, format: .number).font(.headline) }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(title) \(count)")
            default:
                VStack(alignment: .leading, spacing: 2) {
                    if family == .systemSmall {
                        Text(entry.date, style: .date).font(.caption).foregroundStyle(.secondary)
                        Spacer()
                    }
                    Label(title, systemImage: "checklist").font(.headline).widgetAccentable()
                    if !count.isEmpty {
                        Text(count).font(family == .systemSmall ? .title2.bold() : .body)
                    }
                    Cue(entry: entry).font(.caption).foregroundStyle(.secondary)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .privacySensitive()
        .widgetURL(entry.destination)
        .containerBackground(.background, for: .widget)
    }
}

private struct TaskRow: View {
    let row: WidgetSnapshot.Row
    let snapshot: WidgetSnapshot
    private var done: Bool { row.status == .done }

    var body: some View {
        HStack {
            #if TASKDOCK_SDK_27
            if #available(iOS 27, *), let intent = CompleteTaskIntent(row, in: snapshot) {
                Toggle(isOn: done, intent: intent) {
                    Label(label(done ? "Reopen" : "Complete"), systemImage: done ? "checkmark.circle.fill" : "circle")
                }
                .toggleStyle(.button)
                .labelStyle(.iconOnly)
                .accessibilityLabel("\(label(done ? "Reopen" : "Complete")) \(row.title)")
            } else {
                indicator
            }
            #else
            indicator
            #endif
            Link(destination: route("task/\(snapshot.scopeEpoch)/\(row.id)")) {
                Text(verbatim: row.title)
                    .strikethrough(done)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if row.review || row.pending {
                Image(systemName: row.review ? "exclamationmark.triangle" : "clock")
                    .accessibilityLabel(label(row.review ? "Open to review" : "Queued"))
            }
        }
        .font(.subheadline)
        .lineLimit(1)
    }

    private var indicator: some View {
        Image(systemName: done ? "checkmark.circle.fill" : row.status == .inProgress ? "circle.lefthalf.filled" : "circle")
            .accessibilityLabel(label(done ? "Done" : row.status == .inProgress ? "In progress" : "Open"))
    }
}

private struct ListColumn: View {
    let entry: Entry
    let capacity: Int
    let offersCapture: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let snapshot = entry.snapshot, let slice = entry.slice {
                HStack {
                    Link(destination: entry.destination) {
                        Text(entry.source.name(snapshot)).font(.headline).widgetAccentable()
                    }
                    if let count = slice.openCount { Text(label("\(count) open")).font(.caption) }
                    Spacer(minLength: 0)
                    if offersCapture {
                        Link(destination: route("capture")) {
                            Label(label("Add"), systemImage: "plus.circle").labelStyle(.iconOnly)
                        }
                    }
                }
                if slice.openCount == nil { Text(label("Some tasks available")).font(.caption) }
                ForEach(slice.rows.prefix(capacity)) { row in
                    TaskRow(row: row, snapshot: snapshot)
                }
                Spacer(minLength: 0)
                HStack {
                    Cue(entry: entry)
                    Spacer()
                    if capacity > 2 { Link(label("View all"), destination: entry.destination) }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            } else {
                Label(entry.snapshot == nil ? label("Open TaskDock") : label("Choose folder"),
                      systemImage: "checklist")
                Cue(entry: entry).font(.caption)
            }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ListView: View {
    let entry: Entry
    @Environment(\.widgetFamily) private var family
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let largeText = size >= .xxLarge
        let capacity = family == .systemMedium ? (largeText ? 1 : 2) : (largeText ? 3 : 5)
        HStack(spacing: 20) {
            ListColumn(entry: entry, capacity: capacity, offersCapture: !largeText)
            if family == .systemExtraLarge, !largeText, let snapshot = entry.snapshot,
               entry.slice != nil {
                let other = ListSource(id: entry.source.id == "inbox" ? "today" : "inbox")
                if other.slice(snapshot) != nil {
                    ListColumn(entry: Entry(date: entry.date, source: other, snapshot: snapshot),
                               capacity: capacity, offersCapture: false)
                }
            }
        }
        .privacySensitive()
        .widgetURL(entry.destination)
        .containerBackground(.background, for: .widget)
    }
}

private struct TaskListWidget: Widget {
    var families: [WidgetFamily] {
        var result: [WidgetFamily] = [.systemMedium, .systemLarge, .systemExtraLarge]
        #if TASKDOCK_SDK_27
        if #available(iOS 27, *) { result.append(.systemExtraLargePortrait) }
        #endif
        return result
    }

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "TaskDockList", intent: SelectList.self, provider: Provider(named: true)) {
            ListView(entry: $0)
        }
        .configurationDisplayName(Text(label("TaskDock List")))
        .description(Text(label("Show a task list and open individual tasks.")))
        .supportedFamilies(families)
    }
}

private struct GlanceWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "TaskDockGlance", intent: SelectList.self, provider: Provider(named: false)) {
            Summary(entry: $0)
        }
        .configurationDisplayName(Text(label("TaskDock Glance")))
        .description(Text(label("Show counts without task names.")))
        .supportedFamilies([.systemSmall, .accessoryInline, .accessoryCircular, .accessoryRectangular])
    }
}

@main
struct TaskDockWidgetBundle: WidgetBundle {
    var body: some Widget {
        TaskListWidget()
        GlanceWidget()
    }
}

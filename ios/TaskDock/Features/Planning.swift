import SwiftUI

struct Plan: View {
    @Environment(Workbench.self) private var desk
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        @Bindable var desk = desk
        let workspace = model.workspace
        Picker("Plan", selection: $desk.route.showingEvents) {
            Text("Calendar").tag(false)
            Text("Events").tag(true)
        }
        .designChoicePicker(accessibilitySize: size.isAccessibilitySize)
        if desk.route.showingEvents {
            Events()
        } else {
            let day = Binding(get: { desk.route.day ?? workspace.today }, set: { desk.route.day = $0 })
            DayPicker(day: day, expanded: width == .regular && !size.isAccessibilitySize)
            Button("Today") { desk.route.day = nil }
            Agenda(target: .day(day.wrappedValue))
        }
    }
}

struct Agenda: View {
    let target: Schedule
    var today = false
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @State private var ordering = false
    private var ws: WorkspaceView { model.workspace }

    private var covered: Bool {
        if case .day(let date) = target { return ws.dayCovered(date) }
        return ws.complete
    }

    var body: some View {
        let placements = ws.activePlacements(for: target)
        let tasks = placements.compactMap { $0.taskID.flatMap(ws.task) }
        let canOrder = ws.canReorder(placements) && placements.count == tasks.count
        let exact = covered && placements.count == tasks.count
        DropArea(target: .schedule(target)) {
            if case .day(let day) = target, let date = ws.date(day) {
                Text(date, style: .date)
                    .font(.headline)
                    .environment(\.timeZone, ws.timezone)
            }
            Button("Choose existing", systemImage: "plus.circle") { desk.panel = .addExisting(target) }
        }
        if !exact {
            Section {
                if today && !model.offline { Text("Loading today") }
                else { Text("Some tasks are available offline.") }
                Button("Retry") { Task { await model.sync() } }
            }
        } else if tasks.isEmpty {
            ContentUnavailableView {
                Label("Nothing planned", systemImage: "calendar")
            } actions: {
                Button("Add Task") { desk.capture(ws) }
            }
        } else if tasks.allSatisfy({ $0.status == .done }) {
            Label("All \(tasks.count) done", systemImage: "checkmark.circle")
        }
        if canOrder && !today {
            Toggle("Edit schedule order", isOn: $ordering)
        }
        if canOrder && ordering {
            ForEach(placements) { placement in
                if let task = placement.taskID.flatMap(ws.task) {
                    TaskRow(item: task, relation: placement, siblings: placements)
                }
            }
            .onMove { desk.reorder(placements, $0, $1, model) }
        } else {
            TaskSections(tasks: tasks, placements: placements, collapsible: true, covered: exact)
        }
        if case .day(let day) = target, tasks.contains(where: { $0.status != .done }) {
            Button("Copy remaining tasks to tomorrow") { desk.panel = .rollover(day) }
                .disabled(!model.reconciled || !exact)
        }
    }
}

private struct Events: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        let events = model.workspace.events
        Button("New event", systemImage: "plus") { desk.panel = .name(.event) }
        ForEach(events) { event in
            DropArea(target: .schedule(.point(event.id))) {
                HStack {
                    Button {
                        desk.push(.event(event.id))
                    } label: {
                        VStack(alignment: .leading) {
                            Text(event.title)
                            if event.reachedAt == nil { Label("Waiting", systemImage: "flag") }
                            else { Label("Reached", systemImage: "flag.fill") }
                        }
                        .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Menu("Event actions", systemImage: "ellipsis.circle") {
                        Button(event.reachedAt == nil ? "Mark reached" : "Mark waiting") {
                            desk.edit(.reach(event, event.reachedAt == nil), model)
                        }
                        Button("Rename") { desk.panel = .name(.rename(event)) }
                        PositionActions(item: event, siblings: events)
                        Button("Remove event", role: .destructive) { desk.panel = .remove(event) }
                            .disabled(!model.workspace.complete)
                    }
                    .labelStyle(.iconOnly)
                }
            }
        }
        .onMove { desk.reorder(events, $0, $1, model) }
        .moveDisabled(!model.workspace.canReorder(events))
    }
}

struct WorkflowList: View {
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        Button("New workflow", systemImage: "plus") { desk.panel = .name(.workflow) }
        ForEach(model.workspace.workflows) { workflow in
            Button { desk.push(.workflow(workflow.id)) } label: {
                Label(workflow.title, systemImage: "rectangle.3.group")
            }
        }
    }
}

struct WorkflowBoard: View {
    let id: String
    let proxy: ScrollViewProxy
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var size
    @State private var board = false

    var body: some View {
        let workspace = model.workspace
        let stages = workspace.stages.filter { $0.workflowID == id }
        let wide = width == .regular && !size.isAccessibilitySize
        if let workflow = workspace.workflows.first(where: { $0.id == id }) {
            Menu("Workflow actions", systemImage: "ellipsis.circle") {
                Button("New stage") { desk.panel = .name(.stage(id)) }
                Button("Rename") { desk.panel = .name(.rename(workflow)) }
                if wide { Toggle("Board", isOn: $board) }
                Button("Remove workflow", role: .destructive) { desk.panel = .remove(workflow) }
                    .disabled(!workspace.complete || stages.contains { $0.hiddenTaskCount > 0 })
            }
            if wide && board {
                ScrollView(.horizontal) {
                    LazyHStack(alignment: .top) {
                        ForEach(stages) { stage in
                            VStack(alignment: .leading, spacing: 12) {
                                StageRows(stage: stage, stages: stages)
                            }
                            .frame(idealWidth: 320, maxWidth: 380)
                        }
                    }
                }
            } else {
                Menu("Jump to stage", systemImage: "list.bullet") {
                    ForEach(stages) { stage in
                        Button(stage.title) { proxy.scrollTo(stage.id, anchor: .top) }
                    }
                }
                ForEach(stages) { stage in
                    Section { StageRows(stage: stage, stages: stages) }.id(stage.id)
                }
            }
        }
    }
}

private struct StageRows: View {
    let stage: WorkItem
    let stages: [WorkItem]
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk

    var body: some View {
        let ws = model.workspace
        let members = ws.memberships.filter { $0.stageID == stage.id }
        let complete = ws.complete && stage.hiddenTaskCount == 0 &&
            members.allSatisfy { $0.taskID.flatMap(ws.task) != nil }
        DropArea(target: .stage(stage)) {
            HStack {
                Text(stage.title).font(.headline)
                if complete { Text(members.count, format: .number) }
                Spacer()
                Menu("Stage actions", systemImage: "ellipsis.circle") {
                    Button("Choose existing") { desk.panel = .stage(stage) }
                    Button("Rename") { desk.panel = .name(.rename(stage)) }
                    PositionActions(item: stage, siblings: stages)
                    Button("Remove stage", role: .destructive) { desk.panel = .remove(stage) }
                        .disabled(!complete || stages.count <= 1)
                }
                .labelStyle(.iconOnly)
            }
        }
        if !complete {
            Text("\(stage.hiddenTaskCount) hidden")
            Button("Reload") { Task { await model.sync() } }
        }
        ForEach(members) { member in
            if let task = member.taskID.flatMap(ws.task) {
                TaskRow(item: task, relation: member, siblings: complete ? members : [])
            }
        }
        .onMove { desk.reorder(members, $0, $1, model) }
        .moveDisabled(!complete || !ws.canReorder(members))
    }
}

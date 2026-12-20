import SwiftUI

struct SyncView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            Section {
                if model.offline { Label("Offline", systemImage: "wifi.slash") }
                if let checked = model.workspace.lastChecked {
                    Text(checked, format: .dateTime.year().month().day().hour().minute())
                }
                if let problem = model.problem { Text(problem) }
                if let identity = model.identity {
                    LabeledContent("Hub", value: identity.origin)
                    LabeledContent("Hub ID", value: identity.hubID)
                }
                if model.syncing { ProgressView() }
                Button("Retry now", systemImage: "arrow.triangle.2.circlepath") {
                    Task { await model.sync() }
                }
                .disabled(model.syncing)
                RecoveryExport()
            }
            let queue = model.workspace.queue
            group("Needs Review", queue.filter { $0.reason != nil && !$0.blocked })
            group("Waiting for earlier changes", queue.filter { $0.blocked })
            group("Queued", queue.filter { $0.reason == nil && !$0.blocked })
        }
        .navigationTitle("Sync")
    }

    @ViewBuilder private func group(_ title: LocalizedStringKey, _ items: [PendingEdit]) -> some View {
        if !items.isEmpty {
            Section(title) {
                ForEach(items) { item in
                    NavigationLink {
                        ReviewEdit(item: item)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(item.title.isEmpty ? item.command : item.title)
                            if item.widget { Label("Widget", systemImage: "square.grid.2x2") }
                            Text(item.occurredAt, format: .dateTime.month().day().hour().minute())
                                .foregroundStyle(.secondary)
                            if let reason = item.reason { Text(reason) }
                        }
                    }
                }
            }
        }
    }
}

private struct ReviewEdit: View {
    let item: PendingEdit
    @Environment(AppModel.self) private var model
    @Environment(Workbench.self) private var desk
    @Environment(\.dismiss) private var dismiss
    @State private var accepting = false
    @State private var busy = false
    private var current: Bool { model.workspace.queue.contains(item) }
    private var fields: [String] {
        Set(item.base.keys).union(item.mine.keys).union(item.hub.keys).sorted()
    }

    var body: some View {
        Form {
            Section {
                Text(item.title)
                Text(item.command)
                if let reason = item.reason { Text(reason) }
                Text("\(item.dependentCount) dependent changes")
            }
            ForEach(fields, id: \.self) { field in
                Comparison(field: field, item: item) { resolve(.merge(field: field, value: $0)) }
            }
            if !current { Text("The queue changed. Return to Sync and review again.") }
            else if item.reason != nil && !item.blocked {
                Section {
                    if item.canRetry { Button("Keep Mine") { resolve(.keepMine) } }
                    Button("Use Hub", role: .destructive) { accepting = true }
                }
            }
        }
        .disabled(!current || busy)
        .navigationTitle("Review change")
        .confirmationDialog("Discard local edits?", isPresented: $accepting) {
            Button("Use Hub", role: .destructive) { resolve(.useHub) }
        } message: {
            Text("This discards this edit and \(item.dependentCount) dependent changes.")
        }
    }

    private func resolve(_ resolution: Resolution) {
        guard !busy, current else { return }
        busy = true
        desk.run {
            defer { busy = false }
            try await model.resolve(item, resolution)
            dismiss()
        }
    }
}

private struct Comparison: View {
    let field: String
    let item: PendingEdit
    let merge: (String) -> Void
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var size
    @State private var expanded = false
    @State private var merging = false
    @State private var value = ""

    var body: some View {
        let wide = width == .regular && !size.isAccessibilitySize
        let layout = wide ? AnyLayout(HStackLayout(alignment: .top)) : AnyLayout(VStackLayout(alignment: .leading))
        let mine = item.mine[field]
        let hub = item.hub[field]
        Section {
            layout {
                comparison("Original", item.base[field])
                comparison("This device", mine)
                comparison("Hub", hub)
            }
            if field.hasSuffix("Markdown"), let mine, let hub {
                let diff = LineChange(from: hub, to: mine)
                Text("\(diff.added) lines added, \(diff.removed) removed")
            }
            Toggle("Show full text", isOn: $expanded)
            if item.canMerge, !item.blocked, let mine, ["title", "name", "noteMarkdown", "contentMarkdown"].contains(field) {
                if merging {
                    TextEditor(text: $value).frame(minHeight: 140)
                    Button("Save merge") { merge(value) }
                } else {
                    Button("Merge") { value = mine; merging = true }
                }
            }
        } header: { Text(field) }
    }

    private func comparison(_ label: LocalizedStringKey, _ text: String?) -> some View {
        VStack(alignment: .leading) {
            Text(label).font(.headline)
            Text(text ?? "—").lineLimit(expanded ? nil : 4).textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

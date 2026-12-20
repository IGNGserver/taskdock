#if canImport(WidgetKit) && os(iOS)
import AppIntents
import Foundation

#if TASKDOCK_HOST
@MainActor
func registerCompletion() {
    #if TASKDOCK_SDK_27
    if #available(iOS 27, *) {
        let writer = CompletionWriter { action in
            try await AppModel.shared.complete(action)
        }
        AppDependencyManager.shared.add(dependency: writer)
    }
    #endif
}
#endif

#if TASKDOCK_SDK_27
private struct CompletionWriter: Sendable {
    let commit: @MainActor @Sendable (WidgetAction) async throws -> Void
}

/// An opaque, absolute change. Only the app can resolve the handle and commit it.
@available(iOS 27, *)
struct CompleteTaskIntent: AppIntent {
    static var title: LocalizedStringResource { .init("Change task status", table: "Widgets") }
    static var allowedExecutionTargets: IntentExecutionTargets { .main }
    static var supportedModes: IntentModes { .background }
    static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }
    static var isDiscoverable: Bool { false }

    @AppDependency private var writer: CompletionWriter
    @Parameter(title: LocalizedStringResource("Request", table: "Widgets"))
    var request: String

    init() {}

    init?(_ row: WidgetSnapshot.Row, in snapshot: WidgetSnapshot) {
        guard snapshot.privacy == .interactive, !row.pending, !row.review,
              let nonce = row.nonce else { return nil }
        let action = WidgetAction(
            epoch: snapshot.scopeEpoch, handle: row.id, nonce: nonce,
            generation: snapshot.generation, version: row.version, revision: row.revision,
            expected: row.status, done: row.status != .done
        )
        guard let data = try? JSONEncoder().encode(action) else { return nil }
        request = data.base64EncodedString()
    }

    func perform() async throws -> some IntentResult {
        guard request.utf8.count <= 2048, let data = Data(base64Encoded: request) else {
            throw CocoaError(.coderInvalidValue)
        }
        let action = try JSONDecoder().decode(WidgetAction.self, from: data)
        try await writer.commit(action)
        return .result()
    }
}
#endif
#endif

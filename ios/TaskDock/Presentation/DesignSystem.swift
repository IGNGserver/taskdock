import SwiftUI
import UIKit

enum DesignAccent: String, CaseIterable, Identifiable, Sendable {
    case system, blue, green, purple, teal, orange, rose

    var id: Self { self }

    var color: Color? {
        switch self {
        case .system: nil
        case .blue: .blue
        case .green: .green
        case .purple: .purple
        case .teal: .teal
        case .orange: .orange
        case .rose: .pink
        }
    }

    var title: LocalizedStringKey {
        switch self {
        case .system: "System"
        case .blue: "Blue"
        case .green: "Green"
        case .purple: "Purple"
        case .teal: "Teal"
        case .orange: "Orange"
        case .rose: "Rose"
        }
    }
}

enum DesignMotion: String, CaseIterable, Identifiable, Sendable {
    case system, reduced, full

    var id: Self { self }

    var title: LocalizedStringKey {
        switch self {
        case .system: "System"
        case .reduced: "Reduced"
        case .full: "Full"
        }
    }
}

enum DesignHaptics: String, CaseIterable, Identifiable, Sendable {
    case off, standard, enhanced

    var id: Self { self }

    var title: LocalizedStringKey {
        switch self {
        case .off: "Off"
        case .standard: "Standard"
        case .enhanced: "Enhanced"
        }
    }
}

enum DesignMetrics {
    static let formMaxWidth: CGFloat = 680
    static let readingMaxWidth: CGFloat = 720
    static let wideMaxWidth: CGFloat = 1024
    static let cardRadius: CGFloat = 22
    static let bubbleRadius: CGFloat = 18
    static let insetRadius: CGFloat = 12
}

enum DesignFeedback: Equatable, Sendable {
    case lightImpact
    case success
    case warning
    case error
}

enum DesignBannerTone: Sendable {
    case error
    case warning
    case success

    var color: Color {
        switch self {
        case .error: .red
        case .warning: .orange
        case .success: .green
        }
    }

    var symbol: String {
        switch self {
        case .error: "exclamationmark.triangle.fill"
        case .warning: "exclamationmark.circle.fill"
        case .success: "checkmark.circle.fill"
        }
    }
}

struct DesignGlassGroup<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26, *) {
            GlassEffectContainer {
                content()
            }
        } else {
            content()
        }
        #else
        content()
        #endif
    }
}

struct ConnectBrandHeader: View {
    let title: LocalizedStringKey
    let subtitle: LocalizedStringKey
    let symbol: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.largeTitle.weight(.semibold))
                .foregroundStyle(.tint)
                .frame(width: 64, height: 64)
                .background(
                    Color.accentColor.opacity(0.12),
                    in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                )
                .accessibilityHidden(true)
            Text(title)
                .font(.title2.bold())
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text(subtitle)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }
}

struct SecretField: View {
    let title: LocalizedStringKey
    @Binding var text: String
    var submitLabel: SubmitLabel = .go
    var accessibilityIdentifier: String? = nil
    var onSubmit: () -> Void = {}
    @State private var revealed = false

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if revealed {
                    TextField(title, text: $text)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } else {
                    SecureField(title, text: $text)
                }
            }
            .textContentType(.password)
            .submitLabel(submitLabel)
            .onSubmit(onSubmit)
            .modifier(OptionalAccessibilityIdentifier(id: accessibilityIdentifier))

            Button {
                revealed.toggle()
            } label: {
                Image(systemName: revealed ? "eye.slash" : "eye")
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(revealed ? Text("Hide password") : Text("Show password"))
        }
    }
}

private struct OptionalAccessibilityIdentifier: ViewModifier {
    let id: String?

    func body(content: Content) -> some View {
        if let id {
            content.accessibilityIdentifier(id)
        } else {
            content
        }
    }
}

struct DesignStatusBanner: View {
    let message: String
    var tone: DesignBannerTone = .error

    var body: some View {
        Label {
            Text(verbatim: message)
                .font(.callout)
                .foregroundStyle(.primary)
        } icon: {
            Image(systemName: tone.symbol)
                .foregroundStyle(tone.color)
        }
        .accessibilityElement(children: .combine)
    }
}

struct DesignExperienceControls: View {
    var accentSelection: Binding<String>? = nil
    @AppStorage("design.accent") private var storedAccent = DesignAccent.system.rawValue
    @AppStorage("design.motion") private var motion = DesignMotion.system.rawValue
    @AppStorage("design.haptics") private var haptics = DesignHaptics.standard.rawValue

    private var activeAccent: Binding<String> {
        accentSelection ?? $storedAccent
    }

    var body: some View {
        Picker("Accent", selection: activeAccent) {
            ForEach(DesignAccent.allCases) { accent in
                Text(accent.title).tag(accent.rawValue)
            }
        }
        Picker("Motion", selection: $motion) {
            ForEach(DesignMotion.allCases) { mode in
                Text(mode.title).tag(mode.rawValue)
            }
        }
        Picker("Haptics", selection: $haptics) {
            ForEach(DesignHaptics.allCases) { mode in
                Text(mode.title).tag(mode.rawValue)
            }
        }
    }
}

private struct DesignEnvironmentModifier: ViewModifier {
    let defaultAccent: DesignAccent
    let overrideAccentRaw: String?
    @AppStorage("design.accent") private var storedAccent = DesignAccent.system.rawValue
    @AppStorage("design.motion") private var motionRaw = DesignMotion.system.rawValue
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    private var resolvedTint: Color? {
        let raw = overrideAccentRaw ?? storedAccent
        let accent = DesignAccent(rawValue: raw) ?? .system
        if accent == .system {
            return defaultAccent.color
        }
        return accent.color
    }

    private var disableMotion: Bool {
        let mode = DesignMotion(rawValue: motionRaw) ?? .system
        switch mode {
        case .reduced: return true
        case .full: return false
        case .system: return systemReduceMotion
        }
    }

    func body(content: Content) -> some View {
        content
            .tint(resolvedTint)
            .transaction { transaction in
                if disableMotion {
                    transaction.disablesAnimations = true
                }
            }
    }
}

private struct DesignHapticModifier<T: Equatable>: ViewModifier {
    let kind: DesignFeedback
    let trigger: T
    @AppStorage("design.haptics") private var hapticsRaw = DesignHaptics.standard.rawValue

    private var mode: DesignHaptics {
        DesignHaptics(rawValue: hapticsRaw) ?? .standard
    }

    private var feedback: SensoryFeedback {
        switch (kind, mode) {
        case (.lightImpact, .enhanced): .impact(weight: .medium)
        case (.lightImpact, _): .impact(weight: .light)
        case (.success, _): .success
        case (.warning, _): .warning
        case (.error, _): .error
        }
    }

    func body(content: Content) -> some View {
        content.sensoryFeedback(trigger: trigger) { _, _ in
            mode == .off ? nil : feedback
        }
    }
}

extension View {
    func designEnvironment(defaultAccent: DesignAccent = .system, overrideAccentRaw: String? = nil) -> some View {
        modifier(DesignEnvironmentModifier(defaultAccent: defaultAccent, overrideAccentRaw: overrideAccentRaw))
    }

    func designHaptic<T: Equatable>(_ kind: DesignFeedback, trigger: T) -> some View {
        modifier(DesignHapticModifier(kind: kind, trigger: trigger))
    }

    @ViewBuilder
    func designPrimaryAction() -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26, *) {
            self.buttonStyle(.glassProminent)
        } else {
            self.buttonStyle(.borderedProminent)
        }
        #else
        self.buttonStyle(.borderedProminent)
        #endif
    }

    @ViewBuilder
    func designSecondaryAction() -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26, *) {
            self.buttonStyle(.glass)
        } else {
            self.buttonStyle(.bordered)
        }
        #else
        self.buttonStyle(.bordered)
        #endif
    }

    @ViewBuilder
    func designTextFieldStyle() -> some View {
        #if compiler(>=6.4)
        if #available(iOS 27, *) {
            self.textFieldStyle(.bordered)
        } else {
            self.textFieldStyle(.roundedBorder)
        }
        #else
        self.textFieldStyle(.roundedBorder)
        #endif
    }

    @ViewBuilder
    func designChoicePicker(accessibilitySize: Bool) -> some View {
        if accessibilitySize {
            self.pickerStyle(.menu)
        } else {
            #if compiler(>=6.4)
            if #available(iOS 27, *) {
                self.pickerStyle(.tabs)
            } else {
                self.pickerStyle(.segmented)
            }
            #else
            self.pickerStyle(.segmented)
            #endif
        }
    }

    func designFormContainer() -> some View {
        self
            .frame(maxWidth: DesignMetrics.formMaxWidth)
            .frame(maxWidth: .infinity)
            .background(Color(uiColor: .systemGroupedBackground))
    }
}

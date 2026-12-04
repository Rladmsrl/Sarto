import AppKit
import PrismDesign
import SartoProtocol
import SwiftUI

/// Whether the idle game stays locked when no game server is configured on this Mac.
/// When a local/configured game service is available (`status.available == true`), the real switch,
/// consent sheet and character registration flow are enabled.
enum GameFeature {
    static let locked = false
}

/// Standalone Idle Game / Expedition settings tab: opt-in toggle, character registration &
/// pixel avatar profile card, display surface toggles (Running Rail / Dynamic Island), and upload log.
struct GameSettingsSection: View {
    var state: SartoState
    var store: GameStore
    var highlightedID: String? = nil

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum SettingsSheet: Identifiable {
        case consent
        case uploads(String)

        var id: String {
            switch self {
            case .consent: "consent"
            case .uploads(let path): "uploads:\(path)"
            }
        }
    }

    @State private var activeSheet: SettingsSheet? = nil
    @State private var showsLockedNotice = false
    @State private var isPillHovered = false
    @State private var failed = false

    private var effectivelyLocked: Bool {
        GameFeature.locked && store.status?.available != true
    }

    /// Never trap an already-opted-in user behind the "In Design" pill if local server config disappears.
    private var showLockedPill: Bool {
        effectivelyLocked && store.status?.optedIn != true
    }

    var body: some View {
        let motion = PrismSpringSpec.snappy.animation(tier: state.motionTier, reduceMotion: reduceMotion)
        VStack(alignment: .leading, spacing: 18) {
            // 1. Commander Profile & Registration Flow
            if store.isOn {
                profileSection
            }

            // 2. Opt-in Enable Switch
            SettingsGroupSection(l10n.tr("game.settings.section")) {
                SettingsRowView(
                    id: "game.enabled",
                    highlightedID: highlightedID,
                    title: l10n.tr("game.settings.toggle"),
                    subtitle: subtitle
                ) {
                    if showLockedPill {
                        Button {
                            showsLockedNotice = true
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "sparkles")
                                    .font(.system(size: 10.5, weight: .semibold))
                                Text(l10n.tr("game.settings.inDesignPill"))
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            .foregroundStyle(tokens.prismIris)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule().fill(
                                    tokens.prismIris.opacity(
                                        isPillHovered
                                            ? (tokens.palette.isDark ? 0.26 : 0.18)
                                            : (tokens.palette.isDark ? 0.16 : 0.10)
                                    )
                                )
                            )
                            .overlay(
                                Capsule().strokeBorder(
                                    tokens.prismIris.opacity(isPillHovered ? 0.50 : 0.30),
                                    lineWidth: 1
                                )
                            )
                        }
                        .buttonStyle(.plain)
                        .onHover { hovered in
                            withAnimation(PrismSpringSpec.micro.animation(tier: state.motionTier, reduceMotion: reduceMotion)) {
                                isPillHovered = hovered
                            }
                        }
                        .accessibilityLabel(l10n.tr("game.settings.inDesignPill"))
                    } else {
                        HStack(spacing: 6) {
                            if store.switching {
                                ProgressView()
                                    .controlSize(.mini)
                            }
                            Toggle("", isOn: toggle)
                                .toggleStyle(.switch)
                                .controlSize(.small)
                                .labelsHidden()
                                .disabled(!canSwitch)
                                .accessibilityLabel(l10n.tr("game.settings.toggle"))
                        }
                    }
                }
            }

            // 3. Display Surfaces (only relevant while turned on)
            if store.isOn {
                SettingsGroupSection(l10n.tr("game.settings.sectionDisplay")) {
                    SettingsRowView(
                        id: "game.showInRail",
                        highlightedID: highlightedID,
                        title: l10n.tr("game.settings.showInRail"),
                        subtitle: l10n.tr("game.settings.showInRailSub")
                    ) {
                        Toggle("", isOn: Binding(
                            get: { store.showInRail },
                            set: { store.showInRail = $0 }
                        ))
                        .toggleStyle(.switch)
                        .controlSize(.small)
                        .labelsHidden()
                    }
                    SettingsRowDivider()
                    SettingsRowView(
                        id: "game.showInIsland",
                        highlightedID: highlightedID,
                        title: l10n.tr("game.settings.showInIsland"),
                        subtitle: l10n.tr("game.settings.showInIslandSub")
                    ) {
                        Toggle("", isOn: Binding(
                            get: { store.showInIsland },
                            set: { store.showInIsland = $0 }
                        ))
                        .toggleStyle(.switch)
                        .controlSize(.small)
                        .labelsHidden()
                    }
                    if store.showInIsland {
                        SettingsRowDivider()
                        SettingsRowView(
                            id: "game.showArcadeWhenIdle",
                            highlightedID: highlightedID,
                            title: l10n.tr("game.settings.showArcadeWhenIdle"),
                            subtitle: l10n.tr("game.settings.showArcadeWhenIdleSub")
                        ) {
                            Toggle("", isOn: Binding(
                                get: { store.showArcadeWhenIdle },
                                set: { store.showArcadeWhenIdle = $0 }
                            ))
                            .toggleStyle(.switch)
                            .controlSize(.small)
                            .labelsHidden()
                        }
                    }
                }

                // 3b. Unified Sound Effects Toggle (covers Todo drops, cleared plans & expedition actions)
                SettingsGroupSection(l10n.tr("game.settings.sectionAudio")) {
                    SettingsRowView(
                        id: "game.soundEnabled",
                        highlightedID: highlightedID,
                        title: l10n.tr("game.settings.soundEnabled"),
                        subtitle: l10n.tr("game.settings.soundEnabledSub")
                    ) {
                        HStack(spacing: 10) {
                            SettingsPillButton(
                                l10n.tr("settings.sound.preview"),
                                icon: "speaker.wave.2.fill",
                                disabled: !store.soundEnabled
                            ) {
                                SartoSoundManager.shared.preview(.gamePlanCompleted)
                            }
                            Toggle("", isOn: Binding(
                                get: { store.soundEnabled },
                                set: { store.soundEnabled = $0 }
                            ))
                            .toggleStyle(.switch)
                            .controlSize(.small)
                            .labelsHidden()
                            .accessibilityLabel(l10n.tr("game.settings.soundEnabled"))
                        }
                    }
                }
            }

            // 4. Data & Transparency (always reachable when opted in or unlocked)
            if !showLockedPill, let log = store.status?.uploadLog {
                SettingsGroupSection(l10n.tr("game.settings.sectionData")) {
                    SettingsRowView(
                        id: "game.uploads",
                        highlightedID: highlightedID,
                        title: l10n.tr("game.settings.uploadsTitle"),
                        subtitle: l10n.tr("game.settings.uploadsSubtitle")
                    ) {
                        SettingsPillButton(l10n.tr("game.settings.viewUploads"), icon: "doc.text.magnifyingglass") {
                            activeSheet = .uploads(log)
                        }
                    }
                }
            }

            if failed {
                SettingsBannerView(text: l10n.tr("game.settings.failed"), kind: .error) { failed = false }
                    .transition(.opacity)
            }
            if let regErrKey = store.registrationErrorKey {
                SettingsBannerView(text: l10n.tr("game.reg.failed", l10n.tr(regErrKey)), kind: .error) {
                    store.clearRegistrationError()
                }
                .transition(.opacity)
            }
        }
        .animation(motion, value: failed)
        .animation(motion, value: store.registrationErrorKey)
        .animation(motion, value: store.isRegistered)
        .animation(motion, value: subtitle)
        .sheet(item: $activeSheet) { sheet in
            Group {
                switch sheet {
                case .consent:
                    GameConsentSheet { confirmed in
                        activeSheet = nil
                        if confirmed { switchTo(true) }
                    }
                case .uploads(let log):
                    GameUploadsInspectorSheet(
                        logPath: log,
                        onRevealInFinder: { reveal(log) },
                        onClose: { activeSheet = nil }
                    )
                }
            }
            .environment(\.prismTokens, tokens)
            .environment(\.prismL10n, l10n)
            .environment(\.prismMotionTier, state.motionTier)
            .environment(\.locale, state.language.resolvedLocale)
            .preferredColorScheme(state.palette.colorScheme)
        }
        .alert(l10n.tr("game.settings.locked"), isPresented: $showsLockedNotice) {
            Button(l10n.tr("game.settings.ok"), role: .cancel) {}
        } message: {
            Text(l10n.tr("game.settings.lockedDetail"))
        }
    }

    // MARK: - Commander Profile / Registration Card

    @ViewBuilder
    private var profileSection: some View {
        let profileHighlighted = highlightedID == "game.profile"
        SettingsGroupSection(l10n.tr("game.settings.sectionProfile")) {
            if let gs = store.state, gs.heroRegistered {
                HStack(spacing: 14) {
                    GameHeroSpriteView(avatar: gs.heroAvatar, boxSize: 54, respectEquippedSkin: false)
                        .frame(width: 64, height: 68)
                        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface2))
                        .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))

                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text(gs.heroName)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                            if let tag = gs.heroTag, !tag.isEmpty {
                                Text("#\(tag)")
                                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(tokens.prismAmberInk)
                            }
                            Text(gs.version)
                                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(tokens.prismIris)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(tokens.prismIris.opacity(0.14)))
                        }

                        HStack(spacing: 10) {
                            Text(l10n.tr("game.strip.power", GameFormatting.formatCompact(gs.power)))
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(tokens.secondaryForeground)
                            Text("·").foregroundStyle(tokens.mutedForeground)
                            Text("\(gs.chapter)-\(gs.stage)")
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(tokens.secondaryForeground)
                            Text("·").foregroundStyle(tokens.mutedForeground)
                            Text(l10n.tr("game.state.\(gs.accountState)"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                    }

                    Spacer(minLength: 8)

                    VStack(alignment: .trailing, spacing: 6) {
                        Button {
                            store.openExpedition()
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "gamecontroller.fill")
                                    .font(.system(size: 11, weight: .semibold))
                                Text(l10n.tr("game.reg.openExpedition"))
                                    .font(.system(size: 12, weight: .semibold))
                            }
                            .foregroundStyle(tokens.onPrimary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.primary))
                        }
                        .buttonStyle(GamePressableButtonStyle())

                        SettingsPillButton(
                            store.openingRegistration ? l10n.tr("game.reg.opening") : l10n.tr("game.reg.editAction"),
                            icon: "paintbrush.pointed"
                        ) {
                            GameFormatting.openRegistration(store: store, palette: state.palette, l10n: l10n)
                        }
                        .disabled(store.openingRegistration)
                    }
                }
                .padding(14)
                .background(profileHighlighted ? tokens.primarySoft : Color.clear)
                .id("game.profile")
            } else {
                HStack(spacing: 14) {
                    GameHeroSpriteView(avatar: nil, boxSize: 52)
                        .frame(width: 64, height: 68)
                        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface2))
                        .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.prismIris.opacity(0.35), lineWidth: 1))

                    VStack(alignment: .leading, spacing: 5) {
                        Text(l10n.tr("game.reg.requiredTitle"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(tokens.foreground)
                        Text(l10n.tr("game.reg.requiredSubtitle"))
                            .font(.system(size: 12))
                            .foregroundStyle(tokens.secondaryForeground)
                            .fixedSize(horizontal: false, vertical: true)
                        if store.needsRegistration {
                            Text(l10n.tr("game.reg.connectedHint"))
                                .font(.system(size: 11))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                    }

                    Spacer(minLength: 8)

                    Button {
                        GameFormatting.openRegistration(store: store, palette: state.palette, l10n: l10n)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 11, weight: .semibold))
                            Text(store.openingRegistration ? l10n.tr("game.reg.opening") : l10n.tr("game.reg.createAction"))
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(tokens.onPrimary)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.primary))
                    }
                    .buttonStyle(GamePressableButtonStyle())
                    .disabled(store.openingRegistration || store.status?.connected != true)
                    .opacity((store.openingRegistration || store.status?.connected != true) ? 0.5 : 1)
                }
                .padding(14)
                .background(profileHighlighted ? tokens.primarySoft : Color.clear)
                .id("game.profile")
            }
        }
    }

    private var toggle: Binding<Bool> {
        Binding(
            get: { store.status?.optedIn ?? false },
            set: { on in
                if !on {
                    switchTo(false)
                } else {
                    activeSheet = .consent
                }
            }
        )
    }

    private var canSwitch: Bool {
        if store.switching { return false }
        if store.status?.optedIn == true { return true }
        return store.status?.available == true
    }

    private var subtitle: String {
        if showLockedPill { return l10n.tr("game.settings.inDesignSubtitle") }
        guard let status = store.status else { return l10n.tr("game.settings.waiting") }
        if !status.optedIn && !status.available { return l10n.tr("game.settings.noServer") }
        if status.optedIn && !status.enabled { return l10n.tr("game.settings.signIn") }
        return l10n.tr("game.settings.description")
    }

    private func switchTo(_ enabled: Bool) {
        Task {
            failed = !(await store.setEnabled(enabled))
        }
    }

    private func reveal(_ path: String) {
        let file = URL(fileURLWithPath: path)
        Task.detached(priority: .userInitiated) {
            let exists = FileManager.default.fileExists(atPath: file.path)
            await MainActor.run {
                if exists {
                    NSWorkspace.shared.activateFileViewerSelecting([file])
                } else {
                    NSWorkspace.shared.open(file.deletingLastPathComponent())
                }
            }
        }
    }
}

private struct GameConsentSheet: View {
    let onFinish: (Bool) -> Void

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    private static let sent = [
        "game.consent.sent.turns",
        "game.consent.sent.work",
        "game.consent.sent.tokens",
        "game.consent.sent.harness",
        "game.consent.sent.todo",
        "game.consent.sent.refs",
    ]

    private static let never = [
        "game.consent.never.content",
        "game.consent.never.names",
        "game.consent.never.commands",
        "game.consent.never.models",
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(l10n.tr("game.consent.title"))
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(tokens.foreground)
            Text(l10n.tr("game.consent.intro"))
                .font(.system(size: 12))
                .foregroundStyle(tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)
            list(l10n.tr("game.consent.sentTitle"), keys: Self.sent, icon: "arrow.up.circle", accent: tokens.prismCobalt)
            list(l10n.tr("game.consent.neverTitle"), keys: Self.never, icon: "nosign", accent: tokens.success)
            Text(l10n.tr("game.consent.footer"))
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.mutedForeground)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Spacer()
                Button(l10n.tr("game.consent.cancel")) { onFinish(false) }
                    .keyboardShortcut(.cancelAction)
                Button(l10n.tr("game.consent.confirm")) { onFinish(true) }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 480)
        .background(tokens.background)
    }

    private func list(_ title: String, keys: [String], icon: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tokens.foreground)
            ForEach(keys, id: \.self) { key in
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: icon)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(accent)
                    Text(l10n.tr(key))
                        .font(.system(size: 12))
                        .foregroundStyle(tokens.secondaryForeground)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
        .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
    }
}

// MARK: - Uploaded Data Transparency Inspector Sheet

private struct GameUploadFactPreview: Identifiable, Sendable {
    let id: String
    let type: String
    let harness: String
    let ok: Bool?
    let workThink: Int
    let workScan: Int
    let workCommand: Int
    let workEdit: Int
    let totalTokens: Int
    let models: [String]
    let stepIndex: Int?
}

private struct GameUploadBatchPreview: Identifiable, Sendable {
    let id: String
    let atMs: Double
    let facts: [GameUploadFactPreview]
    let rawJSON: String
}

private struct GameUploadLogSnapshot: Sendable {
    let exists: Bool
    let byteCount: Int64
    let totalBatches: Int
    let totalFacts: Int
    let recentBatches: [GameUploadBatchPreview]
}

private struct GameUploadsInspectorSheet: View {
    let logPath: String
    let onRevealInFinder: () -> Void
    let onClose: () -> Void

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var snapshot: GameUploadLogSnapshot? = nil
    @State private var loading = true
    @State private var loadFailed = false
    @State private var expandedBatchID: String? = nil
    @State private var hoveredBatchID: String? = nil

    private static let sentKeys = [
        "game.consent.sent.turns",
        "game.consent.sent.work",
        "game.consent.sent.tokens",
        "game.consent.sent.harness",
        "game.consent.sent.todo",
        "game.consent.sent.refs",
    ]

    private static let neverKeys = [
        "game.consent.never.content",
        "game.consent.never.names",
        "game.consent.never.commands",
        "game.consent.never.models",
    ]

    private static let timeFormatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.setLocalizedDateFormatFromTemplate("MMddHHmmss")
        return fmt
    }()

    var body: some View {
        let spring = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        VStack(spacing: 0) {
            // Header
            HStack(spacing: 12) {
                Image(systemName: "lock.doc.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.prismCobalt.opacity(0.14)))
                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tokens.prismCobalt.opacity(0.32), lineWidth: 1))

                VStack(alignment: .leading, spacing: 2) {
                    Text(l10n.tr("game.uploads.sheetTitle"))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr("game.uploads.sheetSubtitle"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.secondaryForeground)
                        .lineLimit(2)
                }

                Spacer(minLength: 8)

                summaryBadge
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .background(tokens.surface1)
            .overlay(alignment: .bottom) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }

            // Scrollable Body
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // Explanation: Sent vs Never Sent
                    HStack(alignment: .top, spacing: 10) {
                        policyCard(
                            title: l10n.tr("game.consent.sentTitle"),
                            icon: "arrow.up.circle.fill",
                            accent: tokens.prismCobalt,
                            keys: Self.sentKeys
                        )
                        policyCard(
                            title: l10n.tr("game.consent.neverTitle"),
                            icon: "checkmark.shield.fill",
                            accent: tokens.success,
                            keys: Self.neverKeys
                        )
                    }

                    // Recent local records preview
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Text(l10n.tr("game.uploads.recentTitle"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                            if let snap = snapshot, snap.totalBatches > 0 {
                                Text(l10n.tr("game.uploads.recentHint"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(tokens.mutedForeground)
                            }
                            Spacer()
                        }

                        if loading {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(l10n.tr("game.uploads.loading"))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(tokens.secondaryForeground)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 22)
                            .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
                            .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                        } else if loadFailed {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.system(size: 12))
                                    .foregroundStyle(tokens.warning)
                                Text(l10n.tr("game.uploads.loadFailed"))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(tokens.secondaryForeground)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 18)
                            .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
                            .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                        } else if let snap = snapshot, !snap.recentBatches.isEmpty {
                            VStack(spacing: 0) {
                                ForEach(Array(snap.recentBatches.enumerated()), id: \.element.id) { idx, batch in
                                    if idx > 0 {
                                        Rectangle().fill(tokens.borderEtched).frame(height: 1)
                                    }
                                    batchRow(batch)
                                }
                            }
                            .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
                            .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                        } else {
                            VStack(spacing: 6) {
                                Image(systemName: "tray")
                                    .font(.system(size: 18))
                                    .foregroundStyle(tokens.mutedForeground)
                                Text(l10n.tr("game.uploads.emptyTitle"))
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(tokens.secondaryForeground)
                                Text(l10n.tr("game.uploads.emptySubtitle"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(tokens.mutedForeground)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 22)
                            .padding(.horizontal, 16)
                            .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
                            .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                        }
                    }
                }
                .padding(18)
            }
            .animation(spring, value: expandedBatchID)

            // Footer
            HStack(spacing: 10) {
                HStack(spacing: 5) {
                    Image(systemName: "doc.plaintext")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                    Text(URL(fileURLWithPath: logPath).lastPathComponent)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }
                .help(logPath)

                Spacer(minLength: 8)

                SettingsPillButton(l10n.tr("game.uploads.openInFinder"), icon: "folder") {
                    onRevealInFinder()
                }

                Button {
                    onClose()
                } label: {
                    Text(l10n.tr("game.uploads.done"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.onPrimary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.primary))
                }
                .buttonStyle(GamePressableButtonStyle())
                .keyboardShortcut(.defaultAction)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(tokens.surface1)
            .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        }
        .frame(width: 600, height: 590)
        .onExitCommand { onClose() }
        .background(tokens.background)
        .task(id: logPath) {
            await loadLog()
        }
    }

    @ViewBuilder
    private var summaryBadge: some View {
        if let snap = snapshot, snap.exists, snap.totalBatches > 0 {
            let sizeText = ByteCountFormatter.string(fromByteCount: snap.byteCount, countStyle: .file)
            Text(l10n.tr("game.uploads.summaryPill", "\(snap.totalBatches)", "\(snap.totalFacts)", sizeText))
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.secondaryForeground)
                .monospacedDigit()
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(tokens.surface2))
                .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
        }
    }

    private func policyCard(title: String, icon: String, accent: Color, keys: [String]) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(accent)
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
            }
            VStack(alignment: .leading, spacing: 5) {
                ForEach(keys, id: \.self) { key in
                    HStack(alignment: .top, spacing: 6) {
                        Circle()
                            .fill(accent.opacity(0.65))
                            .frame(width: 4.5, height: 4.5)
                            .padding(.top, 5)
                        Text(l10n.tr(key))
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.secondaryForeground)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1))
        .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
    }

    private func batchRow(_ batch: GameUploadBatchPreview) -> some View {
        let isExpanded = expandedBatchID == batch.id
        let isHovered = hoveredBatchID == batch.id
        let dateStr = Self.timeFormatter.string(from: Date(timeIntervalSince1970: batch.atMs / 1000))

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                expandedBatchID = isExpanded ? nil : batch.id
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 7) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(tokens.mutedForeground)
                            .frame(width: 10)
                        Text(dateStr)
                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                            .foregroundStyle(tokens.foreground)
                            .monospacedDigit()
                        Text(l10n.tr("game.uploads.batchCount", "\(batch.facts.count)"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.prismCobalt)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismCobalt.opacity(0.14)))
                        Spacer()
                        Text(isExpanded ? l10n.tr("game.uploads.hideJson") : l10n.tr("game.uploads.showJson"))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(batch.facts.prefix(4)) { fact in
                            factSummaryLine(fact)
                        }
                        if batch.facts.count > 4 {
                            Text(l10n.tr("game.uploads.moreFacts", "\(batch.facts.count - 4)"))
                                .font(.system(size: 10.5))
                                .foregroundStyle(tokens.mutedForeground)
                                .padding(.leading, 17)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(isHovered ? tokens.hoverWash.opacity(0.45) : Color.clear)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hovered in
                hoveredBatchID = hovered ? batch.id : (hoveredBatchID == batch.id ? nil : hoveredBatchID)
            }

            if isExpanded {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(batch.rawJSON)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(tokens.secondaryForeground)
                        .textSelection(.enabled)
                        .padding(10)
                }
                .background(tokens.surface2)
                .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
            }
        }
    }

    private func factSummaryLine(_ fact: GameUploadFactPreview) -> some View {
        HStack(spacing: 6) {
            Text(fact.harness)
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.prismIris)
                .padding(.horizontal, 5.5)
                .padding(.vertical, 1.5)
                .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(tokens.prismIris.opacity(0.13)))

            if fact.type == "todo" {
                Text(l10n.tr("game.uploads.factTodo", "\(fact.stepIndex ?? 0)"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
            } else {
                let workSec = fact.workThink + fact.workScan + fact.workCommand + fact.workEdit
                let tokenText = Self.formatTokens(fact.totalTokens)
                let modelText = fact.models.isEmpty ? "-" : fact.models.joined(separator: ", ")
                Text(l10n.tr("game.uploads.factTurn", "\(workSec)", tokenText, modelText))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .padding(.leading, 17)
    }

    private static func formatTokens(_ count: Int) -> String {
        if count >= 1_000_000 { return String(format: "%.1fM", Double(count) / 1_000_000) }
        if count >= 1_000 { return String(format: "%.1fK", Double(count) / 1_000) }
        return "\(count)"
    }

    private func loadLog() async {
        loading = true
        loadFailed = false
        let path = logPath
        let result: Result<GameUploadLogSnapshot, Error> = await Task.detached(priority: .userInitiated) {
            let fm = FileManager.default
            guard fm.fileExists(atPath: path) else {
                return .success(GameUploadLogSnapshot(exists: false, byteCount: 0, totalBatches: 0, totalFacts: 0, recentBatches: []))
            }
            do {
                let attrs = try fm.attributesOfItem(atPath: path)
                let byteCount = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                let tailLimit: Int64 = 256 * 1024
                let raw: String
                if byteCount > tailLimit {
                    let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
                    defer { try? handle.close() }
                    try handle.seek(toOffset: UInt64(byteCount - tailLimit))
                    let data = try handle.readToEnd() ?? Data()
                    // Skip the potentially partial first line after seeking into the middle of the file.
                    if let firstNewline = data.firstIndex(of: 0x0A) {
                        raw = String(decoding: data[data.index(after: firstNewline)...], as: UTF8.self)
                    } else {
                        raw = String(decoding: data, as: UTF8.self)
                    }
                } else {
                    raw = try String(contentsOfFile: path, encoding: .utf8)
                }
                let lines = raw.split(whereSeparator: \.isNewline)
                var totalBatches = 0
                var totalFacts = 0
                var parsedRecent: [GameUploadBatchPreview] = []
                let recentSliceStart = max(0, lines.count - 25)

                for (idx, lineSub) in lines.enumerated() {
                    guard let data = lineSub.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                    else { continue }
                    let factsRaw = obj["facts"] as? [[String: Any]] ?? []
                    totalBatches += 1
                    totalFacts += factsRaw.count

                    guard idx >= recentSliceStart else { continue }
                    let batchId = (obj["batch"] as? String) ?? "batch-\(idx)"
                    let atMs = (obj["at"] as? NSNumber)?.doubleValue ?? 0
                    let factPreviews: [GameUploadFactPreview] = factsRaw.enumerated().map { fIdx, f in
                        let ws = f["workSeconds"] as? [String: Any] ?? [:]
                        let modelsRaw = f["models"] as? [[String: Any]] ?? []
                        var tokenSum = 0
                        var modelNames: [String] = []
                        for m in modelsRaw {
                            if let name = m["model"] as? String, !modelNames.contains(name) {
                                modelNames.append(name)
                            }
                            if let tok = m["tokens"] as? [String: Any] {
                                for k in ["input", "output", "thought", "cacheRead", "cacheWrite"] {
                                    tokenSum += (tok[k] as? NSNumber)?.intValue ?? 0
                                }
                            }
                        }
                        return GameUploadFactPreview(
                            id: (f["id"] as? String) ?? "\(batchId)-\(fIdx)",
                            type: (f["type"] as? String) ?? "turn",
                            harness: (f["harness"] as? String) ?? "agent",
                            ok: f["ok"] as? Bool,
                            workThink: (ws["think"] as? NSNumber)?.intValue ?? 0,
                            workScan: (ws["scan"] as? NSNumber)?.intValue ?? 0,
                            workCommand: (ws["command"] as? NSNumber)?.intValue ?? 0,
                            workEdit: (ws["edit"] as? NSNumber)?.intValue ?? 0,
                            totalTokens: tokenSum,
                            models: modelNames,
                            stepIndex: (f["stepIndex"] as? NSNumber)?.intValue
                        )
                    }
                    let pretty: String = {
                        if let prettyData = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
                           let str = String(data: prettyData, encoding: .utf8)
                        {
                            return str
                        }
                        return String(lineSub)
                    }()
                    parsedRecent.append(GameUploadBatchPreview(
                        id: "\(batchId)-\(idx)",
                        atMs: atMs,
                        facts: factPreviews,
                        rawJSON: pretty
                    ))
                }

                return .success(GameUploadLogSnapshot(
                    exists: true,
                    byteCount: byteCount,
                    totalBatches: totalBatches,
                    totalFacts: totalFacts,
                    recentBatches: parsedRecent.reversed()
                ))
            } catch {
                return .failure(error)
            }
        }.value

        switch result {
        case .success(let snap):
            snapshot = snap
            loadFailed = false
        case .failure:
            snapshot = nil
            loadFailed = true
        }
        loading = false
    }
}

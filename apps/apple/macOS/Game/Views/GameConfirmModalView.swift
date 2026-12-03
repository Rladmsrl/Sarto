import PrismDesign
import SartoProtocol
import SwiftUI

/// Active in-window confirmation modal for high-impact game loadout actions.
enum GameConfirmModal: Equatable {
    case salvage
    case lossyMerge(GameFormatting.MergeCandidate)
}

/// One-shot celebratory game effect fired after a salvage or 3-to-1 merge succeeds.
struct GameActionVfxEvent: Equatable {
    enum Kind: Equatable {
        case salvage(count: Int, coins: Int)
        case merge(school: String, fromTier: Int, toTier: Int)
        /// The chapter's boss fell and the account moved on to the next chapter.
        case chapterClear(chapter: Int)
        case levelUp(level: Int)
        /// A blind pack was given up for Codex shards (or, with a full Codex, a few coins).
        case packDust(GamePackDustResult)
    }

    /// Milestones hold the toast longer than the feedback for a click.
    var holdNanos: UInt64 {
        switch kind {
        case .chapterClear: 2_200_000_000
        case .levelUp: 1_500_000_000
        case .packDust: 1_600_000_000
        case .salvage, .merge: 1_150_000_000
        }
    }

    let id: Int
    let kind: Kind
}

/// In-window Obsidian Prism confirmation modal overlay replacing native macOS confirmationDialog/alert
/// for Bench Salvage and Lossy 3-to-1 Merge.
struct GameConfirmModalOverlay: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let modal: GameConfirmModal
    var store: GameStore
    let state: GameStateInfo
    let onDismiss: () -> Void
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void

    @State private var appeared = false

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        ZStack {
            // Palette-aware scrim using only PrismTokens.
            (tokens.palette.isDark
                ? tokens.background.opacity(0.72)
                : tokens.foreground.opacity(0.24))
                .ignoresSafeArea()
                .opacity(appeared ? 1 : 0)
                .animation(snappy, value: appeared)
                .contentShape(Rectangle())
                .onTapGesture {
                    guard !store.busy else { return }
                    dismissWithAnimation()
                }

            Group {
                switch modal {
                case .salvage:
                    SalvageConfirmDialogCard(
                        store: store,
                        state: state,
                        onDismiss: dismissWithAnimation,
                        onActionVfx: onActionVfx
                    )
                case .lossyMerge(let candidate):
                    LossyMergeConfirmDialogCard(
                        candidate: candidate,
                        store: store,
                        state: state,
                        onDismiss: dismissWithAnimation,
                        onActionVfx: onActionVfx
                    )
                }
            }
            .padding(20)
            .scaleEffect(appeared ? 1.0 : (animateEnabled ? 0.91 : 1.0))
            .offset(y: appeared ? 0 : (animateEnabled ? 14 : 0))
            .opacity(appeared ? 1 : 0)
            .animation(bouncy, value: appeared)
        }
        .accessibilityAddTraits(.isModal)
        .onAppear {
            appeared = true
        }
    }

    private func dismissWithAnimation() {
        onDismiss()
    }
}

// MARK: - Shared Obsidian Prism Modal Chrome

private struct GameConfirmCardChrome<Content: View>: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let accent: Color
    let onClose: () -> Void
    let closeDisabled: Bool
    @ViewBuilder var content: () -> Content

    @State private var sheenProgress: CGFloat = -1.2
    @State private var closeHovered = false

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        ZStack(alignment: .topTrailing) {
            ViewThatFits(in: .vertical) {
                content()
                    .padding(18)

                ScrollView(.vertical) {
                    content()
                        .padding(18)
                }
                .scrollIndicators(.visible)
            }

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(closeHovered ? tokens.foreground : tokens.mutedForeground)
                    .frame(width: 24, height: 24)
                    .background(
                        Circle()
                            .fill(closeHovered ? tokens.hoverWash : Color.clear)
                    )
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(closeDisabled)
            .accessibilityLabel(l10n.tr("game.salvage.cancel"))
            .padding(12)
            .onHover { hovering in
                withAnimation(micro) {
                    closeHovered = hovering && !closeDisabled
                }
            }
        }
        .frame(width: 432)
        .background {
            ZStack {
                shape.fill(tokens.surface1)
                shape.fill(
                    LinearGradient(
                        colors: [
                            accent.opacity(tokens.palette.isDark ? 0.16 : 0.10),
                            accent.opacity(tokens.palette.isDark ? 0.04 : 0.02),
                            Color.clear,
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
            }
        }
        .overlay(alignment: .top) {
            // Top Prism specular edge highlight
            LinearGradient(
                colors: [
                    Color.clear,
                    accent.opacity(tokens.palette.isDark ? 0.72 : 0.58),
                    tokens.specular,
                    accent.opacity(tokens.palette.isDark ? 0.72 : 0.58),
                    Color.clear,
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
            .frame(height: 1.5)
            .padding(.horizontal, 18)
        }
        .overlay {
            // One-shot diagonal optical sheen sweep on open
            if animateEnabled {
                GeometryReader { geo in
                    LinearGradient(
                        colors: [
                            Color.clear,
                            tokens.specular.opacity(tokens.palette.isDark ? 0.55 : 0.75),
                            accent.opacity(0.14),
                            Color.clear,
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: geo.size.width * 0.42)
                    .rotationEffect(.degrees(18))
                    .offset(x: sheenProgress * geo.size.width)
                    .allowsHitTesting(false)
                }
                .clipShape(shape)
            }
        }
        .overlay {
            shape.strokeBorder(
                LinearGradient(
                    colors: [
                        accent.opacity(tokens.palette.isDark ? 0.52 : 0.42),
                        tokens.borderStrong.opacity(0.65),
                        tokens.borderEtched,
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                ),
                lineWidth: 1.1
            )
        }
        .clipShape(shape)
        .shadow(
            color: tokens.palette.isDark
                ? tokens.background.opacity(0.78)
                : tokens.foreground.opacity(0.16),
            radius: 26,
            y: 14
        )
        .shadow(
            color: accent.opacity(tokens.palette.isDark ? 0.16 : 0.08),
            radius: 14,
            y: 4
        )
        .onAppear {
            // The sweep is decoration; subtle motion skips it rather than flash it in 0.12 s.
            guard animateEnabled, motionTier != .subtle else { return }
            sheenProgress = -0.8
            withAnimation(PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                sheenProgress = 1.6
            }
        }
    }
}

/// Animated circular emblem with a one-shot radial shockwave ring and spring entrance.
private struct GameConfirmEmblem: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let systemImage: String
    let accent: Color
    var ink: Color? = nil
    let secondaryAccent: Color
    let spinOnAppear: Bool
    let shakeOnAppear: Bool

    @State private var popped = false
    @State private var ringExpanded = false
    @State private var spinAngle: Double = 0
    @State private var shakeOffset: CGFloat = 0

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        ZStack {
            // One-shot outward pulse ring
            Circle()
                .strokeBorder(accent.opacity(ringExpanded ? 0 : 0.65), lineWidth: 1.6)
                .frame(width: 44, height: 44)
                .scaleEffect(ringExpanded ? 1.52 : 0.85)
                .allowsHitTesting(false)

            Circle()
                .fill(
                    LinearGradient(
                        colors: [
                            accent.opacity(tokens.palette.isDark ? 0.24 : 0.16),
                            secondaryAccent.opacity(tokens.palette.isDark ? 0.12 : 0.08),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .frame(width: 44, height: 44)
                .scaleEffect(popped ? 1.0 : 0.72)

            Circle()
                .strokeBorder(accent.opacity(0.55), lineWidth: 1.1)
                .frame(width: 44, height: 44)
                .scaleEffect(popped ? 1.0 : 0.78)

            Image(systemName: systemImage)
                .font(.system(size: 18, weight: .bold))
                .foregroundStyle(ink ?? accent)
                .rotationEffect(.degrees(spinAngle))
                .scaleEffect(popped ? 1.0 : 0.55)
        }
        .offset(x: shakeOffset)
        .animation(bouncy, value: popped)
        .task {
            popped = true
            guard animateEnabled else {
                ringExpanded = true
                return
            }
            withAnimation(PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                ringExpanded = true
            }
            if spinOnAppear {
                spinAngle = -90
                withAnimation(bouncy) {
                    spinAngle = 0
                }
            }
            if shakeOnAppear && motionTier != .subtle {
                let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)
                let offsets: [CGFloat] = [-4.5, 4.0, -2.5, 1.5, 0]
                for step in offsets {
                    guard !Task.isCancelled else { return }
                    withAnimation(micro) { shakeOffset = step }
                    try? await Task.sleep(nanoseconds: 52_000_000)
                }
            }
        }
    }
}

// MARK: - Dialog 1: Bench Chip Salvage Confirmation

private struct SalvageConfirmDialogCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let onDismiss: () -> Void
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void

    private enum HoverMode {
        case none
        case all
        case safe
    }

    @State private var hoverMode: HoverMode = .none
    @State private var chipsRevealed = false

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let analysis = store.loadoutAnalysis(for: state)
        let nonUpgrades = analysis.nonUpgrades
        let nonUpgradeRefund = analysis.nonUpgradeRefund
        let bulkSalvageable = analysis.bulkSalvageable
        let bulkRefund = analysis.bulkRefund
        let hasSafeSubset = !bulkSalvageable.isEmpty && bulkSalvageable.count < nonUpgrades.count
        let preview = analysis.salvagePreview
        let safeIds = preview.safeIds
        let coatedCount = preview.coatedCount
        let mergePairCount = preview.mergePairCount
        let previewCards = preview.previewCards
        let overflowCount = preview.overflowCount
        let bucketCounts = analysis.mergeBucketCounts

        let previewingSafe = hoverMode == .safe && hasSafeSubset
        let activeCount = previewingSafe ? bulkSalvageable.count : nonUpgrades.count
        let targetRefund = previewingSafe ? bulkRefund : nonUpgradeRefund
        let accent: Color = previewingSafe ? tokens.prismAmber : tokens.danger
        let accentInk: Color = previewingSafe ? tokens.prismAmberInk : tokens.danger
        let shouldDismiss = !analysis.isPending && nonUpgrades.isEmpty
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        GameConfirmCardChrome(accent: accent, onClose: onDismiss, closeDisabled: store.busy) {
            VStack(alignment: .leading, spacing: 14) {
                // Header
                HStack(alignment: .center, spacing: 12) {
                    GameConfirmEmblem(
                        systemImage: "arrow.3.trianglepath",
                        accent: accent,
                        ink: accentInk,
                        secondaryAccent: tokens.prismAmber,
                        spinOnAppear: true,
                        shakeOnAppear: false
                    )

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 7) {
                            Text(l10n.tr("game.salvage.allTitle"))
                                .font(.system(size: 15.5, weight: .black))
                                .foregroundStyle(tokens.foreground)

                            Text(l10n.tr("game.salvage.modalBadge", "\(activeCount)"))
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(accentInk)
                                .monospacedDigit()
                                .contentTransition(.numericText())
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(accent.opacity(0.14)))
                                .overlay(Capsule().strokeBorder(accent.opacity(0.35), lineWidth: 0.8))
                        }

                        Text(l10n.tr("game.salvage.allHelp"))
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    }
                    .padding(.trailing, 20)
                }

                // Live Salvage Rack & Coin Return Card
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "dollarsign.circle.fill")
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundStyle(tokens.prismAmberInk)
                            Text(previewingSafe
                                ? l10n.tr("game.salvage.safeReturnLabel")
                                : l10n.tr("game.salvage.returnLabel"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(tokens.secondaryForeground)
                        }

                        Spacer(minLength: 8)

                        SalvageRollingRefundView(
                            targetRefund: targetRefund,
                            emphasize: hoverMode == .all
                        )
                    }

                    Rectangle()
                        .fill(tokens.borderEtched)
                        .frame(height: 1)

                    // Mini chip preview flow
                    GameFlowLayout(spacing: 5, lineSpacing: 5) {
                        ForEach(Array(previewCards.enumerated()), id: \.element.id) { idx, card in
                            let isSafe = safeIds.contains(card.id)
                            let isCoated = card.edition != "none"
                            let isMergePair = GameFormatting.mergeBucketCount(
                                for: card,
                                maxTier: state.mergeMaxTier,
                                bucketCounts: bucketCounts
                            ) >= 2
                            let keptInSafeHover = previewingSafe && !isSafe
                            let dangerHover = hoverMode == .all

                            SalvageMiniChipPill(
                                card: card,
                                isCoated: isCoated,
                                isMergePair: isMergePair,
                                keptPreview: keptInSafeHover,
                                dangerHighlight: dangerHover
                            )
                            .opacity(chipsRevealed ? (keptInSafeHover ? 0.42 : 1.0) : 0)
                            .scaleEffect(chipsRevealed ? (keptInSafeHover ? 0.96 : 1.0) : 0.84)
                            .offset(y: chipsRevealed ? 0 : 6)
                            .animation(
                                animateEnabled
                                    ? bouncy?.delay(Double(idx) * 0.032)
                                    : nil,
                                value: chipsRevealed
                            )
                            .animation(micro, value: hoverMode)
                        }

                        if overflowCount > 0 {
                            Text(l10n.tr("game.salvage.moreChips", "\(overflowCount)"))
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(tokens.mutedForeground)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(tokens.surface1.opacity(0.8))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(tokens.borderEtched, lineWidth: 0.8)
                                )
                        }
                    }

                    // Risk callout badges when coated chips or merge pairs are included
                    if coatedCount > 0 || mergePairCount > 0 {
                        HStack(spacing: 6) {
                            if coatedCount > 0 {
                                HStack(spacing: 4) {
                                    Image(systemName: "sparkles")
                                        .font(.system(size: 9.5, weight: .bold))
                                    Text(l10n.tr("game.salvage.coatedWarn", "\(coatedCount)"))
                                        .font(.system(size: 10, weight: .bold))
                                        .monospacedDigit()
                                }
                                .foregroundStyle(tokens.prismIris)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(tokens.prismIris.opacity(0.13)))
                                .overlay(Capsule().strokeBorder(tokens.prismIris.opacity(0.32), lineWidth: 0.8))
                            }
                            if mergePairCount > 0 {
                                HStack(spacing: 4) {
                                    Image(systemName: "square.stack.3d.up.fill")
                                        .font(.system(size: 9.5, weight: .bold))
                                    Text(l10n.tr("game.salvage.mergeWarn", "\(mergePairCount)"))
                                        .font(.system(size: 10, weight: .bold))
                                        .monospacedDigit()
                                }
                                .foregroundStyle(tokens.prismAmberInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(tokens.prismAmber.opacity(0.13)))
                                .overlay(Capsule().strokeBorder(tokens.prismAmber.opacity(0.32), lineWidth: 0.8))
                            }
                            Spacer(minLength: 0)
                        }
                        .opacity(previewingSafe ? 0.45 : 1.0)
                        .animation(micro, value: previewingSafe)
                    }
                }
                .padding(12)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface2))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(
                            hoverMode == .all
                                ? tokens.danger.opacity(0.42)
                                : (previewingSafe ? tokens.prismAmber.opacity(0.45) : tokens.borderEtched),
                            lineWidth: 1
                        )
                )

                // Clear explanation text
                Text(l10n.tr("game.salvage.allMessage"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)

                // Action controls
                VStack(spacing: 8) {
                    if hasSafeSubset {
                        GameConfirmAmberButton(
                            title: l10n.tr(
                                "game.salvage.bulkBtn",
                                "\(bulkSalvageable.count)",
                                GameFormatting.formatCompact(bulkRefund)
                            ),
                            badge: l10n.tr("game.salvage.safeTag"),
                            icon: "sparkles",
                            disabled: store.busy,
                            onHoverChanged: { hovering in
                                withAnimation(micro) {
                                    hoverMode = hovering ? .safe : (hoverMode == .safe ? .none : hoverMode)
                                }
                            }
                        ) {
                            performSalvage(safeOnly: true)
                        }
                    }

                    HStack(spacing: 8) {
                        GameConfirmSecondaryButton(
                            title: l10n.tr("game.salvage.cancel"),
                            disabled: store.busy,
                            action: onDismiss
                        )
                        .keyboardShortcut(.cancelAction)

                        GameConfirmDestructiveButton(
                            title: l10n.tr(
                                "game.salvage.allConfirm",
                                "\(nonUpgrades.count)",
                                GameFormatting.formatCompact(nonUpgradeRefund)
                            ),
                            icon: "flame.fill",
                            disabled: store.busy || nonUpgrades.isEmpty,
                            onHoverChanged: { hovering in
                                withAnimation(micro) {
                                    hoverMode = hovering ? .all : (hoverMode == .all ? .none : hoverMode)
                                }
                            }
                        ) {
                            performSalvage(safeOnly: false)
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .onChange(of: shouldDismiss, initial: true) { _, empty in
            if empty { onDismiss() }
        }
        .onAppear {
            chipsRevealed = true
        }
    }

    private func performSalvage(safeOnly: Bool) {
        // Re-check latest state in case cards or slots changed while the modal was open.
        guard !store.busy, let latest = store.state else {
            onDismiss()
            return
        }
        onDismiss()
        Task {
            let current = store.state ?? latest
            let latestAnalysis = await store.resolveLoadoutAnalysis(for: current)
            guard !store.busy,
                  store.state?.heroDisplayTag == current.heroDisplayTag,
                  store.state?.revision == current.revision
            else { return }
            let targetCards = safeOnly ? latestAnalysis.bulkSalvageable : latestAnalysis.nonUpgrades
            let targetIds = targetCards.map(\.id)
            let expectedCoins = safeOnly ? latestAnalysis.bulkRefund : latestAnalysis.nonUpgradeRefund
            guard !targetIds.isEmpty else { return }
            let ok = await store.salvageCards(targetIds)
            if ok {
                onActionVfx(.salvage(count: targetIds.count, coins: expectedCoins))
            }
        }
    }
}

/// Leaf view isolating the 11-step coin roll-up animation so 28ms ticks re-render only this label.
private struct SalvageRollingRefundView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let targetRefund: Int
    let emphasize: Bool

    @State private var rollProgress: Double = 0

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let displayedRefund = Int((Double(targetRefund) * rollProgress).rounded())
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        Text("+\(GameFormatting.formatCompact(displayedRefund))")
            .font(.system(size: 20, weight: .black))
            .foregroundStyle(tokens.prismAmberInk)
            .contentTransition(.numericText(countsDown: false))
            .monospacedDigit()
            .scaleEffect(emphasize ? 1.05 : 1.0)
            .animation(bouncy, value: emphasize)
            .task {
                guard animateEnabled else {
                    rollProgress = 1.0
                    return
                }
                rollProgress = 0
                let steps = 11
                for step in 1...steps {
                    try? await Task.sleep(nanoseconds: 28_000_000)
                    guard !Task.isCancelled else { return }
                    let t = Double(step) / Double(steps)
                    let eased = 1.0 - pow(1.0 - t, 3.0)
                    // Set without a transaction: the stepped roll is the motion, and a spring per step
                    // on top of the text's numeric transition would smear the digits.
                    rollProgress = eased
                }
                rollProgress = 1.0
            }
    }
}

private struct SalvageMiniChipPill: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let card: GameCardInfo
    let isCoated: Bool
    let isMergePair: Bool
    let keptPreview: Bool
    let dangerHighlight: Bool

    private var editionColor: Color {
        GameFormatting.editionAccent(card.edition, uncoated: tokens.border, tokens: tokens)
    }

    var body: some View {
        let borderColor: Color = {
            if keptPreview { return tokens.success.opacity(0.45) }
            if dangerHighlight { return tokens.danger.opacity(0.55) }
            if isCoated { return editionColor.opacity(0.55) }
            if isMergePair { return tokens.prismAmber.opacity(0.45) }
            return tokens.border
        }()

        HStack(spacing: 4) {
            if keptPreview {
                Image(systemName: "shield.fill")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(tokens.success)
            } else if isCoated {
                Circle()
                    .fill(editionColor)
                    .frame(width: 5.5, height: 5.5)
            }

            Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.mutedForeground)

            Text(GameFormatting.cardName(card, l10n: l10n))
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)

            if isMergePair {
                Text("2/3")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(dangerHighlight ? tokens.dangerSoft : tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(borderColor, lineWidth: 0.9)
        )
    }
}

// MARK: - Dialog 2: Lossy 3-to-1 Merge Confirmation

private struct LossyMergeConfirmDialogCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let candidate: GameFormatting.MergeCandidate
    var store: GameStore
    let state: GameStateInfo
    let onDismiss: () -> Void
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void

    @State private var revealed = false
    @State private var confirmHovered = false

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let analysis = store.loadoutAnalysis(for: state)
        let liveMerge = analysis.mergeGroup
        let activeCandidate = (liveMerge?.cardIds == candidate.cardIds ? liveMerge : nil) ?? candidate
        let isStillLossy = activeCandidate.powerDelta < 0
        let shouldDismiss = !analysis.isPending
            && (liveMerge?.cardIds != candidate.cardIds || (liveMerge?.powerDelta ?? 0) >= 0)
        let schoolColor = GameFormatting.schoolColor(activeCandidate.school, tokens: tokens)
        let schoolInk = GameFormatting.schoolTextColor(activeCandidate.school, tokens: tokens)
        let schoolName = GameFormatting.schoolName(activeCandidate.school, l10n: l10n)
        let equippedIds = Set(state.slots.compactMap { $0?.id })
        let sourceCards = activeCandidate.cardIds.compactMap { id in
            state.cards.first { $0.id == id }
        }
        let forgedEdition = GameFormatting.forgedMergeEdition(for: sourceCards)
        let lossAmount = max(0, -activeCandidate.powerDelta)
        let beforePower = state.power
        let afterPower = max(0, state.power - lossAmount)
        let costLine: String = {
            if activeCandidate.needMaterial > 0 {
                let matName = l10n.lookup("game.mat.\(activeCandidate.materialKey)") ?? activeCandidate.materialKey
                return l10n.tr(
                    "game.balatro.mergeCost",
                    GameFormatting.formatCompact(activeCandidate.needCompute),
                    GameFormatting.formatCompact(activeCandidate.needMaterial),
                    matName
                )
            }
            return l10n.tr("game.balatro.mergeCostCoins", GameFormatting.formatCompact(activeCandidate.needCompute))
        }()
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        GameConfirmCardChrome(accent: tokens.danger, onClose: onDismiss, closeDisabled: store.busy) {
            VStack(alignment: .leading, spacing: 14) {
                // Header
                HStack(alignment: .center, spacing: 12) {
                    GameConfirmEmblem(
                        systemImage: "exclamationmark.triangle.fill",
                        accent: tokens.danger,
                        secondaryAccent: tokens.prismAmber,
                        spinOnAppear: false,
                        shakeOnAppear: true
                    )

                    VStack(alignment: .leading, spacing: 4) {
                        Text(l10n.tr("game.balatro.mergeLossTitle"))
                            .font(.system(size: 15.5, weight: .black))
                            .foregroundStyle(tokens.foreground)

                        HStack(spacing: 6) {
                            Text(l10n.tr("game.merge.formula", schoolName, "\(activeCandidate.tier)", "\(activeCandidate.tier + 1)"))
                                .font(.system(size: 10.5, weight: .bold))
                                .foregroundStyle(schoolInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(schoolColor.opacity(0.14)))
                                .overlay(Capsule().strokeBorder(schoolColor.opacity(0.32), lineWidth: 0.8))

                            Text(costLine)
                                .font(.system(size: 10.5))
                                .foregroundStyle(tokens.mutedForeground)
                                .lineLimit(1)
                        }
                    }
                    .padding(.trailing, 20)
                }

                // Visual 3 -> 1 Forge Preview + Power Drop Meter
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 8) {
                        // 3 Source Chips
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(sourceCards.enumerated()), id: \.element.id) { idx, card in
                                let isEquipped = equippedIds.contains(card.id)
                                HStack(spacing: 5) {
                                    Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                                        .font(.system(size: 9, weight: .bold))
                                        .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.mutedForeground)
                                    Text(GameFormatting.cardName(card, l10n: l10n))
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(tokens.foreground)
                                        .lineLimit(1)
                                    if card.edition != "none" {
                                        GameFormatting.editionText(card.edition, short: true, l10n: l10n)
                                            .font(.system(size: 8.5, weight: .bold))
                                            .foregroundStyle(editionInk(card.edition))
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 2)
                                    if isEquipped {
                                        Text(l10n.tr("game.merge.equippedTag"))
                                            .font(.system(size: 8.5, weight: .bold))
                                            .foregroundStyle(tokens.danger)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(tokens.dangerSoft))
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4.5)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(confirmHovered ? tokens.dangerSoft : tokens.surface1)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(
                                            confirmHovered
                                                ? tokens.danger.opacity(0.5)
                                                : (isEquipped ? tokens.danger.opacity(0.32) : tokens.border),
                                            lineWidth: 0.85
                                        )
                                )
                                .opacity(revealed ? 1 : 0)
                                .offset(x: revealed ? 0 : -8)
                                .animation(
                                    animateEnabled ? bouncy?.delay(Double(idx) * 0.045) : nil,
                                    value: revealed
                                )
                                .animation(micro, value: confirmHovered)
                            }
                        }
                        .frame(maxWidth: .infinity)

                        Image(systemName: "arrow.right")
                            .font(.system(size: 13, weight: .black))
                            .foregroundStyle(tokens.prismAmberInk)
                            .scaleEffect(revealed ? 1.0 : 0.6)
                            .animation(animateEnabled ? bouncy?.delay(0.14) : nil, value: revealed)

                        // Forged Result Chip Preview
                        VStack(alignment: .leading, spacing: 4) {
                            Text(l10n.tr("game.merge.forgedTag"))
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(tokens.prismAmberInk)
                            Text(GameFormatting.tierLabel(activeCandidate.tier + 1, l10n: l10n))
                                .font(.system(size: 16, weight: .black))
                                .foregroundStyle(tokens.foreground)
                            Text(schoolName)
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(schoolInk)
                                .lineLimit(1)
                            if forgedEdition != "none" {
                                let forgedAccent = editionAccent(forgedEdition)
                                let forgedInk = editionInk(forgedEdition)
                                GameFormatting.editionText(forgedEdition, short: true, l10n: l10n)
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(forgedInk)
                                    .padding(.horizontal, 5.5)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(forgedAccent.opacity(0.14)))
                                    .lineLimit(1)
                            }
                        }
                        .padding(9)
                        .frame(width: 96, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(
                                    LinearGradient(
                                        colors: [tokens.prismIris.opacity(0.16), tokens.surface1],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    )
                                )
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(tokens.prismAmber.opacity(0.55), lineWidth: 1)
                        )
                        .scaleEffect(revealed ? 1.0 : 0.88)
                        .opacity(revealed ? 1 : 0)
                        .animation(animateEnabled ? bouncy?.delay(0.16) : nil, value: revealed)
                    }

                    Rectangle()
                        .fill(tokens.borderEtched)
                        .frame(height: 1)

                    // Power Impact Bar
                    HStack(spacing: 8) {
                        Text(l10n.tr("game.merge.powerImpact"))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)

                        Spacer(minLength: 4)

                        HStack(spacing: 5) {
                            Text(GameFormatting.formatCompact(beforePower))
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(tokens.secondaryForeground)
                                .monospacedDigit()
                            Image(systemName: "arrow.right")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(tokens.mutedForeground)
                            Text(GameFormatting.formatCompact(afterPower))
                                .font(.system(size: 12, weight: .black))
                                .foregroundStyle(tokens.danger)
                                .monospacedDigit()
                        }

                        Text("-\(GameFormatting.formatCompact(lossAmount))")
                            .font(.system(size: 11.5, weight: .black))
                            .foregroundStyle(tokens.danger)
                            .monospacedDigit()
                            .padding(.horizontal, 7.5)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(tokens.dangerSoft))
                            .overlay(Capsule().strokeBorder(tokens.danger.opacity(0.45), lineWidth: 0.9))
                            .scaleEffect(confirmHovered ? 1.06 : 1.0)
                            .animation(bouncy, value: confirmHovered)
                    }
                }
                .padding(12)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface2))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(
                            confirmHovered ? tokens.danger.opacity(0.45) : tokens.borderEtched,
                            lineWidth: 1
                        )
                )

                // Warning copy
                Text(l10n.tr("game.balatro.mergeLossMessage", GameFormatting.formatCompact(lossAmount)))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)

                // Footer buttons
                HStack(spacing: 8) {
                    GameConfirmSecondaryButton(
                        title: l10n.tr("game.balatro.mergeLossCancel"),
                        disabled: store.busy,
                        action: onDismiss
                    )
                    .keyboardShortcut(.cancelAction)

                    GameConfirmDestructiveButton(
                        title: l10n.tr("game.balatro.mergeLossConfirm"),
                        icon: "bolt.trianglebadge.exclamationmark.fill",
                        disabled: store.busy || !activeCandidate.canAfford || !isStillLossy,
                        onHoverChanged: { hovering in
                            withAnimation(micro) { confirmHovered = hovering }
                        }
                    ) {
                        performMerge()
                    }
                }
                .padding(.top, 2)
            }
        }
        .onChange(of: shouldDismiss, initial: true) { _, dismiss in
            if dismiss { onDismiss() }
        }
        .onAppear {
            revealed = true
        }
    }

    private func editionAccent(_ edition: String) -> Color {
        GameFormatting.editionAccent(edition, uncoated: tokens.prismIris, tokens: tokens)
    }

    private func editionInk(_ edition: String) -> Color {
        GameFormatting.editionTextColor(edition, uncoated: tokens.prismIris, tokens: tokens)
    }

    private func performMerge() {
        // The state may have moved on while the modal was open.
        guard !store.busy, let latest = store.state else {
            onDismiss()
            return
        }
        onDismiss()
        Task {
            let current = store.state ?? latest
            let latestAnalysis = await store.resolveLoadoutAnalysis(for: current)
            guard !store.busy,
                  store.state?.heroDisplayTag == current.heroDisplayTag,
                  store.state?.revision == current.revision,
                  let latestMerge = latestAnalysis.mergeGroup,
                  latestMerge.cardIds == candidate.cardIds,
                  latestMerge.canAfford,
                  latestMerge.powerDelta < 0
            else { return }
            let school = latestMerge.school
            let fromTier = latestMerge.tier
            let cardIds = latestMerge.cardIds
            let powerBefore = store.state?.power ?? 0
            let ok = await store.send("merge", args: [
                "cardIds": .array(cardIds.map(JSONValue.string)),
            ])
            if ok {
                store.pulseForgedCard(school: school, tier: fromTier + 1, powerBefore: powerBefore)
                onActionVfx(.merge(school: school, fromTier: fromTier, toTier: fromTier + 1))
            }
        }
    }
}

// MARK: - Modal Action Buttons (all interactive states)

private struct GameConfirmDestructiveButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let title: String
    let icon: String
    let disabled: Bool
    var onHoverChanged: ((Bool) -> Void)? = nil
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .bold))
                Text(title)
                    .font(.system(size: 12, weight: .bold))
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)
            }
            .foregroundStyle(GameInk.onDanger(tokens))
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 12)
            .padding(.vertical, 8.5)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(hovered ? tokens.danger.opacity(0.90) : tokens.danger)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(
                        hovered ? tokens.specular.opacity(0.7) : tokens.danger.opacity(0.8),
                        lineWidth: 0.9
                    )
            )
            .shadow(
                color: hovered ? tokens.danger.opacity(tokens.palette.isDark ? 0.34 : 0.24) : Color.clear,
                radius: hovered ? 8 : 0,
                y: hovered ? 2 : 0
            )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.48 : 1)
        .onHover { isHovering in
            let next = isHovering && !disabled
            withAnimation(micro) { hovered = next }
            onHoverChanged?(next)
        }
    }
}

private struct GameConfirmAmberButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let title: String
    let badge: String
    let icon: String
    let disabled: Bool
    var onHoverChanged: ((Bool) -> Void)? = nil
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(title)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .monospacedDigit()
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(badge)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(tokens.surface1.opacity(0.85)))
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 12)
            .padding(.vertical, 8.5)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(tokens.prismAmber.opacity(hovered ? 0.22 : 0.13))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(
                        tokens.prismAmber.opacity(hovered ? 0.72 : 0.45),
                        lineWidth: 1
                    )
            )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.48 : 1)
        .onHover { isHovering in
            let next = isHovering && !disabled
            withAnimation(micro) { hovered = next }
            onHoverChanged?(next)
        }
    }
}

private struct GameConfirmSecondaryButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let title: String
    let disabled: Bool
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        let micro = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .frame(minWidth: 88)
                .padding(.horizontal, 14)
                .padding(.vertical, 8.5)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(hovered ? tokens.surface3 : tokens.surface2)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(hovered ? tokens.borderStrong : tokens.border, lineWidth: 0.9)
                )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.48 : 1)
        .onHover { isHovering in
            withAnimation(micro) { hovered = isHovering && !disabled }
        }
    }
}

// MARK: - Window-Level One-Shot Celebration Overlay (Salvage & Forge VFX)

/// Bounded one-shot arcade particle burst and floating feedback pill after Salvage or 3-to-1 Merge.
/// Honors `PrismEnergyPolicy`, `prismMotionTier`, and `accessibilityReduceMotion`, stopping cleanly
/// after 0.95s with zero idle CPU usage.
struct GameActionVfxOverlay: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let event: GameActionVfxEvent
    let onFinished: () -> Void

    @State private var burstOrigin = Date()
    @State private var burstDone = false
    @State private var toastVisible = false
    @State private var toastLifted = false

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    private var burstFPS: Int {
        GameFormatting.burstFPS(motionTier: motionTier, reduceMotion: reduceMotion)
    }

    var body: some View {
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let gentle = PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)
        let activeFPS = burstFPS

        ZStack(alignment: .top) {
            if activeFPS > 0 && !burstDone {
                TimelineView(.animation(minimumInterval: 1.0 / Double(activeFPS), paused: burstDone)) { timeline in
                    let elapsed = max(0, timeline.date.timeIntervalSince(burstOrigin))
                    GameActionBurstCanvas(
                        elapsed: elapsed,
                        big: isBigBurst,
                        ring: toastAccent,
                        palette: burstPalette
                    )
                    .onChange(of: elapsed >= 0.95) { _, finished in
                        if finished { burstDone = true }
                    }
                }
            }

            toastPill
                .padding(.top, 56)
                .scaleEffect(toastVisible ? 1.0 : 0.84)
                .offset(y: toastLifted ? -14 : (toastVisible ? 0 : 10))
                .opacity(toastVisible ? 1 : 0)
                .animation(bouncy, value: toastVisible)
                .animation(gentle, value: toastLifted)
        }
        .allowsHitTesting(false)
        .task(id: event.id) {
            burstOrigin = Date()
            burstDone = burstFPS <= 0
            toastLifted = false
            toastVisible = true
            try? await Task.sleep(nanoseconds: event.holdNanos)
            guard !Task.isCancelled else { return }
            toastLifted = true
            toastVisible = false
            try? await Task.sleep(nanoseconds: 260_000_000)
            guard !Task.isCancelled else { return }
            onFinished()
        }
    }

    private var isBigBurst: Bool {
        switch event.kind {
        case .merge, .chapterClear: true
        case .packDust(.shards(_, _, let starUps, _, _)): starUps > 0
        case .salvage, .levelUp, .packDust: false
        }
    }

    private var toastAccent: Color {
        switch event.kind {
        case .salvage: tokens.prismAmber
        case .merge: tokens.prismIris
        case .chapterClear: tokens.success
        case .levelUp: tokens.prismCobalt
        case .packDust(.refund): tokens.prismAmber
        case .packDust: tokens.prismIris
        }
    }

    private var burstPalette: [Color] {
        switch event.kind {
        case .salvage: [tokens.prismAmber, tokens.success, tokens.prismAmber, tokens.prismCoral]
        case .merge: [tokens.prismIris, tokens.prismAmber, tokens.prismCobalt, tokens.prismCoral]
        case .chapterClear: [tokens.success, tokens.prismAmber, tokens.prismCobalt, tokens.prismIris, tokens.prismCoral]
        case .levelUp: [tokens.prismCobalt, tokens.prismIris, tokens.success, tokens.prismCobalt]
        case .packDust(.refund): [tokens.prismAmber, tokens.success, tokens.prismAmber, tokens.prismCoral]
        case .packDust: [tokens.prismIris, tokens.prismCobalt, tokens.prismAmber, tokens.prismIris]
        }
    }

    @ViewBuilder
    private var toastPill: some View {
        HStack(spacing: 8) {
            switch event.kind {
            case .salvage(let count, let coins):
                Image(systemName: "arrow.3.trianglepath")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(l10n.tr("game.vfx.salvageToast", "\(count)", GameFormatting.formatCompact(coins)))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .monospacedDigit()
            case .merge(let school, let fromTier, let toTier):
                Image(systemName: "sparkles")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismIris)
                Text(l10n.tr(
                    "game.vfx.mergeToast",
                    GameFormatting.schoolName(school, l10n: l10n),
                    "\(fromTier)",
                    "\(toTier)"
                ))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.foreground)
                .monospacedDigit()
            case .chapterClear(let chapter):
                Image(systemName: "trophy.fill")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                VStack(alignment: .leading, spacing: 1) {
                    Text(l10n.tr("game.vfx.chapterClearToast", "\(chapter)"))
                        .font(.system(size: 13, weight: .heavy))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr("game.vfx.chapterClearDetail", "\(chapter * 15)"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                }
            case .levelUp(let level):
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismCobalt)
                Text(l10n.tr("game.vfx.levelUpToast", "\(level)"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .monospacedDigit()
            case .packDust(.shards(let defId, let stars, let starUps, let shards, let need)):
                let name = GameFormatting.cardDefName(defId, l10n: l10n)
                Image(systemName: starUps > 0 ? "star.fill" : "sparkles")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(starUps > 0 ? tokens.prismAmberInk : tokens.prismIris)
                Text(
                    starUps > 0
                        ? l10n.tr("game.vfx.dustStarToast", name, "\(stars)")
                        : l10n.tr("game.vfx.dustShardToast", name, "\(GamePackDustTarget.bonusShards)", "\(shards)", "\(need)")
                )
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.foreground)
                .monospacedDigit()
            case .packDust(.refund(let coins)):
                Image(systemName: "checkmark.seal.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(l10n.tr("game.vfx.dustRefundToast", GameFormatting.formatCompact(coins)))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .monospacedDigit()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Capsule().fill(tokens.surface1))
        .overlay(
            Capsule().strokeBorder(toastAccent.opacity(0.65), lineWidth: 1.2)
        )
        .shadow(
            color: tokens.palette.isDark
                ? tokens.background.opacity(0.65)
                : tokens.foreground.opacity(0.14),
            radius: 14,
            y: 6
        )
        .shadow(color: toastAccent.opacity(0.22), radius: 10)
    }
}

/// Deterministic one-shot pixel spark & shockwave burst (0.95s lifetime, 0 idle CPU).
private struct GameActionBurstCanvas: View {
    let elapsed: Double
    /// Merges and chapter clears burst wider, higher and lighter than a salvage or a level-up.
    let big: Bool
    let ring: Color
    let palette: [Color]

    var body: some View {
        Canvas { context, size in
            let progress = min(1.0, max(0.0, elapsed / 0.95))
            guard progress < 1.0 else { return }

            let cx = size.width * 0.5
            let cy = big ? min(size.height * 0.34, 210.0) : 74.0

            // Expanding crisp shockwave ring
            let ringProgress = min(1.0, progress * 1.45)
            let ringRadius = CGFloat(14.0 + (big ? 110.0 : 86.0) * (1.0 - pow(1.0 - ringProgress, 2.4)))
            let ringAlpha = max(0.0, (1.0 - ringProgress) * 0.55)
            if ringAlpha > 0.01 {
                let ringRect = CGRect(
                    x: cx - ringRadius,
                    y: cy - ringRadius * 0.78,
                    width: ringRadius * 2,
                    height: ringRadius * 1.56
                )
                context.stroke(
                    Path(ellipseIn: ringRect),
                    with: .color(ring.opacity(ringAlpha)),
                    lineWidth: CGFloat(max(0.8, 2.2 * (1.0 - ringProgress)))
                )
            }

            let count = 24
            for i in 0..<count {
                let angle = (Double(i) / Double(count)) * .pi * 2.0 + Double(i % 3) * 0.17
                let speed = (big ? 96.0 : 78.0) + Double((i * 41) % 108)
                let dist = speed * (1.0 - pow(1.0 - progress, 2.3))
                let gravity = (big ? 24.0 : 62.0) * progress * progress
                let x = cx + cos(angle) * dist
                let y = cy + sin(angle) * dist * 0.68 + gravity
                let alpha = max(0.0, (1.0 - progress) * 0.92)
                let side = CGFloat(3.4 + Double(i % 3) * 1.5) * CGFloat(1.0 - progress * 0.35)

                if big && i.isMultiple(of: 2) {
                    // Diamond prism shard
                    var diamond = Path()
                    diamond.move(to: CGPoint(x: x, y: y - side))
                    diamond.addLine(to: CGPoint(x: x + side * 0.75, y: y))
                    diamond.addLine(to: CGPoint(x: x, y: y + side))
                    diamond.addLine(to: CGPoint(x: x - side * 0.75, y: y))
                    diamond.closeSubpath()
                    context.fill(diamond, with: .color(palette[i % palette.count].opacity(alpha)))
                } else {
                    // Pixel spark / coin glint
                    let rect = CGRect(x: x - side * 0.5, y: y - side * 0.5, width: side, height: side)
                    context.fill(Path(rect), with: .color(palette[i % palette.count].opacity(alpha)))
                }
            }
        }
    }
}

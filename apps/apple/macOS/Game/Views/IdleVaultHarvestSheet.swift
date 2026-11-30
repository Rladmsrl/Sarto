import PrismDesign
import SartoProtocol
import SwiftUI

/// High-dopamine Idle Vault harvest celebration modal:
/// One-shot radial pixel-confetti burst (auto-stops after 1.15s, 0 idle CPU), animated rolling
/// counters, level-up celebration banner, and inline equip/salvage actions for dropped bonus chips.
struct IdleVaultHarvestSheet: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let report: GameReportInfo
    let onClose: () -> Void

    @State private var appeared = false
    @State private var burstOrigin = Date()
    @State private var burstDone = false
    @State private var handledCardIds: Set<String> = []

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    private var burstFPS: Int {
        GameFormatting.burstFPS(motionTier: motionTier, reduceMotion: reduceMotion)
    }

    private var totalCoins: Int {
        max(report.vaultCompute, report.compute)
    }

    private var totalXp: Int {
        max(report.vaultXp, report.xp)
    }

    private var durationMinutes: Int {
        max(
            report.vaultMinutes,
            report.activeMinutes + report.inactiveMinutes + report.offlineMinutes
        )
    }

    private var leveledUp: Bool {
        report.leveledUpTo > report.leveledUpFrom
    }

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let activeBurstFPS = burstFPS

        ZStack {
            tokens.background.ignoresSafeArea()

            // One-shot pixel confetti burst (honors PrismEnergyPolicy and stops at 1.15s; 0 idle overhead)
            if activeBurstFPS > 0 && !burstDone && (totalCoins > 0 || !report.claimedCards.isEmpty || leveledUp) {
                TimelineView(.animation(minimumInterval: 1.0 / Double(activeBurstFPS), paused: burstDone)) { timeline in
                    let elapsed = max(0, timeline.date.timeIntervalSince(burstOrigin))
                    HarvestBurstCanvas(
                        elapsed: elapsed,
                        amber: tokens.prismAmber,
                        cobalt: tokens.prismCobalt,
                        iris: tokens.prismIris,
                        success: tokens.success
                    )
                    .allowsHitTesting(false)
                    .onChange(of: elapsed >= 1.15) { _, finished in
                        if finished { burstDone = true }
                    }
                }
            }

            VStack(spacing: 14) {
                // Hero chest header
                VStack(spacing: 6) {
                    ZStack {
                        Circle()
                            .fill(tokens.prismAmber.opacity(0.18))
                            .frame(width: 56, height: 56)
                            .scaleEffect(appeared ? 1.0 : 0.65)
                        Circle()
                            .strokeBorder(tokens.prismAmber.opacity(0.55), lineWidth: 1.4)
                            .frame(width: 56, height: 56)
                            .scaleEffect(appeared ? 1.0 : 0.72)
                        Image(systemName: "shippingbox.fill")
                            .font(.system(size: 26))
                            .foregroundStyle(tokens.prismAmberInk)
                            .scaleEffect(appeared ? 1.0 : 0.5)
                    }
                    .animation(bounce, value: appeared)

                    Text(l10n.tr("game.vault.harvestTitle"))
                        .font(.system(size: 17, weight: .black))
                        .foregroundStyle(tokens.foreground)

                    Text(
                        durationMinutes > 0
                            ? l10n.tr(
                                "game.vault.harvestSubtitle",
                                GameFormatting.formatVaultMinutes(durationMinutes, l10n: l10n)
                            )
                            : l10n.tr("game.vault.harvestEmptySub")
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.secondaryForeground)
                }

                // Level-up celebration banner
                if leveledUp {
                    HStack(spacing: 8) {
                        Image(systemName: "party.popper.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(GameInk.onAmber(tokens))
                        Text(l10n.tr("game.vault.levelUpBanner", "\(report.leveledUpFrom)", "\(report.leveledUpTo)"))
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(GameInk.onAmber(tokens))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(LinearGradient(
                                colors: [tokens.prismAmber, tokens.prismCoral],
                                startPoint: .leading,
                                endPoint: .trailing
                            ))
                    )
                    .scaleEffect(appeared ? 1.0 : 0.9)
                    .animation(bounce, value: appeared)
                }

                // 4-metric rolling reward grid isolated in its own leaf view (avoids re-rendering chip rows 14×)
                HarvestMetricGridView(
                    reportId: report.id,
                    totalCoins: totalCoins,
                    totalXp: totalXp,
                    kills: report.kills,
                    stagesCleared: report.stagesCleared,
                    animateEnabled: animateEnabled
                )

                // Bonus chips dropped from the vault — equip or salvage inline!
                let liveCards = report.claimedCards.filter { card in
                    !handledCardIds.contains(card.id) && state.cards.contains(where: { $0.id == card.id })
                }
                if !liveCards.isEmpty {
                    VStack(alignment: .leading, spacing: 7) {
                        Text(l10n.tr("game.vault.bonusChipsHeader"))
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(tokens.secondaryForeground)

                        VStack(spacing: 6) {
                            ForEach(liveCards) { card in
                                claimedChipRow(card)
                            }
                        }
                    }
                    .padding(11)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface2))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                    )
                }

                GameActionButton(
                    title: l10n.tr("game.vault.doneBtn"),
                    prominent: true,
                    disabled: false
                ) {
                    onClose()
                }
                .keyboardShortcut(.defaultAction)
                .padding(.top, 2)
            }
            .padding(20)
        }
        .frame(width: 520)
        .onExitCommand { onClose() }
        .onAppear {
            burstOrigin = Date()
            appeared = true
            if burstFPS <= 0 {
                burstDone = true
            }
        }
    }

    private func claimedChipRow(_ card: GameCardInfo) -> some View {
        let sim = store.memoizedSim("equip:\(card.id)", in: state) {
            GameFormatting.simulateEquipDelta(in: state, card: card)
        }
        let positive = sim.delta > 0

        return HStack(spacing: 8) {
            Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(tokens.surface1))

            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 5) {
                    Text(GameFormatting.cardName(card, l10n: l10n))
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    if card.edition != "none" {
                        GameFormatting.editionText(card.edition, short: false, l10n: l10n)
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(tokens.prismIris)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.prismIris.opacity(0.13)))
                    }
                }
                Text(GameFormatting.effectPillText(card, l10n: l10n))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
            }

            Spacer(minLength: 4)

            Button {
                Task {
                    let ok = await store.send("equipCard", args: [
                        "cardId": .string(card.id),
                        "slot": .number(Double(sim.targetSlot)),
                    ])
                    if ok { _ = handledCardIds.insert(card.id) }
                }
            } label: {
                Text(positive
                    ? l10n.tr("game.vault.equipNow", GameFormatting.formatCompact(sim.delta))
                    : l10n.tr("game.vault.equipBench"))
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(positive ? GameInk.onSuccess(tokens) : tokens.foreground)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(positive ? tokens.success : tokens.surface1)
                    )
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy)

            Button {
                Task {
                    let ok = await store.send("salvageCard", args: ["cardId": .string(card.id)])
                    if ok { _ = handledCardIds.insert(card.id) }
                }
            } label: {
                Text(l10n.tr("game.vault.salvageNow", GameFormatting.formatCompact(card.salvageValue)))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(tokens.prismAmber.opacity(0.14))
                    )
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface1))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))
    }
}

/// Leaf view owning the 0.52s number roll-up task (auto-cancelled on dismiss, isolated from chip rows).
private struct HarvestMetricGridView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let reportId: String
    let totalCoins: Int
    let totalXp: Int
    let kills: Int
    let stagesCleared: Int
    let animateEnabled: Bool

    @State private var rollProgress: Double = 0

    private func scaled(_ value: Int) -> String {
        GameFormatting.formatCompact(Int((Double(value) * rollProgress).rounded()))
    }

    var body: some View {
        HStack(spacing: 8) {
            metricTile(
                symbol: "dollarsign.circle.fill",
                value: "+\(scaled(totalCoins))",
                label: l10n.tr("game.vault.statCoins"),
                accent: tokens.prismAmber,
                ink: tokens.prismAmberInk,
                featured: true
            )
            metricTile(
                symbol: "bolt.fill",
                value: "+\(scaled(totalXp))",
                label: l10n.tr("game.vault.statXp"),
                accent: tokens.prismCobalt,
                featured: false
            )
            metricTile(
                symbol: "scope",
                value: scaled(kills),
                label: l10n.tr("game.vault.statKills"),
                accent: tokens.prismIris,
                featured: false
            )
            metricTile(
                symbol: "flag.fill",
                value: scaled(stagesCleared),
                label: l10n.tr("game.vault.statStages"),
                accent: tokens.success,
                featured: false
            )
        }
        .task(id: reportId) {
            guard animateEnabled else {
                rollProgress = 1.0
                return
            }
            rollProgress = 0
            let steps = 14
            for step in 1...steps {
                try? await Task.sleep(nanoseconds: 34_000_000)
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

    private func metricTile(
        symbol: String,
        value: String,
        label: String,
        accent: Color,
        ink: Color? = nil,
        featured: Bool
    ) -> some View {
        let fg = ink ?? accent
        return VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(fg)
            Text(value)
                .font(.system(size: featured ? 18 : 15, weight: .black))
                .foregroundStyle(fg)
                .contentTransition(.numericText(countsDown: false))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(label)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(tokens.mutedForeground)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(featured ? accent.opacity(0.12) : tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(featured ? accent.opacity(0.5) : tokens.borderEtched, lineWidth: featured ? 1.2 : 0.9)
        )
    }
}

/// Deterministic radial pixel-confetti sparkler that runs for 1.15s and then halts cleanly.
private struct HarvestBurstCanvas: View {
    let elapsed: Double
    let amber: Color
    let cobalt: Color
    let iris: Color
    let success: Color

    var body: some View {
        Canvas { context, size in
            let progress = min(1.0, max(0.0, elapsed / 1.15))
            guard progress < 1.0 else { return }
            let cx = size.width * 0.5
            let cy = 54.0
            let palette = [amber, cobalt, iris, success]
            let count = 26
            for i in 0..<count {
                let angle = (Double(i) / Double(count)) * .pi * 2.0 + Double(i % 3) * 0.14
                let speed = 85.0 + Double((i * 37) % 120)
                let dist = speed * (1.0 - pow(1.0 - progress, 2.2))
                let gravity = 58.0 * progress * progress
                let x = cx + cos(angle) * dist
                let y = cy + sin(angle) * dist * 0.72 + gravity
                let alpha = max(0.0, (1.0 - progress) * 0.92)
                let side = CGFloat(3.5 + Double(i % 3) * 1.4) * CGFloat(1.0 - progress * 0.35)
                let rect = CGRect(x: x - side * 0.5, y: y - side * 0.5, width: side, height: side)
                context.fill(Path(rect), with: .color(palette[i % palette.count].opacity(alpha)))
            }
        }
    }
}

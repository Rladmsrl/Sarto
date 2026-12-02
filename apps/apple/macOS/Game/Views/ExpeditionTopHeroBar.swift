import PrismDesign
import SartoProtocol
import SwiftUI

/// Unified compact console header bar:
/// Hero avatar + level (+ 2× Overdrive badge) | 2-tab switcher | Prominent Idle Vault Harvest pill | Animated Coins + formula pill.
struct ExpeditionTopHeroBar: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var store: GameStore
    let state: GameStateInfo
    var animator: BalatroScoringAnimator
    @Binding var tab: ExpeditionWindowView.SectionTab
    let onHarvestVault: () -> Void

    var body: some View {
        let onFire = state.power >= state.stageRequired

        HStack(spacing: 9) {
            // Left: Hero identity + Overdrive badge + 2-tab switcher
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    GameHeroSpriteView(avatar: state.heroAvatar, boxSize: 20)
                        .frame(width: 24, height: 26)
                        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.surface2))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))

                    Text(state.heroName)
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Text(l10n.tr("game.hero.level", "\(state.level)"))
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(tokens.prismAmberInk)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                        .fixedSize()

                    if state.vault.overdrive {
                        Text("\(Image(systemName: "bolt.fill")) \(l10n.tr("game.vault.overdriveTag"))")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.success)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.successSoft))
                            .fixedSize()
                            .help(l10n.tr("game.vault.overdriveHelp"))
                    }

                    if !state.codex.entries.isEmpty {
                        let multText = String(format: "%.2f", state.codex.starMultiplier)
                        Text("\(Image(systemName: "book.closed.fill")) \(l10n.tr("game.codex.heroPill", "\(state.codex.discoveredCount)", "\(state.codex.totalCards)", multText))")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.prismIris)
                            .monospacedDigit()
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismIris.opacity(0.13)))
                            .fixedSize()
                            .help(l10n.tr(
                                "game.codex.heroTooltip",
                                "\(state.codex.discoveredCount)",
                                "\(state.codex.totalCards)",
                                "\(state.codex.totalStars)",
                                "\(state.codex.maxStars)",
                                multText
                            ))
                    }
                }
                .help(heroProfileTooltip)

                segmentedModePicker
                    .fixedSize()
            }
            .layoutPriority(0)

            Spacer(minLength: 6)

            // Right: Idle Vault Harvest Pill + Animated Coins + Formula Capsule
            HStack(spacing: 7) {
                idleVaultPill
                    .fixedSize()

                TopBarCoinBadge(store: store, compute: state.compute)
                    .fixedSize()

                TopBarFormulaCapsule(state: state, animator: animator, onFire: onFire)
                    .fixedSize()
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(tokens.surface1)
        .overlay(alignment: .bottom) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
    }

    private var idleVaultPill: some View {
        let vault = state.vault
        let fillFraction = min(1.0, max(0.0, Double(vault.minutes) / Double(max(1, vault.capMinutes))))
        let hasLoot = vault.compute > 0 || vault.xp > 0 || vault.bonusChips > 0
            || state.pendingReport.kills > 0 || state.pendingReport.compute > 0
        let prominent = vault.full || vault.compute >= 50 || vault.bonusChips > 0
        let duration = GameFormatting.formatVaultMinutes(vault.minutes, l10n: l10n)
        let vaultCoinsStr = GameFormatting.formatCompact(vault.compute)
        let label: String = {
            if vault.full { return l10n.tr("game.vault.pillFull", vaultCoinsStr) }
            if vault.compute > 0 { return l10n.tr("game.vault.pillReady", vaultCoinsStr) }
            return l10n.tr("game.vault.pillEmpty", duration)
        }()

        return Button(action: onHarvestVault) {
            HStack(spacing: 5) {
                ZStack {
                    Circle()
                        .stroke(
                            prominent ? GameInk.onAmber(tokens).opacity(0.28) : tokens.surface3,
                            lineWidth: 2
                        )
                    Circle()
                        .trim(from: 0, to: max(hasLoot ? 0.14 : 0.04, fillFraction))
                        .stroke(
                            prominent ? GameInk.onAmber(tokens) : tokens.prismAmber,
                            style: StrokeStyle(lineWidth: 2, lineCap: .round)
                        )
                        .rotationEffect(.degrees(-90))
                    Image(systemName: "shippingbox.fill")
                        .font(.system(size: 8))
                        .foregroundStyle(prominent ? GameInk.onAmber(tokens) : tokens.prismAmberInk)
                }
                .frame(width: 17, height: 17)

                Text(label)
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(prominent ? GameInk.onAmber(tokens) : tokens.prismAmberInk)
                    .monospacedDigit()
                    .lineLimit(1)

                if vault.bonusChips > 0 {
                    Text("+\(vault.bonusChips) \(Image(systemName: "rectangle.stack.fill"))")
                        .font(.system(size: 9.5, weight: .black))
                        .foregroundStyle(prominent ? GameInk.onAmber(tokens) : tokens.prismIris)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(
                Capsule().fill(prominent ? tokens.prismAmber : tokens.prismAmber.opacity(0.13))
            )
            .overlay(
                Capsule().strokeBorder(
                    tokens.prismAmber.opacity(prominent ? 0.95 : 0.45),
                    lineWidth: prominent ? 1.1 : 0.85
                )
            )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(store.busy)
        .help(l10n.tr(
            "game.vault.tooltip",
            duration,
            vaultCoinsStr,
            GameFormatting.formatCompact(vault.xp),
            GameFormatting.formatCompact(vault.coinsPerHour)
        ))
    }

    private var segmentedModePicker: some View {
        HStack(spacing: 2) {
            ForEach(Array(ExpeditionWindowView.SectionTab.allCases.enumerated()), id: \.element) { index, item in
                let active = tab == item
                Button {
                    tab = item
                } label: {
                    HStack(spacing: 4) {
                        Text(compactTabTitle(item))
                            .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                            .lineLimit(1)
                        if item == .loadout && state.todoCrate.pending > 0 {
                            Text("\(state.todoCrate.pending)")
                                .font(.system(size: 9.5, weight: .black))
                                .foregroundStyle(GameInk.onAmber(tokens))
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 0.5)
                                .background(Capsule().fill(tokens.prismAmber))
                        }
                    }
                    .foregroundStyle(active ? tokens.foreground : tokens.mutedForeground)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(active ? tokens.surface1 : Color.clear)
                            .shadow(color: active ? tokens.foreground.opacity(0.08) : Color.clear, radius: 2, y: 1)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(GamePressableButtonStyle())
                .keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(2.5)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))
    }

    private func compactTabTitle(_ item: ExpeditionWindowView.SectionTab) -> String {
        switch item {
        case .loadout:
            return l10n.tr("game.tab.buildShort")
        case .armory:
            return l10n.tr("game.tab.wingmenShort")
        }
    }

    private var heroProfileTooltip: String {
        let tag = state.heroTag.map { $0.isEmpty ? "" : " #\($0)" } ?? ""
        let status = l10n.tr("game.state.\(state.accountState)")
        let xpText = l10n.tr(
            "game.xp.progress",
            GameFormatting.formatCompact(state.xp),
            GameFormatting.formatCompact(state.xpNext)
        )
        return "\(state.heroName)\(tag) · \(l10n.tr("game.hero.level", "\(state.level)")) (\(xpText)) · \(status)"
    }
}

/// Leaf view isolating `store.coinBurstDelta/Token` animation ticks from `ExpeditionTopHeroBar.body`.
private struct TopBarCoinBadge: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let compute: Int

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let burst = store.coinBurstDelta

        HStack(spacing: 4) {
            Image(systemName: "dollarsign.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(tokens.prismAmberInk)
            Text(GameFormatting.formatCompact(compute))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.prismAmberInk)
                .contentTransition(.numericText(countsDown: false))
                .monospacedDigit()
        }
        .scaleEffect(burst != nil ? 1.12 : 1.0)
        .overlay(alignment: .bottom) {
            if let coinDelta = burst, coinDelta > 0 {
                Text("+\(GameFormatting.formatCompact(coinDelta))")
                    .font(.system(size: 9.5, weight: .black))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber))
                    .offset(y: 16)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(bounce, value: store.coinBurstToken)
        .animation(bounce, value: burst)
        .help(l10n.tr("game.stat.compute"))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(l10n.tr("game.a11y.coins", GameFormatting.formatCompact(compute)))
    }
}

/// Leaf view isolating 210 ms `BalatroScoringAnimator` ticks from `ExpeditionTopHeroBar.body`.
private struct TopBarFormulaCapsule: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let state: GameStateInfo
    var animator: BalatroScoringAnimator
    let onFire: Bool

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        HStack(spacing: 5) {
            formulaMetric(
                dot: tokens.prismCobalt,
                value: GameFormatting.formatCompact(animator.displayedChips),
                color: tokens.prismCobalt,
                popped: animator.chipsPop,
                bounce: bounce
            )
            Text("×")
                .font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(tokens.placeholder)
            formulaMetric(
                dot: tokens.danger,
                value: GameFormatting.formatMult(animator.displayedMult),
                color: tokens.danger,
                popped: animator.multPop,
                bounce: bounce
            )
            Text("=")
                .font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(tokens.placeholder)
            Text(GameFormatting.formatCompact(animator.displayedPower))
                .font(.system(size: 12.5, weight: .black))
                .foregroundStyle(onFire ? tokens.success : tokens.prismAmberInk)
                .contentTransition(.numericText(countsDown: false))
                .monospacedDigit()
                .scaleEffect(animator.powerPop ? 1.15 : 1.0)
                .animation(bounce, value: animator.powerPop)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Capsule().fill(tokens.surface2))
        .overlay(
            Capsule().strokeBorder(
                onFire ? tokens.success.opacity(0.45) : tokens.border,
                lineWidth: onFire ? 1.0 : 0.85
            )
        )
        .overlay(alignment: .bottom) {
            if let delta = animator.floatingPowerDelta, delta > 0 {
                Text("+\(GameFormatting.formatCompact(delta))")
                    .font(.system(size: 10, weight: .black))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(tokens.prismAmber))
                    .offset(y: 16)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(bounce, value: animator.floatingPowerDelta)
        .help(GameFormatting.powerBreakdownText(state, l10n: l10n))
    }

    private func formulaMetric(
        dot: Color,
        value: String,
        color: Color,
        popped: Bool,
        bounce: Animation?
    ) -> some View {
        HStack(spacing: 4) {
            Circle()
                .fill(dot)
                .frame(width: 5.5, height: 5.5)
            Text(value)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(color)
                .monospacedDigit()
        }
        .scaleEffect(popped ? 1.14 : 1.0)
        .animation(bounce, value: popped)
    }
}

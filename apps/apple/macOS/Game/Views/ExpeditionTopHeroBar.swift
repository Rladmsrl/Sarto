import PrismDesign
import SartoProtocol
import SwiftUI

/// Scheme B persistent left dashboard sidebar (214pt):
/// Hero card (identity, live animated Total Power with full formula popover, animated Coins) |
/// 5-page single-screen navigation (`⌘1`–`⌘5`) | Single canonical pinned Idle Vault card at bottom.
struct ExpeditionSidebarView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    var animator: BalatroScoringAnimator
    @Binding var tab: ExpeditionWindowView.SectionTab
    let onHarvestVault: () -> Void

    @State private var showFormulaPopover = false

    var body: some View {
        let onFire = !state.stuck && (state.bossReady ? state.power >= state.bossRequired : state.power >= state.stageRequired)

        VStack(alignment: .leading, spacing: 10) {
            heroSummaryCard(onFire: onFire)
            verticalNav
            Spacer(minLength: 6)
            idleVaultCard
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 12)
        .frame(width: 216)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(tokens.sidebar)
        .overlay(alignment: .trailing) {
            Rectangle().fill(tokens.borderEtched).frame(width: 1)
        }
    }

    // MARK: - Hero Summary Card

    private func heroSummaryCard(onFire: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                GameHeroSpriteView(avatar: state.heroAvatar, boxSize: 22)
                    .frame(width: 28, height: 30)
                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.surface2))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))

                VStack(alignment: .leading, spacing: 2.5) {
                    Text(state.heroName)
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    HStack(spacing: 4) {
                        Text(l10n.tr("game.hero.level", "\(state.level)"))
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                            .fixedSize()

                        if state.vault.overdrive {
                            Text("\(Image(systemName: "bolt.fill")) \(l10n.tr("game.vault.overdriveTag"))")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(tokens.success)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(tokens.successSoft))
                                .fixedSize()
                                .help(l10n.tr("game.vault.overdriveHelp"))
                        }
                    }
                }
                Spacer(minLength: 0)
            }
            .help(heroProfileTooltip)

            Button {
                showFormulaPopover.toggle()
            } label: {
                SidebarPowerReadout(state: state, animator: animator, onFire: onFire)
            }
            .buttonStyle(GamePressableButtonStyle())
            .popover(isPresented: $showFormulaPopover, arrowEdge: .trailing) {
                powerFormulaPopover
            }

            HStack(spacing: 4) {
                HStack(spacing: 4) {
                    Image(systemName: "dollarsign.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.prismAmberInk)
                    Text(l10n.tr("game.stat.compute"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                }
                Spacer(minLength: 4)
                SidebarCoinBadge(store: store, compute: state.compute)
            }
            .padding(.horizontal, 2)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
    }

    private var powerFormulaPopover: some View {
        let relicMult = state.relicMultiplier > 1.0
            ? state.relicMultiplier
            : GameFormatting.chapterRelicMultiplier(chapter: state.chapter)
        let codexMult = max(1.0, state.codexMultiplier)
        let tuningMult = max(1.0, state.tuningMultiplier)
        let bonusMult = relicMult * codexMult * tuningMult

        return VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(l10n.tr("game.power.formulaTitle"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                Spacer(minLength: 8)
                Text(GameFormatting.formatCompact(state.power))
                    .font(.system(size: 11.5, weight: .heavy))
                    .monospacedDigit()
                    .foregroundStyle(tokens.prismAmberInk)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
            }

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            formulaRow(
                label: l10n.tr("game.power.rowChips"),
                value: GameFormatting.formatCompact(state.chips),
                valueColor: tokens.prismCobalt
            )
            formulaRow(
                label: l10n.tr("game.power.rowMult"),
                value: GameFormatting.formatMult(state.mult),
                valueColor: tokens.danger
            )

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            formulaRow(
                label: l10n.tr("game.power.rowRelic", "\(state.chapter)"),
                value: String(format: "×%.2f", relicMult),
                valueColor: tokens.foreground
            )
            if !state.codex.entries.isEmpty {
                formulaRow(
                    label: l10n.tr("game.power.rowCodex", "\(state.codex.discoveredCount)", "\(state.codex.totalCards)"),
                    value: String(format: "×%.2f", codexMult),
                    valueColor: tokens.prismIris
                )
            }
            if let tuning = state.tuning {
                formulaRow(
                    label: l10n.tr("game.power.rowTuning", "\(tuning.level)"),
                    value: GameTuning.formatMultiplier(tuningMult),
                    valueColor: tokens.prismAmberInk
                )
            }

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            HStack {
                Text(
                    bonusMult > 1.005
                        ? "\(GameFormatting.formatCompact(state.chips)) × \(GameFormatting.formatMult(state.mult)) × \(String(format: "%.2f", bonusMult))"
                        : "\(GameFormatting.formatCompact(state.chips)) × \(GameFormatting.formatMult(state.mult))"
                )
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.secondaryForeground)
                Spacer(minLength: 6)
                Text("= \(GameFormatting.formatCompact(state.power))")
                    .font(.system(size: 11.5, weight: .heavy, design: .monospaced))
                    .foregroundStyle(tokens.success)
            }
        }
        .padding(12)
        .frame(width: 264)
        .background(tokens.popoverBackground)
    }

    private func formulaRow(label: String, value: String, valueColor: Color) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(tokens.secondaryForeground)
            Spacer(minLength: 8)
            Text(value)
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(valueColor)
        }
    }

    // MARK: - 5-Item Vertical Navigation

    private var verticalNav: some View {
        VStack(spacing: 3) {
            ForEach(Array(ExpeditionWindowView.SectionTab.allCases.enumerated()), id: \.element) { index, item in
                let active = tab == item
                Button {
                    tab = item
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: navSymbol(item))
                            .font(.system(size: 11.5, weight: active ? .bold : .medium))
                            .foregroundStyle(active ? tokens.primary : tokens.mutedForeground)
                            .frame(width: 16)
                        Text(navTitle(item))
                            .font(.system(size: 12, weight: active ? .bold : .medium))
                            .foregroundStyle(active ? tokens.foreground : tokens.secondaryForeground)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        navTrailingBadge(item)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 7)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(active ? tokens.surface1 : Color.clear)
                            .shadow(color: active ? tokens.foreground.opacity(0.06) : Color.clear, radius: 2, y: 1)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(active ? tokens.borderEtched : Color.clear, lineWidth: 0.8)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(GamePressableButtonStyle())
                .keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
                .help(navTooltip(item))
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
    }

    @ViewBuilder
    private func navTrailingBadge(_ item: ExpeditionWindowView.SectionTab) -> some View {
        switch item {
        case .build:
            if state.todoCrate.pending > 0 {
                Text("\(state.todoCrate.pending)")
                    .font(.system(size: 9.5, weight: .black))
                    .monospacedDigit()
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber))
            }
        case .packs:
            if state.packShop.pendingPack != nil {
                Text(l10n.tr("game.nav.packPending"))
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber))
            } else if !state.codex.entries.isEmpty {
                Text("\(state.codex.discoveredCount)/\(state.codex.totalCards)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tokens.mutedForeground)
            }
        case .tuning:
            if let tuning = state.tuning {
                let canTune = !tuning.maxed && tuning.sparks >= tuning.cost
                HStack(spacing: 2.5) {
                    if canTune {
                        Image(systemName: "sparkle")
                            .font(.system(size: 8, weight: .black))
                    }
                    Text("+\(tuning.level)")
                        .font(.system(size: 9.5, weight: .heavy))
                        .monospacedDigit()
                }
                .foregroundStyle(canTune ? GameInk.onAmber(tokens) : tokens.prismIris)
                .padding(.horizontal, 5.5)
                .padding(.vertical, 1.5)
                .background(Capsule().fill(canTune ? tokens.prismAmber : tokens.prismIris.opacity(0.14)))
            }
        case .looks:
            if !state.weapons.isEmpty {
                Text("\(state.weapons.count)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tokens.mutedForeground)
            }
        case .achievements:
            let counts = GameCosmeticsCatalog.achievementCounts(state: state)
            Text("\(counts.earned)/\(counts.total)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(tokens.prismAmberInk)
        }
    }

    private func navSymbol(_ item: ExpeditionWindowView.SectionTab) -> String {
        switch item {
        case .build: "square.stack.3d.up.fill"
        case .packs: "rectangle.stack.fill"
        case .tuning: "hammer.fill"
        case .looks: "sparkles"
        case .achievements: "trophy.fill"
        }
    }

    private func navTitle(_ item: ExpeditionWindowView.SectionTab) -> String {
        switch item {
        case .build: l10n.tr("game.nav.build")
        case .packs: l10n.tr("game.nav.packs")
        case .tuning: l10n.tr("game.nav.tuning")
        case .looks: l10n.tr("game.nav.looks")
        case .achievements: l10n.tr("game.nav.achievements")
        }
    }

    private func navTooltip(_ item: ExpeditionWindowView.SectionTab) -> String {
        switch item {
        case .build: l10n.tr("game.nav.buildHelp")
        case .packs: l10n.tr("game.nav.packsHelp")
        case .tuning: l10n.tr("game.nav.tuningHelp")
        case .looks: l10n.tr("game.nav.looksHelp")
        case .achievements: l10n.tr("game.nav.achievementsHelp")
        }
    }

    // MARK: - Pinned Single Canonical Idle Vault Card

    private var idleVaultCard: some View {
        let vault = state.vault
        let pending = state.pendingReport
        let totalCoins = vault.compute + pending.compute
        let totalXp = vault.xp + pending.xp
        let fillFraction = min(1.0, max(0.0, Double(vault.minutes) / Double(max(1, vault.capMinutes))))
        let hasLoot = totalCoins > 0 || totalXp > 0 || vault.bonusChips > 0 || pending.kills > 0
        let prominent = vault.full || totalCoins >= 50 || vault.bonusChips > 0
        let duration = GameFormatting.formatVaultMinutes(vault.minutes, l10n: l10n)
        let coinsText = GameFormatting.formatCompact(totalCoins)

        let buttonTitle: String = {
            if !hasLoot { return l10n.tr("game.vault.accruing") }
            if vault.full { return l10n.tr("game.vault.claimFullBtn", coinsText) }
            return l10n.tr("game.vault.claimBtn", coinsText)
        }()

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "shippingbox.fill")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(l10n.tr("game.vault.sectionTitle"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                Spacer(minLength: 4)
                Text(duration)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tokens.mutedForeground)
            }

            Capsule()
                .fill(tokens.surface3)
                .frame(height: 4.5)
                .overlay(alignment: .leading) {
                    GeometryReader { proxy in
                        Capsule()
                            .fill(tokens.prismAmber)
                            .frame(width: proxy.size.width * CGFloat(max(hasLoot ? 0.08 : 0.02, fillFraction)))
                    }
                }
                .clipShape(Capsule())

            if vault.bonusChips > 0 {
                Text(l10n.tr("game.vault.bonusChipsInline", "\(vault.bonusChips)"))
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(tokens.prismIris)
            }

            Button(action: onHarvestVault) {
                Text(buttonTitle)
                    .font(.system(size: 11, weight: .bold))
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                    .foregroundStyle(!hasLoot ? tokens.mutedForeground : (prominent ? GameInk.onAmber(tokens) : tokens.prismAmberInk))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5.5)
                    .padding(.horizontal, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(!hasLoot ? Color.clear : (prominent ? tokens.prismAmber : tokens.prismAmber.opacity(0.14)))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(
                                !hasLoot ? tokens.border : (prominent ? Color.clear : tokens.prismAmber.opacity(0.45)),
                                style: !hasLoot ? StrokeStyle(lineWidth: 0.85, dash: [3, 3]) : StrokeStyle(lineWidth: 0.85)
                            )
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy || store.tuningFlow.charging || !hasLoot)
        }
        .padding(9.5)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(prominent ? tokens.prismAmber.opacity(0.48) : tokens.borderEtched, lineWidth: 1)
        )
        .help(l10n.tr(
            "game.vault.tooltip",
            duration,
            coinsText,
            GameFormatting.formatCompact(totalXp),
            GameFormatting.formatCompact(vault.coinsPerHour)
        ))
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

/// Leaf view isolating `store.coinBurstDelta/Token` animation ticks from `ExpeditionSidebarView.body`.
private struct SidebarCoinBadge: View {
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
            if let coinDelta = burst, coinDelta > 0 {
                Text("+\(GameFormatting.formatCompact(coinDelta))")
                    .font(.system(size: 9.5, weight: .black))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber))
                    .transition(.scale(scale: 0.85).combined(with: .opacity))
            }
            Text(GameFormatting.formatCompact(compute))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.prismAmberInk)
                .contentTransition(.numericText(countsDown: false))
                .monospacedDigit()
                .scaleEffect(burst != nil ? 1.10 : 1.0)
        }
        .animation(bounce, value: store.coinBurstToken)
        .animation(bounce, value: burst)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(l10n.tr("game.a11y.coins", GameFormatting.formatCompact(compute)))
    }
}

/// Leaf view isolating 210 ms `BalatroScoringAnimator` ticks from `ExpeditionSidebarView.body`.
private struct SidebarPowerReadout: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let state: GameStateInfo
    var animator: BalatroScoringAnimator
    let onFire: Bool

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let relicMult = state.relicMultiplier > 1.0
            ? state.relicMultiplier
            : GameFormatting.chapterRelicMultiplier(chapter: state.chapter)
        let bonusMult = relicMult * max(1.0, state.codexMultiplier) * max(1.0, state.tuningMultiplier)

        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
                Text(l10n.tr("game.power.sidebarTitle"))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                Spacer(minLength: 4)
                HStack(spacing: 2) {
                    Text(l10n.tr("game.power.details"))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .bold))
                }
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(tokens.mutedForeground)
            }

            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(GameFormatting.formatCompact(animator.displayedPower))
                    .font(.system(size: 19, weight: .black))
                    .foregroundStyle(onFire ? tokens.success : tokens.prismAmberInk)
                    .contentTransition(.numericText(countsDown: false))
                    .monospacedDigit()
                    .scaleEffect(animator.powerPop ? 1.08 : 1.0, anchor: .leading)
                    .animation(bounce, value: animator.powerPop)

                if let delta = animator.floatingPowerDelta, delta > 0 {
                    Text("+\(GameFormatting.formatCompact(delta))")
                        .font(.system(size: 9.5, weight: .black))
                        .foregroundStyle(GameInk.onAmber(tokens))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(tokens.prismAmber))
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
            }
            .animation(bounce, value: animator.floatingPowerDelta)

            HStack(spacing: 3) {
                Text(GameFormatting.formatCompact(animator.displayedChips))
                    .foregroundStyle(tokens.prismCobalt)
                    .scaleEffect(animator.chipsPop ? 1.1 : 1.0)
                    .animation(bounce, value: animator.chipsPop)
                Text("×")
                    .foregroundStyle(tokens.placeholder)
                Text(GameFormatting.formatMult(animator.displayedMult))
                    .foregroundStyle(tokens.danger)
                    .scaleEffect(animator.multPop ? 1.1 : 1.0)
                    .animation(bounce, value: animator.multPop)
                if bonusMult > 1.005 {
                    Text("×")
                        .foregroundStyle(tokens.placeholder)
                    Text(String(format: "%.2f", bonusMult))
                        .foregroundStyle(tokens.prismIris)
                }
            }
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.85)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7.5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(onFire ? tokens.success.opacity(0.38) : tokens.borderEtched, lineWidth: 0.85)
        )
        .contentShape(Rectangle())
    }
}

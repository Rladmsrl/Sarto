import PrismDesign
import SartoProtocol
import SwiftUI

/// The weapons tab's tuning card: the account's tuning level, a duel stage that plays each
/// attempt, what the next attempt costs and risks, and the next look it unlocks.
struct TuningSection: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    var harnessName: (String) -> String = { $0 }

    @State private var width: CGFloat = 740

    private var flow: GameTuningFlow { store.tuningFlow }
    private var motionMode: TuningVFX.MotionMode {
        TuningStageView.resolvedMotion(tier: motionTier, reduceMotion: reduceMotion).mode
    }

    var body: some View {
        if let live = state.tuning {
            card(flow.heldTuning ?? live)
        } else {
            unavailableCard
        }
    }

    private var unavailableCard: some View {
        GameSectionCard {
            HStack(spacing: 8) {
                Text("\(Image(systemName: "tuningfork")) \(l10n.tr("game.tuning.title"))")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                Text(l10n.tr("game.tuning.unavailable"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                Spacer(minLength: 0)
            }
        }
    }

    private func card(_ t: GameTuningInfo) -> some View {
        let harness = GameTuning.activeHarness(in: state)
        let accent = GameSpriteAtlas.accentColor(for: harness, tokens: tokens)
        let wide = width >= 680

        return GameSectionCard(borderColor: flow.charging ? accent.opacity(0.6) : nil) {
            VStack(alignment: .leading, spacing: 10) {
                header(t, harness: harness, accent: accent)
                stage(t, harness: harness, accent: accent)
                if wide {
                    HStack(alignment: .top, spacing: 12) {
                        looksColumn(t, harness: harness)
                            .frame(maxWidth: 320, alignment: .topLeading)
                        attemptColumn(t, harness: harness)
                            .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                } else {
                    looksColumn(t, harness: harness)
                    attemptColumn(t, harness: harness)
                }
            }
            .onGeometryChange(for: CGFloat.self) { proxy in
                proxy.size.width
            } action: { newWidth in
                width = newWidth
            }
        }
        .animation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion), value: flow.charging)
    }

    // MARK: - Header

    private func header(_ t: GameTuningInfo, harness: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Text("\(Image(systemName: "tuningfork")) \(l10n.tr("game.tuning.title"))")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Text("+\(t.level)")
                    .font(.system(size: 11, weight: .heavy))
                    .monospacedDigit()
                    .foregroundStyle(tokens.foreground)
                    .contentTransition(.numericText(value: Double(t.level)))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(accent.opacity(0.18)))
                    .overlay(Capsule().strokeBorder(accent.opacity(0.6), lineWidth: 0.8))
                    .animation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion), value: t.level)
                Text(GameTuning.tierName(TuningVFX.tierIndex(forLevel: t.level), l10n: l10n))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(tokens.surface2))
                Spacer(minLength: 6)
                balanceChip(
                    symbol: "sparkle",
                    text: l10n.tr("game.tuning.sparks", GameFormatting.formatCompact(t.sparks)),
                    ink: tokens.prismAmberInk,
                    fill: tokens.prismAmber.opacity(0.14),
                    help: l10n.tr("game.tuning.sparksHelp")
                )
                balanceChip(
                    symbol: "shield.lefthalf.filled",
                    text: l10n.tr("game.tuning.snapshots", "\(t.snapshots)"),
                    ink: tokens.prismCobalt,
                    fill: tokens.prismCobalt.opacity(0.13),
                    help: l10n.tr("game.tuning.snapshotsHelp")
                )
            }
            HStack(spacing: 6) {
                GameSpriteBadge(harness: harness, boxSize: 16)
                Text(l10n.tr("game.tuning.activeAgent", harnessName(harness)))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                if let mark = GameTuning.highestMark(for: harness, in: state) {
                    TuningMarkBadge(mark: mark)
                }
            }
        }
    }

    private func balanceChip(symbol: String, text: String, ink: Color, fill: Color, help: String) -> some View {
        Text("\(Image(systemName: symbol)) \(text)")
            .font(.system(size: 10.5, weight: .bold))
            .monospacedDigit()
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(fill))
            .help(help)
    }

    // MARK: - Stage

    private func stage(_ t: GameTuningInfo, harness: String, accent: Color) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        let bouncy = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let gentle = PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)
        let tier = TuningVFX.tierIndex(forLevel: t.level)

        return VStack(alignment: .leading, spacing: 6) {
            TuningStageView(
                harness: harness,
                level: t.level,
                marks: GameTuning.marks(for: harness, in: state),
                event: flow.stageEvent
            )
            .aspectRatio(168.0 / 58.0, contentMode: .fit)
            .clipShape(shape)
            .overlay(shape.strokeBorder(accent.opacity(flow.charging ? 0.75 : 0.4), lineWidth: 1))
            .overlay(alignment: .topTrailing) {
                if let pill = flow.pill {
                    TuningResultPillView(pill: pill)
                        .padding(8)
                        .id(pill.id)
                        .transition(.scale(scale: 0.9).combined(with: .opacity))
                }
            }
            .overlay(alignment: .bottom) {
                if let card = flow.titleCard {
                    titleCard(card)
                        .padding(.bottom, 8)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(bouncy, value: flow.pill?.id)
            .animation(gentle, value: flow.titleCard?.id)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(l10n.tr("game.tuning.currentLook"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
                Text(GameTuning.showDescription(harness: harness, tier: tier, l10n: l10n))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
                let still = motionMode == .still
                GameActionButton(
                    title: l10n.tr("game.tuning.preview"),
                    prominent: false,
                    disabled: flow.charging,
                    unavailable: still
                ) {
                    flow.preview()
                }
                .help(still ? l10n.tr("game.tuning.previewStillHelp") : "")
            }
        }
    }

    private func titleCard(_ card: GameTuningFlow.TitleCard) -> some View {
        let name = GameFormatting.titleDisplayName("\(card.harness)-ascended", l10n: l10n)
        let agent = harnessName(card.harness)
        let detail = card.earned
            ? l10n.tr("game.tuning.titleCard.earned", agent)
            : l10n.tr(
                "game.tuning.titleCard.locked",
                agent,
                "\(GameTuning.masterLevel)",
                "\(GameTuning.weaponLevel(for: card.harness, in: state))"
            )
        return Button {
            flow.dismissTitleCard()
        } label: {
            VStack(spacing: 2) {
                Text(l10n.tr(card.earned ? "game.tuning.titleCard.kicker" : "game.tuning.titleCard.lockedKicker"))
                    .font(.system(size: 9.5, weight: .heavy))
                    .tracking(0.6)
                    .foregroundStyle(tokens.prismAmberInk)
                Text(name)
                    .font(.system(size: 15, weight: .black))
                    .foregroundStyle(tokens.foreground)
                Text(detail)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.popoverBackground))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(tokens.prismAmber.opacity(0.7), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Looks and power

    private func looksColumn(_ t: GameTuningInfo, harness: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(t.maxed
                    ? l10n.tr("game.tuning.powerMaxed", GameTuning.formatMultiplier(t.multiplier))
                    : l10n.tr(
                        "game.tuning.power",
                        GameTuning.formatMultiplier(t.multiplier),
                        GameTuning.formatMultiplier(t.nextMultiplier),
                        GameTuning.formatMultiplier(t.maxMultiplier)
                    ))
                    .font(.system(size: 12, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tokens.foreground)
                Text(l10n.tr("game.tuning.powerNote"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
            }

            nextLookBox(t, harness: harness)

            if t.starsRequired > 0 && !t.maxed {
                starBar(t)
            }
        }
    }

    private func nextLookBox(_ t: GameTuningInfo, harness: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        return VStack(alignment: .leading, spacing: 2) {
            if let next = GameTuning.nextTier(after: t.level) {
                Text(l10n.tr(
                    "game.tuning.nextLook",
                    "+\(TuningVFX.tierLevels[next])",
                    GameTuning.tierName(next, l10n: l10n)
                ))
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(tokens.foreground)
                Text(GameTuning.showDescription(harness: harness, tier: next, l10n: l10n))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                let titleName = GameFormatting.titleDisplayName("\(harness)-ascended", l10n: l10n)
                Text(l10n.tr("game.tuning.maxedLook"))
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                if GameTuning.isAscended(harness, in: state) {
                    Text(l10n.tr("game.tuning.maxedTitle", titleName))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.prismAmberInk)
                } else {
                    Text(l10n.tr(
                        "game.tuning.titleLockedHint",
                        harnessName(harness),
                        "\(GameTuning.masterLevel)",
                        "\(GameTuning.weaponLevel(for: harness, in: state))",
                        titleName
                    ))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(tokens.surface2))
        .overlay(shape.strokeBorder(tokens.borderStrong, style: StrokeStyle(lineWidth: 0.9, dash: [4, 3])))
    }

    private func starBar(_ t: GameTuningInfo) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return HStack(spacing: 6) {
            ForEach(0..<t.starsRequired, id: \.self) { index in
                let lit = index < t.stars
                Image(systemName: lit ? "star.fill" : "star")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(lit ? GameInk.onAmber(tokens) : tokens.placeholder)
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(lit ? tokens.prismAmber : tokens.surface1))
                    .overlay(Circle().strokeBorder(lit ? Color.clear : tokens.borderStrong, lineWidth: 0.9))
            }
            Text(l10n.tr("game.tuning.stars", "\(t.stars)", "\(t.starsRequired)", "\(t.level + 1)"))
                .font(.system(size: 11, weight: .bold))
                .monospacedDigit()
                .foregroundStyle(tokens.prismAmberInk)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .padding(.leading, 2)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(tokens.surface2))
        .overlay(shape.strokeBorder(tokens.borderEtched, lineWidth: 0.9))
        .help(l10n.tr("game.tuning.starsHelp"))
        .animation(PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion), value: t.stars)
    }

    // MARK: - Attempt

    /// A snapshot goes into the next attempt: chosen, held, and able to help.
    private func snapshotOn(_ t: GameTuningInfo) -> Bool {
        flow.useSnapshot && t.snapshotUsable && t.snapshots > 0
    }

    private func attemptColumn(_ t: GameTuningInfo, harness: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if t.maxed {
                maxedStrip(t)
            } else {
                rateBoxes(t)
            }
            HStack(spacing: 7) {
                snapshotToggle(t)
                mainButton(t, harness: harness)
            }
            todayLine(t)
        }
    }

    private func maxedStrip(_ t: GameTuningInfo) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "crown.fill")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(tokens.prismAmberInk)
            VStack(alignment: .leading, spacing: 1) {
                Text(l10n.tr("game.tuning.button.maxed", "\(t.maxLevel)"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                Text(l10n.tr("game.tuning.powerMaxed", GameTuning.formatMultiplier(t.multiplier)))
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(tokens.secondaryForeground)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.successSoft))
    }

    private func rateBoxes(_ t: GameTuningInfo) -> some View {
        let on = snapshotOn(t)
        let rate = on ? t.rateWithSnapshot : t.rate
        let rateTag: String
        if t.guaranteed {
            rateTag = l10n.tr("game.tuning.rate.guaranteed")
        } else if on {
            rateTag = l10n.tr("game.tuning.rate.snapshot", "\(max(0, t.rateWithSnapshot - t.rate))")
        } else {
            rateTag = l10n.tr("game.tuning.rate.base")
        }
        let pityFraction = Double(min(t.pity, t.pityTarget)) / Double(max(1, t.pityTarget))

        return HStack(spacing: 8) {
            rateBox(
                title: l10n.tr("game.tuning.rate.label"),
                tag: rateTag,
                value: "\(rate)%",
                valueColor: rateColor(rate),
                fraction: Double(rate) / 100,
                fill: rate >= 100 ? tokens.success : tokens.prismAmber
            )
            rateBox(
                title: l10n.tr("game.tuning.pity.label", "\(t.level)"),
                tag: l10n.tr("game.tuning.pity.detail", "\(t.pityTarget)"),
                value: t.guaranteed ? l10n.tr("game.tuning.pity.certain") : "\(t.pity)/\(t.pityTarget)",
                valueColor: t.guaranteed ? tokens.success : tokens.prismAmberInk,
                fraction: pityFraction,
                fill: t.guaranteed ? tokens.success : tokens.prismAmber
            )
            .help(l10n.tr("game.tuning.lossless"))
        }
    }

    private func rateColor(_ rate: Int) -> Color {
        if rate >= 60 { return tokens.success }
        if rate >= 25 { return tokens.prismAmberInk }
        return tokens.danger
    }

    private func rateBox(
        title: String,
        tag: String,
        value: String,
        valueColor: Color,
        fraction: Double,
        fill: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
                Text(title)
                Spacer(minLength: 2)
                Text(tag)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(tokens.mutedForeground)
            Text(value)
                .font(.system(size: 17, weight: .heavy))
                .monospacedDigit()
                .foregroundStyle(valueColor)
                .contentTransition(.numericText())
            TuningMeter(fraction: fraction, fill: fill)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.surface2))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.9))
        .animation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion), value: value)
    }

    private func snapshotReason(_ t: GameTuningInfo) -> String {
        if t.maxed { return l10n.tr("game.tuning.snapshot.reason.maxed") }
        if t.guaranteed { return l10n.tr("game.tuning.snapshot.reason.guaranteed") }
        if t.level < 10 { return l10n.tr("game.tuning.snapshot.reason.tooLow") }
        if !t.snapshotUsable { return l10n.tr("game.tuning.snapshot.reason.highRate") }
        if t.snapshots <= 0 { return l10n.tr("game.tuning.snapshot.reason.none") }
        return l10n.tr("game.tuning.snapshot.help", "\(max(0, t.rateWithSnapshot - t.rate))")
    }

    private func snapshotToggle(_ t: GameTuningInfo) -> some View {
        let available = t.snapshotUsable && t.snapshots > 0
        let on = snapshotOn(t)
        let bonus = max(0, t.rateWithSnapshot - t.rate)
        let title = t.snapshotUsable
            ? l10n.tr("game.tuning.snapshot.toggle", "\(bonus)", "\(t.snapshots)")
            : l10n.tr("game.tuning.snapshot.toggleIdle", "\(t.snapshots)")
        return TuningToggleButton(
            title: title,
            symbol: on ? "shield.lefthalf.filled" : "shield",
            on: on,
            available: available,
            disabled: flow.charging,
            help: snapshotReason(t)
        ) {
            flow.useSnapshot.toggle()
        }
    }

    private func mainButton(_ t: GameTuningInfo, harness: String) -> some View {
        let short = !t.maxed && t.sparks < t.cost
        let starLevel = t.starsRequired > 0
        let title: String
        let symbol: String
        if t.maxed {
            title = l10n.tr("game.tuning.button.maxed", "\(t.maxLevel)")
            symbol = "crown.fill"
        } else if flow.charging {
            title = l10n.tr("game.tuning.button.charging")
            symbol = "bolt.fill"
        } else if short {
            title = l10n.tr("game.tuning.button.short", "\(t.sparks)", "\(t.cost)")
            symbol = "sparkle"
        } else if starLevel {
            title = l10n.tr("game.tuning.button.star", "\(t.cost)")
            symbol = "star.fill"
        } else {
            title = l10n.tr("game.tuning.button.tune", "\(t.level)", "\(t.level + 1)", "\(t.cost)")
            symbol = "tuningfork"
        }
        return TuningMainButton(
            title: title,
            symbol: symbol,
            fill: starLevel ? tokens.prismAmber : tokens.primary,
            ink: starLevel ? GameInk.onAmber(tokens) : tokens.onPrimary,
            unavailable: t.maxed || short,
            disabled: flow.charging || store.busy,
            help: short ? l10n.tr("game.tuning.button.shortHelp", "\(t.cost - t.sparks)") : ""
        ) {
            let flow = self.flow
            let store = self.store
            let mode = self.motionMode
            Task { await flow.attempt(store: store, harness: harness, motionMode: mode) }
        }
    }

    private func todayLine(_ t: GameTuningInfo) -> some View {
        let today = Text(l10n.tr(
            "game.tuning.today",
            "\(t.todayClears)",
            "\(state.todoCap)",
            "\(t.todaySparks)"
        ))
        let milestone: Text
        if let next = t.nextMilestone {
            milestone = Text(l10n.tr(
                "game.tuning.milestone",
                "\(next.clears)",
                "\(next.sparks)",
                "\(next.snapshots)",
                "\(max(0, next.clears - t.todayClears))"
            ))
        } else {
            milestone = Text(l10n.tr("game.tuning.milestoneDone"))
        }
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                today
                Spacer(minLength: 6)
                milestone
            }
            .lineLimit(1)
            VStack(alignment: .leading, spacing: 2) {
                today
                milestone
            }
        }
        .font(.system(size: 10.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(tokens.mutedForeground)
    }
}

// MARK: - Pieces

/// A thin progress track for the success rate and pity.
private struct TuningMeter: View {
    @Environment(\.prismTokens) private var tokens

    let fraction: Double
    let fill: Color

    var body: some View {
        Capsule()
            .fill(tokens.surface3)
            .frame(height: 5)
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(fill)
                        .frame(width: proxy.size.width * CGFloat(max(0, min(1, fraction))))
                }
            }
            .clipShape(Capsule())
    }
}

/// The attempt button: filled while an attempt can go, dashed and muted when it cannot.
private struct TuningMainButton: View {
    @Environment(\.prismTokens) private var tokens

    let title: String
    let symbol: String
    let fill: Color
    let ink: Color
    let unavailable: Bool
    /// Blocks clicks without changing the look, while an attempt or another command runs.
    let disabled: Bool
    let help: String
    let action: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        Button(action: action) {
            Text("\(Image(systemName: symbol)) \(title)")
                .font(.system(size: 12, weight: .bold))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .foregroundStyle(unavailable ? tokens.mutedForeground : ink)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(shape.fill(unavailable ? Color.clear : fill))
                .overlay {
                    if unavailable {
                        shape.strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.9, dash: [3, 3]))
                    }
                }
                .contentShape(shape)
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled || unavailable)
        .help(help)
    }
}

/// The snapshot switch: tinted while a snapshot goes into the next attempt.
private struct TuningToggleButton: View {
    @Environment(\.prismTokens) private var tokens

    let title: String
    let symbol: String
    let on: Bool
    /// A snapshot is held and can help; otherwise the switch is drawn dashed and says why in help.
    let available: Bool
    let disabled: Bool
    let help: String
    let action: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        Button(action: action) {
            Text("\(Image(systemName: symbol)) \(title)")
                .font(.system(size: 11, weight: .bold))
                .monospacedDigit()
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(!available ? tokens.mutedForeground : (on ? tokens.prismCobalt : tokens.secondaryForeground))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(shape.fill(!available ? Color.clear : (on ? tokens.prismCobalt.opacity(0.14) : tokens.surface2)))
                .overlay {
                    if available {
                        shape.strokeBorder(on ? tokens.prismCobalt : tokens.borderStrong, lineWidth: on ? 1.2 : 0.9)
                    } else {
                        shape.strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.9, dash: [3, 3]))
                    }
                }
                .contentShape(shape)
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled || !available)
        .help(help)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// The result of an attempt, over the stage's corner.
private struct TuningResultPillView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let pill: GameTuningFlow.Pill

    var body: some View {
        Text("\(Image(systemName: symbol)) \(text)")
            .font(.system(size: 11, weight: .heavy))
            .monospacedDigit()
            .lineLimit(1)
            .foregroundStyle(pill.success ? GameInk.onSuccess(tokens) : GameInk.onSolid(tokens))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(Capsule().fill(pill.success ? tokens.success : tokens.prismCobalt))
    }

    private var symbol: String {
        switch pill.kind {
        case .newLook: "sparkles"
        case .levelUp: "bolt.fill"
        case .star: "star.fill"
        case .miss: "arrow.uturn.backward"
        case .pityFull: "checkmark.shield.fill"
        }
    }

    private var text: String {
        let mult = pill.multiplier.map(GameTuning.formatMultiplier) ?? ""
        switch pill.kind {
        case .newLook(let level, let tier):
            return l10n.tr("game.tuning.pill.newLook", "\(level)", GameTuning.tierName(tier, l10n: l10n))
        case .levelUp(let level):
            return l10n.tr("game.tuning.pill.levelUp", "\(level)", mult)
        case .star(let lit, let of):
            return l10n.tr("game.tuning.pill.star", "\(lit)", "\(of)", mult)
        case .miss(let pity, let target):
            return l10n.tr("game.tuning.pill.miss", "\(pity)", "\(target)")
        case .pityFull:
            return l10n.tr("game.tuning.pill.pityFull")
        }
    }
}

/// An agent's highest mark from its own weapon proficiency (or ascension), for wingmen rows.
struct TuningMarkBadge: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let mark: GameTuning.Mark

    var body: some View {
        Text(label)
            .font(.system(size: 9.5, weight: .bold))
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(Capsule().fill(fill))
            .help(help)
    }

    private var label: String {
        switch mark {
        case .adept: l10n.tr("game.tuning.mark.adept")
        case .master: l10n.tr("game.tuning.mark.master")
        case .ascended: l10n.tr("game.tuning.mark.ascended")
        }
    }

    private var help: String {
        switch mark {
        case .adept: l10n.tr("game.tuning.mark.adeptHelp", "\(GameTuning.adeptLevel)")
        case .master: l10n.tr("game.tuning.mark.masterHelp", "\(GameTuning.masterLevel)")
        case .ascended: l10n.tr("game.tuning.mark.ascendedHelp")
        }
    }

    private var ink: Color {
        switch mark {
        case .adept: tokens.prismCobalt
        case .master: tokens.prismIris
        case .ascended: tokens.prismAmberInk
        }
    }

    private var fill: Color {
        switch mark {
        case .adept: tokens.prismCobalt.opacity(0.13)
        case .master: tokens.prismIris.opacity(0.14)
        case .ascended: tokens.prismAmber.opacity(0.16)
        }
    }
}

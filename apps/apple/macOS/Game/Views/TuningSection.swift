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
                Text("\(Image(systemName: "hammer.fill")) \(l10n.tr("game.tuning.title"))")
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
        let wide = width >= 760

        return GameSectionCard(borderColor: flow.charging ? accent.opacity(0.6) : nil) {
            VStack(alignment: .leading, spacing: 10) {
                header(t, harness: harness, accent: accent)
                stage(t, harness: harness, accent: accent)
                if state.weapons.count > 1 {
                    agentQuickSwitchStrip(activeHarness: harness)
                }
                if wide {
                    HStack(alignment: .top, spacing: 12) {
                        looksColumn(t, harness: harness)
                            .frame(maxWidth: 280, alignment: .topLeading)
                        attemptColumn(t, harness: harness)
                            .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                } else {
                    compactLooksSummary(t, harness: harness)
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

    private func agentQuickSwitchStrip(activeHarness: String) -> some View {
        GameFlowLayout(spacing: 6, lineSpacing: 6) {
            ForEach(state.weapons) { w in
                let canonical = GameSpriteAtlas.canonicalHarness(w.harness) ?? w.harness
                let isSelected = canonical == activeHarness
                let accent = GameSpriteAtlas.accentColor(for: canonical, tokens: tokens)
                Button {
                    guard !isSelected else { return }
                    Task {
                        await store.send("equipMain", args: ["harness": .string(w.harness)])
                    }
                } label: {
                    HStack(spacing: 5) {
                        GameSpriteBadge(harness: w.harness, boxSize: 14)
                        Text(harnessName(w.harness))
                            .font(.system(size: 11, weight: isSelected ? .bold : .medium))
                            .foregroundStyle(isSelected ? tokens.foreground : tokens.secondaryForeground)
                            .lineLimit(1)
                        Text(l10n.tr("game.hero.level", "\(w.level)"))
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(tokens.mutedForeground)
                        if let mark = GameTuning.highestMark(for: w.harness, in: state) {
                            TuningMarkBadge(mark: mark)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(isSelected ? accent.opacity(0.14) : tokens.surface2)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(isSelected ? accent.opacity(0.6) : tokens.borderEtched, lineWidth: isSelected ? 1 : 0.8)
                    )
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(store.busy || flow.charging)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
    }

    private func compactLooksSummary(_ t: GameTuningInfo, harness: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(t.maxed
                    ? l10n.tr("game.tuning.powerMaxed", GameTuning.formatMultiplier(t.multiplier))
                    : l10n.tr(
                        "game.tuning.power",
                        GameTuning.formatMultiplier(t.multiplier),
                        GameTuning.formatMultiplier(t.nextMultiplier),
                        GameTuning.formatMultiplier(t.maxMultiplier)
                    ))
                    .font(.system(size: 11.5, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tokens.foreground)
                Spacer(minLength: 6)
                if let next = GameTuning.nextTier(after: t.level) {
                    Text(l10n.tr(
                        "game.tuning.nextLook",
                        "+\(TuningVFX.tierLevels[next])",
                        GameTuning.tierName(next, l10n: l10n)
                    ))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                } else {
                    Text(l10n.tr("game.tuning.maxedLook"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.prismAmberInk)
                }
            }
            if t.starsRequired > 0 && !t.maxed {
                starBar(t)
            }
        }
    }

    // MARK: - Header

    private func header(_ t: GameTuningInfo, harness: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Text("\(Image(systemName: "hammer.fill")) \(l10n.tr("game.tuning.title"))")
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
                event: flow.stageEvent,
                isCharging: flow.charging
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
            }
        }
    }

    private func titleCard(_ card: GameTuningFlow.TitleCard) -> some View {
        let stageTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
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
                    .foregroundStyle(stageTokens.prismAmberInk)
                Text(name)
                    .font(.system(size: 15, weight: .black))
                    .foregroundStyle(stageTokens.foreground)
                Text(detail)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(stageTokens.secondaryForeground)
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(stageTokens.popoverBackground))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(stageTokens.prismAmber.opacity(0.75), lineWidth: 1)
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
                materialCards(t)
            } else {
                rateBoxes(t)
                materialCards(t)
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
        let rateTagColor: Color
        if t.guaranteed {
            rateTag = l10n.tr("game.tuning.rate.guaranteed")
            rateTagColor = tokens.success
        } else if on {
            rateTag = l10n.tr("game.tuning.rate.snapshot", "\(max(0, t.rateWithSnapshot - t.rate))")
            rateTagColor = tokens.prismCobalt
        } else {
            rateTag = l10n.tr("game.tuning.rate.base")
            rateTagColor = tokens.mutedForeground
        }

        let safeBase = !t.guaranteed && t.rate >= 100
        let pityTag: String
        let pityTagColor: Color
        if t.guaranteed {
            pityTag = l10n.tr("game.tuning.pity.tagGuaranteed")
            pityTagColor = tokens.success
        } else if safeBase {
            pityTag = l10n.tr("game.tuning.pity.tagLossless")
            pityTagColor = tokens.success
        } else {
            pityTag = l10n.tr("game.tuning.pity.detail", "\(t.pityTarget)")
            pityTagColor = tokens.mutedForeground
        }
        let pityFraction = (t.guaranteed || safeBase)
            ? 1.0
            : Double(min(t.pity, t.pityTarget)) / Double(max(1, t.pityTarget))

        return HStack(spacing: 8) {
            rateBox(
                title: l10n.tr("game.tuning.rate.label"),
                tag: rateTag,
                tagColor: rateTagColor,
                value: "\(rate)%",
                valueColor: on && rate < 100 ? tokens.prismCobalt : rateColor(rate),
                fraction: Double(rate) / 100,
                fill: rate >= 100 ? tokens.success : (on ? tokens.prismCobalt : tokens.prismAmber)
            )
            rateBox(
                title: l10n.tr("game.tuning.pity.label", "\(t.level)"),
                tag: pityTag,
                tagColor: pityTagColor,
                value: (t.guaranteed || safeBase) ? l10n.tr("game.tuning.pity.certain") : "\(t.pity)/\(t.pityTarget)",
                valueColor: (t.guaranteed || safeBase) ? tokens.success : tokens.prismAmberInk,
                fraction: pityFraction,
                fill: (t.guaranteed || safeBase) ? tokens.success : tokens.prismAmber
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
        tagColor: Color,
        value: String,
        valueColor: Color,
        fraction: Double,
        fill: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
                Text(title)
                    .foregroundStyle(tokens.mutedForeground)
                Spacer(minLength: 2)
                Text(tag)
                    .foregroundStyle(tagColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .font(.system(size: 10, weight: .semibold))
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

    // MARK: - Materials (Sparks & Snapshots)

    private func materialCards(_ t: GameTuningInfo) -> some View {
        Group {
            if width >= 440 {
                HStack(alignment: .top, spacing: 8) {
                    sparksCard(t)
                    snapshotCard(t)
                }
                .fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    sparksCard(t)
                    snapshotCard(t)
                }
            }
        }
    }

    private func sparksCard(_ t: GameTuningInfo) -> some View {
        let enough = !t.maxed && t.sparks >= t.cost
        let short = !t.maxed && t.sparks < t.cost
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

        let statusText: String
        let statusInk: Color
        let statusFill: Color
        if t.maxed {
            statusText = l10n.tr("game.tuning.material.maxed")
            statusInk = tokens.mutedForeground
            statusFill = tokens.surface3
        } else if enough {
            statusText = l10n.tr("game.tuning.sparks.ready")
            statusInk = tokens.success
            statusFill = tokens.successSoft
        } else {
            statusText = l10n.tr("game.tuning.sparks.needMore", "\(t.cost - t.sparks)")
            statusInk = tokens.prismAmberInk
            statusFill = tokens.prismAmber.opacity(0.14)
        }

        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Image(systemName: "sparkle")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(l10n.tr("game.tuning.sparks.name"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(t.maxed
                    ? GameFormatting.formatCompact(t.sparks)
                    : "\(GameFormatting.formatCompact(t.sparks))/\(t.cost)")
                    .font(.system(size: 11.5, weight: .heavy))
                    .monospacedDigit()
                    .foregroundStyle(short ? tokens.secondaryForeground : tokens.prismAmberInk)
                    .lineLimit(1)
                    .fixedSize()
                materialStatusPill(statusText, ink: statusInk, fill: statusFill)
            }

            Text(t.maxed
                ? l10n.tr("game.tuning.sparks.roleMaxed")
                : l10n.tr("game.tuning.sparks.role", "\(t.cost)"))
                .font(.system(size: 10.5))
                .foregroundStyle(tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)

            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Image(systemName: "arrow.down.circle")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(tokens.prismAmberInk.opacity(0.85))
                Text(l10n.tr("game.tuning.sparks.source"))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(shape.fill(enough ? tokens.prismAmber.opacity(0.08) : tokens.surface2))
        .overlay(
            shape.strokeBorder(
                enough ? tokens.prismAmber.opacity(0.42) : tokens.borderEtched,
                lineWidth: 0.9
            )
        )
        .help(l10n.tr("game.tuning.sparksHelp"))
    }

    private func snapshotReason(_ t: GameTuningInfo) -> String {
        if t.maxed { return l10n.tr("game.tuning.snapshot.reason.maxed") }
        if t.guaranteed { return l10n.tr("game.tuning.snapshot.reason.guaranteed") }
        if t.level < 10 { return l10n.tr("game.tuning.snapshot.reason.tooLow") }
        if !t.snapshotUsable { return l10n.tr("game.tuning.snapshot.reason.highRate") }
        if t.snapshots <= 0 { return l10n.tr("game.tuning.snapshot.reason.none") }
        return l10n.tr("game.tuning.snapshot.help", "\(max(0, t.rateWithSnapshot - t.rate))")
    }

    private func snapshotCard(_ t: GameTuningInfo) -> some View {
        let available = !t.maxed && t.snapshotUsable && t.snapshots > 0
        let on = snapshotOn(t)
        let bonus = max(0, t.rateWithSnapshot - t.rate)
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

        let statusText: String
        let statusInk: Color
        let statusFill: Color
        if on {
            statusText = l10n.tr("game.tuning.snapshot.statusOn", "\(bonus)")
            statusInk = GameInk.onSolid(tokens)
            statusFill = tokens.prismCobalt
        } else if available {
            statusText = l10n.tr("game.tuning.snapshot.statusUse", "\(bonus)")
            statusInk = tokens.prismCobalt
            statusFill = tokens.prismCobalt.opacity(0.14)
        } else if t.maxed {
            statusText = l10n.tr("game.tuning.material.maxed")
            statusInk = tokens.mutedForeground
            statusFill = tokens.surface3
        } else if t.guaranteed {
            statusText = l10n.tr("game.tuning.snapshot.statusGuaranteed")
            statusInk = tokens.success
            statusFill = tokens.successSoft
        } else if t.level < 10 {
            statusText = l10n.tr("game.tuning.snapshot.statusUnlockAt10")
            statusInk = tokens.prismCobalt
            statusFill = tokens.prismCobalt.opacity(0.10)
        } else if !t.snapshotUsable {
            statusText = l10n.tr("game.tuning.snapshot.statusHighRate")
            statusInk = tokens.mutedForeground
            statusFill = tokens.surface3
        } else {
            statusText = l10n.tr("game.tuning.snapshot.statusNone")
            statusInk = tokens.mutedForeground
            statusFill = tokens.surface3
        }

        let roleText: String
        if on {
            roleText = l10n.tr("game.tuning.snapshots.roleOn", "\(t.rateWithSnapshot)")
        } else if available {
            roleText = l10n.tr("game.tuning.snapshots.roleReady", "\(bonus)")
        } else {
            roleText = l10n.tr("game.tuning.snapshots.role")
        }

        let cardBody = VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Image(systemName: on ? "shield.lefthalf.filled" : "shield")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(on || available ? tokens.prismCobalt : tokens.mutedForeground)
                Text(l10n.tr("game.tuning.snapshots.name"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text("×\(t.snapshots)")
                    .font(.system(size: 11.5, weight: .heavy))
                    .monospacedDigit()
                    .foregroundStyle(t.snapshots > 0 ? tokens.prismCobalt : tokens.secondaryForeground)
                    .lineLimit(1)
                    .fixedSize()
                if available {
                    HStack(spacing: 3) {
                        Image(systemName: on ? "checkmark.square.fill" : "square")
                            .font(.system(size: 9.5, weight: .bold))
                        Text(statusText)
                            .font(.system(size: 9.5, weight: .bold))
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                    .foregroundStyle(statusInk)
                    .fixedSize()
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(statusFill))
                    .overlay(
                        Capsule().strokeBorder(
                            on ? Color.clear : tokens.prismCobalt.opacity(0.45),
                            lineWidth: 0.8
                        )
                    )
                } else {
                    materialStatusPill(statusText, ink: statusInk, fill: statusFill)
                }
            }

            Text(roleText)
                .font(.system(size: 10.5, weight: on ? .medium : .regular))
                .foregroundStyle(on ? tokens.prismCobalt : tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)

            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Image(systemName: "arrow.down.circle")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt.opacity(0.85))
                Text(l10n.tr("game.tuning.snapshots.source"))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(shape.fill(on ? tokens.prismCobalt.opacity(0.12) : tokens.surface2))
        .overlay(
            shape.strokeBorder(
                on ? tokens.prismCobalt : (available ? tokens.prismCobalt.opacity(0.45) : tokens.borderEtched),
                lineWidth: on ? 1.2 : 0.9
            )
        )
        .contentShape(shape)

        return Group {
            if available {
                Button {
                    flow.useSnapshot.toggle()
                } label: {
                    cardBody
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(flow.charging)
                .accessibilityAddTraits(on ? .isSelected : [])
            } else {
                cardBody
            }
        }
        .animation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion), value: on)
        .help(snapshotReason(t))
    }

    private func materialStatusPill(_ text: String, ink: Color, fill: Color) -> some View {
        Text(text)
            .font(.system(size: 9.5, weight: .bold))
            .monospacedDigit()
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 5.5)
            .padding(.vertical, 1.5)
            .background(Capsule().fill(fill))
    }

    private func mainButton(_ t: GameTuningInfo, harness: String) -> some View {
        let short = !t.maxed && t.sparks < t.cost
        let starLevel = t.starsRequired > 0
        let withSnapshot = snapshotOn(t)
        let title: String
        let symbol: String
        if t.maxed {
            title = l10n.tr("game.tuning.button.maxed", "\(t.maxLevel)")
            symbol = "crown.fill"
        } else if flow.charging {
            title = l10n.tr("game.tuning.button.charging")
            symbol = "bolt.fill"
        } else if short {
            title = l10n.tr("game.tuning.button.shortDetail", "\(t.sparks)", "\(t.cost)", "\(t.cost - t.sparks)")
            symbol = "sparkle"
        } else if starLevel {
            title = withSnapshot
                ? l10n.tr("game.tuning.button.starWithSnapshot", "\(t.cost)")
                : l10n.tr("game.tuning.button.star", "\(t.cost)")
            symbol = "star.fill"
        } else {
            title = withSnapshot
                ? l10n.tr("game.tuning.button.tuneWithSnapshot", "\(t.level)", "\(t.level + 1)", "\(t.cost)")
                : l10n.tr("game.tuning.button.tune", "\(t.level)", "\(t.level + 1)", "\(t.cost)")
            symbol = "hammer.fill"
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
        let capReached = state.todoCap > 0 && t.todayClears >= state.todoCap
        let today = Text(l10n.tr(
            capReached ? "game.tuning.todayCapped" : "game.tuning.today",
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
        } else if capReached {
            milestone = Text(l10n.tr("game.tuning.milestoneDoneCapped"))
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

/// The result of an attempt, over the dark stage's top-right corner.
private struct TuningResultPillView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let pill: GameTuningFlow.Pill

    var body: some View {
        let stageTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 10.5, weight: .heavy))
                .foregroundStyle(pill.success ? stageTokens.background : stageTokens.prismCobalt)
            Text(text)
                .font(.system(size: 11, weight: .heavy))
                .monospacedDigit()
                .lineLimit(1)
                .foregroundStyle(pill.success ? stageTokens.background : stageTokens.foreground)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4.5)
        .background(
            Capsule().fill(pill.success ? stageTokens.success : stageTokens.popoverBackground)
        )
        .overlay(
            Capsule().strokeBorder(
                pill.success ? Color.clear : stageTokens.prismCobalt.opacity(0.7),
                lineWidth: 1
            )
        )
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

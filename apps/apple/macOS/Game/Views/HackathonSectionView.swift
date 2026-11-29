import PrismDesign
import SartoProtocol
import SwiftUI

/// Tab 2 (v4): Arcade Challenge — Low-Floor, High-Ceiling 5-Slot Combo Roguelike.
/// Lobby: Difficulty picker, Save Chip carry-over, and 3 Starter Decks.
/// Active Run: Dismissible 3-step coach, live Run HUD (Vouchers + Next Interest + Power formula),
/// Combat / Payday / Synergy Shop / Victory Save-Chip stage, and always-visible 5-Slot Combo Rail.
struct HackathonSectionView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var store: GameStore
    let state: GameStateInfo

    @State private var selectedEnv: Int = 0
    @State private var coachDismissed = false

    private struct StarterDeckInfo: Identifiable {
        let id: String
        let titleKey: String
        let tagKey: String
        let pitchKey: String
        let chipDefs: [String]
        let accentKey: String
    }

    private static let starterDecks: [StarterDeckInfo] = [
        StarterDeckInfo(
            id: "clone",
            titleKey: "game.arcade.starter.clone.title",
            tagKey: "game.arcade.starter.clone.tag",
            pitchKey: "game.arcade.starter.clone.pitch",
            chipDefs: ["a-clone", "a-turbo"],
            accentKey: "orchestrate"
        ),
        StarterDeckInfo(
            id: "streak",
            titleKey: "game.arcade.starter.streak.title",
            tagKey: "game.arcade.starter.streak.tag",
            pitchKey: "game.arcade.starter.streak.pitch",
            chipDefs: ["a-piercer", "a-streak"],
            accentKey: "rewrite"
        ),
        StarterDeckInfo(
            id: "bank",
            titleKey: "game.arcade.starter.bank.title",
            tagKey: "game.arcade.starter.bank.tag",
            pitchKey: "game.arcade.starter.bank.pitch",
            chipDefs: ["a-bank", "a-clutch"],
            accentKey: "search"
        ),
    ]

    var body: some View {
        let h = state.hackathon
        VStack(alignment: .leading, spacing: 12) {
            if let run = h.run {
                if run.mode == "arcade" {
                    arcadeRunView(run)
                } else {
                    classicRunView(run)
                }
            } else {
                arcadeLobbyView(h)
            }
        }
    }

    // MARK: - Arcade Challenge Lobby

    private func arcadeLobbyView(_ h: GameHackathonInfo) -> some View {
        let unlockedEnvs = h.envs.filter(\.unlocked)
        let activeEnv = unlockedEnvs.contains(where: { $0.id == selectedEnv })
            ? selectedEnv
            : (unlockedEnvs.first?.id ?? 0)

        return VStack(alignment: .leading, spacing: 12) {
            GameSectionCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(l10n.tr("game.arcade.lobbyTitle"))
                                .font(.system(size: 14, weight: .black))
                                .foregroundStyle(tokens.foreground)
                            Text(l10n.tr("game.arcade.lobbySubtitle", "\(h.runsToday)", "\(h.fullRuns)"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.secondaryForeground)
                        }
                        Spacer()
                    }

                    // Difficulty picker
                    GameFlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(h.envs) { env in
                            let chosen = env.id == activeEnv && env.unlocked
                            Button {
                                guard env.unlocked else { return }
                                selectedEnv = env.id
                            } label: {
                                Text("\(GameFormatting.arcadeDifficultyLabel(env.id, fallback: env.name, l10n: l10n))\(env.unlocked ? "" : " 🔒")")
                                    .font(.system(size: 11, weight: chosen ? .bold : .medium))
                                    .foregroundStyle(chosen ? tokens.onPrimary : tokens.secondaryForeground)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(chosen ? tokens.primary : tokens.surface2))
                                    .overlay(Capsule().strokeBorder(chosen ? Color.clear : tokens.border, lineWidth: 0.8))
                            }
                            .buttonStyle(.plain)
                            .disabled(!env.unlocked)
                            .opacity(env.unlocked ? 1 : 0.45)
                        }
                    }

                    // Save Chip carry-over strip
                    HStack(spacing: 8) {
                        Text("💾")
                            .font(.system(size: 13))
                        Text(l10n.tr("game.arcade.saveChipLabel"))
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(tokens.prismIris)
                        if let saved = h.memoryCard {
                            Text(l10n.tr("game.arcade.saveChipActive", GameFormatting.cardName(saved, l10n: l10n)))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                            if saved.edition != "none" {
                                Text(GameFormatting.editionLabel(saved.edition, l10n: l10n))
                                    .font(.system(size: 9.5, weight: .black))
                                    .foregroundStyle(saved.edition == "poly" ? GameInk.onAmber(tokens) : GameInk.onSolid(tokens))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(GameFormatting.editionBadgeFill(saved.edition, tokens: tokens)))
                            }
                        } else {
                            Text(l10n.tr("game.arcade.saveChipEmpty"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(tokens.prismIris.opacity(0.35), lineWidth: 0.9))
                }
            }

            // 3 Starter Deck Cards
            HStack(alignment: .top, spacing: 10) {
                ForEach(Self.starterDecks) { deck in
                    starterDeckCard(deck, envId: activeEnv)
                }
            }
        }
    }

    private func starterDeckCard(_ deck: StarterDeckInfo, envId: Int) -> some View {
        let accent = GameFormatting.schoolColor(deck.accentKey, tokens: tokens)
        return Button {
            guard !store.busy else { return }
            coachDismissed = false
            Task {
                await store.send("runStart", args: [
                    "env": .number(Double(envId)),
                    "starter": .string(deck.id),
                ])
            }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 4) {
                    Text(l10n.tr(deck.titleKey))
                        .font(.system(size: 13, weight: .black))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                    Spacer()
                }
                Text(l10n.tr(deck.tagKey))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(accent.opacity(0.14)))

                Text(l10n.tr(deck.pitchKey))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(alignment: .leading, spacing: 4) {
                    ForEach(deck.chipDefs, id: \.self) { defId in
                        HStack(spacing: 4) {
                            Text("•")
                                .foregroundStyle(accent)
                            Text(GameFormatting.cardDefName(defId, l10n: l10n))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                        }
                    }
                }
                .padding(.top, 2)

                Spacer(minLength: 4)

                Text(l10n.tr("game.arcade.insertCoin"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(tokens.onPrimary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.primary))
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 205, alignment: .topLeading)
            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(tokens.surface1))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(accent.opacity(0.45), lineWidth: 1.1))
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(store.busy)
    }

    // MARK: - Active 5-Slot Arcade Run

    private func arcadeRunView(_ run: GameRunInfo) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if !coachDismissed && run.status != "ended" {
                coachBanner(for: run)
            }

            // Run HUD + Stage Content
            GameSectionCard {
                VStack(alignment: .leading, spacing: 12) {
                    arcadeRunHud(run)
                    Divider().overlay(tokens.borderEtched)

                    switch run.status {
                    case "fighting":
                        arcadeCombatStage(run)
                    case "payday":
                        arcadePaydayStage(run)
                    case "market":
                        arcadeShopStage(run)
                    case "ended":
                        arcadeResultStage(run)
                    default:
                        EmptyView()
                    }
                }
            }

            // Always-visible 5-Slot Left-to-Right Combo Rail
            arcadeFiveSlotRail(run)
        }
    }

    private func coachBanner(for run: GameRunInfo) -> some View {
        let (stepKey, tipKey): (String, String) = {
            if run.status == "market" {
                return ("game.arcade.coach.step2", "game.arcade.coach.tip2")
            }
            if run.round >= run.roundsTotal {
                return ("game.arcade.coach.step3", "game.arcade.coach.tip3")
            }
            return ("game.arcade.coach.step1", "game.arcade.coach.tip1")
        }()
        return HStack(spacing: 8) {
            Text(l10n.tr(stepKey))
                .font(.system(size: 10.5, weight: .black))
                .foregroundStyle(GameInk.onSolid(tokens))
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(Capsule().fill(tokens.prismIris))
            Text(l10n.tr(tipKey))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(tokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button {
                coachDismissed = true
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.prismIris.opacity(0.13)))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tokens.prismIris.opacity(0.4), lineWidth: 0.9))
    }

    private func arcadeRunHud(_ run: GameRunInfo) -> some View {
        HStack(spacing: 8) {
            Text(l10n.tr("game.arcade.roundPill", "\(run.round)", "\(run.roundsTotal)"))
                .font(.system(size: 11.5, weight: .black, design: .monospaced))
                .foregroundStyle(tokens.onPrimary)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(tokens.prismIris))

            HStack(spacing: 4) {
                Text("🎟️")
                    .font(.system(size: 11))
                Text("\(run.credits)")
                    .font(.system(size: 12, weight: .black, design: .monospaced))
                    .foregroundStyle(tokens.prismAmber)
                    .monospacedDigit()
                if run.interestNext > 0 && run.status != "ended" {
                    Text(l10n.tr("game.arcade.interestHint", "\(run.interestNext)"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tokens.success)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Capsule().fill(tokens.surface2))

            if run.hasDebt {
                Text(l10n.tr("game.arcade.hardcoreBadge"))
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.danger)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(tokens.dangerSoft))
            }

            Spacer()

            // Compact live Chips × Mult = Run Power pill
            HStack(spacing: 4) {
                Text("\(run.chips)")
                    .font(.system(size: 11.5, weight: .black, design: .monospaced))
                    .foregroundStyle(tokens.prismCobalt)
                Text("×")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
                Text(String(format: "%.2f", run.mult))
                    .font(.system(size: 11.5, weight: .black, design: .monospaced))
                    .foregroundStyle(tokens.danger)
                Text("=")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
                Text("\(run.power)")
                    .font(.system(size: 12.5, weight: .black, design: .monospaced))
                    .foregroundStyle(tokens.prismAmber)
            }
            .monospacedDigit()
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Capsule().fill(tokens.surface2))

            if run.status != "ended" {
                GameActionButton(title: l10n.tr("game.hack.abandon"), prominent: false, disabled: store.busy) {
                    Task { await store.send("runAbandon") }
                }
            }
        }
    }

    private func arcadeCombatStage(_ run: GameRunInfo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if run.bossPhase == "shield" {
                HStack(spacing: 6) {
                    Text("🛡️").font(.system(size: 12))
                    Text(l10n.tr("game.arcade.bossShieldTip"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(tokens.prismAmber)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.warningSoft))
            }

            HStack(spacing: 10) {
                if let rem = run.fightRemaining, let tot = run.fightTotal {
                    HackathonWaveCountdownText(
                        store: store,
                        remaining: rem,
                        total: tot,
                        deadline: run.fightDeadline
                    )
                } else if let boss = run.boss {
                    Text(l10n.tr("game.hack.bossHp", "\(boss.hp)", "\(boss.maxHp)"))
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.danger)
                }
                Spacer()
                GameActionButton(
                    title: l10n.tr("game.hack.skipFight"),
                    prominent: true,
                    disabled: store.busy
                ) {
                    Task { await store.send("runSkipFight") }
                }
            }
        }
    }

    private func arcadePaydayStage(_ run: GameRunInfo) -> some View {
        let payday = run.payday
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(l10n.tr("game.arcade.paydayTitle", "\(payday?.round ?? run.round)"))
                    .font(.system(size: 14.5, weight: .black))
                    .foregroundStyle(tokens.success)
                Spacer()
                Text("+\(payday?.total ?? 0) 🎟️")
                    .font(.system(size: 15, weight: .black, design: .monospaced))
                    .foregroundStyle(tokens.prismAmber)
            }

            if let payday {
                VStack(spacing: 5) {
                    paydayRow(l10n.tr("game.arcade.paydayBounty"), value: "+\(payday.bounty)")
                    paydayRow(l10n.tr("game.arcade.paydaySpeed"), value: "+\(payday.speedBonus)")
                    paydayRow(l10n.tr("game.arcade.paydayInterest"), value: "+\(payday.interest)")
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
            }

            HStack {
                Spacer()
                GameActionButton(
                    title: l10n.tr("game.arcade.enterShop"),
                    prominent: true,
                    disabled: store.busy
                ) {
                    Task { await store.send("runAdvance") }
                }
            }
        }
    }

    private func paydayRow(_ label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.secondaryForeground)
            Spacer()
            Text(value)
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .foregroundStyle(tokens.foreground)
        }
    }

    private func arcadeShopStage(_ run: GameRunInfo) -> some View {
        let hasFreeSlot = run.slots.contains(where: { $0 == nil })
        let hasUpgradableSlot = run.slots.contains(where: { $0 != nil && $0?.edition != "poly" })
        let nextTitle = run.round >= run.roundsTotal - 1
            ? l10n.tr("game.arcade.fightBoss")
            : l10n.tr("game.arcade.nextRound", "\(run.round + 1)")

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(l10n.tr("game.arcade.shopTitle"))
                    .font(.system(size: 13.5, weight: .black))
                    .foregroundStyle(tokens.foreground)
                Spacer()
                GameActionButton(
                    title: l10n.tr("game.arcade.reroll", "\(run.rerollCost)"),
                    prominent: false,
                    disabled: store.busy || run.credits < run.rerollCost
                ) {
                    Task { await store.send("runReroll") }
                }
            }

            HStack(alignment: .top, spacing: 10) {
                ForEach(run.shopChips) { offer in
                    shopOfferCard(offer, run: run, hasFreeSlot: hasFreeSlot)
                }
            }

            HStack(spacing: 8) {
                GameActionButton(
                    title: l10n.tr("game.arcade.sprayAction"),
                    prominent: false,
                    disabled: store.busy || run.credits < 30 || !hasUpgradableSlot
                ) {
                    Task { await store.send("runShopAction", args: ["action": .string("sprayEdition")]) }
                }

                if run.hasDebt {
                    GameActionButton(
                        title: l10n.tr("game.arcade.clearHardcore"),
                        prominent: false,
                        disabled: store.busy || run.credits < 35
                    ) {
                        Task { await store.send("runShopAction", args: ["action": .string("clearDebt")]) }
                    }
                }

                Spacer()

                GameActionButton(
                    title: nextTitle,
                    prominent: true,
                    disabled: store.busy
                ) {
                    Task { await store.send("runAdvance") }
                }
            }
        }
    }

    private func shopOfferCard(_ offer: GameRunShopChipInfo, run: GameRunInfo, hasFreeSlot: Bool) -> some View {
        let delta = hasFreeSlot ? GameFormatting.simulateArcadeShopBuyDelta(in: run, offer: offer) : 0
        let canBuy = !offer.sold && hasFreeSlot && run.credits >= offer.price
        let accent = GameFormatting.schoolColor(offer.card.school, tokens: tokens)

        return VStack(alignment: .leading, spacing: 7) {
            if let syn = offer.synergy {
                Text("✦ \(GameFormatting.arcadeSynergyLabel(syn, l10n: l10n))")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.success)
                    .lineLimit(1)
            }

            HStack {
                Text(GameFormatting.cardName(offer.card, l10n: l10n))
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer()
                Text(GameFormatting.schoolName(offer.card.school, l10n: l10n))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(accent)
            }

            HStack(spacing: 5) {
                let pillInk: Color = switch offer.card.effectKind {
                case "xmult": GameInk.onAmber(tokens)
                case "mult": GameInk.onDanger(tokens)
                default: GameInk.onSolid(tokens)
                }
                Text(GameFormatting.effectPillText(offer.card, l10n: l10n))
                    .font(.system(size: 10.5, weight: .black, design: .monospaced))
                    .foregroundStyle(pillInk)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(GameFormatting.effectPillFill(offer.card, tokens: tokens)))
                if offer.card.edition != "none" {
                    Text(GameFormatting.editionShortName(offer.card.edition, l10n: l10n))
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(tokens.prismCobalt)
                }
                if offer.cursed {
                    Text("⚠️")
                        .font(.system(size: 10))
                }
            }

            Text(GameFormatting.cardDesc(offer.card, l10n: l10n))
                .font(.system(size: 10.5))
                .foregroundStyle(tokens.secondaryForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 2)

            if !offer.sold && hasFreeSlot && delta != 0 {
                Text(delta > 0 ? l10n.tr("game.bench.equipGain", "\(delta)") : l10n.tr("game.bench.equipLoss", "\(delta)"))
                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(delta > 0 ? tokens.success : tokens.mutedForeground)
            } else if !hasFreeSlot && !offer.sold {
                Text(l10n.tr("game.arcade.slotsFullHint"))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.prismAmber)
            }

            Button {
                Task {
                    await store.send("runShopAction", args: [
                        "action": .string("buyChip"),
                        "index": .number(Double(offer.id)),
                    ])
                }
            } label: {
                Text(offer.sold ? l10n.tr("game.market.sold") : l10n.tr("game.arcade.buyBtn", "\(offer.price)"))
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(canBuy ? tokens.onPrimary : tokens.mutedForeground)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5.5)
                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(canBuy ? tokens.primary : tokens.surface3))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy || !canBuy)
        }
        .padding(11)
        .frame(maxWidth: .infinity, minHeight: 162, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface2))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(offer.synergy != nil && !offer.sold ? tokens.success.opacity(0.65) : tokens.border, lineWidth: offer.synergy != nil ? 1.3 : 0.9)
        )
        .opacity(offer.sold ? 0.5 : 1)
    }

    private func arcadeResultStage(_ run: GameRunInfo) -> some View {
        guard let r = run.result else { return AnyView(EmptyView()) }
        return AnyView(
            VStack(alignment: .leading, spacing: 10) {
                Text(r.won ? l10n.tr("game.arcade.won") : l10n.tr("game.arcade.lost"))
                    .font(.system(size: 15, weight: .black))
                    .foregroundStyle(r.won ? tokens.success : tokens.prismAmber)

                HStack(spacing: 8) {
                    GameStatPill(label: l10n.tr("game.arcade.statPeak"), value: "\(r.peakPower)", accent: tokens.prismAmber)
                    GameStatPill(label: l10n.tr("game.arcade.statKills"), value: "\(r.kills)", accent: tokens.prismCobalt)
                    GameStatPill(label: l10n.tr("game.stat.compute"), value: "+\(r.compute)", accent: tokens.success)
                }

                if let card = r.card {
                    Text(l10n.tr(
                        "game.hack.resultCard",
                        GameFormatting.cardName(card, l10n: l10n),
                        GameFormatting.schoolName(card.school, l10n: l10n),
                        "T\(card.tier)"
                    ))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.prismAmber)
                }

                Text(l10n.tr("game.arcade.pickSaveChip"))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)

                GameFlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(r.memoryCardChoices) { chip in
                        if let def = chip.def {
                            GameActionButton(
                                title: "💾 \(GameFormatting.cardName(chip, l10n: l10n))",
                                prominent: true,
                                disabled: store.busy
                            ) {
                                Task { await store.send("runMemory", args: ["cardDef": .string(def)]) }
                            }
                        }
                    }
                    GameActionButton(
                        title: l10n.tr("game.hack.noMemory"),
                        prominent: r.memoryCardChoices.isEmpty,
                        disabled: store.busy
                    ) {
                        Task { await store.send("runMemory", args: ["cardDef": .null]) }
                    }
                }
            }
        )
    }

    private func arcadeFiveSlotRail(_ run: GameRunInfo) -> some View {
        let slots: [GameCardInfo?] = (0..<5).map { idx in idx < run.slots.count ? run.slots[idx] : nil }
        return GameSectionCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(l10n.tr("game.arcade.railTitle"))
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    if let hand = run.hand {
                        Text(GameFormatting.buildHandName(hand, l10n: l10n))
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(tokens.prismIris)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(tokens.prismIris.opacity(0.14)))
                    }
                    Spacer()
                    Text(l10n.tr("game.arcade.railHint"))
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.mutedForeground)
                }

                HStack(alignment: .top, spacing: 6) {
                    ForEach(0..<5, id: \.self) { idx in
                        if let card = slots[idx] {
                            BalatroCardView(
                                card: card,
                                inRail: true,
                                slotIndex: idx,
                                slotCount: 5,
                                runMode: true,
                                busy: store.busy || run.status == "ended",
                                onTap: {},
                                onSwap: { from, to in
                                    Task {
                                        await store.send("runSwapSlots", args: [
                                            "from": .number(Double(from)),
                                            "to": .number(Double(to)),
                                        ])
                                    }
                                },
                                onSell: { slotIdx in
                                    Task {
                                        await store.send("runSellSlot", args: [
                                            "slot": .number(Double(slotIdx)),
                                        ])
                                    }
                                }
                            )
                            .draggable(card.id)
                            .dropDestination(for: String.self) { items, _ in
                                guard run.status != "ended", !store.busy, let draggedId = items.first,
                                      let fromIdx = slots.firstIndex(where: { $0?.id == draggedId }),
                                      fromIdx != idx
                                else { return false }
                                Task {
                                    await store.send("runSwapSlots", args: [
                                        "from": .number(Double(fromIdx)),
                                        "to": .number(Double(idx)),
                                    ])
                                }
                                return true
                            }
                        } else {
                            VStack(spacing: 4) {
                                Text("#\(idx + 1)")
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .foregroundStyle(tokens.mutedForeground)
                                Text(l10n.tr("game.arcade.emptySlot"))
                                    .font(.system(size: 10))
                                    .foregroundStyle(tokens.mutedForeground)
                            }
                            .frame(maxWidth: .infinity, minHeight: 156)
                            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(tokens.surface2.opacity(0.6)))
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .strokeBorder(tokens.borderEtched, style: StrokeStyle(lineWidth: 1.2, dash: [5, 4]))
                            )
                            .dropDestination(for: String.self) { items, _ in
                                guard run.status != "ended", !store.busy, let draggedId = items.first,
                                      let fromIdx = slots.firstIndex(where: { $0?.id == draggedId }),
                                      fromIdx != idx
                                else { return false }
                                Task {
                                    await store.send("runSwapSlots", args: [
                                        "from": .number(Double(fromIdx)),
                                        "to": .number(Double(idx)),
                                    ])
                                }
                                return true
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Legacy Classic Run Fallback (for in-flight pre-v4 runs)

    private func classicRunView(_ run: GameRunInfo) -> some View {
        GameSectionCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(GameFormatting.arcadeDifficultyLabel(run.env, fallback: run.envName, l10n: l10n))
                        .font(.system(size: 13, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.prismIris)
                    Text("· \(l10n.tr("game.hack.step", "\(run.leg + 1)", "\(run.legs)", "\(run.step + 1)", "\(run.steps)"))")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(tokens.secondaryForeground)
                    Spacer()
                    GameStatPill(label: l10n.tr("game.hack.credits"), value: "\(run.credits)", accent: tokens.prismAmber)
                    GameStatPill(label: l10n.tr("game.stat.power"), value: "\(run.power)", accent: tokens.prismCobalt)
                    if run.status != "ended" {
                        GameActionButton(title: l10n.tr("game.hack.abandon"), prominent: false, disabled: store.busy) {
                            Task { await store.send("runAbandon") }
                        }
                    }
                }

                Divider().overlay(tokens.borderEtched)

                switch run.status {
                case "choosing":
                    HStack(spacing: 8) {
                        Text(l10n.tr("game.hack.chooseRoad"))
                            .font(.system(size: 12))
                            .foregroundStyle(tokens.secondaryForeground)
                        ForEach(Array(run.paths.enumerated()), id: \.offset) { idx, node in
                            GameActionButton(title: l10n.tr("game.node.\(node)"), prominent: true, disabled: store.busy) {
                                Task { await store.send("runChoose", args: ["option": .number(Double(idx))]) }
                            }
                        }
                    }
                case "fighting":
                    arcadeCombatStage(run)
                case "reward":
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            ForEach(Array(run.rewardOptions.enumerated()), id: \.offset) { idx, perk in
                                GamePerkChoiceButton(perk: perk, recommended: false, disabled: store.busy) {
                                    Task { await store.send("runPick", args: ["option": .number(Double(idx))]) }
                                }
                            }
                        }
                        GameActionButton(title: l10n.tr("game.hack.skipReward", "\(run.skipCredits)"), prominent: false, disabled: store.busy) {
                            Task { await store.send("runPick", args: ["option": .number(Double(run.rewardOptions.count))]) }
                        }
                    }
                case "market":
                    VStack(alignment: .leading, spacing: 8) {
                        GameActionButton(title: l10n.tr("game.market.leave"), prominent: true, disabled: store.busy) {
                            Task { await store.send("runCoffee", args: ["action": .string("leave")]) }
                        }
                    }
                case "coffee":
                    GameActionButton(title: l10n.tr("game.coffee.espresso"), prominent: true, disabled: store.busy) {
                        Task { await store.send("runCoffee", args: ["action": .string("espresso")]) }
                    }
                case "ended":
                    if let r = run.result {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(r.won ? l10n.tr("game.arcade.won") : l10n.tr("game.arcade.lost"))
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundStyle(r.won ? tokens.success : tokens.prismAmber)
                            Text(l10n.tr("game.hack.summary", "\(r.nodesCleared)", "\(r.compute)"))
                                .font(.system(size: 12))
                                .foregroundStyle(tokens.secondaryForeground)
                            GameActionButton(title: l10n.tr("game.hack.noMemory"), prominent: true, disabled: store.busy) {
                                Task { await store.send("runMemory", args: ["perkId": .null]) }
                            }
                        }
                    }
                default:
                    EmptyView()
                }
            }
        }
    }
}

/// 1 Hz leaf view so Challenge wave deadline counts down smoothly while honoring PrismEnergyPolicy.
private struct HackathonWaveCountdownText: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let store: GameStore
    let remaining: Int
    let total: Int
    let deadline: Double?

    var body: some View {
        let constrained = PrismEnergyMonitor.shared.conditions.isConstrained
        let step: TimeInterval = constrained ? 2.0 : 1.0
        if deadline == nil {
            Text(l10n.tr("game.hack.waveStatus", "\(remaining)", "\(total)", "0"))
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.foreground)
                .monospacedDigit()
        } else {
            TimelineView(.periodic(from: .now, by: step)) { timeline in
                let leftSec = deadline.map {
                    max(0, Int((($0 - store.estimatedServerNow(at: timeline.date)) / 1000).rounded(.up)))
                } ?? 0
                Text(l10n.tr("game.hack.waveStatus", "\(remaining)", "\(total)", "\(leftSec)"))
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(leftSec <= 10 ? tokens.danger : tokens.foreground)
                    .monospacedDigit()
            }
        }
    }
}

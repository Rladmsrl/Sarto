import PrismDesign
import SartoProtocol
import SwiftUI

/// Option B — 3-Pick-1 Ace Supply Drop for every 3 completed Todos (a chip, an empower and a
/// mechanic upgrade), all face-up at once; every pick also pays the crate's base coins.
/// One click grants the chosen reward (and chains seamlessly into the next crate if more remain).
struct TodoAirdropChoiceSheet: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let onClose: () -> Void

    @State private var revealedCount = 0
    @State private var pickedOption: Int? = nil
    @State private var hoveredOption: Int? = nil
    @State private var selectTask: Task<Void, Never>? = nil
    /// What the last pick granted, shown briefly so a pick is confirmed before the next offer.
    @State private var grantStamp: String? = nil
    @State private var stampTask: Task<Void, Never>? = nil
    /// Keeps the last crate's cards and confirmation stamp visible for 650ms before closing.
    @State private var closingAfterGrant = false
    @State private var lastOffer: GameTodoCrateOffer? = nil

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let offer = state.todoCrate.offer ?? ((closingAfterGrant || pickedOption != nil) ? lastOffer : nil)

        VStack(spacing: 15) {
            // Header
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 7) {
                    Image(systemName: "gift.fill")
                        .font(.system(size: 17))
                        .foregroundStyle(tokens.prismIris)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 7) {
                            Text(l10n.tr("game.supply.title"))
                                .font(.system(size: 16, weight: .black))
                                .foregroundStyle(tokens.foreground)
                            if state.todoCrate.pending > 0 {
                                Text(l10n.tr("game.supply.remaining", "\(state.todoCrate.pending)"))
                                    .font(.system(size: 10, weight: .bold))
                                    .monospacedDigit()
                                    .foregroundStyle(GameInk.onAmber(tokens))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(tokens.prismAmber))
                            }
                        }
                        HStack(spacing: 7) {
                            Text(l10n.tr("game.supply.subtitle"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.secondaryForeground)
                            if let baseCoins = offer?.baseCoins, baseCoins > 0 {
                                Text(l10n.tr("game.supply.baseCoins", GameFormatting.formatCompact(baseCoins)))
                                    .font(.system(size: 10, weight: .bold))
                                    .monospacedDigit()
                                    .foregroundStyle(tokens.prismAmberInk)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                            }
                        }
                    }
                }
                Spacer()
                Button(l10n.tr("game.supply.later")) {
                    onClose()
                }
                .buttonStyle(GamePressableButtonStyle())
                .keyboardShortcut(.cancelAction)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(tokens.mutedForeground)
            }

            // 3 Face-Up Strategic Choices
            if let offer {
                HStack(alignment: .top, spacing: 11) {
                    ForEach(offer.choices) { choice in
                        let shown = !animateEnabled || revealedCount > choice.index
                        let isPicked = pickedOption == choice.index
                        let dimmed = pickedOption != nil && !isPicked

                        choiceCard(choice, isPicked: isPicked)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                            .opacity(shown ? (dimmed ? 0.32 : 1.0) : 0.0)
                            .scaleEffect(shown ? (isPicked ? 1.04 : (hoveredOption == choice.index ? 1.015 : 1.0)) : 0.90)
                            .offset(y: shown ? (isPicked ? -4 : 0) : 12)
                            .animation(bounce, value: shown)
                            .animation(bounce, value: isPicked)
                            .animation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion), value: hoveredOption)
                            .onHover { hovering in
                                hoveredOption = hovering ? choice.index : (hoveredOption == choice.index ? nil : hoveredOption)
                            }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            } else {
                Text(l10n.tr("game.command.noCrate"))
                    .font(.system(size: 12.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .padding(.vertical, 28)
            }
        }
        .padding(20)
        .frame(width: 660)
        .overlay(alignment: .bottom) {
            if let grantStamp {
                Label(grantStamp, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(GameInk.onSuccess(tokens))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(tokens.success))
                    .padding(.bottom, 12)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .allowsHitTesting(false)
            }
        }
        .animation(PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion), value: grantStamp)
        .onDisappear { stampTask?.cancel() }
        .background(tokens.background)
        .task(id: state.todoCrate.offer?.id) {
            guard let currentOffer = state.todoCrate.offer else { return }
            lastOffer = currentOffer
            pickedOption = nil
            closingAfterGrant = false
            let totalChoices = max(1, currentOffer.choices.count)
            if !animateEnabled {
                revealedCount = totalChoices
                return
            }
            revealedCount = 0
            for i in 1...totalChoices {
                try? await Task.sleep(nanoseconds: UInt64(i == 1 ? 30_000_000 : 75_000_000))
                guard !Task.isCancelled else { return }
                revealedCount = i
            }
        }
        .onChange(of: state.todoCrate.offer?.id) { _, nextId in
            if nextId != nil {
                pickedOption = nil
                closingAfterGrant = false
                lastOffer = state.todoCrate.offer
            } else if !closingAfterGrant && grantStamp == nil && pickedOption == nil {
                onClose()
            }
        }
        .onDisappear {
            selectTask?.cancel()
            selectTask = nil
        }
    }

    private func showGrantStamp(power: Int, coins: Int, perk: GamePerkInfo?) {
        let text: String
        if let perk {
            let name = GameFormatting.perkName(perk, l10n: l10n)
            text = power > 0
                ? l10n.tr("game.supply.stampPerkPower", name, GameFormatting.formatCompact(power))
                : l10n.tr("game.supply.stampPerk", name)
        } else if power > 0 {
            text = l10n.tr("game.supply.stampPower", GameFormatting.formatCompact(power))
        } else if coins > 0 {
            text = l10n.tr("game.supply.stampCoins", GameFormatting.formatCompact(coins))
        } else {
            text = l10n.tr("game.supply.stampBench")
        }
        grantStamp = text
        stampTask?.cancel()
        stampTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            guard !Task.isCancelled else { return }
            grantStamp = nil
            if store.state?.todoCrate.offer == nil && !closingAfterGrant && pickedOption == nil {
                onClose()
            }
        }
    }

    private func select(option: Int, autoEquip: Bool = false, perk: GamePerkInfo? = nil) {
        guard pickedOption == nil, !closingAfterGrant, !store.busy else { return }
        lastOffer = state.todoCrate.offer ?? lastOffer
        pickedOption = option
        let previousOfferId = state.todoCrate.offer?.id
        selectTask?.cancel()
        selectTask = Task { @MainActor in
            if animateEnabled {
                try? await Task.sleep(nanoseconds: 140_000_000)
            }
            guard !Task.isCancelled else {
                pickedOption = nil
                return
            }
            var args: [String: JSONValue] = ["option": .number(Double(option))]
            if autoEquip { args["autoEquip"] = .bool(true) }
            let powerBefore = store.state?.power ?? 0
            let coinsBefore = store.state?.compute ?? 0
            let ok = await store.send("pickTodoCrate", args: args)
            guard !Task.isCancelled else { return }
            if ok {
                let closingFinal = (store.state?.todoCrate.pending ?? 0) <= 0
                    || store.state?.todoCrate.offer == nil
                if closingFinal {
                    closingAfterGrant = true
                }
                showGrantStamp(
                    power: (store.state?.power ?? 0) - powerBefore,
                    coins: (store.state?.compute ?? 0) - coinsBefore,
                    perk: perk
                )
                if closingFinal {
                    // Hold the sheet a moment so the stamp is seen before it closes.
                    if animateEnabled {
                        try? await Task.sleep(nanoseconds: 650_000_000)
                        guard !Task.isCancelled else { return }
                    }
                    onClose()
                } else if store.state?.todoCrate.offer?.id == previousOfferId {
                    // Server kept the same offer id; unlock buttons so the sheet never freezes.
                    pickedOption = nil
                }
            } else {
                pickedOption = nil
                if store.state?.todoCrate.offer == nil {
                    onClose()
                }
            }
        }
    }

    @ViewBuilder
    private func choiceCard(_ choice: GameTodoCrateChoice, isPicked: Bool) -> some View {
        switch choice.kind {
        case "card":
            if let card = choice.card {
                cardChoiceView(choice: choice, card: card, isPicked: isPicked)
            } else if choice.coins > 0 || choice.freeRerolls > 0 {
                jackpotChoiceView(choice: choice, isPicked: isPicked)
            }
        case "empower":
            if let emp = choice.empower {
                empowerChoiceView(choice: choice, empower: emp, isPicked: isPicked)
            } else if choice.coins > 0 || choice.freeRerolls > 0 {
                jackpotChoiceView(choice: choice, isPicked: isPicked)
            }
        case "perk":
            if let perk = choice.perk {
                perkChoiceView(choice: choice, perk: perk, isPicked: isPicked)
            }
        default:
            jackpotChoiceView(choice: choice, isPicked: isPicked)
        }
    }

    private func perkAccent(_ perk: GamePerkInfo) -> (fill: Color, ink: Color) {
        switch perk.rarity {
        case "legendary":
            return (tokens.prismAmber, tokens.prismAmberInk)
        case "rare":
            return (tokens.prismIris, tokens.prismIris)
        default:
            return (
                GameFormatting.schoolColor(perk.school, tokens: tokens),
                GameFormatting.schoolTextColor(perk.school, tokens: tokens)
            )
        }
    }

    private func perkFamilyIcon(_ family: String) -> String {
        switch family {
        case "prompt": return "text.bubble.fill"
        case "tool": return "wrench.and.screwdriver.fill"
        default: return "shippingbox.fill"
        }
    }

    private func perkChoiceView(choice: GameTodoCrateChoice, perk: GamePerkInfo, isPicked: Bool) -> some View {
        let accent = perkAccent(perk)
        let ownedCount = state.perks.filter { $0.id == perk.id }.count

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(l10n.tr("game.supply.tagPerk"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(accent.ink)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(accent.fill.opacity(0.14)))
                Spacer()
                Text(l10n.lookup("game.rarity.\(perk.rarity)") ?? perk.rarity)
                    .font(.system(size: 10, weight: .black))
                    .foregroundStyle(perk.rarity == "common" ? tokens.secondaryForeground : accent.ink)
            }

            Spacer(minLength: 4)

            VStack(alignment: .leading, spacing: 5) {
                Image(systemName: perkFamilyIcon(perk.family))
                    .font(.system(size: 20))
                    .foregroundStyle(accent.ink)
                Text(GameFormatting.perkName(perk, l10n: l10n))
                    .font(.system(size: 15, weight: .black))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Text(GameFormatting.schoolName(perk.school, l10n: l10n))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(GameFormatting.schoolTextColor(perk.school, tokens: tokens))
                Text(GameFormatting.perkDesc(perk, l10n: l10n))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if choice.powerGain > 0 {
                Text("+\(GameFormatting.formatCompact(choice.powerGain)) \(l10n.tr("game.stat.power"))")
                    .font(.system(size: 11.5, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tokens.success)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.successSoft))
            } else {
                Text(l10n.tr("game.supply.perkBattleOnly"))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.surface2))
            }

            Text(ownedCount > 0
                ? l10n.tr("game.supply.perkOwned", "\(ownedCount)")
                : l10n.tr("game.supply.perkPermanent"))
                .font(.system(size: 10))
                .monospacedDigit()
                .foregroundStyle(tokens.mutedForeground)

            Spacer(minLength: 6)

            Button {
                select(option: choice.index, perk: perk)
            } label: {
                let buttonInk: Color = {
                    switch perk.rarity {
                    case "legendary":
                        return GameInk.onAmber(tokens)
                    case "rare":
                        return GameInk.onSolid(tokens)
                    default:
                        switch perk.school {
                        case "review":
                            return GameInk.onAmber(tokens)
                        case "rewrite":
                            return GameInk.onDanger(tokens)
                        case "test":
                            return GameInk.onSuccess(tokens)
                        default:
                            return GameInk.onSolid(tokens)
                        }
                    }
                }()
                Text(l10n.tr("game.supply.pickPerk"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(buttonInk)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(accent.fill))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy || pickedOption != nil || closingAfterGrant)
            .keyboardShortcut(KeyEquivalent(Character("\(choice.index + 1)")), modifiers: [])
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 236, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(LinearGradient(
                    colors: [accent.fill.opacity(perk.rarity == "legendary" ? 0.22 : 0.14), tokens.surface1],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isPicked ? tokens.prismAmber : accent.fill.opacity(0.55), lineWidth: isPicked ? 2.2 : 1.1)
        )
    }

    private func cardChoiceView(choice: GameTodoCrateChoice, card: GameCardInfo, isPicked: Bool) -> some View {
        let accent = GameFormatting.editionBorderColor(card.edition, fallback: GameFormatting.schoolColor(card.school, tokens: tokens), tokens: tokens)
        let pillAccent = GameFormatting.editionAccent(card.edition, uncoated: GameFormatting.schoolColor(card.school, tokens: tokens), tokens: tokens)
        let inkAccent = GameFormatting.editionTextColor(card.edition, uncoated: GameFormatting.schoolTextColor(card.school, tokens: tokens), tokens: tokens)
        let sim = store.memoizedSim("crate:\(card.id):\(card.tier):\(card.edition):\(card.def ?? "")", in: state) {
            GameFormatting.simulateEquipDelta(in: state, card: card)
        }
        let hasEmptySlot = state.slots.count < state.slotCount
            || state.slots.prefix(state.slotCount).contains(where: { $0 == nil })
        let canAutoEquip = sim.delta > 0 || hasEmptySlot
        let primaryLabel: String = {
            if canAutoEquip && sim.delta > 0 {
                return l10n.tr("game.supply.pickAndEquip", GameFormatting.formatCompact(sim.delta))
            }
            if canAutoEquip {
                return l10n.tr("game.supply.pickAndEquipSimple")
            }
            return l10n.tr("game.supply.pickToBench")
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(l10n.tr("game.supply.tagCard"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(inkAccent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(pillAccent.opacity(0.14)))
                Spacer()
                Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                    .font(.system(size: 10, weight: .black))
                    .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
            }

            Spacer(minLength: 4)

            VStack(alignment: .leading, spacing: 5) {
                if card.edition != "none" {
                    GameFormatting.editionText(card.edition, short: false, l10n: l10n)
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(inkAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(pillAccent.opacity(0.14)))
                }

                Text(GameFormatting.cardName(card, l10n: l10n))
                    .font(.system(size: 15, weight: .black))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)

                Text(GameFormatting.effectPillText(card, l10n: l10n))
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(inkAccent)

                Text(GameFormatting.cardDesc(card, l10n: l10n))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if sim.delta != 0 {
                let deltaText = sim.delta > 0
                    ? "+\(GameFormatting.formatCompact(sim.delta))"
                    : GameFormatting.formatCompact(sim.delta)
                Text("\(deltaText) \(l10n.tr("game.stat.power"))")
                    .font(.system(size: 11, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(sim.delta > 0 ? tokens.success : tokens.mutedForeground)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .fill(sim.delta > 0 ? tokens.successSoft : tokens.surface2)
                    )
            }

            Spacer(minLength: 6)

            VStack(spacing: 5) {
                Button {
                    select(option: choice.index, autoEquip: canAutoEquip)
                } label: {
                    Text(primaryLabel)
                        .font(.system(size: 11.5, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(canAutoEquip ? GameInk.onSuccess(tokens) : tokens.onPrimary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(canAutoEquip ? tokens.success : tokens.primary)
                        )
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(store.busy || pickedOption != nil || closingAfterGrant)
                .keyboardShortcut(KeyEquivalent(Character("\(choice.index + 1)")), modifiers: [])

                if canAutoEquip {
                    Button {
                        select(option: choice.index, autoEquip: false)
                    } label: {
                        Text(l10n.tr("game.supply.sendToBench"))
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                    }
                    .buttonStyle(GamePressableButtonStyle())
                    .disabled(store.busy || pickedOption != nil || closingAfterGrant)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 236, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(LinearGradient(
                    colors: [accent.opacity(0.14), tokens.surface1],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isPicked ? tokens.prismAmber : accent.opacity(0.55), lineWidth: isPicked ? 2.2 : 1.1)
        )
    }

    private func empowerChoiceView(
        choice: GameTodoCrateChoice,
        empower: GameTodoCrateEmpowerPreview,
        isPicked: Bool
    ) -> some View {
        let accent = tokens.prismIris
        let chipName = empower.cardDef.map { GameFormatting.cardDefName($0, l10n: l10n) }
            ?? l10n.tr("game.crate.equippedChip")
        let slotIdx = state.slots.firstIndex(where: { $0?.id == empower.cardId })
        let powerGain: Int = {
            guard let slotIdx else { return 0 }
            let key = "empower:\(empower.mode):\(slotIdx):\(empower.toTier ?? 0)"
            return store.memoizedSim(key, in: state) {
                let delta = empower.mode == "tier"
                    ? GameFormatting.simulateTierUpgradeDelta(in: state, slot: slotIdx, targetTier: empower.toTier)
                    : GameFormatting.simulateEditionUpgradeDelta(in: state, slot: slotIdx)
                return GameFormatting.EquipDeltaSimulation(delta: delta, targetSlot: slotIdx)
            }.delta
        }()
        let headline: String = {
            if empower.mode == "tier" {
                return l10n.tr("game.supply.tierUpTitle", chipName, "\(empower.fromTier ?? 1)", "\(empower.toTier ?? 2)")
            }
            let targetEd = GameFormatting.editionLabel(empower.toEdition ?? "foil", l10n: l10n)
            return l10n.tr("game.supply.editionUpTitle", chipName, targetEd)
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(l10n.tr("game.supply.tagEmpower"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(accent.opacity(0.14)))
                Spacer()
                if empower.savedCoins > 0 {
                    Text(l10n.tr("game.supply.saveCoins", GameFormatting.formatCompact(empower.savedCoins)))
                        .font(.system(size: 9.5, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(tokens.prismAmberInk)
                }
            }

            Spacer(minLength: 4)

            VStack(alignment: .leading, spacing: 6) {
                Image(systemName: "sparkles")
                    .font(.system(size: 22))
                    .foregroundStyle(tokens.prismIris)
                Text(headline)
                    .font(.system(size: 14.5, weight: .black))
                    .foregroundStyle(tokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                Text(empower.mode == "tier" ? l10n.tr("game.inspector.tierSub") : l10n.tr("game.inspector.editionSub"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(2)
            }

            if powerGain > 0 {
                Text("+\(GameFormatting.formatCompact(powerGain)) \(l10n.tr("game.stat.power"))")
                    .font(.system(size: 11.5, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tokens.success)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.successSoft))
            }

            Spacer(minLength: 6)

            Button {
                select(option: choice.index)
            } label: {
                Text(l10n.tr("game.supply.pickEmpower"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(GameInk.onSolid(tokens))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(accent))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy || pickedOption != nil || closingAfterGrant)
            .keyboardShortcut(KeyEquivalent(Character("\(choice.index + 1)")), modifiers: [])
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 236, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(LinearGradient(
                    colors: [accent.opacity(0.14), tokens.surface1],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isPicked ? tokens.prismAmber : accent.opacity(0.52), lineWidth: isPicked ? 2.2 : 1.1)
        )
    }

    private func jackpotChoiceView(choice: GameTodoCrateChoice, isPicked: Bool) -> some View {
        let accent = tokens.prismAmber

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(l10n.tr("game.supply.tagJackpot"))
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(accent.opacity(0.14)))
                Spacer()
            }

            Spacer(minLength: 4)

            VStack(alignment: .leading, spacing: 6) {
                Image(systemName: "dollarsign.circle.fill")
                    .font(.system(size: 22))
                    .foregroundStyle(tokens.prismAmberInk)
                Text(l10n.tr("game.supply.jackpotTitle", GameFormatting.formatCompact(choice.coins)))
                    .font(.system(size: 17, weight: .black))
                    .monospacedDigit()
                    .foregroundStyle(tokens.prismAmberInk)
                if choice.freeRerolls > 0 {
                    Text(l10n.tr("game.supply.jackpotRerolls", "\(choice.freeRerolls)"))
                        .font(.system(size: 11, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(tokens.prismCobalt)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.prismCobalt.opacity(0.13)))
                }
                Text(l10n.tr("game.supply.jackpotSub"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(2)
            }

            Spacer(minLength: 6)

            Button {
                select(option: choice.index)
            } label: {
                Text(l10n.tr("game.supply.pickJackpot"))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(accent))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(store.busy || pickedOption != nil || closingAfterGrant)
            .keyboardShortcut(KeyEquivalent(Character("\(choice.index + 1)")), modifiers: [])
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 236, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(LinearGradient(
                    colors: [accent.opacity(0.15), tokens.surface1],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isPicked ? tokens.prismAmber : accent.opacity(0.55), lineWidth: isPicked ? 2.2 : 1.1)
        )
    }
}

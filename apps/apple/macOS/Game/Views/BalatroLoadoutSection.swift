import PrismDesign
import SartoProtocol
import SwiftUI

/// Build tab (v3.0): Focused full-width Active Chip Rail + Bench Chips (with Blind Pack Shop &
/// Codex moved to their dedicated sidebar page, eliminating 5-slot collapse and nested scrolling).
struct BalatroLoadoutSection: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var store: GameStore
    let state: GameStateInfo
    var animator: BalatroScoringAnimator
    let onRequestConfirm: (GameConfirmModal) -> Void
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void
    var onNavigateToPacks: () -> Void = {}

    @State private var inspectedSlot: Int? = nil
    @State private var availableWidth: CGFloat = 0

    private typealias BenchEntry = GameStore.LoadoutAnalysisCache.BenchEntry

    var body: some View {
        let analysis = store.loadoutAnalysis(for: state)
        let benchEntries = analysis.benchEntries
        let nonUpgrades = analysis.nonUpgrades
        let mergeGroup = analysis.mergeGroup
        let optimalOrder = analysis.optimalOrder
        let visibleSlots = max(3, state.slotCount)
        let compactRail = visibleSlots >= 5 && availableWidth < 680
        let benchColumns = availableWidth >= 560
            ? [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
            : [GridItem(.flexible(), spacing: 8)]

        VStack(alignment: .leading, spacing: 12) {
            // Card 1: Full-width Active Chip Rail (surface1 outer card -> surface2 slot cards)
            GameSectionCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(l10n.tr("game.balatro.railTitle"))
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundStyle(tokens.foreground)
                            .lineLimit(1)

                        if let hand = state.buildHand {
                            RailHandBadgeView(hand: hand, animator: animator)
                        }

                        Spacer(minLength: 4)

                        if let opt = optimalOrder {
                            Button {
                                let orderJson = opt.order.map { id -> JSONValue in
                                    id.map(JSONValue.string) ?? .null
                                }
                                Task { await store.send("reorderSlots", args: ["order": .array(orderJson)]) }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "sparkles")
                                        .font(.system(size: 9.5, weight: .bold))
                                    Text(l10n.tr("game.rail.autoOrder", GameFormatting.formatCompact(opt.gain)))
                                        .font(.system(size: 10.5, weight: .bold))
                                        .monospacedDigit()
                                }
                                    .foregroundStyle(GameInk.onSuccess(tokens))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3.5)
                                    .background(Capsule().fill(tokens.success))
                            }
                            .buttonStyle(GamePressableButtonStyle())
                            .disabled(store.busy)
                        }
                    }

                    RailShakeContainer(animator: animator) {
                        HStack(alignment: .center, spacing: compactRail ? 3 : 5) {
                            ForEach(0..<visibleSlots, id: \.self) { idx in
                                if idx > 0 {
                                    Image(systemName: "arrow.right")
                                        .font(.system(size: compactRail ? 8 : 9.5, weight: .bold))
                                        .foregroundStyle(tokens.placeholder)
                                }
                                BalatroSlotView(
                                    store: store,
                                    state: state,
                                    slot: idx,
                                    compactRail: compactRail,
                                    recommendedBenchCardId: benchEntries.first?.card.id,
                                    animator: animator,
                                    inspectedSlot: $inspectedSlot,
                                    onOpenPacks: onNavigateToPacks
                                )
                            }
                        }
                        // Every slot takes the tallest card's height, so the footers line up.
                        .fixedSize(horizontal: false, vertical: true)
                    }

                    if let candidate = mergeGroup {
                        mergeBannerView(candidate)
                    }
                }
            }

            // Legacy 3-slot shop fallback for older servers without blind packs
            if state.packShop.packs.isEmpty && !state.shop.items.isEmpty {
                chipShopTray(shopEntries: analysis.shopEntries)
            }

            // Card 2: Bench Chips (surface1 outer card -> surface2 rows)
            GameSectionCard {
                VStack(alignment: .leading, spacing: 9) {
                    HStack(spacing: 6) {
                        Text(l10n.tr("game.balatro.collectionTitle", "\(benchEntries.count)"))
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundStyle(tokens.foreground)
                            .monospacedDigit()
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if !nonUpgrades.isEmpty {
                            Button {
                                onRequestConfirm(.salvage)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "arrow.3.trianglepath")
                                        .font(.system(size: 9.5, weight: .bold))
                                    Text(l10n.tr("game.salvage.allBtn", "\(nonUpgrades.count)"))
                                        .font(.system(size: 10.5, weight: .bold))
                                        .monospacedDigit()
                                }
                                .foregroundStyle(tokens.prismAmberInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.prismAmber.opacity(0.14)))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(tokens.prismAmber.opacity(0.45), lineWidth: 0.85)
                                )
                                .fixedSize()
                            }
                            .buttonStyle(GamePressableButtonStyle())
                            .disabled(store.busy)
                            .help(l10n.tr("game.salvage.allHelp"))
                        }
                    }

                    if benchEntries.isEmpty {
                        VStack(spacing: 8) {
                            Text(l10n.tr("game.loadout.noCards"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.mutedForeground)
                                .multilineTextAlignment(.center)
                            if !state.packShop.packs.isEmpty {
                                GameActionButton(
                                    title: l10n.tr("game.loadout.goPacks"),
                                    prominent: false,
                                    disabled: false,
                                    action: onNavigateToPacks
                                )
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.surface2.opacity(0.75)))
                        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))
                    } else {
                        LazyVGrid(columns: benchColumns, spacing: 7) {
                            ForEach(benchEntries) { entry in
                                BenchChipRow(
                                    card: entry.card,
                                    delta: entry.sim.delta,
                                    mergeCount: entry.mergeCount,
                                    busy: store.busy,
                                    onEquip: {
                                        Task {
                                            await store.send("equipCard", args: [
                                                "cardId": .string(entry.card.id),
                                                "slot": .number(Double(entry.sim.targetSlot)),
                                            ])
                                        }
                                    },
                                    onSalvage: {
                                        Task {
                                            await store.send("salvageCard", args: [
                                                "cardId": .string(entry.card.id),
                                            ])
                                        }
                                    }
                                )
                                .draggable(entry.card.id)
                            }
                        }
                    }
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            availableWidth = width
        }
        .onChange(of: state.slots) { _, nextSlots in
            if let open = inspectedSlot {
                let stillPresent = open < nextSlots.count && nextSlots[open] != nil
                if !stillPresent { inspectedSlot = nil }
            }
        }
    }

    private func chipShopTray(shopEntries: [Int: GameStore.LoadoutAnalysisCache.ShopEntry]) -> some View {
        let shop = state.shop
        let hasFree = shop.freeRerolls > 0
        let canReroll = hasFree || state.compute >= shop.rerollCost
        let rerollTitle = hasFree
            ? l10n.tr("game.shop.rerollFree", "\(shop.freeRerolls)")
            : l10n.tr("game.shop.rerollCoins", GameFormatting.formatCompact(shop.rerollCost))

        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 6) {
                Text("\(Image(systemName: "cart.fill")) \(l10n.tr("game.shop.title"))")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                Spacer(minLength: 4)
                Button {
                    Task { await store.send("rerollShop") }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 9.5, weight: .bold))
                        Text(rerollTitle)
                            .font(.system(size: 10.5, weight: .bold))
                            .monospacedDigit()
                    }
                    .foregroundStyle(hasFree ? GameInk.onSuccess(tokens) : (canReroll ? tokens.foreground : tokens.mutedForeground))
                    .padding(.horizontal, 8.5)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(hasFree ? tokens.success : (canReroll ? tokens.surface1 : Color.clear))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(
                                hasFree ? tokens.success : tokens.border,
                                style: StrokeStyle(lineWidth: 0.85, dash: canReroll ? [] : [3, 3])
                            )
                    )
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(store.busy || !canReroll)
            }

            HStack(alignment: .top, spacing: 8) {
                ForEach(shop.items) { item in
                    let entry = shopEntries[item.index]
                    ShopChipCard(
                        item: item,
                        delta: entry?.delta ?? 0,
                        potentialDelta: entry?.potentialDelta ?? 0,
                        completesMerge: entry?.completesMerge ?? false,
                        canAfford: state.compute >= item.price,
                        busy: store.busy
                    ) {
                        let hasEmpty = state.slots.count < state.slotCount
                            || state.slots.prefix(state.slotCount).contains(where: { $0 == nil })
                        Task {
                            await store.send("buyShopChip", args: [
                                "index": .number(Double(item.index)),
                                "autoEquip": .bool(hasEmpty),
                            ])
                        }
                    }
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(tokens.surface2))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
    }

    private func sendMerge(_ candidate: GameFormatting.MergeCandidate) {
        Task {
            let powerBefore = store.state?.power ?? 0
            let ok = await store.send("merge", args: [
                "cardIds": .array(candidate.cardIds.map(JSONValue.string)),
            ])
            if ok {
                store.pulseForgedCard(school: candidate.school, tier: candidate.tier + 1, powerBefore: powerBefore)
                onActionVfx(.merge(
                    school: candidate.school,
                    fromTier: candidate.tier,
                    toTier: candidate.tier + 1
                ))
            }
        }
    }

    private func mergeBannerView(_ candidate: GameFormatting.MergeCandidate) -> some View {
        let costLine: String = {
            if candidate.needMaterial > 0 {
                let matName = l10n.lookup("game.mat.\(candidate.materialKey)") ?? candidate.materialKey
                return l10n.tr(
                    "game.balatro.mergeCost",
                    GameFormatting.formatCompact(candidate.needCompute),
                    GameFormatting.formatCompact(candidate.needMaterial),
                    matName
                )
            }
            return l10n.tr("game.balatro.mergeCostCoins", GameFormatting.formatCompact(candidate.needCompute))
        }()

        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(l10n.tr(
                    "game.balatro.mergeReady",
                    GameFormatting.schoolName(candidate.school, l10n: l10n),
                    "\(candidate.tier)",
                    "\(candidate.tier + 1)"
                ))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.prismAmberInk)
                .monospacedDigit()
                Text(costLine)
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .monospacedDigit()
                if candidate.powerDelta != 0 {
                    Text(l10n.tr(
                        "game.balatro.mergePowerDelta",
                        (candidate.powerDelta > 0 ? "+" : "-") + GameFormatting.formatCompact(abs(candidate.powerDelta))
                    ))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(candidate.powerDelta > 0 ? tokens.success : tokens.danger)
                    .monospacedDigit()
                }
            }
            Spacer()
            GameActionButton(
                title: l10n.tr("game.balatro.mergeOneClick"),
                prominent: candidate.canAfford && candidate.powerDelta >= 0,
                disabled: store.busy,
                unavailable: !candidate.canAfford
            ) {
                if candidate.powerDelta < 0 {
                    onRequestConfirm(.lossyMerge(candidate))
                } else {
                    sendMerge(candidate)
                }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.prismAmber.opacity(0.13)))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tokens.prismAmber.opacity(0.55), lineWidth: 1))
    }
}

/// Leaf view isolating `animator.handPop` observation from `BalatroLoadoutSection.body`.
private struct RailHandBadgeView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let hand: GameBuildHandInfo
    var animator: BalatroScoringAnimator

    var body: some View {
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)
        Text(GameFormatting.buildHandName(hand, l10n: l10n))
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(tokens.prismIris)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(tokens.prismIris.opacity(0.13)))
            .scaleEffect(animator.handPop ? 1.10 : 1.0)
            .animation(bounce, value: animator.handPop)
            .help(GameFormatting.buildHandDesc(hand, l10n: l10n))
    }
}

/// Leaf container isolating `animator.railShake` observation from `BalatroLoadoutSection.body`.
private struct RailShakeContainer<Content: View>: View {
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var animator: BalatroScoringAnimator
    @ViewBuilder var content: () -> Content

    var body: some View {
        content()
            .offset(x: animator.railShake ? -3 : 0)
            .animation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion), value: animator.railShake)
    }
}

private struct BalatroSlotView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale

    var store: GameStore
    let state: GameStateInfo
    let slot: Int
    let compactRail: Bool
    let recommendedBenchCardId: String?
    var animator: BalatroScoringAnimator
    @Binding var inspectedSlot: Int?
    let onOpenPacks: () -> Void

    @State private var isDropTargeted = false

    private var hasUnequipped: Bool { recommendedBenchCardId != nil }

    var body: some View {
        let locked = slot >= state.slotCount
        let card: GameCardInfo? = slot < state.slots.count ? state.slots[slot] : nil
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        ZStack(alignment: .top) {
            Group {
                if locked {
                    VStack(spacing: 6) {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 16))
                            .foregroundStyle(tokens.mutedForeground)
                        Text(slot == 1 ? l10n.tr("game.slot.unlock2") : (slot == 2 ? l10n.tr("game.slot.unlock5") : (slot == 3 ? l10n.tr("game.slot.unlockBoss4") : l10n.tr("game.slot.unlockBoss5"))))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                    }
                    .frame(maxWidth: .infinity, minHeight: 148, maxHeight: .infinity)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1.opacity(0.6)))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(tokens.borderEtched, style: StrokeStyle(lineWidth: 1.1, dash: [5, 4]))
                    )
                } else if let card {
                    SlotTriggerReader(store: store, animator: animator, slot: slot, bounce: bounce) { isTriggering in
                        BalatroCardView(
                            card: card,
                            inRail: true,
                            slotIndex: slot,
                            slotCount: state.slotCount,
                            isTriggering: isTriggering,
                            compactRail: compactRail,
                            busy: store.busy,
                            onTap: { inspectedSlot = slot },
                            onSwap: { from, to in
                                Task {
                                    await store.send("swapSlots", args: [
                                        "from": .number(Double(from)),
                                        "to": .number(Double(to)),
                                    ])
                                }
                            },
                            onInspect: { inspectedSlot = $0 }
                        )
                    }
                    .draggable(card.id)
                    .popover(
                        isPresented: Binding(
                            get: { inspectedSlot == slot },
                            set: { if !$0 && inspectedSlot == slot { inspectedSlot = nil } }
                        ),
                        arrowEdge: .bottom
                    ) {
                        InPlaceChipUpgradePopover(
                            store: store,
                            state: state,
                            slotIndex: slot,
                            card: card,
                            onClose: { inspectedSlot = nil }
                        )
                        .environment(\.prismTokens, tokens)
                        .environment(\.prismL10n, l10n)
                        .environment(\.prismMotionTier, motionTier)
                        .environment(\.locale, locale)
                        .preferredColorScheme(tokens.palette.colorScheme)
                        .presentationBackground(tokens.background)
                    }
                } else {
                    Button {
                        if let cardId = recommendedBenchCardId {
                            Task {
                                await store.send("equipCard", args: [
                                    "cardId": .string(cardId),
                                    "slot": .number(Double(slot)),
                                ])
                            }
                        } else {
                            onOpenPacks()
                        }
                    } label: {
                        VStack(spacing: 6) {
                            Text(l10n.tr("game.balatro.slotEmpty", "\(slot + 1)"))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(tokens.mutedForeground)
                            Image(systemName: "plus.circle")
                                .font(.system(size: 20, weight: .medium))
                                .foregroundStyle(hasUnequipped ? tokens.primary : tokens.mutedForeground)
                            Text(l10n.tr(hasUnequipped ? "game.balatro.slotEmptyQuickEquip" : "game.balatro.slotEmptyGoPacks"))
                                .font(.system(size: 10.5, weight: hasUnequipped ? .semibold : .regular))
                                .foregroundStyle(hasUnequipped ? tokens.primary : tokens.mutedForeground)
                                .multilineTextAlignment(.center)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, minHeight: 148, maxHeight: .infinity)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(isDropTargeted ? tokens.primarySoft : tokens.surface2.opacity(0.6))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(
                                    (isDropTargeted || hasUnequipped) ? tokens.primary : tokens.border,
                                    style: StrokeStyle(lineWidth: isDropTargeted ? 2 : 1.2, dash: [5, 4])
                                )
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(GamePressableButtonStyle())
                    .disabled(store.busy)
                }
            }
            .overlay {
                if isDropTargeted && !locked && card != nil {
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(tokens.primary, lineWidth: 2.2)
                }
            }
            .dropDestination(for: String.self) { items, _ in
                guard !locked, !store.busy, let draggedId = items.first else { return false }
                if let fromIdx = state.slots.firstIndex(where: { $0?.id == draggedId }) {
                    guard fromIdx != slot else { return true }
                    Task {
                        await store.send("swapSlots", args: [
                            "from": .number(Double(fromIdx)),
                            "to": .number(Double(slot)),
                        ])
                    }
                    return true
                }
                if state.cards.contains(where: { $0.id == draggedId }) {
                    Task {
                        await store.send("equipCard", args: [
                            "cardId": .string(draggedId),
                            "slot": .number(Double(slot)),
                        ])
                    }
                    return true
                }
                return false
            } isTargeted: { targeted in
                isDropTargeted = targeted && !locked && !store.busy
            }

            SlotStepBubble(store: store, animator: animator, slot: slot, bounce: bounce)
        }
    }
}

/// Leaf that reads the scoring animator's per-step slot state, so a scoring step re-renders only
/// the card, not the slot's popover and drop target.
private struct SlotTriggerReader<Content: View>: View {
    var store: GameStore
    var animator: BalatroScoringAnimator
    let slot: Int
    let bounce: Animation?
    @ViewBuilder let content: (_ isTriggering: Bool) -> Content

    var body: some View {
        let isTriggering = animator.activeStepSlot == slot
            || animator.activeCopySlot == slot
            || store.upgradedSlotPulse == slot
        content(isTriggering)
            .animation(bounce, value: isTriggering)
    }
}

/// Leaf for the bubble over a slot: the power gained by an upgrade or merge, or the current
/// scoring step's value.
private struct SlotStepBubble: View {
    @Environment(\.prismTokens) private var tokens

    var store: GameStore
    var animator: BalatroScoringAnimator
    let slot: Int
    let bounce: Animation?

    var body: some View {
        let isUpgraded = store.upgradedSlotPulse == slot
        let bubble = animator.activeStepBubble?.slot == slot ? animator.activeStepBubble : nil
        ZStack {
            if isUpgraded, let delta = store.upgradedSlotDelta, delta > 0 {
                Label("+\(GameFormatting.formatCompact(delta))", systemImage: "sparkles")
                    .labelStyle(.titleAndIcon)
                    .font(.system(size: 11.5, weight: .black))
                    .monospacedDigit()
                    .foregroundStyle(GameInk.onSuccess(tokens))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(tokens.success))
                    .offset(y: -14)
                    .transition(.scale.combined(with: .opacity))
            } else if let bubble {
                Text(bubble.label)
                    .font(.system(size: 11.5, weight: .black))
                    .monospacedDigit()
                    .foregroundStyle(GameFormatting.stepBubbleInk(bubble.kind, tokens: tokens))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(GameFormatting.stepBubbleColor(bubble.kind, tokens: tokens)))
                    .offset(y: -14)
                    .transition(.scale.combined(with: .opacity))
            }
        }
        .allowsHitTesting(false)
        .animation(bounce, value: bubble)
        .animation(bounce, value: isUpgraded)
    }
}

/// In-Place Chip Upgrade Popover: stays open after upgrading Tier or Coating so the player watches
/// the card bounce, flash, and roll up the top power formula in real time.
private struct InPlaceChipUpgradePopover: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let slotIndex: Int
    let card: GameCardInfo
    let onClose: () -> Void

    @State private var lastGainToast: Int? = nil

    var body: some View {
        let liveCard = (slotIndex < state.slots.count ? state.slots[slotIndex] : nil) ?? card
        let maxPatch = GameFormatting.patchMaxTier(in: state)
        let canTier = liveCard.tier < maxPatch
        let tierGain = GameFormatting.simulateTierUpgradeDelta(
            in: state,
            slot: slotIndex,
            computeOverride: max(0, state.compute - state.patchUpgradeCost)
        )
        let nextEd = GameFormatting.nextEdition(liveCard.edition)
        let edGain = GameFormatting.simulateEditionUpgradeDelta(
            in: state,
            slot: slotIndex,
            computeOverride: max(0, state.compute - state.patchEditionCost)
        )
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text("\(GameFormatting.cardName(liveCard, l10n: l10n)) · T\(liveCard.tier)")
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                if liveCard.edition != "none" {
                    GameFormatting.editionText(liveCard.edition, short: false, l10n: l10n)
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(tokens.prismIris)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.prismIris.opacity(0.14)))
                }
                Spacer()
                Text("\(Image(systemName: "dollarsign.circle.fill")) \(GameFormatting.formatCompact(state.compute))")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .contentTransition(.numericText(countsDown: false))
                    .monospacedDigit()
            }

            if let gain = lastGainToast, gain > 0 {
                Text("\(Image(systemName: "sparkles")) \(l10n.tr("game.popover.upgradedToast", GameFormatting.formatCompact(gain)))")
                    .font(.system(size: 11, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(tokens.success)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.successSoft))
                    .transition(.scale.combined(with: .opacity))
            } else {
                Text(l10n.tr("game.popover.keepUpgradingHint"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.mutedForeground)
            }

            VStack(spacing: 7) {
                popoverActionRow(
                    title: canTier
                        ? l10n.tr("game.inspector.tierTitle", "\(liveCard.tier)", "\(min(maxPatch, liveCard.tier + 1))")
                        : l10n.tr("game.inspector.tierMaxTitle", "\(liveCard.tier)"),
                    subtitle: canTier
                        ? l10n.tr("game.inspector.tierSub")
                        : l10n.tr("game.inspector.tierMax", "\(state.mergeMaxTier)"),
                    gainText: canTier ? l10n.tr("game.inspector.expectedGain", GameFormatting.formatCompact(tierGain)) : nil,
                    costText: canTier
                        ? l10n.tr("game.inspector.coins", GameFormatting.formatCompact(state.patchUpgradeCost))
                        : l10n.tr("game.inspector.maxed"),
                    disabled: store.busy || !canTier || state.compute < state.patchUpgradeCost
                ) {
                    let prevPower = state.power
                    Task {
                        let ok = await store.send("applyPatch", args: [
                            "patch": .string("upgrade"),
                            "cardId": .string(liveCard.id),
                        ])
                        if ok {
                            let actualGain = max(tierGain, (store.state?.power ?? prevPower) - prevPower)
                            store.triggerSlotUpgradePulse(slot: slotIndex, powerDelta: actualGain)
                            withAnimation(bounce) { lastGainToast = actualGain }
                        }
                    }
                }

                popoverActionRow(
                    title: nextEd.map { l10n.tr("game.inspector.editionTitle", GameFormatting.editionLabel($0, l10n: l10n)) }
                        ?? l10n.tr("game.inspector.editionMaxTitle"),
                    subtitle: l10n.tr("game.inspector.editionSub"),
                    gainText: nextEd != nil ? l10n.tr("game.inspector.expectedGain", GameFormatting.formatCompact(edGain)) : nil,
                    costText: nextEd != nil
                        ? l10n.tr("game.inspector.coins", GameFormatting.formatCompact(state.patchEditionCost))
                        : l10n.tr("game.inspector.maxed"),
                    disabled: store.busy || nextEd == nil || state.compute < state.patchEditionCost
                ) {
                    let prevPower = state.power
                    Task {
                        let ok = await store.send("applyPatch", args: [
                            "patch": .string("edition"),
                            "cardId": .string(liveCard.id),
                        ])
                        if ok {
                            let actualGain = max(edGain, (store.state?.power ?? prevPower) - prevPower)
                            store.triggerSlotUpgradePulse(slot: slotIndex, powerDelta: actualGain)
                            withAnimation(bounce) { lastGainToast = actualGain }
                        }
                    }
                }

                popoverActionRow(
                    title: l10n.tr("game.inspector.unequipTitle"),
                    subtitle: l10n.tr("game.inspector.unequipSub"),
                    gainText: nil,
                    costText: nil,
                    disabled: store.busy
                ) {
                    Task {
                        let ok = await store.send("unequipCard", args: ["slot": .number(Double(slotIndex))])
                        if ok { onClose() }
                    }
                }
            }
        }
        .padding(14)
        .frame(width: 332)
        .background(tokens.background)
    }

    private func popoverActionRow(
        title: String,
        subtitle: String,
        gainText: String?,
        costText: String?,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    Text(subtitle)
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.secondaryForeground)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                VStack(alignment: .trailing, spacing: 2) {
                    if let gainText {
                        Text(gainText)
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(tokens.success)
                            .monospacedDigit()
                    }
                    if let costText {
                        Text(costText)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(tokens.prismAmberInk)
                            .monospacedDigit()
                    }
                }
            }
            .padding(9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(tokens.border, lineWidth: 0.85))
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }
}

/// One visible shelf item inside the 3-slot Chip Shop.
private struct ShopChipCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let item: GameMainShopItemInfo
    let delta: Int
    let potentialDelta: Int
    let completesMerge: Bool
    let canAfford: Bool
    let busy: Bool
    let onBuy: () -> Void

    private var statColor: Color {
        GameFormatting.statColor(item.card.effectKind, tokens: tokens)
    }

    private var editionAccent: Color {
        GameFormatting.editionAccent(item.card.edition, uncoated: tokens.border, tokens: tokens)
    }

    private var editionInk: Color {
        GameFormatting.editionTextColor(item.card.edition, uncoated: tokens.secondaryForeground, tokens: tokens)
    }

    var body: some View {
        let positive = delta > 0
        let disabled = item.sold || !canAfford || busy

        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                Text(GameFormatting.tierLabel(item.card.tier, l10n: l10n))
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(item.card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
                    .padding(.horizontal, 4.5)
                    .padding(.vertical, 1)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(item.card.tier >= 2 ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
                    )
                if item.card.edition != "none" {
                    GameFormatting.editionText(item.card.edition, short: true, l10n: l10n)
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(editionInk)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(editionAccent.opacity(0.13)))
                        .lineLimit(1)
                }
                Spacer(minLength: 2)
                if !item.sold {
                    if completesMerge {
                        Text("\(Image(systemName: "flame.fill")) \(l10n.tr("game.shop.mergeTrigger"))")
                            .font(.system(size: 9, weight: .black))
                            .foregroundStyle(GameInk.onAmber(tokens))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.prismAmber))
                    } else if delta > 0 {
                        Text("+\(GameFormatting.formatCompact(delta))")
                            .font(.system(size: 10, weight: .black))
                            .foregroundStyle(tokens.success)
                            .monospacedDigit()
                    } else if potentialDelta > 0 {
                        Text(l10n.tr("game.shop.potentialGain", GameFormatting.formatCompact(potentialDelta)))
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(tokens.prismIris)
                            .monospacedDigit()
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.prismIris.opacity(0.13)))
                    } else if delta != 0 {
                        Text(GameFormatting.formatCompact(delta))
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.mutedForeground)
                            .monospacedDigit()
                    }
                }
            }

            Text(GameFormatting.cardName(item.card, l10n: l10n))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)

            Text(GameFormatting.effectPillText(item.card, l10n: l10n))
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(statColor)
                .lineLimit(1)

            Text(GameFormatting.cardDesc(item.card, l10n: l10n))
                .font(.system(size: 9.5))
                .foregroundStyle(tokens.mutedForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 2)

            Button(action: onBuy) {
                (item.sold
                    ? Text(l10n.tr("game.shop.sold"))
                    : Text("\(Image(systemName: "dollarsign.circle.fill")) \(l10n.tr("game.shop.buyPrice", GameFormatting.formatCompact(item.price)))"))
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(
                        item.sold
                            ? tokens.mutedForeground
                            : (canAfford ? (positive ? GameInk.onSuccess(tokens) : tokens.prismAmberInk) : tokens.mutedForeground)
                    )
                    .monospacedDigit()
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4.5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(
                                item.sold || !canAfford
                                    ? Color.clear
                                    : (positive ? tokens.success : tokens.prismAmber.opacity(0.14))
                            )
                    )
                    .overlay {
                        if !item.sold && !canAfford {
                            // Too few coins: an outline that reads as a price tag, not a button.
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.8, dash: [3, 3]))
                        } else if !item.sold && !positive {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.prismAmber.opacity(0.55), lineWidth: 0.9)
                        }
                    }
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(disabled)
        }
        .padding(9)
        .frame(maxWidth: .infinity, minHeight: 124, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.surface1))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(
                    item.sold
                        ? tokens.borderEtched
                        : (positive ? tokens.success.opacity(0.45) : tokens.border),
                    lineWidth: 0.95
                )
        )
        .opacity(item.sold ? 0.5 : 1)
    }
}

/// Compact bench chip row with live equip delta, `2/3` merge hint, and per-chip Salvage button.
private struct BenchChipRow: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let card: GameCardInfo
    let delta: Int
    let mergeCount: Int
    let busy: Bool
    let onEquip: () -> Void
    let onSalvage: () -> Void

    @State private var hovered = false
    @State private var armedSalvage = false
    @State private var armResetTask: Task<Void, Never>? = nil

    private var isProtectedCard: Bool {
        GameFormatting.resolvedRarity(for: card) == "legendary"
            || card.edition != "none"
            || mergeCount >= 2
    }

    private var statColor: Color {
        GameFormatting.statColor(card.effectKind, tokens: tokens)
    }

    private var editionAccent: Color {
        GameFormatting.editionAccent(card.edition, uncoated: tokens.prismIris, tokens: tokens)
    }

    private var editionInk: Color {
        GameFormatting.editionTextColor(card.edition, uncoated: tokens.prismIris, tokens: tokens)
    }

    var body: some View {
        let positive = delta > 0
        let deltaText = delta > 0 ? "+\(GameFormatting.formatCompact(delta))" : (delta == 0 ? "±0" : GameFormatting.formatCompact(delta))
        let salvageText = GameFormatting.formatCompact(card.salvageValue)

        HStack(spacing: 6) {
            // Left clickable area: equips into best slot
            Button(action: onEquip) {
                HStack(spacing: 6) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 4) {
                            Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                                .font(.system(size: 9.5, weight: .bold))
                                .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 1)
                                .background(
                                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                                        .fill(card.tier >= 2 ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
                                )
                            let resolvedRarity = GameFormatting.resolvedRarity(for: card)
                            if resolvedRarity != "common" {
                                Text(GameFormatting.cardRarityLabel(resolvedRarity, l10n: l10n))
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(GameFormatting.cardRarityBadgeInk(resolvedRarity, tokens: tokens))
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(
                                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                                            .fill(GameFormatting.cardRarityBadgeBackground(resolvedRarity, tokens: tokens))
                                    )
                            }
                            Text(GameFormatting.cardName(card, l10n: l10n))
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(tokens.foreground)
                                .lineLimit(1)
                            if card.edition != "none" {
                                GameFormatting.editionText(card.edition, short: true, l10n: l10n)
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(editionInk)
                                    .padding(.horizontal, 4.5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(editionAccent.opacity(0.12)))
                                    .lineLimit(1)
                            }
                            if mergeCount >= 2 {
                                Text(l10n.tr("game.merge.progressBadge", "\(min(3, mergeCount))"))
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(tokens.prismAmberInk)
                                    .padding(.horizontal, 4.5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                                    .lineLimit(1)
                            }
                        }
                        Text(GameFormatting.effectPillText(card, l10n: l10n))
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(statColor)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 2)

                    Text(deltaText)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(positive ? GameInk.onSuccess(tokens) : tokens.mutedForeground)
                        .monospacedDigit()
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 3.5)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(positive ? tokens.success : tokens.surface2)
                        )
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)

            // Compact Salvage-for-Coins button (high-value chips require a second confirm tap)
            Button {
                if isProtectedCard && !armedSalvage {
                    armedSalvage = true
                    armResetTask?.cancel()
                    armResetTask = Task { @MainActor in
                        try? await Task.sleep(for: .seconds(4))
                        guard !Task.isCancelled else { return }
                        armedSalvage = false
                    }
                } else {
                    armResetTask?.cancel()
                    armedSalvage = false
                    onSalvage()
                }
            } label: {
                HStack(spacing: 2.5) {
                    Image(systemName: armedSalvage ? "exclamationmark.triangle.fill" : "arrow.3.trianglepath")
                        .font(.system(size: 8.5, weight: .bold))
                    Text(armedSalvage ? l10n.tr("game.salvage.confirmShort") : l10n.tr("game.salvage.btnShort", salvageText))
                        .font(.system(size: 9.5, weight: .bold))
                        .monospacedDigit()
                }
                .foregroundStyle(armedSalvage ? GameInk.onDanger(tokens) : tokens.prismAmberInk)
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(armedSalvage ? tokens.danger : tokens.prismAmber.opacity(0.12))
                )
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(busy)
            .help(isProtectedCard
                ? l10n.tr("game.salvage.protectedHelp", salvageText)
                : l10n.tr("game.salvage.help", salvageText))
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7.5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(positive ? tokens.successSoft : (hovered ? tokens.surface3.opacity(0.65) : tokens.surface2))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(
                    positive
                        ? tokens.success.opacity(hovered ? 0.65 : 0.42)
                        : (hovered ? tokens.borderStrong : tokens.borderEtched),
                    lineWidth: 1
                )
        )
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering && !busy
            }
        }
        .onDisappear {
            armResetTask?.cancel()
            armResetTask = nil
        }
        .help(GameFormatting.cardDesc(card, l10n: l10n))
    }
}

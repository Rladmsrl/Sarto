import PrismDesign
import SartoProtocol
import SwiftUI

/// Blind 4-Pack Chip Shop + inline Mystery Flip Reveal Stage + Odds/Pool Sheet + Codex Fog Panel.
struct ChipPackShopSection: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale

    var store: GameStore
    let state: GameStateInfo
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void

    @State private var inspectedPack: GamePackOfferInfo? = nil
    @State private var shopWidth: CGFloat = 0

    var body: some View {
        let packShop = state.packShop
        let pityReady = packShop.acePity + 1 >= packShop.acePityTarget
        let columnsCount = shopWidth >= 520 ? 4 : 2
        let gridColumns = Array(
            repeating: GridItem(.flexible(minimum: 118), spacing: 8, alignment: .top),
            count: columnsCount
        )

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 6) {
                VStack(alignment: .leading, spacing: 1.5) {
                    Text("\(Image(systemName: "rectangle.stack.fill")) \(l10n.tr("game.packShop.title"))")
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                    Text(l10n.tr("game.packShop.subtitle"))
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                (pityReady
                    ? Text("\(Image(systemName: "sparkles")) \(l10n.tr("game.packShop.acePityReady", "\(GameFormatting.patchMaxTier(in: state))"))")
                    : Text(l10n.tr("game.packShop.acePity", "\(max(1, packShop.acePityTarget - packShop.acePity))")))
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(pityReady ? GameInk.onAmber(tokens) : tokens.prismIris)
                .monospacedDigit()
                .padding(.horizontal, 7.5)
                .padding(.vertical, 3)
                .background(
                    Capsule().fill(pityReady ? tokens.prismAmber : tokens.prismIris.opacity(0.13))
                )
                .lineLimit(1)
                .fixedSize()
                .help(l10n.tr("game.packShop.acePityHelp", "\(packShop.acePityTarget)"))
            }

            if let pending = packShop.pendingPack {
                PendingPackRevealStage(store: store, state: state, pending: pending, onActionVfx: onActionVfx)
            } else {
                LazyVGrid(columns: gridColumns, alignment: .leading, spacing: 8) {
                    ForEach(packShop.packs) { pack in
                        BlindPackTile(
                            pack: pack,
                            canAfford: state.compute >= pack.price,
                            busy: store.busy,
                            onOpen: {
                                Task {
                                    await store.send("openPack", args: [
                                        "packId": .string(pack.id),
                                    ])
                                }
                            },
                            onInspectPool: {
                                inspectedPack = pack
                            }
                        )
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            shopWidth = width
        }
        .sheet(item: $inspectedPack) { pack in
            PackPoolModalSheet(state: state, pack: pack) {
                inspectedPack = nil
            }
            .environment(\.prismTokens, tokens)
            .environment(\.prismL10n, l10n)
            .environment(\.prismMotionTier, motionTier)
            .environment(\.locale, locale)
            .preferredColorScheme(tokens.palette.colorScheme)
        }
    }
}

// MARK: - Single Blind Pack Shelf Tile

private struct BlindPackTile: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let pack: GamePackOfferInfo
    let canAfford: Bool
    let busy: Bool
    let onOpen: () -> Void
    let onInspectPool: () -> Void

    @State private var hovered = false

    private var accent: Color {
        GameFormatting.packAccentColor(pack.id, tokens: tokens)
    }

    private var badgeInk: Color {
        pack.id == "synergy" ? tokens.prismAmberInk : accent
    }

    private var rateSummary: String {
        if pack.commonRate == 0 {
            return l10n.tr(
                "game.packShop.rateCompactNoCommon",
                "\(pack.rareRate)",
                "\(pack.epicRate)",
                "\(pack.legendaryRate)"
            )
        }
        return l10n.tr(
            "game.packShop.rateCompact",
            "\(pack.commonRate)",
            "\(pack.rareRate)",
            "\(pack.epicRate)",
            "\(pack.legendaryRate)"
        )
    }

    /// One decimal, without a trailing `.0`.
    fileprivate static func formatChance(_ value: Double) -> String {
        let tenths = (value * 10).rounded()
        return tenths.truncatingRemainder(dividingBy: 10) == 0
            ? String(format: "%.0f", tenths / 10)
            : String(format: "%.1f", tenths / 10)
    }

    var body: some View {
        let disabled = busy || !canAfford

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: GameFormatting.packSymbol(pack.id))
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(badgeInk)
                Text(GameFormatting.packName(pack.id, l10n: l10n))
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)
                Spacer(minLength: 2)
            }

            Text(GameFormatting.packBadge(pack.id, l10n: l10n))
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(badgeInk)
                .padding(.horizontal, 5.5)
                .padding(.vertical, 1.5)
                .background(Capsule().fill(accent.opacity(0.13)))
                .lineLimit(1)

            Text(GameFormatting.packSubtitle(pack.id, l10n: l10n))
                .font(.system(size: 9.5))
                .foregroundStyle(tokens.mutedForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 3) {
                RarityDistributionBar(
                    common: pack.commonRate,
                    rare: pack.rareRate,
                    epic: pack.epicRate,
                    legendary: pack.legendaryRate
                )
                Text(rateSummary)
                    .font(.system(size: 8.5, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                if let chance = pack.legendaryPackChance {
                    Text(l10n.tr("game.packShop.legendaryPackChance", Self.formatChance(chance)))
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(tokens.prismAmberInk)
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }

            Spacer(minLength: 2)

            Button(action: onOpen) {
                Text("\(Image(systemName: "dollarsign.circle.fill")) \(l10n.tr("game.packShop.tearBtn", GameFormatting.formatCompact(pack.price)))")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(canAfford ? GameFormatting.packButtonInk(pack.id, tokens: tokens) : tokens.mutedForeground)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(canAfford ? accent : Color.clear)
                    )
                    .overlay {
                        if !canAfford {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.85, dash: [3, 3]))
                        }
                    }
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(disabled)

            Button(action: onInspectPool) {
                HStack(spacing: 3.5) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 9, weight: .semibold))
                    Text(l10n.tr("game.packShop.poolBtn", "\(pack.discoveredUpCount)", "\(pack.totalUpCount)"))
                        .font(.system(size: 9.5, weight: .medium))
                        .monospacedDigit()
                        .lineLimit(1)
                }
                .foregroundStyle(tokens.secondaryForeground)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 2.5)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.surface1.opacity(0.8)))
            }
            .buttonStyle(GamePressableButtonStyle())
        }
        .padding(9.5)
        .frame(maxWidth: .infinity, minHeight: 162, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tokens.surface2))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(accent)
                .frame(height: 2.5)
        }
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(
                    hovered && canAfford ? accent.opacity(0.72) : tokens.border,
                    lineWidth: hovered && canAfford ? 1.15 : 0.9
                )
        )
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering
            }
        }
    }
}

private struct RarityDistributionBar: View {
    @Environment(\.prismTokens) private var tokens

    let common: Int
    let rare: Int
    let epic: Int
    let legendary: Int

    private func segmentWidths(totalWidth: CGFloat) -> [(id: String, width: CGFloat, color: Color)] {
        let raw: [(id: String, rate: Int, minW: CGFloat, color: Color)] = [
            ("common", common, 2, tokens.mutedForeground.opacity(0.36)),
            ("rare", rare, 2, tokens.prismCobalt),
            ("epic", epic, 2, tokens.prismIris),
            ("legendary", legendary, 3, tokens.prismAmber),
        ].filter { $0.rate > 0 }
        guard !raw.isEmpty else { return [] }
        let totalRate = max(1, raw.reduce(0) { $0 + $1.rate })
        let spacing = CGFloat(max(0, raw.count - 1))
        let usable = max(0, totalWidth - spacing)
        var widths = raw.map { usable * CGFloat($0.rate) / CGFloat(totalRate) }
        var deficit: CGFloat = 0
        for idx in raw.indices {
            if widths[idx] < raw[idx].minW {
                deficit += raw[idx].minW - widths[idx]
                widths[idx] = raw[idx].minW
            }
        }
        while deficit > 0.01 {
            let candidates = raw.indices.filter { widths[$0] - raw[$0].minW > 0.01 }
            guard let donor = candidates.max(by: { widths[$0] < widths[$1] }) else { break }
            let spare = widths[donor] - raw[donor].minW
            let take = min(spare, deficit)
            widths[donor] -= take
            deficit -= take
        }
        return raw.indices.map { idx in
            (id: raw[idx].id, width: max(0, widths[idx]), color: raw[idx].color)
        }
    }

    var body: some View {
        GeometryReader { proxy in
            let segments = segmentWidths(totalWidth: proxy.size.width)
            HStack(spacing: 1) {
                ForEach(segments, id: \.id) { seg in
                    Rectangle()
                        .fill(seg.color)
                        .frame(width: seg.width)
                }
            }
        }
        .frame(height: 4.5)
        .clipShape(Capsule())
        .background(Capsule().fill(tokens.surface2))
    }
}

// MARK: - Inline Blind Pack Reveal Stage (Auto-Flip -> Pick 1 or Salvage All)

private struct PendingPackRevealStage: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let pending: GamePendingPackInfo
    let onActionVfx: (GameActionVfxEvent.Kind) -> Void

    @State private var autoRequestedPackID: String? = nil
    @State private var autoRevealFailed = false
    @State private var visualRevealedIndices: Set<Int> = []
    @State private var lastAnimatedPackID: String? = nil
    @State private var flipTask: Task<Void, Never>? = nil

    private var animateEnabled: Bool {
        !reduceMotion && motionTier != .off
    }

    var body: some View {
        let packName = GameFormatting.packName(pending.packId, l10n: l10n)
        let visuallyReady = pending.allRevealed && visualRevealedIndices.count >= pending.slots.count
        let headerTitle: String = {
            if !visuallyReady {
                return l10n.tr("game.packReveal.autoFlippingHeader", packName)
            }
            if pending.isPity {
                return l10n.tr("game.packReveal.readyPityHeader", packName)
            }
            return l10n.tr("game.packReveal.readyHeader", packName)
        }()
        let hasEmptySlot = state.slots.count < state.slotCount
            || state.slots.prefix(state.slotCount).contains(where: { $0 == nil })

        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 6) {
                Text(headerTitle)
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(pending.isPity && visuallyReady ? tokens.prismAmberInk : tokens.foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                if pending.rebateCoins > 0 {
                    Text(l10n.tr("game.packReveal.rebateTag", GameFormatting.formatCompact(pending.rebateCoins)))
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(tokens.success)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(tokens.successSoft))
                        .fixedSize()
                }

                Spacer(minLength: 4)

                if !visuallyReady {
                    if autoRevealFailed && !pending.allRevealed {
                        GameActionButton(
                            title: l10n.tr("game.packReveal.flipAllRetry"),
                            prominent: false,
                            disabled: store.busy
                        ) {
                            retryRevealAll()
                        }
                    } else {
                        HStack(spacing: 5) {
                            ProgressView()
                                .controlSize(.mini)
                            Text(l10n.tr("game.packReveal.revealing"))
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                    }
                } else {
                    let dustTarget = GamePackDustTarget.predict(pending: pending, state: state)
                    Button {
                        dust(predicted: dustTarget)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 9.5, weight: .bold))
                            Text(dustLabel(dustTarget))
                                .font(.system(size: 10.5, weight: .bold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(tokens.prismIris)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.prismIris.opacity(0.14)))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.prismIris.opacity(0.45), lineWidth: 0.85)
                        )
                    }
                    .buttonStyle(GamePressableButtonStyle())
                    .disabled(store.busy)
                    .help(dustHelp(dustTarget))
                    .layoutPriority(1)
                }
            }

            HStack(alignment: .top, spacing: 8) {
                ForEach(pending.slots) { slot in
                    let isFaceUp = slot.revealed && slot.card != nil && visualRevealedIndices.contains(slot.index)
                    let flipSpring = PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)

                    ZStack {
                        if isFaceUp, let card = slot.card {
                            let mergePositive = slot.mergeToTier != nil && (slot.mergeDelta ?? 0) > 0
                            let willAutoEquip = !mergePositive && (hasEmptySlot || slot.equipDelta > 0)
                            RevealedPackCardView(
                                slot: slot,
                                card: card,
                                hasEmptySlot: hasEmptySlot,
                                allRevealed: visuallyReady,
                                busy: store.busy
                            ) {
                                Task {
                                    await store.send("pickPackCard", args: [
                                        "index": .number(Double(slot.index)),
                                        "autoEquip": .bool(willAutoEquip),
                                    ])
                                }
                            }
                            .transition(.opacity)
                        } else {
                            SealedPackCardView(slot: slot, busy: store.busy) {
                                if pending.allRevealed {
                                    // Already revealed on the server; skip the remaining stagger delay locally.
                                    flipTask?.cancel()
                                    flipTask = nil
                                    visualRevealedIndices = Set(pending.slots.map(\.index))
                                } else {
                                    retryRevealAll()
                                }
                            }
                            .transition(.opacity)
                        }
                    }
                    .rotation3DEffect(
                        .degrees(animateEnabled ? (isFaceUp ? 0 : -12) : 0),
                        axis: (x: 0, y: 1, z: 0),
                        perspective: 0.45
                    )
                    .scaleEffect(animateEnabled && !isFaceUp ? 0.97 : 1.0)
                    .animation(flipSpring, value: isFaceUp)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(tokens.surface2.opacity(0.65))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(
                    pending.isPity ? tokens.prismAmber.opacity(0.55) : tokens.borderStrong,
                    lineWidth: 1
                )
        )
        .task(id: pending.id) {
            flipTask?.cancel()
            flipTask = nil
            if pending.allRevealed {
                autoRevealFailed = false
                if lastAnimatedPackID != pending.id {
                    lastAnimatedPackID = pending.id
                    startStaggeredFlip(for: pending)
                }
                return
            }
            visualRevealedIndices = Set(pending.slots.filter(\.revealed).map(\.index))
            guard autoRequestedPackID != pending.id else { return }
            autoRequestedPackID = pending.id
            autoRevealFailed = false
            // Wait if a prior command is still settling before sending revealPack(all: true).
            for _ in 0..<150 where store.busy && !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(40))
            }
            guard !Task.isCancelled, store.state?.packShop.pendingPack?.id == pending.id else { return }
            guard store.state?.packShop.pendingPack?.allRevealed == false else {
                autoRevealFailed = false
                return
            }
            let ok = await store.send("revealPack", args: ["all": .bool(true)])
            guard !Task.isCancelled, store.state?.packShop.pendingPack?.id == pending.id else { return }
            if !ok && store.state?.packShop.pendingPack?.allRevealed != true {
                autoRevealFailed = true
            }
        }
        .onChange(of: pending.id) { _, _ in
            autoRevealFailed = false
        }
        .onChange(of: pending.allRevealed) { _, allRevealed in
            guard allRevealed else { return }
            autoRevealFailed = false
            lastAnimatedPackID = pending.id
            startStaggeredFlip(for: pending)
        }
        .onDisappear {
            flipTask?.cancel()
            flipTask = nil
        }
    }

    private func retryRevealAll() {
        autoRevealFailed = false
        Task {
            let ok = await store.send("revealPack", args: ["all": .bool(true)])
            if !ok,
               store.state?.packShop.pendingPack?.id == pending.id,
               store.state?.packShop.pendingPack?.allRevealed != true
            {
                autoRevealFailed = true
            }
        }
    }

    private func startStaggeredFlip(for pack: GamePendingPackInfo) {
        flipTask?.cancel()
        let ordered = pack.slots.map(\.index).sorted()
        guard animateEnabled else {
            visualRevealedIndices = Set(ordered)
            return
        }
        let stepMs: UInt64 = motionTier == .subtle ? 75 : 130
        flipTask = Task { @MainActor in
            for (idx, slotIndex) in ordered.enumerated() {
                if idx > 0 {
                    try? await Task.sleep(for: .milliseconds(stepMs))
                }
                guard !Task.isCancelled else { return }
                visualRevealedIndices.insert(slotIndex)
            }
        }
    }

    private func dustLabel(_ target: GamePackDustTarget) -> String {
        switch target {
        case .shards(let defId, let stars, let shards, let need, _):
            let name = GameFormatting.cardDefName(defId, l10n: l10n)
            if shards + GamePackDustTarget.bonusShards >= need {
                return l10n.tr("game.packReveal.dustToStarUp", name, "\(stars + 1)")
            }
            return l10n.tr("game.packReveal.dustTo", name, "\(GamePackDustTarget.bonusShards)")
        case .refund(let coins):
            guard coins > 0 else { return l10n.tr("game.packReveal.dustAll") }
            return l10n.tr("game.packReveal.dustRefund", GameFormatting.formatCompact(coins))
        }
    }

    private func dustHelp(_ target: GamePackDustTarget) -> String {
        switch target {
        case .shards(let defId, let stars, let shards, let need, let fromPack):
            let name = GameFormatting.cardDefName(defId, l10n: l10n)
            let gain = "\(GamePackDustTarget.bonusShards)"
            let who = l10n.tr(fromPack ? "game.packReveal.dustHelpPack" : "game.packReveal.dustHelpCodex", name, gain)
            let after = shards + GamePackDustTarget.bonusShards
            let progress = after >= need
                ? l10n.tr("game.packReveal.dustHelpStarUp", "\(stars + 1)")
                : l10n.tr("game.packReveal.dustHelpProgress", "\(shards)", "\(need)", "\(after)", "\(need)")
            return "\(who)\n\(progress)"
        case .refund(let coins):
            guard coins > 0 else { return l10n.tr("game.packReveal.dustAll") }
            return l10n.tr("game.packReveal.dustHelpRefund", GameFormatting.formatCompact(coins))
        }
    }

    private func dust(predicted: GamePackDustTarget) {
        let before = state
        Task {
            guard await store.send("dustPack"), let after = store.state,
                  let result = GamePackDustResult.diff(before: before, after: after, predicted: predicted)
            else { return }
            onActionVfx(.packDust(result))
        }
    }
}

private struct SealedPackCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let slot: GamePendingPackSlotInfo
    let busy: Bool
    let onReveal: () -> Void

    @State private var hovered = false

    private var auraColor: Color {
        GameFormatting.cardRarityColor(slot.previewAura, tokens: tokens)
    }

    private var auraInk: Color {
        GameFormatting.cardRarityTextColor(slot.previewAura, tokens: tokens)
    }

    var body: some View {
        Button(action: onReveal) {
            VStack(spacing: 10) {
                HStack {
                    Text("#\(slot.index + 1)")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(tokens.mutedForeground)
                        .monospacedDigit()
                    Spacer()
                    Text(GameFormatting.cardRarityAuraHint(slot.previewAura, l10n: l10n))
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(auraInk)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(auraColor.opacity(0.15)))
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                ZStack {
                    Circle()
                        .fill(auraColor.opacity(hovered ? 0.22 : 0.14))
                        .frame(width: 54, height: 54)
                    Circle()
                        .strokeBorder(auraColor.opacity(0.55), style: StrokeStyle(lineWidth: 1.4, dash: [4, 3]))
                        .frame(width: 54, height: 54)
                    Text("?")
                        .font(.system(size: 24, weight: .black, design: .rounded))
                        .foregroundStyle(auraInk)
                }
                .scaleEffect(hovered ? 1.06 : 1.0)

                Spacer(minLength: 4)

                Text(l10n.tr("game.packReveal.tapPrompt"))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(hovered ? tokens.foreground : tokens.secondaryForeground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)
            }
            .padding(10)
            .frame(maxWidth: .infinity, minHeight: 184, maxHeight: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [auraColor.opacity(hovered ? 0.16 : 0.09), tokens.surface2],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(
                        auraColor.opacity(hovered ? 0.85 : (slot.previewAura == "common" ? 0.35 : 0.58)),
                        lineWidth: slot.previewAura == "legendary" ? 1.6 : 1.15
                    )
            )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(busy)
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering && !busy
            }
        }
    }
}

private struct RevealedPackCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let slot: GamePendingPackSlotInfo
    let card: GameCardInfo
    let hasEmptySlot: Bool
    let allRevealed: Bool
    let busy: Bool
    let onPick: () -> Void

    private var rarityAccent: Color {
        GameFormatting.cardRarityColor(card.rarity, tokens: tokens)
    }

    private var statColor: Color {
        GameFormatting.statColor(card.effectKind, tokens: tokens)
    }

    private var editionAccent: Color {
        GameFormatting.editionAccent(card.edition, uncoated: tokens.border, tokens: tokens)
    }

    private var editionInk: Color {
        GameFormatting.editionTextColor(card.edition, uncoated: tokens.secondaryForeground, tokens: tokens)
    }

    private var mergePositive: Bool {
        slot.mergeToTier != nil && (slot.mergeDelta ?? 0) > 0
    }

    private var willAutoEquip: Bool {
        !mergePositive && (hasEmptySlot || slot.equipDelta > 0)
    }

    private var hasImpactBadge: Bool {
        (slot.mergeToTier != nil && slot.mergeDelta != nil) || slot.equipDelta != 0
    }

    private var codexLine: String {
        let pct = GameFormatting.cardRarityStarBonusPercent(card.rarity)
        if slot.starUps > 0 {
            if slot.wasNew {
                return l10n.tr("game.packReveal.newStarUpLine", "\(slot.newStars)", pct)
            }
            return l10n.tr("game.packReveal.starUpLine", "\(slot.newStars)", pct)
        }
        if slot.newStars >= 5 {
            return "★\(slot.newStars) · \(l10n.tr("game.codex.maxStar"))"
        }
        if slot.wasNew {
            return l10n.tr(
                "game.packReveal.newShardLine",
                "\(slot.shardGain)",
                "\(slot.newShards)",
                "\(slot.shardsNeeded)"
            )
        }
        return l10n.tr(
            "game.packReveal.shardLine",
            "\(slot.shardGain)",
            "\(slot.newShards)",
            "\(slot.shardsNeeded)"
        )
    }

    private var pickButtonTitle: String {
        if !allRevealed { return l10n.tr("game.packReveal.flipRemainingFirst") }
        if mergePositive { return l10n.tr("game.packReveal.pickMerge") }
        if willAutoEquip { return l10n.tr("game.packReveal.pickEquip") }
        return l10n.tr("game.packReveal.pickBench")
    }

    var body: some View {
        let positive = willAutoEquip
        let progress = slot.newStars >= 5
            ? 1.0
            : min(1.0, max(0.0, Double(slot.newShards) / Double(max(1, slot.shardsNeeded))))

        VStack(alignment: .leading, spacing: 5.5) {
            HStack(spacing: 3.5) {
                Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
                    .padding(.horizontal, 4.5)
                    .padding(.vertical, 1)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(card.tier >= 2 ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
                    )
                Text(GameFormatting.cardRarityLabel(card.rarity, l10n: l10n))
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(GameFormatting.cardRarityBadgeInk(card.rarity, tokens: tokens))
                    .padding(.horizontal, 4.5)
                    .padding(.vertical, 1)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(GameFormatting.cardRarityBadgeBackground(card.rarity, tokens: tokens))
                    )
                    .lineLimit(1)
                if card.edition != "none" {
                    GameFormatting.editionText(card.edition, short: true, l10n: l10n)
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(editionInk)
                        .padding(.horizontal, 4.5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(editionAccent.opacity(0.13)))
                        .lineLimit(1)
                }
                Spacer(minLength: 2)
                Text(GameFormatting.schoolName(card.school, l10n: l10n))
                    .font(.system(size: 9, weight: .medium))
                    .foregroundStyle(GameFormatting.schoolTextColor(card.school, tokens: tokens))
                    .lineLimit(1)
            }

            if hasImpactBadge || slot.wasNew || slot.breakthrough {
                GameFlowLayout(spacing: 4, lineSpacing: 3) {
                    if hasImpactBadge {
                        impactBadge
                    }
                    if slot.wasNew {
                        Text("\(Image(systemName: "sparkles")) \(l10n.tr("game.packReveal.firstDiscovery"))")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(tokens.success)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.successSoft))
                            .lineLimit(1)
                    }
                    if slot.breakthrough {
                        Text("\(Image(systemName: "bolt.fill")) \(l10n.tr("game.packReveal.breakthrough"))")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(GameInk.onAmber(tokens))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.prismAmber))
                            .lineLimit(1)
                    }
                }
            }

            Text(GameFormatting.cardName(card, l10n: l10n))
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)
                .minimumScaleFactor(0.84)

            Text(GameFormatting.effectPillText(card, l10n: l10n))
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(statColor)
                .lineLimit(1)

            Text(GameFormatting.cardDesc(card, l10n: l10n))
                .font(.system(size: 9.5))
                .foregroundStyle(tokens.mutedForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 2)

            // Permanent Codex growth bar (every card drawn gives progress!)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 3) {
                    Image(systemName: slot.starUps > 0 ? "star.fill" : "book.closed.fill")
                        .font(.system(size: 8.5, weight: .bold))
                    Text(codexLine)
                        .font(.system(size: 9, weight: .bold))
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .foregroundStyle(slot.starUps > 0 ? tokens.prismAmberInk : tokens.prismIris)

                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule().fill(tokens.surface2)
                        Capsule()
                            .fill(slot.starUps > 0 ? tokens.prismAmber : tokens.prismIris)
                            .frame(width: max(4, proxy.size.width * progress))
                    }
                }
                .frame(height: 3.5)
            }
            .padding(.horizontal, 6.5)
            .padding(.vertical, 4.5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(slot.starUps > 0 ? tokens.prismAmber.opacity(0.12) : tokens.prismIris.opacity(0.09))
            )

            Button(action: onPick) {
                Text(pickButtonTitle)
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(
                        !allRevealed
                            ? tokens.mutedForeground
                            : (mergePositive
                                ? GameInk.onAmber(tokens)
                                : (positive ? GameInk.onSuccess(tokens) : tokens.foreground))
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(
                                !allRevealed
                                    ? Color.clear
                                    : (mergePositive
                                        ? tokens.prismAmber
                                        : (positive ? tokens.success : tokens.surface2))
                            )
                    )
                    .overlay {
                        if !allRevealed {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.8, dash: [3, 3]))
                        } else if !mergePositive && !positive {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.borderStrong, lineWidth: 0.85)
                        }
                    }
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(!allRevealed || busy)
        }
        .padding(9)
        .frame(maxWidth: .infinity, minHeight: 184, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1))
        .overlay(alignment: .top) {
            if card.rarity != "common" {
                Rectangle()
                    .fill(
                        card.rarity == "legendary"
                            ? AnyShapeStyle(LinearGradient(colors: [tokens.prismAmber, tokens.prismCoral, tokens.prismAmber], startPoint: .leading, endPoint: .trailing))
                            : AnyShapeStyle(rarityAccent)
                    )
                    .frame(height: card.rarity == "legendary" ? 3 : 2.5)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(
                    card.rarity == "common" ? tokens.border : rarityAccent.opacity(card.rarity == "legendary" ? 0.78 : 0.52),
                    lineWidth: card.rarity == "legendary" ? 1.5 : 1.0
                )
        )
    }

    @ViewBuilder
    private var impactBadge: some View {
        if let mt = slot.mergeToTier, let md = slot.mergeDelta {
            if md > 0 {
                Text("\(Image(systemName: "flame.fill")) \(l10n.tr("game.packReveal.mergeGainBadge", "\(mt)", GameFormatting.formatCompact(md)))")
                    .font(.system(size: 8.5, weight: .black))
                    .foregroundStyle(GameInk.onAmber(tokens))
                    .monospacedDigit()
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber))
                    .lineLimit(1)
            } else {
                Text(l10n.tr("game.packReveal.mergeLossBadge", "\(mt)"))
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.surface2))
                    .lineLimit(1)
            }
        } else if slot.equipDelta > 0 {
            Text("+\(GameFormatting.formatCompact(slot.equipDelta))")
                .font(.system(size: 9.5, weight: .black))
                .foregroundStyle(tokens.success)
                .monospacedDigit()
        } else if slot.equipDelta < 0 {
            Text(GameFormatting.formatCompact(slot.equipDelta))
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tokens.mutedForeground)
                .monospacedDigit()
        }
    }
}

// MARK: - Odds Disclosure & Theme UP Pool Sheet (Fog-Preserving)

private struct PackPoolModalSheet: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let state: GameStateInfo
    let pack: GamePackOfferInfo
    let onClose: () -> Void

    private var livePack: GamePackOfferInfo {
        state.packShop.packs.first(where: { $0.id == pack.id }) ?? pack
    }

    private var entriesForPack: [GameCodexEntryInfo] {
        state.codex.entries
            .filter { $0.packId == livePack.id }
            .sorted { a, b in
                let ra = GameFormatting.cardRarityRank(a.rarity)
                let rb = GameFormatting.cardRarityRank(b.rarity)
                if ra != rb { return ra > rb }
                if a.discovered != b.discovered { return a.discovered && !b.discovered }
                return a.id < b.id
            }
    }

    var body: some View {
        let currentPack = livePack
        let packName = GameFormatting.packName(currentPack.id, l10n: l10n)
        let columns = [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]

        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(l10n.tr("game.packModal.title", packName))
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr(
                        "game.packModal.sub",
                        "\(state.chapter)",
                        GameFormatting.formatCompact(currentPack.price),
                        "\(currentPack.themeUpPercent)",
                        "\(max(0, 100 - currentPack.themeUpPercent))"
                    ))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                }
                Spacer()
                GameActionButton(title: l10n.tr("game.packModal.close"), prominent: false, disabled: false, action: onClose)
                    .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 8) {
                ForEach(GameFormatting.cardRarityDisplayOrder, id: \.self) { rarity in
                    let pct = currentPack.rate(for: rarity)
                    let accent = GameFormatting.cardRarityColor(rarity, tokens: tokens)
                    let textInk = GameFormatting.cardRarityTextColor(rarity, tokens: tokens)
                    VStack(alignment: .leading, spacing: 2.5) {
                        Text(GameFormatting.cardRarityLabel(rarity, l10n: l10n))
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(textInk)
                        Text("\(pct)%")
                            .font(.system(size: 15, weight: .black))
                            .foregroundStyle(pct > 0 ? tokens.foreground : tokens.mutedForeground)
                            .monospacedDigit()
                        Text(l10n.tr("game.packModal.starBonusPerStar", GameFormatting.cardRarityStarBonusPercent(rarity)))
                            .font(.system(size: 9.5))
                            .foregroundStyle(tokens.mutedForeground)
                    }
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(accent.opacity(pct > 0 ? 0.48 : 0.18), lineWidth: 1)
                    )
                }
            }

            if currentPack.legendaryPackChance != nil || currentPack.id == "ace" {
                VStack(alignment: .leading, spacing: 3) {
                    if let chance = currentPack.legendaryPackChance {
                        Text(l10n.tr("game.packShop.legendaryPackChance", BlindPackTile.formatChance(chance)))
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                            .monospacedDigit()
                    }
                    if currentPack.id == "ace" {
                        Text(l10n.tr("game.packShop.acePityHelp", "\(state.packShop.acePityTarget)"))
                            .font(.system(size: 10))
                            .foregroundStyle(tokens.secondaryForeground)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            Text(l10n.tr("game.packModal.progressLine", "\(currentPack.discoveredUpCount)", "\(currentPack.totalUpCount)"))
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)

            ScrollView {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(entriesForPack) { entry in
                        CodexEntryCardView(entry: entry, compact: false)
                    }
                }
                .padding(.vertical, 2)
            }
            .frame(minHeight: 220, maxHeight: 360)
        }
        .padding(16)
        .frame(width: 520)
        .background(tokens.background)
    }
}

// MARK: - Right-Column Codex Discovery & Star Fog Wall

struct CodexFogPanel: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let codex: GameCodexInfo
    var embeddedInScroll: Bool = true

    @State private var selectedRarity: String? = nil

    private var filteredEntries: [GameCodexEntryInfo] {
        let base = selectedRarity == nil
            ? codex.entries
            : codex.entries.filter { $0.rarity == selectedRarity }
        return base.sorted { a, b in
            let ra = GameFormatting.cardRarityRank(a.rarity)
            let rb = GameFormatting.cardRarityRank(b.rarity)
            if ra != rb { return ra > rb }
            if a.discovered != b.discovered { return a.discovered && !b.discovered }
            if a.stars != b.stars { return a.stars > b.stars }
            return a.id < b.id
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(l10n.tr(
                    "game.codex.summary",
                    "\(codex.discoveredCount)",
                    "\(codex.totalCards)",
                    String(format: "%.2f", codex.starMultiplier)
                ))
                .font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(tokens.prismIris)
                .monospacedDigit()

                Spacer(minLength: 4)

                Text("★\(codex.totalStars)/\(codex.maxStars)")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .monospacedDigit()
            }

            GameFlowLayout(spacing: 4.5, lineSpacing: 4.5) {
                filterPill(
                    title: l10n.tr("game.codex.filterAll", "\(codex.totalCards)"),
                    active: selectedRarity == nil,
                    accent: tokens.primary,
                    mastered: false
                ) {
                    selectedRarity = nil
                }

                ForEach(GameFormatting.cardRarityDisplayOrder, id: \.self) { rarity in
                    let prog = codex.rarityProgress.first(where: { $0.rarity == rarity })
                    let disc = prog?.discovered ?? codex.entries.filter { $0.rarity == rarity && $0.discovered }.count
                    let total = prog?.total ?? codex.entries.filter { $0.rarity == rarity }.count
                    filterPill(
                        title: l10n.tr(
                            "game.codex.filterRarity",
                            GameFormatting.cardRarityLabel(rarity, l10n: l10n),
                            "\(disc)",
                            "\(total)"
                        ),
                        active: selectedRarity == rarity,
                        accent: GameFormatting.cardRarityColor(rarity, tokens: tokens),
                        mastered: prog?.mastered ?? false
                    ) {
                        selectedRarity = (selectedRarity == rarity) ? nil : rarity
                    }
                }
            }

            if embeddedInScroll {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(filteredEntries) { entry in
                            CodexEntryCardView(entry: entry, compact: true)
                        }
                    }
                    .padding(.vertical, 1)
                }
                .frame(maxHeight: 440)
            } else {
                LazyVGrid(
                    columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)],
                    spacing: 7
                ) {
                    ForEach(filteredEntries) { entry in
                        CodexEntryCardView(entry: entry, compact: false)
                    }
                }
            }
        }
    }

    private func filterPill(
        title: String,
        active: Bool,
        accent: Color,
        mastered: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                if mastered {
                    Image(systemName: "checkmark.seal.fill")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(tokens.success)
                }
                Text(title)
                    .font(.system(size: 9.5, weight: active ? .bold : .medium))
                    .monospacedDigit()
            }
            .foregroundStyle(active ? tokens.foreground : tokens.secondaryForeground)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 3)
            .background(
                Capsule().fill(active ? accent.opacity(0.18) : (embeddedInScroll ? tokens.surface1 : tokens.surface2))
            )
            .overlay(
                Capsule().strokeBorder(active ? accent.opacity(0.7) : tokens.borderEtched, lineWidth: 0.85)
            )
        }
        .buttonStyle(GamePressableButtonStyle())
    }
}

private struct CodexEntryCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let entry: GameCodexEntryInfo
    let compact: Bool

    private var rarityAccent: Color {
        GameFormatting.cardRarityColor(entry.rarity, tokens: tokens)
    }

    private var resolvedName: String {
        guard entry.discovered else { return l10n.tr("game.codex.unknownName") }
        if let def = entry.def, let hit = l10n.lookup("game.card.\(def).name") {
            return hit
        }
        return entry.name ?? entry.def ?? l10n.tr("game.codex.unknownName")
    }

    private var resolvedDesc: String {
        guard entry.discovered else { return l10n.tr("game.codex.unknownDesc") }
        if let def = entry.def, let hit = l10n.lookup("game.card.\(def).desc") {
            return hit
        }
        return entry.desc ?? ""
    }

    var body: some View {
        if entry.discovered {
            let maxed = entry.stars >= 5
            let progress = maxed ? 1.0 : min(1.0, max(0.0, Double(entry.shards) / Double(max(1, entry.shardsNeeded))))

            VStack(alignment: .leading, spacing: compact ? 3.5 : 5) {
                HStack(spacing: 4) {
                    Text(GameFormatting.cardRarityLabel(entry.rarity, l10n: l10n))
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(GameFormatting.cardRarityBadgeInk(entry.rarity, tokens: tokens))
                        .padding(.horizontal, 4.5)
                        .padding(.vertical, 1)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(GameFormatting.cardRarityBadgeBackground(entry.rarity, tokens: tokens))
                        )

                    Text(resolvedName)
                        .font(.system(size: compact ? 11 : 11.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)

                    Spacer(minLength: 2)

                    if let school = entry.school {
                        Text(GameFormatting.schoolName(school, l10n: l10n))
                            .font(.system(size: 8.5, weight: .medium))
                            .foregroundStyle(GameFormatting.schoolTextColor(school, tokens: tokens))
                            .lineLimit(1)
                    }

                    Text(entry.stars > 0 ? "★\(entry.stars)" : "☆0")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(entry.stars > 0 ? tokens.prismAmberInk : tokens.mutedForeground)
                        .monospacedDigit()
                }

                if !resolvedDesc.isEmpty {
                    Text(resolvedDesc)
                        .font(.system(size: 9.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(compact ? 1 : 2)
                }

                HStack(spacing: 6) {
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            Capsule().fill(compact ? tokens.surface2 : tokens.surface3)
                            Capsule()
                                .fill(maxed ? tokens.success : rarityAccent)
                                .frame(width: max(3, proxy.size.width * progress))
                        }
                    }
                    .frame(height: 3.5)

                    Text(maxed ? l10n.tr("game.codex.maxStar") : "\(entry.shards)/\(entry.shardsNeeded)")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(maxed ? tokens.success : tokens.mutedForeground)
                        .monospacedDigit()
                        .fixedSize()
                }
            }
            .padding(.horizontal, 8.5)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(compact ? tokens.surface1 : tokens.surface2))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(
                        entry.rarity == "common" ? tokens.borderEtched : rarityAccent.opacity(0.38),
                        lineWidth: 0.9
                    )
            )
        } else {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                    Text(GameFormatting.cardRarityLabel(entry.rarity, l10n: l10n))
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(GameFormatting.cardRarityTextColor(entry.rarity, tokens: tokens))
                        .padding(.horizontal, 4.5)
                        .padding(.vertical, 1)
                        .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(tokens.surface2))
                    Text(resolvedName)
                        .font(.system(size: compact ? 10.5 : 11, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                    Spacer(minLength: 2)
                    Text(l10n.tr("game.codex.undiscoveredTag"))
                        .font(.system(size: 8.5))
                        .foregroundStyle(tokens.placeholder)
                }
                if !compact {
                    Text(resolvedDesc)
                        .font(.system(size: 9.5))
                        .foregroundStyle(tokens.placeholder)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, 8.5)
            .padding(.vertical, 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface1.opacity(0.5)))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(tokens.borderEtched, style: StrokeStyle(lineWidth: 0.85, dash: [4, 3]))
            )
        }
    }
}

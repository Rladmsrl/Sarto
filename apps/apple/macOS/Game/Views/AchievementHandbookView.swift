import PrismDesign
import SartoProtocol
import SwiftUI

/// Full-page Achievement & Badge Handbook (`成就手册`):
/// displays every earnable and locked badge with clear unlock conditions, live progress bars,
/// rarity tiers, category/status filters, and up to 3 pinned showcase medals.
struct AchievementHandbookView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let state: GameStateInfo

    private enum StatusFilter: String, CaseIterable, Identifiable {
        case all
        case earned
        case locked

        var id: String { rawValue }
    }

    @State private var category: GameAchievementCategory = .all
    @State private var statusFilter: StatusFilter = .all

    private var cosmeticStore: GameCosmeticStore { GameCosmeticStore.shared }

    var body: some View {
        let all = GameCosmeticsCatalog.buildAchievements(state: state, l10n: l10n)
        let earnedCount = all.filter(\.earned).count
        let filtered = filterAchievements(all)
        let pinned = cosmeticStore.showcaseBadges(from: all)

        VStack(alignment: .leading, spacing: 12) {
            trophyHeaderCard(all: all, earnedCount: earnedCount, pinned: pinned)
            handbookCatalogCard(all: all, filtered: filtered)
        }
    }

    // MARK: - Top Trophy Summary & Pinned Showcase

    private func trophyHeaderCard(
        all: [GameAchievementEntry],
        earnedCount: Int,
        pinned: [GameAchievementEntry]
    ) -> some View {
        let total = max(1, all.count)
        let pct = Double(earnedCount) / Double(total)
        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        return GameSectionCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .center, spacing: 14) {
                    // Completion progress ring
                    ZStack {
                        Circle()
                            .stroke(tokens.surface3, lineWidth: 5.5)
                        Circle()
                            .trim(from: 0, to: pct)
                            .stroke(
                                tokens.prismAmber,
                                style: StrokeStyle(lineWidth: 5.5, lineCap: .round)
                            )
                            .rotationEffect(.degrees(-90))
                            .animation(snappy, value: pct)
                        VStack(spacing: 0) {
                            Text("\(Int((pct * 100).rounded()))%")
                                .font(.system(size: 13.5, weight: .black, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(tokens.foreground)
                            Text("\(earnedCount)/\(all.count)")
                                .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(tokens.mutedForeground)
                        }
                    }
                    .frame(width: 62, height: 62)

                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Image(systemName: "trophy.fill")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(tokens.prismAmberInk)
                            Text(l10n.tr("game.ach.title"))
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(tokens.foreground)
                            Spacer(minLength: 8)
                        }

                        Text(l10n.tr("game.ach.subtitle"))
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.mutedForeground)
                            .fixedSize(horizontal: false, vertical: true)

                        // Rarity tier breakdown pills
                        GameFlowLayout(spacing: 6) {
                            ForEach(GameAchievementRarity.allCases, id: \.rawValue) { rarity in
                                let ofTier = all.filter { $0.rarity == rarity }
                                let hit = ofTier.filter(\.earned).count
                                let tint = GameFormatting.achievementRarityColor(rarity, tokens: tokens)
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(tint)
                                        .frame(width: 6, height: 6)
                                    Text(GameFormatting.achievementRarityLabel(rarity, l10n: l10n))
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(tokens.secondaryForeground)
                                    Text("\(hit)/\(ofTier.count)")
                                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                                        .monospacedDigit()
                                        .foregroundStyle(hit > 0 ? tint : tokens.mutedForeground)
                                }
                                .padding(.horizontal, 7.5)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule().fill(tokens.surface2)
                                )
                                .overlay(
                                    Capsule().strokeBorder(tokens.borderEtched, lineWidth: 0.75)
                                )
                            }
                        }
                    }
                }

                // Pinned Showcase Strip (up to 3 medals)
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 5) {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                        Text(l10n.tr("game.ach.showcaseTitle"))
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(tokens.secondaryForeground)
                        Spacer(minLength: 6)
                        Text(l10n.tr("game.ach.showcaseHint"))
                            .font(.system(size: 10))
                            .foregroundStyle(tokens.mutedForeground)
                    }

                    HStack(spacing: 8) {
                        ForEach(0..<3, id: \.self) { idx in
                            if idx < pinned.count {
                                let badge = pinned[idx]
                                let tint = GameFormatting.achievementRarityColor(badge.rarity, tokens: tokens)
                                let isExplicitPin = cosmeticStore.isBadgePinned(badge.id)
                                HStack(spacing: 7) {
                                    AchievementMedalEmblem(entry: badge, size: 24)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(badge.title)
                                            .font(.system(size: 10.5, weight: .bold))
                                            .foregroundStyle(tokens.foreground)
                                            .lineLimit(1)
                                        Text(GameFormatting.achievementRarityLabel(badge.rarity, l10n: l10n))
                                            .font(.system(size: 9, weight: .semibold))
                                            .foregroundStyle(tint)
                                    }
                                    Spacer(minLength: 2)
                                    if isExplicitPin {
                                        Button {
                                            cosmeticStore.togglePinnedBadge(badge.id)
                                        } label: {
                                            Image(systemName: "xmark")
                                                .font(.system(size: 8.5, weight: .bold))
                                                .foregroundStyle(tokens.mutedForeground)
                                                .padding(4)
                                        }
                                        .buttonStyle(.plain)
                                        .help(l10n.tr("game.ach.unpinHelp"))
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .strokeBorder(tint.opacity(0.32), lineWidth: 0.9)
                                )
                            } else {
                                HStack(spacing: 6) {
                                    Image(systemName: "plus.circle.dashed")
                                        .font(.system(size: 12))
                                        .foregroundStyle(tokens.mutedForeground)
                                    Text(l10n.tr("game.ach.showcaseEmpty"))
                                        .font(.system(size: 10))
                                        .foregroundStyle(tokens.mutedForeground)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 9)
                                .frame(maxWidth: .infinity, alignment: .center)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(tokens.surface2.opacity(0.55))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .strokeBorder(tokens.borderEtched, style: StrokeStyle(lineWidth: 0.8, dash: [3, 3]))
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Filterable Achievement Grid Card

    private func handbookCatalogCard(
        all: [GameAchievementEntry],
        filtered: [GameAchievementEntry]
    ) -> some View {
        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        return GameSectionCard {
            VStack(alignment: .leading, spacing: 11) {
                // Category & status filters
                HStack(alignment: .center, spacing: 8) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            ForEach(GameAchievementCategory.allCases) { cat in
                                let isActive = category == cat
                                let bucket = cat == .all ? all : all.filter { $0.category == cat }
                                let hit = bucket.filter(\.earned).count
                                Button {
                                    withAnimation(snappy) { category = cat }
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(GameFormatting.achievementCategoryLabel(cat, l10n: l10n))
                                            .font(.system(size: 11, weight: isActive ? .bold : .medium))
                                        Text("\(hit)/\(bucket.count)")
                                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                                            .monospacedDigit()
                                            .opacity(isActive ? 0.9 : 0.72)
                                    }
                                    .foregroundStyle(isActive ? GameInk.onSolid(tokens) : tokens.secondaryForeground)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(
                                        Capsule().fill(isActive ? tokens.prismCobalt : tokens.surface2)
                                    )
                                    .overlay(
                                        Capsule().strokeBorder(isActive ? Color.clear : tokens.borderEtched, lineWidth: 0.75)
                                    )
                                }
                                .buttonStyle(GamePressableButtonStyle())
                            }
                        }
                    }

                    // Status filter segmented pill
                    HStack(spacing: 2) {
                        ForEach(StatusFilter.allCases) { mode in
                            let on = statusFilter == mode
                            Button {
                                withAnimation(snappy) { statusFilter = mode }
                            } label: {
                                Text(statusLabel(mode))
                                    .font(.system(size: 10, weight: on ? .bold : .medium))
                                    .foregroundStyle(on ? tokens.foreground : tokens.mutedForeground)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 4)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(on ? tokens.surface1 : Color.clear)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.surface2)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 0.75)
                    )
                }

                if filtered.isEmpty {
                    VStack(spacing: 6) {
                        Image(systemName: statusFilter == .locked ? "checkmark.seal.fill" : "trophy")
                            .font(.system(size: 20))
                            .foregroundStyle(statusFilter == .locked ? tokens.success : tokens.mutedForeground)
                        Text(
                            statusFilter == .locked
                                ? l10n.tr("game.ach.emptyAllEarned")
                                : l10n.tr("game.ach.emptyNoneEarned")
                        )
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 26)
                } else {
                    let cols = [
                        GridItem(.flexible(), spacing: 8),
                        GridItem(.flexible(), spacing: 8),
                    ]
                    LazyVGrid(columns: cols, spacing: 8) {
                        ForEach(filtered) { item in
                            AchievementMedalCard(
                                entry: item,
                                pinned: cosmeticStore.isBadgePinned(item.id),
                                onTogglePin: {
                                    cosmeticStore.togglePinnedBadge(item.id)
                                }
                            )
                        }
                    }
                }
            }
        }
    }

    private func filterAchievements(_ all: [GameAchievementEntry]) -> [GameAchievementEntry] {
        var result = all
        if category != .all {
            result = result.filter { $0.category == category }
        }
        switch statusFilter {
        case .all:
            break
        case .earned:
            result = result.filter(\.earned)
        case .locked:
            result = result.filter { !$0.earned }
        }
        // Keep earned medals first when viewing all, preserving natural progression order within each group.
        if statusFilter == .all {
            let earned = result.filter(\.earned)
            let locked = result.filter { !$0.earned }
            return earned + locked
        }
        return result
    }

    private func statusLabel(_ mode: StatusFilter) -> String {
        switch mode {
        case .all: l10n.tr("game.ach.filter.all")
        case .earned: l10n.tr("game.ach.filter.earned")
        case .locked: l10n.tr("game.ach.filter.locked")
        }
    }
}

// MARK: - Medal Emblem & Achievement Card

struct AchievementMedalEmblem: View {
    @Environment(\.prismTokens) private var tokens

    let entry: GameAchievementEntry
    var size: CGFloat = 34

    var body: some View {
        let tint = GameFormatting.achievementRarityColor(entry.rarity, tokens: tokens)
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                .fill(entry.earned ? tint.opacity(0.16) : tokens.surface3.opacity(0.7))
            RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                .strokeBorder(entry.earned ? tint.opacity(0.50) : tokens.borderEtched, lineWidth: entry.earned ? 1.15 : 0.75)

            if let harness = entry.agentHarness {
                GameSpriteBadge(harness: harness, boxSize: size * 0.64)
                    .saturation(entry.earned ? 1.0 : 0.15)
                    .opacity(entry.earned ? 1.0 : 0.55)
            } else {
                Image(systemName: entry.symbol)
                    .font(.system(size: size * 0.44, weight: .bold))
                    .foregroundStyle(entry.earned ? tint : tokens.mutedForeground.opacity(0.65))
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if !entry.earned {
                Image(systemName: "lock.fill")
                    .font(.system(size: max(7, size * 0.23), weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(2.5)
                    .background(Circle().fill(tokens.surface1))
                    .overlay(Circle().strokeBorder(tokens.borderEtched, lineWidth: 0.6))
                    .offset(x: 2, y: 2)
            }
        }
    }
}

private struct AchievementMedalCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let entry: GameAchievementEntry
    let pinned: Bool
    let onTogglePin: () -> Void

    var body: some View {
        let tint = GameFormatting.achievementRarityColor(entry.rarity, tokens: tokens)
        HStack(alignment: .top, spacing: 10) {
            AchievementMedalEmblem(entry: entry, size: 38)
                .padding(.top, 1)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 5) {
                    Text(entry.title)
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(entry.earned ? tokens.foreground : tokens.secondaryForeground)
                        .lineLimit(1)

                    Text(GameFormatting.achievementRarityLabel(entry.rarity, l10n: l10n))
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(entry.earned ? tint : tokens.mutedForeground)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(
                            Capsule().fill(entry.earned ? tint.opacity(0.14) : tokens.surface3.opacity(0.7))
                        )

                    Spacer(minLength: 4)

                    if entry.earned {
                        Button(action: onTogglePin) {
                            Image(systemName: pinned ? "pin.fill" : "pin")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(pinned ? tokens.prismAmberInk : tokens.mutedForeground)
                                .padding(4)
                                .background(
                                    Circle().fill(pinned ? tokens.prismAmber.opacity(0.16) : Color.clear)
                                )
                        }
                        .buttonStyle(.plain)
                        .help(pinned ? l10n.tr("game.ach.unpinHelp") : l10n.tr("game.ach.pinHelp"))

                        Image(systemName: "checkmark.seal.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(tokens.success)
                    } else {
                        Text(l10n.tr("game.ach.lockedTag"))
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(tokens.mutedForeground)
                    }
                }

                // Clear unlock condition visible on both locked and earned badges
                Text(entry.condition)
                    .font(.system(size: 10.5))
                    .foregroundStyle(entry.earned ? tokens.secondaryForeground : tokens.mutedForeground)
                    .fixedSize(horizontal: false, vertical: true)
                    .lineLimit(2)

                // Live progress bar when measurable
                if let cur = entry.progressCurrent, let target = entry.progressTarget, target > 1 {
                    HStack(spacing: 6) {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(tokens.surface3)
                                Capsule()
                                    .fill(entry.earned ? tokens.success : tint)
                                    .frame(width: geo.size.width * entry.progressFraction)
                            }
                        }
                        .frame(height: 4.5)

                        let unit = entry.progressUnit.map { " \($0)" } ?? ""
                        Text("\(cur)/\(target)\(unit)")
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(entry.earned ? tokens.success : tokens.mutedForeground)
                    }
                    .padding(.top, 2)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(entry.earned ? tokens.surface2 : tokens.surface2.opacity(0.62))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(entry.earned ? tint.opacity(0.32) : tokens.borderEtched, lineWidth: entry.earned ? 1.0 : 0.75)
        )
    }
}

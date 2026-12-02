import PrismDesign
import SartoProtocol
import SwiftUI

/// Restrained Obsidian Prism chip card rendered in the active left-to-right rail
/// (no loud full-bleed color bricks; crisp typography and tactile footer).
struct BalatroCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let card: GameCardInfo
    let inRail: Bool
    let slotIndex: Int?
    let slotCount: Int
    var isTriggering: Bool = false
    var benchDelta: Int? = nil
    var previewOnly: Bool = false
    var compactRail: Bool = false
    let busy: Bool
    let onTap: () -> Void
    let onSwap: (Int, Int) -> Void
    var onInspect: ((Int) -> Void)? = nil

    @State private var hovered = false

    private var statColor: Color {
        GameFormatting.statColor(card.effectKind, tokens: tokens)
    }

    private var editionAccent: Color {
        GameFormatting.editionAccent(card.edition, uncoated: tokens.border, tokens: tokens)
    }

    private var editionInk: Color {
        GameFormatting.editionTextColor(card.edition, uncoated: tokens.secondaryForeground, tokens: tokens)
    }

    private var resolvedRarity: String {
        GameFormatting.resolvedRarity(for: card)
    }

    private var rarityAccent: Color {
        GameFormatting.cardRarityColor(resolvedRarity, tokens: tokens)
    }

    private var rarityBorderColor: Color {
        switch resolvedRarity {
        case "legendary": tokens.prismAmber.opacity(0.62)
        case "epic": tokens.prismIris.opacity(0.48)
        case "rare": tokens.prismCobalt.opacity(0.36)
        default: tokens.border
        }
    }

    var body: some View {
        let borderColor: Color = isTriggering
            ? tokens.prismAmber
            : (hovered && !previewOnly
                ? tokens.borderStrong
                : rarityBorderColor)
        let desc = GameFormatting.cardDesc(card, l10n: l10n)
        let rarityText = compactRail
            ? GameFormatting.cardRarityCode(resolvedRarity, l10n: l10n)
            : GameFormatting.cardRarityLabel(resolvedRarity, l10n: l10n)

        VStack(alignment: .leading, spacing: compactRail ? 4 : 6) {
            VStack(alignment: .leading, spacing: compactRail ? 3.5 : 5) {
                HStack(spacing: compactRail ? 3 : 4) {
                    Text(GameFormatting.tierLabel(card.tier, l10n: l10n))
                        .font(.system(size: compactRail ? 9 : 9.5, weight: .bold))
                        .foregroundStyle(card.tier >= 2 ? tokens.prismAmberInk : tokens.secondaryForeground)
                        .padding(.horizontal, compactRail ? 4 : 5)
                        .padding(.vertical, 1.5)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(card.tier >= 2 ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
                        )
                    Text(rarityText)
                        .font(.system(size: compactRail ? 8.5 : 9, weight: .bold))
                        .foregroundStyle(GameFormatting.cardRarityBadgeInk(resolvedRarity, tokens: tokens))
                        .padding(.horizontal, compactRail ? 4 : 5)
                        .padding(.vertical, 1.5)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(GameFormatting.cardRarityBadgeBackground(resolvedRarity, tokens: tokens))
                        )
                        .lineLimit(1)
                    if card.cursed {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 9.5))
                            .foregroundStyle(tokens.danger)
                            .help(l10n.tr("game.arcade.hardcoreTag"))
                    }
                    Spacer(minLength: 2)
                    Text(GameFormatting.schoolName(card.school, l10n: l10n))
                        .font(.system(size: compactRail ? 9 : 10, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }

                if card.edition != "none" || card.codexStars > 0 {
                    HStack(spacing: 4) {
                        if card.edition != "none" {
                            GameFormatting.editionText(card.edition, short: compactRail, l10n: l10n)
                                .font(.system(size: compactRail ? 8.5 : 9, weight: .bold))
                                .foregroundStyle(editionInk)
                                .padding(.horizontal, compactRail ? 4.5 : 6)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(editionAccent.opacity(0.12)))
                                .lineLimit(1)
                        }
                        if card.codexStars > 0 {
                            Text("★\(card.codexStars)")
                                .font(.system(size: compactRail ? 8.5 : 9, weight: .bold))
                                .foregroundStyle(tokens.prismAmberInk)
                                .monospacedDigit()
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(tokens.prismAmber.opacity(0.13)))
                                .help(l10n.tr("game.codex.ownStarHelp", "\(card.codexStars)", "\(card.codexStars * 3)"))
                        }
                    }
                }

                Text(GameFormatting.cardName(card, l10n: l10n))
                    .font(.system(size: compactRail ? 11.5 : 12.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)

                Text(GameFormatting.effectPillText(card, l10n: l10n))
                    .font(.system(size: compactRail ? 10.5 : 11.5, weight: .bold))
                    .foregroundStyle(statColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.76)

                if !desc.isEmpty {
                    Text(desc)
                        .font(.system(size: compactRail ? 9.5 : 10))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 2)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .contentShape(Rectangle())
            .onTapGesture {
                guard !busy && !previewOnly else { return }
                onTap()
            }

            if !previewOnly {
                if !inRail {
                    benchDeltaPill
                } else if let idx = slotIndex {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    railFooter(idx: idx)
                }
            }
        }
        .padding(compactRail ? 7 : 10)
        .frame(maxWidth: .infinity, minHeight: previewOnly ? 124 : (inRail ? 148 : 138), maxHeight: inRail ? .infinity : nil)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(alignment: .top) {
            if resolvedRarity != "common" {
                Rectangle()
                    .fill(
                        resolvedRarity == "legendary"
                            ? AnyShapeStyle(LinearGradient(colors: [tokens.prismAmber, tokens.prismCoral, tokens.prismAmber], startPoint: .leading, endPoint: .trailing))
                            : AnyShapeStyle(rarityAccent)
                    )
                    .frame(height: resolvedRarity == "legendary" ? 3 : 2)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(borderColor, lineWidth: isTriggering ? 1.8 : (resolvedRarity == "legendary" ? 1.3 : 1.0))
        )
        .shadow(
            color: isTriggering ? tokens.prismAmber.opacity(0.22) : Color.clear,
            radius: isTriggering ? 6 : 0
        )
        .scaleEffect(isTriggering ? 1.03 : 1.0)
        .offset(y: isTriggering ? -4 : (hovered && !previewOnly ? -1 : 0))
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering
            }
        }
    }

    @ViewBuilder
    private var benchDeltaPill: some View {
        let delta = benchDelta ?? 0
        let positive = delta > 0
        let label: String = {
            if let d = benchDelta {
                if d > 0 { return l10n.tr("game.bench.equipGain", GameFormatting.formatCompact(d)) }
                if d == 0 { return l10n.tr("game.bench.equipZero") }
                return l10n.tr("game.bench.equipLoss", GameFormatting.formatCompact(d))
            }
            return l10n.tr("game.balatro.tapEquip")
        }()

        Button {
            guard !busy else { return }
            onTap()
        } label: {
            Text(label)
                .font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(positive ? GameInk.onSuccess(tokens) : tokens.secondaryForeground)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(positive ? tokens.success : tokens.surface2)
                )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(busy)
    }

    private func railFooter(idx: Int) -> some View {
        let arrowW: CGFloat = compactRail ? 18 : 22
        let btnH: CGFloat = compactRail ? 18 : 20

        return HStack(spacing: compactRail ? 2 : 4) {
            Button {
                guard idx > 0 else { return }
                onSwap(idx, idx - 1)
            } label: {
                Image(systemName: "arrow.left")
                    .font(.system(size: compactRail ? 8.5 : 9, weight: .semibold))
                    .frame(width: arrowW, height: btnH)
                    .contentShape(Rectangle())
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.surface2))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(busy || idx == 0)
            .opacity(idx == 0 ? 0.35 : 1)
            .accessibilityLabel(l10n.tr("game.a11y.moveLeft"))

            Spacer(minLength: 1)

            Button {
                onInspect?(idx)
            } label: {
                Group {
                    if compactRail {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.primary)
                            .frame(width: 24, height: btnH)
                    } else {
                        Text(l10n.tr("game.chip.manageShort"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 8)
                            .frame(height: btnH)
                    }
                }
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.surface2))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(busy)
            .help(l10n.tr("game.chip.manageShort"))
            .accessibilityLabel(l10n.tr("game.chip.manageShort"))

            Spacer(minLength: 1)

            Button {
                guard idx + 1 < slotCount else { return }
                onSwap(idx, idx + 1)
            } label: {
                Image(systemName: "arrow.right")
                    .font(.system(size: compactRail ? 8.5 : 9, weight: .semibold))
                    .frame(width: arrowW, height: btnH)
                    .contentShape(Rectangle())
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.surface2))
            }
            .buttonStyle(GamePressableButtonStyle())
            .disabled(busy || idx + 1 >= slotCount)
            .opacity(idx + 1 >= slotCount ? 0.35 : 1)
            .accessibilityLabel(l10n.tr("game.a11y.moveRight"))
        }
        .foregroundStyle(tokens.secondaryForeground)
    }
}

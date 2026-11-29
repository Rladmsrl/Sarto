import PrismDesign
import SartoProtocol
import SwiftUI

/// Restrained Obsidian Prism chip card rendered in the active left-to-right rail, preview sheet,
/// or 5-slot Arcade Challenge rail (no loud full-bleed color bricks; crisp typography & tactile footer).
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
    var runMode: Bool = false
    var previewOnly: Bool = false
    var compactRail: Bool = false
    let busy: Bool
    let onTap: () -> Void
    let onSwap: (Int, Int) -> Void
    var onInspect: ((Int) -> Void)? = nil
    var onSell: ((Int) -> Void)? = nil

    @State private var hovered = false

    private var statColor: Color {
        switch card.effectKind {
        case "mult": tokens.danger
        case "xmult": tokens.prismAmber
        case "copyRight", "retrigger": tokens.prismIris
        default: tokens.prismCobalt
        }
    }

    private var editionAccent: Color {
        switch card.edition {
        case "foil": tokens.prismCobalt
        case "holo": tokens.prismIris
        case "poly": tokens.prismAmber
        default: tokens.border
        }
    }

    var body: some View {
        let borderColor: Color = isTriggering
            ? tokens.prismAmber
            : (hovered && !previewOnly
                ? tokens.borderStrong
                : (card.edition != "none" ? editionAccent.opacity(0.45) : tokens.border))
        let desc = GameFormatting.cardDesc(card, l10n: l10n)

        VStack(alignment: .leading, spacing: compactRail ? 4 : 6) {
            VStack(alignment: .leading, spacing: compactRail ? 3.5 : 5) {
                HStack(spacing: compactRail ? 3 : 4) {
                    Text(runMode ? l10n.tr("game.arcade.chipTag") : "T\(card.tier)")
                        .font(.system(size: compactRail ? 9 : 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(!runMode && card.tier >= 2 ? tokens.prismAmber : tokens.secondaryForeground)
                        .padding(.horizontal, compactRail ? 4 : 5)
                        .padding(.vertical, 1.5)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(!runMode && card.tier >= 2 ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
                        )
                    if card.cursed {
                        Text("⚠️")
                            .font(.system(size: 9.5))
                            .help(l10n.tr("game.arcade.hardcoreTag"))
                    }
                    Spacer(minLength: 2)
                    Text(GameFormatting.schoolName(card.school, l10n: l10n))
                        .font(.system(size: compactRail ? 9 : 10, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }

                if card.edition != "none" {
                    Text(
                        compactRail
                            ? GameFormatting.editionShortName(card.edition, l10n: l10n)
                            : GameFormatting.editionLabel(card.edition, l10n: l10n)
                    )
                    .font(.system(size: compactRail ? 8.5 : 9, weight: .bold))
                    .foregroundStyle(editionAccent)
                    .padding(.horizontal, compactRail ? 4.5 : 6)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(editionAccent.opacity(0.12)))
                    .lineLimit(1)
                }

                Text(GameFormatting.cardName(card, l10n: l10n))
                    .font(.system(size: compactRail ? 11.5 : 12.5, weight: .bold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)

                Text(GameFormatting.effectPillText(card, l10n: l10n))
                    .font(.system(size: compactRail ? 10.5 : 11.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(statColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.76)

                if let stackText = liveStackLabel {
                    Text(stackText)
                        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(tokens.prismAmber)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.prismAmber.opacity(0.12)))
                        .lineLimit(1)
                }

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
        .frame(maxWidth: .infinity, minHeight: previewOnly ? 124 : (inRail ? 148 : 138))
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(borderColor, lineWidth: isTriggering ? 1.8 : 1.0)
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

    private var liveStackLabel: String? {
        guard runMode else { return nil }
        if card.engineType == "compound" {
            let val = String(format: "%.2f", card.effectValue ?? 1.15)
            return l10n.tr("game.arcade.stackKills", "\(card.liveStacks ?? 0)", val)
        }
        if card.engineType == "bank" {
            let val = "\(Int((card.effectValue ?? 4).rounded()))"
            return l10n.tr("game.arcade.stackBank", "\(card.liveStacks ?? 0)", val)
        }
        return nil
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
                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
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

            Spacer(minLength: 1)

            if runMode {
                Button {
                    onSell?(idx)
                } label: {
                    Text(l10n.tr("game.arcade.sellBtn", GameFormatting.formatCompact(card.sellValue ?? 15)))
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.prismAmber)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .frame(height: btnH)
                        .contentShape(Rectangle())
                        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.prismAmber.opacity(0.14)))
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(busy)
            } else {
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
            }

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
        }
        .foregroundStyle(tokens.secondaryForeground)
    }
}

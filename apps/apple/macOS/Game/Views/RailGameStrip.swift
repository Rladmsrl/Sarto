import PrismDesign
import SartoProtocol
import SwiftUI

/// The idle game in the running rail: shows hero version, power, live 0-FPS-compliant battle canvas
/// and quick status badges, opening the full Expedition window on click.
struct RailGameStrip: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    var paused: Bool = false
    @State private var hovered = false
    @State private var onScreen = false

    private var darkArenaTokens: PrismTokens {
        PrismTokens.resolved(
            palette: tokens.palette.darkCounterpart,
            accent: tokens.accentMode
        )
    }

    var body: some View {
        let arenaTokens = darkArenaTokens
        let pulseActive = store.todoPulseDone != nil
        let pulseBig = store.todoPulsePlanClear
        let bounce = PrismSpringSpec.bouncy.animation(tier: motionTier, reduceMotion: reduceMotion)

        if let state = store.state {
            Button {
                store.openExpedition()
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    header(state)
                    GameLiveArenaContainer(
                        store: store,
                        surface: .widget,
                        // A passive sidebar animation: 30 fps reads the same for pixel art at half the cost.
                        requestedFPS: 30,
                        paused: paused || !onScreen,
                        holdsActivityAssertion: false
                    ) { display, now, still in
                        GameArenaCanvasView(
                            display: display,
                            weaponHarness: state.mainWeapon,
                            heroAvatar: state.heroAvatar,
                            tokens: arenaTokens,
                            l10n: l10n,
                            now: now,
                            still: still,
                            compact: true
                        )
                    }
                    .frame(height: 56)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(
                                pulseActive
                                    ? (pulseBig ? tokens.prismIris : tokens.prismAmber)
                                    : (hovered ? tokens.primaryBorder : arenaTokens.border),
                                lineWidth: pulseActive ? 1.5 : 0.9
                            )
                    )
                    .overlay(alignment: .topTrailing) {
                        if let done = store.todoPulseDone, let total = store.todoPulseTotal {
                            Text(pulseBig
                                ? l10n.tr("game.todo.pulsePlanClear")
                                : l10n.tr("game.todo.pulseNode", "\(done)", "\(total)"))
                                .font(.system(size: 9, weight: .black))
                                .monospacedDigit()
                                .foregroundStyle(pulseBig ? GameInk.onSolid(tokens) : GameInk.onAmber(tokens))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(pulseBig ? tokens.prismIris : tokens.prismAmber))
                                .padding(4)
                                .transition(.scale.combined(with: .opacity))
                        }
                    }
                    .animation(bounce, value: store.todoPulseToken)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(hovered ? tokens.hoverWash.opacity(0.5) : Color.clear)
                .overlay(alignment: .bottom) {
                    Rectangle()
                        .fill(pulseActive ? (pulseBig ? tokens.prismIris : tokens.prismAmber) : tokens.borderEtched)
                        .frame(height: pulseActive ? 2 : 1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(GamePressableButtonStyle())
            .onHover { hovered = $0 }
            .help(l10n.tr("game.strip.openHelp"))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(l10n.tr(
                "game.strip.accessibility",
                state.version,
                GameFormatting.formatCompact(state.power),
                stageText(state)
            ))
            .background(GameSurfaceProbe(store: store, requiresActiveApp: false, onScreen: $onScreen))
        }
    }

    private func header(_ state: GameStateInfo) -> some View {
        let hasCrate = state.todoCrate.pending > 0
        let hasVault = !hasCrate && (state.vault.full || state.vault.compute >= 40)

        return HStack(spacing: 5) {
            Image(systemName: "gamecontroller.fill")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tokens.prismIris)
                .fixedSize()
            Text(l10n.tr("game.strip.title"))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)
                .fixedSize()
            if !hasCrate && !hasVault {
                Text(state.version)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.prismAmberInk)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.prismAmber.opacity(0.12)))
            }
            Text(stageText(state))
                .font(.system(size: 10))
                .foregroundStyle((state.pendingOffers > 0 || state.bossReady || state.stuck) ? tokens.prismAmberInk : tokens.secondaryForeground)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(0)
            Spacer(minLength: 4)
            HStack(spacing: 5) {
                if hasCrate {
                    Text("\(Image(systemName: "gift.fill")) ×\(state.todoCrate.pending)")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(GameInk.onAmber(tokens))
                        .monospacedDigit()
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.prismAmber))
                } else if hasVault {
                    Text("\(Image(systemName: "shippingbox.fill")) +\(GameFormatting.formatCompact(state.vault.compute))")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(tokens.prismAmberInk)
                        .monospacedDigit()
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                } else {
                    Text(l10n.tr("game.strip.power", GameFormatting.formatCompact(state.power)))
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                Circle()
                    .fill(GameFormatting.accountStateColor(state.accountState, tokens: tokens))
                    .frame(width: 6, height: 6)
                    .help(l10n.tr("game.state.\(state.accountState)"))
                Image(systemName: "arrow.up.right.square")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(hovered ? tokens.foreground : tokens.mutedForeground)
            }
            .fixedSize()
        }
    }

    private func stageText(_ state: GameStateInfo) -> String {
        if state.pendingOffers > 0 { return l10n.tr("game.strip.offerWaiting") }
        if state.runStatus == "fighting" { return l10n.tr("game.strip.hackathon") }
        if state.bossReady { return l10n.tr("game.strip.bossReady") }
        if state.stuck { return l10n.tr("game.stage.farmingShort", "\(state.chapter)-\(state.stage)") }
        return "\(state.chapter)-\(state.stage) · \(state.kills)/\(state.killsNeeded)"
    }
}

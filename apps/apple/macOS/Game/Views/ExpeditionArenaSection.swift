import PrismDesign
import SartoProtocol
import SwiftUI

/// Compact, zero-canvas Stage, Todo Airdrop & Boss/Ult status header for the Build & Challenge window.
/// Live battle visuals live in the Dynamic Island and Running Rail; this card focuses purely on clear
/// progression status, 3-Todo airdrop crate claiming, Boss/Ult triggers, and one-click build guidance.
struct ExpeditionArenaSection: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var store: GameStore
    let state: GameStateInfo
    let onOpenCrate: () -> Void

    private var showManualUltOrBossBar: Bool {
        state.boss != nil
            || state.bossReady
            || state.monster?.elite == true
            || state.runStatus == "fighting"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            // Compact native status card (adapts seamlessly to all 4 palettes)
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    // Active wingman badge + stage title & kill/power status
                    if let weapon = state.mainWeapon {
                        GameSpriteBadge(harness: weapon, boxSize: 16)
                            .frame(width: 22, height: 22)
                            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.surface2))
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.75))
                    }

                    Text(stageHeaderTitle)
                        .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)

                    if state.chapter >= 2 && state.runStatus != "fighting" {
                        let relicPct = (state.chapter - 1) * 12
                        Text("🏆 +\(relicPct)%")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(tokens.prismAmber)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                            .fixedSize()
                            .help(l10n.tr("game.chapter.relicHelp", "\(state.chapter - 1)", "\(relicPct)"))
                    }

                    Text("·")
                        .foregroundStyle(tokens.mutedForeground)

                    Text(stageSubtitle)
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(state.stuck && state.runStatus != "fighting" ? tokens.prismAmber : tokens.secondaryForeground)
                        .monospacedDigit()
                        .lineLimit(1)

                    Spacer(minLength: 6)

                    if state.runStatus != "fighting" {
                        todoAirdropPill
                    } else if let target = state.runTarget {
                        compactTargetHP(target)
                    }
                }

                // Sleek 10-segment stage progress bar (mainline only)
                if state.runStatus != "fighting" {
                    HStack(spacing: 3.5) {
                        ForEach(1...10, id: \.self) { idx in
                            let done = idx < state.stage
                            let current = idx == state.stage
                            let isBoss = idx == 10
                            Capsule()
                                .fill(
                                    current
                                        ? tokens.primary
                                        : (done
                                            ? tokens.success.opacity(0.78)
                                            : (isBoss ? tokens.danger.opacity(0.32) : tokens.surface3))
                                )
                                .frame(height: 5)
                                .help(isBoss ? l10n.tr("game.stage.boss") : "\(state.chapter)-\(idx)")
                        }
                    }
                }

                if showManualUltOrBossBar {
                    ExpeditionUltRow(
                        store: store,
                        ult: state.ult,
                        ultMax: state.ultMax,
                        canCast: store.fightingEliteOrBoss,
                        isBossShield: activeBossShield,
                        showBossChallenge: state.runStatus != "fighting" && (state.bossReady || state.boss != nil),
                        busy: store.busy,
                        bossTitle: bossButtonTitle,
                        bossProminent: state.bossReady && state.boss == nil,
                        bossDisabled: !state.bossReady || state.boss != nil
                    )
                    .equatable()
                    .padding(.top, 2)
                }

                if state.runStatus != "fighting" {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    mainGuideRow
                }

                let openBounties = state.bounties.filter { !$0.claimed }
                if state.runStatus != "fighting" && (!openBounties.isEmpty || state.slotCount < 5) {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    dailyBountiesRow(openBounties)
                }

                if state.hackathon.run != nil && state.runStatus != "ended" {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    legacyChallengeBanner
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(tokens.surface1))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))

            if let last = state.lastBoss, !last.won, state.runStatus != "fighting" {
                bossAdviceBox(last)
            }
        }
    }

    private var legacyChallengeBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11))
                .foregroundStyle(tokens.prismAmber)
            Text(l10n.tr("game.hackathon.legacyBanner"))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            GameActionButton(
                title: l10n.tr("game.hackathon.abandonBtn"),
                prominent: false,
                disabled: store.busy
            ) {
                Task { await store.send("runAbandon") }
            }
        }
    }

    private func dailyBountiesRow(_ bounties: [GameDailyBountyInfo]) -> some View {
        GameFlowLayout(spacing: 6, lineSpacing: 5) {
            if !bounties.isEmpty {
                Text(l10n.tr("game.bounty.title"))
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(.vertical, 3)

                ForEach(bounties) { b in
                    bountyPill(b)
                }
            }

            if state.slotCount < 4 {
                Text("🔒 \(l10n.tr("game.slot.unlockBoss4"))")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .padding(.vertical, 3)
            } else if state.slotCount < 5 {
                Text("🔒 \(l10n.tr("game.slot.unlockBoss5"))")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .padding(.vertical, 3)
            }
        }
    }

    private func bountyPill(_ bounty: GameDailyBountyInfo) -> some View {
        let ready = bounty.ready
        let title = l10n.tr("game.bounty.\(bounty.id)")
        let coinsText = GameFormatting.formatCompact(bounty.rewardCoins)
        let rewardText = bounty.rewardRerolls > 0
            ? l10n.tr("game.bounty.claimCoinsReroll", coinsText, "\(bounty.rewardRerolls)")
            : l10n.tr("game.bounty.claimCoins", coinsText)

        return Group {
            if ready {
                Button {
                    Task { await store.send("claimBounty", args: ["id": .string(bounty.id)]) }
                } label: {
                    HStack(spacing: 4) {
                        Text("✓ \(title)")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(GameInk.onSuccess(tokens))
                            .lineLimit(1)
                        Text(rewardText)
                            .font(.system(size: 10, weight: .black, design: .monospaced))
                            .foregroundStyle(GameInk.onSuccess(tokens))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(tokens.success))
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(store.busy)
            } else {
                HStack(spacing: 4) {
                    Text(title)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                        .lineLimit(1)
                    Text("\(bounty.progress)/\(bounty.target)")
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.foreground)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                .padding(.horizontal, 7.5)
                .padding(.vertical, 3)
                .background(Capsule().fill(tokens.surface2))
                .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 0.75))
            }
        }
    }

    private func compactTargetHP(_ target: GameTarget) -> some View {
        let name = l10n.lookup("game.monster.\(target.name)") ?? target.name
        let frac = max(0, min(1, CGFloat(target.hp) / CGFloat(max(1, target.maxHp))))
        return HStack(spacing: 7) {
            GameEnemySpriteView(monsterName: target.name, boxSize: 16)
            Text("\(name) \(GameFormatting.formatCompact(target.hp))/\(GameFormatting.formatCompact(target.maxHp))")
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(tokens.secondaryForeground)
                .monospacedDigit()
                .lineLimit(1)
            ZStack(alignment: .leading) {
                Capsule().fill(tokens.surface3)
                Capsule().fill(target.elite ? tokens.prismAmber : tokens.danger)
                    .frame(width: max(4, 72 * frac))
            }
            .frame(width: 72, height: 5)
        }
    }

    private var activeBossShield: Bool {
        if state.runStatus == "fighting" {
            return state.hackathon.run?.bossPhase == "shield"
        }
        return state.bossPhase == "shield"
    }

    private var todoAirdropPill: some View {
        let crate = state.todoCrate
        return HStack(spacing: 6) {
            HStack(spacing: 5) {
                Text(l10n.tr("game.crate.skyLabel"))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                HStack(spacing: 3) {
                    ForEach(0..<max(1, crate.target), id: \.self) { i in
                        Circle()
                            .fill(i < crate.progress ? tokens.prismAmber : tokens.surface3)
                            .frame(width: 5.5, height: 5.5)
                    }
                }
                Text("\(crate.progress)/\(crate.target)")
                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(tokens.foreground)
                    .monospacedDigit()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(Capsule().fill(tokens.surface2))
            .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 0.75))

            if crate.pending > 0 {
                Button(action: onOpenCrate) {
                    HStack(spacing: 4) {
                        Text("🎁")
                            .font(.system(size: 10.5))
                        Text(l10n.tr("game.crate.openBtn", "\(crate.pending)"))
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(GameInk.onAmber(tokens))
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3.5)
                    .background(Capsule().fill(tokens.prismAmber))
                }
                .buttonStyle(GamePressableButtonStyle())
                .disabled(store.busy)
            }
        }
    }

    @ViewBuilder
    private var mainGuideRow: some View {
        let gap = state.stageRequired - state.power
        if state.stuck && gap > 0 {
            let equippedIds = Set(state.slots.compactMap { $0?.id })
            let bestBench = state.cards
                .filter { !equippedIds.contains($0.id) }
                .map { ($0, GameFormatting.simulateEquipDelta(in: state, card: $0)) }
                .max(by: { $0.1.delta < $1.1.delta })

            HStack(spacing: 7) {
                Circle()
                    .fill(tokens.prismAmber)
                    .frame(width: 6.5, height: 6.5)
                Text(l10n.tr("game.guide.stuckCompact", GameFormatting.formatCompact(gap), "\(state.chapter)-\(state.stage)"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if let best = bestBench, best.1.delta > 0 {
                    Button {
                        Task {
                            await store.send("equipCard", args: [
                                "cardId": .string(best.0.id),
                                "slot": .number(Double(best.1.targetSlot)),
                            ])
                        }
                    } label: {
                        Text(l10n.tr(
                            "game.guide.quickEquipCta",
                            GameFormatting.cardName(best.0, l10n: l10n),
                            GameFormatting.formatCompact(best.1.delta)
                        ))
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(tokens.success)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3.5)
                        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.successSoft))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(tokens.success.opacity(0.35), lineWidth: 0.85)
                        )
                    }
                    .buttonStyle(GamePressableButtonStyle())
                    .disabled(store.busy)
                }
            }
        } else {
            HStack(spacing: 7) {
                Circle()
                    .fill(tokens.success)
                    .frame(width: 6.5, height: 6.5)
                Text(l10n.tr(
                    "game.guide.clear",
                    GameFormatting.formatCompact(state.power),
                    GameFormatting.formatCompact(state.stageRequired),
                    "\(state.chapter)-\(state.stage)"
                ))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
        }
    }

    private var stageHeaderTitle: String {
        if state.runStatus == "fighting", let run = state.hackathon.run {
            if run.mode == "arcade" {
                return l10n.tr("game.arcade.roundTitle", "\(run.round)", "\(run.roundsTotal)")
            }
            return l10n.tr("game.strip.hackathon")
        }
        if state.bossReady {
            return "\(l10n.tr("game.stage.bossTitle", "\(state.chapter)")) · \(GameFormatting.chapterThemeName(state.chapter, l10n: l10n))"
        }
        return "\(l10n.tr("game.stage.chapterShort", "\(state.chapter)")) \(GameFormatting.chapterThemeName(state.chapter, l10n: l10n)) · \(state.chapter)-\(state.stage)"
    }

    private var stageSubtitle: String {
        if state.runStatus == "fighting", let run = state.hackathon.run {
            if run.mode == "arcade" {
                let envLabel = GameFormatting.arcadeDifficultyLabel(run.env, fallback: run.envName, l10n: l10n)
                return "\(envLabel) · \(l10n.tr("game.stat.power")) \(GameFormatting.formatCompact(run.power))"
            }
            return "P\(run.env) \(run.envName) · \(l10n.tr("game.hack.step", "\(run.leg + 1)", "\(run.legs)", "\(run.step + 1)", "\(run.steps)"))"
        }
        if state.bossReady { return l10n.tr("game.stage.bossReq", GameFormatting.formatCompact(state.bossRequired)) }
        return "\(state.kills)/\(state.killsNeeded) · \(l10n.tr("game.stage.req", GameFormatting.formatCompact(state.stageRequired)))"
    }

    private var bossButtonTitle: String {
        if state.boss != nil { return l10n.tr("game.boss.inProgress") }
        if state.bossReady { return l10n.tr("game.boss.challenge", "\(state.chapter)", GameFormatting.formatCompact(state.bossRequired)) }
        return l10n.tr("game.boss.locked", "\(state.chapter)")
    }

    private func bossAdviceBox(_ result: GameBossResultInfo) -> some View {
        let pct = Int((Double(result.damageDealt) / Double(max(1, result.bossHp)) * 100).rounded())
        return VStack(alignment: .leading, spacing: 4) {
            Text(l10n.tr(
                "game.boss.lastFailed",
                "\(pct)",
                GameFormatting.formatCompact(result.power),
                GameFormatting.formatCompact(result.required)
            ))
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(tokens.prismAmber)
            ForEach(result.advice, id: \.self) { key in
                Text("• \(l10n.tr("game.\(key)"))")
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(tokens.warningSoft))
    }
}

private struct ExpeditionUltRow: View, Equatable {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let store: GameStore
    let ult: Int
    let ultMax: Int
    let canCast: Bool
    let isBossShield: Bool
    let showBossChallenge: Bool
    let busy: Bool
    let bossTitle: String
    let bossProminent: Bool
    let bossDisabled: Bool

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.store === rhs.store && lhs.ult == rhs.ult && lhs.ultMax == rhs.ultMax
            && lhs.canCast == rhs.canCast && lhs.isBossShield == rhs.isBossShield
            && lhs.showBossChallenge == rhs.showBossChallenge && lhs.busy == rhs.busy
            && lhs.bossTitle == rhs.bossTitle && lhs.bossProminent == rhs.bossProminent
            && lhs.bossDisabled == rhs.bossDisabled
    }

    var body: some View {
        let full = ult >= ultMax
        let ultTitle: String = {
            if !full { return l10n.tr("game.ult.charging", "\(ult)", "\(ultMax)") }
            if isBossShield { return l10n.tr("game.ult.breakShield") }
            return l10n.tr("game.ult.ready")
        }()

        HStack(spacing: 10) {
            GeometryReader { geo in
                let pct = min(1, max(0, CGFloat(ult) / CGFloat(max(1, ultMax))))
                ZStack(alignment: .leading) {
                    Capsule().fill(tokens.surface3)
                    Capsule()
                        .fill(full ? tokens.prismAmber : tokens.prismCobalt)
                        .frame(width: geo.size.width * pct)
                }
            }
            .frame(width: 110, height: 6)

            GameActionButton(
                title: ultTitle,
                prominent: full && canCast,
                disabled: busy || !full || !canCast
            ) {
                Task { await store.send("castUlt", args: ["lane": .string(store.lane)]) }
            }

            Spacer()

            if showBossChallenge {
                GameActionButton(title: bossTitle, prominent: bossProminent, disabled: busy || bossDisabled) {
                    Task { await store.send("challengeBoss") }
                }
            }
        }
    }
}

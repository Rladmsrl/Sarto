import PrismDesign
import SartoProtocol
import SwiftUI

/// Compact, zero-canvas Stage, Todo Airdrop & Boss/Ult status header for the Build & Challenge window.
/// Live battle visuals live in the Dynamic Island and Running Rail; this card focuses purely on clear
/// progression status, 3-Todo airdrop crate claiming, Boss/Ult triggers, and one-click build guidance.
struct ExpeditionArenaSection: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var store: GameStore
    let state: GameStateInfo
    let onOpenCrate: () -> Void

    private var showManualUltOrBossBar: Bool {
        state.boss != nil
            || state.bossReady
            || state.monster?.elite == true
            || state.runStatus == "fighting"
    }

    private var activeStageTimer: StageTimerSpec? {
        guard state.runStatus != "fighting" else { return nil }
        if state.boss != nil, let enrageAt = state.bossEnrageAt, enrageAt.isFinite, enrageAt > 0 {
            let start = (state.bossStartedAt?.isFinite == true && (state.bossStartedAt ?? 0) > 0)
                ? state.bossStartedAt
                : nil
            return StageTimerSpec(startedAtMs: start, deadlineMs: enrageAt, isBoss: true)
        }
        guard !state.stuck, !state.bossReady, state.boss == nil else { return nil }
        guard state.monster?.push != false else { return nil }
        let liveTarget = store.lane == "main" ? store.peekDisplay().target : nil
        if let t = liveTarget, t.push, let d = t.deadline, d.isFinite, d > 0,
           d >= (state.monster?.deadline ?? 0)
        {
            return StageTimerSpec(startedAtMs: t.startedAt, deadlineMs: d, isBoss: false)
        }
        if let m = state.monster, m.push, let d = m.deadline, d.isFinite, d > 0 {
            return StageTimerSpec(startedAtMs: m.startedAt, deadlineMs: d, isBoss: false)
        }
        return nil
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
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)

                    if state.chapter >= 2 && state.runStatus != "fighting" {
                        let relicPct = (state.chapter - 1) * 15
                        Text("\(Image(systemName: "trophy.fill")) +\(relicPct)%")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                            .fixedSize()
                            .help(l10n.tr("game.chapter.relicHelp", "\(state.chapter - 1)", "\(relicPct)"))
                    }

                    Text("·")
                        .foregroundStyle(tokens.mutedForeground)

                    Text(stageSubtitle)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(state.stuck && state.runStatus != "fighting" ? tokens.prismAmberInk : tokens.secondaryForeground)
                        .monospacedDigit()
                        .lineLimit(1)

                    if let timerSpec = activeStageTimer {
                        StageCountdownCapsule(store: store, spec: timerSpec)
                    }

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
                    .animation(
                        PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion),
                        value: state.stage
                    )
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(l10n.tr("game.a11y.stageProgress", "\(state.chapter)", "\(state.stage)"))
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
                        // Red and loud only when the build meets the boss; under it, the fight is
                        // still allowed but not pushed.
                        bossProminent: state.bossReady && state.boss == nil && state.power >= state.bossRequired,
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
                .foregroundStyle(tokens.prismAmberInk)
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
                Text("\(Image(systemName: "lock.fill")) \(l10n.tr("game.slot.rowUnlock4"))")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .padding(.vertical, 3)
            } else if state.slotCount < 5 {
                Text("\(Image(systemName: "lock.fill")) \(l10n.tr("game.slot.rowUnlock5"))")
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
                            .font(.system(size: 10, weight: .black))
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
                        .font(.system(size: 10, weight: .bold))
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
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
                .monospacedDigit()
                .lineLimit(1)
            ZStack(alignment: .leading) {
                Capsule().fill(tokens.surface3)
                Capsule().fill(target.elite ? tokens.prismAmber : tokens.danger)
                    .frame(width: frac > 0 ? max(4, 72 * frac) : 0)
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
                    .font(.system(size: 10.5, weight: .bold))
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
                        Image(systemName: "gift.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(GameInk.onAmber(tokens))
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
        // At the boss stage the requirement is the boss's, and the stage push is done: say how far
        // the build is from the boss instead of claiming the push is on track.
        let bossGap = state.bossRequired - state.power
        if state.boss != nil {
            HStack(spacing: 7) {
                Circle()
                    .fill(tokens.danger)
                    .frame(width: 6.5, height: 6.5)
                Text(l10n.tr("game.guide.bossFighting", "\(state.chapter)"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
        } else if state.bossReady {
            HStack(spacing: 7) {
                Circle()
                    .fill(bossGap > 0 ? tokens.prismAmber : tokens.success)
                    .frame(width: 6.5, height: 6.5)
                Text(bossGap > 0
                    ? l10n.tr(
                        "game.guide.bossShort",
                        GameFormatting.formatCompact(state.power),
                        GameFormatting.formatCompact(state.bossRequired),
                        GameFormatting.formatCompact(bossGap)
                    )
                    : l10n.tr("game.guide.bossReady", "\(state.chapter)"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
        } else if state.stuck {
            let bestBench = store.loadoutAnalysis(for: state).bestBench
            let stageLabel = "\(state.chapter)-\(state.stage)"
            let stuckReady = state.stageTimeoutHpPct == nil && gap <= 0
            let stuckLine: String = {
                if let pct = state.stageTimeoutHpPct {
                    return l10n.tr("game.guide.stuckTimeout", stageLabel, "\(pct)")
                }
                if gap > 0 {
                    return l10n.tr("game.guide.stuckCompact", GameFormatting.formatCompact(gap), stageLabel)
                }
                return l10n.tr("game.guide.stuckReady", stageLabel)
            }()

            HStack(spacing: 7) {
                Circle()
                    .fill(stuckReady ? tokens.success : tokens.prismAmber)
                    .frame(width: 6.5, height: 6.5)
                Text(stuckLine)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if let best = bestBench, best.sim.delta > 0 {
                    Button {
                        Task {
                            await store.send("equipCard", args: [
                                "cardId": .string(best.card.id),
                                "slot": .number(Double(best.sim.targetSlot)),
                            ])
                        }
                    } label: {
                        Text(l10n.tr(
                            "game.guide.quickEquipCta",
                            GameFormatting.cardName(best.card, l10n: l10n),
                            GameFormatting.formatCompact(best.sim.delta)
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
                GameActionButton(
                    title: l10n.tr("game.stage.retryPush"),
                    prominent: false,
                    disabled: store.busy
                ) {
                    Task { await store.send("retryPush") }
                }
            }
        } else if gap > 0 {
            HStack(spacing: 7) {
                Circle()
                    .fill(tokens.prismCobalt)
                    .frame(width: 6.5, height: 6.5)
                Text(l10n.tr(
                    "game.guide.pushingUnder",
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
                .foregroundStyle(tokens.prismAmberInk)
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
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
                .animation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion), value: pct)
            }
            .frame(width: 110, height: 6)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(l10n.tr("game.ult.name"))
            .accessibilityValue(l10n.tr("game.ult.chargingStatus", "\(ult)", "\(ultMax)"))

            // Only a cast that can happen now is a button; charging, or full with nothing to hit, is
            // a status line, so nothing looks clickable that is not.
            if full && canCast {
                GameActionButton(title: ultTitle, prominent: true, disabled: busy) {
                    Task { await store.send("castUlt", args: ["lane": .string(store.lane)]) }
                }
            } else if full {
                statusLine(symbol: "bolt.fill", text: l10n.tr("game.ult.readyIdle"), tint: tokens.prismAmberInk)
            } else {
                statusLine(
                    symbol: "bolt",
                    text: l10n.tr("game.ult.chargingStatus", "\(ult)", "\(ultMax)"),
                    tint: tokens.prismCobalt
                )
            }

            Spacer()

            if showBossChallenge {
                if bossDisabled {
                    statusLine(symbol: "shield.lefthalf.filled", text: bossTitle, tint: tokens.danger)
                } else {
                    GameActionButton(title: bossTitle, prominent: bossProminent, disabled: busy) {
                        Task { await store.send("challengeBoss") }
                    }
                }
            }
        }
    }

    private func statusLine(symbol: String, text: String, tint: Color) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(tint)
            Text(text)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
                .monospacedDigit()
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct StageTimerSpec: Equatable {
    let startedAtMs: Double?
    let deadlineMs: Double
    let isBoss: Bool
}

/// Finite SwiftUI TimelineSchedule that stops automatically once the stage deadline expires,
/// keeping expired/stalled timers at zero wakeups while honoring energy constraints.
private struct StageCountdownSchedule: TimelineSchedule {
    let deadline: Date
    let step: TimeInterval

    func entries(from startDate: Date, mode: Mode) -> Entries {
        let resolvedStep = mode == .lowFrequency ? max(1.0, step) : max(0.2, step)
        return Entries(current: startDate, deadline: deadline, step: resolvedStep)
    }

    struct Entries: Sequence, IteratorProtocol {
        var current: Date
        let deadline: Date
        let step: TimeInterval
        var finished = false

        mutating func next() -> Date? {
            guard !finished else { return nil }
            if current >= deadline {
                finished = true
                return current
            }
            let emitted = current
            current = Swift.min(current.addingTimeInterval(step), deadline)
            return emitted
        }
    }
}

/// Leaf countdown capsule for timed mainline push monsters and Boss enrage deadlines.
/// Mounted only when an active deadline exists; strictly honors `PrismEnergyPolicy` (5 Hz normally,
/// 1 Hz whole-second updates under Reduce Motion / `.off` / Low Power Mode / thermal pressure)
/// and stops ticking automatically when backgrounded, disconnected, or once expired.
private struct StageCountdownCapsule: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let store: GameStore
    let spec: StageTimerSpec

    @State private var onScreen = false

    var body: some View {
        let conditions = PrismEnergyMonitor.shared.conditions
        let policyFPS = PrismEnergyPolicy.framesPerSecond(
            for: .interactive,
            surface: .widget,
            displayMaxFPS: 60,
            conditions: conditions
        )
        let connected = store.status?.connected ?? true
        let highFreqAllowed = !reduceMotion && motionTier != .off && !conditions.isConstrained && policyFPS > 0
        let window = resolvedWindow()
        let deadlineDate = store.estimatedLocalDate(forServerMs: window.deadlineMs)
        Group {
            if onScreen && connected {
                let step: TimeInterval = highFreqAllowed ? 0.2 : 1.0
                TimelineView(StageCountdownSchedule(deadline: deadlineDate, step: step)) { context in
                    capsuleContent(at: context.date, showTenths: highFreqAllowed)
                }
            } else {
                capsuleContent(at: Date(), showTenths: false)
            }
        }
        .fixedSize()
        .background(
            GameSurfaceProbe(store: nil, requiresActiveApp: true, onScreen: $onScreen)
                .allowsHitTesting(false)
        )
    }

    private func resolvedWindow() -> (startedAtMs: Double?, deadlineMs: Double) {
        if !spec.isBoss,
           store.lane == "main",
           store.state?.monster?.push != false,
           let live = store.peekDisplay().target,
           live.push,
           let liveDeadline = live.deadline,
           liveDeadline.isFinite,
           liveDeadline > 0,
           liveDeadline >= spec.deadlineMs
        {
            return (live.startedAt, liveDeadline)
        }
        return (spec.startedAtMs, spec.deadlineMs)
    }

    private func capsuleContent(at date: Date, showTenths: Bool) -> some View {
        let window = resolvedWindow()
        let serverNow = store.estimatedServerNow(at: date)
        let remainingMs = max(0, window.deadlineMs - serverNow)
        let remainingSec = remainingMs / 1000.0
        let totalMs: Double = {
            if let s = window.startedAtMs, window.deadlineMs > s {
                return window.deadlineMs - s
            }
            return spec.isBoss ? 30_000.0 : max(15_000.0, remainingMs)
        }()
        let fraction = min(1.0, max(0.0, remainingMs / max(1.0, totalMs)))
        let secondsText = showTenths
            ? String(format: "%.1f", remainingSec)
            : "\(Int(ceil(remainingSec)))"

        let isCritical = remainingSec < 3.0
        let isWarning = !isCritical && remainingSec < 6.0
        let barColor: Color = isCritical
            ? tokens.prismCoral
            : (isWarning || spec.isBoss ? tokens.prismAmber : tokens.prismCobalt)
        let textColor: Color = isCritical
            ? tokens.prismCoral
            : (isWarning || spec.isBoss ? tokens.prismAmberInk : tokens.secondaryForeground)
        let bgColor: Color = isCritical
            ? tokens.prismCoral.opacity(0.14)
            : (isWarning ? tokens.prismAmber.opacity(0.14) : tokens.surface2)
        let strokeColor: Color = isCritical
            ? tokens.prismCoral.opacity(0.45)
            : (isWarning ? tokens.prismAmber.opacity(0.40) : tokens.borderEtched)

        return HStack(spacing: 4.5) {
            Image(systemName: "timer")
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(barColor)
            Text(l10n.tr("game.stage.timerLeft", secondsText))
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(textColor)
                .monospacedDigit()
                .lineLimit(1)
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(tokens.surface3)
                Capsule()
                    .fill(barColor)
                    .frame(width: fraction > 0 ? max(3, 30 * CGFloat(fraction)) : 0)
            }
            .frame(width: 30, height: 4)
        }
        .padding(.horizontal, 6.5)
        .padding(.vertical, 2.5)
        .background(Capsule().fill(bgColor))
        .overlay(Capsule().strokeBorder(strokeColor, lineWidth: 0.75))
    }
}

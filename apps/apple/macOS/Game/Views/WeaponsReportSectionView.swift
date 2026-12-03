import PrismDesign
import SartoProtocol
import SwiftUI

/// Tab 2: Agent Wingmen showcase, earned badges, and detailed Idle Vault accrual readout.
struct WeaponsReportSectionView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var store: GameStore
    let state: GameStateInfo
    var onHarvestVault: () -> Void
    /// Turns a harness id such as `claude-code` into the name the rest of the app shows.
    var harnessName: (String) -> String = { $0 }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            GameSectionCard {
                VStack(alignment: .leading, spacing: 8) {
                    Text(l10n.tr("game.weapons.title"))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr("game.weapons.fairnessHint"))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)

                    if state.weapons.isEmpty {
                        Text(l10n.tr("game.weapons.empty"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.secondaryForeground)
                            .padding(.vertical, 4)
                    } else {
                        ForEach(state.weapons) { w in
                            HStack(spacing: 10) {
                                GameSpriteBadge(harness: w.harness, boxSize: 24)
                                    .frame(width: 30, height: 28)
                                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tokens.surface1))
                                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 0.8))
                                Text(l10n.tr("game.weapons.level", harnessName(w.harness), "\(w.level)"))
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(tokens.foreground)
                                if let mark = GameTuning.highestMark(for: w.harness, in: state) {
                                    TuningMarkBadge(mark: mark)
                                }
                                Text(l10n.tr("game.weapons.minutes", "\(w.minutes)", "\(w.todayMinutes)"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(tokens.secondaryForeground)
                                Spacer()
                                if w.harness == state.mainWeapon {
                                    Text(l10n.tr("game.weapons.equipped"))
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(tokens.success)
                                } else {
                                    GameActionButton(title: l10n.tr("game.weapons.equip"), prominent: false, disabled: store.busy) {
                                        Task { await store.send("equipMain", args: ["harness": .string(w.harness)]) }
                                    }
                                }
                            }
                            .padding(9)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tokens.surface2))
                        }
                    }

                    if !state.titles.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(l10n.tr("game.titles.label"))
                                .font(.system(size: 11))
                                .foregroundStyle(tokens.mutedForeground)
                            GameFlowLayout(spacing: 6, lineSpacing: 6) {
                                ForEach(state.titles, id: \.self) { t in
                                    Text(GameFormatting.titleDisplayName(t, l10n: l10n))
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(tokens.prismAmberInk)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(tokens.prismAmber.opacity(0.14)))
                                }
                            }
                        }
                        .padding(.top, 4)
                    }
                }
            }

            TuningSection(store: store, state: state, harnessName: harnessName)

            // Zero-stat Attack VFX Finisher Skins unlocked by completing entire Todo plans
            attackVfxSection

            let v = state.vault
            let r = state.pendingReport
            let totalCoins = r.compute + v.compute
            let totalXp = r.xp + v.xp
            let duration = GameFormatting.formatVaultMinutes(v.minutes, l10n: l10n)
            GameSectionCard(borderColor: totalCoins >= 50 || v.full ? tokens.prismAmber.opacity(0.45) : nil) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        HStack(spacing: 6) {
                            Text("\(Image(systemName: "shippingbox.fill")) \(l10n.tr("game.vault.sectionTitle"))")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                            if v.overdrive {
                                Text("\(Image(systemName: "bolt.fill")) \(l10n.tr("game.vault.overdriveTag"))")
                                    .font(.system(size: 9.5, weight: .bold))
                                    .foregroundStyle(tokens.success)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(tokens.successSoft))
                            }
                        }
                        Spacer()
                        GameActionButton(
                            title: l10n.tr("game.vault.claimBtn", GameFormatting.formatCompact(v.compute)),
                            prominent: v.compute > 0 || v.bonusChips > 0 || r.kills > 0,
                            disabled: store.busy
                        ) {
                            onHarvestVault()
                        }
                    }
                    Text(l10n.tr("game.vault.rateLine", duration, GameFormatting.formatCompact(v.coinsPerHour)))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.secondaryForeground)
                    Text(l10n.tr(
                        "game.report.summary",
                        GameFormatting.formatCompact(totalXp),
                        GameFormatting.formatCompact(r.bonusXp),
                        GameFormatting.formatCompact(totalCoins),
                        GameFormatting.formatCompact(r.kills),
                        GameFormatting.formatCompact(r.stagesCleared)
                    ))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                }
            }
        }
    }

    private var attackVfxSection: some View {
        let cosmetics = state.cosmetics
        let unlocked = Set(cosmetics.unlockedAttackVfx)

        return GameSectionCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text("\(Image(systemName: "sparkles")) \(l10n.tr("game.vfx.title"))")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Spacer()
                    Text(l10n.tr("game.vfx.plansCount", "\(cosmetics.plansCompleted)"))
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(tokens.prismIris)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(tokens.prismIris.opacity(0.14)))
                }
                Text(l10n.tr("game.vfx.subtitle"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)

                LazyVGrid(
                    columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)],
                    spacing: 8
                ) {
                    ForEach(GameFormatting.attackVfxCatalog) { item in
                        let isUnlocked = item.requiredPlans == 0 || unlocked.contains(item.id)
                        let isEquipped = cosmetics.attackVfx == item.id
                        let accent = GameFormatting.attackVfxAccent(item.id, tokens: tokens)

                        HStack(spacing: 8) {
                            Circle()
                                .fill(isUnlocked ? accent : tokens.surface3)
                                .frame(width: 9, height: 9)
                                .overlay(
                                    Circle().strokeBorder(
                                        isEquipped ? tokens.foreground : Color.clear,
                                        lineWidth: 1.2
                                    )
                                )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(GameFormatting.attackVfxName(item.id, l10n: l10n))
                                    .font(.system(size: 11.5, weight: .bold))
                                    .foregroundStyle(isUnlocked ? tokens.foreground : tokens.mutedForeground)
                                    .lineLimit(1)
                                Text(
                                    isUnlocked
                                        ? GameFormatting.attackVfxDesc(item.id, l10n: l10n)
                                        : l10n.tr("game.vfx.unlockAt", "\(item.requiredPlans)")
                                )
                                .font(.system(size: 10))
                                .foregroundStyle(tokens.secondaryForeground)
                                .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            if isEquipped {
                                Text(l10n.tr("game.vfx.equipped"))
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(tokens.success)
                            } else if isUnlocked {
                                GameActionButton(
                                    title: l10n.tr("game.vfx.equip"),
                                    prominent: false,
                                    disabled: store.busy
                                ) {
                                    Task {
                                        await store.send("equipAttackVfx", args: ["vfx": .string(item.id)])
                                    }
                                }
                            } else {
                                Image(systemName: "lock.fill")
                                    .font(.system(size: 10))
                                    .foregroundStyle(tokens.mutedForeground)
                            }
                        }
                        .padding(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(isEquipped ? accent.opacity(0.10) : tokens.surface2)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(isEquipped ? accent.opacity(0.55) : tokens.borderEtched, lineWidth: 0.9)
                        )
                        .opacity(isUnlocked ? 1 : 0.65)
                    }
                }
            }
        }
    }
}
